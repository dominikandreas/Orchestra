import { describe, expect, test } from 'bun:test';
const { createFixedRelayPool } = await import('../src/server/deployments/fixed-admission.js');

const limits = { globalActive: 3, deploymentActive: 2, globalStarts: 7, deploymentStarts: 3, windowMs: 100 };

function fixture() {
  let now = 0;
  const pool = createFixedRelayPool(limits, () => now);
  let starts = 0;
  let stops = 0;
  function open() {
    starts++;
    const cleanup = Promise.withResolvers<void>();
    return { confirmExit: cleanup.resolve, close: () => { stops++; return cleanup.promise; } };
  }
  return { pool, open, moveClock: (to: number) => { now = to; }, starts: () => starts, stops: () => stops };
}

describe('fixed preview relay admission', () => {
  test('sheds excess work at the per-deployment and global ceilings without queuing', async () => {
    const { pool, open, starts, stops } = fixture();
    const a1 = pool.start('a', open)!;
    const a2 = pool.start('a', open)!;
    expect(pool.start('a', open)).toBeUndefined();
    const b = pool.start('b', open)!;
    expect(pool.start('c', open)).toBeUndefined();
    expect(starts()).toBe(3);

    const disconnect = a1.close();
    const timeout = b.close();
    expect(a1.close()).toBe(disconnect);
    expect(stops()).toBe(2);
    expect(pool.start('a', open)).toBeUndefined();
    expect(pool.start('c', open)).toBeUndefined();
    a1.transport.confirmExit();
    await disconnect;
    expect(starts()).toBe(3); // no queued request ran on release
    const a3 = pool.start('a', open)!;
    expect(a3).toBeDefined();
    expect(pool.start('c', open)).toBeUndefined();
    b.transport.confirmExit();
    await timeout;
    const c = pool.start('c', open)!;
    expect(c).toBeDefined();
    for (const lease of [a2, a3, c]) {
      lease.transport.confirmExit();
      await lease.close();
    }
  });

  test('bounds churn after successful cleanup and synchronous spawn failure', async () => {
    const { pool, open, moveClock, starts } = fixture();
    const run = async (id: string) => {
      const a = pool.start(id, open)!;
      expect(a).toBeDefined();
      a.transport.confirmExit();
      await a.close();
    };
    for (let i = 0; i < limits.deploymentStarts; i++) {
      expect(() => pool.start('a', () => { throw Error('spawn failed'); })).toThrow('spawn failed');
    }
    expect(pool.start('a', open)).toBeUndefined();
    for (const id of ['b', 'c', 'd', 'e']) await run(id);
    moveClock(99);
    expect(pool.start('fresh', open)).toBeUndefined();
    expect(starts()).toBe(4);
    moveClock(100);
    await run('a');
    await run('fresh');
    expect(starts()).toBe(6);
  });
});
