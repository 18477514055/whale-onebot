// 独立的 B 站行为 worker。
//
// 为什么是一个独立进程而不是塞进主 agent：主 agent 跑的是 QQ 那一套（platform=qq），
// 它的动作通道指向 QQ 协议端；拿它去发 B 站动作只会打到 QQ 上。B 站行为需要的是
// **B 站协议端**（`/opt/whale/bili-protocol` 起的那条），端点与令牌只有 App 知道，
// 所以 App 在「已验证」那一刻把它们写进 <dataDir>/bili-protocol.json，这里读。
//
// 用法：node worker.mjs [dataDir]        （默认 /agent/data）
// 退出：SIGTERM / SIGINT。配置关闭时停止宿主，保留进程监听后续启用。
import fs from 'node:fs';
import path from 'node:path';
import { acquireInstanceLock } from '../../core/instance-lock.js';
import {
  ACTIONS_FILE,
  LIBRARY_DIR,
  PROTOCOL_FILE,
  createActionSink,
  createFetchCaller,
  readBehaviorConfig,
  readProtocolEndpoint,
  startBiliBehavior,
} from './scheduler.mjs';
export { PENDING_COMMAND_FILE } from './scheduler.mjs';

const dataDir = path.resolve(process.argv[2] || '/agent/data');
// 与 QQ 主服务共用 dataDir，故只锁自己的子目录。锁在进程退出时释放，绝不按遗留 PID 杀进程。
try {
  acquireInstanceLock(path.join(dataDir, LIBRARY_DIR));
} catch (error) {
  if (error?.code !== 'E_INSTANCE_LOCKED') throw error;
  console.warn('[bili-worker] 该资料库已有行为进程，跳过重复启动');
  process.exit(75);
}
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
  return endpoint ? JSON.stringify(endpoint) : '';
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
  if (!config || config.enabled !== true || config.behaviorOwner === 'managed' || endpoint.behaviorOwner === 'managed'
      || (config.selfId && String(config.selfId) !== endpoint.selfId)
      || (endpoint.bindingId && endpoint.bindingId !== config.bindingId)
      || (endpoint.botId && config.botId && endpoint.botId !== config.botId)) {
    if (host) stopHost('配置里已关闭');
    return;
  }
  const key = keyOf(endpoint);
  if (host && key === currentKey) return;   // 端点没变：交给 scheduler 自己的配置热更新
  if (host) stopHost('协议端端点变了（换了端口或重新登录）');
  try {
    const call = createFetchCaller({ httpUrl: endpoint.httpUrl, token: endpoint.token });
    host = startBiliBehavior({
      dataDir,
      platform: 'bilibili',
      selfUid: endpoint.selfId || '',
      config,
      call,
      endpoint,
      log,
      managed: true,
    });
    if (host) {
      currentKey = key;
      record('worker', '已加载端点，等待首个动作回执');
      log.log('已加载协议端点，等待首个动作回执');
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
