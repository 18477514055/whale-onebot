// 用运行端**已有的**模型通道生成 B 站评论与资料库摘要。
//
// 为什么不新开一条模型通道：`src/llm/llm.js` 已经处理了凭据解析、超时、重试、
// 思考开关这些坑，重写一遍只会多一套不一致的行为。这里只负责「说什么」。
//
// 依赖同一个生产配置（`/agent/data/config.json`）——所以 worker 必须带
// `QQ_AGENT_DATA_DIR` 启动，否则 cc 会去读 `input/agent-app/data` 那个空目录。
import { chatCompletion } from '../../llm/llm.js';
import { recordExternalPlatformSession } from '../../core/sessions.js';

const LIMITS = { min: 15, max: 80 };

/** 模型偶尔会带引号/前缀/多行，这里只做收敛，不改意思。 */
export function cleanDraft(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  text = text.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '');
  text = text.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
  text = text.replace(/^(?:评论|回复|留言)\s*[:：]\s*/, '');
  text = text.replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/g, '').trim();
  return text.slice(0, LIMITS.max * 2);
}

function clip(value, limit) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function systemPrompt(min, max) {
  return [
    '你在 B 站看完一个视频后，像普通观众那样留一条评论。',
    '硬性要求：',
    '1. 只谈这个视频的内容（或已看到的那几条评论），不要泛泛而谈。',
    `2. 长度 ${min}–${max} 个汉字，一条，不换行。`,
    '3. 不提问、不@任何人、不放链接、不带话题标签、不写广告或引流。',
    '4. 不暴露你是机器人/AI；不出现"作为观众""本视频"这类书面腔。',
    '5. 只输出评论正文本身：不要引号、不要前缀、不要解释。',
  ].join('\n');
}

/**
 * 私信回复生成器：短、像聊天，不书面、不列点。
 * @param {{log?: object, minChars?: number, maxChars?: number, chat?: Function}} [options]
 */
