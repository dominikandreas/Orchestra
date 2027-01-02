import { test, describe } from 'bun:test';
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import vm from 'node:vm';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const REPO_ROOT = resolve(import.meta.dir, '..');
const PUBLIC_DIR = join(REPO_ROOT, 'public');

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function parsePngInfo(buf: Buffer) {
  assert.ok(buf.length >= 33, 'PNG buffer too small');
  assert.deepEqual(buf.subarray(0, 8), PNG_SIGNATURE, 'Invalid PNG signature');
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', 'First chunk must be IHDR');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];

  // Collect IDAT payloads to inspect pixels when needed
  const idatChunks: Buffer[] = [];
  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IDAT') idatChunks.push(data);
    offset += 12 + length;
    if (type === 'IEND') break;
  }

  return { width, height, bitDepth, colorType, idat: Buffer.concat(idatChunks) };
}

function decodePngRgbPixels(buf: Buffer) {
  const info = parsePngInfo(buf);
  assert.equal(info.bitDepth, 8);
  assert.ok(info.colorType === 2 || info.colorType === 6, `Unexpected PNG colorType ${info.colorType}`);
  const channels = info.colorType === 2 ? 3 : 4;
  const raw = inflateSync(info.idat);
  const stride = info.width * channels + 1;
  assert.equal(raw.length, stride * info.height);
  const getPixel = (x: number, y: number): [number, number, number, number] => {
    const rowStart = y * stride;
    assert.equal(raw[rowStart], 0, 'Expected PNG filter type 0');
    const off = rowStart + 1 + x * channels;
    return [raw[off], raw[off + 1], raw[off + 2], channels === 4 ? raw[off + 3] : 255];
  };
  return { ...info, getPixel };
}

