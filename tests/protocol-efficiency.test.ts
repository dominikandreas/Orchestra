import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';

const root = await mkdtemp(join(tmpdir(), 'orchestra-protocol-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;
delete process.env.RELAY_TLS_CERT;
delete process.env.RELAY_TLS_KEY;

const store = await import('../src/server/store.js');
const git = await import('../src/server/git.js');
const metadata = await import('../src/server/project-metadata.js');
const { createApp } = await import('../src/server/app.js');
const { coalesceEvents, canCoalesceEventPair } = await import('../src/server/protocol.js');

const projectA = store.put('projects', { name: 'Protocol Project A' });
const projectB = store.put('projects', { name: 'Protocol Project B' });
const owner = store.put('users', { name: 'Owner', role: 'owner', projects: [] });
const inviteAdmin = store.redeemInvite(store.issueInvite(owner.id).token, 'Owner Device');
const operatorA = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectA.id]).token, 'Op A');
const outsiderB = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectB.id]).token, 'Op B');

let app: Awaited<ReturnType<typeof createApp>>;
let baseUrl = '';
let repoA: any;
let changeA: any;

const req = (method: string, url: string, token = inviteAdmin.token, headers: Record<string, string> = {}, payload?: unknown) =>
 app.inject({ method: method as any, url, headers: { authorization: `Bearer ${token}`, ...headers }, payload: payload as any });

