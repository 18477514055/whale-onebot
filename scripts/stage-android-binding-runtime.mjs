// LOCAL build input only. No adb, registry, downloads, production files or credentials.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const repo=fileURLToPath(new URL('../',import.meta.url));
const app=path.join(repo,'input','agent-app');
const tmp=path.join(repo,'.tmp');await fs.mkdir(tmp,{recursive:true});
for(const d of [path.join(repo,'input'),app,path.join(app,'src'),tmp])if(!(await fs.lstat(d)).isDirectory())throw Error('expected real directory');
const files=[];async function walk(sub){for(const name of (await fs.readdir(path.join(app,sub))).sort()){
  const rel=path.join(sub,name);const s=await fs.lstat(path.join(app,rel));if(s.isSymbolicLink())throw Error('refusing symbolic link');
  if(s.isDirectory())await walk(rel);else if(s.isFile() && /\.(?:js|mjs)$/.test(name))files.push(rel);
}}
await walk('src');if(!files.includes(path.join('src','binding-supervisor.mjs')))throw Error('current supervisor missing; nothing staged');
const stage=await fs.mkdtemp(path.join(tmp,'binding-runtime-src-'));const hashes={};
for(const file of files){const bytes=await fs.readFile(path.join(app,file));const out=path.join(stage,'input','agent-app',file);await fs.mkdir(path.dirname(out),{recursive:true});await fs.writeFile(out,bytes,{flag:'wx'});hashes[file.replaceAll('\\','/')]=createHash('sha256').update(bytes).digest('hex');}
await fs.writeFile(path.join(stage,'sources.sha256.json'),JSON.stringify(hashes,null,2));
console.log(`Staged ${files.length} source modules at ${stage}; offline rootfs build input only.`);
