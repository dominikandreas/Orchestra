import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';
const { root } = await createTempRoot('orchestra-mcp-');
const s = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const { createSession, workspaceTools } = await import('../src/server/workspace-runtime.js');
const { createAgyToolBridge } = await import('../src/server/agy-bridge.js');
const app = await createApp();
afterAll(async () => { await app.close(); await cleanupTempRoot(root, s.db); });
const project = s.put('projects', { name: 'Allowed' });
const other = s.put('projects', { name: 'Out of scope' });
const owner = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Owner');
const operator = s.redeemInvite(s.issueInvite(undefined, 'operator', [project.id]).token, 'Operator');
const device = s.all('devices').find(d => d.userId === owner.user.id)!;
const tokens = '/api/mcp/tokens';
function request(token: string, method: 'GET'|'POST'|'PATCH'|'DELETE', url: string, payload?: object) {
  return app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
}
async function issue(capabilityProfile = 'observer', author = owner, scope = project.id) {
  const res = await request(author.token, 'POST', tokens, { label:'Client', scope, capabilityProfile });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}
const rpc = (token: string, method = 'ping', params = {}) => request(token, 'POST', '/api/mcp', {jsonrpc:'2.0', id:1, method, params});
async function call(token: string, name: string, args = {}) {
  return (await rpc(token,'tools/call',{name, arguments:args})).json();
}
const unsafe = ['bash','write_file','spawn_agent','request_admin_action','start_job','merge_change','close_change','delete_change','deploy_app','redeploy_app','external_deploy_action'];
function checkProfile(names: string[], profile: string) {
  assert.ok(names.includes('project_state'));
  for (const name of ['propose_finding','list_findings','update_finding']) assert.ok(names.includes(name),name);
  assert.equal(names.includes('save_project_knowledge'), profile !== 'observer');
  if (profile !== 'orchestrator') for (const n of unsafe) assert.ok(!names.includes(n), n);
  else assert.ok(names.includes('merge_change'));
}

test('agent CRUD applies live profile to Pi and Agy', async () => {
  const agent = (await request(owner.token,'POST','/api/agents',{ name:'Scout', instructions:'Inspect', projectId:project.id, capabilityProfile:'observer' })).json();
  assert.equal(agent.capabilityProfile,'observer');
  const conn = s.put('connections',{provider:'agy', ownerId:owner.user.id, status:'connected'});
  const selection = {connectionId:conn.id, model:'gemini-3.8-flash-low'};
  const session = createSession(owner.user.id,device.id,project.id,{agentId:agent.id,...selection});
  const turn = s.put('workspaceTurns',{sessionId:session.id, projectId:project.id, authorId:owner.user.id, deviceId:device.id, ...selection, allowEdits:true, status:'running'});
  for (const capabilityProfile of ['orchestrator','steward','observer'] as const) {
    const updated = await request(owner.token,'PATCH',`/api/agents/${agent.id}`,{capabilityProfile});
    assert.equal(updated.json().capabilityProfile,capabilityProfile);
    const tools = workspaceTools(turn,undefined,new AbortController().signal);
    checkProfile(tools.map(t=>t.name),capabilityProfile);
    const bridge = await createAgyToolBridge({ tools:[...tools,{name:'bash',description:'test',parameters:{},execute:async()=>({content:[]})}], capabilityProfile });
    try { checkProfile(bridge.toolNames,capabilityProfile); } finally { await bridge.close(); }
    if (capabilityProfile === 'observer') {
      await assert.rejects(tools.find(t=>t.name==='update_memory')!.execute('id',{path:'MEMORY.md'}),/Private agent/);
    }
  }
});

test('stateless protocol, scoped read results, redaction and audit', async () => {
  const {token,id} = await issue();
  s.put('projects',{id:project.id,description:token});
  assert.equal((await rpc(token,'initialize',{protocolVersion:'2025-03-26'})).json().result.protocolVersion,'2025-03-26');
  assert.equal((await request(token,'POST','/api/mcp',{jsonrpc:'2.0',method:'notifications/initialized'})).statusCode,202);
  assert.deepEqual((await rpc(token)).json().result,{});
  for (const method of ['GET','DELETE'] as const) assert.equal((await request(token,method,'/api/mcp')).statusCode,405);
  assert.equal((await rpc(token,'unknown')).json().error.code,-32601);
  for (const name of ['project_state','workspace_state','project_metrics','workspace_metrics','list_sessions']) {
    const {result} = await call(token,name);
    assert.ok(!result.isError,name);
    const text = result.content[0].text;
    assert.ok(!text.includes(other.id) && !text.includes(token));
    if (name==='project_state') assert.match(text,/REDACTED/);
  }
  assert.ok((await call(token,'workspace_metrics',{projectId:other.id})).result.isError);
  assert.ok(s.all('audit').some(a=>a.action==='mcp.tool.call' && a.target===`${id}:project_state`));
});

