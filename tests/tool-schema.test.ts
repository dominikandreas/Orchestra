/**
 * Phase 3 M2 — shared tool-schema helper regression tests.
 *
 * Guards the byte-identical requirement: the Zod-derived model-facing projection
 * (what pi-ai's toToolDeclaration sends to the model, via JSON round-trip) must match
 * the hand-written TypeBox schemas it replaced EXACTLY, so model-visible tool schemas
 * do not drift during the M2 single-source-of-truth migration.
 */
import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import { z } from 'zod';
import { zodToTypeBox, defineZodTool } from '../src/shared/tool-schema.js';
import { MAX_CHANGE_DESCRIPTION_CHARS, MAX_JOB_PROMPT_CHARS, PIPELINE_STAGES, THINKING_LEVELS } from '../src/shared/constants.js';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-tool-schema-');
const store = await import('../src/server/store.js');
const { PIPELINE_MODES } = await import('../src/server/workspace-project-tool-helpers.js');
const { startJobSchema, planChangeSchema, startChangePipelineSchema } = await import('../src/server/workspace-project-change-tools.js');
const { resumeJobSchema, resumePipelineSchema, buildWaitForJobsSchema, checkSubagentsSchema, workspaceCheckJobsSchema } = await import('../src/server/agent-jobs.js');
const { buildCheckJobsSchema, inspectJobSchema } = await import('../src/server/agent-job-targets.js');
const { buildWatchJobsSchema } = await import('../src/server/agent-job-watches.js');
const { createSkillSchema, projectKnowledgeRevisionSchema } = await import('../src/server/workspace-project-knowledge-tools.js');
const { createRepoReadTools } = await import('../src/server/agent-context-repo-tools.js');
const { externalDeployActionSchema } = await import('../src/server/workspace-project-deploy-tools.js');
const { requestAdminActionSchema, verifyDockerTestsSchema, createExternalDeploymentSchema, reviseExternalDeploymentSchema } = await import('../src/server/workspace-project-admin-tools.js');
const { draftPluginSchema } = await import('../src/server/admin-control.js');
const { draftSchema } = await import('../src/server/external.js');

afterAll(async () => {
  await cleanupTempRoot(root, store.db);
});

/** Simulates pi-ai toToolDeclaration: JSON.parse(JSON.stringify(parameters)). */
const wire = (schema: unknown) => JSON.parse(JSON.stringify(schema));

test('start_job projection is byte-identical to the legacy hand-written TypeBox', () => {
  const legacy = Type.Object({
    repoId: Type.Optional(Type.String()),
    changeId: Type.Optional(Type.String()),
    self: Type.Optional(Type.Boolean()),
    agentId: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    prompt: Type.Optional(Type.String()),
    kind: Type.Union(['implement', 'review', 'address', 'conflict', 'test', 'coverage', 'improve', 'adapt'].map((v) => Type.Literal(v))),
    initialStage: Type.Optional(Type.Union(PIPELINE_STAGES.map((v) => Type.Literal(v)))),
    standalone: Type.Optional(Type.Boolean()),
    reviewAfter: Type.Optional(Type.Boolean()),
    autonomy: Type.Optional(Type.Union(['approve', 'prepare', 'auto'].map((v) => Type.Literal(v)))),
    thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
  });
  assert.equal(
    JSON.stringify(wire(zodToTypeBox(startJobSchema))),
    JSON.stringify(wire(legacy))
  );
});

test('resume_job projection is byte-identical to the legacy hand-written TypeBox', () => {
  const legacy = Type.Object({
    jobId: Type.String(),
    prompt: Type.Optional(Type.String()),
    thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map(v => Type.Literal(v))))
  });
  assert.equal(
    JSON.stringify(wire(zodToTypeBox(resumeJobSchema))),
    JSON.stringify(wire(legacy))
  );
});

test('resume_pipeline projection is byte-identical to the legacy hand-written TypeBox', () => {
  const legacy = Type.Object({
    changeId: Type.String(),
    stage: Type.Optional(Type.Union(PIPELINE_STAGES.map(v => Type.Literal(v)))),
    prompt: Type.Optional(Type.String())
  });
  assert.equal(
    JSON.stringify(wire(zodToTypeBox(resumePipelineSchema))),
    JSON.stringify(wire(legacy))
  );
});

