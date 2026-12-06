// [layer: runtime-core] 跨端共享行为场景预设（以用户手机实机配置为「日常群友」默认模板）
// 供 Android / Desktop / Linux Web UI / 一键部署向导统一消费，且支持自定义预设另存与脱敏导入导出。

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
  'send.maxPerMinute',
  'send.maxPerHour',
  'send.globalMaxPerMinute',
  'send.globalMaxPerHour',
  'send.minimumWriteIntervalMs',
  'send.writeJitterMaxMs',
  'send.maxWritePaceWaitMs',
  'send.typingIndicator',
  'antiRisk',
  'humanize',
  'proactive',
  'groupDynamics.enabled',
  'sticker.enabled',
  'sticker.encourage',
  'sticker.promptMaxStickers',
  'sticker.minMatchScore',
  'messageTypes',
  'memory.consolidateEnabled',
  'livingMemory.enabled',
  'livingMemory.shadowSemantic',
  'livingMemory.allowPrivate',
  'livingMemory.allowGlobal',
  'moodEngine.enabled',
  'moodEngine.affectParticipation',
  'intimacy.scoring.enabled',
  'webSearch.enabled',
  'webSearch.provider',
  'admin.sendErrorsToAdmin',
  'groupDigest.enabled',
  'dailyMoments.enabled',
  'qzoneInteractions.enabled',
]);