describe('PWA Core: Manifest & Icons', () => {
  test('public/manifest.webmanifest has valid metadata, icons, and shortcuts', async () => {
    const raw = await readFile(join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8');
    const manifest = JSON.parse(raw);

    assert.equal(manifest.id, '/');
    assert.equal(manifest.name, 'Orchestra');
    assert.equal(manifest.short_name, 'Orchestra');
    assert.equal(
      manifest.description,
      'Workspace for orchestrating AI agents, changes, deployments, and consoles'
    );
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.background_color, '#0b0d11');
    assert.equal(manifest.theme_color, '#0b0d11');

    assert.ok(Array.isArray(manifest.icons), 'icons must be an array');
    const bySrc = new Map<string, any>(manifest.icons.map((i: any) => [i.src, i]));

    assert.deepEqual(bySrc.get('/icon-192.png'), {
      src: '/icon-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any'
    });
    assert.deepEqual(bySrc.get('/icon-512.png'), {
      src: '/icon-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any'
    });
    assert.deepEqual(bySrc.get('/icon-maskable-192.png'), {
      src: '/icon-maskable-192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'maskable'
    });
    assert.deepEqual(bySrc.get('/icon-maskable-512.png'), {
      src: '/icon-maskable-512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable'
    });
    const svgIcon = bySrc.get('/favicon.svg');
    assert.ok(svgIcon, '/favicon.svg icon entry missing');
    assert.equal(svgIcon.sizes, 'any');
    assert.equal(svgIcon.type, 'image/svg+xml');

    assert.ok(Array.isArray(manifest.shortcuts), 'shortcuts must be an array');
    const shortcutUrls = new Map<string, string>(
      manifest.shortcuts.map((s: any) => [s.name, s.url])
    );
    assert.equal(shortcutUrls.get('Home'), '/');
    assert.equal(shortcutUrls.get('Changes'), '/changes');
    assert.equal(shortcutUrls.get('Task Runs'), '/sessions');
    assert.equal(shortcutUrls.get('Consoles'), '/consoles');
    assert.equal(shortcutUrls.get('Deployments'), '/deployments');
  });

  test('icon files have valid PNG signatures, exact dimensions, opaque apple-touch-icon, maskable safe zone, and valid SVG', async () => {
    const svg = await readFile(join(PUBLIC_DIR, 'favicon.svg'), 'utf8');
    assert.ok(svg.includes('<svg'), 'favicon.svg must contain <svg');
    assert.ok(svg.includes('#5e6ad2'), 'favicon.svg must include Orchestra accent color');
    assert.ok(svg.includes('#0b0d11'), 'favicon.svg must include Orchestra dark background color');

    const expectedPngs: Array<{ file: string; size: number; opaque?: boolean; maskable?: boolean }> = [
      { file: 'apple-touch-icon.png', size: 180, opaque: true },
      { file: 'icon-192.png', size: 192 },
      { file: 'icon-512.png', size: 512 },
      { file: 'icon-maskable-192.png', size: 192, opaque: true, maskable: true },
      { file: 'icon-maskable-512.png', size: 512, opaque: true, maskable: true }
    ];

    for (const spec of expectedPngs) {
      const buf = await readFile(join(PUBLIC_DIR, spec.file));
      const decoded = decodePngRgbPixels(buf);
      assert.equal(decoded.width, spec.size, `${spec.file} width mismatch`);
      assert.equal(decoded.height, spec.size, `${spec.file} height mismatch`);

      if (spec.opaque) {
        // Must have no transparent corners (all corners opaque #0b0d11)
        const corners: Array<[number, number]> = [
          [0, 0],
          [spec.size - 1, 0],
          [0, spec.size - 1],
          [spec.size - 1, spec.size - 1]
        ];
        for (const [cx, cy] of corners) {
          const [r, g, b, a] = decoded.getPixel(cx, cy);
          assert.equal(a, 255, `${spec.file} corner (${cx},${cy}) must be opaque`);
          assert.deepEqual([r, g, b], [0x0b, 0x0d, 0x11], `${spec.file} corner must use #0b0d11`);
        }
      }

      if (spec.maskable) {
        // Every pixel outside the inner 80% safe-zone circle (radius 0.4 * size from center) must be background #0b0d11
        const center = spec.size / 2;
        const safeRadius = spec.size * 0.4;
        for (let y = 0; y < spec.size; y += 2) {
          for (let x = 0; x < spec.size; x += 2) {
            const dist = Math.hypot(x + 0.5 - center, y + 0.5 - center);
            if (dist > safeRadius) {
              const [r, g, b, a] = decoded.getPixel(x, y);
              assert.equal(a, 255, `${spec.file} bleed pixel (${x},${y}) must be opaque`);
              assert.deepEqual(
                [r, g, b],
                [0x0b, 0x0d, 0x11],
                `${spec.file} foreground leaked outside 80% safe zone at (${x},${y})`
              );
            }
          }
        }
      }
    }
  });

  test('index.html includes all required PWA meta tags, icon links, manifest link, and entrypoint', async () => {
    const html = await readFile(join(REPO_ROOT, 'index.html'), 'utf8');

    assert.match(html, /<meta\s+name="viewport"\s+content="width=device-width,\s*initial-scale=1\.0,\s*viewport-fit=cover"\s*\/?>/i);
    assert.match(html, /<meta\s+name="theme-color"\s+content="#0b0d11"\s*\/?>/i);
    assert.match(html, /<meta\s+name="apple-mobile-web-app-capable"\s+content="yes"\s*\/?>/i);
    assert.match(html, /<meta\s+name="mobile-web-app-capable"\s+content="yes"\s*\/?>/i);
    assert.match(html, /<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content="black-translucent"\s*\/?>/i);
    assert.match(html, /<meta\s+name="apple-mobile-web-app-title"\s+content="Orchestra"\s*\/?>/i);
    assert.match(html, /<meta\s+name="application-name"\s+content="Orchestra"\s*\/?>/i);

    assert.match(html, /<link\s+rel="manifest"\s+href="\/manifest\.webmanifest"\s*\/?>/i);
    assert.match(html, /<link\s+[^>]*href="\/favicon\.svg"[^>]*\/?>/i);
    assert.match(html, /<link\s+[^>]*href="\/icon-192\.png"[^>]*\/?>/i);
    assert.match(html, /<link\s+rel="apple-touch-icon"\s+sizes="180x180"\s+href="\/apple-touch-icon\.png"\s*\/?>/i);
    assert.match(html, /<script\s+type="module"\s+src="\/src\/web\/main\.tsx"\s*><\/script>/i);
  });
});

