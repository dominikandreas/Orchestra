import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { InspectorTab, WorkspaceMemoryFile } from './types';

type Params = {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  sessionId: string | null;
  activeSessionId?: string;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  generation: MutableRefObject<number>;
};

/** Manage curated memory file loading, draft editing, and reset on session switch. */
export function useWorkspaceMemory({
  api,
  sessionId,
  activeSessionId,
  inspectorOpen,
  inspectorTab,
  generation
}: Params) {
  const [memory, setMemory] = useState<WorkspaceMemoryFile[] | null>(null);
  const [memoryPath, setMemoryPath] = useState('MEMORY.md');
  const [memoryDrafts, setMemoryDrafts] = useState<Record<string, string>>({});
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState('');

  const memoryGeneration = useRef(0);
  const memoryPathRef = useRef(memoryPath);
  memoryPathRef.current = memoryPath;

  const loadMemory = useCallback(
    async (opts?: { resetDrafts?: boolean; clearPath?: string }) => {
      if (!sessionId) return;
      const epoch = generation.current;
      const memEpoch = ++memoryGeneration.current;
      setMemoryLoading(true);
      setMemoryError('');
      try {
        const result = (await api(
          `/workspace/sessions/${encodeURIComponent(sessionId)}/memory`
        )) as WorkspaceMemoryFile[];
        if (epoch !== generation.current || memEpoch !== memoryGeneration.current) return;
        setMemory(result);
        const preferred = result.some((f) => f.path === memoryPathRef.current)
          ? memoryPathRef.current
          : result.find((f) => f.path === 'MEMORY.md')?.path || result[0]?.path || 'MEMORY.md';
        setMemoryPath(preferred);
        if (opts?.resetDrafts) {
          setMemoryDrafts({});
        } else if (opts?.clearPath) {
          const cleared = opts.clearPath;
          setMemoryDrafts((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, cleared)) return prev;
            const next = { ...prev };
            delete next[cleared];
            return next;
          });
        }
      } catch (e) {
        if (epoch === generation.current && memEpoch === memoryGeneration.current) {
          setMemoryError((e as Error).message || 'Could not load curated memory');
        }
      } finally {
        if (memEpoch === memoryGeneration.current) setMemoryLoading(false);
      }
    },
    [api, sessionId, generation]
  );

  // Auto-load memory whenever the inspector is open on the Memory tab
  useEffect(() => {
    if (activeSessionId && inspectorOpen && inspectorTab === 'memory' && memory === null && !memoryLoading && !memoryError) {
      void loadMemory();
    }
  }, [activeSessionId, inspectorOpen, inspectorTab, memory, memoryLoading, memoryError, loadMemory]);

  const resetMemory = useCallback(() => {
    memoryGeneration.current++;
    setMemory(null);
    setMemoryPath('MEMORY.md');
    setMemoryDrafts({});
    setMemoryLoading(false);
    setMemoryError('');
  }, []);

  const memoryDraft = Object.prototype.hasOwnProperty.call(memoryDrafts, memoryPath)
    ? memoryDrafts[memoryPath]
    : memory?.find((f) => f.path === memoryPath)?.content || '';

  const setMemoryDraft = useCallback(
    (nextDraft: string) => {
      setMemoryDrafts((prev) => ({ ...prev, [memoryPath]: nextDraft }));
    },
    [memoryPath]
  );

  return {
    memory,
    memoryPath,
    setMemoryPath,
    memoryDraft,
    setMemoryDraft,
    memoryLoading,
    memoryError,
    loadMemory,
    resetMemory
  };
}