test('HTTP projection denies forbidden calls as well as hiding names',async()=>{
  for (const profile of ['observer','steward','orchestrator']) {
    const {token} = await issue(profile,operator);
    const names = (await rpc(token,'tools/list')).json().result.tools.map((t:any)=>t.name);
    checkProfile(names,profile);
    const blocked = ['bash','write_file','spawn_agent','update_memory','get_project_setup','request_admin_action'];
    if (profile !== 'orchestrator') blocked.push(...unsafe);
    if (profile === 'observer') blocked.push('steer_job','save_project_knowledge','create_skill');
    for (const name of blocked) {
      assert.ok(!names.includes(name));
      assert.equal((await call(token,name)).error.code,-32602);
    }
  }
});

test('hashed token management and live RBAC',async()=>{
  for (const raw of ['', 'invalid',owner.token]) assert.equal((await rpc(raw)).statusCode,401);
  for (const scope of [other.id,'__global__']) assert.equal((await request(operator.token,'POST',tokens,{scope,label:'x'})).statusCode,403);
  const global = await issue('observer',owner,'__global__');
  const {token,id} = await issue('observer',operator);
  assert.equal(s.get('mcpTokens',id)?.hash,s.hash(token));
  assert.equal((await request(token,'GET',tokens)).statusCode,401);
  assert.equal((await rpc(token)).statusCode,200);
  const list = await request(operator.token,'GET',tokens);
  assert.ok(!list.body.includes(token) && !list.body.includes(s.hash(token)) && !list.body.includes(global.id));
  assert.ok(list.json().find((t:any)=>t.id===id).lastUsedAt);
  assert.equal((await request(operator.token,'DELETE',`${tokens}/${global.id}`)).statusCode,404);
  for (const patch of [{disabled:true},{projects:[]}]) {
    s.put('users',{id:operator.user.id,...patch});
    assert.equal((await rpc(token)).statusCode,403);
    s.put('users',{...operator.user,disabled:false});
  }
  s.put('mcpTokens',{id:global.id,expiresAt:new Date(0).toISOString()});
  assert.equal((await rpc(global.token)).statusCode,401);
  assert.equal((await request(operator.token,'DELETE',`${tokens}/${id}`)).statusCode,200);
  assert.equal((await rpc(token)).statusCode,401);
  for (const action of ['create','revoke']) assert.ok(s.all('audit').some(a=>a.action===`mcp.token.${action}` && a.target===id));
});

test('project-bound administrator cannot read other sessions or global releases; global scope follows admin role', async () => {
  const foreign = s.put('workspaceSessions',{projectId:other.id,authorId:owner.user.id,title:'Private'});
  const release = s.put('releases',{status:'ready'});
  const local = await issue();
  assert.ok((await call(local.token,'inspect_session',{sessionId:foreign.id})).result.isError);
  for (const name of ['list_sessions','check_jobs']) {
    const {result} = await call(local.token,name);
    assert.ok(!result.isError && !result.content[0].text.includes(foreign.id) && !result.content[0].text.includes(release.id));
  }
  const global = await issue('observer',owner,'__global__');
  assert.ok((await call(global.token,'list_sessions')).result.content[0].text.includes(foreign.id));
  s.put('users',{id:owner.user.id,role:'operator'});
  try { assert.equal((await rpc(global.token)).statusCode,403); }
  finally { s.put('users',owner.user); }
});

test('invalid inputs and cross-origin requests are rejected', async () => {
  const {token} = await issue();
  const invalid = await request(owner.token,'POST',tokens,{scope:project.id,label:'x',capabilityProfile:'superuser'});
  assert.equal(invalid.statusCode,400);
  assert.equal((await call(token,'inspect_session',{sessionId:1})).error.code,-32602);
  const headers = {authorization:`Bearer ${token}`};
  const malformed = await app.inject({method:'POST',url:'/api/mcp',headers:{...headers,'content-type':'application/json'},payload:'{'});
  assert.equal(malformed.json().error.code,-32700);
  const payload = {jsonrpc:'2.0',id:1,method:'ping'};
  assert.equal((await app.inject({method:'POST',url:'/api/mcp',headers:{...headers,origin:'https://example.org'},payload})).statusCode,403);
  assert.equal((await app.inject({method:'POST',url:'/api/mcp',headers,payload:{...payload,padding:'x'.repeat(262144)}})).statusCode,413);
});

test('stewards can curate only within their token scope', async () => {
  const {token} = await issue('steward');
  const skill = {name:'Scoped triage', content:'Check the failing tests.'};
  for (const projectId of ['', other.id]) {
    assert.ok((await call(token,'create_skill',{...skill,projectId})).result.isError);
  }
  assert.ok(!(await call(token,'create_skill',skill)).result.isError);
  const saved = s.all('resources').filter(r=>r.name===skill.name);
  assert.deepEqual(saved.map(r=>r.projectId),[project.id]);
});
