export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);

export const isDatabaseError = (err: unknown): err is Error & { errcode: number } =>
  err instanceof Error && 'code' in err && err.code === 'ERR_SQLITE_ERROR';

/** SQLITE_BUSY (5), including its extended codes. */
export const isBusy = (err: unknown): boolean => isDatabaseError(err) && (err.errcode & 0xff) === 5;

export const isMissingFile = (err: unknown): boolean =>
  err instanceof Error && 'code' in err && err.code === 'ENOENT';
