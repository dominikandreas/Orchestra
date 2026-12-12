import {test,beforeAll,afterAll} from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {createHash} from 'node:crypto';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';

const {root:dir}=await createTempRoot('relay-preview-ingress-test-');

const store=await import('../src/server/store.js');
const {createApp}=await import('../src/server/app.js');
const {previewLink,deploymentLink,serveDeployments}=await import('../src/server/deployments.js');
const origin=await import('../src/server/preview-origin.js');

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
    res.writeHead(200,{'content-type':'text/html','set-cookie':['evil=1; Domain=.localhost; Path=/','orch_pv2_x=1'],'service-worker-allowed':'/','clear-site-data':'"cookies"'});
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
   socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'+
    'Upgrade: websocket\r\n'+
    'Connection: Upgrade\r\n'+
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

test('previewLink and main-origin preview ingress fail closed by default without RELAY_PREVIEW_URL or opt-in',async()=>{
 const preview=store.put('deployments',{
  repoId:repo.id,
  projectId:project.id,
  userId:user.id,
  status:'running',
  port:mockAppPort,
  name:'mock-preview-blocked'
 });

 await withEnv({
  RELAY_BASE_URL:'https://orchestra.ddienlin.de',
  RELAY_PREVIEW_URL:undefined,
  ORCHESTRA_PREVIEW_URL:undefined,
  RELAY_ALLOW_SAME_ORIGIN_PREVIEW:undefined,
  ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:undefined
 },async()=>{
  assert.throws(()=>previewLink(preview,user.id,'https://orchestra.ddienlin.de'),/RELAY_PREVIEW_URL/);

  const res=await app.inject({
   method:'POST',
   url:`/api/previews/${preview.id}/link`,
   headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.ddienlin.de'}
  });
  assert.equal(res.statusCode,400);
  assert.match(res.json().error,/Settings → Deployment Previews/);

  const openRes=await app.inject({method:'GET',url:`/preview/${preview.id}/open`});
  assert.equal(openRes.statusCode,403);

  const rootRes=await app.inject({method:'GET',url:`/preview/${preview.id}/`});
  assert.equal(rootRes.statusCode,403);

  const refRes=await app.inject({
   method:'GET',
   url:'/assets/app.js',
   headers:{referer:`https://orchestra.ddienlin.de/preview/${preview.id}/`}
  });
  assert.equal(refRes.statusCode,403);
 });
});

