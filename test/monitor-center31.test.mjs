import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createMinuteObservations} from '../android/container-watchdog.mjs';

test('passive threshold events: no unobserved measurements, hysteresis, one event per crossing, no commands',()=>{
  const observe=createMinuteObservations();
  const base={now:200000,intervalMs:60000,loginSegmentId:'s',ticket:{count:0}};
  assert.deepEqual(observe(base),[]);
  const issue={...base,intervalMs:120001,ticket:{count:1,firstErrAt:140000},lastInboundAt:120000,resource:{availableBytes:100,fdSoftLimit:100,loopP95Ms:1000,pendingBatches:12},fdCount:80};
  const rows=observe(issue);
  assert.deepEqual(rows.map(x=>x.code),['SESSION_SAMPLE_GAP','TICKET_TRAFFIC_PENDING','STORAGE_LOW','FD_PRESSURE','LOOP_DELAY_HIGH','WRITER_BACKLOG']);
  for(const row of rows)assert.ok(row.kind==='observation'&&row.source==='local.check'&&!row.action&&!row.decision);
  assert.deepEqual(observe(issue),[]);
  assert.deepEqual(observe({...issue,fdCount:75}),[]);
  assert.deepEqual(observe({...base,fdCount:50,resource:{availableBytes:500*1048576,fdSoftLimit:100,loopP95Ms:120,pendingBatches:0}}),[]);
  assert.equal(observe(issue).length,6);
  assert.equal(observe({...issue,loginSegmentId:'new',lastInboundAt:170000}).length,5);
  assert.deepEqual(observe({...issue,loginSegmentId:''}),[]);
});

