/**
 * [layer: environment] 保活参数契约：**合理默认值 + 用户可调 + 上下限防呆**。
 *
 * 依据（不是自创）：
 *  - `decisions/D289`：目标函数（延长每次在线、接受个位数扫码、7×24 不是目标）与
 *    动作三级判据（安全层 / 机会层 / 危险层，按「是否产生新的登录或鉴权事件」分）。
 *  - `decisions/D290` §4：半死判据 = **出站**静默 60 分钟（默认，可调）；`bot.json` mtime > 30s
 *    单独记 `local_freeze`，不与半死合并。§7：阈值可调 + 每次变更写 `CONFIG_CHANGED` 留痕。
 *  - 2026-11-29 十五题裁定（A1 被动优先 / A2 三重证据 / A3 入站静默 60min / B1 快登 1 次/24h /
 *    B3 半死三档 / B4 不自动重启 QQ / C2 Watchdog >5 次熔断 / C3 24h 通知）。
 *
 * 设计约束（用户 2026-11-29 追加要求）：
 *  「有必要让人进行自己调整，同时给一个合理的默认值……只不过用户有权决定他们自己的设置。」
 *  ⇒ 每个键都必须：有默认值、可被用户覆盖、越界被夹到安全区间、且夹取本身要能被看见。
 *
 * 本文件是纯函数模块（不碰文件系统、不碰 proot），便于单测；读写由调用方负责。
 */

/** 键的默认值。全部来自上面的依据，不是拍脑袋。 */
export const DEFAULTS = Object.freeze({
  probe: {
    // A1：常态**不主动探**。只有两种触发条件成立时才探（见 triggeredProbeIntervalMs）。
    mode: 'passive',
    // 仅在 mode='interval' 时使用；用户若要回到"定时轻探"，下限被夹到 60s。
    intervalMs: 300_000,
    // msfStatus ≠ 1 时的探测节奏（偏低频，给 NTQQ 自己的重连让路）。
    msfDownIntervalMs: 60_000,
  },
  judge: {
    // A2 第 ① 条：MSF 明确断链需持续这么久才算数。
    msfDownHoldMs: 60_000,
    // A2 第 ② 条：入站静默至少这么久。
    inboundSilenceMs: 120_000,
    // A3：**只记疑似**（不断言）用的长阈值，60 分钟。
    inboundSuspectMs: 3_600_000,
    // A2：三重证据必须同时成立；此项**不可调低**（防把判据调松）。
    requireEvidence: 3,
  },
  relogin: {
    // B1：机会层——每 24 小时最多 1 次；上限被硬夹为 1，不可调大。
    maxPerDay: 1,
    // 两次机会快登之间的最小间隔。
    cooldownMs: 86_400_000,
  },
  halfDead: {
    // D290 §4：出站静默 60 分钟 ⇒ 半死（可调，下限 10 分钟）。
    outboundSilenceMs: 3_600_000,
    // D290 §4：bot.json 停更 ⇒ 本地假死（可调，下限 15s）。
    heartbeatFreezeMs: 30_000,
    // B3：温和唤醒最多试几次，超过只告警（不升级成重启 QQ）。
    maxGentleAttempts: 3,
  },
  system: {
    // ★ 2026-11-29 用户裁定（D291）：**自愈总开关，默认关闭**。
    //   原话：「代码也不用丢，但可以先把它们整体禁用一下……宁可机器人卡死也不要手动重启，保持登录态。
    //   先测测看这几天究竟有多少由异常卡死引起的。」
    //   关着的时候：探活 / 降级 / 温和唤醒 / 半死唤醒 / 自动重启或重建 / 容器就绪自动拉起 QQ **全部停摆**，
    //   只写事件留证据；要恢复由人在界面上点「打开 QQ」。这是"观测期"，不是放弃自愈。
    selfHealEnabled: false,
    // C2：当日被闹钟拉活超过这个次数就熔断并强告警。
    watchdogFusePerDay: 5,
    // C3：24 小时都允许弹通知（用户明确选择）。
    notifyAroundClock: true,
  },
});

/**
 * 每个键的安全区间。`fixed` 表示**不允许用户改**（防把判据调松 / 把危险动作放开）。
 * 单位：毫秒 / 次 / 布尔。
 */