describe('PWA Core: Server Headers, CSP & Cache-Control', () => {
  test('app.ts serves manifest, sw.js, icons, and SPA routes with required headers and CSP', async () => {
    const { root: dir } = await createTempRoot('relay-pwa-app-');
    const store = await import('../src/server/store.js');
    const { createApp } = await import('../src/server/app.js');

    await mkdir(join(dir, 'dist'), { recursive: true });
    await cp(PUBLIC_DIR, join(dir, 'dist'), { recursive: true });
    await writeFile(
      join(dir, 'dist', 'index.html'),
      '<!doctype html><html><head><title>Orchestra</title></head><body><div id="root"></div></body></html>'
    );

    const cwd = process.cwd();
    let app: any;
    try {
      process.chdir(dir);
      app = await createApp();
    } finally {
      process.chdir(cwd);
    }

    try {
      const swRes = await app.inject({ method: 'GET', url: '/sw.js' });
      assert.equal(swRes.statusCode, 200);
      assert.equal(swRes.headers['content-type'], 'application/javascript; charset=utf-8');
      assert.equal(swRes.headers['cache-control'], 'no-cache, no-store, must-revalidate');
      const swCsp = String(swRes.headers['content-security-policy'] || '');
      assert.match(swCsp, /manifest-src 'self'/);
      assert.match(swCsp, /worker-src 'self'/);
      assert.match(swCsp, /default-src 'self'/);
      assert.match(swCsp, /script-src 'self'/);
      assert.match(swCsp, /frame-ancestors 'none'/);

      const manifestRes = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
      assert.equal(manifestRes.statusCode, 200);
      assert.equal(manifestRes.headers['content-type'], 'application/manifest+json; charset=utf-8');
      assert.equal(manifestRes.headers['cache-control'], 'no-cache');
      const parsedManifest = JSON.parse(manifestRes.body);
      assert.equal(parsedManifest.name, 'Orchestra');

      const iconRes = await app.inject({ method: 'GET', url: '/icon-192.png' });
      assert.equal(iconRes.statusCode, 200);
      assert.ok(String(iconRes.headers['content-type'] || '').includes('image/png'));
      assert.deepEqual(iconRes.rawPayload.subarray(0, 8), PNG_SIGNATURE);

      const svgRes = await app.inject({ method: 'GET', url: '/favicon.svg' });
      assert.equal(svgRes.statusCode, 200);
      assert.ok(String(svgRes.headers['content-type'] || '').includes('image/svg+xml'));

      const rootRes = await app.inject({ method: 'GET', url: '/' });
      assert.equal(rootRes.statusCode, 200);
      assert.equal(rootRes.headers['cache-control'], 'no-cache');
      assert.match(String(rootRes.headers['content-security-policy'] || ''), /manifest-src 'self'; worker-src 'self'/);

      const indexRes = await app.inject({ method: 'GET', url: '/index.html' });
      assert.equal(indexRes.statusCode, 200);
      assert.equal(indexRes.headers['cache-control'], 'no-cache');

      const spaRes = await app.inject({ method: 'GET', url: '/changes/cr-42' });
      assert.equal(spaRes.statusCode, 200);
      assert.equal(spaRes.headers['cache-control'], 'no-cache');
      assert.ok(spaRes.body.includes('<div id="root"></div>'));
    } finally {
      await app.close();
      await cleanupTempRoot(dir, store.db);
    }
  });
});

