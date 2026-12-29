import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface Received {
  path: string;
  size: number;
  sha256: string;
  head: Buffer;
}

/** Thrown when a body is longer than declared; the write stops there. */
export class TooLargeError extends Error {}

/**
 * Local-disk photo storage.
 *   tmp/<uploadId>/<part>-<sha256>.part   received parts, named by content
 *   photos/<uploadId>.<ext>               completed photos only
 * Every path is built from server-generated values.
 */
export class PhotoStorage {
  readonly #tmp: string;
  readonly #photos: string;

  constructor(root: string) {
    this.#tmp = join(root, 'tmp');
    this.#photos = join(root, 'photos');
    mkdirSync(this.#tmp, { recursive: true });
    mkdirSync(this.#photos, { recursive: true });
  }

  #partPath(uploadId: string, part: number, sha256: string) {
    return join(this.#tmp, uploadId, `${part}-${sha256}.part`);
  }

  photoPath(uploadId: string, extension: string) {
    return join(this.#photos, `${uploadId}.${extension}`);
  }

  /** Streams to a fresh scratch file and fsyncs it. The scratch file is removed on any failure. */
  async receive(
    uploadId: string,
    source: Readable | AsyncIterable<Buffer>,
    maxBytes: number,
  ): Promise<Received> {
    await mkdir(join(this.#tmp, uploadId), { recursive: true });
    const path = join(this.#tmp, uploadId, `${randomUUID()}.scratch`);
    const hash = createHash('sha256');
    let size = 0;
    let head = Buffer.alloc(0);
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > maxBytes) return done(new TooLargeError());
        if (head.length < 16) head = Buffer.concat([head, chunk]).subarray(0, 16);
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(path, { flags: 'wx', flush: true }));
    } catch (err) {
      await this.discard(path);
      throw err;
    }
    return { path, size, sha256: hash.digest('hex'), head };
  }

  discard(path: string) {
    return rm(path, { force: true });
  }

  /** Content-addressed names mean two different versions of one part never overwrite each other. */
  async keepPart(uploadId: string, part: number, received: Received) {
    const path = this.#partPath(uploadId, part, received.sha256);
    await rename(received.path, path);
    await syncDirectory(join(this.#tmp, uploadId));
    return path;
  }

  async hasPart(uploadId: string, part: number, sha256: string, size: number) {
    const info = await stat(this.#partPath(uploadId, part, sha256)).catch(() => null);
    return info?.size === size;
  }

  /** Concatenates parts into a scratch file, never into the final path. */
  assemble(uploadId: string, parts: { part_number: number; sha256: string }[], maxBytes: number) {
    const paths = parts.map((p) => this.#partPath(uploadId, p.part_number, p.sha256));
    async function* read(): AsyncGenerator<Buffer> {
      for (const path of paths) yield* createReadStream(path);
    }
    return this.receive(uploadId, read(), maxBytes);
  }

  /** The photo appears at its final path in a single atomic step. */
  async promote(received: Received, uploadId: string, extension: string) {
    await rename(received.path, this.photoPath(uploadId, extension));
    await syncDirectory(this.#photos);
  }

  removeParts(uploadId: string) {
    return rm(join(this.#tmp, uploadId), { recursive: true, force: true });
  }

  listPartDirectories() {
    return readdir(this.#tmp);
  }

  listPhotos() {
    return readdir(this.#photos);
  }

  removePhoto(fileName: string) {
    return rm(join(this.#photos, fileName), { force: true });
  }
}

/** Makes a rename survive power loss. */
async function syncDirectory(path: string) {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
