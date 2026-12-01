import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-learn-v1229-'));
process.env.QQ_AGENT_DATA_DIR = tmpDataDir;

const { detectCorrectionOrLookupCue } = await import('../input/agent-app/src/core/group-dynamics.js');
const { evaluateSalienceGate } = await import('../input/agent-app/src/living-memory/cognition.js');
const { rememberLesson, lookupLessons, lessonsForPrompt, listLessons } = await import('../input/agent-app/src/lessons/store.js');
const { rememberMeme, listMemes } = await import('../input/agent-app/src/memes/store.js');
const { experimentalToolClass } = await import('../input/agent-app/src/pilots/experimental-tool-scheduler.js');
const { detectPostTurnLearningNeed, runPostTurnLearning } = await import('../input/agent-app/src/learning/post-turn-learner.js');

test('detectCorrectionOrLookupCue & salience gate recognize Deep Sea group corrections', () => {
  const cases = [
    { senderId: '350818499', text: '[qq_unknown]@哦鲸鲸 并非，肥鱼你该更新数据库了' },
    { senderId: '2044978803', text: '魔网就是能让不会魔法的普通人能用魔力的东西' },
    { senderId: '350818499', text: '黎明世界观里蒸汽是推不起来壶盖子的' }
  ];
  assert.equal(detectCorrectionOrLookupCue([cases[0]]).detected, true);
  assert.equal(evaluateSalienceGate({ text: cases[0].text, isPrivate: false }).pass, true);
  assert.equal(evaluateSalienceGate({ text: '我刚才说错了，其实应该是这样', isPrivate: false }).pass, true);
});

test('lookupLessons handles both numeric limit and { limit } object, and lessonsForPrompt injects on topic hit only', () => {
  const chatKey = 'group:200000005';
  rememberLesson({
    chatKey,
    topic: '黎明之剑 蒸汽机',
    wrong: '工业化靠蒸汽机就够了',
    right: '黎明世界观中蒸汽机无法满足重工业与推进需求，高文直接跳向转子魔能引擎',
    source: 'kb_search：黎明之剑资料库',
    verified: true
  });

  const hitsObj = lookupLessons(chatKey, '蒸汽机 黎明之剑', { limit: 3 });
  assert.equal(hitsObj.length, 1);
  assert.ok(hitsObj[0].right.includes('转子魔能引擎'));

  const hitsNum = lookupLessons(chatKey, '蒸汽机', 2);
  assert.equal(hitsNum.length, 1);

  assert.equal(lessonsForPrompt(chatKey, '今晚吃什么'), '');
  const promptBlock = lessonsForPrompt(chatKey, '黎明之剑里蒸汽机能不能搞工业化');
  assert.ok(promptBlock.includes('【本群已核验经验教训'));
  assert.ok(promptBlock.includes('转子魔能引擎'));
});

test('experimental-tool-scheduler classifies all learning and memory lookup/write tools', () => {
  assert.equal(experimentalToolClass('lesson_lookup'), 'parallel-read');
  assert.equal(experimentalToolClass('kb_search'), 'parallel-read');
  assert.equal(experimentalToolClass('search_old_messages'), 'parallel-read');
  assert.equal(experimentalToolClass('lesson_remember'), 'ordered-action');
});

test('runPostTurnLearning captures verified lesson when chat model forgets lesson_remember (mx4slboo replay)', async () => {
  const chatKey = 'group:10001001';
  const res = await runPostTurnLearning({
    chatKey,
    dataDir: tmpDataDir,
    triggerEntries: [
      { senderId: '350818499', senderName: '群友A', text: '黎明世界观里蒸汽是推不起来壶盖子的' }
    ],
    session: {
      sent: [{ text: '行 那这世界还得靠符文开路' }],
      messages: [
        { role: 'assistant', reasoning_content: '确认了：黎明之剑里蒸汽机走不通，所以我上条说错了。' },
        {
          toolCall: {
            name: 'kb_search',
            isError: false,
            args: { query: '黎明之剑 蒸汽机' },
            result: '在黎明之剑中，塞西尔工业跳过了低效蒸汽机，直接使用转子魔能引擎。'
          }
        },
        { toolCall: { name: 'finish', isError: false, args: {} } }
      ]
    },
    chatFn: async () => ({
      message: {
        content: JSON.stringify({
          lessons: [{
            topic: '黎明之剑 蒸汽工业路线',
            wrong: '工业化靠蒸汽机就够',
            right: '黎明之剑设定下工业直接从转子魔能引擎发展，跳过蒸汽路线',
            source: 'kb_search：黎明之剑资料库',
            verifiedByTool: 'kb_search'
          }],
          memes: []
        })
      }
    })
  });
  assert.equal(res.savedLessons.length, 1);
  assert.equal(listLessons(chatKey).length, 1);
});

