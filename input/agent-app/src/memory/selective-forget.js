// [layer: core-bot] 4 场景手动选择性遗忘引擎 + 聊天内 /forget 指令
//
// ★ 产品原则（用户 Q10 明确拍板）：
//   - 默认永久保留（retentionDays = 0），绝不静默自动删除老数据；
//   - 把能力投入到可预览（Dry-Run）、可控、多维度的手动选择性遗忘：
//     1) person：按人遗忘（auto-only 保留手动印象与备注 / full 彻底清理 6 处数据）
//     2) chat：按群/按私聊遗忘（会话印象来源、交接、living-memory、lessons、memes，可选消息历史）
//     3) time-range：按时间段清理（支持 sinceMs/untilMs 或 recentHours 如 24h / 7d）
//     4) filter：按条件筛选清理（archived-low-salience / recent-learning-batches / old-messages）

import { DATA_DIR, getConfig } from '../core/config.js';
import { setMemberNote } from './memory-global.js';
import { deleteImpressionVectorsByFilter } from './impression-vectors.js';
import { removeLessonsByFilter } from '../lessons/store.js';
import { removeMemesByFilter } from '../memes/store.js';
import { listLearningBatches, rollbackLearningBatch } from '../learning/self-learning.js';

function toPositiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 安全统计/删除 messages.sqlite 中的历史消息（仅当显式勾选 includeMessages 时触碰）。 */
function handleMessagesStore(store, { chatKey = '', userId = '', sinceMs = 0, untilMs = 0, dryRun = true } = {}) {
  const db = store?.db || store?._db;
  if (!db) return { matched: 0, deleted: 0 };
  const clauses = [];
  const args = [];
  if (chatKey) { clauses.push('chat_key = ?'); args.push(chatKey); }
  if (userId) { clauses.push('sender_id = ?'); args.push(String(userId)); }
  if (sinceMs > 0) { clauses.push('ts >= ?'); args.push(sinceMs); }
  if (untilMs > 0) { clauses.push('ts <= ?'); args.push(untilMs); }
  if (!clauses.length) return { matched: 0, deleted: 0 };
  try {
    const where = clauses.join(' AND ');
    const matched = Number(db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get(...args)?.n || 0);
    if (dryRun || !matched) return { matched, deleted: 0 };
    const r = db.prepare(`DELETE FROM messages WHERE ${where}`).run(...args);
    return { matched, deleted: Number(r?.changes || 0) };
  } catch {
    return { matched: 0, deleted: 0 };
  }
}

/**
 * 统一执行选择性遗忘（dryRun=true 仅做预览计数与样例，dryRun=false 才真正清理）。
 */
