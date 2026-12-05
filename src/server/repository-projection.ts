import type { Row } from './store.js';

// Legacy records may predate remote URL validation. Never echo suspicious
// locations, even to administrators; they can replace the source explicitly.
export function safeRepository(repo: Row): Row {
 const source = repo.source;
 if (typeof source !== 'string') return { ...repo, source: '[Redacted repository source]' };
 let safe = true;
 if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
  try {
   const url = new URL(source);
   safe = (url.protocol === 'https:' || url.protocol === 'ssh:') && !url.password &&
    (url.protocol === 'ssh:' || !url.username) && !url.search && !url.hash;
  } catch { safe = false; }
 } else if (/[?#@]/.test(source)) {
  // Allow the conventional SSH scp syntax, but not arbitrary userinfo or
  // query-like suffixes whose meaning varies across Git transports.
  safe = /^git@[a-z0-9.-]+:[^@?#]+$/i.test(source);
 }
 return safe ? { ...repo } : { ...repo, source: '[Redacted repository source]' };
}
