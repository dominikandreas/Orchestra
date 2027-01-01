import { test, beforeAll, afterAll, spyOn } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { WorkerFailureDetail } from '../src/server/fallback-error-classifier.js';
import { startOpenAISseMock, type OpenAISseMock } from './helpers/openai-sse-mock.js';

const root = await mkdtemp(join(tmpdir(), 'orchestra-fallback-models-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const { createApp } = await import('../src/server/app.js');
const {
  classifyFallbackError,
  extractProviderErrorMetadata,
  WorkerClassifiedError
} = await import('../src/server/fallback-error-classifier.js');
const {
  resolveFallbackChain,
  getFallbackModelSettings,
  saveFallbackModelSettings
} = await import('../src/server/fallback-model-settings.js');
const {
  MAX_FALLBACK_MODELS,
  describeFallbackMode,
  fallbackTupleKey
} = await import('../src/shared/fallback-models.js');
const { updateRepositorySettings } = await import('../src/server/repo-settings.js');
const { summarizeJob, summarizeJobDetail } = await import('../src/server/protocol.js');
const { pickNextEligibleFallback, resolveFallbackThinkingLevel, forkJob, runJob } = await import('../src/server/jobs/execute.js');
const { resumeInterruptedJobs } = await import('../src/server/jobs/scheduler.js');
const ownerCaps = await import('../src/server/owner-caps.js');
const { grantJobCapability, revokeJobCapability, verifyJobCapability } = ownerCaps;
const { ownerCall, ownerSocketPath } = await import('../src/server/owner-client.js');

let app: any;
let adminUser: any;
let adminToken: string;
let operatorUser: any;
let operatorToken: string;
let project: any;
let repo: any;
let connA: any;
let connB: any;
let connDisconnected: any;
let connAgy: any;
let connCustomCli: any;
let connPrivateOther: any;
let mockServer: Server;
let mockPort = 0;

async function createGitRepo(dirName: string) {
  const srcPath = join(root, dirName);
  await mkdir(srcPath, { recursive: true });
  await g.command('git', ['init', '-b', 'main', srcPath]);
  await g.git(srcPath, 'config', 'user.name', 'Fixture');
  await g.git(srcPath, 'config', 'user.email', 'fixture@local');
  await writeFile(join(srcPath, 'README.md'), 'hello\n');
  await g.git(srcPath, 'add', '.');
  await g.git(srcPath, 'commit', '-m', 'init');
  return srcPath;
}

function makeModelDef(id: string, reasoning: boolean) {
  return {
    id,
    name: id,
    reasoning,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096
  };
}

beforeAll(async () => {
  mockServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  mockPort = (mockServer.address() as { port: number }).port;

  app = await createApp();
  await app.ready();

  const adminInv = s.issueInvite(undefined, 'owner');
  const rAdmin = s.redeemInvite(adminInv.token, 'Admin');
  adminUser = rAdmin.user;
  adminToken = rAdmin.token;

  project = s.put('projects', { name: 'Fallback Test Project', authorId: adminUser.id });
  const opInv = s.issueInvite(undefined, 'operator', [project.id]);
  const rOp = s.redeemInvite(opInv.token, 'Operator');
  operatorUser = rOp.user;
  operatorToken = rOp.token;

  const otherUser = s.put('users', { name: 'Other', role: 'operator', projects: [project.id] });

  const srcPath = await createGitRepo('main-repo');
  const baseUrl = `http://127.0.0.1:${mockPort}/v1`;
  connA = s.put('connections', {
    name: 'Conn A',
    provider: 'custom-fb-a',
    status: 'connected',
    ownerId: adminUser.id,
    shared: true,
    projects: [project.id],
    config: {
      baseUrl,
      apiKey: 'test-key-a',
      api: 'openai-completions',
      models: [makeModelDef('model-a1', true), makeModelDef('model-a2', false)]
    }
  });
  connB = s.put('connections', {
    name: 'Conn B',
    provider: 'custom-fb-b',
    status: 'connected',
    ownerId: adminUser.id,
    shared: true,
    projects: [project.id],
    config: {
      baseUrl,
      apiKey: 'test-key-b',
      api: 'openai-completions',
      models: [makeModelDef('model-b1', true), makeModelDef('model-b-plain', false)]
    }
  });
  connDisconnected = s.put('connections', {
    name: 'Disconnected',
    provider: 'custom-fb-d',
    status: 'disconnected',
    ownerId: adminUser.id,
    shared: true,
    projects: [project.id],
    config: {
      baseUrl,
      apiKey: 'test-key-d',
      api: 'openai-completions',
      models: [makeModelDef('model-d1', false)]
    }
  });
  connAgy = s.put('connections', {
    name: 'Agy CLI',
    provider: 'agy',
    status: 'connected',
    ownerId: adminUser.id,
    shared: true,
    projects: [project.id],
    config: {
      baseUrl,
      apiKey: 'test-key-agy',
      api: 'agy-runner',
      models: [makeModelDef('agy-model', false)]
    }
  });
  connCustomCli = s.put('connections', {
    name: 'Custom CLI',
    provider: 'custom-cli-prov',
    status: 'connected',
    ownerId: adminUser.id,
    shared: true,
    projects: [project.id],
    config: {
      baseUrl: 'cli://custom-runner',
      apiKey: 'test-key-cli',
      api: 'openai-completions',
      models: [makeModelDef('cli-model', false)]
    }
  });
  connPrivateOther = s.put('connections', {
    name: 'Private Other',
    provider: 'custom-fb-p',
    status: 'connected',
    ownerId: otherUser.id,
    shared: false,
    projects: [],
    config: {
      baseUrl,
      apiKey: 'test-key-p',
      api: 'openai-completions',
      models: [makeModelDef('model-p1', false)]
    }
  });

  repo = s.put('repos', {
    projectId: project.id,
    name: 'fb-repo',
    path: srcPath,
    source: srcPath,
    base: 'main',
    connectionId: connA.id,
    model: 'model-a1',
    thinkingLevel: 'medium',
    autonomy: 'prepare',
    authorId: adminUser.id
  });
});

afterAll(async () => {
  await app?.close();
  mockServer?.close();
  s.db.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

// ---------------------------------------------------------------------------
// 1. Pure helpers & error classifier
// ---------------------------------------------------------------------------

test('fallbackTupleKey ignores thinkingLevel and describeFallbackMode handles three states', () => {
  assert.equal(
    fallbackTupleKey({ connectionId: 'c1', model: 'm1' }),
    fallbackTupleKey({ connectionId: 'c1', model: 'm1' })
  );
  assert.notEqual(
    fallbackTupleKey({ connectionId: 'c1', model: 'm1' }),
    fallbackTupleKey({ connectionId: 'c1', model: 'm2' })
  );
  assert.notEqual(
    fallbackTupleKey({ connectionId: 'c1', model: 'm1' }),
    fallbackTupleKey({ connectionId: 'c2', model: 'm1' })
  );
  assert.equal(describeFallbackMode(undefined), 'inherit');
  assert.equal(describeFallbackMode(null), 'inherit');
  assert.equal(describeFallbackMode([]), 'disabled');
  assert.equal(describeFallbackMode([{ connectionId: 'c1', model: 'm1' }]), 'override');
});

test('extractProviderErrorMetadata extracts statusCode, errorCode, and message', () => {
  const meta = extractProviderErrorMetadata(
    { status: 429, error: { code: 'rate_limit_exceeded', message: 'Slow down' } },
    'fallback'
  );
  assert.equal(meta.statusCode, 429);
  assert.equal(meta.errorCode, 'rate_limit_exceeded');
  assert.equal(meta.message, 'Slow down');
  const wrapped = new WorkerClassifiedError(meta.message, {
    source: 'provider',
    phase: 'prompt',
    fromProvider: true,
    ...meta
  });
  assert.equal(wrapped.detail.statusCode, 429);
});

test('classifyFallbackError accepts rate, quota, resource_exhausted, and TPM/RPM limits for provider errors', () => {
  const eligibleCases: Array<{ detail: WorkerFailureDetail; code: string; phase: string }> = [
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 429, message: 'Too many requests' },
      code: 'rate_limit',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, errorCode: 'rate_limit_exceeded', message: 'Rate limit reached' },
      code: 'rate_limit',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, errorCode: 'insufficient_quota', message: 'You exceeded your current quota' },
      code: 'quota_exceeded',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 400, errorCode: 'insufficient_quota', message: 'Billing hard limit reached' },
      code: 'quota_exceeded',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 429, errorCode: 'RESOURCE_EXHAUSTED', message: 'Quota exhausted' },
      code: 'resource_exhausted',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 429, errorCode: 'RESOURCE_EXHAUSTED', message: 'Resource exhausted' },
      code: 'resource_exhausted',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, message: 'Limit reached: 40000 tokens per minute (TPM)' },
      code: 'token_limit',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, message: 'Requests per minute (RPM) exceeded' },
      code: 'rate_limit',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider_decision', phase: 'decision', fromProvider: true, statusCode: 429, message: 'HTTP 429 Too Many Requests' },
      code: 'rate_limit',
      phase: 'decision'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, message: '429 status code (no body)' },
      code: 'rate_limit',
      phase: 'prompt'
    },
    {
      detail: { source: 'provider', phase: 'prompt', fromProvider: true, message: '429 Resource has been exhausted' },
      code: 'resource_exhausted',
      phase: 'prompt'
    }
  ];

  for (const tc of eligibleCases) {
    const res = classifyFallbackError(tc.detail);
    assert.equal(res.eligible, true, `expected eligible for ${JSON.stringify(tc.detail)}`);
    if (res.eligible) {
      assert.equal(res.code, tc.code);
      assert.equal(res.phase, tc.phase);
    }
  }
});