test('primitive and container kinds map to TypeBox JSON shapes', () => {
  assert.deepEqual(wire(zodToTypeBox(z.string())), { type: 'string' });
  assert.deepEqual(wire(zodToTypeBox(z.number())), { type: 'number' });
  assert.deepEqual(wire(zodToTypeBox(z.boolean())), { type: 'boolean' });
  assert.deepEqual(wire(zodToTypeBox(z.any())), {});
  assert.deepEqual(wire(zodToTypeBox(z.literal('x'))), { type: 'string', const: 'x' });
  assert.deepEqual(wire(zodToTypeBox(z.array(z.string()))), { type: 'array', items: { type: 'string' } });
  // Type.Optional only marks the schema symbolically; its JSON projection equals the inner schema.
  assert.deepEqual(wire(zodToTypeBox(z.string().optional())), { type: 'string' });
});

test('optional mapping produces TypeBox-style object projection (no required entry)', () => {
  const derived = wire(zodToTypeBox(z.object({ a: z.string().optional(), b: z.number() })));
  const legacy = wire(Type.Object({ a: Type.Optional(Type.String()), b: Type.Number() }));
  assert.deepEqual(derived, legacy);
});

test('record maps to patternProperties with ^.*$ (TypeBox style, not zod propertyNames)', () => {
  const derived = wire(zodToTypeBox(z.record(z.string(), z.number())));
  const legacy = wire(Type.Record(Type.String(), Type.Number()));
  assert.deepEqual(derived, legacy);
  assert.deepEqual(derived, { type: 'object', patternProperties: { '^.*$': { type: 'number' } } });
});

test('enum preserves declaration order in anyOf', () => {
  const derived = wire(zodToTypeBox(z.enum(['off', 'minimal', 'high'])));
  assert.deepEqual(derived, {
    anyOf: [
      { type: 'string', const: 'off' },
      { type: 'string', const: 'minimal' },
      { type: 'string', const: 'high' }
    ]
  });
});

test('unsupported Zod kinds fail fast instead of silently degrading', () => {
  const unsupported: Array<[string, z.ZodType]> = [
    ['map', z.map(z.string(), z.string())],
    ['set', z.set(z.string())],
    ['tuple', z.tuple([z.string()])],
    ['null', z.null()],
    ['pipe/transform', z.string().transform((v) => v.length)],
    ['lazy', z.lazy(() => z.string())],
    ['record with non-string keys', z.record(z.number(), z.string())]
  ];
  for (const [label, schema] of unsupported) {
    assert.throws(() => zodToTypeBox(schema), /unsupported|not supported|expected a Zod schema/, `expected throw for ${label}`);
  }
});

test('defineZodTool: label defaults to name.replaceAll("_", " ") and parameters are derived', () => {
  const parameters = z.object({ jobId: z.string().min(1), note: z.string().optional() });
  const tool = defineZodTool({
    name: 'run_thing',
    description: 'desc',
    parameters,
    execute: () => ({ ok: true })
  });
  assert.equal(tool.name, 'run_thing');
  assert.equal(tool.label, 'run thing');
  assert.equal(tool.description, 'desc');
  assert.deepEqual(wire(tool.parameters), wire(Type.Object({ jobId: Type.String(), note: Type.Optional(Type.String()) })));
  assert.deepEqual(wire(tool.execute('call-1', { jobId: 'j1' } as never)), { ok: true });
});

test('defineZodTool: explicit label wins; execute receives (toolCallId, args, signal, onUpdate)', async () => {
  const seen: unknown[] = [];
  const tool = defineZodTool({
    name: 'x',
    label: 'Custom Label',
    description: 'd',
    parameters: z.object({}),
    execute: async (toolCallId, _args, signal, onUpdate) => {
      seen.push(toolCallId, signal === undefined, onUpdate === undefined);
      return 'done';
    }
  });
  assert.equal(tool.label, 'Custom Label');
  assert.equal(await tool.execute('id-9', {}), 'done');
  assert.deepEqual(seen, ['id-9', true, true]);
});

