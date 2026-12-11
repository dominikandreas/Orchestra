import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { createJsdomEnv, mountWithJsdom } from './helpers/jsdom-react.js';
import {
  THEME_COLORS,
  isStandaloneDisplayMode,
  registerServiceWorker,
  syncThemeColor,
  usePwaInstall,
  type BeforeInstallPromptEvent,
  type PwaInstallOutcome
} from '../src/web/pwa.js';
import { UnifiedSidebar } from '../src/web/sidebar.js';

function createMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const mql = {
    get matches() {
      return matches;
    },
    media: '(display-mode: standalone)',
    onchange: null,
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    },
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    },
    addListener: (cb: (event: MediaQueryListEvent) => void) => {
      listeners.add(cb);
    },
    removeListener: (cb: (event: MediaQueryListEvent) => void) => {
      listeners.delete(cb);
    },
    dispatchEvent: () => true
  };

  return {
    matchMedia: (query: string) => {
      if (query === '(display-mode: standalone)') return mql as unknown as MediaQueryList;
      return {
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true
      } as unknown as MediaQueryList;
    },
    setMatches(next: boolean) {
      matches = next;
      const evt = { matches: next, media: '(display-mode: standalone)' } as MediaQueryListEvent;
      for (const cb of [...listeners]) cb(evt);
    }
  };
}

function makeSidebarProps(overrides: Partial<React.ComponentProps<typeof UnifiedSidebar>> = {}) {
  return {
    me: { id: 'u1', name: 'Owner', role: 'owner' },
    state: {
      projects: [],
      repos: [],
      jobs: [],
      changes: [],
      deployments: [],
      consoles: [],
      workspaceSessions: []
    },
    page: 'home',
    entityId: null,
    project: 'all',
    isAdmin: true,
    canEdit: true,
    adminPending: 0,
    sidebarOpen: true,
    theme: 'dark',
    reloading: false,
    onToggleTheme: () => {},
    onTriggerReload: () => {},
    onCollapse: () => {},
    onOpenSearch: () => {},
    onNavigate: () => {},
    onNewChat: () => {},
    onNewProject: () => {},
    onRefresh: async () => {},
    onNotify: () => {},
    onModal: () => {},
    onCloseModal: () => {},
    ...overrides
  };
}

test('syncThemeColor updates meta[name="theme-color"] for dark and light themes and is safe without DOM', () => {
  // Non-DOM safety
  assert.doesNotThrow(() => syncThemeColor('dark'));
  assert.doesNotThrow(() => syncThemeColor('light'));

  const env = createJsdomEnv({
    html: '<!doctype html><html><head><meta name="theme-color" content="#000000"/></head><body><div id="root"></div></body></html>'
  });
  try {
    syncThemeColor('light');
    assert.equal(
      env.dom.window.document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
      THEME_COLORS.light
    );
    assert.equal(THEME_COLORS.light, '#f7f8fa');

    syncThemeColor('dark');
    assert.equal(
      env.dom.window.document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
      THEME_COLORS.dark
    );
    assert.equal(THEME_COLORS.dark, '#0b0d11');
  } finally {
    env.close();
  }

  // Creates meta tag if missing
  const envMissing = createJsdomEnv({
    html: '<!doctype html><html><head></head><body><div id="root"></div></body></html>'
  });
  try {
    syncThemeColor('light');
    assert.equal(
      envMissing.dom.window.document.querySelector('meta[name="theme-color"]')?.getAttribute('content'),
      THEME_COLORS.light
    );
  } finally {
    envMissing.close();
  }
});

test('isStandaloneDisplayMode detects standalone matchMedia, navigator.standalone, and browser tab mode', () => {
  // Non-DOM safety
  assert.equal(isStandaloneDisplayMode(), false);

  const env = createJsdomEnv({ url: 'https://orchestra.example/' });
  try {
    const mm = createMockMatchMedia(false);
    Object.defineProperty(env.dom.window, 'matchMedia', {
      value: mm.matchMedia,
      configurable: true,
      writable: true
    });

    // Browser tab mode
    assert.equal(isStandaloneDisplayMode(), false);

    // matchMedia('(display-mode: standalone)')
    mm.setMatches(true);
    assert.equal(isStandaloneDisplayMode(), true);
    mm.setMatches(false);
    assert.equal(isStandaloneDisplayMode(), false);

    // iOS Safari navigator.standalone
    Object.defineProperty(env.dom.window.navigator, 'standalone', {
      value: true,
      configurable: true,
      writable: true
    });
    assert.equal(isStandaloneDisplayMode(), true);
  } finally {
    env.close();
  }
});

