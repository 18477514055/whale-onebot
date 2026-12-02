// B 站自主行为的运行端宿主。
//
// 归属（D287 / P5）：行为策略属于运行端，不属于协议端。协议端只负责把动作发出去，
// 这里负责「什么时候看、看多少、发不发、发多少、失败怎么退」。
//
// 与 App 的约定（不新增网络通道，双方共用同一个数据目录）：
//   <dataDir>/bili-behavior.json    App 写入的行为配置（键名与 App 侧 BiliSettings 一致）
//   <dataDir>/bili-protocol.json    App 在协议端「已验证」那一刻写入的端点与令牌（只有 App 知道）
//   <dataDir>/bili-actions.jsonl    本模块追加的动作流水（App 看板直接读这个文件）
//   <dataDir>/bili-library/         资料库（videos/comments/replies/digest/pending）
//
// 只有对**协议端**（B 站那条）的那一次动作调用走 HTTP：那是它唯一对外形态
// （`POST / {action,params}` + `Authorization: Bearer`，见 src/transport/server.mjs:15）。
// App 与行为层之间仍然只靠文件。
import fs from 'node:fs';
import path from 'node:path';
import { createBehavior } from './index.mjs';
import { createBiliAdapter } from './adapter.mjs';

export const BEHAVIOR_FILE = 'bili-behavior.json';
export const PROTOCOL_FILE = 'bili-protocol.json';
export const ACTIONS_FILE = 'bili-actions.jsonl';
export const LIBRARY_DIR = 'bili-library';

// engine 用的抽象动作名 → adapter 的方法名。engine 只认左边这一套。
const ACTION_METHODS = {
  bili_recommend: 'recommend',
  bili_search: 'search',
  bili_follow_feed: 'followFeed',
  bili_favorites: 'favorites',
  bili_comments: 'comments',
  bili_comment_send: 'sendComment',
  bili_reply_list: 'replyList',
  bili_video_info: 'videoInfo',
};