export function runSelectiveForget(spec = {}, deps = {}) {
  const dryRun = spec.dryRun !== false;
  const kind = String(spec.kind || spec.mode || '').trim().toLowerCase();
  const dataDir = deps.dataDir || DATA_DIR;
  const memory = deps.memory || null;
  const livingMemory = deps.livingMemory || null;
  const livingStore = deps.livingStore || livingMemory?.serviceInstance?.({ create: false })?.store || null;
  const messageStore = deps.store || deps.messageStore || null;
  const includeMessages = spec.includeMessages === true;

  const summary = {
    ok: true,
    dryRun,
    kind,
    totalMatched: 0,
    totalDeleted: 0,
    breakdown: {},
    samples: []
  };

  const addBucket = (name, res) => {
    const matched = Number(res?.matched || 0);
    const deleted = Number(res?.deleted || 0);
    summary.breakdown[name] = { matched, deleted };
    summary.totalMatched += matched;
    summary.totalDeleted += deleted;
    if (Array.isArray(res?.samples)) {
      for (const s of res.samples) {
        if (s && summary.samples.length < 12) summary.samples.push(`${name}: ${String(s).slice(0, 80)}`);
      }
    }
  };

  if (kind === 'person') {
    const userId = String(spec.userId || '').trim();
    if (!/^\d{1,15}$/.test(userId)) throw new Error('按人遗忘需要有效的 QQ 号（userId）');
    const level = String(spec.level || 'auto-only').trim() === 'full' ? 'full' : 'auto-only';
    const onlyAuto = level === 'auto-only';

    // 1. GlobalPersonMemoryStore 人物印象
    if (memory?.people) {
      const person = memory.people.get(userId);
      const imps = Array.isArray(person?.impressions) ? person.impressions : [];
      const targetImps = onlyAuto ? imps.filter((i) => i.origin !== 'manual') : imps;
      const keepImps = onlyAuto ? imps.filter((i) => i.origin === 'manual') : [];
      const res = {
        matched: targetImps.length,
        deleted: 0,
        samples: targetImps.slice(0, 4).map((i) => i.content)
      };
      if (!dryRun && targetImps.length) {
        if (onlyAuto) {
          if (keepImps.length) {
            memory.people.replace('', userId, person.name || userId, keepImps.map((i) => i.content), { origin: 'manual' });
          } else {
            memory.people.removeMember(userId);
          }
        } else {
          memory.people.removeMember(userId);
        }
        res.deleted = targetImps.length;
      }
      addBucket('impressions', res);
    }

    // 2. 人物印象向量库
    addBucket('impressionVectors', deleteImpressionVectorsByFilter({ dataDir, actorId: userId, onlyAuto, dryRun }));

    // 3. 人物备注（仅 full 模式清除）
    if (!onlyAuto) {
      const hasNote = Boolean(String(getConfig()?.memberNotes?.[userId] || '').trim());
      if (hasNote && !dryRun) {
        try { setMemberNote(userId, ''); } catch { /* ignore */ }
      }
      addBucket('memberNote', { matched: hasNote ? 1 : 0, deleted: hasNote && !dryRun ? 1 : 0 });
    }

    // 4. LivingMemory（private:<userId> 作用域 + 内容/实体含该 QQ 号的卡片）
    if (livingStore) {
      const r1 = livingStore.deleteByFilter({ scopeKey: `private:${userId}`, dryRun });
      const r2 = livingStore.deleteByFilter({ textLike: userId, dryRun });
      // 去重估算：若 private:<userId> 已被 r1 计入，r2 在真实执行时只删剩余
      addBucket('livingMemory', {
        matched: dryRun ? Math.max(r1.matched, r2.matched) : (r1.matched + r2.matched),
        deleted: (r1.deleted || 0) + (r2.deleted || 0),
        samples: [...(r1.samples || []), ...(r2.samples || [])].slice(0, 4)
      });
    }

    // 5. Lessons（private:<userId>）
    addBucket('lessons', removeLessonsByFilter({ chatKey: `private:${userId}`, dryRun }));

    // 6. Memes（private:<userId>）
    addBucket('memes', removeMemesByFilter({ chatKey: `private:${userId}`, dryRun }));

    if (includeMessages && messageStore) {
      addBucket('messages', handleMessagesStore(messageStore, { userId, dryRun }));
    }
    return summary;
  }

  if (kind === 'chat') {
    const chatKey = String(spec.chatKey || '').trim();
    if (!/^(group|private):\d+$/.test(chatKey)) throw new Error('按会话遗忘需要合法的 chatKey（group:群号 或 private:QQ号）');

    // 1. 人物印象来源 + 会话交接
    if (memory) {
      const members = memory.members(chatKey) || [];
      const impCount = members.reduce((acc, m) => acc + (m.impressions?.length || 0), 0);
      const hasHandoff = Boolean(memory.getHandoff(chatKey));
      if (!dryRun) memory.clear(chatKey);
      addBucket('chatImpressions', { matched: impCount, deleted: dryRun ? 0 : impCount });
      addBucket('handoff', { matched: hasHandoff ? 1 : 0, deleted: (!dryRun && hasHandoff) ? 1 : 0 });
    }

    // 2. 人物向量
    addBucket('impressionVectors', deleteImpressionVectorsByFilter({ dataDir, chatKey, dryRun }));

    // 3. LivingMemory
    if (livingStore) {
      addBucket('livingMemory', livingStore.deleteByFilter({ scopeKey: chatKey, dryRun }));
    }

    // 4. Lessons & Memes
    addBucket('lessons', removeLessonsByFilter({ chatKey, dryRun }));
    addBucket('memes', removeMemesByFilter({ chatKey, dryRun }));

    // 5. 可选消息历史
    if (includeMessages && messageStore) {
      addBucket('messages', handleMessagesStore(messageStore, { chatKey, dryRun }));
    }
    return summary;
  }

  if (kind === 'time-range') {
    let sinceMs = toPositiveInt(spec.sinceMs);
    let untilMs = toPositiveInt(spec.untilMs);
    const recentHours = Number(spec.recentHours || 0);
    if (recentHours > 0 && !sinceMs) {
      sinceMs = Date.now() - Math.round(recentHours * 3600_000);
    }
    if (!sinceMs && !untilMs) throw new Error('按时间段清理必须提供 sinceMs / untilMs / recentHours 之一');
    const chatKey = String(spec.chatKey || '').trim();

    if (livingStore) {
      addBucket('livingMemory', livingStore.deleteByFilter({ scopeKey: chatKey, sinceMs, untilMs, dryRun }));
    }
    addBucket('lessons', removeLessonsByFilter({ chatKey, sinceMs, untilMs, dryRun }));
    addBucket('memes', removeMemesByFilter({ chatKey, sinceMs, untilMs, dryRun }));
    if (includeMessages && messageStore) {
      addBucket('messages', handleMessagesStore(messageStore, { chatKey, sinceMs, untilMs, dryRun }));
    }
    return summary;
  }

  if (kind === 'filter') {
    const preset = String(spec.preset || '').trim();
    if (preset === 'archived-low-salience') {
      if (livingStore) {
        const r1 = livingStore.deleteByFilter({ status: 'archived', dryRun });
        const r2 = livingStore.deleteByFilter({ maxSalience: Number(spec.maxSalience) || 0.25, dryRun });
        addBucket('livingMemory', {
          matched: r1.matched + r2.matched,
          deleted: r1.deleted + r2.deleted,
          samples: [...(r1.samples || []), ...(r2.samples || [])].slice(0, 6)
        });
      }
      return summary;
    }

    if (preset === 'recent-learning-batches') {
      const days = Math.max(1, Math.min(90, Number(spec.days) || 7));
      const cutoff = Date.now() - days * 86400_000;
      const batches = listLearningBatches(dataDir, { limit: 50 })
        .filter((b) => b.status !== 'rolled_back' && Number(b.createdAt) >= cutoff);
      let deletedCount = 0;
      if (!dryRun) {
        for (const b of batches) {
          const r = rollbackLearningBatch({ dataDir, batchId: b.batchId, reason: 'manual_selective_forget', livingMemoryStore: livingStore });
          if (r?.ok) deletedCount += 1;
        }
      }
      addBucket('learningBatches', {
        matched: batches.length,
        deleted: deletedCount,
        samples: batches.slice(0, 5).map((b) => `${b.batchId} (${b.summary || b.tier})`)
      });
      return summary;
    }

    if (preset === 'old-messages') {
      const olderThanDays = Math.max(1, Math.min(3650, Number(spec.olderThanDays) || 90));
      const untilMs = Date.now() - olderThanDays * 86400_000;
      if (messageStore) {
        addBucket('messages', handleMessagesStore(messageStore, { untilMs, dryRun }));
      }
      return summary;
    }

    throw new Error(`未知筛选条件：${preset || '(空)'}`);
  }

  throw new Error(`不支持的选择性遗忘类型：${kind || '(空)'}`);
}