test('isolated preview-origin server handles /open, /claim, HTTP & WS proxying, and blocks main-origin fallback',async()=>{
 const preview=store.put('deployments',{
  repoId:repo.id,
  projectId:project.id,
  userId:user.id,
  status:'running',
  port:mockAppPort,
  name:'mock-preview-isolated'
 });

 const previewServer=await withEnv({RELAY_PREVIEW_PORT:'0'},async()=>{
  const s=serveDeployments('127.0.0.1');
  await new Promise<void>(resolve=>s.once('listening',()=>resolve()));
  return s;
 });

 try{
  const previewPort=(previewServer.address() as any).port;
  const previewOrigin=`http://127.0.0.1:${previewPort}`;

  await withEnv({
   RELAY_BASE_URL:'https://orchestra.ddienlin.de',
   RELAY_PREVIEW_URL:previewOrigin,
   RELAY_ALLOW_SAME_ORIGIN_PREVIEW:undefined
  },async()=>{
   const link=previewLink(preview,user.id,'https://orchestra.ddienlin.de');
   assert.ok(link.startsWith(`${previewOrigin}/open#`));
   const rawToken=link.split('#')[1];
   assert.ok(rawToken);

   const apiLinkRes=await app.inject({
    method:'POST',
    url:`/api/previews/${preview.id}/link`,
    headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.ddienlin.de'}
   });
   assert.equal(apiLinkRes.statusCode,200);
   assert.ok(apiLinkRes.json().url.startsWith(`${previewOrigin}/open#`));

   // Main Orchestra origin still refuses /preview/:id/* even when RELAY_PREVIEW_URL is configured
   const mainBlocked=await app.inject({method:'GET',url:`/preview/${preview.id}/`});
   assert.equal(mainBlocked.statusCode,403);

   // 1. Isolated /open page includes strict CSP and security headers
   const openRes=await fetch(`${previewOrigin}/open`);
   assert.equal(openRes.status,200);
   const csp=openRes.headers.get('content-security-policy')||'';
   assert.match(csp,/default-src 'none'/);
   assert.match(csp,/script-src 'nonce-/);
   assert.match(csp,/frame-ancestors 'none'/);
   assert.equal(openRes.headers.get('x-content-type-options'),'nosniff');
   assert.equal(openRes.headers.get('x-frame-options'),'DENY');
   const openHtml=await openRes.text();
   assert.ok(openHtml.includes('Opening deployment'));

   // 2. Claim token on isolated origin sets SameSite=Strict cookie
   const claimRes=await fetch(`${previewOrigin}/claim`,{method:'POST',body:rawToken});
   assert.equal(claimRes.status,200);
   assert.equal(await claimRes.text(),'ok');
   const setCookies=claimRes.headers.getSetCookie();
   assert.ok(setCookies.some(c=>c.includes('relay_preview=')&&c.includes('SameSite=Strict')));
   const cookieHeader=setCookies.map(c=>c.split(';')[0]).join('; ');

   // 3. Root & sub-resource HTTP requests proxy through isolated origin without leaking Orchestra cookies
   const rootRes=await fetch(`${previewOrigin}/`,{headers:{cookie:`${cookieHeader}; app_session=keepme`}});
   assert.equal(rootRes.status,200);
   assert.equal(rootRes.headers.get('content-security-policy'),"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'");
   assert.equal(rootRes.headers.get('x-content-type-options'),'nosniff');
   assert.ok((await rootRes.text()).includes('Mock Preview App'));

   const apiRes=await fetch(`${previewOrigin}/api/data?query=test`,{headers:{cookie:`${cookieHeader}; app_session=keepme`}});
   assert.equal(apiRes.status,200);
   assert.deepEqual(await apiRes.json(),{hello:'world'});

   const lastReq=receivedRequests[receivedRequests.length-1];
   assert.ok(!lastReq.headers.cookie?.includes('relay_'));
   assert.ok(lastReq.headers.cookie?.includes('app_session=keepme'));

   // 4. WebSocket upgrade proxies through isolated origin and strips relay_* cookies
   const wsResponse=await new Promise<string>((resolve,reject)=>{
    const sock=net.connect(previewPort,'127.0.0.1',()=>{
     sock.write(
      `GET /ws HTTP/1.1\r\n`+
      `Host: 127.0.0.1:${previewPort}\r\n`+
      `Upgrade: websocket\r\n`+
      `Connection: Upgrade\r\n`+
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`+
      `Sec-WebSocket-Version: 13\r\n`+
      `Origin: ${previewOrigin}\r\n`+
      `Cookie: ${cookieHeader}\r\n\r\n`
     );
    });
    let data='';
    sock.on('data',chunk=>{data+=chunk.toString();});
    sock.on('end',()=>resolve(data));
    sock.on('close',()=>resolve(data));
    sock.on('error',reject);
   });
   assert.match(wsResponse,/101 Switching Protocols/);
   const wsReq=receivedRequests[receivedRequests.length-1];
   assert.ok(!wsReq.headers.cookie?.includes('relay_'));

   // 5. Unauthenticated & stopped previews are rejected with 401
   const unauth=await fetch(`${previewOrigin}/`);
   assert.equal(unauth.status,401);

   store.put('deployments',{id:preview.id,status:'stopped'});
   const stoppedRes=await fetch(`${previewOrigin}/`,{headers:{cookie:cookieHeader}});
   assert.equal(stoppedRes.status,401);
  });
 }finally{
  await new Promise<void>(resolve=>previewServer.close(()=>resolve()));
 }
});

test('same-origin opt-in previewLink returns external base URL ingress without isolated port',async()=>{
 const preview=store.put('deployments',{
  repoId:repo.id,
  projectId:project.id,
  userId:user.id,
  status:'running',
  port:mockAppPort,
  name:'mock-preview'
 });

 await withEnv({RELAY_BASE_URL:'https://orchestra.ddienlin.de',RELAY_PREVIEW_URL:undefined,RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
  const link=previewLink(preview,user.id,'https://orchestra.ddienlin.de');
  assert.ok(link.startsWith(`https://orchestra.ddienlin.de/preview/${preview.id}/open#`));
  assert.ok(!link.includes(':4311'));

  const res=await app.inject({
   method:'POST',
   url:`/api/previews/${preview.id}/link`,
   headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.ddienlin.de'}
  });
  assert.equal(res.statusCode,200);
  assert.ok(res.json().url.startsWith(`http://orchestra.ddienlin.de/preview/${preview.id}/open#`)||res.json().url.startsWith(`https://orchestra.ddienlin.de/preview/${preview.id}/open#`));
 });
});

test('same-origin opt-in preview ingress serves bootstrap page, claims token, and proxies app traffic',async()=>{
 const preview=store.put('deployments',{
  repoId:repo.id,
  projectId:project.id,
  userId:user.id,
  status:'running',
  port:mockAppPort,
  name:'mock-preview-2'
 });

 await withEnv({RELAY_BASE_URL:'http://localhost:4310',RELAY_PREVIEW_URL:undefined,RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
  const link=previewLink(preview,user.id,'http://localhost:4310');
  const rawToken=link.split('#')[1];
  assert.ok(rawToken);

  // 1. Open page (with strict CSP & UUID validation)
  const badOpenRes=await app.inject({method:'GET',url:'/preview/not-a-uuid/open'});
  assert.equal(badOpenRes.statusCode,400);

  const openRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/open`
  });
  assert.equal(openRes.statusCode,200);
  assert.ok(openRes.body.includes('Opening preview'));
  assert.ok(openRes.body.includes(`/preview/${preview.id}/claim`));
  assert.match(String(openRes.headers['content-security-policy']||''),/default-src 'none'/);

  // 2. Claim token via POST
  const claimRes=await app.inject({
   method:'POST',
   url:`/preview/${preview.id}/claim`,
   payload:rawToken
  });
  assert.equal(claimRes.statusCode,200);
  assert.equal(claimRes.body,'ok');
  const cookies=claimRes.headers['set-cookie'];
  assert.ok(cookies);
  const cookieStr=Array.isArray(cookies)?cookies.map(c=>c.split(';')[0]).join('; '):String(cookies).split(';')[0];
  assert.ok(cookieStr.includes(`relay_preview_${preview.id}=`));

  // 3. Root request proxied to mock container
  const rootRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/`,
   headers:{cookie:cookieStr}
  });
  assert.equal(rootRes.statusCode,200);
  assert.ok(rootRes.body.includes('Mock Preview App'));

  // 4. Sub-resource request proxied with path
  const apiRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/api/data?query=test`,
   headers:{cookie:cookieStr}
  });
  assert.equal(apiRes.statusCode,200);
  assert.deepEqual(apiRes.json(),{hello:'world'});

  // 5. Trailing slash redirect
  const slashRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}`
  });
  assert.equal(slashRes.statusCode,302);
  assert.equal(slashRes.headers.location,`/preview/${preview.id}/`);

  // 6. Fallback routing for root-relative asset via Referer header
  const assetRes=await app.inject({
   method:'GET',
   url:'/assets/app.js',
   headers:{
    cookie:cookieStr,
    referer:`http://localhost:4310/preview/${preview.id}/`
   }
  });
  assert.equal(assetRes.statusCode,200);
  assert.ok(assetRes.body.includes('preview script'));

  // Verify cookies were stripped so internal credentials did not leak to container
  const lastReq=receivedRequests[receivedRequests.length-1];
  assert.ok(!lastReq.headers.cookie?.includes('relay_preview_'));
  assert.equal(lastReq.headers['x-forwarded-prefix'],undefined);
 });
});

test('same-origin opt-in preview ingress supports direct ?token= query parameter',async()=>{
 const preview=store.put('deployments',{
  repoId:repo.id,
  projectId:project.id,
  userId:user.id,
  status:'running',
  port:mockAppPort,
  name:'mock-preview-3'
 });

 await withEnv({RELAY_PREVIEW_URL:undefined,RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
  const link=previewLink(preview,user.id,'http://localhost:4310');
  const rawToken=link.split('#')[1];

  const directRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/?token=${rawToken}`
  });
  assert.equal(directRes.statusCode,302);
  assert.equal(directRes.headers.location,`/preview/${preview.id}/`);
  const cookies=directRes.headers['set-cookie'];
  assert.ok(cookies);
  const cookieStr=Array.isArray(cookies)?cookies.map(c=>c.split(';')[0]).join('; '):String(cookies).split(';')[0];

  const testRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/`,
   headers:{cookie:cookieStr}
  });
  assert.equal(testRes.statusCode,200);
  assert.ok(testRes.body.includes('Mock Preview App'));
 });
});

test('same-origin opt-in preview ingress rejects unauthorized requests and stopped previews',async()=>{
 const preview=store.put('deployments',{
  repoId:repo.id,
  projectId:project.id,
  userId:user.id,
  status:'running',
  port:mockAppPort,
  name:'mock-preview-4'
 });

 await withEnv({RELAY_PREVIEW_URL:undefined,RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
  // No auth
  const noAuthRes=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/`
  });
  assert.equal(noAuthRes.statusCode,401);

  // Invalid token
  const badClaim=await app.inject({
   method:'POST',
   url:`/preview/${preview.id}/claim`,
   payload:'invalid-token'
  });
  assert.equal(badClaim.statusCode,401);

  // Stopped preview
  store.put('deployments',{id:preview.id,status:'stopped'});
  const link=previewLink(preview,user.id,'http://localhost:4310');
  const rawToken=link.split('#')[1];

  await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/?token=${rawToken}`
  });
  const stoppedRoot=await app.inject({
   method:'GET',
   url:`/preview/${preview.id}/`
  });
  assert.equal(stoppedRoot.statusCode,401);
 });
});

