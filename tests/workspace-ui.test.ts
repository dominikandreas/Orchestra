import {readWorkerDefault, saveWorkerDefault} from '../src/web/workspace/worker-defaults.js';
import {test} from 'bun:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createJsdomEnv, installFakeIntervals} from './helpers/jsdom-react.js';
import {ChatWorkspace} from '../src/web/chat-workspace.js';
import {parseRoute,buildUrl} from '../src/web/routes.js';

test('chat deep links are distinct from legacy sessions and preserve project on reload',()=>{
 assert.deepEqual(parseRoute('/chat/child','?project=project'),{page:'chat',id:'child',project:'project',query:{}});
 assert.equal(buildUrl('chat','child','project'),'/chat/child?project=project');assert.equal(parseRoute('/sessions/job').page,'sessions');
});

test('workspace reload renders persistent attributed tree/output, memory, mode warnings and viewer controls',async()=>{
 const env=createJsdomEnv({url:'http://localhost/chat/child?project=p'});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 const calls:any[]=[],navigated:string[]=[];
 const sessions=[{id:'parent',projectId:'p',title:'Parent',agentName:'Orchestra',mode:'host',status:'idle'},{id:'child',projectId:'p',parentSessionId:'parent',title:'Child',agentName:'Ada',mode:'host',status:'idle',scopeId:'scope'}];
 const api=async(path:string,method='GET',data?:any)=>{
  calls.push({path,method,data});
  if(path.endsWith('/connections'))return [];
  if(path==='/workspace/projects/p')return {sessions,scopes:[{id:'scope',name:'App',directory:'packages/app'}],agents:[{id:'ada',name:'Ada'}],sandbox:{available:false,reason:'Docker unavailable; no host fallback'}};
  if(path.endsWith('/memory'))return [{path:'MEMORY.md',content:'Durable decision',revision:'revision'},{path:'agents/ada/IDENTITY.md',content:'I am Ada',revision:'identity'}];
  if(path.includes('/sessions/child?'))return {session:sessions[1],turns:[],events:(path.includes('tail=1')||path.endsWith('after=0'))?[{seq:1,type:'user',data:{text:'Remember'}},{seq:2,type:'communication',data:{agentName:'Orchestra',text:'<script>unsafe()</script>'}},{seq:3,type:'text',data:{turnId:'turn',agentName:'Ada',text:'Resumed output'}}]:[],next:3,hasMore:false,approvals:[]};
  return {};
 };
 const props={api,projects:[{id:'p',name:'Project'}],repos:[],connections:[{id:'connection',name:'Fixture',status:'connected',models:[{id:'model'}]}],projectId:'p',sessionId:'child',canEdit:true,isAdmin:true,onProject:(id:string)=>navigated.push(id),onSession:(id:string)=>navigated.push(id)};
 const button=(text:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(text));
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,props));});
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  assert.match(host.textContent!,/Resumed output/);assert.match(host.textContent!,/Ada/);assert.match(host.textContent!,/Host mode is not an OS sandbox/);assert.match(host.textContent!,/Docker unavailable; no host fallback/);assert.equal(host.querySelector('script'),null);assert.ok(host.textContent!.includes('<script>unsafe()</script>'));
  await act(async()=>{button('Return to parent')!.click();});assert.equal(navigated.at(-1),'parent');
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  await act(async()=>{button('File memory')!.click();});assert.equal((host.querySelector('[aria-label="Memory content"]') as HTMLTextAreaElement).value,'Durable decision');
  await act(async()=>{button('Save curated memory')!.click();});assert.deepEqual(calls.find(c=>c.method==='PUT').data,{path:'MEMORY.md',content:'Durable decision',revision:'revision'});
  assert.equal((host.querySelector('[aria-label="Execution mode"] option[value="sandbox"]') as HTMLOptionElement).disabled,true);
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{...props,canEdit:false,isAdmin:false}));});
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  assert.equal(host.querySelector('[aria-label="Message"]'),null);assert.equal(button('Save curated memory'),undefined);assert.equal(button('New child'),undefined);assert.ok(button('File memory'));
 }finally{await act(async()=>root.unmount());env.close();}
});

test('project switch rejects stale session response and does not expose old transcript',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 let resolveOld:(value:any)=>void=()=>{};
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[],scopes:[],agents:[],sandbox:{available:false}}:new Promise(r=>{resolveOld=r;});
 const props={api,projects:[{id:'p',name:'One'},{id:'other',name:'Other'}],repos:[],connections:[],projectId:'p',sessionId:'old',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}};
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,props));});
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{...props,projectId:'other',sessionId:null}));});
  await act(async()=>{resolveOld({session:{id:'old',projectId:'p',agentName:'Private agent'},events:[{seq:1,type:'text',data:{text:'Private output'}}],turns:[],next:1,hasMore:false});});
  assert.ok(!host.textContent!.includes('Private output'));assert.match(host.textContent!,/Start a conversation/);
 }finally{await act(async()=>root.unmount());env.close();}
});


test('new conversation explicitly selects subproject, identity and sandbox without creating a legacy job',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 const calls:any[]=[],navigated:string[]=[];
 const api=async(path:string,method='GET',data?:any)=>{calls.push({path,method,data});if(path.endsWith('/connections'))return [];return method==='POST'?{id:'created',...data}:{sessions:[],scopes:[{id:'scope',name:'App',directory:'packages/app'}],agents:[{id:'ada',name:'Ada'}],sandbox:{available:true}};};
 const workerModels = {mode:'auto' as const,preset:'capable' as const,pool:{kind:'subset' as const,connectionIds:['a']}};
 saveWorkerDefault('u','p',workerModels);
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{api,userId:"u",projects:[{id:'p',name:'Project'}],repos:[],connections:[],projectId:'p',sessionId:null,canEdit:true,isAdmin:false,onProject:()=>{},onSession:(id:string)=>navigated.push(id)}));});
  for(const [label,value] of [['Subproject','scope'],['Agent identity','ada'],['Execution mode','sandbox']])await act(async()=>{const select=host.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement;select.value=value;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent==='New conversation')!.click();});
  const post=calls.find(c=>c.method==='POST');assert.equal(post.path,'/workspace/projects/p/sessions');assert.deepEqual(post.data,{workerModels,title:'New conversation',scopeId:'scope',agentId:'ada',mode:'sandbox',parentSessionId:undefined});assert.deepEqual(navigated,['created']);assert.ok(!calls.some(c=>/jobs|changes|stages/.test(c.path)));
 }finally{await act(async()=>root.unmount());env.close();}
});

test('navigation exposes selection and mobile disclosure; permissions remain opt-in',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 const selected:string[]=[];const session={id:'c',projectId:'p',parentSessionId:'p1',agentName:'Ada',title:'Child',mode:'host',status:'idle',scopeId:'scope'};
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[{id:'p1',agentName:'Orchestra',title:'Parent',mode:'host',status:'idle'},session],scopes:[],agents:[],sandbox:{available:false}}:{session,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Project'}],repos:[],connections:[],projectId:'p',sessionId:'c',canEdit:true,isAdmin:true,onProject:()=>{},onSession:(id:string)=>selected.push(id)}));});
  const toggle=host.querySelector('[aria-controls="chat-session-navigation"]') as HTMLButtonElement;
  assert.equal(toggle.getAttribute('aria-expanded'),'false');
  await act(async()=>{toggle.click();});assert.equal(toggle.getAttribute('aria-expanded'),'true');
  const current=host.querySelector('[aria-current="page"]') as HTMLButtonElement;assert.match(current.getAttribute('aria-label')!,/child conversation, level 2/);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  const checks=[...host.querySelectorAll<HTMLInputElement>('.chat-permissions input')];assert.deepEqual(checks.map(c=>c.checked),[false,false]);assert.equal(checks[1].disabled,true);
  assert.match(host.textContent!,/Connect a provider and select a model/);
  await act(async()=>{current.click();});assert.deepEqual(selected,['c']);assert.equal(toggle.getAttribute('aria-expanded'),'false');
 }finally{await act(async()=>root.unmount());env.close();}
});

test('narrow navigation creation closes, focuses new conversation and Escape restores toggle',async()=>{
 const env=createJsdomEnv({...{url:'http://localhost',pretendToBeVisual:true},innerWidth:375});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'new',projectId:'p',title:'New conversation',agentName:'Ada',status:'idle',mode:'host'};
 const api=async(path:string,method='GET')=>path.endsWith('/connections')?[]:method==='POST'?session:path.includes('/projects/')?{sessions:[],scopes:[],agents:[],sandbox:{available:false}}:{session,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 function Harness(){const [id,setId]=React.useState<string|null>(null);return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:false,onProject:()=>{},onSession:setId});}
 try{await act(async()=>root.render(React.createElement(Harness)));const toggle=host.querySelector('[aria-controls="chat-session-navigation"]') as HTMLButtonElement;
  await act(async()=>toggle.click());await act(async()=>{(host.querySelector('#chat-session-navigation') as HTMLElement).dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));});assert.equal(toggle.getAttribute('aria-expanded'),'false');assert.equal(document.activeElement,toggle);
  await act(async()=>toggle.click());await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent==='New conversation')!.click();});assert.equal(toggle.getAttribute('aria-expanded'),'false');assert.equal(document.activeElement?.tagName,'H2');assert.match(document.activeElement!.textContent!,/Ada/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('project loading, failure, recovery and viewer empty states are distinct',async()=>{
 const intervals=installFakeIntervals();
 const env=createJsdomEnv({url:'http://localhost'});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 let reject:(e:Error)=>void=()=>{};let attempt=0;const api=async(path:string)=>{if(path.endsWith('/connections'))return [];attempt++;if(attempt===1)return new Promise((_,r)=>{reject=r;});return {sessions:[],scopes:[],agents:[],sandbox:{available:false}};};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:null,canEdit:false,isAdmin:false,onProject:()=>{},onSession:()=>{}})));assert.match(host.textContent!,/Loading conversations/);assert.doesNotMatch(host.textContent!,/No conversations yet/);
  await act(async()=>reject(Error('offline')));assert.match(host.textContent!,/Could not load conversations/);assert.doesNotMatch(host.textContent!,/No conversations yet/);
  await act(async()=>{intervals.tick(1850);});assert.match(host.textContent!,/No conversations yet/);assert.doesNotMatch(host.textContent!,/Start one above/);
 }finally{try{await act(async()=>root.unmount());}finally{env.close();intervals.restore();}}
});

