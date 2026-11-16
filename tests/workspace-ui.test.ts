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

test('narrow navigation creation closes, focuses new conversation and Escape restores toggle',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(dom.window,'innerWidth',{value:375});
 const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'new',projectId:'p',title:'New conversation',agentName:'Ada',status:'idle',mode:'host'};
 const api=async(path:string,method='GET')=>method==='POST'?session:path.includes('/projects/')?{sessions:[],scopes:[],agents:[],sandbox:{available:false}}:{session,turns:[],events:[],next:0,hasMore:false,approvals:[]};
 function Harness(){const [id,setId]=React.useState<string|null>(null);return React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:id,canEdit:true,isAdmin:false,onProject:()=>{},onSession:setId});}
 try{await act(async()=>root.render(React.createElement(Harness)));const toggle=host.querySelector('[aria-controls="chat-session-navigation"]') as HTMLButtonElement;
  await act(async()=>toggle.click());await act(async()=>{(host.querySelector('#chat-session-navigation') as HTMLElement).dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));});assert.equal(toggle.getAttribute('aria-expanded'),'false');assert.equal(document.activeElement,toggle);
  await act(async()=>toggle.click());await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent==='New conversation')!.click();});assert.equal(toggle.getAttribute('aria-expanded'),'false');assert.equal(document.activeElement?.tagName,'H2');assert.match(document.activeElement!.textContent!,/Ada/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('project loading, failure, recovery and viewer empty states are distinct',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 let reject:(e:Error)=>void=()=>{};let attempt=0;const api=async()=>{attempt++;if(attempt===1)return new Promise((_,r)=>{reject=r;});return {sessions:[],scopes:[],agents:[],sandbox:{available:false}};};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:null,canEdit:false,isAdmin:false,onProject:()=>{},onSession:()=>{}})));assert.match(host.textContent!,/Loading conversations/);assert.doesNotMatch(host.textContent!,/No conversations yet/);
  await act(async()=>reject(Error('offline')));assert.match(host.textContent!,/Could not load conversations/);assert.doesNotMatch(host.textContent!,/No conversations yet/);
  await act(async()=>{await new Promise(r=>setTimeout(r,1850));});assert.match(host.textContent!,/No conversations yet/);assert.doesNotMatch(host.textContent!,/Start one above/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('stream announces activity once per response and completion; formats output safely',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'s',projectId:'p',title:'Title',agentName:'Ada',status:'running',mode:'sandbox'};let poll=0;
 const api=async(path:string)=>{if(path.includes('/projects/'))return {sessions:[session],scopes:[],agents:[],sandbox:{available:true}};poll++;const events=poll===2?[{seq:1,type:'text',data:{turnId:'t',text:'**Hello** '}}]:poll===3?[{seq:2,type:'text',data:{turnId:'t',text:'world'}}]:poll===4?[{seq:3,type:'result',data:{turnId:'t',text:'Hello world'}}]:[];return {session,turns:[],events,next:poll,hasMore:false,approvals:[]};};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));const live=host.querySelector('[aria-live="polite"]')!;assert.equal(live.textContent,'');
  const wait=()=>act(async()=>{await new Promise(r=>setTimeout(r,730));});await wait();assert.match(live.textContent!,/Ada is responding\./);assert.equal(host.querySelector('.chat-message-markdown strong')?.textContent,'Hello');await wait();assert.match(live.textContent!,/Ada is responding\./);assert.match(host.textContent!,/Hello world/);await wait();assert.match(live.textContent!,/Ada completed a response\./);
  assert.match((host.querySelector('[aria-current="page"]') as HTMLElement).getAttribute('aria-label')!,/running, sandbox/);assert.equal(host.querySelector('.chat-composer a')?.getAttribute('href'),'/settings?project=p');
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('tool activity and long untrusted output remain readable without loading remote images',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);
 const session={id:'s',projectId:'p',title:'Title',agentName:'Ada',status:'idle',mode:'host'};const long='x'.repeat(5000);
 const api=async(path:string)=>path.includes('/projects/')?{sessions:[session],scopes:[],agents:[],sandbox:{available:false}}:{session,turns:[],events:[{seq:1,type:'text',data:{turnId:'t',text:`${long}\n\n![private](https://example.com/tracker)`}},{seq:2,type:'tool',data:{name:'read_file',args:{path:'a'}}},{seq:3,type:'tool_result',data:{name:'read_file',isError:true,result:'error'}}],next:3,hasMore:false,approvals:[]};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));assert.ok(host.textContent!.includes(long));assert.match(host.textContent!,/Tool started: read_file/);assert.match(host.textContent!,/Tool failed: read_file/);assert.equal(host.querySelector('img'),null);assert.match(host.textContent!,/\[Image: private\]/);}
 finally{await act(async()=>root.unmount());dom.window.close();}
});

