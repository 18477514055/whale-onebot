import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { callPeerConsole } from '../api.js';

/** 全量 87 项内置工具离线兜底目录（与 input/agent-app/src/tools/tool-catalog.js 保持同步，在线时自动合并 MCP / 插件单个工具）。 */
export const FALLBACK_BUILTIN_TOOLS = [
  // ── 聊天表达 ──
  { id: 'send_message', source: 'builtin', group: '聊天表达', zhName: '发送文字消息', summary: '向当前群聊或私聊发送一条或多条分气泡文字消息', when: '需要正式开口回复时调用，传数组即可自然分条', protected: true },
  { id: 'finish', source: 'builtin', group: '聊天表达', zhName: '结束本轮思考', summary: '宣布本轮处理结束（安静潜水或不继续回复时也调用）', when: '回复完毕或决定不插话时收尾', protected: true },
  { id: 'send_sticker', source: 'builtin', group: '聊天表达', zhName: '发表情包', summary: '从收藏中挑选并单独发送一张表情包图片', when: '斗图、被逗笑、无语或需要调节气氛时' },
  { id: 'send_face', source: 'builtin', group: '聊天表达', zhName: '发 QQ 系统表情', summary: '发送 QQ 内置小黄脸系统表情', when: '想轻度附和或表达情绪时' },
  { id: 'react_to_message', source: 'builtin', group: '聊天表达', zhName: '给消息贴表情回应', summary: '给群友某条消息点一个 Emoji / QQ 表情回应', when: '不想刷屏但想表示看到了、赞同或觉得好笑时' },
  { id: 'send_poke', source: 'builtin', group: '聊天表达', zhName: '拍一拍', summary: '内置 QQ 仅接收拍一拍通知，发送不可用。', available: false, enabled: false },
  { id: 'send_voice', source: 'builtin', group: '聊天表达', zhName: '发语音消息（TTS）', summary: '把文字合成为语音条发送出去', when: '群友点名想听语音或特定撒娇/播报场景' },
  { id: 'send_qq_voice', source: 'builtin', group: '聊天表达', zhName: '发 QQ 原生 AI 声色语音', summary: '调用 QQ 原生 AI 声色下发语音消息', when: '需要用 QQ 内置音色发语音时' },
  { id: 'recall_message', source: 'builtin', group: '聊天表达', zhName: '撤回自己发的消息', summary: '撤回机器人刚刚发出的一条消息', when: '发现发错内容或群友要求撤回时' },
  { id: 'list_unsent_messages', source: 'builtin', group: '聊天表达', zhName: '查看未发出的消息草稿', summary: '检查发送失败或未送达的消息列表', when: '怀疑刚才消息没发出去需要核对时' },
  { id: 'resend_unsent_message', source: 'builtin', group: '聊天表达', zhName: '重发失败消息', summary: '重新发送此前失败的消息草稿', when: '确认前一条消息未送达需要补发时' },
  // ── 表情包 ──
  { id: 'list_stickers', source: 'builtin', group: '表情包', zhName: '查看表情包库存', summary: '列出已收藏的表情包及其备注、标签和使用次数', when: '准备发表情包前挑一张最贴合语境的图' },
  { id: 'get_sticker_image', source: 'builtin', group: '表情包', zhName: '查看表情包原图', summary: '把某张表情包原图送给视觉模型看清细节', when: '记不清某张收藏表情画了什么时' },
  { id: 'sticker_note', source: 'builtin', group: '表情包', zhName: '给表情包写备注', summary: '为收藏的表情包补充文字含义与适用语境', when: '刚看完一张新图，想以后更好检索使用' },
  { id: 'collect_sticker', source: 'builtin', group: '表情包', zhName: '收藏群友的表情包', summary: '把群聊中群友发的好玩图片/表情收藏进自己的库', when: '遇到搞笑、好用的新表情想留着以后接梗时' },
  // ── 多模态与阅读 ──
  { id: 'get_message_images', source: 'builtin', group: '多模态与阅读', zhName: '查看消息里的图片/视频帧', summary: '读取聊天消息中的图片或视频抽帧进行视觉理解', when: '群友发了图、截图、表情包或短视频时必用' },
  { id: 'read_image_text', source: 'builtin', group: '多模态与阅读', zhName: '识别图片文字（OCR）', summary: '提取图片里的清晰文字内容', when: '群友发了长文字截图或代码报错截图时' },
  { id: 'get_message_audio', source: 'builtin', group: '多模态与阅读', zhName: '听取语音消息（转文字）', summary: '把群友发来的语音消息转写为文字', when: '群友发了语音条需要听懂内容时' },
  { id: 'read_forward', source: 'builtin', group: '多模态与阅读', zhName: '展开合并转发聊天记录', summary: '读取 QQ 合并转发卡片里的完整对话内容', when: '群友丢来一条合并转发记录让你看或评价时' },
  { id: 'get_recent_messages', source: 'builtin', group: '多模态与阅读', zhName: '翻看更早的聊天记录', summary: '拉取本群或私聊更早一段时间的历史消息', when: '刚加入话题或没看懂上下文前因后果时' },
  { id: 'get_message_detail', source: 'builtin', group: '多模态与阅读', zhName: '查看单条消息详情', summary: '按消息 ID 读取某条被引用消息的完整内容', when: '想确认被回复的原话到底说了什么时' },
  { id: 'get_message_reactions', source: 'builtin', group: '多模态与阅读', zhName: '查看消息贴表情统计', summary: '查看某条消息收到了哪些人的贴表情互动', when: '想了解大家对某条消息的反响时' },
  { id: 'get_active_members', source: 'builtin', group: '多模态与阅读', zhName: '查看近期活跃群友', summary: '列出本群最近发言的群友列表', when: '需要知道刚才谁在聊天或挑人互动时' },
  { id: 'get_group_member_list', source: 'builtin', group: '多模态与阅读', zhName: '获取群成员名单', summary: '查询本群完整成员昵称、群名片与 QQ 号', when: '需要按名字找某位群友的 QQ 号时' },
  { id: 'get_user_info', source: 'builtin', group: '多模态与阅读', zhName: '查询用户资料', summary: '获取指定 QQ 号的昵称、签名等公开资料', when: '想核对某人的公开资料时' },
  { id: 'get_group_profile', source: 'builtin', group: '多模态与阅读', zhName: '查看本群资料与公告', summary: '读取当前群的名称、简介与人数概况', when: '想了解本群主题或核对群信息时' },
  // ── 记忆与学习 ──
  { id: 'memory_append', source: 'builtin', group: '记忆与学习', zhName: '记录人物印象', summary: '记住关于某位群友的偏好、习惯、重要近况或事件', when: '对方透露了以后聊得上的长期偏好或重要近况时' },
  { id: 'memory_query', source: 'builtin', group: '记忆与学习', zhName: '检索人物与长期记忆', summary: '按关键词或人物检索历史印象与记忆卡片', when: '想回忆某人的喜好、旧梗或之前的约定时' },
  { id: 'memory_remove', source: 'builtin', group: '记忆与学习', zhName: '删除过时/错误印象', summary: '清理本会话中已过时或记错的人物印象', when: '发现旧印象不对或群友明确更正时' },
  { id: 'person_memory_lookup', source: 'builtin', group: '记忆与学习', zhName: '深度查阅人物档案', summary: '查看某位群友的 6 维画像、近况与跨群记忆', when: '想更全面地了解某位老熟人时' },
  { id: 'set_member_note', source: 'builtin', group: '记忆与学习', zhName: '设置群友专属称呼', summary: '给某位群友记录专属外号或称呼备注', when: '群友要求你用某个固定外号称呼他时' },
  { id: 'search_old_messages', source: 'builtin', group: '记忆与学习', zhName: '搜索历史聊天记录', summary: '在本地历史消息库中按关键词翻找旧对话', when: '群友提到“之前说过某件事”需要考古翻证时' },
  { id: 'get_cross_chat_memory', source: 'builtin', group: '记忆与学习', zhName: '跨会话检索印象', summary: '在可见性策略允许范围内读取跨群人物记忆', when: '遇到跨群熟人想回忆共同话题时' },
  { id: 'search_other_chats', source: 'builtin', group: '记忆与学习', zhName: '搜其他群/私聊公开话题', summary: '在策略允许下检索其他会话的非私密记录', when: '管理员或跨群话题明确需要检索其他群信息时' },
  { id: 'get_our_history', source: 'builtin', group: '记忆与学习', zhName: '查看相识与互动历程', summary: '回顾和某位群友相识天数、里程碑与互动统计', when: '群友问“咱俩认识多久了”或纪念节点时' },
  { id: 'recall_events', source: 'builtin', group: '记忆与学习', zhName: '回忆共同经历的事件', summary: '检索记录下来的亲密度事件与群内大事', when: '聊起过往趣事或重要经历时' },
  { id: 'memory_why', source: 'builtin', group: '记忆与学习', zhName: '解释记忆来源', summary: '追溯某条印象是何时何地记住的', when: '群友惊讶问“你怎么知道这个”时自查来源' },
  { id: 'meme_remember', source: 'builtin', group: '记忆与学习', zhName: '记住本群新梗/黑话', summary: '把群友解释过的新梗、黑话、别名存进本群梗库', when: '群友科普了一个本群专有梗，以后还要接得上时' },
  { id: 'meme_lookup', source: 'builtin', group: '记忆与学习', zhName: '查本群梗库词义', summary: '查询本群梗库里记录的黑话含义与用法', when: '看到眼熟但记不清意思的群黑话时' },
  { id: 'lesson_remember', source: 'builtin', group: '记忆与学习', zhName: '记录已核验的纠错教训', summary: '将经过查证确认的纠错结论存入经验教训库', when: '答错后经联网/知识库核实，避免下次再犯时' },
  { id: 'lesson_lookup', source: 'builtin', group: '记忆与学习', zhName: '查询本群经验教训', summary: '检索本群此前记录过的易错点与正确结论', when: '聊到曾经踩坑的话题前先核对一遍' },
  // ── 搜索与知识 ──
  { id: 'web_search', source: 'builtin', group: '搜索与知识', zhName: '联网搜索实时信息', summary: '搜索互联网最新新闻、百科、攻略、版本号与时效信息', when: '遇到不确定的事实、新游戏/新版本或实时热点时' },
  { id: 'web_fetch', source: 'builtin', group: '搜索与知识', zhName: '抓取网页正文', summary: '打开并阅读指定 URL 网页的完整正文内容', when: '群友发了链接或搜索结果需要深入读详情时' },
  { id: 'kb_search', source: 'builtin', group: '搜索与知识', zhName: '检索本地知识库', summary: '在管理员导入的专属资料库中做语义与全文检索', when: '群友问及专属设定、作品资料、内部文档时' },
  { id: 'knowledge_search', source: 'builtin', group: '搜索与知识', zhName: '检索知识卡片', summary: '检索内置与归档的知识库条目', when: '需要查已沉淀的知识条目时' },
  { id: 'translate_text', source: 'builtin', group: '搜索与知识', zhName: '多语种翻译', summary: '把外语文本自然翻译为目标语言', when: '群友发外语梗、生肉截图文字需要翻译时' },
  { id: 'share_bilibili', source: 'builtin', group: '搜索与知识', zhName: '分享 B 站视频信息', summary: '解析或检索 B 站视频并整理成自然聊天的分享内容', when: '群友发 BV 号/B 站链接或求推荐视频时' },
  // ── 创作与互动 ──
  { id: 'generate_image', source: 'builtin', group: '创作与互动', zhName: 'AI 绘图生成图片', summary: '调用图像生成模型画图并发送到聊天中', when: '群友让你画一张图或做创意配图时' },
  { id: 'generate_video', source: 'builtin', group: '创作与互动', zhName: 'AI 生成短视频', summary: '调用视频生成模型制作短视频片段', when: '群友明确要求生成短视频且已配置视频模型时' },
  { id: 'dice', source: 'builtin', group: '创作与互动', zhName: '掷骰子 / 抽签', summary: '支持 TRPG 表达式（如 1d100、2d6）或随机抽签', when: '跑团判定、决定吃什么或群里抽签玩乐时' },
  { id: 'group_game', source: 'builtin', group: '创作与互动', zhName: '群聊小游戏', summary: '开启或参与海龟汤、成语接龙等群聊小游戏', when: '群友想一起玩文字互动小游戏时' },
  { id: 'checkin', source: 'builtin', group: '创作与互动', zhName: '每日签到', summary: '为群友记录每日签到并更新连续天数', when: '群友发“签到/打卡”时' },
  { id: 'checkin_board', source: 'builtin', group: '创作与互动', zhName: '查看签到排行榜', summary: '展示本群签到活跃榜单', when: '群友想看签到排名时' },
  { id: 'feed_rice', source: 'builtin', group: '创作与互动', zhName: '接受投喂/互动喂食', summary: '记录群友投喂互动并轻微提升亲密度与心情', when: '群友发投喂/请你吃东西等趣味互动时' },
  { id: 'feed_board', source: 'builtin', group: '创作与互动', zhName: '查看投喂榜', summary: '展示投喂排行统计', when: '群友查询投喂榜时' },
  { id: 'get_intimacy', source: 'builtin', group: '创作与互动', zhName: '查询亲密度', summary: '查询与某位群友的当前亲密度分数与关系阶段', when: '群友问“咱俩好感度多少”时' },
  { id: 'mark_event', source: 'builtin', group: '创作与互动', zhName: '记录特殊关系事件', summary: '把重要的帮忙、道歉、冲突等互动记为亲密度事件', when: '发生明显影响关系的暖心或冒犯事件时' },
  { id: 'get_my_moments', source: 'builtin', group: '创作与互动', zhName: '查看近期生活动态', summary: '读取机器人近期的生活流与心情动态', when: '群友问“你最近干嘛了/怎么心情这样”时' },
  { id: 'life_feed_next', source: 'builtin', group: '创作与互动', zhName: '刷一条生活流话题', summary: '从生活流订阅源拉取一条新鲜见闻当聊天引子', when: '想找个自然话题跟群友分享时' },
  { id: 'life_feed_feedback', source: 'builtin', group: '创作与互动', zhName: '反馈生活流偏好', summary: '记录某条生活流内容群友是否喜欢', when: '分享话题后根据群友反响调整偏好' },
  // ── 效率与群务 ──
  { id: 'remind', source: 'builtin', group: '效率与群务', zhName: '定时提醒', summary: '设定在指定时间提醒某位群友或本群做某件事', when: '群友说“半小时后/明天早上提醒我…”时' },
  { id: 'schedule_wake', source: 'builtin', group: '效率与群务', zhName: '预约稍后再回来看', summary: '预约几分钟后再主动醒来看一眼群聊', when: '等群友发后续消息或约定待会儿再看时' },
  { id: 'list_group_files', source: 'builtin', group: '效率与群务', zhName: '浏览群文件列表', summary: '列出本群群文件目录中的文件名与大小', when: '群友让你找群文件里的资料时' },
  { id: 'read_group_file', source: 'builtin', group: '效率与群务', zhName: '读取群文件内容', summary: '下载并阅读群文件中的文本/文档摘要', when: '需要查看群文件里的具体内容时' },
  { id: 'group_file_url', source: 'builtin', group: '效率与群务', zhName: '获取群文件下载链接', summary: '取得群文件的直链地址', when: '需要获取群文件地址供后续处理时' },
  { id: 'send_group_file', source: 'builtin', group: '效率与群务', zhName: '上传发送群文件', summary: '向当前群发送本地生成或整理的文件', when: '需要把整理好的文档直接发进群文件时' },
  { id: 'send_private_file', source: 'builtin', group: '效率与群务', zhName: '发送私聊文件', summary: '向私聊好友发送文件', when: '在私聊里给对方发文件时' },
  { id: 'list_group_album', source: 'builtin', group: '效率与群务', zhName: '浏览群相册', summary: '查看本群相册列表与照片信息', when: '群友提到群相册里的照片时' },
  { id: 'like_album_photo', source: 'builtin', group: '效率与群务', zhName: '给群相册照片点赞', summary: '为群相册中的指定照片点赞', when: '看到好看的群相册照片想点赞时' },
  { id: 'comment_album_photo', source: 'builtin', group: '效率与群务', zhName: '评论群相册照片', summary: '在群相册照片下留一句评论', when: '受邀去群相册留言时' },
  { id: 'upload_to_group_album', source: 'builtin', group: '效率与群务', zhName: '上传照片到群相册', summary: '将图片上传保存到本群相册', when: '需要把纪念图片存进群相册时' },
  { id: 'group_sign', source: 'builtin', group: '效率与群务', zhName: 'QQ 群打卡', summary: '执行 QQ 官方群打卡动作', when: '需要帮本群完成每日打卡时' },
  { id: 'set_group_todo', source: 'builtin', group: '效率与群务', zhName: '设置群待办', summary: '把指定消息设为本群待办事项', when: '管理员要求把某通知设为群待办时' },
  { id: 'set_group_card', source: 'builtin', group: '效率与群务', zhName: '修改群名片', summary: '修改自己或群成员在本群的群昵称（需群管权限）', when: '管理员指示改群名片时' },
  { id: 'set_group_ban', source: 'builtin', group: '效率与群务', zhName: '群禁言（需权限）', summary: '对指定成员执行定时禁言（仅当机器人为群管/群主）', when: '管理员明确指令或处理严重刷屏时' },
  { id: 'kick_group_member', source: 'builtin', group: '效率与群务', zhName: '移出群成员（需权限）', summary: '将违规成员移出本群（高危，需权限）', when: '仅在管理员明确指令下使用' },
  { id: 'set_group_admin', source: 'builtin', group: '效率与群务', zhName: '设/取消群管理（需群主）', summary: '设置或取消某人的群管理员身份', when: '仅在群主明确授权指令下使用' },
  { id: 'set_my_signature', source: 'builtin', group: '效率与群务', zhName: '修改机器人个性签名', summary: '更新机器人 QQ 账号的个性签名', when: '随心情或管理员指令换一条签名时' },
  { id: 'set_my_status', source: 'builtin', group: '效率与群务', zhName: '切换 QQ 在线状态', summary: '切换在线、离开、学习中、听歌中等状态', when: '表达当前作息或心情状态时' },
  { id: 'set_my_avatar', source: 'builtin', group: '效率与群务', zhName: '更换机器人头像', summary: '更改 QQ 账号头像图片', when: '仅管理员明确要求换头像时' },
  { id: 'set_my_profile', source: 'builtin', group: '效率与群务', zhName: '修改机器人个人资料', summary: '更新昵称、个人说明等资料', when: '管理员要求调整账号资料时' },
  { id: 'set_remark', source: 'builtin', group: '效率与群务', zhName: '修改好友备注', summary: '修改 QQ 好友列表中的备注名', when: '管理员或好友要求修改好友备注时' },
  { id: 'friend_request_propose', source: 'builtin', group: '效率与群务', zhName: '提议加好友（需审批）', summary: '向管理员提交加某位群友为好友的申请建议', when: '在群里聊得很投缘且开启身份试点时' },
  { id: 'list_commands', source: 'builtin', group: '效率与群务', zhName: '列出可用快捷指令', summary: '向群友说明当前支持的快捷指令与功能', when: '群友问“你都会干啥/有哪些指令”时' },
  { id: 'report_feedback', source: 'builtin', group: '效率与群务', zhName: '上报异常或用户建议', summary: '把用户反馈的 Bug 或建议记录给管理员', when: '群友反馈机器人故障或功能建议时' },
  // ── 技能扩展 ──
  { id: 'skill_list', source: 'builtin', group: '技能扩展', zhName: '查看已安装技能列表', summary: '列出当前已启用的专业技能包', when: '不确定有没有对应专业技能可用时' },
  { id: 'skill_use', source: 'builtin', group: '技能扩展', zhName: '激活某项技能指导', summary: '加载并遵循某个技能包的操作规范', when: '任务命中某个已安装技能的专长领域时' }
];