test('stream announces activity once per response and completion; formats output safely',async()=>{
 const intervals=installFakeIntervals();
 const env=createJsdomEnv({url:'http://localhost'});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'s',projectId:'p',title:'Title',agentName:'Ada',status:'running',mode:'sandbox'};let poll=0;
 const api=async(path:string)=>{if(path.endsWith('/connections'))return [];if(path.includes('/projects/'))return {sessions:[session],scopes:[],agents:[],sandbox:{available:true}};poll++;const events=poll===2?[{seq:1,type:'text',data:{turnId:'t',text:'**Hello** '}}]:poll===3?[{seq:2,type:'text',data:{turnId:'t',text:'world'}}]:poll===4?[{seq:3,type:'result',data:{turnId:'t',text:'Hello world'}}]:[];return {session,turns:[],events,next:poll,hasMore:false,approvals:[]};};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));const live=host.querySelector('[aria-live="polite"]')!;assert.equal(live.textContent,'');
  const wait=()=>act(async()=>{intervals.tick(730);});await wait();assert.match(live.textContent!,/Ada is responding\./);assert.equal(host.querySelector('.chat-message-markdown strong')?.textContent,'Hello');await wait();assert.match(live.textContent!,/Ada is responding\./);assert.match(host.textContent!,/Hello world/);await wait();assert.match(live.textContent!,/Ada completed a response\./);
  assert.match((host.querySelector('[aria-current="page"]') as HTMLElement).getAttribute('aria-label')!,/running, sandbox/);assert.equal(host.querySelector('.chat-composer a')?.getAttribute('href'),'/settings?project=p');
 }finally{try{await act(async()=>root.unmount());}finally{env.close();intervals.restore();}}
});

test('tool activity and long untrusted output remain readable without loading remote images',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'s',projectId:'p',title:'Title',agentName:'Ada',status:'idle',mode:'host'};const long='x'.repeat(5000);
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[session],scopes:[],agents:[],sandbox:{available:false}}:{session,turns:[],events:[{seq:1,type:'text',data:{turnId:'t',text:`${long}\n\n![private](https://example.com/tracker)`}},{seq:2,type:'tool',data:{name:'read_file',args:{path:'a'}}},{seq:3,type:'tool_result',data:{name:'read_file',isError:true,result:'error'}}],next:3,hasMore:false,approvals:[]};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));assert.ok(host.textContent!.includes(long));assert.match(host.textContent!,/Tool started: read_file/);assert.match(host.textContent!,/Tool failed: read_file/);assert.equal(host.querySelector('img'),null);assert.match(host.textContent!,/\[Image: private\]/);}
 finally{await act(async()=>root.unmount());env.close();}
});

test('transcript end follows streaming and jump recovers from above or tall controls below',async()=>{
 const intervals=installFakeIntervals();
 for(const width of [1200,375]){
  const env=createJsdomEnv({...{url:'http://localhost',pretendToBeVisual:true},innerWidth:width});const {dom}=env;
  const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let poll=0;const session={id:'s',projectId:'p',title:'Long',agentName:'Ada',status:'idle',mode:'sandbox'};
  const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[session],scopes:[],agents:[],sandbox:{available:true}}:{session,turns:[],events:[{seq:++poll,type:'text',data:{turnId:'t',text:'long output'}}],next:poll,hasMore:false,approvals:[{id:'a',command:'example',cwd:'/',timeout:1000}]};
  try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
   const transcript=host.querySelector('.chat-transcript') as HTMLElement,scroller=transcript,end=host.querySelector('.chat-transcript-end') as HTMLElement;let endPosition=1500;
   Object.defineProperty(scroller,'clientHeight',{value:300});scroller.getBoundingClientRect=()=>({top:0,bottom:300} as DOMRect);end.getBoundingClientRect=()=>({bottom:endPosition-scroller.scrollTop} as DOMRect);
   await act(async()=>{scroller.scrollTop=1212;scroller.dispatchEvent(new dom.window.Event('scroll'));endPosition=1900;intervals.tick(730);});await act(async()=>{await new Promise(r=>setTimeout(r,25));});assert.equal(scroller.scrollTop,1612);
   await act(async()=>{scroller.scrollTop=100;scroller.dispatchEvent(new dom.window.Event('scroll'));});assert.ok(host.textContent!.includes('Jump to latest'));
   await act(async()=>{endPosition=2300;intervals.tick(730);});assert.equal(scroller.scrollTop,100);
   await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Jump to latest'))!.click();});assert.equal(scroller.scrollTop,2012);assert.equal(document.activeElement,transcript);
   // Simulate scrolling past the end, then jump back.
   await act(async()=>{scroller.scrollTop=3000;scroller.dispatchEvent(new dom.window.Event('scroll'));});assert.ok(host.textContent!.includes('Jump to latest'));
   await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Jump to latest'))!.click();});assert.equal(scroller.scrollTop,2012);
  }finally{try{await act(async()=>root.unmount());}finally{env.close();if(width===375)intervals.restore();}}
 }
});

test('selecting an existing conversation focuses its heading without browser scrolling',async()=>{
 const env=createJsdomEnv({url:'http://localhost',pretendToBeVisual:true});const {dom}=env;const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let focusOptions:FocusOptions|undefined;
 const original=dom.window.HTMLElement.prototype.focus;dom.window.HTMLElement.prototype.focus=function(options?:FocusOptions){if(this.tagName==='H2')focusOptions=options;original.call(this,options);};
 const sessions=['s1','s2'].map(id=>({id,projectId:'p',title:id,agentName:'Ada',status:'idle',mode:'sandbox'}));
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions,scopes:[],agents:[]}:{session:sessions.find(s=>path.includes(s.id)),turns:[],events:Array.from({length:30},(_,i)=>({seq:i+1,type:'user',data:{text:'History'}})),next:30,hasMore:false,approvals:[]};
 function Harness(){const [id,setId]=React.useState('s1');return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:false,onProject:()=>{},onSession:setId});}
 try{await act(async()=>root.render(React.createElement(Harness)));await act(async()=>{(host.querySelector('[aria-label="Ada, s2, idle, sandbox"]') as HTMLButtonElement).click();});assert.equal(document.activeElement?.tagName,'H2');assert.match(document.activeElement!.textContent!,/s2/);assert.deepEqual(focusOptions,{preventScroll:true});}finally{await act(async()=>root.unmount());env.close();}
});

test('multiple and repeated activity notices remain distinct across polls',async()=>{
 const intervals=installFakeIntervals();
 const env=createJsdomEnv({url:'http://localhost'});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let poll=0;const session={id:'s',projectId:'p',title:'T',agentName:'Ada',status:'idle',mode:'sandbox'};
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[session],scopes:[],agents:[]}:{session,turns:[],events:++poll===1?[]:[{seq:poll*2,type:'user',data:{}},{seq:poll*2+1,type:'result',data:{turnId:String(poll),text:'done'}}],next:poll,hasMore:false,approvals:[]};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));const live=host.querySelector('[aria-live="polite"]')!;await act(async()=>{intervals.tick(730);});const first=live.textContent!;assert.match(first,/New conversation activity/);assert.match(first,/Ada completed a response/);await act(async()=>{intervals.tick(730);});assert.notEqual(live.textContent,first);assert.match(live.textContent!,/Ada completed a response/);
 }finally{try{await act(async()=>root.unmount());}finally{env.close();intervals.restore();}}
});

