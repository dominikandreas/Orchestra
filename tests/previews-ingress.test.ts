import {test,beforeAll,afterAll} from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {createHash} from 'node:crypto';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';

const {root:dir}=await createTempRoot('relay-preview-ingress-test-');

const store=await import('../src/server/store.js');
const {createApp}=await import('../src/server/app.js');
const {deploymentLink,serveDeployments}=await import('../src/server/deployments.js');
const origin=await import('../src/server/preview-origin.js');

const {sanitizePublicSetCookieHeaders,stripOrchestraCookies}=await import('../src/server/deployments/auth.js');
const safeCookies = ['app_session=1; Path=/; HttpOnly; SameSite=Lax', 'own=2; Secure'];
function appCookies(host: string) {
  return [safeCookies[0], safeCookies[1] + '; Domain=.' + host.split(':')[0].toUpperCase(),
    'evil=1; Domain=.localhost', 'bad=1; Domain=.preview.example.com', '=orch_pv2_x=1',
    'orch_pv2_x=1', '__Host-orch_pv2_x=1', '__Secure-orch_pv2_x=1', 'relay_x=1', 'orchestra_x=1'];
}

test('public cookie filtering checks every Domain and preserves Expires and app attributes', () => {
  const host = 'app.preview.example.com';
  const cookie = 'app=a=b; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Secure; Partitioned; Max-Age=60';
  assert.deepEqual(sanitizePublicSetCookieHeaders(cookie, host), [cookie]);
  assert.deepEqual(sanitizePublicSetCookieHeaders(undefined, host), []);
  assert.deepEqual(sanitizePublicSetCookieHeaders([...appCookies(host), 'missing', ' =secret',
    '__SECURE-Relay_auth=1', '__host-Orchestra_session=1', 'a=1; Domain', 'b=1; domain= ',
    'c=1; Domain=' + host + '; DOMAIN = sibling.preview.example.com',
    'd=1; domain=.example.com; Domain=' + host], host), safeCookies);
  assert.equal(stripOrchestraCookies('app=relay_1; __Secure-relay_key =1; __Host-orchestra_id=2; ORCH_PV2_a=1'), 'app=relay_1');
});

let app:any,ownerToken:string,user:any,project:any,repo:any;
let mockAppServer:http.Server;
let mockAppPort:number;
const receivedRequests:Array<{url:string,headers:http.IncomingHttpHeaders}>=[];

async function withEnv<T>(overrides:Record<string,string|undefined>,fn:()=>Promise<T>):Promise<T>{
 const prev:Record<string,string|undefined>={};
 for(const k of Object.keys(overrides)){
  prev[k]=process.env[k];
  if(overrides[k]===undefined)delete process.env[k];
  else process.env[k]=overrides[k];
 }
 try{
  return await fn();
 }finally{
  for(const k of Object.keys(overrides)){
   if(prev[k]===undefined)delete process.env[k];
   else process.env[k]=prev[k];
  }
 }
}

beforeAll(async()=>{
 // Setup mock upstream container app (HTTP + WebSocket upgrade)
 await new Promise<void>((resolve)=>{
  mockAppServer=http.createServer((req,res)=>{
   receivedRequests.push({url:req.url||'/',headers:req.headers});
   if(req.url==='/'){
    res.writeHead(200,{'content-type':'text/html','content-security-policy':"default-src * 'unsafe-inline' 'unsafe-eval'"});
    res.end('<!doctype html><html><body><h1>Mock Preview App</h1></body></html>');
    return;
   }
   if(req.url==='/api/data?query=test'){
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({hello:'world'}));
    return;
   }
   if(req.url==='/set-cookie'){
    res.writeHead(200,{'content-type':'text/html','set-cookie':appCookies(req.headers.host!),'service-worker-allowed':'/','clear-site-data':'"cookies"'});
    res.end('<h1>cookies</h1>');
    return;
   }
   if(req.url==='/assets/app.js'){
    res.writeHead(200,{'content-type':'application/javascript'});
    res.end('console.log("preview script");');
    return;
   }
   res.writeHead(200,{'content-type':'text/plain'});
   res.end(`echo: ${req.url}`);
  });
  mockAppServer.on('upgrade',(req,socket)=>{
   receivedRequests.push({url:req.url||'/',headers:req.headers});
   const key=String(req.headers['sec-websocket-key']||'');
   const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
   const extra = appCookies(req.headers.host!).map(c => 'Set-Cookie: ' + c + '\r\n').join('') +
     'Service-Worker-Allowed: /\r\nClear-Site-Data: "cookies"\r\n';
   if (req.url === '/reject') {
    socket.end('HTTP/1.1 403 Forbidden\r\n' + extra + 'Content-Length: 0\r\nConnection: close\r\n\r\n');
    return;
   }
   socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'+
    'Upgrade: websocket\r\n'+
    'Connection: Upgrade\r\n'+extra+
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
   );
   socket.end();
  });
  mockAppServer.listen(0,'127.0.0.1',()=>{
   const addr=mockAppServer.address() as any;
   mockAppPort=addr.port;
   resolve();
  });
 });

 app=await createApp();
 await app.listen({host:'127.0.0.1',port:0});
 const inv=store.issueInvite(undefined,'owner');
 const r=store.redeemInvite(inv.token,'Owner');
 user=r.user;
 ownerToken=r.token;
 project=store.put('projects',{name:'Preview Project'});
 repo=store.put('repos',{name:'test-repo',projectId:project.id,base:'main',port:mockAppPort});
});

afterAll(async()=>{
 await app.close();
 await new Promise<void>(resolve=>mockAppServer.close(()=>resolve()));
 await cleanupTempRoot(dir,store.db);
});

const BASE_ENV_KEYS=['RELAY_PREVIEW_BASE_URL','ORCHESTRA_PREVIEW_BASE_URL','RELAY_PREVIEW_BASE_DOMAIN','ORCHESTRA_PREVIEW_BASE_DOMAIN','RELAY_PREVIEW_URL','ORCHESTRA_PREVIEW_URL','RELAY_ALLOW_SAME_ORIGIN_PREVIEW','ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW','RELAY_TLS_CERT','ORCHESTRA_TLS_CERT','RELAY_PREVIEW_PORT','ORCHESTRA_PREVIEW_PORT'];
const clearBaseEnv=()=>Object.fromEntries(BASE_ENV_KEYS.map(k=>[k,undefined])) as Record<string,string|undefined>;

test('previewOriginConfig parses base domain/url, rejects bad values without inferring the public port',async()=>{
  const cfg=(env:Record<string,string>)=>withEnv({...clearBaseEnv(),...env},async()=>origin.previewOriginConfig());
  const ok=await cfg({RELAY_PREVIEW_BASE_URL:'http://localhost:4311'}) as any;
  assert.deepEqual([ok.mode,ok.scheme,ok.hostname,ok.port,ok.suffix],['origin','http','localhost',4311,'localhost:4311']);
  const domain=await cfg({ORCHESTRA_PREVIEW_BASE_DOMAIN:'*.preview.example.com'}) as any;
  assert.deepEqual([domain.mode,domain.scheme,domain.suffix,domain.secure],['origin','http','preview.example.com',false]);
  const tls=await cfg({RELAY_PREVIEW_BASE_URL:'https://preview.example.com'}) as any;
  assert.deepEqual([tls.scheme,tls.suffix,tls.secure,tls.baseOrigin],['https','preview.example.com',true,'https://preview.example.com']);
  const loop=await cfg({RELAY_PREVIEW_BASE_DOMAIN:'localhost:4400',RELAY_PREVIEW_PORT:'4311'}) as any;
  assert.equal(loop.suffix,'localhost:4400');
  const defaultPort=await cfg({RELAY_PREVIEW_BASE_DOMAIN:'localhost',RELAY_PREVIEW_PORT:'4400'}) as any;
  assert.equal(defaultPort.baseOrigin,'http://localhost');
  assert.equal((await cfg({})).mode,'unconfigured');
  for(const bad of ['http://127.0.0.1:4311','http://[::1]:4311','http://a.example.com/path','http://u:p@a.example.com','ftp://a.example.com','http://a.example.com?x=1','not a url']){
    assert.equal((await cfg({RELAY_PREVIEW_BASE_URL:bad})).mode,'invalid',bad);
  }
  for(const bad of ['Preview.Example.com','10.0.0.1','0x7f000001','a_b.example.com','exa mple.com','.example.com','a..b','preview.example.com:99999','preview.example.com:0']){
    assert.equal((await cfg({RELAY_PREVIEW_BASE_DOMAIN:bad})).mode,'invalid',bad);
  }
  // an invalid base never silently falls back to any other mode: links fail closed
  await withEnv({...clearBaseEnv(),RELAY_PREVIEW_BASE_DOMAIN:'10.0.0.1',RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
   const d=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort,name:'mock-invalid-base'});
   assert.throws(()=>deploymentLink(d,user.id),/Invalid preview base domain/);
  });
});