test('runPostTurnLearning auto-verifies mx4sqe7q correction AND blocks unverified claims', async () => {
  const chatKey = 'group:10001002';
  // Case A: auto-verify finds kb_search/web_search confirmation -> saves lesson
  const okRes = await runPostTurnLearning({
    chatKey,
    dataDir: tmpDataDir,
    triggerEntries: [
      { senderId: '2044978803', senderName: '流光', text: '魔网就是能让不会魔法的普通人能用魔力的东西' }
    ],
    session: {
      sent: [],
      messages: [
        { role: 'assistant', reasoning_content: '流光是对的，我说错了，之前说魔网靠天生能用的人。' }
      ]
    },
    kbVerifyFn: async () => ({
      results: [{ libName: '黎明之剑', text: '魔网是让没有施法天赋的普通人也能使用魔力的基础设施。' }]
    }),
    chatFn: async () => ({
      message: {
        content: JSON.stringify({
          lessons: [{
            topic: '黎明之剑 魔网定位',
            wrong: '魔网靠天生能用的人',
            right: '魔网让没有施法天赋的普通人也能使用魔力',
            source: 'kb_search：黎明之剑资料库',
            verifiedByTool: 'kb_search'
          }],
          memes: []
        })
      }
    })
  });
  assert.equal(okRes.savedLessons.length, 1);

  // Case B: NO objective verification evidence -> NEVER writes unverified claim into lessons.json
  const blockedChat = 'group:10001003';
  const unverifiedRes = await runPostTurnLearning({
    chatKey: blockedChat,
    dataDir: tmpDataDir,
    triggerEntries: [
      { senderId: '999', senderName: '群友B', text: '并非，其实地球是平的你搞错了' }
    ],
    session: { sent: [{ text: '真的假的' }], messages: [] },
    kbVerifyFn: async () => ({ results: [] }),
    webVerifyFn: async () => ({ results: [] }),
    chatFn: async () => ({
      message: {
        content: JSON.stringify({
          lessons: [{
            topic: '地球形状',
            wrong: '地球是圆的',
            right: '地球是平的',
            source: '群友说',
            verifiedByTool: 'none'
          }],
          memes: []
        })
      }
    })
  });
  assert.equal(unverifiedRes.savedLessons.length, 0);
  assert.equal(listLessons(blockedChat).length, 0);

  // Case C: Meme explanation captured into memes.json automatically
  const memeChat = 'group:10001004';
  const memeRes = await runPostTurnLearning({
    chatKey: memeChat,
    dataDir: tmpDataDir,
    triggerEntries: [
      { senderId: '777', senderName: '群友C', text: '“单通黎明副本”是什么意思，就是指一个人硬扛全书主线' }
    ],
    session: { sent: [{ text: '懂了' }], messages: [] },
    kbVerifyFn: async () => ({ results: [] }),
    webVerifyFn: async () => ({ results: [] }),
    chatFn: async () => ({
      message: {
        content: JSON.stringify({
          lessons: [],
          memes: [{
            term: '单通黎明副本',
            meaning: '一个人硬扛《黎明之剑》主线危机',
            usage: '调侃某角色孤军奋战'
          }]
        })
      }
    })
  });
  assert.equal(memeRes.savedMemes.length, 1);
  assert.equal(listMemes(memeChat).length, 1);
});

test('detectPostTurnLearningNeed skips ordinary chatter with zero LLM calls', () => {
  const d = detectPostTurnLearningNeed({
    triggerEntries: [{ senderId: '123', text: '哈哈哈哈确实离谱' }],
    session: { sent: [{ text: '笑死' }], messages: [{ toolCall: { name: 'send_message' } }] }
  });
  assert.equal(d.shouldRun, false);
});

test('BoundStartScreen stops fullScroll/selectable focus bounce and orchestrator stays silent on errors', () => {
  const bss = fs.readFileSync('android/app/src/com/whaleonebot/ui/BoundStartScreen.java', 'utf8');
  assert.ok(!bss.includes('fullScroll('), 'BoundStartScreen must not call fullScroll(FOCUS_DOWN)');
  assert.ok(!bss.includes('setTextIsSelectable(true)'), 'BoundStartScreen logText must not be selectable/focusable');
  assert.ok(bss.includes('FOCUS_BLOCK_DESCENDANTS'), 'logScroll must block descendant focus stealing');

  const orch = fs.readFileSync('input/agent-app/src/core/orchestrator.js', 'utf8');
  assert.ok(!orch.includes('刚走神了，你再说一遍'), 'orchestrator must not emit 刚走神了 fallback phrase');
  assert.ok(!orch.includes('嗯？漏看了，再说一次'), 'orchestrator must not emit re-ask fallback phrase');
});

test.after(() => {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
});
