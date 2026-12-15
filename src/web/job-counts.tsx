import React from 'react';
import { countJobsByFilter, type Item, type JobAttentionFilter } from './lib';
import { Dot } from './ui';

/**
 * Compact Active / Needs attention task-run counts. Each count uses the same predicate and project
 * scope as the Sessions filter it links to (see jobMatchesFilter / jobsInScope in lib).
 */
export function JobCountTags({
  jobs,
  project,
  onNavigate
}: {
  jobs: Item[] | undefined;
  project: string;
  onNavigate: (filter: JobAttentionFilter) => void;
}) {
  const counts = countJobsByFilter(jobs, project);
  const plural = (n: number) => (n === 1 ? '' : 's');
  return (
    <>
      {counts.ongoing > 0 && (
        <button
          type="button"
          className="tag topbar-job-count"
          data-testid="topbar-active-jobs"
          onClick={() => onNavigate('ongoing')}
          title="Show active task runs"
          aria-label={counts.ongoing + ' active task run' + plural(counts.ongoing)}
        >
          <Dot status="running" />
          <span>{counts.ongoing} active</span>
        </button>
      )}
      {counts.attention > 0 && (
        <button
          type="button"
          className="tag topbar-job-count"
          data-testid="topbar-attention-jobs"
          onClick={() => onNavigate('attention')}
          title="Show task runs that need attention"
          aria-label={counts.attention + ' task run' + plural(counts.attention) + ' needing attention'}
        >
          <Dot status="blocked" />
          <span>{counts.attention} needs attention</span>
        </button>
      )}
    </>
  );
}