test('deployment labels are strict DNS labels and Host matching is exact',()=>{
  const id='123e4567-e89b-42d3-a456-426614174000';
  const label=origin.deploymentLabel(id);
  assert.equal(label,'d-123e4567e89b42d3a456426614174000');
  assert.match(label,/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
  assert.equal(origin.deploymentIdFromLabel(label),id);
  assert.throws(()=>origin.deploymentLabel('not-a-uuid'));
  assert.equal(origin.deploymentIdFromLabel('d-123E4567e89b42d3a456426614174000'),undefined);
  assert.equal(origin.deploymentIdFromLabel('x-123e4567e89b42d3a456426614174000'),undefined);
  assert.equal(origin.deploymentIdFromLabel('d-123e4567e89b42d3a45642661417400'),undefined);
  const cfg:any={mode:'origin',scheme:'http',hostname:'localhost',port:4311,suffix:'localhost:4311',baseOrigin:'http://localhost:4311',secure:false};
  const good=origin.resolvePreviewHost(`${label}.localhost:4311`,cfg) as any;
  assert.deepEqual([good.kind,good.id,good.origin],['deployment',id,`http://${label}.localhost:4311`]);
  assert.equal(origin.resolvePreviewHost('localhost:4311',cfg).kind,'base');
  for(const bad of [`${label}.localhost:4312`,`${label}.localhost`,`${label}.localhost:4311.`,`${label}.localhost.:4311`,`${label.toUpperCase()}.localhost:4311`,`evil.${label}.localhost:4311`,`${label}.evil.com`,`${label}.localhost:4311@evil.com`,`x.localhost:4311`,'',undefined,['a']]){
    assert.equal(origin.resolvePreviewHost(bad as any,cfg).kind,'unknown',String(bad));
  }
  assert.deepEqual(origin.cookieValues('a=1; orch_pv2_x=bad; b=2; orch_pv2_x=good','orch_pv2_x'),['bad','good']);
  assert.equal(origin.isolatedCookieName(label,true),`__Host-orch_pv2_${label}`);
  assert.match(origin.isolatedSessionCookie(label,'s',true),/^__Host-orch_pv2_d-[0-9a-f]+=s; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
  const req=(method:string,headers:Record<string,string>)=>({method,headers}) as any;
  const own='http://a.localhost:1';
  assert.equal(origin.crossOriginRequestBlocked(req('GET',{'sec-fetch-site':'same-origin','sec-fetch-mode':'cors'}),own),undefined);
  assert.equal(origin.crossOriginRequestBlocked(req('GET',{}),own),undefined);
  assert.equal(origin.crossOriginRequestBlocked(req('GET',{'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'document'}),own),undefined);
  assert.ok(origin.crossOriginRequestBlocked(req('GET',{'sec-fetch-site':'same-site','sec-fetch-mode':'cors'}),own));
  assert.ok(origin.crossOriginRequestBlocked(req('GET',{'sec-fetch-site':'same-site','sec-fetch-mode':'no-cors','sec-fetch-dest':'script'}),own));
  assert.ok(origin.crossOriginRequestBlocked(req('GET',{'sec-fetch-site':'same-site','sec-fetch-mode':'navigate','sec-fetch-dest':'iframe'}),own));
  assert.ok(origin.crossOriginRequestBlocked(req('POST',{'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'document'}),own));
  assert.ok(origin.crossOriginRequestBlocked(req('POST',{origin:'http://b.localhost:1'}),own));
  assert.ok(origin.crossOriginRequestBlocked(req('POST',{origin:'null'}),own));
  assert.equal(origin.crossOriginRequestBlocked(req('POST',{origin:own}),own),undefined);
});

async function rawRequest(port:number,opts:{host?:string,path?:string,method?:string,headers?:Record<string,string>,body?:string}){
  return new Promise<{status:number,headers:http.IncomingHttpHeaders,body:string}>((resolve,reject)=>{
   const headers:Record<string,string>={...(opts.host?{host:opts.host}:{}),...opts.headers};
   const r=http.request({host:'127.0.0.1',port,path:opts.path||'/',method:opts.method||'GET',headers},res=>{
    let body='';
    res.setEncoding('utf8');
    res.on('data',c=>body+=c);
    res.on('end',()=>resolve({status:res.statusCode||0,headers:res.headers,body}));
   });
   r.on('error',reject);
   r.end(opts.body);
  });
}

function wsHandshake(port:number,host:string,cookie:string,originHeader?:string,path='/ws'){
  return new Promise<string>((resolve,reject)=>{
   const s=net.connect(port,'127.0.0.1',()=>s.write(
    `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer app-key\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${cookie?`Cookie: ${cookie}\r\n`:''}${originHeader?`Origin: ${originHeader}\r\n`:''}\r\n`
   ));
   let data='';
   s.setTimeout(3000,()=>s.destroy(new Error('ws handshake timeout')));
   s.on('data',c=>data+=c);
   s.on('close',()=>resolve(data));
   s.on('error',reject);
  });
}

async function startPreviewServer(){
  return withEnv({RELAY_PREVIEW_PORT:'0'},async()=>{
   const s=serveDeployments('127.0.0.1');
   await new Promise<void>(r=>s.once('listening',()=>r()));
   return s;
  });
}
const closeServer=(s:http.Server)=>new Promise<void>(r=>s.close(()=>r()));

test('per-deployment origins isolate two simultaneously authorized deployments',async()=>{
  // Deployment B has its own upstream so responses prove which deployment was reached.
  const upstreamB=http.createServer((req,res)=>{
   res.writeHead(200,{'content-type':'text/html'});
   res.end(`<h1>Upstream B ${req.url}</h1>`);
  });
  upstreamB.on('upgrade',(req,socket)=>{
   const accept=createHash('sha1').update(String(req.headers['sec-websocket-key'])+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
   socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise<void>(r=>upstreamB.listen(0,'127.0.0.1',()=>r()));
  const portB=(upstreamB.address() as any).port;
  const mk=(port:number,name:string)=>store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port,name});
  const A=mk(mockAppPort,'iso-a');
  const B=mk(portB,'iso-b');
  const previewServer=await startPreviewServer();
  try{
   const port=(previewServer.address() as any).port;
   const labelA=origin.deploymentLabel(A.id);
   const hostA=`${labelA}.localhost:${port}`;
   const hostB=`${origin.deploymentLabel(B.id)}.localhost:${port}`;
   const originA=`http://${hostA}`;
   const originB=`http://${hostB}`;
   await withEnv({...clearBaseEnv(),RELAY_BASE_URL:'http://localhost:4310',RELAY_PREVIEW_BASE_URL:`http://localhost:${port}`,RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
    // -- links: per-deployment origins, never the dashboard origin, even with the legacy opt-in set
    const linkA=deploymentLink(A,user.id);
    const linkB=deploymentLink(B,user.id);
    assert.ok(linkA.startsWith(`${originA}/__orchestra/open#`),linkA);
    assert.ok(linkB.startsWith(`${originB}/__orchestra/open#`),linkB);
    assert.ok(!linkA.includes('localhost:4310')&&!linkA.includes('/deployment/')&&!linkA.includes('/preview/'));
    const tokA=linkA.split('#')[1],tokB=linkB.split('#')[1];
    // the HTTP API generates the same shape and does not need a trusted dashboard Host
    const api=await app.inject({method:'POST',url:`/api/previews/${A.id}/link`,headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.ddienlin.de'}});
    assert.equal(api.statusCode,200,api.body);
    assert.ok(api.json().url.startsWith(`${originA}/__orchestra/open#`));

    // -- unknown hosts / wrong port / base host / hostile Host values
    for(const host of [`localhost:${port}`,`x.localhost:${port}`,`${labelA}.localhost:${port+1}`,`${labelA}.localhost`,`${labelA}.evil.example:${port}`,`127.0.0.1:${port}`,`${labelA.toUpperCase()}.localhost:${port}`]){
     const r=await rawRequest(port,{host,path:'/'});
     assert.equal(r.status,421,host);
     assert.doesNotMatch(r.body,/Upstream|Mock Preview/);
    }
    const baseHost=await rawRequest(port,{host:`localhost:${port}`,path:'/open'});
    assert.equal(baseHost.status,421);
    // well-formed label for a deployment that does not exist
    assert.equal((await rawRequest(port,{host:`${origin.deploymentLabel('00000000-0000-4000-8000-000000000000')}.localhost:${port}`})).status,404);
    // legacy shared-origin routes never serve deployment content here
    assert.equal((await rawRequest(port,{host:hostA,path:'/open'})).status,401);
    assert.equal((await rawRequest(port,{host:hostA,path:'/claim',method:'POST',body:tokA})).status,401);

    // -- open page is served only under the reserved prefix, with strict CSP
    const open=await rawRequest(port,{host:hostA,path:'/__orchestra/open'});
    assert.equal(open.status,200);
    assert.match(String(open.headers['content-security-policy']),/default-src 'none'/);
    assert.ok(open.body.includes('data-claim-url="/__orchestra/claim"'));
    assert.equal((await rawRequest(port,{host:hostA,path:'/__orchestra/other'})).status,404);

    // -- unauthenticated requests are refused; a link token is not a session
    assert.equal((await rawRequest(port,{host:hostA,path:'/'})).status,401);
    const tokenAsCookie=`${origin.isolatedCookieName(labelA,false)}=${tokA}`;
    assert.equal((await rawRequest(port,{host:hostA,path:'/',headers:{cookie:tokenAsCookie}})).status,401);

    // -- a link token for A cannot be claimed on B's host
    assert.equal((await rawRequest(port,{host:hostB,path:'/__orchestra/claim',method:'POST',body:tokA})).status,401);
    // -- claims must come from the deployment's own origin
    assert.equal((await rawRequest(port,{host:hostA,path:'/__orchestra/claim',method:'POST',body:tokA,headers:{origin:originB}})).status,403);
    assert.equal((await rawRequest(port,{host:hostA,path:'/__orchestra/claim',method:'POST',body:tokA,headers:{'sec-fetch-site':'same-site'}})).status,403);

    // -- claim both; each yields a cookie named for its own label
    const claimA=await rawRequest(port,{host:hostA,path:'/__orchestra/claim',method:'POST',body:tokA,headers:{origin:originA,'sec-fetch-site':'same-origin'}});
    const claimB=await rawRequest(port,{host:hostB,path:'/__orchestra/claim',method:'POST',body:tokB,headers:{origin:originB}});
    assert.equal(claimA.status,200);
    assert.equal(claimB.status,200);
    const setA=([] as string[]).concat(claimA.headers['set-cookie']||[]);
    const setB=([] as string[]).concat(claimB.headers['set-cookie']||[]);
    assert.equal(setA.length,1);
    assert.ok(setA[0].startsWith(`orch_pv2_${labelA}=`));
    assert.match(setA[0],/HttpOnly/);assert.match(setA[0],/SameSite=Strict/);assert.match(setA[0],/Path=\//);
    assert.doesNotMatch(setA[0],/Domain=/i);
    const cookieA=setA[0].split(';')[0],cookieB=setB[0].split(';')[0];
    assert.notEqual(cookieA.split('=')[0],cookieB.split('=')[0]);
    // replay of a consumed link token fails
    assert.equal((await rawRequest(port,{host:hostA,path:'/__orchestra/claim',method:'POST',body:tokA})).status,401);

    // A stale deployment's first request persists lastUsed; subsequent requests are throttled.
    const stale = Date.now() - 120_000;
    store.put('deployments',{id:A.id,lastUsed:stale});
    const revision = store.storeRevision();
    assert.equal((await rawRequest(port,{host:hostA,path:'/throttle',headers:{cookie:cookieA}})).status,200);
    assert.ok(store.get('deployments',A.id)?.lastUsed > stale);
    const touchedRevision = store.storeRevision();
    assert.ok(touchedRevision > revision);
    for (const path of ['/a','/b','/c']) {
     assert.equal((await rawRequest(port,{host:hostA,path,headers:{cookie:cookieA}})).status,200);
    }
    assert.equal(store.storeRevision(),touchedRevision);

    // -- both authorized at once; each host reaches only its own upstream
    const a=await rawRequest(port,{host:hostA,path:'/',headers:{cookie:cookieA}});
    const b=await rawRequest(port,{host:hostB,path:'/x',headers:{cookie:cookieB}});
    assert.equal(a.status,200);assert.match(a.body,/Mock Preview App/);
    assert.equal(b.status,200);assert.match(b.body,/Upstream B \/x/);
    // the application's own CSP is preserved (scripts allowed on its own origin) and CORP defaults on
    assert.equal(a.headers['content-security-policy'],"default-src * 'unsafe-inline' 'unsafe-eval'");
    assert.equal(a.headers['cross-origin-resource-policy'],'same-origin');

    // -- A's grant never authorizes B's host (cookie replayed under B's name, or A's cookie as-is)
    const nameB=cookieB.split('=')[0],secretA=cookieA.split('=')[1];
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:cookieA}})).status,401);
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:`${nameB}=${secretA}`}})).status,401);
    assert.equal((await rawRequest(port,{host:hostB,path:'/',method:'POST',body:'x',headers:{cookie:`${nameB}=${secretA}`,origin:originB}})).status,401);
    // tossed duplicate cookies cannot lock the legitimate session out
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:`${nameB}=tossed; ${cookieB}`}})).status,200);
    // legacy cookies / Authorization are not accepted
    assert.equal((await rawRequest(port,{host:hostA,path:'/',headers:{cookie:`relay_deployment=${secretA}; relay_preview_${A.id}=${secretA}`}})).status,401);
    assert.equal((await rawRequest(port,{host:hostA,path:'/',headers:{authorization:`Bearer ${ownerToken}`}})).status,401);

    // -- cross-origin (A -> B) credentialed requests are refused even with a valid B cookie
    for(const [method,extra] of [
     ['GET',{'sec-fetch-site':'same-site','sec-fetch-mode':'cors','sec-fetch-dest':'empty',origin:originA}],
     ['GET',{'sec-fetch-site':'cross-site','sec-fetch-mode':'no-cors','sec-fetch-dest':'script'}],
     ['POST',{'sec-fetch-site':'same-site','sec-fetch-mode':'cors',origin:originA}],
     ['POST',{origin:originA}],
     ['POST',{origin:'null'}]
    ] as [string,Record<string,string>][]){
     const r=await rawRequest(port,{host:hostB,path:'/api',method,body:method==='POST'?'x':undefined,headers:{cookie:cookieB,...extra}});
     assert.equal(r.status,403,`${method} ${JSON.stringify(extra)}`);
    }
    // ...while same-origin and top-level navigations work
    assert.equal((await rawRequest(port,{host:hostB,path:'/api',method:'POST',body:'x',headers:{cookie:cookieB,origin:originB,'sec-fetch-site':'same-origin'}})).status,200);
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:cookieB,'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'document'}})).status,200);

    // -- upstream cookie / service-worker / site-data headers are stripped; internal cookies are not forwarded
    const sc=await rawRequest(port,{host:hostA,path:'/set-cookie',headers:{cookie:`${cookieA}; app_session=keepme; orch_pv2_other=1; __Host-orch_pv2_other=1`}});
    assert.equal(sc.status,200);
    assert.equal(sc.headers['set-cookie'],undefined);
    assert.equal(sc.headers['service-worker-allowed'],undefined);
    assert.equal(sc.headers['clear-site-data'],undefined);
    const seen=receivedRequests[receivedRequests.length-1];
    assert.equal(seen.headers.cookie,'app_session=keepme');
    assert.equal(seen.headers.authorization,undefined);
    assert.equal(seen.headers['x-forwarded-host'],hostA);
    assert.equal(seen.headers['x-forwarded-prefix'],undefined);

    // -- Service-Worker: script requests are rejected, even authenticated
    assert.equal((await rawRequest(port,{host:hostA,path:'/sw.js',headers:{cookie:cookieA,'service-worker':'script'}})).status,403);

    // -- WebSockets: Origin must equal the deployment's own origin; missing Origin and sibling origins rejected
    assert.match(await wsHandshake(port,hostA,cookieA,originA),/101 Switching Protocols/);
    assert.match(await wsHandshake(port,hostB,cookieB,originB),/101 Switching Protocols/);
    for(const [h,c,o] of [
     [hostB,cookieB,originA],[hostB,cookieB,undefined],[hostB,cookieB,'null'],[hostB,cookieB,'http://localhost:4310'],
     [hostB,cookieA,originB],[hostB,'',originB],[hostB,cookieB,`${originB}/`],
     [`x.localhost:${port}`,cookieB,originB],[`localhost:${port}`,cookieB,`http://localhost:${port}`]
    ] as [string,string,string|undefined][]){
     assert.doesNotMatch(await wsHandshake(port,h,c,o),/101 Switching Protocols/,`${h} ${c.slice(0,24)} ${o}`);
    }
    assert.doesNotMatch(await wsHandshake(port,hostA,cookieA,originA,'/__orchestra/claim'),/101 Switching Protocols/);

    // -- the dashboard origin never serves deployment content in this mode, even with the legacy opt-in
    for(const prefix of ['preview','deployment']){
     const dash=await app.inject({method:'GET',url:`/${prefix}/${A.id}/`,headers:{cookie:`relay_deployment_${A.id}=${secretA}`}});
     assert.equal(dash.statusCode,403);
     assert.match(dash.body,/Dashboard-origin deployment proxying is retired/);
     assert.equal((await app.inject({method:'GET',url:`/${prefix}/${A.id}/open`})).statusCode,403);
     assert.equal((await app.inject({method:'POST',url:`/${prefix}/${A.id}/claim`,payload:tokA})).statusCode,403);
    }
    const viaReferer=await app.inject({method:'GET',url:'/src/main.ts',headers:{cookie:`relay_active_deployment=${A.id}`,referer:`http://localhost:4310/deployment/${A.id}/`}});
    assert.ok(!String(viaReferer.body).includes('Upstream')&&!String(viaReferer.body).includes('echo:'));

    // -- stopped deployments and revoked users lose access immediately
    store.put('deployments',{id:B.id,status:'stopped'});
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:cookieB}})).status,401);
    store.put('deployments',{id:B.id,status:'running'});
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:cookieB}})).status,200);
    store.put('users',{id:user.id,disabled:true});
    assert.equal((await rawRequest(port,{host:hostB,path:'/',headers:{cookie:cookieB}})).status,401);
    store.put('users',{id:user.id,disabled:false});

    // -- a different base (config change) never honours sessions issued under the old namespace
    await withEnv({RELAY_PREVIEW_BASE_URL:`http://other.test:${port}`},async()=>{
     assert.equal((await rawRequest(port,{host:hostA,path:'/',headers:{cookie:cookieA}})).status,421);
    });
   });
  }finally{
   await closeServer(previewServer);
   await closeServer(upstreamB);
  }
});