/** 解析聊天内 /forget 指令（返回 null 表示非 /forget 指令）。 */
export function parseForgetCommand(text) {
  const raw = String(text || '').trim();
  const m = /^\/forget(?:\s+(.+))?$/i.exec(raw);
  if (!m) return null;
  const rest = String(m[1] || '').trim();
  const confirm = /(?:^|\s)(?:--confirm|确认|confirm)(?:\s|$)/i.test(rest);
  const cleaned = rest.replace(/(?:^|\s)(?:--confirm|确认|confirm)(?=\s|$)/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === 'help') return { action: 'help', confirm: false };
  if (/^(?:me|我)$/i.test(cleaned)) return { action: 'me', confirm };
  if (/^(?:group|本群|群)$/i.test(cleaned)) return { action: 'group', confirm };
  const qqMatch = /^(\d{5,15})(?:\s+(full|全部))?$/i.exec(cleaned);
  if (qqMatch) {
    return { action: 'person', userId: qqMatch[1], level: qqMatch[2] ? 'full' : 'auto-only', confirm };
  }
  const recentMatch = /^recent\s+(\d+)\s*(h|小时|d|天)$/i.exec(cleaned);
  if (recentMatch) {
    const val = Math.max(1, Math.min(720, Number(recentMatch[1])));
    const unit = recentMatch[2].toLowerCase();
    const hours = (unit === 'd' || unit === '天') ? val * 24 : val;
    return { action: 'recent', recentHours: hours, confirm };
  }
  return { action: 'invalid', raw: cleaned, confirm: false };
}

