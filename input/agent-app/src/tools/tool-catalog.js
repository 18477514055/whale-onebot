// [layer: core-bot] 统一工具目录与自由开关引擎（内置工具 + MCP 单个工具 + 插件单个工具）
//
// 职责：
//   1. 为全部内置工具提供通俗中文名、分类、功能说明与适用场景（用于「自定义人设 → 一键填充进提示词」）；
//   2. 动态汇总「内置工具 / 已连接 MCP 服务器的每个独立工具 / 已启用插件的每个独立工具」；
//   3. 统一读取与校验 config.tools.disabled 开关清单，提供防重复的提示词片段生成。

import { buildToolDefs as coreBuildToolDefs } from './tools-core.js';

export const PROTECTED_TOOLS = new Set(['finish', 'send_message']);

export const TOOL_GUIDE_START = '<!-- whale-tools-guide:start -->';
export const TOOL_GUIDE_END = '<!-- whale-tools-guide:end -->';

/** 全部内置工具的中文元信息表（按分类与使用频率整理，未列出的新工具会自动用其 schema.description 兜底）。 */
export const BUILTIN_TOOL_META = {
  // ── 聊天与表达 ──
  send_message: { zhName: '发送文字消息', category: '聊天表达', summary: '向当前群聊或私聊发送一条或多条分气泡文字消息', when: '需要正式开口回复时调用，传数组即可自然分条', core: true },
  finish: { zhName: '结束本轮思考', category: '聊天表达', summary: '宣布本轮处理结束（安静潜水或不继续回复时也调用）', when: '回复完毕或决定不插话时收尾', core: true },
  send_sticker: { zhName: '发表情包', category: '聊天表达', summary: '从收藏中挑选并单独发送一张表情包图片', when: '斗图、被逗笑、无语或需要调节气氛时' },
  send_face: { zhName: '发 QQ 系统表情', category: '聊天表达', summary: '发送 QQ 内置小黄脸系统表情', when: '想轻度附和或表达情绪时' },
  react_to_message: { zhName: '给消息贴表情回应', category: '聊天表达', summary: '给群友某条消息点一个 Emoji / QQ 表情回应', when: '不想刷屏但想表示看到了、赞同或觉得好笑时' },
  send_poke: { zhName: '拍一拍', category: '聊天表达', summary: '内置 QQ 仅接收拍一拍通知，发送不可用。', when: '' },
  send_voice: { zhName: '发语音消息（TTS）', category: '聊天表达', summary: '把文字合成为语音条发送出去', when: '群友点名想听语音或特定撒娇/播报场景' },
  send_qq_voice: { zhName: '发 QQ 原生 AI 声色语音', category: '聊天表达', summary: '调用 QQ 原生 AI 声色下发语音消息', when: '需要用 QQ 内置音色发语音时' },
  recall_message: { zhName: '撤回自己发的消息', category: '聊天表达', summary: '撤回机器人刚刚发出的一条消息', when: '发现发错内容或群友要求撤回时' },
  list_unsent_messages: { zhName: '查看未发出的消息草稿', category: '聊天表达', summary: '检查发送失败或未送达的消息列表', when: '怀疑刚才消息没发出去需要核对时' },
  resend_unsent_message: { zhName: '重发失败消息', category: '聊天表达', summary: '重新发送此前失败的消息草稿', when: '确认前一条消息未送达需要补发时' },

  // ── 表情包管理 ──
  list_stickers: { zhName: '查看表情包库存', category: '表情包', summary: '列出已收藏的表情包及其备注、标签和使用次数', when: '准备发表情包前挑一张最贴合语境的图' },
  get_sticker_image: { zhName: '查看表情包原图', category: '表情包', summary: '把某张表情包原图送给视觉模型看清细节', when: '记不清某张收藏表情画了什么时' },
  sticker_note: { zhName: '给表情包写备注', category: '表情包', summary: '为收藏的表情包补充文字含义与适用语境', when: '刚看完一张新图，想以后更好检索使用' },
  collect_sticker: { zhName: '收藏群友的表情包', category: '表情包', summary: '把群聊中群友发的好玩图片/表情收藏进自己的库', when: '遇到搞笑、好用的新表情想留着以后接梗时' },

  // ── 看图、听音与上下文阅读 ──
  get_message_images: { zhName: '查看消息里的图片/视频帧', category: '多模态与阅读', summary: '读取聊天消息中的图片或视频抽帧进行视觉理解', when: '群友发了图、截图、表情包或短视频时必用' },
  read_image_text: { zhName: '识别图片文字（OCR）', category: '多模态与阅读', summary: '提取消息中第一张图片的文字', when: '群友发了长文字截图或代码报错截图时' },
  get_message_audio: { zhName: '听取语音消息（转文字）', category: '多模态与阅读', summary: '把群友发来的语音消息转写为文字', when: '群友发了语音条需要听懂内容时' },
  read_forward: { zhName: '尝试展开合并记录', category: '多模态与阅读', summary: '读取可获取的节点，卡片预览不等于全文', when: '群友请你查看合并记录时；未取回正文不猜测' },
  get_recent_messages: { zhName: '翻看更早的聊天记录', category: '多模态与阅读', summary: '拉取本群或私聊更早一段时间的历史消息', when: '刚加入话题或没看懂上下文前因后果时' },
  get_message_detail: { zhName: '查看单条消息详情', category: '多模态与阅读', summary: '按消息 ID 读取某条被引用消息的完整内容', when: '想确认被回复的原话到底说了什么时' },
  get_message_reactions: { zhName: '查看消息贴表情统计', category: '多模态与阅读', summary: '查看某条消息收到了哪些人的贴表情互动', when: '想了解大家对某条消息的反响时' },
  get_active_members: { zhName: '查看近期活跃群友', category: '多模态与阅读', summary: '列出本群最近发言的群友列表', when: '需要知道刚才谁在聊天或挑人互动时' },
  get_group_member_list: { zhName: '获取群成员名单', category: '多模态与阅读', summary: '查询本群完整成员昵称、群名片与 QQ 号', when: '需要按名字找某位群友的 QQ 号时' },
  get_user_info: { zhName: '查询用户资料', category: '多模态与阅读', summary: '获取指定 QQ 号的昵称、签名等公开资料', when: '想核对某人的公开资料时' },
  get_group_profile: { zhName: '查看本群资料与公告', category: '多模态与阅读', summary: '读取当前群的名称、简介与人数概况', when: '想了解本群主题或核对群信息时' },

  // ── 记忆、人物印象与梗/教训库 ──
  memory_append: { zhName: '记录人物印象', category: '记忆与学习', summary: '记住关于某位群友的偏好、习惯、重要近况或事件', when: '对方透露了以后聊得上的长期偏好或重要近况时' },
  memory_query: { zhName: '检索人物与长期记忆', category: '记忆与学习', summary: '按关键词或人物检索历史印象与记忆卡片', when: '想回忆某人的喜好、旧梗或之前的约定时' },
  memory_remove: { zhName: '删除过时/错误印象', category: '记忆与学习', summary: '清理本会话中已过时或记错的人物印象', when: '发现旧印象不对或群友明确更正时' },
  person_memory_lookup: { zhName: '深度查阅人物档案', category: '记忆与学习', summary: '查看某位群友的 6 维画像、近况与跨群记忆', when: '想更全面地了解某位老熟人时' },
  set_member_note: { zhName: '设置群友专属称呼', category: '记忆与学习', summary: '给某位群友记录专属外号或称呼备注', when: '群友要求你用某个固定外号称呼他时' },
  search_old_messages: { zhName: '搜索历史聊天记录', category: '记忆与学习', summary: '在本地历史消息库中按关键词翻找旧对话', when: '群友提到“之前说过某件事”需要考古翻证时' },
  get_cross_chat_memory: { zhName: '跨会话检索印象', category: '记忆与学习', summary: '在可见性策略允许范围内读取跨群人物记忆', when: '遇到跨群熟人想回忆共同话题时' },
  search_other_chats: { zhName: '搜其他群/私聊公开话题', category: '记忆与学习', summary: '在策略允许下检索其他会话的非私密记录', when: '管理员或跨群话题明确需要检索其他群信息时' },
  get_our_history: { zhName: '查看相识与互动历程', category: '记忆与学习', summary: '回顾和某位群友相识天数、里程碑与互动统计', when: '群友问“咱俩认识多久了”或纪念节点时' },
  recall_events: { zhName: '回忆共同经历的事件', category: '记忆与学习', summary: '检索记录下来的亲密度事件与群内大事', when: '聊起过往趣事或重要经历时' },
  memory_why: { zhName: '解释记忆来源', category: '记忆与学习', summary: '追溯某条印象是何时何地记住的', when: '群友惊讶问“你怎么知道这个”时自查来源' },
  meme_remember: { zhName: '记住本群新梗/黑话', category: '记忆与学习', summary: '把群友解释过的新梗、黑话、别名存进本群梗库', when: '群友科普了一个本群专有梗，以后还要接得上时' },
  meme_lookup: { zhName: '查本群梗库词义', category: '记忆与学习', summary: '查询本群梗库里记录的黑话含义与用法', when: '看到眼熟但记不清意思的群黑话时' },
  lesson_remember: { zhName: '记录已核验的纠错教训', category: '记忆与学习', summary: '将经过查证确认的纠错结论存入经验教训库', when: '答错后经联网/知识库核实，避免下次再犯时' },
  lesson_lookup: { zhName: '查询本群经验教训', category: '记忆与学习', summary: '检索本群此前记录过的易错点与正确结论', when: '聊到曾经踩坑的话题前先核对一遍' },

  // ── 联网搜索、知识库与信息工具 ──
  web_search: { zhName: '联网搜索实时信息', category: '搜索与知识', summary: '搜索互联网最新新闻、百科、攻略、版本号与时效信息', when: '遇到不确定的事实、新游戏/新版本或实时热点时' },
  web_fetch: { zhName: '抓取网页正文', category: '搜索与知识', summary: '打开并阅读指定 URL 网页的完整正文内容', when: '群友发了链接或搜索结果需要深入读详情时' },
  kb_search: { zhName: '检索本地知识库', category: '搜索与知识', summary: '在管理员导入的专属资料库中做语义与全文检索', when: '群友问及专属设定、作品资料、内部文档时' },
  knowledge_search: { zhName: '检索知识卡片', category: '搜索与知识', summary: '检索内置与归档的知识库条目', when: '需要查已沉淀的知识条目时' },
  translate_text: { zhName: '多语种翻译', category: '搜索与知识', summary: '把外语文本自然翻译为目标语言', when: '群友发外语梗、生肉截图文字需要翻译时' },
  share_bilibili: { zhName: '分享 B 站视频信息', category: '搜索与知识', summary: '解析或检索 B 站视频并整理成自然聊天的分享内容', when: '群友发 BV 号/B 站链接或求推荐视频时' },

  // ── 创作与互动娱乐 ──
  generate_image: { zhName: 'AI 绘图生成图片', category: '创作与互动', summary: '调用图像生成模型画图并发送到聊天中', when: '群友让你画一张图或做创意配图时' },
  generate_video: { zhName: 'AI 生成短视频', category: '创作与互动', summary: '调用视频生成模型制作短视频片段', when: '群友明确要求生成短视频且已配置视频模型时' },
  dice: { zhName: '掷骰子 / 抽签', category: '创作与互动', summary: '支持 TRPG 表达式（如 1d100、2d6）或随机抽签', when: '跑团判定、决定吃什么或群里抽签玩乐时' },
  group_game: { zhName: '群聊小游戏', category: '创作与互动', summary: '开启或参与海龟汤、成语接龙等群聊小游戏', when: '群友想一起玩文字互动小游戏时' },
  checkin: { zhName: '每日签到', category: '创作与互动', summary: '为群友记录每日签到并更新连续天数', when: '群友发“签到/打卡”时' },
  checkin_board: { zhName: '查看签到排行榜', category: '创作与互动', summary: '展示本群签到活跃榜单', when: '群友想看签到排名时' },
  feed_rice: { zhName: '接受投喂/互动喂食', category: '创作与互动', summary: '记录群友投喂互动并轻微提升亲密度与心情', when: '群友发投喂/请你吃东西等趣味互动时' },
  feed_board: { zhName: '查看投喂榜', category: '创作与互动', summary: '展示投喂排行统计', when: '群友查询投喂榜时' },
  get_intimacy: { zhName: '查询亲密度', category: '创作与互动', summary: '查询与某位群友的当前亲密度分数与关系阶段', when: '群友问“咱俩好感度多少”时' },
  mark_event: { zhName: '记录特殊关系事件', category: '创作与互动', summary: '把重要的帮忙、道歉、冲突等互动记为亲密度事件', when: '发生明显影响关系的暖心或冒犯事件时' },
  get_my_moments: { zhName: '查看近期生活动态', category: '创作与互动', summary: '读取机器人近期的生活流与心情动态', when: '群友问“你最近干嘛了/怎么心情这样”时' },
  life_feed_next: { zhName: '刷一条生活流话题', category: '创作与互动', summary: '从生活流订阅源拉取一条新鲜见闻当聊天引子', when: '想找个自然话题跟群友分享时' },
  life_feed_feedback: { zhName: '反馈生活流偏好', category: '创作与互动', summary: '记录某条生活流内容群友是否喜欢', when: '分享话题后根据群友反响调整偏好' },

  // ── 提醒、日程与文件/相册/群管 ──
  remind: { zhName: '定时提醒', category: '效率与群务', summary: '设定在指定时间提醒某位群友或本群做某件事', when: '群友说“半小时后/明天早上提醒我…”时' },
  schedule_wake: { zhName: '预约稍后再回来看', category: '效率与群务', summary: '预约几分钟后再主动醒来看一眼群聊', when: '等群友发后续消息或约定待会儿再看时' },
  list_group_files: { zhName: '浏览群文件列表', category: '效率与群务', summary: '列出本群群文件目录中的文件名与大小', when: '群友让你找群文件里的资料时' },
  read_group_file: { zhName: '读取群文件内容', category: '效率与群务', summary: '下载并阅读群文件中的文本/文档摘要', when: '需要查看群文件里的具体内容时' },
  group_file_url: { zhName: '获取群文件下载链接', category: '效率与群务', summary: '取得群文件的直链地址', when: '需要获取群文件地址供后续处理时' },
  send_group_file: { zhName: '上传发送群文件', category: '效率与群务', summary: '向当前群发送本地生成或整理的文件', when: '需要把整理好的文档直接发进群文件时' },
  send_private_file: { zhName: '发送私聊文件', category: '效率与群务', summary: '向私聊好友发送文件', when: '在私聊里给对方发文件时' },
  list_group_album: { zhName: '浏览群相册', category: '效率与群务', summary: '查看本群相册列表与照片信息', when: '群友提到群相册里的照片时' },
  like_album_photo: { zhName: '给群相册照片点赞', category: '效率与群务', summary: '为群相册中的指定照片点赞', when: '看到好看的群相册照片想点赞时' },
  comment_album_photo: { zhName: '评论群相册照片', category: '效率与群务', summary: '在群相册照片下留一句评论', when: '受邀去群相册留言时' },
  upload_to_group_album: { zhName: '上传照片到群相册', category: '效率与群务', summary: '将图片上传保存到本群相册', when: '需要把纪念图片存进群相册时' },
  group_sign: { zhName: 'QQ 群打卡', category: '效率与群务', summary: '执行 QQ 官方群打卡动作', when: '需要帮本群完成每日打卡时' },
  set_group_todo: { zhName: '设置群待办', category: '效率与群务', summary: '把指定消息设为本群待办事项', when: '管理员要求把某通知设为群待办时' },
  set_group_card: { zhName: '修改群名片', category: '效率与群务', summary: '修改自己或群成员在本群的群昵称（需群管权限）', when: '管理员指示改群名片时' },
  set_group_ban: { zhName: '群禁言（需权限）', category: '效率与群务', summary: '对指定成员执行定时禁言（仅当机器人为群管/群主）', when: '管理员明确指令或处理严重刷屏时' },
  kick_group_member: { zhName: '移出群成员（需权限）', category: '效率与群务', summary: '将违规成员移出本群（高危，需权限）', when: '仅在管理员明确指令下使用' },
  set_group_admin: { zhName: '设/取消群管理（需群主）', category: '效率与群务', summary: '设置或取消某人的群管理员身份', when: '仅在群主明确授权指令下使用' },
  set_my_signature: { zhName: '修改机器人个性签名', category: '效率与群务', summary: '更新机器人 QQ 账号的个性签名', when: '随心情或管理员指令换一条签名时' },
  set_my_status: { zhName: '切换 QQ 在线状态', category: '效率与群务', summary: '切换在线、离开、学习中、听歌中等状态', when: '表达当前作息或心情状态时' },
  set_my_avatar: { zhName: '更换机器人头像', category: '效率与群务', summary: '更改 QQ 账号头像图片', when: '仅管理员明确要求换头像时' },
  set_my_profile: { zhName: '修改机器人个人资料', category: '效率与群务', summary: '更新昵称、个人说明等资料', when: '管理员要求调整账号资料时' },
  set_remark: { zhName: '修改好友备注', category: '效率与群务', summary: '修改 QQ 好友列表中的备注名', when: '管理员或好友要求修改好友备注时' },
  friend_request_propose: { zhName: '提议加好友（需审批）', category: '效率与群务', summary: '向管理员提交加某位群友为好友的申请建议', when: '在群里聊得很投缘且开启身份试点时' },
  list_commands: { zhName: '列出可用快捷指令', category: '效率与群务', summary: '向群友说明当前支持的快捷指令与功能', when: '群友问“你都会干啥/有哪些指令”时' },
  report_feedback: { zhName: '上报异常或用户建议', category: '效率与群务', summary: '把用户反馈的 Bug 或建议记录给管理员', when: '群友反馈机器人故障或功能建议时' },
  skill_list: { zhName: '查看已安装技能列表', category: '技能扩展', summary: '列出当前已启用的专业技能包', when: '不确定有没有对应专业技能可用时' },
  skill_use: { zhName: '激活某项技能指导', category: '技能扩展', summary: '加载并遵循某个技能包的操作规范', when: '任务命中某个已安装技能的专长领域时' }
};

