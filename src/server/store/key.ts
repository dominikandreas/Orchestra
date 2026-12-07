import { readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { dataDir, storeReadOnly } from './runtime.js';

export function ensureMasterKey(filePath: string): Buffer {
  if (storeReadOnly) { const k = readFileSync(filePath); if (k.length !== 32) throw Error('Invalid master key length'); return k; }
 // Publish only a fully written key: creating the final pathname before writing
 // lets another process read an empty or partially written key at startup.
 const temporary = `${filePath}.${randomUUID()}.tmp`;
 try {
  writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: 'wx' });
  try { linkSync(temporary, filePath); }
  catch (err: any) { if (err?.code !== 'EEXIST') throw err; }
 } finally {
  try { unlinkSync(temporary); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; }
 }
 const key = readFileSync(filePath);
 if (key.length !== 32) throw Error('Invalid master key length');
 return key;
}

const key = ensureMasterKey(join(dataDir, 'master.key'));

export function encrypt(value: any) {
 const iv = randomBytes(12);
 const c = createCipheriv('aes-256-gcm', key, iv);
 const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
 return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

export function decrypt(value: string) {
 const b = Buffer.from(value, 'base64');
 const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
 d.setAuthTag(b.subarray(12, 28));
 return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}

export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