export const LIMITS = Object.freeze({
  'probe.mode': { type: 'enum', values: ['passive', 'interval'] },
  'probe.intervalMs': { type: 'number', min: 60_000, max: 3_600_000 },
  'probe.msfDownIntervalMs': { type: 'number', min: 15_000, max: 600_000 },

  'judge.msfDownHoldMs': { type: 'number', min: 30_000, max: 600_000 },
  'judge.inboundSilenceMs': { type: 'number', min: 60_000, max: 3_600_000 },
  'judge.inboundSuspectMs': { type: 'number', min: 600_000, max: 21_600_000 },
  'judge.requireEvidence': { type: 'number', fixed: 3 },

  'relogin.maxPerDay': { type: 'number', fixed: 1 },
  'relogin.cooldownMs': { type: 'number', min: 3_600_000, max: 604_800_000 },

  'halfDead.outboundSilenceMs': { type: 'number', min: 600_000, max: 21_600_000 },
  'halfDead.heartbeatFreezeMs': { type: 'number', min: 15_000, max: 600_000 },
  'halfDead.maxGentleAttempts': { type: 'number', min: 1, max: 5 },

  'system.selfHealEnabled': { type: 'boolean' },
  'system.watchdogFusePerDay': { type: 'number', min: 1, max: 20 },
  'system.notifyAroundClock': { type: 'boolean' },
});

/** 给人看的元数据：UI 可以直接按它渲染，不必各自写死一套。 */
export const DESCRIPTORS = Object.freeze([
  // ★ 总开关排第一：它是**唯一**一个"一键停掉全部自动动作"的开关（2026-11-29 用户裁定，默认关）。
  { key: 'system.selfHealEnabled', label: '自愈总开关', hint: '关=探活/降级/唤醒/自动重启/自动拉起 QQ 全部停摆，只记录事件；要恢复请手动点「打开 QQ」', unit: '', def: false },
  { key: 'probe.mode', label: '探活模式', hint: '被动优先=常态不探；定时=按下面的间隔主动探', unit: '', def: 'passive' },
  { key: 'probe.intervalMs', label: '定时探活间隔', hint: '仅「定时」模式生效；越密越容易被判定为非人客户端', unit: '秒', def: 300 },
  { key: 'probe.msfDownIntervalMs', label: 'MSF 断链时探测间隔', hint: '长连接已断时多久看一次', unit: '秒', def: 60 },
  { key: 'judge.msfDownHoldMs', label: '断链持续多久算数', hint: 'MSF 报断开需持续这么久才计入判死证据', unit: '秒', def: 60 },
  { key: 'judge.inboundSilenceMs', label: '入站静默证据门槛', hint: '判死时要求"至少这么久没收到任何入站"', unit: '秒', def: 120 },
  { key: 'judge.inboundSuspectMs', label: '入站疑似停滞阈值', hint: '超过这么久没有入站只记"疑似"，不断言', unit: '分钟', def: 60 },
  { key: 'relogin.maxPerDay', label: '每日自动快登次数', hint: '机会层；上限固定为 1，不可调大', unit: '次', def: 1 },
  { key: 'relogin.cooldownMs', label: '两次自动快登最小间隔', hint: '失败后当天不再尝试', unit: '分钟', def: 1440 },
  { key: 'halfDead.outboundSilenceMs', label: '出站静默判半死', hint: '在线态下连续这么久没说过一句话 ⇒ 半死', unit: '分钟', def: 60 },
  { key: 'halfDead.heartbeatFreezeMs', label: '本地假死判定', hint: '心跳文件超过这么久没更新 ⇒ 本地假死（只重启 node）', unit: '秒', def: 30 },
  { key: 'halfDead.maxGentleAttempts', label: '温和唤醒次数上限', hint: '超过只告警，不升级成重启 QQ', unit: '次', def: 3 },
  { key: 'system.watchdogFusePerDay', label: '每日拉活熔断', hint: '当天被闹钟拉活超过此次数就停手并强告警', unit: '次', def: 5 },
  { key: 'system.notifyAroundClock', label: '全天通知', hint: '关掉则只在 08:00–24:00 弹通知（记录照旧）', unit: '', def: true },
]);

function clampNumber(v, lim, def) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return { value: def, clamped: false, reason: 'not-a-number' };
  if (lim.fixed !== undefined) {
    if (v === lim.fixed) return { value: v, clamped: false };
    return { value: lim.fixed, clamped: true, reason: 'fixed' };
  }
  if (v < lim.min) return { value: lim.min, clamped: true, reason: 'below-min' };
  if (v > lim.max) return { value: lim.max, clamped: true, reason: 'above-max' };
  return { value: v, clamped: false };
}

function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

