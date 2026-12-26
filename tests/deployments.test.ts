import {test,beforeAll,afterAll} from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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
  migratePreviewsToDeployments,
  notifyBranchUpdated,
  configureDeployment,
  removeDeployment
}=await import('../src/server/deployments.js');

let app:any,ownerToken:string,user:any,project:any,repo:any,sourcePath:string;
let mockServer:http.Server;
let mockPort:number;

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
      publicAccess: true,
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
  assert.equal(restartBody.deployment.publicAccess, true);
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
