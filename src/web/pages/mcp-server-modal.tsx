import React, { useMemo, useState } from 'react';
import { CheckCircle2, Eye, EyeOff, FileJson, Github, PlugZap, RotateCw, ShieldAlert, Sparkles, XCircle } from 'lucide-react';
import { capabilityProfiles, type CapabilityProfile } from '../../shared/capability-profile';
import {
  GITHUB_TOOLSETS,
  GITHUB_TOOLSET_PRESETS,
  MCP_PRESET_CATALOG,
  MCP_RUNTIME_TARGETS,
  buildGitHubMcpConfig,
  inspectGitHubMcpServer,
  parseMcpConfigJson,
  type McpPresetDefinition,
  type McpRuntimeTarget,
  type ParsedMcpServerDraft
} from '../../shared/mcp-catalog';
import { api, cx, realProjectId, type Item } from '../lib';
import { ErrorNote, Field, Modal, Segmented, Switch, useSubmit, useWorkspace } from '../ui';

export interface McpServerModalProps {
  server?: Item;
  initialPresetId?: string;
  initialImportJson?: boolean;
  defaultProjectId?: string;
  onSaved?: (server: Item) => void;
  onClose: () => void;
}

type ModalMode = 'custom' | 'github' | 'import';
type GitHubTransportMode = 'remote' | 'docker' | 'binary';

function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key) env[key] = val;
    }
  }
  return env;
}

function formatEnvLines(env?: Record<string, string>): string {
  if (!env || typeof env !== 'object') return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function computeEnvPatch(initialEnv: Record<string, string>, nextEnv: Record<string, string>): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const key of Object.keys(initialEnv)) {
    if (!(key in nextEnv)) {
      patch[key] = null;
    }
  }
  for (const [key, value] of Object.entries(nextEnv)) {
    if (initialEnv[key] !== value) {
      patch[key] = value;
    }
  }
  return patch;
}

function hasLockdownFlag(server?: Item): boolean {
  if (!server) return false;
  const env = server.env && typeof server.env === 'object' ? server.env : {};
  if (String(env['X-MCP-Lockdown'] || '').toLowerCase() === 'true') return true;
  const args = Array.isArray(server.args) ? server.args.map(String) : [];
  return args.includes('--lockdown-mode') || args.includes('--lockdown-mode=true');
}