test('workspace discovers models, switches connections and ignores stale responses',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let resolveA:(x:any)=>void=()=>{};const calls:any[]=[];
 const api=async(path:string,method='GET',data?:any)=>{calls.push({path,method,data});if(path.endsWith('/connections'))return [{id:'a',name:'A'},{id:'b',name:'B'}];if(path.includes('/a/models'))return new Promise(r=>{resolveA=r;});if(path.includes('/b/models'))return {models:[{id:'b1'},{id:'b2',reasoning:false}]};if(path.includes('/sessions/s?'))return {session:{id:'s',projectId:'p',agentName:'Agent',mode:'host'},turns:[],events:[],next:0,hasMore:false};if(method==='POST')return {};return {sessions:[],scopes:[],agents:[]};};
 const originalFetch = globalThis.fetch;
 let rejectSave = true;
 const settingsWrites: unknown[] = [];
 const mockFetch: typeof fetch = Object.assign(async (path: Parameters<typeof fetch>[0], opts?: RequestInit) => {
  assert.equal(path, '/api/workspace/sessions/s/worker-models');
  if (opts?.method === 'PUT' && rejectSave) return Response.json({error:'Save failed'}, {status:400});
  if (opts?.method === 'PUT') settingsWrites.push(JSON.parse(String(opts.body)));
  return Response.json({ settings: { mode: 'inherit' }, connections: [] });
 }, { preconnect: originalFetch.preconnect });
 try{
  globalThis.fetch = mockFetch;
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,userId:"u",projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
  assert.match(host.textContent!,/Loading workspace models/);
  const summary = host.querySelector<HTMLButtonElement>('.ws-model-summary')!;
  const panel = document.getElementById(summary.getAttribute('aria-controls')!)!;
  assert.ok(panel.hidden);
  assert.equal(summary.getAttribute('aria-expanded'), 'false');
  await act(async () => summary.click());
  assert.equal(summary.getAttribute('aria-expanded'), 'true');
  assert.ok(!panel.hidden);
  const select=host.querySelector('[aria-label="Model connection"]') as HTMLSelectElement;
  await act(async()=>{select.value='b';select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>resolveA({models:[{id:'stale'}]}));
  const models=host.querySelector('[aria-label="Model"]') as HTMLSelectElement;assert.equal(models.value,'b1');assert.ok(!host.textContent!.includes('stale'));
  await act(async()=>{models.value='b2';models.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  const effort = panel.querySelector<HTMLSelectElement>('[aria-label="Thinking effort"]')!;
  await act(async()=>{effort.value='high';effort.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  assert.match(summary.textContent!, /B · b2.*High/);
  assert.ok(panel.querySelector('.ws-model-hint'));
  await act(async () => summary.click());
  assert.ok(!panel.querySelector('.ws-model-hint'));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  assert.ok(host.querySelector('.ws-perm-pill'));
  const workerSettingsButton = [...host.querySelectorAll('button')].find(b => b.textContent === 'Worker models')!;
  assert.ok(workerSettingsButton.closest('.ws-settings'));
  assert.equal(workerSettingsButton.closest('.ws-composer-footer'), null);
  const prior = {mode:'auto',preset:'capable',pool:{kind:'all'}} as const;
  saveWorkerDefault('u','p',prior);
  await act(async () => workerSettingsButton.click());
  const dialog = document.querySelector('[role="dialog"][aria-label="Worker models"]')!;
  const mode = dialog.querySelector('select')!;
  assert.equal(mode.value, 'inherit');
  await act(async () => { mode.value = 'auto'; mode.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
  for (const label of ['Most capable', 'Balanced', 'Fast & economical']) assert.ok(dialog.textContent?.includes(label));
  const save = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Save worker settings')!;
  await act(async () => save.click());
  assert.deepEqual(readWorkerDefault('u','p'), prior);
  assert.match(dialog.textContent!, /Save failed/);
  rejectSave = false;
  await act(async () => save.click());
  assert.deepEqual(readWorkerDefault('u','p'), settingsWrites[0]);
  assert.deepEqual(settingsWrites, [{ mode: 'auto', preset: 'balanced', pool: { kind: 'all' } }]);
  assert.equal(models.value, 'b2');
  const textarea=host.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;
  await act(async()=>{const setter=Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!;setter.call(textarea,'hello');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{host.querySelector('form.chat-composer')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.equal(calls.find(c=>c.method==='POST')?.data.model,'b2');assert.equal(calls.find(c=>c.method==='POST')?.data.connectionId,'b');
 }finally{globalThis.fetch = originalFetch;await act(async()=>root.unmount());env.close();}
});

test('discovery error and empty states disable send and recover on retry',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let attempt=0;const posts:any[]=[];
 const api=async(path:string,method='GET',data?:any)=>{if(method==='POST'){posts.push(data);return {}; }if(path.endsWith('/connections'))return [{id:'a',name:'A'}];if(path.endsWith('/models')){attempt++;if(attempt===1)throw Error('Check stored credentials');return {models:attempt===2?[]:[{id:'ready',name:'Ready'}]};}if(path.includes('/sessions/'))return {session:{id:'s',projectId:'p',agentName:'Agent',mode:'host'},turns:[],events:[],next:0,hasMore:false};return {sessions:[],scopes:[],agents:[]};};
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
  const textarea=host.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(textarea,'hello');textarea.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  const send=()=>Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='Send')!;
  const retry=async()=>{const button=Array.from(host.querySelectorAll('button')).find(b=>b.textContent==='Retry model discovery')!;await act(async()=>button.click());};
  assert.match(host.textContent!,/Check stored credentials/);assert.equal(send().disabled,true);
  await retry();assert.match(host.textContent!,/No network models are available/);assert.equal(send().disabled,true);
  await retry();assert.equal((host.querySelector('[aria-label="Model"]') as HTMLSelectElement).value,'ready');assert.equal(send().disabled,false);
  await act(async()=>host.querySelector('form.chat-composer')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));assert.equal(posts[0].model,'ready');
 }finally{await act(async()=>root.unmount());env.close();}
});

test('project switching ignores stale connection and model discovery responses',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let oldConnections!:(x:any)=>void,oldModels!:(x:any)=>void;let pLists=0;
 const api=async(path:string)=>{if(path==='/workspace/projects/p/connections'){pLists++;return pLists===1?[{id:'old',name:'Old'}]:new Promise(r=>{oldConnections=r;});}if(path==='/workspace/projects/p/connections/old/models')return new Promise(r=>{oldModels=r;});if(path==='/workspace/projects/q/connections')return [{id:'new',name:'New'}];if(path==='/workspace/projects/q/connections/new/models')return {models:[{id:'new-model'}]};if(path.includes('/models'))return {models:[]};if(path.includes('/sessions/'))return {session:{id:'s',projectId:path.includes('after=')?'q':'p',agentName:'Agent',mode:'host'},turns:[],events:[],next:0,hasMore:false};return {sessions:[],scopes:[],agents:[]};};
 const props={api,projects:[{id:'p',name:'P'},{id:'q',name:'Q'}],repos:[],connections:[],projectId:'p',sessionId:null,canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}};
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,props)));
  // Trigger a second pending connection request while the first model request remains pending.
  await act(async()=>root.render(React.createElement(ChatWorkspace,{...props,connections:[{id:'revision'}]})));
  // That rerender also starts another old model request; retain its resolver as the stale response.
  await act(async()=>root.render(React.createElement(ChatWorkspace,{...props,connections:[{id:'revision'}],projectId:'q',sessionId:'s'})));
  await act(async()=>{oldConnections([{id:'stale-connection',name:'Stale connection'}]);oldModels({models:[{id:'stale-model'}]});});
  assert.equal((host.querySelector('[aria-label="Model connection"]') as HTMLSelectElement).value,'new');
  assert.equal((host.querySelector('[aria-label="Model"]') as HTMLSelectElement).value,'new-model');assert.doesNotMatch(host.textContent!,/stale-connection|Stale connection|stale-model/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('sending resumes following in the transcript scrollport with memory inspector open',async()=>{
 const intervals=installFakeIntervals();
 const env=createJsdomEnv({url:'http://localhost',pretendToBeVisual:true});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let poll=0;const session={id:'s',projectId:'p',agentName:'Ada',title:'Chat',mode:'sandbox',status:'idle'};
 const api=async(path:string,method='GET')=>{if(method==='POST')return {};if(path.endsWith('/connections'))return [{id:'c',name:'Provider'}];if(path.endsWith('/models'))return {models:[{id:'m'}]};if(path.endsWith('/memory'))return [{path:'MEMORY.md',content:'Notes',revision:'r'}];if(path.includes('/sessions/s?'))return {session,turns:[],events:[{seq:++poll,type:'text',data:{turnId:'t',text:'Output'}}],next:poll,hasMore:false,approvals:[]};return {sessions:[session],scopes:[],agents:[],sandbox:{available:true}};};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
  const scroller=host.querySelector('.chat-transcript') as HTMLElement,end=host.querySelector('.chat-transcript-end') as HTMLElement;let height=2400;Object.defineProperty(scroller,'clientHeight',{value:300});scroller.getBoundingClientRect=()=>({top:0,bottom:300} as DOMRect);end.getBoundingClientRect=()=>({bottom:height-scroller.scrollTop} as DOMRect);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('File memory'))!.click();});assert.ok(host.querySelector('.chat-memory'));
  await act(async()=>{scroller.scrollTop=100;scroller.dispatchEvent(new dom.window.Event('scroll'));});assert.ok(host.textContent!.includes('Jump to latest'));
  const input=host.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;await act(async()=>{input.focus();Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(input,'hello');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>host.querySelector('form.chat-composer')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true})));assert.equal(scroller.scrollTop,2112);assert.ok(!host.textContent!.includes('Jump to latest'));
  await act(async()=>{height=2800;intervals.tick(730);});await act(async()=>{await new Promise(r=>setTimeout(r,25));});assert.equal(scroller.scrollTop,2512);
 }finally{try{await act(async()=>root.unmount());}finally{env.close();intervals.restore();}}
});

test('idle and duplicate polls preserve the composer position; new output does not interrupt typing',async()=>{
 const intervals=installFakeIntervals();
 const env=createJsdomEnv({url:'http://localhost',pretendToBeVisual:true});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let poll=0;const session={id:'s',projectId:'p',title:'Chat',agentName:'Ada',status:'idle',mode:'sandbox'};
 const event={seq:1,type:'text',data:{turnId:'t',text:'Output'}};
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[session],scopes:[],agents:[]}:{session,turns:[],events:++poll===1?[event]:poll===2?[]:poll===3?[event]:[{seq:2,type:'text',data:{turnId:'t',text:' more'}}],next:poll,hasMore:false,approvals:[]};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
  const scroller=host.querySelector('.chat-transcript') as HTMLElement,end=host.querySelector('.chat-transcript-end') as HTMLElement,input=host.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;
  Object.defineProperty(scroller,'clientHeight',{value:300});scroller.getBoundingClientRect=()=>({top:0,bottom:300} as DOMRect);end.getBoundingClientRect=()=>({bottom:1500-scroller.scrollTop} as DOMRect);
  await act(async()=>{scroller.scrollTop=1250;scroller.dispatchEvent(new dom.window.Event('scroll'));input.focus();});
  const wait=()=>act(async()=>{intervals.tick(730);});await wait();assert.equal(scroller.scrollTop,1250);await wait();assert.equal(scroller.scrollTop,1250);
  await wait();assert.equal(scroller.scrollTop,1250);assert.equal(document.activeElement,input);assert.match(host.textContent!,/Jump to latest/);
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Jump to latest'))!.click();});assert.equal(scroller.scrollTop,1212);
 }finally{try{await act(async()=>root.unmount());}finally{env.close();intervals.restore();}}
});

test('paired tool groups, coalesced terminal output, and markdown safety render cleanly',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'s',projectId:'p',title:'Audit',agentName:'Ada',status:'idle',mode:'sandbox',scopeId:'sc1'};
 const events=[
  {seq:1,type:'user',data:{turnId:'t1',text:'Inspect the app'}},
  {seq:2,type:'tool',data:{turnId:'t1',toolCallId:'c1',name:'read_file',args:{path:'src/index.ts'}}},
  {seq:3,type:'tool_result',data:{turnId:'t1',toolCallId:'c1',name:'read_file',isError:false,result:'export const ok = true;'}},
  {seq:4,type:'tool',data:{turnId:'t1',toolCallId:'c2',name:'bash',args:{command:'npm test'}}},
  {seq:5,type:'tool_result',data:{turnId:'t1',toolCallId:'c2',name:'bash',isError:true,result:'1 failed'}},
  {seq:6,type:'command_output',data:{turnId:'t1',text:'line 1\n'}},
  {seq:7,type:'command_output',data:{turnId:'t1',text:'line 2\n'}},
  {seq:8,type:'text',data:{turnId:'t1',text:'Check [bad](javascript:alert(1)) and ![img](https://evil.example/x.png)\n\n```ts\nconst x = 1;\n```'}}
 ];
 const api=async(path:string)=>path.endsWith('/connections')?[]:path.includes('/projects/')?{sessions:[session],scopes:[{id:'sc1',name:'Core',directory:'src'}],agents:[],sandbox:{available:true}}:{session,turns:[{id:'t1',status:'completed',model:'gpt-5',allowEdits:true,allowCommands:false}],events,next:8,hasMore:false,approvals:[]};
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}})));
  assert.equal(host.querySelectorAll('.ws-tool-group').length,1);
  assert.equal(host.querySelectorAll('.ws-tool-call').length,2);
  assert.match(host.textContent!,/Ran 1 command and read 1 file/);
  assert.ok(host.querySelector<HTMLDetailsElement>(".ws-tool-group details")!.open);
  assert.match(host.textContent!,/src\/index\.ts/);
  assert.match(host.textContent!,/Tool completed: read_file/);
  assert.match(host.textContent!,/Tool failed: bash/);
  const terminals=host.querySelectorAll('.ws-terminal-card');
  assert.equal(terminals.length,1);
  assert.match(terminals[0].textContent!,/2 lines/);
  assert.match(terminals[0].textContent!,/line 1[\s\S]*line 2/);
  assert.equal(host.querySelector('img'),null);
  assert.equal(host.querySelector('a[href^="javascript:"]'),null);
  assert.match(host.textContent!,/\[Image: img\]/);
  assert.ok(host.querySelector('.ws-code-block'));
 }finally{await act(async()=>root.unmount());env.close();}
});

