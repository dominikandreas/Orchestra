import {test,beforeAll,afterAll} from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {chmod,mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createTempRoot,cleanupTempRoot} from './helpers/temp-dir.js';
import {initGitSourceRepo} from './helpers/git-fixture.js';

const {root:dir}=await createTempRoot('relay-deployments-test-');
const origPath=process.env.PATH||'';

const store=await import('../src/server/store.js');
const git=await import('../src/server/git.js');
const {createApp}=await import('../src/server/app.js');
const {
  deploymentLink,
  previewLink,
  migratePreviewsToDeployments,
  notifyBranchUpdated,
  configureDeployment,
  removeDeployment
}=await import('../src/server/deployments.js');

let app:any,appPort:number,ownerToken:string,user:any,project:any,repo:any,sourcePath:string;
let mockServer:http.Server;
let mockPort:number;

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
  await new Promise<void>((resolve)=>{
    mockServer=http.createServer((req,res)=>{
      if(req.url==='/'){
        res.writeHead(200,{'content-type':'text/html'});
        res.end('<h1>Mock App Running</h1>');
        return;
      }
      res.writeHead(200,{'content-type':'text/plain'});
      res.end(`echo: ${req.url}`);
    });
    mockServer.listen(0,'127.0.0.1',()=>{
      mockPort=(mockServer.address() as any).port;
      resolve();
    });
  });

  if((process.env.ORCHESTRA_DOCKER_TEST||process.env.RELAY_DOCKER_TEST)!=='1'){
    const binDir=join(dir,'bin');
    await mkdir(binDir,{recursive:true});
    const mockDocker=`#!/bin/sh
case "$1" in
  port)
    printf '127.0.0.1:${mockPort}\n'
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`;
    await writeFile(join(binDir,'docker'),mockDocker,{mode:0o755});
    await chmod(join(binDir,'docker'),0o755);
    process.env.PATH=`${binDir}:${origPath}`;
  }

  app=await createApp();
  await app.listen({host:'127.0.0.1',port:0});
  appPort=(app.server.address() as any).port;

  const inv=store.issueInvite(undefined,'owner');
  const r=store.redeemInvite(inv.token,'Deployment Owner');
  user=r.user;
  ownerToken=r.token;
  project=store.put('projects',{name:'Deployments Project'});

  sourcePath=join(dir,'repo-src');
  await initGitSourceRepo(sourcePath,{userName:'Deployer',userEmail:'deployer@example.com',files:{'app.txt':'version 1\n'},commitMessage:'initial commit'});

  // Create another branch: feature-v2
  await git.git(sourcePath,'checkout','-b','feature-v2');
  await writeFile(join(sourcePath,'app.txt'),'version 2\n');
  await git.git(sourcePath,'add','.');
  await git.git(sourcePath,'commit','-m','feature commit');
  await git.git(sourcePath,'checkout','main');

  repo=await git.importRepository(sourcePath,'deployment-repo',project.id);
  repo=store.put('repos',{
    id:repo.id,
    port:mockPort,
    previewCommand:'echo ready'
  });
});

afterAll(async()=>{
  process.env.PATH=origPath;
  await app.close();
  await new Promise<void>(resolve=>mockServer.close(()=>resolve()));
  await cleanupTempRoot(dir,store.db);
});

test('migratePreviewsToDeployments copies legacy previews to deployments table with branch info',async()=>{
  const p=store.put('previews',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    status:'stopped',
    name:'legacy-preview'
  });

  migratePreviewsToDeployments();

  const migrated=store.get('deployments',p.id);
  assert.ok(migrated);
  assert.equal(migrated.repoId,repo.id);
  assert.equal(migrated.branch,'main');
  assert.equal(store.get('previews',p.id),undefined);
});

