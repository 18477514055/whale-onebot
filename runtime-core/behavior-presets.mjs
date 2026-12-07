// [layer: runtime-core] 跨端共享 5 档递进行为场景预设（覆盖纯新手起步到多个 2000 人大群进阶）
// 供 Android / Desktop / Linux Web UI / 一键部署向导统一消费，支持别名兼容、自定义另存与脱敏导入导出。

export const BEHAVIOR_PRESET_KEYS = Object.freeze([
  'runtime.mode',
  'store.contextSliderPos',
  'store.contextTier',
  'store.randomPercent',
  'store.unifiedTier',
  'groupDefaults',
  'privateChat',
  'persona.participation',
  'send.minGapMs',
  'send.maxGapMs',
  'send.byLengthMs',
  'send.maxPerMinute',
  'send.maxPerHour',
  'send.globalMaxPerMinute',
  'send.globalMaxPerHour',
  'send.minimumWriteIntervalMs',
  'send.writeJitterMaxMs',
  'send.maxWritePaceWaitMs',
  'send.lightStateMaxPerGroup5Min',
  'send.typingIndicator',
  'antiRisk',
  'pacing',
  'humanize',
  'proactive',
  'groupDynamics.enabled',
  'groupDynamics.reactionOnlyEnabled',
  'groupDynamics.reactionOnlyChance',
  'groupDynamics.backchannelEnabled',
  'groupDynamics.backchannelChance',
  'sticker.enabled',
  'sticker.autoCollect',
  'sticker.encourage',
  'sticker.promptMaxStickers',
  'sticker.minMatchScore',
  'messageTypes',
  'memory.consolidateEnabled',
  'memory.visibility',
  'workingMemory.hidePrivateInGroup',
  'livingMemory.enabled',
  'livingMemory.mode',
  'livingMemory.shadowSemantic',
  'livingMemory.allowPrivate',
  'livingMemory.allowGlobal',
  'moodEngine.enabled',
  'moodEngine.affectParticipation',
  'intimacy.scoring.enabled',
  'moderation.enabled',
  'webSearch.enabled',
  'webSearch.provider',
  'api.budget',
  'admin.sendErrorsToAdmin',
  'groupDigest.enabled',
  'dailyMoments.enabled',
  'qzoneInteractions.enabled',
]);

// 旧预设 ID 兼容别名，避免已有配置或旧 UI 引用失效
export const PRESET_ID_ALIASES = Object.freeze({
  'minimal-safe': 'starter-safe',
  'quiet-assistant': 'quiet-tool',
  'daily-friend': 'daily-balanced',
  'active-companion': 'companion-rich',
});

