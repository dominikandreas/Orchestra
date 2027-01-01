import { stripVTControlCharacters } from 'node:util';

type Result = 'passed' | 'failed' | 'skipped';
type Test = { name: string; file: string; durationMs: number };
const limit = 20;
const slowest = (a: { durationMs: number }, b: { durationMs: number }) => b.durationMs - a.durationMs;

// Parse only retained output. Runner totals take precedence over individual lines
// because the beginning of a long log may have already been evicted.
export function parseTestSummary(output: string) {
 const log = stripVTControlCharacters(output.slice(-200_000));
 const counts = { passed: 0, failed: 0, skipped: 0 };
 const slowestTests: Test[] = [], failedTests: Test[] = [];
 const files = new Map<string, number>();
 function add(result: Result, name: string, file: string, ms: number) {
  counts[result]++;
  const durationMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const test = { name: name.trim().slice(0, 240), file: file.slice(0, 300), durationMs };
  if (result === 'failed' && failedTests.length < limit) failedTests.push(test);
  if (durationMs) {
   slowestTests.push(test);
   slowestTests.sort(slowest);
   if (slowestTests.length > limit) slowestTests.pop();
   if (file) files.set(test.file, (files.get(test.file) ?? 0) + durationMs);
  }
 }
 const attr = (tag: string, key: string) => new RegExp(`\\b${key}\\s*=\\s*['"]([^'"]*)['"]`).exec(tag)?.[1];
 if (/<test(?:case|suite)s?\b/.test(log)) {
  const cases = log.split(/<testcase\b/);
  for (const chunk of cases.slice(1)) {
   const tag = chunk.split('>', 1)[0];
   const body = tag.endsWith('/') ? '' : chunk.split('</testcase>', 1)[0];
   add(/<(failure|error)\b/.test(body) ? 'failed' : /<skipped\b/.test(body) ? 'skipped' : 'passed',
    attr(tag, 'name') || '', attr(tag, 'file') || attr(tag, 'classname') || '', Number(attr(tag, 'time')) * 1000);
  }
  if (cases.length === 1) {
   for (const [tag] of log.matchAll(/<testsuites?\b[^>]*>/g)) {
    if (!attr(tag, 'tests')) continue;
    const failed = (+attr(tag, 'failures')! || 0) + (+attr(tag, 'errors')! || 0);
    const skipped = +attr(tag, 'skipped')! || 0;
    counts.failed += failed;
    counts.skipped += skipped;
    counts.passed += Math.max(0, (+attr(tag, 'tests')! || 0) - failed - skipped);
    if (tag.startsWith('<testsuites')) break;
   }
  }
 } else {
  let file = '';
  const totals: Partial<typeof counts> = {};
  const lines = log.split(/\r?\n/);
  for (const [i, raw] of lines.entries()) {
   const line = raw.trim();
   const header = /^(.+\.[cm]?[jt]sx?):$/.exec(line);
   if (header) { file = header[1]; continue; }
   const summary = /^(?:(\d+) (pass|fail|skip|todo)\b|# (pass|fail|skip|skipped|todo)\s+(\d+))/.exec(line);
   if (summary) {
    const key = summary[2] || summary[3];
    const n = Number(summary[1] || summary[4]);
    if (key === 'todo') totals.skipped = (totals.skipped ?? 0) + n;
    else totals[key === 'pass' ? 'passed' : key === 'fail' ? 'failed' : 'skipped'] = n;
    continue;
   }
   const match = /^(?:\((pass|fail|skip|todo)\)|((?:not )?ok)\b(?:\s+\d+)?(?:\s+-)?)\s*(.*)/.exec(line);
   if (!match) continue;
   const status = match[1] || match[2];
   const skipped = /^(skip|todo)$/.test(status) || /#\s*(skip|todo)\b/i.test(match[3]);
   const timing = /(?:\[|#\s*time=)([\d.]+)(ms|s)\]?$/.exec(match[3]);
   const ms = timing ? +timing[1] * (timing[2] === 's' ? 1000 : 1)
    : match[2] ? Number(/duration_ms:\s*([\d.]+)/.exec(lines[i + 2] || '')?.[1]) : 0;
   add(skipped ? 'skipped' : /^(fail|not ok)$/.test(status) ? 'failed' : 'passed', match[3].slice(0, timing?.index), file, ms);
  }
  Object.assign(counts, totals);
 }
 const slowestFiles = Array.from(files, ([file, durationMs]) => ({ file, durationMs })).sort(slowest).slice(0, limit);
 return { ...counts, total: counts.passed + counts.failed + counts.skipped, slowestTests, slowestFiles, failedTests };
}
