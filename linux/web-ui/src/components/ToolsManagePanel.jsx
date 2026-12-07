import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { callPeerConsole } from '../api.js';

export const TOOL_GUIDE_START = '<!-- whale-tools-guide:start -->';
export const TOOL_GUIDE_END = '<!-- whale-tools-guide:end -->';

/** 离线兜底内置工具目录（在线时会自动与 /api/tools/catalog 实时合并）。 */
export const FALLBACK_BUILTIN_TOOLS = [
  { id: 'send_message', source: 'builtin', group: '聊天表达', zhName: '发送文字消息', summary: '向当前群聊或私聊发送一条或多条分气泡文字消息', when: '需要正式开口回复时调用，传数组即可自然分条', protected: true },
  { id: 'finish', source: 'builtin', group: '聊天表达', zhName: '结束本轮思考', summary: '宣布本轮处理结束（安静潜水或不继续回复时也调用）', when: '回复完毕或决定不插话时收尾', protected: true },
  { id: 'send_sticker', source: 'builtin', group: '聊天表达', zhName: '发表情包', summary: '从收藏中挑选并单独发送一张表情包图片', when: '斗图、被逗笑、无语或需要调节气氛时' },
  { id: 'send_face', source: 'builtin', group: '聊天表达', zhName: '发 QQ 系统表情', summary: '发送 QQ 内置小黄脸系统表情', when: '想轻度附和或表达情绪时' },
  { id: 'react_to_message', source: 'builtin', group: '聊天表达', zhName: '给消息贴表情回应', summary: '给群友某条消息点一个 Emoji / QQ 表情回应', when: '不想刷屏但想表示看到了、赞同或觉得好笑时' },
  { id: 'send_poke', source: 'builtin', group: '聊天表达', zhName: '拍一拍群友', summary: '戳一戳 / 拍一拍指定群友或好友', when: '被拍后回拍、或偶尔轻戳熟人打招呼时' },
  { id: 'send_voice', source: 'builtin', group: '聊天表达', zhName: '发语音消息（TTS）', summary: '把文字合成为语音条发送出去', when: '群友点名想听语音或播报场景时' },
  { id: 'list_stickers', source: 'builtin', group: '表情包', zhName: '查看表情包库存', summary: '列出已收藏的表情包及其备注、标签和使用次数', when: '发表情包前挑一张最贴合语境的图' },
  { id: 'collect_sticker', source: 'builtin', group: '表情包', zhName: '收藏群友的表情包', summary: '把群聊中好玩图片/表情收藏进自己的库', when: '遇到搞笑、好用的新表情想留着以后接梗时' },
  { id: 'get_message_images', source: 'builtin', group: '多模态与阅读', zhName: '查看消息里的图片/视频帧', summary: '读取聊天消息中的图片或视频抽帧进行视觉理解', when: '群友发了图、截图、表情包或短视频时必用' },
  { id: 'read_image_text', source: 'builtin', group: '多模态与阅读', zhName: '识别图片文字（OCR）', summary: '提取图片里的清晰文字内容', when: '群友发了长文字截图或代码报错截图时' },
  { id: 'get_message_audio', source: 'builtin', group: '多模态与阅读', zhName: '听取语音消息（转文字）', summary: '把群友发来的语音消息转写为文字', when: '群友发了语音条需要听懂内容时' },
  { id: 'read_forward', source: 'builtin', group: '多模态与阅读', zhName: '展开合并转发聊天记录', summary: '读取 QQ 合并转发卡片里的完整对话内容', when: '群友丢来一条合并转发记录让你看或评价时' },
  { id: 'get_recent_messages', source: 'builtin', group: '多模态与阅读', zhName: '翻看更早的聊天记录', summary: '拉取本群或私聊更早一段时间的历史消息', when: '刚加入话题或没看懂上下文前因后果时' },
  { id: 'get_active_members', source: 'builtin', group: '多模态与阅读', zhName: '查看近期活跃群友', summary: '列出本群最近发言的群友列表', when: '需要知道刚才谁在聊天时' },
  { id: 'memory_append', source: 'builtin', group: '记忆与学习', zhName: '记录人物印象', summary: '记住关于某位群友的偏好、习惯、重要近况或事件', when: '对方透露了以后聊得上的长期偏好或重要近况时' },
  { id: 'memory_query', source: 'builtin', group: '记忆与学习', zhName: '检索人物与长期记忆', summary: '按关键词或人物检索历史印象与记忆卡片', when: '想回忆某人的喜好、旧梗或之前的约定时' },
  { id: 'memory_remove', source: 'builtin', group: '记忆与学习', zhName: '删除过时/错误印象', summary: '清理本会话中已过时或记错的人物印象', when: '发现旧印象不对或群友明确更正时' },
  { id: 'person_memory_lookup', source: 'builtin', group: '记忆与学习', zhName: '深度查阅人物档案', summary: '查看某位群友的 6 维画像、近况与跨群记忆', when: '想更全面地了解某位老熟人时' },
  { id: 'set_member_note', source: 'builtin', group: '记忆与学习', zhName: '设置群友专属称呼', summary: '给某位群友记录专属外号或称呼备注', when: '群友要求你用某个固定外号称呼他时' },
  { id: 'meme_remember', source: 'builtin', group: '记忆与学习', zhName: '记住本群新梗/黑话', summary: '把群友解释过的新梗、黑话存进本群梗库', when: '群友科普了一个本群专有梗时' },
  { id: 'meme_lookup', source: 'builtin', group: '记忆与学习', zhName: '查本群梗库词义', summary: '查询本群梗库里记录的黑话含义与用法', when: '看到眼熟但记不清意思的群黑话时' },
  { id: 'lesson_remember', source: 'builtin', group: '记忆与学习', zhName: '记录已核验纠错教训', summary: '将经过查证确认的纠错结论存入经验教训库', when: '答错后经查证确认，避免下次再犯时' },
  { id: 'web_search', source: 'builtin', group: '搜索与知识', zhName: '联网搜索实时信息', summary: '搜索互联网最新新闻、百科、攻略与时效信息', when: '遇到不确定的事实、新版本或实时热点时' },
  { id: 'web_fetch', source: 'builtin', group: '搜索与知识', zhName: '抓取网页正文', summary: '打开并阅读指定 URL 网页的完整正文内容', when: '群友发了链接或搜索结果需要读详情时' },
  { id: 'kb_search', source: 'builtin', group: '搜索与知识', zhName: '检索本地知识库', summary: '在管理员导入的专属资料库中做语义与全文检索', when: '群友问及专属设定、作品资料、内部文档时' },
  { id: 'generate_image', source: 'builtin', group: '创作与互动', zhName: 'AI 绘图生成图片', summary: '调用图像生成模型画图并发送到聊天中', when: '群友让你画一张图或做创意配图时' },
  { id: 'dice', source: 'builtin', group: '创作与互动', zhName: '掷骰子 / 抽签', summary: '支持 TRPG 表达式（如 1d100）或随机抽签', when: '跑团判定或抽签决定吃什么时' },
  { id: 'remind', source: 'builtin', group: '效率与群务', zhName: '定时提醒', summary: '设定在指定时间提醒某位群友或本群做某件事', when: '群友说“半小时后/明天提醒我…”时' }
];

