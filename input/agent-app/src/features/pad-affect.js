// [layer: core-bot] P1-模块1：PAD 三维情感 + 睡眠压力 S + 社交电量 B 动力学与 3 项非提示词硬调制引擎
//
// 依据（2026-12-01 P1 专门对齐拍板）：
// - P1-Q1：低社交电量下，群聊回复概率 = 用户设定群概率 × (lowBatteryReplyPercent / 100)（默认 50%，支持 0–100% 任意调节），
//          同时减少闲聊，精力独立决定困意。
// - P1-Q2：开启 3 项非提示词硬调制：① 气泡数与单条字数上限；② 拟人打字/阅读延迟系数；③ 模型采样温度微调（严肃求助自动归零）。
//          不开启 PAD 对贴表情权重的额外压制。
// - P1-Q3：自动从当前人设推导默认 PAD 基线 T0，并允许配置页覆盖基线与波动倍率。
// - P1-Q4：负向情绪软底线 P >= -0.55 且更快自然回稳，严肃求助场景立即熔断恢复耐心。
// - 完全兼容现有 mood-engine.js（mood: 0..100, energy: 0..100），异常绝不外抛。

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getConfig } from '../core/config.js';

const DB_NAME = 'mood.sqlite';
const HOUR_MS = 3600_000;

export const PAD_PLEASURE_FLOOR = -0.55;
export const PAD_PLEASURE_CEIL = 1.0;
export const PAD_FAST_HALF_LIFE_HOURS = 25 / 60; // 快情绪脉冲半衰期 ~25 分钟
export const PAD_SLOW_HALF_LIFE_HOURS = 6.0;     // 慢心境惯性半衰期 ~6 小时

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function round3(v) {
  return Math.round((Number(v) || 0) * 1000) / 1000;
}

function round1(v) {
  return Math.round((Number(v) || 0) * 10) / 10;
}

/**
 * 从当前人设配置自动推导默认 PAD 基线 T0，支持配置页覆盖。
 * @returns {{ p: number, a: number, d: number, source: string }}
 */
export function derivePersonaPadBaseline(personaCfg = null, moodCfg = null) {
  const cfg = getConfig() || {};
  const mCfg = moodCfg || cfg.moodEngine || {};
  const pCfg = personaCfg || cfg.persona || {};

  // 先按人设文本关键词推导性格基线
  const blob = [
    pCfg.name, pCfg.style, pCfg.tone, pCfg.traits, pCfg.description, pCfg.customRules
  ].filter(Boolean).join(' ');

  let p = 0.12;
  let a = 0.02;
  let d = 0.08;
  let source = 'default_neutral';

  if (/(活泼|元气|开朗|热情|话痨|沙雕|爱玩梗|乐子|阳光|俏皮)/.test(blob)) {
    p = 0.28; a = 0.18; d = 0.12;
    source = 'persona_lively';
  } else if (/(温柔|治愈|体贴|软萌|暖心|陪伴)/.test(blob)) {
    p = 0.24; a = -0.06; d = 0.02;
    source = 'persona_warm';
  } else if (/(冷静|理性|高冷|毒舌|克制|傲娇|淡定|安静)/.test(blob)) {
    p = 0.02; a = -0.14; d = 0.20;
    source = 'persona_calm';
  }

  // 允许配置页显式覆盖基线
  const ov = mCfg.padBaselineOverride;
  if (ov && typeof ov === 'object' && ov.enabled === true) {
    if (Number.isFinite(Number(ov.p))) p = clamp(Number(ov.p), -0.4, 0.8);
    if (Number.isFinite(Number(ov.a))) a = clamp(Number(ov.a), -0.8, 0.8);
    if (Number.isFinite(Number(ov.d))) d = clamp(Number(ov.d), -0.8, 0.8);
    source = 'config_override';
  }

  return { p: round3(p), a: round3(a), d: round3(d), source };
}

