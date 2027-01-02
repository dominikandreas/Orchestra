import { automaticAction, guardAutoChange, observerPolicy } from './observer-autonomy.js';
import { z } from 'zod';
import type { Finding } from '../shared/api-types.js';
import { MAX_CHANGE_DESCRIPTION_CHARS, PIPELINE_STAGES } from '../shared/constants.js';
import { zodToTypeBox } from '../shared/tool-schema.js';
import { httpError } from './http-error.js';
import {
  admin,
  all,
  audit,
  canOperate,
  canProject,
  get,
  GLOBAL_WORKSPACE_PROJECT_ID as GLOBAL,
  put,
  redact,
  transaction,
  type Row
} from './store.js';
import { createSkill, createSkillSchema } from './workspace-project-knowledge-tools.js';
import type { ProjectAssistantToolContext } from './workspace-project-tool-helpers.js';
import { planProjectChange } from './planned-change.js';
import { projectKnowledge, saveProjectKnowledge } from './project-metadata.js';
import { repoSettingsSchema, updateRepositorySettings } from './repo-settings.js';

const id = z.string().trim().min(1).max(200);
const title = id;
const summary = z.string().trim().min(1).max(10000);
const category = z.enum([
  'pipeline_friction',
  'test_health',
  'conflict_hotspot',
  'knowledge_gap',
  'routing_config',
  'code_health',
  'other'
]);
const severity = z.enum(['low', 'medium', 'high']);
const refs = z.array(z.string().max(2048)).max(200).optional();
const evidence = z.strictObject({
  changeIds: refs,
  jobIds: refs,
  checkIds: refs,
  sessionIds: refs,
  files: refs,
  metrics: z.record(z.string().max(200), z.union([z.number(), z.string().max(2000), z.boolean()])).optional()
});
const action = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('plan_change'),
    repoId: id.optional(),
    title: title.optional(),
    description: z.string().trim().min(1).max(MAX_CHANGE_DESCRIPTION_CHARS).optional(),
    target: id.optional(),
    mode: z.enum(['fixed', 'adaptive']).optional(),
    initialStage: z.enum(PIPELINE_STAGES).optional()
  }),
  z.strictObject({
    type: z.literal('update_knowledge'),
    mode: z.enum(['append', 'replace']),
    content: z.string().min(1).max(200000)
  }),
  createSkillSchema
    .omit({ projectId: true })
    .extend({ type: z.literal('create_skill') })
    .strict(),
  z.strictObject({
    type: z.literal('update_repo_settings'),
    repoId: id.optional(),
    settings: repoSettingsSchema.strict()
  }),
  z.strictObject({ type: z.literal('note'), content: summary.optional() })
]);
const editable = z.strictObject({ title, summary, rationale: z.string().max(20000).optional(), action });
const proposal = editable.extend({
  projectId: id,
  repoId: id.optional(),
  sessionId: id.optional(),
  agentId: id.optional(),
  automationId: id.optional(),
  category,
  severity,
  confidence: severity.optional(),
  fingerprint: z.string().trim().min(1).max(512),
  evidence: evidence.optional(),
  override: z.boolean().optional()
});
const filters = z.strictObject({
  projectId: id.optional(),
  status: z.enum(['open', 'accepted', 'dismissed', 'snoozed', 'resolved']).optional(),
  category: category.optional(),
  severity: severity.optional(),
  sessionId: id.optional(),
  limit: z.number().int().min(1).max(500).optional()
});
const edits = editable.partial().extend({ expectedUpdated: id.optional() });
const patch = edits.extend({
  status: z.enum(['open', 'dismissed', 'snoozed', 'resolved']).optional(),
  note: z.string().max(5000).optional(),
  snoozedUntil: z.string().datetime({ offset: true }).optional()
});

function actor(user: Row, projectId?: string, write = true) {
  const live = get('users', user.id);
  if (!live || live.disabled || (projectId && !(write ? canOperate : canProject)(live, projectId))) {
    throw httpError(403, 'Finding access denied');
  }
  return live;
}

// Expired snoozes surface immediately without a scheduler or writes on GET.
function current(row: Row): Finding {
  const f = row as Finding;
  return f.status === 'snoozed' && Date.parse(f.feedback.snoozedUntil!) <= Date.now() ? { ...f, status: 'open' } : f;
}

