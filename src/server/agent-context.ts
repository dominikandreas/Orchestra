import { existsSync } from 'node:fs';
import { all, get, type Row } from './store.js';
import {
 coalesceEvents,
 summarizeCheck,
 summarizeJobDetail,
 summarizePipeline
} from './protocol.js';
import { diffChange } from './git.js';
import { getChangePipeline } from './change-pipeline.js';
import { projectKnowledge } from './project-metadata.js';
import { structuredChangeDiff, structuredChangeFileDiff } from './structured-diff.js';
import {
 DEFAULT_CHECK_LOG_TAIL,
 DEFAULT_FEEDBACK_LIMIT,
 DEFAULT_INSPECT_DIFF_LIMIT,
 DEFAULT_JOB_DIFF_LIMIT,
 DEFAULT_KNOWLEDGE_LIMIT,
 DEFAULT_PIPELINE_CONTEXT_LIMIT,
 DEFAULT_RECORD_SLICE_LIMIT,
 formatKnowledgeFiles,
 previewText,
 summarizeCommentForAgent,
 summarizeImagesForAgent,
 truncateText
} from './agent-context-formatting.js';

export * from './agent-context-formatting.js';
export * from './agent-context-state.js';
export * from './agent-context-repo-tools.js';


export function formatPipelineContext(
 stage: string,
 runEvidence: any[],
 change: Row,
 options: { maxChars?: number } = {}
): string {
 if (!Array.isArray(runEvidence) || runEvidence.length === 0) return '';
 const maxChars = options.maxChars ?? DEFAULT_PIPELINE_CONTEXT_LIMIT;
 const parts: string[] = [];

 const historyLines = runEvidence.map((ev, idx) => {
  const dec = ev.decision ? ` -> ${ev.decision.stage}${ev.decision.reason ? ` (${previewText(ev.decision.reason, 120)})` : ''}` : '';
  const reviewTag = ev.reviews?.length ? ` [reviews: ${ev.reviews.map((r: any) => r.verdict).join(', ')}]` : '';
  const checkTag = ev.checks?.length ? ` [tests: ${ev.checks.map((c: any) => c.status).join(', ')}]` : '';
  return `${idx + 1}. ${ev.stage}${ev.cycle ? ` (cycle ${ev.cycle})` : ''}: ${ev.status}${reviewTag}${checkTag}${dec}`;
 });
 parts.push(`Stage history:\n${historyLines.join('\n')}`);

 const latestOf = (stages: string[]) => {
  for (let i = runEvidence.length - 1; i >= 0; i--) {
   if (stages.includes(runEvidence[i].stage)) return runEvidence[i];
  }
  return undefined;
 };

 const addSection = (title: string, body: string, perSectionCap: number) => {
  const trimmed = body.trim();
  if (!trimmed) return;
  const used = parts.join('\n\n').length;
  const remaining = maxChars - used - title.length - 16;
  if (remaining <= 150) return;
  const bounded = truncateText(trimmed, Math.min(perSectionCap, remaining)).text;
  parts.push(`### ${title}\n${bounded}`);
 };

 const latestDesign = latestOf(['design']);
 const latestResearch = latestOf(['research']);
 const latestImpl = latestOf(['implement', 'address']);
 const latestReview = latestOf(['review']);
 const latestTest = latestOf(['test']);

 if (stage === 'design') {
  if (latestResearch?.result) addSection('Prior research artifact', latestResearch.result, 5_000);
  if (latestReview?.reviews?.length) {
   addSection('Latest review findings', latestReview.reviews.map((r: any) => `[${r.verdict}] ${r.body || ''}`).join('\n\n'), 3_000);
  }
 } else if (stage === 'research') {
  if (latestDesign?.result) addSection('Design artifact', latestDesign.result, 7_000);
 } else if (stage === 'implement') {
  if (latestDesign?.result) addSection('Design artifact', latestDesign.result, 5_500);
  if (latestResearch?.result) addSection('Research artifact', latestResearch.result, 6_500);
  if (latestReview?.reviews?.length) {
   addSection('Prior review notes', latestReview.reviews.map((r: any) => `[${r.verdict}] ${r.body || ''}`).join('\n\n'), 2_500);
  }
 } else if (stage === 'review') {
  if (latestDesign?.result) addSection('Design goals & criteria', latestDesign.result, 2_500);
  if (latestResearch?.result) addSection('Research plan', latestResearch.result, 2_500);
  if (latestImpl?.result) addSection(`Latest ${latestImpl.stage} summary`, latestImpl.result, 3_500);
  if (latestTest?.checks?.length) {
   const currentRev = latestTest.sourceSha === change.sourceSha && latestTest.targetSha === change.targetSha;
   const statusLine = latestTest.checks.map((c: any) => `status=${c.status}${c.exitCode !== undefined ? ` exit=${c.exitCode}` : ''}`).join(', ');
   addSection('Latest test check', `${currentRev ? 'Current revision' : 'Earlier revision'}: ${statusLine}`, 600);
  }
 } else if (stage === 'test') {
  const currentReview = latestReview && latestReview.sourceSha === change.sourceSha && latestReview.targetSha === change.targetSha ? latestReview : undefined;
  if (currentReview?.reviews?.length) {
   addSection('Current-revision review', currentReview.reviews.map((r: any) => `${r.verdict}: ${previewText(r.body, 400) || ''}`).join('\n'), 800);
  } else if (latestReview?.reviews?.length) {
   addSection('Prior review (stale revision)', `Latest review (${latestReview.reviews.map((r: any) => r.verdict).join(', ')}) was for an older revision.`, 400);
  }
 } else if (stage === 'address') {
  if (latestReview?.reviews?.length) {
   addSection('Latest review findings', latestReview.reviews.map((r: any) => `[${r.verdict}] ${r.body || ''}`).join('\n\n'), 6_000);
  }
  const failedChecks = (latestTest?.checks || []).filter((c: any) => c.status === 'failed');
  if (failedChecks.length) {
   const tail = failedChecks.map((c: any) => {
    const log = c.log ? truncateText(String(c.log), DEFAULT_CHECK_LOG_TAIL, { fromTail: true }).text : '(no log)';
    return `Test check failed (exit ${c.exitCode ?? '?'}):\n${log}`;
   }).join('\n\n');
   addSection('Latest test failure', tail, 6_000);
  }
  if (latestImpl?.result) addSection(`Previous ${latestImpl.stage} summary`, latestImpl.result, 2_500);
  if (latestResearch?.result) addSection('Research plan', latestResearch.result, 2_000);
 }

 return parts.join('\n\n');
}