describe('PWA Core: Service Worker Behavior & Security Boundaries', () => {
  async function loadServiceWorkerHarness(fetchImpl: (req: Request) => Promise<Response>) {
    const swSource = await readFile(join(PUBLIC_DIR, 'sw.js'), 'utf8');
    const listeners = new Map<string, Array<(event: any) => void>>();
    const cacheStore = new Map<string, Map<string, Response>>();
    let skipWaitingCalled = false;
    let claimCalled = false;

    const cachesMock = {
      async open(name: string) {
        let bucket = cacheStore.get(name);
        if (!bucket) {
          bucket = new Map<string, Response>();
          cacheStore.set(name, bucket);
        }
        return {
          async match(req: Request | string) {
            const key = typeof req === 'string' ? req : req.url;
            const hit = bucket!.get(key);
            return hit ? hit.clone() : undefined;
          },
          async put(req: Request | string, res: Response) {
            const key = typeof req === 'string' ? req : req.url;
            bucket!.set(key, res.clone());
          }
        };
      },
      async keys() {
        return Array.from(cacheStore.keys());
      },
      async delete(name: string) {
        return cacheStore.delete(name);
      }
    };

    const selfObj: any = {
      location: { origin: 'https://orchestra.test' },
      addEventListener(type: string, fn: (event: any) => void) {
        const list = listeners.get(type) || [];
        list.push(fn);
        listeners.set(type, list);
      },
      skipWaiting() {
        skipWaitingCalled = true;
        return Promise.resolve();
      },
      clients: {
        claim() {
          claimCalled = true;
          return Promise.resolve();
        }
      }
    };

    const context = vm.createContext({
      self: selfObj,
      caches: cachesMock,
      fetch: fetchImpl,
      URL,
      Request,
      Response,
      Headers,
      Set,
      Promise
    });
    vm.runInContext(swSource, context, { filename: 'public/sw.js' });

    const dispatchFetch = (req: Request) => {
      let responded: Promise<Response> | undefined;
      const waits: Promise<unknown>[] = [];
      const event = {
        request: req,
        respondWith(p: Promise<Response> | Response) {
          responded = Promise.resolve(p);
        },
        waitUntil(p: Promise<unknown>) {
          waits.push(Promise.resolve(p));
        }
      };
      for (const fn of listeners.get('fetch') || []) fn(event);
      return { responded, waits };
    };

    const dispatchLifecycle = async (type: 'install' | 'activate') => {
      const waits: Promise<unknown>[] = [];
      const event = {
        waitUntil(p: Promise<unknown>) {
          waits.push(Promise.resolve(p));
        }
      };
      for (const fn of listeners.get(type) || []) fn(event);
      await Promise.all(waits);
    };

    const dispatchMessage = (data: any) => {
      for (const fn of listeners.get('message') || []) fn({ data });
    };

    return {
      cacheStore,
      dispatchFetch,
      dispatchLifecycle,
      dispatchMessage,
      wasSkipWaitingCalled: () => skipWaitingCalled,
      wasClaimCalled: () => claimCalled
    };
  }

  test('never intercepts /api/*, preview/deployment/console/__orchestra prefixes, /sw.js, /manifest.webmanifest, auth requests, POST, or cross-origin', async () => {
    let fetchCalls = 0;
    const sw = await loadServiceWorkerHarness(async () => {
      fetchCalls++;
      return new Response('ok', { status: 200 });
    });

    const bypassedRequests = [
      new Request('https://orchestra.test/api/health'),
      new Request('https://orchestra.test/api/stream', { headers: { Accept: 'text/event-stream' } }),
      new Request('https://orchestra.test/api/changes/123'),
      new Request('https://orchestra.test/deployment/11111111-1111-1111-1111-111111111111/'),
      new Request('https://orchestra.test/preview/11111111-1111-1111-1111-111111111111/index.js'),
      new Request('https://orchestra.test/console/11111111-1111-1111-1111-111111111111/'),
      new Request('https://orchestra.test/__orchestra/open'),
      new Request('https://orchestra.test/sw.js'),
      new Request('https://orchestra.test/manifest.webmanifest'),
      new Request('https://orchestra.test/assets/app.js', { headers: { Authorization: 'Bearer secret' } }),
      new Request('https://orchestra.test/assets/app.js', { method: 'POST' }),
      new Request('https://other-origin.example/assets/app.js')
    ];

    for (const req of bypassedRequests) {
      const { responded } = sw.dispatchFetch(req);
      assert.equal(responded, undefined, `SW must NOT intercept ${req.method} ${req.url}`);
    }
    assert.equal(fetchCalls, 0);
  });

  test('navigation is network-first without caching and falls back to 503 offline HTML with Retry button', async () => {
    let online = true;
    const sw = await loadServiceWorkerHarness(async () => {
      if (!online) throw new TypeError('Failed to fetch');
      return new Response('<!doctype html><html><body>Fresh App</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' }
      });
    });

    const navReq = new Request('https://orchestra.test/changes');
    Object.defineProperty(navReq, 'mode', { value: 'navigate' });

    const onlineDispatch = sw.dispatchFetch(navReq);
    assert.ok(onlineDispatch.responded, 'Navigation should be handled');
    const onlineRes = await onlineDispatch.responded!;
    assert.equal(onlineRes.status, 200);
    assert.ok((await onlineRes.text()).includes('Fresh App'));

    // Ensure index/navigation HTML was NOT stored in any cache bucket
    for (const bucket of sw.cacheStore.values()) {
      assert.equal(bucket.size, 0, 'Navigation HTML must never be cached');
    }

    online = false;
    const offlineDispatch = sw.dispatchFetch(navReq);
    assert.ok(offlineDispatch.responded, 'Offline navigation should return fallback');
    const offlineRes = await offlineDispatch.responded!;
    assert.equal(offlineRes.status, 503);
    assert.equal(offlineRes.headers.get('content-type'), 'text/html; charset=utf-8');
    const html = await offlineRes.text();
    assert.ok(html.includes('prefers-color-scheme: light'), 'Offline page must support light/dark styling');
    assert.ok(html.includes('Retry'), 'Offline page must include a Retry button');
  });

  test('caches static assets, prunes old cache buckets on activate, claims clients, and handles SKIP_WAITING', async () => {
    let networkCalls = 0;
    const sw = await loadServiceWorkerHarness(async () => {
      networkCalls++;
      const res = new Response('console.log("asset");', {
        status: 200,
        headers: { 'Content-Type': 'application/javascript' }
      });
      Object.defineProperty(res, 'type', { value: 'basic' });
      return res;
    });

    // Seed an obsolete cache bucket
    sw.cacheStore.set('orchestra-static-v0', new Map());
    await sw.dispatchLifecycle('install');
    await sw.dispatchLifecycle('activate');

    assert.ok(!sw.cacheStore.has('orchestra-static-v0'), 'Old cache bucket must be pruned on activate');
    assert.ok(sw.wasClaimCalled(), 'activate must call clients.claim()');

    // Static asset fetched once and served from cache on second request
    const assetReq = new Request('https://orchestra.test/index-abc123.js');
    const first = sw.dispatchFetch(assetReq);
    assert.ok(first.responded);
    const firstRes = await first.responded!;
    assert.equal(firstRes.status, 200);
    assert.equal(networkCalls, 1);

    const second = sw.dispatchFetch(assetReq);
    assert.ok(second.responded);
    const secondRes = await second.responded!;
    assert.equal(secondRes.status, 200);
    assert.equal(networkCalls, 1, 'Second static asset request should hit cache');

    // SKIP_WAITING postMessage
    assert.equal(sw.wasSkipWaitingCalled(), false);
    sw.dispatchMessage({ type: 'SKIP_WAITING' });
    assert.equal(sw.wasSkipWaitingCalled(), true);
  });
});