// ---------------------------------------------------------------------------
// Per-deployment origins (ORCHESTRA_PREVIEW_BASE_URL / ORCHESTRA_PREVIEW_BASE_DOMAIN)
// ---------------------------------------------------------------------------

const BASE_ENV_KEYS=['RELAY_PREVIEW_BASE_URL','ORCHESTRA_PREVIEW_BASE_URL','RELAY_PREVIEW_BASE_DOMAIN','ORCHESTRA_PREVIEW_BASE_DOMAIN','RELAY_PREVIEW_URL','ORCHESTRA_PREVIEW_URL','RELAY_ALLOW_SAME_ORIGIN_PREVIEW','ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW','RELAY_TLS_CERT','ORCHESTRA_TLS_CERT','RELAY_PREVIEW_PORT','ORCHESTRA_PREVIEW_PORT'];
const clearBaseEnv=()=>Object.fromEntries(BASE_ENV_KEYS.map(k=>[k,undefined])) as Record<string,string|undefined>;

test('previewOriginConfig parses base domain/url, rejects bad values and keeps legacy URLs on the sandbox path',async()=>{
  const cfg=(env:Record<string,string>)=>withEnv({...clearBaseEnv(),...env},async()=>origin.previewOriginConfig());
  const ok=await cfg({RELAY_PREVIEW_BASE_URL:'http://localhost:4311'}) as any;
  assert.deepEqual([ok.mode,ok.scheme,ok.hostname,ok.port,ok.suffix],['origin','http','localhost',4311,'localhost:4311']);
  const domain=await cfg({ORCHESTRA_PREVIEW_BASE_DOMAIN:'*.preview.example.com'}) as any;
  assert.deepEqual([domain.mode,domain.scheme,domain.suffix,domain.secure],['origin','http','preview.example.com',false]);
  const tls=await cfg({RELAY_PREVIEW_BASE_URL:'https://preview.example.com'}) as any;
  assert.deepEqual([tls.scheme,tls.suffix,tls.secure,tls.baseOrigin],['https','preview.example.com',true,'https://preview.example.com']);
  const loop=await cfg({RELAY_PREVIEW_BASE_DOMAIN:'localhost',RELAY_PREVIEW_PORT:'4400'}) as any;
  assert.equal(loop.suffix,'localhost:4400');
  // legacy RELAY_PREVIEW_URL is promoted only for names browsers resolve without DNS
  assert.equal(((await cfg({RELAY_PREVIEW_URL:'http://localhost:4311'})) as any).suffix,'localhost:4311');
  assert.equal((await cfg({RELAY_PREVIEW_URL:'https://preview.example.com'})).mode,'legacy');
  assert.equal((await cfg({RELAY_PREVIEW_URL:'http://127.0.0.1:4311'})).mode,'legacy');
  assert.equal((await cfg({})).mode,'legacy');
  for(const bad of ['http://127.0.0.1:4311','http://[::1]:4311','http://a.example.com/path','http://u:p@a.example.com','ftp://a.example.com','http://a.example.com?x=1','not a url']){
    assert.equal((await cfg({RELAY_PREVIEW_BASE_URL:bad})).mode,'invalid',bad);
  }
  for(const bad of ['Preview.Example.com','10.0.0.1','a_b.example.com','exa mple.com','.example.com','a..b','preview.example.com:99999','preview.example.com:0']){
    assert.equal((await cfg({RELAY_PREVIEW_BASE_DOMAIN:bad})).mode,'invalid',bad);
  }
  // an invalid base never silently falls back to the shared origin: links fail closed
  await withEnv({...clearBaseEnv(),RELAY_PREVIEW_BASE_DOMAIN:'10.0.0.1',RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
   const d=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort,name:'mock-invalid-base'});
   assert.throws(()=>deploymentLink(d,user.id,'http://localhost:4310'),/Invalid preview base domain/);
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
    `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${cookie?`Cookie: ${cookie}\r\n`:''}${originHeader?`Origin: ${originHeader}\r\n`:''}\r\n`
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
    const linkA=deploymentLink(A,user.id,'http://localhost:4310');
    const linkB=previewLink(B,user.id,'http://localhost:4310');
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
    assert.match(String(baseHost.headers['clear-site-data']),/storage/);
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
   await withEnv({...clearBaseEnv(),RELAY_PREVIEW_BASE_URL:`https://preview.example.com:${port}`},async()=>{
    const label=origin.deploymentLabel(A.id);
    const host=`${label}.preview.example.com:${port}`;
    const link=deploymentLink(A,user.id,'https://orchestra.example.com');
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
    await withEnv({RELAY_BASE_URL:`https://preview.example.com:${port}`},async()=>{
     assert.throws(()=>deploymentLink(A,user.id,'https://orchestra.example.com'),/dashboard origin/);
    });
   });
  }finally{
   await closeServer(previewServer);
  }
});