// [layer: core] 与 mood-engine 的 tired/exhausted 同一界线。未知精力、作息、睡眠压力和社交意愿都不能单独推出困意。
export const lowEnergy = energy => Number.isFinite(energy) && energy >= 0 && energy < 40;
export function classifyPadQuadrant({ p = 0, a = 0, socialBattery = 75, energy } = {}) {
  if (lowEnergy(energy)) {
    return { id: 'sleepy', label: '有点困', summary: '精力偏低，节奏放慢、话偏短' };
  }
  if (socialBattery < 25) {
    return { id: 'social_low', label: '想安静一会儿', summary: '不太想多聊，少主动接话' };
  }
  if (p >= 0.22 && a >= 0.18) {
    return { id: 'excited', label: '元气兴奋', summary: '开心且兴致高，爱接话有梗' };
  }
  if (p >= 0.20 && a < 0.18) {
    return { id: 'relaxed', label: '温和惬意', summary: '心情舒畅、语气柔和自然' };
  }
  if (p <= -0.18 && a >= 0.15) {
    return { id: 'annoyed', label: '轻微烦躁', summary: '有点不太耐烦，回复偏简短（受软底线保护不怼人）' };
  }
  if (p <= -0.18 && a < 0.15) {
    return { id: 'down', label: '略感低落', summary: '兴致不高、话比较少' };
  }
  if (a >= 0.25) {
    return { id: 'alert', label: '好奇专注', summary: '注意力在线、反应利落' };
  }
  return { id: 'calm', label: '平静自然', summary: '状态平稳，正常聊天节奏' };
}

/**
 * 纯函数：按流逝小时数推进双时间尺度 PAD + 睡眠压力 S + 社交电量 B。
 * - 负向 Pleasure 回稳速度自动加快 1.6x，避免长期卡在低谷；
 * - 社交电量 B 在独处/空闲时自然回电，睡眠期加速回电；
 * - 睡眠压力 S 清醒时缓慢增长，睡眠期自然消退。
 */
export function advancePadState(prev, {
  now = Date.now(),
  sleeping = false,
  baseline = null
} = {}) {
  const base = baseline || derivePersonaPadBaseline();
  const prevAt = Number(prev?.updatedAt) || now;
  const hours = Math.max(0, Math.min(72, (now - prevAt) / HOUR_MS));

  let ep = Number(prev?.ep) || 0;
  let ea = Number(prev?.ea) || 0;
  let ed = Number(prev?.ed) || 0;
  let mp = Number(prev?.mp) || 0;
  let ma = Number(prev?.ma) || 0;
  let md = Number(prev?.md) || 0;
  let sleepPressure = clamp(prev?.sleepPressure ?? 0.25, 0, 1);
  let socialBattery = clamp(prev?.socialBattery ?? 80, 0, 100);

  if (hours > 0) {
    // 负向 P 回稳更快（1.6x）
    const fastDecayPos = Math.pow(0.5, hours / PAD_FAST_HALF_LIFE_HOURS);
    const fastDecayNeg = Math.pow(0.5, (hours * 1.6) / PAD_FAST_HALF_LIFE_HOURS);
    const slowDecayPos = Math.pow(0.5, hours / PAD_SLOW_HALF_LIFE_HOURS);
    const slowDecayNeg = Math.pow(0.5, (hours * 1.6) / PAD_SLOW_HALF_LIFE_HOURS);

    ep *= ep < 0 ? fastDecayNeg : fastDecayPos;
    ea *= fastDecayPos;
    ed *= fastDecayPos;

    mp *= mp < 0 ? slowDecayNeg : slowDecayPos;
    ma *= slowDecayPos;
    md *= slowDecayPos;

    // 睡眠压力 S 与社交电量 B 的自然演进
    if (sleeping) {
      sleepPressure = clamp(sleepPressure - 0.16 * hours, 0.05, 1.0);
      socialBattery = clamp(socialBattery + 18 * hours, 0, 100);
    } else {
      sleepPressure = clamp(sleepPressure + 0.045 * hours, 0.05, 0.95);
      socialBattery = clamp(socialBattery + 9 * hours, 0, 100);
    }
  }

  const p = round3(clamp(base.p + mp + ep, PAD_PLEASURE_FLOOR, PAD_PLEASURE_CEIL));
  const a = round3(clamp(base.a + ma + ea, -1.0, 1.0));
  const d = round3(clamp(base.d + md + ed, -1.0, 1.0));

  // 向下兼容旧版 0~100 刻度
  const compatMood = round1(clamp((p + 1) * 50, 0, 100));
  // 旧兼容估值曾混入 40% 社交电量。仅无主精力数据时保留独立的压力换算，不用于判困。
  const compatEnergy = round1((1 - sleepPressure) * 100);
  const quadrant = classifyPadQuadrant({ p, a, d, socialBattery, sleepPressure });

  return {
    p, a, d,
    ep: round3(ep), ea: round3(ea), ed: round3(ed),
    mp: round3(mp), ma: round3(ma), md: round3(md),
    sleepPressure: round3(sleepPressure),
    socialBattery: round1(socialBattery),
    baseline: base,
    quadrant,
    compatMood,
    compatEnergy,
    sleeping,
    updatedAt: now
  };
}

