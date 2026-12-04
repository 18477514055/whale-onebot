// 独立的 B 站行为 worker。
//
// 为什么是一个独立进程而不是塞进主 agent：主 agent 跑的是 QQ 那一套（platform=qq），
// 它的动作通道指向 QQ 协议端；拿它去发 B 站动作只会打到 QQ 上。B 站行为需要的是
// **B 站协议端**（`/opt/whale/bili-protocol` 起的那条），端点与令牌只有 App 知道，
// 所以 App 在「已验证」那一刻把它们写进 <dataDir>/bili-protocol.json，这里读。
//
// 用法：node worker.mjs [dataDir]        （默认 /agent/data）
// 退出：SIGTERM / SIGINT，或配置被显式关掉（enabled=false）。
import fs from 'node:fs';
import path from 'node:path';
import {
  ACTIONS_FILE,
  PROTOCOL_FILE,
  createActionSink,
  createFetchCaller,
  readBehaviorConfig,
  readProtocolEndpoint,
  startBiliBehavior,
} from './scheduler.mjs';
import { createCommentGenerator, createDmReply, createSummarizer } from './comment-generator.mjs';
import { createKnowledgeHub } from './knowledge-hub.mjs';

// App 下「通过/不通过」命令用的文件（App 追加，worker 消费后只保留未处理的）。
export const PENDING_COMMAND_FILE = 'bili-pending-cmd.jsonl';

const dataDir = path.resolve(process.argv[2] || '/agent/data');
const PID_FILE = path.join(dataDir, '.bili-worker.pid');
// 单实例防重复：启动前清理同一 dataDir 下遗留的旧 worker 孤儿进程，避免并发抢占数据目录
try {
  fs.mkdirSync(dataDir, { recursive: true });
  if (fs.existsSync(PID_FILE)) {
    const oldPid = Number(String(fs.readFileSync(PID_FILE, 'utf8')).trim());
    if (Number.isSafeInteger(oldPid) && oldPid > 1 && oldPid !== process.pid) {
      try { process.kill(oldPid, 'SIGTERM'); } catch {}
    }
  }
  fs.writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });
} catch {}
function releasePidFile() {
  try {
    if (fs.existsSync(PID_FILE) && String(fs.readFileSync(PID_FILE, 'utf8')).trim() === String(process.pid)) {
      fs.unlinkSync(PID_FILE);
    }
  } catch {}
}
process.on('exit', releasePidFile);
const log = {
  log: (...args) => console.log('[bili-worker]', ...args),
  warn: (...args) => console.warn('[bili-worker]', ...args),
};
const sink = createActionSink(path.join(dataDir, ACTIONS_FILE));
const record = (kind, detail) => sink({ at: Date.now(), kind, action: kind, detail });

let host = null;
let currentKey = '';
let stopping = false;

function keyOf(endpoint) {
  return endpoint ? endpoint.httpUrl + '|' + endpoint.token : '';
}

function stopHost(reason) {
  if (!host) return;
  try { host.stop(); } catch { /* 已经停过 */ }
  host = null;
  currentKey = '';
  if (reason) log.log('已停止：' + reason);
}

