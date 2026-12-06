// 群友人物档案聚合与人工纠偏路由（不依赖 identityPilot，全量常开）
//
// 聚合来源：
//   - 亲密度融合层（intimacy-fused + intimacy-events）
//   - 6 维立体人物画像（person-profiles.sqlite + profile_history）
//   - 全局人物印象（memory/people/*.json，含 manual 锁定态）
//   - 事件记忆（episodes.sqlite）、最新近况（person-status.sqlite）、里程碑与关系史
//   - 长期语义记忆卡片（livingMemory.service）
//   - 聊天记录（messages.sqlite，支持按群/跨群筛选并附带机器人上下文回复）
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  listAllFused,
  getPersonIntimacyFused,
  recordEvent,
  deleteEvent,
  listEvents,
  EVENT_KINDS
} from '../../features/intimacy-fused.js';
import {
  getPersonProfile,
  upsertPersonProfile,
  listSupersededHistory,
  restoreSupersededHistory,
  PROFILE_DIMENSIONS
} from '../../memory/person-profiles.js';
import {
  personMilestones,
  getPersonStatuses,
  setPersonStatus
} from '../../memory/local-impressions.js';
import { getRelationalFacts } from '../../memory/relational-memory.js';
import { EpisodeStore } from '../../memory/episodes.js';
import { setMemberNote } from '../../memory/memory-global.js';
import {
  normalizeActorId,
  normalizeChatKey,
  platformOfActor,
  platformLabelOf
} from '../../core/actor-id.js';
import { sanitizeUserText } from '../../core/util.js';

function decodeActorParam(raw) {
  try {
    return normalizeActorId(decodeURIComponent(String(raw || '').trim()));
  } catch {
    return normalizeActorId(String(raw || '').trim());
  }
}

function openRoSqlite(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return new DatabaseSync(filePath, { readOnly: true });
  } catch {
    return null;
  }
}