export function McpServerModal({
  server,
  initialPresetId,
  initialImportJson,
  defaultProjectId,
  onSaved,
  onClose
}: McpServerModalProps) {
  const { state, project, refresh, notify, isAdmin } = useWorkspace();

  const existingInspection = useMemo(() => inspectGitHubMcpServer(server), [server]);
  const initialPreset = useMemo(() => {
    const id = server?.presetId || initialPresetId || (existingInspection.isGitHub ? 'github' : '');
    return id ? MCP_PRESET_CATALOG.find((p) => p.id === id) : undefined;
  }, [server, initialPresetId, existingInspection.isGitHub]);

  const initialModalMode: ModalMode = useMemo(() => {
    if (server) return existingInspection.isGitHub ? 'github' : 'custom';
    if (initialImportJson) return 'import';
    if (initialPresetId === 'github') return 'github';
    return 'custom';
  }, [server, existingInspection.isGitHub, initialImportJson, initialPresetId]);

  const initialScope = useMemo(() => {
    if (server) return server.projectId || '';
    const candidate = defaultProjectId !== undefined ? defaultProjectId : project;
    return realProjectId(candidate) || (isAdmin ? '' : state.projects[0]?.id || '');
  }, [server, defaultProjectId, project, isAdmin, state.projects]);

  const [mode, setMode] = useState<ModalMode>(initialModalMode);
  const [presetId, setPresetId] = useState<string>(
    server ? server.presetId || (existingInspection.isGitHub ? 'github' : '') : initialPresetId || ''
  );
  const [githubView, setGithubView] = useState<'guided' | 'raw'>('guided');

  // Shared fields
  const [name, setName] = useState<string>(() => {
    if (server) return server.name || '';
    if (initialPreset) return initialPreset.name;
    return '';
  });
  const [description, setDescription] = useState<string>(() => {
    if (server) return server.description || '';
    if (initialPreset) return initialPreset.description;
    return '';
  });
  const [type, setType] = useState<'stdio' | 'sse'>(() => {
    if (server) return server.type === 'sse' ? 'sse' : 'stdio';
    if (initialPreset) return initialPreset.defaultType;
    return 'stdio';
  });
  const [command, setCommand] = useState<string>(() => {
    if (server) return server.command || '';
    if (initialPreset && initialPreset.defaultType === 'stdio') return initialPreset.defaultCommand || '';
    return '';
  });
  const [args, setArgs] = useState<string>(() => {
    if (server) return Array.isArray(server.args) ? server.args.join(' ') : server.args || '';
    if (initialPreset && initialPreset.defaultType === 'stdio' && initialPreset.defaultArgs) {
      return initialPreset.defaultArgs.join(' ');
    }
    return '';
  });
  const [cwd, setCwd] = useState<string>(server?.cwd || '');
  const [url, setUrl] = useState<string>(() => {
    if (server) return server.url || '';
    if (initialPreset && initialPreset.defaultType === 'sse') return initialPreset.defaultUrl || '';
    return '';
  });

  const initialEnv = useMemo<Record<string, string>>(
    () => (server?.env && typeof server.env === 'object' && !Array.isArray(server.env) ? { ...server.env } : {}),
    [server]
  );
  const [envText, setEnvText] = useState<string>(() => {
    if (server) return formatEnvLines(initialEnv);
    if (initialPreset?.defaultEnv) return formatEnvLines(initialPreset.defaultEnv);
    return '';
  });
  const [envDirty, setEnvDirty] = useState(false);

  const [enabled, setEnabled] = useState<boolean>(server ? server.enabled !== false : true);
  const [projectId, setProjectId] = useState<string>(initialScope);
  const [excludedProjectIds, setExcludedProjectIds] = useState<string[]>(
    Array.isArray(server?.excludedProjectIds) ? server.excludedProjectIds : []
  );
  const [overridesGlobal, setOverridesGlobal] = useState<boolean>(() => {
    if (server?.overridesGlobal !== undefined) return Boolean(server.overridesGlobal);
    return Boolean(realProjectId(initialScope) && (initialPresetId === 'github' || existingInspection.isGitHub));
  });

  // Governance
  const [targets, setTargets] = useState<McpRuntimeTarget[]>(() => {
    if (Array.isArray(server?.targets) && server.targets.length) {
      return server.targets.filter((t: string): t is McpRuntimeTarget =>
        (MCP_RUNTIME_TARGETS as readonly string[]).includes(t)
      );
    }
    if (initialPreset?.defaultTargets?.length) return [...initialPreset.defaultTargets];
    return ['chat', 'jobs'];
  });
  const [minProfile, setMinProfile] = useState<CapabilityProfile>(() => {
    if (server?.minProfile) return server.minProfile as CapabilityProfile;
    if (initialPreset?.defaultMinProfile) return initialPreset.defaultMinProfile;
    return 'orchestrator';
  });
  const [toolPrefix, setToolPrefix] = useState<string>(server?.toolPrefix || '');
  const [disabledTools, setDisabledTools] = useState<string[]>(
    Array.isArray(server?.disabledTools) ? server.disabledTools : []
  );

  // Guided GitHub Wizard state
  const [ghMode, setGhMode] = useState<GitHubTransportMode>(() => {
    if (server && existingInspection.isGitHub && existingInspection.mode) return existingInspection.mode;
    return 'remote';
  });
  const [ghToken, setGhToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [ghHost, setGhHost] = useState<string>(existingInspection.githubHost || '');
  const [ghUrl, setGhUrl] = useState<string>(() => {
    if (server?.url) return server.url;
    return 'https://api.githubcopilot.com/mcp/';
  });
  const [ghToolsets, setGhToolsets] = useState<string[]>(() => {
    if (server && existingInspection.isGitHub) return existingInspection.toolsets;
    return [...GITHUB_TOOLSET_PRESETS[0].toolsets];
  });
  const [ghReadOnly, setGhReadOnly] = useState<boolean>(
    server && existingInspection.isGitHub ? existingInspection.readOnly : false
  );
  const [ghLockdown, setGhLockdown] = useState<boolean>(hasLockdownFlag(server));

  // JSON Import state
  const [jsonText, setJsonText] = useState('');
  const parsedImport = useMemo<{ drafts: ParsedMcpServerDraft[]; error?: string }>(() => {
    if (!jsonText.trim()) return { drafts: [] };
    try {
      return { drafts: parseMcpConfigJson(jsonText) };
    } catch (e) {
      return { drafts: [], error: (e as Error).message };
    }
  }, [jsonText]);

  // Live Test state
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<Item | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const { busy, error, submit } = useSubmit();

  const isGuidedGitHub = mode === 'github' && githubView === 'guided';
  const isGitHubActive = mode === 'github' || presetId === 'github';
  const effectiveProjectId = realProjectId(projectId) || undefined;

  const applyPresetDefaults = (preset?: McpPresetDefinition) => {
    setPresetId(preset?.id || '');
    setDescription(preset?.description || '');
    setTargets(preset ? [...preset.defaultTargets] : ['chat', 'jobs']);
    setMinProfile(preset?.defaultMinProfile ?? 'orchestrator');
    setOverridesGlobal(Boolean(effectiveProjectId && preset?.id === 'github'));
  };

  const applyPreset = (preset: McpPresetDefinition) => {
    setTestResult(null);
    setTestError(null);
    applyPresetDefaults(preset);
    setName(preset.name);
    if (preset.id === 'github') {
      setMode('github');
      setGithubView('guided');
      setGhMode('remote');
      setGhUrl(preset.defaultUrl || 'https://api.githubcopilot.com/mcp/');
      setGhToolsets([...GITHUB_TOOLSET_PRESETS[0].toolsets]);
      setGhReadOnly(false);
      setGhLockdown(false);
    } else {
      setMode('custom');
      setType(preset.defaultType);
      setCommand(preset.defaultType === 'stdio' ? preset.defaultCommand || '' : '');
      setArgs(preset.defaultType === 'stdio' && preset.defaultArgs ? preset.defaultArgs.join(' ') : '');
      setUrl(preset.defaultType === 'sse' ? preset.defaultUrl || '' : '');
      setEnvText(preset.defaultEnv ? formatEnvLines(preset.defaultEnv) : '');
      setEnvDirty(Boolean(preset.defaultEnv));
    }
  };

  const selectCustomMode = () => {
    setTestResult(null);
    setTestError(null);
    setMode('custom');
    if (!server) {
      setPresetId('');
    }
  };

  const toggleTarget = (target: McpRuntimeTarget) => {
    setTargets((prev) => {
      if (prev.includes(target)) {
        if (prev.length <= 1) return prev;
        return prev.filter((t) => t !== target);
      }
      return [...prev, target];
    });
  };

  const toggleToolset = (id: string) => {
    setGhToolsets((prev) => (prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]));
  };

  const toggleExcludedProject = (id: string) => {
    setExcludedProjectIds((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]));
  };

  const toggleDisabledTool = (toolName: string) => {
    setDisabledTools((prev) =>
      prev.includes(toolName) ? prev.filter((t) => t !== toolName) : [...prev, toolName]
    );
  };

  const handleGitHubViewChange = (nextView: 'guided' | 'raw') => {
    if (nextView === 'raw' && githubView === 'guided') {
      const built = buildGitHubMcpConfig({
        mode: ghMode,
        token: ghToken.trim() || undefined,
        url: ghUrl,
        githubHost: ghHost,
        toolsets: ghToolsets,
        readOnly: ghReadOnly,
        lockdown: ghLockdown
      });
      setType(built.type);
      setUrl(built.url || '');
      setCommand(built.command || '');
      setArgs((built.args || []).join(' '));
      if (!server && Object.keys(built.env).length > 0) {
        setEnvText(formatEnvLines(built.env));
        setEnvDirty(true);
      }
    }
    setGithubView(nextView);
  };

  const buildPayload = (forTest = false): Item => {
    const commonGovernance: Item = {
      name: name.trim() || (isGitHubActive ? 'GitHub' : ''),
      description: description.trim(),
      enabled,
      projectId: effectiveProjectId,
      presetId: presetId.trim() || (server ? null : undefined),
      targets,
      minProfile,
      toolPrefix: toolPrefix.trim() || (server ? null : undefined),
      disabledTools,
      excludedProjectIds: !effectiveProjectId ? excludedProjectIds : [],
      overridesGlobal: effectiveProjectId && presetId ? overridesGlobal : false
    };

    if (isGuidedGitHub) {
      const built = buildGitHubMcpConfig({
        mode: ghMode,
        token: ghToken.trim() || undefined,
        url: ghUrl,
        githubHost: ghHost,
        toolsets: ghToolsets,
        readOnly: ghReadOnly,
        lockdown: ghLockdown
      });

      if (server) {
        const envPatch: Record<string, string | null> = {
          'X-MCP-Toolsets': ghMode === 'remote' && ghToolsets.length ? ghToolsets.join(',') : null,
          'X-MCP-Readonly': ghMode === 'remote' && ghReadOnly ? 'true' : null,
          'X-MCP-Lockdown': ghMode === 'remote' && ghLockdown ? 'true' : null,
          GITHUB_HOST: ghHost.trim() || null
        };
        if (ghToken.trim()) {
          if (ghMode === 'remote') {
            envPatch.Authorization = `Bearer ${ghToken.trim()}`;
            envPatch.GITHUB_PERSONAL_ACCESS_TOKEN = null;
            envPatch.GITHUB_TOKEN = null;
          } else {
            envPatch.GITHUB_PERSONAL_ACCESS_TOKEN = ghToken.trim();
            envPatch.Authorization = null;
            envPatch.GITHUB_TOKEN = null;
          }
        }
        const patchPayload: Item = {
          ...(forTest ? { serverId: server.id, verifyGitHub: true } : commonGovernance),
          name: name.trim() || 'GitHub',
          type: built.type,
          url: built.type === 'sse' ? built.url : null,
          command: built.type === 'stdio' ? built.command : null,
          args: built.type === 'stdio' ? built.args || [] : [],
          presetId: 'github',
          envPatch
        };
        return patchPayload;
      }

      const createPayload: Item = {
        ...(forTest ? { verifyGitHub: true } : commonGovernance),
        name: name.trim() || 'GitHub',
        type: built.type,
        url: built.type === 'sse' ? built.url : undefined,
        command: built.type === 'stdio' ? built.command : undefined,
        args: built.type === 'stdio' ? built.args || [] : undefined,
        env: Object.keys(built.env).length ? built.env : undefined,
        presetId: 'github'
      };
      return createPayload;
    }

    // Custom / Raw mode
    const parsedEnv = parseEnvLines(envText);
    if (server) {
      const envPatch = envDirty ? computeEnvPatch(initialEnv, parsedEnv) : undefined;
      return {
        ...(forTest ? { serverId: server.id, verifyGitHub: isGitHubActive } : commonGovernance),
        name: name.trim(),
        type,
        command: type === 'stdio' ? command.trim() : null,
        args: type === 'stdio' ? args.split(/\s+/).filter(Boolean) : [],
        cwd: type === 'stdio' ? cwd.trim() || null : null,
        url: type === 'sse' ? url.trim() : null,
        presetId: presetId.trim() || null,
        ...(envPatch && Object.keys(envPatch).length ? { envPatch } : {})
      };
    }

    return {
      ...(forTest ? { verifyGitHub: isGitHubActive } : commonGovernance),
      name: name.trim(),
      type,
      command: type === 'stdio' ? command.trim() : undefined,
      args: type === 'stdio' ? args.split(/\s+/).filter(Boolean) : undefined,
      cwd: type === 'stdio' ? cwd.trim() || undefined : undefined,
      url: type === 'sse' ? url.trim() : undefined,
      env: Object.keys(parsedEnv).length ? parsedEnv : undefined
    };
  };

  const canTestOrSubmit = (): boolean => {
    if (mode === 'import') return parsedImport.drafts.length > 0 && !parsedImport.error;
    if (!name.trim()) return false;
    if (isGuidedGitHub) {
      if (!server && !ghToken.trim()) return false;
      if (ghMode === 'remote' && !ghUrl.trim()) return false;
      return true;
    }
    return type === 'stdio' ? Boolean(command.trim()) : Boolean(url.trim());
  };

  const runLiveTest = async () => {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const payload = buildPayload(true);
      const res = await api('/mcp-servers/test', 'POST', payload);
      setTestResult(res);
    } catch (e) {
      setTestError((e as Error).message);
    } finally {
      setTesting(false);
    }
  };

  const loadDraftIntoForm = (draft: ParsedMcpServerDraft) => {
    const preset = MCP_PRESET_CATALOG.find(p => p.id === draft.presetId);
    applyPresetDefaults(preset);
    setToolPrefix('');
    setDisabledTools([]);
    setShowToken(false);
    setName(draft.name);
    setType(draft.type);
    setCommand(draft.command || '');
    setArgs(Array.isArray(draft.args) ? draft.args.join(' ') : '');
    setCwd(draft.cwd || '');
    setUrl(draft.url || '');
    setEnvText(draft.env ? formatEnvLines(draft.env) : '');
    setEnvDirty(Boolean(draft.env && Object.keys(draft.env).length));
    if (draft.presetId === 'github') {
      const insp = inspectGitHubMcpServer(draft);
      setMode('github');
      setGithubView('guided');
      setGhMode(insp.mode ?? 'remote');
      setGhUrl(draft.url || preset?.defaultUrl || 'https://api.githubcopilot.com/mcp/');
      setGhHost(insp.githubHost || '');
      setGhReadOnly(insp.readOnly);
      setGhLockdown(hasLockdownFlag(draft));
      setGhToolsets(insp.toolsets);
      const env = draft.env || {};
      const auth = env.Authorization || env.authorization || '';
      const bearerMatch = /^(?:Bearer|token)\s+(\S+)$/i.exec(auth);
      const token = env.GITHUB_PERSONAL_ACCESS_TOKEN || env.GITHUB_TOKEN || bearerMatch?.[1] || '';
      setGhToken(token);
    } else {
      setGhToken('');
      setGhHost('');
      setMode('custom');
    }
  };

  const handleSave = async () => {
    if (mode === 'import') {
      let lastCreated: Item | undefined;
      for (const draft of parsedImport.drafts) {
        lastCreated = await api('/mcp-servers', 'POST', {
          ...draft,
          description: '',
          enabled: true,
          projectId: effectiveProjectId
        });
      }
      notify(`Imported ${parsedImport.drafts.length} MCP server${parsedImport.drafts.length === 1 ? '' : 's'}`);
      await refresh();
      if (lastCreated) onSaved?.(lastCreated);
      onClose();
      return;
    }

    const payload = buildPayload(false);
    let saved: Item;
    if (server) {
      saved = await api(`/mcp-servers/${server.id}`, 'PATCH', payload);
      notify(`Updated MCP Server "${payload.name}"`);
    } else {
      saved = await api('/mcp-servers', 'POST', payload);
      notify(`Added MCP Server "${payload.name}"`);
    }
    await refresh();
    onSaved?.(saved);
    onClose();
  };

  const title = server
    ? `Edit MCP Server: ${server.name}`
    : mode === 'github'
      ? 'Connect GitHub MCP Server'
      : mode === 'import'
        ? 'Import MCP Servers from JSON'
        : 'Add Model Context Protocol (MCP) Server';

  return (
    <Modal
      title={title}
      size="lg"
      onClose={onClose}
      footer={
        <>
          {mode !== 'import' && (
            <button
              type="button"
              className="btn"
              style={{ marginRight: 'auto' }}
              disabled={busy || testing || !canTestOrSubmit()}
              onClick={() => void runLiveTest()}
            >
              {testing ? <RotateCw size={13} className="spin" /> : <PlugZap size={13} />}
              <span>{testing ? 'Testing…' : 'Test connection'}</span>
            </button>
          )}
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {mode === 'import' && parsedImport.drafts.length === 1 && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => loadDraftIntoForm(parsedImport.drafts[0])}
            >
              Load into form
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !canTestOrSubmit()}
            onClick={() => void submit(handleSave)}
          >
            {busy && <RotateCw size={13} className="spin" />}
            <span>
              {mode === 'import'
                ? `Import MCP server${parsedImport.drafts.length === 1 ? '' : 's'}${parsedImport.drafts.length ? ` (${parsedImport.drafts.length})` : ''}`
                : server
                  ? 'Save changes'
                  : 'Add MCP server'}
            </span>
          </button>
        </>
      }
    >
      <ErrorNote>{error}</ErrorNote>

      {!server && (
        <div className="mcp-preset-bar" role="group" aria-label="MCP server templates">
          <button
            type="button"
            className={cx('mcp-preset-pill', mode === 'custom' && !presetId && 'active')}
            onClick={selectCustomMode}
          >
            Custom
          </button>
          <button
            type="button"
            className={cx('mcp-preset-pill', mode === 'import' && 'active')}
            onClick={() => {
              setMode('import');
              setTestResult(null);
              setTestError(null);
            }}
          >
            <FileJson size={12} />
            <span>{'{ } Import JSON'}</span>
          </button>
          {MCP_PRESET_CATALOG.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={cx(
                'mcp-preset-pill',
                preset.featured && 'featured',
                presetId === preset.id && mode !== 'import' && 'active'
              )}
              title={preset.description}
              onClick={() => applyPreset(preset)}
            >
              {preset.id === 'github' && <Github size={12} />}
              <span>{preset.featured ? `${preset.name} ★` : preset.name}</span>
            </button>
          ))}
        </div>
      )}

      {mode === 'import' ? (
        <div className="stack-sm">
          <Field
            label="MCP configuration JSON"
            hint='Paste a standard {"mcpServers": {...}} block (Claude Desktop, Cursor, VS Code) or a direct server map.'
          >
            <textarea
              rows={8}
              style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              placeholder={'{\n  "mcpServers": {\n    "github": {\n      "type": "http",\n      "url": "https://api.githubcopilot.com/mcp/",\n      "headers": { "Authorization": "Bearer ghp_..." }\n    }\n  }\n}'}
            />
          </Field>
          {parsedImport.error && <ErrorNote>{parsedImport.error}</ErrorNote>}
          {parsedImport.drafts.length > 0 && (
            <div className="mcp-import-preview">
              <div className="mcp-section-heading">
                <strong>Ready to import ({parsedImport.drafts.length})</strong>
              </div>
              {parsedImport.drafts.map((d, idx) => (
                <div key={`${d.name}-${idx}`} className="mcp-import-row">
                  <div className="row-title-line">
                    <strong>{d.name}</strong>
                    <span className="tag">{d.type}</span>
                    {d.presetId === 'github' && <span className="tag tag-accent">GitHub</span>}
                    {d.env && Object.keys(d.env).length > 0 && (
                      <span className="tag">{Object.keys(d.env).length} env</span>
                    )}
                  </div>
                  <code className="muted" style={{ fontSize: 11 }}>
                    {d.type === 'sse' ? d.url : `${d.command} ${(d.args || []).join(' ')}`}
                  </code>
                </div>
              ))}
            </div>
          )}
          <Field label="Scope">
            <select value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {isAdmin && <option value="">All projects (workspace-wide)</option>}
              {state.projects.map((p: Item) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      ) : (
        <div className="stack-sm">
          {mode === 'github' && (
            <div className="mcp-wizard-header">
              <div className="row-title-line">
                <Github size={16} />
                <strong>GitHub MCP Server</strong>
                {existingInspection.hasToken && server && (
                  <span className="tag tag-accent">Token stored</span>
                )}
              </div>
              <Segmented
                size="sm"
                value={githubView}
                onChange={(v) => handleGitHubViewChange(v as 'guided' | 'raw')}
                options={[
                  { value: 'guided', label: 'Guided GitHub Setup' },
                  { value: 'raw', label: 'Raw Configuration' }
                ]}
              />
            </div>
          )}

          {isGuidedGitHub ? (
            <div className="stack-sm">
              <div className="form-grid-2">
                <Field label="Server name">
                  <input
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="GitHub"
                  />
                </Field>
                <Field label="Description">
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="GitHub repositories, PRs, issues, and Actions"
                  />
                </Field>
              </div>

              <Field label="Transport mode">
                <Segmented
                  size="sm"
                  value={ghMode}
                  onChange={(v) => setGhMode(v as GitHubTransportMode)}
                  options={[
                    { value: 'remote', label: 'Remote (Copilot HTTP)' },
                    { value: 'docker', label: 'Docker (stdio)' },
                    { value: 'binary', label: 'Local Binary' }
                  ]}
                />
                <small className="field-hint">
                  {ghMode === 'remote'
                    ? 'Connects over HTTPS to https://api.githubcopilot.com/mcp/ — no local Docker image or binary required.'
                    : ghMode === 'docker'
                      ? 'Runs ghcr.io/github/github-mcp-server via Docker stdio.'
                      : 'Runs a locally installed github-mcp-server stdio binary.'}
                </small>
              </Field>

              <Field
                label="GitHub Personal Access Token (PAT)"
                hint={
                  server
                    ? 'Leave blank to keep the currently stored token. Enter a new token to rotate credentials.'
                    : 'Fine-grained or classic PAT. Also enables automatic private HTTPS Git clone & fetch in Orchestra.'
                }
              >
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type={showToken ? 'text' : 'password'}
                    style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 12 }}
                    value={ghToken}
                    onChange={(e) => setGhToken(e.target.value)}
                    placeholder={server ? 'Leave blank to keep stored token' : 'ghp_... or github_pat_...'}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-label={showToken ? 'Hide token' : 'Show token'}
                    onClick={() => setShowToken((v) => !v)}
                  >
                    {showToken ? <EyeOff size={13} /> : <Eye size={13} />}
                    <span>{showToken ? 'Hide' : 'Show'}</span>
                  </button>
                </div>
              </Field>

              <div className="mcp-info-banner">
                <strong>Recommended PAT permissions:</strong> Contents, Pull requests, Issues, Metadata (optional: Actions &amp; Code security). Orchestra also uses this credential for private HTTPS Git authentication.
              </div>

              <div className="form-grid-2">
                {ghMode === 'remote' && (
                  <Field label="Remote MCP URL">
                    <input
                      type="url"
                      value={ghUrl}
                      onChange={(e) => setGhUrl(e.target.value)}
                      placeholder="https://api.githubcopilot.com/mcp/"
                    />
                  </Field>
                )}
                <Field label="GitHub Host (Enterprise, optional)">
                  <input
                    value={ghHost}
                    onChange={(e) => setGhHost(e.target.value)}
                    placeholder="github.com (default) or github.company.com"
                  />
                </Field>
              </div>

              <div className="stack-xs">
                <div className="mcp-section-heading">
                  <strong>Toolsets &amp; Safety</strong>
                  <div className="toolbar-actions" style={{ flexWrap: 'wrap' }}>
                    {GITHUB_TOOLSET_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className="btn btn-xs"
                        title={preset.description}
                        onClick={() => {
                          setGhToolsets([...preset.toolsets]);
                          setGhReadOnly(preset.readOnly);
                        }}
                      >
                        <Sparkles size={11} />
                        <span>{preset.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mcp-chip-grid" role="group" aria-label="GitHub MCP toolsets">
                  {GITHUB_TOOLSETS.map((ts) => {
                    const active = ghToolsets.includes(ts.id);
                    return (
                      <button
                        key={ts.id}
                        type="button"
                        aria-pressed={active}
                        className={cx('mcp-chip', active && 'active')}
                        title={ts.description}
                        onClick={() => toggleToolset(ts.id)}
                      >
                        {ts.label}
                      </button>
                    );
                  })}
                </div>
                <div className="mcp-safety-row">
                  <label className="mcp-inline-toggle">
                    <Switch checked={ghReadOnly} onChange={setGhReadOnly} />
                    <span>
                      <strong>Read-Only Mode</strong>
                      <small className="muted"> — Restrict GitHub MCP to read/inspect operations only</small>
                    </span>
                  </label>
                  <label className="mcp-inline-toggle">
                    <Switch checked={ghLockdown} onChange={setGhLockdown} />
                    <span>
                      <strong>Lockdown Mode</strong>
                      <small className="muted"> — Restrict public repo content from untrusted users</small>
                    </span>
                  </label>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="form-grid-2">
                <Field label="Server name">
                  <input
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Filesystem MCP, Git MCP, SQLite MCP"
                  />
                </Field>
                <Field label="Transport Type">
                  <select value={type} onChange={(e) => setType(e.target.value as 'stdio' | 'sse')}>
                    <option value="stdio">stdio (Subprocess command)</option>
                    <option value="sse">sse / HTTP (Remote Streamable HTTP)</option>
                  </select>
                </Field>
              </div>
              <Field label="Description">
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Available tools and purpose for agents…"
                />
              </Field>

              {type === 'stdio' ? (
                <>
                  <div className="form-grid-2">
                    <Field label="Executable command" hint="e.g. npx, uvx, node, python3, or binary path">
                      <input
                        required
                        value={command}
                        onChange={(e) => setCommand(e.target.value)}
                        placeholder="npx, uvx, or /path/to/binary"
                      />
                    </Field>
                    <Field label="Command arguments" hint="Space-separated arguments">
                      <input
                        value={args}
                        onChange={(e) => setArgs(e.target.value)}
                        placeholder="-y @modelcontextprotocol/server-filesystem /tmp"
                      />
                    </Field>
                  </div>
                  <Field label="Working directory (optional)">
                    <input
                      value={cwd}
                      onChange={(e) => setCwd(e.target.value)}
                      placeholder="Defaults to server root directory"
                    />
                  </Field>
                </>
              ) : (
                <Field label="Server SSE URL" hint="Streamable HTTP / SSE endpoint">
                  <input
                    required
                    type="url"
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="http://localhost:8000/sse"
                  />
                </Field>
              )}

              <Field
                label="Environment variables / HTTP headers"
                hint={
                  server
                    ? 'KEY=VALUE pairs, one per line. Unchanged when untouched.'
                    : 'KEY=VALUE pairs, one per line (optional)'
                }
              >
                <textarea
                  rows={3}
                  value={envText}
                  onChange={(e) => {
                    setEnvText(e.target.value);
                    setEnvDirty(true);
                  }}
                  placeholder={'API_KEY=xyz\nDEBUG=1'}
                />
              </Field>
            </>
          )}

          {/* Scoping & Status */}
          <div className="form-grid-2">
            <Field label="Scope">
              <select
                value={projectId}
                onChange={(e) => {
                  const next = e.target.value;
                  setProjectId(next);
                  if (realProjectId(next) && presetId === 'github') {
                    setOverridesGlobal(true);
                  }
                }}
              >
                {isAdmin && <option value="">All projects (workspace-wide)</option>}
                {state.projects.map((p: Item) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Status">
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, cursor: 'pointer' }}>
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                <span>Enable this MCP server for agents</span>
              </label>
            </Field>
          </div>

          {!effectiveProjectId && state.projects.length > 0 && (
            <div className="stack-xs">
              <label className="field-label">Exclude projects from this global server (optional)</label>
              <div className="mcp-chip-grid" role="group" aria-label="Excluded projects">
                {state.projects.map((p: Item) => {
                  const excluded = excludedProjectIds.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={excluded}
                      className={cx('mcp-chip', excluded && 'excluded')}
                      onClick={() => toggleExcludedProject(p.id)}
                    >
                      {excluded ? `✕ ${p.name}` : p.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {effectiveProjectId && presetId && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
              <input
                type="checkbox"
                checked={overridesGlobal}
                onChange={(e) => setOverridesGlobal(e.target.checked)}
              />
              <span>Override workspace-wide {presetId} MCP server for this project</span>
            </label>
          )}

          {/* Runtime Governance */}
          <div className="mcp-gov-box">
            <div className="form-grid-3">
              <Field label="Runtime targets">
                <div style={{ display: 'flex', gap: 12, marginTop: 6 }}>
                  {MCP_RUNTIME_TARGETS.map((t) => (
                    <label key={t} style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={targets.includes(t)}
                        onChange={() => toggleTarget(t)}
                      />
                      <span>{t === 'chat' ? 'Chat' : 'Workers (Jobs)'}</span>
                    </label>
                  ))}
                </div>
              </Field>
              <Field label="Minimum capability profile">
                <select value={minProfile} onChange={(e) => setMinProfile(e.target.value as CapabilityProfile)}>
                  {capabilityProfiles.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Tool prefix (optional)">
                <input
                  value={toolPrefix}
                  onChange={(e) => setToolPrefix(e.target.value)}
                  placeholder="auto from name"
                  maxLength={40}
                />
              </Field>
            </div>
          </div>

          {/* Live Test Output */}
          {testError && <ErrorNote>{testError}</ErrorNote>}
          {testResult && (
            <div className={cx('mcp-test-result', testResult.ok ? 'ok' : 'bad')} role="status">
              <div className="row-title-line">
                {testResult.ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                <strong>{testResult.ok ? 'Connection verified' : 'Connection failed'}</strong>
                {typeof testResult.latencyMs === 'number' && <span className="tag">{testResult.latencyMs}ms</span>}
                {testResult.ok && (
                  <span className="tag">
                    {testResult.toolCount} tool{testResult.toolCount === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              {testResult.error && <div className="tone-bad-text" style={{ fontSize: 12 }}>{testResult.error}</div>}
              {testResult.githubIdentity && (
                <div className="mcp-gh-identity">
                  {testResult.githubIdentity.ok ? (
                    <>
                      <span>
                        Authenticated as <strong>@{testResult.githubIdentity.login}</strong>
                      </span>
                      {Array.isArray(testResult.githubIdentity.scopes) && testResult.githubIdentity.scopes.length > 0 && (
                        <span className="tag">Scopes: {testResult.githubIdentity.scopes.join(', ')}</span>
                      )}
                      {typeof testResult.githubIdentity.rateLimitRemaining === 'number' && (
                        <span className="tag">Rate limit: {testResult.githubIdentity.rateLimitRemaining} left</span>
                      )}
                    </>
                  ) : (
                    <span className="tone-bad-text">
                      <ShieldAlert size={13} /> GitHub token check failed: {testResult.githubIdentity.error}
                    </span>
                  )}
                </div>
              )}
              {Array.isArray(testResult.tools) && testResult.tools.length > 0 && (
                <details open className="mcp-test-tools">
                  <summary>
                    Discovered tools ({testResult.tools.length - disabledTools.filter((d) => testResult.tools.some((t: Item) => t.name === d)).length}/{testResult.tools.length} enabled)
                  </summary>
                  <div className="mcp-tool-list">
                    {testResult.tools.map((t: Item) => {
                      const isEnabled = !disabledTools.includes(t.name);
                      return (
                        <label key={t.name} className="mcp-tool-item">
                          <input
                            type="checkbox"
                            checked={isEnabled}
                            onChange={() => toggleDisabledTool(t.name)}
                          />
                          <span>
                            <code>{t.name}</code>
                            {t.description && <span className="muted"> — {t.description}</span>}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </details>
              )}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
