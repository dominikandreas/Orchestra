import { useCallback, useEffect, useRef, useState } from 'react';

export const THEME_COLORS = {
  dark: '#0b0d11',
  light: '#f7f8fa'
} as const;

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt: () => Promise<void>;
}

export type PwaInstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

export interface PwaInstallState {
  canInstall: boolean;
  isStandalone: boolean;
  promptInstall: () => Promise<PwaInstallOutcome>;
}

export function resolveThemeColor(theme: string): string {
  return theme === 'light' ? THEME_COLORS.light : THEME_COLORS.dark;
}

export function syncThemeColor(theme: string): void {
  if (typeof document === 'undefined') return;
  const color = resolveThemeColor(theme);
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    if (!document.head) return;
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', color);
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches
    ) {
      return true;
    }
  } catch {}
  const winNav = window.navigator as { standalone?: unknown } | undefined;
  if (winNav?.standalone === true) return true;
  if (
    typeof navigator !== 'undefined' &&
    (navigator as { standalone?: unknown }).standalone === true
  ) {
    return true;
  }
  return false;
}

function getServiceWorkerContainer(): ServiceWorkerContainer | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window.navigator?.serviceWorker ??
    (typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined)
  );
}

export function registerServiceWorker(
  onUpdateAvailable?: (applyUpdate: () => void) => void
): () => void {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    return () => {};
  }
  const sw = getServiceWorkerContainer();
  if (!sw || typeof sw.register !== 'function') {
    return () => {};
  }

  let disposed = false;
  let notifiedWorker: ServiceWorker | null = null;
  let reloadListenerAttached = false;
  let reloaded = false;
  const cleanups: Array<() => void> = [];

  const onControllerChange = () => {
    if (reloaded) return;
    reloaded = true;
    try {
      window.location.reload();
    } catch {}
  };

  const notifyUpdate = (worker: ServiceWorker | null | undefined) => {
    if (disposed || !worker || !onUpdateAvailable) return;
    if (notifiedWorker === worker) return;
    notifiedWorker = worker;
    const applyUpdate = () => {
      if (!reloadListenerAttached && typeof sw.addEventListener === 'function') {
        reloadListenerAttached = true;
        sw.addEventListener('controllerchange', onControllerChange);
        cleanups.push(() => {
          sw.removeEventListener?.('controllerchange', onControllerChange);
        });
      }
      try {
        worker.postMessage({ type: 'SKIP_WAITING' });
      } catch {}
    };
    onUpdateAvailable(applyUpdate);
  };

  try {
    Promise.resolve(
      sw.register('/sw.js', { scope: '/', updateViaCache: 'none' })
    )
      .then((registration) => {
        if (disposed || !registration) return;

        const trackInstalling = (worker: ServiceWorker | null | undefined) => {
          if (!worker || typeof worker.addEventListener !== 'function') return;
          const onStateChange = () => {
            if (worker.state === 'installed' && sw.controller) {
              notifyUpdate(registration.waiting || worker);
            }
          };
          worker.addEventListener('statechange', onStateChange);
          cleanups.push(() => {
            worker.removeEventListener?.('statechange', onStateChange);
          });
        };

        if (registration.waiting) {
          notifyUpdate(registration.waiting);
        } else if (registration.installing) {
          trackInstalling(registration.installing);
        }

        if (typeof registration.addEventListener === 'function') {
          const onUpdateFound = () => {
            trackInstalling(registration.installing);
          };
          registration.addEventListener('updatefound', onUpdateFound);
          cleanups.push(() => {
            registration.removeEventListener?.('updatefound', onUpdateFound);
          });
        }
      })
      .catch(() => {});
  } catch {}

  return () => {
    disposed = true;
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {}
    }
  };
}

export function usePwaInstall(): PwaInstallState {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isStandalone, setIsStandalone] = useState<boolean>(() => isStandaloneDisplayMode());
  const deferredPromptRef = useRef<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    setIsStandalone(isStandaloneDisplayMode());

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      const promptEvent = event as BeforeInstallPromptEvent;
      deferredPromptRef.current = promptEvent;
      setDeferredPrompt(promptEvent);
    };

    const onAppInstalled = () => {
      deferredPromptRef.current = null;
      setDeferredPrompt(null);
      setIsStandalone(true);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);

    let mql: MediaQueryList | null = null;
    const onDisplayModeChange = (event?: MediaQueryListEvent) => {
      const standalone =
        typeof event?.matches === 'boolean' ? event.matches : isStandaloneDisplayMode();
      setIsStandalone(standalone);
      if (standalone) {
        deferredPromptRef.current = null;
        setDeferredPrompt(null);
      }
    };

    try {
      if (typeof window.matchMedia === 'function') {
        mql = window.matchMedia('(display-mode: standalone)');
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', onDisplayModeChange);
        } else if (typeof mql.addListener === 'function') {
          mql.addListener(onDisplayModeChange);
        }
      }
    } catch {}

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      if (mql) {
        try {
          if (typeof mql.removeEventListener === 'function') {
            mql.removeEventListener('change', onDisplayModeChange);
          } else if (typeof mql.removeListener === 'function') {
            mql.removeListener(onDisplayModeChange);
          }
        } catch {}
      }
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<PwaInstallOutcome> => {
    const event = deferredPromptRef.current;
    if (!event || typeof event.prompt !== 'function') {
      return 'unavailable';
    }
    deferredPromptRef.current = null;
    setDeferredPrompt(null);
    try {
      await event.prompt();
      const choice = await event.userChoice;
      return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
    } catch {
      return 'dismissed';
    }
  }, []);

  return {
    canInstall: Boolean(deferredPrompt) && !isStandalone,
    isStandalone,
    promptInstall
  };
}