function tick() {
  if (stopping) return;
  const endpoint = readProtocolEndpoint(dataDir);
  if (!endpoint) {
    // 协议端没起 / 用户没点连接：这不是错误，安静等下一轮即可（绝不刷屏）。
    if (host) stopHost('协议端端点不见了');
    return;
  }
  const config = readBehaviorConfig(dataDir);
  if (!config || config.enabled !== true) {
    if (host) stopHost('配置里已关闭');
    return;
  }
  const key = keyOf(endpoint);
  if (host && key === currentKey) return;   // 端点没变：交给 scheduler 自己的配置热更新
  if (host) stopHost('协议端端点变了（换了端口或重新登录）');
  try {
    const call = createFetchCaller({ httpUrl: endpoint.httpUrl, token: endpoint.token });
    // 三个库（B 站资料库 / QQ 知识库 / QQ 记忆库）的统一只读入口：底层一体、来源分开。
    const hub = createKnowledgeHub({ dataDir, logger: log });
    // 生成器只在配置真的开了写操作时才接：没开写就不该悄悄去调模型花钱。
    const generateComment = config['write.enabled'] === true
      ? createCommentGenerator({
        log,
        hub,
        minChars: Number(config['write.minChars']) || undefined,
        maxChars: Number(config['write.maxChars']) || undefined,
      })
      : null;
    // 私信回复：与评论共用模型通道，提示词更短、更像聊天。
    const generateDmReply = config['dm.enabled'] === false ? null : createDmReply({ log });
    const summarize = config['lib.condenseEnabled'] === true ? createSummarizer({ log }) : null;
    host = startBiliBehavior({
      dataDir,
      platform: 'bilibili',
      selfUid: endpoint.selfId || '',
      config,
      call,
      log,
      generateComment,
      generateDmReply,
      summarize,
    });
    if (host) {
      currentKey = key;
      record('worker', '已连上协议端 ' + endpoint.httpUrl.replace(/^http:\/\//, '') + '（账号 ' + (endpoint.selfId || '?') + '）');
      log.log('行为层已接上协议端 ' + endpoint.httpUrl);
    }
  } catch (error) {
    record('worker_error', '接不上协议端：' + (error?.message ?? String(error)).slice(0, 200));
    log.warn('接不上协议端：' + (error?.message ?? error));
  }
}

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log.log('收到 ' + signal + '，收尾');
  stopHost();
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => shutdown(signal));

// ── App 下的「通过 / 不通过」命令 ────────────────────────────────────────────
// App 只写文件（它没有协议端令牌，也不该绕过运行端去发），这里读完就执行：
// approve 会真的调 bili_send_comment，reject 只改状态。处理完把文件重写成**未处理的那几条**。
const commandFile = path.join(dataDir, PENDING_COMMAND_FILE);
function processCommands() {
  if (!host?.behavior) return 0;
  let rows = [];
  try {
    rows = fs.readFileSync(commandFile, 'utf8').split('\n').filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch { return 0; }
  if (!rows.length) return 0;
  const rest = [];
  let handled = 0;
  for (const row of rows) {
    const id = String(row?.id || '');
    const action = String(row?.action || '');
    if (!id || !['approve', 'reject'].includes(action)) { handled += 1; continue; }   // 坏行直接丢弃
    try {
      if (action === 'approve') {
        // 同步等待：发送结果必须落到流水里，不能丢。
        host.approve(id).then(
          (res) => record('comment', '已发送（rpid ' + String(res?.rpid || '?') + '）'),
          // ★ 失败记 comment_error，不能记成 comment —— 否则看板「发出评论」会把失败也算进去
          //   （2026-11-22 实测：3 条里 2 条是 1404 失败，统计显示"发出评论 3"）。
          (error) => record('comment_error', '发送失败：' + String(error?.message ?? error).slice(0, 120)),
        );
      } else {
        host.reject(id, '人工不通过').then(
          () => record('comment', '已按人工意见丢弃'),
          (error) => record('comment', '丢弃失败：' + String(error?.message ?? error).slice(0, 120)),
        );
      }
      handled += 1;
    } catch (error) {
      record('worker_error', '处理待审命令失败：' + String(error?.message ?? error).slice(0, 160));
      rest.push(row);   // 失败的那条留着，下一轮再试（不静默丢命令）
    }
  }
  try {
    fs.writeFileSync(commandFile, rest.map((r) => JSON.stringify(r)).join('\n') + (rest.length ? '\n' : ''), { mode: 0o600 });
  } catch { /* 写不回去就下一轮再看，最多重复一次执行 */ }
  return handled;
}
const commandTimer = setInterval(() => { try { processCommands(); } catch { /* 命令处理失败不影响巡看 */ } }, 15000);
commandTimer.unref?.();

// 第一次先立刻试一遍，之后就 20 秒看一次端点/配置；文件不存在就什么都不做（不建空目录之外的副作用）。
// 把「模型通道能不能用」在启动时就写一行日志：评论生成复用运行端的 llm.js，
// 它靠 QQ_AGENT_DATA_DIR 找 config.json —— 没传就会去读空目录，表现为"生成了但永远是空的"。
const llmDataDir = process.env.QQ_AGENT_DATA_DIR || '';
const llmConfigOk = Boolean(llmDataDir) && fs.existsSync(path.join(llmDataDir, 'config.json'));
log.log('模型通道：QQ_AGENT_DATA_DIR=' + (llmDataDir || '(未设置)') + ' config.json=' + (llmConfigOk ? 'ok' : 'MISSING'));
log.log('启动，数据目录 ' + dataDir + '，等待 ' + PROTOCOL_FILE);
tick();
const timer = setInterval(tick, 20000);
timer.unref?.();
// 只要还没停就一直挂着（interval 已 unref，需要显式保住事件循环）
const keepAlive = setInterval(() => { if (stopping) process.exit(0); }, 60000);
void fs;