/** 高频常用工具 ID（收起态一行快捷按钮优先展示）。 */
export const QUICK_TOOL_IDS = [
  'send_message', 'send_sticker', 'react_to_message',
  'get_message_images', 'read_forward', 'get_recent_messages',
  'memory_append', 'memory_query', 'meme_remember',
  'web_search', 'web_fetch', 'kb_search', 'generate_image', 'remind'
];

// 旧目录没有 available 时，不把「未禁用」误当作支持发送拍一拍。
function available(item) {
  return item.id === 'send_poke' ? item.available === true : item.available !== false;
}

function fallbackCatalog(config) {
  const disabled = new Set(Array.isArray(config?.tools?.disabled) ? config.tools.disabled : []);
  return { disabled: [...disabled], mcp: [], plugins: [],
    builtin: FALLBACK_BUILTIN_TOOLS.map(t => ({ ...t, enabled: available(t) && !disabled.has(t.id) })) };
}

/**
 * 纯光标处插入工具名（纯英文名，如 web_search）：
 * 读取 textarea 当前选区/光标，原地插入并在下一帧恢复焦点与光标到插入内容末尾。
 */
export function insertTextAtCursor(textareaEl, currentValue, insertText, onChange) {
  const base = String(currentValue ?? '');
  const text = String(insertText ?? '');
  if (!text) return;
  let start = base.length;
  let end = base.length;
  if (textareaEl && typeof textareaEl.selectionStart === 'number') {
    start = Math.max(0, Math.min(base.length, textareaEl.selectionStart));
    end = Math.max(start, Math.min(base.length, typeof textareaEl.selectionEnd === 'number' ? textareaEl.selectionEnd : start));
  }
  const next = base.slice(0, start) + text + base.slice(end);
  if (typeof onChange === 'function') onChange(next);
  if (textareaEl && typeof window !== 'undefined') {
    const caret = start + text.length;
    window.requestAnimationFrame(() => {
      try {
        textareaEl.focus();
        textareaEl.setSelectionRange(caret, caret);
      } catch {}
    });
  }
}

