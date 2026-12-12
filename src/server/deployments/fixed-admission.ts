// A single budget for the fixed preview listener, shared by every capability
// and instance of a deployment. Limits do not reset on Settings changes.
const limits = { globalActive: 24, deploymentActive: 8, globalStarts: 120, deploymentStarts: 40, windowMs: 10_000 };

type Transport = { close(): Promise<void> };

export function createFixedRelayPool(budget = limits, now = () => performance.now()) {
  const active = new Map<string, number>();
  const recent = new Map<string, number>();
  // Bounded by globalStarts. Expired entries (including idle deployment IDs)
  // are pruned on admission; rejected requests never add entries or queue.
  const starts: { id: string; at: number }[] = [];
  let running = 0;
  function decrement(counts: Map<string, number>, id: string) {
    const count = counts.get(id)!;
    if (count === 1) counts.delete(id);
    else counts.set(id, count - 1);
  }

  return {
    start<T extends Transport>(id: string, open: () => T) {
      const at = now();
      while (starts.length && at - starts[0].at >= budget.windowMs) decrement(recent, starts.shift()!.id);
      if (running >= budget.globalActive || (active.get(id) ?? 0) >= budget.deploymentActive ||
          starts.length >= budget.globalStarts || (recent.get(id) ?? 0) >= budget.deploymentStarts) return;
      starts.push({ id, at });
      recent.set(id, (recent.get(id) ?? 0) + 1);
      active.set(id, (active.get(id) ?? 0) + 1);
      running++;
      const release = () => { running--; decrement(active, id); };
      let transport: T;
      try {
        transport = open();
      } catch (error) {
        // Synchronous spawn failure means no process was returned. Count it
        // against the start budget nevertheless, so failure cannot spin Docker.
        release();
        throw error;
      }
      let cleanup: Promise<void> | undefined;
      return { transport, close: () => cleanup ??= transport.close().then(release) };
    }
  };
}