test('deploymentLink and previewLink fail closed by default, support isolated RELAY_PREVIEW_URL, and allow explicit same-origin opt-in',async()=>{
  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'feature-v2',
    status:'running',
    port:mockPort,
    name:'mock-deploy'
  });

  await withEnv({
    RELAY_BASE_URL:'https://orchestra.example.com',
    RELAY_PREVIEW_URL:undefined,
    ORCHESTRA_PREVIEW_URL:undefined,
    RELAY_ALLOW_SAME_ORIGIN_PREVIEW:undefined,
    ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:undefined
  },async()=>{
    assert.throws(()=>deploymentLink(d,user.id,'https://orchestra.example.com'),/Isolated preview origin is not configured.*Settings → Deployment Previews/);
    assert.throws(()=>previewLink(d,user.id,'https://orchestra.example.com'),/Isolated preview origin is not configured.*Settings → Deployment Previews/);

    const failRes=await app.inject({
      method:'POST',
      url:`/api/deployments/${d.id}/link`,
      headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.example.com'}
    });
    assert.equal(failRes.statusCode,400);
    assert.match(failRes.json().error,/Settings → Deployment Previews/);
  });

  await withEnv({
    RELAY_BASE_URL:'https://orchestra.example.com',
    RELAY_PREVIEW_URL:'https://orchestra.example.com',
    RELAY_ALLOW_SAME_ORIGIN_PREVIEW:undefined
  },async()=>{
    assert.throws(()=>deploymentLink(d,user.id,'https://orchestra.example.com'),/separate origin/i);
  });

  await withEnv({
    RELAY_BASE_URL:'https://orchestra.example.com',
    RELAY_PREVIEW_URL:'https://preview.example.com',
    RELAY_ALLOW_SAME_ORIGIN_PREVIEW:undefined
  },async()=>{
    const isoLink=deploymentLink(d,user.id,'https://orchestra.example.com');
    assert.ok(isoLink.startsWith('https://preview.example.com/open#'));
    const isoPreview=previewLink(d,user.id,'https://orchestra.example.com');
    assert.ok(isoPreview.startsWith('https://preview.example.com/open#'));
    const isoApi=await app.inject({
      method:'POST',
      url:`/api/deployments/${d.id}/link`,
      headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.example.com'}
    });
    assert.equal(isoApi.statusCode,200);
    assert.ok(isoApi.json().url.startsWith('https://preview.example.com/open#'));
  });

  await withEnv({
    RELAY_BASE_URL:'https://orchestra.example.com',
    RELAY_PREVIEW_URL:undefined,
    RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'
  },async()=>{
    const dLink=deploymentLink(d,user.id,'https://orchestra.example.com');
    assert.ok(dLink.startsWith(`https://orchestra.example.com/deployment/${d.id}/open#`));

    const pLink=previewLink(d,user.id,'https://orchestra.example.com');
    assert.ok(pLink.startsWith(`https://orchestra.example.com/preview/${d.id}/open#`));

    const linkRes=await app.inject({
      method:'POST',
      url:`/api/deployments/${d.id}/link`,
      headers:{authorization:`Bearer ${ownerToken}`,host:'orchestra.example.com'}
    });
    assert.equal(linkRes.statusCode,200);
    assert.ok(linkRes.json().url.includes(`/deployment/${d.id}/open#`));
  });
});

