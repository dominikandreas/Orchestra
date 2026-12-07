import { encrypt, decrypt } from './key.js';
import type { Row } from './runtime.js';

function hydrateMcpServer(row: Row): Row {
 if (typeof row.envEncrypted === 'string') {
  const { envEncrypted, ...rest } = row;
  try {
   const decrypted = decrypt(envEncrypted);
   if (decrypted && typeof decrypted === 'object' && !Array.isArray(decrypted)) {
    return { ...rest, env: decrypted };
   }
  } catch {}
  return rest;
 }
 return row;
}

export function deserializeRow(kind: string, jsonText: string): Row {
 const row = JSON.parse(jsonText) as Row;
 return kind === 'mcpServers' ? hydrateMcpServer(row) : row;
}

export function serializeRow(kind: string, row: Row): string {
 if (kind === 'mcpServers') {
  const { env, envEncrypted: _ignored, ...rest } = row;
  if (env && typeof env === 'object' && !Array.isArray(env)) {
   return JSON.stringify({ ...rest, envEncrypted: encrypt(env) });
  }
  return JSON.stringify(rest);
 }
 return JSON.stringify(row);
}
