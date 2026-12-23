// 表情包体系（移植自原版 sticker-lib.js）：本地表情知识库 + 搜索 + 提示词摘要。
// QQ 收藏表情（SnowLuma fetch_custom_face_detail）是"源"，本地库是 AI 认知层。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DEFAULT_CONFIG, getConfig, normalizeExpressionLevel } from '../core/config.js';
import { sanitizeUserText } from '../core/util.js';
import { normalizePadVector, STICKER_PAD_TAG_VERSION } from './sticker-pad-index.js';

const STICKER_FILE = path.join(DATA_DIR, 'stickers.json');

export function nowIso() {
  return new Date().toISOString();
}

export function normalizeStickerEntry(raw) {
  const entry = raw && typeof raw === 'object' ? raw : {};
  const id = String(entry.id || entry.emoji_id || entry.resId || '').trim();
  if (!id) return null;
  const tags = Array.isArray(entry.tags)
    ? entry.tags.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 20)
    : [];
  return {
    id,
    resId: String(entry.resId || entry.emoji_id || id).trim(),
    url: String(entry.url || '').trim(),
    localFile: /^sticker-assets\/[a-z0-9_-]+\.(png|jpe?g|gif|webp)$/i.test(String(entry.localFile || ''))
      ? String(entry.localFile)
      : '',
    md5: String(entry.md5 || '').trim().toUpperCase(),
    srcKey: String(entry.srcKey ?? '').trim(),
    desc: String(entry.desc ?? '').trim(),
    localNote: String(entry.localNote ?? '').trim(),
    tags,
    usage: String(entry.usage ?? '').trim(),
    source: entry.source === 'manual' ? 'manual' : (entry.source === 'ai' ? 'ai' : 'qq'),
    hidden: entry.hidden === true,
    metadataEdited: entry.metadataEdited === true,
    useCount: Math.max(0, Number(entry.useCount) || 0),
    // QQ 收藏被删除后不会立刻清：连续几次同步都没返回才真删（见 mergeStickerLibrary）。
    missCount: Math.max(0, Math.floor(Number(entry.missCount) || 0)),
    lastUsedAt: Number(entry.lastUsedAt) || 0,
    lastContext: String(entry.lastContext ?? '').slice(0, 200),
    // ★ P1 表情包情感-向量索引元数据（零破坏老库）
    padVector: normalizePadVector(entry.padVector || entry.pad_vector),
    sceneTags: Array.isArray(entry.sceneTags || entry.scene_tags)
      ? (entry.sceneTags || entry.scene_tags).map((t) => String(t ?? '').trim().slice(0, 16)).filter(Boolean).slice(0, 10)
      : [],
    padTaggedAt: Number(entry.padTaggedAt || entry.pad_tagged_at) || 0,
    padTagVersion: Math.max(0, Math.floor(Number(entry.padTagVersion || entry.pad_tag_version) || 0)),
    createdAt: String(entry.createdAt || nowIso()),
    updatedAt: String(entry.updatedAt || nowIso())
  };
}

export function loadStickerStore(file = STICKER_FILE, { strict = false } = {}) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      if (strict) throw new Error('表情库根节点必须是数组');
      return [];
    }
    return parsed.map(normalizeStickerEntry).filter(Boolean);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    if (strict) {
      throw new Error(`表情库读取失败，已停止写入：${String(error?.message ?? error)}`, {
        cause: error
      });
    }
    return [];
  }
}

export function saveStickerStore(entries, file = STICKER_FILE) {
  // stickers.json 含模型按群友暗示写入的 desc/localNote/tags：与隐私数据同口径（0700/0600）。
  // rename 后显式 chmod：btrfs 上 writeFileSync 的 mode 会丢失（Issue #11）。
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.rmSync(tmp, { force: true }); } catch { /* 不存在就算了 */ }
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

/** 同步窗口上限（sticker-manager 按这个数拉取）。 */
export const STICKER_SYNC_LIMIT = 500;

