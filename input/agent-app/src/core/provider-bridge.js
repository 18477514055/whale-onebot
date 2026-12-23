// 桌面本地模型提供商桥接层（Q14 / Q15 / Q16）
//
// 职责：
// 1. 始终向外部 Agent（如 DSH / Cursor / OpenWebUI）完整注入该机器人的人设、知识库与记忆库；
// 2. 自动剥离 QQ 聊天专属机制约束（send_message / 草稿 / 不回规则），让外部 Agent 的 tool_calls 与标准输出无缝工作；
// 3. 严格执行单向工作分区隔离：工作助手可读全部通用库+群/私聊记忆+工作分区，新对话仅在 workPartition 开启时写入 'work' 分区。

import { search as searchKnowledgeLib, renderKnowledgeShelfPrompt } from '../features/knowledge-lib.js';
import { WORK_SCOPE_KEY } from '../living-memory/config.js';
import { formatAdminIdentitySummary } from './admin-registry.js';

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part?.type === 'text' ? String(part.text || '') : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function extractLatestUserQuery(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role === 'user') {
      const text = extractTextFromContent(m.content).trim();
      if (text) return text;
    }
  }
  return '';
}

/**
 * 组装注入给外部 Agent 的机器人身份 + 记忆 + 知识库上下文（不含 QQ 群聊工具约束）。
 * 支持双模式（Q11）：
 * - 'work'（默认）：个人工作助手模式，冷静客观、遵循外部工具协议；
 * - 'companion'：伴侣模式，额外注入机器人当前实时心情、精力与作息相位。
 */
export async function buildAssistantSystemPrompt({
  config = {},
  dataDir = '',
  livingMemory = null,
  memory = null,
  moodEngine = null,
  gatewayMode = '',
  userQuery = ''
} = {}) {
  const persona = config?.persona || {};
  const botName = String(persona.botName || '小鲸鱼').trim();
  const roleText = String(persona.roleText || '').trim();
  const customRules = String(persona.customRules || '').trim();
  const wpEnabled = config?.workPartition?.enabled === true;
  const resolvedMode = (gatewayMode === 'companion' || gatewayMode === 'work')
    ? gatewayMode
    : (config?.core?.gateway?.mode === 'companion' ? 'companion' : 'work');

  const sections = resolvedMode === 'companion'
    ? [
      `【当前身份：本体伴侣直连 · ${botName}】`,
      '你正在通过本地 OpenAI 兼容接口直接与管理员自然聊天。请完全保持你本人的人格、当下心情、精力与说话口吻；若调用方提供了工具协议仍正常遵循，但不要提及 QQ 群聊专属的 send_message/贴表情机制。'
    ]
    : [
      `【当前身份：个人工作助手 · ${botName}】`,
      '你正在通过本地 OpenAI 兼容接口协助管理员处理工作任务。请保持你一贯的人格与口吻，但严格遵守调用方 Agent 的输出格式、代码规范与外部工具（tool_calls）调用协议；不要调用或提及 QQ 群聊专属的 send_message/贴表情机制。'
    ];

  if (resolvedMode === 'companion' && moodEngine) {
    try {
      const m = typeof moodEngine.getMood === 'function'
        ? moodEngine.getMood()
        : (typeof moodEngine.overview === 'function' ? moodEngine.overview() : null);
      if (m && typeof m === 'object') {
        const label = m.label || m.moodLabel || m.stateLabel || '平静';
        const energy = m.energy != null ? `${Math.round(Number(m.energy) * (Number(m.energy) <= 1 ? 100 : 1))}%` : '';
        const sleepTxt = m.sleeping ? '休息时段，简短回应' : '日常时段';
        sections.push(`【当前实时心情与作息】\n情绪状态：${label}${energy ? ` · 精力：${energy}` : ''} · 作息：${sleepTxt}。请自然地将此刻状态融入语气中，无需生硬播报数值。`);
        if (m.padModulation?.batteryTier === 'low') sections.push('不太想多聊，简短回应，不主动另起话题。');
      }
    } catch { /* ignore */ }
  }

  const adminSummary = formatAdminIdentitySummary(config, config?.memberNotes || {});
  if (adminSummary) {
    sections.push(`【管理员身份】\n当前协作对象为你的管理员本人（${adminSummary}）。`);
  }

  if (roleText) {
    sections.push(`【角色设定】\n${roleText.slice(0, 4000)}`);
  }
  if (customRules) {
    sections.push(`【管理员附加规则】\n${customRules.slice(0, 1500)}`);
  }

  // 1. 长期语义记忆召回（工作助手可读全库：通用记忆 + 群/私聊记忆 + 工作分区）
  if (livingMemory?.recall && userQuery) {
    try {
      const recalled = await livingMemory.recall({
        chatKey: WORK_SCOPE_KEY,
        triggerEntries: [{ text: userQuery.slice(0, 600) }],
        forceSemantic: true
      });
      if (recalled?.text) {
        sections.push(recalled.text);
      }
    } catch { /* 记忆召回失败不阻塞主链路 */ }
  }

  // 2. 人物画像摘录（若有管理员主账号备注）
  const ownerUin = String(config?.admin?.ownerUin || '').trim();
  if (ownerUin && memory?.getPerson) {
    try {
      const person = memory.getPerson(ownerUin);
      const imps = Array.isArray(person?.impressions) ? person.impressions.slice(-6) : [];
      if (imps.length) {
        sections.push(
          '【关于管理员的已知印象】\n'
          + imps.map((e) => `- ${String(e.content || '').slice(0, 200)}`).join('\n')
        );
      }
    } catch { /* ignore */ }
  }

  // 3. 知识库自动检索 + 书架目录（工作助手允许同时检索通用库与工作分区库）
  if (dataDir) {
    try {
      const shelf = renderKnowledgeShelfPrompt(dataDir, { allowWorkPartition: wpEnabled });
      if (shelf) sections.push(shelf);
    } catch { /* ignore */ }

    if (userQuery) {
      try {
        const kb = await searchKnowledgeLib(dataDir, userQuery.slice(0, 300), {
          limit: 5,
          allowWorkPartition: wpEnabled
        });
        if (Array.isArray(kb?.results) && kb.results.length) {
          const kbLines = kb.results.map((r, idx) =>
            `[${idx + 1}] (${r.libName || r.lib} / ${r.source || ''}) ${String(r.text || '').slice(0, 450)}`
          );
          sections.push(`【关联知识库检索摘录】\n${kbLines.join('\n')}`);
        }
      } catch { /* 知识库不可用不影响对话 */ }
    }
  }

  return sections.join('\n\n');
}

