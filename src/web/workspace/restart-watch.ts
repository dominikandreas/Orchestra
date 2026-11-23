/**
 * Poll `/api/health` after an Orchestra deployment activation or rollback approval
 * and reload the page once the restarted instance responds cleanly.
 */
export function startRestartWatch(onRestarted?: () => void): () => void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return () => {};
  }
  let sawDown = false;
  let attempts = 0;
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped) return;
    attempts += 1;
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (!res.ok) {
        sawDown = true;
      } else if (sawDown) {
        stopped = true;
        clearInterval(timer);
        onRestarted?.();
        try {
          window.location.reload();
        } catch {}
        return;
      }
    } catch {
      sawDown = true;
    }
    if (attempts >= 45) {
      stopped = true;
      clearInterval(timer);
    }
  }, 800);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
