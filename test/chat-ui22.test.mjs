import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {runCore} from './room-core22.test.mjs';

const run = promisify(execFile);
const ui = new URL('../android/app/src/com/whaleonebot/ui/', import.meta.url);
const src = await readFile(new URL('RobotChatScreen.java', ui), 'utf8');

test('native composer keeps the request id on retry and exposes only explicit task decisions', () => {
  assert.match(src, /extends Screen/);
  assert.match(src, /!BotRegistry\.isRemoteMode\(\).*remote != null && !remote\.isRemote\(\)/);
  assert.match(src, /!botId\.equals\(shell\.currentBotId\(\)\)/);
  assert.match(src, /openingPrimary == BotRegistry\.primary\(\)/);
  assert.match(src, /!value\.equals\(pendingText\).*?!grant\.equals\(pendingPermission\)[\s\S]*?requestId = UUID\.randomUUID\(\)/);
  assert.match(src, /body\.put\("requestId", requestId\)/);
  assert.match(src, /permission == null \? 1 :/);
  assert.match(src, /choice == 0 \? "read" : choice == 2 \? "full" : "limited"/);
  assert.match(src, /pending && item\.canConfirm\(\).*?[\s\S]*?PromptSheet\.confirm[\s\S]*?"decision", "confirm"/);
  assert.match(src, /"decision", "cancel"/);
  assert.match(src, /artifact\.setTextIsSelectable\(true\)/);
  assert.doesNotMatch(src, /DashApi\.(?!when)|WebView|Log\.|getMessage\(|getErrorStream\(|\.printStackTrace\(/);
});

test('room screen separates fixed navigation, chronological messages and keyboard-aware composer',()=>{
  assert.match(src,/column\.addView\(roomBar\)[\s\S]*scroll\.addView\(feed\)[\s\S]*column\.addView\(scroll, new LinearLayout\.LayoutParams\(MATCH_PARENT, 0, 1\)\)[\s\S]*column\.addView\(dock/);
  assert.match(src,/IconView\.CHEV_L[\s\S]*roomTitle\.setGravity\(Gravity\.CENTER\)[\s\S]*IconView\.TUNE/);
  assert.match(src,/roomTitle\.setText\(open \? room\.title/);
  assert.match(src,/roomTitle\.setMaxLines\(1\)/);
  assert.doesNotMatch(src,/roomTitle\.setSingleLine\(true\)/);
  assert.match(src,/addOnPreDrawListener[\s\S]*removeOnPreDrawListener[\s\S]*generation == expected/);
  assert.match(src,/SOFT_INPUT_ADJUST_RESIZE/);
  assert.match(src,/Collections\.sort\(current\.entries, \(a, b\) -> Long\.compare\(a\.at, b\.at\)\)/);
  const composer=src.slice(src.indexOf('private void composer('),src.indexOf('private void submit('));
  assert.match(composer,/row\.addView\(editor,[\s\S]*row\.addView\(send,[\s\S]*dock\.addView\(row/);
  assert.doesNotMatch(composer,/feed\.addView/);
  assert.match(src,/if \(sending != null\)[\s\S]*editor\.setText\(pendingText\)/);
  assert.match(src,/private void roomSettings\([\s\S]*if \(room\.privateRoom\)[\s\S]*新建工作任务/);
});

test('invitation is an explicit, temporary, secure Android interaction, never a control pairing', () => {
  assert.match(src,/friend\.setChecked\(false\)/);
  assert.match(src,/TYPE_TEXT_VARIATION_PASSWORD/);
  assert.match(src,/input\.setSaveEnabled\(false\)/);
  assert.match(src,/"复制邀请码"[\s\S]*?EXTRA_IS_SENSITIVE, true[\s\S]*?setPrimaryClip\(clip\)/);
  assert.match(src,/code\.postDelayed\(hide, Math\.min\(60000L/);
  assert.match(src,/code\.setText\(""\)/);
  assert.match(src,/if \(!room\.joined\)[\s\S]*?"邀请来宾"[\s\S]*?"关闭共享"/);
  assert.match(src,/item\.author\.isEmpty\(\) && "user"/);
  assert.match(src,/PromptSheet\.confirm\(activity, t, action[\s\S]*?body\("decision", change\)/);
  assert.doesNotMatch(src,/getPrimaryClip\(|selectRemote\(|ServerSocket|\.listen\(|RemoteBridge|PairingService/);
});

// Compile the production client and parser. Only the Android process/registry boundary is simulated.
const harness = String.raw`
class BotRegistry {
  static final String KIND_BUILTIN="builtin";
  static class Bot {
    String id,name,coreInstanceId,runtimeKind=KIND_BUILTIN; boolean enabled=true;
    Bot(String value){ id=name=value; coreInstanceId="core-"+id; }
  }
  static Bot first=new Bot("first"),second=new Bot("second");
  static boolean remote,legacy,conflict;
  static Bot selected=first;
  static Bot primary(){return selected;}
  static List<Bot> list(){return Arrays.asList(first,second);}
  static Bot get(String id){for(Bot b:list())if(b.id.equals(id))return b;return null;}
  static boolean isRemoteMode(){return remote;}
  static boolean legacyQQ(Bot b){return legacy && b==second;}
  static CoreInventory.Instance coreForBot(String id){return new CoreInventory.Instance(get(id),conflict);}
}
class CoreInventory {
  static class Instance {String id,ownerId,kind="builtin";
    Instance(BotRegistry.Bot b,boolean conflict){id=b.coreInstanceId;ownerId=conflict?"other":b.id;}
  }
}
class ContainerService {
  static boolean alive=true;
  static boolean isAgentRunning(){return alive;}
  static boolean isExtraBotAgentRunning(String id){return alive && id.equals("second");}
}
class Probe {
  interface Attempt {void attempt() throws Exception;}
  static void reject(Attempt action) throws Exception {
    try{action.attempt();throw new AssertionError("invalid target accepted");}
    catch(RoomClient.Changed expected){}
  }
  static RoomClient api(RoomClient.Target target,String id,String expected,RoomClient.Guard guard)throws Exception {
    Object grant=BotConfigJson.parse(String.format("{\"scopeId\":\"%s\",\"botId\":\"%s\",\"ownerKey\":\"%064x\",\"port\":%d}",scope,id,1,port));
    Object config=BotConfigJson.parse("{\"server\":{\"token\":\"fixture-only\"},\"providerKeys\":{\"a\":\"stub-only\"}}");
    return new RoomClient(target,expected,guard,grant,config);
  }
  static int port; static String scope;
  public static void main(String[] args) throws Exception {
    port=Integer.parseInt(args[0]);scope=args[1];String room=args[2],task=args[3];
    File root=new File(".").getCanonicalFile();
    BotRegistry.Bot a=BotRegistry.first,b=BotRegistry.second;
    RoomClient.Target main=RoomClient.target(root,a),extra=RoomClient.target(root,b);
    assert main.data.equals(new File(root,"rootfs/agent/data"));
    assert extra.data.equals(new File(root,"rootfs/opt/whale/instance-data/core-second"));
    BotRegistry.remote=true;reject(()->RoomClient.target(root,a));BotRegistry.remote=false;
    BotRegistry.legacy=true;reject(()->RoomClient.target(root,a));reject(()->RoomClient.target(root,b));BotRegistry.legacy=false;
    BotRegistry.conflict=true;reject(()->RoomClient.target(root,b));BotRegistry.conflict=false;
    ContainerService.alive=false;reject(()->RoomClient.target(root,a));reject(()->RoomClient.target(root,b));ContainerService.alive=true;
    reject(()->RoomClient.target(root,new BotRegistry.Bot("first")));
    reject(()->RoomClient.open(main,"",()->true));
    reject(()->api(main,"default","",()->true));
    api(main,"first","",()->true);
    reject(()->api(main,"second","",()->true));
    BotRegistry.selected=b;assert !main.stillBound(root,a);BotRegistry.selected=a;
    reject(()->api(extra,"default","",()->true));reject(()->api(extra,"first","",()->true));
    reject(()->api(extra,"second",UUID.randomUUID().toString(),()->true));
    reject(()->api(extra,"second",scope,()->false).fetch("","",null));
    RoomClient c=api(extra,"second",scope,()->true);
    reject(()->c.fetch("../escape","",null));
    reject(()->c.fetch(room,"/tasks/../escape",RoomClient.body("decision","cancel")));
    reject(()->c.fetch("","",null)); // mismatched /healthz must never get a grant
    RoomClient.Page index=c.fetch("","",null);
    assert index.rooms.size()==1 && index.rooms.get(0).title.equals("话题");
    assert c.fetch("","",RoomClient.body("title","话题")).room.id.equals(room);
    RoomClient.Room detail=c.fetch(room,"",null).room;
    assert detail.privateRoom && detail.entries.size()==3;
    assert detail.entries.get(0).text.equals("你好");
    assert detail.entries.get(1).canConfirm() && detail.entries.get(1).permissionLabel().equals("有限");
    assert detail.entries.get(1).summary.equals("[已隐藏敏感内容]");
    assert detail.entries.get(2).text.equals("[已隐藏敏感内容]");
    Map<String,Object> msg=RoomClient.body("text","你好");msg.put("requestId",UUID.randomUUID().toString());
    c.fetch(room,"/messages",msg);
    Map<String,Object> job=RoomClient.body("title","整理草稿");job.put("permission","limited");job.put("requestId",UUID.randomUUID().toString());
    c.fetch(room,"/tasks",job);
    RoomClient.Entry ready=c.fetch(room,"/tasks/"+task,RoomClient.body("decision","confirm")).room.entries.get(1);
    assert ready.state().contains("未应用") && ready.artifact.equals("<p>候选</p>");
    c.fetch(room,"/tasks/"+task,RoomClient.body("decision","cancel"));
    for(int i=0;i<3;i++) {
      RoomClient.Room group=c.fetch(room,"",null).room;
      assert !group.privateRoom && group.entries.size()==2;
    }
    for(int i=0;i<3;i++)reject(()->c.fetch(room,"",null));
    try{c.fetch(room,"",null);throw new AssertionError();}catch(RoomClient.Rejected e){assert e.code==302;}
    try{c.fetch(room,"",null);throw new AssertionError();}catch(RoomClient.Rejected e){assert e.code==403 && !e.hint().contains("fixture-only");}
    for(String host:new String[]{"localhost","127.0.0.1","8.8.8.8","172.32.1.1","10.999.0.1","10.001.0.2","10.0.0.1/"}) assert !RoomClient.privateHost(host);
    assert RoomClient.privateHost("10.1.2.3") && RoomClient.privateHost("172.31.0.1");
    Map<String,Object> invite=RoomClient.body("host","192.168.0.8");invite.put("friend",false);
    reject(()->c.invite(room,invite)); // expired code
    reject(()->c.invite(room,invite)); // wrong host
    RoomClient.Invitation issued=c.invite(room,invite);
    assert RoomClient.validCode(issued.code) && !RoomClient.validCode(issued.code+"1");
    assert !RoomClient.validCode(issued.code.replace(":29400:",":80:"));
    Map<String,Object> join=RoomClient.body("code",issued.code);join.put("friend",true);
    reject(()->c.fetch(room,"/join",join));
    reject(()->c.fetch("","/join",join)); // missing guest marker
    RoomClient.Room guest=c.fetch("","/join",join).room;
    assert guest.joined && !guest.privateRoom && guest.entries.size()==2;
    assert guest.entries.get(0).author.equals("房主") && guest.entries.get(1).author.isEmpty();
    assert guest.entries.get(0).text.equals("[已隐藏敏感内容]");
    RoomClient.Room closed=c.fetch(room,"/revoke",new LinkedHashMap<>()).room;
    assert !closed.joined && !closed.privateRoom && closed.humans==1;
    RoomClient.Entry skill=c.fetch(room,"",null).room.entries.get(1);
    assert skill.skillAction().equals("deploy");
    RoomClient.Entry installed=c.fetch(room,"/tasks/"+task,RoomClient.body("decision","deploy")).room.entries.get(1);
    assert installed.skillAction().equals("rollback") && installed.state().contains("未启用");
    RoomClient.Entry removed=c.fetch(room,"/tasks/"+task,RoomClient.body("decision","rollback")).room.entries.get(1);
    assert removed.skillAction().isEmpty() && removed.state().contains("已撤销");
    RoomClient.Page list=c.fetch("","",null);
    assert list.rooms.get(0).joined && list.friends.size()==1;
    RoomClient.Friend peer=list.friends.get(0);
    assert peer.shortId().length()==12;
    invite.put("friend",true);invite.put("friendId",peer.id);
    assert RoomClient.validCode(c.invite(room,invite).code);
    assert c.fetch("","/forget",RoomClient.body("peer",peer.id)).friends.isEmpty();
    assert c.fetch(room,"/leave",new LinkedHashMap<>()).rooms.isEmpty();
  }
}
`;

async function compileClient(t, extra='') {
  const temp=fileURLToPath(new URL('../.tmp/b3a6-chatui/',import.meta.url));
  await mkdir(temp,{recursive:true});
  const cwd=await mkdtemp(join(temp,'test-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const client=src.slice(src.indexOf('final class RoomClient {'));
  const probe='package com.whaleonebot.ui;\nimport java.io.*;import java.net.*;import java.nio.file.*;import java.nio.charset.*;import java.util.*;import java.util.regex.*;\n'+client+harness;
  await writeFile(join(cwd,'Probe.java'),probe+extra);
  await run('javac',['--release','8','-encoding','UTF-8','-d','.',fileURLToPath(new URL('BotConfigJson.java',ui)),'Probe.java'],{cwd});
  return cwd;
}

test('JVM + loopback: exact core, public preflight, owner-only requests, redaction and stale response fences', async t => {
  const cwd=await compileClient(t);
  const room=randomUUID(),task=randomUUID(),scopeId=randomUUID();
  const expected=[['GET',''],['POST',''],['GET','/'+room],['POST',`/${room}/messages`],['POST',`/${room}/tasks`],
    ['POST',`/${room}/tasks/${task}`],['POST',`/${room}/tasks/${task}`],...Array(8).fill(['GET','/'+room]),
    ...Array(3).fill(['POST',`/${room}/invite`]),['POST','/join'],['POST','/join'],['POST',`/${room}/revoke`],
    ['GET','/'+room],['POST',`/${room}/tasks/${task}`],['POST',`/${room}/tasks/${task}`],
    ['GET',''],['POST',`/${room}/invite`],['POST','/forget'],['GET',''],['POST',`/${room}/leave`],['GET','']];
  const inviteCode=host=>`WROOM1.${host}:29400:${'a'.repeat(32)}:${'b'.repeat(64)}`;
  let preflight=0, signed=0, problem;
  const server=createServer(async(req,res)=>{
    const reply=(status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
    try {
      const key=req.headers['x-whale-room-owner'],token=req.headers['x-console-token'];
      if(req.url==='/healthz') {
        assert.ok(!key && !token);
        return reply(200,{ok:true,roomScopeId:++preflight===1?randomUUID():scopeId});
      }
      assert.ok(key==='1'.padStart(64,'0') && token==='fixture-only');
      const n=signed++;
      assert.equal(preflight,n+2);
      assert.deepEqual([req.method,req.url],[expected[n][0],'/api/rooms'+expected[n][1]]);
      if(req.method==='POST') {
        let bytes='';req.setEncoding('utf8');for await(const chunk of req) bytes+=chunk;
        const body=JSON.parse(bytes);
        assert.equal(body.scopeId,scopeId);
        if(n===1) assert.equal(body.title,'话题');
        if(n===3||n===4) assert.match(body.requestId,/^[a-f\d-]{36}$/);
        if(n===3) assert.equal(body.text,'你好');
        if(n===4) assert.equal(body.permission,'limited');
        if(n===5||n===6) assert.equal(body.decision,n===5?'confirm':'cancel');
        if(n>=15&&n<=17) {
          assert.equal(body.host,'192.168.0.8');assert.equal(body.friend,false);
          return reply(200,{ok:true,botId:'second',scopeId,code:inviteCode(n===16?'192.168.0.7':body.host),expiresAt:Date.now()+(n===15?-1:600000)});
        }
        if(n===18||n===19){assert.ok(body.code===inviteCode('192.168.0.8'));assert.equal(body.friend,true);}
        if(n===20)assert.deepEqual(Object.keys(body),['scopeId']);
        if(n===22||n===23)assert.equal(body.decision,n===22?'deploy':'rollback');
        if(n===25){
          assert.equal(body.friend,true);assert.ok(body.friendId==='c'.repeat(64));
          return reply(200,{ok:true,botId:'second',scopeId,code:inviteCode(body.host),expiresAt:Date.now()+600000});
        }
        if(n===26){assert.ok(body.peer==='c'.repeat(64));return reply(200,{ok:true,botId:'second',scopeId,friends:[]});}
        if(n===28)return reply(200,{ok:true,botId:'second',scopeId,left:true});
      }
      if(n===13){res.setHeader('Location','/redirected');return reply(302,{});}
      if(n===14)return reply(403,{error:token});
      const brief={id:n===12?randomUUID():room,title:'话题',humanCount:n===7?2:1,everMulti:n===8};
      if(n>=24)return reply(200,{ok:true,botId:'second',scopeId,rooms:n===29?[]:[{...brief,joined:true}],friends:n===24?[{peer:'c'.repeat(64),added:1}]:[]});
      if(n===9)delete brief.everMulti;
      const detail={...brief,messages:[{role:'user',text:'你好',at:1},{role:'assistant',text:'stub-only',at:3}],
        tasks:[{id:task,title:'整理草稿',status:n===5?'ready':'pending',permission:'limited',summary:token,artifact:'<p>候选</p>',at:2}]};
      if(n===19){detail.joined=true;detail.messages[0].author='房主';detail.messages[0].text=inviteCode('192.168.0.8');}
      if(n===20){detail.joined=false;detail.everMulti=true;}
      if(n>=21){detail.tasks[0].status=['ready','deployed','rolled_back'][n-21];detail.tasks[0].summary='SKILL.md 草稿 · 测试';}
      reply(200,{ok:true,botId:n===10?'other':'second',scopeId:n===11?randomUUID():scopeId,...(n===0?{rooms:[brief]}:{room:detail})});
    } catch(e) {problem=e;reply(500,{});}
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>server.close(ok)));
  try {await run('java',['-ea','-cp','.', 'com.whaleonebot.ui.Probe',String(server.address().port),scopeId,room,task],{cwd,timeout:30000});}
  catch(e){throw problem||e;}
  if(problem)throw problem;
  assert.equal(signed,expected.length);
  assert.equal(preflight,signed+1);
});

test('JVM: one confirmed owner turn uses two isolated local grants; stale or sensitive text never crosses',async t=>{
  assert.match(src,/if \(room\.turnSeq > 0\) \{\s*labels\.add\("点名另一台机器人接话"\); commands\.add\(\(\) -> chooseSpeaker\(room\)\);\s*\}/);
  assert.match(src,/private void chooseSpeaker[\s\S]*?room\.turnSeq <= 0[\s\S]*?PromptSheet\.choose[\s\S]*?PromptSheet\.confirm[\s\S]*?"确认接话一次"/);
  assert.match(src,/boolean keep = same && \(speaker != null/);
  assert.match(src,/other\.stillBound\(activity\.getFilesDir\(\), speaker\)/);
  const cwd=await compileClient(t,String.raw`
class TurnProbe {
  public static void main(String[] args)throws Exception {
    Probe.port=Integer.parseInt(args[0]);Probe.scope=args[1];String room=args[2];
    File files=new File(".").getCanonicalFile();
    RoomClient owner=Probe.api(RoomClient.target(files,BotRegistry.second),"second",Probe.scope,()->true);
    Object grant=BotConfigJson.parse(String.format("{\"scopeId\":\"%s\",\"botId\":\"first\",\"ownerKey\":\"%064x\",\"port\":%s}",args[4],2,args[3]));
    Object cfg=BotConfigJson.parse("{\"server\":{\"token\":\"speaker-only\"}}");
    boolean[] active={true};
    RoomClient speaker=new RoomClient(RoomClient.target(files,BotRegistry.first),"",()->active[0],grant,cfg);
    assert RoomClient.suspicious("验证码：123456") && RoomClient.suspicious(String.format("%064x",3));
    for(int i=0;i<6;i++) {
      RoomClient.Room no=owner.fetch(room,"",null).room;
      assert no.turnSeq==0;
      Probe.reject(()->owner.turn(no,speaker));
    }
    RoomClient.Room current=owner.fetch(room,"",null).room;
    assert current.turnSeq==42 && current.turnText.equals("末条回复");
    Probe.reject(()->owner.turn(current,owner));
    active[0]=false;Probe.reject(()->owner.turn(current,speaker));active[0]=true;
    Probe.reject(()->owner.turn(current,speaker)); // replaced text
    Probe.reject(()->owner.turn(current,speaker)); // target identity changed
    Probe.reject(()->owner.turn(current,speaker)); // sensitive response
    try {owner.turn(current,speaker);throw new AssertionError();}catch(RoomClient.Rejected e){assert e.code==409;}
    RoomClient.Room completed=owner.turn(current,speaker).room;
    assert completed.turnSeq==43 && completed.turnText.equals("一次接话");
    assert completed.entries.get(0).author.equals("机器人 first");
  }
}`);
  const room=randomUUID(),ticket=randomUUID(),ownerScope=randomUUID(),speakerScope=randomUUID();
  let problem,views=0,turns=0,speaks=0,finishes=0;
  async function listen(speaker){
    const scopeId=speaker?speakerScope:ownerScope, botId=speaker?'first':'second';
    const server=createServer(async(req,res)=>{
      const send=(obj,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,botId,scopeId,...obj}));};
      try {
        const key=req.headers['x-whale-room-owner'],auth=req.headers['x-console-token'];
        if(req.url==='/healthz'){assert.ok(!key&&!auth);return send({roomScopeId:scopeId});}
        assert.ok(key===(speaker?'2':'1').padStart(64,'0'));
        assert.ok(auth===(speaker?'speaker-only':'fixture-only'));
        const row={id:room,title:'话题',joined:false,everMulti:true,humanCount:2,turnSeq:42,tasks:[],
          messages:[{seq:41,role:'user',text:'不可转发的前文',at:1},{seq:42,role:'assistant',text:'末条回复',at:2}]};
        const path=`/api/rooms/${room}`;
        if(req.method==='GET') {
          assert.ok(!speaker && req.url===path);
          const n=views++;
          if(n===0)row.joined=true;
          if(n===1)row.turnSeq=0;
          if(n===2)row.messages[1].role='user';
          if(n===3)row.messages[1].seq=43;
          if(n===4)row.messages[1].text='密码：测试';
          if(n===5)row.messages[1].text='stub-only';
          return send({room:row});
        }
        assert.equal(req.method,'POST');
        let raw='';req.setEncoding('utf8');for await(const chunk of req)raw+=chunk;
        const payload=JSON.parse(raw);
        if(speaker){
          assert.equal(req.url,'/api/rooms/speak');
          assert.deepEqual(payload,{scopeId,text:'末条回复'});
          ++speaks;
          if(speaks===1)return send({botId:'wrong',text:'wrong'});
          return send({text:speaks===2?'speaker-only':'一次接话'});
        }
        if(req.url===path+'/turn'){
          assert.deepEqual(payload,{botId:'first',seq:42,scopeId});
          return send({ticket,text:++turns===1?'内容已被替换':'末条回复'});
        }
        assert.equal(req.url,path+'/turns');
        assert.deepEqual(payload,{ticket,text:'一次接话',scopeId});
        if(++finishes===1)return send({ok:false},409);
        row.turnSeq=43;row.messages=[{seq:43,role:'assistant',author:'机器人 first',text:'一次接话',at:3}];
        return send({room:row});
      } catch(e){problem=e;send({ok:false},500);}
    });
    await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
    t.after(()=>new Promise(ok=>server.close(ok)));
    return String(server.address().port);
  }
  const ownerPort=await listen(false),speakerPort=await listen(true);
  try{await run('java',['-ea','-cp','.','com.whaleonebot.ui.TurnProbe',ownerPort,ownerScope,room,speakerPort,speakerScope],{cwd,timeout:30000});}
  catch(e){throw problem||e;}
  if(problem)throw problem;
  assert.deepEqual({views,turns,speaks,finishes},{views:7,turns:5,speaks:4,finishes:2});
});

test('JVM RoomClient to two actual cores: owner grants, one turn, task deployment and rollback',async t=>{
  const classes=await compileClient(t,String.raw`
class TwoCores {
  static RoomClient.Entry task(RoomClient.Room room) {
    for(RoomClient.Entry e:room.entries)if(e.task)return e;
    throw new AssertionError("task not found");
  }
  static Map<String,Object> message(String text){
    Map<String,Object> m=RoomClient.body("text",text);
    m.put("requestId",UUID.randomUUID().toString());return m;
  }
  public static void main(String[] args)throws Exception {
    File files=new File(".").getCanonicalFile();
    RoomClient a=RoomClient.open(RoomClient.target(files,BotRegistry.first),"",()->true);
    RoomClient b=RoomClient.open(RoomClient.target(files,BotRegistry.second),"",()->true);
    assert a.fetch("","",null).rooms.isEmpty() && b.fetch("","",null).rooms.isEmpty();
    RoomClient.Room room=a.fetch("","",RoomClient.body("title","话题甲")).room;
    assert room.privateRoom && !room.joined && room.humans==1;
    Map<String,Object> msg=message("仅首台可见的前文");
    RoomClient.Room first=a.fetch(room.id,"/messages",msg).room;
    assert first.turnSeq>0 && first.turnText.equals("第一台的回答");
    assert a.fetch(room.id,"/messages",msg).room.entries.size()==2;
    RoomClient.Room second=a.turn(first,b).room;
    assert second.turnSeq>first.turnSeq && second.entries.size()==3;
    assert second.entries.get(2).author.equals("机器人 second") && second.turnText.equals("第二台的回答");
    try {a.turn(first,b);throw new AssertionError("replayed turn");}catch(RoomClient.Rejected e){assert e.code==409;}
    assert b.fetch("","",null).rooms.isEmpty();
    RoomClient.Room pending=a.fetch(room.id,"/messages",message("帮我写一个整理会议纪要的技能")).room;
    assert pending.turnSeq==0 && task(pending).kind.equals("pending");
    String route="/tasks/"+task(pending).id;
    RoomClient.Entry ready=task(a.fetch(room.id,route,RoomClient.body("decision","confirm")).room);
    assert ready.skillAction().equals("deploy") && ready.artifact.equals("按日期整理会议纪要。");
    RoomClient.Entry installed=task(a.fetch(room.id,route,RoomClient.body("decision","deploy")).room);
    assert installed.skillAction().equals("rollback");
    assert task(a.fetch(room.id,route,RoomClient.body("decision","rollback")).room).kind.equals("rolled_back");
    assert b.fetch("","",null).rooms.isEmpty();
  }
}`);
  const root=await mkdtemp(join(tmpdir(),'whale-jvm-two-cores-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const requests=[];
  const model=createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/chat/completions')return res.writeHead(404).end();
    let raw='';req.setEncoding('utf8');for await(const chunk of req)raw+=chunk;
    const answer=['第一台的回答','第二台的回答','按日期整理会议纪要。'][requests.length];
    requests.push(JSON.parse(raw));
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({choices:[{message:{role:'assistant',content:answer}}]}));
  });
  await new Promise((ok,fail)=>model.once('error',fail).listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>model.close(ok)));
  const port=model.address().port;
  await runCore(root,port,{botId:'first'},async ({request})=>{
    await runCore(root,port,{botId:'second',extra:true},async()=>{
      await run('java',['-ea','-cp',classes,'com.whaleonebot.ui.TwoCores'],{cwd:root,timeout:15000});
      const list=await request('/api/rooms');assert.equal(list.rooms.length,1);
      const {room}=await request('/api/rooms/'+list.rooms[0].id);
      assert.equal(room.tasks[0].status,'rolled_back');
      assert.equal((await request('/api/skills')).skills.some(s=>s.id==='room-'+room.tasks[0].id),false);
    });
  });
  assert.equal(requests.length,3);
  assert.deepEqual(requests.map(r=>r.messages.at(-1).content),['仅首台可见的前文','第一台的回答','帮我写一个整理会议纪要的技能']);
  for(const r of requests.slice(1)){
    assert.equal(r.tools,undefined);assert.equal(r.messages.length,2);
    assert.doesNotMatch(JSON.stringify(r),/仅首台可见的前文|room-test-console-only|ownerKey/);
  }
});
