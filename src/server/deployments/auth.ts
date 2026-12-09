import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { touchConsoleLastUsed } from '../consoles.js';
import { all, canOperate, get, hash, put, token, transaction, type Row } from '../store.js';
import { touchDeploymentLastUsed, UUID_REGEX } from './lifecycle.js';

export function parseCookies(header?: string): Record<string, string> {
  if (!header) return {};
  const map: Record<string, string> = {};
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) map[k] = v.join('=');
  }
  return map;
}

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

export function authorizeDeploymentRequest(req: http.IncomingMessage, deploymentId?: string): Row | null {
  const cookies = parseCookies(req.headers.cookie);

  if (!deploymentId) {
    const secret = cookies['relay_deployment'] || cookies['relay_preview'];
    const grant = secret
      ? all('previewGrants').find(
          (g) => g.hash === hash(secret) && !g.host && !g.consoleId && Boolean(g.deploymentId || g.previewId) && g.expires > Date.now()
        )
      : undefined;
    const id = grant ? grant.deploymentId || grant.previewId : undefined;
    const p = id ? get('deployments', id) : undefined;
    const u = grant ? get('users', grant.userId) : undefined;
    if (!p || p.status !== 'running' || !isAuthorizedForDeploymentUser(u, p)) return null;
    touchDeploymentLastUsed(p);
    return p;
  }

  const p = get('deployments', deploymentId);
  if (!p || p.status !== 'running') return null;

  const secret = cookies[`relay_deployment_${deploymentId}`] || cookies[`relay_preview_${deploymentId}`] || cookies['relay_preview'];
  if (secret) {
    const g = all('previewGrants').find(
      (g) =>
        (g.deploymentId === deploymentId || g.previewId === deploymentId) &&
        !g.consoleId &&
        g.hash === hash(secret) &&
        !g.host &&
        g.expires > Date.now()
    );
    const u = g && get('users', g.userId);
    if (isAuthorizedForDeploymentUser(u, p)) {
      touchDeploymentLastUsed(p);
      return p;
    }
  }
  const rawAuth = req.headers.authorization?.replace(/^Bearer /, '');
  if (rawAuth) {
    const d = all('devices').find((d) => d.hash === hash(rawAuth));
    const u = d && get('users', d.userId);
    if (isAuthorizedForDeploymentUser(u, p)) {
      touchDeploymentLastUsed(p);
      return p;
    }
  }
  return null;
}

export function authorizeConsoleRequest(req: http.IncomingMessage, consoleId?: string): Row | null {
  const cookies = parseCookies(req.headers.cookie);

  if (!consoleId) {
    const secret = cookies['relay_console'];
    const grant = secret
      ? all('previewGrants').find(
          (g) => g.hash === hash(secret) && !g.host && Boolean(g.consoleId) && !g.deploymentId && !g.previewId && g.expires > Date.now()
        )
      : undefined;
    const c = grant?.consoleId ? get('consoles', grant.consoleId) : undefined;
    const u = grant ? get('users', grant.userId) : undefined;
    if (!c || c.status !== 'running' || typeof c.port !== 'number' || c.port <= 0 || !isAuthorizedForConsoleUser(u, c)) return null;
    touchConsoleLastUsed(c);
    return c;
  }

  const c = get('consoles', consoleId);
  if (!c || c.status !== 'running' || typeof c.port !== 'number' || c.port <= 0) return null;

  const secret = cookies[`relay_console_${consoleId}`];
  if (secret) {
    const g = all('previewGrants').find(
      (g) =>
        g.consoleId === consoleId &&
        !g.deploymentId &&
        !g.previewId &&
        g.hash === hash(secret) &&
        !g.host &&
        g.expires > Date.now()
    );
    const u = g && get('users', g.userId);
    if (isAuthorizedForConsoleUser(u, c)) {
      touchConsoleLastUsed(c);
      return c;
    }
  }
  const rawAuth = req.headers.authorization?.replace(/^Bearer /, '');
  if (rawAuth) {
    const d = all('devices').find((d) => d.hash === hash(rawAuth));
    const u = d && get('users', d.userId);
    if (isAuthorizedForConsoleUser(u, c)) {
      touchConsoleLastUsed(c);
      return c;
    }
  }
  return null;
}

export function authorizeDeployment(req: http.IncomingMessage, deploymentId: string): Row | null {
  return authorizeDeploymentRequest(req, deploymentId);
}