test('classifyFallbackError fails closed on missing detail, non-provider sources, 529, context-length, auth, and cancel', () => {
  assert.deepEqual(classifyFallbackError(undefined), { eligible: false });

  // Non-provider sources mentioning 429 / insufficient_quota must NEVER trigger fallback
  for (const source of ['tool', 'sandbox', 'mcp', 'auth', 'route', 'model', 'aborted', 'unknown'] as const) {
    assert.deepEqual(
      classifyFallbackError({
        source,
        phase: 'prompt',
        fromProvider: false,
        statusCode: 429,
        errorCode: 'insufficient_quota',
        message: 'HTTP 429 Too Many Requests: insufficient_quota'
      }),
      { eligible: false },
      `source ${source} must be rejected`
    );
  }

  // Even if source === 'provider', fromProvider: false fails closed
  assert.deepEqual(
    classifyFallbackError({
      source: 'provider',
      phase: 'prompt',
      fromProvider: false,
      statusCode: 429,
      message: 'HTTP 429'
    }),
    { eligible: false }
  );

  // Arbitrary numbers containing 429 must not trigger fallback
  for (const message of ['error 1429 occurred', 'processed 429 items']) {
    assert.deepEqual(
      classifyFallbackError({ source: 'provider', phase: 'prompt', fromProvider: true, message }),
      { eligible: false },
      `unexpected eligible for ${message}`
    );
  }

  // Explicit exclusions for provider errors
  const rejectedProviderCases: WorkerFailureDetail[] = [
    { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 529, errorCode: 'overloaded_error', message: 'Overloaded' },
    { source: 'provider', phase: 'prompt', fromProvider: true, message: 'HTTP 529 overloaded_error' },
    { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 503, message: 'Service unavailable' },
    { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 401, message: 'Unauthorized rate limit' },
    { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 403, message: 'Forbidden quota exceeded' },
    { source: 'provider', phase: 'prompt', fromProvider: true, errorCode: 'invalid_api_key', message: '429' },
    { source: 'provider', phase: 'prompt', fromProvider: true, errorCode: 'context_length_exceeded', message: '429 too many tokens' },
    { source: 'provider', phase: 'prompt', fromProvider: true, message: 'Prompt is too long: exceeds maximum context window' },
    { source: 'provider', phase: 'prompt', fromProvider: true, statusCode: 400, message: 'Bad request mentioning rate limit' },
    { source: 'provider', phase: 'prompt', fromProvider: true, stopReason: 'aborted', statusCode: 429, message: '429' },
    { source: 'provider', phase: 'prompt', fromProvider: true, message: 'Request cancelled by user during 429 retry' }
  ];
  for (const d of rejectedProviderCases) {
    assert.deepEqual(classifyFallbackError(d), { eligible: false }, `should reject ${JSON.stringify(d)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Installation-wide settings API & validation
// ---------------------------------------------------------------------------

test('GET/PUT /api/settings/fallback-models enforces admin access, validation, duplicates, max length, and auditing', async () => {
  const opGet = await app.inject({
    method: 'GET',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${operatorToken}` }
  });
  assert.equal(opGet.statusCode, 403);

  const opPut = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${operatorToken}` },
    payload: { entries: [] }
  });
  assert.equal(opPut.statusCode, 403);

  const initialGet = await app.inject({
    method: 'GET',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(initialGet.statusCode, 200);
  assert.equal(initialGet.headers['cache-control'], 'no-store');
  assert.deepEqual(initialGet.json().entries, []);

  // Reject max length overflow
  const tooMany = Array.from({ length: MAX_FALLBACK_MODELS + 1 }, (_, i) => ({
    connectionId: connB.id,
    model: `m-${i}`
  }));
  const overRes = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { entries: tooMany }
  });
  assert.equal(overRes.statusCode, 400);

  // Reject duplicate (connectionId, model) even with different thinkingLevel
  const dupeRes = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: {
      entries: [
        { connectionId: connB.id, model: 'model-b1', thinkingLevel: 'low' },
        { connectionId: connB.id, model: 'model-b1', thinkingLevel: 'high' }
      ]
    }
  });
  assert.equal(dupeRes.statusCode, 400);
  assert.match(dupeRes.json().error, /Duplicate/);

  // Reject disconnected connection
  const discRes = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { entries: [{ connectionId: connDisconnected.id, model: 'model-d1' }] }
  });
  assert.equal(discRes.statusCode, 400);
  assert.match(discRes.json().error, /unavailable/);

  // Reject unknown model
  const unknownModelRes = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { entries: [{ connectionId: connB.id, model: 'no-such-model' }] }
  });
  assert.equal(unknownModelRes.statusCode, 400);
  assert.match(unknownModelRes.json().error, /model/i);

  // Reject unsupported thinkingLevel for non-reasoning model
  const badThinkingRes = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { entries: [{ connectionId: connB.id, model: 'model-b-plain', thinkingLevel: 'high' }] }
  });
  assert.equal(badThinkingRes.statusCode, 400);
  assert.match(badThinkingRes.json().error, /thinking level/i);

  // Valid PUT saves and audits
  const okPut = await app.inject({
    method: 'PUT',
    url: '/api/settings/fallback-models',
    headers: { authorization: `Bearer ${adminToken}` },
    payload: {
      entries: [
        { connectionId: connB.id, model: 'model-b1', thinkingLevel: 'high' },
        { connectionId: connA.id, model: 'model-a2' }
      ]
    }
  });
  assert.equal(okPut.statusCode, 200);
  assert.equal(okPut.headers['cache-control'], 'no-store');
  assert.equal(okPut.json().entries.length, 2);
  assert.ok(s.all('audit').some((a) => a.action === 'fallback-models.configure' && a.target === 'fallbackModels'));

  // Clear and audit
  await saveFallbackModelSettings({ entries: [] }, adminUser);
  assert.deepEqual(getFallbackModelSettings().entries, []);
  assert.ok(s.all('audit').some((a) => a.action === 'fallback-models.clear' && a.target === 'fallbackModels'));
});

// ---------------------------------------------------------------------------
// 3. Per-repository override semantics & shared validation
// ---------------------------------------------------------------------------

test('repo fallbackModels supports omit/null/[]/override and shares validation between PATCH and updateRepositorySettings', async () => {
  await saveFallbackModelSettings(
    { entries: [{ connectionId: connB.id, model: 'model-b1' }] },
    adminUser
  );

  // Initial unset inherits global
  assert.equal(resolveFallbackChain(repo).length, 1);
  assert.equal(resolveFallbackChain(repo)[0].model, 'model-b1');

  // Override via PATCH
  const overrideRes = await app.inject({
    method: 'PATCH',
    url: `/api/repos/${repo.id}`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { fallbackModels: [{ connectionId: connA.id, model: 'model-a2' }] }
  });
  assert.equal(overrideRes.statusCode, 200);
  assert.deepEqual(resolveFallbackChain(s.get('repos', repo.id)), [{ connectionId: connA.id, model: 'model-a2' }]);

  // Omitted field leaves override unchanged
  await updateRepositorySettings(s.get('repos', repo.id)!, { port: 4000 }, adminUser.id);
  assert.deepEqual(resolveFallbackChain(s.get('repos', repo.id)), [{ connectionId: connA.id, model: 'model-a2' }]);

  // Empty array disables fallback (does NOT inherit global)
  const disableRes = await app.inject({
    method: 'PATCH',
    url: `/api/repos/${repo.id}`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { fallbackModels: [] }
  });
  assert.equal(disableRes.statusCode, 200);
  assert.deepEqual(resolveFallbackChain(s.get('repos', repo.id)), []);

  // null resets back to inherit global
  const inheritRes = await app.inject({
    method: 'PATCH',
    url: `/api/repos/${repo.id}`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { fallbackModels: null }
  });
  assert.equal(inheritRes.statusCode, 200);
  assert.equal(s.get('repos', repo.id)?.fallbackModels, null);
  assert.deepEqual(resolveFallbackChain(s.get('repos', repo.id)), [{ connectionId: connB.id, model: 'model-b1' }]);

  // Rejects duplicate and unavailable connection via shared validation
  await assert.rejects(
    () =>
      updateRepositorySettings(
        s.get('repos', repo.id)!,
        {
          fallbackModels: [
            { connectionId: connB.id, model: 'model-b1', thinkingLevel: 'low' },
            { connectionId: connB.id, model: 'model-b1', thinkingLevel: 'high' }
          ]
        },
        adminUser.id
      ),
    /Duplicate/
  );
  await assert.rejects(
    () =>
      updateRepositorySettings(
        s.get('repos', repo.id)!,
        { fallbackModels: [{ connectionId: connPrivateOther.id, model: 'model-p1' }] },
        adminUser.id
      ),
    /unavailable/
  );
});

// ---------------------------------------------------------------------------
// 4. Runtime eligibility, CLI guards, thinking clamping, capabilities
// ---------------------------------------------------------------------------

test('pickNextEligibleFallback skips tried, unauthorized, disconnected, missing, and CLI models for operators', async () => {
  const opJob = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: operatorUser.id,
    kind: 'implement',
    title: 'Op job',
    prompt: 'test',
    connectionId: connA.id,
    provider: connA.provider,
    model: 'model-a1',
    status: 'running'
  });
  const tried = new Set<string>([fallbackTupleKey({ connectionId: connA.id, model: 'model-a1' })]);
  const queue = [
    { connectionId: connA.id, model: 'model-a1' }, // already tried
    { connectionId: connDisconnected.id, model: 'model-d1' }, // disconnected
    { connectionId: connPrivateOther.id, model: 'model-p1' }, // unauthorized
    { connectionId: connAgy.id, model: 'agy-model' }, // agy for operator
    { connectionId: connCustomCli.id, model: 'cli-model' }, // custom CLI for operator
    { connectionId: connB.id, model: 'missing-model' }, // missing model
    { connectionId: connB.id, model: 'model-b-plain' } // eligible!
  ];

  const picked = await pickNextEligibleFallback(opJob, repo, queue, tried);
  assert.ok(picked);
  assert.equal(picked.entry.connectionId, connB.id);
  assert.equal(picked.model.id, 'model-b-plain');
  assert.equal(picked.isCli, false);

  const notices = s.events(opJob.id).filter((e: any) => e.type === 'notice').map((e: any) => e.data);
  assert.ok(notices.some((n: string) => n.includes(connDisconnected.id)));
  assert.ok(notices.some((n: string) => n.includes(connPrivateOther.id)));
  assert.ok(notices.some((n: string) => n.includes(connAgy.id)));
  assert.ok(notices.some((n: string) => n.includes(connCustomCli.id)));
  assert.ok(notices.some((n: string) => n.includes('missing-model')));

  // Non-reasoning model clamps thinkingLevel to 'off'
  assert.equal(resolveFallbackThinkingLevel(picked.model, 'high', 'high', 'high'), 'off');

  // Reasoning model preserves supported thinking level or falls back cleanly
  const reasoningModel = { reasoning: true, id: 'model-b1', provider: connB.provider, api: 'openai-completions' };
  const supported = getSupportedThinkingLevels(reasoningModel as any);
  assert.ok(supported.length > 0);
  const resolved = resolveFallbackThinkingLevel(reasoningModel, 'high', 'medium', 'low');
  assert.ok(supported.includes(resolved));
  // Explicit fallback 'off' overrides current/repo non-'off' when supported
  assert.equal(resolveFallbackThinkingLevel(reasoningModel, 'off', 'high', 'high'), 'off');
  // Mandatory-reasoning model (no 'off' level) clamps 'off' upward to lowest supported level
  const mandatoryReasoningModel = {
    reasoning: true,
    id: 'model-mandatory',
    provider: connB.provider,
    api: 'openai-completions',
    thinkingLevelMap: { off: null }
  };
  const mandatorySupported = getSupportedThinkingLevels(mandatoryReasoningModel as any);
  assert.equal(mandatorySupported.includes('off'), false);
  assert.equal(resolveFallbackThinkingLevel(mandatoryReasoningModel, 'off', 'high', 'high'), mandatorySupported[0]);

  // Author without project access returns null immediately with no skip notices
  const outsiderUser = s.put('users', { name: 'Outsider', role: 'operator', projects: [] });
  const outsiderJob = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: outsiderUser.id,
    kind: 'implement',
    title: 'Outsider job',
    prompt: 'test',
    connectionId: connA.id,
    provider: connA.provider,
    model: 'model-a1',
    status: 'running'
  });
  const outsiderPicked = await pickNextEligibleFallback(
    outsiderJob,
    repo,
    [{ connectionId: connB.id, model: 'model-b-plain' }],
    new Set()
  );
  assert.equal(outsiderPicked, null);
  assert.equal(s.events(outsiderJob.id).filter((e: any) => e.type === 'notice').length, 0);

  // Admin job CAN pick agy fallback
  const adminJob = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: adminUser.id,
    kind: 'implement',
    title: 'Admin job',
    prompt: 'test',
    connectionId: connA.id,
    provider: connA.provider,
    model: 'model-a1',
    status: 'running'
  });
  const adminPicked = await pickNextEligibleFallback(
    adminJob,
    repo,
    [{ connectionId: connAgy.id, model: 'agy-model' }],
    new Set()
  );
  assert.ok(adminPicked);
  assert.equal(adminPicked.isCli, true);
  assert.equal(adminPicked.conn.provider, 'agy');
});

test('capability re-minting revokes old token and binds new token to fallback connectionId', () => {
  const token1 = grantJobCapability({
    jobId: 'cap-job-1',
    authorId: adminUser.id,
    projectId: project.id,
    repoId: repo.id,
    kind: 'implement',
    connectionId: connA.id,
    tools: ['workspace'],
    hostTerminal: false
  });
  assert.equal(verifyJobCapability('cap-job-1', token1)?.connectionId, connA.id);

  revokeJobCapability('cap-job-1');
  assert.equal(verifyJobCapability('cap-job-1', token1), undefined);

  const token2 = grantJobCapability({
    jobId: 'cap-job-1',
    authorId: adminUser.id,
    projectId: project.id,
    repoId: repo.id,
    kind: 'implement',
    connectionId: connB.id,
    tools: ['workspace'],
    hostTerminal: false
  });
  assert.equal(verifyJobCapability('cap-job-1', token1), undefined);
  assert.equal(verifyJobCapability('cap-job-1', token2)?.connectionId, connB.id);
  revokeJobCapability('cap-job-1');
});

// ---------------------------------------------------------------------------
// 5. Projection, fork reset, manual resume, and restart recovery
// ---------------------------------------------------------------------------

test('summarizeJob strips fallbackAttempts while summarizeJobDetail preserves full metadata', () => {
  const job = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: adminUser.id,
    kind: 'implement',
    title: 'Fallback summary',
    prompt: 'hello',
    initialModel: 'model-a1',
    model: 'model-b1',
    resumePhase: 'decision',
    fallbackAttempts: [
      {
        at: '2026-01-01T00:00:00.000Z',
        from: { connectionId: connA.id, model: 'model-a1' },
        to: { connectionId: connB.id, model: 'model-b1' },
        code: 'rate_limit',
        reason: 'HTTP 429',
        phase: 'decision'
      }
    ]
  });
  const listProj = summarizeJob(job);
  assert.equal('fallbackAttempts' in listProj, false);
  assert.equal(listProj.fallbackCount, 1);

  const detailProj = summarizeJobDetail(job);
  assert.equal(detailProj.initialModel, 'model-a1');
  assert.equal(detailProj.fallbackAttempts.length, 1);
  assert.equal(detailProj.resumePhase, 'decision');
});

test('forkJob resets fallback history; manual resume & PATCH clear resumePhase while keeping history; restart preserves decision phase', async () => {
  const attempts = [
    {
      at: '2026-01-01T00:00:00.000Z',
      from: { connectionId: connA.id, provider: connA.provider, model: 'model-a1' },
      to: { connectionId: connB.id, provider: connB.provider, model: 'model-b1' },
      code: 'rate_limit',
      reason: 'HTTP 429',
      phase: 'decision'
    }
  ];

  // Fork resets fallbackAttempts, initial*, and resumePhase
  const sourceJob = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: adminUser.id,
    kind: 'implement',
    title: 'Source fallback job',
    prompt: 'do work',
    connectionId: connB.id,
    provider: connB.provider,
    model: 'model-b1',
    thinkingLevel: 'medium',
    initialConnectionId: connA.id,
    initialProvider: connA.provider,
    initialModel: 'model-a1',
    initialThinkingLevel: 'high',
    fallbackAttempts: attempts,
    resumePhase: 'decision',
    status: 'failed'
  });
  const forked = await forkJob(sourceJob, adminUser);
  assert.equal(forked.model, 'model-b1');
  assert.equal(forked.fallbackAttempts, undefined);
  assert.equal(forked.initialModel, undefined);
  assert.equal(forked.resumePhase, undefined);

  // PATCH model clears resumePhase while preserving history
  const patchedRes = await app.inject({
    method: 'PATCH',
    url: `/api/jobs/${sourceJob.id}`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { model: 'model-b1' }
  });
  assert.equal(patchedRes.statusCode, 200);
  assert.equal(s.get('jobs', sourceJob.id)?.resumePhase, null);
  assert.equal(s.get('jobs', sourceJob.id)?.fallbackAttempts.length, 1);

  // Manual resume clears resumePhase while preserving history
  s.put('jobs', { id: sourceJob.id, status: 'failed', resumePhase: 'decision' });
  const resumeRes = await app.inject({
    method: 'POST',
    url: `/api/jobs/${sourceJob.id}/action`,
    headers: { authorization: `Bearer ${adminToken}` },
    payload: { action: 'resume' }
  });
  assert.equal(resumeRes.statusCode, 200);
  assert.equal(s.get('jobs', sourceJob.id)?.resumePhase, null);
  assert.equal(s.get('jobs', sourceJob.id)?.fallbackAttempts.length, 1);

  // Restart recovery preserves active fallback model, history, and resumePhase: 'decision'
  const interrupted = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: adminUser.id,
    kind: 'implement',
    title: 'Interrupted decision job',
    prompt: 'plan work',
    connectionId: connB.id,
    provider: connB.provider,
    model: 'model-b1',
    thinkingLevel: 'medium',
    initialModel: 'model-a1',
    fallbackAttempts: attempts,
    resumePhase: 'decision',
    result: 'Prior prompt output',
    promptPersisted: true,
    status: 'interrupted',
    restartPending: true,
    restartDepth: 0
  });
  const resumed = resumeInterruptedJobs();
  const matched = resumed.find((j) => j.id === interrupted.id);
  assert.ok(matched);
  assert.equal(matched.model, 'model-b1');
  assert.equal(matched.connectionId, connB.id);
  assert.equal(matched.resumePhase, 'decision');
  assert.equal(matched.resumePrompt, null);
  assert.equal(matched.result, 'Prior prompt output');
  assert.equal(matched.fallbackAttempts.length, 1);
  assert.equal(matched.initialModel, 'model-a1');
});


// ---------------------------------------------------------------------------
// 6. End-to-end continuation tests (runJob + spawned worker.ts + mock SSE)
// ---------------------------------------------------------------------------

async function withDockerShim<T>(fn: () => Promise<T>): Promise<T> {
  const bin = join(root, 'docker-bin');
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, 'docker'),
    `#!/bin/sh\nif [ "$1" = inspect ]; then printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"Tmpfs":null,"Pid":0,"Running":true}'; fi\n`,
    { mode: 0o700 }
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}:${prevPath}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = prevPath;
  }
}