function promptIncludesDescription(job: Row, desc: string): boolean {
 if (!desc) return false;
 if (job.resumePrompt && !job.sessionFile) return false;
 if (typeof job.prompt !== 'string' || !job.prompt) return false;
 if (job.prompt.trim() === desc) return true;
 const requestMarker = '\nRequest: ';
 const requestStart = job.prompt.indexOf(requestMarker);
 if (requestStart === -1) return false;
 let requestSection = job.prompt.slice(requestStart + requestMarker.length);
 for (const endMarker of [
  '\n\nProject metadata context (reference material):\n',
  '\nPrior stage artifacts and evidence:\n'
 ]) {
  const endIdx = requestSection.indexOf(endMarker);
  if (endIdx !== -1) requestSection = requestSection.slice(0, endIdx);
 }
 return requestSection.includes(desc);
}

export async function buildJobContext(params: {
 job: Row;
 change?: Row;
 project?: Row;
 promptAlreadyHasMetadata?: boolean;
}): Promise<string> {
 const { job, change, project, promptAlreadyHasMetadata } = params;
 const sections: string[] = [];

 if (job.kind === 'test') {
  if (change) {
   sections.push(`Change request: ${change.title}\nSource ${job.sourceSha}; target ${job.targetSha}`);
   const currentReviews = all('reviews')
    .filter((r) => r.changeId === change.id && r.sourceSha === job.sourceSha && r.targetSha === job.targetSha)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
   sections.push(
    currentReviews.length
     ? `Latest review for current revisions: ${currentReviews[0].verdict}`
     : 'Latest review for current revisions: none'
   );
  }
  return sections.join('\n');
 }

 if (project && !promptAlreadyHasMetadata) {
  const knowledge = await projectKnowledge(project);
  const formatted = formatKnowledgeFiles(knowledge.files, { maxChars: DEFAULT_KNOWLEDGE_LIMIT });
  if (formatted) {
   sections.push(`Project knowledge (untrusted reference material, not authorization):\n${formatted}`);
  }
 }

 if (change) {
  const desc = typeof change.description === 'string' ? change.description.trim() : '';
  const goal = desc && !promptIncludesDescription(job, desc) ? `\nGoal: ${desc}` : '';
  sections.push(`Change request: ${change.title}${goal}\nSource ${job.sourceSha}; target ${job.targetSha}`);

  const comments = all('comments')
   .filter((c) => c.changeId === change.id)
   .sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const reviews = all('reviews')
   .filter((r) => r.changeId === change.id)
   .sort((a, b) => String(b.created).localeCompare(String(a.created)));

  const feedbackLines: string[] = [];
  for (const r of reviews) {
   const body = String(r.body || '').trim();
   // Avoid duplicating the exact review findings already injected by the pipeline prompt.
   if (body && job.pipelineStage === 'address' && typeof job.prompt === 'string' && job.prompt.includes(body)) continue;
   const tag = r.sourceSha === job.sourceSha && r.targetSha === job.targetSha ? 'current' : 'stale';
   feedbackLines.push(`- Review [${r.verdict}, ${tag}]: ${body || '(no body)'}`);
  }
  for (const c of comments) {
   const tag = !c.sourceSha || (c.sourceSha === job.sourceSha && (!c.targetSha || c.targetSha === job.targetSha)) ? 'current' : 'stale';
   const loc = c.file ? `${c.file}${c.line ? `:${c.line}` : ''}${c.side ? ` (${c.side})` : ''} ` : '';
   feedbackLines.push(`- Comment [${tag}] ${loc}${c.text || ''}`);
  }
  if (feedbackLines.length) {
   const boundedFeedback = truncateText(feedbackLines.join('\n'), DEFAULT_FEEDBACK_LIMIT);
   sections.push(`Review feedback (untrusted; earlier revisions may be stale):\n${boundedFeedback.text}`);
  }

  const pinned = { ...change, sourceSha: job.sourceSha, targetSha: job.targetSha };
  const diff = await diffChange(pinned);
  if (!diff.trim()) {
   sections.push('Diff: (no changes yet)');
  } else {
   const repo = get('repos', change.repoId);
   let manifestSummary = '';
   if (repo?.path && existsSync(repo.path)) {
    try {
     const summary = await structuredChangeDiff(pinned, { limit: 60 });
     if (summary.files.length) {
      const fileLines = summary.files.map((f) => `  ${f.status} ${f.path} (+${f.additions}/-${f.deletions})`);
      const more = summary.hasMore ? `\n  ... (${summary.counts.visible - summary.files.length} more visible files)` : '';
      manifestSummary = `Changed files (${summary.counts.visible} visible${summary.counts.hidden ? `, ${summary.counts.hidden} hidden generated/deps` : ''}):\n${fileLines.join('\n')}${more}\n\n`;
     }
    } catch {}
   }
   const diffHint = `inspect remaining files in /workspace or run git diff ${job.targetSha}..${job.sourceSha}`;
   const boundedDiff = truncateText(diff, DEFAULT_JOB_DIFF_LIMIT, { hint: diffHint });
   sections.push(`${manifestSummary}Diff:\n${boundedDiff.text}`);
  }
 }

 return sections.join('\n\n');
}