test('api-types DTOs accept Row-shaped records without secrets on user/device', async () => {
  const { randomUUID } = await import('node:crypto');
  const row = { id: randomUUID(), created: new Date().toISOString(), updated: new Date().toISOString(), kind: 'review', status: 'done' };
  const job: import('../src/shared/api-types.js').ApiJob = row;
  assert.equal(job.id, row.id);
  const user: import('../src/shared/api-types.js').ApiUser = { id: 'u1', name: 'A', role: 'admin' };
  assert.deepEqual(Object.keys(user).sort(), ['id', 'name', 'role']);
});

test('default kind projects the inner type (no default keyword — legacy projections never emitted one)', () => {
  assert.deepEqual(wire(zodToTypeBox(z.boolean().default(true))), { type: 'boolean' });
  assert.deepEqual(wire(zodToTypeBox(z.enum(['all', 'any']).default('all'))), {
    anyOf: [
      { type: 'string', const: 'all' },
      { type: 'string', const: 'any' }
    ]
  });
  assert.deepEqual(wire(zodToTypeBox(z.number().min(0).max(300).default(30))), { type: 'number' });
});

test('default inside an object is optional-at-parse-time → Type.Optional (excluded from required)', () => {
  const derived = wire(zodToTypeBox(z.object({ a: z.boolean().default(true), b: z.string() })));
  const legacy = wire(Type.Object({ a: Type.Optional(Type.Boolean()), b: Type.String() }));
  assert.deepEqual(derived, legacy);
  assert.deepEqual(derived.required, ['b']);
});

// ---------------------------------------------------------------------------
// Phase 3 M5b — byte-identical wire-projection tests for the migrated
// dual-definition (hand-written TypeBox + separate zod parse) tool sites.
// Each legacy literal below was extracted verbatim from the pre-migration
// source (git 0874940); the derived projection must match it exactly.
// ---------------------------------------------------------------------------

const JOB_STATUSES = ['all', 'active', 'done', 'attention', 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'blocked', 'interrupted', 'cancelled', 'idle'];

test('check_jobs projection is byte-identical (global scope + project scope)', () => {
  const legacyGlobal = Type.Object({
    scope: Type.Optional(Type.Union(['thread', 'run', 'project', 'all'].map((v) => Type.Literal(v)))),
    jobIds: Type.Optional(Type.Array(Type.String())),
    projectId: Type.Optional(Type.String()),
    status: Type.Optional(Type.Union(JOB_STATUSES.map((v) => Type.Literal(v)))),
    kind: Type.Optional(Type.String()),
    includeChildren: Type.Optional(Type.Boolean()),
    includeWorkflows: Type.Optional(Type.Boolean()),
    includeSubagents: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Number())
  });
  const legacyProject = Type.Object({
    scope: Type.Optional(Type.Union(['thread', 'run', 'project'].map((v) => Type.Literal(v)))),
    jobIds: Type.Optional(Type.Array(Type.String())),
    status: Type.Optional(Type.Union(JOB_STATUSES.map((v) => Type.Literal(v)))),
    kind: Type.Optional(Type.String()),
    includeChildren: Type.Optional(Type.Boolean()),
    includeWorkflows: Type.Optional(Type.Boolean()),
    includeSubagents: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Number())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(buildCheckJobsSchema(true)))), JSON.stringify(wire(legacyGlobal)));
  assert.equal(JSON.stringify(wire(zodToTypeBox(buildCheckJobsSchema(false)))), JSON.stringify(wire(legacyProject)));
});

test('inspect_job projection is byte-identical', () => {
  const legacy = Type.Object({
    jobId: Type.String(),
    includeThinking: Type.Optional(Type.Boolean()),
    includeFullTools: Type.Optional(Type.Boolean()),
    includeLogs: Type.Optional(Type.Boolean()),
    afterSeq: Type.Optional(Type.Number()),
    limit: Type.Optional(Type.Number())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(inspectJobSchema))), JSON.stringify(wire(legacy)));
});

