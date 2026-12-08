import React from 'react';
import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ChevronRight,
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

export const LINKED_BAR_PREVIEW_LIMIT = 6;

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
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<LinkedWorkFilter>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    setExpanded(false);
    setFilter('all');
    setSearch('');
  }, [sessionId]);

  const { items, counts } = useMemo(() => normalizeLinkedWork(linkedJobs), [linkedJobs]);
  const filteredItems = useMemo(
    () => filterLinkedWorkItems(items, filter, search),
    [items, filter, search]
  );

  if (counts.total === 0) return null;

  const previewItems = items.slice(0, LINKED_BAR_PREVIEW_LIMIT);
  const hasOverflow = counts.total > LINKED_BAR_PREVIEW_LIMIT;
  const nav: LinkedWorkNavigation = { onOpenJob, onOpenChange, onOpenSystemSettings };

  return (
    <div
      className={cx('ws-linked-bar', expanded && 'expanded')}
      role="region"
      aria-label="Linked background work"
    >
      <div className="ws-linked-strip">
        <span className="ws-linked-bar-label">
          <GitBranch size={12} aria-hidden="true" />
          <span>Linked work</span>
          <span className="ws-linked-count-badge" title={`${counts.total} linked items`}>
            {counts.total}
          </span>
          {counts.active > 0 && (
            <span className="ws-status-chip live ws-linked-summary-pill">
              {counts.active} active
            </span>
          )}
          {counts.attention > 0 && (
            <span className="ws-status-chip bad ws-linked-summary-pill">
              {counts.attention} attention
            </span>
          )}
        </span>

        <div className="ws-linked-chips">
          {previewItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className="ws-linked-chip"
              title={item.tooltip}
              onClick={() => openLinkedWorkItem(item, nav)}
            >
              <LinkedWorkCategoryIcon category={item.category} size={11} />
              <span className="ws-linked-chip-title">{item.title}</span>
              <span className={cx('ws-status-chip', item.tone !== 'neutral' && item.tone)}>
                {item.status}
              </span>
            </button>
          ))}
        </div>

        <div className="ws-linked-bar-actions">
          {hasOverflow && (
            <button
              type="button"
              className="ws-linked-toggle"
              aria-expanded={expanded}
              aria-controls="ws-linked-drawer"
              onClick={() => setExpanded((v) => !v)}
            >
              <ChevronRight size={12} className={cx(expanded && 'rotated')} aria-hidden="true" />
              <span>{expanded ? 'Collapse' : `Show all (${counts.total})`}</span>
            </button>
          )}
          {onOpenActivity && (
            <button
              type="button"
              className="ws-linked-inspector-btn"
              title="Open Linked work in Activity inspector"
              aria-label="Inspect in Activity"
              onClick={onOpenActivity}
            >
              <ExternalLink size={11} aria-hidden="true" />
              <span>Activity</span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div id="ws-linked-drawer" className="ws-linked-drawer">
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
                    onClick={() => openLinkedWorkItem(item, nav)}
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
