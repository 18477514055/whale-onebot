// Project-only generator. The only adb operation performed here is the optional hash probe.
import fs from 'node:fs';
import {authDelta,rehearseAuth} from './phone-bili-auth-delta.mjs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const repo=fileURLToPath(new URL('../',import.meta.url));
const base='d485b3c637ce5109b212d92d14bdb29e4a684d20', serial='192.0.2.10:43385', pkg='com.whaleonebot';
const scopes=['input/agent-app/src','src'];
const hash=x=>createHash('sha256').update(x).digest('hex');
const git=(...args)=>execFileSync('git',args,{cwd:repo,maxBuffer:32*1024*1024});
const names=b=>b.toString('utf8').split('\0').filter(Boolean);
const side='bili-protocol/', wsNames=['LICENSE','browser.js','index.js','package.json','wrapper.mjs',...['buffer-util','constants','event-target','extension','limiter','permessage-deflate','receiver','sender','stream','subprotocol','validation','websocket-server','websocket'].map(n=>'lib/'+n+'.js')].sort();
const wsPin='4465108dcdd26275506cfbae8d275a2444a6bd58ffc32bf827b67addfd9e51e5'; // ws 8.18.3, digest over exact ordered filename:sha256 lines.
export function destination(p){
 if(p.startsWith(side)){const sub=p.slice(side.length);if(sub==='src/segments.mjs'||sub==='src/transport/server.mjs'||(sub.startsWith('src/platforms/bilibili/')&&destination(sub))||wsNames.some(n=>sub==='node_modules/ws/'+n))return 'files/rootfs/opt/whale/'+p;throw Error('unapproved sidecar path: '+p);}
 if(!/^(?:input\/agent-app\/src|src)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:js|mjs)$/.test(p)||/(?:^|\/)(?:account\.mjs|settings|credentials|data|node_modules)(?:\/|$)/i.test(p)||/(?:^|\/)(?:settings|credentials|secrets)\.(?:m?js)$/i.test(p))throw Error('unapproved source path: '+p);
 return 'files/rootfs/'+(p.startsWith('src/')?'qq-onebot/':'')+p;
}
function real(p,dir=false){const s=fs.lstatSync(path.join(repo,p));if(!(dir?s.isDirectory():s.isFile())||s.isSymbolicLink())throw Error('not plain: '+p);}
function collect(){
 const diff=git('diff','--name-only','--no-renames','-z',base,'--',...scopes),untracked=git('ls-files','--others','--exclude-standard','-z','--',...scopes);
 const list=[...new Set([...names(diff),...names(untracked)])].sort();
 const rows=[],excluded=[];
 for(const p of list){if(p.toLowerCase()==='src/config/account.mjs'){excluded.push(p);continue;}
 const dest=destination(p),parts=p.split('/');for(let i=1;i<parts.length;i++)real(parts.slice(0,i).join('/'),true);real(p);
 const bytes=fs.readFileSync(path.join(repo,p));if(!bytes.length||bytes.length>4*1024*1024||bytes.includes(0))throw Error('invalid source bytes: '+p);
 const old=git('ls-tree',base,'--',p).toString();if(old&&!/^100(?:644|755) blob /.test(old))throw Error('invalid base mode: '+p);
 const before=old?hash(git('cat-file','blob',base+':'+p)):'missing';
 rows.push({p,dest,before,after:hash(bytes),bytes});}
 const add=(sub,bytes)=>{const p=side+sub;rows.push({p,dest:destination(p),before:'missing',after:hash(bytes),bytes});};
 const source=p=>{const parts=p.split('/');for(let i=1;i<parts.length;i++)real(parts.slice(0,i).join('/'),true);real(p);return fs.readFileSync(path.join(repo,p));};
 for(const r of [...rows])if(r.p.startsWith('src/platforms/bilibili/'))add(r.p,r.bytes);
 add('src/segments.mjs',source('src/segments.mjs'));
 // Stage the same platform-neutral transport used by every service, byte for byte.
 const tr='src/transport/server.mjs';add(tr,rows.find(r=>r.p===tr)?.bytes??source(tr));
 const deps=wsNames.map(n=>[n,source('node_modules/ws/'+n)]);
 if(hash(deps.map(([n,b])=>n+':'+hash(b)).join('\n'))!==wsPin)throw Error('ws pin mismatch');for(const [n,b] of deps)add('node_modules/ws/'+n,b);
 return {rows,excluded};
}
// Do not follow links, including intermediate directories. Only emit digests or 'missing'.
const shellCommon=`set -eu
umask 077
fail(){ echo "refused: $*" >&2; exit 71; }
parents(){ case "$1" in */*) q=\u0024{1%/*}; parents "$q"; q=\u0024{1%/*}; [ ! -L "$q" ] && { [ ! -e "$q" ] || { [ -d "$q" ] && [ -x "$q" ]; }; } || fail "$q";; esac; }
state(){ parents "$1"; [ ! -L "$1" ] || fail "$1"; if [ -f "$1" ]; then v=$(sha256sum "$1") || fail "$1"; printf '%s\\n' "\u0024{v%% *}"; elif [ ! -e "$1" ]; then echo missing; else fail "$1"; fi; }
`;
function inspect(rows){const out=execFileSync('adb',['-s',serial,'shell','-T',`run-as ${pkg} sh -s`],{input:shellCommon+rows.map(r=>`state '${r.dest}'`).join('\n')+'\n',encoding:'utf8'}).trim().split(/\r?\n/);if(out.length!==rows.length||out.some(x=>!/^([0-9a-f]{64}|missing)$/.test(x)))throw Error('invalid device probe');return out;}
export function classify(r,h){return h===r.after?'already-current':h===r.before?(h==='missing'?'create':'replace'):h===undefined?'unchecked':'divergent';}
export function transaction(rows,id,tarHash){
 for(const r of rows)if(destination(r.p)!==r.dest||!/^([0-9a-f]{64}|missing)$/.test(r.before)||!/^[0-9a-f]{64}$/.test(r.after))throw Error('invalid row');
 if(!/^[0-9a-f]{16}$/.test(id)||!/^[0-9a-f]{64}$/.test(tarHash))throw Error('invalid identity');
 const calls=fn=>rows.map((r,i)=>`${fn} '${r.dest}' '${r.p}' ${r.before} ${r.after} ${i}`).join('\n');
 return shellCommon+`mode=\u0024{1:-check}; case "$mode" in apply|rollback|check) ;; *) fail mode;; esac
w=files/bili-rollout-${id}; arc=$w/payload.tar
parents "$w/x"; [ -d "$w" ] || fail workspace
[ "$(state "$arc")" = '${tarHash}' ] || fail archive
# Exclusive operator only. Refuse concurrent transactions rather than racing the hash guard.
mkdir "$w/lock" || fail locked; trap 'rmdir "$w/lock"' EXIT
pre(){ s=$(state "$1"); [ "$s" = "$3" ] || [ "$s" = "$4" ] || fail "divergent $1"; }
prep(){ s=$(state "$1"); [ "$s" != "$4" ] || return 0
 if [ "$s" != missing ]; then b=$(state "$w/old-$5"); if [ "$b" = missing ]; then t=$(mktemp "$w/b.XXXXXX"); cp -p "$1" "$t" && [ "$(state "$t")" = "$3" ] && mv "$t" "$w/old-$5" || fail backup; else [ "$b" = "$3" ] || fail backup; fi; fi
 t=$(mktemp "$w/n.XXXXXX"); tar -xOf "$arc" "$2" > "$t" && [ "$(state "$t")" = "$4" ] && mv "$t" "$w/new-$5" || fail extract
}
put(){ s=$(state "$1"); [ "$s" != "$4" ] || return 0; [ "$s" = "$3" ] && [ "$(state "$w/new-$5")" = "$4" ] || fail changed
 if [ "$3" != missing ]; then [ "$(state "$w/old-$5")" = "$3" ] || fail backup; fi
 mkdir -p "\u0024{1%/*}"; : > "$w/touched-$5"; mv "$w/new-$5" "$1"; [ "$(state "$1")" = "$4" ] || fail verify
}
undoCheck(){ [ -f "$w/touched-$5" ] || return 0; pre "$@"; if [ "$3" != missing ]; then [ "$(state "$w/old-$5")" = "$3" ] || fail backup; fi; }
undo(){ [ -f "$w/touched-$5" ] || return 0; undoCheck "$@"; if [ "$(state "$1")" = "$4" ]; then if [ "$3" = missing ]; then rm "$1"; else t=$(mktemp "$w/r.XXXXXX"); cp -p "$w/old-$5" "$t" && mv "$t" "$1" || fail restore; fi; fi
 [ "$(state "$1")" = "$3" ] || fail verify; rm "$w/touched-$5"
}
if [ "$mode" = rollback ]; then
${calls('undoCheck')}
${calls('undo')}
else
${calls('pre')}
if [ "$mode" = apply ]; then
${calls('prep')}
${calls('put')}
fi
fi
echo "OK $mode"
`;}
// Two-file follow-up: base bytes come from the *operator-pinned* prior tar, never from the phone.
function passportUpdate(dir,pin){
 if(!/^phone-bili-src-[A-Za-z0-9]{6}$/.test(dir)||!/^[0-9a-f]{64}$/.test(pin))throw Error('invalid previous snapshot or tar hash');
 const d='.tmp/'+dir;real('.tmp',true);real(d,true);for(const f of ['plan.json','payload.tar'])real(d+'/'+f);
 const arc=path.join(repo,d,'payload.tar'), prior=JSON.parse(fs.readFileSync(path.join(repo,d,'plan.json'),'utf8'));
 if(prior.base!==base||prior.pkg!==pkg||prior.serial!==serial||prior.tarHash!==pin||hash(fs.readFileSync(arc))!==pin)throw Error('previous payload identity mismatch');
 const src='src/platforms/bilibili/passport.mjs';for(const s of ['src','src/platforms','src/platforms/bilibili'])real(s,true);real(src);const bytes=fs.readFileSync(path.join(repo,src));if(!bytes.length||bytes.length>1048576||bytes.includes(0))throw Error('invalid source');
 const rows=[src,side+src].map(p=>{const refs=prior.files.filter(r=>r.p===p);const dest=destination(p),before=hash(execFileSync('tar',['-xOf',arc,p],{maxBuffer:1048576}));if(refs.length!==1||refs[0].after!==before||refs[0].dest!==dest)throw Error('previous member mismatch: '+p);return {p,dest,before,after:hash(bytes),bytes};});
 if(rows[0].before!==rows[1].before||rows[0].before===rows[0].after)throw Error('no matching pair delta');return {rows,excluded:[],priorTarHash:pin};
}
function main(){const a=process.argv.slice(2),update=a.length===4&&a[0]==='--probe'&&a[1]==='--passport-after';const auth=a.length===2&&a[0]==='--probe'&&a[1]==='--auth-after-passport';if(!auth&&!update&&!(a.length===0||a.length===1&&a[0]==='--probe'))throw Error('usage: stage-phone-bili-rollout.mjs [--probe [--passport-after SNAPSHOT_DIRNAME VERIFIED_TAR_SHA256]]');
 const {rows,excluded,priorTarHash,baselineTarHashes,originals}=auth?authDelta({repo,base,serial,pkg,destination,real}):update?passportUpdate(a[2],a[3]):collect();if(!rows.length)throw Error('no delta');const observed=process.argv.includes('--probe')?inspect(rows):[];
 const files=rows.map(({bytes,...r},i)=>({...r,device:observed[i]??null,status:classify(r,observed[i])}));
 real('.tmp',true);const dir=fs.mkdtempSync(path.join(repo,'.tmp','phone-bili-src-')), stage=path.join(dir,'source');fs.mkdirSync(stage);
 for(const r of rows){const dest=path.join(stage,r.p);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,r.bytes,{flag:'wx'});fs.utimesSync(dest,0,0);}
 const archive=path.join(dir,'payload.tar');execFileSync('tar',['--format','ustar','-cf',archive,...rows.map(r=>r.p)],{cwd:stage});
 const entries=execFileSync('tar',['-tf',archive],{encoding:'utf8'}).trim().split(/\r?\n/);if(JSON.stringify(entries)!==JSON.stringify(rows.map(r=>r.p)))throw Error('archive member mismatch');
 for(const r of rows)if(hash(execFileSync('tar',['-xOf',archive,r.p],{maxBuffer:8*1024*1024}))!==r.after)throw Error('archive bytes mismatch: '+r.p);
 const tarHash=hash(fs.readFileSync(archive)),id=tarHash.slice(0,16),w='files/bili-rollout-'+id;
 fs.writeFileSync(path.join(dir,'plan.json'),JSON.stringify({base,priorTarHash,baselineTarHashes,serial,pkg,tarHash,workspace:w,excluded,files},null,2));fs.writeFileSync(path.join(dir,'transaction.sh'),transaction(rows,id,tarHash));if(auth)rehearseAuth({dir,workspace:w,rows,originals});
 const adb=`adb -s ${serial} shell -T`,cmd=`${adb} "run-as ${pkg} sh -s`;
 fs.writeFileSync(path.join(dir,'OPERATOR.txt'),`Snapshot only. Regenerate with the same arguments after all edits: node scripts/stage-phone-bili-rollout.mjs ${a.join(' ')}. Review plan.json; stop on divergence. No settings or APK. Use cmd.exe from this directory after separate approval and while other writers are quiescent. Run lines one at a time; stop on nonzero. Archive transfer uses a new restricted app-private directory (do not reuse if mkdir fails; for existing matching uploads start at check).\n${adb} "run-as ${pkg} mkdir -m 700 ${w}"\n${adb} "run-as ${pkg} sh -c 'umask 077; set -C; cat > ${w}/payload.tar'" < payload.tar\n${cmd} -- check" < transaction.sh\n${cmd} -- apply" < transaction.sh\nLater, to restore only files touched by this plan (stops on later edits):\n${cmd} -- rollback" < transaction.sh\nKeep this exact directory and transaction.sh for rollback. Do not apply overlapping snapshots concurrently.\n`);
 console.log(dir+'\n'+JSON.stringify(Object.fromEntries([...new Set(files.map(r=>r.status))].map(k=>[k,files.filter(r=>r.status===k).length]))));for(const r of files.filter(r=>r.status==='divergent'))console.log('REVIEW '+r.p);
 if(files.some(r=>r.status==='divergent'))process.exitCode=2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)main();