/** 归一化 config.tools.disabled 禁用列表（始终排除核心受保护工具）。 */
export function disabledToolsSet(cfg) {
  const raw = Array.isArray(cfg?.tools?.disabled) ? cfg.tools.disabled : [];
  const out = new Set();
  for (const name of raw) {
    const k = String(name || '').trim();
    if (k && !PROTECTED_TOOLS.has(k)) out.add(k);
  }
  return out;
}

export function isToolDisabled(cfg, toolName) {
  const name = String(toolName || '').trim();
  if (!name || PROTECTED_TOOLS.has(name)) return false;
  return disabledToolsSet(cfg).has(name);
}

/**
 * 构建完整三源工具目录（供 Web/Desktop/Android 的「工具列表与自由开关」与「人设内置工具填充」共用）。
 */
export function buildFullToolCatalog({ cfg = {}, mcpManager = null, pluginRegistry = null } = {}) {
  const disabled = disabledToolsSet(cfg);

  // 1. 内置工具：以真实运行时 coreBuildToolDefs() 为准，融合中文元信息表
  const rawBuiltins = (() => {
    try { return coreBuildToolDefs() || []; } catch { return []; }
  })();
  const seenBuiltin = new Set();
  const builtin = [];
  for (const def of rawBuiltins) {
    const id = String(def?.name || '').trim();
    if (!id || seenBuiltin.has(id)) continue;
    seenBuiltin.add(id);
    const meta = BUILTIN_TOOL_META[id] || {};
    builtin.push({
      id,
      source: 'builtin',
      group: meta.category || '其他内置工具',
      zhName: meta.zhName || id,
      summary: meta.summary || String(def?.description || '').replace(/\s+/g, ' ').trim().slice(0, 120) || '内置功能工具',
      when: meta.when || '',
      protected: PROTECTED_TOOLS.has(id),
      enabled: !disabled.has(id)
    });
  }
  // 补齐目录表里可能因条件未加载但也希望在人设/开关里可见的工具
  for (const [id, meta] of Object.entries(BUILTIN_TOOL_META)) {
    if (seenBuiltin.has(id)) continue;
    seenBuiltin.add(id);
    builtin.push({
      id,
      source: 'builtin',
      group: meta.category || '其他内置工具',
      zhName: meta.zhName || id,
      summary: meta.summary || '',
      when: meta.when || '',
      protected: PROTECTED_TOOLS.has(id),
      enabled: !disabled.has(id)
    });
  }

  // Capability is independent of the user's stored toggle. Keep disabled[] unchanged.
  const poke = builtin.find(item => item.id === 'send_poke');
  if (poke) Object.assign(poke, { available: false, enabled: false, reason: poke.summary });

  // 2. MCP 单个工具（按每个已连接 MCP 服务器分别列出）
  const mcp = [];
  try {
    const mcpDefs = mcpManager?.toolDefsFor?.() || [];
    for (const def of mcpDefs) {
      const id = String(def?.name || '').trim();
      if (!id) continue;
      const serverName = String(def?.serverName || def?.mcpServer || (id.startsWith('mcp__') ? id.split('__')[1] : 'MCP')).trim();
      mcp.push({
        id,
        source: 'mcp',
        group: serverName || 'MCP 服务器',
        zhName: String(def?.originalName || id),
        summary: String(def?.description || '').replace(/\s+/g, ' ').trim().slice(0, 160) || 'MCP 扩展工具',
        when: '',
        protected: false,
        enabled: !disabled.has(id)
      });
    }
  } catch { /* MCP 未初始化不阻断目录返回 */ }

  // 3. 插件单个工具（按每个已启用插件分别列出）
  const plugins = [];
  try {
    const plugDefs = pluginRegistry?.toolDefsFor?.() || [];
    for (const def of plugDefs) {
      const id = String(def?.name || '').trim();
      if (!id) continue;
      const pluginName = String(def?.pluginId || def?.pluginName || (id.includes('__') ? id.split('__')[0] : '插件')).trim();
      plugins.push({
        id,
        source: 'plugin',
        group: pluginName || '已启用插件',
        zhName: String(def?.title || def?.originalName || id),
        summary: String(def?.description || '').replace(/\s+/g, ' ').trim().slice(0, 160) || '插件扩展工具',
        when: '',
        protected: false,
        enabled: !disabled.has(id)
      });
    }
  } catch { /* 插件未初始化不阻断目录返回 */ }

  return {
    ok: true,
    disabled: [...disabled],
    counts: {
      builtin: builtin.length,
      mcp: mcp.length,
      plugins: plugins.length,
      disabled: disabled.size
    },
    builtin,
    mcp,
    plugins
  };
}