async function readSseUntil(
 url: string,
 token: string,
 predicate: (events: { event: string; data: any; id?: string }[]) => boolean,
 timeoutMs = 4000,
 onEvent?: (ev: { event: string; data: any; id?: string }) => void,
 externalController?: AbortController
) {
 const controller = externalController || new AbortController();
 const timer = setTimeout(() => controller.abort(), timeoutMs);
 const collected: { event: string; data: any; id?: string }[] = [];
 try {
  const res = await fetch(baseUrl + url, {
   headers: { authorization: `Bearer ${token}` },
   signal: controller.signal
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (!predicate(collected)) {
   const { value, done } = await reader.read();
   if (done) break;
   buf += decoder.decode(value, { stream: true });
   let match: RegExpExecArray | null;
   while ((match = /\r?\n\r?\n/.exec(buf)) !== null) {
    const block = buf.slice(0, match.index);
    buf = buf.slice(match.index + match[0].length);
    if (!block.trim()) continue;
    let eventName = 'message';
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
     if (!line || line.startsWith(':')) continue;
     if (line.startsWith('event:')) eventName = line.slice(6).trim();
     else if (line.startsWith('id:')) id = line.slice(3).trim();
     else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length) {
     const ev = { event: eventName, data: JSON.parse(dataLines.join('\n')), id };
     collected.push(ev);
     onEvent?.(ev);
     if (predicate(collected)) {
      controller.abort();
      return collected;
     }
    }
   }
  }
  return collected;
 } catch (e: any) {
  if (predicate(collected)) return collected;
  throw e;
 } finally {
  clearTimeout(timer);
  controller.abort();
 }
}

function openSseUntil(
 url: string,
 token: string,
 predicate: (events: { event: string; data: any; id?: string }[]) => boolean,
 timeoutMs = 4000,
 readyEvent = 'ready'
) {
 const controller = new AbortController();
 let resolveReady!: () => void;
 let rejectReady!: (err: unknown) => void;
 const ready = new Promise<void>((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
 });
 let readySettled = false;
 const done = readSseUntil(
  url,
  token,
  predicate,
  timeoutMs,
  (ev) => {
   if (!readySettled && ev.event === readyEvent) {
    readySettled = true;
    resolveReady();
   }
  },
  controller
 ).then(
  (evs) => {
   if (!readySettled) {
    readySettled = true;
    rejectReady(new Error(`SSE stream closed before "${readyEvent}" event on ${url}`));
   }
   return evs;
  },
  (err) => {
   if (!readySettled) {
    readySettled = true;
    rejectReady(err);
   }
   throw err;
  }
 );
 done.catch(() => {});
 return { ready, done, abort: () => controller.abort() };
}

before(async () => {
 app = await createApp();
 await app.listen({ host: '127.0.0.1', port: 0 });
 const addr = app.server.address() as any;
 baseUrl = `http://127.0.0.1:${addr.port}`;

 const seedRepo = join(root, 'seed-repo-a');
 await mkdir(seedRepo, { recursive: true });
 await git.command('git', ['init', '-b', 'main', seedRepo]);
 await git.git(seedRepo, 'config', 'user.name', 'Test');
 await git.git(seedRepo, 'config', 'user.email', 'test@example.com');
 await writeFile(join(seedRepo, 'README.md'), 'hello\n');
 await git.git(seedRepo, 'add', '.');
 await git.git(seedRepo, 'commit', '-m', 'init');
 repoA = await git.importRepository(seedRepo, 'repo-a', projectA.id, 'main');

 const wt = await git.createWorktree(repoA, 'feature-a', 'main');
 await writeFile(join(wt, 'app.ts'), 'export const value = 1;\n');
 await mkdir(join(wt, 'dist'), { recursive: true });
 await writeFile(join(wt, 'dist', 'bundle.js'), 'console.log("generated");\n');
 await git.git(wt, 'add', '.');
 await git.git(wt, 'commit', '-m', 'feature commit');
 changeA = await git.createChange(repoA, 'relay/feature-a', 'main', 'Feature A', operatorA.user.id);
});

after(async () => {
 await app?.close();
 await rm(root, { recursive: true, force: true });
});

test('/api/state?view=summary omits heavy blobs, deduplicates previews/providers, and returns 304 on matching ETag', async () => {
 const bigText = 'x'.repeat(25000);
 const bigImg = 'aGVsbG8=';
 const job = store.put('jobs', {
  repoId: repoA.id,
  projectId: projectA.id,
  authorId: owner.id,
  kind: 'implement',
  title: 'Heavy Job',
  prompt: `Inspect module\n\n--- Attachment: huge.txt ---\n${bigText}`,
  context: { projectKnowledge: bigText, diff: bigText },
  resumePrompt: bigText,
  result: bigText,
  sessionFile: '/tmp/fake-session.jsonl',
  images: [{ type: 'image', data: bigImg, mimeType: 'image/png', url: `data:image/png;base64,${bigImg}` }],
  attachments: [{ name: 'huge.txt', size: bigText.length, type: 'text/plain', data: bigText }],
  status: 'completed'
 });
 const res = store.put('resources', {
  projectId: projectA.id,
  name: 'big-skill',
  kind: 'skill',
  content: 'S'.repeat(5000),
  active: true,
  version: 1
 });
 const mcp = store.put('mcpServers', {
  projectId: projectA.id,
  name: 'SchemaHeavy',
  type: 'sse',
  url: 'https://example.invalid/sse',
  enabled: true,
  tools: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object', properties: { blob: { description: bigText } } } }]
 });
 store.put('deployments', { projectId: projectA.id, repoId: repoA.id, status: 'running', branch: 'main' });
 const action = store.put('adminActions', {
  authorId: owner.id,
  reason: 'Pending host check',
  action: { kind: 'host', command: 'echo ok' },
  status: 'awaiting_approval',
  log: bigText
 });

 const fullRes = await req('GET', '/api/state');
 assert.equal(fullRes.statusCode, 200);
 const full = fullRes.json();
 assert.ok(Array.isArray(full.providers) && full.providers.length > 0);
 assert.equal(full.jobs.find((j: any) => j.id === job.id).context.projectKnowledge, bigText);

 const sumRes = await req('GET', '/api/state?view=summary');
 assert.equal(sumRes.statusCode, 200);
 const etag = sumRes.headers.etag as string;
 assert.ok(etag);
 const sum = sumRes.json();
 assert.equal(sum.providers, undefined);
 assert.deepEqual(sum.previews, []);
 assert.ok(sum.deployments.length >= 1);
 assert.equal(sum.adminPendingCount, 1);

 const sumJob = sum.jobs.find((j: any) => j.id === job.id);
 assert.equal(sumJob.title, 'Heavy Job');
 assert.equal(sumJob.prompt, 'Inspect module');
 assert.equal(sumJob.context, undefined);
 assert.equal(sumJob.resumePrompt, undefined);
 assert.equal(sumJob.images, undefined);
 assert.equal(sumJob.attachments, undefined);
 assert.equal(sumJob.result, undefined);
 assert.equal(sumJob.sessionFile, undefined);

 const sumSkill = sum.resources.find((r: any) => r.id === res.id);
 assert.equal(sumSkill.content.length, 300);
 assert.equal(sumSkill.contentLength, 5000);
 assert.equal(sumSkill.contentTruncated, true);

 const sumMcp = sum.mcpServers.find((m: any) => m.id === mcp.id);
 assert.equal(sumMcp.tools[0].name, 'search');
 assert.equal(sumMcp.tools[0].inputSchema, undefined);

 // Conditional 304 when unchanged
 const notMod = await req('GET', '/api/state?view=summary', inviteAdmin.token, { 'if-none-match': etag });
 assert.equal(notMod.statusCode, 304);
 assert.equal(notMod.body, '');

 // Invalidated after mutation
 store.put('adminActions', { id: action.id, status: 'approved' });
 const refreshed = await req('GET', '/api/state?view=summary', inviteAdmin.token, { 'if-none-match': etag });
 assert.equal(refreshed.statusCode, 200);
 assert.equal(refreshed.json().adminPendingCount, 0);

 // Gzip compression when requested
 const gzRes = await req('GET', '/api/state', inviteAdmin.token, { 'accept-encoding': 'gzip' });
 assert.equal(gzRes.statusCode, 200);
 assert.equal(gzRes.headers['content-encoding'], 'gzip');
 const parsedGz = JSON.parse(gunzipSync(gzRes.rawPayload).toString('utf8'));
 assert.equal(parsedGz.projects.length, full.projects.length);

 // Cleanup test-specific heavy records
 store.del('jobs', job.id);
 store.del('resources', res.id);
 store.del('mcpServers', mcp.id);
 store.del('adminActions', action.id);
});

test('GET /api/stream delivers scoped invalidation batches only to authorized users', async () => {
 const adminSse = openSseUntil(
  '/api/stream',
  inviteAdmin.token,
  (evs) => evs.some((e) => e.event === 'invalidate' && e.data.kinds.includes('jobs'))
 );
 const outsiderSse = openSseUntil(
  '/api/stream',
  outsiderB.token,
  (evs) => evs.some((e) => e.event === 'invalidate' && e.data.kinds.includes('projects'))
 );

 let jA: any;
 let aAct: any;
 try {
  // Wait deterministically until both SSE connections emit ready (onChange subscribed)
  await Promise.all([adminSse.ready, outsiderSse.ready]);
  jA = store.put('jobs', { repoId: repoA.id, projectId: projectA.id, authorId: operatorA.user.id, kind: 'implement', title: 'Scoped Job', status: 'queued' });
  aAct = store.put('adminActions', { authorId: owner.id, reason: 'Admin only', status: 'awaiting_approval', action: { kind: 'host', command: 'true' } });
  // Wait for the scoped batch to flush to admin before emitting project B update to terminate outsider
  const adminEvs = await adminSse.done;
  const pB2 = store.put('projects', { id: projectB.id, name: 'Protocol Project B Updated' });
  const outsiderEvs = await outsiderSse.done;

  assert.ok(adminEvs.some((e) => e.event === 'ready'));
  assert.ok(outsiderEvs.some((e) => e.event === 'ready'));
  assert.ok(adminEvs.some((e) => e.event === 'invalidate' && e.data.ids.includes(jA.id)));
  assert.ok(!outsiderEvs.some((e) => e.event === 'invalidate' && (e.data.ids.includes(jA.id) || e.data.ids.includes(aAct.id))));
  assert.ok(outsiderEvs.some((e) => e.event === 'invalidate' && e.data.ids.includes(pB2.id)));
 } finally {
  adminSse.abort();
  outsiderSse.abort();
  if (jA) store.del('jobs', jA.id);
  if (aAct) store.del('adminActions', aAct.id);
 }
});

test('job detail summary, coalescing >500 events, lazy check logs, structured job diff, and SSE events', async () => {
 const attBlob = 'FILE_CONTENT_'.repeat(500);
 const imgData = 'iVBORw0KGgo=';
 const wtPath = await git.createWorktree(repoA, 'job-wt', 'main');
 await writeFile(join(wtPath, 'src.txt'), 'line 1\nline 2\n');
 await writeFile(join(wtPath, 'untracked.txt'), 'new untracked file\n');
 await mkdir(join(wtPath, 'dist'), { recursive: true });
 await writeFile(join(wtPath, 'dist', 'out.min.js'), 'minified()\n');

 const job = store.put('jobs', {
  repoId: repoA.id,
  projectId: projectA.id,
  authorId: operatorA.user.id,
  kind: 'implement',
  title: 'Coalesced Job',
  prompt: `Build feature\n\n--- Attachment: spec.txt ---\n${attBlob}`,
  context: { huge: attBlob },
  path: wtPath,
  baseSha: await git.revision(repoA, 'main'),
  status: 'running'
 });
 store.event(job.id, 'user', {
  text: 'hello',
  images: [{ type: 'image', data: imgData, mimeType: 'image/png', url: `data:image/png;base64,${imgData}` }],
  attachments: [{ name: 'spec.txt', size: attBlob.length, data: attBlob }]
 });
 for (let i = 0; i < 300; i++) store.event(job.id, 'thinking', `t${i} `);
 store.event(job.id, 'tool', { toolCallId: 'tc1', name: 'bash', args: { command: 'ls' } });
 store.event(job.id, 'tool_update', { toolCallId: 'tc1', partialResult: 'step 1' });
 store.event(job.id, 'tool_update', { toolCallId: 'tc1', partialResult: 'step 2' });
 store.event(job.id, 'tool_result', { toolCallId: 'tc1', name: 'bash', result: 'ok', isError: false });
 for (let i = 0; i < 300; i++) store.event(job.id, 'text', `chunk${i} `);
 store.event(job.id, 'usage', { total: 100 });
 store.event(job.id, 'final_text', Array.from({ length: 300 }, (_, i) => `chunk${i} `).join(''));
 store.event(job.id, 'result', Array.from({ length: 300 }, (_, i) => `chunk${i} `).join(''));

 const checkLogBody = 'PASS log '.repeat(500);
 const check = store.put('checks', {
  jobId: job.id,
  changeId: changeA.id,
  sourceSha: changeA.sourceSha,
  targetSha: changeA.targetSha,
  status: 'passed',
  log: checkLogBody
 });

 // Default route keeps compatibility (returns events up to 500 and full check logs)
 const defRes = await req('GET', `/api/jobs/${job.id}`, operatorA.token);
 assert.equal(defRes.statusCode, 200);
 assert.equal(defRes.json().events.length, 500);
 assert.equal(defRes.json().checks[0].log, checkLogBody);

 // Summary + coalesce compacts >600 raw events cleanly without losing chunks or maxSeq
 const sumRes = await req('GET', `/api/jobs/${job.id}?view=summary&coalesce=1`, operatorA.token);
 assert.equal(sumRes.statusCode, 200);
 const sum = sumRes.json();
 assert.equal(sum.context, undefined);
 assert.equal(sum.prompt, 'Build feature');
 assert.equal(sum.checks[0].log, undefined);
 assert.equal(sum.checks[0].hasLog, true);
 assert.equal(sum.checks[0].logLength, checkLogBody.length);
 assert.ok(sum.maxSeq > 600);
 assert.equal(sum.events.filter((e: any) => e.type === 'tool_update').length, 0);
 assert.equal(sum.events.filter((e: any) => e.type === 'usage').length, 0);
 assert.equal(sum.events.filter((e: any) => e.type === 'result').length, 0);
 assert.equal(sum.events.filter((e: any) => e.type === 'thinking')[0].data.startsWith('t0 t1'), true);
 assert.ok(sum.events.filter((e: any) => e.type === 'text')[0].data.includes('chunk299 '));
 assert.equal(sum.events[0].data.images[0].url, undefined);
 assert.equal(sum.events[0].data.attachments[0].data, undefined);

 // includeEvents=false metadata-only fetch
 const metaRes = await req('GET', `/api/jobs/${job.id}?view=summary&includeEvents=false`, operatorA.token);
 assert.equal(metaRes.statusCode, 200);
 assert.equal(metaRes.json().events, undefined);
 assert.equal(metaRes.json().maxSeq, sum.maxSeq);

 // Lazy check log authorization & 304 ETag
 assert.equal((await req('GET', `/api/checks/${check.id}/log`, outsiderB.token)).statusCode, 403);
 const ckRes = await req('GET', `/api/checks/${check.id}/log`, operatorA.token);
 assert.equal(ckRes.statusCode, 200);
 assert.equal(ckRes.json().log, checkLogBody);
 assert.equal((await req('GET', `/api/checks/${check.id}/log`, operatorA.token, { 'if-none-match': ckRes.headers.etag as string })).statusCode, 304);

 // Structured job diff hides generated files by default and loads individual files lazily
 const filesRes = await req('GET', `/api/jobs/${job.id}/files`, operatorA.token);
 assert.equal(filesRes.statusCode, 200);
 const filesData = filesRes.json();
 assert.equal(filesData.counts.hidden, 1);
 assert.ok(filesData.files.some((f: any) => f.path === 'untracked.txt' && f.status === '?'));
 const singleUntracked = await req('GET', `/api/jobs/${job.id}/file?path=untracked.txt`, operatorA.token);
 assert.equal(singleUntracked.statusCode, 200);
 assert.ok(singleUntracked.json().patch.includes('+new untracked file'));

 // SSE job events pushes new delta and job_update when status changes
 const jobSse = openSseUntil(
  `/api/jobs/${job.id}/events?view=summary&after=${sum.maxSeq}`,
  operatorA.token,
  (evs) => evs.some((e) => e.event === 'message' && e.data.type === 'text') && evs.some((e) => e.event === 'job_update')
 );
 let jobSseEvents: { event: string; data: any; id?: string }[];
 try {
  await jobSse.ready;
  store.event(job.id, 'text', 'live-sse-token');
  store.put('jobs', { id: job.id, status: 'completed' });
  jobSseEvents = await jobSse.done;
 } finally {
  jobSse.abort();
 }
 assert.ok(jobSseEvents.some((e) => e.event === 'ready'));
 assert.ok(jobSseEvents.some((e) => e.data?.data === 'live-sse-token'));
 assert.ok(jobSseEvents.some((e) => e.event === 'job_update'));

 store.del('jobs', job.id);
 store.del('checks', check.id);
});

test('knowledge lazy loading, change summary, admin summary/thread SSE, and project conversation SSE', async () => {
 // 1. Knowledge lazy loading
 const initialKnowledge = await metadata.ensureProjectKnowledge(projectA);
 await metadata.saveProjectKnowledge(projectA, 'notes/arch.md', 'Architecture body', operatorA.user, initialKnowledge.revision);
 const listRes = await req('GET', `/api/projects/${projectA.id}/knowledge?includeContent=false`, operatorA.token);
 assert.equal(listRes.statusCode, 200);
 const listData = listRes.json();
 assert.ok(listData.files.some((f: any) => f.path === 'notes/arch.md' && f.content === undefined && f.size === 'Architecture body'.length));
 assert.equal((await req('GET', `/api/projects/${projectA.id}/knowledge?includeContent=false`, operatorA.token, { 'if-none-match': listRes.headers.etag as string })).statusCode, 304);

 const fileRes = await req('GET', `/api/projects/${projectA.id}/knowledge?path=${encodeURIComponent('notes/arch.md')}`, operatorA.token);
 assert.equal(fileRes.statusCode, 200);
 assert.equal(fileRes.json().content, 'Architecture body');

 // 2. Change summary + evidence/check lazy load
 const bigArtifact = 'A'.repeat(3000);
 const pipe = store.put('changePipelines', {
  id: changeA.id,
  projectId: projectA.id,
  changeId: changeA.id,
  repoId: repoA.id,
  status: 'paused',
  stage: 'implement',
  runId: 'run-1',
  repairCycles: 0,
  maxRepairCycles: 3,
  evidence: [{
   runId: 'run-1',
   stage: 'implement',
   cycle: 0,
   jobId: 'job-ev-1',
   status: 'completed',
   result: bigArtifact,
   checks: [{ id: 'ck-ev-1', status: 'passed', log: bigArtifact }]
  }]
 });
 const chRes = await req('GET', `/api/changes/${changeA.id}?view=summary&includeDiff=false`);
 assert.equal(chRes.statusCode, 200);
 const chData = chRes.json();
 assert.equal(chData.diff, undefined);
 assert.equal(chData.pipeline.evidence[0].resultTruncated, true);
 assert.equal(chData.pipeline.evidence[0].checks[0].log, undefined);
 assert.equal(chData.pipeline.evidence[0].checks[0].hasLog, true);
 const evFull = await req('GET', `/api/changes/${changeA.id}/pipeline/evidence/job-ev-1`);
 assert.equal(evFull.statusCode, 200);
 assert.equal(evFull.json().result, bigArtifact);
 assert.equal((await req('GET', `/api/changes/${changeA.id}?view=summary&includeDiff=false`, inviteAdmin.token, { 'if-none-match': chRes.headers.etag as string })).statusCode, 304);

 // 3. Admin state/plugins summary + resource lazy fetch + global workspace session ETag & SSE
 const plugin = store.put('adminPlugins', { name: 'ext-1', kind: 'extension', status: 'enabled', content: 'export default () => {};' + ' '.repeat(2000) });
 const skill = store.put('resources', { name: 'admin-skill', kind: 'skill', content: 'Rule '.repeat(200), active: true, version: 1 });
 const stateRes = await req('GET', '/api/state?view=summary');
 assert.equal(stateRes.statusCode, 200);
 const stateSnap = stateRes.json();
 assert.equal(stateSnap.admin.threads, undefined);
 assert.equal(stateSnap.admin.runs, undefined);
 assert.equal(stateSnap.admin.plugins.find((p: any) => p.id === plugin.id).content, undefined);
 const pluginsRes = await req('GET', '/api/workspace/plugins');
 assert.equal(pluginsRes.statusCode, 200);
 assert.equal(pluginsRes.json().plugins.find((p: any) => p.id === plugin.id).content, undefined);
 assert.equal(stateSnap.resources.find((r: any) => r.id === skill.id).contentTruncated, true);
 const fullSkillRes = await req('GET', `/api/resources/${skill.id}`);
 assert.equal(fullSkillRes.statusCode, 200);
 assert.equal(fullSkillRes.json().content, skill.content);

 const wsSess = store.put('workspaceSessions', { projectId: store.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, title: 'Proto Global Session', permissionMode: 'manual' });
 const wsTurn = store.put('workspaceTurns', { sessionId: wsSess.id, projectId: store.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, status: 'running' });
 store.event(wsSess.id, 'thinking', { turnId: wsTurn.id, text: 'part1 ' });
 store.event(wsSess.id, 'thinking', { turnId: wsTurn.id, text: 'part2' });
 const tRes = await req('GET', `/api/workspace/sessions/${wsSess.id}?after=0`);
 assert.equal(tRes.statusCode, 200);
 assert.equal(tRes.json().events.length, 2);
 assert.equal((await req('GET', `/api/workspace/sessions/${wsSess.id}?after=0`, inviteAdmin.token, { 'if-none-match': tRes.headers.etag as string })).statusCode, 304);

 const wsSseStream = openSseUntil(
  `/api/workspace/sessions/${wsSess.id}/stream?after=${tRes.json().next}`,
  inviteAdmin.token,
  (evs) => evs.some((e) => e.event === 'event' && e.data?.data?.text === 'streamed-delta') && evs.some((e) => e.event === 'session_update')
 );
 let wsSse: { event: string; data: any; id?: string }[];
 try {
  await wsSseStream.ready;
  store.event(wsSess.id, 'text', { turnId: wsTurn.id, text: 'streamed-delta' });
  store.put('workspaceTurns', { id: wsTurn.id, sessionId: wsSess.id, projectId: store.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, status: 'completed' });
  wsSse = await wsSseStream.done;
 } finally {
  wsSseStream.abort();
 }
 assert.ok(wsSse.some((e) => e.event === 'event' && e.data?.data?.turnId === wsTurn.id));
 assert.ok(wsSse.some((e) => e.event === 'session_update'));

 // 4. Project conversation summary + ETag + SSE
 const convInit = await req('GET', `/api/projects/${projectA.id}/conversation?view=summary`, operatorA.token);
 assert.equal(convInit.statusCode, 200);
 const convThread = convInit.json().thread;
 assert.equal((await req('GET', `/api/projects/${projectA.id}/conversation?view=summary`, operatorA.token, { 'if-none-match': convInit.headers.etag as string })).statusCode, 304);

 const convSseStream = openSseUntil(
  `/api/projects/${projectA.id}/conversation/events`,
  operatorA.token,
  (evs) => evs.some((e) => e.event === 'run_event' && (e.data.data === 'coord-delta' || e.data.data?.text === 'coord-delta')) && evs.some((e) => e.event === 'conversation_update')
 );
 let convSse: { event: string; data: any; id?: string }[];
 try {
  await convSseStream.ready;
  const pRun = store.put('workspaceTurns', { sessionId: convThread.id, projectId: projectA.id, status: 'running' });
  store.event(convThread.id, 'text', { turnId: pRun.id, text: 'coord-delta' });
  store.event(convThread.id, 'result', { turnId: pRun.id, text: 'coord-delta' });
  store.put('workspaceTurns', { id: pRun.id, sessionId: convThread.id, projectId: projectA.id, status: 'completed' });
  convSse = await convSseStream.done;
 } finally {
  convSseStream.abort();
 }
 assert.ok(convSse.some((e) => e.event === 'run_event' && (e.data.data === 'coord-delta' || e.data.data?.text === 'coord-delta')));
 assert.ok(convSse.some((e) => e.event === 'conversation_update'));

 store.del('changePipelines', pipe.id);
 store.del('adminPlugins', plugin.id);
 store.del('resources', skill.id);
 store.del('workspaceSessions', wsSess.id);
 store.del('workspaceTurns', wsTurn.id);

 // 5. External deployment summary + lazy version content & operation log + /api/self summary
 const ext = store.put('externalDeployments', {
  projectId: projectA.id,
  repoId: repoA.id,
  name: 'Prod Host',
  status: 'linked',
  policy: 'manual'
 });
 const ver = store.put('externalConnections', {
  deploymentId: ext.id,
  projectId: projectA.id,
  repoId: repoA.id,
  contractVersion: 1,
  version: 1,
  content: 'export async function inspect() { return { ok: true }; }\n' + ' '.repeat(1500),
  notes: 'Initial script',
  checkoutPaths: [],
  digest: 'a'.repeat(64)
 });
 store.put('externalDeployments', { id: ext.id, connectionId: ver.id, approvedDigest: ver.digest });
 const op = store.put('externalOperations', {
  deploymentId: ext.id,
  projectId: projectA.id,
  operation: 'status',
  status: 'completed',
  digest: ver.digest,
  log: 'EXT_LOG_LINE\n'.repeat(200)
 });
 const extSumRes = await req('GET', `/api/external-deployments/${ext.id}?view=summary`);
 assert.equal(extSumRes.statusCode, 200);
 const extSum = extSumRes.json();
 assert.equal(extSum.versions[0].content, undefined);
 assert.equal(extSum.versions[0].hasContent, true);
 assert.equal(extSum.operations[0].log, undefined);
 assert.equal(extSum.operations[0].hasLog, true);
 assert.equal((await req('GET', `/api/external-deployments/${ext.id}?view=summary`, inviteAdmin.token, { 'if-none-match': extSumRes.headers.etag as string })).statusCode, 304);
 const verRes = await req('GET', `/api/external-deployments/${ext.id}/versions/${ver.id}`);
 assert.equal(verRes.statusCode, 200);
 assert.ok(verRes.json().content.includes('inspect'));
 const opLogRes = await req('GET', `/api/external-operations/${op.id}/log`);
 assert.equal(opLogRes.statusCode, 200);
 assert.ok(opLogRes.json().log.includes('EXT_LOG_LINE'));

 const release = store.put('releases', { sha: '0'.repeat(40), status: 'ready', log: 'BUILD_OK\n'.repeat(200) });
 const selfSumRes = await req('GET', '/api/self?view=summary');
 assert.equal(selfSumRes.statusCode, 200);
 const selfRel = selfSumRes.json().deployments.find((d: any) => d.id === release.id);
 assert.equal(selfRel.log, undefined);
 assert.equal(selfRel.hasLog, true);
 assert.equal((await req('GET', '/api/self?view=summary', inviteAdmin.token, { 'if-none-match': selfSumRes.headers.etag as string })).statusCode, 304);
 const selfLogRes = await req('GET', `/api/self/releases/${release.id}/log`);
 assert.equal(selfLogRes.statusCode, 200);
 assert.ok(selfLogRes.json().log.includes('BUILD_OK'));

 store.del('externalOperations', op.id);
 store.del('externalConnections', ver.id);
 store.del('externalDeployments', ext.id);
 store.del('releases', release.id);
});

test('coalesceEvents merges consecutive deltas and eliminates superseded tool updates cleanly', () => {
 const rows = [
  { seq: 1, job: 'j', type: 'session', data: { file: 'x' }, created: 't1' },
  { seq: 2, job: 'j', type: 'thinking', data: 'a', created: 't2' },
  { seq: 3, job: 'j', type: 'thinking', data: 'b', created: 't3' },
  { seq: 4, job: 'j', type: 'tool', data: { toolCallId: 't1', name: 'bash' }, created: 't4' },
  { seq: 5, job: 'j', type: 'tool_update', data: { toolCallId: 't1', partialResult: 'u1' }, created: 't5' },
  { seq: 6, job: 'j', type: 'tool_update', data: { toolCallId: 't1', partialResult: 'u2' }, created: 't6' },
  { seq: 7, job: 'j', type: 'tool_result', data: { toolCallId: 't1', result: 'done' }, created: 't7' },
  { seq: 8, job: 'j', type: 'tool', data: { toolCallId: 't2', name: 'bash' }, created: 't8' },
  { seq: 9, job: 'j', type: 'tool_update', data: { toolCallId: 't2', partialResult: 'old' }, created: 't9' },
  { seq: 10, job: 'j', type: 'tool_update', data: { toolCallId: 't2', partialResult: 'latest' }, created: 't10' },
  { seq: 11, job: 'j', type: 'text', data: 'hi ', created: 't11' },
  { seq: 12, job: 'j', type: 'text', data: 'world', created: 't12' },
  { seq: 13, job: 'j', type: 'result', data: 'hi world', created: 't13' },
  { seq: 14, job: 'j', type: 'final_text', data: 'hi world', created: 't14' }
 ];
 const res = coalesceEvents(rows, { stripNoise: true, dropFinalDuplicates: true });
 assert.equal(res.maxSeq, 14);
 assert.deepEqual(
  res.events.map((e) => [e.type, e.seq, typeof e.data === 'string' ? e.data : e.data.partialResult ?? e.data.toolCallId]),
  [
   ['thinking', 3, 'ab'],
   ['tool', 4, 't1'],
   ['tool_result', 7, 't1'],
   ['tool', 8, 't2'],
   ['tool_update', 10, 'latest'],
   ['text', 12, 'hi world']
  ]
 );
});

test('isChangeVisibleToUser enforces expanded admin-only kinds, reviews/checks project scope, and connection deletion isolation', async () => {
 const { isChangeVisibleToUser, makeEtag } = await import('../src/server/protocol.js');

 // 1. Expanded ADMIN_ONLY_KINDS
 for (const kind of ['users', 'devices', 'invites', 'audit', 'system', 'sourceSyncs', 'selfDeploymentRuns', 'previewGrants', 'adminActions', 'adminPlugins', 'releases', 'selfAutomation']) {
  assert.equal(isChangeVisibleToUser({ kind, id: 'rec-1' }, operatorA.user.id), undefined, `non-admin must not see ${kind}`);
  assert.ok(isChangeVisibleToUser({ kind, id: 'rec-1' }, owner.id), `admin should see ${kind}`);
 }

 // 2. Reviews and checks resolve projectId via linked change/job and fail closed when unresolvable
 const rev = store.put('reviews', { changeId: changeA.id, verdict: 'commented', body: 'looks good', authorId: operatorA.user.id });
 const chk = store.put('checks', { changeId: changeA.id, status: 'passed' });
 assert.ok(isChangeVisibleToUser({ kind: 'reviews', id: rev.id }, operatorA.user.id));
 assert.equal(isChangeVisibleToUser({ kind: 'reviews', id: rev.id }, outsiderB.user.id), undefined);
 assert.ok(isChangeVisibleToUser({ kind: 'checks', id: chk.id }, operatorA.user.id));
 assert.equal(isChangeVisibleToUser({ kind: 'checks', id: chk.id }, outsiderB.user.id), undefined);
 assert.equal(isChangeVisibleToUser({ kind: 'reviews', id: 'orphan-rev' }, operatorA.user.id), undefined);
 assert.equal(isChangeVisibleToUser({ kind: 'checks', id: 'orphan-chk' }, outsiderB.user.id), undefined);

 const jobA = store.put('jobs', { repoId: repoA.id, projectId: projectA.id, authorId: operatorA.user.id, kind: 'test', title: 'JobCheck', status: 'queued' });
 const chkByJob = store.put('checks', { jobId: jobA.id, status: 'passed' });
 assert.ok(isChangeVisibleToUser({ kind: 'checks', id: chkByJob.id }, operatorA.user.id));
 assert.equal(isChangeVisibleToUser({ kind: 'checks', id: chkByJob.id }, outsiderB.user.id), undefined);
 store.del('reviews', rev.id);
 store.del('checks', chk.id);
 store.del('checks', chkByJob.id);
 store.del('jobs', jobA.id);

 // 3. Connections deletion does not leak private connections or out-of-scope shared connections
 const captured: any[] = [];
 const onChange = (ev: any) => captured.push(ev);
 store.eventBus.on('change', onChange);
 try {
  const privConn = store.put('connections', { name: 'OwnerPrivate', ownerId: owner.id, provider: 'openai', shared: false, projects: [] });
  store.del('connections', privConn.id);
  const delPrivEv = captured.find((e) => e.kind === 'connections' && e.id === privConn.id && store.get('connections', privConn.id) === undefined);
  assert.ok(delPrivEv);
  assert.ok(isChangeVisibleToUser(delPrivEv, owner.id));
  assert.equal(isChangeVisibleToUser(delPrivEv, operatorA.user.id), undefined);
  assert.equal(isChangeVisibleToUser(delPrivEv, outsiderB.user.id), undefined);
  assert.equal(isChangeVisibleToUser({ kind: 'connections', id: 'missing-conn' }, operatorA.user.id), undefined);

  const sharedConn = store.put('connections', { name: 'ProjAShared', ownerId: owner.id, provider: 'openai', shared: true, projects: [projectA.id] });
  store.del('connections', sharedConn.id);
  const delSharedEv = captured.find((e) => e.kind === 'connections' && e.id === sharedConn.id);
  assert.ok(isChangeVisibleToUser(delSharedEv, operatorA.user.id));
  assert.equal(isChangeVisibleToUser(delSharedEv, outsiderB.user.id), undefined);
 } finally {
  store.eventBus.off('change', onChange);
 }

 // 4. Live /api/stream blocks cross-project reviews/checks, private connection deletes, and admin-only kinds
 const outsiderStream = openSseUntil(
  '/api/stream',
  outsiderB.token,
  (evs) => evs.some((e) => e.event === 'invalidate' && e.data.kinds.includes('projects'))
 );
 try {
  await outsiderStream.ready;
  const rLeak = store.put('reviews', { changeId: changeA.id, verdict: 'commented', body: 'secret review', authorId: operatorA.user.id });
  const cLeak = store.put('connections', { name: 'PrivateStream', ownerId: owner.id, provider: 'openai', shared: false, projects: [] });
  store.del('connections', cLeak.id);
  store.put('audit', { actor: owner.id, action: 'test.audit', target: 'x' });
  const sentinel = store.put('projects', { id: projectB.id, name: 'Protocol Project B Sentinel' });
  const evs = await outsiderStream.done;
  assert.ok(evs.some((e) => e.event === 'invalidate' && e.data.ids.includes(sentinel.id)));
  assert.ok(!evs.some((e) => e.event === 'invalidate' && (e.data.ids.includes(rLeak.id) || e.data.ids.includes(cLeak.id) || e.data.kinds.includes('audit') || e.data.kinds.includes('reviews') || e.data.kinds.includes('connections'))));
  store.del('reviews', rLeak.id);
 } finally {
  outsiderStream.abort();
 }

 // 5. makeEtag is deterministic in-process and includes a per-process boot nonce across restarts
 const etag1 = makeEtag('state', 1, 'u1');
 const etag2 = makeEtag('state', 1, 'u1');
 assert.equal(etag1, etag2);
 const { execFileSync } = await import('node:child_process');
 const otherProcEtag = execFileSync(
  process.execPath,
  ['--import', 'tsx', '-e', "import('./src/server/protocol.js').then(m => process.stdout.write(m.makeEtag('state', 1, 'u1')))"],
  { env: { ...process.env, ORCHESTRA_DATA_DIR: join(root, 'etag-subproc'), RELAY_DATA_DIR: join(root, 'etag-subproc') }, encoding: 'utf8' }
 );
 assert.notEqual(otherProcEtag, etag1);
});

test('coalesceEvents supports coalesceTestOutput and shared canCoalesceEventPair', () => {
 const rows = [
  { seq: 1, job: 'j', type: 'test_output', data: 'PASS 1\n', created: 't1' },
  { seq: 2, job: 'j', type: 'test_output', data: 'PASS 2\n', created: 't2' },
  { seq: 3, job: 'j', type: 'text', data: { turnId: 't1', agentName: 'A', text: 'hi ' }, created: 't3' },
  { seq: 4, job: 'j', type: 'text', data: { turnId: 't1', agentName: 'A', text: 'there' }, created: 't4' }
 ];
 const withTestOut = coalesceEvents(rows, { coalesceTestOutput: true });
 assert.equal(withTestOut.events[0].data, 'PASS 1\nPASS 2\n');
 assert.equal(withTestOut.events[0].seq, 2);
 // By default coalesceEvents keeps delta objects separate, while canCoalesceEventPair defaults to merging them
 assert.equal(withTestOut.events.length, 3);
 assert.deepEqual(canCoalesceEventPair('text', rows[2].data, 'text', rows[3].data), { turnId: 't1', agentName: 'A', text: 'hi there' });
});

test('orphan change notifications fail closed', async () => {
 const { isChangeVisibleToUser } = await import('../src/server/protocol.js');
 assert.equal(isChangeVisibleToUser({ kind: 'jobs', id: 'missing-orphan' }, operatorA.user.id), undefined);
 assert.equal(isChangeVisibleToUser({ kind: 'projects' }, operatorA.user.id), undefined);
});

test('change visibility rejects deleted project scopes even for stale members and owners', async () => {
 const { isChangeVisibleToUser } = await import('../src/server/protocol.js');
 const project = store.put('projects', { name: 'Deleted notification scope' });
 const member = store.put('users', { name: 'Stale member', role: 'operator', projects: [project.id] });
 const check = store.put('checks', { projectId: project.id });
 const events = [
  { kind: 'jobs', id: 'deleted-project-job', projectId: project.id },
  { kind: 'projects', id: project.id },
  { kind: 'checks', id: check.id },
  { kind: 'workspaceMigrations', id: project.id },
  { kind: 'connections', id: 'removed-connection', shared: true, projects: [project.id] }
 ];
 for (const event of events) assert.ok(isChangeVisibleToUser(event, member.id));
 store.del('projects', project.id);
 for (const event of events) {
  assert.equal(isChangeVisibleToUser(event, member.id), undefined, event.kind);
  // Connections are deliberately administrator-visible regardless of project.
  if (event.kind !== 'connections') assert.equal(isChangeVisibleToUser(event, owner.id), undefined, event.kind);
 }
});

test('idle streams close after authorization changes from another process', async () => {
 {
  const job = store.put('jobs', { projectId: projectA.id, repoId: repoA.id, status: 'queued', kind: 'review' });
  for (const [url, revoke] of [
   ['/api/stream', 'device'],
   [`/api/jobs/${job.id}/events`, 'user']
  ] as const) {
   const identity = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectA.id]).token, 'Cross-connection');
   const device = store.all('devices').find((d) => d.userId === identity.user.id)!;
   const abort = new AbortController();
   const timeout = setTimeout(() => abort.abort(), 5000);
   try {
    const response = await fetch(baseUrl + url, { headers: { authorization: `Bearer ${identity.token}` }, signal: abort.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false); // ready sent before external commit
    if (revoke === 'device') {
     execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1]); db.prepare('DELETE FROM records WHERE kind=? AND id=?').run('devices',process.argv[2]); db.close()`, join(store.dataDir, 'relay.sqlite'), device.id]);
    } else {
     const disabled = { ...identity.user, disabled: true };
     execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1]); db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?').run(process.argv[2],'users',process.argv[3]); db.close()`, join(store.dataDir, 'relay.sqlite'), JSON.stringify(disabled), identity.user.id]);
    }
    let result = await reader.read();
    while (!result.done) result = await reader.read();
    assert.equal(result.done, true);
   } finally {
    clearTimeout(timeout);
    abort.abort();
   }
  }
 }
});

