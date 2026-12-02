// [LOCAL-ONLY] ============================================================
// ★ 这个文件是我们自己加的，**作者原仓库从来没有过**（已用 git log origin/HEAD 核实）。
//   · 升级作者版本时它会被覆盖/删除，**必须从备份或私有仓库重新拷贝**。
//   · 完整清单见 D:\QQ-Agent\_manual\补丁与自有文件清单.md
//   · 重新核对：cd D:\QQ-Agent; node _make-manifest.mjs
// [LOCAL-ONLY] ============================================================
// 三段记忆的渲染 —— 纯函数，住在普通模块里（不注入，随便改随便测）。
//
// ★ 为什么单独一个文件而不是写进 patch：
//   注入的代码活在作者 prompt.js 内部，写多了就退回"改他文件"的老路。
//   这里只让 patch 塞一行 `parts.push(...render(ctx, ids))`。
//
// ★ 三段的顺序与语义（顺序不能乱，会打乱 DeepSeek 前缀缓存）：
//   【记忆】（作者的，印象）→【我们之间】（关系史）→【想起来了】（主动召回）→【最近的事】（事件）
// ★ 全部 try/catch 单独包：任何一段失败只少一段，绝不影响整段提示词。

import { episodeOptions } from '../memory/local-episodes.js';

/**
 * 【没发出去的消息】—— 把 outbox 里 failed/unknown 的几条摆给模型看（用户 2026-11-23 提的）。
 * 纯函数：只吃 rows，不查库，方便单测。
 */
export function renderUnsentSegment(rows = []) {
  const items = (Array.isArray(rows) ? rows : [])
    .filter((r) => r && r.id && r.text)
    .slice(0, 3);
  if (!items.length) return '';
  const lines = items.map((r, i) => {
    const kind = r.state === 'unknown' ? '结果未知（可能已经发出去了）' : '发送失败';
    return `${i + 1}. #${String(r.id).slice(0, 8)}（${kind}）：${String(r.text).replace(/\s+/g, ' ').slice(0, 40)}`;
  });
  return [
    '【没发出去的消息】',
    ...lines,
    '这些是你刚才想发但没发成功的。结合上下文决定：还要不要补发、补发时要不要 @ 那个人或引用哪条消息、要不要改口（情况可能已经变了）。',
    '要补发就调用 resend_unsent_message，operation_id 传上面的 # 号；更早或别的会话里积压的用 list_unsent_messages 自己翻（不会自动塞给你）。不想补发就不用管它，别在群里解释这件事。'
  ].join('\n');
}

export function renderLocalMemorySegments(ctx, userIds = []) {
  const out = [];
  if (!ctx) return out;

  // ── 【我们之间】关系史 ────────────────────────────────────────────────
  // 与【记忆】并列而不合并：印象是"他"，这段是"我们"，混在一起会互相稀释。
  try {
    if (typeof ctx.relationalFor === 'function') {
      const relText = ctx.relationalFor(Array.isArray(userIds) ? userIds : []);
      if (relText) out.push(`【我们之间】\n${relText}`);
    }
  } catch (error) {
    if (process.env.QQ_AGENT_DEBUG_LOCAL_PROMPT) console.warn('[local-prompt] 关系史失败:', error?.message ?? error);
  }

  // ── 【想起来了】主动召回 ──────────────────────────────────────────────
  // 空串 = 本轮没触发 ⇒ 一个字都不出现（绝不输出空标题）。
  try {
    if (ctx.proactiveRecallText) out.push(String(ctx.proactiveRecallText));
  } catch (error) {
    if (process.env.QQ_AGENT_DEBUG_LOCAL_PROMPT) console.warn('[local-prompt] 主动召回失败:', error?.message ?? error);
  }

  // ── 【最近的事】事件记忆 ──────────────────────────────────────────────
  // 按会话隔离：只查当前 chatKey，别的群发生过什么不会出现在这里。
  try {
    if (ctx.episodes?.formatForPrompt) {
      const opt = episodeOptions();
      if (opt.enabled) {
        const text = ctx.episodes.formatForPrompt(ctx.chatKey, {
          userIds: Array.isArray(userIds) ? userIds : [],
          days: opt.injectDays,
          maxItems: opt.injectMaxItems,
          maxChars: opt.injectMaxChars
        });
        if (text) out.push(text);
      }
    }
  } catch (error) {
    if (process.env.QQ_AGENT_DEBUG_LOCAL_PROMPT) console.warn('[local-prompt] 事件记忆失败:', error?.message ?? error);
  }

  // ── 【顺手记一笔印象】亲密度打分提示（2026-10-29）──────────────────────
  // ★ 必须放在**最后**：前面几段是相对稳定的，这段只在闸门到点时才出现。
  //   放最后 ⇒ 缓存前缀（前面那一大段）不受影响，只有尾部变化。
  //   空串 = 本轮没到点 ⇒ 一个字都不出现（绝大多数轮次都是这样）。
  try {
    if (ctx.scoringPromptText) out.push(String(ctx.scoringPromptText));

  // ── 【没发出去的消息】（2026-11-23）────────────────────────────────────
  // 空串 = 本会话没有失败的发送 ⇒ 一个字都不出现（绝大多数轮次都是这样）。
  try {
    if (ctx.unsentText) out.push(String(ctx.unsentText));
  } catch (error) {
    if (process.env.QQ_AGENT_DEBUG_LOCAL_PROMPT) console.warn('[local-prompt] 未发送段失败:', error?.message ?? error);
  }
  } catch (error) {
    if (process.env.QQ_AGENT_DEBUG_LOCAL_PROMPT) console.warn('[local-prompt] 打分提示失败:', error?.message ?? error);
  }

  // ── 【你此刻的状态】心情引擎（2026-10-30）──────────────────────────────
  // ★ 为什么排在"打分提示"之后、而不是更前面：
  //   心情是**每小时才变一次**的内容，而打分提示是"偶尔出现"。两者都属于尾部动态段，
  //   但心情的字符数更多，排在最后面能把它的前缀缓存损失压到最小。
  // ★ 空串 = 心情引擎关闭 ⇒ 一个字都不出现（提示词与未启用时逐字一致）。
  try {
    if (ctx.moodPromptText) out.push(String(ctx.moodPromptText));
  } catch (error) {
    if (process.env.QQ_AGENT_DEBUG_LOCAL_PROMPT) console.warn('[local-prompt] 心情失败:', error?.message ?? error);
  }

  return out;
}
