import { all } from './records.js';
import { decrypt } from './key.js';
import { refreshExternalCaches } from './caches.js';

let secretsCache: string[] | null = null;
let redactPatternsCache: string[] | null = null;

export function invalidateSecretsCache() {
 secretsCache = null;
 redactPatternsCache = null;
}

export function expandSecretVariants(secrets: string[], includeRaw: boolean): string[] {
 const variants = new Set<string>();
 for (const s of secrets) {
  if (!s) continue;
  if (includeRaw) variants.add(s);
  const jsonEscaped = JSON.stringify(s).slice(1, -1);
  const slashEscaped = jsonEscaped.replace(/\//g, '\\/');
  const doubleEscaped = JSON.stringify(jsonEscaped).slice(1, -1);
  const doubleSlashEscaped = JSON.stringify(slashEscaped).slice(1, -1);
  variants.add(jsonEscaped);
  variants.add(slashEscaped);
  variants.add(doubleEscaped);
  variants.add(doubleSlashEscaped);
 }
 // Sort longest-first so shorter secret prefixes never mask longer secret tails during replacement.
 return [...variants].sort((a, b) => b.length - a.length);
}

function buildSecretsCache(): { secrets: string[]; patterns: string[] } {
 const raw: string[] = [];
 for (const c of all('connections')) {
  if (!c.secret) continue;
  try {
   const secret = decrypt(c.secret);
   for (const k of ['key', 'access', 'refresh']) {
    if (typeof secret[k] === 'string' && secret[k].length > 7) raw.push(secret[k]);
   }
  } catch {}
 }
 for (const s of all('mcpServers')) {
  const env = s.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) continue;
  for (const [key, val] of Object.entries(env)) {
   if (typeof val !== 'string') continue;
   if (val.length > 7) raw.push(val);
   const trimmed = val.trim();
   const authMatch = /^(?:Bearer|token|Basic)\s+(\S+)$/i.exec(trimmed);
   let bare: string | undefined;
   if (authMatch && authMatch[1].length > 7) {
    raw.push(authMatch[1]);
    if (!/^Basic\s+/i.test(trimmed)) bare = authMatch[1];
   }
   const upperKey = key.toUpperCase();
   if (!bare && (upperKey === 'GITHUB_PERSONAL_ACCESS_TOKEN' || upperKey === 'GITHUB_TOKEN') && trimmed.length > 7) {
    bare = trimmed;
   }
   if (bare && bare.length > 7) {
    raw.push(Buffer.from('x-access-token:' + bare, 'utf8').toString('base64'));
    raw.push(Buffer.from(':' + bare, 'utf8').toString('base64'));
   }
  }
 }
 for (const setting of all('settings')) {
  if (setting.id === 'updates' && setting.tokenEnc) {
   try {
    const dec = decrypt(setting.tokenEnc);
    if (typeof dec?.token === 'string' && dec.token.length > 7) raw.push(dec.token);
   } catch {}
  }
 }
 if (typeof process.env.ORCHESTRA_UPDATE_TOKEN === 'string' && process.env.ORCHESTRA_UPDATE_TOKEN.length > 7) {
  raw.push(process.env.ORCHESTRA_UPDATE_TOKEN);
 }
 const secrets = [...new Set(raw)].sort((a, b) => b.length - a.length);
 const patterns = expandSecretVariants(secrets, true);
 secretsCache = secrets;
 redactPatternsCache = patterns;
 return { secrets, patterns };
}

export function collectSecrets(): string[] {
 refreshExternalCaches();
 return [...(secretsCache ?? buildSecretsCache().secrets)];
}

export function redactText(input: string, secrets: string[]): string {
 let text = input;
 for (const v of expandSecretVariants(secrets, true)) {
  if (text.includes(v)) text = text.split(v).join('[REDACTED]');
 }
 return text;
}

export function redact(value: any): any {
 refreshExternalCaches();
 const patterns = redactPatternsCache ?? buildSecretsCache().patterns;
 const seen = new WeakMap<object, any>();
 const mask = (text: string): string => {
  text = text.replace(/omcp_[A-Za-z0-9_-]{43}/g, '[REDACTED]');
  for (const p of patterns) if (text.includes(p)) text = text.split(p).join('[REDACTED]');
  return text;
 };
 const walk = (item: any): any => {
  if (typeof item === 'string') return mask(item);
  if (!item || typeof item !== 'object') return item;
  if (seen.has(item)) return seen.get(item);
  const result: any = Array.isArray(item) ? [] : {};
  seen.set(item, result);
  for (const [key, val] of Object.entries(item)) {
   const masked = mask(key);
   let target = masked;
   // Distinct keys can collapse after masking. Preserve both values without
   // restoring either secret, including when a literal suffixed key exists.
   let suffix = 2;
   while (Object.hasOwn(result, target)) target = `${masked} (${suffix++})`;
   Object.defineProperty(result, target, { value: walk(val), enumerable: true, writable: true, configurable: true });
  }
  return result;
 };
 return walk(value);
}
