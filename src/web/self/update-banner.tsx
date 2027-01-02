import React, { useCallback, useEffect, useState } from 'react';
import { ArrowUpCircle, ExternalLink, X } from 'lucide-react';
import { api as defaultApi, onInvalidate, type Item } from '../lib';

type ApiFn = (path: string, method?: string, data?: any) => Promise<any>;

function safeGithubUrl(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function UpdateBanner({
  isAdmin,
  onOpenSystemSettings,
  apiFn = defaultApi
}: {
  isAdmin: boolean;
  onOpenSystemSettings: () => void;
  apiFn?: ApiFn;
}) {
  const [status, setStatus] = useState<Item | null>(null);
  const [dismissing, setDismissing] = useState(false);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await apiFn('/updates/status');
      setStatus(res);
    } catch {
      // Banner is non-intrusive; ignore transient errors.
    }
  }, [apiFn, isAdmin]);

  useEffect(() => {
    if (!isAdmin) return;
    void load();
    const off = onInvalidate(['settings', 'releases'], () => void load());
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void load();
      }
    }, 10 * 60_000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [isAdmin, load]);

  if (!isAdmin || !status?.updateAvailable || status?.dismissed || !status?.latest?.tag) {
    return null;
  }

  const tag: string = status.latest.tag;
  const htmlUrl: string | undefined = safeGithubUrl(status.latest.htmlUrl);

  const handleDismiss = async () => {
    setDismissing(true);
    try {
      await apiFn('/updates/dismiss', 'POST', { tag });
      setStatus((prev) => (prev ? { ...prev, dismissed: true } : prev));
    } catch {
      // Keep banner visible if dismiss fails.
    } finally {
      setDismissing(false);
    }
  };

  return (
    <div className="upstream-update-banner" role="status" aria-live="polite" data-testid="upstream-update-banner">
      <div className="upstream-update-banner-main">
        <ArrowUpCircle size={15} aria-hidden="true" />
        <span>
          <strong>Orchestra {tag}</strong> is available.
        </span>
      </div>
      <div className="upstream-update-banner-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={onOpenSystemSettings}
        >
          Settings → System
        </button>
        {htmlUrl && (
          <a
            href={htmlUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-sm"
          >
            <span>Release notes</span>
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        )}
        <button
          type="button"
          className="icon-btn"
          aria-label={`Dismiss update ${tag}`}
          disabled={dismissing}
          onClick={() => void handleDismiss()}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
