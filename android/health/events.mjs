// [layer: shell-android] 健康事件模型（D290）：五元组 + 证据三档 + 指纹聚合 + 双时钟
// 设计约束（用户 2026-11-28 定稿）：
//  1) 不许强行归因：evidence=inferred 必须带 evidenceRef；读不到就 unknown 并写明不知道什么。
//  2) 事件永不丢，采样可降级：emit() 走事件通道（不丢），sample() 走高频道（可降级为每分钟一条）。
//  3) 不拖累运转：主循环只做 queue.push（O(1)），落盘交给独立 writer 进程。
//  4) 时间双写：tsWall 给人看，tsMono 算间隔（不受校时影响），bootId 区分进程代次。
//
// 无外部依赖，ESM，Node >= 24。

export const EVIDENCE = Object.freeze({
  OBSERVED: 'observed',   // 直接读到的事实，可当事实用
  INFERRED: 'inferred',   // 推断，必须带 evidenceRef
  UNKNOWN: 'unknown'      // 读不到，必须写明不知道什么
});

export const KIND = Object.freeze({
  BOOT: 'boot',
  JUDGE: 'judge',           // 某条判据的采样/判定
  DECISION: 'decision',     // 状态机给出的决定
  ACTION: 'action',         // 实际执行的动作
  RESULT: 'result',         // 动作结果
  SETTLEMENT: 'settlement', // 60 分钟结算段结论（四象限）
  CONFIG: 'config',         // 阈值/开关变更
  SELFCHECK: 'selfcheck',   // 保活自检采样与跃迁
  TRAFFIC: 'traffic',       // 高频收发 1 分钟汇总（物理分流至 traffic-*.jsonl）
  OBSERVATION: 'observation', // 测试观测（未定案错误码样本与 5 分钟伴随现象）
  ERROR: 'error',           // 运行/发送/模型/工具/进程异常
  PLATFORM: 'platform'      // 跨平台（B站/抖音）会话与风控事件
});

