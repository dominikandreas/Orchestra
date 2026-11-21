import { relative, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dataDir } from './store.js';
import { command, git } from './git.js';
export type SandboxOptions = {
 cacheKey?: string;
};
export function sanitizeCacheKey(raw?: string): string {
 const clean = (raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
 return clean || 'default';
}
export async function dockerExec(name:string,cmd:string,onData:(b:Buffer)=>void,signal?:AbortSignal,timeout=120){return new Promise<{exitCode:number}>((resolve,reject)=>{const p=spawn('docker',['exec',name,'bash','-lc',cmd],{stdio:['ignore','pipe','pipe']});let timed=false;const stop=()=>{timed=true;void command('docker',['kill',name]).catch(()=>{});p.kill('SIGKILL');};const timer=setTimeout(stop,Math.min(timeout,1800)*1000);signal?.addEventListener('abort',stop,{once:true});p.stdout.on('data',onData);p.stderr.on('data',onData);p.on('error',e=>{clearTimeout(timer);reject(e)});p.on('close',c=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);resolve({exitCode:timed?137:c??1})});});}
export async function startSandbox(name:string,path:string,image:string,readOnly=false,options:SandboxOptions={}){if(!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]+$/.test(image))throw Error('Invalid container image');const gitDir=await git(path,'rev-parse','--absolute-git-dir');const commonDir=await git(path,'rev-parse','--path-format=absolute','--git-common-dir');const args=['run','-d','--name',name,'--label','relay.managed=true','--cap-drop=ALL','--security-opt=no-new-privileges','--pids-limit=256','--memory=2g','--cpus=2','--user',`${process.getuid?.()||1000}:${process.getgid?.()||1000}`,'--mount',`type=bind,source=${path},target=/workspace${readOnly?',readonly':''}`,'--mount',`type=bind,source=${path}/.git,target=/workspace/.git,readonly`,'--mount',`type=bind,source=${commonDir},target=/orchestra-git,readonly`,'--env',`GIT_DIR=/orchestra-git/${relative(commonDir,gitDir)}`,'--env','GIT_COMMON_DIR=/orchestra-git','--env','GIT_WORK_TREE=/workspace','--env','GIT_OPTIONAL_LOCKS=0','--workdir','/workspace','--env','HOME=/tmp'];if(!readOnly){const cacheDir=join(dataDir,'npm-cache',sanitizeCacheKey(options.cacheKey));mkdirSync(cacheDir,{recursive:true,mode:0o700});args.push('--mount',`type=bind,source=${cacheDir},target=/npm-cache`,'--env','npm_config_cache=/npm-cache','--env','npm_config_prefer_offline=true','--env','npm_config_fund=false','--env','npm_config_update_notifier=false');}args.push(image,'sleep','infinity');await command('docker',args,undefined,180000);}
export const stopSandbox=(name:string)=>command('docker',['rm','-f',name]).catch(()=>{});
