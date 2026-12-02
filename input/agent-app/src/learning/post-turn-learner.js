// [layer: core-bot] 回合后自省学习闭环（经验教训 lessons + 群黑话 memes + 纠偏记忆协同）。
//
// 为什么需要独立回合后学习器：
//   1) 此前 lessons.json / memes.json 完全依赖聊天主模型在回话同一轮"顺手调 lesson_remember / meme_remember"；
//   2) 在低社交电量、开启 experimentalToolScheduler 并发收尾（send_message + finish）、或模型刚调完 kb_search 认错的场景，
//      模型极易在心里写"我上条说错了"后直接 finish 或只回一句话，导致 7 天 0 写入；
//   3) 本模块在每轮结束后以极低开销本地初筛，仅对「被纠正/认错/查证/词义解释」回合触发旁路自省：
//      - 若尚未核对过，先尝试 kb_search（管理员导入资料库）或 web_search 补一次客观测验；
//      - 严格遵守"无核验证据绝不写 lessons.json"底线（群友乱说绝不入库污染）；
//      - 已核实纠偏写入 lessons.json，词义解释写入 memes.json，并记入可观测学习轨迹。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from '../core/config.js';
import { sanitizeUserText, safeSlice } from '../core/util.js';
import { detectCorrectionOrLookupCue } from '../core/group-dynamics.js';
import { rememberLesson, lookupLessons } from '../lessons/store.js';
import { rememberMeme } from '../memes/store.js';
import { search as searchKnowledgeLib, loadLibraries as loadKnowledgeLibs } from '../features/knowledge-lib.js';
import { webSearch } from '../llm/web-search.js';

const SELF_CORRECTION_RE = /(?:我说错了|我记错了|记混了|我搞错了|上条说错了|之前说的不对|是我错了|确认了.*说错|确实是我记|看混了|弄反了|说反了)/;
const MEME_EXPLAIN_CUE_RE = /(?:是什么意思|是指|就是说|意思是|外号|黑话|什么梗|啥梗|指代)/;
const VERIFY_TOOL_NAMES = new Set(['kb_search', 'web_search', 'web_fetch']);
const EVENTS_LIMIT_BYTES = 256 * 1024;

function cleanText(v, max = 300) {
  return sanitizeUserText(String(v ?? '')).replace(/\s+/g, ' ').trim().slice(0, max);
}

function collectToolEvents(session) {
  const toolCalls = [];
  let alreadySavedLesson = false;
  let alreadySavedMeme = false;
  const verifications = [];
  const reasoningSnippets = [];

  for (const m of Array.isArray(session?.messages) ? session.messages : []) {
    if (m?.reasoning) reasoningSnippets.push(String(m.reasoning));
    if (m?.reasoning_content) reasoningSnippets.push(String(m.reasoning_content));
    const tc = m?.toolCall;
    if (tc?.name) {
      toolCalls.push(tc);
      if (tc.name === 'lesson_remember' && !tc.isError) alreadySavedLesson = true;
      if (tc.name === 'meme_remember' && !tc.isError) alreadySavedMeme = true;
      if (VERIFY_TOOL_NAMES.has(tc.name) && !tc.isError && tc.result) {
        verifications.push({
          tool: tc.name,
          args: tc.args || {},
          result: safeSlice(String(tc.result), 1600)
        });
      }
    }
    for (const rawCall of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      const fnName = rawCall?.function?.name || rawCall?.name;
      if (fnName) toolCalls.push({ name: fnName });
    }
  }
  return { toolCalls, alreadySavedLesson, alreadySavedMeme, verifications, reasoningSnippets };
}

/**
 * 纯本地零开销筛选：判断是否值得触发一次回合后学习。
 */
export function detectPostTurnLearningNeed({ triggerEntries = [], session = {} } = {}) {
  const { toolCalls, alreadySavedLesson, alreadySavedMeme, verifications, reasoningSnippets } = collectToolEvents(session);
  const cue = detectCorrectionOrLookupCue(triggerEntries);
  const sentText = (Array.isArray(session?.sent) ? session.sent : []).map((x) => String(x?.text || '')).join('\n');
  const combinedSelf = `${reasoningSnippets.join('\n')}\n${sentText}`;
  const hasModelSelfCorrection = SELF_CORRECTION_RE.test(combinedSelf);
  const hasLookupTool = verifications.length > 0;
  const triggerText = (Array.isArray(triggerEntries) ? triggerEntries : [])
    .filter((e) => e && !e.self)
    .map((e) => String(e.text || ''))
    .join('\n');
  const hasMemeCue = MEME_EXPLAIN_CUE_RE.test(triggerText);

  const needLessonCheck = !alreadySavedLesson && (cue.detected || hasModelSelfCorrection || hasLookupTool);
  const needMemeCheck = !alreadySavedMeme && hasMemeCue;
  return {
    shouldRun: needLessonCheck || needMemeCheck,
    needLessonCheck,
    needMemeCheck,
    hasCorrectionSignal: cue.detected,
    hasModelSelfCorrection,
    hasLookupTool,
    alreadySavedLesson,
    alreadySavedMeme,
    verifications,
    toolCount: toolCalls.length
  };
}