test('wait_for_jobs projection is byte-identical (admin targets + non-admin)', () => {
  const legacyAdmin = Type.Object({
    jobIds: Type.Optional(Type.Array(Type.String())),
    pipelineIds: Type.Optional(Type.Array(Type.String())),
    workflowIds: Type.Optional(Type.Array(Type.String())),
    subagentSessionIds: Type.Optional(Type.Array(Type.String())),
    actionIds: Type.Optional(Type.Array(Type.String())),
    releaseIds: Type.Optional(Type.Array(Type.String())),
    includeChildren: Type.Optional(Type.Boolean()),
    waitFor: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
    waitOnApproval: Type.Optional(Type.Boolean()),
    timeoutSeconds: Type.Optional(Type.Number())
  });
  const legacyNonAdmin = Type.Object({
    jobIds: Type.Optional(Type.Array(Type.String())),
    pipelineIds: Type.Optional(Type.Array(Type.String())),
    workflowIds: Type.Optional(Type.Array(Type.String())),
    subagentSessionIds: Type.Optional(Type.Array(Type.String())),
    includeChildren: Type.Optional(Type.Boolean()),
    waitFor: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
    waitOnApproval: Type.Optional(Type.Boolean()),
    timeoutSeconds: Type.Optional(Type.Number())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(buildWaitForJobsSchema(true)))), JSON.stringify(wire(legacyAdmin)));
  assert.equal(JSON.stringify(wire(zodToTypeBox(buildWaitForJobsSchema(false)))), JSON.stringify(wire(legacyNonAdmin)));
});

test('watch_jobs projection is byte-identical (admin targets + non-admin)', () => {
  const legacyAdmin = Type.Object({
    action: Type.Optional(Type.Union([Type.Literal('watch'), Type.Literal('list'), Type.Literal('cancel')])),
    watchId: Type.Optional(Type.String()),
    jobIds: Type.Optional(Type.Array(Type.String())),
    pipelineIds: Type.Optional(Type.Array(Type.String())),
    externalOperationIds: Type.Optional(Type.Array(Type.String())),
    workflowIds: Type.Optional(Type.Array(Type.String())),
    subagentSessionIds: Type.Optional(Type.Array(Type.String())),
    actionIds: Type.Optional(Type.Array(Type.String())),
    releaseIds: Type.Optional(Type.Array(Type.String())),
    includeChildren: Type.Optional(Type.Boolean()),
    mode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
    resumeMessage: Type.Optional(Type.String())
  });
  const legacyNonAdmin = Type.Object({
    action: Type.Optional(Type.Union([Type.Literal('watch'), Type.Literal('list'), Type.Literal('cancel')])),
    watchId: Type.Optional(Type.String()),
    jobIds: Type.Optional(Type.Array(Type.String())),
    pipelineIds: Type.Optional(Type.Array(Type.String())),
    externalOperationIds: Type.Optional(Type.Array(Type.String())),
    workflowIds: Type.Optional(Type.Array(Type.String())),
    subagentSessionIds: Type.Optional(Type.Array(Type.String())),
    includeChildren: Type.Optional(Type.Boolean()),
    mode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
    resumeMessage: Type.Optional(Type.String())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(buildWatchJobsSchema(true)))), JSON.stringify(wire(legacyAdmin)));
  assert.equal(JSON.stringify(wire(zodToTypeBox(buildWatchJobsSchema(false)))), JSON.stringify(wire(legacyNonAdmin)));
});

test('check_subagents and workspace check_jobs projections are byte-identical', () => {
  const legacySubagents = Type.Object({
    sessionId: Type.Optional(Type.String()),
    includeDescendants: Type.Optional(Type.Boolean())
  });
  const legacyWorkspaceCheck = Type.Object({
    jobIds: Type.Optional(Type.Array(Type.String())),
    status: Type.Optional(Type.Union(JOB_STATUSES.map((v) => Type.Literal(v)))),
    includeWorkflows: Type.Optional(Type.Boolean()),
    includeSubagents: Type.Optional(Type.Boolean())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(checkSubagentsSchema))), JSON.stringify(wire(legacySubagents)));
  assert.equal(JSON.stringify(wire(zodToTypeBox(workspaceCheckJobsSchema))), JSON.stringify(wire(legacyWorkspaceCheck)));
});