export function claimGrant(
  targetId: string | undefined,
  rawToken: string,
  isSecure = false,
  expectedKind?: 'deployment' | 'console'
): string[] | null {
  if (!rawToken) return null;
  // The token lookup, authorization check, and consumption must share one
  // SQLite write transaction. Otherwise two server processes can both read an
  // unclaimed grant before either updates it and each issue a valid session.
  const claimed = transaction(() => {
    const now = Date.now();
    const g = all('previewGrants').find((grant) => {
      if (grant.host || grant.claimed || grant.expires <= now || grant.hash !== hash(rawToken)) return false;
      const isConsoleGrant = Boolean(grant.consoleId) && !grant.deploymentId && !grant.previewId;
      const isDeploymentGrant = Boolean(grant.deploymentId || grant.previewId) && !grant.consoleId;
      if (expectedKind === 'console') {
        return isConsoleGrant && (!targetId || grant.consoleId === targetId);
      }
      if (expectedKind === 'deployment') {
        return isDeploymentGrant && (!targetId || grant.deploymentId === targetId || grant.previewId === targetId);
      }
      if (targetId) {
        return isDeploymentGrant && (grant.deploymentId === targetId || grant.previewId === targetId);
      }
      return isConsoleGrant || isDeploymentGrant;
    });
    if (!g) return null;

    if (g.consoleId && !g.deploymentId && !g.previewId) {
      const c = get('consoles', g.consoleId);
      const u = get('users', g.userId);
      if (!c || c.status !== 'running' || typeof c.port !== 'number' || c.port <= 0 || !isAuthorizedForConsoleUser(u, c)) {
        return null;
      }
      const sessionSecret = token();
      put('previewGrants', { ...g, hash: hash(sessionSecret), claimed: true, expires: Date.now() + 8 * 3600000 });
      return { kind: 'console' as const, id: c.id, secret: sessionSecret };
    }

    const id = g.deploymentId || g.previewId;
    const p = id && get('deployments', id);
    const u = get('users', g.userId);
    if (!p || p.status !== 'running' || !isAuthorizedForDeploymentUser(u, p)) return null;
    const sessionSecret = token();
    put('previewGrants', { ...g, hash: hash(sessionSecret), claimed: true, expires: Date.now() + 8 * 3600000 });
    return { kind: 'deployment' as const, id: p.id, secret: sessionSecret };
  });
  if (!claimed) return null;
  const sec = isSecure ? '; Secure' : '';
  if (claimed.kind === 'console') {
    if (targetId) {
      return [
        `relay_console_${claimed.id}=${claimed.secret}; Path=/; HttpOnly; SameSite=Lax${sec}`,
        `relay_active_console=${claimed.id}; Path=/; SameSite=Lax${sec}`,
        `relay_active_deployment=; Path=/; Max-Age=0; SameSite=Lax${sec}`,
        `relay_active_preview=; Path=/; Max-Age=0; SameSite=Lax${sec}`
      ];
    }
    return [
      `relay_console=${claimed.secret}; HttpOnly; SameSite=Strict; Path=/${sec}`,
      `relay_deployment=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${sec}`,
      `relay_preview=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${sec}`
    ];
  }
  if (targetId) {
    return [
      `relay_deployment_${claimed.id}=${claimed.secret}; Path=/; HttpOnly; SameSite=Lax${sec}`,
      `relay_preview_${claimed.id}=${claimed.secret}; Path=/; HttpOnly; SameSite=Lax${sec}`,
      `relay_active_deployment=${claimed.id}; Path=/; SameSite=Lax${sec}`,
      `relay_active_preview=${claimed.id}; Path=/; SameSite=Lax${sec}`,
      `relay_active_console=; Path=/; Max-Age=0; SameSite=Lax${sec}`
    ];
  }
  return [
    `relay_deployment=${claimed.secret}; HttpOnly; SameSite=Strict; Path=/${sec}`,
    `relay_preview=${claimed.secret}; HttpOnly; SameSite=Strict; Path=/${sec}`,
    `relay_console=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${sec}`
  ];
}

export function claimGrantToken(deploymentId: string, rawToken: string, isSecure = false): string[] | null {
  return claimGrant(deploymentId, rawToken, isSecure, 'deployment');
}

export function renderOpenPage(
  deploymentId: string | undefined,
  kind: 'deployment' | 'preview' | 'console' = 'deployment',
  nonce: string,
  paths?: { claim: string; target: string }
): string {
  if (deploymentId !== undefined && !UUID_REGEX.test(deploymentId)) {
    throw new Error(kind === 'console' ? 'Invalid console ID' : 'Invalid deployment ID');
  }
  const labelName = kind === 'console' ? 'console' : kind === 'preview' ? 'preview' : 'deployment';
  const capLabel = kind === 'console' ? 'Console' : kind === 'preview' ? 'Preview' : 'Deployment';
  const claimUrl = paths?.claim ?? (deploymentId ? `/${labelName}/${deploymentId}/claim` : '/claim');
  const targetUrl = paths?.target ?? (deploymentId ? `/${labelName}/${deploymentId}/` : '/');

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
 <div class="card" id="open-card" data-claim-url="${claimUrl}" data-target-url="${targetUrl}" data-missing-msg="Missing ${labelName} token. Open a fresh link from the Orchestra dashboard." data-expired-msg="${capLabel} link expired or unauthorized. Open a fresh link from Orchestra.">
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
  options: { deploymentId?: string; kind?: 'deployment' | 'preview' | 'console'; paths?: { claim: string; target: string } }
) {
  const nonce = randomBytes(16).toString('base64');
  const html = renderOpenPage(options.deploymentId, options.kind || 'deployment', nonce, options.paths);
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

export async function handleClaimRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deploymentId: string | undefined,
  isSecure: boolean,
  expectedKind?: 'deployment' | 'console'
) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 512) {
      res.writeHead(400);
      res.end();
      return;
    }
  }
  const cookies = claimGrant(deploymentId, body.trim(), isSecure, expectedKind);
  if (!cookies) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Unauthorized or expired');
    return;
  }
  res.setHeader('Set-Cookie', cookies);
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('ok');
}