test('Secure __Host- session cookie is used when the preview base is https',async()=>{
  const A=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort,name:'iso-https'});
  const previewServer=await startPreviewServer();
  try{
   const port=(previewServer.address() as any).port;
   await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:'https://dashboard.example.com',RELAY_PREVIEW_BASE_URL:`https://preview.example.com:${port}`},async()=>{
    const label=origin.deploymentLabel(A.id);
    const host=`${label}.preview.example.com:${port}`;
    const link=deploymentLink(A,user.id);
    assert.ok(link.startsWith(`https://${host}/__orchestra/open#`));
    const claim=await rawRequest(port,{host,path:'/__orchestra/claim',method:'POST',body:link.split('#')[1],headers:{origin:`https://${host}`}});
    assert.equal(claim.status,200);
    const sc=String(([] as string[]).concat(claim.headers['set-cookie']||[])[0]);
    assert.ok(sc.startsWith(`__Host-orch_pv2_${label}=`),sc);
    assert.match(sc,/; Secure/);
    const r=await rawRequest(port,{host,path:'/',headers:{cookie:sc.split(';')[0]}});
    assert.equal(r.status,200);
    assert.equal(receivedRequests[receivedRequests.length-1].headers['x-forwarded-proto'],'https');
    // a dashboard that shares the base origin is refused
    await withEnv({ORCHESTRA_BASE_URL:`https://preview.example.com:${port}`},async()=>{
     assert.throws(()=>deploymentLink(A,user.id),/dashboard origin/);
    });
   });
  }finally{
   await closeServer(previewServer);
  }
});

const settingsPath='/api/settings/deployment-previews';
function putPreviewOrigin(baseOrigin:string|null,headers:Record<string,string>={}){
 return app.inject({method:'PUT',url:settingsPath,payload:{baseOrigin},headers:{authorization:`Bearer ${ownerToken}`,...headers}});
}
function readPreviewSettings(headers:Record<string,string>={}){
 return app.inject({method:'GET',url:settingsPath,headers:{authorization:`Bearer ${ownerToken}`,...headers}});
}