/**
 * 将机器人人格/知识库/记忆安全并入外部请求 messages（保留调用方原有 system prompt 与全部历史消息）。
 */
export function injectAssistantMessages(messages = [], assistantSystemPrompt = '') {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  if (!assistantSystemPrompt) return list;
  const sysIdx = list.findIndex((m) => m?.role === 'system');
  if (sysIdx >= 0) {
    const existing = extractTextFromContent(list[sysIdx].content);
    list[sysIdx] = {
      ...list[sysIdx],
      content: `${assistantSystemPrompt}\n\n【调用方系统指令（高优先级遵循格式与工具规范）】\n${existing}`
    };
    return list;
  }
  return [{ role: 'system', content: assistantSystemPrompt }, ...list];
}

/**
 * 异步将纯文本工作对话写入隔离的工作记忆分区（仅当 workPartition.enabled && memoryWriteEnabled 时生效）。
 * 自动跳过工具 JSON 噪音，严禁写入任何群聊/私聊普通作用域。
 */
export function captureWorkAssistantTurn({ config = {}, livingMemory = null, userText = '', assistantText = '' } = {}) {
  if (!(config?.workPartition?.enabled === true && config?.workPartition?.memoryWriteEnabled === true)) {
    return false;
  }
  if (!livingMemory?.captureTurn) return false;
  const u = String(userText || '').trim();
  const a = String(assistantText || '').trim();
  if (!u || !a) return false;
  // 过滤纯 JSON 工具负载噪音
  if ((u.startsWith('{') && u.endsWith('}')) || (a.startsWith('{') && a.endsWith('}'))) return false;
  livingMemory.captureTurn({
    chatKey: WORK_SCOPE_KEY,
    sessionId: `work-gateway:${Date.now()}`,
    triggerEntries: [{ text: u.slice(0, 1200) }],
    sent: [{ type: 'text', text: a.slice(0, 1200) }]
  });
  return true;
}
