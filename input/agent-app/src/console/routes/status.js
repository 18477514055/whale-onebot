// 控制台 /api/status 与用量统计路由（从 console/app.js 拆出，2026-10-31 结构整治 M3）。
// 状态聚合只做投影：数据来源（onebot/orchestrator/sessions/effects）全部注入，
// 统计函数 buildUsageStats/buildUsageBreakdown 仍留在 app.js（它们与用量缓存同处一文件）。
// 上游静态网页控制台已移除，仅保留纯 headless /api/* JSON 接口。

import {
  moodSnapshot as __localMoodSnapshot,
  moodOverview as __localMoodOverview,
  moodLog as __localMoodLog,
  nudgeMood as __localNudgeMood,
  setMoodAbsolute as __localSetMood,
  MOOD_IMPACTS as __localMoodImpacts,
  BASELINE as __localMoodBaseline,
  GLOBAL_SHARE as __localMoodGlobalShare,
  LOCAL_WEIGHT as __localMoodLocalWeight,
  LOCAL_CAP as __localMoodLocalCap,
  REGRESSION_PER_HOUR as __localMoodRegression
} from '../../features/mood-engine.js'; /*__local_mood_admin_import__*/
import { currentActivitySlice as __localLifeActivitySlice } from '../../memory/life-stream.js';

import {
  listAllFused as __localListAllFused,
  getPersonIntimacyFused as __localGetPersonIntimacyFused,
  recordEvent as __localRecordEvent,
  listEvents as __localListEvents,
  eventStats as __localEventStats,
  EVENT_KINDS as __localEventKinds,
  EVENT_INFLUENCE as __localEventInfluence,
  HALF_LIFE_DAYS as __localHalfLifeDays
} from '../../features/intimacy-fused.js';
import {
  scoringOptions as __localScoringOptions,
  listGateStates as __localListGateStates,
  resetGate as __localResetGate,
  SCORING_PROFILES as __localScoringProfiles
} from '../../features/intimacy-gate.js'; /*__local_intimacy_admin_import__*/
import { EpisodeStore as __localEpisodeStore } from '../../memory/episodes.js';
import { personMilestones as __localPersonMilestones, getPersonStatuses as __localGetPersonStatuses } from '../../memory/local-impressions.js';
import {
  getLibraryStatus as __localKbStatus,
  buildIndex as __localKbBuildIndex,
  search as __localKbSearch,
  ensureLibraryManifests as __localKbEnsureManifests
} from '../../features/knowledge-lib.js';
import { getBackgroundKbUpgrader as __localKbUpgrader } from '../../features/knowledge-upgrade.js';
import {
  getPersonProfile as __localGetPersonProfile,
  listSupersededHistory as __localListProfileSuperseded,
  restoreSupersededHistory as __localRestoreProfileSuperseded,
  PROFILE_DIMENSIONS as __localProfileDims
} from '../../memory/person-profiles.js';
import {
  impressionVectorStats as __localVectorStats,
  backfillAllImpressionVectors as __localVectorBackfill
} from '../../memory/impression-vectors.js';
import {
  importFilesToKnowledge as __localImportKb,
  enqueueMemoryImport as __localImportMemory,
  listMemoryImportJobs as __localImportJobs
} from '../../features/file-import.js';
import {
  semanticEngineStatus as __localSemanticStatus,
  offlineModelPath as __localOfflineModelPath
} from '../../core/semantic-engine.js';
import {
  normalizeActorId as __localNormActorId,
  normalizeChatKey as __localNormChatKey
} from '../../core/actor-id.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { DATA_DIR } from '../../core/config-legacy.js'; /*__local_status_deps__*/
/*__local_feed_status_import__*/
import { catalogLines as __localCatalogLines } from '../../features/local-commands-catalog.js'; /*__local_commands_catalog_import__*/
import { fetchOpencodeUsage as __localFetchOpencodeUsage } from '../../features/local-opencode-quota.js';
import { resolveApiKey as __localResolveApiKey, chatCompletionWithRetry as __localChatCompletion } from '../../llm/llm.js'; /*__local_opencode_quota_import__*/
import { todayKey } from '../../core/util.js';
import { tokenSaverEffective } from '../../core/token-saver.js';
import { budgetStatus } from '../../core/budget.js';
import { lastTraceId } from '../../core/logger.js';
import { timeControlState } from '../../core/time-control.js';
import { vendorOfConfig, resolveModelPrice, priceAt, costModeOf } from '../../pricing/model-prices.js';