/**
 * 纯函数：向 PAD 状态施加一次情绪脉冲与社交电量变化（受波动倍率与 P >= -0.55 软底线保护）。
 */
export function applyPadImpulse(state, {
  dp = 0,
  da = 0,
  dd = 0,
  dBattery = 0,
  volatility = 1.0
} = {}) {
  const vol = clamp(volatility, 0.2, 2.5);
  const base = state?.baseline || derivePersonaPadBaseline();
  const sdp = (Number(dp) || 0) * vol;
  const sda = (Number(da) || 0) * vol;
  const sdd = (Number(dd) || 0) * vol;

  // 70% 进快情绪脉冲 Et，30% 沉淀到慢心境 Mt
  let ep = clamp((Number(state?.ep) || 0) + sdp * 0.7, -0.75, 0.75);
  let ea = clamp((Number(state?.ea) || 0) + sda * 0.7, -0.8, 0.8);
  let ed = clamp((Number(state?.ed) || 0) + sdd * 0.7, -0.7, 0.7);
  let mp = clamp((Number(state?.mp) || 0) + sdp * 0.3, -0.55, 0.55);
  let ma = clamp((Number(state?.ma) || 0) + sda * 0.3, -0.5, 0.5);
  let md = clamp((Number(state?.md) || 0) + sdd * 0.3, -0.5, 0.5);

  // 强制满足 P >= -0.55 软底线（回压 ep/mp 防止内部超跌）
  const rawP = base.p + mp + ep;
  if (rawP < PAD_PLEASURE_FLOOR) {
    const excess = PAD_PLEASURE_FLOOR - rawP;
    ep += excess;
  }

  const socialBattery = clamp((Number(state?.socialBattery ?? 80)) + (Number(dBattery) || 0), 0, 100);
  const sleepPressure = clamp(Number(state?.sleepPressure ?? 0.25), 0, 1);
  const p = round3(clamp(base.p + mp + ep, PAD_PLEASURE_FLOOR, PAD_PLEASURE_CEIL));
  const a = round3(clamp(base.a + ma + ea, -1.0, 1.0));
  const d = round3(clamp(base.d + md + ed, -1.0, 1.0));
  const quadrant = classifyPadQuadrant({ p, a, d, socialBattery, sleepPressure });

  return {
    ...state,
    p, a, d,
    ep: round3(ep), ea: round3(ea), ed: round3(ed),
    mp: round3(mp), ma: round3(ma), md: round3(md),
    socialBattery: round1(socialBattery),
    sleepPressure: round3(sleepPressure),
    quadrant,
    compatMood: round1(clamp((p + 1) * 50, 0, 100)),
    compatEnergy: round1((1 - sleepPressure) * 100)
  };
}

/**
 * 纯函数：计算 P1 拍板的 3 项非提示词硬调制 + 低电量可调百分比乘算。
 * - P1-Q1：低电量(B < 25)按用户设定群概率 × (lowBatteryReplyPercent / 100) 乘算，25..45 平滑过渡；同时减少闲聊。
 * - P1-Q2：仅调制 ① maxBubbles/maxChars、② delayScale、③ tempDelta（严肃场景自动熔断归零）。
 *          不压制贴表情/发梗图权重。
 */
