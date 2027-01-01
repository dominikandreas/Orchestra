import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';
const {root} = await createTempRoot('observer-');
const {parseTestSummary}=await import("../src/server/test-summary.js");
const {db,put,get,event,encrypt} = await import('../src/server/store.js');
const {observerMetrics, listSessions, inspectSession, summarizeRecordForAgent} = await import('../src/server/agent-context-state.js');
const {recordActivity,recordToolCall,activity} = await import('../src/server/provider-activity.js');
afterAll(() => cleanupTempRoot(root,db));

const log = 'tests/foo.test.ts:\n(pass) test [123.45ms]\n(fail) bad [5ms]\nother.test.ts:\n(skip) skipped\n 1 pass\n 1 fail\n 1 skip';
test('bounded runner summaries and agent check record', () => {
 const t = parseTestSummary(log);
 assert.deepEqual([t.total,t.passed,t.failed,t.skipped],[3,1,1,1]);
 assert.deepEqual(t.slowestFiles,[{file:'tests/foo.test.ts',durationMs:128.45}]);
 assert.equal(t.slowestTests[0].name,'test');
 assert.equal(t.failedTests[0].name,'bad');
 const timing = {startedAt:'2020-01-01',finishedAt:'2020-01-02',durationMs:86400000,testSummary:t};
 const check = put('checks',{...timing,log});
 const record = summarizeRecordForAgent('check',check.id) as any;
 for (const [key,value] of Object.entries(timing)) assert.deepEqual(record[key],value);
 const many = parseTestSummary('(fail) broken [1ms]\n'.repeat(100)+' 112 fail');
 assert.equal(many.total,112);
 assert.equal(many.failedTests.length,20);
 assert.equal(many.slowestTests.length,20);
 const tap = parseTestSummary('TAP version 13\nok 1 - first # time=1ms\nnot ok 2 - second\nok 3 - last # SKIP\n1..3');
 assert.deepEqual([tap.passed,tap.failed,tap.skipped,tap.failedTests[0].name],[1,1,1,'second']);
 const junit = parseTestSummary('<testsuite><testcase name="a" time="1.5" file="x"/><testcase name="b"><failure/></testcase><testcase name="c"><skipped/></testcase></testsuite>');
 assert.deepEqual([junit.passed,junit.failed,junit.skipped,junit.slowestTests[0].durationMs],[1,1,1,1500]);
});

test('provider-independent telemetry retains connection attribution through fallback and terminal writes', () => {
 for (const kind of ['jobs','workspaceTurns'] as const) {
  const now=Date.now();
  const {id}=put(kind,{status:'running',created:new Date(now-3000).toISOString(),started:new Date(now-2000).toISOString(),provider:'anthropic',model:'a'});
  recordActivity(kind,id,id,{input:1,output:2,cacheRead:3,cacheWrite:4});
  recordToolCall(kind,id);
  put(kind,{id,provider:'google',model:'b',fallbackAttempts:[{}]});
  recordActivity(kind,id,'other',{input:8,totalTokens:12});
  const row=put(kind,{id,status:'completed',finished:new Date(now).toISOString()});
  assert.deepEqual(row.telemetry,{provider:'google',model:'b',inputTokens:9,outputTokens:2,cacheReadTokens:3,cacheWriteTokens:4,totalTokens:22,turnCount:2,toolCallCount:1,queueWaitMs:1000,durationMs:2000,fallbackHops:1});
  assert.deepEqual(row.tokensByConnection,{[id]:10,other:12});
  assert.equal(activity(id,now).window7dTokens,10);
 }
});

test('metrics respect windows and repository scope; rank iterations, repairs, conflicts, churn and failures', () => {
 const projectId=put('projects',{}).id,repoId=put('repos',{projectId}).id;
 const scope={projectId,repoId};
 const changeId=put('changes',{...scope,diffStats:{touchedFiles:['x'],insertions:8}}).id;
 put('changePipelines',{...scope,changeId,stageCount:7,repairCycles:3});
 put('changeConflicts',{...scope,changeId,files:['x']});
 for (let i=0;i<2;i++) {
  const job=put('jobs',{...scope,changeId,status:'blocked',error:'route',provider:'a',model:'b'});
  recordActivity('jobs',job.id,'c',{input:7});
  put('checks',{changeId,status:'failed',durationMs:42,testSummary:parseTestSummary(log)});
 }
 put('jobs',{...scope,created:'2010-01-01'});
 put('jobs',{projectId,repoId:'other'});
 const sessionId=put('workspaceSessions',{projectId,scopeId:put('workspaceScopes',scope).id}).id;
 put('workspaceTurns',{sessionId,projectId});event(sessionId,'compaction',{});
 const m=observerMetrics({...scope,limit:1});
 assert.equal(m.changes.iterationOutliers[0].iterations,2);
 assert.equal(m.pipelines.repairCycleOutliers[0].repairCycles,3);
 assert.equal(m.jobs.count,2);assert.equal(m.jobs.byBlockReason.route,2);assert.equal(m.jobs.totalTokens.total,14);
 assert.equal(m.checks.trend[0].byStatus.failed,2);assert.equal(m.checks.frequentFailures[0].count,2);
 assert.equal(m.checks.slowestTests.length,1);assert.equal(m.checks.durationMs.average,42);
 assert.equal(m.conflicts.hotFiles[0].name,'x');assert.equal(m.changes.hotFiles[0].name,'x');
 assert.deepEqual(m.sessions,{count:1,turnCount:1,compactionCount:1});
 assert.equal(observerMetrics({...scope,until:'2010-01-02'}).jobs.count,1);
 assert.throws(()=>observerMetrics({since:'invalid'}));
});

test('session access is author/project scoped, rechecked and redacted before pagination truncation', () => {
 const projectId=put('projects',{}).id,other=put('projects',{}).id;
 const op=put('users',{role:'operator',projects:[projectId]}), admin=put('users',{role:'admin'});
 const own=put('workspaceSessions',{projectId,authorId:op.id});
 const privateSession=put('workspaceSessions',{projectId,authorId:admin.id});
 const outside=put('workspaceSessions',{projectId:other,authorId:op.id,conversationScope:'setup'});
 const shared=['observer','setup'].map(conversationScope=>put('workspaceSessions',{projectId,conversationScope,authorId:admin.id}));
 const secret='configured-secret-value';
 event(own.id,'user',{text:'x'.repeat(1999)+secret});event(own.id,'tool',{name:'foo',args:{private:'hidden'}});
 event(own.id,'result',{text:secret});event(own.id,'compaction',{});
 put('connections',{secret:encrypt({key:secret})});
 const list=listSessions(op);
 assert.deepEqual(new Set(list.sessions.map((s:any)=>s.id)),new Set([own.id,...shared.map(s=>s.id)]));
 assert.equal(list.sessions.find((s:any)=>s.id===own.id).messageCount,2);
 for (const s of [outside,privateSession]) {
  assert.throws(()=>inspectSession(op,{sessionId:s.id}));
  assert.equal(inspectSession(admin,{sessionId:s.id}).session.id,s.id);
 }
 const first=inspectSession(op,{sessionId:own.id,limit:2});
 assert.equal(first.hasMore,true);assert.equal(first.messages[0].text.length,2000);
 assert.ok(first.messages[0].text.endsWith('['));assert.ok(!JSON.stringify(first).includes('hidden'));
 assert.equal(inspectSession(op,{sessionId:own.id,offset:2}).messages[0].text,'[REDACTED]');
 put('users',{id:op.id,projects:[]});
 assert.throws(()=>inspectSession(get('users',op.id)!,{sessionId:own.id}));
});