const RECOMMENDED_PICKER_IDS = [
  'send_message', 'send_sticker', 'react_to_message', 'send_poke',
  'get_message_images', 'read_forward', 'get_recent_messages',
  'memory_append', 'memory_query', 'meme_remember', 'web_search', 'kb_search'
];

export function mergeToolsSnippetIntoRoleText(roleText = '', selectedItems = []) {
  const lines = selectedItems.map((info) => {
    const whenPart = info.when ? `（适用场景：${info.when}）` : '';
    return `- \`${info.id}\`（${info.zhName}）：${info.summary}${whenPart}`;
  });
  const block = lines.length
    ? [
      TOOL_GUIDE_START,
      '## 可用内置工具与调用约定',
      '以下是本角色优先善用的真实工具名，请按语境自然调用，严禁编造不存在的工具名：',
      ...lines,
      TOOL_GUIDE_END
    ].join('\n')
    : '';
  const base = String(roleText || '').trimEnd();
  const sIdx = base.indexOf(TOOL_GUIDE_START);
  const eIdx = base.indexOf(TOOL_GUIDE_END);
  if (sIdx >= 0 && eIdx > sIdx) {
    const before = base.slice(0, sIdx).trimEnd();
    const after = base.slice(eIdx + TOOL_GUIDE_END.length).trimStart();
    return [before, block, after].filter(Boolean).join('\n\n');
  }
  if (!block) return base;
  return base ? `${base}\n\n${block}` : block;
}

/**
 * 统一工具管理面板：
 * - mode="toggle"：独立的「工具列表与自由开关」页面（与 MCP/插件服务器配置分离，分别列出内置 / MCP 单个工具 / 插件单个工具）；
 * - mode="picker"：人设自定义里的「内置工具清单与一键填充进提示词」选择器。
 */