function makeE2eRepo(name: string, connectionId: string, model: string, fallbackModels: Array<{ connectionId: string; model: string; thinkingLevel?: string }>, extra: Record<string, any> = {}) {
  const { id: _id, created: _c, updated: _u, ...repoBase } = repo;
  return s.put('repos', {
    ...repoBase,
    name,
    connectionId,
    model,
    fallbackModels,
    ...extra
  });
}

function makeE2eConnection(opts: {
  provider: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  projectId?: string;
  reasoning?: boolean;
}) {
  return s.put('connections', {
    name: `${opts.provider}-${opts.apiKey}`,
    provider: opts.provider,
    status: 'connected',
    ownerId: adminUser.id,
    shared: true,
    projects: [opts.projectId ?? project.id],
    secret: s.encrypt({ type: 'api_key', key: opts.apiKey }),
    config: {
      name: opts.provider,
      api: 'openai-completions',
      baseUrl: opts.baseUrl,
      models: opts.models.map((id) => makeModelDef(id, opts.reasoning ?? false))
    }
  });
}

test('e2e: 429 fallback across connections reopens sessionFile and hands off owner-ipc capability', { timeout: 60000 }, async () => {
  const requests: Array<{ model: string; auth: string | undefined; hasPriorUser: boolean; hasContinuation: boolean }> = [];
  const capTokens: string[] = [];
  const ipcChecks: { oldRejected?: boolean; newPingOk?: boolean; newOldConnRejected?: boolean; newConnLeaseOk?: boolean } = {};
  let hop1JobId = '';
  let connAId = '';
  let connAProvider = '';
  let connBId = '';
  let connBProvider = '';

  const origGrant = ownerCaps.grantJobCapability;
  const grantSpy = spyOn(ownerCaps, 'grantJobCapability').mockImplementation((cap) => {
    const tok = origGrant(cap);
    if (cap.jobId === hop1JobId) capTokens.push(tok);
    return tok;
  });

  const mock: OpenAISseMock = await startOpenAISseMock(async ({ req, res, body, sendText }) => {
    const model = body?.model;
    const msgs: any[] = Array.isArray(body?.messages) ? body.messages : [];
    const userText = msgs
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    requests.push({
      model,
      auth: req.headers.authorization,
      hasPriorUser: userText.includes('Initial e2e task'),
      hasContinuation: userText.includes('Automatic model fallback continuation')
    });

    if (model === 'e2e-model-a') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded (RPM)', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }));
      return;
    }

    if (model === 'e2e-model-b' && capTokens.length === 2) {
      const sock = ownerSocketPath(s.dataDir);
      try {
        await ownerCall(sock, { kind: 'job', jobId: hop1JobId, token: capTokens[0] }, 'ping');
        ipcChecks.oldRejected = false;
      } catch (err: any) {
        ipcChecks.oldRejected = err?.status === 401 || err?.status === 403 || /reject|unauthorized|invalid/i.test(String(err));
      }
      const ping = await ownerCall<{ ok: boolean; jobId: string }>(sock, { kind: 'job', jobId: hop1JobId, token: capTokens[1] }, 'ping');
      ipcChecks.newPingOk = ping.ok === true && ping.jobId === hop1JobId;

      try {
        await ownerCall(sock, { kind: 'job', jobId: hop1JobId, token: capTokens[1] }, 'credentialLease', {
          connectionId: connAId,
          providerId: connAProvider
        });
        ipcChecks.newOldConnRejected = false;
      } catch (err: any) {
        ipcChecks.newOldConnRejected = err?.status === 403;
      }

      const lease = await ownerCall<{ leaseId: string }>(sock, { kind: 'job', jobId: hop1JobId, token: capTokens[1] }, 'credentialLease', {
        connectionId: connBId,
        providerId: connBProvider
      });
      ipcChecks.newConnLeaseOk = Boolean(lease.leaseId);
      await ownerCall(sock, { kind: 'job', jobId: hop1JobId, token: capTokens[1] }, 'credentialRelease', {
        connectionId: connBId,
        providerId: connBProvider,
        leaseId: lease.leaseId
      });
    }

    sendText('Completed on fallback B');
  });

  try {
    const e2eConnA = makeE2eConnection({ provider: 'e2e-prov-a', baseUrl: mock.baseUrl, apiKey: 'key-a', models: ['e2e-model-a'] });
    const e2eConnB = makeE2eConnection({ provider: 'e2e-prov-b', baseUrl: mock.baseUrl, apiKey: 'key-b', models: ['e2e-model-b'] });
    connAId = e2eConnA.id;
    connAProvider = e2eConnA.provider;
    connBId = e2eConnB.id;
    connBProvider = e2eConnB.provider;

    const e2eRepo = makeE2eRepo('e2e-fb-repo', e2eConnA.id, 'e2e-model-a', [{ connectionId: e2eConnB.id, model: 'e2e-model-b' }]);
    const job = s.put('jobs', {
      repoId: e2eRepo.id,
      projectId: project.id,
      authorId: adminUser.id,
      kind: 'review',
      title: 'E2E fallback handoff',
      prompt: 'Initial e2e task',
      connectionId: e2eConnA.id,
      provider: e2eConnA.provider,
      model: 'e2e-model-a',
      thinkingLevel: 'off',
      status: 'queued'
    });
    hop1JobId = job.id;

    await withDockerShim(() => runJob(job));

    const finished = s.get('jobs', job.id)!;
    assert.equal(finished.status, 'completed', finished.error);
    assert.equal(finished.initialConnectionId, e2eConnA.id);
    assert.equal(finished.initialModel, 'e2e-model-a');
    assert.equal(finished.connectionId, e2eConnB.id);
    assert.equal(finished.model, 'e2e-model-b');
    assert.equal(finished.result, 'Completed on fallback B');
    assert.equal(finished.telemetry.fallbackHops, 1);
    assert.equal(finished.telemetry.provider, e2eConnB.provider);
    assert.equal(finished.telemetry.model, 'e2e-model-b');
    assert.ok(finished.telemetry.turnCount > 0 && finished.telemetry.durationMs > 0);
    assert.equal(finished.fallbackAttempts?.length, 1);
    assert.equal(finished.fallbackAttempts[0].code, 'rate_limit');
    assert.equal(finished.fallbackAttempts[0].phase, 'prompt');
    assert.ok(finished.sessionFile, 'sessionFile should be preserved');

    const bReq = requests.find((r) => r.model === 'e2e-model-b');
    assert.ok(bReq, 'expected request to fallback model');
    assert.equal(bReq.auth, 'Bearer key-b');
    assert.equal(bReq.hasPriorUser, true, 'reopened sessionFile should preserve prior user prompt');
    assert.equal(bReq.hasContinuation, true, 'continuation prompt should be appended');

    assert.equal(capTokens.length, 2, 'expected two connection-bound capability tokens');
    assert.notEqual(capTokens[0], capTokens[1]);
    assert.deepEqual(ipcChecks, {
      oldRejected: true,
      newPingOk: true,
      newOldConnRejected: true,
      newConnLeaseOk: true
    });

    const notices = s.eventsByType(job.id, 'notice').map((e) => String(e.data));
    assert.ok(notices.some((n) => n.includes('Fallback switch (1/10):')), 'expected fallback notice event');
  } finally {
    grantSpy.mockRestore();
    await mock.close();
  }
});

