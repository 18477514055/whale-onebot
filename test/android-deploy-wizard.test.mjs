import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { migrateConfigToCoreNamespace } from '../input/agent-app/src/core/config-migration.js';

const ui = 'android/app/src/com/whaleonebot/ui/';
test('向导写入经真实 v2 迁移后仍启用，保留旧白名单、预算、记忆与未改字段', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const runner = join(dir, 'WizardTest.java');
  writeFileSync(runner, `package com.whaleonebot.ui;
import java.util.Arrays;
class WizardTest {
  public static void main(String[] args) throws Exception {
    for(String invalid : new String[]{null,"", "[]", "null", "{"}) {
      try { WizardConfig.read(invalid); throw new AssertionError(); } catch(RuntimeException expected) {}
    }
    for(String invalid : new String[]{"https://", "ftp://example.org", "https://abc@example.org", "http://localhost:70000"})
      if(WizardConfig.validEndpoint(invalid)) throw new AssertionError();
    if(!WizardConfig.validEndpoint("http://localhost:8080/v1")) throw new AssertionError();
    Object doc = WizardConfig.read(new java.io.BufferedReader(new java.io.InputStreamReader(System.in)).readLine());
    for(int i=0;i<2;i++) WizardConfig.enableGroups(doc,Arrays.asList("10001", "10002"),20);
    if(!WizardConfig.allowed(doc,"10002") || WizardConfig.allowed(doc,"10003")) throw new AssertionError();
    System.out.println(BotConfigJson.write(doc));
    System.out.println(WizardConfig.testPath("10002"));
  }
}`);
  execFileSync('javac', ['-encoding','UTF-8','-d',dir,ui+'WizardConfig.java',ui+'BotConfigJson.java',runner]);
  const input = JSON.stringify({allow:{groups:[10001]},api:{budget:{dailyYuan:3}},memory:{enabled:true},core:{schemaVersion:2,runtime:{paused:true,mode:'observe',autoStart:false}},onebot:{enabled:false}});
  const lines = execFileSync('java',['-cp',dir,'com.whaleonebot.ui.WizardTest'],{input,encoding:'utf8'}).trim().split(/\r?\n/);
  const path = lines.pop();
  const json = lines.join('\n');
  const {config} = migrateConfigToCoreNamespace(JSON.parse(json));
  assert.deepEqual(config.allow.groups,[10001,'10002']);
  assert.equal(config.onebot.enabled,true);
  assert.deepEqual(config.runtime,{paused:false,mode:'active',autoStart:false});
  assert.equal(config.memory.enabled,true);
  assert.equal(config.api.budget.dailyYuan,3);
  assert.equal(config.groupDefaults.replySliderPos,20);
  const source = readFileSync('input/agent-app/src/console/routes/chats.js','utf8');
  const route = source.match(/router.add\('POST', (\/\^.*?test-send\$\/),/)[1];
  assert.deepEqual(new RegExp(route.slice(1,-1)).exec(path)?.slice(1),['group','10002']);
});

test('向导返回保留栈实例，保存与发信不降级到默认机器人', () => {
  const wizard = readFileSync(ui+'DeployWizardScreen.java','utf8');
  const shell = readFileSync(ui+'AppShell.java','utf8');
  assert.match(shell,/if \(kind == P_DEPLOY_WIZARD\) screenCache.put\(e, s\)/);
  assert.match(wizard,/CoreInstaller.openBundled\(activity\)/);
  assert.match(wizard,/main.saveWizardConfig\(id, peerId, json\)/);
  assert.doesNotMatch(wizard,/if \(b == null\) b = BotRegistry.primary|\/api\/chats\/wake|DashApi.port\(activity\)/);
  assert.match(wizard,/isExtraBotAgentRunning\(id\)/);
});