export default function ToolsManagePanel({
  mode = 'toggle',
  peerId = 'local',
  botId = '',
  config = null,
  onSaveDisabled = null,
  onInsertPrompt = null
}) {
  const [catalog, setCatalog] = useState(null);
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState('');
  const [sourceTab, setSourceTab] = useState('all'); // all | builtin | mcp | plugin
  const [search, setSearch] = useState('');
  const [toast, setToast] = useState('');
  const [offline, setOffline] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set(RECOMMENDED_PICKER_IDS));

  const qSuffix = botId ? `?botId=${encodeURIComponent(botId)}` : '';

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200);
  };

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const res = await callPeerConsole(peerId, `api/tools/catalog${qSuffix}`);
      if (res && Array.isArray(res.builtin)) {
        setCatalog(res);
        setOffline(false);
        return;
      }
      throw new Error('empty');
    } catch {
      const dis = new Set(Array.isArray(config?.tools?.disabled) ? config.tools.disabled : []);
      setCatalog({
        ok: true,
        disabled: [...dis],
        builtin: FALLBACK_BUILTIN_TOOLS.map((t) => ({ ...t, enabled: !dis.has(t.id) })),
        mcp: [],
        plugins: []
      });
      setOffline(true);
    } finally {
      setLoading(false);
    }
  }, [peerId, qSuffix, config]);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  const allItems = useMemo(() => {
    if (!catalog) return [];
    const list = mode === 'picker'
      ? (catalog.builtin || [])
      : [
        ...(catalog.builtin || []),
        ...(catalog.mcp || []),
        ...(catalog.plugins || [])
      ];
    const q = search.trim().toLowerCase();
    return list.filter((item) => {
      if (mode === 'toggle' && sourceTab !== 'all' && item.source !== sourceTab) return false;
      if (!q) return true;
      return `${item.id} ${item.zhName} ${item.group} ${item.summary} ${item.when || ''}`.toLowerCase().includes(q);
    });
  }, [catalog, mode, sourceTab, search]);

  const grouped = useMemo(() => {
    const map = new Map();
    for (const item of allItems) {
      const key = `${item.source}:${item.group || '其他'}`;
      if (!map.has(key)) {
        const badge = item.source === 'mcp' ? 'MCP' : (item.source === 'plugin' ? '插件' : '内置');
        map.set(key, { key, title: `${badge} · ${item.group || '其他'}`, items: [] });
      }
      map.get(key).items.push(item);
    }
    return [...map.values()];
  }, [allItems]);

  const toggleTool = async (item) => {
    if (item.protected) return;
    const nextEnabled = !item.enabled;
    setSavingId(item.id);
    try {
      if (!offline) {
        const res = await callPeerConsole(peerId, `api/tools/toggles${qSuffix}`, {
          method: 'PUT',
          body: { tool: item.id, enabled: nextEnabled }
        });
        if (res?.catalog) setCatalog(res.catalog);
        if (typeof onSaveDisabled === 'function' && Array.isArray(res?.disabled)) {
          onSaveDisabled(res.disabled);
        }
        notify(`已${nextEnabled ? '开启' : '关闭'}工具「${item.zhName}」`);
      } else if (typeof onSaveDisabled === 'function') {
        const nextSet = new Set(catalog?.disabled || []);
        if (nextEnabled) nextSet.delete(item.id);
        else nextSet.add(item.id);
        const nextArr = [...nextSet].sort();
        await onSaveDisabled(nextArr);
        setCatalog((prev) => prev ? {
          ...prev,
          disabled: nextArr,
          builtin: (prev.builtin || []).map((t) => (t.id === item.id ? { ...t, enabled: nextEnabled } : t))
        } : prev);
        notify(`已本地${nextEnabled ? '开启' : '关闭'}工具「${item.zhName}」`);
      }
    } catch (err) {
      notify(`切换失败：${err.message || err}`);
    } finally {
      setSavingId('');
    }
  };

  if (mode === 'picker') {
    const builtinList = catalog?.builtin || FALLBACK_BUILTIN_TOOLS;
    const selectedItems = builtinList.filter((it) => selectedIds.has(it.id));
    return (
      <section className="f-card col" style={{ gap: 10, background: 'var(--colorNeutralBackground2)' }}>
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div>
            <strong style={{ fontSize: 14 }}>🧰 内置工具清单（支持查看中文说明并一键填充进人设提示词）</strong>
            <div className="caption">勾选你希望本角色主动使用的真实工具，点击一键填充即可写入上方人设正文（重复点击自动覆盖更新不重复）</div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button className="f-btn sm subtle" onClick={() => setSelectedIds(new Set(RECOMMENDED_PICKER_IDS))}>选常用 ({RECOMMENDED_PICKER_IDS.length})</button>
            <button className="f-btn sm subtle" onClick={() => setSelectedIds(new Set())}>清空</button>
            <button
              className="f-btn primary sm"
              disabled={!selectedItems.length}
              onClick={() => {
                if (typeof onInsertPrompt === 'function') {
                  onInsertPrompt(selectedItems);
                  notify(`已把 ${selectedItems.length} 项内置工具说明一键填充到人设提示词`);
                }
              }}
            >
              ✨ 一键填充进提示词 ({selectedItems.length})
            </button>
          </div>
        </div>
        {toast && <div className="caption" style={{ color: 'var(--colorBrandForeground1)' }}>{toast}</div>}
        <input
          className="f-input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索内置工具名 / ID / 用途（例如：看图、搜索、表情包、记忆、web_search）…"
        />
        <div className="col" style={{ gap: 8, maxHeight: 320, overflow: 'auto' }}>
          {grouped.map((g) => (
            <div key={g.key} className="col" style={{ gap: 4 }}>
              <div className="caption" style={{ fontWeight: 600 }}>{g.title} ({g.items.length})</div>
              <div className="grid-2" style={{ gap: 6 }}>
                {g.items.map((item) => {
                  const checked = selectedIds.has(item.id);
                  return (
                    <label
                      key={item.id}
                      className="f-list-row"
                      style={{
                        cursor: 'pointer',
                        padding: '6px 8px',
                        borderRadius: 8,
                        border: checked ? '1px solid var(--colorBrandStroke1)' : '1px solid var(--colorNeutralStroke2)',
                        alignItems: 'flex-start',
                        gap: 8
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          const next = new Set(selectedIds);
                          if (checked) next.delete(item.id);
                          else next.add(item.id);
                          setSelectedIds(next);
                        }}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 13 }}>
                          <strong>{item.zhName}</strong> <code className="caption">{item.id}</code>
                        </div>
                        <div className="caption">{item.summary}{item.when ? ` · 场景：${item.when}` : ''}</div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  }

  return (
    <section className="f-card col" style={{ gap: 12 }}>
      <div className="f-card-header">
        <div>
          <h2 className="f-card-title">🧰 工具列表与自由开关</h2>
          <div className="caption">
            独立于 MCP / 插件服务器配置，可在此按单个工具粒度自由开启或关闭任意内置工具、MCP 工具与插件工具（即时生效）。
            {offline ? '（当前核心离线，显示本地内置工具清单）' : ''}
          </div>
        </div>
        <button className="f-btn sm" disabled={loading} onClick={loadCatalog}>
          {loading ? '刷新中…' : '刷新工具列表'}
        </button>
      </div>

      {toast && <div className="f-card accent-border" style={{ padding: '8px 12px' }}>{toast}</div>}

      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="segmented" role="tablist">
          {[
            ['all', `全部 (${(catalog?.builtin?.length || 0) + (catalog?.mcp?.length || 0) + (catalog?.plugins?.length || 0)})`],
            ['builtin', `内置工具 (${catalog?.builtin?.length || 0})`],
            ['mcp', `MCP 单个工具 (${catalog?.mcp?.length || 0})`],
            ['plugin', `插件单个工具 (${catalog?.plugins?.length || 0})`]
          ].map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={sourceTab === id}
              className={`segmented-btn ${sourceTab === id ? 'active' : ''}`}
              onClick={() => setSourceTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <input
          className="f-input"
          style={{ minWidth: 220, maxWidth: 320 }}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索工具名 / ID / 服务器名…"
        />
      </div>

      {!grouped.length ? (
        <div className="caption">当前筛选条件下暂无工具（连接 MCP 服务器或启用插件后，其提供的单个工具会自动列在此处）。</div>
      ) : grouped.map((g) => (
        <div key={g.key} className="col" style={{ gap: 6 }}>
          <div className="row-between">
            <strong style={{ fontSize: 13 }}>{g.title}</strong>
            <span className="caption">{g.items.filter((x) => x.enabled).length} / {g.items.length} 已开启</span>
          </div>
          <div className="col" style={{ gap: 6 }}>
            {g.items.map((item) => (
              <div key={item.id} className="f-list-row row-between" style={{ gap: 10 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <strong>{item.zhName}</strong>
                    <code className="caption">{item.id}</code>
                    {item.protected && <span className="f-pill ok">核心必开</span>}
                  </div>
                  <div className="caption">{item.summary}{item.when ? ` · ${item.when}` : ''}</div>
                </div>
                <button
                  className={`f-btn sm ${item.enabled ? 'primary' : 'subtle'}`}
                  disabled={item.protected || savingId === item.id}
                  onClick={() => toggleTool(item)}
                >
                  {item.protected ? '已锁定开启' : (savingId === item.id ? '保存中…' : (item.enabled ? '已开启' : '已关闭'))}
                </button>
              </div>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
