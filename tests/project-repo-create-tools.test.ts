import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';
import { join } from 'node:path';

const { root, dataDir } = await createTempRoot('orchestra-project-create-');
const s = await import('../src/server/store.js');
const w = await import('../src/server/workspace-runtime.js');
const { createApp } = await import('../src/server/app.js');
const { createLocalRepository, git } = await import('../src/server/git.js');
const { readProjectMetadata } = await import('../src/server/project-metadata.js');
const { createProjectSchema, importRepoSchema } = await import('../src/server/project-creation.js');
const { zodToTypeBox } = await import('../src/shared/tool-schema.js');
const { renderWorkspaceAgyGuidance } = await import('../src/server/assistant-rules.js');

const app = await createApp();
await app.ready();
const { user, token } = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Owner');
const deviceId = s.all('devices').find(d => d.userId === user.id)!.id;
const connection = s.put('connections', {
  provider: 'openai', ownerId: user.id, shared: true, projects: [], status: 'connected',
  secret: s.encrypt({ type: 'api_key', key: 'fixture' }), config: { models: [{ id: 'fixture' }] }
});
const project = s.put('projects', { name: 'Existing project' });

afterAll(async () => {
  await app.close();
  await cleanupTempRoot(root, s.db);
});

function toolsFor(projectId: string) {
  const session = w.createSession(user.id, deviceId, projectId, {});
  const turn = s.put('workspaceTurns', {
    projectId, sessionId: session.id, authorId: user.id, deviceId,
    connectionId: connection.id, model: 'fixture', status: 'running'
  });
  const tools = w.workspaceTools(turn, undefined, new AbortController().signal);
  function tool(name: string) {
    const found = tools.find(t => t.name === name);
    assert.ok(found, `Missing ${name}`);
    return found;
  }
  async function invoke(name: string, args: object) {
    const result = await tool(name).execute('call', args);
    return JSON.parse(result.content[0].text);
  }
  return { tool, invoke };
}

function assertAudit(action: string, target: string) {
  assert.ok(s.all('audit').some(a => a.actor === user.id && a.action === action && a.target === target));
}

const global = toolsFor(s.GLOBAL_WORKSPACE_PROJECT_ID);
const scoped = toolsFor(project.id);

test('admin tools project their Zod inputs and are documented', async () => {
  const schemas = { create_project: createProjectSchema, import_repo: importRepoSchema };
  const guidance = renderWorkspaceAgyGuidance({
    isSubagent: false, toolNames: Object.keys(schemas), allowEdits: true, allowCommands: true,
    mode: 'host', permissionMode: 'yolo'
  });
  const rules = await readFile('src/server/rules/project-assistant.AGENTS.md', 'utf8');
  for (const [name, schema] of Object.entries(schemas)) {
    for (const tools of [global, scoped]) {
      const params = tools.tool(name).parameters;
      assert.deepEqual(params, zodToTypeBox(schema));
      assert.deepEqual(JSON.parse(JSON.stringify(params)).required, name === 'create_project' ? ['name'] : ['name', 'source']);
    }
    assert.ok(guidance.includes('`' + name + '`'));
    assert.ok(rules.includes('`' + name + '`'));
  }
});

test('already mounted tools recheck admin status at execution', async () => {
  s.put('users', { id: user.id, role: 'operator', projects: [project.id] });
  try {
    await assert.rejects(scoped.invoke('create_project', {}), /Administrator access required for creating projects/);
    await assert.rejects(scoped.invoke('import_repo', {}), /Administrator access required for importing repositories/);
  } finally {
    s.put('users', user);
  }
});

test('global admin creates initialized project and imports existing repository with chosen base', async () => {
  const created = await global.invoke('create_project', { name: '  App  ', description: 'Example' });
  assert.deepEqual(s.get('projects', created.id), created);
  assert.ok(created.created && created.updated);
  assert.equal(created.name, 'App');
  const { metadata } = await readProjectMetadata(created.id);
  assert.equal(metadata.description, 'Example');
  assert.match(metadata.knowledge, /Project knowledge/);
  assertAudit('project.create', created.id);
  const source = await createLocalRepository(join(root, 'existing'), 'Existing');
  await git(source, 'branch', 'develop');
  const repo = await global.invoke('import_repo', { name: ' App repo ', source, projectId: created.id, base: ' develop ' });
  assert.equal(repo.projectId, created.id);
  assert.equal(repo.name, 'App repo');
  assert.equal(repo.base, 'develop');
  assertAudit('repository.import', repo.id);
});

