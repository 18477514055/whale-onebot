// Optional attended browser bootstrap. Never attaches to an existing browser or saves storageState.
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {existsSync, mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline/promises';
import {fileURLToPath} from 'node:url';
import {runSmoke} from './bili-dm-smoke.mjs';

const require = createRequire(import.meta.url);
let browser,context,rl;
try {
  const {chromium} = require('../.tmp/bili-browser-tools/node_modules/playwright-core');
  const executablePath = process.env.BILI_BROWSER || ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/google-chrome','/usr/bin/chromium'].find(existsSync);
  if(!executablePath) throw Error();
  browser=await chromium.launch({executablePath,headless:false,chromiumSandbox:true});
  context=await browser.newContext({acceptDownloads:false});
  const page=await context.newPage();
  await page.goto('https://passport.bilibili.com/login',{waitUntil:'commit',timeout:30000});
  rl=createInterface({input:process.stdin,output:process.stdout});
  await rl.question('请在独立浏览器登录授权小号，不要在此输入密码。登录完按 Enter 验证：');
  const r=await context.request.get('https://api.bilibili.com/x/web-interface/nav',{maxRedirects:0,timeout:12000});
  const j=r.ok()?await r.json():null;
  if(j?.code!==0 || j.data?.isLogin!==true || !Number.isSafeInteger(j.data.mid) || j.data.mid<=0) throw Error();
  const selfId=String(j.data.mid);
  console.log(`已验证本窗口小号 UID ${selfId}，尚未读取私信或发送消息。`);
  const peerId=(await rl.question('请输入已同意测试的另一个 B站 UID；直接 Enter 仅验登录并退出：')).trim();
  if(peerId){
    if(!/^[1-9]\d*$/.test(peerId)||peerId===selfId) throw Error();
    const mode=(await rl.question('仅收输入 READ；允许指定会话回显一条挑战输入 REPLY；其它取消：')).trim();
    if(['READ','REPLY'].includes(mode)) {
      const cookies=await context.cookies('https://api.vc.bilibili.com/');
      const cookie=cookies.filter(c=>['SESSDATA','bili_jct'].includes(c.name)).map(c=>c.name+'='+c.value).join('; ');
      const env={BILI_SELF_ID:selfId,BILI_PEER_ID:peerId,BILI_COOKIE:cookie};
      if(mode==='REPLY') {
        const dir=fileURLToPath(new URL('../runtime/bilibili-device/',import.meta.url));
        const file=dir+'/'+selfId+'.uuid'; mkdirSync(dir,{recursive:true});
        if(!existsSync(file)) writeFileSync(file,randomUUID(),{flag:'wx',mode:0o600});
        env.BILI_DEVICE_ID=readFileSync(file,'utf8'); // Non-secret per-install UUID, not login state.
      }
      process.exitCode=await runSmoke({args:mode==='REPLY'?['--reply']:[],env});
    }
  }
} catch {console.error('未完成：请检查浏览器驱动、官方页面登录状态、测试 UID 或网络；不会自动重试。');process.exitCode=1;}
finally{rl?.close();await context?.close().catch(()=>{});await browser?.close().catch(()=>{});}
