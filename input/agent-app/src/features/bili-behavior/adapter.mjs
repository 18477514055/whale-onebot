/**
 * B 站行为层 ↔ 协议端适配层。
 * 将行为层使用的 7 个抽象动作 + videoInfo 映射到协议端真实动作，
 * 并统一归一化各种响应结构、保护 64 位 rpid 精度、缓存 bvid→aid。
 */

const SEARCH_PAGE_SIZE = 20;
const FAVORITES_PAGE_SIZE = 20;
const REPLY_PAGE_SIZE = 20;

/**
 * 解析时长字符串（如 "05:20"、"1:02:30"）或数字为秒数。
 * @param {unknown} value
 * @returns {number}
 */
function parseDurationSec(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parts = trimmed.split(':').map(Number);
    if (parts.length >= 2 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
      return parts.reduce((acc, n) => acc * 60 + n, 0);
    }
  }
  return 0;
}

/**
 * 安全转换 ID（尤其是 64 位 rpid）为字符串，避免 JS number 丢精度。
 * @param {unknown} value
 * @returns {string}
 */
function toIdString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint' || typeof value === 'number') return String(value);
  return String(value);
}

/**
 * 解包常见的 `{ data: ... }` 外层壳。
 * @param {unknown} res
 * @returns {any}
 */
function unwrapData(res) {
  if (res && typeof res === 'object' && !Array.isArray(res) && res.data !== undefined && res.data !== null) {
    return res.data;
  }
  return res;
}

/**
 * 从各种协议返回形态中提取数组列表。
 * 支持：裸数组、`{ list }`、`{ data: { list } }`、`{ replies }`、`{ data: { replies } }`、`{ items }`、`{ item }`、`{ videos }`、`{ comments }`、`{ result }`。
 * @param {unknown} res
 * @param {string[]} [keys]
 * @returns {Array<any>}
 */
function extractList(res, keys = ['list', 'videos', 'comments', 'replies', 'items', 'item', 'result']) {
  if (Array.isArray(res)) return res;
  const body = unwrapData(res);
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  for (const k of keys) {
    if (Array.isArray(body[k])) return body[k];
  }
  return [];
}

/**
 * 提取 B 站搜索响应中的视频列表（兼容分组 `result_type: 'video'` 结构与扁平数组）。
 * @param {unknown} res
 * @returns {Array<any>}
 */
function extractSearchVideos(res) {
  const list = extractList(res, ['result', 'list', 'videos', 'items']);
  if (list.length > 0 && list.every((g) => g && typeof g === 'object' && 'result_type' in g && Array.isArray(g.data))) {
    const videos = [];
    for (const group of list) {
      if (group.result_type === 'video') {
        videos.push(...group.data);
      }
    }
    return videos;
  }
  return list;
}

/**
 * 将各种形态的视频条目（推荐、动态卡片、搜索、收藏夹、已归一）统一为行为层标准形状。
 * @param {any} raw
 * @param {string} [fallbackPartition]
 */
function normalizeVideo(raw, fallbackPartition = '') {
  if (!raw || typeof raw !== 'object') return null;

  // 兼容 B 站动态流嵌套结构：modules.module_dynamic.major.archive
  const archive = raw.modules?.module_dynamic?.major?.archive;
  const dynAuthor = raw.modules?.module_author;
  const src = archive && typeof archive === 'object' ? archive : raw;

  const bvid = src.bvid ?? raw.bvid;
  if (!bvid) return null;

  const authorObj = src.owner ?? src.upper ?? dynAuthor;
  const authorId =
    src.authorId ??
    authorObj?.mid ??
    src.mid ??
    '';
  const author =
    src.author ??
    authorObj?.name ??
    authorObj?.uname ??
    '';

  const durationSec = parseDurationSec(
    src.durationSec ?? src.duration ?? src.duration_text ?? 0
  );

  return {
    bvid: String(bvid),
    title: String(src.title ?? ''),
    authorId: toIdString(authorId),
    author: String(author),
    durationSec,
    desc: String(src.desc ?? src.description ?? src.intro ?? src.rcmd_reason?.content ?? ''),
    partition: String(src.partition ?? src.tname ?? src.typename ?? fallbackPartition ?? ''),
  };
}

/**
 * 归一化单条评论。
 * @param {any} raw
 */