test('project session creates and imports local repositories with safe source projection', async () => {
  const source = join(root, 'local#private');
  const created = await scoped.invoke('import_repo', { name: 'New', source, createLocal: true, base: 'trunk' });
  assert.equal(created.projectId, project.id);
  assert.equal(await git(source, 'branch', '--show-current'), 'trunk');
  assert.equal(created.source, '[Redacted repository source]');
  assertAudit('repository.create', created.id);
  const imported = await scoped.invoke('import_repo', { name: 'Existing', source });
  assert.equal(imported.projectId, project.id);
  assert.equal(imported.source, '[Redacted repository source]');
  assertAudit('repository.import', imported.id);
});

test('scope and validation failures precede repository creation', async () => {
  const input = { name: 'Repo', source: join(root, 'invalid'), createLocal: true };
  const missing = { ...input, projectId: crypto.randomUUID() };
  await assert.rejects(global.invoke('import_repo', input), /Specify projectId when importing a repository from __global__/);
  await assert.rejects(global.invoke('import_repo', missing), /Project not found/);
  await assert.rejects(global.invoke('import_repo', { ...input, projectId: '__global__' }), /UUID/i);
  await assert.rejects(scoped.invoke('import_repo', missing), /Project resource access denied/);
  await assert.rejects(scoped.invoke('create_project', { name: ' ' }), /too_small/);
  for (const field of ['name', 'source', 'base']) {
    await assert.rejects(scoped.invoke('import_repo', { ...input, [field]: ' ' }), /too_small/);
  }
  for (const source of ['https://user:pass@example.org/repo', 'https://example.org/repo?q', 'https://example.org/repo#frag']) {
    await assert.rejects(scoped.invoke('import_repo', { name: 'Repo', source }), /must not contain credentials/);
    await assert.rejects(scoped.invoke('import_repo', { ...input, source }), /filesystem path/);
  }
  assert.equal(await Bun.file(join(input.source, 'README.md')).exists(), false);
});

test('REST requires projectId for repos and shares creation defaults, knowledge and audit', async () => {
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload });
  const response = await post('/api/projects', { name: ' REST ' });
  assert.equal(response.statusCode, 200);
  const created = response.json();
  assert.equal(created.description, '');
  assert.equal((await readProjectMetadata(created.id)).metadata.name, 'REST');
  assertAudit('project.create', created.id);
  const input = { name: 'Repo', source: join(root, 'rest'), createLocal: true };
  assert.equal((await post('/api/repos', input)).statusCode, 400);
  assert.equal((await post('/api/repos', { ...input, projectId: crypto.randomUUID() })).statusCode, 404);
  const repo = await post('/api/repos', { ...input, projectId: created.id });
  assert.equal(repo.statusCode, 200);
  assert.equal(repo.json().projectId, created.id);
  assertAudit('repository.create', repo.json().id);
});

test('knowledge initialization failure rolls back the project without auditing success', async () => {
  const directory = join(dataDir, 'project-metadata');
  const backup = join(root, 'metadata-backup');
  const projects = s.all('projects').map(p => p.id);
  const audits = s.all('audit').filter(a => a.action === 'project.create');
  await mkdir(directory, { recursive: true });
  await rename(directory, backup);
  try {
    await writeFile(directory, 'block metadata initialization');
    await assert.rejects(global.invoke('create_project', { name: 'Rollback' }), /ENOTDIR/);
    assert.deepEqual(s.all('projects').map(p => p.id), projects);
    assert.deepEqual(s.all('audit').filter(a => a.action === 'project.create'), audits);
  } finally {
    await rm(directory, { force: true });
    await rename(backup, directory);
  }
});
