import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import React,{act} from 'react';
import {ExternalDeployments} from '../src/web/external-deployments.js';

test('deployment UI links by prompt, reviews exact code, pins operations, escapes logs and enforces viewer controls',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host),calls:any[]=[];
 const digest='a'.repeat(64),revision='b'.repeat(40);
 const d:any={id:'deployment',name:'Fixture',repoId:'repo',status:'needs_approval',policy:'manual',jobId:'job',connection:{id:'connection',version:1,contractVersion:1,digest,content:'export default async () => "read-only fixture";',notes:'Review assumptions',checkoutPaths:[]},versions:[],operations:[]};
 const api=async(path:string,method='GET',data?:any)=>{calls.push({path,method,data});if(path==='/external-deployments'&&method==='POST')return d;if(path.endsWith('/approve'))d.approvedDigest=digest;if(path.endsWith('/operations'))d.operations.push({id:'operation',operation:data.operation,status:'awaiting_approval',revision:data.revision,digest,connectionId:'connection',log:'<script>globalThis.pwned=true</script>',created:'now'});return structuredClone(d)};
 const props={api,deployments:[d],repos:[{id:'repo',name:'Managed repo'}],jobs:[{id:'job',status:'completed'}],admin:true,refresh:async()=>{},openJob:(id:string)=>calls.push({job:id})};
 const render=async(admin=true)=>{await act(async()=>{root.render(React.createElement(ExternalDeployments,{...props,admin}))})};
 const button=(text:string)=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(text))!;
 const click=async(text:string)=>{await act(async()=>{button(text).click()})};
 try{
 await render();assert.match(host.textContent!,/Creates a tracked agent job/);assert.equal(calls.length,0);
 // Native form submission with controlled fields verifies prompt onboarding, not a static service form.
 const form=host.querySelector('form')!;
 const inputs=form.querySelectorAll('input,textarea');
 for(const [element,value] of [[inputs[0],'Prompt deployment'],[inputs[1],'Link existing service; do not restart']] as const){await act(async()=>{const proto=element.tagName==='TEXTAREA'?dom.window.HTMLTextAreaElement.prototype:dom.window.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value')!.set!.call(element,value);element.dispatchEvent(new dom.window.Event('input',{bubbles:true}));element.dispatchEvent(new dom.window.Event('change',{bubbles:true}))})}
 await act(async()=>{form.dispatchEvent(new dom.window.Event('submit',{bubbles:true,cancelable:true}))});
 assert.deepEqual(calls.find(c=>c.path==='/external-deployments').data,{repoId:'repo',name:'Prompt deployment',prompt:'Link existing service; do not restart'});
 await click('Fixture');assert.match(host.textContent!,/read-only fixture/);assert.equal(button('Status').disabled,true);assert.equal(button('Approve exact connection').disabled,true);
 const checkbox=host.querySelector('input[type=checkbox]') as HTMLInputElement;await act(async()=>checkbox.click());assert.equal(button('Approve exact connection').disabled,false);
 await click('Approve exact connection');assert.deepEqual(calls.find(c=>c.path.endsWith('/approve')).data,{digest});assert.equal(button('Status').disabled,false);
 await click('Status');assert.deepEqual(calls.find(c=>c.path.endsWith('/operations')).data,{operation:'status',lines:100});assert.ok(host.textContent!.includes('<script>globalThis.pwned=true</script>'));assert.equal(host.querySelector('script'),null);
 // Persisted pending deployment displays its immutable SHA/digest and sends those exact values.
 d.operations=[{id:'pending',operation:'deploy',status:'awaiting_approval',revision,digest,connectionId:'connection',created:'now'}];await click('Inspect');await click('Approve deployment of');assert.deepEqual(calls.find(c=>c.path==='/external-operations/pending/approve').data,{digest,revision});
 await render(false);assert.equal(button('Request deployment'),undefined);assert.equal(button('Approve deployment of'),undefined);assert.equal(button('Ask agent to connect'),undefined);assert.ok(button('Logs'));
 await click('Onboarding job');assert.ok(calls.some(c=>c.job==='job'));
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('ExternalDeployments safely handles missing status and malformed records without crashing',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host);
 const malformedDeployments=[
  {id:'dep-1',name:'Legacy Dep 1'},
  {id:'dep-2',name:'Legacy Dep 2',status:undefined,repoId:'missing-repo'},
  {id:'dep-3',status:'needs_approval',repoId:'r1'}
 ];
 const props={
  api:async()=>({operations:[],versions:[]}),
  deployments:malformedDeployments,
  repos:[{id:'r1',name:'Repo 1'}],
  jobs:[],
  admin:false,
  refresh:async()=>{},
  openJob:()=>{}
 };
 try{
  await act(async()=>{root.render(React.createElement(ExternalDeployments,props))});
  assert.match(host.textContent!,/Legacy Dep 1/);
  assert.match(host.textContent!,/Legacy Dep 2/);
  assert.match(host.textContent!,/unknown/);
 }finally{await act(async()=>root.unmount());dom.window.close();}
});

test('parseRoute handles /external-deployments alias and tab routing',async()=>{
 const {parseRoute}=await import('../src/web/routes.js');
 const r1=parseRoute('/external-deployments');
 assert.equal(r1.page,'deployments');
 assert.equal(r1.query.category,'external');

 const r2=parseRoute('/deployments','?tab=external');
 assert.equal(r2.page,'deployments');
 assert.equal(r2.query.tab,'external');
});

test('late operation refresh cannot replace the newly selected deployment',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host);
 const fixture=(id:string)=>({id,name:`Service ${id}`,repoId:'repo',status:'linked',policy:'manual',approvedDigest:id,connection:{id,version:1,digest:id,checkoutPaths:[],notes:'Reviewed',content:`// ${id}`},versions:[],operations:[]});
 const a=fixture('A'),b=fixture('B'),calls:string[]=[];
 let complete!:()=>void;
 const pending=new Promise<void>(resolve=>{complete=resolve});
 const api=async(path:string,method='GET')=>{calls.push(path);if(method==='POST'){await pending;return {}}return structuredClone(path.endsWith('/A')?a:b)};
 const click=async(text:string)=>{await act(async()=>{[...host.querySelectorAll('button')].find(b=>b.textContent===text)!.click()})};
 try{
  await act(async()=>{root.render(React.createElement(ExternalDeployments,{api,deployments:[a,b],repos:[],jobs:[],admin:true,refresh:async()=>{},openJob:()=>{}}))});
  const select=async(id:string)=>{await act(async()=>{(host.querySelectorAll('.list-row')[id==='A'?0:1] as HTMLButtonElement).click()})};
  await select('A');await click('Status');await select('B');
  assert.equal(host.querySelector('section h2')?.textContent,'Service B');
  await act(async()=>{complete();await pending});
  assert.equal(host.querySelector('section h2')?.textContent,'Service B');
  assert.equal(calls.at(-1),'/external-deployments/B');
  await click('Inspect');assert.ok(calls.includes('/external-deployments/B/operations'));
 }finally{await act(async()=>root.unmount());dom.window.close()}
});