export function registerStatusRoutes(router, deps = {}) {
  const json = deps.json;
  // 2026-11-05: 4 POST routes (intimacy/reset-gate, intimacy/event, mood/nudge, mood/set)
  // all use readBody / auditWrite, but this module never destructured them.
  // Same convention as upstream routes (chats/assets/memory/memes): take from deps.
  const readBody = deps.readBody;
  const auditWrite = deps.auditWrite;
  const getConfig = deps.getConfig;
  const sessions = deps.sessions;
  const onebot = deps.onebot;
  const orchestrator = deps.orchestrator;
  const incidentPilotStatus = deps.incidentPilotStatus;
  const effects = deps.effects;
  const version = deps.version;
  const getConfigConflict = deps.getConfigConflict;
  const buildUsageStats = deps.buildUsageStats;
  const buildUsageBreakdown = deps.buildUsageBreakdown;
  if (!router || !json || !getConfig || !sessions || !onebot || !orchestrator
    || !incidentPilotStatus || !effects || !version || !getConfigConflict
    || !buildUsageStats || !buildUsageBreakdown) {
    throw new Error('registerStatusRoutes 需要 router/json/getConfig/sessions/onebot/orchestrator/effects/version/统计函数');
  }

  router.add('GET', '/api/status', async (req, res) => {
    const dayKey = todayKey();
    const sessionUsage = sessions.todayUsage(dayKey);
    const dailyStats = buildUsageStats({ range: 'today' });
    const totals = dailyStats.totals;
    const usage = {
      dayKey,
      // token / 次数从 usage-today + 运行中会话直接取（实时）；cost 仍来自会话文件聚合，
      // 最多滞后 USAGE_CACHE_TTL_MS（Issue #45：不能让顶栏轮询驱动全量扫盘）。
      promptTokens: sessionUsage.promptTokens,
      completionTokens: sessionUsage.completionTokens,
      totalTokens: sessionUsage.totalTokens,
      cachedTokens: sessionUsage.cachedTokens,
      runs: sessionUsage.runs,
      webSearchCount: sessionUsage.webSearchCount,
      // 改进方案 #8：当日估算金额与未计价运行数（budgetStatus 的口径来源）
      estimatedYuan: Number(sessionUsage.estimatedYuan) || 0,
      unpricedRuns: Number(sessionUsage.unpricedRuns) || 0
    };
    const cfgNow = getConfig();
    // 省 Token 模式的"用户值 / 生效值"对照表：控制台设置页直接渲染，避免两边各写一份上限数字
    const tokenSaver = tokenSaverEffective(cfgNow);
    const currentVendor = vendorOfConfig(cfgNow) || '';
    const currentPrice = resolveModelPrice(cfgNow.api?.model, cfgNow, null, { vendor: currentVendor });
    const currentTier = currentPrice.peak
      ? priceAt(currentPrice, Date.now())
      : currentPrice;
    const cost = {
      cost: totals.cost,
      // 台账口径（usage-today 的 estimatedYuan）：含记忆整理等不写 session 的后台调用；
      // 旧字段 cost 保留会话口径给明细用（2026-11-01 插件仓库 issue #25）。
      ledgerCost: Number(sessionUsage.estimatedYuan) || 0,
      source: currentPrice.source,
      calculation: 'per-call',
      breakdown: totals.breakdown,
      // 口径：实付（用户自己填的价）/ 估算（官方表、兜底）/ 未定价
      kind: currentPrice.kind || 'estimate',
      billing: currentPrice.billing || 'token',
      costMode: costModeOf(cfgNow).mode,
      costMultiplier: costModeOf(cfgNow).multiplier,
      costMonthlyFee: costModeOf(cfgNow).monthlyFee,
      fallbackCalls: totals.fallbackCalls || 0,
      billingAmount: Number(currentPrice.amount) || 0,
      billingPeriod: currentPrice.period === 'day' ? 'day' : 'month',
      actualCost: totals.actualCost || 0,
      estimateCost: totals.estimateCost || 0,
      flatCost: (totals.flatItems || []).reduce((sum, item) => (
        item.period === 'month' ? sum + (Number(item.amount) || 0) : sum
      ), 0),
      flatCalls: totals.flatCalls || 0,
      localCalls: totals.localCalls || 0,
      prices: {
        in: currentTier.in,
        out: currentTier.out,
        cached: currentTier.cached
      },
      matched: currentPrice.matched,
      // 未定价 = 当前模型没有单价（不是免费）；界面据此提示"含未定价调用"
      unpriced: currentPrice.unpriced === true,
      confidence: currentPrice.confidence || '',
      via: currentPrice.via || '',
      peak: Boolean(currentTier.peak),
      hasPeakTiers: totals.hasPeakModel,
      peakCost: totals.peakCost,
      offPeakCost: totals.offPeakCost,
      exactCalls: totals.exactCalls,
      calls: totals.runs
    };
    return json(res, 200, {
      onebot: {
        connected: onebot.connected,
        everConnected: onebot.everConnected,
        error: onebot.lastConnectError,
        lastEventAt: Number(onebot.lastEventAt) || 0,
        lastHeartbeatAt: Number(onebot.lastHeartbeatAt) || 0,
        self: onebot.selfInfo ? { userId: onebot.selfId, user_id: onebot.selfId, nickname: onebot.selfNickname } : null
      },
      orchestrator: orchestrator.statusSummary(),
      incidentPilot: incidentPilotStatus(),
      usage,
      // 改进方案 #8：当日预算状态（enabled/limit/spent/exceeded/onExceed/unpricedRuns）
      budget: budgetStatus(cfgNow, usage),
      // 改进方案 #6：最近一次运行的 trace id（拿它去 journalctl / 日志文件捞整条链路）
      lastTraceId: lastTraceId(),
      cost,
      // 与 usage 同口径（实时）：cached/prompt；totals 的命中率来自滞后的会话聚合
      cacheHitRate: usage.promptTokens ? Math.min(1, usage.cachedTokens / usage.promptTokens) : 0,
      webSearchCount: usage.webSearchCount || 0,
      // 已彻底移除上游静态网页控制台，固定返回 headless 标识供客户端识别
      uiBuild: 'headless-api',
      webUi: false,
      // 进程运行期间 config.json 被外部改过：磁盘版本已备份，控制台据此提示
      configConflict: getConfigConflict(),
      // 当前版本号（package.json 的 version）：控制台侧栏与控制页的版本徽标用它。
      // 之前控制页只显示部署提交号（sha），用户看不出"这是哪个版本"。
      version,
      // 省 Token 模式：模式 + 每项的"用户值 / 生效值"（设置页渲染用）
      tokenSaver,
      ...(cfgNow.timeControl?.enabled ? {
        timeControl: timeControlState(cfgNow.timeControl)
      } : {}),
      paused: orchestrator.paused,
      pauseReason: orchestrator.pauseReason ?? null,
      // 留档占用（文件数/字节/压缩数/上限）：总览页"主机资源"用它显示，
      // 避免用户收到磁盘告警才知道 data/sessions 在涨。模块内 30 秒缓存。
      storage: sessions.storageStats(),
      // 出站副作用账本：unknown > 0 说明有"不知道发没发出去"的动作，需要人工核对
      effects: effects.stats()
    });
  });
  /*__local_opencode_quota__*/ // OpenCode Go 额度（本地补丁，重锚到 routes/status.js）
  // 作者的用量页是"token×单价"的通用估算；Go 的真实约束是订阅额度百分比，这里直接问上游。
  // ★ 只读接口：不写配置、不改任何状态、不回传 Key。Key 只发给配置里已知的地址。
  router.add('GET', '/api/local/opencode-quota', async (req, res) => {
    const normBase = (v) => String(v || '').trim().replace(/\/+$/, '').toLowerCase();
    const storedKeyAllowedForLocal = (cfgNow, baseUrl) => {
      const target = normBase(baseUrl);
      if (!target) return true;
      const known = [normBase(cfgNow?.api?.baseUrl), ...(cfgNow?.providers || []).map((p) => normBase(p?.baseURL))].filter(Boolean);
      return known.includes(target);
    };
    try {
      const cfgNow = getConfig();
      const base = String(cfgNow?.api?.baseUrl || '');
      let key = '';
      try { if (storedKeyAllowedForLocal(cfgNow, base)) key = String(__localResolveApiKey(cfgNow) || ''); } catch { /* 取不到按空处理 */ }
      const r = await __localFetchOpencodeUsage({ baseUrl: base, apiKey: key });
      return json(res, 200, { ok: r.ok, supported: r.supported !== false, ...r });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  /*__local_commands_catalog__*/ // 指令目录（本地补丁，重锚到 routes/status.js）
  router.add('GET', '/api/local/commands', async (req, res) => {
    try {
      const list = __localCatalogLines();
      return json(res, 200, { ok: true, commands: list });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  /*__local_feed_status__*/ // 觅食状态（本地补丁，重锚到 routes/status.js）
  router.add('GET', '/api/local/feed-status', async (req, res) => {
    try {
      const cfgNow = getConfig();
      const lf = cfgNow?.lifeFeed || {};
      return json(res, 200, {
        ok: true,
        enabled: lf.enabled === true,
        sources: Array.isArray(lf.sources) ? lf.sources : [],
        shareMode: lf.shareMode || 'auto',
        shareGroups: Array.isArray(lf.shareGroups) ? lf.shareGroups : []
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });


   // ── 亲密度管理（本地补丁）──────────────────────────────────────────
  // 只读为主；唯一的写接口是「手工补记一条事件」（人工纠正模型漏记/记错）。
  // ★ 三套分数都返回：baseScore(纯统计) / eventScore(事件) / score(融合后) ——
  //   界面上必须能看出"这条分数是被事件抬了还是压了"，否则没法调参。
  router.add('GET', '/api/local/intimacy/meta', async (req, res) => {
    try {
      // ★ 2026-10-29：连打分的时机参数一起给出 —— 界面要显示"多久会提示一次"，
      //   而且要能看出"上次什么时候提示过、还差多少条"。
      return json(res, 200, {
        ok: true,
        kinds: __localEventKinds,
        influence: __localEventInfluence,
        halfLifeDays: __localHalfLifeDays,
        scoring: __localScoringOptions(getConfig()),
        profiles: __localScoringProfiles,
        gates: __localListGateStates(String(DATA_DIR || ''))
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // 重置某个群的「刚提示过」记录 —— 让下一次立刻可触发（排查"为什么它一直不打分"用）
  router.add('POST', '/api/local/intimacy/reset-gate', async (req, res) => {
    try {
      const body = await readBody(req);
      const chatKey = String(body?.chatKey ?? '').trim();
      if (!/^(group|private):\d+$/.test(chatKey)) {
        return json(res, 400, { ok: false, error: 'chatKey 必须是 group:<群号> 或 private:<QQ号>' });
      }
      const okReset = __localResetGate(String(DATA_DIR || ''), chatKey);
      auditWrite('local.intimacy.reset-gate', chatKey, { req });
      return json(res, 200, { ok: okReset });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('GET', '/api/local/intimacy/list', async (req, res, params, url) => {
    try {
      const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit')) || 400));
      const dataDir = String(DATA_DIR || '');
      const r = __localListAllFused({
        messagesDbPath: path.join(dataDir, 'messages.sqlite'),
        relationshipDbPath: path.join(dataDir, 'relationship-pilot.sqlite'),
        dataDir,
        limit
      });
      return json(res, 200, { ok: true, ...r, stats: __localEventStats(dataDir) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('GET', '/api/local/intimacy/person', async (req, res, params, url) => {
    try {
      const uin = __localNormActorId(url.searchParams.get('uin') || url.searchParams.get('actorId') || '');
      if (!uin) return json(res, 400, { ok: false, error: '不是有效的用户标识（支持 QQ 号或 bilibili:/douyin: 前缀 ID）' });
      const dataDir = String(DATA_DIR || '');
      const info = __localGetPersonIntimacyFused(uin, {
        messagesDbPath: path.join(dataDir, 'messages.sqlite'),
        relationshipDbPath: path.join(dataDir, 'relationship-pilot.sqlite'),
        dataDir,
        withEvents: false
      });
      if (!info) return json(res, 404, { ok: false, error: '这个人没有任何互动记录' });
      return json(res, 200, {
        ok: true,
        info: {
          uin,
          platform: info.platform || 'qq',
          platformLabel: info.platformLabel || 'QQ',
          displayName: info.displayName || '',
          score: info.score, baseScore: info.baseScore,
          eventScore: info.eventScore, eventDelta: info.eventDelta,
          tension: info.tension || 0,
          soothedRecently: Boolean(info.soothedRecently),
          relationshipState: info.relationshipState || info.tier,
          recentHighlights: info.recentHighlights || [],
          tier: info.tier, rank: info.rank ?? null, total: info.total ?? 0,
          messageCount: info.metrics?.messageCount ?? 0,
          activeDays: info.metrics?.activeDays ?? 0,
          mentions: info.metrics?.mentions ?? 0,
          chatCount: info.metrics?.chatCount ?? 0,
          rounds: info.metrics?.rounds ?? 0,
          lastTs: info.metrics?.lastInteractionAt ?? 0,
          eventByKind: info.eventByKind || {}
        },
        events: __localListEvents(dataDir, uin, { limit: 50 })
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/intimacy/event', async (req, res) => {
    try {
      const body = await readBody(req);
      const uin = __localNormActorId(body?.uin ?? body?.actorId ?? '');
      const chatKey = __localNormChatKey(body?.chatKey ?? '');
      const kind = String(body?.kind ?? '').trim();
      if (!uin) return json(res, 400, { ok: false, error: '不是有效的用户标识（支持 QQ 号或跨平台前缀 ID）' });
      if (!chatKey) {
        return json(res, 400, { ok: false, error: 'chatKey 格式不合法（如 group:<群号>、private:<QQ> 或 bilibili:/douyin: 会话）' });
      }
      const r = __localRecordEvent(String(DATA_DIR || ''), {
        uin, chatKey, kind, note: String(body?.note ?? '').slice(0, 200)
      });
      if (!r.ok) return json(res, 400, { ok: false, error: r.error });
      auditWrite('local.intimacy.event', uin, { req, after: { uin, chatKey, kind, duplicate: !!r.duplicate } });
      return json(res, 200, { ok: true, duplicate: !!r.duplicate });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });


   // ── 当前心情（本地补丁，2026-10-30）────────────────────────────────
  // ★ 全部只读，除了 nudge。★ 归因只回群粒度，不回人名/原话（与提示词口径一致）。
  router.add('GET', '/api/local/mood/overview', async (req, res) => {
    try {
      const ov = __localMoodOverview(DATA_DIR);
      return json(res, 200, { ok: true, ...ov });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // [layer: core-bot] P2 统一生活流当下切片与最近轨迹（真实动作 + 状态推演，绝不编造虚假外出）
  router.add('GET', '/api/local/life-stream', async (req, res) => {
    try {
      const ov = __localMoodOverview(DATA_DIR);
      const moodState = {
        pad: ov?.pad || null,
        sleeping: ov?.global?.sleeping === true,
        energy: ov?.global?.energy
      };
      const out = __localLifeActivitySlice(DATA_DIR, { moodState });
      return json(res, 200, { ok: true, ...out });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('GET', '/api/local/mood/chat', async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const chatKey = String(u.searchParams.get('chatKey') || '').trim();
      if (!/^(?:(?:group|private):\d+|(?:app|local):[A-Za-z0-9_-]{1,64})$/.test(chatKey)) {
        return json(res, 400, { ok: false, error: 'chatKey 必须是 group:数字、private:数字 或 app:标识' });
      }
      return json(res, 200, { ok: true, ...__localMoodSnapshot(DATA_DIR, chatKey) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('GET', '/api/local/mood/log', async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const scope = String(u.searchParams.get('scope') || '').trim();
      const limit = Number(u.searchParams.get('limit')) || 30;
      return json(res, 200, { ok: true, rows: __localMoodLog(DATA_DIR, { scope, limit }) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('GET', '/api/local/mood/meta', async (req, res) => {
    try {
      return json(res, 200, {
        ok: true,
        impacts: __localMoodImpacts,
        baseline: __localMoodBaseline,
        weights: {
          globalShare: __localMoodGlobalShare,
          localWeight: __localMoodLocalWeight,
          localCap: __localMoodLocalCap,
          regressionPerHour: __localMoodRegression
        },
        scales: { energy: [0, 100], mood: [0, 100], moodBaseline: __localMoodBaseline.mood }
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/mood/nudge', async (req, res) => {
    try {
      const body = await readBody(req);
      const chatKey = String(body?.chatKey || '').trim();
      if (chatKey && !/^(?:(?:group|private):\d+|(?:app|local):[A-Za-z0-9_-]{1,64})$/.test(chatKey)) {
        return json(res, 400, { ok: false, error: 'chatKey 形态不合法（留空=全局）' });
      }
      const dMood = Number(body?.dMood) || 0;
      const dEnergy = Number(body?.dEnergy) || 0;
      if (!dMood && !dEnergy) return json(res, 400, { ok: false, error: 'dMood 与 dEnergy 都是 0，无事可做' });
      if (Math.abs(dMood) > 60 || Math.abs(dEnergy) > 60) {
        return json(res, 400, { ok: false, error: '单次调整不能超过 ±60（防止手滑把心情拉到底）' });
      }
      const r = __localNudgeMood(DATA_DIR, {
        chatKey, dMood, dEnergy,
        note: String(body?.note || '控制台手工调整').slice(0, 60)
      });
      if (!r.ok) return json(res, 500, r);
      // 审计：写操作必须留痕（与亲密度写接口同口径）
      try {
        auditWrite(req, 'mood.nudge', { chatKey: chatKey || 'global', dMood, dEnergy });
      } catch { /* 审计失败不影响结果 */ }
      return json(res, 200, { ok: true, ...r });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 绝对值设定（管理员）───────────────────────────────────────────────
  // ★ 与上面的 nudge 不同：这里给的是**目标值**，不是增量。
  //   用户要求：「允许我手动修改心情和精力数值——日志中标明由管理员进行修改。」
  router.add('POST', '/api/local/mood/set', async (req, res) => {
    try {
      const body = await readBody(req);
      const chatKey = String(body?.chatKey || '').trim();
      if (chatKey && !/^(?:(?:group|private):\d+|(?:app|local):[A-Za-z0-9_-]{1,64})$/.test(chatKey)) {
        return json(res, 400, { ok: false, error: 'chatKey 形态不合法（留空=全局）' });
      }
      const hasMood = body?.mood !== undefined && body?.mood !== null && body?.mood !== '';
      const hasEnergy = body?.energy !== undefined && body?.energy !== null && body?.energy !== '';
      if (!hasMood && !hasEnergy) {
        return json(res, 400, { ok: false, error: 'mood 与 energy 至少要给一个' });
      }
      const mood = hasMood ? Number(body.mood) : null;
      const energy = hasEnergy ? Number(body.energy) : null;
      // 修正单群偏移校验：全局为 0~100，指定 chatKey 的单群局部偏移为 -25~+25
      const lo = chatKey ? -__localMoodLocalCap : 0;
      const hi = chatKey ? __localMoodLocalCap : 100;
      if (hasMood && (!Number.isFinite(mood) || mood < lo || mood > hi)) {
        return json(res, 400, { ok: false, error: `心情必须在 ${lo}~${hi} 之间` });
      }
      if (hasEnergy && (!Number.isFinite(energy) || energy < lo || energy > hi)) {
        return json(res, 400, { ok: false, error: `精力必须在 ${lo}~${hi} 之间` });
      }
      const r = __localSetMood(DATA_DIR, {
        chatKey, mood, energy,
        by: String(body?.by || 'console').slice(0, 40)
      });
      if (!r.ok) return json(res, 500, r);
      try {
        auditWrite(req, 'mood.set', {
          chatKey: chatKey || 'global',
          mood: hasMood ? mood : null,
          energy: hasEnergy ? energy : null,
          before: r.before, after: r.after
        });
      } catch { /* 审计失败不影响结果 */ }
      return json(res, 200, { ok: true, ...r });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 事件记忆（最近发生的事）只读列表（供手机「记忆 → 最近的事」使用）──
  router.add('GET', '/api/local/episodes/list', async (req, res, params, url) => {
    try {
      const chatKey = String(url.searchParams.get('chatKey') || '').trim();
      if (chatKey && !/^(group|private):\d+$/.test(chatKey)) {
        return json(res, 400, { ok: false, error: 'chatKey 格式错误' });
      }
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 40));
      const days = Math.max(1, Math.min(365, Number(url.searchParams.get('days')) || 60));
      const since = Date.now() - days * 86400000;
      const epStore = new __localEpisodeStore(path.join(String(DATA_DIR || ''), 'episodes.sqlite'));
      try {
        const rows = chatKey
          ? epStore.list({ chatKey, since, limit })
          : epStore.list({ since, limit });
        return json(res, 200, { ok: true, rows: rows || [] });
      } finally {
        try { epStore.close?.(); } catch { /* ignore */ }
      }
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 人物近况、相处转折里程碑与 6 维立体人物画像（供手机「记忆 → 人物详情」使用）──
  router.add('GET', '/api/local/person/insights', async (req, res, params, url) => {
    try {
      const uin = __localNormActorId(url.searchParams.get('uin') || url.searchParams.get('actorId') || '');
      if (!uin) return json(res, 400, { ok: false, error: '不是有效的用户标识' });
      const dataDir = String(DATA_DIR || '');
      const statusMap = __localGetPersonStatuses(dataDir, [uin], { maxAgeDays: 90 });
      const status = statusMap.get(uin) || null;
      const milestones = __localPersonMilestones(uin, {
        messagesDbPath: path.join(dataDir, 'messages.sqlite')
      });
      const profile = __localGetPersonProfile(dataDir, uin);
      return json(res, 200, { ok: true, uin, status, milestones, profile, profileDimensions: __localProfileDims });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 已过时/被替换的旧记忆查看与一键恢复（涵盖 6 维画像历史 + 长期记忆 superseded 卡片）──
  router.add('GET', '/api/local/memory/superseded', async (req, res, params, url) => {
    try {
      const actorId = String(url.searchParams.get('actorId') || '').trim();
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
      const dataDir = String(DATA_DIR || '');
      const profileItems = __localListProfileSuperseded(dataDir, { actorId, limit });
      let cardItems = [];
      try {
        const svc = orchestrator?.livingMemory?.service || null;
        if (svc?.listSuperseded) {
          const rows = svc.listSuperseded({ limit });
          cardItems = (Array.isArray(rows) ? rows : []).map((r) => ({
            id: String(r.id),
            source: 'living-memory',
            scopeKey: String(r.scope_key || r.scopeKey || ''),
            type: String(r.type || 'fact'),
            oldValue: String(r.summary || r.content || ''),
            supersededBy: String(r.superseded_by || r.supersededBy || ''),
            createdAt: Number(r.updated_at || r.updatedAt) || 0
          }));
        }
      } catch { /* 长期记忆未初始化时跳过 */ }
      return json(res, 200, { ok: true, profileItems, cardItems, total: profileItems.length + cardItems.length });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/memory/restore', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const source = String(body?.source || 'profile').trim();
      const dataDir = String(DATA_DIR || '');
      if (source === 'living-memory') {
        const id = String(body?.id || '').trim();
        const svc = orchestrator?.livingMemory?.service || null;
        if (!svc?.restoreSuperseded) return json(res, 400, { ok: false, error: '长期记忆服务尚未初始化' });
        const restored = svc.restoreSuperseded(id);
        return json(res, 200, { ok: Boolean(restored), restored });
      }
      const r = __localRestoreProfileSuperseded(dataDir, body?.id);
      if (!r.ok) return json(res, 400, r);
      auditWrite('local.memory.restore', String(body?.id || ''), { req });
      return json(res, 200, r);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 共用三层语义向量引擎状态与一键为老印象补齐向量 ──
  router.add('GET', '/api/local/memory/vector-status', async (req, res) => {
    try {
      const dataDir = String(DATA_DIR || '');
      return json(res, 200, __localVectorStats(dataDir));
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/memory/vector-backfill', async (req, res) => {
    try {
      const dataDir = String(DATA_DIR || '');
      const mem = orchestrator?.memory || null;
      if (!mem) return json(res, 400, { ok: false, error: '记忆存储尚未就绪' });
      const r = await __localVectorBackfill(mem, { dataDir });
      auditWrite('local.memory.vector-backfill', String(r.vectorized || 0), { req });
      return json(res, 200, r);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 离线轻量中文向量包一键下载校验安装（纯二进制 whale-zh-vec-v1，零原生依赖）──
  router.add('POST', '/api/local/semantic/install-pack', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const urlStr = String(body?.url || '').trim();
      const expectSha = String(body?.sha256 || '').trim().toLowerCase();
      let parsedUrl;
      try { parsedUrl = new URL(urlStr); } catch { return json(res, 400, { ok: false, error: '下载地址格式非法' }); }
      if (parsedUrl.protocol !== 'https:') return json(res, 400, { ok: false, error: '仅允许 https 安全地址下载向量包' });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('下载超时')), 120000);
      let buf;
      try {
        const resp = await fetch(urlStr, { signal: ctrl.signal });
        if (!resp.ok) return json(res, 502, { ok: false, error: `下载失败（HTTP ${resp.status}）` });
        buf = Buffer.from(await resp.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
      if (buf.length < 16 || buf.length > 80 * 1024 * 1024 || buf.subarray(0, 8).toString('ascii') !== 'WZVEC001') {
        return json(res, 400, { ok: false, error: '下载的文件不是有效的 Whale 离线轻量中文向量包（WZVEC001）' });
      }
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (expectSha && actualSha !== expectSha) {
        return json(res, 400, { ok: false, error: '离线向量包 SHA-256 校验未通过，已拒绝安装' });
      }
      const target = __localOfflineModelPath(String(DATA_DIR || ''));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
      auditWrite('local.semantic.install-pack', `${buf.length}B`, { req });
      return json(res, 200, { ok: true, bytes: buf.length, sha256: actualSha, engine: __localSemanticStatus(String(DATA_DIR || '')) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 手机多选文件一键导入知识库 / 记忆库 ──
  router.add('POST', '/api/local/import/knowledge', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const r = await __localImportKb(String(DATA_DIR || ''), {
        libId: body?.libId,
        libName: body?.libName,
        files: body?.files
      });
      auditWrite('local.import.knowledge', `${r.libId}:${r.filesWritten}`, { req });
      return json(res, 200, r);
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/import/memory', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      // 接入真实记忆整理模型回调：遵守 memory.useChatModel 与 purpose='memory' 独立思考强度设置
      const memoryChat = async ({ system, user }) => {
        const cfgNow = getConfig();
        const mem = cfgNow?.memory || {};
        let overrides = undefined;
        if (mem.useChatModel === false && mem.provider && mem.model) {
          const prov = (cfgNow?.providers || []).find((p) => p && String(p.id) === String(mem.provider));
          const key = String(cfgNow?.providerKeys?.[mem.provider] || prov?.apiKey || '').trim();
          const baseUrl = String(prov?.baseUrl || prov?.baseURL || '').trim();
          if (baseUrl && key && key !== '******') {
            overrides = { baseUrl, apiKey: key, model: String(mem.model), timeoutMs: 180000 };
          }
        }
        const resp = await __localChatCompletion({
          messages: [
            { role: 'system', content: String(system || '') },
            { role: 'user', content: String(user || '') }
          ],
          temperature: 0.2,
          purpose: 'memory',
          overrides
        }, 1);
        return resp?.message?.content || '';
      };
      const r = __localImportMemory(String(DATA_DIR || ''), {
        mode: body?.mode,
        chatKey: body?.chatKey,
        targetActorId: body?.targetActorId,
        files: body?.files,
        memoryStore: orchestrator?.memory || null,
        livingMemory: orchestrator?.livingMemory || null,
        memoryChat
      });
      auditWrite('local.import.memory', `${r.job?.id}:${r.job?.fileCount}`, { req });
      return json(res, 202, r);
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('GET', '/api/local/import/status', async (req, res) => {
    try {
      return json(res, 200, { ok: true, jobs: __localImportJobs(String(DATA_DIR || '')) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 多领域知识库状态、元认知书架、安全刷新与后台影子静默升级 ──
  const buildNoThinkMainChat = () => async (messages) => {
    const resp = await __localChatCompletion({
      messages,
      temperature: 0.2,
      purpose: 'memory'
    }, 1);
    return resp?.message?.content || '';
  };
  const kbUpgrader = __localKbUpgrader({
    dataDir: String(DATA_DIR || ''),
    memoryChat: buildNoThinkMainChat(),
    isChatBusy: () => Boolean(orchestrator?.runningChats?.size > 0)
  });

  // Q15 拍板：启动 45s 后若开启老库后台静默升级且存在未升级完成的已启用库，自动安全开跑（影子表校验通过前绝不清旧数据）
  setTimeout(() => {
    try {
      const cfg = getConfig();
      if (cfg?.knowledgeLib?.backgroundUpgradeEnabled === false) return;
      const dataDir = String(DATA_DIR || '');
      __localKbEnsureManifests(dataDir);
      const st = __localKbStatus(dataDir);
      const pendingLib = (st.libraries || []).find((lib) =>
        lib.enabled && lib.chunks > 0 && lib.upgrade?.status !== 'completed' && lib.upgrade?.status !== 'paused'
      );
      if (pendingLib && !kbUpgrader.running && !kbUpgrader.paused) {
        kbUpgrader.start({
          chapterSummary: cfg?.knowledgeLib?.chapterSummaryEnabled !== false
        });
      }
    } catch { /* 自动启动静默升级失败绝不影响主服务 */ }
  }, 45_000).unref?.();

  router.add('GET', '/api/local/knowledge/status', async (req, res) => {
    try {
      const dataDir = String(DATA_DIR || '');
      try { __localKbEnsureManifests(dataDir); } catch {}
      return json(res, 200, {
        ...__localKbStatus(dataDir),
        upgrade: kbUpgrader.getStatus()
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/knowledge/upgrade', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const action = String(body?.action || 'start').trim().toLowerCase();
      const libId = String(body?.libId || '').trim();
      const chapterSummary = body?.chapterSummary !== false
        && getConfig()?.knowledgeLib?.chapterSummaryEnabled !== false;
      let upgrade;
      if (action === 'pause') {
        upgrade = kbUpgrader.pause();
      } else if (action === 'resume') {
        upgrade = kbUpgrader.resume({ libId, chapterSummary });
      } else {
        upgrade = kbUpgrader.start({ libId, chapterSummary });
      }
      auditWrite('local.knowledge.upgrade', `${action}:${libId || 'all'}`, { req });
      return json(res, 200, { ok: true, action, upgrade, status: __localKbStatus(String(DATA_DIR || '')) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  router.add('POST', '/api/local/knowledge/rebuild', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const libId = String(body?.libId || '').trim();
      const dataDir = String(DATA_DIR || '');
      const st = __localKbStatus(dataDir);
      const targets = libId
        ? [libId]
        : (st.libraries || []).filter((x) => x.enabled).map((x) => x.id);
      if (!targets.length) return json(res, 400, { ok: false, error: '没有可刷新的已启用资料库' });
      const results = [];
      for (const id of targets) {
        const r = await __localKbBuildIndex(dataDir, id);
        results.push(r);
      }
      auditWrite('local.knowledge.rebuild', targets.join(','), { req });
      return json(res, 200, { ok: true, results, status: __localKbStatus(dataDir) });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 人工搜索知识库（供手机端知识库页直接查文档片段）──
  router.add('POST', '/api/local/knowledge/search', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const query = String(body?.query || '').trim();
      if (!query) return json(res, 400, { ok: false, error: '请输入搜索关键词' });
      const libId = String(body?.libId || '').trim();
      const limit = Math.min(30, Math.max(1, Number(body?.limit) || 12));
      const out = await __localKbSearch(String(DATA_DIR || ''), query, {
        libs: libId ? [libId] : null,
        limit
      });
      const rows = Array.isArray(out?.results) ? out.results : (Array.isArray(out) ? out : []);
      const hits = rows.map((r) => ({
        lib: String(r.lib || r.libId || ''),
        libName: String(r.libName || r.lib || ''),
        file: String(r.file || r.source || r.title || ''),
        text: String(r.text || r.content || r.snippet || '').slice(0, 600),
        score: Number(r.score || 0)
      }));
      return json(res, 200, { ok: true, query, count: hits.length, hits });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 人工搜索记忆库（跨群印象 + 近期事件 + 长期语义记忆）──
  router.add('POST', '/api/local/memory/search', async (req, res) => {
    try {
      const body = await readBody(req).catch(() => ({}));
      const query = String(body?.query || '').trim();
      if (!query) return json(res, 400, { ok: false, error: '请输入搜索关键词' });
      const limit = Math.min(50, Math.max(1, Number(body?.limit) || 30));
      const dataDir = String(DATA_DIR || '');
      const qLow = query.toLowerCase();
      const terms = qLow.split(/\s+/).filter((w) => w.length >= 1);
      const matches = (txt) => {
        const s = String(txt || '').toLowerCase();
        if (!s) return false;
        return terms.every((t) => s.includes(t));
      };
      const hits = [];

      // 1) 群/成员印象（使用 memoryStore.members(chatKey)）
      try {
        const memStore = orchestrator?.memory || null;
        const chatKeys = memStore?.listChats ? memStore.listChats() : [];
        const seenImp = new Set();
        for (const ck of chatKeys) {
          if (hits.length >= limit) break;
          const members = typeof memStore.members === 'function' ? memStore.members(ck) : [];
          for (const entry of Array.isArray(members) ? members : []) {
            if (hits.length >= limit) break;
            const uid = String(entry?.userId || entry?.uin || '').trim();
            const name = String(entry?.name || '').trim();
            const imps = Array.isArray(entry?.impressions) ? entry.impressions : [];
            for (const imp of imps) {
              if (hits.length >= limit) break;
              const content = String(imp?.content || imp?.text || '').trim();
              if (!content) continue;
              const dedup = `${uid}|${content}`;
              if (seenImp.has(dedup)) continue;
              if (matches(`${name} ${uid} ${content} ${ck}`)) {
                seenImp.add(dedup);
                hits.push({
                  kind: 'impression',
                  chatKey: ck,
                  uin: uid,
                  who: name || uid,
                  content: content.slice(0, 400),
                  at: Number(imp?.lastObservedAt || imp?.createdAt || 0)
                });
              }
            }
          }
        }
      } catch { /* 单源失败不阻断 */ }

      // 2) 近期事件
      try {
        const epPath = path.join(dataDir, 'episodes.sqlite');
        if (fs.existsSync(epPath)) {
          const epStore = new __localEpisodeStore(epPath);
          const rows = epStore.listRecent ? epStore.listRecent({ days: 365, limit: 300 }) : [];
          for (const r of Array.isArray(rows) ? rows : []) {
            if (hits.length >= limit) break;
            const summary = String(r?.summary || '').trim();
            const who = String(r?.who || '').trim();
            const ck = String(r?.chatKey || '').trim();
            if (matches(`${summary} ${who} ${ck} ${r?.day || ''}`)) {
              hits.push({
                kind: 'episode',
                chatKey: ck,
                uin: '',
                who,
                content: (r?.day ? `[${r.day}] ` : '') + summary.slice(0, 400),
                at: Number(r?.createdAt || 0)
              });
            }
          }
          epStore.close?.();
        }
      } catch { /* ignore */ }

      // 3) 长期语义记忆
      try {
        const lm = orchestrator?.livingMemory || null;
        if (lm && typeof lm.status === 'function' && typeof lm.list === 'function') {
          const st = await Promise.resolve().then(() => lm.status()).catch(() => null);
          const scopes = (Array.isArray(st?.stats?.scopes) ? st.stats.scopes : [])
            .map((s) => String(s?.scopeKey || '').trim())
            .filter(Boolean)
            .slice(0, 12);
          if (scopes.length) {
            const lmRes = await Promise.resolve().then(() => lm.list({ scopeKeys: scopes, query, limit: Math.max(5, limit - hits.length) })).catch(() => null);
            const items = Array.isArray(lmRes?.items) ? lmRes.items : (Array.isArray(lmRes?.memories) ? lmRes.memories : []);
            for (const it of items) {
              if (hits.length >= limit) break;
              const txt = String(it?.summary || it?.content || '').trim();
              if (!txt) continue;
              hits.push({
                kind: 'living',
                chatKey: String(it?.scopeKey || ''),
                uin: '',
                who: String(it?.type || '长期记忆'),
                content: txt.slice(0, 400),
                at: Number(it?.updatedAt || it?.createdAt || 0)
              });
            }
          }
        }
      } catch { /* ignore */ }

      return json(res, 200, { ok: true, query, count: hits.length, hits });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });
  router.add('GET', '/api/usage/stats', async (req, res, params, url) => {
    try {
      const raw = String(url.searchParams.get('range') || url.searchParams.get('days') || '7');
      const stats = buildUsageStats({ range: raw });
      return json(res, 200, { ok: true, range: raw, ...stats });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });
  router.add('GET', '/api/usage/breakdown', async (req, res, params, url) => {
    try {
      const raw = String(url.searchParams.get('range') || '7');
      const dim = String(url.searchParams.get('dim') || '');
      const key = String(url.searchParams.get('key') || '');
      const by = String(url.searchParams.get('by') || '');
      const r = buildUsageBreakdown({ range: raw, dim, key, by });
      return json(res, 200, { ok: true, ...r });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });
}
