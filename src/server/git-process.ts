import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';

export class GitCommandError extends Error {
 constructor(message: string, public readonly code: number | null, public readonly stdout: string, public readonly stderr: string) {
  super(message);
 }
}

export function cleanGitEnvironment() {
 const env = { ...process.env };
 for (const key of Object.keys(env)) {
  if (key.startsWith('GIT_')) delete env[key];
 }
 return { ...env, GIT_TERMINAL_PROMPT: '0' };
}

export type GitSpawnOptions = {
 literalPathspecs?: boolean;
 extraEnv?: Record<string, string>;
};

function gitEnvironment(options?: GitSpawnOptions): NodeJS.ProcessEnv {
 const env: NodeJS.ProcessEnv = cleanGitEnvironment();
 if (options?.literalPathspecs !== false) {
  env.GIT_LITERAL_PATHSPECS = '1';
 }
 if (options?.extraEnv) {
  Object.assign(env, options.extraEnv);
 }
 return env;
}

export function spawnGit(
 cwd: string | undefined,
 args: string[],
 options?: GitSpawnOptions
): ChildProcessByStdio<null, Readable, Readable> {
 return spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false', ...args], {
  cwd,
  env: gitEnvironment(options),
  stdio: ['ignore', 'pipe', 'pipe']
 });
}

function collectProcessOutput(
 child: ChildProcessByStdio<null, Readable, Readable>,
 options: {
  maxBytes: number;
  timeout: number;
  makeError: (kind: 'timeout' | 'overflow' | 'exit', code: number | null, stdout: string, stderr: string) => Error;
 }
): Promise<string> {
 return new Promise((resolve, reject) => {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let size = 0;
  let errSize = 0;
  let settled = false;

  const fail = (error: Error) => {
   if (settled) return;
   settled = true;
   clearTimeout(timer);
   try {
    child.kill('SIGKILL');
   } catch {}
   reject(error);
  };

  const timer = setTimeout(() => fail(options.makeError('timeout', null, '', '')), options.timeout);

  child.stdout.on('data', (chunk: Buffer) => {
   if (settled) return;
   size += chunk.length;
   if (size > options.maxBytes) {
    fail(options.makeError('overflow', null, '', ''));
   } else {
    out.push(chunk);
   }
  });

  child.stderr.on('data', (chunk: Buffer) => {
   if (errSize < 20000) {
    err.push(chunk.subarray(0, 20000 - errSize));
    errSize += chunk.length;
   }
  });

  child.on('error', fail);
  child.on('close', (code) => {
   clearTimeout(timer);
   if (settled) return;
   settled = true;
   const stdout = Buffer.concat(out).toString('utf8');
   const stderr = Buffer.concat(err).toString('utf8');
   if (code === 0) resolve(stdout);
   else reject(options.makeError('exit', code, stdout, stderr));
  });
 });
}

/** Raw, bounded output: never silently trim a diff, filename, or merge result. */
export async function gitOutput(
 cwd: string | undefined,
 args: string[],
 maxBytes = 2 * 1024 * 1024,
 timeout = 120000,
 options?: GitSpawnOptions
): Promise<string> {
 const child = spawnGit(cwd, args, options);
 return collectProcessOutput(child, {
  maxBytes,
  timeout,
  makeError: (kind, code, stdout, stderr) => {
   if (kind === 'timeout') return new GitCommandError('Git timed out', null, '', '');
   if (kind === 'overflow') return new GitCommandError('Git output exceeds size limit', null, '', '');
   return new GitCommandError(stderr.trim() || `Git exited ${code}`, code, stdout, stderr);
  }
 });
}

/** Bounded output helper for non-Git commands; delegates Git invocations to gitOutput. */
export async function processOutput(
 exe: string,
 args: string[],
 cwd?: string,
 maxBytes = 2 * 1024 * 1024,
 timeout = 120000
): Promise<string> {
 if (exe === 'git') {
  return gitOutput(cwd, args, maxBytes, timeout);
 }
 const child = spawn(exe, args, {
  cwd,
  env: cleanGitEnvironment(),
  stdio: ['ignore', 'pipe', 'pipe']
 });
 return collectProcessOutput(child, {
  maxBytes,
  timeout,
  makeError: (kind, code, _stdout, stderr) => {
   if (kind === 'timeout') return Error(`${exe} timed out`);
   if (kind === 'overflow') return Error(`${exe} output exceeds size limit`);
   return Error(stderr.trim() || `${exe} exited ${code}`);
  }
 });
}

export async function commitId(cwd: string, ref: string) {
 if (!ref || ref.startsWith('-') || ref.includes('\0') || ref.length > 1024) throw Error('Invalid ref');
 return (await gitOutput(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], 1024)).trim();
}