test('e2e: fallback between two connections sharing provider and model ID switches endpoint and handles empty-body 429', { timeout: 60000 }, async () => {
  const conn1Hits: string[] = [];
  const conn2Hits: Array<string | undefined> = [];

  const mock1 = await startOpenAISseMock(({ req, res }) => {
    conn1Hits.push(String(req.headers.authorization || ''));
    // Standard OpenAI SDK empty-body 429 ("429 status code (no body)")
    res.writeHead(429);
    res.end();
  });
  const mock2 = await startOpenAISseMock(({ req, sendText }) => {
    conn2Hits.push(req.headers.authorization);
    sendText('Completed on shared-model conn 2');
  });

  try {
    const sharedConn1 = makeE2eConnection({ provider: 'shared-prov', baseUrl: mock1.baseUrl, apiKey: 'key-shared-1', models: ['shared-model'] });
    const sharedConn2 = makeE2eConnection({ provider: 'shared-prov', baseUrl: mock2.baseUrl, apiKey: 'key-shared-2', models: ['shared-model'] });
    const e2eRepo = makeE2eRepo('e2e-shared-repo', sharedConn1.id, 'shared-model', [{ connectionId: sharedConn2.id, model: 'shared-model' }]);
    const job = s.put('jobs', {
      repoId: e2eRepo.id,
      projectId: project.id,
      authorId: adminUser.id,
      kind: 'review',
      title: 'E2E shared provider/model',
      prompt: 'Check shared model fallback',
      connectionId: sharedConn1.id,
      provider: sharedConn1.provider,
      model: 'shared-model',
      thinkingLevel: 'off',
      status: 'queued'
    });

    await withDockerShim(() => runJob(job));

    const finished = s.get('jobs', job.id)!;
    assert.equal(finished.status, 'completed', finished.error);
    assert.equal(finished.initialConnectionId, sharedConn1.id);
    assert.equal(finished.connectionId, sharedConn2.id);
    assert.equal(finished.provider, 'shared-prov');
    assert.equal(finished.model, 'shared-model');
    assert.equal(finished.result, 'Completed on shared-model conn 2');
    assert.ok(conn1Hits.length >= 1, 'conn 1 should receive initial request');
    assert.deepEqual(conn2Hits, ['Bearer key-shared-2'], 'session.setModel must switch to conn 2 even with same provider/model ID');
  } finally {
    await mock1.close();
    await mock2.close();
  }
});