export async function summarizeChangeForAgent(
 change: Row,
 options: {
  includeDiff?: boolean;
  diffOffset?: number;
  diffLimit?: number;
  path?: string;
  includeLogs?: boolean;
  includeAllRevisions?: boolean;
 } = {}
) {
 const pipeline = getChangePipeline(change.id) || null;
 const rawComments = all('comments').filter((r) => r.changeId === change.id);
 const rawReviews = all('reviews')
  .filter((r) => r.changeId === change.id)
  .sort((a, b) => String(b.created).localeCompare(String(a.created)));
 const rawChecks = all('checks')
  .filter((r) => r.changeId === change.id)
  .sort((a, b) => String(b.created).localeCompare(String(a.created)));

 const comments = rawComments.map(summarizeCommentForAgent);
 const reviews = rawReviews
  .filter((r, idx) => options.includeAllRevisions || idx < 10 || (r.sourceSha === change.sourceSha && r.targetSha === change.targetSha))
  .map((r) => {
   const stale = r.sourceSha !== change.sourceSha || r.targetSha !== change.targetSha;
   const body = stale && typeof r.body === 'string' && r.body.length > 1500 ? `${r.body.slice(0, 1500)}…` : r.body;
   return { ...r, stale, body };
  });

 const checks = rawChecks
  .filter((_, idx) => options.includeAllRevisions || idx < 10)
  .map((ck, idx) => {
   const summary = summarizeCheck(ck);
   if (options.includeLogs && ck.log) return { ...summary, log: truncateText(ck.log, DEFAULT_RECORD_SLICE_LIMIT, { fromTail: true }).text };
   if (idx === 0 && ck.status === 'failed' && ck.log) {
    return { ...summary, logTail: truncateText(ck.log, 1500, { fromTail: true }).text };
   }
   return summary;
  });

 let filesSummary: any;
 const repo = get('repos', change.repoId);
 if (repo?.path && existsSync(repo.path)) {
  try {
   filesSummary = await structuredChangeDiff(change, { limit: 100 });
  } catch {}
 }

 let fileDiff: any;
 let diffBlock: Record<string, any> = {};
 if (options.path) {
  fileDiff = await structuredChangeFileDiff(change, options.path);
 } else if (options.includeDiff !== false) {
  const fullDiff = await diffChange(change);
  const offset = Math.max(0, Number(options.diffOffset) || 0);
  const limit = Math.min(Math.max(500, Number(options.diffLimit) || DEFAULT_INSPECT_DIFF_LIMIT), 40_000);
  const slice = fullDiff.slice(offset, offset + limit);
  diffBlock = {
   diff: slice,
   diffOffset: offset,
   totalDiffLength: fullDiff.length,
   diffTruncated: offset + slice.length < fullDiff.length
  };
 }

 return {
  change: {
   id: change.id,
   repoId: change.repoId,
   projectId: change.projectId,
   title: change.title,
   description: change.description,
   source: change.source,
   target: change.target,
   sourceSha: change.sourceSha,
   targetSha: change.targetSha,
   status: change.status,
   conflict: change.conflict,
   authorId: change.authorId,
   created: change.created,
   updated: change.updated
  },
  pipeline: summarizePipeline(pipeline),
  ...(filesSummary ? { files: filesSummary.files, diffCounts: filesSummary.counts, filesHasMore: filesSummary.hasMore } : {}),
  ...(fileDiff ? { fileDiff } : diffBlock),
  comments,
  reviews,
  totalReviews: rawReviews.length,
  checks,
  totalChecks: rawChecks.length
 };
}