/**
 * 提示词编辑器专用的「工具名光标处快速填充栏」：
 * - 点击任意工具芯片，直接将该工具的纯英文名（如 web_search）插入当前聚焦文本框的光标处；
 * - 按钮通过 onMouseDown preventDefault 避免抢走 textarea 焦点；
 * - 在线自动拉取 /api/tools/catalog（含全部 87 项内置工具 + 已连 MCP 工具 + 已启用插件工具），离线无缝兜底。
 */
export function ToolQuickInsertBar({
  peerId = '',
  botId = '',
  config = null,
  onPickTool,
  defaultExpanded = false,
  label = '🧰 快速填入工具名（点哪个把英文工具名填进光标处）'
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [catalog, setCatalog] = useState(null);
  const [catFilter, setCatFilter] = useState('全部');
  const [search, setSearch] = useState('');
  const [lastInserted, setLastInserted] = useState('');

  const qSuffix = botId ? `?botId=${encodeURIComponent(botId)}` : '';

  useEffect(() => {
    let alive = true;
    const buildFallback = () => fallbackCatalog(config);
    if (!peerId) {
      setCatalog(buildFallback());
      return () => { alive = false; };
    }
    callPeerConsole(peerId, `api/tools/catalog${qSuffix}`)
      .then((res) => {
        if (!alive) return;
        if (res && Array.isArray(res.builtin)) setCatalog(res);
        else setCatalog(buildFallback());
      })
      .catch(() => {
        if (alive) setCatalog(buildFallback());
      });
    return () => { alive = false; };
  }, [peerId, qSuffix, config?.tools?.disabled]);

  const allEnabledTools = useMemo(() => {
    const cat = catalog || { builtin: FALLBACK_BUILTIN_TOOLS, mcp: [], plugins: [] };
    return [
      ...(cat.builtin || []),
      ...(cat.mcp || []),
      ...(cat.plugins || [])
    ].filter((t) => t && t.id && available(t) && t.enabled !== false);
  }, [catalog]);

  const categories = useMemo(() => {
    const set = new Set(['全部']);
    for (const t of allEnabledTools) {
      if (t.source === 'mcp') set.add('MCP');
      else if (t.source === 'plugin') set.add('插件');
      else set.add(t.group || '其他');
    }
    return [...set];
  }, [allEnabledTools]);

  const quickTools = useMemo(() => {
    const byId = new Map(allEnabledTools.map((t) => [t.id, t]));
    const list = QUICK_TOOL_IDS.map((id) => byId.get(id)).filter(Boolean);
    return list.length ? list : allEnabledTools.slice(0, 12);
  }, [allEnabledTools]);

  const filteredTools = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allEnabledTools.filter((t) => {
      if (catFilter !== '全部') {
        const tag = t.source === 'mcp' ? 'MCP' : (t.source === 'plugin' ? '插件' : (t.group || '其他'));
        if (tag !== catFilter) return false;
      }
      if (!q) return true;
      return `${t.id} ${t.zhName || ''} ${t.group || ''} ${t.summary || ''} ${t.when || ''}`.toLowerCase().includes(q);
    });
  }, [allEnabledTools, catFilter, search]);

  const firePick = (tool) => {
    if (typeof onPickTool === 'function') onPickTool(tool.id, tool);
    setLastInserted(tool.id);
    setTimeout(() => setLastInserted((cur) => (cur === tool.id ? '' : cur)), 1800);
  };

  return (
    <div
      className="col"
      style={{
        gap: 6,
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--colorNeutralStroke2)',
        background: 'var(--colorNeutralBackground2)'
      }}
    >
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 6 }}>
        <span className="caption" style={{ fontWeight: 600 }}>
          {label}
          {lastInserted && (
            <span style={{ marginLeft: 8, color: 'var(--colorBrandForeground1)' }}>
              已填入 <code>{lastInserted}</code>
            </span>
          )}
        </span>
        <button
          type="button"
          className="f-btn sm subtle"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起全部' : `展开全部 (${allEnabledTools.length})`}
        </button>
      </div>

      {!expanded ? (
        <div className="row" style={{ gap: 5, flexWrap: 'wrap' }}>
          {quickTools.map((tool) => (
            <button
              key={tool.id}
              type="button"
              className="f-btn sm subtle"
              style={{ padding: '2px 8px', fontSize: 12 }}
              title={`${tool.zhName}（${tool.id}）：${tool.summary || ''}${tool.when ? ` · 适用：${tool.when}` : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => firePick(tool)}
            >
              <span>{tool.zhName}</span>
              <code style={{ marginLeft: 4, opacity: 0.72, fontSize: 11 }}>{tool.id}</code>
            </button>
          ))}
        </div>
      ) : (
        <div className="col" style={{ gap: 6 }}>
          <input
            className="f-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜工具中文名 / 英文 ID / 用途（如：看图、搜索、表情、记忆、web_search）…"
          />
          <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`f-btn sm ${catFilter === cat ? 'primary' : 'subtle'}`}
                style={{ padding: '2px 8px', fontSize: 11 }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setCatFilter(cat)}
              >
                {cat}
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 5, flexWrap: 'wrap', maxHeight: 220, overflowY: 'auto', alignContent: 'flex-start' }}>
            {filteredTools.length === 0 ? (
              <span className="caption">没有匹配的工具</span>
            ) : filteredTools.map((tool) => (
              <button
                key={tool.id}
                type="button"
                className="f-btn sm subtle"
                style={{ padding: '3px 8px', fontSize: 12 }}
                title={`${tool.zhName}（${tool.id}）：${tool.summary || ''}${tool.when ? ` · 适用：${tool.when}` : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => firePick(tool)}
              >
                <span>{tool.zhName}</span>
                <code style={{ marginLeft: 4, opacity: 0.72, fontSize: 11 }}>{tool.id}</code>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 独立「工具列表与自由开关」管理页（与 MCP/插件服务器配置完全分离，按单个工具粒度开关内置 / MCP / 插件工具）。
 */
export default function ToolsManagePanel({
  mode = 'toggle',
  peerId = 'local',
  botId = '',
  config = null,
  onSaveDisabled = null,
  onPickTool = null
}) {
  const [catalog, setCatalog] = useState(null);
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState('');
  const [sourceTab, setSourceTab] = useState('all'); // all | builtin | mcp | plugin
  const [search, setSearch] = useState('');
  const [toast, setToast] = useState('');
  const [offline, setOffline] = useState(false);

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
      setCatalog(fallbackCatalog(config));
      setOffline(true);
    } finally {
      setLoading(false);
    }
  }, [peerId, qSuffix, config]);

  useEffect(() => {
    if (mode !== 'picker') loadCatalog();
  }, [loadCatalog, mode]);

  const allItems = useMemo(() => {
    if (!catalog) return [];
    const list = [
      ...(catalog.builtin || []),
      ...(catalog.mcp || []),
      ...(catalog.plugins || [])
    ];
    const q = search.trim().toLowerCase();
    return list.filter((item) => {
      if (sourceTab !== 'all' && item.source !== sourceTab) return false;
      if (!q) return true;
      return `${item.id} ${item.zhName} ${item.group} ${item.summary} ${item.when || ''}`.toLowerCase().includes(q);
    });
  }, [catalog, sourceTab, search]);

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
    if (item.protected || !available(item)) return;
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
          await onSaveDisabled(res.disabled, { persisted: true });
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
    return (
      <ToolQuickInsertBar
        peerId={peerId}
        botId={botId}
        config={config}
        onPickTool={onPickTool}
      />
    );
  }

  return (
    <section className="f-card col" style={{ gap: 12 }}>
      <div className="f-card-header">
        <div>
          <h2 className="f-card-title">🧰 工具列表与自由开关</h2>
          <div className="caption">
            按当前运行端的能力管理内置、MCP 和插件工具。仅接收或不可用的工具不计入可开启数量。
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
            <span className="caption">{g.items.filter((x) => available(x) && x.enabled).length} / {g.items.filter(available).length} 已开启</span>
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
                  <div className="caption">{available(item) ? `${item.summary || ''}${item.when ? ` · ${item.when}` : ''}`
                    : item.reason || (item.id === 'send_poke' ? '内置 QQ 仅接收拍一拍通知，发送不可用。' : '当前运行端不支持此工具。')}</div>
                </div>
                {!available(item) ? <span className="f-pill">{item.id === 'send_poke' ? '仅接收' : '不可用'}</span> : <button
                  className={`f-btn sm ${item.enabled ? 'primary' : 'subtle'}`}
                  disabled={item.protected || Boolean(savingId)}
                  onClick={() => toggleTool(item)}
                >
                  {item.protected ? '已锁定开启' : (savingId === item.id ? '保存中…' : (item.enabled ? '已开启' : '已关闭'))}
                </button>}
              </div>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
