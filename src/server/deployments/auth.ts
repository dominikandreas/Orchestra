import type http from 'node:http';
import { randomBytes } from 'node:crypto';
import { canOperate, type Row } from '../store.js';
import { ISOLATED_PATH_PREFIX } from '../preview-origin.js';

export function stripOrchestraCookies(header?: string): string | undefined {
  if (!header) return undefined;
  const kept = header
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c && !c.toLowerCase().startsWith('relay_') && !c.toLowerCase().startsWith('orchestra_') && !/^(?:__host-)?orch_pv2_/i.test(c));
  return kept.length ? kept.join('; ') : undefined;
}

export function isAuthorizedForDeploymentUser(u: Row | undefined, p: Row): boolean {
  return Boolean(u && !u.disabled && (['owner', 'admin'].includes(u.role) || (u.projects || []).includes(p.projectId)));
}

export function isAuthorizedForConsoleUser(u: Row | undefined, c: Row): boolean {
  return Boolean(u && !u.disabled && c.projectId && canOperate(u, c.projectId));
}

function renderOpenPage(kind: 'deployment' | 'console', nonce: string): string {
  const labelName = kind;
  const capLabel = kind === 'console' ? 'Console' : 'Deployment';
  const claimUrl = `${ISOLATED_PATH_PREFIX}/claim`;

  return `<!doctype html>
<html>
<head>
 <meta charset="utf-8">
 <meta name="viewport" content="width=device-width, initial-scale=1">
 <title>Opening ${labelName} · Orchestra</title>
 <style nonce="${nonce}">
  body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f141c; color: #f0f6fc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 32px; max-width: 400px; text-align: center; }
  h1 { font-size: 18px; margin: 0 0 8px; font-weight: 600; }
  p { font-size: 14px; color: #8b949e; margin: 0; line-height: 1.5; }
  .spinner { width: 24px; height: 24px; border: 3px solid #30363d; border-top-color: #58a6ff; border-radius: 50%; animation: spin 0.8s linear infinite; margin: 0 auto 16px; }
  @keyframes spin { to { transform: rotate(360deg); } }
 </style>
</head>
<body>
 <div class="card" id="open-card" data-claim-url="${claimUrl}" data-target-url="/" data-missing-msg="Missing ${labelName} token. Open a fresh link from the Orchestra dashboard." data-expired-msg="${capLabel} link expired or unauthorized. Open a fresh link from Orchestra.">
  <div class="spinner" id="sp"></div>
  <h1>Opening ${labelName}</h1>
  <p id="msg">Connecting to your ${labelName} container…</p>
 </div>
 <script nonce="${nonce}">
  (function () {
   var card = document.getElementById('open-card');
   var sp = document.getElementById('sp');
   var msg = document.getElementById('msg');
   var t = location.hash.slice(1);
   if (location.hash) history.replaceState(null, '', location.pathname + location.search);
   if (!t) {
    sp.style.display = 'none';
    msg.textContent = card.dataset.missingMsg || '';
    return;
   }
   fetch(card.dataset.claimUrl, { method: 'POST', body: t }).then(function (r) {
    if (r.ok) location.replace(card.dataset.targetUrl);
    else {
     sp.style.display = 'none';
     msg.textContent = card.dataset.expiredMsg || '';
    }
   }).catch(function () {
    sp.style.display = 'none';
    msg.textContent = 'Could not reach Orchestra server.';
   });
  })();
 </script>
</body>
</html>`;
}

export function sendOpenPageResponse(
  res: http.ServerResponse,
  kind: 'deployment' | 'console'
) {
  const nonce = randomBytes(16).toString('base64');
  const html = renderOpenPage(kind, nonce);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
  });
  res.end(html);
}

export function sendPlainError(res: http.ServerResponse, statusCode: number, message: string) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
  });
  res.end(message);
}