test('actual CLI revocation closes both streams before subsequent local delivery', async () => {
 const identity = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectA.id]).token, 'CLI revoke');
 const device = store.all('devices').find(d => d.userId === identity.user.id)!;
 const job = store.put('jobs', { projectId: projectA.id, repoId: repoA.id, status: 'queued', kind: 'review' });
 const abort = new AbortController();
 let timeout = setTimeout(() => abort.abort(), 60000);
 try {
  const responses = await Promise.all(['/api/stream', `/api/jobs/${job.id}/events`].map(url =>
   fetch(baseUrl + url, { headers: { authorization: `Bearer ${identity.token}` }, signal: abort.signal })));
  const readers = responses.map(response => {
   assert.equal(response.status, 200);
   return response.body!.getReader();
  });
  for (const reader of readers) assert.equal((await reader.read()).done, false);
  // Synchronously wait for the real CLI commit: the server cannot run timers or
  // deliver events while the child runs. This tests a post-commit local event,
  // not the unresolved cross-process check-to-send race or immediate idle close.
  const output = execFileSync(process.execPath, ['--import', 'tsx', 'src/server/cli.ts', 'revoke', device.id], { encoding: 'utf8' });
  assert.match(output, /Device revoked/);
  // The synchronous child blocks this event loop for as long as tsx startup takes
  // (seconds under suite load); only post-commit delivery is time-bounded.
  clearTimeout(timeout);
  timeout = setTimeout(() => abort.abort(), 10000);
  store.put('jobs', { id: job.id, prompt: 'after-cli-revoke-secret' });
  store.event(job.id, 'notice', 'after-cli-revoke-secret');
  for (const reader of readers) {
   let contents = '';
   for (;;) {
    const part = await reader.read();
    if (part.done) break;
    contents += new TextDecoder().decode(part.value);
   }
   assert.doesNotMatch(contents, /after-cli-revoke-secret|job_update|invalidate/);
  }
 } finally {
  clearTimeout(timeout);
  abort.abort();
 }
});

