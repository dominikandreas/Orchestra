import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, link, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = await mkdtemp(join(tmpdir(), 'orchestra-job-diff-'));
process.env.RELAY_DATA_DIR = join(tmp, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;
const store = await import('../src/server/store.js');
const { git } = await import('../src/server/git.js');
const { readUntrackedDiffFile, structuredJobFileDiff } = await import('../src/server/jobs.js');
after(async () => { store.db.close(); await rm(tmp, { recursive: true, force: true }); });

test('untracked job diff never dereferences symlinks, parent symlinks, hardlinks or special files', { skip: process.platform !== 'linux' }, async () => {
  const root = join(tmp, 'repo'); const outside = join(tmp, 'outside');
  await mkdir(root); await mkdir(outside);
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Test'); await git(root, 'config', 'user.email', 'test@localhost');
  await writeFile(join(root, 'tracked'), 'initial'); await git(root, 'add', 'tracked'); await git(root, 'commit', '-m', 'initial');
  const repo = store.put('repos', { path: root, base: 'main', projectId: 'p' });
  await writeFile(join(outside, 'secret'), 'outside secret');
  await symlink(join(outside, 'secret'), join(root, 'link'));
  await symlink(outside, join(root, 'parent'));
  await link(join(outside, 'secret'), join(root, 'hardlink'));
  await writeFile(join(root, 'regular'), 'normal content');
  await writeFile(join(root, 'large'), Buffer.alloc(512 * 1024 + 1));
  execFileSync('mkfifo', [join(root, 'fifo')]);
  const diff = await structuredJobFileDiff({ id: 'j', repoId: repo.id, path: root } as any, 'link');
  assert.ok(diff.patch.includes(join(outside, 'secret')));
  assert.ok(!diff.patch.includes('outside secret'));
  assert.equal(readUntrackedDiffFile(root, 'regular').content.toString(), 'normal content');
  assert.equal(readUntrackedDiffFile(root, 'large').tooLarge, true);
  assert.throws(() => readUntrackedDiffFile(root, 'parent/secret'));
  assert.throws(() => readUntrackedDiffFile(root, 'hardlink'), /non-hardlinked/);
  assert.throws(() => readUntrackedDiffFile(root, 'fifo'), /not a regular/);
  assert.throws(() => readUntrackedDiffFile(root, '../outside/secret'), /Invalid diff path/);
});
