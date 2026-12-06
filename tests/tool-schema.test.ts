/**
 * Phase 3 M2 — shared tool-schema helper regression tests.
 *
 * Guards the byte-identical requirement: the Zod-derived model-facing projection
 * (what pi-ai's toToolDeclaration sends to the model, via JSON round-trip) must match
 * the hand-written TypeBox schemas it replaced EXACTLY, so model-visible tool schemas
 * do not drift during the M2 single-source-of-truth migration.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import { z } from 'zod';
import { zodToTypeBox, defineZodTool } from '../src/shared/tool-schema.js';
import { PIPELINE_STAGES, THINKING_LEVELS } from '../src/shared/constants.js';
import { startJobSchema } from '../src/server/workspace-project-change-tools.js';
import { resumeJobSchema, resumePipelineSchema } from '../src/server/agent-jobs.js';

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