test('main-origin ingress fails closed (HTTP 403 and WS 403) when RELAY_ALLOW_SAME_ORIGIN_PREVIEW is unset',async()=>{
  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'main',
    status:'running',
    port:mockPort,
    name:'mock-blocked-deploy'
  });

  // Obtain a valid cookie under opt-in, then verify it is blocked once opt-in is disabled
  let cookieStr='';
  await withEnv({RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
    const link=deploymentLink(d,user.id,'http://localhost:4310');
    const tok=link.split('#')[1];
    const claim=await app.inject({method:'POST',url:`/deployment/${d.id}/claim`,payload:tok});
    assert.equal(claim.statusCode,200);
    const cookies=claim.headers['set-cookie'];
    cookieStr=Array.isArray(cookies)?cookies.map((c:string)=>c.split(';')[0]).join('; '):String(cookies).split(';')[0];
  });

  await withEnv({
    RELAY_PREVIEW_URL:undefined,
    RELAY_ALLOW_SAME_ORIGIN_PREVIEW:undefined,
    ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW:undefined
  },async()=>{
    const openRes=await app.inject({method:'GET',url:`/deployment/${d.id}/open`});
    assert.equal(openRes.statusCode,403);
    assert.match(openRes.body,/Settings → Deployment Previews/);

    const rootRes=await app.inject({method:'GET',url:`/deployment/${d.id}/`,headers:{cookie:cookieStr}});
    assert.equal(rootRes.statusCode,403);

    const fallbackRes=await app.inject({
      method:'GET',
      url:'/src/main.ts',
      headers:{cookie:cookieStr,referer:`http://localhost:4310/deployment/${d.id}/`}
    });
    assert.equal(fallbackRes.statusCode,403);

    // Dashboard routes remain accessible even when active deployment cookies are present
    for(const route of ['/chat','/chat/session-1','/external-deployments','/deployments']){
      const dashRes=await app.inject({method:'GET',url:route,headers:{cookie:cookieStr}});
      assert.notEqual(dashRes.statusCode,403);
      assert.notEqual(dashRes.body,`echo: ${route}`);
    }

    // WebSocket upgrade on main origin is rejected with 403
    const wsStatus=await new Promise<string>((resolve,reject)=>{
      const sock=net.connect(appPort,'127.0.0.1',()=>{
        sock.write(
          `GET /deployment/${d.id}/ws HTTP/1.1\r\n`+
          `Host: 127.0.0.1:${appPort}\r\n`+
          `Upgrade: websocket\r\n`+
          `Connection: Upgrade\r\n`+
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`+
          `Sec-WebSocket-Version: 13\r\n`+
          `Cookie: ${cookieStr}\r\n\r\n`
        );
      });
      let data='';
      sock.on('data',chunk=>{data+=chunk.toString();});
      sock.on('end',()=>resolve(data));
      sock.on('close',()=>resolve(data));
      sock.on('error',reject);
    });
    assert.match(wsStatus,/403 Forbidden/);
  });
});

test('renderOpenPage rejects malformed deploymentId with 400 and emits strict CSP without inline script interpolation',async()=>{
  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'main',
    status:'running',
    port:mockPort,
    name:'mock-xss-deploy'
  });

  await withEnv({RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
    for(const badId of ['not-a-uuid','%3Cscript%3Ealert(1)%3C%2Fscript%3E',`x';alert(1);//`]){
      const badRes=await app.inject({method:'GET',url:`/deployment/${badId}/open`});
      assert.equal(badRes.statusCode,400);
      assert.ok(!badRes.body.includes('<script'));
      assert.ok(!badRes.body.includes('alert(1)'));
    }

    const openRes=await app.inject({method:'GET',url:`/deployment/${d.id}/open`});
    assert.equal(openRes.statusCode,200);
    const csp=String(openRes.headers['content-security-policy']||'');
    assert.match(csp,/default-src 'none'/);
    assert.match(csp,/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.match(csp,/frame-ancestors 'none'/);
    assert.equal(openRes.headers['x-content-type-options'],'nosniff');
    assert.equal(openRes.headers['x-frame-options'],'DENY');

    const scriptMatch=openRes.body.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);
    assert.ok(csp.includes(`'nonce-${scriptMatch[1]}'`));
    assert.ok(!scriptMatch[2].includes(d.id),'inline script must not interpolate deploymentId directly');
  });
});

test('deployment ingress supports claim, cookie auth, proxying, and SPA route bypass (/chat, /external-deployments, /deployments)',async()=>{
  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'main',
    status:'running',
    port:mockPort,
    name:'mock-ingress-deploy'
  });

  await withEnv({RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
    const link=deploymentLink(d,user.id,'http://localhost:4310');
    const token=link.split('#')[1];
    assert.ok(token);

    // 1. Open page
    const openRes=await app.inject({
      method:'GET',
      url:`/deployment/${d.id}/open`
    });
    assert.equal(openRes.statusCode,200);
    assert.ok(openRes.body.includes('Opening deployment'));
    assert.ok(openRes.body.includes(`/deployment/${d.id}/claim`));

    // 2. Claim token via POST
    const claimRes=await app.inject({
      method:'POST',
      url:`/deployment/${d.id}/claim`,
      payload:token
    });
    assert.equal(claimRes.statusCode,200);
    assert.equal(claimRes.body,'ok');
    const cookies=claimRes.headers['set-cookie'];
    assert.ok(cookies);
    const cookieStr=Array.isArray(cookies)?cookies.map((c:string)=>c.split(';')[0]).join('; '):String(cookies).split(';')[0];
    assert.ok(cookieStr.includes(`relay_deployment_${d.id}=`));

    // 3. Proxied request
    const rootRes=await app.inject({
      method:'GET',
      url:`/deployment/${d.id}/`,
      headers:{cookie:cookieStr}
    });
    assert.equal(rootRes.statusCode,200);
    assert.ok(rootRes.body.includes('Mock App Running'));

    // 4. Root script request with referer pointing to deployment
    const scriptRes=await app.inject({
      method:'GET',
      url:'/src/main.ts',
      headers:{
        cookie:cookieStr,
        referer:`http://localhost:4310/deployment/${d.id}/`
      }
    });
    assert.equal(scriptRes.statusCode,200);
    assert.equal(scriptRes.body,'echo: /src/main.ts');

    // 5. Nested module script import (referer is /src/main.ts without /deployment/:id/)
    const nestedRes=await app.inject({
      method:'GET',
      url:'/node_modules/.vite/deps/three_examples_jsm_controls_OrbitControls__js.js',
      headers:{
        cookie:cookieStr,
        referer:'http://localhost:4310/src/main.ts'
      }
    });
    assert.equal(nestedRes.statusCode,200);
    assert.equal(nestedRes.body,'echo: /node_modules/.vite/deps/three_examples_jsm_controls_OrbitControls__js.js');

    // 6. Another nested module (se3.ts)
    const se3Res=await app.inject({
      method:'GET',
      url:'/src/math/se3.ts',
      headers:{
        cookie:cookieStr,
        referer:'http://localhost:4310/src/main.ts'
      }
    });
    assert.equal(se3Res.statusCode,200);
    assert.equal(se3Res.body,'echo: /src/math/se3.ts');

    // 7. Orchestra dashboard pages are not proxied even when active deployment cookie is present
    for(const dashPath of ['/deployments','/chat','/chat/session-123','/external-deployments','/external-deployments/ext-1','/overview','/settings']){
      const dashRes=await app.inject({
        method:'GET',
        url:dashPath,
        headers:{
          cookie:cookieStr,
          referer:`http://localhost:4310${dashPath}`
        }
      });
      assert.notEqual(dashRes.body,`echo: ${dashPath}`,`${dashPath} must bypass deployment proxy`);
    }
  });
});