test('a direct local environment-only preview keeps the shared sandbox without a dashboard URL',async()=>{
  await withEnv(clearBaseEnv(),async()=>{
   assert.equal(origin.previewOriginConfig().mode,'legacy');
  });
  const A=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort,name:'legacy-sandbox'});
  const previewServer=await startPreviewServer();
  try{
   const port=(previewServer.address() as any).port;
   const env={...clearBaseEnv(),ORCHESTRA_BASE_URL:undefined,RELAY_BASE_URL:undefined,PORT:undefined};
   const linkFromDashboard=(host='127.0.0.1:4310')=>app.inject({method:'POST',url:`/api/deployments/${A.id}/link`,headers:{authorization:`Bearer ${ownerToken}`,host}});
   await withEnv({...env,ORCHESTRA_PREVIEW_URL:'http://127.0.0.1:4311'},async()=>{
    assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'shared-sandbox',source:'environment'});
    const reply=await linkFromDashboard();
    assert.equal(reply.statusCode,200,reply.body);
    assert.match(reply.json().url,/^http:\/\/127\.0\.0\.1:4311\/open#/);
    const collision=await linkFromDashboard('127.0.0.1:4311');
    assert.equal(collision.statusCode,400);
    assert.match(collision.json().error,/separate origin/);
   });
   await withEnv({...env,ORCHESTRA_PREVIEW_PORT:String(port),RELAY_PREVIEW_PORT:'1',RELAY_PREVIEW_URL:`http://127.0.0.1:${port}`},async()=>{
    assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'shared-sandbox',source:'environment'});
    const reply=await linkFromDashboard();
    assert.equal(reply.statusCode,200,reply.body);
    const link=reply.json().url as string;
    assert.ok(link.startsWith(`http://127.0.0.1:${port}/open#`));
    assert.equal((await rawRequest(port,{host:`127.0.0.1:${port}`,path:'/open'})).status,200);
    const claim=await rawRequest(port,{host:`127.0.0.1:${port}`,path:'/claim',method:'POST',body:link.split('#')[1]});
    assert.equal(claim.status,200);
    const cookie=([] as string[]).concat(claim.headers['set-cookie']||[]).map(c=>c.split(';')[0]).join('; ');
    assert.match(cookie,/relay_deployment=/);
    assert.match(await wsHandshake(port,`127.0.0.1:${port}`,cookie,`http://127.0.0.1:${port}`),/101 Switching Protocols/);
    const r=await rawRequest(port,{host:`127.0.0.1:${port}`,path:'/set-cookie',headers:{cookie}});
    assert.equal(r.headers['content-security-policy'],"sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'");
    assert.equal(r.headers['set-cookie'],undefined);
    assert.equal(r.headers['service-worker-allowed'],undefined);
    assert.equal(r.headers['clear-site-data'],undefined);
    assert.equal((await rawRequest(port,{host:`127.0.0.1:${port}`,path:'/sw.js',headers:{cookie,'service-worker':'script'}})).status,403);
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
 await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:undefined,RELAY_BASE_URL:undefined,PORT:'4310'},async()=>{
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
   assert.deepEqual((await readPreviewSettings()).json(),saved.json());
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

test('preview settings preserve legacy alias precedence and report invalid fallbacks without echoing raw values',async()=>{
 await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:'https://dashboard.example.test'},async()=>{
  await withEnv({ORCHESTRA_PREVIEW_BASE_URL:'https://orchestra.example.test',RELAY_PREVIEW_BASE_URL:'https://relay.example.test'},async()=>{
   assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'origin',source:'environment',baseOrigin:'https://relay.example.test'});
  });
  await withEnv({ORCHESTRA_PREVIEW_URL:'https://orchestra.example.test',RELAY_PREVIEW_URL:'http://localhost:4311'},async()=>{
   assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'origin',source:'environment',baseOrigin:'http://localhost:4311'});
  });
  await withEnv({ORCHESTRA_PREVIEW_URL:'https://orchestra.example.test',RELAY_PREVIEW_URL:'https://relay.example.test'},async()=>{
   assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'shared-sandbox',source:'environment'});
   const row=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
   assert.match(deploymentLink(row,user.id,'https://dashboard.example.test'),/^https:\/\/orchestra\.example\.test\/open#/);
  });
  await withEnv({ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:'0',RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
   assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'unconfigured',source:'none'});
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
 await app.listen({host:'127.0.0.1',port:0});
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