/** 查此人在 messages.sqlite 里出现过的所有会话、昵称别名、首末时间与消息统计。 */
function queryActorChatStats(messagesDbPath, actorId) {
  const db = openRoSqlite(messagesDbPath);
  if (!db) return { sharedGroups: [], aliases: [], firstTs: 0, lastTs: 0, totalMessages: 0 };
  try {
    const rows = db.prepare(`
      SELECT chat_key AS chatKey,
             COUNT(*) AS messageCount,
             MIN(ts) AS firstTs,
             MAX(ts) AS lastTs,
             SUM(CASE WHEN mentions_self = 1 THEN 1 ELSE 0 END) AS mentions
      FROM messages
      WHERE sender_id = ? AND self = 0
      GROUP BY chat_key
      ORDER BY lastTs DESC
    `).all(actorId);
    const aliasRows = db.prepare(`
      SELECT chat_key AS chatKey, sender_name AS name, MAX(ts) AS lastTs, COUNT(*) AS cnt
      FROM messages
      WHERE sender_id = ? AND self = 0 AND TRIM(COALESCE(sender_name, '')) <> ''
      GROUP BY chat_key, sender_name
      ORDER BY lastTs DESC
      LIMIT 40
    `).all(actorId);
    const latestNameByChat = new Map();
    const aliasSeen = new Set();
    const aliases = [];
    for (const a of aliasRows) {
      const nm = String(a.name || '').trim();
      const ck = String(a.chatKey || '');
      if (nm && !latestNameByChat.has(ck)) latestNameByChat.set(ck, nm);
      if (nm && !aliasSeen.has(nm)) {
        aliasSeen.add(nm);
        aliases.push({ name: nm, chatKey: ck, lastTs: Number(a.lastTs) || 0, count: Number(a.cnt) || 0 });
      }
    }
    let firstTs = 0;
    let lastTs = 0;
    let totalMessages = 0;
    const sharedGroups = rows.map((r) => {
      const f = Number(r.firstTs) || 0;
      const l = Number(r.lastTs) || 0;
      const cnt = Number(r.messageCount) || 0;
      if (f > 0 && (!firstTs || f < firstTs)) firstTs = f;
      if (l > lastTs) lastTs = l;
      totalMessages += cnt;
      const ck = String(r.chatKey || '');
      return {
        chatKey: ck,
        kind: ck.startsWith('private:') ? 'private' : 'group',
        messageCount: cnt,
        mentions: Number(r.mentions) || 0,
        firstTs: f,
        lastTs: l,
        senderName: latestNameByChat.get(ck) || ''
      };
    });
    return { sharedGroups, aliases: aliases.slice(0, 12), firstTs, lastTs, totalMessages };
  } catch {
    return { sharedGroups: [], aliases: [], firstTs: 0, lastTs: 0, totalMessages: 0 };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 查某个会话中发过言的全部 sender_id 集合，用于目录按群筛选。 */
function querySendersInChat(messagesDbPath, chatKey) {
  const out = new Set();
  const db = openRoSqlite(messagesDbPath);
  if (!db) return out;
  try {
    const rows = db.prepare('SELECT DISTINCT sender_id AS sid FROM messages WHERE chat_key = ? AND self = 0').all(chatKey);
    for (const r of rows) {
      const id = normalizeActorId(r.sid);
      if (id) out.add(id);
    }
  } catch { /* ignore */ }
  finally {
    try { db.close(); } catch { /* ignore */ }
  }
  return out;
}

/** 查询已有 6 维画像的 actorId -> updatedAt 映射。 */
function listProfileSummaryMap(dataDir) {
  const map = new Map();
  const db = openRoSqlite(path.join(dataDir, 'person-profiles.sqlite'));
  if (!db) return map;
  try {
    const rows = db.prepare(`
      SELECT actor_id AS actorId, display_name AS displayName, updated_at AS updatedAt,
             identity, style, interests, boundaries, shared, recent
      FROM person_profiles
    `).all();
    for (const r of rows) {
      const filled = ['identity', 'style', 'interests', 'boundaries', 'shared', 'recent']
        .filter((k) => String(r[k] || '').trim().length > 0).length;
      map.set(String(r.actorId), {
        displayName: String(r.displayName || ''),
        updatedAt: Number(r.updatedAt) || 0,
        filledDimensions: filled
      });
    }
  } catch { /* ignore */ }
  finally {
    try { db.close(); } catch { /* ignore */ }
  }
  return map;
}

/** 查询某人的真实发言记录，并就近关联机器人的紧邻回复作为对话上下文。 */
function queryActorMessages(messagesDbPath, actorId, { chatKey = '', limit = 30, beforeTs = 0 } = {}) {
  const db = openRoSqlite(messagesDbPath);
  if (!db) return { messages: [], hasMore: false };
  try {
    const n = Math.max(1, Math.min(100, Number(limit) || 30));
    const where = ['sender_id = ?', 'self = 0'];
    const args = [actorId];
    if (chatKey) { where.push('chat_key = ?'); args.push(chatKey); }
    if (beforeTs > 0) { where.push('ts < ?'); args.push(beforeTs); }
    const rows = db.prepare(`
      SELECT chat_key AS chatKey, id, ts, sender_id AS senderId, sender_name AS senderName,
             text, mentions_self AS mentionsSelf, reply, media
      FROM messages
      WHERE ${where.join(' AND ')}
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `).all(...args, n + 1);
    const hasMore = rows.length > n;
    const picked = rows.slice(0, n);
    const replyStmt = db.prepare(`
      SELECT id, ts, text FROM messages
      WHERE chat_key = ? AND self = 1 AND id > ? AND id <= ? AND ts <= ?
      ORDER BY id ASC
      LIMIT 2
    `);
    const messages = picked.map((r) => {
      let botReplies = [];
      try {
        const rep = replyStmt.all(r.chatKey, Number(r.id), Number(r.id) + 8, Number(r.ts) + 5 * 60 * 1000);
        botReplies = rep.map((b) => ({
          id: Number(b.id),
          ts: Number(b.ts),
          text: String(b.text || '').slice(0, 400)
        }));
      } catch { /* ignore */ }
      let mediaCount = 0;
      try {
        const arr = JSON.parse(r.media || '[]');
        mediaCount = Array.isArray(arr) ? arr.length : 0;
      } catch { /* ignore */ }
      return {
        id: Number(r.id),
        chatKey: String(r.chatKey || ''),
        ts: Number(r.ts) || 0,
        senderId: String(r.senderId || actorId),
        senderName: String(r.senderName || ''),
        text: String(r.text || ''),
        mentionsSelf: Boolean(r.mentionsSelf),
        mediaCount,
        botReplies
      };
    });
    return { messages, hasMore };
  } catch {
    return { messages: [], hasMore: false };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 查与某人相关的事件记忆（按 user_id 或别名匹配）。 */
function queryActorEpisodes(dataDir, actorId, names = [], limit = 25) {
  let epStore = null;
  try {
    epStore = new EpisodeStore(path.join(dataDir, 'episodes.sqlite'));
    const all = epStore.list({ limit: 300, since: Date.now() - 365 * 86400000 }) || [];
    const nameSet = new Set(names.map((x) => String(x || '').trim().toLowerCase()).filter((x) => x.length >= 2));
    const matched = all.filter((e) => {
      const uid = normalizeActorId(e.userId ?? e.user_id ?? '');
      if (uid && uid === actorId) return true;
      const who = String(e.who || '').trim().toLowerCase();
      if (who && nameSet.has(who)) return true;
      return false;
    });
    return matched.slice(0, limit);
  } catch {
    return [];
  } finally {
    try { epStore?.close?.(); } catch { /* ignore */ }
  }
}

/** 查与某人相关的长期语义记忆卡片（不阻断主查询）。 */
function queryActorLivingMemories(livingMemory, actorId, displayNames = [], sharedChatKeys = [], limit = 20) {
  const svc = livingMemory?.service;
  if (!svc) return [];
  const tokens = [actorId, ...displayNames.filter((s) => s && s.length >= 2)].slice(0, 4);
  const out = [];
  const seen = new Set();
  const pushCard = (c) => {
    if (!c) return;
    const id = String(c.id || c.memoryId || '');
    if (id && seen.has(id)) return;
    if (id) seen.add(id);
    out.push({
      id,
      type: String(c.type || 'fact'),
      scopeKey: String(c.scopeKey || c.scope_key || ''),
      summary: String(c.summary || c.content || ''),
      confidence: Number(c.confidence ?? c.score) || 0,
      updatedAt: Number(c.updatedAt || c.updated_at || c.createdAt || c.created_at) || 0
    });
  };
  try {
    const scopes = [...new Set([`private:${actorId}`, ...sharedChatKeys.slice(0, 6)])];
    for (const sc of scopes) {
      if (typeof svc.listMemories === 'function') {
        const list = svc.listMemories({ scopeKey: sc, limit: 30 }) || [];
        for (const item of list) {
          const hay = `${item.summary || ''} ${item.content || ''} ${item.entityId || ''} ${item.actorId || ''}`.toLowerCase();
          if (sc === `private:${actorId}` || tokens.some((tk) => tk && hay.includes(tk.toLowerCase()))) {
            pushCard(item);
          }
        }
      }
      if (out.length >= limit) break;
    }
  } catch { /* ignore */ }
  return out.slice(0, limit);
}

/** 更新某人的备注（兼容 QQ 号与跨平台 actorId）。 */
function updateActorNote(actorId, note, getConfig, updateConfig) {
  if (/^\d{1,15}$/.test(actorId)) {
    return setMemberNote(actorId, note);
  }
  const notes = { ...(getConfig().memberNotes || {}) };
  const cleaned = sanitizeUserText(String(note ?? '').trim()).slice(0, 200);
  if (cleaned) notes[actorId] = cleaned;
  else delete notes[actorId];
  updateConfig({ memberNotes: { __replace__: notes } });
  return cleaned;
}

export function registerPersonDossierRoutes(router, deps = {}) {
  const {
    json,
    readBody,
    auditWrite,
    getConfig,
    updateConfig,
    memory,
    livingMemory,
    orchestrator,
    emit,
    dataDir
  } = deps;
  if (!router || !json || !readBody || !getConfig || !updateConfig || !memory || !dataDir) {
    throw new Error('registerPersonDossierRoutes 缺少必要依赖');
  }
  const messagesDbPath = path.join(String(dataDir), 'messages.sqlite');
  const relationshipDbPath = path.join(String(dataDir), 'relationship-pilot.sqlite');

  // ── 1. 人物档案目录（不依赖 identityPilot，全端共用） ──────────────────
  router.add('GET', '/api/local/people/directory', async (req, res, params, url) => {
    try {
      const platformFilter = String(url.searchParams.get('platform') || 'all').trim().toLowerCase();
      const chatKey = String(url.searchParams.get('chatKey') || '').trim();
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const sort = String(url.searchParams.get('sort') || 'score').trim();
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 120));
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);

      const cfg = getConfig();
      const notes = cfg.memberNotes || {};
      const byId = new Map();

      const ensure = (rawId) => {
        const actorId = normalizeActorId(rawId);
        if (!actorId) return null;
        let row = byId.get(actorId);
        if (!row) {
          const plat = platformOfActor(actorId);
          row = {
            actorId,
            platform: plat,
            platformLabel: platformLabelOf(plat),
            note: String(notes[actorId] || ''),
            displayName: '',
            score: 0,
            baseScore: 0,
            eventScore: 0,
            eventDelta: 0,
            eventCount: 0,
            tension: 0,
            tier: '陌生',
            relationshipState: '陌生',
            messageCount: 0,
            activeDays: 0,
            chatCount: 0,
            lastTs: 0,
            impressionCount: 0,
            manualImpressionCount: 0,
            hasProfile: false,
            profileDimensions: 0,
            latestStatus: '',
            sourceChatKeys: []
          };
          byId.set(actorId, row);
        }
        return row;
      };

      // ① 融合亲密度榜单
      const fused = listAllFused({ messagesDbPath, relationshipDbPath, dataDir, limit: 2000 });
      for (const r of fused.rows || []) {
        const item = ensure(r.uin);
        if (!item) continue;
        item.displayName = item.displayName || String(r.displayName || '');
        item.score = Number(r.score) || 0;
        item.baseScore = Number(r.baseScore) || 0;
        item.eventScore = Number(r.eventScore) || 0;
        item.eventDelta = Number(r.eventDelta) || 0;
        item.eventCount = Number(r.eventCount) || 0;
        item.tension = Number(r.tension) || 0;
        item.tier = String(r.tier || '陌生');
        item.relationshipState = String(r.relationshipState || item.tier);
        item.messageCount = Number(r.messageCount) || 0;
        item.activeDays = Number(r.activeDays) || 0;
        item.chatCount = Number(r.chatCount) || 0;
        item.lastTs = Math.max(item.lastTs, Number(r.lastTs) || 0);
      }

      // ② 全局人物印象
      const memPeople = typeof memory.globalMembers === 'function' ? memory.globalMembers() : memory.members('');
      for (const m of memPeople || []) {
        const item = ensure(m.userId);
        if (!item) continue;
        if (!item.displayName && m.name) item.displayName = String(m.name);
        const imps = Array.isArray(m.impressions) ? m.impressions : [];
        item.impressionCount = imps.length;
        item.manualImpressionCount = imps.filter((e) => e.origin === 'manual').length;
        item.sourceChatKeys = Array.isArray(m.sourceChatKeys) ? [...m.sourceChatKeys] : [];
        item.lastTs = Math.max(item.lastTs, Number(m.updatedAt) || 0);
      }

      // ③ 6 维画像
      const profileMap = listProfileSummaryMap(dataDir);
      for (const [aid, p] of profileMap.entries()) {
        const item = ensure(aid);
        if (!item) continue;
        if (!item.displayName && p.displayName) item.displayName = p.displayName;
        item.hasProfile = p.filledDimensions > 0;
        item.profileDimensions = p.filledDimensions;
        item.lastTs = Math.max(item.lastTs, p.updatedAt);
      }

      // ④ 仅设置了备注的人也收录
      for (const [aid, noteVal] of Object.entries(notes)) {
        if (!String(noteVal || '').trim()) continue;
        const item = ensure(aid);
        if (item) item.note = String(noteVal).trim();
      }

      // ⑤ 批量近况
      const allIds = [...byId.keys()];
      const statuses = getPersonStatuses(dataDir, allIds, { maxAgeDays: 90 });
      for (const [aid, st] of statuses.entries()) {
        const item = byId.get(aid);
        if (item && st?.line) item.latestStatus = st.line;
      }

      // 按群筛选集合
      let chatSenders = null;
      if (chatKey) {
        chatSenders = querySendersInChat(messagesDbPath, chatKey);
      }

      let rows = [...byId.values()];
      if (chatSenders) {
        rows = rows.filter((r) => chatSenders.has(r.actorId) || r.sourceChatKeys.includes(chatKey));
      }

      const counts = { all: rows.length, qq: 0, bilibili: 0, douyin: 0 };
      for (const r of rows) {
        if (r.platform === 'bilibili') counts.bilibili += 1;
        else if (r.platform === 'douyin') counts.douyin += 1;
        else counts.qq += 1;
      }

      if (platformFilter && platformFilter !== 'all') {
        rows = rows.filter((r) => r.platform === platformFilter);
      }
      if (q) {
        rows = rows.filter((r) =>
          r.actorId.toLowerCase().includes(q)
          || r.displayName.toLowerCase().includes(q)
          || r.note.toLowerCase().includes(q)
          || r.latestStatus.toLowerCase().includes(q)
        );
      }

      if (sort === 'messages') {
        rows.sort((a, b) => b.messageCount - a.messageCount || b.score - a.score);
      } else if (sort === 'lastTs') {
        rows.sort((a, b) => b.lastTs - a.lastTs || b.score - a.score);
      } else if (sort === 'impressions') {
        rows.sort((a, b) => b.impressionCount - a.impressionCount || b.score - a.score);
      } else {
        rows.sort((a, b) => b.score - a.score || b.impressionCount - a.impressionCount || b.messageCount - a.messageCount);
      }

      const total = rows.length;
      return json(res, 200, {
        ok: true,
        total,
        counts,
        rows: rows.slice(offset, offset + limit)
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 2. 单人完整人物档案（5 大模块全量聚合） ────────────────────────────
  router.add('GET', /^\/api\/local\/people\/([^/]+)\/dossier$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });

      const cfg = getConfig();
      const note = String(cfg.memberNotes?.[actorId] || '');
      const platform = platformOfActor(actorId);
      const platformLabel = platformLabelOf(platform);

      const chatStats = queryActorChatStats(messagesDbPath, actorId);
      const mem = memory.getMember('', actorId);
      const profile = getPersonProfile(dataDir, actorId);
      const profileHistory = listSupersededHistory(dataDir, { actorId, limit: 30 });
      const statusMap = getPersonStatuses(dataDir, [actorId], { maxAgeDays: 180 });
      const status = statusMap.get(actorId) || null;
      const intimacyRaw = getPersonIntimacyFused(actorId, {
        messagesDbPath,
        relationshipDbPath,
        dataDir,
        withEvents: false
      });
      const intimacyEvents = listEvents(dataDir, actorId, { limit: 60 });
      const milestones = personMilestones(actorId, { messagesDbPath, max: 6 });
      const relationalFacts = getRelationalFacts(actorId, { messagesDbPath });

      // 合并共同群列表（messages.sqlite + memory sourceChatKeys）
      const groupMap = new Map(chatStats.sharedGroups.map((g) => [g.chatKey, g]));
      for (const ck of (mem?.sourceChatKeys || [])) {
        if (!groupMap.has(ck)) {
          groupMap.set(ck, {
            chatKey: ck,
            kind: ck.startsWith('private:') ? 'private' : 'group',
            messageCount: 0,
            mentions: 0,
            firstTs: 0,
            lastTs: 0,
            senderName: ''
          });
        }
      }
      const sharedGroups = [...groupMap.values()].sort((a, b) => b.lastTs - a.lastTs || b.messageCount - a.messageCount);

      const displayName = note
        || intimacyRaw?.displayName
        || profile?.displayName
        || mem?.name
        || chatStats.aliases[0]?.name
        || actorId;

      const allNames = [...new Set([
        note,
        displayName,
        mem?.name,
        profile?.displayName,
        ...chatStats.aliases.map((a) => a.name)
      ].filter(Boolean))];

      const impressions = (mem?.impressions || []).map((imp) => ({
        content: String(imp.content || ''),
        origin: String(imp.origin || 'model'),
        manual: imp.origin === 'manual',
        createdAt: Number(imp.createdAt) || 0,
        lastObservedAt: Number(imp.lastObservedAt) || Number(imp.createdAt) || 0,
        sourceChatKeys: Array.isArray(imp.sourceChatKeys) ? [...imp.sourceChatKeys] : []
      })).sort((a, b) => (b.manual ? 1 : 0) - (a.manual ? 1 : 0) || (b.lastObservedAt - a.lastObservedAt));

      const episodes = queryActorEpisodes(dataDir, actorId, allNames, 25);
      const livingMemories = queryActorLivingMemories(
        livingMemory,
        actorId,
        allNames,
        sharedGroups.map((g) => g.chatKey),
        20
      );

      const firstTs = chatStats.firstTs || Number(mem?.createdAt) || 0;
      const lastTs = Math.max(chatStats.lastTs, Number(intimacyRaw?.metrics?.lastInteractionAt) || 0, Number(mem?.updatedAt) || 0);
      const daysKnown = firstTs > 0 ? Math.max(1, Math.round((Date.now() - firstTs) / 86400000)) : 0;

      return json(res, 200, {
        ok: true,
        header: {
          actorId,
          platform,
          platformLabel,
          note,
          displayName,
          rawName: String(intimacyRaw?.displayName || mem?.name || chatStats.aliases[0]?.name || ''),
          aliases: chatStats.aliases,
          sharedGroups,
          daysKnown,
          firstTs,
          lastTs,
          messageCount: Number(intimacyRaw?.metrics?.messageCount) || chatStats.totalMessages,
          activeDays: Number(intimacyRaw?.metrics?.activeDays) || 0,
          mentions: Number(intimacyRaw?.metrics?.mentions) || 0,
          rounds: Number(intimacyRaw?.metrics?.rounds) || 0,
          status,
          linkedActors: Array.isArray(cfg.linkedActors?.[actorId]) ? cfg.linkedActors[actorId] : []
        },
        intimacy: intimacyRaw ? {
          score: intimacyRaw.score,
          baseScore: intimacyRaw.baseScore,
          eventScore: intimacyRaw.eventScore,
          eventDelta: intimacyRaw.eventDelta,
          eventCount: intimacyRaw.eventCount,
          tension: intimacyRaw.tension || 0,
          soothedRecently: Boolean(intimacyRaw.soothedRecently),
          tier: intimacyRaw.tier,
          relationshipState: intimacyRaw.relationshipState || intimacyRaw.tier,
          rank: intimacyRaw.rank ?? null,
          total: intimacyRaw.total ?? 0,
          eventByKind: intimacyRaw.eventByKind || {},
          recentHighlights: intimacyRaw.recentHighlights || [],
          events: intimacyEvents,
          eventKinds: EVENT_KINDS
        } : {
          score: 0,
          baseScore: 0,
          eventScore: 0,
          eventDelta: 0,
          eventCount: intimacyEvents.length,
          tension: 0,
          soothedRecently: false,
          tier: '陌生',
          relationshipState: '陌生',
          rank: null,
          total: 0,
          eventByKind: {},
          recentHighlights: [],
          events: intimacyEvents,
          eventKinds: EVENT_KINDS
        },
        profile: {
          data: profile,
          dimensionsMeta: PROFILE_DIMENSIONS,
          history: profileHistory
        },
        impressions,
        episodes,
        livingMemories,
        timeline: {
          milestones: milestones || [],
          relationalFacts: relationalFacts || null
        }
      });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 3. 修改/清空人物备注 ────────────────────────────────────────────────
  router.add('PUT', /^\/api\/local\/people\/([^/]+)\/note$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const note = updateActorNote(actorId, body?.note ?? '', getConfig, updateConfig);
      auditWrite?.('local.dossier.note', actorId, { req, after: { note } });
      emit?.('memory-update', { chatKey: '', actorId, phase: 'note-update' });
      return json(res, 200, { ok: true, actorId, note });
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 4. 编辑/清空 6 维立体人物画像 ────────────────────────────────────────
  router.add('PUT', /^\/api\/local\/people\/([^/]+)\/profile$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const dimensions = body?.dimensions && typeof body.dimensions === 'object' ? body.dimensions : body;
      const result = upsertPersonProfile(dataDir, {
        actorId,
        displayName: String(body?.displayName || ''),
        dimensions,
        reason: 'manual-edit',
        allowClear: true
      });
      if (!result.ok) return json(res, 400, result);
      auditWrite?.('local.dossier.profile', actorId, { req, after: { supersededCount: result.supersededCount } });
      emit?.('memory-update', { chatKey: '', actorId, phase: 'profile-update' });
      return json(res, 200, result);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 5. 恢复一条被替换的画像历史 ──────────────────────────────────────────
  router.add('POST', /^\/api\/local\/people\/([^/]+)\/profile\/restore$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const result = restoreSupersededHistory(dataDir, body?.historyId ?? body?.id);
      if (!result.ok) return json(res, 400, result);
      auditWrite?.('local.dossier.profile-restore', actorId, { req, after: result });
      return json(res, 200, result);
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 6. 编辑/清空最新近况 ────────────────────────────────────────────────
  router.add('PUT', /^\/api\/local\/people\/([^/]+)\/status$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const line = String(body?.status ?? body?.line ?? '').trim().slice(0, 80);
      const ok = setPersonStatus(dataDir, {
        uin: actorId,
        line,
        chatKey: String(body?.chatKey || '')
      });
      if (!ok) return json(res, 400, { ok: false, error: '近况保存失败' });
      auditWrite?.('local.dossier.status', actorId, { req, after: { line } });
      return json(res, 200, { ok: true, actorId, status: line });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 7. 新增印象（默认人工锁定保护） ──────────────────────────────────────
  router.add('POST', /^\/api\/local\/people\/([^/]+)\/impressions$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const content = String(body?.content ?? '').trim().slice(0, 300);
      if (!content) return json(res, 400, { ok: false, error: '印象内容不能为空' });
      const chatKey = String(body?.chatKey || '').trim();
      const name = String(body?.name || '').trim().slice(0, 60);
      const origin = body?.manual === false ? 'model' : 'manual';
      const entry = memory.append(chatKey, 'memberImpression', content, {
        userId: actorId,
        target: name || actorId,
        origin
      });
      auditWrite?.('local.dossier.impression-add', actorId, { req, after: { chatKey, origin } });
      emit?.('memory-update', { chatKey, actorId, phase: 'impression-add' });
      return json(res, 200, { ok: true, entry });
    } catch (error) {
      return json(res, 400, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 8. 编辑单条印象或切换「人工锁定保护」 ────────────────────────────────
  router.add('PUT', /^\/api\/local\/people\/([^/]+)\/impressions$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const oldContent = String(body?.oldContent ?? body?.content ?? '').trim();
      const nextContent = String(body?.newContent ?? body?.content ?? oldContent).trim().slice(0, 300);
      if (!oldContent || !nextContent) return json(res, 400, { ok: false, error: '缺少印象正文' });

      const nextOrigin = typeof body?.manual === 'boolean'
        ? (body.manual ? 'manual' : 'consolidated')
        : (nextContent !== oldContent ? 'manual' : '');
      const updated = memory.people.updateImpression(actorId, oldContent, {
        newContent: nextContent,
        origin: nextOrigin
      });
      if (!updated) return json(res, 404, { ok: false, error: '找不到该条印象' });
      auditWrite?.('local.dossier.impression-edit', actorId, { req, after: { origin: updated.origin } });
      emit?.('memory-update', { chatKey: '', actorId, phase: 'impression-edit' });
      return json(res, 200, { ok: true, content: updated.content, origin: updated.origin, manual: updated.origin === 'manual' });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 9. 删除单条印象（需 confirm: true） ──────────────────────────────────
  router.add('DELETE', /^\/api\/local\/people\/([^/]+)\/impressions$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      if (body?.confirm !== true) return json(res, 409, { ok: false, error: '删除印象需要 confirm === true' });
      const content = String(body?.content ?? '').trim();
      if (!content) return json(res, 400, { ok: false, error: '缺少要删除的印象内容' });
      const removed = memory.remove('', 'memberImpression', { userId: actorId, content });
      auditWrite?.('local.dossier.impression-delete', actorId, { req, after: { removed } });
      emit?.('memory-update', { chatKey: '', actorId, phase: 'impression-delete' });
      return json(res, 200, { ok: true, removed });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 10. 补记一条亲密度事件 ───────────────────────────────────────────────
  router.add('POST', /^\/api\/local\/people\/([^/]+)\/intimacy-event$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const body = await readBody(req).catch(() => ({}));
      const kind = String(body?.kind ?? '').trim();
      const chatKey = normalizeChatKey(body?.chatKey || '') || `private:${actorId}`;
      const r = recordEvent(String(dataDir), {
        uin: actorId,
        chatKey,
        kind,
        note: String(body?.note ?? '').slice(0, 200),
        noDedupe: body?.noDedupe === true
      });
      if (!r.ok) return json(res, 400, r);
      auditWrite?.('local.dossier.intimacy-add', actorId, { req, after: { kind, chatKey, id: r.id } });
      return json(res, 200, { ok: true, id: r.id, duplicate: !!r.duplicate, weight: r.weight });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 11. 撤销/删除一条亲密度事件 ──────────────────────────────────────────
  router.add('DELETE', /^\/api\/local\/people\/([^/]+)\/intimacy-event\/(\d+)$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      const eventId = Number(params[2]);
      if (!actorId || !Number.isInteger(eventId) || eventId <= 0) {
        return json(res, 400, { ok: false, error: '无效的参数' });
      }
      const r = deleteEvent(String(dataDir), eventId);
      if (!r.ok) return json(res, 404, r);
      auditWrite?.('local.dossier.intimacy-delete', actorId, { req, after: { eventId } });
      return json(res, 200, { ok: true, deleted: r.deleted });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 12. 一键触发 AI 刷新该人画像/印象 ───────────────────────────────────
  router.add('POST', /^\/api\/local\/people\/([^/]+)\/refresh-ai$/, async (req, res, params) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      if (!orchestrator || typeof orchestrator.consolidateMemoryForChat !== 'function') {
        return json(res, 503, { ok: false, error: '当前运行端未启用记忆整理模块' });
      }
      const body = await readBody(req).catch(() => ({}));
      let chatKey = String(body?.chatKey || '').trim();
      if (!chatKey) {
        const stats = queryActorChatStats(messagesDbPath, actorId);
        chatKey = stats.sharedGroups[0]?.chatKey || '';
      }
      if (!chatKey) {
        return json(res, 400, { ok: false, error: '该用户暂无聊天记录，无法触发 AI 整理' });
      }
      if (orchestrator.consolidating?.has(chatKey)) {
        return json(res, 409, { ok: false, error: `会话 ${chatKey} 正在整理中，请稍候` });
      }
      orchestrator.consolidating?.add(chatKey);
      emit?.('memory-update', { chatKey, phase: 'consolidate-start', userIds: [actorId] });
      orchestrator.consolidateMemoryForChat(chatKey, { userIds: [actorId], force: true })
        .then((result) => {
          emit?.('memory-update', { chatKey, phase: 'consolidate-done', actorId, ...(result || {}) });
        })
        .catch((error) => {
          emit?.('memory-update', { chatKey, phase: 'consolidate-error', actorId, error: String(error?.message ?? error) });
        })
        .finally(() => orchestrator.consolidating?.delete(chatKey));
      auditWrite?.('local.dossier.refresh-ai', actorId, { req, after: { chatKey } });
      return json(res, 202, { ok: true, started: true, chatKey, actorId });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });

  // ── 13. 某人的历史聊天记录（按群/跨群筛选 + 机器人上下文回复） ──────────
  router.add('GET', /^\/api\/local\/people\/([^/]+)\/messages$/, async (req, res, params, url) => {
    try {
      const actorId = decodeActorParam(params[1]);
      if (!actorId) return json(res, 400, { ok: false, error: '无效的用户标识' });
      const chatKey = String(url.searchParams.get('chatKey') || '').trim();
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 30));
      const beforeTs = Math.max(0, Number(url.searchParams.get('before')) || 0);
      const data = queryActorMessages(messagesDbPath, actorId, { chatKey, limit, beforeTs });
      return json(res, 200, { ok: true, actorId, chatKey, ...data });
    } catch (error) {
      return json(res, 500, { ok: false, error: String(error?.message ?? error) });
    }
  });
}