export const BUILTIN_BEHAVIOR_PRESETS = Object.freeze([
  {
    id: 'starter-safe',
    name: '纯新手安全起步',
    badge: '新号必选',
    description: '前 48~72h 冷启动安全垫：仅回 @/私聊、全局 5/分·60/时、关主动/表情包/群管与空间互动、每日预算 ¥5 护栏。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'starter-safe',
      store: { contextSliderPos: 0, contextTier: 1, randomPercent: 0, unifiedTier: true },
      groupDefaults: { replySliderPos: 0, randomPercent: 0, mentionCooldownSec: 90, pokeCooldownSec: 120, replyCooldownSec: 0, proactiveEnabled: false },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 600, cooldownSec: 5, replyCooldownSec: 5, maxBubbles: 2, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'low' },
      send: { minGapMs: 1800, maxGapMs: 4200, byLengthMs: 25, maxPerMinute: 4, maxPerHour: 50, globalMaxPerMinute: 5, globalMaxPerHour: 60, minimumWriteIntervalMs: 1200, writeJitterMaxMs: 1400, maxWritePaceWaitMs: 30000, lightStateMaxPerGroup5Min: 6, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true, silentAbsorbProb: 0.2 }, sleepPresence: { enabled: true }, coldStartHours: 72, highRiskWriteMinGapMs: 5000, highRiskDailyCap: 5 },
      pacing: { enabled: false, scope: 'group', instantOnMention: true, defaultWakeMinutes: 20, minWakeMinutes: 5, maxSilenceMinutes: 45 },
      humanize: { enabled: true, preset: 'natural', shape: { enabled: true, maxBubbles: 2, maxChars: 90 }, memeUse: { level: 'off' }, replyDelay: { enabled: true, minMs: 1000, maxMs: 2800, perCharMs: 18, capMs: 9000 } },
      proactive: { enabled: false, groupEnabled: false, privateEnabled: false, probability: 0, dailyCapPerChat: 1, minGroupIntimacy: 45, followUpEnabled: false, selfWakeEnabled: false, careEnabled: false, interestShareEnabled: false },
      groupDynamics: { enabled: false, reactionOnlyEnabled: false, reactionOnlyChance: 0, backchannelEnabled: false, backchannelChance: 0 },
      sticker: { enabled: false, autoCollect: false, encourage: 0, promptMaxStickers: 0, minMatchScore: 0.4 },
      messageTypes: { images: true, videoFrames: false, expandForward: false },
      memory: { consolidateEnabled: false, visibility: { mode: 'perChat', hidePrivateInGroup: true } },
      workingMemory: { hidePrivateInGroup: true },
      livingMemory: { enabled: false, mode: 'shadow', shadowSemantic: false, allowPrivate: true, allowGlobal: false },
      moodEngine: { enabled: false, affectParticipation: false },
      intimacy: { scoring: { enabled: false } },
      moderation: { enabled: false, actions: { ban: false, kick: false, recall: false, admin: false } },
      webSearch: { enabled: false, provider: 'free' },
      api: { budget: { enabled: true, dailyYuan: 5, onExceed: 'degrade', notify: true } },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
  {
    id: 'quiet-tool',
    name: '安静问答工具助手',
    badge: '省 Token',
    description: '仅在被 @、私聊或命中关键词时整段清晰回复，不插话不刷梗；全局 8/分·120/时，开免费联网搜索，适合技术/学习群。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'quiet-tool',
      store: { contextSliderPos: 0, contextTier: 1, randomPercent: 0, unifiedTier: false },
      groupDefaults: { replySliderPos: 0, randomPercent: 0, mentionCooldownSec: 20, pokeCooldownSec: 60, replyCooldownSec: 0, proactiveEnabled: false },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 2, replyCooldownSec: 2, maxBubbles: 1, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'low' },
      send: { minGapMs: 1000, maxGapMs: 2200, byLengthMs: 15, maxPerMinute: 6, maxPerHour: 90, globalMaxPerMinute: 8, globalMaxPerHour: 120, minimumWriteIntervalMs: 900, writeJitterMaxMs: 1000, maxWritePaceWaitMs: 30000, lightStateMaxPerGroup5Min: 8, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true, silentAbsorbProb: 0.25 }, sleepPresence: { enabled: true }, coldStartHours: 48, highRiskWriteMinGapMs: 3500, highRiskDailyCap: 10 },
      pacing: { enabled: false, scope: 'group', instantOnMention: true, defaultWakeMinutes: 20, minWakeMinutes: 5, maxSilenceMinutes: 45 },
      humanize: { enabled: false, preset: 'quiet', shape: { enabled: false, maxBubbles: 1, maxChars: 500 }, memeUse: { level: 'off' }, replyDelay: { enabled: true, minMs: 600, maxMs: 1600, perCharMs: 10, capMs: 6000 } },
      proactive: { enabled: false, groupEnabled: false, privateEnabled: false, probability: 0, dailyCapPerChat: 1, minGroupIntimacy: 45, followUpEnabled: false, selfWakeEnabled: false, careEnabled: false, interestShareEnabled: false },
      groupDynamics: { enabled: true, reactionOnlyEnabled: false, reactionOnlyChance: 0, backchannelEnabled: false, backchannelChance: 0 },
      sticker: { enabled: false, autoCollect: false, encourage: 0, promptMaxStickers: 0, minMatchScore: 0.4 },
      messageTypes: { images: true, videoFrames: false, expandForward: true },
      memory: { consolidateEnabled: true, visibility: { mode: 'perChat', hidePrivateInGroup: true } },
      workingMemory: { hidePrivateInGroup: true },
      livingMemory: { enabled: false, mode: 'shadow', shadowSemantic: false, allowPrivate: true, allowGlobal: false },
      moodEngine: { enabled: false, affectParticipation: false },
      intimacy: { scoring: { enabled: false } },
      moderation: { enabled: false, actions: { ban: false, kick: false, recall: false, admin: false } },
      webSearch: { enabled: true, provider: 'free' },
      api: { budget: { enabled: true, dailyYuan: 10, onExceed: 'degrade', notify: true } },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
  {
    id: 'daily-balanced',
    name: '日常轻量群友（推荐主力）',
    badge: '推荐',
    description: '5% 自然接话、3 气泡短句、全局 10/分·180/时（单群 6/分·80/时）、完整记忆+私聊不穿群、情绪与免密免费搜索全开。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'daily-balanced',
      store: { contextSliderPos: 5, contextTier: 3, randomPercent: 5, unifiedTier: false },
      groupDefaults: { replySliderPos: 5, randomPercent: 5, mentionCooldownSec: 60, pokeCooldownSec: 60, replyCooldownSec: 0, proactiveEnabled: true },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 0, replyCooldownSec: 0, maxBubbles: 3, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'low' },
      send: { minGapMs: 1100, maxGapMs: 3200, byLengthMs: 20, maxPerMinute: 6, maxPerHour: 80, globalMaxPerMinute: 10, globalMaxPerHour: 180, minimumWriteIntervalMs: 850, writeJitterMaxMs: 950, maxWritePaceWaitMs: 30000, lightStateMaxPerGroup5Min: 12, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true, silentAbsorbProb: 0.35 }, sleepPresence: { enabled: true }, coldStartHours: 48, highRiskWriteMinGapMs: 3000, highRiskDailyCap: 15 },
      pacing: { enabled: false, scope: 'group', instantOnMention: true, defaultWakeMinutes: 20, minWakeMinutes: 5, maxSilenceMinutes: 45 },
      humanize: { enabled: true, preset: 'active', shape: { enabled: true, maxBubbles: 3, maxChars: 60 }, memeUse: { level: 'normal' }, replyDelay: { enabled: true, minMs: 600, maxMs: 2000, perCharMs: 14, capMs: 8000 } },
      proactive: { enabled: true, groupEnabled: true, privateEnabled: false, probability: 0.15, dailyCapPerChat: 1, minGroupIntimacy: 45, followUpEnabled: true, selfWakeEnabled: true, careEnabled: true, interestShareEnabled: false },
      groupDynamics: { enabled: true, reactionOnlyEnabled: true, reactionOnlyChance: 20, backchannelEnabled: true, backchannelChance: 15 },
      sticker: { enabled: true, autoCollect: true, encourage: 1, promptMaxStickers: 8, minMatchScore: 0.35 },
      messageTypes: { images: true, videoFrames: true, expandForward: true },
      memory: { consolidateEnabled: true, visibility: { mode: 'global', hidePrivateInGroup: true } },
      workingMemory: { hidePrivateInGroup: true },
      livingMemory: { enabled: true, mode: 'active', shadowSemantic: false, allowPrivate: true, allowGlobal: true },
      moodEngine: { enabled: true, affectParticipation: true },
      intimacy: { scoring: { enabled: true } },
      moderation: { enabled: false, actions: { ban: false, kick: false, recall: false, admin: false } },
      webSearch: { enabled: true, provider: 'free' },
      api: { budget: { enabled: true, dailyYuan: 15, onExceed: 'degrade', notify: true } },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
  {
    id: 'companion-rich',
    name: '熟人深度陪伴',
    badge: '高活跃',
    description: '12% 随机接话、4 气泡短句、全局 10/分·240/时（单群 8/分·120/时）、开熟人牵挂与完整认知记忆/表情包，适合稳定熟人小群。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'companion-rich',
      store: { contextSliderPos: 12, contextTier: 3, randomPercent: 12, unifiedTier: false },
      groupDefaults: { replySliderPos: 12, randomPercent: 12, mentionCooldownSec: 20, pokeCooldownSec: 45, replyCooldownSec: 0, proactiveEnabled: true },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 0, replyCooldownSec: 0, maxBubbles: 4, proactiveEnabled: true, autoReadReceipt: true },
      persona: { participation: 'medium' },
      send: { minGapMs: 900, maxGapMs: 2600, byLengthMs: 18, maxPerMinute: 8, maxPerHour: 120, globalMaxPerMinute: 10, globalMaxPerHour: 240, minimumWriteIntervalMs: 850, writeJitterMaxMs: 950, maxWritePaceWaitMs: 30000, lightStateMaxPerGroup5Min: 12, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true, silentAbsorbProb: 0.4 }, sleepPresence: { enabled: true }, coldStartHours: 48, highRiskWriteMinGapMs: 3000, highRiskDailyCap: 15 },
      pacing: { enabled: false, scope: 'group', instantOnMention: true, defaultWakeMinutes: 20, minWakeMinutes: 5, maxSilenceMinutes: 45 },
      humanize: { enabled: true, preset: 'companion', shape: { enabled: true, maxBubbles: 4, maxChars: 55 }, memeUse: { level: 'heavy' }, replyDelay: { enabled: true, minMs: 500, maxMs: 1800, perCharMs: 12, capMs: 8000 } },
      proactive: { enabled: true, groupEnabled: true, privateEnabled: true, probability: 0.25, dailyCapPerChat: 2, minGroupIntimacy: 30, followUpEnabled: true, selfWakeEnabled: true, careEnabled: true, interestShareEnabled: true },
      groupDynamics: { enabled: true, reactionOnlyEnabled: true, reactionOnlyChance: 30, backchannelEnabled: true, backchannelChance: 20 },
      sticker: { enabled: true, autoCollect: true, encourage: 2, promptMaxStickers: 12, minMatchScore: 0.3 },
      messageTypes: { images: true, videoFrames: true, expandForward: true },
      memory: { consolidateEnabled: true, visibility: { mode: 'global', hidePrivateInGroup: true } },
      workingMemory: { hidePrivateInGroup: true },
      livingMemory: { enabled: true, mode: 'active', shadowSemantic: false, allowPrivate: true, allowGlobal: true },
      moodEngine: { enabled: true, affectParticipation: true },
      intimacy: { scoring: { enabled: true } },
      moderation: { enabled: false, actions: { ban: false, kick: false, recall: false, admin: false } },
      webSearch: { enabled: true, provider: 'free' },
      api: { budget: { enabled: true, dailyYuan: 25, onExceed: 'degrade', notify: true } },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
  {
    id: 'multi-group-pro',
    name: '多群大群进阶运营',
    badge: '千人大群',
    description: '专为多个 2000 人大群与几百人大群打造：全局 15/分·360/时、单群 8/分·100/时、开启自主节奏错峰与大群状态写限频防风暴。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'multi-group-pro',
      store: { contextSliderPos: 8, contextTier: 3, randomPercent: 8, unifiedTier: false },
      groupDefaults: { replySliderPos: 8, randomPercent: 8, mentionCooldownSec: 30, pokeCooldownSec: 60, replyCooldownSec: 0, proactiveEnabled: true },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 2, replyCooldownSec: 2, maxBubbles: 3, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'medium' },
      send: { minGapMs: 950, maxGapMs: 2800, byLengthMs: 18, maxPerMinute: 8, maxPerHour: 100, globalMaxPerMinute: 15, globalMaxPerHour: 360, minimumWriteIntervalMs: 850, writeJitterMaxMs: 1100, maxWritePaceWaitMs: 45000, lightStateMaxPerGroup5Min: 10, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true, silentAbsorbProb: 0.3 }, sleepPresence: { enabled: true }, coldStartHours: 48, highRiskWriteMinGapMs: 4000, highRiskDailyCap: 15 },
      pacing: { enabled: true, scope: 'group', instantOnMention: true, defaultWakeMinutes: 15, minWakeMinutes: 5, maxSilenceMinutes: 45 },
      humanize: { enabled: true, preset: 'active', shape: { enabled: true, maxBubbles: 3, maxChars: 65 }, memeUse: { level: 'normal' }, replyDelay: { enabled: true, minMs: 600, maxMs: 2000, perCharMs: 14, capMs: 8000 } },
      proactive: { enabled: true, groupEnabled: true, privateEnabled: false, probability: 0.2, dailyCapPerChat: 1, minGroupIntimacy: 45, followUpEnabled: false, selfWakeEnabled: true, careEnabled: true, interestShareEnabled: true },
      groupDynamics: { enabled: true, reactionOnlyEnabled: true, reactionOnlyChance: 20, backchannelEnabled: true, backchannelChance: 15 },
      sticker: { enabled: true, autoCollect: true, encourage: 1, promptMaxStickers: 10, minMatchScore: 0.35 },
      messageTypes: { images: true, videoFrames: true, expandForward: true },
      memory: { consolidateEnabled: true, visibility: { mode: 'global', hidePrivateInGroup: true } },
      workingMemory: { hidePrivateInGroup: true },
      livingMemory: { enabled: true, mode: 'active', shadowSemantic: false, allowPrivate: true, allowGlobal: true },
      moodEngine: { enabled: true, affectParticipation: true },
      intimacy: { scoring: { enabled: true } },
      moderation: { enabled: false, actions: { ban: false, kick: false, recall: false, admin: false } },
      webSearch: { enabled: true, provider: 'free' },
      api: { budget: { enabled: true, dailyYuan: 40, onExceed: 'degrade', notify: true } },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
]);