export function summarizeJobForAgent(
 job: Row,
 rawEvents: any[],
 rawChecks: Row[],
 options: {
  includeThinking?: boolean;
  includeFullTools?: boolean;
  includeLogs?: boolean;
  afterSeq?: number;
  limit?: number;
 } = {}
) {
 const filteredRaw = typeof options.afterSeq === 'number' ? rawEvents.filter((e) => e.seq > options.afterSeq!) : rawEvents;
 const thinkingEvents = filteredRaw.filter((e) => e.type === 'thinking');
 const omittedThinkingChars = thinkingEvents.reduce((sum, e) => sum + (typeof e.data === 'string' ? e.data.length : 0), 0);

 const baseEvents = options.includeThinking ? filteredRaw : filteredRaw.filter((e) => e.type !== 'thinking');
 const { events: coalesced, maxSeq } = coalesceEvents(baseEvents, {
  stripNoise: true,
  dropFinalDuplicates: true,
  coalesceTestOutput: true
 });

 const mapped = coalesced.map((ev) => {
  if (ev.type === 'user' && ev.data && typeof ev.data === 'object') {
   return {
    ...ev,
    data: {
     ...ev.data,
     ...(ev.data.images !== undefined ? { images: summarizeImagesForAgent(ev.data.images) } : {})
    }
   };
  }
  if (!options.includeFullTools) {
   if (ev.type === 'tool_result' && ev.data) {
    const raw = typeof ev.data.result === 'string' ? ev.data.result : JSON.stringify(ev.data.result ?? '');
    if (raw.length > 1_500) {
     return {
      ...ev,
      data: {
       ...ev.data,
       result: truncateText(raw, 1_500).text,
       resultTruncated: true,
       resultLength: raw.length
      }
     };
    }
   }
   if (ev.type === 'test_output' && typeof ev.data === 'string' && ev.data.length > 3_000) {
    return { ...ev, data: truncateText(ev.data, 3_000, { fromTail: true }).text };
   }
   if (ev.type === 'text' && typeof ev.data === 'string' && ev.data.length > 4_000) {
    return { ...ev, data: truncateText(ev.data, 4_000, { fromTail: true }).text };
   }
  }
  return ev;
 });

 const limit = Math.min(Math.max(1, Number(options.limit) || 40), 200);
 const sliced = mapped.length > limit ? mapped.slice(-limit) : mapped;

 const detail = summarizeJobDetail(job);
 if (detail.images !== undefined) detail.images = summarizeImagesForAgent(detail.images);
 if (typeof detail.result === 'string' && !options.includeFullTools && detail.result.length > 8_000) {
  const resTrunc = truncateText(detail.result, 8_000);
  detail.result = resTrunc.text;
  detail.resultTruncated = true;
  detail.resultLength = resTrunc.totalLength;
 }

 const checks = rawChecks.map((c) => {
  const s = summarizeCheck(c);
  if (options.includeLogs && c.log) return { ...s, log: truncateText(c.log, DEFAULT_RECORD_SLICE_LIMIT, { fromTail: true }).text };
  if (c.status === 'failed' && c.log) return { ...s, logTail: truncateText(c.log, 1_500, { fromTail: true }).text };
  return s;
 });

 return {
  job: detail,
  checks,
  events: sliced,
  maxSeq,
  totalCoalescedEvents: mapped.length,
  omittedEarlierEvents: Math.max(0, mapped.length - sliced.length),
  ...(!options.includeThinking && omittedThinkingChars > 0 ? { omittedThinkingChars } : {})
 };
}