test('Android archive: terminal path, strict quick reference, observation gaps, platform transitions and RPC',t=>{
  const root=mkdtempSync(join(tmpdir(),'monitor31-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const src='android/app/src/com/whaleonebot';
  const line=(tsWall,code,source,snapshot={},other={})=>JSON.stringify({tsWall,code,source,snapshot,src:'container',bootId:'a',loginSegmentId:'s',evidence:'observed',...other});
  const prev={previousSegmentId:'s',previousIncidentId:'end',previousEndedAt:12000};
  const next={bootId:'b',operationId:'click',loginSegmentId:''};
  const events=[line(100,'LOGIN_OK','native.login'),line(102,'QUICK_LOGIN_OBSERVATION','local.lifecycle',{point:'T0'},{evidence:'unknown'}),
    line(150,'MSF_SSO_ERR','native.msf',{},{sourceCode:'-10004'}),line(200,'MSF_SSO_ERR','native.msf',{},{sourceCode:'-10003'}),
    line(300,'OUTBOUND_RESULT','local.protocol',{stage:'acceptedWithoutReceipt'}),
    line(12001,'SSO_TICKET_STORM_OFFLINE','local.ticket_rule',{count:6,inboundSilentMs:6200,silenceNeedMs:6000},{incidentId:'end',rule:{actual:7100,threshold:7000}}),
    line(12002,'QUICK_LOGIN_OBSERVATION','native.login_list',{point:'T3',quickFlag:'enabled'},{incidentId:'end'}),
    line(12003,'MSF_SSO_ERR','native.msf',{},{sourceCode:'-10003'}),
    line(12004,'TOKEN_EXPIRED','local.ticket_rule',{},{incidentId:'end',observedAt:12000}),
    line(13000,'QUICK_LOGIN_OBSERVATION','native.login_list',{...prev,point:'T4',quickFlag:'enabled'},next),
    line(13199,'QUICK_LOGIN_FAILED','native.quick_login',{...prev,quickStage:'rejected',nativeElapsedMs:195},{...next,sourceCode:'140022015'}),
    line(13200,'QUICK_LOGIN_FAILED','native.quick_login',{...prev,previousIncidentId:'bad'},{...next,sourceCode:'404'}),
    line(13300,'QUICK_LOGIN_FAILED','native.quick_login',{...prev,previousEndedAt:11999},next),
    line(13400,'QUICK_LOGIN_FAILED','native.quick_login',{...prev},{...next,deviceId:'other'}),
    line(13500,'QUICK_LOGIN_FAILED','native.quick_login',{...prev},{...next,operationId:''}),
    line(14000,'LOGIN_OK','native.login',{},{bootId:'c',loginSegmentId:'s2'}),
    line(14449,'MSF_SSO_ERR','native.msf',{lastInboundAt:14400,lastOutboundOkAt:14300},{bootId:'c',loginSegmentId:'s2',sourceCode:'-10003'}),
    line(14460,'MSF_SSO_ERR','native.msf',{lastInboundAt:14461,lastOutboundOkAt:13999},{bootId:'c',loginSegmentId:'s2',sourceCode:'-10003'}),
    line(14490,'MSF_SSO_ERR','native.msf',{lastInboundAt:14480,closing:true},{bootId:'c',loginSegmentId:'s2',sourceCode:'-10003'}),
    line(14500,'MSF_SSO_ERR','native.msf',{lastInboundAt:14499,lastOutboundOkAt:14492},{bootId:'c',loginSegmentId:'s2',sourceCode:'-10003'}),
    line(15000,'KICKED_OFFLINE','native.lifecycle',{},{bootId:'c',loginSegmentId:'s2',observedAt:14500}),
    line(15100,'WRITER_BACKLOG','local.check'),line(15200,'STORAGE_LOW','local.check')];
  writeFileSync(join(root,'events'),events.join('\n'));
  writeFileSync(join(root,'Check.java'),`package com.whaleonebot;
    import static com.whaleonebot.ui.HealthArchiveEngine.*;import java.nio.file.*;
    public class Check {
      static void check(Report r){assert r.segments.size()==2;assert r.summary.totalOffline==2;
        OnlineSegment n=r.segments.get(0),s=r.segments.get(1);assert n.endSource.equals("native.lifecycle") && n.quickAt==0;
        assert n.lastInboundAt==14400 && n.lastOutboundOkAt==14300 && n.terminalWindowErrors==2 && n.firstTicketErrorAt==14449;
        assert s.endSource.equals("local.ticket_rule") && s.errors03==1 && s.errors04==1 && s.terminalWindowErrors==1;
        assert s.points[0].equals("unread") && s.points[3].equals("enabled") && s.points[4].equals("enabled") && s.points[5].isEmpty();
        assert s.quickCode.equals("140022015") && s.quickAt==13199 && s.nativeMs==195;
        assert s.consecutive==6 && s.heldMs==7100 && s.holdLimit==7000 && s.silentMs==6200 && s.silenceLimit==6000;
        assert s.missingReceipts==1;
      }
      public static void main(String[] args)throws Exception {
        Report r=parseRecords(Files.readAllLines(Paths.get(args[0])),null,0,20000);check(r);check(fromCompactJson(toCompactJson(r,100,100,100)));
        PlatformObservations p=new PlatformObservations();
        assert p.observe("b1",true,"expired").equals("BILI_CONNECTION_CHANGED");assert p.observe("b1",true,"expired").isEmpty();
        assert p.observe("b2",true,"verified").isEmpty();assert p.observe("b1",true,"verified").equals("BILI_VERIFIED_AGAIN");
        assert p.observe("d",false,"expired").equals("DOUYIN_SESSION_EXPIRED"); assert p.observe("d",false,"removed").isEmpty();
        assert p.observe("d",false,"verified").isEmpty();assert p.observe("b2",true,"session_unconfirmed").equals("BILI_CONNECTION_CHANGED");
        assert !metaOf("STORAGE_LOW","","container").isOfflineEvent;
      }
    }`);
  execFileSync('javac',['--release','8','-Xlint:-options','-encoding','UTF-8','-d',root,join(src,'PlatformObservations.java'),join(src,'ui/BotConfigJson.java'),join(src,'ui/HealthArchiveEngine.java'),join(root,'Check.java')],{stdio:'inherit'});
  execFileSync('java',['-ea','-cp',root,'com.whaleonebot.Check',join(root,'events')],{stdio:'inherit'});
});

test('review codes are explicit in the redacted export and archive',()=>{
  const src=readFileSync('android/container-watchdog.mjs','utf8');
  const engine=readFileSync('android/app/src/com/whaleonebot/ui/HealthArchiveEngine.java','utf8');
  const redact=readFileSync('android/app/src/com/whaleonebot/EvidenceRedactor.java','utf8');
  const codes=Array.from(src.matchAll(/observe\('([A-Z_]+)'/g),m=>m[1]);assert.equal(codes.length,6);
  for(const code of codes){assert.ok(engine.includes('case "'+code+'"'));assert.ok(redact.includes(code));}
});