test('shared loopback fallback fails closed across Settings, links, HTTP and WS for dashboard collisions and undeclared forwarded ports',async()=>{
 const deployment=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 try{
  for(const [host,dashboardPort,forwarded] of [
   ['127.0.0.1:4310',undefined,false],
   ['[::1]:5432','5432',false],
   ['127.0.0.1:5432','4310',true]
  ] as const){
   const sharedOrigin=`http://${host}`;
   const getLink=(dashboardHost:string=host)=>app.inject({method:'POST',url:`/api/deployments/${deployment.id}/link`,headers:{authorization:`Bearer ${ownerToken}`,host:dashboardHost}});
   await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:undefined,RELAY_BASE_URL:undefined,PORT:dashboardPort,ORCHESTRA_PREVIEW_URL:sharedOrigin},async()=>{
    // Issue a real legacy session while opted in so the blocked WS check cannot
    // pass merely because it lacks valid credentials.
    const cookie=await withEnv({RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
     assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'shared-sandbox',source:'environment'});
     const reply=await getLink();
     assert.equal(reply.statusCode,200,reply.body);
     const url=new URL(reply.json().url);
     assert.equal(url.origin,sharedOrigin);
     assert.equal((await rawRequest(port,{host,path:'/open'})).status,200);
     const claim=await rawRequest(port,{host,path:'/claim',method:'POST',body:url.hash.slice(1)});
     assert.equal(claim.status,200,claim.body);
     const session=claim.headers['set-cookie']!.find(c=>c.startsWith('relay_deployment='))!.split(';')[0];
     assert.equal((await rawRequest(port,{host,headers:{cookie:session}})).status,200);
     assert.match(await wsHandshake(port,host,session,sharedOrigin),/101 Switching Protocols/);
     return session;
    });

    const assertBlocked=async (reason:RegExp)=>{
     const {effective}=(await readPreviewSettings({host})).json();
     assert.equal(effective.mode,'invalid');
     assert.equal(effective.source,'environment');
     assert.match(effective.error,reason);
     const link=await getLink();
     assert.equal(link.statusCode,400);
     assert.equal(link.json().error,effective.error);
     const http=await rawRequest(port,{host,headers:{cookie}});
     assert.equal(http.status,503);
     assert.match(http.body,reason);
     assert.equal(await wsHandshake(port,host,cookie,sharedOrigin),'');
    };
    await assertBlocked(forwarded ? /ORCHESTRA_BASE_URL.*forwarded port/ : /separate origin/);
    if(forwarded){
     await withEnv({ORCHESTRA_BASE_URL:sharedOrigin},()=>assertBlocked(/separate origin/));
     // A distinct declared public dashboard URL restores the legacy fallback.
     await withEnv({RELAY_BASE_URL:'http://127.0.0.1:5433'},async()=>{
      assert.deepEqual((await readPreviewSettings({host:'127.0.0.1:5433'})).json().effective,{mode:'shared-sandbox',source:'environment'});
      const link=await getLink('127.0.0.1:5433');
      assert.equal(link.statusCode,200,link.body);
      assert.equal(new URL(link.json().url).origin,sharedOrigin);
      assert.equal((await rawRequest(port,{host,headers:{cookie}})).status,200);
      assert.match(await wsHandshake(port,host,cookie,sharedOrigin),/101 Switching Protocols/);
     });
    }
   });
  }
 }finally{
  await closeServer(previewServer);
 }
});

