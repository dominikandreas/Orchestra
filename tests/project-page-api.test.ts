import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Row } from '../src/server/store.js';

const root = await mkdtemp(join(tmpdir(), 'orchestra-project-page-api-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;
delete process.env.RELAY_TLS_CERT;
delete process.env.RELAY_TLS_KEY;

const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const d = await import('../src/server/workspace-data.js');
const w = await import('../src/server/workspace-runtime.js');
const metadata = await import('../src/server/project-metadata.js');
const { createApp } = await import('../src/server/app.js');

const project = s.put('projects', { name: 'Alpha Project', description: 'Main project' });
const foreign = s.put('projects', { name: 'Foreign Project' });
const largeProject = s.put('projects', { name: 'Large Legacy Project' });

const redeem = (role: string, projects: string[], name: string) =>
  s.redeemInvite(s.issueInvite(undefined, role, projects).token, name);

const owner = redeem('owner', [], 'Owner');
const operator = redeem('operator', [project.id, largeProject.id], 'Operator');
const viewer = redeem('viewer', [project.id, largeProject.id], 'Viewer');
const outsider = redeem('operator', [foreign.id], 'Outsider');

let app: Awaited<ReturnType<typeof createApp>>;
let repo: Row;
let selfRepo: Row;
let sourceDir: string;
let nextSourceDir: string;
let connection: Row;

const req = (method: string, url: string, who = owner, payload?: unknown) =>
  app.inject({
    method: method as any,
    url: '/api' + url,
    headers: { authorization: 'Bearer ' + who.token },
    payload: payload as any
  });

const ok = (res: any) => {
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
};

const refused = (res: any) => {
  assert.ok(res.statusCode >= 400 && res.statusCode < 500, `Expected 4xx, got ${res.statusCode}: ${res.body}`);
  return res.json();
};

beforeAll(async () => {
  sourceDir = join(root, 'source-a');
  await mkdir(join(sourceDir, 'packages', 'app'), { recursive: true });
  await mkdir(join(sourceDir, 'packages', 'web'), { recursive: true });
  await writeFile(join(sourceDir, 'README.md'), '# Source A\n');
  await writeFile(join(sourceDir, 'packages', 'app', 'index.ts'), 'export const app = 1;\n');
  await writeFile(join(sourceDir, 'packages', 'web', 'index.ts'), 'export const web = 1;\n');
  await g.command('git', ['init', '-b', 'main', sourceDir]);
  await g.git(sourceDir, 'config', 'user.name', 'Tester');
  await g.git(sourceDir, 'config', 'user.email', 'tester@example.invalid');
  await g.git(sourceDir, 'add', '.');
  await g.git(sourceDir, 'commit', '-m', 'Initial commit');

  nextSourceDir = join(root, 'source-b');
  await g.command('git', ['clone', sourceDir, nextSourceDir]);
  await g.git(nextSourceDir, 'config', 'user.name', 'Tester');
  await g.git(nextSourceDir, 'config', 'user.email', 'tester@example.invalid');
  await writeFile(join(nextSourceDir, 'SYNCED.md'), 'from source-b\n');
  await g.git(nextSourceDir, 'add', '.');
  await g.git(nextSourceDir, 'commit', '-m', 'Update in source B');

  repo = await g.importRepository(sourceDir, 'Primary Repo', project.id, 'main');

  const selfSrc = join(root, 'self-src');
  await mkdir(selfSrc, { recursive: true });
  await writeFile(join(selfSrc, 'README.md'), '# Self\n');
  await g.command('git', ['init', '-b', 'main', selfSrc]);
  await g.git(selfSrc, 'config', 'user.name', 'Tester');
  await g.git(selfSrc, 'config', 'user.email', 'tester@example.invalid');
  await g.git(selfSrc, 'add', '.');
  await g.git(selfSrc, 'commit', '-m', 'Self init');
  const rawSelf = await g.importRepository(selfSrc, 'Orchestra Self', project.id, 'main');
  selfRepo = s.put('repos', { id: rawSelf.id, self: true });

  connection = s.put('connections', {
    name: 'Test Provider',
    provider: 'openai',
    ownerId: owner.user.id,
    shared: true,
    projects: [project.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'super-secret-token-value-12345' })
  });

  app = await createApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  s.db.close();
  await rm(root, { recursive: true, force: true });
});

test('scopes lifecycle: auto flag, PATCH rename/remap/validation, DELETE guard, and deleted-scope session errors', async () => {
  // 1. GET /api/workspace/projects/:id exposes auto flag without mutating stored rows
  const projPayload = ok(await req('GET', `/workspace/projects/${project.id}`, viewer));
  const autoRoot = projPayload.scopes.find((sc: any) => sc.repoId === repo.id && sc.directory === '.');
  assert.ok(autoRoot);
  assert.equal(autoRoot.auto, true);
  assert.equal(s.get('workspaceScopes', autoRoot.id)?.auto, undefined, 'mapRepositories must keep store rows clean');

  // Create custom scope
  const created = ok(
    await req('POST', `/workspace/projects/${project.id}/scopes`, operator, {
      repoId: repo.id,
      name: 'App Package',
      directory: 'packages/app'
    })
  );
  assert.equal(created.auto, false);
  assert.equal(created.directory, 'packages/app');

  // Verify GET includes auto: false on custom scope
  const afterCreate = ok(await req('GET', `/workspace/projects/${project.id}`, viewer));
  assert.equal(afterCreate.scopes.find((sc: any) => sc.id === created.id)?.auto, false);

  // Role boundaries: viewer and outsider cannot mutate scopes
  refused(await req('PATCH', `/workspace/projects/${project.id}/scopes/${created.id}`, viewer, { name: 'Nope' }));
  refused(await req('PATCH', `/workspace/projects/${project.id}/scopes/${created.id}`, outsider, { name: 'Nope' }));
  refused(await req('DELETE', `/workspace/projects/${project.id}/scopes/${created.id}`, viewer));
  refused(await req('DELETE', `/workspace/projects/${project.id}/scopes/${created.id}`, outsider));

  // Auto root scope allows name edit (preserving revision) and rejects directory changes or deletion
  const autoRename = ok(
    await req('PATCH', `/workspace/projects/${project.id}/scopes/${autoRoot.id}`, operator, {
      name: 'Root Workspace',
      directory: '.'
    })
  );
  assert.equal(autoRename.name, 'Root Workspace');
  assert.equal(autoRename.revision, autoRoot.revision);
  assert.equal(autoRename.auto, true);

  refused(
    await req('PATCH', `/workspace/projects/${project.id}/scopes/${autoRoot.id}`, operator, {
      directory: 'packages/app'
    })
  );
  refused(await req('DELETE', `/workspace/projects/${project.id}/scopes/${autoRoot.id}`, owner));

  // Custom scope: name-only rename preserves revision
  const renamed = ok(
    await req('PATCH', `/workspace/projects/${project.id}/scopes/${created.id}`, operator, {
      name: 'App Renamed'
    })
  );
  assert.equal(renamed.name, 'App Renamed');
  assert.equal(renamed.revision, created.revision);

  // Path validation on directory edit rejects traversal & protected segments
  for (const badDir of ['../escape', '/abs', 'a\\b', '.git', 'nested/.ssh', '.aws', '.env', '.env.prod', 'certs/key.pem', 'a\nb']) {
    refused(
      await req('PATCH', `/workspace/projects/${project.id}/scopes/${created.id}`, operator, {
        directory: badDir
      })
    );
  }

  // Create session on custom scope before remapping
  const sessionBeforeRemap = ok(
    await req('POST', `/workspace/projects/${project.id}/sessions`, operator, {
      scopeId: created.id,
      title: 'Scoped session'
    })
  );

  // Directory change rotates revision and invalidates older session mapping
  const remapped = ok(
    await req('PATCH', `/workspace/projects/${project.id}/scopes/${created.id}`, operator, {
      directory: 'packages/web'
    })
  );
  assert.equal(remapped.directory, 'packages/web');
  assert.notEqual(remapped.revision, created.revision);
  assert.ok(
    s.all('audit').some((a) => a.action === 'workspace.scope.update' && a.target === `${project.id}:${created.id}`)
  );

  const staleFilesErr = refused(await req('GET', `/workspace/sessions/${sessionBeforeRemap.id}/files`, operator));
  assert.match(staleFilesErr.error, /Subproject mapping changed/);

  // Create fresh session on remapped scope, then delete the scope
  const sessionToDelete = ok(
    await req('POST', `/workspace/projects/${project.id}/sessions`, operator, {
      scopeId: created.id,
      title: 'Will lose scope'
    })
  );

  const deleted = ok(await req('DELETE', `/workspace/projects/${project.id}/scopes/${created.id}`, operator));
  assert.deepEqual(deleted, { ok: true, id: created.id });
  assert.equal(s.get('workspaceScopes', created.id), undefined);
  assert.ok(
    s.all('audit').some((a) => a.action === 'workspace.scope.delete' && a.target === `${project.id}:${created.id}`)
  );

  // Deleted scope produces clear error messages in requireSessionScope, startTurn, and guard
  for (const inspectUrl of [
    `/workspace/sessions/${sessionToDelete.id}/files`,
    `/workspace/sessions/${sessionToDelete.id}/file?path=index.ts`,
    `/workspace/sessions/${sessionToDelete.id}/diff`
  ]) {
    const err = refused(await req('GET', inspectUrl, operator));
    assert.match(err.error, /Subproject mapping was deleted/);
  }

  const msgErr = refused(
    await req('POST', `/workspace/sessions/${sessionToDelete.id}/messages`, operator, {
      message: 'Hello after scope deleted',
      connectionId: connection.id,
      model: 'gpt-4o'
    })
  );
  assert.match(msgErr.error, /Subproject mapping was deleted/);

  const turnRow = s.put('workspaceTurns', {
    sessionId: sessionToDelete.id,
    projectId: project.id,
    authorId: operator.user.id,
    deviceId: s.all('devices').find((dv) => dv.userId === operator.user.id)!.id,
    scopeRevision: remapped.revision,
    connectionId: connection.id,
    status: 'running'
  });
  assert.throws(() => w.guard(turnRow), /Subproject mapping was deleted/);
});

test('project-level workspace memory: GET/PUT allowlist, >64 KiB legacy archive, CAS, symlinks, redaction, and audit', async () => {
  // Large legacy knowledge > 64 KiB in largeProject must still load cleanly via GET
  const bigLegacy = 'Legacy architectural decision note. '.repeat(3000); // > 100 KB
  await metadata.createProjectMetadata(largeProject.id, {
    name: largeProject.name,
    knowledge: bigLegacy
  });
  const largeMem = ok(await req('GET', `/workspace/projects/${largeProject.id}/memory`, viewer));
  const legacyFile = largeMem.find((f: any) => f.path === 'LEGACY-KNOWLEDGE.md');
  assert.ok(legacyFile, 'LEGACY-KNOWLEDGE.md should be included when present');
  assert.equal(legacyFile.readOnly, true);
  assert.ok(legacyFile.content.includes(bigLegacy));
  const largeCuratedMem = largeMem.find((f: any) => f.path === 'MEMORY.md');
  assert.ok(largeCuratedMem);
  assert.equal(largeCuratedMem.readOnly, false);
  assert.match(largeCuratedMem.content, /exceeds the 64 KiB/);

  // Create custom scope + agent memory on disk for main project
  const customScope = ok(
    await req('POST', `/workspace/projects/${project.id}/scopes`, operator, {
      repoId: repo.id,
      name: 'Web Subproject',
      directory: 'packages/web'
    })
  );
  const agent = s.put('agents', { projectId: project.id, name: 'Ada', instructions: 'Be concise.' });

  await d.initializeMemory(project);
  const memDir = d.memoryRoot(project.id);
  await mkdir(join(memDir, 'agents', agent.id), { recursive: true });
  await writeFile(join(memDir, 'agents', agent.id, 'MEMORY.md'), 'Agent secret note: super-secret-token-value-12345');
  await mkdir(join(memDir, 'subprojects', customScope.id, 'agents', 'orchestra'), { recursive: true });
  await writeFile(join(memDir, 'subprojects', customScope.id, 'agents', 'orchestra', 'MEMORY.md'), 'Scoped agent note');

  // Outsider denied; viewer allowed with secret redaction
  refused(await req('GET', `/workspace/projects/${project.id}/memory`, outsider));
  const memList = ok(await req('GET', `/workspace/projects/${project.id}/memory`, viewer));
  const paths = memList.map((f: any) => f.path);
  assert.ok(paths.includes('INSTRUCTIONS.md'));
  assert.ok(paths.includes('MEMORY.md'));
  assert.ok(paths.includes('LEGACY-KNOWLEDGE.md'));
  assert.ok(paths.includes(`subprojects/${customScope.id}/INSTRUCTIONS.md`));
  assert.ok(paths.includes(`subprojects/${customScope.id}/MEMORY.md`));
  assert.ok(paths.includes(`agents/${agent.id}/MEMORY.md`));
  assert.ok(paths.includes(`subprojects/${customScope.id}/agents/orchestra/MEMORY.md`));

  const agentMemEntry = memList.find((f: any) => f.path === `agents/${agent.id}/MEMORY.md`);
  assert.ok(agentMemEntry.content.includes('[REDACTED]'));
  assert.ok(!agentMemEntry.content.includes('super-secret-token-value-12345'));

  // Viewer and outsider cannot PUT memory
  const inst = memList.find((f: any) => f.path === 'INSTRUCTIONS.md');
  refused(
    await req('PUT', `/workspace/projects/${project.id}/memory`, viewer, {
      path: 'INSTRUCTIONS.md',
      content: 'blocked',
      revision: inst.revision
    })
  );
  refused(
    await req('PUT', `/workspace/projects/${project.id}/memory`, outsider, {
      path: 'INSTRUCTIONS.md',
      content: 'blocked',
      revision: inst.revision
    })
  );

  // Strict writable allowlist denies LEGACY-KNOWLEDGE.md, IDENTITY.md, traversal, foreign scope, unknown agent
  for (const deniedPath of [
    'LEGACY-KNOWLEDGE.md',
    'IDENTITY.md',
    `agents/${agent.id}/IDENTITY.md`,
    'agents/nonexistent-agent/MEMORY.md',
    'subprojects/unknown-scope/MEMORY.md',
    '../escape.md',
    '.git/config',
    '.env'
  ]) {
    refused(
      await req('PUT', `/workspace/projects/${project.id}/memory`, operator, {
        path: deniedPath,
        content: 'blocked',
        revision: s.hash('')
      })
    );
  }

  // Operator updates INSTRUCTIONS.md and subprojects/<id>/MEMORY.md with CAS & audit
  const updatedInst = ok(
    await req('PUT', `/workspace/projects/${project.id}/memory`, operator, {
      path: 'INSTRUCTIONS.md',
      content: 'Always run tests before finishing.',
      revision: inst.revision
    })
  );
  assert.equal(updatedInst.content, 'Always run tests before finishing.');
  assert.equal(updatedInst.missing, false);
  assert.equal(updatedInst.readOnly, false);

  // Stale CAS revision rejected
  refused(
    await req('PUT', `/workspace/projects/${project.id}/memory`, operator, {
      path: 'INSTRUCTIONS.md',
      content: 'Stale overwrite',
      revision: inst.revision
    })
  );

  // 64 KiB UTF-8 byte limit check (33,000 x 'é' = 66,000 bytes > 65,536, while length < 65,536)
  const subMem = memList.find((f: any) => f.path === `subprojects/${customScope.id}/MEMORY.md`);
  const multiByteOverCap = 'é'.repeat(33000);
  refused(
    await req('PUT', `/workspace/projects/${project.id}/memory`, operator, {
      path: `subprojects/${customScope.id}/MEMORY.md`,
      content: multiByteOverCap,
      revision: subMem.revision
    })
  );

  // Valid subproject memory write
  const updatedSubMem = ok(
    await req('PUT', `/workspace/projects/${project.id}/memory`, operator, {
      path: `subprojects/${customScope.id}/MEMORY.md`,
      content: 'Web uses Vite + React 19.',
      revision: subMem.revision
    })
  );
  assert.equal(updatedSubMem.content, 'Web uses Vite + React 19.');
  assert.equal(
    await readFile(join(memDir, 'subprojects', customScope.id, 'MEMORY.md'), 'utf8'),
    'Web uses Vite + React 19.'
  );
  assert.ok(
    s.all('audit').some((a) => a.action === 'workspace.memory.update' && a.target === `${project.id}:INSTRUCTIONS.md`)
  );
  assert.ok(
    s.all('audit').some(
      (a) =>
        a.action === 'workspace.memory.update' &&
        a.target === `${project.id}:subprojects/${customScope.id}/MEMORY.md`
    )
  );

  // Symlink guard on memory root
  const evilTarget = join(root, 'outside-secret.txt');
  await writeFile(evilTarget, 'OUTSIDE');
  await symlink(evilTarget, join(memDir, 'agents', 'orchestra-evil'));
  const reloaded = ok(await req('GET', `/workspace/projects/${project.id}/memory`, operator));
  assert.ok(!reloaded.some((f: any) => f.path.includes('orchestra-evil')));
});

test('PATCH /api/repos/:id source update enforces admin, self protection, ls-remote verification, realpath, and sync', async () => {
  // Non-admin operator & viewer rejected
  refused(await req('PATCH', `/repos/${repo.id}`, operator, { source: nextSourceDir }));
  refused(await req('PATCH', `/repos/${repo.id}`, viewer, { source: nextSourceDir }));

  // Self repository rejects source updates even by owner
  refused(await req('PATCH', `/repos/${selfRepo.id}`, owner, { source: nextSourceDir }));

  // Leading '-' rejected
  refused(await req('PATCH', `/repos/${repo.id}`, owner, { source: '--upload-pack=evil' }));

  // Non-existent path rejected
  refused(await req('PATCH', `/repos/${repo.id}`, owner, { source: join(root, 'does-not-exist') }));

  // Non-git directory rejected by git ls-remote verification
  const nonGitDir = join(root, 'plain-dir');
  await mkdir(nonGitDir, { recursive: true });
  const beforeInvalid = s.get('repos', repo.id)!.source;
  const invalid = await req('PATCH', `/repos/${repo.id}`, owner, { source: nonGitDir });
  refused(invalid);
  assert.equal(invalid.json().error, 'Unable to access local repository');
  assert.ok(!JSON.stringify(invalid.body).includes(nonGitDir));
  assert.equal(s.get('repos', repo.id)!.source, beforeInvalid);

  // Valid local git repo path via symlink gets resolved via realpath, updates git origin remote, and syncs
  const symlinkSource = join(root, 'source-b-link');
  await symlink(nextSourceDir, symlinkSource);
  const patched = ok(await req('PATCH', `/repos/${repo.id}`, owner, { source: symlinkSource }));
  const expectedReal = realpathSync(nextSourceDir);
  assert.equal(patched.source, expectedReal);
  assert.equal(await g.git(repo.path, 'remote', 'get-url', 'origin'), expectedReal);
  assert.ok(
    s.all('audit').some((a) => a.action === 'repository.source.update' && a.target === repo.id)
  );

  // Sync fetches the commit added only in source-b
  const syncRes = ok(await req('POST', `/repos/${repo.id}/sync`, owner, {}));
  assert.deepEqual(syncRes.diverged, []);
  const syncedRepo = s.get('repos', repo.id)!;
  assert.ok(syncedRepo.lastSync);
  const syncedFile = await g.git(repo.path, 'show', 'main:SYNCED.md');
  assert.equal(syncedFile, 'from source-b');
  assert.equal(existsSync(join(repo.path, 'refs', 'heads', 'main')), true);
});
