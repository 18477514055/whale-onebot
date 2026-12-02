// Private helper for the serial-pinned, two-layer production baseline. No adb in this module.
import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';import {execFileSync} from 'node:child_process';
const digest=b=>createHash('sha256').update(b).digest('hex');
export const layers=[['phone-bili-src-A87bOz','7d7c7f6e8aa8e2a1fd49027c80814a5e9140e4fd613b2769911d7906eacaa72a'],['phone-bili-src-vVyjI1','cd4e6966e980c2c3b3c8e99917bbd3a42405294b9991d9d6bff998965a0b9102']];
// Refuse unrelated edits even to an allowed filename. New pins require a reviewed change.
const pins={'authorized-client.mjs':'73f6f31e6f5b9015dd7ca79fb52bccbe0ddaddff7f82d50a8493ba0deb7a09ff','client.mjs':'fb537781cff4f00302c8c2c9ad0b4bedfaf4f00bc610efb4d4d9b2fd84d01dac','passport.mjs':'f13eda14bd8dd771a31cf8a1a8146c1637b1eb5fb348a46d40d784431c242526'};const allowed=Object.keys(pins);
// Execute the exact generated script and tar only inside a local imitation of the app-owned directory.
export function rehearseAuth({dir,workspace,rows,originals}){
 const fixture=path.join(dir,'offline-rehearsal');fs.mkdirSync(path.join(fixture,workspace),{recursive:true});
 fs.copyFileSync(path.join(dir,'payload.tar'),path.join(fixture,workspace,'payload.tar'));const sh=process.platform==='win32'?path.join(process.env.ProgramFiles,'Git','bin','bash.exe'):'/bin/sh';
 for(const r of rows){const f=path.join(fixture,r.dest);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,originals.get(r.p),{flag:'wx'});}
 for(const mode of ['check','apply','apply','rollback','rollback']){const out=execFileSync(sh,['-s','--',mode],{cwd:fixture,input:fs.readFileSync(path.join(dir,'transaction.sh')),encoding:'utf8'});if(out.trim()!=='OK '+mode||rows.some(r=>digest(fs.readFileSync(path.join(fixture,r.dest)))!==r[mode==='apply'?'after':'before']))throw Error('failed local rehearsal: '+mode);}
}
export function authDelta({repo,base,serial,pkg,destination,real}){
 const previous=new Map(),root='src/platforms/bilibili/',targets=allowed.flatMap(n=>[root+n,'bili-protocol/'+root+n]);
 for(const [i,[dir,pin]] of layers.entries()){
  const d='.tmp/'+dir;real('.tmp',true);real(d,true);for(const f of ['plan.json','payload.tar'])real(d+'/'+f);
  const arc=path.join(repo,d,'payload.tar'),plan=JSON.parse(fs.readFileSync(path.join(repo,d,'plan.json')));
  if(plan.base!==base||plan.serial!==serial||plan.pkg!==pkg||plan.tarHash!==pin||digest(fs.readFileSync(arc))!==pin||(i&&plan.priorTarHash!==layers[i-1][1]))throw Error('previous chain identity mismatch');
  const members=execFileSync('tar',['-tf',arc],{encoding:'utf8'}).trim().split(/\r?\n/);
  for(const p of targets){const records=plan.files.filter(r=>r.p===p),count=members.filter(n=>n===p).length;
   if(count!==records.length||count>1)throw Error('prior member mismatch: '+p);if(!count)continue;
   const r=records[0],bytes=execFileSync('tar',['-xOf',arc,p],{maxBuffer:1048576});if(r.dest!==destination(p)||r.after!==digest(bytes)||(i&&r.before!==(previous.get(p)?.hash??'missing')))throw Error('previous byte chain mismatch: '+p);previous.set(p,{hash:r.after,bytes});
  }
 }
 const rows=[],originals=new Map();for(const n of allowed){const src=root+n;for(const d of ['src','src/platforms','src/platforms/bilibili'])real(d,true);real(src);const bytes=fs.readFileSync(path.join(repo,src));if(!bytes.length||bytes.length>1048576||bytes.includes(0))throw Error('invalid source');const after=digest(bytes);if(after!==pins[n])throw Error('unexpected local version: '+n);
 for(const p of [src,'bili-protocol/'+src]){const old=previous.get(p);if(!old)throw Error('missing previous source: '+p);if(old?.hash===after)continue;rows.push({p,dest:destination(p),before:old?.hash??'missing',after,bytes});if(old)originals.set(p,old.bytes);}}
 return {rows,originals,excluded:[],priorTarHash:layers.at(-1)[1],baselineTarHashes:layers.map(x=>x[1])};
}