export const CODE = Object.freeze({
  // 结算四象限
  SILENCE_NONE: 'SILENCE_NONE',
  SILENT_NO_REPLY: 'SILENT_NO_REPLY',
  INBOUND_STALL_SUSPECT: 'INBOUND_STALL_SUSPECT',
  QUIET_IDLE: 'QUIET_IDLE',
  // 本地假死 / 在线段
  LOCAL_FREEZE: 'LOCAL_FREEZE',
  LOCAL_FREEZE_CLEARED: 'LOCAL_FREEZE_CLEARED',
  ONLINE_SEGMENT_START: 'ONLINE_SEGMENT_START',
  ONLINE_SEGMENT_END: 'ONLINE_SEGMENT_END',
  // 入站 / 出站 / 高频汇总
  INBOUND_BATCH: 'INBOUND_BATCH',
  INBOUND_MESSAGE: 'INBOUND_MESSAGE',
  INBOUND_PROCESSED: 'INBOUND_PROCESSED',
  OUTBOUND_ATTEMPT: 'OUTBOUND_ATTEMPT',
  OUTBOUND_OK: 'OUTBOUND_OK',
  OUTBOUND_FAIL: 'OUTBOUND_FAIL',
  OUTBOUND_BLOCKED: 'OUTBOUND_BLOCKED',
  TRAFFIC_MINUTE: 'TRAFFIC_MINUTE',
  // 探活与看门狗（沿用现有语义，不新增判据）
  PROBE_OK: 'PROBE_OK',
  PROBE_FAIL: 'PROBE_FAIL',
  WATCHDOG_WAKE: 'WATCHDOG_WAKE',
  WATCHDOG_QUICK_RESTART: 'WATCHDOG_QUICK_RESTART',
  WATCHDOG_NOTIFY_OFFLINE: 'WATCHDOG_NOTIFY_OFFLINE',
  WATCHDOG_FUSE_TRIPPED: 'WATCHDOG_FUSE_TRIPPED',
  CONSOLE_WATCHDOG_RESTART: 'CONSOLE_WATCHDOG_RESTART',
  // MSF / 登录与下线全谱系
  MSF_STATUS_CHANGE: 'MSF_STATUS_CHANGE',
  MSF_SSO_ERR: 'MSF_SSO_ERR',
  MSF_DISCONNECT_DEBOUNCE: 'MSF_DISCONNECT_DEBOUNCE',
  MSF_ZERO_SUSTAINED: 'MSF_ZERO_SUSTAINED',
  OUTBOUND_FAIL_STREAK: 'OUTBOUND_FAIL_STREAK',
  POST_WAKE_SILENT_OFFLINE: 'POST_WAKE_SILENT_OFFLINE',
  WAKE_WINDOW_RESET: 'WAKE_WINDOW_RESET',
  PASSWORD_LOGIN_RESULT: 'PASSWORD_LOGIN_RESULT',
  KICKED_OFFLINE: 'KICKED_OFFLINE',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  VERIFY_REQUIRED: 'VERIFY_REQUIRED',
  MANUAL_LOGIN_REQUIRED: 'MANUAL_LOGIN_REQUIRED',
  QUICK_LOGIN_FAILED: 'QUICK_LOGIN_FAILED',
  QUICK_LOGIN_STAGE: 'QUICK_LOGIN_STAGE',
  QUICK_LOGIN_OBSERVATION: 'QUICK_LOGIN_OBSERVATION',
  PASSWORD_LOGIN_FAILED: 'PASSWORD_LOGIN_FAILED',
  // 测试观测（Q2/Q7：未定案错误码先采集样本与 5m 伴随，绝不擅自改 phase）
  SSO_ANOMALY_OBSERVED: 'SSO_ANOMALY_OBSERVED',
  SSO_ANOMALY_FOLLOWUP: 'SSO_ANOMALY_FOLLOWUP',
  // 进程与人工操作
  BOT_EXIT_ABNORMAL: 'BOT_EXIT_ABNORMAL',
  AGENT_EXIT_ABNORMAL: 'AGENT_EXIT_ABNORMAL',
  USER_STOP_QQ: 'USER_STOP_QQ',
  USER_START_QQ: 'USER_START_QQ',
  // 跨平台（B 站 / 抖音）
  BILI_SESSION_EXPIRED: 'BILI_SESSION_EXPIRED',
  BILI_ERROR: 'BILI_ERROR',
  DOUYIN_SESSION_EXPIRED: 'DOUYIN_SESSION_EXPIRED',
  DOUYIN_ERROR: 'DOUYIN_ERROR',
  // AI 核心运行错误（src=agent）
  AGENT_LLM_FAIL: 'AGENT_LLM_FAIL',
  AGENT_TOOL_FAIL: 'AGENT_TOOL_FAIL',
  AGENT_MEMORY_ERR: 'AGENT_MEMORY_ERR',
  AGENT_SEND_BLOCKED: 'AGENT_SEND_BLOCKED',
  AGENT_SEND_FAIL: 'AGENT_SEND_FAIL',
  // 自检 / 配置 / 基座
  SELFCHECK_SAMPLE: 'SELFCHECK_SAMPLE',
  SELFCHECK_FLIP: 'SELFCHECK_FLIP',
  CONFIG_CHANGED: 'CONFIG_CHANGED',
  BOOT: 'BOOT',
  EVENT_DROPPED_SAMPLE: 'EVENT_DROPPED_SAMPLE',
  WRITER_DEGRADED: 'WRITER_DEGRADED',
  WRITER_RECOVERED: 'WRITER_RECOVERED'
});

// 开放谱系：用户明说「还有一些我没想到的」⇒ 允许 other/unknown，新增类目不改数据形状。
export const REASON_CLASS = Object.freeze({
  NO_ATTEMPT: 'no_attempt',
  ATTEMPT_FAILED: 'attempt_failed',
  BLOCKED: 'blocked',
  PROCESSED_BUT_SKIPPED: 'processed_but_skipped',
  OTHER: 'other',
  UNKNOWN: 'unknown'
});

let seqCounter = 0;