describe('PWA Core: Self-Release Packaging & Fingerprint', () => {
  test('releaseFingerprint includes public/ files and detects changes', async () => {
    const { root: dir } = await createTempRoot('relay-pwa-fp-');
    const store = await import('../src/server/store.js');
    const { releaseFingerprint } = await import('../src/server/self.js');

    try {
      const work = join(dir, 'release');
      await mkdir(join(work, 'src'), { recursive: true });
      await mkdir(join(work, 'public'), { recursive: true });
      await writeFile(join(work, 'package.json'), '{"name":"orchestra"}');
      await writeFile(join(work, 'bun.lock'), 'lock');
      await writeFile(join(work, 'src', 'index.ts'), 'export {};');
      await writeFile(join(work, 'public', 'manifest.webmanifest'), '{"name":"Orchestra"}');

      const d1 = await releaseFingerprint(work);
      await writeFile(join(work, 'public', 'manifest.webmanifest'), '{"name":"Orchestra Updated"}');
      const d2 = await releaseFingerprint(work);

      assert.notEqual(d1, d2, 'releaseFingerprint must detect changes in public/');
    } finally {
      await cleanupTempRoot(dir, store.db);
    }
  });

  test('registerSelf copies public/ into the self-source repository', async () => {
    const selfSrc = await readFile(join(REPO_ROOT, 'src', 'server', 'self.ts'), 'utf8');
    const fpSrc = await readFile(join(REPO_ROOT, 'scripts', 'release', 'fingerprint.mjs'), 'utf8');
    assert.match(selfSrc, /for \(const file of \[[^\]]*'public'[^\]]*\]\)/);
    assert.match(selfSrc, /scripts\/release\/fingerprint\.mjs/);
    assert.match(fpSrc, /\[[^\]]*'public'[^\]]*\]/);
  });
});
