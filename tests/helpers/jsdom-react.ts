import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';

export interface AccelerateTimersOptions {
  factor?: number;
  minDelayMs?: number;
  minScaledMs?: number;
  scaleIntervals?: boolean;
}

/**
 * Scale down slow (>= minDelayMs) setTimeout/setInterval delays inside fn while leaving
 * short delays (< minDelayMs, such as React act() flushes) untouched. Always restores globals.
 */
export async function withAcceleratedTimers<T>(
  fn: () => Promise<T> | T,
  options: AccelerateTimersOptions = {}
): Promise<T> {
  const factor = options.factor ?? 40;
  const minDelayMs = options.minDelayMs ?? 50;
  const minScaledMs = options.minScaledMs ?? 4;
  const scaleIntervals = options.scaleIntervals ?? true;

  const origSetTimeout = globalThis.setTimeout;
  const origSetInterval = globalThis.setInterval;
  const win = (globalThis as any).window;
  const origWinSetTimeout = win?.setTimeout;
  const origWinSetInterval = win?.setInterval;

  const scaleDelay = (ms: unknown) => {
    const n = typeof ms === 'number' ? ms : Number(ms);
    if (!Number.isFinite(n) || n < minDelayMs) return ms as number | undefined;
    return Math.max(minScaledMs, Math.ceil(n / factor));
  };

  const wrapTimer = <F extends (...args: any[]) => any>(orig: F): F =>
    ((cb: any, ms?: any, ...args: any[]) => orig(cb, scaleDelay(ms), ...args)) as F;

  globalThis.setTimeout = wrapTimer(origSetTimeout);
  if (scaleIntervals) {
    globalThis.setInterval = wrapTimer(origSetInterval);
  }
  if (win && win !== globalThis) {
    if (origWinSetTimeout) win.setTimeout = wrapTimer(origWinSetTimeout.bind(win));
    if (scaleIntervals && origWinSetInterval) win.setInterval = wrapTimer(origWinSetInterval.bind(win));
  }

  try {
    return await fn();
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.setInterval = origSetInterval;
    if (win && win !== globalThis) {
      if (origWinSetTimeout) win.setTimeout = origWinSetTimeout;
      if (origWinSetInterval) win.setInterval = origWinSetInterval;
    }
  }
}

export function setControlValue(
  dom: JSDOM,
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
  eventType?: 'input' | 'change' | 'both'
): void {
  const proto =
    el instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : el instanceof dom.window.HTMLSelectElement
        ? dom.window.HTMLSelectElement.prototype
        : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  const type = eventType ?? (el instanceof dom.window.HTMLSelectElement ? 'change' : 'input');
  if (type === 'both') {
    el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  } else {
    el.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
  }
}

export interface JsdomMountOptions {
  url?: string;
  html?: string;
  rootId?: string;
  pretendToBeVisual?: boolean;
  innerWidth?: number;
  globals?: Record<string, any>;
  beforeRender?: (ctx: { dom: JSDOM; host: HTMLElement }) => void;
}

export interface JsdomEnv {
  dom: JSDOM;
  host: HTMLElement;
  setControlValue: (
    el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string,
    eventType?: 'input' | 'change' | 'both'
  ) => void;
  close: () => void;
}

export function createJsdomEnv(options: JsdomMountOptions = {}): JsdomEnv {
  const rootId = options.rootId ?? 'root';
  const html = options.html ?? `<!doctype html><html><body><div id="${rootId}"></div></body></html>`;
  const dom = new JSDOM(html, {
    url: options.url ?? 'http://localhost',
    pretendToBeVisual: options.pretendToBeVisual
  });

  if (options.innerWidth !== undefined) {
    Object.defineProperty(dom.window, 'innerWidth', {
      value: options.innerWidth,
      configurable: true,
      writable: true
    });
  }

  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  if (!dom.window.HTMLElement.prototype.scrollTo) {
    dom.window.HTMLElement.prototype.scrollTo = () => {};
  }

  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const nextGlobals: Record<string, any> = {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    File: dom.window.File,
    FileReader: dom.window.FileReader,
    ResizeObserver: NoopResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
    ...options.globals
  };

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, val] of Object.entries(nextGlobals)) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: val,
      configurable: true,
      writable: true,
      enumerable: true
    });
  }

  let host = dom.window.document.getElementById(rootId);
  if (!host) {
    host = dom.window.document.createElement('div');
    host.id = rootId;
    dom.window.document.body.appendChild(host);
  }

  let closed = false;
  return {
    dom,
    host,
    setControlValue: (el, value, eventType) => setControlValue(dom, el, value, eventType),
    close: () => {
      if (closed) return;
      closed = true;
      dom.window.close();
      for (const [key, desc] of prevDescriptors.entries()) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete (globalThis as any)[key];
        }
      }
    }
  };
}

