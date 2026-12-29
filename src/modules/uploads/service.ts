import { existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Context } from '../../shared/context.ts';
import { AppError, isMissingFile, notFound } from '../../shared/errors.ts';
import { newId, now } from '../../shared/ids.ts';
import { id } from '../../shared/validation.ts';
import { PhotoStorage, type Received, TooLargeError } from './storage.ts';

const TYPES = {
  'image/jpeg': { extension: 'jpg', matches: (h: Buffer) => h.toString('hex', 0, 3) === 'ffd8ff' },
  'image/png': {
    extension: 'png',
    matches: (h: Buffer) => h.toString('hex', 0, 8) === '89504e470d0a1a0a',
  },
  'image/webp': {
    extension: 'webp',
    matches: (h: Buffer) =>
      h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 8, 12) === 'WEBP',
  },
} as const;
type ContentType = keyof typeof TYPES;

export const sha256Hex = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, 'must be a hex SHA-256')
  .toLowerCase();

export const uploadInput = z.strictObject({
  claimId: id,
  filename: z.string().min(1).max(255),
  contentType: z.enum(Object.keys(TYPES) as [ContentType, ...ContentType[]]),
  totalBytes: z.number().int().positive(),
  sha256: sha256Hex,
});

interface UploadRow {
  id: string;
  player_id: string;
  claim_id: string;
  filename: string;
  content_type: ContentType;
  expected_size: number;
  part_size: number;
  total_parts: number;
  sha256: string;
  status: 'pending' | 'completed' | 'cancelled' | 'rejected' | 'expired';
  completed_at: string | null;
}
interface PartRow {
  part_number: number;
  size: number;
  sha256: string;
}