test('state validators observe commits from another SQLite connection even after cache refresh', async () => {
 const { DatabaseSync } = await import('node:sqlite');
 const first = await req('GET', '/api/state?view=summary');
 assert.equal(first.statusCode, 200);
 const etag = first.headers.etag as string;
 const db = new DatabaseSync(join(process.env.RELAY_DATA_DIR!, 'relay.sqlite'));
 try {
  const row = { ...projectA, name: 'External project update' };
  db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?').run(JSON.stringify(row), 'projects', projectA.id);
  // Refreshing another data_version consumer must not swallow the revision update.
  store.findDeviceByHash('not-a-device');
  const next = await req('GET', '/api/state?view=summary', inviteAdmin.token, { 'if-none-match': etag });
  assert.equal(next.statusCode, 200);
  assert.notEqual(next.headers.etag, etag);
  assert.equal(next.json().projects.find((p: any) => p.id === projectA.id).name, row.name);
 } finally {
  db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?').run(JSON.stringify(projectA), 'projects', projectA.id);
  db.close();
 }
});

test('job SSE drains external events in sequence before local events and while idle', async () => {
 const job = store.put('jobs', { projectId: projectA.id, repoId: repoA.id, status: 'queued', kind: 'review' });
 const stream = openSseUntil(`/api/jobs/${job.id}/events`, inviteAdmin.token,
  evs => evs.filter(e => e.event === 'message' && e.data?.type === 'notice').length >= 3, 6000);
 await stream.ready;
 const insertExternal = (text: string) => execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.prepare('INSERT INTO events(job,type,data,created) VALUES(?,?,?,?)').run(process.argv[2],'notice',JSON.stringify(process.argv[3]),new Date().toISOString());db.close()`, join(store.dataDir, 'relay.sqlite'), job.id, text]);
 insertExternal('external-first');
 store.event(job.id, 'notice', 'local-second');
 insertExternal('external-idle');
 const events = await stream.done;
 const notices = events.filter(e => e.event === 'message' && e.data?.type === 'notice').map(e => e.data);
 assert.deepEqual(notices.map(e => e.data), ['external-first', 'local-second', 'external-idle']);
 assert.ok(notices[0].seq < notices[1].seq && notices[1].seq < notices[2].seq);
});

test('legacy credential-bearing repository sources are not exposed by state or configuration', async () => {
 const secret = 'legacy-secret-90123';
 const repo = store.put('repos', { projectId: projectA.id, name: 'legacy', source: `https://user:${secret}@example.test/repo?token=${secret}` });
 try {
  for (const suffix of ['', '?view=summary']) {
   const response = await req('GET', `/api/state${suffix}`, operatorA.token);
   assert.equal(response.statusCode, 200);
   assert.equal(response.json().repos.find((r: any) => r.id === repo.id).source, '[Redacted repository source]');
   assert.ok(!response.body.includes(secret));
  }
  const response = await req('PATCH', `/api/repos/${repo.id}`, inviteAdmin.token, {}, { name: 'renamed' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().source, '[Redacted repository source]');
  assert.ok(!response.body.includes(secret));
  assert.ok(store.get('repos', repo.id)!.source.includes(secret), 'projection must not mutate persisted source');
 } finally { store.del('repos', repo.id); }
});

test('repository source projection fails closed for ambiguous URL forms without changing safe locations', async () => {
 const { safeRepository } = await import('../src/server/repository-projection.js');
 const hidden = '[Redacted repository source]';
 for (const source of ['https://token@example.test/repo', 'ssh://git:password@example.test/repo', 'https://example.test/repo#secret', 'https://example.test/repo?secret', 'https://%zz@host/repo', 'custom://token@host/repo', 'name@host:repo?secret']) {
  assert.equal(safeRepository({ id: 'repo', created: '', updated: '', source }).source, hidden, source);
 }
 for (const source of ['/tmp/repo', 'https://example.test/repo', 'ssh://git@example.test/repo', 'git@example.test:org/repo']) {
  assert.equal(safeRepository({ id: 'repo', created: '', updated: '', source }).source, source, source);
 }
});

test('job SSE observes cross-process job and check record changes', async () => {
 const job = store.put('jobs', { projectId: projectA.id, repoId: repoA.id, status: 'queued', kind: 'review' });
 const writeExternal = (kind: string, value: any) => execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);const row=JSON.parse(process.argv[3]);db.prepare('INSERT OR REPLACE INTO records(kind,id,data) VALUES(?,?,?)').run(process.argv[2],row.id,JSON.stringify(row));db.close()`, join(store.dataDir, 'relay.sqlite'), kind, JSON.stringify(value)]);
 let updates = 0;
 const events = await readSseUntil(`/api/jobs/${job.id}/events`, operatorA.token,
  evs => evs.filter(e => e.event === 'job_update').length >= 2, 7000,
  ev => {
   if (ev.event === 'ready') writeExternal('jobs', { ...job, status: 'running' });
   if (ev.event === 'job_update' && ++updates === 1) writeExternal('checks', { id: 'external-check-' + job.id, jobId: job.id, status: 'running' });
  });
 assert.equal(events.filter(e => e.event === 'job_update').length, 2);
 assert.ok(events.filter(e => e.event === 'job_update').every(e => e.data.id === job.id));
});

test('general SSE observes external visible job updates without reporting unrelated jobs', async () => {
 const visible = store.put('jobs', { projectId: projectA.id, repoId: repoA.id, status: 'queued', kind: 'review' });
 const hidden = store.put('jobs', { projectId: projectB.id, status: 'queued', kind: 'review' });
 const writeExternal = (row: any) => execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);const row=JSON.parse(process.argv[2]);db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?').run(JSON.stringify(row),'jobs',row.id);db.close()`, join(store.dataDir, 'relay.sqlite'), JSON.stringify(row)]);
 const events = await readSseUntil('/api/stream', operatorA.token,
  evs => evs.some(e => e.event === 'invalidate' && e.data?.ids?.includes(visible.id)), 7000,
  ev => {
   if (ev.event === 'ready') {
    writeExternal({ ...hidden, status: 'running' });
    writeExternal({ ...visible, status: 'running' });
   }
  });
 const invalidations = events.filter(e => e.event === 'invalidate');
 assert.ok(invalidations.some(e => e.data.ids.includes(visible.id)));
 assert.ok(invalidations.every(e => !e.data.ids.includes(hidden.id)));
});

