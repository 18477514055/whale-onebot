// Only config.load fields belong to this editor. Other stores are navigation targets, never paths.
const QQ_GROUPS = new Set([
  'group-0', 'group-2', 'group-3', 'group-4', 'group-5', 'group-10',
  'group-12', 'group-14', 'group-15', 'group-17', 'group-19'
]);

export const CONFIG_PAGES = [
  { id: 'core-settings', title: '本体运行设置', keywords: '核心 自启 运行模式 静默 恢复默认' },
  { id: 'core-dashboard', group: 'group-6', title: '知识库与本体看板', keywords: '知识库条目 记忆 资产' },
  { id: 'models', group: 'group-13', title: '模型与接口', keywords: '模型分配 预算 模型库 兜底 modelAssignments api.budget' },
  { id: 'web-search', group: 'group-18', title: '联网搜索', keywords: 'Web 搜索 webSearch 搜索引擎' },
  { id: 'personas', title: '人设管理', keywords: '角色卡 人格 persona' },
  { id: 'admin', title: '管理员与报错', keywords: '账号库 admin 分流' },
  { id: 'canned', title: '固定回复', keywords: '规则 cannedReplies' },
  { id: 'work-partition', title: '工作分区', keywords: 'workPartition 工作知识库' },
  { id: 'market', title: '扩展市场', keywords: '插件 技能 MCP 审批 plugins skills' },
  { id: 'tools', title: '工具开关', keywords: 'tools.disabled 工具列表' },
  { id: 'qq', platform: true, title: 'QQ', keywords: 'OneBot 群列表 好友 代理 白名单' },
  { id: 'bilibili', platform: true, title: 'B 站', keywords: 'B站 bilibili 投币 直播 弹幕 私信 浏览 巡看 评论 browse write dm live lib risk' },
  { id: 'douyin', platform: true, title: '抖音', keywords: 'douyin 短视频 发布 关注 审批 actions browseEnabled dailyWriteBudget' }
];

export function configIndex(schema) {
  const raw = schema?.groups || [];
  const groups = raw.map(g => {
    const sections = (g.sections || []).filter(s => s.fields?.length);
    const count = sections.reduce((n, s) => n + s.fields.length, 0);
    return { ...g, sections, count, owner: QQ_GROUPS.has(g.id) ? 'qq' : 'core' };
  }).filter(g => g.count);
  const pages = CONFIG_PAGES.map(p => ({ ...p, groupTitle: raw.find(g => g.id === p.group)?.title }));
  return { groups, pages, total: groups.reduce((n, g) => n + g.count, 0) };
}

export function selectConfig(index, { query = '', groupId, basic = false, qqOnly = false } = {}) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = (...labels) => {
    const text = labels.join(' ').toLowerCase();
    return terms.every(word => text.includes(word));
  };
  const groups = index.groups.filter(g => !qqOnly || g.owner === 'qq');
  const active = groups.find(g => g.id === groupId) || groups[0];
  const sections = [];
  for (const g of terms.length ? index.groups : [active]) {
    if (!g) continue;
    for (const s of g.sections) {
      const fields = s.fields.filter(f => terms.length
        ? matches(g.title, s.title, f.label, f.path, f.hint, f.valueLabels, g.owner === 'qq' ? 'QQ' : '本体')
        : !basic || f.tier === 'basic' || !f.tier);
      if (fields.length) sections.push({ ...s, fields, groupTitle: g.title, groupId: g.id, owner: g.owner });
    }
  }
  const pages = index.pages.filter(p => !(qqOnly && p.id === 'qq') &&
    (terms.length ? matches(p.title, p.groupTitle, p.keywords) : p.group || p.platform));
  return { groups, pages, active, sections, count: sections.reduce((n, s) => n + s.fields.length, 0) };
}

export function readBotConfig(result) {
  const config = result?.config ?? (result?.json ? JSON.parse(result.json) : null);
  if (result?.ok === false || !config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('未读取到当前机器人的配置，请刷新重试');
  }
  return config;
}