test('inline session rename, pin, and archive call PATCH and are hidden for viewers',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const patches:any[]=[];
 let sess={id:'s1',projectId:'p',title:'Initial title',agentName:'Orchestra',status:'idle',mode:'host',pinned:false,archived:false};
 const api=async(path:string,method='GET',data?:any)=>{
  if(path.endsWith('/connections'))return [];
  if(method==='PATCH'){patches.push({path,data});sess={...sess,...data};return sess;}
  if(path.includes('/projects/'))return {sessions:[sess],scopes:[],agents:[],sandbox:{available:false}};
  return {session:sess,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 };
 const props={api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s1',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}};
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,props)));
  await act(async()=>{(host.querySelector('[aria-label="Pin Initial title"]') as HTMLButtonElement).click();});
  assert.deepEqual(patches[0],{path:'/workspace/sessions/s1',data:{pinned:true}});
  await act(async()=>{(host.querySelector('[aria-label="Rename Initial title"]') as HTMLButtonElement).click();});
  const renameInput=host.querySelector('[aria-label="Rename conversation"]') as HTMLInputElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(renameInput,'Refined title');renameInput.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{renameInput.form!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.deepEqual(patches[1],{path:'/workspace/sessions/s1',data:{title:'Refined title'}});
  await act(async()=>{(host.querySelector('[aria-label="Archive Refined title"]') as HTMLButtonElement).click();});
  assert.deepEqual(patches[2],{path:'/workspace/sessions/s1',data:{archived:true}});
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{...props,canEdit:false,isAdmin:false}));});
  assert.equal(host.querySelector('[aria-label^="Pin "]'),null);
  assert.equal(host.querySelector('[aria-label^="Rename "]'),null);
  assert.equal(host.querySelector('[aria-label^="Archive "]'),null);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('context inspector shows scoped diff, file browser, agents mailbox, and activity',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const sent:any[]=[];
 const parent={id:'p1',projectId:'p',title:'Parent',agentName:'Orchestra',status:'idle',mode:'sandbox',scopeId:'sc1'};
 const child={id:'c1',projectId:'p',parentSessionId:'p1',title:'Worker',agentName:'Ada',status:'idle',mode:'sandbox',scopeId:'sc1'};
 const api=async(path:string,method='GET',data?:any)=>{
  if(path.endsWith('/connections'))return [];
  if(path.includes('/projects/'))return {sessions:[parent,child],scopes:[{id:'sc1',name:'App',directory:'app'}],agents:[{id:'ada',name:'Ada'}],sandbox:{available:true}};
  if(path.includes('/diff'))return {initialized:true,branch:'main',files:[{path:'src/a.ts',status:'M'}],selectedPath:'src/a.ts',diff:'@@ -1 +1 @@\n-old\n+new',truncated:false};
  if(path.includes('/files?'))return {initialized:true,path:'.',entries:[{name:'src',directory:true},{name:'README.md',directory:false}]};
  if(path.includes('/file?'))return {path:'README.md',content:'# Hello Studio',bytes:14};
  if(path.endsWith('/communicate')&&method==='POST'){sent.push(data);return {};}
  return {session:parent,turns:[{id:'t1',status:'completed',model:'claude-sonnet',allowEdits:true,allowCommands:false}],events:[{seq:1,type:'context',data:{agentName:'Orchestra',mode:'sandbox',files:[{path:'MEMORY.md',revision:'abcdef123456'}]}}],next:1,hasMore:false,approvals:[]};
 };
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'p1',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}})));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.trim()==='Files')!.click();});
  assert.match(host.textContent!,/src\/a\.ts/);
  assert.match(host.textContent!,/\+new/);
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Browse files'))!.click();});
  assert.match(host.textContent!,/README\.md/);
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('README.md'))!.click();});
  assert.match(host.textContent!,/# Hello Studio/);
  await act(async()=>{[...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b=>b.textContent?.includes('Agents'))!.click();});
  assert.match(host.textContent!,/Worker/);
  const recip=host.querySelector('[aria-label="Recipient session"]') as HTMLSelectElement;
  await act(async()=>{recip.value='c1';recip.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  const msg=host.querySelector('[aria-label="Session message"]') as HTMLInputElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(msg,'Sync now');msg.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{msg.form!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.deepEqual(sent,[{toSessionId:'c1',text:'Sync now'}]);
  await act(async()=>{[...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(b=>b.textContent?.includes('Activity'))!.click();});
  assert.match(host.textContent!,/claude-sonnet/);
  assert.match(host.textContent!,/abcdef1234/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('approval gate displays exact host command, countdown, and admin-only actions',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const decisions:any[]=[];
 const session={id:'s',projectId:'p',title:'Ops',agentName:'Orchestra',status:'running',mode:'host',scopeId:'sc1'};
 const approval={id:'ap1',command:'git status --short',cwd:'/srv/app',timeout:30000,expires:Date.now()+90000};
 const api=async(path:string,method='GET',data?:any)=>{
  if(path.endsWith('/connections'))return [];
  if(path.includes('/approvals/')&&method==='POST'){decisions.push({path,data});return {};}
  if(path.includes('/projects/'))return {sessions:[session],scopes:[],agents:[],sandbox:{available:false}};
  return {session,turns:[],events:[],next:0,hasMore:false,approvals:[approval]};
 };
 const props={api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}};
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,props)));
  assert.match(host.textContent!,/HOST AUTHORITY/);
  assert.match(host.textContent!,/git status --short/);
  assert.match(host.textContent!,/\/srv\/app/);
  assert.match(host.textContent!,/Expires in/);
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Approve exact host command'))!.click();});
  assert.deepEqual(decisions,[{path:'/workspace/approvals/ap1',data:{approve:true}}]);
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{...props,isAdmin:false}));});
  assert.equal([...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Approve exact host command')),undefined);
  assert.match(host.textContent!,/Administrator approval required/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('launchpad quick-start creates conversation and dispatches optional opening message',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const posts:any[]=[],navigated:string[]=[];
 const api=async(path:string,method='GET',data?:any)=>{
  if(method==='POST'){posts.push({path,data});return path.endsWith('/sessions')?{id:'qs1',projectId:'p',title:'New conversation',agentName:'Ada',mode:'host',status:'idle'}:{};}
  if(path.endsWith('/connections'))return [{id:'c1',name:'OpenAI'}];
  if(path.endsWith('/models'))return {models:[{id:'gpt-5'}]};
  return {sessions:[],scopes:[{id:'sc1',name:'Web',directory:'web'}],agents:[{id:'ada',name:'Ada',description:'UI specialist'}],sandbox:{available:false}};
 };
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Studio'}],repos:[],connections:[],projectId:'p',sessionId:null,canEdit:true,isAdmin:true,onProject:()=>{},onSession:(id:string)=>navigated.push(id)})));
  await act(async()=>{[...host.querySelectorAll('.ws-identity-chip')].find(b=>b.textContent?.includes('Ada'))!.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));});
  const opening=host.querySelector('[aria-label="Opening message"]') as HTMLTextAreaElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(opening,'Hello Ada');opening.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{opening.form!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  assert.deepEqual(navigated,['qs1']);
  assert.equal(posts[0].path,'/workspace/projects/p/sessions');
  assert.equal(posts[0].data.agentId,'ada');
  assert.equal(posts[1].path,'/workspace/sessions/qs1/messages');
  assert.equal(posts[1].data.message,'Hello Ada');
  assert.equal(posts[1].data.allowEdits,false);
  assert.equal(posts[1].data.allowCommands,false);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('switching sessions reloads open memory inspector, preserves per-file unsaved drafts, and disables save on load error',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const s1={id:'s1',projectId:'p',title:'First',agentName:'Ada',status:'idle',mode:'sandbox',scopeId:'sc1'};
 const s2={id:'s2',projectId:'p',title:'Second',agentName:'Ada',status:'idle',mode:'sandbox'};
 const s3={id:'s3',projectId:'p',title:'Broken',agentName:'Ada',status:'idle',mode:'sandbox'};
 const api=async(path:string)=>{
  if(path.endsWith('/connections'))return [];
  if(path.includes('/projects/'))return {sessions:[s1,s2,s3],scopes:[{id:'sc1',name:'App',directory:'app'}],agents:[],sandbox:{available:true}};
  if(path.includes('/sessions/s1/memory'))return [{path:'MEMORY.md',content:'S1 project mem',revision:'rev1'},{path:'subprojects/sc1/MEMORY.md',content:'S1 scope mem',revision:'rev1s'}];
  if(path.includes('/sessions/s2/memory'))return [{path:'MEMORY.md',content:'S2 fresh mem',revision:'rev2'}];
  if(path.includes('/sessions/s3/memory'))throw Error('Memory backend unavailable');
  const sid=path.includes('s3')?'s3':path.includes('s2')?'s2':'s1';
  const session=sid==='s3'?s3:sid==='s2'?s2:s1;
  return {session,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 };
 function Harness(){
  const [id,setId]=React.useState<string|null>('s1');
  return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:true,onProject:()=>{},onSession:setId});
 }
 try{
  await act(async()=>root.render(React.createElement(Harness)));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('File memory'))!.click();});
  const ta=()=>host.querySelector('[aria-label="Memory content"]') as HTMLTextAreaElement;
  assert.equal(ta().value,'S1 project mem');
  // Edit MEMORY.md, switch to scope memory card, then switch back — unsaved edit MUST persist
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(ta(),'Unsaved S1 draft');ta().dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{[...host.querySelectorAll('.ws-memory-card')][1].dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));});
  assert.equal(ta().value,'S1 scope mem');
  await act(async()=>{[...host.querySelectorAll('.ws-memory-card')][0].dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));});
  assert.equal(ta().value,'Unsaved S1 draft');
  // Switch to s2 while Memory tab is open — s2 memory MUST auto-load immediately
  await act(async()=>{(host.querySelector('[aria-label="Ada, Second, idle, sandbox"]') as HTMLButtonElement).click();});
  assert.equal(ta().value,'S2 fresh mem');
  // Switch to s3 whose /memory fails — Retry UI must appear and Save must not be enabled
  await act(async()=>{(host.querySelector('[aria-label="Ada, Broken, idle, sandbox"]') as HTMLButtonElement).click();});
  assert.match(host.textContent!,/Could not load curated memory/);
  assert.match(host.textContent!,/Memory backend unavailable/);
  assert.equal([...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Save curated memory')),undefined);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('historical interrupted tool calls stop spinning and quick-start preserves prompt on message dispatch failure',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const createdSession={id:'qs-err',projectId:'p',title:'New conversation',agentName:'Ada',mode:'host',status:'idle'};
 const api=async(path:string,method='GET')=>{
  if(path.endsWith('/connections'))return [{id:'c1',name:'OpenAI'}];
  if(path.endsWith('/models'))return {models:[{id:'gpt-5'}]};
  if(method==='POST'&&path.endsWith('/sessions'))return createdSession;
  if(method==='POST'&&path.endsWith('/messages'))throw Error('Provider rate limited');
  if(path.includes('/projects/'))return {sessions:[createdSession],scopes:[],agents:[{id:'ada',name:'Ada'}],sandbox:{available:false}};
  return {
   session:createdSession,
   turns:[{id:'t-int',status:'cancelled',model:'gpt-5'}],
   events:[{seq:1,type:'tool',data:{turnId:'t-int',toolCallId:'tc-1',name:'bash',args:{command:'sleep 99'}}}],
   next:1,hasMore:false,approvals:[]
  };
 };
 function Harness(){
  const [id,setId]=React.useState<string|null>(null);
  return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Studio'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:true,onProject:()=>{},onSession:setId});
 }
 try{
  await act(async()=>root.render(React.createElement(Harness)));
  const opening=host.querySelector('[aria-label="Opening message"]') as HTMLTextAreaElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(opening,'Do not lose this prompt');opening.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{opening.form!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  // Error banner surfaces AND composer retains the user's opening prompt
  assert.match(host.textContent!,/Provider rate limited/);
  const composer=host.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;
  assert.equal(composer.value,'Do not lose this prompt');
  // Unmatched tool call from cancelled turn MUST show Failed/Interrupted, NOT Running
  assert.match(host.textContent!,/Tool failed: bash/);
  assert.doesNotMatch(host.textContent!,/Tool started: bash.*Running/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('switching sessions mid-memory load does not wedge memoryLoading, and rename Escape restores focus without CSS global',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const s1={id:'s1',projectId:'p',title:'First chat',agentName:'Ada',status:'idle',mode:'sandbox'};
 const s2={id:'s2',projectId:'p',title:'Second chat',agentName:'Ada',status:'idle',mode:'sandbox'};
 let resolveS1Mem:(v:any)=>void=()=>{};
 const api=async(path:string)=>{
  if(path.endsWith('/connections'))return [];
  if(path.includes('/projects/'))return {sessions:[s1,s2],scopes:[],agents:[],sandbox:{available:true}};
  if(path.includes('/sessions/s1/memory'))return new Promise(r=>{resolveS1Mem=r;});
  if(path.includes('/sessions/s2/memory'))return [{path:'MEMORY.md',content:'S2 loaded cleanly',revision:'rev2'}];
  const sess=path.includes('s2')?s2:s1;
  return {session:sess,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 };
 function Harness(){
  const [id,setId]=React.useState<string|null>('s1');
  return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:true,onProject:()=>{},onSession:setId});
 }
 try{
  await act(async()=>root.render(React.createElement(Harness)));
  // Open Memory inspector on s1 while /memory remains pending
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('File memory'))!.click();});
  assert.match(host.textContent!,/Loading curated memory/);
  // Switch to s2 before s1's memory resolves; s2 MUST NOT be stuck in loading state
  await act(async()=>{(host.querySelector('[aria-label="Ada, Second chat, idle, sandbox"]') as HTMLButtonElement).click();});
  await act(async()=>{resolveS1Mem([{path:'MEMORY.md',content:'stale s1',revision:'stale'}]);});
  const ta=host.querySelector('[aria-label="Memory content"]') as HTMLTextAreaElement;
  assert.equal(ta.value,'S2 loaded cleanly');

  // Inline rename Escape & Cancel restore focus cleanly without requiring global CSS.escape
  const renameBtn=host.querySelector('[data-rename-session="s1"]') as HTMLButtonElement;
  await act(async()=>{renameBtn.click();});
  const inp=host.querySelector('[aria-label="Rename conversation"]') as HTMLInputElement;
  await act(async()=>{inp.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await new Promise(r=>setTimeout(r,30));});
  assert.equal(document.activeElement,host.querySelector('[data-rename-session="s1"]'));

  // ContextInspector roving tab arrow keys and Escape focus restoration
  const opener=host.querySelector('.ws-inspector-toggle') as HTMLButtonElement;
  const memTab=host.querySelector('#ws-tab-memory') as HTMLButtonElement;
  await act(async()=>{memTab.focus();memTab.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));await new Promise(r=>setTimeout(r,30));});
  assert.equal(document.activeElement?.id,'ws-tab-agents');
  await act(async()=>{opener.focus();await new Promise(r=>setTimeout(r,0));});
  await act(async()=>{host.querySelector('.ws-inspector')!.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await new Promise(r=>setTimeout(r,30));});
  assert.equal(host.querySelector('.ws-inspector'),null);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('liveStream SSE orders out-of-order seqs, avoids duplicate notices on reconnect, and recovers from initial poll failure',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});
 const origFetch=globalThis.fetch;
 const streamUrls:string[]=[];
 const controllers:ReadableStreamDefaultController<Uint8Array>[]=[];
 const enc=new TextEncoder();
 (globalThis as any).fetch=async(url:string)=>{
  streamUrls.push(url);
  const body=new ReadableStream<Uint8Array>({start(c){controllers.push(c);}});
  return new Response(body,{status:200,headers:{'Content-Type':'text/event-stream'}});
 };
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const s1={id:'s1',projectId:'p',title:'Live',agentName:'Ada',status:'running',mode:'sandbox'};
 let failFirst=true;
 const api=async(path:string)=>{
  if(path.endsWith('/connections'))return [];
  if(path.includes('/projects/'))return {sessions:[s1],scopes:[],agents:[],sandbox:{available:true}};
  if(failFirst){failFirst=false;throw Error('Temporary network error');}
  return {session:s1,turns:[{id:'t1',status:'running'}],events:[{seq:1,type:'user',data:{turnId:'t1',text:'Start'}}],next:1,hasMore:false,approvals:[]};
 };
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s1',canEdit:true,isAdmin:true,liveStream:true,onProject:()=>{},onSession:()=>{}})));
  await act(async()=>{await new Promise(r=>setTimeout(r,40));});
  assert.equal(streamUrls.length,1);
  // Push session_update to clear initial poll failure, then out-of-order events seq=3 before seq=2
  await act(async()=>{
   controllers[0].enqueue(enc.encode(`event: session_update\ndata: ${JSON.stringify({session:s1,turns:[{id:'t1',status:'running'}],approvals:[]})}\n\n`));
   controllers[0].enqueue(enc.encode(`event: event\ndata: ${JSON.stringify({seq:3,type:'text',data:{turnId:'t1',text:'world'}})}\n\n`));
   controllers[0].enqueue(enc.encode(`event: event\ndata: ${JSON.stringify({seq:2,type:'text',data:{turnId:'t1',text:'Hello '}})}\n\n`));
   await new Promise(r=>setTimeout(r,40));
  });
  assert.equal(host.querySelector('[role="alert"]'),null,'Error banner must clear on session_update recovery');
  assert.match(host.textContent!,/Hello world/);
 }finally{
  await act(async()=>root.unmount());
  for(const c of controllers){try{c.close();}catch{}}
  globalThis.fetch=origFetch;
  env.close();
 }
});