function normalizeComment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rpid = toIdString(raw.rpid_str ?? raw.rpid);
  if (!rpid) return null;

  const parentRaw = raw.parent_str ?? raw.parentRpid ?? raw.parent;
  const parentStr = toIdString(parentRaw);
  const parentRpid = parentStr === '0' ? '' : parentStr;

  return {
    rpid,
    text: String(raw.text ?? raw.content?.message ?? raw.message ?? ''),
    author: String(raw.author ?? raw.member?.uname ?? ''),
    authorId: toIdString(raw.authorId ?? raw.member?.mid ?? raw.mid ?? ''),
    likes: Number(raw.likes ?? raw.like ?? 0) || 0,
    isHot: Boolean(raw.isHot ?? raw.is_hot ?? raw.reply_control?.is_up_top ?? false),
    ctime: Number(raw.ctime ?? 0) || 0,
    parentRpid,
  };
}

/**
 * 归一化单条子回复。
 * @param {any} raw
 */
function normalizeReply(raw, rootRpid) {
  if (!raw || typeof raw !== 'object') return null;
  const rpid = toIdString(raw.rpid_str ?? raw.rpid);
  if (!rpid) return null;

  const parent = toIdString(raw.parent_str ?? raw.parentRpid ?? raw.parent);
  return {
    rpid,
    rootRpid: String(rootRpid),
    parentRpid: parent && parent !== '0' ? parent : String(rootRpid),
    text: String(raw.text ?? raw.content?.message ?? raw.message ?? ''),
    author: String(raw.author ?? raw.member?.uname ?? ''),
    authorId: toIdString(raw.authorId ?? raw.member?.mid ?? raw.mid ?? ''),
    ctime: Number(raw.ctime ?? 0) || 0,
  };
}

/**
 * 创建 B 站行为层适配器。
 *
 * @param {object} options
 * @param {(action: string, params: object) => Promise<any>} options.call 协议端动作调用器
 * @param {string | number} [options.selfUid] 当前账号 UID（用于 followFeed 的 host_mid）
 * @param {{ warn?: (msg: string) => void }} [options.logger] 可选日志器（默认 console）
 */