test('long transcript follows only near the end and jump restores following at desktop and narrow widths',async()=>{
 for(const width of [1200,375]){
  const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost',pretendToBeVisual:true});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});Object.defineProperty(dom.window,'innerWidth',{value:width});
  const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let poll=0;const session={id:'s',projectId:'p',title:'Long',agentName:'Ada',status:'idle',mode:'sandbox'};
  const api=async(path:string)=>path.includes('/projects/')?{sessions:[session],scopes:[],agents:[],sandbox:{available:true}}:{session,turns:[],events:[{seq:++poll,type:'text',data:{turnId:'t',text:'long output'}}],next:poll,hasMore:false,approvals:[]};
  try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));
   const transcript=host.querySelector('.chat-transcript') as HTMLElement;let height=2000;Object.defineProperty(transcript,'scrollHeight',{get:()=>height});Object.defineProperty(transcript,'clientHeight',{value:300});
   await act(async()=>{transcript.scrollTop=1700;transcript.dispatchEvent(new dom.window.Event('scroll'));height=2400;await new Promise(r=>setTimeout(r,730));});assert.equal(transcript.scrollTop,2400);
   await act(async()=>{transcript.scrollTop=100;transcript.dispatchEvent(new dom.window.Event('scroll'));});assert.ok(host.textContent!.includes('Jump to latest'));
   await act(async()=>{height=2800;await new Promise(r=>setTimeout(r,730));});assert.equal(transcript.scrollTop,100);
   await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent==='Jump to latest')!.click();});assert.equal(transcript.scrollTop,2800);assert.equal(document.activeElement,transcript);
  }finally{await act(async()=>root.unmount());dom.window.close();}
 }
});

test('multiple and repeated activity notices remain distinct across polls',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});const {createRoot}=await import('react-dom/client');const host=document.getElementById('root')!,root=createRoot(host);let poll=0;const session={id:'s',projectId:'p',title:'T',agentName:'Ada',status:'idle',mode:'sandbox'};
 const api=async(path:string)=>path.includes('/projects/')?{sessions:[session],scopes:[],agents:[]}:{session,turns:[],events:++poll===1?[]:[{seq:poll*2,type:'user',data:{}},{seq:poll*2+1,type:'result',data:{turnId:String(poll),text:'done'}}],next:poll,hasMore:false,approvals:[]};
 try{await act(async()=>root.render(React.createElement(ChatWorkspace,{api,projects:[{id:'p',name:'P'}],repos:[],connections:[],projectId:'p',sessionId:'s',canEdit:true,isAdmin:false,onProject:()=>{},onSession:()=>{}})));const live=host.querySelector('[aria-live="polite"]')!;await act(async()=>{await new Promise(r=>setTimeout(r,730));});const first=live.textContent!;assert.match(first,/New conversation activity/);assert.match(first,/Ada completed a response/);await act(async()=>{await new Promise(r=>setTimeout(r,730));});assert.notEqual(live.textContent,first);assert.match(live.textContent!,/Ada completed a response/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});