test('preview settings authorize access, reject unsafe inputs and audit a canonical singleton',async()=>{
 const member=store.redeemInvite(store.issueInvite(undefined,'member').token,'Preview member');
 const admin=store.redeemInvite(store.issueInvite(undefined,'admin').token,'Preview admin');
 await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:undefined,RELAY_BASE_URL:undefined,PORT:'4310',ORCHESTRA_PREVIEW_PORT:'4311'},async()=>{
  const good='http://localhost:4311';
  const local={host:'localhost:4310'};
  for(const method of ['GET','PUT']){
   const request={method,url:settingsPath,...(method==='PUT'?{payload:{baseOrigin:good}}:{})};
   assert.equal((await app.inject(request)).statusCode,401);
   assert.equal((await app.inject({...request,headers:{authorization:`Bearer ${member.token}`}})).statusCode,403);
  }
  assert.deepEqual((await readPreviewSettings()).json(),{savedBaseOrigin:null,effective:{mode:'unconfigured',source:'none'}});
  for(const baseOrigin of [
   '', 'localhost:4311', 'ftp://example.com', 'https://user:pass@example.com', 'https://@example.com',
   'https://example.com/a/..', 'https://example.com/%2e', 'https://example.com?', 'https://example.com/#', 'https://example.com//',
   'https://example.com\\', 'https://examp\tle.com', 'https://*.example.com', 'http://127.0.0.1', 'http://0x7f000001',
   'http://[::1]', 'https://-example.com', 'https://example.com.', 'https://%65xample.com', 'https://example.com:',
   'https://example.com:65536', 'https://example.com:0', `https://${'a'.repeat(250)}.test`, 'http://localhost:4310'
  ]){
   assert.equal((await putPreviewOrigin(baseOrigin,local)).statusCode,400,baseOrigin);
  }
  for(const payload of [{},{baseOrigin:42},{baseOrigin:good,allowSameOrigin:true}]){
   assert.equal((await app.inject({method:'PUT',url:settingsPath,payload,headers:{...local,authorization:`Bearer ${ownerToken}`}})).statusCode,400);
  }
  const remote=await putPreviewOrigin('https://preview.example.com',{host:'dashboard.example.com','x-forwarded-host':'localhost:4310'});
  assert.equal(remote.statusCode,400);
  assert.match(remote.json().error,/ORCHESTRA_BASE_URL/);
  assert.equal((await putPreviewOrigin('http://localhost:5000',{host:'localhost:5000'})).statusCode,400);
  for(const dashboard of ['https://preview.example.com:443/orchestra',`https://d-${'a'.repeat(32)}.preview.example.com`,`https://c-${'b'.repeat(32)}.preview.example.com.:8443`]){
   await withEnv({ORCHESTRA_BASE_URL:dashboard},async()=>{
    const collision=await putPreviewOrigin('https://preview.example.com');
    assert.equal(collision.statusCode,400);
    assert.match(collision.json().error,/dashboard origin/);
   });
  }
  assert.equal(store.get('system','deploymentPreviews'),undefined);
  try{
   const saved=await putPreviewOrigin('HTTP://LOCALHOST:4311/',{...local,authorization:`Bearer ${admin.token}`});
   assert.equal(saved.statusCode,200,saved.body);
   assert.deepEqual(saved.json(),{savedBaseOrigin:good,effective:{mode:'origin',source:'settings',baseOrigin:good}});
   assert.deepEqual((await readPreviewSettings(local)).json(),saved.json());
   assert.equal(store.get('system','deploymentPreviews')?.baseOrigin,good);
   assert.ok(store.all('audit').some(a=>a.actor===admin.user.id&&a.action==='deployment-previews.configure'));
   assert.equal((await putPreviewOrigin('https://localhost:4311/path',local)).statusCode,400);
   assert.equal(store.get('system','deploymentPreviews')?.baseOrigin,good);
   const reset=await putPreviewOrigin(null);
   assert.equal(reset.statusCode,200);
   assert.deepEqual(reset.json(),{savedBaseOrigin:null,effective:{mode:'unconfigured',source:'none'}});
   assert.equal(store.get('system','deploymentPreviews'),undefined);
   assert.ok(store.all('audit').some(a=>a.actor===user.id&&a.action==='deployment-previews.reset'));
  }finally{
   store.del('system','deploymentPreviews');
  }
 });
});

test('preview settings preserve isolated environment alias precedence and report invalid fallbacks without echoing raw values',async()=>{
 await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:'https://dashboard.example.test'},async()=>{
  await withEnv({ORCHESTRA_PREVIEW_BASE_URL:'https://orchestra.example.test',RELAY_PREVIEW_BASE_URL:'https://relay.example.test'},async()=>{
   assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'origin',source:'environment',baseOrigin:'https://relay.example.test'});
  });
  await withEnv({RELAY_PREVIEW_BASE_URL:'https://raw-secret@example.test',RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
   const reset=await putPreviewOrigin(null);
   assert.equal(reset.json().effective.mode,'invalid');
   assert.equal(reset.json().effective.source,'environment');
   assert.doesNotMatch(reset.body,/raw-secret/);
  });
  await withEnv({RELAY_PREVIEW_BASE_URL:'https://fallback.test'},async()=>{
   store.put('system',{id:'deploymentPreviews',baseOrigin:'malformed override'});
   try{
    const { effective } = (await readPreviewSettings()).json();
    assert.equal(effective.source,'settings');
    assert.equal(effective.mode,'invalid');
   }finally{
    store.del('system','deploymentPreviews');
   }
  });
 });
});

test('saving and resetting update links, deployment and console HTTP/WS on the running listener',async()=>{
 const deployment=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const consoleRow=store.put('consoles',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 const headers={authorization:`Bearer ${ownerToken}`};
 const dashboardPort=(app.server.address() as net.AddressInfo).port;
 const dashboard=`http://localhost:${dashboardPort}`;
 const getLink=(path:string)=>app.inject({method:'POST',url:path,headers});
 try{
  await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:dashboard,RELAY_PREVIEW_BASE_URL:`http://fallback.test:${port}`,RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
   const deploymentPath=`/api/deployments/${deployment.id}/link`;
   assert.match((await getLink(deploymentPath)).json().url,/\.fallback\.test:/);
   const saved=await putPreviewOrigin(`https://preview.test:${port}`);
   assert.deepEqual(saved.json().effective,{mode:'origin',source:'settings',baseOrigin:`https://preview.test:${port}`});
   for(const [label,apiPath,dashboardPath] of [
    [origin.deploymentLabel(deployment.id),deploymentPath,`/deployment/${deployment.id}`],
    [origin.consoleLabel(consoleRow.id),`/api/consoles/${consoleRow.id}/preview-link`,`/console/${consoleRow.id}`]
   ]){
    const reply=await getLink(apiPath);
    assert.equal(reply.statusCode,200,reply.body);
    const url=new URL(reply.json().url);
    assert.equal(url.origin,`https://${label}.preview.test:${port}`);
    assert.equal(url.pathname,'/__orchestra/open');
    assert.equal((await rawRequest(port,{host:url.host,path:url.pathname})).status,200);
    assert.equal((await rawRequest(port,{host:url.host})).status,401);
    const claim=await rawRequest(port,{host:url.host,path:'/__orchestra/claim',method:'POST',body:url.hash.slice(1),headers:{origin:url.origin}});
    assert.equal(claim.status,200,claim.body);
    const setCookie=claim.headers['set-cookie']?.[0]??'';
    assert.match(setCookie,new RegExp(`^__Host-orch_pv2_${label}=.+; Secure$`));
    const cookie=setCookie.split(';')[0];
    assert.equal((await rawRequest(port,{host:url.host,headers:{cookie}})).status,200);
    assert.equal((await rawRequest(port,{host:`${label}.fallback.test:${port}`,headers:{cookie,'x-forwarded-host':url.host}})).status,421);
    assert.match(await wsHandshake(port,url.host,cookie,url.origin),/101 Switching Protocols/);
    assert.doesNotMatch(await wsHandshake(port,url.host,cookie,dashboard),/101 Switching Protocols/);
    assert.equal((await app.inject({method:'GET',url:`${dashboardPath}/open`})).statusCode,403);
    assert.match(await wsHandshake(dashboardPort,`localhost:${dashboardPort}`,cookie,dashboard,dashboardPath),/403 Forbidden/);
    // If the operator later changes the dashboard origin to a generated hostname,
    // every consumer rejects the now-unsafe override rather than falling back.
    await withEnv({ORCHESTRA_BASE_URL:url.origin},async()=>{
     assert.equal((await readPreviewSettings()).json().effective.mode,'invalid');
     assert.equal((await getLink(apiPath)).statusCode,400);
     assert.equal((await rawRequest(port,{host:url.host,headers:{cookie}})).status,503);
     assert.doesNotMatch(await wsHandshake(port,url.host,cookie,url.origin),/101 Switching Protocols/);
     assert.equal((await app.inject({method:'GET',url:`${dashboardPath}/open`})).statusCode,403);
    });
   }
   const reset=await putPreviewOrigin(null);
   assert.deepEqual(reset.json().effective,{mode:'origin',source:'environment',baseOrigin:`http://fallback.test:${port}`});
   const link=new URL((await getLink(deploymentPath)).json().url);
   assert.equal((await rawRequest(port,{host:link.host,path:link.pathname})).status,200);
   assert.equal((await rawRequest(port,{host:`${origin.deploymentLabel(deployment.id)}.preview.test:${port}`,path:link.pathname})).status,421);
  });
 }finally{
  store.del('system','deploymentPreviews');
  await closeServer(previewServer);
 }
});

test('environment-only isolated previews accept a dashboard base URL with a path',async()=>{
 const deployment=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 const baseOrigin=`https://preview.example.test:${port}`;
 try{
  await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:'https://dashboard.example.test/orchestra',RELAY_BASE_URL:undefined,ORCHESTRA_PREVIEW_BASE_URL:baseOrigin},async()=>{
   assert.deepEqual((await readPreviewSettings()).json(),{savedBaseOrigin:null,effective:{mode:'origin',source:'environment',baseOrigin}});
   const link=await app.inject({method:'POST',url:`/api/deployments/${deployment.id}/link`,headers:{authorization:`Bearer ${ownerToken}`}});
   assert.equal(link.statusCode,200,link.body);
   const url=new URL(link.json().url);
   assert.equal(url.origin,`https://${origin.deploymentLabel(deployment.id)}.preview.example.test:${port}`);
   assert.equal((await rawRequest(port,{host:url.host,path:url.pathname})).status,200);
   const claim=await rawRequest(port,{host:url.host,path:'/__orchestra/claim',method:'POST',body:url.hash.slice(1),headers:{origin:url.origin}});
   assert.equal(claim.status,200,claim.body);
   const cookie=claim.headers['set-cookie']![0].split(';')[0];
   assert.equal((await rawRequest(port,{host:url.host,headers:{cookie}})).status,200);
   assert.match(await wsHandshake(port,url.host,cookie,url.origin),/101 Switching Protocols/);
  });
 }finally{
  await closeServer(previewServer);
 }
});


