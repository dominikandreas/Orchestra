import { statusTone } from '../lib';
import type { WorkspaceLinkedJobs } from './types';

export type LinkedWorkCategory = 'pipeline' | 'job' | 'release';
export type LinkedWorkBucket = 'active' | 'attention' | 'recent';
export type LinkedWorkTone = 'live' | 'bad' | 'warn' | 'ok' | 'neutral';
export type LinkedWorkFilter = 'all' | 'active' | 'attention' | 'pipelines' | 'jobs' | 'releases';

export interface LinkedWorkItem {
  key: string;
  id: string;
  category: LinkedWorkCategory;
  title: string;
  subtitle: string;
  tooltip: string;
  status: string;
  bucket: LinkedWorkBucket;
  tone: LinkedWorkTone;
  timestamp?: string;
  tsMs: number;
  error?: string;
  searchText: string;
  raw: Record<string, any>;
}

export interface LinkedWorkCounts {
  total: number;
  active: number;
  attention: number;
  pipelines: number;
  jobs: number;
  releases: number;
}

const ACTIVE_STATUSES = new Set([
  'running',
  'queued',
  'building',
  'starting',
  'pending',
  'importing'
]);

const ATTENTION_STATUSES = new Set([
  'failed',
  'error',
  'blocked',
  'paused',
  'interrupted',
  'awaiting_approval'
]);

const BUCKET_ORDER: Record<LinkedWorkBucket, number> = {
  active: 0,
  attention: 1,
  recent: 2
};

export function classifyLinkedBucket(status?: string): LinkedWorkBucket {
  const s = String(status || '').trim().toLowerCase();
  if (ACTIVE_STATUSES.has(s)) return 'active';
  if (ATTENTION_STATUSES.has(s)) return 'attention';
  return 'recent';
}

export function linkedWorkTone(status?: string): LinkedWorkTone {
  const s = String(status || '').trim().toLowerCase();
  if (ACTIVE_STATUSES.has(s)) return 'live';
  if (s === 'paused') return 'warn';
  const base = statusTone(s);
  if (base === 'live' || base === 'bad' || base === 'warn' || base === 'ok') {
    return base;
  }
  if (base === 'open') return 'ok';
  return 'neutral';
}

export function pickLinkedTimestamp(record: Record<string, any>): { timestamp?: string; tsMs: number } {
  for (const key of ['updated', 'finished', 'verifiedAt', 'started', 'created']) {
    const val = record?.[key];
    if (typeof val === 'string' && val.trim()) {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) {
        return { timestamp: val, tsMs: parsed };
      }
    }
  }
  return { timestamp: undefined, tsMs: 0 };
}

function buildSearchText(parts: Array<unknown>): string {
  return parts
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => String(v).toLowerCase())
    .join(' ');
}

