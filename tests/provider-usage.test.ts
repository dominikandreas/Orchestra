import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-usage-');
const { db, put, encrypt, event, get, decrypt } = await import('../src/server/store.js');
const { createProviderUsage } = await import('../src/server/provider-usage.js');
const { recordActivity } = await import('../src/server/provider-activity.js');
afterAll(() => cleanupTempRoot(root, db));
const projectId = put('projects', { name: 'Shared' }).id;
const other = put('projects', { name: 'Private' }).id;
const owner = put('users', { role: 'owner' });
const member = put('users', { role: 'viewer', projects: [projectId] });
function connection(provider: string, credential?: object, extra = {}) {
  return put('connections', { name: provider, provider, status: 'connected', ownerId: owner.id,
    shared: true, projects: [projectId], secret: credential && encrypt(credential), ...extra }).id;
}
const agy = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups:
  ['Gemini Models', 'Claude and GPT models'].map(name => ({ name, buckets: [
    { id: name + '-weekly', window: 'weekly', remaining_fraction: 0.9858, reset_time: '2027-01-08T16:06:13Z' },
    { id: name + '-5h', window: '5h', remaining_fraction: 0.9385 }
  ] })) } } });

test('Agy is admin-only, normalized and deduplicated including forced refresh, expires at 60s', async () => {
  const connectionId = connection('agy');
  let calls = 0, time = Date.now();
  const usage = createProviderUsage({ now: () => time, cli: async () => { calls++; return agy; } });
  assert.deepEqual(await usage(member, { connectionId }), []);
  assert.deepEqual(await usage(member, { projectId, connectionId }), []);
  assert.equal(calls, 0);
  const [[card]] = await Promise.all([usage(owner, { connectionId }), usage(owner, { connectionId, refresh: true })]);
  assert.equal(calls, 1);
  assert.deepEqual(card.buckets.map(b => b.label), ['Gemini · 5h', 'Gemini · Weekly', 'Claude and GPT · 5h', 'Claude and GPT · Weekly']);
  assert.deepEqual(card.buckets.map(b => b.usedPercent), [6, 1, 6, 1]);
  assert.equal(card.buckets[1].resetAt, '2027-01-08T16:06:13Z');
  time += 59999;
  await usage(owner, { connectionId });
  assert.equal(calls, 1);
  time++;
  await usage(owner, { connectionId });
  await usage(owner, { connectionId, refresh: true });
  assert.equal(calls, 3);
  const [bad] = await createProviderUsage({ cli: async () => '{"status":"FAIL","message":"private"}' })(owner, { connectionId });
  assert.equal(bad.status, 'error');
  assert.doesNotMatch(JSON.stringify(bad), /private/);
});

const access = `a.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct' } })).toString('base64url')}.b`;
const oauth = { type: 'oauth', access, refresh: 'secret-refresh', expires: Date.now() + 600000 };
test('Codex refresh persists, JWT account and WHAM windows, shared cache never leaks email or credentials', async () => {
  const connectionId = connection('openai-codex', { ...oauth, expires: 0 });
  let calls = 0;
  const usage = createProviderUsage({
    refreshOAuth: async (_, current) => ({ ...current, expires: oauth.expires, refresh: 'new-refresh' }),
    fetch: async (url, init) => {
      calls++;
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
      assert.deepEqual(init.headers, { Authorization: `Bearer ${access}`, 'ChatGPT-Account-Id': 'acct' });
      return Response.json({ plan_type: 'plus', email: 'owner@example.org', rate_limit: {
        primary_window: { used_percent: 21, reset_at: 1700000000 }, secondary_window: { used_percent: 70, reset_after_seconds: 300 }
      }, additional_rate_limits: [{ limit_name: 'Spark', rate_limit: { primary_window: { used_percent: 11 } } }],
      credits: { has_credits: true, unlimited: false, balance: '10' } });
    }
  });
  const [[shared], [own]] = await Promise.all([usage(member, { connectionId }), usage(owner, { connectionId })]);
  assert.equal(shared.accountLabel, undefined);
  assert.equal(own.accountLabel, 'owner@example.org');
  assert.equal(own.planType, 'plus');
  assert.deepEqual(own.buckets.map(b => b.label), ['5-hour', 'Weekly', 'Spark · 5-hour']);
  assert.equal(own.credits?.balance, '10');
  assert.equal(own.buckets[0].resetAt, new Date(1700000000000).toISOString());
  assert.equal(decrypt(get('connections', connectionId)!.secret).refresh, 'new-refresh');
  assert.equal((await usage(member, { projectId, connectionId }))[0].accountLabel, undefined);
  assert.equal(calls, 1);
  const [failed] = await createProviderUsage({ fetch: async () => { throw Error('Bearer ' + access + ' private'); } })(owner, { connectionId });
  assert.equal(failed.status, 'error');
  assert.ok(!JSON.stringify(failed).includes(access));
  assert.doesNotMatch(JSON.stringify(failed), /private|refresh/);
});