test('plan_change projection is byte-identical (incl. repoId, which only the projection had)', () => {
  const legacy = Type.Object({
    repoId: Type.Optional(Type.String()),
    title: Type.String(),
    description: Type.Optional(Type.String()),
    target: Type.Optional(Type.String()),
    baseChangeId: Type.Optional(Type.String()),
    stackOnto: Type.Optional(Type.String()),
    connectionId: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    startPipeline: Type.Optional(Type.Boolean()),
    mode: Type.Optional(Type.Union(PIPELINE_MODES.map((v) => Type.Literal(v)))),
    initialStage: Type.Optional(Type.Union(PIPELINE_STAGES.map((v) => Type.Literal(v)))),
    autonomy: Type.Optional(Type.Union(['approve', 'prepare', 'auto'].map((v) => Type.Literal(v)))),
    thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v)))),
    maxStages: Type.Optional(Type.Number()),
    maxRepairCycles: Type.Optional(Type.Number()),
    stages: Type.Optional(Type.Object({
      research: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      design: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      implement: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      test: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      review: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      address: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    }))
    }))
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(planChangeSchema))), JSON.stringify(wire(legacy)));
});

test('create_skill projection is byte-identical', () => {
  const legacy = Type.Object({
    name: Type.String(),
    content: Type.String(),
    description: Type.Optional(Type.String()),
    projectId: Type.Optional(Type.String()),
    activate: Type.Optional(Type.Boolean())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(createSkillSchema))), JSON.stringify(wire(legacy)));
});

test('repo read tool projections are byte-identical (allowSelf + non-allowSelf scopes)', () => {
  const capture = (scope: { kind: 'global' } | { kind: 'project'; projectId: string; allowSelf?: boolean }) => {
    const captured: Record<string, unknown> = {};
    createRepoReadTools(scope, (name: string, description: string, parameters: unknown, fn: unknown) => {
      captured[name] = parameters;
      return { name, description, parameters, execute: fn };
    });
    return captured;
  };
  const withSelf = capture({ kind: 'project', projectId: 'p1', allowSelf: true });
  const withoutSelf = capture({ kind: 'project', projectId: 'p1' });
  const targetSelf = { repoId: Type.Optional(Type.String()), self: Type.Optional(Type.Boolean()) };
  const targetPlain = { repoId: Type.String() };

  assert.equal(
    JSON.stringify(wire(withSelf.repo_tree)),
    JSON.stringify(wire(Type.Object({ ...targetSelf, ref: Type.Optional(Type.String()), path: Type.Optional(Type.String()), recursive: Type.Optional(Type.Boolean()), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) })))
  );
  assert.equal(
    JSON.stringify(wire(withoutSelf.repo_tree)),
    JSON.stringify(wire(Type.Object({ ...targetPlain, ref: Type.Optional(Type.String()), path: Type.Optional(Type.String()), recursive: Type.Optional(Type.Boolean()), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) })))
  );
  assert.equal(
    JSON.stringify(wire(withSelf.repo_file)),
    JSON.stringify(wire(Type.Object({ ...targetSelf, path: Type.String(), ref: Type.Optional(Type.String()), startLine: Type.Optional(Type.Number()), endLine: Type.Optional(Type.Number()), lineNumbers: Type.Optional(Type.Boolean()) })))
  );
  assert.equal(
    JSON.stringify(wire(withoutSelf.repo_file)),
    JSON.stringify(wire(Type.Object({ ...targetPlain, path: Type.String(), ref: Type.Optional(Type.String()), startLine: Type.Optional(Type.Number()), endLine: Type.Optional(Type.Number()), lineNumbers: Type.Optional(Type.Boolean()) })))
  );
  assert.equal(
    JSON.stringify(wire(withSelf.repo_search)),
    JSON.stringify(wire(Type.Object({ ...targetSelf, query: Type.String(), ref: Type.Optional(Type.String()), path: Type.Optional(Type.String()), regex: Type.Optional(Type.Boolean()), caseSensitive: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Number()) })))
  );
  assert.equal(
    JSON.stringify(wire(withoutSelf.repo_search)),
    JSON.stringify(wire(Type.Object({ ...targetPlain, query: Type.String(), ref: Type.Optional(Type.String()), path: Type.Optional(Type.String()), regex: Type.Optional(Type.Boolean()), caseSensitive: Type.Optional(Type.Boolean()), limit: Type.Optional(Type.Number()) })))
  );
  assert.equal(
    JSON.stringify(wire(withSelf.repo_commits)),
    JSON.stringify(wire(Type.Object({ ...targetSelf, ref: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) })))
  );
  assert.equal(
    JSON.stringify(wire(withoutSelf.repo_commits)),
    JSON.stringify(wire(Type.Object({ ...targetPlain, ref: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) })))
  );
});