/** 在聊天中执行 /forget 指令（先默认 Dry-Run 预览，带 --confirm / 确认 时真正执行）。 */
export function executeForgetCommand({ text, senderId, chatKey, isAdmin = false, deps = {} } = {}) {
  const parsed = parseForgetCommand(text);
  if (!parsed) return null;

  if (parsed.action === 'help' || parsed.action === 'invalid') {
    return {
      handled: true,
      reply: [
        '选择性遗忘指令用法（默认先预览，末尾加「确认」才执行）：',
        '- /forget me [确认]：清理关于我自己的自动提取记忆',
        '- /forget <QQ号> [全部] [确认]：管理员按人清理记忆',
        '- /forget group [确认]：管理员清理本群全部记忆与交接',
        '- /forget recent <24h|7d> [确认]：管理员清理本会话最近一段时间的记忆'
      ].join('\n')
    };
  }

  let spec = null;
  if (parsed.action === 'me') {
    const uid = String(senderId || '').trim();
    if (!/^\d{5,15}$/.test(uid)) return { handled: true, reply: '无法识别你的 QQ 号，无法执行 /forget me。' };
    spec = { kind: 'person', userId: uid, level: 'auto-only', dryRun: !parsed.confirm };
  } else {
    if (!isAdmin) {
      return { handled: true, reply: '仅管理员可执行该范围的遗忘操作；普通成员可使用 /forget me 清理自己的自动提取记忆。' };
    }
    if (parsed.action === 'person') {
      spec = { kind: 'person', userId: parsed.userId, level: parsed.level, dryRun: !parsed.confirm };
    } else if (parsed.action === 'group') {
      spec = { kind: 'chat', chatKey, dryRun: !parsed.confirm };
    } else if (parsed.action === 'recent') {
      spec = { kind: 'time-range', chatKey, recentHours: parsed.recentHours, dryRun: !parsed.confirm };
    }
  }

  const res = runSelectiveForget(spec, deps);
  const parts = Object.entries(res.breakdown)
    .filter(([, v]) => (v.matched || 0) > 0)
    .map(([k, v]) => `${k} ${res.dryRun ? v.matched : v.deleted} 条`);
  if (res.dryRun) {
    if (!res.totalMatched) return { handled: true, result: res, reply: '预览完成：没有命中任何可遗忘的记录。' };
    return {
      handled: true,
      result: res,
      reply: `【选择性遗忘预览】共命中 ${res.totalMatched} 条（${parts.join('、')}）。如确认清理，请在原指令末尾加上「确认」再发一次。`
    };
  }
  return {
    handled: true,
    result: res,
    reply: res.totalDeleted > 0
      ? `已完成选择性遗忘，共清理 ${res.totalDeleted} 条（${parts.join('、')}）。`
      : '执行完成，未发现需要清理的记录。'
  };
}
