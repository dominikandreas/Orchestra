export function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(Error(message), { statusCode });
}