export function uploadService({ config, db, metrics }: Context) {
  const storage = new PhotoStorage(config.UPLOAD_DIR);
  const extension = (u: UploadRow) => TYPES[u.content_type].extension;

  const find = (uploadId: string) =>
    db.get<UploadRow>('SELECT * FROM photo_uploads WHERE id = ?', uploadId);

  /** Other players' uploads look nonexistent rather than forbidden. */
  const owned = (playerId: string, uploadId: string): UploadRow => {
    const upload = find(uploadId);
    if (upload?.player_id !== playerId) throw notFound('Upload');
    return upload;
  };

  const requirePending = (upload: UploadRow | undefined) => {
    if (upload?.status !== 'pending') {
      throw new AppError(409, 'UPLOAD_NOT_PENDING', `Upload is ${upload?.status ?? 'missing'}`);
    }
  };

  const partsOf = (uploadId: string) =>
    db.all<PartRow>(
      'SELECT part_number, size, sha256 FROM upload_parts WHERE upload_id = ? ORDER BY part_number',
      uploadId,
    );

  const view = (u: UploadRow) => {
    const parts = partsOf(u.id);
    const received = new Set(parts.map((p) => p.part_number));
    const all = Array.from({ length: u.total_parts }, (_, i) => i + 1);
    const completed = u.status === 'completed';
    return {
      uploadId: u.id,
      claimId: u.claim_id,
      filename: u.filename,
      contentType: u.content_type,
      status: u.status,
      totalBytes: u.expected_size,
      receivedBytes: completed ? u.expected_size : parts.reduce((n, p) => n + p.size, 0),
      partSize: u.part_size,
      totalParts: u.total_parts,
      receivedParts: completed ? all : [...received],
      missingParts: u.status === 'pending' ? all.filter((n) => !received.has(n)) : [],
      sha256: u.sha256,
      completedAt: u.completed_at,
    };
  };

  /** Moves a pending upload to a terminal state. Returns false if something else got there first. */
  const finish = (uploadId: string, status: 'completed' | 'cancelled' | 'rejected') =>
    db.transaction(() => {
      const at = now();
      const changed = db.run(
        "UPDATE photo_uploads SET status = ?, updated_at = ?, completed_at = ? WHERE id = ? AND status = 'pending'",
        status,
        at,
        status === 'completed' ? at : null,
        uploadId,
      );
      if (changed) db.run('DELETE FROM upload_parts WHERE upload_id = ?', uploadId);
      return changed === 1;
    });

  const receivePart = async (
    upload: UploadRow,
    body: Readable,
    expectedSize: number,
  ): Promise<Received> => {
    const wrongSize = () =>
      new AppError(400, 'PART_SIZE_MISMATCH', `This part must be exactly ${expectedSize} bytes`);
    let received: Received;
    try {
      received = await storage.receive(upload.id, body, expectedSize);
    } catch (err) {
      if (err instanceof TooLargeError) throw wrongSize();
      if (body.errored || body.destroyed) {
        throw new AppError(400, 'PART_INTERRUPTED', 'The connection closed before the part ended');
      }
      throw err;
    }
    metrics.uploadBytes.inc(received.size);
    if (received.size !== expectedSize) {
      await storage.discard(received.path);
      throw wrongSize();
    }
    return received;
  };

  return {
    /** Starting the same photo for the same claim again returns the existing upload to resume. */
    start(playerId: string, input: z.output<typeof uploadInput>) {
      if (input.totalBytes > config.MAX_UPLOAD_BYTES) {
        throw new AppError(
          413,
          'PHOTO_TOO_LARGE',
          `Photos may be at most ${config.MAX_UPLOAD_BYTES} bytes`,
        );
      }
      return db.transaction(() => {
        if (
          !db.get('SELECT 1 FROM claims WHERE id = ? AND player_id = ?', input.claimId, playerId)
        ) {
          throw notFound('Claim');
        }
        const existing = db.get<UploadRow>(
          `SELECT * FROM photo_uploads
           WHERE claim_id = ? AND sha256 = ? AND status IN ('pending', 'completed')`,
          input.claimId,
          input.sha256,
        );
        if (existing) {
          if (
            existing.expected_size !== input.totalBytes ||
            existing.content_type !== input.contentType
          ) {
            throw new AppError(
              409,
              'UPLOAD_CONFLICT',
              'This checksum was already declared with a different size or type',
            );
          }
          return { created: false, upload: view(existing) };
        }
        const uploadId = newId('upload');
        const at = now();
        db.run(
          `INSERT INTO photo_uploads (id, player_id, claim_id, filename, content_type, expected_size,
                                      part_size, total_parts, sha256, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          uploadId,
          playerId,
          input.claimId,
          input.filename,
          input.contentType,
          input.totalBytes,
          config.UPLOAD_PART_BYTES,
          Math.ceil(input.totalBytes / config.UPLOAD_PART_BYTES),
          input.sha256,
          at,
          at,
        );
        metrics.uploads.inc({ event: 'started' });
        return { created: true, upload: view(find(uploadId) as UploadRow) };
      });
    },

    status(playerId: string, uploadId: string) {
      return view(owned(playerId, uploadId));
    },

    /**
     * A part counts only once its bytes are complete, on disk, and recorded, in that order. A
     * connection or process that dies earlier leaves the part missing, so the client resends it.
     */
    async writePart(
      playerId: string,
      uploadId: string,
      partNumber: number,
      body: Readable,
      declaredSha256?: string,
    ) {
      const upload = owned(playerId, uploadId);
      requirePending(upload);
      if (partNumber > upload.total_parts) {
        throw new AppError(400, 'INVALID_PART_NUMBER', `Parts run from 1 to ${upload.total_parts}`);
      }
      const isLast = partNumber === upload.total_parts;
      const expectedSize = isLast
        ? upload.expected_size - (upload.total_parts - 1) * upload.part_size
        : upload.part_size;

      const received = await receivePart(upload, body, expectedSize);
      if (declaredSha256 && declaredSha256 !== received.sha256) {
        await storage.discard(received.path);
        throw new AppError(422, 'PART_CHECKSUM_MISMATCH', 'Part does not match X-Part-SHA256');
      }

      let path: string;
      try {
        path = await storage.keepPart(uploadId, partNumber, received);
      } catch (err) {
        // The upload was cancelled or completed while this part was in flight.
        if (isMissingFile(err)) requirePending(find(uploadId));
        throw err;
      }

      const outcome = db.transaction(() => {
        if (find(uploadId)?.status !== 'pending') return 'closed';
        const existing = db.get<PartRow>(
          'SELECT part_number, size, sha256 FROM upload_parts WHERE upload_id = ? AND part_number = ?',
          uploadId,
          partNumber,
        );
        if (existing) return existing.sha256 === received.sha256 ? 'duplicate' : 'conflict';
        const at = now();
        db.run(
          'INSERT INTO upload_parts (upload_id, part_number, size, sha256, created_at) VALUES (?, ?, ?, ?, ?)',
          uploadId,
          partNumber,
          received.size,
          received.sha256,
          at,
        );
        db.run('UPDATE photo_uploads SET updated_at = ? WHERE id = ?', at, uploadId);
        return 'stored';
      });

      if (outcome === 'closed') {
        await storage.removeParts(uploadId);
        requirePending(find(uploadId));
      }
      if (outcome === 'conflict') {
        await storage.discard(path);
        throw new AppError(
          409,
          'PART_CONFLICT',
          'Different bytes were already accepted for this part',
        );
      }
      return { partNumber, sha256: received.sha256, duplicate: outcome === 'duplicate' };
    },

    /**
     * Order matters: verify, fsync, atomic rename, then mark completed, then drop the parts. A crash
     * before the database update leaves the upload pending with its parts, so a retry just redoes it.
     */
    async complete(playerId: string, uploadId: string) {
      const upload = owned(playerId, uploadId);
      if (upload.status === 'completed') return view(upload);
      requirePending(upload);

      const parts = partsOf(uploadId);
      for (const part of parts) {
        if (!(await storage.hasPart(uploadId, part.part_number, part.sha256, part.size))) {
          // Recorded but lost from disk: ask for it again rather than failing forever.
          db.run(
            'DELETE FROM upload_parts WHERE upload_id = ? AND part_number = ? AND sha256 = ?',
            uploadId,
            part.part_number,
            part.sha256,
          );
        }
      }
      const current = view(owned(playerId, uploadId));
      if (current.status === 'completed') return current;
      if (current.missingParts.length > 0) {
        throw new AppError(409, 'PARTS_MISSING', 'Some parts have not been received', {
          missingParts: current.missingParts,
        });
      }

      let assembled: Received;
      try {
        assembled = await storage.assemble(uploadId, parts, upload.expected_size);
      } catch (err) {
        // A simultaneous completion may have finished and removed the parts.
        const latest = owned(playerId, uploadId);
        if (latest.status === 'completed') return view(latest);
        requirePending(latest);
        throw err;
      }

      if (assembled.size !== upload.expected_size || assembled.sha256 !== upload.sha256) {
        // Which part is bad is unknown, so all of them must be resent.
        db.run('DELETE FROM upload_parts WHERE upload_id = ?', uploadId);
        await storage.removeParts(uploadId);
        metrics.uploads.inc({ event: 'failed' });
        throw new AppError(
          422,
          'CHECKSUM_MISMATCH',
          'The assembled photo does not match its declared checksum; resend all parts',
          { missingParts: Array.from({ length: upload.total_parts }, (_, i) => i + 1) },
        );
      }
      if (!TYPES[upload.content_type].matches(assembled.head)) {
        finish(uploadId, 'rejected');
        await storage.removeParts(uploadId);
        metrics.uploads.inc({ event: 'failed' });
        throw new AppError(422, 'NOT_AN_IMAGE', `The file is not a valid ${upload.content_type}`);
      }

      try {
        await storage.promote(assembled, uploadId, extension(upload));
      } catch (err) {
        const latest = owned(playerId, uploadId);
        if (latest.status === 'completed') return view(latest);
        requirePending(latest);
        throw err;
      }

      if (finish(uploadId, 'completed')) {
        metrics.uploads.inc({ event: 'completed' });
      } else {
        const latest = owned(playerId, uploadId);
        if (latest.status !== 'completed') {
          await storage.removePhoto(`${uploadId}.${extension(upload)}`);
          requirePending(latest);
        }
      }
      await storage.removeParts(uploadId);
      return view(owned(playerId, uploadId));
    },

    async cancel(playerId: string, uploadId: string) {
      const upload = owned(playerId, uploadId);
      if (upload.status !== 'cancelled') {
        if (!finish(uploadId, 'cancelled')) requirePending(find(uploadId));
        metrics.uploads.inc({ event: 'cancelled' });
      }
      await storage.removeParts(uploadId);
    },

    /** `playerId` is null for admins, who may view any completed photo. */
    photo(playerId: string | null, uploadId: string) {
      const upload = playerId === null ? find(uploadId) : owned(playerId, uploadId);
      if (upload?.status !== 'completed') throw notFound('Completed photo');
      return {
        path: storage.photoPath(uploadId, extension(upload)),
        contentType: upload.content_type,
        size: upload.expected_size,
      };
    },

    /** Expires abandoned uploads and reconciles disk with the database. Safe to run any time. */
    async sweep(log: FastifyBaseLogger) {
      const cutoff = new Date(Date.now() - config.UPLOAD_TTL_HOURS * 3_600_000).toISOString();
      const expired = db.run(
        "UPDATE photo_uploads SET status = 'expired', updated_at = ? WHERE status = 'pending' AND updated_at < ?",
        now(),
        cutoff,
      );
      let removed = 0;
      for (const uploadId of await storage.listPartDirectories()) {
        if (find(uploadId)?.status === 'pending') continue;
        db.run('DELETE FROM upload_parts WHERE upload_id = ?', uploadId);
        await storage.removeParts(uploadId);
        removed++;
      }
      const photos = new Set(await storage.listPhotos());
      for (const file of photos) {
        const status = find(file.slice(0, file.lastIndexOf('.')))?.status;
        // Pending means finalization was interrupted or is running: retrying completes it.
        if (status === 'completed' || status === 'pending') continue;
        await storage.removePhoto(file);
        removed++;
      }
      const lost = db
        .all<UploadRow>("SELECT * FROM photo_uploads WHERE status = 'completed'")
        .filter((u) => !photos.has(`${u.id}.${extension(u)}`))
        // Re-check on disk: it may have completed after the listing above.
        .filter((u) => !existsSync(storage.photoPath(u.id, extension(u))));
      for (const u of lost) log.error({ uploadId: u.id }, 'completed photo is missing from disk');
      if (expired || removed) log.info({ expired, removed }, 'upload cleanup');
      return { expired, removed, lost: lost.length };
    },
  };
}

export type UploadService = ReturnType<typeof uploadService>;