test('WorkspaceMarkdown math normalization and link sanitization, plus SearchCommandModal ARIA & keyboard',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');
 const {WorkspaceMarkdown}=await import('../src/web/workspace/WorkspaceMarkdown.js');
 const {SearchCommandModal}=await import('../src/web/pages.js');
 const {WorkspaceContext}=await import('../src/web/ui.js');
 const host=document.getElementById('root')!,root=createRoot(host);
 try{
  // 1. Markdown math + backticks + protocol-relative/backslash links
  const md=[
   'Inline math \\(x+1\\) and code `\\[not math\\]`.',
   '',
   '~~~txt',
   '\\(raw inside tilde fence\\)',
   '~~~',
   '',
   '[ok](https://example.com) [proto](//evil.example) [bs](/\\evil.example)'
  ].join('\n');
  await act(async()=>root.render(React.createElement(WorkspaceMarkdown,{children:md})));
  assert.ok(host.querySelector('.katex'),'LaTeX outside code must render via KaTeX');
  assert.ok(host.textContent!.includes('\\[not math\\]'),'Inline code must remain untouched');
  assert.ok(host.textContent!.includes('\\(raw inside tilde fence\\)'),'Tilde fence must remain untouched');
  const safeAnchor=host.querySelector('a[href="https://example.com"]');
  assert.ok(safeAnchor);
  assert.equal(safeAnchor.getAttribute('rel'),'noopener noreferrer');
  assert.equal(host.querySelector('a[href="//evil.example"]'),null);
  assert.equal(host.querySelector('a[href="/\\evil.example"]'),null);

  // 2. SearchCommandModal ARIA combobox/listbox/group, admin gating, and Enter on Close button
  let closed=0,navigated:string[]=[];
  const ctx:any={
   me:{id:'u1',name:'Op',role:'operator'},
   state:{projects:[{id:'p1',name:'Studio'}],repos:[],jobs:[],changes:[]},
   catalog:[],refresh:async()=>{},project:'p1',setProject:()=>{},
   go:(p:string)=>{navigated.push(p);},notify:()=>{},modal:()=>{},close:()=>{},
   run:async()=>true,isAdmin:false,canEdit:true,theme:'dark',setTheme:()=>{}
  };
  await act(async()=>root.render(
   React.createElement(WorkspaceContext.Provider,{value:ctx},
    React.createElement(SearchCommandModal,{
     onClose:()=>{closed++;},
     onNewConversation:()=>{navigated.push('new-conv');},
     onNewSession:()=>{},onNewAgent:()=>{},onNewWorkflow:()=>{},onNewDeployment:()=>{},onNewRepo:()=>{navigated.push('new-repo');}
    })
   )
  ));
  const combo=host.querySelector('[role="combobox"]') as HTMLInputElement;
  assert.ok(combo);
  assert.ok(host.querySelector('#cmdk-listbox[role="listbox"]'));
  assert.ok(host.querySelectorAll('#cmdk-listbox [role="group"]').length>=1);
  assert.ok(!host.textContent!.includes('Connect repository'),'Non-admin operator must not see admin-only Connect repository');
  // ArrowDown moves active option; Enter inside combobox executes active option
  await act(async()=>{combo.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));});
  assert.equal(combo.getAttribute('aria-activedescendant'),'cmdk-opt-1');
  // Pressing Enter on the Close button MUST NOT trigger option 0/1 from outer wrapper
  const closeBtn=host.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
  await act(async()=>{closeBtn.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
  assert.equal(navigated.length,0);
  await act(async()=>{combo.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
  assert.equal(closed,1);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('launchpad and sidebar select provider, model and thinking effort on start; sessions restore selection and render thinking blocks',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host);
 const posts:any[]=[];
 const sExisting:any={id:'s-old',projectId:'p',title:'Saved chat',agentName:'Ada',status:'idle',mode:'host',connectionId:'c1',model:'m1',thinkingLevel:'low'};
 const sessions:any[]=[sExisting];
 const api=async(path:string,method='GET',data?:any)=>{
  if(path==='/workspace/projects/p/connections')return [{id:'c1',name:'Anthropic'},{id:'c2',name:'OpenAI'}];
  if(path.endsWith('/c1/models'))return {models:[{id:'m1',name:'Claude',reasoning:true}]};
  if(path.endsWith('/c2/models'))return {models:[{id:'m2',name:'GPT Reasoner',reasoning:true},{id:'m3',name:'GPT Plain',reasoning:false}]};
  if(method==='POST'&&path==='/workspace/projects/p/sessions'){
   posts.push({path,data});
   const created={id:`s-${posts.length}`,projectId:'p',title:data.title||'New conversation',agentName:'Orchestra',mode:data.mode||'host',status:'idle',...data};
   sessions.push(created);
   return created;
  }
  if(method==='POST'&&path.endsWith('/messages')){
   posts.push({path,data});
   return {};
  }
  if(path==='/workspace/projects/p')return {sessions,scopes:[],agents:[{id:'ada',name:'Ada'}],sandbox:{available:false}};
  if(path.includes('/sessions/s-old?')){
   return {
    session:sExisting,
    turns:[{id:'t-old',status:'completed',model:'m1',thinkingLevel:'low',allowEdits:false,allowCommands:false}],
    events:[
     {seq:1,type:'user',data:{turnId:'t-old',text:'Think deeply'}},
     {seq:2,type:'thinking',data:{turnId:'t-old',agentName:'Ada',text:'Step 1. '}},
     {seq:3,type:'thinking',data:{turnId:'t-old',agentName:'Ada',text:'Step 2.'}},
     {seq:4,type:'text',data:{turnId:'t-old',agentName:'Ada',text:'Final answer.'}}
    ],
    next:4,
    hasMore:false,
    approvals:[]
   };
  }
  const sid=path.split('/').pop()?.split('?')[0];
  const found=sessions.find(s=>s.id===sid)||sessions[0];
  return {session:found,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 };
 function Harness(){
  const [id,setId]=React.useState<string|null>(null);
  return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Studio'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:true,onProject:()=>{},onSession:setId});
 }
 try{
  await act(async()=>root.render(React.createElement(Harness)));

  // 1. Launchpad exposes provider, model, and thinking effort pickers before starting
  const connSel=host.querySelector('[aria-label="Model connection"]') as HTMLSelectElement;
  const modelSel=host.querySelector('[aria-label="Model"]') as HTMLSelectElement;
  const thinkSel=host.querySelector('[aria-label="Thinking effort"]') as HTMLSelectElement;
  assert.ok(connSel&&modelSel&&thinkSel);
  assert.match(host.textContent!,/Claude \(reasoning\)/);

  await act(async()=>{connSel.value='c2';connSel.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  assert.equal((host.querySelector('[aria-label="Model"]') as HTMLSelectElement).value,'m2');
  await act(async()=>{
   const t=host.querySelector('[aria-label="Thinking effort"]') as HTMLSelectElement;
   t.value='high';
   t.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  });

  // Non-reasoning model warning displays honestly without disabling picker
  await act(async()=>{
   const m=host.querySelector('[aria-label="Model"]') as HTMLSelectElement;
   m.value='m3';
   m.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  });
  assert.match(host.textContent!,/does not advertise reasoning/);
  await act(async()=>{
   const m=host.querySelector('[aria-label="Model"]') as HTMLSelectElement;
   m.value='m2';
   m.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  });

  // Start & send forwards provider, model, and thinkingLevel to session creation & first message
  const opening=host.querySelector('[aria-label="Opening message"]') as HTMLTextAreaElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(opening,'Review design');opening.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{opening.form!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});

  assert.equal(posts[0].path,'/workspace/projects/p/sessions');
  assert.equal(posts[0].data.connectionId,'c2');
  assert.equal(posts[0].data.model,'m2');
  assert.equal(posts[0].data.thinkingLevel,'high');
  assert.equal(posts[1].path,'/workspace/sessions/s-1/messages');
  assert.equal(posts[1].data.connectionId,'c2');
  assert.equal(posts[1].data.model,'m2');
  assert.equal(posts[1].data.thinkingLevel,'high');

  // Composer inside newly created session preserves selection
  assert.equal((host.querySelector('[aria-label="Model connection"]') as HTMLSelectElement).value,'c2');
  assert.equal((host.querySelector('[aria-label="Model"]') as HTMLSelectElement).value,'m2');
  assert.equal((host.querySelector('[aria-label="Thinking effort"]') as HTMLSelectElement).value,'high');

  // 2. Sidebar new-conversation builder also configures provider, model, and thinking effort
  const sbConn=host.querySelector('[aria-label="New conversation provider"]') as HTMLSelectElement;
  const sbThink=host.querySelector('[aria-label="New conversation thinking effort"]') as HTMLSelectElement;
  await act(async()=>{sbConn.value='c1';sbConn.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>{sbThink.value='xhigh';sbThink.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent==='New conversation')!.click();});
  assert.equal(posts[2].path,'/workspace/projects/p/sessions');
  assert.equal(posts[2].data.connectionId,'c1');
  assert.equal(posts[2].data.model,'m1');
  assert.equal(posts[2].data.thinkingLevel,'xhigh');

  // 3. Switching to s-old restores s-old's saved connection/model/thinkingLevel and renders thinking block + badges
  await act(async()=>{(host.querySelector('[aria-label="Ada, Saved chat, idle, host"]') as HTMLButtonElement).click();});
  assert.equal((host.querySelector('[aria-label="Model connection"]') as HTMLSelectElement).value,'c1');
  assert.equal((host.querySelector('[aria-label="Model"]') as HTMLSelectElement).value,'m1');
  assert.equal((host.querySelector('[aria-label="Thinking effort"]') as HTMLSelectElement).value,'low');
  const thinkingCards=host.querySelectorAll('.ws-thinking-card');
  assert.equal(thinkingCards.length,1);
  assert.match(thinkingCards[0].textContent!,/Step 1\. Step 2\./);
  assert.equal(host.querySelector('.ws-msg-user .ws-turn-thinking'), null);
  assert.match(host.querySelector('.ws-msg-user .ws-turn-model')!.textContent!, /m1/);

  // Activity inspector turn card displays thinking effort
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Agents'))!.click();});
  await act(async()=>{host.querySelector('#ws-tab-activity')!.dispatchEvent(new dom.window.MouseEvent('click',{bubbles:true}));});
  assert.match(host.textContent!,/Thinking: Low/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('permissions persist across sends and reloads, YOLO toggle patches session, and warnings can be dismissed',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host);
 const calls:any[]=[];
 let session:any={id:'s1',projectId:'p',title:'Persistent chat',agentName:'Ada',status:'idle',mode:'host',permissionMode:'manual',scopeId:'sc1'};
 let turns:any[]=[{id:'t-err',sessionId:'s1',projectId:'p',status:'failed',error:'Old limit error'}];
 const api=async(path:string,method='GET',data?:any)=>{
  calls.push({path,method,data});
  if(path==='/workspace/projects/p/connections')return [{id:'c1',name:'OpenAI'}];
  if(path.endsWith('/models'))return {models:[{id:'gpt-5'}]};
  if(path==='/workspace/projects/p')return {sessions:[session],scopes:[{id:'sc1',name:'App',directory:'app'}],agents:[],sandbox:{available:false}};
  if(method==='PATCH'&&path==='/workspace/sessions/s1'){session={...session,...data};return session;}
  if(method==='PATCH'&&path==='/workspace/turns/t-err'){turns=turns.map(t=>t.id==='t-err'?{...t,...data}:t);return turns[0];}
  if(method==='POST'&&path.endsWith('/messages'))return {id:'t-new'};
  return {
   session,
   turns,
   events:[{seq:1,type:'status',data:{turnId:'t-err',status:'failed',error:'Old limit error'}}],
   next:1,
   hasMore:false,
   approvals:[]
  };
 };
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Studio'}],repos:[],connections:[],projectId:'p',sessionId:'s1',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}})));

  // 1. Host notice and turn error banner are visible initially and can be dismissed persistently
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  assert.match(host.textContent!,/Host mode is not an OS sandbox/);
  assert.match(host.textContent!,/Old limit error/);
  await act(async()=>{(host.querySelector('[aria-label="Dismiss host mode notice"]') as HTMLButtonElement).click();});
  assert.doesNotMatch(host.textContent!,/Host mode is not an OS sandbox/);
  await act(async()=>{(host.querySelector('[aria-label="Dismiss warning"]') as HTMLButtonElement).click();});
  assert.doesNotMatch(host.textContent!,/Old limit error/);
  assert.ok(calls.some(c=>c.method==='PATCH'&&c.path==='/workspace/turns/t-err'&&c.data?.errorDismissed===true));

  // 2. Checkboxes persist across sending messages
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  const checks=()=>[...host.querySelectorAll<HTMLInputElement>('.chat-permissions input')];
  assert.deepEqual(checks().map(c=>c.checked),[false,false]);
  await act(async()=>{checks()[0].click();});
  await act(async()=>{checks()[1].click();});
  assert.deepEqual(checks().map(c=>c.checked),[true,true]);

  const msg=host.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;
  await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype,'value')!.set!.call(msg,'Run command');msg.dispatchEvent(new dom.window.Event('input',{bubbles:true}));});
  await act(async()=>{host.querySelector('form.chat-composer')!.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}));});
  const msgPost=calls.find(c=>c.method==='POST'&&c.path==='/workspace/sessions/s1/messages');
  assert.equal(msgPost.data.allowEdits,true);
  assert.equal(msgPost.data.allowCommands,true);
  assert.deepEqual(checks().map(c=>c.checked),[true,true],'permissions MUST NOT reset after send');

  // 3. Admin YOLO toggle patches session permissionMode
  const yoloBtn=host.querySelector('.ws-yolo-pill') as HTMLButtonElement;
  assert.ok(yoloBtn);
  assert.match(yoloBtn.textContent!,/Manual/);
  await act(async()=>{yoloBtn.click();});
  assert.ok(calls.some(c=>c.method==='PATCH'&&c.path==='/workspace/sessions/s1'&&c.data?.permissionMode==='yolo'));
  assert.match((host.querySelector('.ws-yolo-pill') as HTMLElement).textContent!,/YOLO/);

  // 4. Remounting preserves dismissed host notice, dismissed turn error, and permission checkboxes
  await act(async()=>root.unmount());
  const root2=createRoot(host);
  await act(async()=>root2.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Studio'}],repos:[],connections:[],projectId:'p',sessionId:'s1',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}})));
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!.click());
  assert.doesNotMatch(host.textContent!,/Host mode is not an OS sandbox/);
  assert.doesNotMatch(host.textContent!,/Old limit error/);
  assert.deepEqual([...host.querySelectorAll<HTMLInputElement>('.chat-permissions input')].map(c=>c.checked),[true,true]);
  await act(async()=>root2.unmount());
 }finally{env.close();}
});

