import { httpError } from './http-error.js';
import { gitOutput, processOutput, spawnGit, GitCommandError, commitId } from './git-process.js';
import { resolveGitExtraEnvForRemote } from './github-integration.js';
import { rawChangeDiff } from './structured-diff.js';
export { structuredDiff, structuredFileDiff, structuredChangeDiff, structuredChangeFileDiff } from './structured-diff.js';
export { ensureProjectKnowledge, projectKnowledge, saveProjectKnowledge } from './project-metadata.js';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { dataDir, get, put, all, admin, transaction, hash, type Row } from './store.js';
import { defaultSandboxImage } from './sandbox-image.js';

export async function command(exe: string, args: string[], cwd?: string, timeout = 120000): Promise<string> {
 return (await processOutput(exe, args, cwd, 2 * 1024 * 1024, timeout)).trim();
}

export const git = async (cwd: string, ...args: string[]): Promise<string> => {
 const dashDash = args.indexOf('--');
 const hasOnlyLiteralPathspecs =
  args[0] === 'add' &&
  dashDash !== -1 &&
  dashDash + 1 < args.length &&
  args.slice(dashDash + 1).every((arg) => arg.startsWith(':(literal)'));
 return (
  await gitOutput(cwd, ['-c', 'protocol.file.allow=always', ...args], 2 * 1024 * 1024, 120000, {
   literalPathspecs: !hasOnlyLiteralPathspecs
  })
 ).trim();
};

type BranchUpdateListener = (repoId: string, branchName: string) => void;
const branchListeners: BranchUpdateListener[] = [];
export function onBranchUpdated(listener: BranchUpdateListener) { branchListeners.push(listener); }
export function emitBranchUpdated(repoId: string, branchName: string) {
 for (const l of branchListeners) {
  try { l(repoId, branchName); } catch {}
 }
}

const locks = new Map<string, Promise<any>>();
export async function locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
 const prev = locks.get(id) || Promise.resolve();
 const next = prev.catch(() => {}).then(fn);
 locks.set(id, next);
 try {
  return await next;
 } finally {
  if (locks.get(id) === next) locks.delete(id);
 }
}

export async function createLocalRepository(destinationPath: string, name: string, defaultBranch = 'main') {
 if (destinationPath.startsWith('-')) throw httpError(400, 'Invalid repository location');
 const target = resolve(destinationPath.replace(/^~(?=$|\/)/, process.env.HOME || ''));
 await mkdir(target, { recursive: true });
 try {
  await git(target, 'rev-parse', '--git-dir');
 } catch {
  await gitOutput(undefined, ['init', '-b', defaultBranch, '--', target]);
  await git(target, 'config', 'user.name', 'Orchestra');
  await git(target, 'config', 'user.email', 'orchestra@localhost');
 }
 const readmePath = join(target, 'README.md');
 if (!existsSync(readmePath)) {
  await writeFile(readmePath, `# ${name}\n\nCreated with Orchestra.\n`, { flag: 'wx' }).catch(() => {});
 }
 const gitignorePath = join(target, '.gitignore');
 if (!existsSync(gitignorePath)) {
  await writeFile(gitignorePath, 'node_modules/\ndist/\n.DS_Store\n*.log\n.env\n', { flag: 'wx' }).catch(() => {});
 }
 try {
  await git(target, 'add', '.');
  await git(target, 'commit', '-m', 'Initial commit');
 } catch {}
 return target;
}