/** 指纹：同类问题归并用。code 与 ruleId 是稳定值，phase 是粗分类。 */
export function fingerprint(code, ruleId = '', phase = '') {
  const raw = `${code || ''}|${ruleId || ''}|${phase || ''}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 校验证据三档的硬约束：inferred 必须有 evidenceRef，unknown 必须写明不知道什么。 */
export function validateEvidence(event) {
  const problems = [];
  const ev = event?.evidence;
  if (!Object.values(EVIDENCE).includes(ev)) problems.push('evidence 必须是 observed/inferred/unknown 之一');
  if (ev === EVIDENCE.INFERRED && !String(event?.evidenceRef || '').trim()) {
    problems.push('evidence=inferred 必须带 evidenceRef（file:line 或日志行号）');
  }
  if (ev === EVIDENCE.UNKNOWN && !String(event?.unknown || '').trim()) {
    problems.push('evidence=unknown 必须用 unknown 字段写明「不知道什么」');
  }
  return problems;
}

/**
 * 构造一条事件（纯函数，不落盘）。
 * @param {object} o
 * @param {string} o.src       'container' | 'android'
 * @param {string} o.kind      KIND 之一
 * @param {string} o.code      CODE 之一（稳定原因码，禁止拿自然语言当码）
 * @param {string} o.bootId    进程代次
 * @param {number} [o.tsWall]  墙钟 ms
 * @param {number} [o.tsMono]  单调 ms
 * @param {object} [o.rule]    {id, threshold, actual}
 * @param {object} [o.snapshot]
 * @param {string} [o.decision]
 * @param {object} [o.action]
 * @param {object} [o.result]
 * @param {string} [o.evidence] 默认 observed
 * @param {string} [o.evidenceRef]
 * @param {string} [o.reasonClass]
 * @param {string} [o.unknown]
 * @param {string} [o.detail]
 */
export function makeEvent({
  src, kind, code, bootId,
  tsWall = Date.now(),
  tsMono = Number(process.hrtime.bigint() / 1000000n),
  rule = null, snapshot = null, decision = null, action = null, result = null,
  evidence = EVIDENCE.OBSERVED, evidenceRef = '', reasonClass = '', unknown = '', detail = '',
  experimental = false, domain = '', source = '', sourceCode = null,
  incidentId = '', loginSegmentId = '', operationId = '', observedAt = null
} = {}) {
  seqCounter = (seqCounter + 1) % 1e9;
  const ev = {
    v: 1,
    seq: seqCounter,
    id: `${bootId}-${tsWall.toString(36)}-${seqCounter.toString(36)}`,
    tsWall, tsMono, bootId, src, kind, code,
    fp: fingerprint(code, rule?.id, snapshot?.phase),
    rule, snapshot, decision, action, result,
    evidence, evidenceRef, reasonClass, unknown, detail
  };
  if (experimental === true) ev.experimental = true;
  if (domain) ev.domain = String(domain).slice(0, 32);
  // These are locally generated correlation keys, never QQ identifiers or credentials.
  for (const [name, value] of Object.entries({source, incidentId, loginSegmentId, operationId})) {
    if (typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,110}$/.test(value)) ev[name] = value;
  }
  if (sourceCode != null && /^-?\d{1,12}$/.test(String(sourceCode))) ev.sourceCode = String(sourceCode);
  if (Number.isSafeInteger(observedAt) && observedAt > 0) ev.observedAt = observedAt;
  const problems = validateEvidence(ev);
  if (problems.length) {
    // 违反硬约束时不允许静默通过：降级为 unknown 并把问题写进 detail，绝不编造原因。
    ev.evidence = EVIDENCE.UNKNOWN;
    ev.unknown = [unknown, ...problems].filter(Boolean).join('；');
    ev.detail = [detail, 'EVIDENCE_VALIDATION'].filter(Boolean).join(' ');
  }
  return ev;
}

/** 单行 JSON（writer 落盘格式；不换行符污染，长度有界）。 */
export function serializeEvent(ev) {
  let line = JSON.stringify(ev);
  if (line.length > 2048) {
    // 单条有界：超长只截 detail/snapshot 的字符串叶子，不动判定字段。
    line = JSON.stringify({ ...ev, truncated: true, originalChars: line.length, snapshot: trimObject(ev.snapshot, 1200), detail: String(ev.detail || '').slice(0, 200) });
  }
  return line;
}

function trimObject(value, budget) {
  if (value === null || typeof value !== 'object') return value;
  const out = Array.isArray(value) ? [] : {};
  let left = budget;
  for (const [k, v] of Object.entries(value)) {
    if (left <= 0) break;
    if (typeof v === 'string') {
      out[k] = v.length > left ? v.slice(0, left) : v;
      left -= out[k].length;
    } else if (v && typeof v === 'object') {
      out[k] = trimObject(v, Math.max(0, Math.floor(left / 2)));
      left -= 64;
    } else {
      out[k] = v;
      left -= 16;
    }
  }
  return out;
}

/**
 * 事件通道（不丢）+ 采样通道（可降级）。
 * 主循环只 push；flush 由定时器或 writer 进程消费。
 */
export function createEventLog({
  src,
  bootId,
  dir = '',
  eventCap = 20000,
  sampleEveryMs = 60_000,
  onOverflow = null,
  clock = () => Date.now()
} = {}) {
  const events = [];
  const samples = [];
  let lastSampleAt = 0;
  let droppedSamples = 0;
  let degraded = false;

  function pushEvent(ev) {
    if (events.length >= eventCap) {
      // 事件不丢：溢出时降级的是采样（把已有采样清空腾位置），并把降级本身记成事件。
      if (samples.length) {
        droppedSamples += samples.length;
        samples.length = 0;
      } else if (!degraded) {
        degraded = true;
        events.push(makeEvent({
          src, bootId, kind: KIND.BOOT, code: CODE.WRITER_DEGRADED,
          evidence: EVIDENCE.OBSERVED,
          detail: 'event queue reached cap; samples dropped first',
          rule: { id: 'eventQueueCap', threshold: eventCap, actual: events.length }
        }));
      }
      if (events.length >= eventCap + 64) {
        // 极端情况：连事件都塞不下，只能是磁盘/writer 全挂。此时才允许丢最旧事件，并留痕。
        events.splice(0, 64);
        onOverflow?.(64);
      }
    }
    events.push(ev);
  }

  return {
    src,
    bootId,
    /** 事件：永不丢（除极端溢出，且留痕）。 */
    emit(partial) {
      const ev = partial?.id ? partial : makeEvent({ src, bootId, ...partial });
      pushEvent(ev);
      return ev;
    },
    /** 采样：高频道，允许降级为每 sampleEveryMs 一条。 */
    sample(partial) {
      const now = clock();
      if (now - lastSampleAt < sampleEveryMs && samples.length > 0) {
        droppedSamples += 1;
        return null;
      }
      lastSampleAt = now;
      const ev = makeEvent({ src, bootId, ...partial });
      if (samples.length >= 512) { droppedSamples += 1; return null; }
      samples.push(ev);
      return ev;
    },
    /** 取走待落盘的行（事件在前、采样在后），并按需附一条降级摘要。 */
    drain() {
      const lines = [];
      for (const ev of events) lines.push(serializeEvent(ev));
      events.length = 0;
      if (droppedSamples > 0) {
        lines.push(serializeEvent(makeEvent({
          src, bootId, kind: KIND.BOOT, code: CODE.EVENT_DROPPED_SAMPLE,
          evidence: EVIDENCE.OBSERVED,
          rule: { id: 'sampleThrottle', threshold: sampleEveryMs, actual: droppedSamples },
          detail: 'samples throttled; events untouched'
        })));
        droppedSamples = 0;
        degraded = false;
      }
      for (const ev of samples) lines.push(serializeEvent(ev));
      samples.length = 0;
      return lines;
    },
    stats() {
      return { events: events.length, samples: samples.length, droppedSamples, degraded, dir };
    }
  };
}
