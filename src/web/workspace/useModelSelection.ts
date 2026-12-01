import { useCallback, useEffect, useRef, useState } from 'react';
import type { Item } from '../lib';
import type { ModelSelectionProps } from './ModelThinkingPickers';
import type {
  ThinkingLevel,
  WorkspaceConnectionChoice,
  WorkspaceModelChoice,
  WorkspaceSession
} from './types';
import { isValidThinkingLevel, readStoredModelPref, writeStoredModelPref } from './utils';

type Params = {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  project: string;
  sessionId: string | null;
  session: WorkspaceSession | undefined;
  connections: Item[];
};

/** Manage project connection/model discovery, session preference sync, and localStorage persistence. */
export function useModelSelection({ api, project, sessionId, session, connections }: Params) {
  const [connection, setConnection] = useState('');
  const [model, setModel] = useState('');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(() => {
    const stored = readStoredModelPref(project);
    return isValidThinkingLevel(stored?.thinkingLevel) ? stored.thinkingLevel : 'off';
  });

  const [providerChoices, setProviderChoices] = useState<WorkspaceConnectionChoice[]>([]);
  const [connectionState, setConnectionState] = useState('loading');
  const [modelState, setModelState] = useState('idle');
  const [modelError, setModelError] = useState('');
  const [catalog, setCatalog] = useState<{
    project: string;
    connection: string;
    models: WorkspaceModelChoice[];
  } | null>(null);
  const [retry, setRetry] = useState(0);

  const lastConnProjectRef = useRef(project);
  const syncedSessionPrefRef = useRef<string | null>(null);
  const sessionPrefRef = useRef<{
    sessionId: string;
    connectionId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
  } | null>(null);

  const connectionRevision = JSON.stringify(
    connections.map((c) => [c.id, c.name, c.status, c.ownerId, c.shared, c.projects, c.config])
  );

  // Discover usable connections for the active project (including __global__)
  useEffect(() => {
    let stopped = false;
    const projectSwitched = lastConnProjectRef.current !== project;
    lastConnProjectRef.current = project;
    setProviderChoices([]);
    setConnectionState('loading');
    const stored = readStoredModelPref(project);
    if (projectSwitched) {
      const sessPref = sessionPrefRef.current?.sessionId === sessionId ? sessionPrefRef.current : null;
      if (!sessPref?.thinkingLevel) {
        setThinkingLevel(isValidThinkingLevel(stored?.thinkingLevel) ? stored.thinkingLevel : 'off');
      }
    }
    if (!project) {
      setConnectionState('empty');
      return;
    }
    api(`/workspace/projects/${encodeURIComponent(project)}/connections`)
      .then((list: WorkspaceConnectionChoice[]) => {
        if (stopped) return;
        setProviderChoices(list);
        setConnectionState(list.length ? 'ready' : 'empty');
        const currentStored = readStoredModelPref(project);
        const sessPref = sessionPrefRef.current?.sessionId === sessionId ? sessionPrefRef.current : null;
        setConnection((old) => {
          if (sessPref?.connectionId && list.some((c) => c.id === sessPref.connectionId)) {
            return sessPref.connectionId;
          }
          if (projectSwitched && currentStored?.connectionId && list.some((c) => c.id === currentStored.connectionId)) {
            return currentStored.connectionId;
          }
          if (list.some((c) => c.id === old)) return old;
          if (currentStored?.connectionId && list.some((c) => c.id === currentStored.connectionId)) {
            return currentStored.connectionId;
          }
          return list[0]?.id || '';
        });
      })
      .catch(() => {
        if (!stopped) setConnectionState('error');
      });
    return () => {
      stopped = true;
    };
  }, [project, connectionRevision, retry]);

  // Discover network models for the active (project, connection)
  useEffect(() => {
    let stopped = false;
    setCatalog(null);
    setModelError('');
    if (!project || !connection) {
      setModelState('idle');
      return;
    }
    setModelState('loading');
    api(`/workspace/projects/${encodeURIComponent(project)}/connections/${encodeURIComponent(connection)}/models`)
      .then((result) => {
        if (stopped) return;
        const models = (result?.models || []) as WorkspaceModelChoice[];
        setCatalog({ project, connection, models });
        const stored = readStoredModelPref(project);
        const sessPref = sessionPrefRef.current?.sessionId === sessionId ? sessionPrefRef.current : null;
        setModel((old) => {
          if (
            sessPref &&
            (!sessPref.connectionId || sessPref.connectionId === connection) &&
            sessPref.model &&
            models.some((m) => m.id === sessPref.model)
          ) {
            return sessPref.model;
          }
          if (models.some((m) => m.id === old)) return old;
          if (stored?.connectionId === connection && stored?.model && models.some((m) => m.id === stored.model)) {
            return stored.model;
          }
          return models[0]?.id || '';
        });
        setModelState(models.length ? 'ready' : 'empty');
      })
      .catch((e) => {
        if (!stopped) {
          setModelState('error');
          setModelError((e as Error).message || 'Model discovery failed. Check the connection and retry.');
        }
      });
    return () => {
      stopped = true;
    };
  }, [project, connection, connectionRevision, retry]);

  const validModels =
    catalog && catalog.project === project && catalog.connection === connection ? catalog.models : [];
  const validModel =
    connectionState === 'ready' &&
    providerChoices.some((c) => c.id === connection) &&
    validModels.some((m) => m.id === model);

  // Sync persisted connection, model, and thinking effort once when switching to a saved session
  useEffect(() => {
    if (!session?.id || syncedSessionPrefRef.current === session.id) return;
    syncedSessionPrefRef.current = session.id;
    const nextThinking = isValidThinkingLevel(session.thinkingLevel) ? session.thinkingLevel : undefined;
    const nextConn = typeof session.connectionId === 'string' && session.connectionId ? session.connectionId : undefined;
    const nextModel = typeof session.model === 'string' && session.model ? session.model : undefined;
    if (!nextConn && !nextModel && !nextThinking) {
      sessionPrefRef.current = null;
      return;
    }
    sessionPrefRef.current = {
      sessionId: session.id,
      connectionId: nextConn,
      model: nextModel,
      thinkingLevel: nextThinking
    };
    if (nextThinking) {
      setThinkingLevel(nextThinking);
    }
    if (nextConn && providerChoices.some((c) => c.id === nextConn)) {
      setConnection(nextConn);
      if (
        nextModel &&
        catalog?.project === project &&
        catalog?.connection === nextConn &&
        catalog.models.some((m) => m.id === nextModel)
      ) {
        setModel(nextModel);
      }
    } else if (
      !nextConn &&
      nextModel &&
      catalog?.project === project &&
      catalog?.connection === connection &&
      catalog.models.some((m) => m.id === nextModel)
    ) {
      setModel(nextModel);
    }
  }, [
    session?.id,
    session?.connectionId,
    session?.model,
    session?.thinkingLevel,
    providerChoices,
    catalog,
    project,
    connection
  ]);

  const handleConnectionChange = (nextConn: string) => {
    sessionPrefRef.current = null;
    if (sessionId) syncedSessionPrefRef.current = sessionId;
    setConnection(nextConn);
    writeStoredModelPref(project, nextConn, '', thinkingLevel);
  };

  const handleModelChange = (nextModel: string) => {
    sessionPrefRef.current = null;
    if (sessionId) syncedSessionPrefRef.current = sessionId;
    setModel(nextModel);
    writeStoredModelPref(project, connection, nextModel, thinkingLevel);
  };

  const handleThinkingLevelChange = (nextThinking: ThinkingLevel) => {
    sessionPrefRef.current = null;
    if (sessionId) syncedSessionPrefRef.current = sessionId;
    setThinkingLevel(nextThinking);
    writeStoredModelPref(project, connection, model, nextThinking);
  };

  const resetSessionPrefSync = useCallback(() => {
    syncedSessionPrefRef.current = null;
    sessionPrefRef.current = null;
  }, []);

  const modelSelection: ModelSelectionProps = {
    project,
    providerChoices,
    connectionState,
    connection,
    onConnectionChange: handleConnectionChange,
    validModels,
    modelState,
    modelError,
    model,
    onModelChange: handleModelChange,
    validModel,
    thinkingLevel,
    onThinkingLevelChange: handleThinkingLevelChange,
    onRetryDiscovery: () => setRetry((n) => n + 1)
  };

  return {
    connection,
    model,
    thinkingLevel,
    validModel,
    modelSelection,
    resetSessionPrefSync
  };
}
