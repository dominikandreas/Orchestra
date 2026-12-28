// Deliberately no store import. Only the approved snapshot is loaded, in a separate host process.
import { pathToFileURL } from 'node:url';
import { assertCleanCheckout, updateCheckout } from './external-checkout.js';
// A server crash must not orphan a detached host mutation after its authorization monitor dies.
process.on('disconnect', () => {
  try {
    process.kill(-process.pid, 'SIGKILL');
  } catch {
    process.exit(1);
  }
});
function send(message: object) {
  return new Promise<void>((resolve, reject) => {
    if (!process.connected || !process.send) return resolve();
    process.send(message, (err: Error | null) => (err ? reject(err) : resolve()));
  });
}
try {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    if ((size += bytes.length) > 65536) throw Error('Input limit exceeded');
    chunks.push(bytes);
  }
  const { input, checkoutPaths, allowRollback = false } = JSON.parse(Buffer.concat(chunks).toString());
  const deploy = input.operation === 'deploy' || input.operation === 'rollback';
  if (deploy) for (const path of checkoutPaths) await assertCleanCheckout(path);
  const adapter = await import(pathToFileURL(process.argv[2]).href);
  if (typeof adapter.default !== 'function') throw Error('Connection must export a default function');
  const result = await adapter.default(
    Object.freeze(input),
    Object.freeze({
      updateCheckout(path: string) {
        if (!deploy) throw Error('Checkout updates require deploy');
        return updateCheckout(path, checkoutPaths, input.repository.path, input.revision, {
          allowRollback: allowRollback === true
        });
      },
      progress: (info: unknown) => send({ type: 'progress', info }),
      log: (stream: string, chunk: unknown) => send({ type: 'log', stream, chunk: String(chunk) })
    })
  );
  if (result !== undefined) {
    if (process.connected) await send({ type: 'result', data: result });
    else console.log(JSON.stringify(result));
  }
  process.exit(0);
} catch (e) {
  const message = String(e);
  console.error(message);
  await send({ type: 'error', message, code: (e as NodeJS.ErrnoException)?.code }).catch(() => {});
  process.exit(1);
}
