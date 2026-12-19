import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { WorkerFailureDetail } from '../src/server/fallback-error-classifier.js';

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
const { pickNextEligibleFallback, resolveFallbackThinkingLevel, forkJob } = await import('../src/server/jobs/execute.js');
const { resumeInterruptedJobs } = await import('../src/server/jobs/scheduler.js');
const { grantJobCapability, revokeJobCapability, verifyJobCapability } = await import('../src/server/owner-caps.js');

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
  assert.equal(matched.fallbackAttempts.length, 1);
  assert.equal(matched.initialModel, 'model-a1');
});