export function createBiliAdapter({ call, selfUid, logger = console } = {}) {
  if (typeof call !== 'function') {
    throw new TypeError('createBiliAdapter requires a call(action, params) function');
  }

  /** @type {Map<string, { bvid: string, aid: string, title: string, author: string, authorId: string, durationSec: number, desc: string }>} */
  const videoCache = new Map();

  /**
   * 统一调用协议端动作；失败时保留原始错误（err.cause）并附上动作名（err.action）重抛。
   * @param {string} action
   * @param {object} params
   */
  async function invoke(action, params) {
    try {
      return await call(action, params);
    } catch (cause) {
      const msg = cause && typeof cause === 'object' && 'message' in cause ? cause.message : String(cause);
      const err = new Error(`Bilibili action "${action}" failed: ${msg}`, { cause });
      err.action = action;
      if (cause && typeof cause === 'object') {
        if (cause.code !== undefined) err.code = cause.code;
        if (cause.outcome !== undefined) err.outcome = cause.outcome;
        if (cause.retcode !== undefined) err.retcode = cause.retcode;
        if (cause.blockedEntry) err.blockedEntry = cause.blockedEntry;
        if (cause.isVerify !== undefined) err.isVerify = cause.isVerify;
        if (cause.verify !== undefined) err.verify = cause.verify;
      }
      throw err;
    }
  }

  /**
   * 获取视频基础信息并缓存 bvid→aid。
   * @param {{ bvid: string }} input
   */
  async function videoInfo({ bvid } = {}) {
    if (!bvid || typeof bvid !== 'string') {
      throw new TypeError('videoInfo requires a valid bvid string');
    }
    const cached = videoCache.get(bvid);
    if (cached) return cached;

    const res = await invoke('bili_video_info', { bvid });
    const raw = unwrapData(res) ?? {};
    const info = {
      bvid: String(raw.bvid ?? bvid),
      aid: toIdString(raw.aid),
      title: String(raw.title ?? ''),
      author: String(raw.author ?? raw.owner?.name ?? ''),
      authorId: toIdString(raw.authorId ?? raw.owner?.mid ?? raw.mid ?? ''),
      durationSec: parseDurationSec(raw.durationSec ?? raw.duration ?? 0),
      desc: String(raw.desc ?? ''),
    };
    videoCache.set(bvid, info);
    return info;
  }

  /**
   * 推荐流：调用协议端 `bili_recommend`。
   * 给 rid 取该分区的推荐流，不给就是综合推荐流（自由巡看）。
   * @param {{ partition?: string, rid?: string|number, count?: number }} [input]
   */
  async function recommend({ partition = '', rid = '', count = 10 } = {}) {
    const limit = Math.max(1, Number(count) || 10);
    const zone = String(rid ?? '').trim();
    const params = {
      ...(partition !== undefined && partition !== null ? { partition: String(partition) } : {}),
      ...(zone && zone !== 'all' ? { rid: zone } : {}),
      count: limit,
    };
    const res = await invoke('bili_recommend', params);
    const list = extractList(res, ['videos', 'item', 'list', 'items']);
    const videos = list
      .map((item) => normalizeVideo(item, partition === 'all' ? '' : String(partition ?? '')))
      .filter(Boolean)
      .slice(0, limit);
    // 协议端在「分区流不可用」时会回退综合流并带 fallback 标记，这里原样透传，
    // 由引擎记一条流水（不静默假装按分区看到了）。
    return { videos, fallback: String(res?.fallback ?? res?.data?.fallback ?? '') };
  }

  /**
   * 关注动态流：映射到 `bili_dynamic_feed`。
   * 无 selfUid 时 host_mid 使用 0 并在日志中 warn。
   * @param {{ count?: number, offset?: string }} [input]
   */
  async function followFeed({ count = 20, offset = '' } = {}) {
    const limit = Math.max(1, Number(count) || 20);
    const hasSelfUid = selfUid !== undefined && selfUid !== null && String(selfUid).trim() !== '';
    let hostMid = 0;
    if (hasSelfUid) {
      hostMid = selfUid;
    } else {
      const warn = typeof logger?.warn === 'function' ? logger.warn.bind(logger) : console.warn.bind(console);
      warn('[bili-adapter] followFeed called without selfUid; using host_mid=0');
    }

    // ★ 实测（ANDROID_DEVICE，真账号，2026-11-22 03:1x）：`offset:''` 和 `offset:'0'` 都被协议端
    //   判成 1400（参数不合法），**只有把 offset 整个省略**才拿到首页（回 `offset/has_more/items`）。
    //   所以这里不能在没翻页时塞空串 —— 那会让「关注流」这个来源永远失败。
    const params = { host_mid: hostMid };
    if (typeof offset === 'string' && offset !== '' && offset !== '0') params.offset = offset;
    const res = await invoke('bili_dynamic_feed', params);
    const list = extractList(res, ['items', 'list', 'videos', 'item']);
    const videos = list
      .map((item) => normalizeVideo(item))
      .filter(Boolean)
      .slice(0, limit);
    return { videos };
  }

  /**
   * 关键词搜索：映射到 `bili_search`（每页 20 条分页换算）。
   * @param {{ keyword: string, count?: number }} input
   */
  async function search({ keyword, count = SEARCH_PAGE_SIZE } = {}) {
    const limit = Math.max(1, Number(count) || SEARCH_PAGE_SIZE);
    const totalPages = Math.ceil(limit / SEARCH_PAGE_SIZE);
    const collected = [];

    for (let page = 1; page <= totalPages; page += 1) {
      const res = await invoke('bili_search', { keyword, page });
      const rawList = extractSearchVideos(res);
      if (rawList.length === 0) break;
      for (const item of rawList) {
        const video = normalizeVideo(item);
        if (video) collected.push(video);
        if (collected.length >= limit) break;
      }
      if (collected.length >= limit || rawList.length < SEARCH_PAGE_SIZE) break;
    }

    return { videos: collected.slice(0, limit) };
  }

  /**
   * 收藏夹视频：先 `bili_favorite_folders` 拿第一个收藏夹，再 `bili_favorite_items`。
   * @param {{ count?: number, mediaId?: string | number }} [input]
   */
  async function favorites({ count = FAVORITES_PAGE_SIZE, mediaId } = {}) {
    const limit = Math.max(1, Number(count) || FAVORITES_PAGE_SIZE);
    const folderParams = selfUid !== undefined && selfUid !== null && String(selfUid).trim() !== ''
      ? { mid: selfUid }
      : {};
    const folderRes = await invoke('bili_favorite_folders', folderParams);
    const folders = extractList(folderRes, ['list', 'folders', 'items']);
    if (folders.length === 0) {
      return { videos: [] };
    }

    const targetFolder = mediaId != null
      ? folders.find((f) => toIdString(f?.id ?? f?.media_id) === String(mediaId)) ?? folders[0]
      : folders[0];
    const resolvedMediaId = targetFolder?.id ?? targetFolder?.media_id ?? targetFolder?.fid;
    if (resolvedMediaId == null) {
      return { videos: [] };
    }

    const collected = [];
    const totalPages = Math.ceil(limit / FAVORITES_PAGE_SIZE);
    for (let pn = 1; pn <= totalPages; pn += 1) {
      const ps = Math.min(FAVORITES_PAGE_SIZE, limit - collected.length);
      const itemRes = await invoke('bili_favorite_items', {
        media_id: resolvedMediaId,
        pn,
        ps,
      });
      const rawItems = extractList(itemRes, ['medias', 'list', 'videos', 'items']);
      if (rawItems.length === 0) break;
      for (const item of rawItems) {
        const video = normalizeVideo(item);
        if (video) collected.push(video);
        if (collected.length >= limit) break;
      }
      if (collected.length >= limit || rawItems.length < ps) break;
    }

    return { videos: collected.slice(0, limit) };
  }

  /**
   * 读取评论：先 `videoInfo` 拿 `aid`，再 `bili_comments`（`order`: "hot"→3, "new"→2）。
   * @param {{ bvid: string, count?: number, order?: 'hot' | 'new' }} input
   */
  async function comments({ bvid, count = 20, order = 'hot' } = {}) {
    const limit = Math.max(1, Number(count) || 20);
    const info = await videoInfo({ bvid });
    const mode = order === 'new' ? 2 : 3;

    const collected = [];
    let offset = '';
    const seenOffsets = new Set();

    while (collected.length < limit) {
      const res = await invoke('bili_comments', {
        aid: info.aid,
        mode,
        offset,
      });
      const rawComments = extractList(res, ['replies', 'list', 'comments', 'items']);
      if (rawComments.length === 0) break;

      for (const item of rawComments) {
        const comment = normalizeComment(item);
        if (comment) collected.push(comment);
        if (collected.length >= limit) break;
      }

      const body = unwrapData(res);
      const nextOffset = body?.cursor?.pagination_reply?.next_offset;
      const isEnd = body?.cursor?.is_end === true;
      if (isEnd || !nextOffset || seenOffsets.has(nextOffset)) break;
      seenOffsets.add(nextOffset);
      offset = String(nextOffset);
    }

    return { comments: collected.slice(0, limit) };
  }

  /**
   * 发送评论：先 `videoInfo` 拿 `aid` 作 `oid`，再 `bili_send_comment`。
   * @param {{ bvid: string, text: string, rootRpid?: string, parentRpid?: string }} input
   */
  async function sendComment({ bvid, text, rootRpid, parentRpid } = {}) {
    const info = await videoInfo({ bvid });
    const params = {
      oid: info.aid,
      message: text,
      ...(rootRpid ? { root: String(rootRpid) } : {}),
      ...(parentRpid ? { parent: String(parentRpid) } : {}),
    };
    const res = await invoke('bili_send_comment', params);
    const body = unwrapData(res) ?? {};
    const rpid = toIdString(body.rpid_str ?? body.rpid ?? body.reply?.rpid_str ?? body.reply?.rpid ?? '');
    return {
      ok: Boolean(rpid) && res?.ok !== false && body.ok !== false && res?.status !== 'failed' && !Number(res?.retcode),
      rpid,
    };
  }

  /**
   * 读取楼中楼回复：先 `videoInfo` 拿 `aid`，再 `bili_comment_replies`。
   * @param {{ bvid: string, rootRpid: string, count?: number }} input
   */
  async function replyList({ bvid, rootRpid, count = 10 } = {}) {
    const limit = Math.max(1, Number(count) || 10);
    const info = await videoInfo({ bvid });
    const collected = [];
    const totalPages = Math.ceil(limit / REPLY_PAGE_SIZE);

    for (let pn = 1; pn <= totalPages; pn += 1) {
      const ps = Math.min(REPLY_PAGE_SIZE, limit - collected.length);
      const res = await invoke('bili_comment_replies', {
        aid: info.aid,
        root: String(rootRpid),
        pn,
        ps,
      });
      const rawReplies = extractList(res, ['replies', 'list', 'items']);
      if (rawReplies.length === 0) break;

      for (const item of rawReplies) {
        const reply = normalizeReply(item, rootRpid);
        if (reply) collected.push(reply);
        if (collected.length >= limit) break;
      }
      if (collected.length >= limit || rawReplies.length < ps) break;
    }

    return { replies: collected.slice(0, limit) };
  }

  return {
    recommend,
    followFeed,
    search,
    favorites,
    comments,
    sendComment,
    replyList,
    videoInfo,
  };
}