test('lastUsed SQLite persistence is throttled to at most once per 60 seconds across proxied requests',async()=>{
  const staleTime=Date.now()-120_000;
  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'main',
    status:'running',
    port:mockPort,
    lastUsed:staleTime,
    name:'mock-throttle-deploy'
  });

  await withEnv({RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'},async()=>{
    const link=deploymentLink(d,user.id,'http://localhost:4310');
    const tok=link.split('#')[1];
    const claimRes=await app.inject({method:'POST',url:`/deployment/${d.id}/claim`,payload:tok});
    assert.equal(claimRes.statusCode,200);
    const cookies=claimRes.headers['set-cookie'];
    const cookieStr=Array.isArray(cookies)?cookies.map((c:string)=>c.split(';')[0]).join('; '):String(cookies).split(';')[0];

    const revBeforeFirst=store.storeRevision();
    const firstRes=await app.inject({method:'GET',url:`/deployment/${d.id}/`,headers:{cookie:cookieStr}});
    assert.equal(firstRes.statusCode,200);
    const revAfterFirst=store.storeRevision();
    assert.ok(revAfterFirst>revBeforeFirst,'first stale request should persist lastUsed');
    const persistedAfterFirst=store.get('deployments',d.id)?.lastUsed;
    assert.ok(typeof persistedAfterFirst==='number'&&persistedAfterFirst>staleTime);

    for(const suffix of ['/a','/b','/c','/d']){
      const res=await app.inject({method:'GET',url:`/deployment/${d.id}${suffix}`,headers:{cookie:cookieStr}});
      assert.equal(res.statusCode,200);
    }
    assert.equal(store.storeRevision(),revAfterFirst,'subsequent requests within 60s must not write lastUsed to SQLite');
  });
});