test('retired preview variables, grants, cookies and routes cannot activate either listener',async()=>{
 const deployment=store.put('deployments',{projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const consoleRow=store.put('consoles',{projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 const base=`http://localhost:${port}`;
 const dbGrantCount=store.all('previewGrants').length;
 const receivedCount=receivedRequests.length;
 const headers={authorization:`Bearer ${ownerToken}`};
 const dashboardPort=(app.server.address() as net.AddressInfo).port;
 try{
  await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:undefined,RELAY_BASE_URL:undefined},async()=>{
   for(const retiredEnv of [
    {},
    {ORCHESTRA_PREVIEW_URL:`http://127.0.0.1:${port}`,RELAY_PREVIEW_URL:base},
    {ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:'1',RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'true'},
    {ORCHESTRA_PREVIEW_URL:base,RELAY_PREVIEW_URL:'https://preview.example.test',ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:'true',RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'}
   ]){
    await withEnv(retiredEnv,async()=>{
     assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'unconfigured',source:'none'});
     for(const url of [`/api/deployments/${deployment.id}/link`,`/api/previews/${deployment.id}/link`,`/api/consoles/${consoleRow.id}/preview-link`]){
      const res=await app.inject({method:'POST',url,headers});
      assert.equal(res.statusCode,400,res.body);
      assert.match(res.json().error,/Isolated preview origin is not configured.*Settings → Deployment Previews/);
     }
     for(const path of ['/open','/claim','/']){
      const res=await rawRequest(port,{host:`localhost:${port}`,path,method:path==='/claim'?'POST':'GET',body:path==='/claim'?'old-token':undefined});
      assert.equal(res.status,503);
      assert.equal(res.headers['set-cookie'],undefined);
     }
     assert.doesNotMatch(await wsHandshake(port,`localhost:${port}`,'relay_deployment=old-token',base),/101 Switching Protocols/);
    });
   }
   assert.equal(store.all('previewGrants').length,dbGrantCount);

   for(const [kind,id,label] of [
    ['deployment',deployment.id,origin.deploymentLabel(deployment.id)],
    ['preview',deployment.id,origin.deploymentLabel(deployment.id)],
    ['console',consoleRow.id,origin.consoleLabel(consoleRow.id)]
   ]){
    const secret=`old-${kind}`;
    const oldGrant=store.put('previewGrants',{[`${kind}Id`]:id,userId:user.id,hash:store.hash(secret),expires:Date.now()+60_000});
    const cookie=`relay_${kind}=${secret}; relay_${kind}_${id}=${secret}; relay_active_${kind}=${id}`;
    const prefix=`/${kind}/${id}`;
    const host=`${label}.localhost:${port}`;
    await withEnv({RELAY_PREVIEW_URL:base,ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
     for(const [method,path] of [['GET','/open'],['POST','/claim'],['GET',`/asset?token=${secret}`]]){
      const res=await app.inject({method,url:prefix+path,headers:{...headers,cookie},...(method==='POST'?{payload:secret}:{})});
      assert.equal(res.statusCode,403);
      assert.equal(res.headers['set-cookie'],undefined);
     }
     assert.match(await wsHandshake(dashboardPort,`localhost:${dashboardPort}`,cookie,`http://localhost:${dashboardPort}`,`${prefix}/ws`),/403 Forbidden/);
     assert.match(await wsHandshake(dashboardPort,`localhost:${dashboardPort}`,cookie,`http://localhost:${dashboardPort}`),/403 Forbidden/);
     const dashboardAsset=await app.inject({url:'/src/old-preview.js',headers:{cookie,referer:`http://localhost:${dashboardPort}${prefix}/`}});
     assert.doesNotMatch(dashboardAsset.body,/echo: \/src\/old-preview.js/);
    });
    // Even after migration to an isolated base, a preexisting hostless grant cannot be claimed.
    await withEnv({ORCHESTRA_PREVIEW_BASE_URL:base,ORCHESTRA_BASE_URL:'http://dashboard.example.test'},async()=>{
     const claim=await rawRequest(port,{host,path:'/__orchestra/claim',method:'POST',body:secret});
     assert.equal(claim.status,401);
     assert.equal(claim.headers['set-cookie'],undefined);
     assert.equal((await rawRequest(port,{host,headers:{cookie}})).status,401);
     store.put('previewGrants',{id:oldGrant.id,claimed:true});
     const renamedCookie=`${origin.isolatedCookieName(label,false)}=${secret}`;
     assert.equal((await rawRequest(port,{host,headers:{cookie:renamedCookie}})).status,401);
     assert.doesNotMatch(await wsHandshake(port,host,renamedCookie,`http://${host}`),/101 Switching Protocols/);
    });
   }
   assert.equal(receivedRequests.length,receivedCount);
  });
 }finally{
  await closeServer(previewServer);
 }
});

test('direct local isolated fallback works without a declared dashboard URL',async()=>{
 const deployment=store.put('deployments',{projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 const dashboardPort=(app.server.address() as net.AddressInfo).port;
 const baseOrigin=`http://localhost:${port}`;
 try{
  await withEnv({...clearBaseEnv(),PORT:String(dashboardPort),ORCHESTRA_PREVIEW_PORT:String(port),ORCHESTRA_PREVIEW_BASE_URL:baseOrigin,ORCHESTRA_BASE_URL:undefined,RELAY_BASE_URL:undefined},async()=>{
   const headers={host:`127.0.0.1:${dashboardPort}`,'x-forwarded-host':`localhost:${port}`,'x-forwarded-proto':'https'};
   assert.deepEqual((await readPreviewSettings(headers)).json().effective,{mode:'origin',source:'environment',baseOrigin});
   const link=(requestHeaders:Record<string,string>)=>app.inject({method:'POST',url:`/api/deployments/${deployment.id}/link`,headers:{authorization:`Bearer ${ownerToken}`,...requestHeaders}});
   for(const [host,error] of [[`localhost:${port}`,/dashboard origin/],[`127.1:${dashboardPort}`,/ORCHESTRA_BASE_URL/]] as const){
    const requestHeaders={host,'x-forwarded-host':headers.host};
    const { effective }=(await readPreviewSettings(requestHeaders)).json();
    assert.equal(effective.mode,'invalid');
    assert.match(effective.error,error);
    const blocked=await link(requestHeaders);
    assert.equal(blocked.statusCode,400,blocked.body);
    assert.equal(blocked.json().error,effective.error);
   }
   const reply=await link(headers);
   assert.equal(reply.statusCode,200,reply.body);
   const url=new URL(reply.json().url);
   assert.equal(url.origin,`http://${origin.deploymentLabel(deployment.id)}.localhost:${port}`);
   assert.equal((await rawRequest(port,{host:url.host,path:url.pathname})).status,200);
   const claim=await rawRequest(port,{host:url.host,path:'/__orchestra/claim',method:'POST',body:url.hash.slice(1),headers:{origin:url.origin}});
   assert.equal(claim.status,200,claim.body);
   const cookie=claim.headers['set-cookie']![0].split(';')[0];
   assert.equal((await rawRequest(port,{host:url.host,headers:{cookie}})).status,200);
   assert.match(await wsHandshake(port,url.host,cookie,url.origin),/101 Switching Protocols/);
  });
 }finally{
  await closeServer(previewServer);
 }
});

test('forwarded isolated previews require a declared dashboard URL and reject public collisions',async()=>{
 const deployment=store.put('deployments',{projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const consoleRow=store.put('consoles',{projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 const dashboardPort=(app.server.address() as net.AddressInfo).port;
 // Simulate public addresses forwarded to the local listeners by preserving Host.
 const [previewPublicPort,dashboardPublicPort]=[5432,6543,7654,8765].filter(candidate=>candidate!==port&&candidate!==dashboardPort);
 const previewAuthority=`localhost:${previewPublicPort}`;
 const dashboardAuthority=`localhost:${dashboardPublicPort}`;
 const baseOrigin=`http://${previewAuthority}`;
 const link=(path:string,host:string)=>app.inject({method:'POST',url:path,headers:{authorization:`Bearer ${ownerToken}`,host,'x-forwarded-host':dashboardAuthority}});
 try{
  await withEnv({...clearBaseEnv(),PORT:String(dashboardPort),ORCHESTRA_PREVIEW_PORT:String(port),ORCHESTRA_PREVIEW_BASE_DOMAIN:previewAuthority,ORCHESTRA_BASE_URL:`http://${dashboardAuthority}/orchestra`,RELAY_BASE_URL:undefined},async()=>{
   const headers={host:dashboardAuthority,'x-forwarded-host':previewAuthority};
   assert.deepEqual((await readPreviewSettings(headers)).json().effective,{mode:'origin',source:'environment',baseOrigin});
   for(const [path,label] of [
    [`/api/deployments/${deployment.id}/link`,origin.deploymentLabel(deployment.id)],
    [`/api/consoles/${consoleRow.id}/preview-link`,origin.consoleLabel(consoleRow.id)]
   ]){
    const reply=await link(path,dashboardAuthority);
    assert.equal(reply.statusCode,200,reply.body);
    const url=new URL(reply.json().url);
    assert.equal(url.host,`${label}.${previewAuthority}`);
    const claim=await rawRequest(port,{host:url.host,path:'/__orchestra/claim',method:'POST',body:url.hash.slice(1),headers:{origin:url.origin}});
    assert.equal(claim.status,200,claim.body);
    const cookie=claim.headers['set-cookie']![0].split(';')[0];
    assert.equal((await rawRequest(port,{host:url.host,headers:{cookie}})).status,200);
    assert.match(await wsHandshake(port,url.host,cookie,url.origin),/101 Switching Protocols/);

    const protectedResponse = await rawRequest(port,{host:url.host,path:'/set-cookie',headers:{cookie,authorization:'Bearer app-key'}});
    assert.equal(protectedResponse.status,200);
    assert.equal(protectedResponse.headers['set-cookie'],undefined);
    assert.equal(receivedRequests.at(-1)?.headers.authorization,undefined);
    const handshake = await wsHandshake(port,url.host,cookie,url.origin);
    assert.match(handshake,/101 Switching/);
    assert.doesNotMatch(handshake,/set-cookie|service-worker-allowed|clear-site-data/i);
    assert.equal(receivedRequests.at(-1)?.headers.authorization,undefined);

    // Even with a distinct declaration, the observed dashboard Host may veto the request.
    const observed=await readPreviewSettings({host:previewAuthority,'x-forwarded-host':dashboardAuthority});
    assert.match(observed.json().effective.error,/dashboard origin/);
    assert.equal((await link(path,previewAuthority)).json().error,observed.json().effective.error);
    for(const [declared,host,error] of [
     [undefined,previewAuthority,/ORCHESTRA_BASE_URL/],
     [undefined,dashboardAuthority,/ORCHESTRA_BASE_URL/],
     [`${baseOrigin}/orchestra`,previewAuthority,/dashboard origin/]
    ] as const){
     await withEnv({ORCHESTRA_BASE_URL:declared},async()=>{
      const status=(await readPreviewSettings({host,'x-forwarded-host':dashboardAuthority})).json().effective;
      assert.equal(status.mode,'invalid');
      assert.equal(status.source,'environment');
      assert.match(status.error,error);
      const blocked=await link(path,host);
      assert.equal(blocked.statusCode,400,blocked.body);
      assert.equal(blocked.json().error,status.error);
      const http=await rawRequest(port,{host:url.host,headers:{cookie}});
      assert.equal(http.status,503,http.body);
      assert.ok(http.body.includes(status.error));
      assert.doesNotMatch(await wsHandshake(port,url.host,cookie,url.origin),/101 Switching Protocols/);
     });
    }
   }
  });
 }finally{
  await closeServer(previewServer);
 }
});

test('named preview subdomain helpers normalize, validate, slugify, and resolve hosts cleanly', () => {
  assert.equal(origin.normalizePreviewSubdomain('  My-App  '), 'my-app');
  assert.equal(origin.normalizePreviewSubdomain('   '), null);
  assert.equal(origin.normalizePreviewSubdomain(null), null);
  assert.equal(origin.normalizePreviewSubdomain(123), null);

  assert.equal(origin.isValidNamedPreviewLabel('a'), true);
  assert.equal(origin.isValidNamedPreviewLabel('prod-app-01'), true);
  assert.equal(origin.isValidNamedPreviewLabel('a'.repeat(63)), true);
  assert.equal(origin.isValidNamedPreviewLabel(''), false);
  assert.equal(origin.isValidNamedPreviewLabel('Prod'), false);
  assert.equal(origin.isValidNamedPreviewLabel('a.b'), false);
  assert.equal(origin.isValidNamedPreviewLabel('a_b'), false);
  assert.equal(origin.isValidNamedPreviewLabel('-a'), false);
  assert.equal(origin.isValidNamedPreviewLabel('a-'), false);
  assert.equal(origin.isValidNamedPreviewLabel('a'.repeat(64)), false);
  assert.equal(origin.isValidNamedPreviewLabel(`d-${'a'.repeat(32)}`), false);
  assert.equal(origin.isValidNamedPreviewLabel(`c-${'0'.repeat(32)}`), false);

  assert.deepEqual(origin.validatePreviewSubdomain(undefined), { ok: true, value: null });
  assert.deepEqual(origin.validatePreviewSubdomain(null), { ok: true, value: null });
  assert.deepEqual(origin.validatePreviewSubdomain(''), { ok: true, value: null });
  assert.equal(origin.validatePreviewSubdomain('   ').ok, false);
  assert.equal(origin.validatePreviewSubdomain(42).ok, false);
  assert.deepEqual(origin.validatePreviewSubdomain('  Prod-App  '), { ok: true, value: 'prod-app' });
  assert.equal(origin.validatePreviewSubdomain('a.b').ok, false);
  assert.equal(origin.validatePreviewSubdomain('bad_name').ok, false);
  assert.equal(origin.validatePreviewSubdomain('-lead').ok, false);
  assert.equal(origin.validatePreviewSubdomain('trail-').ok, false);
  assert.equal(origin.validatePreviewSubdomain('a'.repeat(64)).ok, false);
  assert.equal(origin.validatePreviewSubdomain(`D-${'A'.repeat(32)}`).ok, false);
  assert.equal(origin.validatePreviewSubdomain(`c-${'f'.repeat(32)}`).ok, false);

  assert.equal(origin.slugifyPreviewSubdomain('Prod App'), 'prod-app');
  assert.equal(origin.slugifyPreviewSubdomain('Café UI / v2!'), 'cafe-ui-v2');
  assert.equal(origin.slugifyPreviewSubdomain('---hello---'), 'hello');
  assert.equal(origin.slugifyPreviewSubdomain('!!!'), null);
  assert.equal(origin.slugifyPreviewSubdomain(`d-${'a'.repeat(32)}`), null);
  assert.equal(origin.slugifyPreviewSubdomain(`c_${'b'.repeat(32)}`), null);
  assert.equal(origin.slugifyPreviewSubdomain('a'.repeat(80)), 'a'.repeat(63));
  assert.equal(origin.slugifyPreviewSubdomain(`${'a'.repeat(62)} b`), 'a'.repeat(62));

  const cfg: any = { mode: 'origin', scheme: 'https', hostname: 'preview.example.com', suffix: 'preview.example.com', baseOrigin: 'https://preview.example.com', secure: true };
  const depId = '123e4567-e89b-42d3-a456-426614174000';
  const conId = '223e4567-e89b-42d3-a456-426614174000';
  const lookup = (label: string) => {
    if (label === 'prod-app') return { kind: 'deployment' as const, id: depId };
    if (label === 'dev-box') return { kind: 'console' as const, id: conId };
    return undefined;
  };
  assert.deepEqual(origin.resolvePreviewHost(`${origin.deploymentLabel(depId)}.preview.example.com`, cfg, lookup), {
    kind: 'deployment', id: depId, label: origin.deploymentLabel(depId),
    host: `${origin.deploymentLabel(depId)}.preview.example.com`,
    origin: `https://${origin.deploymentLabel(depId)}.preview.example.com`, isUuidLabel: true
  });
  assert.deepEqual(origin.resolvePreviewHost(`${origin.consoleLabel(conId)}.preview.example.com`, cfg, lookup), {
    kind: 'console', id: conId, label: origin.consoleLabel(conId),
    host: `${origin.consoleLabel(conId)}.preview.example.com`,
    origin: `https://${origin.consoleLabel(conId)}.preview.example.com`, isUuidLabel: true
  });
  assert.deepEqual(origin.resolvePreviewHost('prod-app.preview.example.com', cfg, lookup), {
    kind: 'deployment', id: depId, label: 'prod-app',
    host: 'prod-app.preview.example.com',
    origin: 'https://prod-app.preview.example.com', isUuidLabel: false
  });
  assert.deepEqual(origin.resolvePreviewHost('dev-box.preview.example.com', cfg, lookup), {
    kind: 'console', id: conId, label: 'dev-box',
    host: 'dev-box.preview.example.com',
    origin: 'https://dev-box.preview.example.com', isUuidLabel: false
  });
  assert.equal(origin.resolvePreviewHost('unknown.preview.example.com', cfg, lookup).kind, 'unknown');
  assert.equal(origin.resolvePreviewHost('prod-app.preview.example.com', cfg).kind, 'unknown');
  assert.equal(origin.resolvePreviewHost('Prod-App.preview.example.com', cfg, lookup).kind, 'unknown');
});

test('named deployment previews serve from canonical named origins, block UUID origins with 421, and revoke grants on rename/clear', async () => {
  const { configureDeployment } = await import('../src/server/deployments.js');
  const namedDep = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    status: 'running',
    port: mockAppPort,
    name: 'named-dep',
    previewSubdomain: 'staging-app'
  });
  const uuidDep = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    status: 'running',
    port: mockAppPort,
    name: 'uuid-dep'
  });
  const previewServer = await startPreviewServer();
  const port = (previewServer.address() as net.AddressInfo).port;
  try {
    await withEnv({ ...clearBaseEnv(), ORCHESTRA_BASE_URL: 'https://dashboard.example.com', ORCHESTRA_PREVIEW_BASE_URL: `https://preview.example.com:${port}` }, async () => {
      const namedHost = `staging-app.preview.example.com:${port}`;
      const namedOrigin = `https://${namedHost}`;
      const uuidHost = `${origin.deploymentLabel(namedDep.id)}.preview.example.com:${port}`;

      // 1. deploymentLink uses named subdomain, fixed-host mode stays unchanged
      const linkRes = await app.inject({ method: 'POST', url: `/api/deployments/${namedDep.id}/link`, headers: { authorization: `Bearer ${ownerToken}` } });
      assert.equal(linkRes.statusCode, 200, linkRes.body);
      const linkUrl = new URL(linkRes.json().url);
      assert.equal(linkUrl.origin, namedOrigin);
      assert.equal(linkUrl.pathname, '/__orchestra/open');

      // 2. Canonical UUID host is rejected with 421 on /, /__orchestra/open, /__orchestra/claim, and WS upgrade
      for (const [method, path, body] of [['GET', '/', undefined], ['GET', '/__orchestra/open', undefined], ['POST', '/__orchestra/claim', linkUrl.hash.slice(1)]] as const) {
        const res = await rawRequest(port, { host: uuidHost, path, method, body, headers: { origin: `https://${uuidHost}` } });
        assert.equal(res.status, 421, `${method} ${path} on UUID host must return 421`);
      }

      // 3. Named origin serves open, claim, HTTP proxy, and WS upgrade
      assert.equal((await rawRequest(port, { host: namedHost, path: '/__orchestra/open' })).status, 200);
      const claim = await rawRequest(port, { host: namedHost, path: '/__orchestra/claim', method: 'POST', body: linkUrl.hash.slice(1), headers: { origin: namedOrigin, 'sec-fetch-site': 'same-origin' } });
      assert.equal(claim.status, 200);
      const setCookie = ([] as string[]).concat(claim.headers['set-cookie'] || [])[0] || '';
      assert.ok(setCookie.startsWith('__Host-orch_pv2_staging-app='), setCookie);
      const cookie = setCookie.split(';')[0];

      assert.equal((await rawRequest(port, { host: namedHost, path: '/', headers: { cookie } })).status, 200);
      assert.match(await wsHandshake(port, namedHost, cookie, namedOrigin), /101 Switching Protocols/);
      // UUID host rejects WS upgrade even with a spoofed cookie or origin
      assert.doesNotMatch(await wsHandshake(port, uuidHost, `${origin.isolatedCookieName(origin.deploymentLabel(namedDep.id), true)}=${cookie.split('=')[1]}`, `https://${uuidHost}`), /101 Switching Protocols/);

      // 4. Patching customName only (omitting previewSubdomain) preserves previewSubdomain and existing grants
      const customPatch = await app.inject({
        method: 'PATCH',
        url: `/api/deployments/${namedDep.id}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { customName: 'Staging Renamed Label' }
      });
      assert.equal(customPatch.statusCode, 200);
      assert.equal(customPatch.json().previewSubdomain, 'staging-app');
      assert.equal((await rawRequest(port, { host: namedHost, path: '/', headers: { cookie } })).status, 200);

      // 5. Renaming previewSubdomain immediately invalidates old previewGrants and old host returns 421
      const grantsBeforeRename = store.all('previewGrants').filter((g) => g.deploymentId === namedDep.id);
      assert.ok(grantsBeforeRename.length >= 1);
      const renameRes = await app.inject({
        method: 'PATCH',
        url: `/api/deployments/${namedDep.id}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { previewSubdomain: 'prod-app' }
      });
      assert.equal(renameRes.statusCode, 200, renameRes.body);
      assert.equal(renameRes.json().previewSubdomain, 'prod-app');
      assert.equal(store.all('previewGrants').filter((g) => g.deploymentId === namedDep.id).length, 0);
      assert.equal((await rawRequest(port, { host: namedHost, path: '/', headers: { cookie } })).status, 421);
      assert.equal((await rawRequest(port, { host: uuidHost, path: '/' })).status, 421);

      const newLink = new URL((await app.inject({ method: 'POST', url: `/api/deployments/${namedDep.id}/link`, headers: { authorization: `Bearer ${ownerToken}` } })).json().url);
      assert.equal(newLink.origin, `https://prod-app.preview.example.com:${port}`);
      const newClaim = await rawRequest(port, { host: newLink.host, path: '/__orchestra/claim', method: 'POST', body: newLink.hash.slice(1), headers: { origin: newLink.origin } });
      assert.equal(newClaim.status, 200);
      const prodCookie = newClaim.headers['set-cookie']![0].split(';')[0];
      assert.equal((await rawRequest(port, { host: newLink.host, path: '/', headers: { cookie: prodCookie } })).status, 200);

      // 6. Clearing previewSubdomain (null or "") deletes grants and restores canonical UUID host
      const clearRes = await configureDeployment(namedDep.id, { previewSubdomain: null });
      assert.equal(clearRes?.previewSubdomain, null);
      assert.equal(store.all('previewGrants').filter((g) => g.deploymentId === namedDep.id).length, 0);
      assert.equal((await rawRequest(port, { host: newLink.host, path: '/', headers: { cookie: prodCookie } })).status, 421);

      const uuidLink = new URL((await app.inject({ method: 'POST', url: `/api/deployments/${namedDep.id}/link`, headers: { authorization: `Bearer ${ownerToken}` } })).json().url);
      assert.equal(uuidLink.host, uuidHost);
      const uuidClaim = await rawRequest(port, { host: uuidHost, path: '/__orchestra/claim', method: 'POST', body: uuidLink.hash.slice(1), headers: { origin: uuidLink.origin } });
      assert.equal(uuidClaim.status, 200);

      // 7. Unset previewSubdomain deployment continues using UUID host
      const otherUrl = new URL((await app.inject({ method: 'POST', url: `/api/deployments/${uuidDep.id}/link`, headers: { authorization: `Bearer ${ownerToken}` } })).json().url);
      assert.equal(otherUrl.host, `${origin.deploymentLabel(uuidDep.id)}.preview.example.com:${port}`);

      // 8. Fixed-host mode stays unchanged and ignores previewSubdomain
      store.put('deployments', { id: namedDep.id, publicAccess: true, previewSubdomain: 'fixed-ignored', previewInstance: '123e4567-e89b-42d3-a456-426614174099', containerId: 'a'.repeat(64), containerPort: mockAppPort });
      store.put('system', { id: 'deploymentPreviews', mode: 'fixed', baseOrigin: `https://fixed.example.com:${port}`, generation: 'a'.repeat(43) });
      try {
        assert.equal((await rawRequest(port, { host: 'fixed.example.com:' + port })).status, 404);
        const fixedLink = await app.inject({ method: 'POST', url: `/api/deployments/${namedDep.id}/link`, headers: { authorization: `Bearer ${ownerToken}` } });
        assert.equal(fixedLink.statusCode, 200, fixedLink.body);
        assert.ok(fixedLink.json().url.startsWith(`https://fixed.example.com:${port}/__orchestra/fixed/open#`));
      } finally {
        store.del('system', 'deploymentPreviews');
      }
    });
  } finally {
    store.del('deployments', namedDep.id);
    store.del('deployments', uuidDep.id);
    await closeServer(previewServer);
  }
});

test('named preview validation, global uniqueness across deployments and consoles, dashboard collisions, auto-derivation, concurrency, and /api/state previewOrigin', async () => {
  const { chmod, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { initGitSourceRepo } = await import('./helpers/git-fixture.js');
  const git = await import('../src/server/git.js');
  const { removeDeployment } = await import('../src/server/deployments.js');
  const { removeConsole } = await import('../src/server/consoles.js');

  const workDir = join(dir, 'named-api-fixture');
  const binDir = join(workDir, 'bin');
  const srcDir = join(workDir, 'src');
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, 'docker'), `#!/bin/sh
case "$1" in
  port) printf '127.0.0.1:${mockAppPort}\\n'; exit 0 ;;
  inspect) printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"HostConfig":{"Tmpfs":{}},"Pid":0,"Running":true,"Id":"cid-named","Image":"sha256:named"}'; exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  await chmod(join(binDir, 'docker'), 0o755);

  await initGitSourceRepo(srcDir, {
    userName: 'Tester',
    userEmail: 'tester@example.com',
    files: { 'index.ts': 'console.log("ok");\n' },
    commitMessage: 'init'
  });
  const gitRepo = await git.importRepository(srcDir, 'named-repo', project.id);
  const readyRepo = store.put('repos', { id: gitRepo.id, port: mockAppPort, previewCommand: 'echo ready' });

  const origPath = process.env.PATH || '';
  const createdDepIds: string[] = [];
  const createdConIds: string[] = [];
  const waitForDeploymentSettled = async (id: string, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    let cur = store.get('deployments', id);
    while (cur && cur.status === 'starting' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      cur = store.get('deployments', id);
    }
    return cur;
  };
  process.env.PATH = `${binDir}:${origPath}`;
  try {
    await withEnv({ ...clearBaseEnv(), ORCHESTRA_BASE_URL: 'https://app.preview.example.com', ORCHESTRA_PREVIEW_BASE_URL: 'https://preview.example.com' }, async () => {
      // 1. Dashboard single-label collision in settings & subdomain validation
      const collideSettings = await putPreviewOrigin('https://preview.example.com');
      assert.equal(collideSettings.statusCode, 400);
      assert.match(collideSettings.json().error, /dashboard origin/);

      // /api/state exposes safe public previewOrigin metadata without leaking errors or secrets
      const invalidState = await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}` } });
      assert.equal(invalidState.statusCode, 200);
      assert.deepEqual(invalidState.json().previewOrigin, { mode: 'invalid' });
      assert.doesNotMatch(invalidState.body, /dashboard origin/);

      await withEnv({ ORCHESTRA_BASE_URL: 'https://dashboard.example.com', RELAY_PREVIEW_BASE_URL: 'https://secret-user@bad.example.com' }, async () => {
        const secretState = await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}` } });
        assert.deepEqual(secretState.json().previewOrigin, { mode: 'invalid' });
        assert.doesNotMatch(secretState.body, /secret-user/);
      });

      await withEnv({ ORCHESTRA_BASE_URL: 'https://dashboard.example.com', ORCHESTRA_PREVIEW_BASE_URL: undefined, RELAY_PREVIEW_BASE_URL: undefined }, async () => {
        const unconfiguredState = await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}` } });
        assert.deepEqual(unconfiguredState.json().previewOrigin, { mode: 'unconfigured' });

        store.put('system', { id: 'deploymentPreviews', mode: 'fixed', baseOrigin: 'https://fixed.example.com', generation: 's'.repeat(43) });
        try {
          const fixedState = await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}` } });
          assert.deepEqual(fixedState.json().previewOrigin, { mode: 'fixed' });
          assert.doesNotMatch(fixedState.body, new RegExp('s'.repeat(20)));
        } finally {
          store.del('system', 'deploymentPreviews');
        }
      });

      // Valid origin state & ETag invalidation on preview origin env change
      await withEnv({ ORCHESTRA_BASE_URL: 'https://dashboard.example.com', ORCHESTRA_PREVIEW_BASE_URL: 'https://preview.example.com' }, async () => {
        const state1 = await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}` } });
        assert.deepEqual(state1.json().previewOrigin, {
          mode: 'origin',
          baseOrigin: 'https://preview.example.com',
          suffix: 'preview.example.com',
          scheme: 'https'
        });
        const etag1 = state1.headers.etag as string;
        assert.equal((await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}`, 'if-none-match': etag1 } })).statusCode, 304);
        await withEnv({ ORCHESTRA_PREVIEW_BASE_URL: 'https://other-preview.example.com' }, async () => {
          const state2 = await app.inject({ method: 'GET', url: '/api/state?view=summary', headers: { authorization: `Bearer ${ownerToken}`, 'if-none-match': etag1 } });
          assert.equal(state2.statusCode, 200);
          assert.equal(state2.json().previewOrigin.baseOrigin, 'https://other-preview.example.com');
        });
      });

      // 2. Dashboard collision rejects explicit previewSubdomain matching ORCHESTRA_BASE_URL or request Host (ignores X-Forwarded-Host)
      const dashColExplicit = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, previewSubdomain: 'app' }
      });
      assert.equal(dashColExplicit.statusCode, 400);
      assert.match(dashColExplicit.json().error, /dashboard hostname/);

      await withEnv({ ORCHESTRA_BASE_URL: 'https://dashboard.example.com' }, async () => {
        const reqHostCollision = await app.inject({
          method: 'POST',
          url: '/api/deployments',
          headers: { authorization: `Bearer ${ownerToken}`, host: 'portal.preview.example.com:8443' },
          payload: { repoId: readyRepo.id, previewSubdomain: 'portal' }
        });
        assert.equal(reqHostCollision.statusCode, 400);

        // X-Forwarded-Host is never trusted for collision checks
        const xfhRes = await app.inject({
          method: 'POST',
          url: '/api/previews',
          headers: { authorization: `Bearer ${ownerToken}`, host: 'dashboard.example.com', 'x-forwarded-host': 'edge.preview.example.com' },
          payload: { repoId: readyRepo.id, previewSubdomain: 'edge' }
        });
        assert.equal(xfhRes.statusCode, 200, xfhRes.body);
        createdDepIds.push(xfhRes.json().deployment.id);
        assert.equal(xfhRes.json().deployment.previewSubdomain, 'edge');
      });

      // Auto-derivation colliding with dashboard falls back cleanly to null
      const dashAutoFallback = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, customName: 'App' }
      });
      assert.equal(dashAutoFallback.statusCode, 200, dashAutoFallback.body);
      createdDepIds.push(dashAutoFallback.json().deployment.id);
      assert.equal(dashAutoFallback.json().deployment.previewSubdomain, null);

      // 3. Auto-derivation, duplicate customName fallback, and explicit ""/null disable
      const auto1 = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, customName: 'Staging UI' }
      });
      assert.equal(auto1.statusCode, 200, auto1.body);
      createdDepIds.push(auto1.json().deployment.id);
      assert.equal(auto1.json().deployment.previewSubdomain, 'staging-ui');

      const autoDup = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, customName: 'Staging UI' }
      });
      assert.equal(autoDup.statusCode, 200, autoDup.body);
      createdDepIds.push(autoDup.json().deployment.id);
      assert.equal(autoDup.json().deployment.previewSubdomain, null);

      const disabledBlank = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, customName: 'Disabled Name', previewSubdomain: '' }
      });
      assert.equal(disabledBlank.statusCode, 200);
      createdDepIds.push(disabledBlank.json().deployment.id);
      assert.equal(disabledBlank.json().deployment.previewSubdomain, null);

      const disabledNull = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, customName: 'Disabled Null', previewSubdomain: null }
      });
      assert.equal(disabledNull.statusCode, 200);
      createdDepIds.push(disabledNull.json().deployment.id);
      assert.equal(disabledNull.json().deployment.previewSubdomain, null);

      // Whitespace-only, reserved labels, and multi-label inputs return 400
      for (const bad of ['   ', 'bad.host', 'bad_label', '-bad', 'bad-', `d-${'a'.repeat(32)}`, `c-${'b'.repeat(32)}`]) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/deployments',
          headers: { authorization: `Bearer ${ownerToken}` },
          payload: { repoId: readyRepo.id, previewSubdomain: bad }
        });
        assert.equal(res.statusCode, 400, `Expected 400 for ${JSON.stringify(bad)}`);
      }

      // 4. Global uniqueness across deployments & consoles (running & stopped) -> 409 Conflict
      const auto1Id = auto1.json().deployment.id;
      const auto1Settled = await waitForDeploymentSettled(auto1Id);
      assert.notEqual(auto1Settled?.status, 'starting', 'auto1 deployment did not settle before stop');
      const stopAuto1Res = await app.inject({ method: 'POST', url: `/api/deployments/${auto1Id}/stop`, headers: { authorization: `Bearer ${ownerToken}` } });
      assert.equal(stopAuto1Res.statusCode, 200);
      assert.equal(store.get('deployments', auto1Id)?.status, 'stopped');
      const conflictDep = await app.inject({
        method: 'POST',
        url: '/api/deployments',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, previewSubdomain: 'staging-ui' }
      });
      assert.equal(conflictDep.statusCode, 409);

      const conflictCon = await app.inject({
        method: 'POST',
        url: '/api/consoles',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, previewSubdomain: 'staging-ui' }
      });
      assert.equal(conflictCon.statusCode, 409);

      // Console claims a subdomain, deployment PATCH colliding with console returns 409
      const conRes = await app.inject({
        method: 'POST',
        url: '/api/consoles',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { repoId: readyRepo.id, previewSubdomain: 'console-alpha' }
      });
      assert.equal(conRes.statusCode, 200, conRes.body);
      createdConIds.push(conRes.json().console.id);
      assert.equal(conRes.json().console.previewSubdomain, 'console-alpha');

      const patchConflict = await app.inject({
        method: 'PATCH',
        url: `/api/deployments/${autoDup.json().deployment.id}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { previewSubdomain: 'console-alpha' }
      });
      assert.equal(patchConflict.statusCode, 409);

      // Self PATCH with own existing subdomain succeeds
      const patchSelf = await app.inject({
        method: 'PATCH',
        url: `/api/deployments/${auto1.json().deployment.id}`,
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { previewSubdomain: 'STAGING-UI' }
      });
      assert.equal(patchSelf.statusCode, 200);
      assert.equal(patchSelf.json().previewSubdomain, 'staging-ui');

      // 5. Concurrent creation race: same explicit previewSubdomain -> exactly one 200 and one 409
      const [raceDep, raceCon] = await Promise.all([
        app.inject({
          method: 'POST',
          url: '/api/deployments',
          headers: { authorization: `Bearer ${ownerToken}` },
          payload: { repoId: readyRepo.id, previewSubdomain: 'race-winner' }
        }),
        app.inject({
          method: 'POST',
          url: '/api/consoles',
          headers: { authorization: `Bearer ${ownerToken}` },
          payload: { repoId: readyRepo.id, previewSubdomain: 'race-winner' }
        })
      ]);
      if (raceDep.statusCode === 200) createdDepIds.push(raceDep.json().deployment.id);
      if (raceCon.statusCode === 200) createdConIds.push(raceCon.json().console.id);
      assert.deepEqual([raceDep.statusCode, raceCon.statusCode].sort(), [200, 409]);

      // Wait for all background deployment launches to settle before teardown
      for (const id of createdDepIds) {
        const settled = await waitForDeploymentSettled(id);
        assert.notEqual(settled?.status, 'starting', `Deployment ${id} did not settle before teardown`);
      }
    });
  } finally {
    // Ensure all background launches and mock docker teardown finish before restoring PATH/removing fixtures
    for (const id of createdDepIds) {
      await waitForDeploymentSettled(id).catch(() => {});
    }
    for (const id of createdDepIds) await removeDeployment(id).catch(() => {});
    for (const id of createdConIds) await removeConsole(id).catch(() => {});
    process.env.PATH = origPath;
    store.del('repos', readyRepo.id);
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('operators can publish a deployment without exposing sibling origins or reserved routes', async () => {
  const dep = store.put('deployments', { repoId: repo.id, projectId: project.id, status: 'running', port: mockAppPort, lastUsed: 1 });
  const consoleRow = store.put('consoles', { projectId: project.id, status: 'running', port: mockAppPort, publicAccess: true });
  const invite = (role: string, projects: string[]) => store.redeemInvite(store.issueInvite(undefined, role, projects).token, role);
  const operator = invite('member', [project.id]);
  const headers = { authorization: `Bearer ${operator.token}` };
  const url = `/api/previews/${dep.id}`;
  for (const actor of [invite('viewer', [project.id]), invite('member', [])]) {
    const denied = { authorization: `Bearer ${actor.token}` };
    assert.equal((await app.inject({ method: 'PATCH', url, headers: denied, payload: { publicAccess: true } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/previews', headers: denied, payload: { repoId: repo.id, publicAccess: true } })).statusCode, 403);
  }
  assert.equal((await app.inject({ method: 'PATCH', url, headers, payload: { publicAccess: 'true' } })).statusCode, 400);
  const server = await startPreviewServer();
  const port = (server.address() as net.AddressInfo).port;
  try {
    await withEnv({ ...clearBaseEnv(), ORCHESTRA_BASE_URL: 'https://dashboard.example.com', ORCHESTRA_PREVIEW_BASE_URL: `https://preview.example.com:${port}` }, async () => {
      const privateLink = new URL(deploymentLink(dep, operator.user.id));
      const { host } = privateLink;
      const grants = () => store.all('previewGrants').filter(g => g.deploymentId === dep.id);
      assert.equal(grants().length, 1);
      const change = await app.inject({ method: 'PATCH', url, headers, payload: { publicAccess: true } });
      assert.equal(change.statusCode, 200, change.body);
      assert.ok(store.all('audit').some(a => a.actor === operator.user.id && a.target === dep.id && a.action === 'deployment.publicAccess.enable'));
      const link = await app.inject({ method: 'POST', url: `${url}/link`, headers });
      assert.equal(link.json().url, `${privateLink.origin}/`);
      assert.equal(grants().length, 0);
      const request = await rawRequest(port, { host, path: '/set-cookie', method: 'POST', headers: {
        origin: 'https://other.example.com', 'sec-fetch-site': 'cross-site', authorization: 'Bearer app-key',
        cookie: 'relay_session=x; __Host-orch_pv2_x=y; orchestra_auth=z; app=1'
      } });
      assert.equal(request.status, 200);
      assert.equal(request.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.deepEqual(request.headers['set-cookie'], safeCookies);
      for (const name of ['service-worker-allowed', 'clear-site-data']) assert.equal(request.headers[name], undefined);
      assert.equal(receivedRequests.at(-1)?.headers.cookie, 'app=1');
      assert.equal(receivedRequests.at(-1)?.headers.authorization, 'Bearer app-key');
      assert.ok(store.get('deployments', dep.id)!.lastUsed > 1);
      assert.equal((await rawRequest(port, { host, path: '/__orchestra/secret' })).status, 404);
      assert.equal((await rawRequest(port, { host, headers: { 'service-worker': 'script' } })).status, 403);
      for (const path of ['/ws', '/reject']) {
        const handshake = await wsHandshake(port, host, 'app=1; __Secure-orch_pv2_x=2', privateLink.origin, path);
        assert.match(handshake, path === '/ws' ? /101 Switching/ : /403 Forbidden/);
        assert.deepEqual(handshake.split('\r\n').filter(line => /^set-cookie:/i.test(line)).map(line => line.slice(12)), safeCookies);
        assert.doesNotMatch(handshake, /service-worker-allowed|clear-site-data/i);
        assert.equal(receivedRequests.at(-1)?.headers.authorization, 'Bearer app-key');
        assert.equal(receivedRequests.at(-1)?.headers.cookie, 'app=1');
      }
      assert.match(await wsHandshake(port, host, ''), /101 Switching/);
      assert.doesNotMatch(await wsHandshake(port, host, '', 'https://other.example.com'), /101 Switching/);
      assert.doesNotMatch(await wsHandshake(port, host, '', privateLink.origin, '/__orchestra/ws'), /101 Switching/);
      const consoleHost = `${origin.consoleLabel(consoleRow.id)}.preview.example.com:${port}`;
      assert.equal((await rawRequest(port, { host: consoleHost })).status, 401);
      assert.doesNotMatch(await wsHandshake(port, consoleHost, '', `https://${consoleHost}`), /101 Switching/);
      for (const status of ['stopped', 'starting', 'failed']) {
        store.put('deployments', { id: dep.id, status });
        assert.equal((await rawRequest(port, { host })).status, 503);
        assert.doesNotMatch(await wsHandshake(port, host, ''), /101 Switching/);
      }
      store.put('deployments', { id: dep.id, status: 'running', previewSubdomain: 'public-app' });
      assert.equal((await rawRequest(port, { host })).status, 421);
      assert.doesNotMatch(await wsHandshake(port, host, '', privateLink.origin), /101 Switching/);
      const named = `public-app.preview.example.com:${port}`;
      assert.equal((await rawRequest(port, { host: named })).status, 200);
      store.put('previewGrants', { deploymentId: dep.id });
      const disable = await app.inject({ method: 'PATCH', url: `/api/deployments/${dep.id}`, headers, payload: { publicAccess: false } });
      assert.equal(disable.statusCode, 200);
      assert.equal(grants().length, 0);
      assert.equal((await rawRequest(port, { host: named })).status, 401);
      assert.doesNotMatch(await wsHandshake(port, named, '', `https://${named}`), /101 Switching/);
    });
  } finally {
    await closeServer(server);
  }
});