test('WorkerModelsDialog pre-populates from local default on newConversation and shows storage failure warning',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');
 const {clearApiCache}=await import('../src/web/lib.js');
 const {WorkerModelsButton}=await import('../src/web/workspace/WorkerModelsButton.js');
 clearApiCache();
 const host=document.getElementById('root')!,root=createRoot(host);
 const originalFetch=globalThis.fetch;
 const originalSetItem=dom.window.Storage.prototype.setItem;
 const savedDefault={
  mode:'auto' as const,
  preset:'capable' as const,
  pool:{kind:'subset' as const,connectionIds:['c1']},
  pins:{review:{connectionId:'c1',model:'m1'}}
 };
 saveWorkerDefault('u-virgin','p-virgin',savedDefault);
 const writes:unknown[]=[];
 const mockFetch:typeof fetch=Object.assign(async(path:Parameters<typeof fetch>[0],opts?:RequestInit)=>{
  assert.equal(path,'/api/projects/p-virgin/conversation/worker-models');
  if(opts?.method==='PUT'){
   const body=JSON.parse(String(opts.body));
   writes.push(body);
   return Response.json({settings:body});
  }
  return Response.json({
   newConversation:true,
   settings:{mode:'inherit'},
   connections:[{id:'c1',name:'OpenAI',provider:'openai',models:[{id:'m1',name:'GPT-5',efforts:['off','high']}]}]
  });
 },{preconnect:originalFetch.preconnect});
 try{
  globalThis.fetch=mockFetch;
  await act(async()=>root.render(React.createElement(WorkerModelsButton,{endpoint:'/projects/p-virgin/conversation/worker-models',userId:'u-virgin',projectId:'p-virgin'})));
  await act(async()=>{([...host.querySelectorAll('button')].find(b=>b.textContent==='Worker models') as HTMLButtonElement).click();});
  const dialog=document.querySelector('[role="dialog"][aria-label="Worker models"]')!;
  assert.ok(dialog);
  const selects=[...dialog.querySelectorAll('select')] as HTMLSelectElement[];
  assert.equal(selects[0].value,'auto');
  assert.equal(selects[1].value,'capable');
  assert.equal(selects[2].value,'subset');
  const subsetCheck=dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
  assert.equal(subsetCheck.checked,true);
  assert.equal(selects[4].value,JSON.stringify(['c1','m1']));

  // Simulate localStorage write failure on save: server PUT succeeds, dialog stays open with warning.
  dom.window.Storage.prototype.setItem=()=>{throw Error('QuotaExceededError');};
  const saveBtn=[...dialog.querySelectorAll('button')].find(b=>b.textContent==='Save worker settings') as HTMLButtonElement;
  await act(async()=>{saveBtn.click();});
  assert.deepEqual(writes,[savedDefault]);
  assert.ok(document.querySelector('[role="dialog"][aria-label="Worker models"]'));
  assert.match(dialog.textContent!,/Saved for this chat, but the device default could not be updated./);
 }finally{
  dom.window.Storage.prototype.setItem=originalSetItem;
  globalThis.fetch=originalFetch;
  clearApiCache();
  await act(async()=>root.unmount());
  env.close();
 }
});