test('project_knowledge_revision projection is byte-identical', () => {
  const legacy = Type.Object({
    projectId: Type.Optional(Type.String()),
    revision: Type.String()
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(projectKnowledgeRevisionSchema))), JSON.stringify(wire(legacy)));
});

test('start_change_pipeline projection is byte-identical', () => {
  const legacy = Type.Object({
    changeId: Type.Optional(Type.String()),
    mode: Type.Optional(Type.Union(PIPELINE_MODES.map((v) => Type.Literal(v)))),
    initialStage: Type.Optional(Type.Union(PIPELINE_STAGES.map((v) => Type.Literal(v)))),
    prompt: Type.Optional(Type.String()),
    connectionId: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    autonomy: Type.Optional(Type.Union(['approve', 'prepare', 'auto'].map((v) => Type.Literal(v)))),
    thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v)))),
    maxStages: Type.Optional(Type.Number()),
    maxRepairCycles: Type.Optional(Type.Number()),
    stages: Type.Optional(Type.Object({
      research: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      design: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      implement: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      test: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      review: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    })),
      address: Type.Optional(Type.Object({
      connectionId: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map((v) => Type.Literal(v))))
    }))
    }))
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(startChangePipelineSchema))), JSON.stringify(wire(legacy)));
});

test('external_deploy_action projection is byte-identical', () => {
  const legacy = Type.Object({
    deploymentId: Type.String(),
    operation: Type.Union(['status', 'logs', 'inspect', 'deploy', 'rollback', 'cancel'].map((v) => Type.Literal(v))),
    operationId: Type.Optional(Type.String()),
    timeoutSeconds: Type.Optional(Type.Number()),
    revision: Type.Optional(Type.String()),
    lines: Type.Optional(Type.Number()),
    waitSeconds: Type.Optional(Type.Number())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(externalDeployActionSchema))), JSON.stringify(wire(legacy)));
});

test('propose_deployment_connection projection via defineZodTool is byte-identical', () => {
  const legacy = Type.Object({
    content: Type.String(),
    notes: Type.String(),
    checkoutPaths: Type.Array(Type.String())
  });
  const tool = defineZodTool({
    name: 'propose_deployment_connection',
    label: 'Propose deployment connection',
    description: 'Save draft',
    parameters: draftSchema,
    execute: () => ({})
  });
  assert.equal(JSON.stringify(wire(tool.parameters)), JSON.stringify(wire(legacy)));
});

test('request_admin_action, draft_pi_extension, and verify_docker_tests projections are byte-identical', () => {
  const legacyAdminAction = Type.Object({
    reason: Type.String(),
    action: Type.Union([Type.String(), Type.Record(Type.String(), Type.Any())])
  });
  const legacyDraftPlugin = Type.Object({
    name: Type.String(),
    content: Type.String()
  });
  const legacyDockerTests = Type.Object({
    releaseId: Type.Optional(Type.String()),
    changeId: Type.Optional(Type.String()),
    sha: Type.Optional(Type.String()),
    suite: Type.Optional(Type.Union([Type.Literal('docker'), Type.Literal('all')])),
    testFiles: Type.Optional(Type.Array(Type.String())),
    reason: Type.String(),
    timeout: Type.Optional(Type.Number())
  });
  assert.equal(JSON.stringify(wire(zodToTypeBox(requestAdminActionSchema))), JSON.stringify(wire(legacyAdminAction)));
  assert.equal(JSON.stringify(wire(zodToTypeBox(draftPluginSchema))), JSON.stringify(wire(legacyDraftPlugin)));
  assert.equal(JSON.stringify(wire(zodToTypeBox(verifyDockerTestsSchema))), JSON.stringify(wire(legacyDockerTests)));
});

