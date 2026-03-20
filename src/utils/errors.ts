export class AppError extends Error {
  statusCode: number;
  errorCode: string;
  warnings: string[];

  constructor(
    statusCode: number,
    errorCode: string,
    message: string,
    warnings: string[] = [],
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.warnings = warnings;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