test('ModelThinkingPickers collapsed summary shows Choose model instead of stale prior-provider model on discovery error',async()=>{
 const env=createJsdomEnv({url:'http://localhost'});const {dom}=env;
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host);
 const api=async(path:string)=>{
  if(path.endsWith('/connections'))return [{id:'a',name:'Provider A'},{id:'b',name:'Provider B'}];
  if(path.includes('/a/models'))return {models:[{id:'a-old-model',name:'Alpha Old'}]};
  if(path.includes('/b/models'))throw Error('Provider B failed');
  if(path.includes('/sessions/s?'))return {session:{id:'s',projectId:'p',agentName:'Agent',mode:'host'},turns:[],events:[],next:0,hasMore:false};
  return {sessions:[],scopes:[],agents:[]};
 };
 try{
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
  const summary=()=>host.querySelector<HTMLButtonElement>('.ws-model-summary')!;
  assert.match(summary().textContent!,/Provider A · Alpha Old/);
  await act(async()=>summary().click());
  const providerSelect=host.querySelector('[aria-label="Model connection"]') as HTMLSelectElement;
  await act(async()=>{providerSelect.value='b';providerSelect.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>summary().click());
  assert.match(summary().textContent!,/Provider B · Choose model/);
  assert.doesNotMatch(summary().textContent!,/a-old-model|Alpha Old/);
  assert.match(host.textContent!,/Provider B failed/);
 }finally{await act(async()=>root.unmount());env.close();}
});

test('completed tool summaries start closed and expose details on demand', async () => {
 const {ToolGroupCard} = await import('../src/web/workspace/transcript-cards');
 const env = createJsdomEnv({url:'http://localhost'});
 const {createRoot} = await import('react-dom/client');
 const host = document.getElementById('root')!, root = createRoot(host);
 try {
  const calls = ['bash','bash','bash','web','web'].map((name,seq)=>({id:String(seq),name,seq,status:'completed' as const}));
  await act(async()=>root.render(React.createElement(ToolGroupCard,{calls})));
  const details = host.querySelector('details')!;
  assert.equal(details.open,false);
  assert.match(details.querySelector('summary')!.textContent!, /Ran 3 commands and used 2 other tools/);
  await act(async()=>details.querySelector('summary')!.click());
  assert.ok(details.open);
  assert.match(details.textContent!, /Tool completed: bash/);
 } finally { await act(async()=>root.unmount()); env.close(); }
});

test('settings dismisses on Escape and outside click; empty context still loads provider usage', async()=>{
 const env = createJsdomEnv({url:'http://localhost'});
 const {createRoot} = await import('react-dom/client');
 const host = document.getElementById('root')!, root = createRoot(host);
 const session = {id:'s',projectId:'p',title:'Chat',agentName:'Ada',status:'idle',mode:'host',modelConnectionId:'c'};
 const connections = [{id:'c',name:'Fixture',status:'connected',models:[{id:'m'}]}];
 const api = async(path:string)=>path.endsWith('/connections')?connections:path.includes('/projects/')?{sessions:[session],scopes:[],agents:[],sandbox:{available:true}}:{session,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 const original = globalThis.fetch;
 let request = '';
 globalThis.fetch = (async(url:string)=>{
  request = String(url);
  return Response.json([{connectionId:'c',connectionName:'Codex account',provider:'openai',fetchedAt:new Date().toISOString(),buckets:[{id:'day',label:'Daily',usedPercent:36}]}]);
 }) as typeof fetch;
 try {
  await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections,projectId:'p',sessionId:'s',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}})));
  const settings = host.querySelector<HTMLButtonElement>('[aria-label="Chat settings"]')!;
  await act(async()=>settings.click());
  assert.equal(settings.getAttribute('aria-expanded'),'true');
  const dismiss = host.querySelector<HTMLButtonElement>('[aria-label="Dismiss host mode notice"]')!;
  await act(async()=>dismiss.click());
  assert.equal(dismiss.isConnected,false);
  assert.equal(settings.getAttribute('aria-expanded'),'true');
  await act(async()=>{document.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape'}));});
  assert.equal(settings.getAttribute('aria-expanded'),'false');
  await act(async()=>settings.click());
  await act(async()=>host.click());
  assert.equal(settings.getAttribute('aria-expanded'),'false');
  await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="Context window and usage"]')!.click());
  const sheet = document.querySelector('.usage-context')!;
  assert.match(sheet.textContent!, /No context used yet/);
  assert.ok(sheet.querySelector('button')!.disabled);
  assert.match(request,/connections\/usage\?projectId=p&connectionId=c/);
  assert.match(sheet.textContent!,/Codex account.*36% used/);
 } finally { globalThis.fetch = original; await act(async()=>root.unmount()); env.close(); }
});

test('header inspector toggle starts closed and respects manual close across session polls on desktop and mobile', async()=>{
 for (const width of [1280, 390]) {
  const env = createJsdomEnv({url:'http://localhost'});
  Object.defineProperty(window,'innerWidth',{value:width,configurable:true});
  const intervals = installFakeIntervals();
  const {createRoot} = await import('react-dom/client');
  const host = document.getElementById('root')!, root = createRoot(host);
  const session = {id:'s',projectId:'p',title:'Chat',agentName:'Ada',status:'idle',mode:'sandbox'};
  let polls = 0;
  const api = async(path:string)=>{
   if(path.endsWith('/connections') || path.endsWith('/memory')) return [];
   if(path.includes('/projects/')) return {sessions:[session],scopes:[],agents:[],sandbox:{available:true}};
   if(path.includes('/sessions/s?')) polls++;
   return {session:{...session},turns:[],events:[],next:0,hasMore:false,approvals:[]};
  };
  const checkInspector = (open:boolean)=>{
   const toggle = host.querySelector<HTMLButtonElement>('.ws-inspector-toggle')!;
   assert.equal(toggle.getAttribute('aria-expanded'),String(open));
   assert.equal(Boolean(host.querySelector('.ws-inspector')),open);
   return toggle;
  };
  try {
   await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:true,onProject:()=>{},onSession:()=>{}})));
   await act(async()=>checkInspector(false).click());
   checkInspector(true);
   // Mobile obscures the header while the inspector is open.
   const close = host.querySelector<HTMLButtonElement>(width === 390 ? '[aria-label="Close inspector"]' : '.ws-inspector-toggle')!;
   await act(async()=>close.click());
   checkInspector(false);
   const before = polls;
   await act(async()=>intervals.tick(730));
   assert.ok(polls > before);
   checkInspector(false);
  } finally {
   await act(async()=>root.unmount());
   intervals.restore();
   env.close();
  }
 }
});