test('ExternalDeployments deduplicates loadOpLog and loadVersionContent, retries on error, and resets on selection change',async()=>{
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost'});
 Object.assign(globalThis,{window:dom.window,document:dom.window.document,IS_REACT_ACT_ENVIRONMENT:true});
 const {createRoot}=await import('react-dom/client');
 const host=document.getElementById('root')!,root=createRoot(host);
 const digest='a'.repeat(64);
 const depA={
  id:'A',name:'Service A',repoId:'repo',status:'linked',policy:'manual',approvedDigest:digest,
  connection:{id:'cA',version:1,digest,checkoutPaths:[],notes:'n',content:'// A'},
  operations:[
   {id:'op-1',operation:'status',status:'completed',hasLog:true,digest,connectionId:'cA',created:'now'},
   {id:'op-err',operation:'logs',status:'failed',hasLog:true,digest,connectionId:'cA',created:'now'}
  ],
  versions:[
   {id:'ver-1',version:1,digest,hasContent:true,contractVersion:1,checkoutPaths:[],notes:'v1'},
   {id:'ver-err',version:2,digest:'b'.repeat(64),hasContent:true,contractVersion:1,checkoutPaths:[],notes:'v2'}
  ]
 };
 const depB={
  id:'B',name:'Service B',repoId:'repo',status:'linked',policy:'manual',approvedDigest:digest,
  connection:{id:'cB',version:1,digest,checkoutPaths:[],notes:'n',content:'// B'},
  operations:[
   {id:'op-1',operation:'status',status:'completed',hasLog:true,digest,connectionId:'cB',created:'now'}
  ],
  versions:[]
 };

 const counts:Record<string,number>={};
 let resolveOpLog!:((v:any)=>void);
 let resolveVer!:((v:any)=>void);
 let opErrAttempts=0;
 let verErrAttempts=0;
 const toggle=(el:HTMLDetailsElement,open:boolean)=>{
  el.open=open;
 };

 const api=async(path:string)=>{
  counts[path]=(counts[path]||0)+1;
  if(path==='/external-deployments/A')return structuredClone(depA);
  if(path==='/external-deployments/B')return structuredClone(depB);
  if(path==='/external-operations/op-1/log'){
   if(counts[path]===1)return new Promise(r=>{resolveOpLog=r;});
   return {log:'op-1 B log'};
  }
  if(path==='/external-operations/op-err/log'){
   opErrAttempts++;
   if(opErrAttempts===1)throw new Error('op log boom');
   return {log:'op-err recovered'};
  }
  if(path==='/external-deployments/A/versions/ver-1'){
   return new Promise(r=>{resolveVer=r;});
  }
  if(path==='/external-deployments/A/versions/ver-err'){
   verErrAttempts++;
   if(verErrAttempts===1)throw new Error('version fetch boom');
   return {content:'// ver-err recovered'};
  }
  return {};
 };

 try{
  await act(async()=>{root.render(React.createElement(ExternalDeployments,{api,deployments:[depA,depB],repos:[],jobs:[],admin:true,refresh:async()=>{},openJob:()=>{}}));});
  await act(async()=>{(host.querySelectorAll('.list-row')[0] as HTMLButtonElement).click();});

  const opDetails=[...host.querySelectorAll('details.check-result')] as HTMLDetailsElement[];
  assert.equal(opDetails.length,2);

  // Open while pending, toggle closed and open again while pending -> 1 request
  await act(async()=>{toggle(opDetails[0],true);});
  assert.equal(counts['/external-operations/op-1/log'],1);
  assert.match(opDetails[0].textContent!,/Loading output…/);
  await act(async()=>{toggle(opDetails[0],false);toggle(opDetails[0],true);});
  assert.equal(counts['/external-operations/op-1/log'],1);

  // Resolve and toggle again -> still 1 request
  await act(async()=>{resolveOpLog({log:'op-1 A log'});await Promise.resolve();});
  assert.match(opDetails[0].textContent!,/op-1 A log/);
  await act(async()=>{toggle(opDetails[0],false);toggle(opDetails[0],true);});
  assert.equal(counts['/external-operations/op-1/log'],1);

  // Error clears guard so re-toggle retries
  await act(async()=>{toggle(opDetails[1],true);});
  assert.equal(counts['/external-operations/op-err/log'],1);
  assert.match(opDetails[1].textContent!,/op log boom/);
  await act(async()=>{toggle(opDetails[1],false);toggle(opDetails[1],true);});
  assert.equal(counts['/external-operations/op-err/log'],2);
  assert.match(opDetails[1].textContent!,/op-err recovered/);

  // Version content dedup and error retry
  const historySummary=[...host.querySelectorAll('summary')].find(s=>s.textContent==='Connection revision history')!;
  const historyDetails=historySummary.parentElement as HTMLDetailsElement;
  await act(async()=>{toggle(historyDetails,true);});
  const verDetails=[...historyDetails.querySelectorAll('details')] as HTMLDetailsElement[];
  assert.equal(verDetails.length,2);

  await act(async()=>{toggle(verDetails[0],true);});
  assert.equal(counts['/external-deployments/A/versions/ver-1'],1);
  assert.match(verDetails[0].textContent!,/Loading content…/);
  await act(async()=>{toggle(verDetails[0],false);toggle(verDetails[0],true);});
  assert.equal(counts['/external-deployments/A/versions/ver-1'],1);
  await act(async()=>{resolveVer({content:'// v1 content'});await Promise.resolve();});
  assert.match(verDetails[0].textContent!,/\/\/ v1 content/);
  await act(async()=>{toggle(verDetails[0],false);toggle(verDetails[0],true);});
  assert.equal(counts['/external-deployments/A/versions/ver-1'],1);

  await act(async()=>{toggle(verDetails[1],true);});
  assert.equal(counts['/external-deployments/A/versions/ver-err'],1);
  assert.match(verDetails[1].textContent!,/version fetch boom/);
  await act(async()=>{toggle(verDetails[1],false);toggle(verDetails[1],true);});
  assert.equal(counts['/external-deployments/A/versions/ver-err'],2);
  assert.match(verDetails[1].textContent!,/\/\/ ver-err recovered/);

  // Switching selection resets dedup cache
  await act(async()=>{
   (host.querySelectorAll('.list-row')[1] as HTMLButtonElement).click();
  });
  const opDetailsB=[...host.querySelectorAll('details.check-result')] as HTMLDetailsElement[];
  await act(async()=>{toggle(opDetailsB[0],false);toggle(opDetailsB[0],true);});
  assert.equal(counts['/external-operations/op-1/log'],2);
  assert.match(opDetailsB[0].textContent!,/op-1 B log/);
 }finally{
  await act(async()=>root.unmount());
  dom.window.close();
 }
});