export function mergeStickerLibrary(existing, fetched) {
  const out = existing.map(normalizeStickerEntry).filter(Boolean);
  const byId = new Map(out.map((e) => [e.id, e]));
  const fetchedIds = new Set();
  for (const item of Array.isArray(fetched) ? fetched : []) {
    const id = String(item?.emoji_id || item?.resId || item?.id || '').trim();
    if (id) fetchedIds.add(id);
  }
  for (const item of Array.isArray(fetched) ? fetched : []) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.emoji_id || item.resId || item.id || '').trim();
    if (!id) continue;
    const old = byId.get(id);
    const merged = normalizeStickerEntry({
      ...(old || {}),
      id,
      resId: String(item.resId || item.emoji_id || id).trim(),
      url: String(item.url || old?.url || '').trim(),
      md5: String(item.md5 || old?.md5 || '').trim().toUpperCase(),
      desc: old?.metadataEdited
        ? old.desc
        : String(item.desc ?? old?.desc ?? '').trim(),
      localNote: old?.localNote || '',
      tags: old?.tags || [],
      usage: old?.usage || '',
      source: old?.source || 'qq',
      useCount: old?.useCount || 0,
      missCount: 0,   // 这次同步能看到它，之前的漏检计数清零
      lastUsedAt: old?.lastUsedAt || 0,
      lastContext: old?.lastContext || '',
      createdAt: old?.createdAt || nowIso(),
      updatedAt: nowIso()
    });
    if (!merged) continue;
    if (!byId.has(id)) {
      out.push(merged);
      byId.set(id, merged);
    } else {
      const idx = out.findIndex((e) => e.id === id);
      if (idx >= 0) out[idx] = merged;
    }
  }
  // 保护：这次一条都没拉到（接口失败/空列表）时不要剪枝——否则 QQ 一抖，本地库连备注一起被清空
  if (!fetchedIds.size) return out;
  // 拉满同步窗口时无法判断后面还有没有：此时不做剪枝，避免把 500 条之后的收藏
  // 连续 3 次"没看到"后误删。用户收藏确实少于 500 时才会真正清理。
  if (Array.isArray(fetched) && fetched.length >= STICKER_SYNC_LIMIT) return out;
  // 这次没出现的 QQ 收藏可能是被删了，也可能只是协议端没带回来（分页/上限/响应不全）。
  // 一次就删会把备注/标签/使用计数一起静默丢掉，所以给 3 次同步的观察期：
  // 连续 3 次都没返回才真删；中途重新出现就清零（issue #57）。
  // hidden 也一样：它只表示"用户在控制台删了，但 QQ 服务器上可能还在"，不能永久保留。
  const kept = [];
  for (const entry of out) {
    if (entry.source !== 'qq' || fetchedIds.has(entry.id)) {
      kept.push(entry);
      continue;
    }
    const missCount = Math.max(0, Number(entry.missCount) || 0) + 1;
    if (missCount >= 3) continue;
    kept.push({ ...entry, missCount, updatedAt: nowIso() });
  }
  return kept;
}

/** 剥掉清单里的展示性修饰，返回**由长到短**的形态阶梯：原文 → 去行首项目符号 → 每剥掉一段
 *  尾部成对括号（[标签]/（用过N次）/（stickerId：…）/〔QQ收藏表情〕，可叠多层）各给一档。
 *  模型把整行复制进来时靠它还原成备注名。从最完整形态开始试：备注自身就以括号结尾时
 *  （如「裂开（崩溃）」），不会被剥短后的形态劫持到别的条目（审查 2026-09-28）。
 *  `at > 0` 保证"整串就是一个括号段"（如「（stickerId：x）」）不被剥空——那种形态由 findSticker
 *  里的 id 抠取兜住。 */