test('general SSE observes external workflow and resource drafts only in visible projects', async () => {
 const rows = ['resources', 'workflows'].map(kind => ({ kind, visible: { id: `visible-${kind}-${Date.now()}`, projectId: projectA.id }, hidden: { id: `hidden-${kind}-${Date.now()}`, projectId: projectB.id } }));
 const writeExternal = () => execFileSync(process.execPath, ['-e', `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);for(const x of JSON.parse(process.argv[2]))for(const row of [x.visible,x.hidden])db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)').run(x.kind,row.id,JSON.stringify(row));db.close()`, join(store.dataDir, 'relay.sqlite'), JSON.stringify(rows)]);
 const events = await readSseUntil('/api/stream', operatorA.token,
  evs => rows.every(x => evs.some(e => e.event === 'invalidate' && e.data?.ids?.includes(x.visible.id))), 7000,
  ev => { if (ev.event === 'ready') writeExternal(); });
 const invalidations = events.filter(e => e.event === 'invalidate');
 for (const x of rows) {
  assert.ok(invalidations.some(e => e.data.kinds.includes(x.kind) && e.data.ids.includes(x.visible.id)));
  assert.ok(invalidations.every(e => !e.data.ids.includes(x.hidden.id)));
 }
});

test('batched invalidations recheck an entity moved out of the viewer project', async () => {
 const stream = openSseUntil('/api/stream', operatorA.token,
  evs => evs.some(e => e.event === 'invalidate' && e.data.ids.includes(projectA.id)));
 let job: any;
 try {
  await stream.ready;
  // All changes are synchronous, before the 60ms invalidation flush.
  job = store.put('jobs', { projectId: projectA.id, title: 'Moving job', status: 'queued' });
  store.put('jobs', { id: job.id, projectId: projectB.id });
  store.put('projects', { id: projectA.id, name: 'Visible sentinel' });
  const events = await stream.done;
  assert.ok(!events.some(e => e.event === 'invalidate' && e.data.ids.includes(job.id)));
 } finally {
  stream.abort();
  if (job) store.del('jobs', job.id);
 }
});