export function normalizeLinkedWork(linkedJobs?: WorkspaceLinkedJobs): {
  items: LinkedWorkItem[];
  counts: LinkedWorkCounts;
} {
  const pipelines = Array.isArray(linkedJobs?.pipelines) ? linkedJobs.pipelines : [];
  const jobs = Array.isArray(linkedJobs?.jobs) ? linkedJobs.jobs : [];
  const releases = Array.isArray(linkedJobs?.releases) ? linkedJobs.releases : [];

  const indexed: Array<{ item: LinkedWorkItem; order: number }> = [];
  let order = 0;

  for (const p of pipelines) {
    const id = String(p.id || `p-${order}`);
    const status = String(p.status || 'unknown');
    const stage = String(p.stage || 'run');
    const title = `Pipeline: ${stage}`;
    const subtitle = [status, p.mode].filter(Boolean).join(' · ');
    const error = typeof p.error === 'string' && p.error.trim() ? p.error.trim() : undefined;
    const { timestamp, tsMs } = pickLinkedTimestamp(p);
    indexed.push({
      order: order++,
      item: {
        key: `pipe-${id}`,
        id,
        category: 'pipeline',
        title,
        subtitle,
        tooltip: `Pipeline ${id} · ${status} (${stage})${error ? ` — ${error}` : ''}`,
        status,
        bucket: classifyLinkedBucket(status),
        tone: linkedWorkTone(status),
        timestamp,
        tsMs,
        error,
        searchText: buildSearchText([title, id, stage, status, p.mode, p.changeId, error]),
        raw: p
      }
    });
  }

  for (const j of jobs) {
    const id = String(j.id || `j-${order}`);
    const status = String(j.status || 'unknown');
    const title = String(j.title || j.kind || id || 'Job');
    const subtitle = [j.kind, status].filter(Boolean).join(' · ');
    const error = typeof j.error === 'string' && j.error.trim() ? j.error.trim() : undefined;
    const { timestamp, tsMs } = pickLinkedTimestamp(j);
    indexed.push({
      order: order++,
      item: {
        key: `job-${id}`,
        id,
        category: 'job',
        title,
        subtitle,
        tooltip: `${title} (${status})${error ? ` — ${error}` : ''}`,
        status,
        bucket: classifyLinkedBucket(status),
        tone: linkedWorkTone(status),
        timestamp,
        tsMs,
        error,
        searchText: buildSearchText([title, id, j.kind, status, j.changeId, error]),
        raw: j
      }
    });
  }

  for (const r of releases) {
    const id = String(r.id || `r-${order}`);
    const status = String(r.status || 'unknown');
    const sha = typeof r.sha === 'string' ? r.sha : '';
    const shortRef = sha ? sha.slice(0, 7) : id.slice(0, 7);
    const title = `Release ${shortRef}`;
    const subtitle = [status, r.health].filter(Boolean).join(' · ');
    const error = typeof r.error === 'string' && r.error.trim() ? r.error.trim() : undefined;
    const { timestamp, tsMs } = pickLinkedTimestamp(r);
    indexed.push({
      order: order++,
      item: {
        key: `rel-${id}`,
        id,
        category: 'release',
        title,
        subtitle,
        tooltip: `Release ${sha || id} (${status})${r.health ? ` · ${r.health}` : ''}${error ? ` — ${error}` : ''}`,
        status,
        bucket: classifyLinkedBucket(status),
        tone: linkedWorkTone(status),
        timestamp,
        tsMs,
        error,
        searchText: buildSearchText([title, id, sha, status, r.health, error]),
        raw: r
      }
    });
  }

  indexed.sort((a, b) => {
    const bucketDiff = BUCKET_ORDER[a.item.bucket] - BUCKET_ORDER[b.item.bucket];
    if (bucketDiff !== 0) return bucketDiff;
    if (a.item.tsMs !== b.item.tsMs) return b.item.tsMs - a.item.tsMs;
    return a.order - b.order;
  });

  const items = indexed.map((entry) => entry.item);
  const counts: LinkedWorkCounts = {
    total: items.length,
    active: items.filter((i) => i.bucket === 'active').length,
    attention: items.filter((i) => i.bucket === 'attention').length,
    pipelines: pipelines.length,
    jobs: jobs.length,
    releases: releases.length
  };

  return { items, counts };
}

export function filterLinkedWorkItems(
  items: LinkedWorkItem[],
  filter: LinkedWorkFilter,
  query: string
): LinkedWorkItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter === 'active' && item.bucket !== 'active') return false;
    if (filter === 'attention' && item.bucket !== 'attention') return false;
    if (filter === 'pipelines' && item.category !== 'pipeline') return false;
    if (filter === 'jobs' && item.category !== 'job') return false;
    if (filter === 'releases' && item.category !== 'release') return false;
    if (q && !item.searchText.includes(q)) return false;
    return true;
  });
}

export function sortDelegatedJobs<T extends Record<string, any>>(jobs: T[]): T[] {
  return jobs
    .map((job, order) => ({
      job,
      order,
      bucket: classifyLinkedBucket(job?.status),
      tsMs: pickLinkedTimestamp(job).tsMs
    }))
    .sort((a, b) => {
      const bucketDiff = BUCKET_ORDER[a.bucket] - BUCKET_ORDER[b.bucket];
      if (bucketDiff !== 0) return bucketDiff;
      if (a.tsMs !== b.tsMs) return b.tsMs - a.tsMs;
      return a.order - b.order;
    })
    .map((entry) => entry.job);
}