function stripDisplayForms(text) {
  const forms = [];
  const push = (value) => {
    const t = String(value || '').trim();
    if (t && !forms.includes(t)) forms.push(t);
  };
  let out = String(text || '').trim();
  push(out);
  const lead = out.replace(/^[-*•·]\s*/, '');
  if (lead !== out) { push(lead); out = lead; }
  const pairs = [['[', ']'], ['【', '】'], ['（', '）'], ['(', ')'], ['〔', '〕']];
  for (let guard = 0; guard < 12; guard += 1) {
    let changed = false;
    for (const [open, close] of pairs) {
      if (out.endsWith(close)) {
        const at = out.lastIndexOf(open);
        if (at > 0) { out = out.slice(0, at).trim(); push(out); changed = true; break; }
      }
    }
    if (!changed) break;
  }
  return forms;
}

/** 引号形态归一：库里存半角、模型常传全角，不归一就会四级匹配全落空。 */
function normalizeStickerLookup(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[“”‘’「」『』]/g, '"');
}

export function findSticker(entries, ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const md5 = raw.toUpperCase();
  const urlNormalized = raw.replace(/\/+$/, '').replace(/^https?:\/\//i, '');
  const visible = (Array.isArray(entries) ? entries : []).filter((entry) =>
    entry && entry.hidden !== true);
  const direct = visible.find((e) => {
    if (!e) return false;
    if (e.id === raw || e.resId === raw) return true;
    if (e.md5 && e.md5 === md5) return true;
    const eUrl = String(e.url || '').replace(/\/+$/, '').replace(/^https?:\/\//i, '');
    // 双向子串只对"长得像 URL"的查询开放（含 / 或 .）：短词（如备注里的 "gif"）会撞上任何
    // 恰好含它的图片链接，把发错图伪装成命中（2026-09-28 审查收紧；该级为既有行为）。
    const urlish = /[./]/.test(urlNormalized);
    if (eUrl && urlNormalized && (eUrl === urlNormalized
      || (urlish && (eUrl.includes(urlNormalized) || urlNormalized.includes(eUrl))))) return true;
    return false;
  });
  if (direct) return direct;
  // 模型偶尔把「（stickerId：xxx）」原样带进来——从中抠出 id 再查一次
  const idInRef = raw.match(/stickerId[：:]\s*([A-Za-z0-9_-]+)/);
  if (idInRef) {
    const byExtractedId = visible.find((e) => e.id === idInRef[1] || e.resId === idInRef[1]);
    if (byExtractedId) return byExtractedId;
  }

  // 分级匹配（Issue #17）：备注命中优先于标签，且只在"同一级内"要求唯一。
  // 旧实现把 tags 与备注同池、双向包含，短标签擦边会把真正的备注命中一起否决 → 明明库里有却报找不到。
  // 形态阶梯由长到短地试：先按原文，再逐段剥掉展示性后缀（整行粘贴时靠这一步还原备注名）。
  const forms = stripDisplayForms(raw);
  for (const form of forms) {
    const label = normalizeStickerLookup(form);
    // ① 备注精确相等
    const exact = visible.filter((entry) =>
      [entry.localNote, entry.desc].some((value) => normalizeStickerLookup(value) === label));
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) continue;   // 同级重名：换一种形态再试，仍不行就 null（宁缺勿错）
    if (label.length < 2) continue;
    // ② 备注包含查询（"只记得半句"）
    const noteHasQuery = visible.filter((entry) =>
      [entry.localNote, entry.desc].some((value) => {
        const text = normalizeStickerLookup(value);
        return text.length > 0 && text.includes(label);
      }));
    if (noteHasQuery.length === 1) return noteHasQuery[0];
    if (noteHasQuery.length > 1) continue;
    // ③ 查询包含备注（模型附带了多余的字，但不要短备注吞掉长查询：本级只认"备注被查询包住"）
    const queryHasNote = visible.filter((entry) =>
      [entry.localNote, entry.desc].some((value) => {
        const text = normalizeStickerLookup(value);
        return text.length >= 2 && label.includes(text);
      }));
    if (queryHasNote.length === 1) return queryHasNote[0];
    if (queryHasNote.length > 1) continue;
    // ④ 标签（最弱一级，仅在前面都没命中时才用）
    const tagHit = visible.filter((entry) =>
      (Array.isArray(entry.tags) ? entry.tags : []).some((value) => {
        const text = normalizeStickerLookup(value);
        return text.length > 0 && (text.includes(label) || label.includes(text));
      }));
    if (tagHit.length === 1) return tagHit[0];
  }
  return null;
}

/**
 * 这张表情现在还能不能真的发出去。
 *
 * 只有两类可靠：① 有 localFile（本地已落盘，发送走 base64，永不过期）；
 * ② manual（控制台手工上传，本身就在本地）。
 * 其余 = 只存了 QQ 临时 URL 的收藏：那条消息的 rkey 早已过期，
 * get_msg 也回「消息不存在」，发出去必然是 400/404（2026-11-05 实测
 * 1046 条里 552 条属于这种，逐条探活全 404）。
 *
 * ★ 不在 send 时拦（那样模型只会反复重试），而是在**列表源头**就不给它：
 *   挑不到 = 不会发 = 不会报错。
 * ★ 判断只看 localFile，不做网络探活 —— 列表要快，且探活会把好图误判。
 */
export function isStickerSendable(entry) {
  const e = normalizeStickerEntry(entry);
  if (!e || e.hidden) return false;
  // ① 本地文件**真的在磁盘上**才算数。
  //    ★ 2026-11-07：原来只判断 localFile 字段有没有值 —— 实测 656 条字段有值，
  //      其中 185 条文件早已丢失，照样混进候选池，发出去必 400/404。
  //    只 statSync 一次、不读内容：列表要快，几百条也就几毫秒。
  if (e.localFile) {
    const abs = e.localFile.startsWith('/') ? e.localFile : path.resolve(DATA_DIR, e.localFile);
    try {
      const st = fs.statSync(abs);
      if (st.isFile() && st.size > 0) return true;
    } catch { /* 文件已丢失：下滑到下面继续判断 */ }
  }
  // ② 手工上传的本来就在本地。
  if (e.source === 'manual') return true;
  // ③ QQ 自带表情（p.qpic.cn/qq_expression/<uin>/<md5>/0）**不带 rkey，是永久地址**。
  //    ★ 2026-11-07：实测 504 条全部 HTTP 206 有效，却被上面的 localFile 判据一并误杀，
  //      可发池因此从 984 缩到 656（剩下的还大半是坏图）。
  if (e.source === 'qq' && /^https?:\/\//i.test(String(e.url || ''))) return true;
  return false;
}

export function formatStickerList(entries, query = '', limit = 48) {
  const all = (Array.isArray(entries) ? entries : [])
    .map(normalizeStickerEntry)
    .filter((entry) => entry && !entry.hidden);
  // 没有本地文件的条目发出去会 404，别让模型挑到它（2026-11-05 实测 552/1046 属于这种）
  const list = all.filter(isStickerSendable);
  const q = String(query ?? '').trim().toLowerCase();
  const filtered = q
    ? list.filter((e) => {
        const haystack = [e.desc, e.localNote, e.usage, e.id, e.resId, e.md5, ...(e.tags || [])].join(' ').toLowerCase();
        return haystack.includes(q);
      })
    : list;
  const max = Math.max(1, Math.min(500, Number(limit) || 48));
  const items = filtered.slice(0, max).map((e) => ({
    id: e.id,
    // list_stickers 的输出会回传给模型（与 buildStickerContext 同一条注入通道），同口径清洗。
    desc: sanitizeUserText(e.desc || ''),
    localNote: sanitizeUserText(e.localNote || ''),
    tags: (e.tags || []).map((t) => sanitizeUserText(t)),
    useCount: e.useCount || 0
  }));
  return { total: list.length, matched: filtered.length, truncated: filtered.length > max, stickers: items };
}
/** 提示词里的【可用表情包】摘要（不暴露完整 URL，控制上下文体积）。 */
// 单行长度上限：条数上限 60 × 每行 300 字 = 最坏 1.8 万字符常驻系统提示（2026-09-26 审查）。
// 60 字足够让模型认出是哪一张，超出的截断加省略号；标签单独再短一些（它只是辅助）。
const LABEL_CHARS = 60;
const TAG_CHARS = 30;

/** 截断到 max 字（含省略号），别让一条超长备注吃满整段提示词。 */
function clipLine(text, max = LABEL_CHARS) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function buildStickerContext(entries, max = 10, { vision = true } = {}) {
  if (!Array.isArray(entries) || !entries.length) return '';
  const stCfg = getConfig()?.sticker || {};
  if (stCfg.enabled === false) return '';
  const all = entries
    .map(normalizeStickerEntry)
    .filter((entry) => entry && !entry.hidden)
    // ★ 提示词候选也只列"现在真能发出去"的：没有本地文件的收藏 URL 早已过期，
    //   列进来只会让模型挑到坏图、发失败、再重试（2026-11-05 实测 552/1046 属于这种）。
    .filter(isStickerSendable);
  // 关闭图片输入（api.vision=false）时 get_sticker_image 会被从工具表里摘掉：没备注的表情
  // 既看不懂、也没法看图，留在清单里只是每轮多烧一行 token。所以那种配置下只列有备注的。
  const list = vision
    ? all
    : all.filter((entry) => Boolean(String(entry.desc || entry.localNote || '').trim()));
  if (!list.length) return '';

  // ★ P1 表情包情感-向量检索模式：老表情后台精标过半（或全部完成）且启用向量检索时，
  //   彻底淘汰把 60 条清单硬塞系统提示词，改为极简意图标签协议（立省大量 Prompt Token）。
  const taggedCount = list.filter((e) => Number(e.padTagVersion) >= STICKER_PAD_TAG_VERSION && e.padVector).length;
  const vectorReady = stCfg.vectorSearchEnabled !== false
    && taggedCount >= Math.min(list.length, Math.max(1, Math.ceil(list.length * 0.5)));
  if (vectorReady) {
    return `【可用表情包（情感向量检索已就绪）】表情库共有 ${list.length} 张表情（已情感精标 ${taggedCount} 张）。`
      + '无需背清单或长 ID：想发表情时直接调用 send_sticker，并在 stickerId 里写简短中文意图（如 "[sticker: 爆笑吐槽]" 或 "无奈摊手"），'
      + '系统会在本地按语义与你此刻情绪自动精准挑图并防重复；实在找不到贴切图时不会硬发。';
  }
  // 名单上限 60：这是"给模型看多少"，不是库容量（同步一律拉 500，见 sticker-manager.sync）。
  const limit = Math.max(1, Math.min(60, Number(max) || 10));
  // 选图口径 = 常用保底 + 没用过的轮换。
  // 以前整份清单按 useCount 降序取前 N，发过的图永远占住名额 —— 几百个收藏里
  // 只有最先发出去的那几张能被模型看见（用户反馈"收藏了很多，但只会发那几张"）。
  // 现在一半留给"没用过/最久没用"的：发掉一张，下一张就自然顶上来。
  // 排序只看 useCount / lastUsedAt / createdAt / id，同一份库每轮结果完全一致 ——
  // 清单现在走动态 user prompt（Issue #86），候选要稳定，避免同一轮重复渲染时换来换去。
  const hasNote = (e) => Boolean(String(e.localNote || e.desc || '').trim());
  const byUsage = [...list].sort((a, b) =>
    (b.useCount || 0) - (a.useCount || 0)
    || (hasNote(b) ? 1 : 0) - (hasNote(a) ? 1 : 0)
    || (b.lastUsedAt || 0) - (a.lastUsedAt || 0)
    || String(a.id).localeCompare(String(b.id)));
  // 常用位 = min(名额的一半, 真的用过的张数)：老图不够填时，名额让给"没用过的"。
  // 用户 2026-09-26 反馈"它还是用旧表情包"：库里 39 张只有 11 张用过，而常用位固定占一半名额，
  // 每次都是同一批老图排在最前面；把用过的张数当上限，轮换位就能多带几张新的进来。
  const usedCount = list.filter((e) => (e.useCount || 0) > 0).length;
  const familiarCount = Math.max(1, Math.min(Math.ceil(limit / 2), Math.max(1, usedCount)));
  const familiar = byUsage.slice(0, familiarCount);
  const picked = new Set(familiar.map((e) => e.id));
  const rotation = list
    .filter((e) => !picked.has(e.id))
    .sort((a, b) =>
      ((a.lastUsedAt || 0) ? 1 : 0) - ((b.lastUsedAt || 0) ? 1 : 0)   // 没用过的排最前
      || (hasNote(b) ? 1 : 0) - (hasNote(a) ? 1 : 0)                  // 能看懂的优先
      || (a.lastUsedAt || 0) - (b.lastUsedAt || 0)                    // 用得越早越先上榜
      || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
      || String(a.id).localeCompare(String(b.id)))
    .slice(0, limit - familiar.length);
  const top = [...familiar, ...rotation];
  const lines = top.map((e) => {
    // 备注/标签由模型按群友暗示写入（sticker_note 工具可写），最终拼进**系统提示**的
    // 【可用表情包】段 —— 不过清洗就是一个可持久化的注入位（写了每轮都在）。
    // 控制台「自动备注」写的是 localNote；desc 只是采集时自动填的粗标（常是 GIF/e）。
    // 给模型看的清单必须与 UI、工具层同口径：localNote 优先。
    const label = clipLine(sanitizeUserText(e.localNote || e.desc || '')) || '（无备注，可先看图）';
    const extra = e.tags?.length ? ` [${clipLine(e.tags.map((t) => sanitizeUserText(t)).join('/'), TAG_CHARS)}]` : '';
    const used = e.useCount ? `（用过${e.useCount}次）` : '（没用过）';
    // 两类来源在 QQ 里的呈现完全不同：QQ 收藏表情发出去是"表情"，本地图库（收藏/上传的图）
    // 只能当图片发 —— 标出来，模型才知道"要发表情"时该挑哪种（2026-09-27 用户反馈"只发出图片"）。
    const kindTag = (e.localFile || e.source !== 'qq') ? '〔本地图库·发出去是图片〕' : '〔QQ收藏表情〕';
    return `- ${label}${extra}${used}（stickerId：${e.id}）${kindTag}`;
  });
  // 库刚建起来时"常用的一半"也全是没用过的：那时别写"前几个是常用的"，
  // 否则和逐行的（没用过）标记自相矛盾（2026-09-26 审查）。
  const unusedTotal = list.filter((e) => !(e.useCount || 0)).length;
  const topUsed = top.filter((e) => (e.useCount || 0) > 0).length;
  // 抬头只看"清单里到底有什么"，别按 rotation 是否为空下结论 —— 那两个边界（清单只有一个、
  // 或全库都用过）原来会和逐行的（没用过）标记打架（2026-09-26 审查 P2）
  const scope = topUsed === 0
    ? `这 ${top.length} 个都还没用过（用掉一张，下一张会自动顶上来）`
    : (unusedTotal > 0
      ? `前 ${familiar.filter((e) => (e.useCount || 0) > 0).length} 个是常用的，后 ${top.length - familiar.filter((e) => (e.useCount || 0) > 0).length} 个是没用过/很久没用的`
        + ` —— 同样贴切时可以换张新的（库里还有 ${unusedTotal} 张没发过）`
      : `前 ${topUsed} 个是常用的，后 ${top.length - topUsed} 个是最近没用过的（换着用，别老是那两三张；库里暂时没有没用过的了）`);
  // 关闭图片输入时不能提 get_sticker_image（那个工具已经不在工具表里了）
  const tail = vision
    ? '，完整列表可用 list_stickers 查询；没用过的可以先 get_sticker_image 看一眼再用'
    : '，完整列表可用 list_stickers 查询';
  return `【可用表情包】你的表情库里有 ${list.length} 个表情包（${scope}${tail}）。`
    + '标〔QQ收藏表情〕的发出去是表情，标〔本地图库〕的是一张图片（QQ 里显示为图片）——'
    + `群里要"发表情"时优先挑前者：\n${lines.join('\n')}`;
}

// 无论人设模式，频率只在系统策略段提示一次；不按轮计数，不影响是否开口。
const STICKER_PREFERENCE = ['不鼓励，特别贴切时偶尔用', '偶尔，约 1/4', '较积极，约 1/3 或略多', '很积极，约 1/2'];
const KAOMOJI_PREFERENCE = ['不鼓励，特别贴切时偶尔用', '偶尔，约 1/10', '较积极，约 1/5', '很积极，约 1/3'];

export function buildStickerStrategyHint(level, { vision = true, enabled = true, kaomojiLevel } = {}) {
  const defaults = DEFAULT_CONFIG.sticker;
  const common = [
    '【表情包策略】闲聊表达偏好',
    '- 先决定要不要开口。以下只看你自己发出的闲聊气泡，不看群消息数或对话轮数。比例是大致语感，不是配额；不要计数、硬塞、补发或为此多开口。',
    '- 按当下场景、关系和语气自然用，认真交流时以内容为主，不贴切就不用。角色卡明确禁用哪一种，就不用那一种。',
    `- 颜文字：${KAOMOJI_PREFERENCE[normalizeExpressionLevel(kaomojiLevel, defaults.kaomojiEncourage)]}。可以把 (´▽｀) 或 (´･_･\`) 这类字符表情自然写进话里，按角色和心情变化，不照抄示例、不句句挂在末尾。`
  ];
  if (!enabled) return [
    ...common,
    '- 【系统设置覆盖角色设定】表情包功能已关闭，即使角色设定提到也不要调用图库工具。颜文字仍按自己的偏好使用。'
  ].join('\n');
  return [
    ...common,
    `- 表情包：${STICKER_PREFERENCE[normalizeExpressionLevel(level, defaults.encourage)]}。和颜文字是两项独立偏好，不互相抵扣或补足，QQ 系统表情也不算这两种。`,
    '- 接梗、笑场、无语、附和时，一张贴切的表情包可以单独顶一句，不必先发文字。别人发图也不必跟图；没合适的就算了，同一张别连着用。',
    '- 用 send_sticker 单独发一张，不能在同一气泡里附带文字。看【可用表情包】按语境选图：有清单时 stickerId 填备注名，重名可用 list_stickers 查完整 id；情感向量检索就绪时也可填简短意图。',
    vision
      ? '- 先看备注和标签，不确定画面时可以用 get_sticker_image 看一眼。'
      : '- 看不到图库原图，只挑备注有把握的用。'
  ].join('\n');
}

export function applyStickerNote(entries, id, patch = {}) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  // 封顶与 StickerManager.update / 收藏判定的口径一致：这两个字段会原样进系统提示的
  // 表情清单（buildStickerContext 用 desc || localNote 当标签），模型写多长就占多少 token。
  const cap = (value, max) => String(value ?? '').trim().slice(0, max);
  const next = normalizeStickerEntry({
    ...target,
    localNote: patch.note !== undefined ? cap(patch.note, 300) : target.localNote,
    tags: Array.isArray(patch.tags) ? patch.tags.map((s) => cap(s, 40)).filter(Boolean).slice(0, 20) : target.tags,
    usage: patch.usage !== undefined ? cap(patch.usage, 300) : target.usage,
    source: patch.source || target.source || 'ai',
    updatedAt: nowIso()
  });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}

export function markStickerUsed(entries, id, context = '') {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({
    ...target,
    useCount: (target.useCount || 0) + 1,
    lastUsedAt: Date.now(),
    lastContext: String(context || '').slice(0, 200),
    updatedAt: nowIso()
  });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}
