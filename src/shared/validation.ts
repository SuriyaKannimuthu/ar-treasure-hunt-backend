import { z } from 'zod';
import { AppError } from './errors.ts';

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new AppError(
    400,
    'VALIDATION_ERROR',
    'Request is invalid',
    result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  );
}

export const id = z.string().min(1).max(100);
export const name = z.string().trim().min(1).max(200);
export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);
export const metadata = z
  .record(z.string(), z.unknown())
  .refine((m) => JSON.stringify(m).length <= 8192, 'metadata must be at most 8 KB of JSON');

export const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