export function computePadModulation(padState, {
  energy = padState?.energy,
  moodCfg = null,
  serious = false,
  isPrivate = false
} = {}) {
  const cfg = moodCfg || getConfig()?.moodEngine || {};
  const p = clamp(padState?.p ?? 0.12, PAD_PLEASURE_FLOOR, PAD_PLEASURE_CEIL);
  const a = clamp(padState?.a ?? 0, -1, 1);
  const battery = clamp(padState?.socialBattery ?? 80, 0, 100);
  const tired = lowEnergy(energy);

  // 低电量回复倍率（默认 50%，允许用户调为 0–100% 任意百分比）
  const lowPct = clamp(
    Number.isFinite(Number(cfg.lowBatteryReplyPercent)) ? Number(cfg.lowBatteryReplyPercent) : 50,
    0,
    100
  );
  const lowFactor = lowPct / 100;

  let participationFactor = 1.0;
  let batteryTier = 'normal';
  if (battery < 25) {
    batteryTier = 'low';
    if (!isPrivate && !serious && cfg.affectParticipation !== false) {
      participationFactor = lowFactor;
    }
  } else if (battery < 45) {
    batteryTier = 'saving';
    if (!isPrivate && !serious && cfg.affectParticipation !== false) {
      const ratio = (battery - 25) / 20; // 0..1
      participationFactor = lowFactor + (1 - lowFactor) * ratio;
    }
  } else if (battery >= 75) {
    batteryTier = 'full';
  }
  participationFactor = Math.round(participationFactor * 100) / 100;

  // 严肃/技术求助场景硬熔断：立刻恢复清晰耐心，不犯困不敷衍不加温度
  if (serious) {
    return {
      seriousBreaker: true,
      batteryTier,
      lowBatteryReplyPercent: lowPct,
      participationFactor: 1.0,
      maxBubbles: 3,
      maxChars: 320,
      delayScale: 0.9,
      tempDelta: 0,
      styleDirective: '当前为正事/技术求助场景，已暂停情绪懒散与温度漂移，保持清晰准确耐心解答。'
    };
  }

  // ① 硬调制：气泡数与单条字数上限
  const modLenOn = cfg.hardModulateLength !== false;
  let maxBubbles = 2;
  let maxChars = 110;
  let styleDirective = '语气自然平和，正常聊天节奏。';
  if (tired || batteryTier === 'low') {
    maxBubbles = 1;
    maxChars = 55;
    styleDirective = tired
      ? '精力偏低，可以自然流露一点困意，简短回应，不必反复强调。'
      : '头脑清醒，只是不想多聊。少接话，不主动开新话题；有人找时精炼友好地回应，不必解释原因。';
  } else if (p <= -0.18) {
    maxBubbles = 1;
    maxChars = 65;
    styleDirective = '此刻情绪略偏低：话偏短、语气平淡克制，不硬撑卖萌，但绝不攻击或阴阳怪气群友。';
  } else if (p >= 0.22 && a >= 0.15) {
    maxBubbles = 3;
    maxChars = 150;
    styleDirective = '此刻精神饱满心情很好：表达可以更生动活泼、允许拆 2~3 条自然气泡接梗互动。';
  } else if (p >= 0.20) {
    maxBubbles = 2;
    maxChars = 125;
    styleDirective = '此刻温和惬意：语气松弛友善，自然接话。';
  }
  if (!modLenOn) {
    maxBubbles = 3;
    maxChars = 200;
  }

  // ② 硬调制：拟人打字与阅读延迟系数
  const modDelayOn = cfg.hardModulateDelay !== false;
  let delayScale = 1.0;
  if (modDelayOn) {
    if (tired || batteryTier === 'low') delayScale = 1.28;
    else if (a >= 0.25) delayScale = 0.84;
    else if (a <= -0.20) delayScale = 1.16;
  }
  delayScale = Math.round(delayScale * 100) / 100;

  // ③ 硬调制：模型采样温度微调（仅开心/高唤醒小幅上浮 +0.08~0.12，绝不失控）
  const modTempOn = cfg.hardModulateTemp !== false;
  let tempDelta = 0;
  if (modTempOn) {
    if (p >= 0.25 && a >= 0.12 && batteryTier !== 'low') {
      tempDelta = Math.min(0.12, Math.round((0.08 + p * 0.04) * 100) / 100);
    } else if (p <= -0.20 || batteryTier === 'low') {
      tempDelta = -0.05;
    }
  }

  return {
    seriousBreaker: false,
    batteryTier,
    lowBatteryReplyPercent: lowPct,
    participationFactor,
    maxBubbles,
    maxChars,
    delayScale,
    tempDelta,
    styleDirective
  };
}

// ── SQLite 持久化（共用 mood.sqlite，新增独立 pad_state 表，零破坏老表） ──

function openPadDb(dataDir) {
  const dir = String(dataDir || '').trim();
  if (!dir) return null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(dir, DB_NAME));
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA busy_timeout=3000');
    db.exec(`
      CREATE TABLE IF NOT EXISTS pad_state (
        scope          TEXT PRIMARY KEY,
        ep             REAL NOT NULL DEFAULT 0,
        ea             REAL NOT NULL DEFAULT 0,
        ed             REAL NOT NULL DEFAULT 0,
        mp             REAL NOT NULL DEFAULT 0,
        ma             REAL NOT NULL DEFAULT 0,
        md             REAL NOT NULL DEFAULT 0,
        sleep_pressure REAL NOT NULL DEFAULT 0.25,
        social_battery REAL NOT NULL DEFAULT 80,
        updated_at     INTEGER NOT NULL
      );
    `);
    return db;
  } catch {
    return null;
  }
}