function setPath(obj, key, value) {
  const parts = key.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * 把任意（可能残缺/越界/被手改坏的）用户配置归一成**一定可用**的配置。
 *
 * @param {any} raw 用户配置（可为 null / 半截 / 含垃圾值）
 * @returns {{config: object, changes: Array<{key:string,from:any,to:any,reason:string}>}}
 *   `changes` 只包含**与默认值不同**或**被夹取**的键，供上层写 `CONFIG_CHANGED` 留痕。
 */
export function normalize(raw) {
  const config = structuredClone(DEFAULTS);
  const changes = [];
  if (!raw || typeof raw !== 'object') return { config, changes };

  // 先用默认值填充，再逐键覆盖；这样用户只写一个键也能用。
  const keys = Object.keys(LIMITS);
  for (const key of keys) {
    const incoming = getPath(raw, key);
    if (incoming === undefined) continue;
    const lim = LIMITS[key];
    const def = getPath(DEFAULTS, key);

    if (lim.type === 'boolean') {
      if (typeof incoming !== 'boolean') {
        changes.push({ key, from: incoming, to: def, reason: 'not-boolean' });
        continue;
      }
      setPath(config, key, incoming);
      if (incoming !== def) changes.push({ key, from: def, to: incoming, reason: 'user' });
      continue;
    }

    if (lim.type === 'enum') {
      if (!lim.values.includes(incoming)) {
        changes.push({ key, from: incoming, to: def, reason: 'not-in-enum' });
        continue;
      }
      setPath(config, key, incoming);
      if (incoming !== def) changes.push({ key, from: def, to: incoming, reason: 'user' });
      continue;
    }

    const { value, clamped, reason } = clampNumber(incoming, lim, def);
    setPath(config, key, value);
    if (reason === 'not-a-number') {
      // 垃圾值被忽略也必须留痕：否则用户以为自己的设置生效了（这对"让人自己调"是致命的）。
      changes.push({ key, from: incoming, to: def, reason: 'not-a-number' });
    } else if (clamped) {
      changes.push({ key, from: incoming, to: value, reason });
    } else if (value !== def) {
      changes.push({ key, from: def, to: value, reason: 'user' });
    }
  }
  return { config, changes };
}

/** 某条路径的当前生效值（含默认值回落）。 */
export function valueOf(config, key) {
  const v = getPath(config ?? DEFAULTS, key);
  return v === undefined ? getPath(DEFAULTS, key) : v;
}

/** 宽容判断 MSF 状态是否在线（兼容数字 1、布尔 true 以及 '1'/'online'/'connected'/'proxy-online'）。 */
export function isMsfOnline(msfStatus) {
  if (msfStatus === undefined || msfStatus === null || msfStatus === '') return true;
  if (msfStatus === 1 || msfStatus === true) return true;
  const s = String(msfStatus).trim().toLowerCase();
  return s === '1' || s === 'online' || s === 'connected' || s === 'proxy-online';
}

/**
 * A1 的落地式：**常态不探**；只有下列任一成立时，才按下面对应的间隔去探。
 * @returns {{shouldProbe:boolean, intervalMs:number, reason:string}}
 */
export function triggeredProbePlan(config, { msfStatus, outboundSilenceMs }) {
  const mode = valueOf(config, 'probe.mode');
  const msfDown = !isMsfOnline(msfStatus);
  if (msfDown) {
    return { shouldProbe: true, intervalMs: valueOf(config, 'probe.msfDownIntervalMs'), reason: 'msf-down' };
  }
  const silent = Number(outboundSilenceMs ?? 0);
  if (silent >= valueOf(config, 'halfDead.outboundSilenceMs')) {
    return { shouldProbe: true, intervalMs: valueOf(config, 'probe.intervalMs'), reason: 'outbound-silent' };
  }
  if (mode === 'interval') {
    return { shouldProbe: true, intervalMs: valueOf(config, 'probe.intervalMs'), reason: 'interval-mode' };
  }
  return { shouldProbe: false, intervalMs: 0, reason: 'passive-idle' };
}

/**
 * A2 的落地式：三重证据是否**同时**成立。
 * 注意：`probeFailed` **故意不参与**——探活失败永远不能单独构成判死依据。
 */
export function judgeDisconnect(config, { msfDownHoldMs, inboundSilenceMs, canQuickLogin }) {
  const need = valueOf(config, 'judge.requireEvidence');
  const ev = {
    msfDownHeld: Number(msfDownHoldMs ?? 0) >= valueOf(config, 'judge.msfDownHoldMs'),
    inboundSilent: Number(inboundSilenceMs ?? 0) >= valueOf(config, 'judge.inboundSilenceMs'),
    quickLoginUsable: canQuickLogin === true,
  };
  const got = Object.values(ev).filter(Boolean).length;
  return { dead: got >= need, evidence: ev, got, need };
}