function deepMerge(target, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

function getByPath(obj, dotPath) {
  return dotPath.split('.').reduce((cur, p) => (cur && typeof cur === 'object' ? cur[p] : undefined), obj);
}

function setByPath(obj, dotPath, val) {
  const parts = dotPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = structuredClone(val);
}

export function resolvePresetId(presetId) {
  const raw = String(presetId || '').trim();
  return PRESET_ID_ALIASES[raw] || raw;
}

/** 将指定内置或自定义场景预设安全合并到配置对象中（绝不触碰 API Key / 白名单 / 管理员 / 人设正文）。 */
export function applyBehaviorPreset(config, presetId, customPresets = []) {
  const resolved = resolvePresetId(presetId);
  const list = [...BUILTIN_BEHAVIOR_PRESETS, ...(Array.isArray(customPresets) ? customPresets : [])];
  const found = list.find((p) => p && (p.id === resolved || p.id === presetId));
  if (!found || !found.patch) {
    throw new Error(`未找到场景预设：${presetId}`);
  }
  const next = deepMerge(config && typeof config === 'object' ? config : {}, found.patch);
  next.behaviorPreset = found.id;
  return next;
}

/** 从当前配置提取一份绝对不含密钥、群号、QQ号和个人人设的可分享自定义预设 JSON。 */
export function exportSanitizedPreset(config, { id, name, description = '' } = {}) {
  const cleanName = String(name || '我的自定义预设').trim().slice(0, 40) || '我的自定义预设';
  const cleanId = String(id || ('custom-' + Date.now().toString(36))).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || ('custom-' + Date.now().toString(36));
  const patch = {};
  for (const keyPath of BEHAVIOR_PRESET_KEYS) {
    const val = getByPath(config, keyPath);
    if (val !== undefined) setByPath(patch, keyPath, val);
  }
  return {
    schemaVersion: 1,
    kind: 'whale-behavior-preset',
    id: cleanId,
    name: cleanName,
    description: String(description || '从当前配置保存的自定义行为预设').trim().slice(0, 120),
    createdAt: Date.now(),
    patch,
  };
}

/** 校验并清洗导入的外部预设 JSON，严格只保留白名单行为字段，绝不注入任何密钥或白名单。 */
export function sanitizeImportedPreset(raw) {
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== 'object' || !obj.patch || typeof obj.patch !== 'object') {
    throw new Error('无效的预设格式：缺少 patch 字段');
  }
  return exportSanitizedPreset(obj.patch, {
    id: obj.id,
    name: obj.name || '导入的预设',
    description: obj.description || '',
  });
}