test('malformed legacy shared URLs are rejected consistently by Settings, links, HTTP and WS',async()=>{
 const deployment=store.put('deployments',{repoId:repo.id,projectId:project.id,userId:user.id,status:'running',port:mockAppPort});
 const previewServer=await startPreviewServer();
 const port=(previewServer.address() as net.AddressInfo).port;
 const host='preview.example.test';
 const sharedOrigin=`https://${host}`;
 const getLink=()=>app.inject({method:'POST',url:`/api/deployments/${deployment.id}/link`,headers:{authorization:`Bearer ${ownerToken}`}});
 try{
  await withEnv({...clearBaseEnv(),ORCHESTRA_BASE_URL:'https://dashboard.example.test',ORCHESTRA_PREVIEW_URL:`${sharedOrigin}/prefix/`},async()=>{
   assert.deepEqual((await readPreviewSettings()).json().effective,{mode:'shared-sandbox',source:'environment'});
   const reply=await getLink();
   assert.equal(reply.statusCode,200,reply.body);
   const link=new URL(reply.json().url);
   // A reverse proxy can strip an existing prefix before forwarding to /claim.
   assert.equal(link.pathname,'/prefix/open');
   const claim=await rawRequest(port,{host,path:'/claim',method:'POST',body:link.hash.slice(1)});
   assert.equal(claim.status,200,claim.body);
   const cookie=claim.headers['set-cookie']!.find(c=>c.startsWith('relay_deployment='))!.split(';')[0];
   assert.match(await wsHandshake(port,host,cookie,sharedOrigin),/101 Switching Protocols/);
   for(const malformed of [
    `${sharedOrigin}/?view=dev`, `${sharedOrigin}?`, `${sharedOrigin}#fragment`, `${sharedOrigin}/#`,
    `https://secret@${host}`, `https://@${host}`, `${sharedOrigin}:0`
   ]){
    await withEnv({ORCHESTRA_PREVIEW_URL:malformed},async()=>{
     const {effective}=(await readPreviewSettings()).json();
     assert.equal(effective.mode,'invalid',malformed);
     assert.equal(effective.source,'environment');
     assert.match(effective.error,/environment preview URL .* is invalid/);
     assert.doesNotMatch(effective.error,/secret|view=dev/);
     const badLink=await getLink();
     assert.equal(badLink.statusCode,400,malformed);
     assert.equal(badLink.json().error,effective.error);
     const http=await rawRequest(port,{host,path:'/open',headers:{cookie}});
     assert.equal(http.status,503,malformed);
     assert.equal(await wsHandshake(port,host,cookie,sharedOrigin),'',malformed);
    });
   }
  });
 }finally{
  await closeServer(previewServer);
 }
});