export function readCurrentPad(dataDir, { sleeping = false, now = Date.now(), personaCfg = null, moodCfg = null } = {}) {
  const base = derivePersonaPadBaseline(personaCfg, moodCfg);
  const db = openPadDb(dataDir);
  if (!db) {
    return advancePadState({ updatedAt: now }, { now, sleeping, baseline: base });
  }
  try {
    const row = db.prepare("SELECT * FROM pad_state WHERE scope = 'global'").get();
    if (!row) {
      return advancePadState({ updatedAt: now }, { now, sleeping, baseline: base });
    }
    return advancePadState({
      ep: Number(row.ep) || 0,
      ea: Number(row.ea) || 0,
      ed: Number(row.ed) || 0,
      mp: Number(row.mp) || 0,
      ma: Number(row.ma) || 0,
      md: Number(row.md) || 0,
      sleepPressure: Number(row.sleep_pressure),
      socialBattery: Number(row.social_battery),
      updatedAt: Number(row.updated_at) || now
    }, { now, sleeping, baseline: base });
  } catch {
    return advancePadState({ updatedAt: now }, { now, sleeping, baseline: base });
  } finally {
    try { db.close(); } catch {}
  }
}

export function updatePadState(dataDir, {
  dp = 0,
  da = 0,
  dd = 0,
  dBattery = 0,
  sleeping = false,
  now = Date.now(),
  personaCfg = null,
  moodCfg = null
} = {}) {
  const cfg = moodCfg || getConfig()?.moodEngine || {};
  const volatility = Number.isFinite(Number(cfg.padVolatility)) ? Number(cfg.padVolatility) : 1.0;
  const cur = readCurrentPad(dataDir, { sleeping, now, personaCfg, moodCfg: cfg });
  const next = applyPadImpulse(cur, { dp, da, dd, dBattery, volatility });
  const db = openPadDb(dataDir);
  if (db) {
    try {
      db.prepare(`
        INSERT INTO pad_state (scope, ep, ea, ed, mp, ma, md, sleep_pressure, social_battery, updated_at)
        VALUES ('global', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope) DO UPDATE SET
          ep=excluded.ep, ea=excluded.ea, ed=excluded.ed,
          mp=excluded.mp, ma=excluded.ma, md=excluded.md,
          sleep_pressure=excluded.sleep_pressure, social_battery=excluded.social_battery,
          updated_at=excluded.updated_at
      `).run(next.ep, next.ea, next.ed, next.mp, next.ma, next.md, next.sleepPressure, next.socialBattery, now);
    } catch { /* ignore */ } finally {
      try { db.close(); } catch {}
    }
  }
  return next;
}

/**
 * 聊天互动后记录社交电量消耗/回电：
 * - 群聊发言/互动耗电（默认每轮 -3.2 ~ -6.0）；
 * - 私聊熟人少量回电（+1.5），私聊普通对象微耗（-0.8）。
 */
export function recordSocialInteraction(dataDir, {
  chatKey = '',
  isPrivate = false,
  msgCount = 1,
  intimacyScore = 50,
  sleeping = false,
  now = Date.now()
} = {}) {
  const n = Math.max(1, Math.min(6, Number(msgCount) || 1));
  let dBattery = 0;
  let da = 0;
  if (isPrivate || String(chatKey).startsWith('private:')) {
    dBattery = intimacyScore >= 45 ? 1.5 : -0.8;
    da = 0.03;
  } else {
    dBattery = -(2.8 + n * 0.9);
    da = 0.05;
  }
  return updatePadState(dataDir, { dBattery, da, sleeping, now });
}

/** 将旧版 mood-engine 的 18 类事件与数值 delta 平滑映射为 PAD 脉冲。 */
export function mapLegacyDeltaToPad({ dMood = 0, dEnergy = 0, kind = '' } = {}) {
  const dp = clamp((Number(dMood) || 0) / 30, -0.45, 0.45);
  let da = 0;
  let dd = 0;
  const k = String(kind || '').toLowerCase();
  if (/(humor|praise|defend|share)/.test(k)) { da = 0.16; dd = 0.08; }
  else if (/(care|deep_talk|help)/.test(k)) { da = 0.04; dd = 0.06; }
  else if (/(insult|troll|harass|politics)/.test(k)) { da = 0.22; dd = -0.10; }
  else if (/(spam|annoy|ignore)/.test(k)) { da = 0.08; dd = -0.06; }
  else if (Math.abs(dp) > 0.05) { da = Math.abs(dp) * 0.35; }
  const dBattery = clamp((Number(dEnergy) || 0) * 0.7, -12, 12);
  return { dp, da, dd, dBattery };
}
