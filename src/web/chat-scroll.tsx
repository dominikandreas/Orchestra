import React, { useEffect, useRef, useState, useCallback } from 'react';
import { ArrowDown } from 'lucide-react';

export function useChatScroll(dependencies: any[] = []) {
  const streamWrapRef = useRef<HTMLDivElement>(null);
  const streamInnerRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const checkAtBottom = useCallback(() => {
    const el = streamWrapRef.current;
    if (!el) return true;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    return distanceFromBottom <= 40;
  }, []);

  const handleStreamScroll = useCallback(() => {
    const el = streamWrapRef.current;
    if (!el) return;
    const atBottom = checkAtBottom();
    isAtBottomRef.current = atBottom;
    setShowScrollBottom(!atBottom && el.scrollHeight > el.clientHeight + 80);
  }, [checkAtBottom]);

  // When user actively wheels up, immediately release auto-scroll pin
  const handleStreamWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      isAtBottomRef.current = false;
      setShowScrollBottom(true);
    }
  }, []);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = streamWrapRef.current;
    if (!el) return;
    isAtBottomRef.current = true;
    setShowScrollBottom(false);
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  // Keep scroll pinned to bottom on content changes via ResizeObserver
  useEffect(() => {
    const wrap = streamWrapRef.current;
    const inner = streamInnerRef.current;
    if (!wrap || !inner) return;

    const ro = new ResizeObserver(() => {
      if (isAtBottomRef.current && wrap) {
        wrap.scrollTop = wrap.scrollHeight;
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  // Trigger scroll on explicit dependency changes if pinned
  useEffect(() => {
    const el = streamWrapRef.current;
    if (el && isAtBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, dependencies);

  const ScrollToBottomButton = useCallback(() => {
    if (!showScrollBottom) return null;
    return (
      <button
        type="button"
        className="chat-scroll-bottom-btn"
        onClick={() => scrollToBottom(true)}
        title="Jump to latest messages"
      >
        <ArrowDown size={13} />
        <span>Latest</span>
      </button>
    );
  }, [showScrollBottom, scrollToBottom]);

  return {
    streamWrapRef,
    streamInnerRef,
    isAtBottomRef,
    showScrollBottom,
    handleStreamScroll,
    handleStreamWheel,
    scrollToBottom,
    ScrollToBottomButton
  };
}