test('OpenAI API key and direct OAuth fallback include only recorded activity in the windows', async () => {
  const now = Date.now();
  const age = (hours: number) => new Date(now - hours * 3600000).toISOString();
  for (const key of [true, false]) {
    const connectionId = connection('openai', key ? { type: 'api_key', key: 'secret-api-key' } : oauth);
    const turn = put('workspaceTurns', { connectionId, created: age(1) });
    recordActivity('workspaceTurns', turn.id, connectionId, { input: 2, output: 3, cacheRead: 1 });
    const job = put('jobs', { connectionId, created: age(6) });
    event(job.id, 'usage', { usage: { totalTokens: 10 } });
    put('jobs', { connectionId, created: age(169) });
    let calls = 0;
    const [card] = await createProviderUsage({ now: () => now, fetch: async () => { calls++; return new Response('', { status: 403 }); } })(owner, { connectionId });
    assert.equal(calls, key ? 0 : 1);
    assert.equal(card.status, 'partial');
    assert.equal(card.source, 'orchestra_activity');
    assert.equal(card.externalUsageUrl, key ? 'https://platform.openai.com/usage' : 'https://chatgpt.com/settings/usage');
    assert.deepEqual(card.activity, { window5hTokens: 6, window5hTurns: 1, window7dTokens: 16, window7dTurns: 2 });
  }
});

test('usage endpoint scopes shared/owned, connected and unsupported providers', async () => {
  const { registerProviderRoutes } = await import('../src/server/routes/providers.js');
  const { createAppContext } = await import('../src/server/routes/context.js');
  const app = Fastify();
  registerProviderRoutes(app, { ...createAppContext(), user: () => member });
  const hidden = connection('openai', undefined, { projects: [other] });
  const privateId = connection('openai', undefined, { shared: false });
  const disconnected = connection('openai', undefined, { status: 'disconnected' });
  const unsupported = connection('other');
  const mine = connection('openai', { type: 'api_key' }, { shared: false, ownerId: member.id });
  const path = '/api/connections/usage';
  try {
    assert.equal((await app.inject(`${path}?projectId=${other}`)).statusCode, 403);
    for (const id of [hidden, privateId, disconnected]) {
      assert.deepEqual((await app.inject(`${path}?connectionId=${id}`)).json(), []);
    }
    assert.equal((await app.inject(`${path}?connectionId=${unsupported}`)).json()[0].status, 'unsupported');
    const res = await app.inject(`${path}?projectId=${projectId}&connectionId=${mine}&refresh=1`);
    assert.equal(res.json()[0].connectionId, mine);
    assert.equal(res.headers['cache-control'], 'private, no-store');
  } finally { await app.close(); }
});

test('list omits unsupported and unshared connections, and direct OAuth can return WHAM with activity', async () => {
  const user = put('users', { role: 'viewer', projects: [] });
  connection('anthropic', undefined, { ownerId: user.id });
  const id = connection('openai', oauth, { ownerId: user.id });
  const job = put('jobs', { connectionId: id });
  recordActivity('jobs', job.id, id, { totalTokens: 200 });
  recordActivity('jobs', job.id, id, { input: 20, output: 1 });
  event(job.id, 'usage', { usage: { totalTokens: 200 } });
  const usage = createProviderUsage({ fetch: async () => Response.json({
    rate_limit: { primary_window: { used_percent: 8 } }, email: 'account@example.org'
  }) });
  const list = await usage(user);
  assert.deepEqual(list.map(s => s.connectionId), [id]);
  assert.equal(list[0].source, 'codex_wham');
  assert.equal(list[0].activity?.window5hTokens, 221);
  assert.equal(list[0].accountLabel, 'account@example.org');
  put('connections', { id, status: 'disconnected' });
  assert.deepEqual(await usage(user), []);
});