/**
 * 为选中的内置工具生成结构化中文指引片段，供「自定义人设 → 一键填充进人设提示词」使用。
 */
export function buildToolsPromptSnippet(selectedIds = [], catalog = null) {
  const cat = catalog || buildFullToolCatalog();
  const byId = new Map([
    ...(cat.builtin || []),
    ...(cat.mcp || []),
    ...(cat.plugins || [])
  ].map((item) => [item.id, item]));
  const uniqueIds = [...new Set((Array.isArray(selectedIds) ? selectedIds : []).map((x) => String(x || '').trim()).filter(Boolean))];
  const lines = [];
  for (const id of uniqueIds) {
    const info = byId.get(id);
    if (!info || info.available === false || info.enabled === false) continue;
    const whenPart = info.when ? `（适用场景：${info.when}）` : '';
    lines.push(`- \`${info.id}\`（${info.zhName}）：${info.summary}${whenPart}`);
  }
  if (!lines.length) return '';
  return [
    TOOL_GUIDE_START,
    '## 可用内置工具与调用约定',
    '以下是本角色优先善用的真实工具名，请按语境自然调用，严禁编造不存在的工具名：',
    ...lines,
    TOOL_GUIDE_END
  ].join('\n');
}

/** 将生成的工具指引块无重复地插入或原地替换到人设正文 roleText 中。 */
export function applyToolsSnippetToRoleText(roleText = '', snippet = '') {
  const base = String(roleText || '').trimEnd();
  const block = String(snippet || '').trim();
  const startIdx = base.indexOf(TOOL_GUIDE_START);
  const endIdx = base.indexOf(TOOL_GUIDE_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = base.slice(0, startIdx).trimEnd();
    const after = base.slice(endIdx + TOOL_GUIDE_END.length).trimStart();
    return [before, block, after].filter(Boolean).join('\n\n');
  }
  if (!block) return base;
  return base ? `${base}\n\n${block}` : block;
}