function parseLearnerJson(raw) {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
    }
    return null;
  }
}

export function appendLearningEvent(dataDir, event) {
  if (!dataDir) return;
  try {
    const file = path.join(dataDir, 'learning-events.jsonl');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      const st = fs.statSync(file);
      if (st.size > EVENTS_LIMIT_BYTES) {
        const tail = fs.readFileSync(file, 'utf8').split('\n').slice(-150).join('\n');
        fs.writeFileSync(file, tail ? `${tail}\n` : '', { mode: 0o600 });
      }
    } catch { /* ignore */ }
    fs.appendFileSync(file, JSON.stringify({ at: Date.now(), ...event }) + '\n', { mode: 0o600 });
  } catch { /* 可观测记录失败不影响主流程 */ }
}

/**
 * 回合后学习核心实现：支持依赖注入便于单测。
 */
export async function runPostTurnLearning({
  chatKey = '',
  triggerEntries = [],
  recentHistory = [],
  session = {},
  dataDir = DATA_DIR,
  chatFn = null,
  kbVerifyFn = null,
  webVerifyFn = null,
  log = () => {}
} = {}) {
  if (!chatKey || typeof chatFn !== 'function') return { skipped: true, reason: 'missing-deps' };
  const detect = detectPostTurnLearningNeed({ triggerEntries, session });
  if (!detect.shouldRun) return { skipped: true, reason: 'no-learning-signal' };

  const incomingLines = (Array.isArray(triggerEntries) ? triggerEntries : [])
    .filter((e) => e && e.text)
    .map((e) => `${e.self ? '我(机器人)' : cleanText(e.senderName || e.senderId || '群友', 30)}：${cleanText(e.text, 240)}`);
  const contextLines = (Array.isArray(recentHistory) ? recentHistory : [])
    .slice(-8)
    .map((e) => `${e.self ? '我(机器人)' : cleanText(e.senderName || e.senderId || '群友', 30)}：${cleanText(e.text, 200)}`);
  const sentLines = (Array.isArray(session?.sent) ? session.sent : [])
    .map((s) => cleanText(s?.text || '', 240))
    .filter(Boolean);

  // 1) 若本轮没有真实核查工具输出，且存在纠偏/认错信号，尝试轻量只读核证（kb_search 优先 → web_search）
  const verifications = [...detect.verifications];
  if (!verifications.length && (detect.hasCorrectionSignal || detect.hasModelSelfCorrection)) {
    const querySeed = (Array.isArray(triggerEntries) ? triggerEntries : [])
      .filter((e) => e && !e.self)
      .map((e) => cleanText(e.text, 80))
      .join(' ')
      .trim()
      .slice(0, 60);
    if (querySeed) {
      // 优先检查本地管理员资料库（零 API 成本、权威原著/设定库）
      try {
        const kbHit = kbVerifyFn
          ? await kbVerifyFn(querySeed)
          : (Object.keys(loadKnowledgeLibs(dataDir)).length ? await searchKnowledgeLib(dataDir, querySeed, { limit: 3 }) : null);
        if (kbHit?.results?.length) {
          verifications.push({
            tool: 'kb_search',
            args: { query: querySeed },
            result: kbHit.results.map((x) => `[${cleanText(x.libName, 30)}] ${cleanText(x.text, 400)}`).join('\n')
          });
        }
      } catch { /* ignore */ }

      // 若资料库未命中且联网搜索可用，尝试一次联网检索核证
      if (!verifications.length) {
        const cfg = getConfig();
        if (webVerifyFn || cfg.webSearch?.enabled !== false) {
          try {
            const ws = webVerifyFn ? await webVerifyFn(querySeed) : await webSearch(querySeed);
            if (ws?.results?.length) {
              verifications.push({
                tool: 'web_search',
                args: { query: querySeed },
                result: ws.results.slice(0, 3).map((x) => `${cleanText(x.title, 60)}: ${cleanText(x.snippet, 260)}`).join('\n')
              });
            }
          } catch { /* 网络搜索异常不阻断后续判断 */ }
        }
      }
    }
  }

  const existingLessons = lookupLessons(chatKey, incomingLines.join(' '), { limit: 5 });
  const prompt = [
    {
      role: 'system',
      content: [
        '你是聊天机器人的「回合后自省学习模块」。你要从本轮对话、机器人自身回复以及工具核证结果中，提炼值得长期记住的内容。',
        '必须严格输出 JSON 对象，不要 Markdown 代码块，格式：',
        '{"lessons":[{"topic":"短检索关键词(如: 黎明之剑 魔网)","wrong":"机器人原来错说成了什么","right":"经核对确认的正确结论","source":"核对工具与来源(如: kb_search：黎明之剑资料库 或 web_search：xxx)","verifiedByTool":"kb_search|web_search|web_fetch|none"}],"memes":[{"term":"梗/外号/黑话","meaning":"词义解释","usage":"常见用法(可选)","aliases":[]}]}',
        '',
        '铁律（必须遵守）：',
        '1. **经验教训 lessons**：只有在「机器人确实把某个客观事实/设定/规则说错了（或刚才自己认错修正）」，且「下方工具核证结果明确证实了正确结论」时才填写，verifiedByTool 写实际工具名。',
        '   如果没有下方工具核证证据支持（只有群友单方面口头说），verifiedByTool 必须写 "none" 或直接不输出该条 —— 绝不把未核实的群友瞎话写进教训库！',
        '2. 不要把纯粹的"起外号互怼"（例如叫"肥鱼"）、寒暄情绪当成经验教训（但如果是明确解释某个梗/黑话含义，可放入 memes）。',
        '3. 如果下方【已有相关教训】已经覆盖同一事实，无需重复输出。',
        '4. 没有值得新入库的条目时输出 {"lessons":[],"memes":[]}。'
      ].join('\n')
    },
    {
      role: 'user',
      content: [
        `【会话】${chatKey}`,
        existingLessons.length
          ? `【已有相关教训（避免重复）】\n${existingLessons.map((e) => `- ${e.topic}: ${e.wrong} -> ${e.right}`).join('\n')}`
          : '',
        contextLines.length ? `【近期上下文】\n${contextLines.join('\n')}` : '',
        `【本轮触发消息】\n${incomingLines.join('\n') || '（无）'}`,
        `【本轮机器人已发出回复】\n${sentLines.join('\n') || '（本轮未发文本到 QQ）'}`,
        detect.hasModelSelfCorrection ? '【提示】机器人在本轮思考/回复中出现了认错修正表述。' : '',
        verifications.length
          ? `【工具核证结果（唯一客观核验依据）】\n${verifications.map((v) => `[${v.tool}] ${v.result}`).join('\n\n')}`
          : '【工具核证结果】无（本轮未检索到客观资料库或联网证据）'
      ].filter(Boolean).join('\n\n')
    }
  ];

  let parsed = null;
  try {
    const resp = await chatFn(prompt);
    parsed = parseLearnerJson(resp?.message?.content ?? resp?.content ?? resp);
  } catch (error) {
    appendLearningEvent(dataDir, { chatKey, phase: 'error', reason: cleanText(error?.message || error, 160) });
    return { skipped: true, reason: 'llm-error', error: String(error?.message ?? error) };
  }
  if (!parsed || typeof parsed !== 'object') {
    appendLearningEvent(dataDir, { chatKey, phase: 'noop', reason: 'unparseable-output' });
    return { savedLessons: [], savedMemes: [] };
  }

  const savedLessons = [];
  const savedMemes = [];
  const hasObjectiveVerify = verifications.length > 0;
  const senderLabel = cleanText(
    (Array.isArray(triggerEntries) ? triggerEntries : []).find((e) => e && !e.self)?.senderId || '',
    40
  );

  if (detect.needLessonCheck && hasObjectiveVerify && Array.isArray(parsed.lessons)) {
    for (const item of parsed.lessons.slice(0, 3)) {
      const toolTag = String(item?.verifiedByTool || '').trim().toLowerCase();
      if (!item || toolTag === 'none') continue;
      if (!item.topic || !item.wrong || !item.right || !item.source) continue;
      try {
        const res = rememberLesson({
          chatKey,
          topic: item.topic,
          wrong: item.wrong,
          right: item.right,
          source: item.source,
          verified: true,
          createdBy: senderLabel
        });
        savedLessons.push(res.entry);
      } catch (e) {
        log?.(`[learning] lesson skip (${cleanText(item.topic, 30)}): ${e?.message ?? e}`);
      }
    }
  }

  if (detect.needMemeCheck && Array.isArray(parsed.memes)) {
    for (const item of parsed.memes.slice(0, 3)) {
      if (!item?.term || !item?.meaning) continue;
      try {
        const entry = rememberMeme({
          chatKey,
          term: item.term,
          meaning: item.meaning,
          usage: item.usage || '',
          aliases: Array.isArray(item.aliases) ? item.aliases : [],
          createdBy: senderLabel
        });
        savedMemes.push(entry);
      } catch (e) {
        log?.(`[learning] meme skip (${cleanText(item.term, 30)}): ${e?.message ?? e}`);
      }
    }
  }

  appendLearningEvent(dataDir, {
    chatKey,
    phase: (savedLessons.length || savedMemes.length) ? 'learned' : 'checked-none',
    hasObjectiveVerify,
    lessonsSaved: savedLessons.map((x) => x.topic),
    memesSaved: savedMemes.map((x) => x.term)
  });
  if (savedLessons.length || savedMemes.length) {
    log?.(`[learning] ${chatKey} 自动沉淀 lessons=${savedLessons.length} memes=${savedMemes.length}`);
  }
  return { savedLessons, savedMemes, hasObjectiveVerify };
}