test('e2e: adaptive decision-phase 429 switches model with resumePhase=decision and preserves prior result without duplicate events', { timeout: 60000 }, async () => {
  let fallbackSawPromptPhase = false;
  const mock = await startOpenAISseMock(({ res, body, sendText, sendToolCall }) => {
    const model = body?.model;
    const msgs: any[] = Array.isArray(body?.messages) ? body.messages : [];
    const lastRole = msgs.at(-1)?.role;
    const lastText = typeof msgs.at(-1)?.content === 'string' ? msgs.at(-1).content : JSON.stringify(msgs.at(-1)?.content ?? '');
    const isDecisionPrompt = lastText.includes('Call choose_next_stage now');

    if (model === 'dec-model-a') {
      if (isDecisionPrompt) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '429 Resource has been exhausted', code: 'RESOURCE_EXHAUSTED' } }));
        return;
      }
      sendText('Work completed in prompt phase');
      return;
    }

    if (model === 'dec-model-b') {
      if (lastRole === 'tool') {
        sendText('Decision recorded.');
        return;
      }
      if (!isDecisionPrompt) {
        fallbackSawPromptPhase = true;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'fallback must not rerun prompt phase' }));
        return;
      }
      sendToolCall('call_next_stage', 'choose_next_stage', { stage: 'test', reason: 'Ready to test' });
    }
  });

  try {
    const decConnA = makeE2eConnection({ provider: 'dec-prov-a', baseUrl: mock.baseUrl, apiKey: 'dec-key-a', models: ['dec-model-a'] });
    const decConnB = makeE2eConnection({ provider: 'dec-prov-b', baseUrl: mock.baseUrl, apiKey: 'dec-key-b', models: ['dec-model-b'] });
    const e2eRepo = makeE2eRepo('e2e-dec-repo', decConnA.id, 'dec-model-a', [{ connectionId: decConnB.id, model: 'dec-model-b' }]);
    const job = s.put('jobs', {
      repoId: e2eRepo.id,
      projectId: project.id,
      authorId: adminUser.id,
      kind: 'review',
      title: 'E2E decision fallback',
      prompt: 'Review decision phase',
      pipelineMode: 'adaptive',
      pipelineId: 'pipe-e2e-decision',
      pipelineStage: 'review',
      connectionId: decConnA.id,
      provider: decConnA.provider,
      model: 'dec-model-a',
      thinkingLevel: 'off',
      status: 'queued'
    });

    await withDockerShim(() => runJob(job));

    const finished = s.get('jobs', job.id)!;
    assert.equal(fallbackSawPromptPhase, false, 'decision-only fallback must skip prompt phase');
    assert.equal(finished.status, 'completed', finished.error);
    assert.equal(finished.connectionId, decConnB.id);
    assert.equal(finished.result, 'Work completed in prompt phase');
    assert.equal(finished.pipelineDecision?.stage, 'test');
    assert.equal(finished.resumePhase, null);
    assert.equal(finished.resumePrompt, null);
    assert.equal(finished.fallbackAttempts?.length, 1);
    assert.equal(finished.fallbackAttempts[0].phase, 'decision');
    assert.equal(finished.fallbackAttempts[0].code, 'resource_exhausted');

    const resultEvents = s.eventsByType(job.id, 'result');
    assert.equal(resultEvents.length, 1, 'must not emit duplicate result events');
    assert.equal(resultEvents[0].data, 'Work completed in prompt phase');
  } finally {
    await mock.close();
  }
});

