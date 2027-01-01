import React from 'react';
import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Rocket,
  Search,
  X
} from 'lucide-react';
import { cx } from '../lib';
import type { WorkspaceLinkedJobs } from './types';
import { formatRelativeTime } from './utils';
import {
  filterLinkedWorkItems,
  normalizeLinkedWork,
  type LinkedWorkCategory,
  type LinkedWorkCounts,
  type LinkedWorkFilter,
  type LinkedWorkItem
} from './linked-work';

import { usePopover } from './usePopover';

export interface LinkedWorkNavigation {
  onOpenJob?: (jobId: string) => void;
  onOpenChange?: (changeId: string) => void;
  onOpenSystemSettings?: () => void;
}

export function openLinkedWorkItem(item: LinkedWorkItem, nav: LinkedWorkNavigation): void {
  if (item.category === 'pipeline') {
    if (item.raw?.changeId) nav.onOpenChange?.(String(item.raw.changeId));
    return;
  }
  if (item.category === 'job') {
    nav.onOpenJob?.(item.id);
    return;
  }
  nav.onOpenSystemSettings?.();
}

export function LinkedWorkCategoryIcon({
  category,
  size = 12
}: {
  category: LinkedWorkCategory;
  size?: number;
}) {
  if (category === 'pipeline') return <GitPullRequest size={size} aria-hidden="true" />;
  if (category === 'release') return <Rocket size={size} aria-hidden="true" />;
  return <Activity size={size} aria-hidden="true" />;
}

export function LinkedWorkFilterControls({
  counts,
  filter,
  onFilterChange,
  search,
  onSearchChange,
  showSearch = true,
  compact = false
}: {
  counts: LinkedWorkCounts;
  filter: LinkedWorkFilter;
  onFilterChange: (next: LinkedWorkFilter) => void;
  search: string;
  onSearchChange: (next: string) => void;
  showSearch?: boolean;
  compact?: boolean;
}) {
  const pills: Array<{ key: LinkedWorkFilter; label: string; count: number }> = [
    { key: 'all', label: 'All', count: counts.total },
    { key: 'active', label: 'Active', count: counts.active },
    { key: 'attention', label: 'Attention', count: counts.attention },
    { key: 'pipelines', label: 'Pipelines', count: counts.pipelines },
    { key: 'jobs', label: 'Jobs', count: counts.jobs },
    { key: 'releases', label: 'Releases', count: counts.releases }
  ];

  return (
    <div className={cx('ws-linked-controls', compact && 'compact')}>
      <div className="ws-filter-pills" role="group" aria-label="Filter linked work">
        {pills.map((pill) => (
          <button
            key={pill.key}
            type="button"
            aria-pressed={filter === pill.key}
            className={cx('ws-filter-pill', filter === pill.key && 'on')}
            onClick={() => onFilterChange(pill.key)}
          >
            {pill.label} ({pill.count})
          </button>
        ))}
      </div>
      {showSearch && (
        <div className="ws-search-field ws-linked-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            aria-label="Search linked work"
            placeholder="Search linked work…"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className="ws-search-clear"
              aria-label="Clear linked work search"
              onClick={() => onSearchChange('')}
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function LinkedWorkBar({
  sessionId,
  linkedJobs,
  onOpenJob,
  onOpenChange,
  onOpenSystemSettings,
  onOpenActivity
}: {
  sessionId?: string;
  linkedJobs?: WorkspaceLinkedJobs;
  onOpenJob?: (jobId: string) => void;
  onOpenChange?: (changeId: string) => void;
  onOpenSystemSettings?: () => void;
  onOpenActivity?: () => void;
}) {
  const {root, open: expanded, setOpen: setExpanded} = usePopover();
  const [filter, setFilter] = useState<LinkedWorkFilter>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    setExpanded(false);
    setFilter('all');
    setSearch('');
  }, [sessionId, setExpanded]);

  const { items, counts } = useMemo(() => normalizeLinkedWork(linkedJobs), [linkedJobs]);
  const filteredItems = useMemo(
    () => filterLinkedWorkItems(items, filter, search),
    [items, filter, search]
  );

  if (counts.total === 0) return null;

  const nav: LinkedWorkNavigation = { onOpenJob, onOpenChange, onOpenSystemSettings };

  return (
    <div ref={root}>
      <button type="button" className="ws-linked-pill" aria-label="Linked work" aria-expanded={expanded}
        title={counts.active + ' active · ' + counts.attention + ' attention'} onClick={() => setExpanded(!expanded)}>
        <GitBranch size={14} />{counts.total}
        {(counts.active > 0 || counts.attention > 0) && <span className={cx('ws-live-dot', counts.attention > 0 && 'attention')} />}
      </button>
      {expanded && (
        <div className="ws-floating ws-linked-panel" role="region" aria-label="Linked background work">
          <button type="button" className="ws-linked-inspector-btn" onClick={() => {setExpanded(false); onOpenActivity?.();}}>
            <ExternalLink size={13} /> Open in Activity
          </button>
          <div className="ws-linked-drawer-toolbar">
            <LinkedWorkFilterControls
              counts={counts}
              filter={filter}
              onFilterChange={setFilter}
              search={search}
              onSearchChange={setSearch}
              showSearch
            />
          </div>

          {filteredItems.length === 0 ? (
            <div className="ws-linked-empty">
              <span>No linked work matches the current filter.</span>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => {
                  setFilter('all');
                  setSearch('');
                }}
              >
                Reset filters
              </button>
            </div>
          ) : (
            <div className="ws-linked-drawer-list">
              {filteredItems.map((item) => {
                const relTime = item.timestamp ? formatRelativeTime(item.timestamp) : '';
                return (
                  <button
                    key={item.key}
                    type="button"
                    className="ws-linked-drawer-item"
                    title={item.tooltip}
                    onClick={() => { setExpanded(false); openLinkedWorkItem(item, nav); }}
                  >
                    <LinkedWorkCategoryIcon category={item.category} size={13} />
                    <div className="ws-linked-drawer-info">
                      <strong title={item.tooltip}>{item.title}</strong>
                      <small>
                        {[item.subtitle, relTime, item.error].filter(Boolean).join(' · ')}
                      </small>
                    </div>
                    <span className={cx('ws-status-chip', item.tone !== 'neutral' && item.tone)}>
                      {item.status}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