export const BUILTIN_BEHAVIOR_PRESETS = Object.freeze([
  {
    id: 'daily-friend',
    name: '日常群友（默认）',
    badge: '推荐',
    description: '自然群友陪伴基线：5% 随机接话、3 气泡短句、适度主动发言、完整记忆与稳妥防风控、免密免费搜索。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'daily-friend',
      store: { contextSliderPos: 5, contextTier: 3, randomPercent: 5, unifiedTier: false },
      groupDefaults: { replySliderPos: 5, mentionCooldownSec: 60, pokeCooldownSec: 60, proactiveEnabled: true },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 0, maxBubbles: 3, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'low' },
      send: { minGapMs: 1000, maxGapMs: 3000, maxPerMinute: 10, maxPerHour: 1000, globalMaxPerMinute: 10, globalMaxPerHour: 1000, minimumWriteIntervalMs: 850, writeJitterMaxMs: 950, maxWritePaceWaitMs: 30000, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true }, sleepPresence: { enabled: true, sleepStart: '00:00', sleepEnd: '07:00' }, coldStartHours: 48 },
      humanize: { enabled: true, preset: 'active', shape: { enabled: true, maxBubbles: 3, maxChars: 60 }, memeUse: { level: 'heavy' }, replyDelay: { enabled: true, minMs: 500, maxMs: 1800, perCharMs: 12, capMs: 8000 } },
      proactive: { enabled: true, groupEnabled: true, privateEnabled: false, probability: 0.2, dailyCapPerChat: 1, minGroupIntimacy: 45, followUpEnabled: true, selfWakeEnabled: true },
      groupDynamics: { enabled: true },
      sticker: { enabled: true, encourage: true, promptMaxStickers: 10, minMatchScore: 0.35 },
      messageTypes: { images: true, videoFrames: true, expandForward: true },
      memory: { consolidateEnabled: true },
      livingMemory: { enabled: true, mode: 'active', shadowSemantic: true, allowPrivate: true, allowGlobal: true },
      moodEngine: { enabled: true, affectParticipation: true },
      intimacy: { scoring: { enabled: true } },
      webSearch: { enabled: true, provider: 'free' },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
  {
    id: 'quiet-assistant',
    name: '安静问答助手',
    badge: '省 Token',
    description: '仅在被 @、私聊或命中关键词时回复，不主动插话，整段清晰回答，适合工具群与学习群。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'quiet-assistant',
      store: { contextSliderPos: 0, contextTier: 1, randomPercent: 0, unifiedTier: false },
      groupDefaults: { replySliderPos: 0, mentionCooldownSec: 15, pokeCooldownSec: 60, proactiveEnabled: false },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 0, maxBubbles: 1, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'low' },
      send: { minGapMs: 800, maxGapMs: 1800, maxPerMinute: 10, maxPerHour: 1000, globalMaxPerMinute: 10, globalMaxPerHour: 1000, minimumWriteIntervalMs: 850, writeJitterMaxMs: 950, maxWritePaceWaitMs: 30000, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true }, sleepPresence: { enabled: true, sleepStart: '00:00', sleepEnd: '07:00' } },
      humanize: { enabled: false, preset: 'quiet', shape: { enabled: false, maxBubbles: 1, maxChars: 400 }, memeUse: { level: 'off' } },
      proactive: { enabled: false, groupEnabled: false, privateEnabled: false, probability: 0, dailyCapPerChat: 0, followUpEnabled: false, selfWakeEnabled: false },
      groupDynamics: { enabled: false },
      sticker: { enabled: false, encourage: false },
      messageTypes: { images: true, videoFrames: false, expandForward: true },
      memory: { consolidateEnabled: true },
      livingMemory: { enabled: false },
      moodEngine: { enabled: false, affectParticipation: false },
      intimacy: { scoring: { enabled: false } },
      webSearch: { enabled: true, provider: 'free' },
      admin: { sendErrorsToAdmin: false },
      groupDigest: { enabled: false },
      dailyMoments: { enabled: false },
      qzoneInteractions: { enabled: false },
    },
  },
  {
    id: 'active-companion',
    name: '活跃整活 / 深度陪伴',
    badge: '高活跃',
    description: '更高随机接话率（18%）、短句多气泡、开启主动开话题/心情/亲密度/表情包与多模态看视频，适合熟人小群。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'active-companion',
      store: { contextSliderPos: 18, contextTier: 3, randomPercent: 18, unifiedTier: false },
      groupDefaults: { replySliderPos: 18, mentionCooldownSec: 15, pokeCooldownSec: 30, proactiveEnabled: true },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 300, cooldownSec: 0, maxBubbles: 4, proactiveEnabled: true, autoReadReceipt: true },
      persona: { participation: 'high' },
      send: { minGapMs: 800, maxGapMs: 2400, maxPerMinute: 10, maxPerHour: 1000, globalMaxPerMinute: 10, globalMaxPerHour: 1000, minimumWriteIntervalMs: 850, writeJitterMaxMs: 950, maxWritePaceWaitMs: 30000, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true }, sleepPresence: { enabled: true, sleepStart: '00:00', sleepEnd: '07:00' } },
      humanize: { enabled: true, preset: 'companion', shape: { enabled: true, maxBubbles: 4, maxChars: 55 }, memeUse: { level: 'heavy' } },
      proactive: { enabled: true, groupEnabled: true, privateEnabled: true, probability: 0.35, dailyCapPerChat: 3, minGroupIntimacy: 25, followUpEnabled: true, selfWakeEnabled: true },
      groupDynamics: { enabled: true },
      sticker: { enabled: true, encourage: true, promptMaxStickers: 12, minMatchScore: 0.3 },
      messageTypes: { images: true, videoFrames: true, expandForward: true },
      memory: { consolidateEnabled: true },
      livingMemory: { enabled: true, mode: 'active', shadowSemantic: true, allowPrivate: true, allowGlobal: true },
      moodEngine: { enabled: true, affectParticipation: true },
      intimacy: { scoring: { enabled: true } },
      webSearch: { enabled: true, provider: 'free' },
      admin: { sendErrorsToAdmin: false },
    },
  },
  {
    id: 'minimal-safe',
    name: '极简防风控 / 省钱挂机',
    badge: '最稳',
    description: '严格防风控与最低 Token 消耗：极低接话率、拉长打字间隔、关闭主动发言与后台整理子系统。',
    patch: {
      runtime: { mode: 'active', paused: false },
      behaviorPreset: 'minimal-safe',
      store: { contextSliderPos: 1, contextTier: 3, randomPercent: 1, unifiedTier: false },
      groupDefaults: { replySliderPos: 1, mentionCooldownSec: 60, pokeCooldownSec: 90, proactiveEnabled: false },
      privateChat: { enabled: true, replyMode: 'always', directWakeDelayMs: 500, cooldownSec: 5, maxBubbles: 2, proactiveEnabled: false, autoReadReceipt: true },
      persona: { participation: 'low' },
      send: { minGapMs: 1500, maxGapMs: 4000, maxPerMinute: 6, maxPerHour: 240, globalMaxPerMinute: 6, globalMaxPerHour: 240, minimumWriteIntervalMs: 1000, writeJitterMaxMs: 1200, maxWritePaceWaitMs: 30000, typingIndicator: true },
      antiRisk: { enabled: true, autoReadReceipt: { enabled: true }, sleepPresence: { enabled: true, sleepStart: '00:00', sleepEnd: '07:00' }, coldStartHours: 48 },
      humanize: { enabled: true, preset: 'natural', shape: { enabled: true, maxBubbles: 2, maxChars: 80 }, memeUse: { level: 'light' } },
      proactive: { enabled: false, groupEnabled: false, privateEnabled: false, probability: 0, dailyCapPerChat: 0, followUpEnabled: false, selfWakeEnabled: false },
      groupDynamics: { enabled: false },
      sticker: { enabled: false, encourage: false },
      messageTypes: { images: true, videoFrames: false, expandForward: false },
      memory: { consolidateEnabled: false },
      livingMemory: { enabled: false },
      moodEngine: { enabled: false, affectParticipation: false },
      intimacy: { scoring: { enabled: false } },
      webSearch: { enabled: false, provider: 'free' },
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

/** 将指定内置或自定义场景预设安全合并到配置对象中（绝不触碰 API Key / 白名单 / 管理员 / 人设正文）。 */
export function applyBehaviorPreset(config, presetId, customPresets = []) {
  const list = [...BUILTIN_BEHAVIOR_PRESETS, ...(Array.isArray(customPresets) ? customPresets : [])];
  const found = list.find((p) => p && p.id === presetId);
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