test('e2e: authorization revocation racing with 429 fails closed without switching fallback', { timeout: 60000 }, async () => {
  const raceUser = s.put('users', { name: 'Race User', role: 'operator', projects: [project.id] });
  let fallbackHits = 0;

  const mock = await startOpenAISseMock(({ res, body, sendText }) => {
    if (body?.model === 'race-model-a') {
      s.put('users', { id: raceUser.id, disabled: true });
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', code: 'rate_limit_exceeded' } }));
      return;
    }
    fallbackHits++;
    sendText('Should never execute');
  });

  try {
    const raceConnA = makeE2eConnection({ provider: 'race-prov-a', baseUrl: mock.baseUrl, apiKey: 'race-key-a', models: ['race-model-a'] });
    const raceConnB = makeE2eConnection({ provider: 'race-prov-b', baseUrl: mock.baseUrl, apiKey: 'race-key-b', models: ['race-model-b'] });
    const e2eRepo = makeE2eRepo('e2e-race-repo', raceConnA.id, 'race-model-a', [{ connectionId: raceConnB.id, model: 'race-model-b' }]);
    const job = s.put('jobs', {
      repoId: e2eRepo.id,
      projectId: project.id,
      authorId: raceUser.id,
      kind: 'review',
      title: 'E2E revocation race',
      prompt: 'Race revocation with 429',
      connectionId: raceConnA.id,
      provider: raceConnA.provider,
      model: 'race-model-a',
      thinkingLevel: 'off',
      status: 'queued'
    });

    await withDockerShim(() => runJob(job));

    const finished = s.get('jobs', job.id)!;
    assert.equal(finished.status, 'failed');
    assert.equal(finished.connectionId, raceConnA.id);
    assert.equal(fallbackHits, 0, 'fallback must never be called after revocation');
    assert.equal(finished.fallbackAttempts, undefined);
    assert.match(String(finished.error || ''), /revoked|access/i, 'revocation error must win over 429');
  } finally {
    await mock.close();
  }
});

