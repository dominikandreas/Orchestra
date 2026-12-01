import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { cleanGitEnvironment } from '../../src/server/git-process.js';

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { ...(cwd ? { cwd } : {}), env: cleanGitEnvironment(), encoding: 'utf8' });
  return stdout.trim();
}

export interface InitGitSourceOptions {
  branch?: string;
  userName?: string;
  userEmail?: string;
  files?: Record<string, string | Buffer>;
  uncommittedFiles?: Record<string, string | Buffer>;
  commitMessage?: string;
  forceAdd?: boolean;
}

/**
 * Initialize a local Git source repository with author config and optional initial commit.
 * Does not import store.ts or git.ts so callers can invoke this safely in any order.
 */
export async function initGitSourceRepo(
  dir: string,
  options: InitGitSourceOptions = {}
): Promise<string> {
  const branch = options.branch ?? 'main';
  await runGit(['init', '-b', branch, dir]);
  await runGit(['config', 'user.name', options.userName ?? 'Test'], dir);
  await runGit(['config', 'user.email', options.userEmail ?? 'test@example.com'], dir);

  const files = options.files ? Object.entries(options.files) : [];
  if (files.length > 0) {
    for (const [relPath, content] of files) {
      const fullPath = join(dir, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }
    await runGit(options.forceAdd ? ['add', '-f', '.'] : ['add', '.'], dir);
    await runGit(['commit', '-m', options.commitMessage ?? 'Initial commit'], dir);
  }

  if (options.uncommittedFiles) {
    for (const [relPath, content] of Object.entries(options.uncommittedFiles)) {
      const fullPath = join(dir, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }
  }

  return dir;
}

export interface CreateGitRepoFixtureOptions extends InitGitSourceOptions {
  dir: string;
  projectId: string;
  name?: string;
  base?: string;
  gitModule?: typeof import('../../src/server/git.js');
}

/**
 * Initialize a Git source repository and import it into Orchestra via git.importRepository.
 * Dynamically imports src/server/git.js if gitModule is not provided.
 */
export async function createGitRepoFixture(options: CreateGitRepoFixtureOptions) {
  await initGitSourceRepo(options.dir, options);
  const git = options.gitModule ?? (await import('../../src/server/git.js'));
  const repo = await git.importRepository(
    options.dir,
    options.name ?? 'Fixture repository',
    options.projectId,
    options.base
  );
  return { dir: options.dir, repo, git };
}