test('deployments track specific branch and auto-update worktree when branch SHA updates',async()=>{
  const initialSha=await git.revision(repo,'feature-v2');
  const wtPath=await git.createWorktree(repo,`test-deploy-wt-${Date.now()}`,'feature-v2');

  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'feature-v2',
    sha:initialSha,
    status:'running',
    port:mockPort,
    path:wtPath,
    name:undefined // No Docker container to kill in mock test
  });

  // Verify initial worktree contents
  assert.equal(await readFile(join(wtPath,'app.txt'),'utf8'),'version 2\n');

  // Push a new commit to feature-v2
  await git.git(sourcePath,'checkout','feature-v2');
  await writeFile(join(sourcePath,'app.txt'),'version 2 - updated dynamically\n');
  await git.git(sourcePath,'add','.');
  await git.git(sourcePath,'commit','-m','feature-v2 commit 2');
  const newSha=await git.git(sourcePath,'rev-parse','HEAD');

  // Fetch updated feature-v2 commit from source into repo
  await git.git(repo.path,'fetch',sourcePath,'+refs/heads/feature-v2:refs/heads/feature-v2');
  assert.equal(await git.revision(repo,'feature-v2'),newSha);

  // Trigger branch update notification
  notifyBranchUpdated(repo.id,'feature-v2');

  // Let async updateDeployment execute
  for(let i=0;i<20;i++){
    const updated=store.get('deployments',d.id);
    if(updated?.sha===newSha)break;
    await new Promise(r=>setTimeout(r,100));
  }

  // Verify deployment record SHA was updated
  const updated=store.get('deployments',d.id);
  assert.equal(updated?.sha,newSha);

  // Verify worktree file was reset to the new commit automatically
  assert.equal(await readFile(join(wtPath,'app.txt'),'utf8'),'version 2 - updated dynamically\n');

  // Clean up worktree
  await git.git(repo.path,'worktree','remove','--force',wtPath).catch(()=>{});
});

test('configureDeployment switching branch on running deployment checks out new branch SHA in worktree instead of no-op',async()=>{
  const mainSha=await git.revision(repo,'main');
  const featureSha=await git.revision(repo,'feature-v2');
  assert.notEqual(mainSha,featureSha);

  const wtPath=await git.createWorktree(repo,`test-switch-wt-${Date.now()}`,'main');
  const d=store.put('deployments',{
    repoId:repo.id,
    projectId:project.id,
    userId:user.id,
    branch:'main',
    sha:mainSha,
    status:'running',
    port:mockPort,
    path:wtPath,
    name:undefined
  });

  assert.equal(await readFile(join(wtPath,'app.txt'),'utf8'),'version 1\n');

  const configured=await configureDeployment(d.id,{branch:'feature-v2'});
  assert.equal(configured?.branch,'feature-v2');

  for(let i=0;i<30;i++){
    const cur=store.get('deployments',d.id);
    if(cur?.sha===featureSha)break;
    await new Promise(r=>setTimeout(r,100));
  }

  const updated=store.get('deployments',d.id);
  assert.equal(updated?.branch,'feature-v2');
  assert.equal(updated?.sha,featureSha);
  assert.equal(await readFile(join(wtPath,'app.txt'),'utf8'),'version 2 - updated dynamically\n');

  await git.git(repo.path,'worktree','remove','--force',wtPath).catch(()=>{});
});

