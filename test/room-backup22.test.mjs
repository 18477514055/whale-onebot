import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';

// Exercise the shipped archive/restore functions, not CLI dispatch or a real service.
const source=fs.readFileSync(new URL('../input/agent-app/src/ops.js',import.meta.url),'utf8');
const portion=(a,b)=>{const start=source.indexOf(a),end=source.indexOf(b,start);assert(start>=0&&end>start);return source.slice(start,end);};
for(const rollback of [false,true])test('private chat stays on its host through '+(rollback?'failed restart and rollback':'backup and restore'),async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'room-backup-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'data'),archive=path.join(root,'fixture.tar.gz');
  const rooms=path.join(dir,'whale-rooms');fs.mkdirSync(rooms,{recursive:true});
  for(const name of ['config.json','.room-owner.json','.room-owner.json.temp','whale-rooms/rooms.sqlite','whale-rooms/friend.der','bili-protocol.json'])fs.writeFileSync(path.join(dir,name),'fixture');
  const sandbox={fs,path,os,IS_WINDOWS:process.platform==='win32',exists:fs.existsSync,
    wantsHelp:()=>false,config:()=>({dataDir:dir}),optValue:(_,key,d)=>key==='--from'?archive:d,hasFlag:(_,key)=>key==='--confirm',
    serviceLoaded:()=>rollback,systemctlUser:args=>({ok:args[0]==='stop',stdout:'inactive'}),text:r=>r.stdout,sleep:async()=>{},inspectInstanceLock:()=>({state:'none'}),formatStamp:()=>'fixture',
    okLine(){},noteLine(){},ngLine(){},skipLine(){},run(bin,args){assert.equal(bin,'tar');const r=spawnSync(bin,args,{encoding:'utf8',timeout:10000,cwd:root});return {...r,ok:r.status===0};}};
  vm.runInNewContext([portion('function runTarCreate(', 'async function cmdBackup('),portion('function runTarWithFallback(', 'function listSqliteFiles('),portion('async function cmdRestore(', 'function configuredRetentionDays(')].join('\n'),sandbox);
  assert(sandbox.runTarCreate(archive,dir).ok);
  const listing=sandbox.runTarList(archive).stdout;
  assert.match(listing,/config\.json/);assert.doesNotMatch(listing,/whale-rooms|room-owner|bili-protocol/);
  for(const entry of ['data/.room-owner.json','data/n/whale-rooms/rooms.sqlite'])assert.throws(()=>sandbox.validateTarEntries(entry));
  fs.writeFileSync(path.join(dir,'config.json'),'before');
  assert.equal(await sandbox.cmdRestore([]),rollback?1:0);
  assert.equal(fs.readFileSync(path.join(dir,'config.json'),'utf8'),rollback?'before':'fixture');
  assert.equal(fs.readFileSync(path.join(rooms,'friend.der'),'utf8'),'fixture');
  assert(!fs.existsSync(path.join(dir+'.pre-restore-fixture','whale-rooms')));
  assert(!fs.existsSync(path.join(dir+'.restore-failed-fixture','whale-rooms')));
  if(rollback)assert(fs.existsSync(dir+'.restore-failed-fixture'));
});