test('registerServiceWorker skips non-secure contexts, registers /sw.js with updateViaCache none, and handles waiting/updated workers', async () => {
  // Non-DOM safety
  assert.doesNotThrow(() => registerServiceWorker(() => {})());

  // 1. Non-secure context skipped
  const insecureEnv = createJsdomEnv({ url: 'http://orchestra.example/' });
  try {
    let registerCalls = 0;
    Object.defineProperty(insecureEnv.dom.window, 'isSecureContext', {
      value: false,
      configurable: true
    });
    Object.defineProperty(insecureEnv.dom.window.navigator, 'serviceWorker', {
      value: {
        register: async () => {
          registerCalls++;
          return {};
        }
      },
      configurable: true
    });
    const cleanup = registerServiceWorker(() => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(registerCalls, 0, 'Must not register service worker outside secure contexts');
    cleanup();
  } finally {
    insecureEnv.close();
  }

  // 2. Secure context registers /sw.js with updateViaCache: 'none', sends SKIP_WAITING, and reloads once on controllerchange
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    const registerArgs: Array<[string, RegistrationOptions | undefined]> = [];
    const postedMessages: unknown[] = [];
    const swListeners = new Map<string, Set<() => void>>();
    let reloadCalls = 0;

    const waitingWorker = {
      state: 'installed',
      postMessage: (msg: unknown) => {
        postedMessages.push(msg);
      },
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    const fakeRegistration = {
      waiting: waitingWorker,
      installing: null,
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        isSecureContext: true,
        location: {
          reload: () => {
            reloadCalls++;
          }
        },
        navigator: {
          serviceWorker: {
            controller: {},
            register: async (scriptUrl: string, opts?: RegistrationOptions) => {
              registerArgs.push([scriptUrl, opts]);
              return fakeRegistration;
            },
            addEventListener: (type: string, cb: () => void) => {
              if (!swListeners.has(type)) swListeners.set(type, new Set());
              swListeners.get(type)!.add(cb);
            },
            removeEventListener: (type: string, cb: () => void) => {
              swListeners.get(type)?.delete(cb);
            }
          }
        }
      }
    });

    const updates: Array<() => void> = [];
    const cleanup = registerServiceWorker((applyUpdate) => {
      updates.push(applyUpdate);
    });

    await new Promise((r) => setTimeout(r, 10));

    assert.equal(registerArgs.length, 1);
    assert.equal(registerArgs[0][0], '/sw.js');
    assert.deepEqual(registerArgs[0][1], { scope: '/', updateViaCache: 'none' });
    assert.equal(updates.length, 1, 'Waiting worker should trigger onUpdateAvailable callback');

    updates[0]();
    assert.deepEqual(postedMessages, [{ type: 'SKIP_WAITING' }]);
    assert.equal(
      swListeners.get('controllerchange')?.size,
      1,
      'applyUpdate should attach a controllerchange listener for reload'
    );

    // Fire controllerchange twice -> reload must execute at most once
    for (const cb of [...(swListeners.get('controllerchange') ?? [])]) cb();
    for (const cb of [...(swListeners.get('controllerchange') ?? [])]) cb();
    assert.equal(reloadCalls, 1, 'controllerchange must reload at most once');

    cleanup();
    assert.equal(swListeners.get('controllerchange')?.size, 0, 'cleanup removes controllerchange listener');
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, 'window', prevWindowDesc);
    } else {
      delete (globalThis as Record<string, unknown>).window;
    }
  }

  // 3. updatefound -> installed triggers only when controller exists; rejected register fails silently
  const updateEnv = createJsdomEnv({ url: 'https://orchestra.example/' });
  try {
    const regListeners = new Map<string, Set<() => void>>();
    const workerListeners = new Map<string, Set<() => void>>();
    const posted: unknown[] = [];

    const installingWorker = {
      state: 'installing',
      postMessage: (msg: unknown) => posted.push(msg),
      addEventListener: (type: string, cb: () => void) => {
        if (!workerListeners.has(type)) workerListeners.set(type, new Set());
        workerListeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        workerListeners.get(type)?.delete(cb);
      }
    };

    const reg: {
      waiting: unknown;
      installing: unknown;
      addEventListener: (type: string, cb: () => void) => void;
      removeEventListener: (type: string, cb: () => void) => void;
    } = {
      waiting: null,
      installing: null,
      addEventListener: (type: string, cb: () => void) => {
        if (!regListeners.has(type)) regListeners.set(type, new Set());
        regListeners.get(type)!.add(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        regListeners.get(type)?.delete(cb);
      }
    };

    const swMock: {
      controller: unknown;
      register: () => Promise<typeof reg>;
      addEventListener: () => void;
      removeEventListener: () => void;
    } = {
      controller: null,
      register: async () => reg,
      addEventListener: () => {},
      removeEventListener: () => {}
    };

    Object.defineProperty(updateEnv.dom.window, 'isSecureContext', {
      value: true,
      configurable: true
    });
    Object.defineProperty(updateEnv.dom.window.navigator, 'serviceWorker', {
      value: swMock,
      configurable: true
    });

    const updates: Array<() => void> = [];
    const cleanup = registerServiceWorker((fn) => {
      updates.push(fn);
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(updates.length, 0);

    // First install (controller is null) should NOT prompt for update
    reg.installing = installingWorker;
    for (const cb of regListeners.get('updatefound') ?? []) cb();
    installingWorker.state = 'installed';
    for (const cb of workerListeners.get('statechange') ?? []) cb();
    assert.equal(updates.length, 0, 'Initial install without existing controller must not trigger update callback');

    // Subsequent update with active controller SHOULD trigger update callback
    swMock.controller = {};
    reg.waiting = installingWorker;
    for (const cb of workerListeners.get('statechange') ?? []) cb();
    assert.equal(updates.length, 1, 'updatefound -> installed with controller should trigger onUpdateAvailable');

    updates[0]();
    assert.deepEqual(posted, [{ type: 'SKIP_WAITING' }]);
    cleanup();

    // Rejected registration fails silently
    Object.defineProperty(updateEnv.dom.window.navigator, 'serviceWorker', {
      value: {
        register: async () => {
          throw new Error('404 /sw.js');
        }
      },
      configurable: true
    });
    assert.doesNotThrow(() => registerServiceWorker(() => {})());
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    updateEnv.close();
  }
});

test('usePwaInstall and UnifiedSidebar install button show on beforeinstallprompt, invoke prompt(), and hide after appinstalled/standalone', async () => {
  const mm = createMockMatchMedia(false);
  let lastOutcome: PwaInstallOutcome | null = null;
  let latestState: {
    canInstall: boolean;
    isStandalone: boolean;
    promptInstall: () => Promise<PwaInstallOutcome>;
  } | null = null;

  function TestHarness() {
    const pwa = usePwaInstall();
    latestState = pwa;
    return React.createElement(
      UnifiedSidebar,
      makeSidebarProps({
        canInstallPwa: pwa.canInstall,
        onInstallPwa: () => {
          void pwa.promptInstall().then((outcome) => {
            lastOutcome = outcome;
          });
        }
      })
    );
  }

  const ctx = await mountWithJsdom(() => React.createElement(TestHarness), {
    url: 'https://orchestra.example/',
    innerWidth: 1280,
    beforeRender: ({ dom }) => {
      Object.defineProperty(dom.window, 'matchMedia', {
        value: mm.matchMedia,
        configurable: true,
        writable: true
      });
    }
  });

  try {
    // 1. Hidden when not installable
    assert.equal(latestState!.canInstall, false);
    assert.equal(latestState!.isStandalone, false);
    assert.equal(
      ctx.host.querySelector('.sidebar-footer .toolbar-actions button[aria-label="Install Orchestra app"]'),
      null,
      'Install button must not render when not installable'
    );
    assert.equal(await latestState!.promptInstall(), 'unavailable');

    // 2. Shown on beforeinstallprompt (calling preventDefault) and calls prompt()
    let promptCalls = 0;
    const installEvent = new ctx.dom.window.Event('beforeinstallprompt', {
      cancelable: true
    }) as BeforeInstallPromptEvent;
    Object.defineProperties(installEvent, {
      prompt: {
        value: async () => {
          promptCalls++;
        }
      },
      userChoice: {
        value: Promise.resolve({ outcome: 'accepted', platform: 'web' })
      }
    });

    await ctx.act(async () => {
      ctx.dom.window.dispatchEvent(installEvent);
    });
    assert.equal(installEvent.defaultPrevented, true, 'beforeinstallprompt must call preventDefault()');
    assert.equal(latestState!.canInstall, true);

    const installBtn = ctx.host.querySelector(
      '.sidebar-footer .toolbar-actions button[aria-label="Install Orchestra app"]'
    ) as HTMLButtonElement | null;
    assert.ok(installBtn, 'Install button should render in .sidebar-footer .toolbar-actions');
    assert.equal(installBtn.getAttribute('title'), 'Install Orchestra app');

    await ctx.act(async () => {
      installBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(promptCalls, 1, 'Clicking install button should call deferred event.prompt()');
    assert.equal(lastOutcome, 'accepted');
    assert.equal(latestState!.canInstall, false);
    assert.equal(
      ctx.host.querySelector('.sidebar-footer .toolbar-actions button[aria-label="Install Orchestra app"]'),
      null,
      'Install button should hide after prompt is consumed'
    );

    // 3. Hides on appinstalled event and marks standalone
    const secondEvent = new ctx.dom.window.Event('beforeinstallprompt', {
      cancelable: true
    }) as BeforeInstallPromptEvent;
    Object.defineProperties(secondEvent, {
      prompt: { value: async () => {} },
      userChoice: { value: Promise.resolve({ outcome: 'dismissed', platform: 'web' }) }
    });
    await ctx.act(async () => {
      ctx.dom.window.dispatchEvent(secondEvent);
    });
    assert.equal(latestState!.canInstall, true);

    await ctx.act(async () => {
      ctx.dom.window.dispatchEvent(new ctx.dom.window.Event('appinstalled'));
    });
    assert.equal(latestState!.canInstall, false);
    assert.equal(latestState!.isStandalone, true);
    assert.equal(
      ctx.host.querySelector('.sidebar-footer .toolbar-actions button[aria-label="Install Orchestra app"]'),
      null
    );

    // 4. Hides when display-mode switches to standalone
    await ctx.act(async () => {
      mm.setMatches(false);
    });
    assert.equal(latestState!.isStandalone, false);
    await ctx.act(async () => {
      ctx.dom.window.dispatchEvent(secondEvent);
    });
    assert.equal(latestState!.canInstall, true);

    await ctx.act(async () => {
      mm.setMatches(true);
    });
    assert.equal(latestState!.isStandalone, true);
    assert.equal(latestState!.canInstall, false);
    assert.equal(
      ctx.host.querySelector('.sidebar-footer .toolbar-actions button[aria-label="Install Orchestra app"]'),
      null
    );
  } finally {
    await ctx.unmount();
  }
});

test('CSS includes safe-area inset adjustments, 100dvh auth-screen, and standalone display-mode polish', () => {
  const styleCss = readFileSync(join(process.cwd(), 'src/web/style.css'), 'utf8');
  const responsiveCss = readFileSync(
    join(process.cwd(), 'src/web/workspace/workspace-responsive.css'),
    'utf8'
  );

  assert.match(styleCss, /env\(safe-area-inset-top,\s*0px\)/);
  assert.match(styleCss, /env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(styleCss, /env\(safe-area-inset-left,\s*0px\)/);
  assert.match(styleCss, /env\(safe-area-inset-right,\s*0px\)/);
  assert.match(styleCss, /\.auth-screen\s*\{[\s\S]*?min-height:\s*100dvh;/);
  assert.match(styleCss, /@media\s*\(display-mode:\s*standalone\)\s*\{[\s\S]*?overscroll-behavior-y:\s*none;/);

  assert.match(responsiveCss, /\.ws-composer-dock\s*\{[\s\S]*?env\(safe-area-inset-bottom,\s*0px\)/);
  assert.match(responsiveCss, /@media\s*\(display-mode:\s*standalone\)/);
});
