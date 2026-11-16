import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import {ChatWorkspace} from '../src/web/chat-workspace.js';
import {parseRoute,buildUrl} from '../src/web/routes.js';

test('chat deep links are distinct from legacy sessions and preserve project on reload',()=>{
 assert.deepEqual(parseRoute('/chat/child','?project=project'),{page:'chat',id:'child',project:'project',query:{}});
 assert.equal(buildUrl('chat','child','project'),'/chat/child?project=project');assert.equal(parseRoute('/sessions/job').page,'sessions');
});

test('workspace reload renders persistent attributed tree/output, memory, mode warnings and viewer controls',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/chat/child?project=p'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 const calls:any[]=[],navigated:string[]=[];
 const sessions=[{id:'parent',projectId:'p',title:'Parent',agentName:'Orchestra',mode:'host',status:'idle'},{id:'child',projectId:'p',parentSessionId:'parent',title:'Child',agentName:'Ada',mode:'host',status:'idle',scopeId:'scope'}];
 const api=async(path:string,method='GET',data?:any)=>{
  calls.push({path,method,data});
  if(path==='/workspace/projects/p')return {sessions,scopes:[{id:'scope',name:'App',directory:'packages/app'}],agents:[{id:'ada',name:'Ada'}],sandbox:{available:false,reason:'Docker unavailable; no host fallback'}};
  if(path.endsWith('/memory'))return [{path:'MEMORY.md',content:'Durable decision',revision:'revision'},{path:'agents/ada/IDENTITY.md',content:'I am Ada',revision:'identity'}];
  if(path.includes('/sessions/child?'))return {session:sessions[1],turns:[],events:path.endsWith('after=0')?[{seq:1,type:'user',data:{text:'Remember'}},{seq:2,type:'communication',data:{agentName:'Orchestra',text:'<script>unsafe()</script>'}},{seq:3,type:'text',data:{turnId:'turn',agentName:'Ada',text:'Resumed output'}}]:[],next:3,hasMore:false,approvals:[]};
  return {};
 };
 const props={api,projects:[{id:'p',name:'Project'}],repos:[],connections:[{id:'connection',name:'Fixture',status:'connected',models:[{id:'model'}]}],projectId:'p',sessionId:'child',canEdit:true,isAdmin:true,onProject:(id:string)=>navigated.push(id),onSession:(id:string)=>navigated.push(id)};
 const button=(text:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(text));
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,props));});
  assert.match(host.textContent!,/Resumed output/);assert.match(host.textContent!,/Ada/);assert.match(host.textContent!,/Host mode is not an OS sandbox/);assert.match(host.textContent!,/Docker unavailable; no host fallback/);assert.equal(host.querySelector('script'),null);assert.ok(host.textContent!.includes('<script>unsafe()</script>'));
  await act(async()=>{button('Return to parent')!.click();});assert.equal(navigated.at(-1),'parent');
  await act(async()=>{button('File memory')!.click();});assert.equal((host.querySelector('[aria-label="Memory content"]') as HTMLTextAreaElement).value,'Durable decision');
  await act(async()=>{button('Save curated memory')!.click();});assert.deepEqual(calls.find(c=>c.method==='PUT').data,{path:'MEMORY.md',content:'Durable decision',revision:'revision'});
  assert.equal((host.querySelector('[aria-label="Execution mode"] option[value="sandbox"]') as HTMLOptionElement).disabled,true);
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{...props,canEdit:false,isAdmin:false}));});assert.equal(host.querySelector('[aria-label="Message"]'),null);assert.equal(button('Save curated memory'),undefined);assert.equal(button('New child'),undefined);assert.ok(button('File memory'));
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('project switch rejects stale session response and does not expose old transcript',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 let resolveOld:(value:any)=>void=()=>{};
 const api=async(path:string)=>path.includes('/projects/')?{sessions:[],scopes:[],agents:[],sandbox:{available:false}}:new Promise(r=>{resolveOld=r;});
 const props={api,projects:[{id:'p',name:'One'},{id:'other',name:'Other'}],repos:[],connections:[],projectId:'p',sessionId:'old',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}};
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,props));});
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{...props,projectId:'other',sessionId:null}));});
  await act(async()=>{resolveOld({session:{id:'old',projectId:'p',agentName:'Private agent'},events:[{seq:1,type:'text',data:{text:'Private output'}}],turns:[],next:1,hasMore:false});});
  assert.ok(!host.textContent!.includes('Private output'));assert.match(host.textContent!,/Select or start a conversation/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});


test('new conversation explicitly selects subproject, identity and sandbox without creating a legacy job',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 const calls:any[]=[],navigated:string[]=[];
 const api=async(path:string,method='GET',data?:any)=>{calls.push({path,method,data});return method==='POST'?{id:'created',...data}:{sessions:[],scopes:[{id:'scope',name:'App',directory:'packages/app'}],agents:[{id:'ada',name:'Ada'}],sandbox:{available:true}};};
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Project'}],repos:[],connections:[],projectId:'p',sessionId:null,canEdit:true,isAdmin:false,onProject:()=>{},onSession:(id:string)=>navigated.push(id)}));});
  for(const [label,value] of [['Subproject','scope'],['Agent identity','ada'],['Execution mode','sandbox']])await act(async()=>{const select=host.querySelector(`[aria-label="${label}"]`) as HTMLSelectElement;select.value=value;select.dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
  await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent==='New conversation')!.click();});
  const post=calls.find(c=>c.method==='POST');assert.equal(post.path,'/workspace/projects/p/sessions');assert.deepEqual(post.data,{title:'New conversation',scopeId:'scope',agentId:'ada',mode:'sandbox',parentSessionId:undefined});assert.deepEqual(navigated,['created']);assert.ok(!calls.some(c=>/jobs|changes|stages/.test(c.path)));
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('navigation exposes selection and mobile disclosure; permissions remain opt-in',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');const root=createRoot(document.getElementById('root')!),host=document.getElementById('root')!;
 const selected:string[]=[];const session={id:'c',projectId:'p',parentSessionId:'p1',agentName:'Ada',title:'Child',mode:'host',status:'idle',scopeId:'scope'};
 const api=async(path:string)=>path.includes('/projects/')?{sessions:[{id:'p1',agentName:'Orchestra',title:'Parent',mode:'host',status:'idle'},session],scopes:[],agents:[],sandbox:{available:false}}:{session,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 try{
  await act(async()=>{root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'Project'}],repos:[],connections:[],projectId:'p',sessionId:'c',canEdit:true,isAdmin:true,onProject:()=>{},onSession:(id:string)=>selected.push(id)}));});
  const toggle=host.querySelector('[aria-controls="chat-session-navigation"]') as HTMLButtonElement;
  assert.equal(toggle.getAttribute('aria-expanded'),'false');
  await act(async()=>{toggle.click();});assert.equal(toggle.getAttribute('aria-expanded'),'true');
  const current=host.querySelector('[aria-current="page"]') as HTMLButtonElement;assert.match(current.getAttribute('aria-label')!,/child conversation, level 2/);
  const checks=[...host.querySelectorAll<HTMLInputElement>('.chat-permissions input')];assert.deepEqual(checks.map(c=>c.checked),[false,false]);assert.equal(checks[1].disabled,true);
  assert.match(host.textContent!,/Connect a provider and select a model/);
  await act(async()=>{current.click();});assert.deepEqual(selected,['c']);assert.equal(toggle.getAttribute('aria-expanded'),'false');
 }finally{await act(async()=>root.unmount());dom.window.close();}
});