test('e2e: Auto workerRouting job hitting 429 never escapes to global or repo fallback models', { timeout: 60000 }, async () => {
  let fallbackHits = 0;

  const mock = await startOpenAISseMock(({ res, body, sendText }) => {
    if (body?.model === 'auto-model-a') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', code: 'rate_limit_exceeded' } }));
      return;
    }
    fallbackHits++;
    sendText('Should never escape pool');
  });

  try {
    const autoConnA = makeE2eConnection({ provider: 'auto-prov-a', baseUrl: mock.baseUrl, apiKey: 'auto-key-a', models: ['auto-model-a'] });
    const fbConnB = makeE2eConnection({ provider: 'auto-fb-b', baseUrl: mock.baseUrl, apiKey: 'auto-key-b', models: ['auto-model-b'] });
    await saveFallbackModelSettings({ entries: [{ connectionId: fbConnB.id, model: 'auto-model-b' }] }, adminUser);

    const e2eRepo = makeE2eRepo('e2e-auto-repo', autoConnA.id, 'auto-model-a', [{ connectionId: fbConnB.id, model: 'auto-model-b' }]);
    const job = s.put('jobs', {
      repoId: e2eRepo.id,
      projectId: project.id,
      authorId: adminUser.id,
      kind: 'review',
      title: 'E2E Auto routing isolation',
      prompt: 'Test Auto isolation on 429',
      status: 'queued',
      workerRouting: {
        role: 'review',
        choiceKey: 'job',
        plan: {
          version: 1,
          authorId: adminUser.id,
          repoId: e2eRepo.id,
          projectId: project.id,
          preset: 'balanced',
          allowedConnectionIds: [autoConnA.id],
          pins: {},
          choices: { job: { connectionId: autoConnA.id, model: 'auto-model-a', thinkingLevel: 'off' } }
        }
      }
    });

    await withDockerShim(() => runJob(job));

    const finished = s.get('jobs', job.id)!;
    assert.equal(finished.status, 'blocked', finished.error);
    assert.equal(finished.connectionId, autoConnA.id);
    assert.equal(fallbackHits, 0, 'Auto job must never call global/repo fallback models');
    assert.equal(finished.fallbackAttempts, undefined);
  } finally {
    await saveFallbackModelSettings({ entries: [] }, adminUser);
    await mock.close();
  }
});

