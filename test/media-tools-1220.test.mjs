import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-tools-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
process.env.QQ_AGENT_DATA_DIR = tmp;
process.env.QQ_AGENT_BOT_CONFIG = path.join(tmp, 'config.json');
const { buildToolDefs, executeTool, retryMediaViaProtocol } = await import('../input/agent-app/src/tools/tools-core.js');
const { getConfig } = await import('../input/agent-app/src/core/config.js');
const defs = buildToolDefs();
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const inline = 'base64://' + png;
const image = { kind: 'image', file: 'a.jpg' };
const video = { kind: 'video', file: 'b.mp4' };
const missing = () => { throw Object.assign(new Error('retcode=1404'), { retcode: 1404 }); };

async function run(media, { getMsg, call = missing, entry, quoted, mid = '#-12', stickers } = {}) {
  const calls = [];
  const ctx = {
    chatKey: 'group:42', kind: 'group', chatId: '42', stickers,
    store: {
      findByMid(key, id) {
        if (key !== 'group:42') return null;
        const n = String(id).replace(/^#/, '');
        if (n === '-12') return { mid: '-12', senderId: '123', media, ...entry };
        return n === '55' ? quoted : null;
      },
      recent: () => []
    },
    onebot: { getMsg, call(action, params) { calls.push([action, params.message_id]); return call(action,params); } }
  };
  const result = await executeTool(defs, ctx, 'get_message_images', { messageId: mid });
  return { ...result, calls };
}

test('图片无地址仍按原 id 重取，只查图片；1404 不断言已过期', async () => {
  const recovered = await run([{ kind: 'image' }], { call: () => [{ type: 'image', data: { file: inline } }] });
  assert.deepEqual(recovered.calls, [['get_message_images', -12]]);
  assert.equal(recovered.content[1]?.image_url.url, 'data:image/png;base64,' + png);
  const failed = await run([image]);
  assert.deepEqual(failed.calls, [['get_message_images', -12]]);
  assert.match(failed.content, /1404/);
  assert.doesNotMatch(failed.content, /多半|图片地址不合法/);
});

test('文件图、旧档文件和私聊附件按各自文件 ID 读取，不把文件当普通图',async()=>{
  const {extractMediaFromSegments}=await import('../input/agent-app/src/onebot/onebot.js');
  const seg={type:'file',data:{name:'photo.PNG',file_id:'fixture-id'}};
  const media=extractMediaFromSegments([seg]);
  assert.deepEqual(media.map(x=>x.kind),['file','image']);
  for(const items of [media,media.slice(0,1)]) {
    const r=await run(items,{call:(a,p)=>({file_id:p.file_id,file_name:'photo.PNG',url:inline})});
    assert.deepEqual(r.calls,[['get_file',-12]]);assert.match(r.content[1].image_url.url,/^data:image\/png/);
  }
  const group=await run(media,{call:a=>a==='get_file'?{}:{url:inline}});
  assert.deepEqual(group.calls.map(x=>x[0]),['get_file','get_group_file_url']);
  const bad=await run(media,{call:()=>({file_id:'unrelated',url:inline})});
  assert.equal(bad.isError,true);assert.equal(bad.calls.length,1);
  const calls=[];
  const res=await retryMediaViaProtocol({kind:'private',chatKey:'private:47',chatId:'47',onebot:{call(a){calls.push(a);return {url:inline};}}},{mid:13,media},true);
  assert.equal(res.dataUrls.length,1);assert.deepEqual(calls,['get_file']);
});

test('已失败的图片地址改用另一定位，表情本地字节须与摘要匹配',async()=>{
  const url='https://fixture.invalid/expired';
  const data='data:image/png;base64,'+png;
  const got=await retryMediaViaProtocol({onebot:{call:async()=>[{type:'image',data:{url,alternate_url:data}}]}},{mid:12},true,[image],undefined,new Set([url]));
  assert.deepEqual(got.dataUrls,[data]);
  const buffer=Buffer.from(png,'base64');
  const md5=(await import('node:crypto')).createHash('md5').update(buffer).digest('hex');
  const stickers={peek:()=>({id:'test',localFile:'ok',md5}),readImage:()=>({buffer})};
  const r=await run([{kind:'image',file:md5+'.jpg'}],{stickers});
  assert.equal(r.content[1].image_url.url,data);assert.deepEqual(r.calls,[]);
  stickers.readImage=()=>({buffer:Buffer.concat([buffer,Buffer.of(0)])});
  assert.equal((await run([{kind:'image',file:md5+'.jpg'}],{stickers})).isError,true);
});

test('真实 HTTP 404 后只请求一次相同地址，换源取得图片，拒绝伪图片页面',async t=>{
  const log=[];
  const server=(await import('node:http')).createServer((req,res)=>{
    log.push(req.url);
    if(req.url==='/stale') return res.writeHead(404).end();
    if(req.url==='/html') return res.writeHead(200,{'Content-Type':'image/png'}).end('<html>unavailable</html>');
    res.writeHead(200,{'Content-Type':'image/png'}).end(Buffer.from(png,'base64'));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const cfg=getConfig().security,old=cfg.allowPrivateImageHosts;
  t.after(()=>{cfg.allowPrivateImageHosts=old;server.close();});cfg.allowPrivateImageHosts=true;
  const root='http://127.0.0.1:'+server.address().port;
  const result=await run([{kind:'image',url:root+'/stale'}],{call:()=>[{type:'image',data:{url:root+'/stale',alternate_url:root+'/ok'}}]});
  assert.deepEqual(log,['/stale','/ok']);assert.match(result.content[1].image_url.url,/^data:image\/png/);
  const bad=await run([{kind:'image',url:root+'/html'}]);assert.equal(bad.isError,true);assert.match(bad.content,/格式无效/);
});

test('合并转发的嵌套图片和视频轨道经真实存档回读，不拿外层消息号下载内层文件',async()=>{
  const {expandForwardNodes}=await import('../input/agent-app/src/onebot/onebot.js');
  const {ChatStore}=await import('../input/agent-app/src/core/store.js');
  const ex=await expandForwardNodes([{message:[{type:'forward',data:{id:'nested'}}]}],{fetchNested:async()=>[{message:[
    {type:'mface',data:{file:inline}}, {type:'video',data:{url:'https://fixture.invalid/video.mp4',path:'/secret.mp4'}}
  ]}]});
  assert.deepEqual(ex.media.map(m=>m.kind),['image','audio','video']);
  const store=new ChatStore(0,{dataDir:tmp,filename:'forward.sqlite'});
  try {
    store.appendIncoming('group:42',{mid:'12',senderId:'123',text:'fixture'});
    for(let i=0;i<2;i++) store.updateByMid('group:42','12',{appendMedia:ex.media});
    const items=store.findByMid('group:42','12').media;
    assert.deepEqual(items.map(m=>m.kind),['image','audio','video']);assert.equal(items[2].path,undefined);
    const r=await run([items[0],{...items[2],url:''}]);
    assert.deepEqual(r.calls,[]);assert.match(r.content[1].image_url.url,/^data:image\/png/);assert.match(r.content[0].text,/视频.*失败/);
  } finally {store.close();}
});

test('视频只走视频动作，空落盘与图文混发明确缺失，关闭视频不调用落盘', async () => {
  const failed = await run([video], { call: () => ({ videos: [] }) });
  assert.deepEqual(failed.calls, [['get_message_videos', -12]]);
  assert.match(failed.content, /视频/);
  assert.doesNotMatch(failed.content, /图片获取失败|过期/);
  const mixed = await run([{ ...image, url: inline }, video]);
  assert.deepEqual(mixed.calls, [['get_message_videos', -12]]);
  assert.match(mixed.content[0].text, /视频.*失败|视频未/);
  assert.equal(mixed.content.length, 2);
  const cfg = getConfig().messageTypes;
  const old = cfg.videoFrames;
  try {
    cfg.videoFrames = false;
    const disabled = await run([video]);
    assert.deepEqual(disabled.calls, []);
    assert.match(disabled.content, /关着/);
  } finally { cfg.videoFrames = old; }
});

test('刷新仅回文件名，保留旧图和缺席视频；坏 path 或 url 仍尝试 file 内联', async () => {
  const res = await run([{ ...image, url: inline }, video], {
    getMsg: () => ({ message: [{ type: 'image', data: { file: image.file } }] })
  });
  assert.deepEqual(res.calls, [['get_message_videos', -12]]);
  assert.equal(res.content[1]?.image_url.url, 'data:image/png;base64,' + png);
  const bad = path.join(tmp, 'bad.png');
  fs.writeFileSync(bad, 'not a picture');
  const fallback = await run([{ kind: 'image', path: bad, url: 'not-url', file: inline }]);
  assert.equal(fallback.content[1]?.image_url.url, 'data:image/png;base64,' + png);
  assert.deepEqual(fallback.calls, []);
});

test('引用只提示已授权同会话媒体原消息，不代查、不读隐藏消息', async () => {
  const entry = { reply: { messageId: '55' }, text: '[引用#55：[图片]]看下' };
  const quoted = { mid: '55', media: [image] };
  const hint = await run([], { entry, quoted });
  assert.match(hint.content, /#55/);
  assert.deepEqual(hint.calls, []);
  assert.doesNotMatch((await run([], { entry, quoted: { ...quoted, eventKind: 'game-secret' } })).content, /#55/);
  for (const opts of [{ mid: 99 }, { entry: { eventKind: 'game-secret' } }]) {
    const blocked = await run([image], opts);
    assert.equal(blocked.isError, true);
    assert.deepEqual(blocked.calls, []);
  }
});

test('拒绝 get_msg 的异群、异消息和异发送者回读，不按错索引继续取图', async () => {
  for (const mismatch of [{ group_id: 43 }, { message_id: 99 }, { user_id: 222 }]) {
    const r = await run([image], { getMsg: () => ({ ...mismatch, message: [{ type: 'image', data: { url: inline } }] }) });
    assert.equal(r.isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('视频动作区分落盘失败、空回包和路径不可读', async () => {
  for (const [call, reason] of [
    [() => { throw Object.assign(new Error('transfer failed'), { retcode: 1502 }); }, /1502/],
    [() => ({ videos: [], total: 0 }), /未返回已落盘/],
    [() => ({ videos: [{ file: 'only.mp4' }] }), /缺少可用路径/],
    [() => ({ videos: [{ path: path.join(tmp, 'absent.mp4') }] }), /文件不存在/]
  ]) {
    const r = await run([video], { call });
    assert.equal(r.isError, true);
    assert.match(r.content, reason);
    assert.deepEqual(r.calls, [['get_message_videos', -12]]);
  }
});

test('同名不同定位的两张图不丢；协议报错中的地址和路径不回流模型', async () => {
  const other = 'base64://' + Buffer.concat([Buffer.from(png,'base64'),Buffer.from([0])]).toString('base64');
  const r = await run([{...image,url:inline},{...image,url:other}]);
  assert.equal(r.content.length,3);
  const failed = await run([image], {call(){ throw new Error('HTTP 404 https://invalid.example/secret?key=private /tmp/private'); }});
  assert.match(failed.content,/404/);
  assert.doesNotMatch(failed.content,/private|secret|invalid\.example/);
});

test('连接切换后不跨代补查；已失败地址只在当前请求内跳过', async () => {
  const switched = await run([image,video], {getMsg(){ this.socket = {}; return {message:[]}; }});
  assert.deepEqual(switched.calls,[]);
  assert.match(switched.content,/连接已切换/);
  const url='https://fixture.invalid/failed';
  const ctx={onebot:{call:async()=>[{type:'image',data:{url}}]}};
  const res=await retryMediaViaProtocol(ctx,{mid:12},true,[image],undefined,new Set([url]));
  assert.deepEqual(res.failed,['同一地址已失败']);
});

test('真实 ffmpeg 离线合成短视频和普通视频，经视频动作回读抽帧 JPEG', async t => {
  if (spawnSync('ffmpeg', ['-version']).error?.code === 'ENOENT') return t.skip('ffmpeg 不在 PATH');
  const broken = path.join(tmp, 'broken.mp4');
  fs.writeFileSync(broken, 'invalid video');
  const r = await run([video], { call: () => ({ videos: [{ path: broken }] }) });
  assert.match(r.content, /视频抽帧失败/);
    for (const duration of ['0.4', '3']) {
      const file = path.join(tmp, duration + '.mp4');
      const gen = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=96x64:rate=10:duration=${duration}`, '-c:v', 'mpeg4', file]);
      assert.equal(gen.status, 0, String(gen.stderr));
      const r = await run([video], { call: () => ({ videos: [{ path: file }] }) });
      assert.match(r.content[1]?.image_url.url, /^data:image\/jpeg;base64,\/9j/);
      assert.deepEqual(r.calls, [['get_message_videos', -12]]);
      const attachment=await run([{kind:'file',file:'clip.m4v',fileId:'video-1'}],{call:()=>({file_id:'video-1',path:file})});
      assert.deepEqual(attachment.calls,[['get_file',-12]]);
      assert.match(attachment.content[1]?.image_url.url,/^data:image\/jpeg;base64,\/9j/);
    }
});