/** 读 App 写下的协议端端点；缺文件 / 缺字段 / 地址不像回环 HTTP ⇒ null（宁可不跑，也不发到别处）。 */
export function readProtocolEndpoint(dataDir) {
  if (!dataDir) return null;
  let value;
  try {
    value = JSON.parse(fs.readFileSync(path.join(dataDir, PROTOCOL_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const httpUrl = typeof value.httpUrl === 'string' ? value.httpUrl : '';
  const token = typeof value.token === 'string' ? value.token : '';
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(httpUrl)) return null;
  if (!/^[-_A-Za-z0-9]{16,128}$/.test(token)) return null;
  return { httpUrl, token, selfId: typeof value.selfId === 'string' ? value.selfId : '' };
}

/**
 * 直连协议端的动作调用器。契约见 src/transport/server.mjs：`POST /` + JSON `{action, params}`，
 * 鉴权走 `Authorization: Bearer`，回包是 OneBot 的 `{status, retcode, data}`。
 * 失败一律抛（带 action 与 retcode），让 engine 走它自己的退避/停手路径，不静默返回空。
 */
export function createFetchCaller({ httpUrl, token, timeoutMs = 30000, fetchImpl = globalThis.fetch } = {}) {
  if (typeof httpUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(httpUrl)) throw new Error('bili-behavior: invalid protocol url');
  if (typeof token !== 'string' || !token) throw new Error('bili-behavior: invalid protocol token');
  if (typeof fetchImpl !== 'function') throw new Error('bili-behavior: fetch unavailable');
  return async function caller(action, params = {}, overrideTimeout) {
    const budget = Number(overrideTimeout) > 0 ? Number(overrideTimeout) : timeoutMs;
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(budget) : undefined;
    const res = await fetchImpl(httpUrl + '/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ action, params }),
      signal,
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* 非 JSON 一律按失败处理 */ }
    if (!res.ok || !body || body.status === 'failed') {
      const error = new Error('bili-behavior: ' + action + ' failed (' + (body?.retcode ?? res.status) + ')');
      error.action = action;
      error.retcode = body?.retcode ?? res.status;
      error.outcome = res.ok ? 'failed' : 'unknown';
      throw error;
    }
    return body.data === undefined ? body : body.data;
  };
}

/** 读 App 写下来的行为配置；文件不存在、不是对象、enabled 不为真 ⇒ 不启动。 */
export function readBehaviorConfig(dataDir) {
  if (!dataDir) return null;
  let raw;
  try {
    raw = fs.readFileSync(path.join(dataDir, BEHAVIOR_FILE), 'utf8');
  } catch {
    return null;
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

/**
 * 把「抽象动作名」接到「协议端真实调用器」上。
 *
 * 契约（2026-11-22 明确）：
 * - 抽象名（`bili_recommend` / `bili_comments` …，见 `ACTION_METHODS`）⇒ 走适配层；
 * - 协议端真实动作名（`bili_dm_inbox` / `bili_dm_peer_history` / `bili_dm_send_text` …）⇒ **直通**，
 *   由协议端自己校验参数。行为层不该每加一个动作就改一次映射表（私信 1404 就是那么来的）；
 * - 其余（不叫 `bili_*` 的）一律抛错，让 engine 走它自己的失败路径，而不是静默返回空数组。
 *   ★ 代价：把动作名拼错成另一个 `bili_xxx` 不会被本地拦住，而是协议端回 1404 —— 失败照样可见。
 */
export function createActionBridge({ call, selfUid = '', logger } = {}) {
  const adapter = createBiliAdapter({ call, selfUid, logger });
  return async function bridged(action, params = {}) {
    const method = ACTION_METHODS[action];
    if (method) return adapter[method](params);
    // 已经是协议端真实动作名（如 bili_dm_inbox / bili_dm_peer_history / bili_dm_send_text）：
    // 直通给协议端，由它自己做参数校验 —— 行为层不该为每个新动作都改一次映射表。
    if (/^bili_[a-z0-9_]+$/.test(String(action ?? ''))) return call(action, params);
    throw new Error('bili-behavior: unknown action ' + action);
  };
}

/** 追加一行动作流水。App 看板读的就是这个文件（半行不算：先拼好整串再写）。 */
export function createActionSink(file) {
  let broken = false;
  return function sink(record) {
    if (broken) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch {
      broken = true; // 写不进去就不再反复试，免得每条动作都抛一次
    }
  };
}

function eventToRecord(event, now) {
  const at = Number(event?.at ?? event?.ts ?? now) || now;
  const kind = String(event?.type || event?.kind || 'event');
  const text = event?.message ?? event?.reason ?? event?.bvid ?? event?.id ?? '';
  return { at, kind, action: String(event?.action || kind), detail: String(text).slice(0, 500) };
}

/**
 * 启动行为层。返回 {behavior, stop, state} 或 null（不适用 / 未启用）。
 * app.onebot 是运行端已经连上的 OneBot 客户端，call(action, params, timeoutMs) 是它唯一的动作入口。
 */
export function startBiliBehavior({
  app,
  dataDir,
  platform = process.env.WHALE_AGENT_PLATFORM,
  selfUid = process.env.WHALE_BINDING_SELF_ID || '',
  log = console,
  initialDelayMs = 5000,
  config: override = null,
  call: injectedCall = null,
  // ★ 2026-11-23：这三个生成器原先只有 `summarize` 被解构，`generateComment` / `generateDmReply`
  //   被**静默丢掉** —— worker 明明按配置建好了它们，engine 拿到的却是 undefined，
  //   于是「生成评论」和「回私信」在生产里从来没跑过（表现：只巡看不评论、私信永不回，
  //   流水里只有一句 `dm_reply_skipped: no-generator`）。
  generateComment = null,
  generateDmReply = null,
  summarize = null,
} = {}) {
  // 动作通道有两种来法：① 运行端自己已连上的 OneBot 客户端（platform=bilibili 的 worker）；
  // ② 外部直接注入一个 `call(action,params)`（独立 worker 直连 B 站协议端时用这条）。
  const directCall = typeof injectedCall === 'function' ? injectedCall : null;
  if (!directCall && platform !== 'bilibili') return null;
  const config = override ?? readBehaviorConfig(dataDir);
  if (!config || config.enabled !== true) return null;
  const client = app?.onebot;
  if (!directCall && (!client || typeof client.call !== 'function')) {
    log.warn?.('[bili-behavior] 运行端还没有可用的动作通道，跳过启动');
    return null;
  }

  const sink = createActionSink(path.join(dataDir, ACTIONS_FILE));
  const configPath = path.join(dataDir, BEHAVIOR_FILE);

  const make = (nextConfig) => {
    const nextBehavior = createBehavior({
      config: nextConfig,
      call: createActionBridge({
        call: directCall ?? ((action, params) => client.call(action, params, 30000)),
        selfUid,
        logger: log,
      }),
      paths: { dir: path.join(dataDir, LIBRARY_DIR) },
      accountId: selfUid || 'default',
      generateComment,
      generateDmReply,
    });
    const box = { behavior: nextBehavior, cursor: 0, drainTimer: null, config: nextConfig };
    // engine 的事件只活在内存里；落盘成流水，App 才有东西给用户看。
    box.drain = () => {
      const events = nextBehavior.getEvents();
      for (; box.cursor < events.length; box.cursor += 1) sink(eventToRecord(events[box.cursor], Date.now()));
    };
    box.drainTimer = setInterval(box.drain, 2000);
    box.drainTimer.unref?.();
    nextBehavior.start(initialDelayMs);
    return box;
  };

  const teardown = (box) => {
    if (!box) return;
    try { clearInterval(box.drainTimer); } catch { /* 已经清过 */ }
    try { box.behavior.stop(); } catch { /* 停不下来的实例子层已经死过一次 */ }
    try { box.drain(); } catch { /* 冲不掉流水不影响停止 */ }
  };

  let current = make(config);

  // 配置热更新：忽略仅 updatedAt 变化（防止 App 定时刷新文件不断把 45 分钟倒计时清零！）
  const semanticFingerprint = (obj) => {
    if (!obj || typeof obj !== 'object') return '';
    const copy = {};
    for (const k of Object.keys(obj).sort()) {
      if (k === 'updatedAt') continue;
      copy[k] = obj[k];
    }
    return JSON.stringify(copy);
  };
  let currentFingerprint = semanticFingerprint(config);
  const watcher = setInterval(() => {
    const next = readBehaviorConfig(dataDir);
    if (!next) return;
    const nextFp = semanticFingerprint(next);
    if (nextFp === currentFingerprint) return;
    currentFingerprint = nextFp;
    if (next.enabled !== true) {
      log.log?.('[bili-behavior] 配置里已关闭，停止');
      teardown(current);
      current = null;
      return;
    }
    log.log?.('[bili-behavior] 配置内容确有变化，按新参数重新排期');
    teardown(current);
    current = make(next);
  }, 20000);
  watcher.unref?.();
  void configPath;

  // ── 资料库的「定时清理 / 定时归纳」 ───────────────────────────────────────
  // 这两件事以前只写在 library 里、没人按天调 ⇒ 库会一直涨。放这里是因为只有宿主知道「现在几点了」。
  // 归纳需要模型：没注入 summarize 时**只清理不归纳**，并且明确记一条（绝不删掉没归纳过的原文）。
  const DAY = 86400000;
  let lastMaintenance = 0;
  async function runMaintenance(nowMs = Date.now()) {
    const box = current;
    if (!box?.behavior?.library) return null;
    const cfg = box.config;
    const out = { at: nowMs, purged: 0, condensed: 0, skippedCondense: false };
    const retentionDays = Number(cfg['lib.retentionDays']);
    try {
      if (Number.isFinite(retentionDays) && retentionDays > 0) {
        out.purged = await box.behavior.library.purgeBefore(nowMs - retentionDays * DAY);
      }
    } catch (error) {
      log.warn?.('[bili-behavior] 清理失败：' + (error?.message ?? error));
    }
    const condenseAfterDays = Number(cfg['lib.condenseAfterDays']);
    try {
      if (cfg['lib.condenseEnabled'] === true && Number.isFinite(condenseAfterDays) && condenseAfterDays > 0) {
        if (typeof summarize === 'function') {
          out.condensed = await box.behavior.library.condenseBefore(nowMs - condenseAfterDays * DAY, summarize);
        } else {
          // 没有归纳器就不删原文：宁可库大一点，也不能把没提炼过的内容丢掉。
          out.skippedCondense = true;
        }
      }
    } catch (error) {
      log.warn?.('[bili-behavior] 归纳失败（原文保留）：' + (error?.message ?? error));
    }
    const count = (value) => (value && typeof value === 'object' ? Number(value.total ?? 0) : Number(value ?? 0));
    sink({
      at: nowMs,
      kind: 'maintenance',
      action: 'maintenance',
      detail: '清理 ' + count(out.purged) + ' 条 · 归纳 ' + count(out.condensed) + ' 条' + (out.skippedCondense ? ' · 未配置归纳器' : ''),
    });
    lastMaintenance = nowMs;
    return out;
  }
  const maintenanceTimer = setInterval(() => {
    if (!current) return;
    if (Date.now() - lastMaintenance < DAY) return;   // 一天最多一次；重启后由启动时那一次兜底
    void runMaintenance();
  }, 3600000);
  maintenanceTimer.unref?.();
  setTimeout(() => { if (current) void runMaintenance(); }, Math.max(5000, initialDelayMs)).unref?.();

  log.log?.('[bili-behavior] 已启动：' + (config['browse.gapMinutes'] ?? '?') + ' 分钟一轮');

  return {
    get behavior() { return current?.behavior ?? null; },
    state: () => (current
      ? { ...current.behavior.getState(), configUpdatedAt: Number(current.config.updatedAt || 0), lastMaintenance }
      : { running: false, stoppedByConfig: true }),
    runMaintenance,
    /** 待审队列的读与决：只有运行端能真发，App 只下命令（见 worker.mjs 的 processCommands）。 */
    listPending: () => (current ? current.behavior.listPending() : Promise.resolve([])),
    approve: (id) => {
      if (!current) throw new Error('bili-behavior: 行为层没在跑');
      return current.behavior.approve(id);
    },
    reject: (id, reason) => {
      if (!current) throw new Error('bili-behavior: 行为层没在跑');
      return current.behavior.reject(id, reason);
    },
    stop() {
      clearInterval(watcher);
      clearInterval(maintenanceTimer);
      teardown(current);
      current = null;
    },
    /** 换掉当前 job（测试与热更新共用）。 */
    restart(nextConfig) {
      teardown(current);
      current = nextConfig && nextConfig.enabled === true ? make(nextConfig) : null;
      return current?.behavior ?? null;
    },
  };
}

// 单文件自检：容器里不接 App 也能证明「读配置 → 建适配 → 走一轮 tick → 落流水」这条链是通的。
// 用法：node src/features/bili-behavior/scheduler.mjs --selftest <dataDir>
function selftest(dataDir) {
  const dir = path.resolve(dataDir || process.cwd());
  const config = readBehaviorConfig(dir) || {
    enabled: true,
    // ★ 自检夹具必须把作息窗盖住「现在」：默认窗是 09:00-12:00 / 14:00-23:00，
    //   半夜跑自检会得到 status=skipped/reason=outside-window，看着像「行为层不工作」。
    'browse.enabled': true,
    'browse.windows': ['00:00-23:59'],
    'browse.gapMinutes': 1,
    'browse.maxPerRun': 1,
    'browse.maxPerDay': 20,
    'browse.sources': ['recommend'],
  };
  const calls = [];
  const app = {
    onebot: {
      call: async (action, params) => {
        calls.push({ action, params });
        if (action === 'bili_recommend') {
          return {
            videos: [{
              bvid: 'BV1selftest01', title: '自检视频', authorId: '1', author: '自检',
              durationSec: 60, desc: 'selftest', partition: 'tech',
            }],
          };
        }
        if (action === 'bili_video_info') return { aid: 1, bvid: 'BV1selftest01' };
        if (action === 'bili_comments') return { comments: [] };
        return {};
      },
    },
  };
  const host = startBiliBehavior({ app, dataDir: dir, platform: 'bilibili', log: console, initialDelayMs: 0, config });
  if (!host) {
    console.log(JSON.stringify({ ok: false, reason: 'not started' }));
    return 1;
  }
  const started = Date.now();
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
  return (async () => {
    while (calls.length === 0 && Date.now() - started < 4000) await wait();
    await wait();
    host.stop();
    const file = path.join(dir, ACTIONS_FILE);
    let lines = 0;
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length; } catch {}
    console.log(JSON.stringify({ ok: calls.length > 0, calls, actionsFileLines: lines, state: host.state() }));
    return calls.length > 0 ? 0 : 1;
  })();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  if (process.argv.includes('--selftest')) {
    const i = process.argv.indexOf('--selftest');
    Promise.resolve(selftest(process.argv[i + 1])).then((code) => { process.exitCode = code; });
  }
}