test('plan_change triage: omitted mode/initialStage left for backend auto (adaptive research)', () => {
  // Pins the triage-copy contract ("otherwise omit initialStage and mode for
  // backend auto (adaptive research)"): the tool schema leaves both unset and
  // startChangePipeline resolves omitted mode to adaptive with research first
  // (pinned end-to-end by the change-pipeline route test). The schema must
  // stay default-free here — the byte-identical projection test above pins
  // the wire shape.
  const parsed = planChangeSchema.parse({ title: 'Fix leak' });
  assert.equal(parsed.mode, undefined);
  assert.equal(parsed.initialStage, undefined);
  // Explicit triage for a known fix still parses through untouched.
  const triage = planChangeSchema.parse({ title: 'Fix leak', mode: 'fixed', initialStage: 'implement' });
  assert.equal(triage.mode, 'fixed');
  assert.equal(triage.initialStage, 'implement');
});


test('create_external_deployment and revise_external_deployment projections match TypeBox equivalents', () => {
  const legacyCreate = Type.Object({
    repoId: Type.Optional(Type.String()),
    name: Type.String(),
    prompt: Type.String()
  });
  const legacyRevise = Type.Object({
    deploymentId: Type.String(),
    prompt: Type.String()
  });
  assert.equal(
    JSON.stringify(wire(zodToTypeBox(createExternalDeploymentSchema))),
    JSON.stringify(wire(legacyCreate))
  );
  assert.equal(
    JSON.stringify(wire(zodToTypeBox(reviseExternalDeploymentSchema))),
    JSON.stringify(wire(legacyRevise))
  );
});

test('nullable, nullable().optional(), and optional().nullable() serialize cleanly while z.null() still throws', async () => {
  const { fallbackModelChainSchema } = await import('../src/server/fallback-model-settings.js');
  const { updateRepoSettingsSchema } = await import('../src/server/workspace-project-admin-tools.js');

  // Explicit contract check: standalone z.null() continues to throw.
  assert.throws(() => zodToTypeBox(z.null()), /unsupported/);

  assert.deepEqual(wire(zodToTypeBox(z.string().nullable())), {
    anyOf: [{ type: 'string' }, { type: 'null' }]
  });

  const optNullable = wire(zodToTypeBox(z.object({ a: z.string().nullable().optional(), b: z.number() })));
  const nullableOpt = wire(zodToTypeBox(z.object({ a: z.string().optional().nullable(), b: z.number() })));
  const expected = wire(Type.Object({ a: Type.Optional(Type.Union([Type.String(), Type.Null()])), b: Type.Number() }));
  assert.deepEqual(optNullable, expected);
  assert.deepEqual(nullableOpt, expected);
  assert.deepEqual(optNullable.required, ['b']);
  assert.deepEqual(nullableOpt.required, ['b']);

  const chainProjected = wire(zodToTypeBox(fallbackModelChainSchema.nullable().optional()));
  assert.equal(Array.isArray(chainProjected.anyOf), true);
  assert.equal(chainProjected.anyOf.length, 2);
  assert.equal(chainProjected.anyOf[0].type, 'array');
  assert.deepEqual(chainProjected.anyOf[1], { type: 'null' });

  const repoSchemaProjected = wire(zodToTypeBox(updateRepoSettingsSchema));
  assert.ok(repoSchemaProjected.properties.fallbackModels);
  assert.equal(repoSchemaProjected.required, undefined);
});

test('planChangeSchema, resumeJobSchema, and resumePipelineSchema accept raised limits and reject +1', () => {
  const maxDesc = 'd'.repeat(MAX_CHANGE_DESCRIPTION_CHARS);
  assert.equal(planChangeSchema.parse({ title: 'Large spec', description: maxDesc }).description, maxDesc);
  assert.throws(() => planChangeSchema.parse({ title: 'Large spec', description: 'd'.repeat(MAX_CHANGE_DESCRIPTION_CHARS + 1) }));

  const maxJobPrompt = 'p'.repeat(MAX_JOB_PROMPT_CHARS);
  assert.equal(resumeJobSchema.parse({ jobId: 'job-1', prompt: maxJobPrompt }).prompt, maxJobPrompt);
  assert.throws(() => resumeJobSchema.parse({ jobId: 'job-1', prompt: 'p'.repeat(MAX_JOB_PROMPT_CHARS + 1) }));

  assert.equal(resumePipelineSchema.parse({ changeId: 'chg-1', prompt: maxJobPrompt }).prompt, maxJobPrompt);
  assert.throws(() => resumePipelineSchema.parse({ changeId: 'chg-1', prompt: 'p'.repeat(MAX_JOB_PROMPT_CHARS + 1) }));
});