export function listFindings(user: Row, input: unknown) {
  const { limit = 100, ...where } = filters.parse(input);
  const live = actor(user, where.projectId, false);
  const items = all('findings')
    .map(current)
    .filter(
      (f) => Object.entries(where).every(([k, v]) => v === undefined || f[k] === v) && canProject(live, f.projectId)
    )
    .sort((a, b) => b.updated.localeCompare(a.updated));
  const counts = { total: items.length, open: 0, accepted: 0, dismissed: 0, snoozed: 0, resolved: 0 };
  for (const f of items) counts[f.status]++;
  return redact({ counts, items: items.slice(0, limit) });
}

const applying = new Set<string>();
function writable(user: Row, findingId: string, scope?: string, expected?: string) {
  const row = get('findings', findingId);
  if (!row || (scope && row.projectId !== scope)) throw httpError(404, 'Finding not found');
  actor(user, row.projectId);
  if (applying.has(findingId) || (expected && row.updated !== expected))
    throw httpError(409, 'Proposal changed or busy. Refresh and retry.');
  return current(row);
}

function save(user: Row, event: string, data: Partial<Finding>) {
  return transaction(() => {
    const saved = put('findings', redact(data));
    audit(user.id, `finding.${event}`, saved.id);
    return redact(saved) as Finding;
  });
}

export function proposeFinding(user: Row, input: unknown) {
  const { override, ...data } = proposal.parse(redact(input));
  return transaction(() => {
    actor(user, data.projectId);
    const match = all('findings')
      .map(current)
      .find(
        (f) =>
          f.projectId === data.projectId &&
          f.fingerprint === data.fingerprint &&
          (f.status === 'open' || f.status === 'dismissed' || f.status === 'snoozed')
      );
    if (match && match.status !== 'open' && !override) {
      return redact({
        deduplicated: true,
        existingStatus: match.status,
        existingId: match.id,
        feedback: match.feedback
      });
    }
    const lastSeenAt = new Date().toISOString();
    if (match) {
      writable(user, match.id);
      const finding = save(user, 'update', {
        id: match.id,
        status: 'open',
        lastSeenAt,
        occurrenceCount: (match.occurrenceCount ?? 1) + 1,
        summary: data.summary,
        evidence: data.evidence ?? match.evidence
      });
      return { finding, deduplicated: true };
    }
    const finding = save(user, 'create', {
      ...data,
      status: 'open',
      evidence: data.evidence ?? {},
      feedback: {},
      execution: {},
      lastSeenAt,
      occurrenceCount: 1
    });
    return { finding, deduplicated: false };
  });
}

export function updateFinding(user: Row, findingId: string, input: unknown, scope?: string) {
  const { expectedUpdated, status, note, snoozedUntil, ...changes } = patch.parse(redact(input));
  return transaction(() => {
    const f = writable(user, findingId, scope, expectedUpdated);
    if (f.execution.appliedAt && (Object.keys(changes).length || (status && status !== 'resolved')))
      throw httpError(409, 'Already applied');
    if (
      status === 'open' &&
      f.status === 'resolved' &&
      all('findings').some(
        (other) =>
          other.id !== f.id &&
          other.projectId === f.projectId &&
          other.fingerprint === f.fingerprint &&
          ['open', 'dismissed', 'snoozed'].includes(other.status)
      )
    )
      throw httpError(409, 'A newer proposal has this fingerprint');
    if (status === 'snoozed' ? !(snoozedUntil && Date.parse(snoozedUntil) > Date.now()) : !!snoozedUntil) {
      throw httpError(400, 'Snoozing requires a future snoozedUntil');
    }
    const feedback =
      status || note !== undefined
        ? {
            note,
            decidedBy: user.id,
            decidedAt: new Date().toISOString(),
            snoozedUntil: status ? snoozedUntil : f.feedback.snoozedUntil
          }
        : f.feedback;
    return save(user, status === 'dismissed' ? 'dismiss' : status === 'snoozed' ? 'snooze' : 'update', {
      id: f.id,
      ...changes,
      status: status ?? f.status,
      feedback
    });
  });
}