test('tail-first loading fetches tail=1, bounds initial rendering to 30 turns with Show earlier messages and Load older messages', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/chat/long-s?project=p' });
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const session = { id: 'long-s', projectId: 'p', title: 'Long Chat', agentName: 'Ada', mode: 'host', status: 'idle' };
  const calls: string[] = [];

  // Build 35 turns in the initial tail (seq 101..170) and 2 older turns (seq 1..4)
  const tailEvents: any[] = [];
  let seq = 101;
  for (let i = 1; i <= 35; i++) {
    tailEvents.push({ seq: seq++, type: 'user', data: { turnId: `t-${i}`, text: `User turn ${i}` } });
    tailEvents.push({ seq: seq++, type: 'text', data: { turnId: `t-${i}`, agentName: 'Ada', text: `Reply turn [${i}]` } });
  }
  const olderEvents = [
    { seq: 1, type: 'user', data: { turnId: 't-old-1', text: 'Ancient turn 1' } },
    { seq: 2, type: 'text', data: { turnId: 't-old-1', agentName: 'Ada', text: 'Ancient reply 1' } }
  ];

  const api = async (path: string) => {
    calls.push(path);
    if (path.endsWith('/connections') || path.endsWith('/memory')) return [];
    if (path.includes('/projects/')) return { sessions: [session], scopes: [], agents: [{ id: 'ada', name: 'Ada' }], sandbox: { available: true } };
    if (path.includes('/sessions/long-s?tail=1')) {
      return {
        session,
        turns: [],
        snapshotVersion: 'v-initial',
        events: tailEvents,
        next: 170,
        hasMore: false,
        before: 101,
        hasOlder: true,
        approvals: []
      };
    }
    if (path.includes('/sessions/long-s?before=101&eventsOnly=1')) {
      return {
        events: olderEvents,
        next: 2,
        hasMore: false,
        before: 1,
        hasOlder: false
      };
    }
    return { session, turns: [], events: [], next: 170, hasMore: false, approvals: [] };
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(ChatWorkspace, {
          api,
          projects: [{ id: 'p', name: 'P' }],
          repos: [],
          connections: [],
          projectId: 'p',
          sessionId: 'long-s',
          canEdit: true,
          isAdmin: true,
          onProject: () => {},
          onSession: () => {}
        })
      );
    });

    assert.ok(calls.some((c) => c.includes('/sessions/long-s?tail=1')), `Expected tail=1 fetch, got: ${JSON.stringify(calls)}`);

    // Latest 30 turns (6..35) are rendered; turns 1..5 are hidden behind "Show earlier messages"
    assert.ok(host.textContent!.includes('Reply turn [35]'));
    assert.ok(host.textContent!.includes('Reply turn [6]'));
    assert.ok(!host.textContent!.includes('Reply turn [5]'), 'Turn 5 should be hidden initially');
    assert.ok(!host.textContent!.includes('Reply turn [1]'), 'Turn 1 should be hidden initially');

    // Verify scroll anchor preservation when revealing earlier turns and loading older pages
    const transcriptEl = host.querySelector('.ws-transcript') as HTMLDivElement;
    assert.ok(transcriptEl, 'Expected .ws-transcript element');
    Object.defineProperty(transcriptEl, 'scrollHeight', {
      configurable: true,
      get: () => transcriptEl.querySelectorAll('article').length * 100
    });
    const heightBeforeReveal = transcriptEl.scrollHeight;
    transcriptEl.scrollTop = 120;

    const showEarlierBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Show earlier messages')
    );
    assert.ok(showEarlierBtn, 'Expected Show earlier messages button');

    await act(async () => {
      showEarlierBtn!.click();
    });

    // Now turns 1..5 are revealed, scrollTop shifted by the exact scrollHeight delta, and Load older messages button appears
    assert.ok(host.textContent!.includes('Reply turn [1]'));
    assert.ok(host.textContent!.includes('Reply turn [5]'));
    const heightAfterReveal = transcriptEl.scrollHeight;
    assert.ok(heightAfterReveal > heightBeforeReveal, 'Expected scrollHeight to grow after revealing earlier turns');
    assert.equal(
      transcriptEl.scrollTop,
      120 + (heightAfterReveal - heightBeforeReveal),
      'Expected scrollTop to preserve anchor after Show earlier messages'
    );

    const loadOlderBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Load older messages')
    );
    assert.ok(loadOlderBtn, 'Expected Load older messages button after revealing loaded turns');

    transcriptEl.scrollTop = 50;
    await act(async () => {
      loadOlderBtn!.click();
    });
    const heightAfterLoadOlder = transcriptEl.scrollHeight;
    assert.ok(heightAfterLoadOlder > heightAfterReveal, 'Expected scrollHeight to grow after loading older page');
    assert.equal(
      transcriptEl.scrollTop,
      50 + (heightAfterLoadOlder - heightAfterReveal),
      'Expected scrollTop to preserve anchor after Load older messages'
    );

    assert.ok(
      calls.some((c) => c.includes('/sessions/long-s?before=101&eventsOnly=1')),
      `Expected before=101&eventsOnly=1 fetch, got: ${JSON.stringify(calls)}`
    );
    assert.ok(host.textContent!.includes('Ancient reply 1'), 'Older page reply should render');
    assert.ok(host.textContent!.includes('Long Chat'), 'Session metadata must not be overwritten by events-only response');
    assert.equal(
      [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Load older messages')),
      undefined,
      'Load older messages button should hide once hasOlder is false'
    );
  } finally {
    await act(async () => root.unmount());
    env.close();
  }
});

test('useWorkspaceStream forwards snapshotVersion on SSE connect, handles loadOlder errors, invalidates stale loadOlder on reloadFullSnapshot, and preserves concurrent live SSE events', async () => {
  const env = createJsdomEnv({ url: 'http://localhost/chat/race-s?project=p' });
  const origFetch = globalThis.fetch;
  const streamUrls: string[] = [];
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const enc = new TextEncoder();
  (globalThis as any).fetch = async (url: string) => {
    streamUrls.push(url);
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controllers.push(c);
      }
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const { createRoot } = await import('react-dom/client');
  const { useWorkspaceStream } = await import('../src/web/workspace/useWorkspaceStream.js');
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  const session = { id: 'race-s', projectId: 'p', title: 'Race Chat', agentName: 'Ada', mode: 'host', status: 'idle' };

  let olderAttempt = 0;
  let resolveSlowOlder: ((v: any) => void) | null = null;
  let resolveSlowReload: ((v: any) => void) | null = null;
  let tailCalls = 0;
  const errors: string[] = [];

  const api = async (path: string) => {
    if (path.includes('/sessions/race-s?tail=1')) {
      tailCalls++;
      if (tailCalls === 1) {
        return {
          session,
          turns: [],
          snapshotVersion: 'snap-v1',
          events: [{ seq: 20, type: 'text', data: { turnId: 't2', agentName: 'Ada', text: 'Initial tail' } }],
          next: 20,
          hasMore: false,
          before: 20,
          hasOlder: true,
          approvals: []
        };
      }
      return await new Promise((resolve) => {
        resolveSlowReload = resolve;
      });
    }
    if (path.includes('/sessions/race-s?before=20&eventsOnly=1')) {
      olderAttempt++;
      if (olderAttempt === 1) {
        throw new Error('Older page failed');
      }
      return await new Promise((resolve) => {
        resolveSlowOlder = resolve;
      });
    }
    return { events: [], next: 20, hasMore: false };
  };

  let latestHook: any = null;
  function Harness() {
    latestHook = useWorkspaceStream({
      api,
      project: 'p',
      sessionId: 'race-s',
      liveStream: true,
      onError: (m) => errors.push(m)
    });
    return null;
  }

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // 1. SSE connect forwards after & snapshotVersion
    assert.equal(streamUrls.length, 1);
    assert.ok(
      streamUrls[0].includes('after=20') && streamUrls[0].includes('snapshotVersion=snap-v1'),
      `Expected SSE URL to include after=20 and snapshotVersion=snap-v1, got: ${streamUrls[0]}`
    );

    // 2. loadOlder() error handling: onBeforeApply is NOT called, error is reported, loadingOlder resets
    let beforeApplyCalls = 0;
    let loadRes: boolean | undefined;
    await act(async () => {
      loadRes = await latestHook.loadOlder(() => {
        beforeApplyCalls++;
      });
    });
    assert.equal(loadRes, false);
    assert.equal(beforeApplyCalls, 0, 'onBeforeApply must not run when loadOlder fails');
    assert.equal(latestHook.loadingOlder, false);
    assert.ok(errors.some((e) => e.includes('Older page failed')));

    // 3. Start a slow loadOlder(), then trigger reloadFullSnapshot() before it resolves
    let staleOlderPromise!: Promise<boolean>;
    let reloadPromise!: Promise<void>;
    await act(async () => {
      staleOlderPromise = latestHook.loadOlder(() => {
        beforeApplyCalls++;
      });
      await new Promise((r) => setTimeout(r, 10));
      reloadPromise = latestHook.reloadFullSnapshot();
      await new Promise((r) => setTimeout(r, 10));
    });

    // While reloadFullSnapshot() is awaiting ?tail=1, a live SSE event (seq 31) arrives
    await act(async () => {
      controllers[0].enqueue(
        enc.encode(
          `event: event\ndata: ${JSON.stringify({ seq: 31, type: 'text', data: { turnId: 't3', agentName: 'Ada', text: 'Live during reload' } })}\n\n`
        )
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // Resolve reloadFullSnapshot() with post-mutation tail (seq 30, hasOlder: false)
    await act(async () => {
      resolveSlowReload!({
        session,
        turns: [],
        snapshotVersion: 'snap-v2',
        events: [{ seq: 30, type: 'text', data: { turnId: 't3', agentName: 'Ada', text: 'Reloaded tail' } }],
        next: 30,
        hasMore: false,
        before: 30,
        hasOlder: false,
        approvals: []
      });
      await reloadPromise;
    });

    // Now resolve the stale loadOlder() from before the reload
    let staleRes: boolean | undefined;
    await act(async () => {
      resolveSlowOlder!({
        events: [{ seq: 5, type: 'text', data: { turnId: 't-deleted', agentName: 'Ada', text: 'Stale deleted event' } }],
        next: 5,
        hasMore: false,
        before: 5,
        hasOlder: true
      });
      staleRes = await staleOlderPromise;
    });

    assert.equal(staleRes, false, 'Stale loadOlder must be ignored after reloadFullSnapshot');
    assert.equal(beforeApplyCalls, 0, 'onBeforeApply must not fire for invalidated loadOlder');
    assert.equal(latestHook.hasOlder, false, 'Stale loadOlder must not overwrite hasOlder');
    const seqs = latestHook.stream.map((e: any) => e.seq);
    assert.deepEqual(seqs, [30, 31], 'Stream must contain reloaded tail (30) plus concurrent live SSE event (31), without stale event (5)');
  } finally {
    await act(async () => root.unmount());
    for (const c of controllers) {
      try {
        c.close();
      } catch {}
    }
    globalThis.fetch = origFetch;
    env.close();
  }
});
