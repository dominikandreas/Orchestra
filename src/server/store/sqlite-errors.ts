export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errcode?: unknown; errno?: unknown; code?: unknown };
  const numeric = typeof e.errcode === 'number' ? e.errcode : typeof e.errno === 'number' ? e.errno : undefined;
  if (typeof numeric === 'number' && (numeric & 0xff) === 5) return true;
  return typeof e.code === 'string' && e.code.startsWith('SQLITE_BUSY');
}
