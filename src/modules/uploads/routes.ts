import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isAdmin, requirePlayer } from '../../shared/auth.ts';
import type { Context } from '../../shared/context.ts';
import { AppError } from '../../shared/errors.ts';
import { id, parse } from '../../shared/validation.ts';
import { sha256Hex, type UploadService, uploadInput } from './service.ts';

const params = z.object({ uploadId: id });
const partParams = params.extend({ partNumber: z.coerce.number().int().positive() });
const partHeaders = z.object({ 'x-part-sha256': sha256Hex.optional() });

export function uploadRoutes(ctx: Context, uploads: UploadService) {
  return async (app: FastifyInstance) => {
    // Hand part bodies over as streams so they never sit in memory.
    app.addContentTypeParser('application/octet-stream', (_req, payload, done) =>
      done(null, payload),
    );

    app.post('/uploads', async (req, reply) => {
      const playerId = requirePlayer(ctx, req);
      const { created, upload } = uploads.start(playerId, parse(uploadInput, req.body));
      req.log.info({ uploadId: upload.uploadId, playerId, created }, 'upload started');
      return reply.code(created ? 201 : 200).send(upload);
    });

    app.get('/uploads/:uploadId', async (req) =>
      uploads.status(requirePlayer(ctx, req), parse(params, req.params).uploadId),
    );

    app.put('/uploads/:uploadId/parts/:partNumber', async (req) => {
      const playerId = requirePlayer(ctx, req);
      const { uploadId, partNumber } = parse(partParams, req.params);
      if (!req.headers['content-type']?.startsWith('application/octet-stream')) {
        throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send parts as application/octet-stream');
      }
      const declared = parse(partHeaders, req.headers)['x-part-sha256'];
      return uploads.writePart(playerId, uploadId, partNumber, req.body as Readable, declared);
    });

    app.post('/uploads/:uploadId/complete', async (req) => {
      const playerId = requirePlayer(ctx, req);
      const upload = await uploads.complete(playerId, parse(params, req.params).uploadId);
      req.log.info({ uploadId: upload.uploadId, playerId }, 'upload completed');
      return upload;
    });

    app.delete('/uploads/:uploadId', async (req, reply) => {
      await uploads.cancel(requirePlayer(ctx, req), parse(params, req.params).uploadId);
      return reply.code(204).send();
    });

    app.get('/uploads/:uploadId/photo', async (req, reply) => {
      const playerId = isAdmin(ctx, req) ? null : requirePlayer(ctx, req);
      const photo = uploads.photo(playerId, parse(params, req.params).uploadId);
      return reply
        .type(photo.contentType)
        .header('content-length', photo.size)
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private')
        .send(createReadStream(photo.path));
    });
  };
}