// Credentials embedded in a remote are persisted by git clone/set-url and may
// appear in API responses and command failures. Use a credential helper instead.
function assertSafeRemote(source: string): void {
 if (!/^(?:https?|ssh):\/\//i.test(source)) return;
 let url: URL;
 try { url = new URL(source); } catch { throw httpError(400, 'Invalid repository location'); }
 if (url.password || (url.protocol !== 'ssh:' && url.username) || url.search || url.hash) {
  throw httpError(400, 'Repository URLs must not contain credentials, query strings, or fragments');
 }
}

export async function importRepository(source: string, name: string, projectId: string, base?: string) {
 if (source.startsWith('-')) throw httpError(400, 'Invalid repository location');
 assertSafeRemote(source);
 const isRemote = /^(https:\/\/|ssh:\/\/|git@)/.test(source);
 if (!isRemote) source = await realpath(resolve(source));
 const row = put('repos', {
  name,
  projectId,
  source,
  status: 'importing',
  autonomy: 'prepare',
  requireReview: true,
  testCommand: '',
  previewCommand: '',
  image: defaultSandboxImage(),
  port: 5173
 });
 const path = join(dataDir, 'repos', row.id);
 try {
  await mkdir(join(dataDir, 'repos'), { recursive: true });
  const extraEnv = isRemote ? resolveGitExtraEnvForRemote(source, projectId) : undefined;
  await gitOutput(undefined, ['-c', 'protocol.file.allow=always', 'clone', '--bare', '--no-hardlinks', '--', source, path], 2 * 1024 * 1024, 180000, extraEnv ? { extraEnv } : undefined);
  await git(path, 'config', 'user.name', 'Orchestra');
  await git(path, 'config', 'user.email', 'orchestra@localhost');
  const current = base || await git(path, 'branch', '--show-current').catch(() => '') || 'main';
  const hasCommits = await git(path, 'rev-list', '-n', '1', '--all').then((out) => Boolean(out.trim())).catch(() => false);
  if (!hasCommits) {
   let treeSha: string;
   if (!isRemote) {
    try {
     await gitOutput(undefined, ['--git-dir=' + path, '--work-tree=' + source, 'add', '-A']);
     treeSha = await git(path, 'write-tree');
     await rm(join(path, 'index'), { force: true }).catch(() => {});
    } catch {
     treeSha = await git(path, 'hash-object', '-t', 'tree', '/dev/null');
    }
   } else {
    treeSha = await git(path, 'hash-object', '-t', 'tree', '/dev/null');
   }
   const commit = (await gitOutput(path, ['commit-tree', treeSha, '-m', 'Initial repository commit'])).trim();
   await git(path, 'update-ref', `refs/heads/${current}`, commit);
   await git(path, 'symbolic-ref', 'HEAD', `refs/heads/${current}`);
  }
  await git(path, 'rev-parse', '--verify', '--end-of-options', `${current}^{commit}`);
  return put('repos', { ...row, path, base: current, status: 'ready', error: null });
 } catch (e) {
  put('repos', { ...row, status: 'error', error: String(e) });
  throw e;
 }
}

export async function branches(repo: Row) {
 return (await git(repo.path, 'for-each-ref', '--format=%(refname:short)', '--end-of-options', 'refs/heads')).split('\n').filter(Boolean);
}

export async function branchDetails(repo: Row) {
 if (!repo.path || !existsSync(repo.path)) return [];
 try {
  const lines = (await git(repo.path, 'for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)%00%(subject)%00%(authorname)', '--end-of-options', 'refs/heads')).split('\n').filter(Boolean);
  return lines.map((line) => {
   const [name = '', sha = '', date = '', subject = '', author = ''] = line.split('\0');
   return { name, sha, date, subject, author, isBase: name === repo.base };
  });
 } catch {
  return [];
 }
}

export async function createBranch(repo: Row, name: string, from?: string) {
 if (!repo.path || !existsSync(repo.path)) throw Error('Repository not found');
 const cleanName = name.trim();
 if (!cleanName || cleanName.startsWith('-') || cleanName.includes('..')) throw Error('Invalid branch name');
 const base = validateRepoRef(from, repo.base || 'main');
 await git(repo.path, 'branch', '--end-of-options', cleanName, base);
 emitBranchUpdated(repo.id, cleanName);
 return { ok: true, name: cleanName };
}

export async function deleteBranch(repo: Row, name: string) {
 if (!repo.path || !existsSync(repo.path)) throw Error('Repository not found');
 if (!name || name.startsWith('-')) throw Error('Invalid branch name');
 if (name === repo.base) throw Error('Cannot delete base branch');
 await git(repo.path, 'branch', '-D', '--end-of-options', name);
 emitBranchUpdated(repo.id, name);
 return { ok: true, name };
}

function validateRepoRef(ref?: string, fallback = 'main') {
 const targetRef = ref && ref.trim() ? ref.trim() : fallback;
 if (!targetRef || targetRef.startsWith('-') || targetRef.includes('..') || targetRef.includes(':') || /[\x00-\x1f\s]/.test(targetRef)) {
  throw Error('Invalid ref');
 }
 return targetRef;
}

function validateRepoPath(path: string, allowEmpty = false) {
 const cleanPath = path ? path.trim().replace(/^\/+/, '').replace(/\/+$/, '') : '';
 if ((!allowEmpty && !cleanPath) || cleanPath.startsWith('-') || cleanPath.includes('..') || cleanPath.includes('\0')) {
  throw Error('Invalid path');
 }
 return cleanPath;
}

function fileExtension(filenameOrPath: string): string {
 const filename = filenameOrPath.split('/').pop() || '';
 const dot = filename.lastIndexOf('.');
 return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

export async function repoTree(repo: Row, ref?: string, path = '', recursive = false, options?: { offset?: number; limit?: number }) {
 if (!repo.path || !existsSync(repo.path)) return { ref: ref || repo.base || 'main', path, entries: [], files: [] };
 const targetRef = validateRepoRef(ref, repo.base || 'main');
 const cleanPath = validateRepoPath(path, true);

 if (recursive) {
  const args = ['ls-tree', '-r', '--name-only', '--end-of-options', targetRef];
  if (cleanPath) args.push('--', cleanPath);
  const out = await git(repo.path, ...args).catch(() => '');
  const allFiles = out.split('\n').filter(Boolean);
  if (options) {
   const offset = Math.max(0, options.offset || 0);
   const limit = Math.min(Math.max(1, options.limit || 200), 1000);
   const files = allFiles.slice(offset, offset + limit);
   return { ref: targetRef, path: cleanPath, files, totalCount: allFiles.length, offset, limit, truncated: offset + files.length < allFiles.length };
  }
  return { ref: targetRef, path: cleanPath, files: allFiles };
 }

 const targetArg = cleanPath ? `${cleanPath}/` : '';
 const args = ['ls-tree', '-l', '--end-of-options', targetRef];
 if (targetArg) args.push('--', targetArg);
 const out = await git(repo.path, ...args).catch(() => '');
 const lines = out.split('\n').filter(Boolean);
 const allEntries = lines.map((l) => {
  const m = l.match(/^(\d+)\s+(\w+)\s+([0-9a-f]+)\s+(\S+)\t(.+)$/);
  if (!m) return null;
  const fullPath = m[5];
  const name = fullPath.split('/').pop() || fullPath;
  return {
   mode: m[1],
   type: m[2] as 'blob' | 'tree',
   sha: m[3],
   size: m[4] === '-' ? null : parseInt(m[4], 10),
   path: fullPath,
   name
  };
 }).filter(Boolean);
 allEntries.sort((a, b) => {
  if (a!.type !== b!.type) return a!.type === 'tree' ? -1 : 1;
  return a!.name.localeCompare(b!.name);
 });
 if (options) {
  const offset = Math.max(0, options.offset || 0);
  const limit = Math.min(Math.max(1, options.limit || 200), 1000);
  const entries = allEntries.slice(offset, offset + limit);
  return { ref: targetRef, path: cleanPath, entries, totalCount: allEntries.length, offset, limit, truncated: offset + entries.length < allEntries.length };
 }
 return { ref: targetRef, path: cleanPath, entries: allEntries };
}

export const MIME_MAP: Record<string, string> = {
 png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
 svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
 mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', ogg: 'video/ogg', mov: 'video/quicktime',
 mp3: 'audio/mpeg', wav: 'audio/wav', oga: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
 pdf: 'application/pdf', json: 'application/json', js: 'text/javascript', mjs: 'text/javascript',
 ts: 'text/plain', tsx: 'text/plain', jsx: 'text/javascript', css: 'text/css', html: 'text/html',
 htm: 'text/html', xhtml: 'application/xhtml+xml',
 txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', markdown: 'text/markdown; charset=utf-8',
 xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', csv: 'text/csv'
};

/** Only inert raster images (never SVG), video, audio, and PDF may be served inline. */
const SAFE_INLINE_EXTENSIONS = new Set([
 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif',
 'mp4', 'webm', 'ogv', 'ogg', 'mov',
 'mp3', 'wav', 'oga', 'm4a', 'aac', 'flac',
 'pdf'
]);

export async function repoBlob(repo: Row, ref?: string, path = '', options?: { startLine?: number; endLine?: number; maxChars?: number; lineNumbers?: boolean }) {
 if (!repo.path || !existsSync(repo.path)) throw Error('Repository not found');
 const targetRef = validateRepoRef(ref, repo.base || 'main');
 const cleanPath = validateRepoPath(path, false);

 const spec = `${targetRef}:${cleanPath}`;
 const sizeStr = await gitOutput(repo.path, ['cat-file', '-s', '--end-of-options', spec], 1024).catch(() => '0');
 const size = parseInt(sizeStr.trim(), 10) || 0;

 const ext = fileExtension(cleanPath);
 const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'].includes(ext);
 const isVideo = ['mp4', 'webm', 'ogv', 'ogg', 'mov'].includes(ext);
 const isAudio = ['mp3', 'wav', 'oga', 'm4a', 'aac', 'flac'].includes(ext);
 const isPdf = ext === 'pdf';
 const isMarkdown = ['md', 'markdown'].includes(ext);
 const mediaType = isImage ? 'image' : isVideo ? 'video' : isAudio ? 'audio' : isPdf ? 'pdf' : isMarkdown ? 'markdown' : 'code';

 if (size > 2 * 1024 * 1024) {
  if (isImage || isVideo || isAudio || isPdf) {
   return { ref: targetRef, path: cleanPath, size, isBinary: true, isTooLarge: false, mediaType, content: '' };
  }
  return { ref: targetRef, path: cleanPath, size, isBinary: false, isTooLarge: true, mediaType, content: '' };
 }
 const content = await gitOutput(repo.path, ['cat-file', '--end-of-options', 'blob', spec], 2 * 1024 * 1024 + 1024).catch((e) => {
  throw Error(`Could not read file: ${e instanceof Error ? e.message : String(e)}`);
 });
 const isBinary = (isImage && ext !== 'svg') || isVideo || isAudio || isPdf || content.slice(0, 4000).includes('\0');
 if (!options || isBinary) return { ref: targetRef, path: cleanPath, size, isBinary, isTooLarge: false, mediaType, content: isBinary && ext !== 'svg' ? '' : content };

 const normalized = content.endsWith('\n') ? content.slice(0, -1) : content;
 const lines = normalized === '' ? [] : normalized.split('\n');
 const totalLines = lines.length;
 const startLine = Math.max(1, options.startLine ?? 1);
 const requestedEnd = Math.min(totalLines, options.endLine ?? totalLines);
 const selected = startLine <= requestedEnd ? lines.slice(startLine - 1, requestedEnd) : [];
 const maxChars = options.maxChars ?? 32000;
 const outLines: string[] = [];
 let used = 0, truncated = false, actualEndLine = startLine - 1;
 for (let i = 0; i < selected.length; i++) {
  const lineText = options.lineNumbers ? `${startLine + i}: ${selected[i]}` : selected[i];
  const addLen = (outLines.length ? 1 : 0) + lineText.length;
  if (maxChars > 0 && used + addLen > maxChars) {
   if (!outLines.length) { outLines.push(lineText.slice(0, maxChars)); actualEndLine = startLine + i; }
   truncated = true;
   break;
  }
  outLines.push(lineText);
  used += addLen;
  actualEndLine = startLine + i;
 }
 return {
  ref: targetRef,
  path: cleanPath,
  size,
  isBinary: false,
  isTooLarge: false,
  mediaType,
  totalLines,
  startLine,
  endLine: Math.max(startLine - 1, actualEndLine),
  hasMoreAfter: actualEndLine < totalLines,
  truncated,
  content: outLines.join('\n')
 };
}

export async function repoSearch(
 repo: Row,
 options: { query: string; ref?: string; path?: string; regex?: boolean; caseSensitive?: boolean; limit?: number }
) {
 if (!repo.path || !existsSync(repo.path)) throw Error('Repository not found');
 const query = String(options.query || '');
 if (!query.trim() || query.length > 500 || query.includes('\0')) throw Error('Invalid search query');
 const targetRef = validateRepoRef(options.ref, repo.base || 'main');
 const cleanPath = options.path ? validateRepoPath(options.path, true) : '';
 const sha = await commitId(repo.path, targetRef);
 const limit = Math.min(Math.max(1, options.limit || 50), 200);
 const args = [
  'grep', '-n', '-z', '-I', '--no-color',
  options.regex ? '-E' : '-F',
  ...(options.caseSensitive === false ? ['-i'] : []),
  '-e', query,
  sha,
  ...(cleanPath ? ['--', cleanPath] : [])
 ];
 return new Promise<{ ref: string; sha: string; query: string; path?: string; matches: Array<{ path: string; line: number; preview: string }>; count: number; truncated: boolean }>((resolvePromise, reject) => {
  const child = spawnGit(repo.path, args);
  const decoder = new StringDecoder('utf8');
  const matches: Array<{ path: string; line: number; preview: string }> = [];
  let buf = '', err = '', truncated = false, stoppedEarly = false, settled = false;
  const prefix = `${sha}:`;
  const timer = setTimeout(() => {
   if (settled) return;
   settled = true;
   try { child.kill('SIGKILL'); } catch {}
   reject(Error('git grep timed out'));
  }, 30000);

  const handleLine = (line: string) => {
   if (!line) return;
   const nul1 = line.indexOf('\0');
   if (nul1 === -1) return;
   const nul2 = line.indexOf('\0', nul1 + 1);
   if (nul2 === -1) return;
   const rawPath = line.slice(0, nul1);
   const path = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
   const lineNum = parseInt(line.slice(nul1 + 1, nul2), 10);
   const rawText = line.slice(nul2 + 1).replace(/\r$/, '');
   const preview = rawText.length > 300 ? `${rawText.slice(0, 300)}…` : rawText;
   if (matches.length >= limit) {
    truncated = true;
    stoppedEarly = true;
    try { child.kill('SIGKILL'); } catch {}
    return;
   }
   matches.push({ path, line: Number.isFinite(lineNum) ? lineNum : 0, preview });
  };

  child.stdout.on('data', (chunk: Buffer) => {
   if (stoppedEarly || settled) return;
   buf += decoder.write(chunk);
   let idx: number;
   while ((idx = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    handleLine(line);
    if (stoppedEarly) break;
   }
   if (!stoppedEarly && buf.length > 100000) {
    handleLine(buf.slice(0, 4096));
    buf = '';
   }
  });
  child.stderr.on('data', (chunk: Buffer) => {
   if (err.length < 20000) err += chunk.toString('utf8');
  });
  child.on('error', (e) => {
   clearTimeout(timer);
   if (settled) return;
   settled = true;
   reject(e);
  });
  child.on('close', (code) => {
   clearTimeout(timer);
   if (settled) return;
   settled = true;
   buf += decoder.end();
   if (!stoppedEarly && buf) handleLine(buf);
   if (stoppedEarly || code === 0 || code === 1) {
    resolvePromise({ ref: targetRef, sha, query, ...(cleanPath ? { path: cleanPath } : {}), matches, count: matches.length, truncated });
   } else {
    reject(Error(err.trim() || `git grep exited ${code}`));
   }
  });
 });
}

export async function streamRepoRaw(repo: Row, ref: string | undefined, path: string, _req: any, reply: any) {
 if (!repo.path || !existsSync(repo.path)) return reply.code(404).send({ error: 'Repository not found' });
 let targetRef: string;
 let cleanPath: string;
 try {
  targetRef = validateRepoRef(ref, repo.base || 'main');
  cleanPath = validateRepoPath(path, false);
 } catch (err: any) {
  return reply.code(400).send({ error: err?.message || 'Invalid request' });
 }

 const spec = `${targetRef}:${cleanPath}`;
 const objType = await gitOutput(repo.path, ['cat-file', '-t', '--end-of-options', spec], 1024)
  .then((s) => s.trim())
  .catch(() => '');
 if (objType !== 'blob') return reply.code(404).send({ error: 'File not found' });

 const sizeStr = await gitOutput(repo.path, ['cat-file', '-s', '--end-of-options', spec], 1024)
  .then((s) => s.trim())
  .catch(() => '');
 const size = Number.parseInt(sizeStr, 10);

 const filename = cleanPath.split('/').pop() || 'file';
 const ext = fileExtension(filename);
 const mime = MIME_MAP[ext] || 'application/octet-stream';
 const disposition = SAFE_INLINE_EXTENSIONS.has(ext) ? 'inline' : 'attachment';

 const headers: Record<string, string> = {
  'Content-Type': mime,
  'Content-Disposition': `${disposition}; filename="${encodeURIComponent(filename)}"`,
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'sandbox',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': ext === 'pdf' ? 'SAMEORIGIN' : 'DENY',
  'Cache-Control': 'no-cache',
  ...(Number.isFinite(size) && size >= 0 ? { 'Content-Length': String(size) } : {})
 };

 // Hijack before writing headers so app.ts's global onSend hook cannot overwrite CSP: sandbox.
 if (typeof reply.hijack === 'function') reply.hijack();
 reply.raw.writeHead(200, headers);

 const child = spawnGit(repo.path, ['cat-file', '--end-of-options', 'blob', spec]);
 child.stderr.resume();
 reply.raw.on('close', () => {
  if (!reply.raw.writableEnded && !child.killed) {
   try { child.kill('SIGKILL'); } catch {}
  }
 });
 child.on('error', (err) => {
  if (!reply.raw.headersSent) {
   reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
   reply.raw.end(JSON.stringify({ error: err.message }));
  } else if (!reply.raw.destroyed) {
   reply.raw.destroy(err);
  }
 });
 child.on('close', (code) => {
  if (code !== 0 && !reply.raw.writableEnded && !reply.raw.destroyed) {
   reply.raw.destroy();
  }
 });
 child.stdout.pipe(reply.raw);
 return reply;
}

export async function repoCommits(repo: Row, ref?: string, limit = 30) {
 if (!repo.path || !existsSync(repo.path)) return [];
 const targetRef = validateRepoRef(ref, repo.base || 'main');
 const cleanLimit = Math.min(100, Math.max(1, limit));
 const out = await git(repo.path, 'log', `-n${cleanLimit}`, '--format=%H%x00%an%x00%ae%x00%aI%x00%s', '--end-of-options', targetRef).catch(() => '');
 const lines = out.split('\n').filter(Boolean);
 return lines.map((line) => {
  const [sha = '', author = '', email = '', date = '', message = ''] = line.split('\0');
  return { sha, author, email, date, message };
 });
}

export async function revision(repo: Row, branch: string) {
 if (branch.startsWith('-') || branch.includes('..')) throw Error('Invalid branch');
 return git(repo.path, 'rev-parse', '--verify', '--end-of-options', `refs/heads/${branch}^{commit}`);
}

export function worktreeBranchName(id: string, title?: string) {
 if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(id)) throw Error('Invalid worktree id');
 const slug = title?.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '');
 return `relay/${slug ? `${slug}-${id}` : id}`;
}

export async function createWorktree(repo: Row, id: string, base: string, title?: string, options?: { detached?: boolean }) {
 const detached = options?.detached === true;
 const branch = detached ? (void worktreeBranchName(id), undefined) : worktreeBranchName(id, title);
 const path = join(dataDir, 'worktrees', id);
 if (existsSync(path)) {
  await rm(path, { recursive: true, force: true }).catch(() => {});
  await git(repo.path, 'worktree', 'prune').catch(() => {});
  if (branch) await git(repo.path, 'branch', '-D', '--end-of-options', branch).catch(() => {});
 }
 await mkdir(join(dataDir, 'worktrees'), { recursive: true });
 if (detached) await git(repo.path, 'worktree', 'add', '--detach', path, base);
 else await git(repo.path, 'worktree', 'add', '-b', branch!, path, base);
 return path;
}

export async function detachWorktreesOnBranch(repoPath: string, branch: string) {
 if (!repoPath || !existsSync(repoPath)) return;
 await git(repoPath, 'worktree', 'prune').catch(() => {});
 const raw = await gitOutput(repoPath, ['worktree', 'list', '--porcelain', '-z']).catch(() => '');
 for (const block of raw.split('\0\0')) {
  const fields = block.split('\0');
  if (!fields.includes(`branch refs/heads/${branch}`)) continue;
  const wtPath = fields.find((f) => f.startsWith('worktree '))?.slice(9);
  const head = fields.find((f) => f.startsWith('HEAD '))?.slice(5);
  if (!wtPath || !existsSync(wtPath)) continue;
  if (head) await git(wtPath, 'update-ref', '--no-deref', 'HEAD', head).catch(() => {});
  else await git(wtPath, 'checkout', '--detach').catch(() => {});
 }
}

async function changeDiffStats(repo: Row, target: string, source: string) {
 // Compare against the fork point so unrelated target updates don't count as churn.
 const args = ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv'];
 const output = await gitOutput(repo.path, [...args, target + '...' + source, '--'], 16 * 1024 * 1024)
  .catch(e => {
   // Creating changes with unrelated histories is supported (merge will reject them).
   if (!/no merge base/.test(e.message)) throw e;
   return gitOutput(repo.path, [...args, target, source, '--'], 16 * 1024 * 1024);
  });
 const fields = output.split('\0');
 const stats = { filesChanged: 0, insertions: 0, deletions: 0, touchedFiles: [] as string[] };
 for (let i = 0; i < fields.length && fields[i]; i++) {
  const [added, deleted, ...path] = fields[i].split('\t');
  // Renames have an empty path followed by old and new NUL-delimited names.
  const file = path.join('\t') || fields[i += 2];
  stats.filesChanged++;
  stats.insertions += Number(added) || 0;
  stats.deletions += Number(deleted) || 0;
  if (stats.touchedFiles.length < 200) stats.touchedFiles.push(file);
 }
 return stats;
}

export async function createChange(repo: Row, source: string, target: string, title: string, authorId: string) {
 if (source === target) throw Error('Choose different source and target branches');
 const sourceSha = await revision(repo, source), targetSha = await revision(repo, target);
 return put('changes', {
  repoId: repo.id,
  projectId: repo.projectId,
  title,
  source,
  target,
  sourceSha, targetSha, diffStats: await changeDiffStats(repo, targetSha, sourceSha),
  status: 'open',
  authorId
 });
}

export async function diffChange(c: Row, options: { includeGenerated?: boolean } = {}) {
 return rawChangeDiff(c, options);
}

/** Exit 1 with a resulting tree is a merge conflict; missing history, unsupported Git,
 * corrupt objects, and process failures are operational errors and must propagate. */
async function conflictFiles(repo: Row, targetSha: string, sourceSha: string) {
 try {
  await gitOutput(repo.path, ['merge-tree', '--write-tree', '--name-only', '-z', targetSha, sourceSha]);
  return null;
 } catch (e) {
  if (e instanceof GitCommandError && e.code === 1 && /^[0-9a-f]{40,64}\0/.test(e.stdout)) {
   return e.stdout.split('\0\0', 1)[0].split('\0').slice(1);
  }
  throw e;
 }
}

export async function mergeConflict(repo: Row, targetSha: string, sourceSha: string) {
 return (await conflictFiles(repo, targetSha, sourceSha)) !== null;
}

export async function refreshChange(c: Row) {
 const r = get('repos', c.repoId)!;
 const sourceSha = await revision(r, c.source), targetSha = await revision(r, c.target);
 const files = await conflictFiles(r, targetSha, sourceSha);
 const conflict = files !== null;
 const diffStats = c.diffStats && c.sourceSha === sourceSha && c.targetSha === targetSha
  ? c.diffStats : await changeDiffStats(r, targetSha, sourceSha);
 return transaction(() => {
  const current = get('changes', c.id);
  if (!current) throw Error('Change request was deleted');
  if (files) {
   const id = hash(JSON.stringify([c.id, sourceSha, targetSha]));
   if (!get('changeConflicts', id)) put('changeConflicts', {
    id, changeId: c.id, projectId: r.projectId, repoId: r.id, sourceSha, targetSha, targetBranch: c.target, files
   });
  }
  if (current.diffStats && current.sourceSha === sourceSha && current.targetSha === targetSha && current.conflict === conflict) return current;
  return put('changes', { id: c.id, sourceSha, targetSha, conflict, diffStats });
 });
}

export type MergeOptions = { sourceSha: string; targetSha: string; force?: { actorId: string; reason: string } };
export async function mergeChange(id: string, options?: MergeOptions) {
 const initial = get('changes', id);
 if (!initial || initial.status !== 'open') throw Error('Change request is not open');
 return locked(initial.repoId, async () => {
  const c = get('changes', id)!;
  if (c.status !== 'open') throw Error('Change request is not open');
  const r = get('repos', c.repoId)!;
  const authorize = () => {
   if (options?.force) {
    const u = get('users', options.force.actorId);
    if (!u || u.disabled || !admin(u)) throw Error('Active administrator access required');
    if (!options.force.reason.trim()) throw Error('Force merge requires a reason');
   }
  };
  authorize();
  const source = await revision(r, c.source), target = await revision(r, c.target);
  if (source !== c.sourceSha || target !== c.targetSha || options && (options.sourceSha !== source || options.targetSha !== target)) {
   throw httpError(400, 'Branches changed. Refresh and retest before merging.');
  }
  const checks = all('checks').filter((x) => x.changeId === id && x.sourceSha === source && x.targetSha === target).sort((a, b) => b.created.localeCompare(a.created));
  const reviews = all('reviews').filter((x) => x.changeId === id && x.sourceSha === source && x.targetSha === target).sort((a, b) => a.created.localeCompare(b.created));
  const latest = [...new Map(reviews.map((x) => [x.ai ? 'ai' : x.authorId, x])).values()];
  const humanReviews = latest.filter((x) => !x.ai);
  const humanApproved = humanReviews.some((x) => x.verdict === 'approved');
  const humanChangesRequested = humanReviews.some((x) => x.verdict === 'changes_requested');
  const hasApproved = latest.some((x) => x.verdict === 'approved');
  const blockedByChanges = humanApproved ? humanChangesRequested : latest.some((x) => x.verdict === 'changes_requested');
  const bypassed: string[] = [];
  if (r.testCommand && checks[0]?.status !== 'passed') bypassed.push('A passing latest test run for the current revisions is required.');
  if (r.requireReview && (!hasApproved || blockedByChanges)) bypassed.push('An approved review with no outstanding requested changes is required.');
  if (!options?.force && bypassed.length) throw Error(bypassed[0]);
  const attempt = options?.force ? put('audit', { actor: options.force.actorId, action: 'change.force_merge', target: id, reason: options.force.reason, sourceSha: source, targetSha: target, bypassed, status: 'started' }) : undefined;
  let p: string | undefined;
  try {
   p = await createWorktree(r, `merge-${id}-${Date.now()}`, target, undefined, { detached: true });
   await git(p, 'merge', '--no-ff', '--no-edit', source);
   const merged = await git(p, 'rev-parse', 'HEAD');
   authorize();
   if (await revision(r, c.source) !== source) throw Error('Source changed during merge');
   await git(r.path, 'update-ref', `refs/heads/${c.target}`, merged, target);
   const result = put('changes', { ...c, status: 'merged', mergedSha: merged });
   emitBranchUpdated(r.id, c.target);
   if (c.source && c.source !== r.base && c.source.startsWith('relay/')) {
    const otherOpen = all('changes').some((x) => x.id !== c.id && x.repoId === r.id && x.status === 'open' && (x.source === c.source || x.target === c.source));
    if (!otherOpen) {
     await detachWorktreesOnBranch(r.path, c.source);
     await git(r.path, 'branch', '-D', '--end-of-options', c.source).catch(() => {});
     emitBranchUpdated(r.id, c.source);
    }
   }
   if (attempt) put('audit', { id: attempt.id, status: 'completed', mergedSha: merged });
   return result;
  } catch (e) {
   if (attempt) put('audit', { id: attempt.id, status: 'failed', error: String(e) });
   throw e;
  } finally {
   if (p) {
    await git(r.path, 'worktree', 'remove', '--force', p).catch(() => {});
    await rm(p, { recursive: true, force: true }).catch(() => {});
    await git(r.path, 'worktree', 'prune').catch(() => {});
   }
  }
 });
}

export async function updateRepositorySource(repo: Row, sourceInput: string, authorize?: () => void): Promise<string> {
 if (repo.self) throw httpError(400, 'Cannot change source of Orchestra self-repository');
 const trimmed = typeof sourceInput === 'string' ? sourceInput.trim() : '';
 if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f]/.test(trimmed)) throw httpError(400, 'Invalid repository location');
 assertSafeRemote(trimmed);
 const isRemote = /^(https:\/\/|ssh:\/\/|git@)/.test(trimmed);
 let nextSource: string;
 try { nextSource = isRemote ? trimmed : await realpath(resolve(trimmed)); }
 catch (err: any) { if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') throw httpError(400, 'Repository location not found'); throw err; }
 return locked(repo.id, async () => {
  const latest = get('repos', repo.id);
  if (!latest) throw Error('Repository not found');
  if (latest.self) throw httpError(400, 'Cannot change source of Orchestra self-repository');
  if (!latest.path || !existsSync(latest.path)) throw Error('Repository checkout not initialized');
  try {
   const extraEnv = isRemote ? resolveGitExtraEnvForRemote(nextSource, latest.projectId) : undefined;
   await gitOutput(tmpdir(), ['-c', 'protocol.file.allow=always', 'ls-remote', '--heads', '--', nextSource], 2 * 1024 * 1024, 30000, extraEnv ? { extraEnv } : undefined);
  } catch (err) {
   // A local Git process that exits normally with a failure indicates an invalid
   // or inaccessible source. Never expose its stderr, which may contain paths
   // or credentials; timeouts, signals and spawn failures remain server errors.
   if (!isRemote && err instanceof GitCommandError && err.code !== null) throw httpError(400, 'Unable to access local repository');
   throw err;
  }
  const remotes = (await git(latest.path, 'remote')).split('\n').map((x) => x.trim()).filter(Boolean);
  authorize?.();
  if (remotes.includes('origin')) await git(latest.path, 'remote', 'set-url', 'origin', '--', nextSource);
  else await git(latest.path, 'remote', 'add', 'origin', '--', nextSource);
  return nextSource;
 });
}