export interface JsdomMountContext {
  dom: JSDOM;
  host: HTMLElement;
  root: Root;
  act: typeof act;
  rerender: (next: React.ReactNode | ((ctx: JsdomMountContext) => React.ReactNode)) => Promise<void>;
  setControlValue: (
    el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    value: string,
    eventType?: 'input' | 'change' | 'both'
  ) => void;
  wait: (ms?: number) => Promise<void>;
  unmount: () => Promise<void>;
}

/**
 * Mount a React tree in an isolated JSDOM environment using React 19 createRoot + act,
 * restoring globalThis properties and closing JSDOM cleanly on unmount().
 */
export async function mountWithJsdom(
  renderFn: ((ctx: JsdomMountContext) => React.ReactNode) | React.ReactNode,
  options: JsdomMountOptions = {}
): Promise<JsdomMountContext> {
  const env = createJsdomEnv(options);
  options.beforeRender?.({ dom: env.dom, host: env.host });

  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  let unmounted = false;

  const ctx: JsdomMountContext = {
    dom: env.dom,
    host: env.host,
    root,
    act,
    rerender: async (next) => {
      const el = typeof next === 'function' ? next(ctx) : next;
      await act(async () => {
        root.render(el);
      });
    },
    setControlValue: env.setControlValue,
    wait: async (ms = 25) => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, ms));
      });
    },
    unmount: async () => {
      if (unmounted) return;
      unmounted = true;
      try {
        await act(async () => {
          root.unmount();
        });
      } finally {
        env.close();
      }
    }
  };

  const initial = typeof renderFn === 'function' ? renderFn(ctx) : renderFn;
  await act(async () => {
    root.render(initial);
  });

  return ctx;
}

export interface FakeIntervals {
  tick: (ms: number) => void;
  restore: () => void;
}

/**
 * Deterministic fake setInterval/clearInterval controller leaving setTimeout real
 * (required by React act() and explicit short waits in UI tests).
 */
export function installFakeIntervals(): FakeIntervals {
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  let nextId = 1;
  let now = 0;
  const timers = new Map<number, { id: number; cb: (...args: any[]) => unknown; ms: number; nextRun: number; args: any[] }>();

  (globalThis as any).setInterval = (cb: any, ms?: number, ...args: any[]) => {
    const id = nextId++;
    const intervalMs = Math.max(1, Number(ms) || 1);
    const fn = typeof cb === 'function' ? cb : () => {};
    timers.set(id, { id, cb: fn, ms: intervalMs, nextRun: now + intervalMs, args });
    return id as any;
  };
  (globalThis as any).clearInterval = (id: any) => {
    timers.delete(Number(id));
  };

  return {
    tick(ms: number) {
      const target = now + Math.max(0, ms);
      while (true) {
        let earliest: { id: number; cb: (...args: any[]) => unknown; ms: number; nextRun: number; args: any[] } | undefined;
        for (const entry of timers.values()) {
          if (entry.nextRun <= target && (!earliest || entry.nextRun < earliest.nextRun || (entry.nextRun === earliest.nextRun && entry.id < earliest.id))) {
            earliest = entry;
          }
        }
        if (!earliest) break;
        now = earliest.nextRun;
        earliest.nextRun += earliest.ms;
        earliest.cb(...earliest.args);
      }
      now = target;
    },
    restore() {
      timers.clear();
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  };
}