export function createDmReply({ log = console, minChars = 2, maxChars = 60, chat = chatCompletion } = {}) {
  const min = Math.max(1, Number(minChars) || 2);
  const max = Math.max(min, Number(maxChars) || 60);
  return async function generateDmReply({ talker = '', text = '', isAdmin = false } = {}) {
    const system = [
      '你在 B 站私信里跟人聊天，像普通网友那样回一句。',
      '硬性要求：',
      `1. 长度 ${min}–${max} 个汉字，一条，不换行。`,
      '2. 不提问连发、不放链接、不写广告、不提"我是机器人/我是 AI"（被认真问到时才照实说）。',
      '3. 对方说的经历是对方的：不要写成"我也去过""我上次也是这样"，除非你真在之前的对话里经历过。',
      '4. 只输出回复正文：不要引号、不要前缀、不要解释。',
    ].join('\n');
    const user = [
      `【对方】${isAdmin ? '管理员' : '网友'}（UID ${talker || '未知'}）`,
      `【对方刚说】${clip(text, 200)}`,
    ].filter(Boolean).join('\n');
    const startedAt = Date.now();
    const inputMessages = [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
    try {
      const res = await chat({
        messages: inputMessages,
        temperature: 0.9,
        // 与评论同源：这个渠道即使 chat=off 也会先写思考，maxTokens 给小了正文会被吃空。
        maxTokens: 800,
        purpose: 'chat',
      });
      const draft = cleanDraft(res?.message?.content);
      recordExternalPlatformSession({
        platform: 'bilibili',
        chatKey: `bilibili:dm:${talker || 'unknown'}`,
        triggerKind: 'bili-dm',
        triggerSummary: `B站私信 UID ${talker || '未知'}：${clip(text, 60)}`,
        systemPrompt: system,
        userPrompt: user,
        inputMessages,
        response: res,
        sent: draft ? [{ text: draft.slice(0, max), at: Date.now() }] : [],
        startedAt,
        endedAt: Date.now(),
      });
      if (!draft) {
        log?.warn?.('私信回复为空（模型只给了思考）');
        return null;
      }
      return { text: draft.slice(0, max) };
    } catch (error) {
      recordExternalPlatformSession({
        platform: 'bilibili',
        chatKey: `bilibili:dm:${talker || 'unknown'}`,
        triggerKind: 'bili-dm',
        triggerSummary: `B站私信 UID ${talker || '未知'}：${clip(text, 60)}`,
        systemPrompt: system,
        userPrompt: user,
        inputMessages,
        error,
        startedAt,
        endedAt: Date.now(),
      });
      log?.warn?.('私信回复生成失败：', error?.message ?? error);
      return null;
    }
  };
}

/**
 * @param {{log?: object, minChars?: number, maxChars?: number, hub?: object}} [options]
 *   `hub` 是 knowledge-hub（三个库的统一只读入口）；给了就把命中的内部资料
 *   作为参考塞进提示词 —— 让 QQ 知识库/记忆库与 B 站资料库在**同一个入口**下可用。
 * @returns {(video: object, comments: object[], context?: object) => Promise<{text: string}|null>}
 */
export function createCommentGenerator({ log = console, minChars = LIMITS.min, maxChars = LIMITS.max, chat = chatCompletion, hub = null } = {}) {
  const min = Math.max(1, Number(minChars) || LIMITS.min);
  const max = Math.max(min, Number(maxChars) || LIMITS.max);
  return async function generateComment(video, comments = [], context = {}) {
    const seen = (Array.isArray(comments) ? comments : []).slice(0, 5)
      .map((c) => '- ' + clip(c?.author || '观众', 20) + '：' + clip(c?.text, 80)).join('\n');
    // 三个库里和这个视频/UP 相关的旧材料，只作参考，不许照抄（照抄就是复读机）。
    let internal = '';
    if (hub && typeof hub.search === 'function') {
      try {
        const hits = hub.search(clip(video?.title, 40), { limit: 3, perSource: 1 }) || [];
        internal = hits
          .filter((h) => h && h.text)
          .slice(0, 3)
          .map((h) => `- [${h.source === 'bili' ? 'B站资料库' : h.source === 'knowledge' ? '知识库' : '记忆库'}] ${clip(h.text, 90)}`)
          .join('\n');
      } catch (error) {
        log?.warn?.('内部资料检索失败（不影响生成）：', error?.message ?? error);
      }
    }
    const brief = [
      '【视频】' + clip(video?.title, 120),
      '【UP 主】' + clip(video?.author, 40),
      Number(video?.durationSec) > 0 ? '【时长】' + Math.round(Number(video.durationSec) / 60) + ' 分钟' : '',
      video?.desc ? '【简介】' + clip(video.desc, 240) : '',
      context?.replyOnly ? '【要求】这条是对别人评论的回复，观点要和下面某一条接得上。' : '',
      seen ? '【已看到的评论】\n' + seen : '',
      internal ? '【自己以前的笔记（仅供参考，别照抄，别提到"资料"）】\n' + internal : '',
    ].filter(Boolean).join('\n');

    const sys = systemPrompt(min, max);
    const inputMessages = [
      { role: 'system', content: sys },
      { role: 'user', content: brief },
    ];
    const startedAt = Date.now();
    const videoKey = `bilibili:video:${video?.bvid || video?.aid || 'unknown'}`;
    try {
      const res = await chat({
        messages: inputMessages,
        temperature: 0.9,
        // ★ maxTokens 不能给太小（真机实测 2026-11-22 04:1x）：这个渠道的 deepseek-v4.1-flash
        //   即使 `purpose:'chat'`（配置里 chat=off）也会先写 200–450 字思考，
        //   `maxTokens:200` 会被思考吃光 ⇒ content 空串、只有 reasoning_content（看着像"模型不生成"）。
        //   800 才有正文；200 的成本优势换不来一条可用评论。
        maxTokens: 800,
        // ★ 真机实测（2026-11-22 04:0x，deepseek-v4.1-flash + opencode.ai）：
        //   不带 purpose 时走 `api.thinking.default = 'on'`，思考把 maxTokens 吃光 ⇒
        //   `content` 是空串、整句都在 `reasoning_content` 里。生产配置里 `chat: 'off'`，
        //   所以短句写作必须显式标成 chat —— 这与 llm.js 里「随口回一句关思考」的约定一致。
        purpose: 'chat',
      });
      const text = cleanDraft(res?.message?.content);
      recordExternalPlatformSession({
        platform: 'bilibili',
        chatKey: videoKey,
        triggerKind: context?.replyOnly ? 'bili-reply' : 'bili-comment',
        triggerSummary: `B站评论：${clip(video?.title || video?.bvid || '视频', 60)}`,
        systemPrompt: sys,
        userPrompt: brief,
        inputMessages,
        response: res,
        sent: text ? [{ text, at: Date.now() }] : [],
        startedAt,
        endedAt: Date.now(),
      });
      if (!text) return null;
      return { text };
    } catch (error) {
      recordExternalPlatformSession({
        platform: 'bilibili',
        chatKey: videoKey,
        triggerKind: context?.replyOnly ? 'bili-reply' : 'bili-comment',
        triggerSummary: `B站评论：${clip(video?.title || video?.bvid || '视频', 60)}`,
        systemPrompt: sys,
        userPrompt: brief,
        inputMessages,
        error,
        startedAt,
        endedAt: Date.now(),
      });
      // 模型不可用不该让整轮巡看作废：engine 会把「没有草稿」记成 skipped，不发。
      log.warn?.('[bili-behavior] 生成评论失败，本轮不发：' + (error?.message ?? error));
      return null;
    }
  };
}

/**
 * 资料库归纳：把同一视频下的一批评论压成一段摘要。失败抛错（engine 会保留原文）。
 * @returns {(rows: object[], meta: object) => Promise<string>}
 */
export function createSummarizer({ log = console, maxChars = 400, chat = chatCompletion } = {}) {
  return async function summarize(rows = [], meta = {}) {
    const body = rows.slice(0, 80)
      .map((row) => '- ' + clip(row?.author || '', 20) + '：' + clip(row?.text, 120)).join('\n');
    const sys = '把下面同一个 B 站视频下的评论归纳成一段中文摘要：先说整体态度与主要观点，再说争议点。不要逐条罗列，不要加标题，不超过 ' + maxChars + ' 字。';
    const user = '视频：' + clip(meta?.title || meta?.bvid || '', 120) + '\n评论：\n' + body;
    const inputMessages = [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ];
    const startedAt = Date.now();
    const res = await chat({
      messages: inputMessages,
      temperature: 0.4,
      maxTokens: 1400,
    });
    const text = cleanDraft(res?.message?.content).slice(0, maxChars);
    recordExternalPlatformSession({
      platform: 'bilibili',
      chatKey: `bilibili:summary:${meta?.bvid || 'unknown'}`,
      triggerKind: 'bili-summarize',
      triggerSummary: `B站资料归纳：${clip(meta?.title || meta?.bvid || '视频', 60)}`,
      systemPrompt: sys,
      userPrompt: user,
      inputMessages,
      response: res,
      sent: text ? [{ text, at: Date.now() }] : [],
      startedAt,
      endedAt: Date.now(),
    });
    if (!text) throw new Error('归纳结果为空');
    log.log?.('[bili-behavior] 归纳完成：' + rows.length + ' 条');
    return text;
  };
}