test('batched invalidations recheck project membership at delivery', async () => {
 const viewer = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectA.id, projectB.id]).token, 'Batch viewer');
 const stream = openSseUntil('/api/stream', viewer.token,
  evs => evs.some(e => e.event === 'invalidate' && e.data.ids.includes(projectB.id)));
 let job: any;
 try {
  await stream.ready;
  job = store.put('jobs', { projectId: projectA.id, title: 'Private job', status: 'queued' });
  store.put('users', { id: viewer.user.id, projects: [projectB.id] });
  store.put('projects', { id: projectB.id, name: 'Visible batch sentinel' });
  const events = await stream.done;
  assert.ok(!events.some(e => e.event === 'invalidate' && e.data.ids.includes(job.id)));
 } finally {
  stream.abort();
  if (job) store.del('jobs', job.id);
  for (const device of store.all('devices').filter(d => d.userId === viewer.user.id)) store.del('devices', device.id);
  store.del('users', viewer.user.id);
 }
});

test('general SSE polls cross-process store writes to checks and admin actions with visibility', async () => {
 const job = store.put('jobs', { projectId: projectA.id, repoId: repoA.id, status: 'queued', kind: 'review' });
 const suffix = `${Date.now()}-${job.id}`;
 const checkId = `child-check-${suffix}`;
 const actionId = `child-action-${suffix}`;
 const operator = openSseUntil('/api/stream', operatorA.token,
  evs => evs.some(e => e.event === 'invalidate' && e.data.ids.includes(checkId)), 8000);
 const administrator = openSseUntil('/api/stream', inviteAdmin.token,
  evs => evs.some(e => e.event === 'invalidate' && e.data.ids.includes(actionId)), 8000);
 try {
  await Promise.all([operator.ready, administrator.ready]);
  // Use the real store API in a different Node process rather than injecting
  // SQL, so transaction and process-local event dispatch match worker writes.
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
   import { put, db } from './src/server/store.ts';
   put('adminActions', { id: process.argv[1], status: 'awaiting_approval' });
   put('checks', { id: process.argv[2], jobId: process.argv[3], status: 'running' });
   db.close();
  `, actionId, checkId, job.id], { cwd: process.cwd(), env: process.env });
  const [operatorEvents, adminEvents] = await Promise.all([operator.done, administrator.done]);
  assert.ok(operatorEvents.some(e => e.event === 'invalidate' && e.data.ids.includes(checkId)));
  assert.ok(operatorEvents.every(e => !e.data?.ids?.includes(actionId)));
  assert.ok(adminEvents.some(e => e.event === 'invalidate' && e.data.ids.includes(actionId)));
 } finally {
  operator.abort();
  administrator.abort();
  store.del('checks', checkId);
  store.del('adminActions', actionId);
  store.del('jobs', job.id);
 }
});