test('configureDeployment allows changing customName, branch and lifetimeMinutes', async () => {
  const dep = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    branch: 'main',
    status: 'stopped',
    lifetimeMinutes: 30
  });

  // Configure customName and infinite lifetime (0) via direct function
  const configured = await configureDeployment(dep.id, {
    customName: 'My Staging Server',
    lifetimeMinutes: 0
  });

  assert.equal(configured?.customName, 'My Staging Server');
  assert.equal(configured?.lifetimeMinutes, 0);

  // Configure branch via HTTP PATCH endpoint
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/deployments/${dep.id}`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: {
      branch: 'feature-v2',
      lifetimeMinutes: 1440
    }
  });

  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.branch, 'feature-v2');
  assert.equal(body.lifetimeMinutes, 1440);
  assert.equal(body.customName, 'My Staging Server');
  assert.equal(body.sha, await git.revision(repo, 'feature-v2'));
});

test('removeDeployment and DELETE /api/deployments/:id deletes deployment record', async () => {
  const dep = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    branch: 'main',
    status: 'stopped'
  });

  const res = await app.inject({
    method: 'DELETE',
    url: `/api/deployments/${dep.id}`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });

  assert.equal(res.statusCode, 200);
  assert.equal(store.get('deployments', dep.id), undefined);
});

test('cleanupStoppedDeployments removes stopped/failed deployments and preserves running ones', async () => {
  const d1 = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    status: 'stopped',
    branch: 'main'
  });
  const d2 = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    status: 'failed',
    branch: 'main'
  });
  const d3 = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    status: 'running',
    branch: 'main'
  });

  const res = await app.inject({
    method: 'POST',
    url: '/api/deployments/cleanup',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { projectId: project.id }
  });

  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.removed >= 2, true);

  assert.equal(store.get('deployments', d1.id), undefined);
  assert.equal(store.get('deployments', d2.id), undefined);
  assert.ok(store.get('deployments', d3.id)); // running preserved
});


test('POST /api/deployments validates previewCommand, invalid branch, persists starting record, and restarts in place', async () => {
  const noCmdRepo = store.put('repos', {
    name: 'no-cmd-repo',
    projectId: project.id,
    path: repo.path,
    base: 'main',
    status: 'ready'
  });

  // 1. Missing previewCommand returns 400
  const noCmdRes = await app.inject({
    method: 'POST',
    url: '/api/deployments',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { repoId: noCmdRepo.id }
  });
  assert.equal(noCmdRes.statusCode, 400);
  assert.match(noCmdRes.json().error, /deployment\/preview command/i);

  // 2. Explicit non-existent branch returns 400 instead of silently falling back to main
  const badBranchRes = await app.inject({
    method: 'POST',
    url: '/api/deployments',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { repoId: repo.id, branch: 'does-not-exist' }
  });
  assert.equal(badBranchRes.statusCode, 400);
  assert.match(badBranchRes.json().error, /does-not-exist/);

  // 3. Valid start returns 200 with starting record persisted
  const expectedSha = await git.revision(repo, 'feature-v2');
  const startRes = await app.inject({
    method: 'POST',
    url: '/api/deployments',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: {
      repoId: repo.id,
      branch: 'feature-v2',
      customName: 'Feature Preview',
      lifetimeMinutes: 60
    }
  });
  assert.equal(startRes.statusCode, 200);
  const startBody = startRes.json();
  assert.equal(startBody.ok, true);
  assert.ok(startBody.deployment?.id);
  assert.equal(startBody.deployment.status, 'starting');
  assert.equal(startBody.deployment.branch, 'feature-v2');
  assert.equal(startBody.deployment.sha, expectedSha);
  assert.equal(startBody.deployment.customName, 'Feature Preview');
  assert.equal(startBody.deployment.lifetimeMinutes, 60);
  assert.equal(startBody.deployment.error, null);

  const persisted = store.get('deployments', startBody.deployment.id);
  assert.ok(persisted);
  assert.equal(persisted.branch, 'feature-v2');

  // Wait for async container launch attempt to settle before restarting/cleaning up
  for (let i = 0; i < 40; i++) {
    const cur = store.get('deployments', startBody.deployment.id);
    if (cur && cur.status !== 'starting') break;
    await new Promise(r => setTimeout(r, 50));
  }

  // 4. Restart preserves existing deployment ID in place
  const restartRes = await app.inject({
    method: 'POST',
    url: `/api/deployments/${startBody.deployment.id}/restart`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(restartRes.statusCode, 200);
  const restartBody = restartRes.json();
  assert.equal(restartBody.ok, true);
  assert.equal(restartBody.deployment.id, startBody.deployment.id);
  assert.equal(restartBody.deployment.status, 'starting');
  assert.equal(restartBody.deployment.error, null);
  assert.equal(restartBody.deployment.customName, 'Feature Preview');

  for (let i = 0; i < 40; i++) {
    const cur = store.get('deployments', startBody.deployment.id);
    if (cur && cur.status !== 'starting') break;
    await new Promise(r => setTimeout(r, 50));
  }
  await removeDeployment(startBody.deployment.id);
});

test('GET /api/deployments/:id/logs falls back when container has not started', async () => {
  const unstarted = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    branch: 'main',
    status: 'starting'
  });
  const res1 = await app.inject({
    method: 'GET',
    url: `/api/deployments/${unstarted.id}/logs`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.json().log, 'Container has not started yet.');

  const failedNoContainer = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    branch: 'main',
    status: 'failed',
    error: 'Docker daemon unavailable'
  });
  const res2 = await app.inject({
    method: 'GET',
    url: `/api/deployments/${failedNoContainer.id}/logs`,
    headers: { authorization: `Bearer ${ownerToken}` }
  });
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.json().log, 'Docker daemon unavailable');
});

test('PATCH /api/deployments/:id accepts customName: null to clear label', async () => {
  const dep = store.put('deployments', {
    repoId: repo.id,
    projectId: project.id,
    userId: user.id,
    branch: 'main',
    status: 'stopped',
    customName: 'Temporary Label'
  });

  const res = await app.inject({
    method: 'PATCH',
    url: `/api/deployments/${dep.id}`,
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { customName: null }
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().customName, null);
  assert.equal(store.get('deployments', dep.id)?.customName, null);
});

test('root-relative imports use the active grant, not another deployment’s recent path', async () => {
  const other = http.createServer((_req, res) => res.end('other deployment'));
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  try {
    const a = store.put('deployments', {repoId:repo.id, projectId:project.id, userId:user.id, status:'running', port:mockPort});
    const b = store.put('deployments', {repoId:repo.id, projectId:project.id, userId:user.id, status:'running', port:(other.address() as any).port});
    await withEnv({RELAY_ALLOW_SAME_ORIGIN_PREVIEW:'1'}, async () => {
      const claim = async (d:any) => {
        const token = deploymentLink(d,user.id,'http://localhost:4310').split('#')[1];
        const response = await app.inject({method:'POST',url:`/deployment/${d.id}/claim`,payload:token});
        assert.equal(response.statusCode,200);
        return (response.headers['set-cookie'] as string[]).map(c=>c.split(';')[0]);
      };
      const cookiesA = await claim(a), cookiesB = await claim(b);
      const grantA = cookiesA.find(c=>c.startsWith(`relay_deployment_${a.id}=`));
      const grantB = cookiesB.find(c=>c.startsWith(`relay_deployment_${b.id}=`));
      assert.ok(grantA && grantB);
      const both = `${grantA}; ${grantB}`;
      const seed = await app.inject({url:`/deployment/${b.id}/src/shared.js`,headers:{cookie:both}});
      assert.equal(seed.body,'other deployment');
      assert.match(String(seed.headers['content-security-policy']), /^sandbox; default-src 'none'/);
      assert.equal(seed.headers['x-content-type-options'], 'nosniff');
      const response = await app.inject({url:'/src/nested.js',headers:{cookie:`${both}; relay_active_deployment=${a.id}`,referer:'http://localhost:4310/src/shared.js'}});
      assert.equal(response.body,'echo: /src/nested.js');
      const foreign = await app.inject({url:'/src/foreign.js',headers:{cookie:`${both}; relay_active_deployment=${a.id}`,referer:`https://evil.example/deployment/${b.id}/`}});
      assert.equal(foreign.body,'echo: /src/foreign.js');
    });
  } finally { await new Promise<void>(resolve => other.close(() => resolve())); }
});
