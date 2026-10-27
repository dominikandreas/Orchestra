import {createHash} from 'node:crypto';
import { readFileSync,existsSync,writeFileSync,readdirSync,lstatSync,readlinkSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { spawn,execFileSync } from 'node:child_process';
for(const [name,value] of Object.entries(process.env)){if(name.startsWith('ORCHESTRA_')&&value!==undefined)process.env['RELAY_'+name.slice(10)]=value;}
const root=resolve(new URL('..',import.meta.url).pathname),data=process.env.RELAY_DATA_DIR||join(root,'.data');
let selected=root;const selection=join(data,'active-release.json');let saved;
if(existsSync(selection)){saved=JSON.parse(readFileSync(selection,'utf8'));selected=saved.path;}
const start=path=>spawn(process.execPath,['--import','tsx','src/server/index.ts'],{cwd:path,stdio:'inherit',env:{...process.env,RELAY_DATA_DIR:data,ORCHESTRA_INSTALLATION:root}});
let child=start(selected),stopping=false;
const shutdown=signal=>{stopping=true;child.kill(signal)};process.on('SIGTERM',()=>shutdown('SIGTERM'));process.on('SIGINT',()=>shutdown('SIGINT'));
function previousVerified(){try{
 if(!saved?.previousSha||!saved.previousDigest)return false;
 if(execFileSync('git',['-C',saved.previous,'rev-parse','HEAD'],{encoding:'utf8'}).trim()!==saved.previousSha)return false;
 const hash=createHash('sha256');const walk=relative=>{const full=join(saved.previous,relative),stat=lstatSync(full);hash.update(relative+'\0');if(stat.isSymbolicLink())hash.update('link:'+readlinkSync(full));else if(stat.isDirectory())for(const name of readdirSync(full).sort())walk(join(relative,name));else hash.update(readFileSync(full));};
 for(const name of ['src','scripts','dist','node_modules','package.json','package-lock.json'])if(existsSync(join(saved.previous,name)))walk(name);
 return hash.digest('hex')===saved.previousDigest;
 }catch{return false;}}
const launched=Date.now();child.on('exit',(code)=>{if(!stopping&&code&&saved?.previous&&Date.now()-launched<30000&&previousVerified()){console.error('Release failed to start; restoring previous version.');writeFileSync(selection,JSON.stringify({path:saved.previous,sha:saved.previousSha,artifactDigest:saved.previousDigest,previous:selected,previousSha:saved.sha,previousDigest:saved.artifactDigest}),{mode:0o600});child=start(saved.previous);child.on('exit',c=>process.exit(c||0));}else process.exit(code||0)});
