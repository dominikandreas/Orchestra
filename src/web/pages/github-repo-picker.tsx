import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Github, Lock, Globe, RotateCw, Search } from 'lucide-react';
import { inspectGitHubMcpServer } from '../../shared/mcp-catalog';
import { api, realProjectId, type Item } from '../lib';
import { ErrorNote, Segmented, useWorkspace } from '../ui';

export interface GitHubRepoSummary {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  sshUrl: string;
  defaultBranch: string;
  description: string;
  language: string | null;
  updatedAt: string;
  archived: boolean;
}

export interface GitHubRepoSelection extends GitHubRepoSummary {
  url: string;
  protocol: 'https' | 'ssh';
}

export function hasScopedGitHubMcp(mcpServers: Item[] | undefined, projectId?: string): boolean {
  if (!Array.isArray(mcpServers)) return false;
  const scopedProjectId = realProjectId(projectId);
  return mcpServers.some((s) => {
    if (!s || s.enabled === false) return false;
    if (!inspectGitHubMcpServer(s).isGitHub) return false;
    if (scopedProjectId) {
      if (s.projectId) return s.projectId === scopedProjectId;
      return !(Array.isArray(s.excludedProjectIds) && s.excludedProjectIds.includes(scopedProjectId));
    }
    return !s.projectId;
  });
}

export interface GitHubRepoPickerProps {
  projectId?: string;
  onSelect: (repo: GitHubRepoSelection) => void;
  onConnectGitHub?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  part?: 'full' | 'trigger' | 'panel';
  disabled?: boolean;
}

export function GitHubRepoPicker({
  projectId,
  onSelect,
  onConnectGitHub,
  open: controlledOpen,
  onOpenChange,
  part = 'full',
  disabled = false
}: GitHubRepoPickerProps) {
  const { state, isAdmin } = useWorkspace();
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (onOpenChange) onOpenChange(next);
      else setInternalOpen(next);
    },
    [onOpenChange]
  );

  const [protocol, setProtocol] = useState<'https' | 'ssh'>('https');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [status, setStatus] = useState<Item | null>(null);
  const [repos, setRepos] = useState<GitHubRepoSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);

  const scopedProjectId = realProjectId(projectId);
  const hasGitHub = hasScopedGitHubMcp(state.mcpServers, scopedProjectId);

  const shouldLoad = isAdmin && hasGitHub && isOpen && part !== 'trigger';

  useEffect(() => {
    if (!shouldLoad) return;
    let cancelled = false;
    const params = new URLSearchParams();
    if (scopedProjectId) params.set('projectId', scopedProjectId);
    const statusQs = params.toString() ? `?${params.toString()}` : '';
    api(`/integrations/github/status${statusQs}`)
      .then((res) => {
        if (!cancelled && mountedRef.current) setStatus(res);
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) setStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [shouldLoad, scopedProjectId, refreshTick]);

  useEffect(() => {
    if (!shouldLoad) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    if (scopedProjectId) params.set('projectId', scopedProjectId);
    if (debouncedQuery) params.set('query', debouncedQuery);
    const qs = params.toString() ? `?${params.toString()}` : '';
    api(`/integrations/github/repos${qs}`)
      .then((res) => {
        if (!cancelled && mountedRef.current) {
          setRepos(Array.isArray(res?.repos) ? res.repos : []);
        }
      })
      .catch((e) => {
        if (!cancelled && mountedRef.current) {
          setError((e as Error).message);
          setRepos([]);
        }
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [shouldLoad, scopedProjectId, debouncedQuery, refreshTick]);

  if (!isAdmin) return null;

  if (!hasGitHub) {
    if (part === 'panel' || !onConnectGitHub) return null;
    return (
      <button
        type="button"
        className="btn btn-sm"
        disabled={disabled}
        onClick={onConnectGitHub}
      >
        <Github size={13} />
        <span>Connect GitHub MCP</span>
      </button>
    );
  }

  const triggerEl = (
    <button
      type="button"
      className="btn btn-sm"
      disabled={disabled}
      aria-expanded={isOpen}
      onClick={() => setOpen(!isOpen)}
    >
      <Github size={13} />
      <span>Browse GitHub</span>
    </button>
  );

  const panelEl = isOpen ? (
    <div className="gh-picker-panel" role="region" aria-label="GitHub repositories">
      <div className="gh-picker-toolbar">
        <div className="gh-picker-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            aria-label="Search GitHub repositories"
            placeholder="Search repositories…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <Segmented
          size="sm"
          value={protocol}
          onChange={(v) => setProtocol(v as 'https' | 'ssh')}
          options={[
            { value: 'https', label: 'HTTPS' },
            { value: 'ssh', label: 'SSH' }
          ]}
        />
        <button
          type="button"
          className="btn btn-xs"
          aria-label="Refresh GitHub repositories"
          disabled={loading}
          onClick={() => setRefreshTick((t) => t + 1)}
        >
          <RotateCw size={12} className={loading ? 'spin' : ''} />
          <span>Refresh</span>
        </button>
      </div>

      {status?.configured && status?.identity?.ok && (
        <div className="gh-picker-meta">
          <span>
            Connected as <strong>@{status.identity.login}</strong>
            {status.serverName ? ` via ${status.serverName}` : ''}
          </span>
        </div>
      )}

      {error && <ErrorNote>{error}</ErrorNote>}

      {loading && repos.length === 0 ? (
        <div className="gh-picker-empty">Loading GitHub repositories…</div>
      ) : repos.length === 0 ? (
        <div className="gh-picker-empty">
          {debouncedQuery ? `No repositories matching "${debouncedQuery}".` : 'No repositories found.'}
        </div>
      ) : (
        <div className="gh-picker-list">
          {repos.map((repo) => (
            <button
              key={repo.id}
              type="button"
              className="gh-picker-row"
              onClick={() => {
                onSelect({
                  ...repo,
                  url: protocol === 'ssh' ? repo.sshUrl : repo.cloneUrl,
                  protocol
                });
                setOpen(false);
              }}
            >
              <div className="gh-picker-row-top">
                <strong>{repo.fullName}</strong>
                <span className="tag">
                  {repo.private ? <Lock size={10} /> : <Globe size={10} />}
                  <span>{repo.private ? 'Private' : 'Public'}</span>
                </span>
                <span className="tag">{repo.defaultBranch}</span>
                {repo.language && <span className="tag">{repo.language}</span>}
              </div>
              {repo.description && <div className="gh-picker-row-desc">{repo.description}</div>}
            </button>
          ))}
        </div>
      )}
    </div>
  ) : null;

  if (part === 'trigger') return triggerEl;
  if (part === 'panel') return panelEl;

  return (
    <div className="gh-picker-wrap">
      <div>{triggerEl}</div>
      {panelEl}
    </div>
  );
}