test('e2e: fallback thinkingLevel=off overrides repo thinkingLevel=high on a reasoning model', { timeout: 60000 }, async () => {
  const mock = await startOpenAISseMock(({ res, body, sendText }) => {
    if (body?.model === 'think-model-a') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit exceeded', code: 'rate_limit_exceeded' } }));
      return;
    }
    sendText('Completed with thinking off');
  });

  try {
    const conn1 = makeE2eConnection({ provider: 'think-prov-a', baseUrl: mock.baseUrl, apiKey: 'think-key-a', models: ['think-model-a'], reasoning: true });
    const conn2 = makeE2eConnection({ provider: 'think-prov-b', baseUrl: mock.baseUrl, apiKey: 'think-key-b', models: ['think-model-b'], reasoning: true });
    const e2eRepo = makeE2eRepo(
      'e2e-think-off-repo',
      conn1.id,
      'think-model-a',
      [{ connectionId: conn2.id, model: 'think-model-b', thinkingLevel: 'off' }],
      { thinkingLevel: 'high' }
    );
    const job = s.put('jobs', {
      repoId: e2eRepo.id,
      projectId: project.id,
      authorId: adminUser.id,
      kind: 'review',
      title: 'E2E thinking off override',
      prompt: 'Verify explicit off thinking level',
      connectionId: conn1.id,
      provider: conn1.provider,
      model: 'think-model-a',
      thinkingLevel: 'high',
      status: 'queued'
    });

    await withDockerShim(() => runJob(job));

    const finished = s.get('jobs', job.id)!;
    assert.equal(finished.status, 'completed', finished.error);
    assert.equal(finished.connectionId, conn2.id);
    assert.equal(finished.model, 'think-model-b');
    assert.equal(finished.thinkingLevel, 'off');
    assert.equal(finished.fallbackAttempts?.length, 1);
    assert.equal(finished.fallbackAttempts[0].from.thinkingLevel, 'high');
    assert.equal(finished.fallbackAttempts[0].to.thinkingLevel, 'off');
    assert.ok(finished.sessionFile);

    const sessionLines = (await readFile(finished.sessionFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const thinkingChanges = sessionLines.filter((e) => e.type === 'thinking_level_change');
    assert.ok(thinkingChanges.length >= 1, 'expected thinking_level_change entry in session transcript');
    assert.equal(thinkingChanges.at(-1)?.thinkingLevel, 'off');
  } finally {
    await mock.close();
  }
});