export async function applyFinding(user: Row, findingId: string, input: unknown, observer?: Row) {
  const { expectedUpdated, ...changes } = edits.parse(redact(input));
  const f = { ...writable(user, findingId, undefined, expectedUpdated), ...changes };
  if (f.status !== 'open' || f.execution.appliedAt) throw httpError(409, 'Proposal is not open');
  const authorize = () => {
    if (observer && !automaticAction(observer, f)) throw Error('Observer policy changed');
    return actor(user, f.projectId);
  };
  authorize();
  const a = observer ? automaticAction(observer, f)! : f.action;
  const execution: Finding['execution'] = { appliedBy: user.id, summary: `Applied ${a.type.replaceAll('_', ' ')}` };
  // Reserve synchronously before the first await. Concurrent edits and upserts also check this lock.
  applying.add(f.id);
  try {
    if (a.type === 'plan_change' || a.type === 'update_repo_settings') {
      const repo = get('repos', a.repoId ?? f.repoId ?? '');
      if (!repo || repo.projectId !== f.projectId) throw httpError(400, 'Select a repository in this project');
      const authorizeRepo = () => {
        const live = authorize();
        if (observer) guardAutoChange(observerPolicy(observer)!, repo.id);
        const latest = get('repos', repo.id);
        if (latest?.projectId !== f.projectId) throw httpError(403, 'Repository access denied');
        if ((latest.self || a.type === 'update_repo_settings') && !admin(live))
          throw httpError(403, 'Administrator access required');
      };
      authorizeRepo();
      if (a.type === 'plan_change') {
        const { type: _type, ...plan } = a;
        const change = await planProjectChange(
          f.projectId,
          {
            title: f.title,
            description: f.summary,
            ...plan,
            repoId: repo.id,
            startPipeline: true,
            ...(observer ? { autonomy: 'prepare' } : {})
          },
          user,
          authorizeRepo,
          undefined,
          observer?.automationId
        );
        execution.spawnedChangeId = change.id;
      } else {
        await updateRepositorySettings(repo, a.settings, user.id, authorizeRepo);
      }
    } else if (a.type === 'update_knowledge') {
      const project = get('projects', f.projectId);
      if (!project) throw httpError(400, 'Project required');
      const path = 'knowledge.md';
      const before = await projectKnowledge(project, { path });
      const content = a.mode === 'append' ? `${before.content}\n${a.content}` : a.content;
      execution.appliedKnowledgeRevision = (
        await saveProjectKnowledge(project, path, content, user, before.revision, authorize)
      ).revision;
    } else if (a.type === 'create_skill') {
      execution.appliedSkillId = createSkill(a, f.projectId === GLOBAL ? undefined : f.projectId, user.id).id;
    }
    execution.appliedAt = new Date().toISOString();
    return save(user, 'apply', { id: f.id, ...changes, execution, status: 'accepted' });
  } finally {
    applying.delete(f.id);
  }
}

export function createFindingTools({ guardFn, wrapTool }: ProjectAssistantToolContext) {
  function context(requested?: string) {
    const { user, session } = guardFn();
    actor(user, session.projectId);
    const projectId = requested ?? session.projectId;
    if (session.projectId !== GLOBAL && projectId !== session.projectId) throw httpError(403, 'Scope mismatch');
    actor(user, projectId);
    return { user, session, projectId };
  }
  return [
    wrapTool(
      'propose_finding',
      'Propose a reviewable action. Reuse a stable fingerprint and respect negative feedback.',
      zodToTypeBox(proposal.partial({ projectId: true })),
      async (args) => {
        const { user, session, projectId } = context(args.projectId);
        const result = proposeFinding(
          user,
          session.automationId
            ? {
                ...args,
                projectId,
                sessionId: session.id,
                agentId: session.agentId,
                automationId: session.automationId,
                override: false
              }
            : { sessionId: session.id, agentId: session.agentId, ...args, projectId }
        );
        // Never execute an earlier proposal on fingerprint collision.
        if (!result.finding || result.deduplicated || !session.automationId) return result;
        const action = automaticAction(session, result.finding);
        if (!action) return result;
        try {
          const finding = await applyFinding(
            user,
            result.finding.id,
            { action, expectedUpdated: result.finding.updated },
            session
          );
          audit(user.id, 'observer.' + action.type, finding.id);
          return { ...result, finding };
        } catch (error) {
          audit(user.id, 'observer.deferred.' + action.type, result.finding.id);
          return { ...result, deferred: String(error) };
        }
      }
    ),
    wrapTool('list_findings', 'List proposals and feedback in this scope.', zodToTypeBox(filters), (args) => {
      const { user, projectId } = context(args.projectId);
      return listFindings(user, { ...args, projectId });
    }),
    wrapTool(
      'update_finding',
      'Edit or triage a proposal by id. Never executes it.',
      zodToTypeBox(patch.extend({ id, projectId: id.optional() })),
      ({ id, projectId: requested, ...args }) => {
        const { user, session, projectId } = context(requested);
        if (session.automationId && args.status === 'resolved') {
          if (!observerPolicy(session) || get('findings', id)?.status !== 'accepted' || !args.note?.trim())
            throw httpError(403, 'Resolution requires auto_safe, an accepted finding and a verification note');
          const saved = updateFinding(user, id, args, projectId);
          audit(user.id, 'observer.resolve', id);
          return saved;
        }
        return updateFinding(user, id, args, projectId);
      }
    )
  ];
}
