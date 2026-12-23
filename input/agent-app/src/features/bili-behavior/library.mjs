import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

let tmpSeq = 0;

/**
 * 原子写盘：先写同目录临时文件，再通过 rename 覆盖目标文件，避免进程中断产生半行或坏 JSON。
 * @param {string} filePath 目标文件路径
 * @param {string} content 完整文本内容
 * @param {object} [fsOps] 可注入的文件系统实现（默认 node:fs/promises）
 */
export async function atomicWriteText(filePath, content, fsOps = nodeFs) {
  const dir = path.dirname(filePath);
  await fsOps.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpSeq}.${Date.now()}`;
  try {
    await fsOps.writeFile(tmpPath, content, 'utf8');
    await fsOps.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fsOps.unlink(tmpPath);
    } catch {
      // 临时文件可能尚未创建或已被清理，忽略清理异常以保留原始错误
    }
    throw err;
  }
}

/**
 * 读取 JSONL 文件中的全部记录；文件不存在时返回空数组。
 * @param {string} filePath
 * @param {object} [fsOps]
 * @returns {Promise<Array<object>>}
 */
export async function readJsonl(filePath, fsOps = nodeFs) {
  let raw;
  try {
    raw = await fsOps.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    rows.push(JSON.parse(line));
  }
  return rows;
}

/**
 * 将记录数组完整序列化为 JSONL 并原子写盘。
 * @param {string} filePath
 * @param {Array<object>} rows
 * @param {object} [fsOps]
 */
export async function writeJsonl(filePath, rows, fsOps = nodeFs) {
  const content = rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  await atomicWriteText(filePath, content, fsOps);
}

/**
 * 原子追加单条 JSONL 记录（读旧内容 + 拼接新行 + 写临时文件再 rename，杜绝半行）。
 * @param {string} filePath
 * @param {object} row
 * @param {object} [fsOps]
 */
export async function appendJsonl(filePath, row, fsOps = nodeFs) {
  let existing = '';
  try {
    existing = await fsOps.readFile(filePath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const line = `${JSON.stringify(row)}\n`;
  const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing;
  await atomicWriteText(filePath, prefix + line, fsOps);
}

/**
 * 按本地时区将时间戳格式化为 YYYY-MM-DD。
 * @param {number} ts
 * @returns {string}
 */
export function localDateKey(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeVideoRow(row, now) {
  const out = {
    bvid: String(row.bvid ?? ''),
    title: String(row.title ?? ''),
    desc: String(row.desc ?? ''),
    authorId: row.authorId != null ? String(row.authorId) : '',
    author: String(row.author ?? ''),
    partition: String(row.partition ?? ''),
    durationSec: Number(row.durationSec ?? 0),
    watchedSec: Number(row.watchedSec ?? 0),
    source: String(row.source ?? ''),
    firstSeenAt: Number(row.firstSeenAt ?? now),
    lastSeenAt: Number(row.lastSeenAt ?? now),
    commentCount: Number(row.commentCount ?? 0),
  };
  if (row.myCommentRpid != null && row.myCommentRpid !== '') {
    out.myCommentRpid = String(row.myCommentRpid);
  }
  return out;
}

function normalizeCommentRow(row, now) {
  return {
    bvid: String(row.bvid ?? ''),
    rpid: String(row.rpid ?? ''),
    rootRpid: row.rootRpid != null ? String(row.rootRpid) : '',
    parentRpid: row.parentRpid != null ? String(row.parentRpid) : '',
    text: String(row.text ?? ''),
    authorId: row.authorId != null ? String(row.authorId) : '',
    author: String(row.author ?? ''),
    likes: Number(row.likes ?? 0),
    isHot: Boolean(row.isHot ?? false),
    ctime: Number(row.ctime ?? 0),
    storedAt: Number(row.storedAt ?? now),
    isMine: Boolean(row.isMine ?? false),
    repliedByMe: Boolean(row.repliedByMe ?? false),
  };
}

/**
 * 创建 B 站行为资料库实例。
 * @param {object} options
 * @param {string} options.dir 资料库落盘目录
 * @param {{ now: () => number }} [options.clock] 时钟注入
 * @param {object} [options.fsOps] 文件系统注入（用于离线测试异常场景）
 */
export function createLibrary({ dir, clock = { now: () => Date.now() }, fsOps = nodeFs }) {
  if (!dir || typeof dir !== 'string') {
    throw new TypeError('createLibrary requires a non-empty dir path');
  }

  const files = {
    videos: path.join(dir, 'videos.jsonl'),
    comments: path.join(dir, 'comments.jsonl'),
    replies: path.join(dir, 'replies.jsonl'),
    digest: path.join(dir, 'digest.jsonl'),
    pending: path.join(dir, 'pending.jsonl'),
    dm: path.join(dir, 'dm.jsonl'),
  };

  let seenBvidsCache = null;

  async function ensureSeenCache() {
    if (seenBvidsCache !== null) return seenBvidsCache;
    const videos = await readJsonl(files.videos, fsOps);
    seenBvidsCache = new Set(videos.map((v) => v.bvid).filter(Boolean));
    return seenBvidsCache;
  }

  /**
   * 私信（会话级）：落盘留痕。
   * ★ 去重不在这里做（append-only 文件不该回头改），但行里必须留够信息让引擎重启后能重建水位：
   *   `msgKey` = 那条消息的身份（协议端 msg_key，没有就用时间戳）、`sessionTs` = 会话更新时间、
   *   `kind` = 'in'（收到的）或 'reply'（我们回的）、`unread` / `isAdmin` 供看板展示。
   */
  async function appendDm(row) {
    const normalized = {
      talker: String(row?.talker ?? ''),
      kind: ['reply', 'unknown'].includes(row?.kind) ? row.kind : 'in',
      ...(row?.accountId ? { accountId: String(row.accountId) } : {}),
      unread: Number(row?.unread) || 0,
      ts: Number(row?.ts) || clock.now(),
      sessionTs: Number(row?.sessionTs) || 0,
      msgKey: String(row?.msgKey ?? ''),
      at: clock.now(),
      preview: String(row?.preview ?? '').slice(0, 200),
      isAdmin: row?.isAdmin === true,
    };
    await appendJsonl(files.dm, normalized, fsOps);
    return normalized;
  }

  async function readDm(limit = 50) {
    const rows = await readJsonl(files.dm, fsOps);
    return rows.slice(-Math.max(1, limit));
  }

  // 先排他占位再发，进程中断、未知回执或结果落盘失败都保留占位，等待核对。
  async function claimDmReply(accountId, talker, msgKey) {
    const key = createHash('sha256').update(JSON.stringify([accountId, talker, msgKey])).digest('hex');
    const file = path.join(dir, 'dm-holds', key);
    await fsOps.mkdir(path.dirname(file), { recursive: true });
    try {
      await fsOps.writeFile(file, JSON.stringify({ accountId, talker, msgKey, at: clock.now() }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code === 'EEXIST') return null;
      throw error;
    }
    return () => fsOps.unlink(file);
  }

  async function appendVideo(row) {    const normalized = normalizeVideoRow(row, clock.now());
    await appendJsonl(files.videos, normalized, fsOps);
    if (seenBvidsCache !== null && normalized.bvid) {
      seenBvidsCache.add(normalized.bvid);
    }
    return normalized;
  }

  async function appendComment(row) {
    const normalized = normalizeCommentRow(row, clock.now());
    await appendJsonl(files.comments, normalized, fsOps);
    return normalized;
  }

  async function appendReply(row) {
    const normalized = normalizeCommentRow(row, clock.now());
    await appendJsonl(files.replies, normalized, fsOps);
    return normalized;
  }

  async function hasSeenVideo(bvid) {
    if (!bvid) return false;
    const cache = await ensureSeenCache();
    return cache.has(String(bvid));
  }

  async function readVideos() {
    return readJsonl(files.videos, fsOps);
  }

  async function readComments() {
    return readJsonl(files.comments, fsOps);
  }

  async function readReplies() {
    return readJsonl(files.replies, fsOps);
  }

  async function readDigests() {
    return readJsonl(files.digest, fsOps);
  }

  async function todayCounts(nowMs = clock.now()) {
    const today = localDateKey(nowMs);
    const [videos, comments, replies] = await Promise.all([
      readJsonl(files.videos, fsOps),
      readJsonl(files.comments, fsOps),
      readJsonl(files.replies, fsOps),
    ]);

    const todayVideos = videos.filter((v) => localDateKey(v.lastSeenAt ?? v.firstSeenAt ?? 0) === today);
    const todayComments = comments.filter((c) => localDateKey(c.storedAt ?? 0) === today);
    const todayReplies = replies.filter((r) => localDateKey(r.storedAt ?? 0) === today);
    const uniqueVideos = new Set(todayVideos.map((v) => v.bvid).filter(Boolean)).size;
    const myComments = todayComments.filter((c) => c.isMine).length + todayReplies.filter((r) => r.isMine).length;

    return {
      date: today,
      videos: todayVideos.length,
      uniqueVideos,
      comments: todayComments.length,
      replies: todayReplies.length,
      myComments,
    };
  }

  /**
   * 清理早于 ts（毫秒时间戳）的视频、评论与回复记录，返回删除条数统计。
   * @param {number} ts
   */
  async function purgeBefore(ts) {
    const cutoff = Number(ts);
    if (!Number.isFinite(cutoff)) {
      throw new TypeError('purgeBefore requires a finite timestamp');
    }

    const [videos, comments, replies] = await Promise.all([
      readJsonl(files.videos, fsOps),
      readJsonl(files.comments, fsOps),
      readJsonl(files.replies, fsOps),
    ]);

    const keptVideos = videos.filter((v) => Number(v.lastSeenAt ?? v.firstSeenAt ?? 0) >= cutoff);
    const keptComments = comments.filter((c) => Number(c.storedAt ?? 0) >= cutoff);
    const keptReplies = replies.filter((r) => Number(r.storedAt ?? 0) >= cutoff);

    const removedVideos = videos.length - keptVideos.length;
    const removedComments = comments.length - keptComments.length;
    const removedReplies = replies.length - keptReplies.length;

    if (removedVideos > 0) {
      await writeJsonl(files.videos, keptVideos, fsOps);
      seenBvidsCache = new Set(keptVideos.map((v) => v.bvid).filter(Boolean));
    }
    if (removedComments > 0) {
      await writeJsonl(files.comments, keptComments, fsOps);
    }
    if (removedReplies > 0) {
      await writeJsonl(files.replies, keptReplies, fsOps);
    }

    return {
      videos: removedVideos,
      comments: removedComments,
      replies: removedReplies,
      total: removedVideos + removedComments + removedReplies,
    };
  }

  /**
   * 归纳早于 ts 的评论（及回复）：按 bvid 聚合条数与点赞，调用 summarizer(rows) 生成摘要，
   * 写入 digest.jsonl 成功后才删除原文；任意一步失败则保留原文并抛出错误。
   * @param {number} ts
   * @param {(rows: Array<object>, meta: object) => (string|object|Promise<string|object>)} summarizer
   */
  async function condenseBefore(ts, summarizer) {
    const cutoff = Number(ts);
    if (!Number.isFinite(cutoff)) {
      throw new TypeError('condenseBefore requires a finite timestamp');
    }
    if (typeof summarizer !== 'function') {
      throw new TypeError('condenseBefore requires a summarizer function');
    }

    const [videos, comments, replies] = await Promise.all([
      readJsonl(files.videos, fsOps),
      readJsonl(files.comments, fsOps),
      readJsonl(files.replies, fsOps),
    ]);

    const targetComments = [];
    const keptComments = [];
    for (const c of comments) {
      if (Number(c.storedAt ?? 0) < cutoff) targetComments.push(c);
      else keptComments.push(c);
    }

    const targetReplies = [];
    const keptReplies = [];
    for (const r of replies) {
      if (Number(r.storedAt ?? 0) < cutoff) targetReplies.push(r);
      else keptReplies.push(r);
    }

    const allTargets = [...targetComments, ...targetReplies];
    if (allTargets.length === 0) {
      return { condensedGroups: 0, condensedRows: 0, digests: [] };
    }

    const videoByBvid = new Map();
    for (const v of videos) {
      if (v.bvid) videoByBvid.set(v.bvid, v);
    }

    const groups = new Map();
    for (const row of allTargets) {
      const key = row.bvid || '_unknown';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    const newDigests = [];
    const condensedAt = clock.now();
    for (const [bvid, rows] of groups.entries()) {
      const totalLikes = rows.reduce((sum, r) => sum + Number(r.likes ?? 0), 0);
      const hotCount = rows.filter((r) => Boolean(r.isHot)).length;
      const meta = {
        bvid,
        title: videoByBvid.get(bvid)?.title ?? '',
        count: rows.length,
        totalLikes,
        hotCount,
      };
      // 先完成全部摘要生成，若 summarizer 抛出则直接中断，原文和 digest 均不受影响
      const summary = await summarizer(rows, meta);
      newDigests.push({
        bvid,
        title: meta.title,
        count: rows.length,
        totalLikes,
        hotCount,
        summary,
        condensedBefore: cutoff,
        condensedAt,
      });
    }

    // 先原子写入 digest.jsonl，成功后才回写裁剪后的 comments.jsonl / replies.jsonl
    const existingDigests = await readJsonl(files.digest, fsOps);
    await writeJsonl(files.digest, [...existingDigests, ...newDigests], fsOps);

    if (targetComments.length > 0) {
      await writeJsonl(files.comments, keptComments, fsOps);
    }
    if (targetReplies.length > 0) {
      await writeJsonl(files.replies, keptReplies, fsOps);
    }

    return {
      condensedGroups: newDigests.length,
      condensedRows: allTargets.length,
      digests: newDigests,
    };
  }

  // 待人工审核队列（pending.jsonl）读写辅助
  async function readPending() {
    return readJsonl(files.pending, fsOps);
  }

  async function writePending(rows) {
    await writeJsonl(files.pending, rows, fsOps);
  }

  async function appendPending(row) {
    await appendJsonl(files.pending, row, fsOps);
    return row;
  }

  return {
    files,
    appendVideo,
    appendComment,
    appendReply,
    hasSeenVideo,
    readVideos,
    readComments,
    readReplies,
    readDigests,
    todayCounts,
    purgeBefore,
    condenseBefore,
    readPending,
    writePending,
    appendPending,
    appendDm,
    claimDmReply,
    readDm,
  };
}
