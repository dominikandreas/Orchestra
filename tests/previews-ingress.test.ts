import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {createHash} from 'node:crypto';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';

const {root:dir}=await createTempRoot('relay-preview-ingress-test-');

const store=await import('../src/server/store.js');
const {createApp}=await import('../src/server/app.js');
const {previewLink,serveDeployments}=await import('../src/server/deployments.js');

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

before(async()=>{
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

after(async()=>{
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
  assert.match(res.json().error,/RELAY_PREVIEW_URL/);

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
