export function formatResetCountdown(resetAt?: string | null, resetAfterSeconds?: number | null, now = Date.now()) {
  const parsed = Date.parse(resetAt ?? '');
  const end = Number.isFinite(parsed) ? parsed : now + (resetAfterSeconds ?? NaN) * 1000;
  if (!Number.isFinite(end)) return '';
  if (end <= now) return 'Reset due';
  const minutes = Math.ceil((end - now) / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const delta = days ? `${days}d ${hours % 24}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
  const date = new Date(end);
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const day = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  return `resets in ${delta} · ${days ? day + ', ' : ''}${time}`;
}

export function formatUpdatedAgo(fetchedAt: string, now = Date.now()) {
  const minutes = Math.floor((now - Date.parse(fetchedAt)) / 60000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

const pinKey = (id: string) => `orchestra.usage.pins.${id}`;
export function pinnedBuckets(id: string): string[] {
  try {
    const pins = JSON.parse(localStorage.getItem(pinKey(id)) ?? '[]');
    if (Array.isArray(pins)) return pins.filter(p => typeof p === 'string');
  } catch { /* Storage may be disabled. */ }
  return [];
}
export function savePins(id: string, pins: string[]) {
  try { localStorage.setItem(pinKey(id), JSON.stringify(pins)); } catch { /* Keep in-memory pins. */ }
}
