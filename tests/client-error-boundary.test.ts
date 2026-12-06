import { test } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createJsdomEnv } from './helpers/jsdom-react.js';
import { ErrorBoundary } from '../src/web/error-boundary.js';
import { api, clearStoredTokenIfUnauthorized } from '../src/web/lib.js';

function Boom(): React.ReactNode {
  throw Error('secret-internals exploded');
}

function Healthy(): React.ReactNode {
  return React.createElement('div', null, 'App recovered');
}

test('clearStoredTokenIfUnauthorized clears the stored token only on HTTP 401', () => {
  const env = createJsdomEnv();
  try {
    const storage = env.dom.window.localStorage;
    storage.setItem('relay.device', 'device-token');

    // 5xx and network failures must NOT sign the user out.
    assert.equal(clearStoredTokenIfUnauthorized(Object.assign(Error('boom'), { status: 500 })), false);
    assert.equal(clearStoredTokenIfUnauthorized(Object.assign(Error('boom'), { status: 503 })), false);
    assert.equal(clearStoredTokenIfUnauthorized(new TypeError('Failed to fetch')), false);
    assert.equal(clearStoredTokenIfUnauthorized(undefined), false);
    assert.equal(storage.getItem('relay.device'), 'device-token');

    // Only an explicit 401 clears the token.
    assert.equal(clearStoredTokenIfUnauthorized(Object.assign(Error('unauthorized'), { status: 401 })), true);
    assert.equal(storage.getItem('relay.device'), null);
  } finally {
    env.close();
  }
});

test('api() attaches the HTTP status to thrown errors so callers can branch on 401 vs 5xx', async () => {
  const env = createJsdomEnv();
  try {
    env.dom.window.localStorage.setItem('relay.device', 'device-token');
    const origFetch = globalThis.fetch;
    const respondWith = (status: number, body: Record<string, unknown>) => {
      globalThis.fetch = (async () => ({
        status,
        ok: status >= 200 && status < 300,
        json: async () => body,
        headers: { get: () => null }
      })) as any;
    };
    try {
      respondWith(503, {});
      await assert.rejects(api('/me'), (err: any) => err instanceof Error && (err as any).status === 503);
      assert.equal(env.dom.window.localStorage.getItem('relay.device'), 'device-token');

      respondWith(401, { error: 'Token expired' });
      await assert.rejects(api('/me'), (err: any) => err instanceof Error && (err as any).status === 401 && err.message === 'Token expired');
      // The thrown 401 error drives the boot-catch token clearing.
      assert.equal(clearStoredTokenIfUnauthorized(await api('/me').catch((e) => e)), true);
      assert.equal(env.dom.window.localStorage.getItem('relay.device'), null);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    env.close();
  }
});

test('ErrorBoundary renders a recoverable fallback instead of blanking the app', async () => {
  const env = createJsdomEnv();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  const origError = console.error;
  try {
    console.error = () => {};
    await act(async () => {
      root.render(React.createElement(ErrorBoundary, null, React.createElement(Boom)));
    });
    assert.match(env.host.textContent!, /Something went wrong/);
    assert.ok(!env.host.textContent!.includes('secret-internals'), 'raw error message must not be rendered');

    // Recovery: replace the failing child and click "Try again".
    await act(async () => {
      root.render(React.createElement(ErrorBoundary, null, React.createElement(Healthy)));
      const btn = [...env.host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
      assert.ok(btn);
      btn.click();
    });
    assert.match(env.host.textContent!, /App recovered/);
    assert.ok(!env.host.textContent!.includes('Something went wrong'));
  } finally {
    console.error = origError;
    await act(async () => root.unmount());
    env.close();
  }
});
