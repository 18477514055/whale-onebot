import path from 'node:path';
import fs from 'node:fs';
import {BoundClient,endpoints,id} from './client.mjs';
import {installPolicy} from './policy.mjs';
export {toolDefs,namedChat,explainPublic} from './policy.mjs';
export {createBrowser,startBrowser,due,slotClaims,minimalClip} from './browse.mjs';
export const abi=1,platform='douyin';
export const allowsBuiltin = name=>name==='finish'; // no generic send, fetch, storage or cross-chat reads
export function standaloneInstance(env=process.env){
  const selfId=env.WHALE_BINDING_SELF_ID,botId=env.QQ_AGENT_ROBOT_ID,dir=env.QQ_AGENT_DATA_DIR,port=Number(env.WHALE_BINDING_CONSOLE_PORT);
  const addr=endpoints(env);if(!env.WHALE_ONEBOT_TOKEN?.trim()||!id(botId)||!id(selfId)||!Number.isInteger(port)||port<1024||port>65535||port===3210||addr.some(u=>+new URL(u).port===port)||!dir||!path.isAbsolute(dir)||path.basename(dir)!==`douyin-${selfId}`||path.basename(path.dirname(dir))!==botId)throw Error('Dedicated Douyin binding required');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});if(path.relative(fs.realpathSync(dir),path.resolve(dir)))throw Error('Redirected worker directory');
  const marker=path.join(dir,'.douyin-owner'),owner=JSON.stringify([botId,selfId]);if(!fs.existsSync(marker)){if(fs.readdirSync(dir).length)throw Error('Unmarked worker data');fs.writeFileSync(marker,owner,{flag:'wx',mode:0o600});}else if(!fs.lstatSync(marker).isFile()||fs.readFileSync(marker,'utf8')!==owner)throw Error('Worker owner mismatch');
  return Object.freeze({botId,selfId,port,platform});
}
export function createClient({instance,options={}}){return installPolicy(new BoundClient(instance,options,process.env));}
