import { useEffect, useRef, useState } from 'react';

export function usePopover() {
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    function outside(event: Event) {
      // The target may have unmounted while the event bubbled to document.
      const container = root.current;
      if (container && (event.composedPath?.().includes(container) || container.contains(event.target as Node))) return;
      setOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      root.current?.querySelector('button')?.focus();
    }
    document.addEventListener('mousedown', outside);
    document.addEventListener('click', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('click', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  return { root, open, setOpen };
}