export async function syncRepository(repo: Row) {
 return locked(repo.id, async () => {
  const extraEnv = repo.source ? resolveGitExtraEnvForRemote(repo.source, repo.projectId) : undefined;
  await gitOutput(repo.path, ['fetch', '--no-tags', '--prune', 'origin', '+refs/heads/*:refs/remotes/source/*'], 2 * 1024 * 1024, 120000, extraEnv ? { extraEnv } : undefined);
  const refs = (await git(repo.path, 'for-each-ref', '--format=%(refname:strip=3) %(objectname)', '--end-of-options', 'refs/remotes/source')).split('\n').filter(Boolean);
  const diverged: string[] = [];
  for (const ref of refs) {
   const [name, sha] = ref.split(' ');
   if (name.startsWith('relay/')) continue;
   let old: string | undefined;
   try { old = await revision(repo, name); } catch {}
   if (old === sha) continue;
   if (old) {
    try {
     await git(repo.path, 'merge-base', '--is-ancestor', old, sha);
    } catch {
     try {
      await git(repo.path, 'merge-base', '--is-ancestor', sha, old);
      continue;
     } catch {
      diverged.push(name);
      continue;
     }
    }
   }
   await git(repo.path, 'update-ref', `refs/heads/${name}`, sha, old || '0'.repeat(40));
   emitBranchUpdated(repo.id, name);
  }
  put('repos', { id: repo.id, lastSync: new Date().toISOString(), diverged, error: null });
  return { diverged };
 });
}
