import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { WorkspaceEvent } from './types';
import { scheduleFrame } from './utils';

type Params = {
  stream: WorkspaceEvent[];
  sessionId: string | null;
  activeSessionId?: string;
  approvalsCount?: number;
  actionsCount?: number;
  inspectorOpen: boolean;
  conversationRef: RefObject<HTMLDivElement | null>;
};

/** Manage transcript scroll-follow behavior, ResizeObserver tracking, and jump-to-latest control. */
export function useTranscriptScroll({
  stream,
  sessionId,
  activeSessionId,
  approvalsCount,
  actionsCount,
  inspectorOpen,
  conversationRef
}: Params) {
  const [following, setFollowing] = useState(true);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const resumeAfterSendRef = useRef(false);
  const scrollFramePendingRef = useRef(false);
  const scrollUnmountedRef = useRef(false);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  useEffect(() => {
    scrollUnmountedRef.current = false;
    return () => {
      scrollUnmountedRef.current = true;
      scrollFramePendingRef.current = false;
    };
  }, []);

  const composerEngaged = () =>
    Boolean(conversationRef.current?.querySelector('.chat-composer')?.contains(document.activeElement));

  const scrollToLatest = () => {
    const el = transcriptRef.current;
    const end = transcriptEndRef.current;
    if (!el || !end) return;
    const viewport = el.getBoundingClientRect();
    const marker = end.getBoundingClientRect();
    el.scrollTop += marker.bottom - (viewport.top + el.clientTop + el.clientHeight) + 12;
  };

  const scheduleScrollToLatest = () => {
    if (scrollFramePendingRef.current) return;
    scrollFramePendingRef.current = true;
    scheduleFrame(() => {
      scrollFramePendingRef.current = false;
      if (scrollUnmountedRef.current || !followRef.current) return;
      if (composerEngaged() && !resumeAfterSendRef.current) {
        followRef.current = false;
        setFollowing(false);
        return;
      }
      scrollToLatest();
    });
  };

  const restoreScrollAfterPrepend = useCallback(() => {
    const anchor = prependAnchorRef.current;
    const el = transcriptRef.current;
    if (!anchor || !el) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      el.scrollTop = anchor.scrollTop + delta;
      prependAnchorRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    restoreScrollAfterPrepend();
    if (followRef.current) {
      if (composerEngaged() && !resumeAfterSendRef.current) {
        followRef.current = false;
        setFollowing(false);
      } else {
        scheduleScrollToLatest();
      }
    }
  }, [stream, sessionId, activeSessionId, approvalsCount, actionsCount, inspectorOpen]);

  useEffect(() => {
    const el = transcriptRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (followRef.current && (!composerEngaged() || resumeAfterSendRef.current)) {
        scheduleScrollToLatest();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeSessionId]);

  const onTranscriptScroll = () => {
    const el = transcriptRef.current;
    const end = transcriptEndRef.current;
    if (!el || !end) return;
    const viewport = el.getBoundingClientRect();
    const marker = end.getBoundingClientRect();
    const top = viewport.top + el.clientTop;
    const bottom = top + el.clientHeight;
    const visible = marker.bottom >= top && marker.bottom <= bottom + 48;
    if (!visible) resumeAfterSendRef.current = false;
    followRef.current = visible;
    setFollowing(visible);
  };

  const jumpToLatest = () => {
    followRef.current = true;
    resumeAfterSendRef.current = false;
    setFollowing(true);
    scrollToLatest();
    transcriptRef.current?.focus({ preventScroll: true });
  };

  const resetScroll = useCallback(() => {
    followRef.current = true;
    resumeAfterSendRef.current = false;
    prependAnchorRef.current = null;
    setFollowing(true);
  }, []);

  const preserveScrollBeforePrepend = useCallback(() => {
    followRef.current = false;
    resumeAfterSendRef.current = false;
    setFollowing(false);
    const el = transcriptRef.current;
    if (el) {
      prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
  }, []);

  const prepareForSend = useCallback(() => {
    followRef.current = true;
    resumeAfterSendRef.current = true;
    setFollowing(true);
    scrollToLatest();
  }, []);

  const pauseResumeAfterSend = useCallback(() => {
    resumeAfterSendRef.current = false;
  }, []);

  return {
    following,
    transcriptRef,
    transcriptEndRef,
    onTranscriptScroll,
    jumpToLatest,
    resetScroll,
    prepareForSend,
    pauseResumeAfterSend,
    preserveScrollBeforePrepend,
    restoreScrollAfterPrepend
  };
}
