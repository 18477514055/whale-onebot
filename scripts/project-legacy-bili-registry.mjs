// Offline projection only: input is never opened for writing. Rollback uses the original bytes.
import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';import {pathToFileURL} from 'node:url';
const hash=b=>createHash('sha256').update(b).digest('hex');
export function appendOwnedBili(input,uid){
 if(typeof uid!=='string'||!(/^[1-9]\d*$/.test(uid)&&Number.isSafeInteger(+uid)))throw Error('Expected explicit numeric Bili self ID');
 const doc=structuredClone(input);if(![1,2].includes(doc.schemaVersion)||!Array.isArray(doc.bots))throw Error('Unsupported registry');
 const bots=doc.bots.filter(b=>b.id==='whale-1');if(bots.length!==1)throw Error('Missing/ambiguous legacy robot');const bot=bots[0];if(!bot.enabled||bot.runtimeKind!=='builtin'||!Array.isArray(bot.platforms)||!bot.platforms.includes('qq'))throw Error('Not an enabled legacy builtin');
 if(!('bindings' in bot)){if(bot.platforms.length!==1)throw Error('Ambiguous implicit platforms');bot.bindings=[{id:'initial-qq',platform:'qq',accountId:'',memoryMode:'shared',httpUrl:'',wsUrl:''}];}
 if(!Array.isArray(bot.bindings)||bot.bindings.filter(b=>b.platform==='qq'&&!b.accountId&&!b.httpUrl&&!b.wsUrl).length!==1)throw Error('Implicit production QQ binding required');
 const id='bili-'+uid,row={id,platform:'bilibili',accountId:uid,memoryMode:'shared',httpUrl:'',wsUrl:''};
 for(const b of doc.bots)for(const v of b.bindings||[])if(v.id===id||v.platform==='bilibili'&&v.accountId===uid){if(b===bot&&Object.entries(row).every(([k,val])=>v[k]===val)&&bot.platforms.includes('bilibili'))return doc;throw Error('Conflicting binding');}
 bot.bindings.push(row);if(!bot.platforms.includes('bilibili'))bot.platforms.push('bilibili');doc.schemaVersion=2;return doc;
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){try{const [, ,src,dst,uid]=process.argv;if(!src||!dst||!uid||process.argv.length!==5)throw Error('Usage: node scripts/project-legacy-bili-registry.mjs <original.json> <NEW-output.json> <confirmed-self-uid>');const orig=fs.readFileSync(src),out=JSON.stringify(appendOwnedBili(JSON.parse(orig.toString('utf8')),uid),null,2)+'\n';fs.writeFileSync(dst,out,{mode:0o600,flag:'wx'});console.log('original SHA256',hash(orig),'proposed SHA256',hash(out));}catch(e){console.error(e.message);process.exitCode=1;}}
