import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { AppError } from './errors.ts';
import { sha256 } from './ids.ts';

const digest = (value: string) => createHash('sha256').update(value).digest();

export function isAdmin({ config }: Context, req: FastifyRequest): boolean {
  const key = req.headers['x-admin-key'];
  return typeof key === 'string' && timingSafeEqual(digest(key), digest(config.ADMIN_API_KEY));
}

export function requireAdmin(ctx: Context, req: FastifyRequest): void {
  if (!isAdmin(ctx, req))
    throw new AppError(401, 'UNAUTHORIZED', 'A valid X-Admin-Key is required');
}

/** The player's identity comes from the bearer token, never from the request body. */
export function requirePlayer({ db }: Context, req: FastifyRequest): string {
  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  const player =
    token && db.get<{ id: string }>('SELECT id FROM players WHERE token_hash = ?', sha256(token));
  if (!player) throw new AppError(401, 'UNAUTHORIZED', 'A valid player bearer token is required');
  return player.id;
}
