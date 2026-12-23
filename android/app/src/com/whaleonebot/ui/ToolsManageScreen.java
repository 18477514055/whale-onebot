package com.whaleonebot.ui;

import android.text.Editable;
import android.text.TextWatcher;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * 独立「工具列表与自由开关」页（隶属详细设置，与 MCP / 插件服务器配置完全独立）：
 * <ul>
 *   <li>分别展示全部内置工具、已连接 MCP 服务器的每个独立工具、已启用插件的每个独立工具；</li>
 *   <li>支持按来源分栏筛选与关键词实时搜索，点击即可单独开启或关闭（核心工具 send_message / finish 受保护不可关）；</li>
 *   <li>在线时直连 /api/tools/catalog &amp; /api/tools/toggles 实时生效；离线时自动退回本地 config.tools.disabled 读写。</li>
 * </ul>
 */
final class ToolsManageScreen extends Screen {

    static final String TOOL_GUIDE_START = "<!-- whale-tools-guide:start -->";
    static final String TOOL_GUIDE_END = "<!-- whale-tools-guide:end -->";

    static final class ToolItem {
        final String id;
        final String source; // builtin | mcp | plugin
        final String group;
        final String zhName;
        final String summary;
        final String when;
        final boolean coreProtected;
        final boolean receiveOnly;
        boolean enabled;

        ToolItem(String id, String source, String group, String zhName, String summary, String when, boolean coreProtected, boolean enabled) {
            this.id = id;
            this.source = source;
            this.group = group;
            this.receiveOnly = "builtin".equals(source) && "send_poke".equals(id);
            this.zhName = receiveOnly ? "拍一拍" : zhName;
            this.summary = receiveOnly ? "可接收通知，发送不可用。" : summary;
            this.when = receiveOnly ? "" : when;
            this.coreProtected = coreProtected;
            this.enabled = !receiveOnly && enabled;
        }
    }

    static final String[] QUICK_TOOL_IDS = {
            "send_message", "send_sticker", "react_to_message",
            "get_message_images", "read_forward", "get_recent_messages",
            "memory_append", "memory_query", "meme_remember",
            "web_search", "web_fetch", "kb_search", "generate_image", "remind"
    };

    interface PromptTargetProvider {
        EditText get();
    }

    /** 离线兜底全量 87 项内置工具目录（与 input/agent-app/src/tools/tool-catalog.js 一致，在线时自动合并 MCP / 插件单个工具）。 */
    static List<ToolItem> builtinFallbackSpecs() {
        List<ToolItem> list = new ArrayList<>();
        // 聊天表达
        list.add(new ToolItem("send_message", "builtin", "聊天表达", "发送文字消息", "向当前群聊或私聊发送一条或多条分气泡文字消息", "需要正式开口回复时调用，传数组即可自然分条", true, true));
        list.add(new ToolItem("finish", "builtin", "聊天表达", "结束本轮思考", "宣布本轮处理结束（安静潜水或不继续回复时也调用）", "回复完毕或决定不插话时收尾", true, true));
        list.add(new ToolItem("send_sticker", "builtin", "聊天表达", "发表情包", "从收藏中挑选并单独发送一张表情包图片", "斗图、被逗笑、无语或需要调节气氛时", false, true));
        list.add(new ToolItem("send_face", "builtin", "聊天表达", "发 QQ 系统表情", "发送 QQ 内置小黄脸系统表情", "想轻度附和或表达情绪时", false, true));
        list.add(new ToolItem("react_to_message", "builtin", "聊天表达", "给消息贴表情回应", "给群友某条消息点一个 Emoji / QQ 表情回应", "不想刷屏但想表示看到了、赞同或觉得好笑时", false, true));
        list.add(new ToolItem("send_poke", "builtin", "聊天表达", "拍一拍", "仅接收通知", "", false, false));
        list.add(new ToolItem("send_voice", "builtin", "聊天表达", "发语音消息（TTS）", "把文字合成为语音条发送出去", "群友点名想听语音或特定撒娇/播报场景", false, true));
        list.add(new ToolItem("send_qq_voice", "builtin", "聊天表达", "发 QQ 原生 AI 声色语音", "调用 QQ 原生 AI 声色下发语音消息", "需要用 QQ 内置音色发语音时", false, true));
        list.add(new ToolItem("recall_message", "builtin", "聊天表达", "撤回自己发的消息", "撤回机器人刚刚发出的一条消息", "发现发错内容或群友要求撤回时", false, true));
        list.add(new ToolItem("list_unsent_messages", "builtin", "聊天表达", "查看未发出的消息草稿", "检查发送失败或未送达的消息列表", "怀疑刚才消息没发出去需要核对时", false, true));
        list.add(new ToolItem("resend_unsent_message", "builtin", "聊天表达", "重发失败消息", "重新发送此前失败的消息草稿", "确认前一条消息未送达需要补发时", false, true));
        // 表情包
        list.add(new ToolItem("list_stickers", "builtin", "表情包", "查看表情包库存", "列出已收藏的表情包及其备注、标签和使用次数", "准备发表情包前挑一张最贴合语境的图", false, true));
        list.add(new ToolItem("get_sticker_image", "builtin", "表情包", "查看表情包原图", "把某张表情包原图送给视觉模型看清细节", "记不清某张收藏表情画了什么时", false, true));
        list.add(new ToolItem("sticker_note", "builtin", "表情包", "给表情包写备注", "为收藏的表情包补充文字含义与适用语境", "刚看完一张新图，想以后更好检索使用", false, true));
        list.add(new ToolItem("collect_sticker", "builtin", "表情包", "收藏群友的表情包", "把群聊中群友发的好玩图片/表情收藏进自己的库", "遇到搞笑、好用的新表情想留着以后接梗时", false, true));
        // 多模态与阅读
        list.add(new ToolItem("get_message_images", "builtin", "多模态与阅读", "查看消息里的图片/视频帧", "读取聊天消息中的图片或视频抽帧进行视觉理解", "群友发了图、截图、表情包或短视频时必用", false, true));
        list.add(new ToolItem("read_image_text", "builtin", "多模态与阅读", "识别图片文字（OCR）", "提取消息中第一张图片的文字", "群友发了长文字截图或代码报错截图时", false, true));
        list.add(new ToolItem("get_message_audio", "builtin", "多模态与阅读", "听取语音消息（转文字）", "把群友发来的语音消息转写为文字", "群友发了语音条需要听懂内容时", false, true));
        list.add(new ToolItem("read_forward", "builtin", "多模态与阅读", "尝试展开合并记录", "卡片预览不等于全文。", "按需读取可获取的节点", false, true));
        list.add(new ToolItem("get_recent_messages", "builtin", "多模态与阅读", "翻看更早的聊天记录", "拉取本群或私聊更早一段时间的历史消息", "刚加入话题或没看懂上下文前因后果时", false, true));
        list.add(new ToolItem("get_message_detail", "builtin", "多模态与阅读", "查看单条消息详情", "按消息 ID 读取某条被引用消息的完整内容", "想确认被回复的原话到底说了什么时", false, true));
        list.add(new ToolItem("get_message_reactions", "builtin", "多模态与阅读", "查看消息贴表情统计", "查看某条消息收到了哪些人的贴表情互动", "想了解大家对某条消息的反响时", false, true));
        list.add(new ToolItem("get_active_members", "builtin", "多模态与阅读", "查看近期活跃群友", "列出本群最近发言的群友列表", "需要知道刚才谁在聊天或挑人互动时", false, true));
        list.add(new ToolItem("get_group_member_list", "builtin", "多模态与阅读", "获取群成员名单", "查询本群完整成员昵称、群名片与 QQ 号", "需要按名字找某位群友的 QQ 号时", false, true));
        list.add(new ToolItem("get_user_info", "builtin", "多模态与阅读", "查询用户资料", "获取指定 QQ 号的昵称、签名等公开资料", "想核对某人的公开资料时", false, true));
        list.add(new ToolItem("get_group_profile", "builtin", "多模态与阅读", "查看本群资料与公告", "读取当前群的名称、简介与人数概况", "想了解本群主题或核对群信息时", false, true));
        // 记忆与学习
        list.add(new ToolItem("memory_append", "builtin", "记忆与学习", "记录人物印象", "记住关于某位群友的偏好、习惯、重要近况或事件", "对方透露了以后聊得上的长期偏好或重要近况时", false, true));
        list.add(new ToolItem("memory_query", "builtin", "记忆与学习", "检索人物与长期记忆", "按关键词或人物检索历史印象与记忆卡片", "想回忆某人的喜好、旧梗或之前的约定时", false, true));
        list.add(new ToolItem("memory_remove", "builtin", "记忆与学习", "删除过时/错误印象", "清理本会话中已过时或记错的人物印象", "发现旧印象不对或群友明确更正时", false, true));
        list.add(new ToolItem("person_memory_lookup", "builtin", "记忆与学习", "深度查阅人物档案", "查看某位群友的 6 维画像、近况与跨群记忆", "想更全面地了解某位老熟人时", false, true));
        list.add(new ToolItem("set_member_note", "builtin", "记忆与学习", "设置群友专属称呼", "给某位群友记录专属外号或称呼备注", "群友要求你用某个固定外号称呼他时", false, true));
        list.add(new ToolItem("search_old_messages", "builtin", "记忆与学习", "搜索历史聊天记录", "在本地历史消息库中按关键词翻找旧对话", "群友提到“之前说过某件事”需要考古翻证时", false, true));
        list.add(new ToolItem("get_cross_chat_memory", "builtin", "记忆与学习", "跨会话检索印象", "在可见性策略允许范围内读取跨群人物记忆", "遇到跨群熟人想回忆共同话题时", false, true));
        list.add(new ToolItem("search_other_chats", "builtin", "记忆与学习", "搜其他群/私聊公开话题", "在策略允许下检索其他会话的非私密记录", "管理员或跨群话题明确需要检索其他群信息时", false, true));
        list.add(new ToolItem("get_our_history", "builtin", "记忆与学习", "查看相识与互动历程", "回顾和某位群友相识天数、里程碑与互动统计", "群友问“咱俩认识多久了”或纪念节点时", false, true));
        list.add(new ToolItem("recall_events", "builtin", "记忆与学习", "回忆共同经历的事件", "检索记录下来的亲密度事件与群内大事", "聊起过往趣事或重要经历时", false, true));
        list.add(new ToolItem("memory_why", "builtin", "记忆与学习", "解释记忆来源", "追溯某条印象是何时何地记住的", "群友惊讶问“你怎么知道这个”时自查来源", false, true));
        list.add(new ToolItem("meme_remember", "builtin", "记忆与学习", "记住本群新梗/黑话", "把群友解释过的新梗、黑话、别名存进本群梗库", "群友科普了一个本群专有梗，以后还要接得上时", false, true));
        list.add(new ToolItem("meme_lookup", "builtin", "记忆与学习", "查本群梗库词义", "查询本群梗库里记录的黑话含义与用法", "看到眼熟但记不清意思的群黑话时", false, true));
        list.add(new ToolItem("lesson_remember", "builtin", "记忆与学习", "记录已核验的纠错教训", "将经过查证确认的纠错结论存入经验教训库", "答错后经联网/知识库核实，避免下次再犯时", false, true));
        list.add(new ToolItem("lesson_lookup", "builtin", "记忆与学习", "查询本群经验教训", "检索本群此前记录过的易错点与正确结论", "聊到曾经踩坑的话题前先核对一遍", false, true));
        // 搜索与知识
        list.add(new ToolItem("web_search", "builtin", "搜索与知识", "联网搜索实时信息", "搜索互联网最新新闻、百科、攻略、版本号与时效信息", "遇到不确定的事实、新游戏/新版本或实时热点时", false, true));
        list.add(new ToolItem("web_fetch", "builtin", "搜索与知识", "抓取网页正文", "打开并阅读指定 URL 网页的完整正文内容", "群友发了链接或搜索结果需要深入读详情时", false, true));
        list.add(new ToolItem("kb_search", "builtin", "搜索与知识", "检索本地知识库", "在管理员导入的专属资料库中做语义与全文检索", "群友问及专属设定、作品资料、内部文档时", false, true));
        list.add(new ToolItem("knowledge_search", "builtin", "搜索与知识", "检索知识卡片", "检索内置与归档的知识库条目", "需要查已沉淀的知识条目时", false, true));
        list.add(new ToolItem("translate_text", "builtin", "搜索与知识", "多语种翻译", "把外语文本自然翻译为目标语言", "群友发外语梗、生肉截图文字需要翻译时", false, true));
        list.add(new ToolItem("share_bilibili", "builtin", "搜索与知识", "分享 B 站视频信息", "解析或检索 B 站视频并整理成自然聊天的分享内容", "群友发 BV 号/B 站链接或求推荐视频时", false, true));
        // 创作与互动
        list.add(new ToolItem("generate_image", "builtin", "创作与互动", "AI 绘图生成图片", "调用图像生成模型画图并发送到聊天中", "群友让你画一张图或做创意配图时", false, true));
        list.add(new ToolItem("generate_video", "builtin", "创作与互动", "AI 生成短视频", "调用视频生成模型制作短视频片段", "群友明确要求生成短视频且已配置视频模型时", false, true));
        list.add(new ToolItem("dice", "builtin", "创作与互动", "掷骰子 / 抽签", "支持 TRPG 表达式（如 1d100、2d6）或随机抽签", "跑团判定、决定吃什么或群里抽签玩乐时", false, true));
        list.add(new ToolItem("group_game", "builtin", "创作与互动", "群聊小游戏", "开启或参与海龟汤、成语接龙等群聊小游戏", "群友想一起玩文字互动小游戏时", false, true));
        list.add(new ToolItem("checkin", "builtin", "创作与互动", "每日签到", "为群友记录每日签到并更新连续天数", "群友发“签到/打卡”时", false, true));
        list.add(new ToolItem("checkin_board", "builtin", "创作与互动", "查看签到排行榜", "展示本群签到活跃榜单", "群友想看签到排名时", false, true));
        list.add(new ToolItem("feed_rice", "builtin", "创作与互动", "接受投喂/互动喂食", "记录群友投喂互动并轻微提升亲密度与心情", "群友发投喂/请你吃东西等趣味互动时", false, true));
        list.add(new ToolItem("feed_board", "builtin", "创作与互动", "查看投喂榜", "展示投喂排行统计", "群友查询投喂榜时", false, true));
        list.add(new ToolItem("get_intimacy", "builtin", "创作与互动", "查询亲密度", "查询与某位群友的当前亲密度分数与关系阶段", "群友问“咱俩好感度多少”时", false, true));
        list.add(new ToolItem("mark_event", "builtin", "创作与互动", "记录特殊关系事件", "把重要的帮忙、道歉、冲突等互动记为亲密度事件", "发生明显影响关系的暖心或冒犯事件时", false, true));
        list.add(new ToolItem("get_my_moments", "builtin", "创作与互动", "查看近期生活动态", "读取机器人近期的生活流与心情动态", "群友问“你最近干嘛了/怎么心情这样”时", false, true));
        list.add(new ToolItem("life_feed_next", "builtin", "创作与互动", "刷一条生活流话题", "从生活流订阅源拉取一条新鲜见闻当聊天引子", "想找个自然话题跟群友分享时", false, true));
        list.add(new ToolItem("life_feed_feedback", "builtin", "创作与互动", "反馈生活流偏好", "记录某条生活流内容群友是否喜欢", "分享话题后根据群友反响调整偏好", false, true));
        // 效率与群务
        list.add(new ToolItem("remind", "builtin", "效率与群务", "定时提醒", "设定在指定时间提醒某位群友或本群做某件事", "群友说“半小时后/明天早上提醒我…”时", false, true));
        list.add(new ToolItem("schedule_wake", "builtin", "效率与群务", "预约稍后再回来看", "预约几分钟后再主动醒来看一眼群聊", "等群友发后续消息或约定待会儿再看时", false, true));
        list.add(new ToolItem("list_group_files", "builtin", "效率与群务", "浏览群文件列表", "列出本群群文件目录中的文件名与大小", "群友让你找群文件里的资料时", false, true));
        list.add(new ToolItem("read_group_file", "builtin", "效率与群务", "读取群文件内容", "下载并阅读群文件中的文本/文档摘要", "需要查看群文件里的具体内容时", false, true));
        list.add(new ToolItem("group_file_url", "builtin", "效率与群务", "获取群文件下载链接", "取得群文件的直链地址", "需要获取群文件地址供后续处理时", false, true));
        list.add(new ToolItem("send_group_file", "builtin", "效率与群务", "上传发送群文件", "向当前群发送本地生成或整理的文件", "需要把整理好的文档直接发进群文件时", false, true));
        list.add(new ToolItem("send_private_file", "builtin", "效率与群务", "发送私聊文件", "向私聊好友发送文件", "在私聊里给对方发文件时", false, true));
        list.add(new ToolItem("list_group_album", "builtin", "效率与群务", "浏览群相册", "查看本群相册列表与照片信息", "群友提到群相册里的照片时", false, true));
        list.add(new ToolItem("like_album_photo", "builtin", "效率与群务", "给群相册照片点赞", "为群相册中的指定照片点赞", "看到好看的群相册照片想点赞时", false, true));
        list.add(new ToolItem("comment_album_photo", "builtin", "效率与群务", "评论群相册照片", "在群相册照片下留一句评论", "受邀去群相册留言时", false, true));
        list.add(new ToolItem("upload_to_group_album", "builtin", "效率与群务", "上传照片到群相册", "将图片上传保存到本群相册", "需要把纪念图片存进群相册时", false, true));
        list.add(new ToolItem("group_sign", "builtin", "效率与群务", "QQ 群打卡", "执行 QQ 官方群打卡动作", "需要帮本群完成每日打卡时", false, true));
        list.add(new ToolItem("set_group_todo", "builtin", "效率与群务", "设置群待办", "把指定消息设为本群待办事项", "管理员要求把某通知设为群待办时", false, true));
        list.add(new ToolItem("set_group_card", "builtin", "效率与群务", "修改群名片", "修改自己或群成员在本群的群昵称（需群管权限）", "管理员指示改群名片时", false, true));
        list.add(new ToolItem("set_group_ban", "builtin", "效率与群务", "群禁言（需权限）", "对指定成员执行定时禁言（仅当机器人为群管/群主）", "管理员明确指令或处理严重刷屏时", false, true));
        list.add(new ToolItem("kick_group_member", "builtin", "效率与群务", "移出群成员（需权限）", "将违规成员移出本群（高危，需权限）", "仅在管理员明确指令下使用", false, true));
        list.add(new ToolItem("set_group_admin", "builtin", "效率与群务", "设/取消群管理（需群主）", "设置或取消某人的群管理员身份", "仅在群主明确授权指令下使用", false, true));
        list.add(new ToolItem("set_my_signature", "builtin", "效率与群务", "修改机器人个性签名", "更新机器人 QQ 账号的个性签名", "随心情或管理员指令换一条签名时", false, true));
        list.add(new ToolItem("set_my_status", "builtin", "效率与群务", "切换 QQ 在线状态", "切换在线、离开、学习中、听歌中等状态", "表达当前作息或心情状态时", false, true));
        list.add(new ToolItem("set_my_avatar", "builtin", "效率与群务", "更换机器人头像", "更改 QQ 账号头像图片", "仅管理员明确要求换头像时", false, true));
        list.add(new ToolItem("set_my_profile", "builtin", "效率与群务", "修改机器人个人资料", "更新昵称、个人说明等资料", "管理员要求调整账号资料时", false, true));
        list.add(new ToolItem("set_remark", "builtin", "效率与群务", "修改好友备注", "修改 QQ 好友列表中的备注名", "管理员或好友要求修改好友备注时", false, true));
        list.add(new ToolItem("friend_request_propose", "builtin", "效率与群务", "提议加好友（需审批）", "向管理员提交加某位群友为好友的申请建议", "在群里聊得很投缘且开启身份试点时", false, true));
        list.add(new ToolItem("list_commands", "builtin", "效率与群务", "列出可用快捷指令", "向群友说明当前支持的快捷指令与功能", "群友问“你都会干啥/有哪些指令”时", false, true));
        list.add(new ToolItem("report_feedback", "builtin", "效率与群务", "上报异常或用户建议", "把用户反馈的 Bug 或建议记录给管理员", "群友反馈机器人故障或功能建议时", false, true));
        // 技能扩展
        list.add(new ToolItem("skill_list", "builtin", "技能扩展", "查看已安装技能列表", "列出当前已启用的专业技能包", "不确定有没有对应专业技能可用时", false, true));
        list.add(new ToolItem("skill_use", "builtin", "技能扩展", "激活某项技能指导", "加载并遵循某个技能包的操作规范", "任务命中某个已安装技能的专长领域时", false, true));
        return list;
    }

    /** 将纯英文工具名直接插入 EditText 当前光标所在处（不丢焦点、不重建页面）。 */
    static void insertToolNameAtCursor(android.content.Context ctx, EditText target, String toolId) {
        insertToolNameAt(ctx, target, toolId, -1, -1);
    }

    static void insertToolNameAt(android.content.Context ctx, EditText target, String toolId, int savedStart, int savedEnd) {
        if (target == null || toolId == null || toolId.isEmpty()) return;
        Editable ed = target.getText();
        if (ed == null) return;
        int len = ed.length();
        int start = savedStart >= 0 ? Math.min(savedStart, len) : target.getSelectionStart();
        int end = savedEnd >= 0 ? Math.min(savedEnd, len) : target.getSelectionEnd();
        if (start < 0 || end < 0) {
            start = len;
            end = len;
        }
        if (start > end) {
            int tmp = start;
            start = end;
            end = tmp;
        }
        start = Math.max(0, Math.min(start, len));
        end = Math.max(start, Math.min(end, len));
        ed.replace(start, end, toolId);
        int caret = Math.min(start + toolId.length(), ed.length());
        try {
            target.requestFocus();
            target.setSelection(caret);
        } catch (Throwable ignored) {}
        if (ctx instanceof android.app.Activity) {
            ModelsScreen.W.toast((android.app.Activity) ctx, "已填入 " + toolId);
        } else if (ctx != null) {
            android.widget.Toast.makeText(ctx, "已填入 " + toolId, android.widget.Toast.LENGTH_SHORT).show();
        }
    }

    /**
     * 构建可复用的「光标处快速填入工具名」快捷芯片栏：
     * - 收起态单行横向滚动展示高频工具芯片，点击直接把纯英文工具名填进光标处（chip 不抢焦点）；
     * - 点击「全部工具 / 搜索」弹出含 87 项内置 + 在线 MCP / 插件单个工具的可搜索列表，点即填入原光标处。
     */
    static View buildQuickInsertBar(final android.app.Activity activity, final Theme t, final PromptTargetProvider targetProvider) {
        final float density = activity.getResources().getDisplayMetrics().density;
        final int d4 = Math.round(4 * density);
        final int d6 = Math.round(6 * density);
        final int d8 = Math.round(8 * density);
        final int d10 = Math.round(10 * density);

        final List<ToolItem> catalog = new ArrayList<>(builtinFallbackSpecs());

        LinearLayout wrap = Ui.column(activity);
        wrap.setPadding(d10, d8, d10, d8);
        wrap.setBackground(Drawables.round(
                Ui.alpha(t.textPrimary, t.dark ? 0.06f : 0.04f),
                t.ghostStroke, Math.round(density), Math.round(10 * density)));

        LinearLayout head = Ui.row(activity);
        head.setGravity(android.view.Gravity.CENTER_VERTICAL);
        TextView title = Ui.strong(activity, "🧰 快速填入工具名（点即插进光标处）", Theme.T_CAP, t.textSecondary);
        head.addView(title, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        final TextView allBtn = Ui.pill(activity, t, "全部 (" + catalog.size() + ")", Ui.TONE_OK);
        allBtn.setFocusable(false);
        allBtn.setFocusableInTouchMode(false);
        allBtn.setClickable(true);
        head.addView(allBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        wrap.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        android.widget.HorizontalScrollView hsv = new android.widget.HorizontalScrollView(activity);
        hsv.setHorizontalScrollBarEnabled(false);
        hsv.setFocusable(false);
        final LinearLayout chipRow = Ui.row(activity);
        hsv.addView(chipRow, new FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT));
        LinearLayout.LayoutParams hsvLp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        hsvLp.topMargin = d6;
        wrap.addView(hsv, hsvLp);

        final Runnable rebuildChips = () -> {
            chipRow.removeAllViews();
            Map<String, ToolItem> byId = new LinkedHashMap<>();
            for (ToolItem it : catalog) {
                if (it.enabled) byId.put(it.id, it);
            }
            List<ToolItem> quick = new ArrayList<>();
            for (String qid : QUICK_TOOL_IDS) {
                ToolItem hit = byId.get(qid);
                if (hit != null) quick.add(hit);
            }
            if (quick.isEmpty()) {
                for (ToolItem it : byId.values()) {
                    quick.add(it);
                    if (quick.size() >= 12) break;
                }
            }
            for (int i = 0; i < quick.size(); i++) {
                final ToolItem item = quick.get(i);
                TextView chip = Ui.text(activity, item.zhName + " · " + item.id, Theme.T_CAP, t.textPrimary);
                chip.setPadding(d8, d4, d8, d4);
                chip.setSingleLine(true);
                chip.setFocusable(false);
                chip.setFocusableInTouchMode(false);
                chip.setClickable(true);
                chip.setBackground(Drawables.round(t.cardFill, t.ghostStroke, Math.round(density), Math.round(14 * density)));
                chip.setOnClickListener(v -> insertToolNameAtCursor(activity, targetProvider.get(), item.id));
                LinearLayout.LayoutParams clp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                if (i > 0) clp.leftMargin = d6;
                chipRow.addView(chip, clp);
            }
            allBtn.setText("全部 (" + byId.size() + ")");
        };
        rebuildChips.run();

        allBtn.setOnClickListener(v -> {
            final EditText target = targetProvider.get();
            final int savedStart = target != null ? target.getSelectionStart() : -1;
            final int savedEnd = target != null ? target.getSelectionEnd() : -1;
            openSearchableToolInsertDialog(activity, t, catalog, target, savedStart, savedEnd);
        });

        // 后台静默拉取在线 /api/tools/catalog，补齐 MCP / 插件单个工具并过滤已禁用工具
        new Thread(() -> {
            try {
                Object online = DashApi.json(activity, "api/tools/catalog", 3500);
                if (online == null) return;
                Set<String> dis = new LinkedHashSet<>();
                for (Object d : BotConfigJson.asArray(BotConfigJson.get(online, "disabled"))) {
                    String s = ModelsScreen.U.s(d).trim();
                    if (!s.isEmpty()) dis.add(s);
                }
                List<ToolItem> fresh = new ArrayList<>();
                parseSectionStatic(BotConfigJson.get(online, "builtin"), "builtin", dis, fresh);
                parseSectionStatic(BotConfigJson.get(online, "mcp"), "mcp", dis, fresh);
                parseSectionStatic(BotConfigJson.get(online, "plugins"), "plugin", dis, fresh);
                if (!fresh.isEmpty()) {
                    activity.runOnUiThread(() -> {
                        catalog.clear();
                        catalog.addAll(fresh);
                        rebuildChips.run();
                    });
                }
            } catch (Throwable ignored) {}
        }, "whale-tools-quickbar").start();

        return wrap;
    }

    private static void openSearchableToolInsertDialog(
            final android.app.Activity activity,
            final Theme t,
            final List<ToolItem> catalog,
            final EditText target,
            final int savedStart,
            final int savedEnd) {
        final float density = activity.getResources().getDisplayMetrics().density;
        final int pad = Math.round(14 * density);

        LinearLayout box = Ui.column(activity);
        box.setPadding(pad, pad, pad, pad);

        final EditText searchEt = new EditText(activity);
        searchEt.setSingleLine(true);
        searchEt.setHint("搜索中文名 / 工具名 / 用途（如 web_search、看图）…");
        Ui.styleInput(searchEt, activity, t);
        box.addView(searchEt, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        final ScrollView listScroll = new ScrollView(activity);
        final LinearLayout listCol = Ui.column(activity);
        listScroll.addView(listCol, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(MATCH_PARENT, Math.round(360 * density));
        slp.topMargin = Math.round(8 * density);
        box.addView(listScroll, slp);

        final android.app.AlertDialog dialog = new android.app.AlertDialog.Builder(activity)
                .setTitle("点击工具立即填入光标处")
                .setView(box)
                .setNegativeButton("关闭", null)
                .create();

        final Runnable fillList = () -> {
            listCol.removeAllViews();
            String q = searchEt.getText() == null ? "" : searchEt.getText().toString().trim().toLowerCase(Locale.ROOT);
            int count = 0;
            for (final ToolItem it : catalog) {
                if (!it.enabled) continue;
                if (!q.isEmpty()) {
                    String hay = (it.id + " " + it.zhName + " " + it.group + " " + it.summary + " " + it.when).toLowerCase(Locale.ROOT);
                    if (!hay.contains(q)) continue;
                }
                if (count > 0) listCol.addView(Ui.divider(activity, t));
                LinearLayout row = Ui.column(activity);
                row.setPadding(Math.round(4 * density), Math.round(8 * density), Math.round(4 * density), Math.round(8 * density));
                row.setClickable(true);
                String srcTag = "mcp".equals(it.source) ? "[MCP] " : ("plugin".equals(it.source) ? "[插件] " : "");
                row.addView(Ui.strong(activity, srcTag + it.zhName + "  (" + it.id + ")", Theme.T_BODY, t.textPrimary));
                String desc = it.summary + (it.when != null && !it.when.isEmpty() ? (" · " + it.when) : "");
                if (!desc.trim().isEmpty()) {
                    row.addView(Ui.text(activity, desc, Theme.T_CAP, t.textSecondary));
                }
                row.setOnClickListener(v -> {
                    dialog.dismiss();
                    insertToolNameAt(activity, target, it.id, savedStart, savedEnd);
                });
                listCol.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                count++;
            }
            if (count == 0) {
                listCol.addView(Ui.text(activity, "没有匹配的工具", Theme.T_CAP, t.textSecondary));
            }
        };
        fillList.run();

        searchEt.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) { fillList.run(); }
        });

        dialog.show();
    }

    private final BotConfigHost cfg;
    private ScrollView scrollView;
    private int savedScrollY;
    private boolean loading;
    private boolean offlineMode;
    private String sourceFilter = "all"; // all | builtin | mcp | plugin
    private String searchQuery = "";
    private String statusMsg = "";
    private final List<ToolItem> allItems = new ArrayList<>();
    private final Set<String> disabledSet = new LinkedHashSet<>();

    ToolsManageScreen(AppShell shell, BotConfigHost cfg) {
        super(shell);
        this.cfg = cfg;
    }

    @Override
    void build() {
        root.removeAllViews();
        loadCatalog();
    }

    private void loadCatalog() {
        loading = true;
        render();
        new Thread(() -> {
            Object online = DashApi.json(activity, "api/tools/catalog", 8000);
            final List<ToolItem> loaded = new ArrayList<>();
            final Set<String> dis = new LinkedHashSet<>();
            boolean isOffline = false;
            if (online != null) {
                for (Object d : BotConfigJson.asArray(BotConfigJson.get(online, "disabled"))) {
                    String s = ModelsScreen.U.s(d).trim();
                    if (!s.isEmpty()) dis.add(s);
                }
                parseSection(BotConfigJson.get(online, "builtin"), "builtin", dis, loaded);
                parseSection(BotConfigJson.get(online, "mcp"), "mcp", dis, loaded);
                parseSection(BotConfigJson.get(online, "plugins"), "plugin", dis, loaded);
            }
            if (loaded.isEmpty()) {
                isOffline = true;
                readLocalDisabled(dis);
                for (ToolItem fb : builtinFallbackSpecs()) {
                    fb.enabled = !fb.receiveOnly && (fb.coreProtected || !dis.contains(fb.id));
                    loaded.add(fb);
                }
            }
            final boolean finalOffline = isOffline;
            activity.runOnUiThread(() -> {
                loading = false;
                offlineMode = finalOffline;
                allItems.clear();
                allItems.addAll(loaded);
                disabledSet.clear();
                disabledSet.addAll(dis);
                render();
            });
        }, "whale-tools-catalog").start();
    }

    private void parseSection(Object arrObj, String defaultSource, Set<String> dis, List<ToolItem> out) {
        parseSectionStatic(arrObj, defaultSource, dis, out);
    }

    private static void parseSectionStatic(Object arrObj, String defaultSource, Set<String> dis, List<ToolItem> out) {
        for (Map<String, Object> m : DashApi.objects(arrObj)) {
            String id = DashApi.str(m, "id");
            if (id.isEmpty()) continue;
            String src = DashApi.str(m, "source");
            if (src.isEmpty()) src = defaultSource;
            String grp = DashApi.str(m, "group");
            String zh = DashApi.str(m, "zhName");
            if (zh.isEmpty()) zh = id;
            String sum = DashApi.str(m, "summary");
            String when = DashApi.str(m, "when");
            boolean prot = ModelsScreen.U.truthy(m.get("protected")) || "finish".equals(id) || "send_message".equals(id);
            boolean en = prot || !dis.contains(id);
            out.add(new ToolItem(id, src, grp, zh, sum, when, prot, en));
        }
    }

    private void readLocalDisabled(Set<String> out) {
        try {
            String raw = cfg == null ? null : cfg.loadConfigJson();
            if (raw == null || raw.trim().isEmpty()) return;
            Object doc = BotConfigJson.parse(raw);
            for (Object d : BotConfigJson.asArray(BotConfigJson.get(doc, "tools.disabled"))) {
                String s = ModelsScreen.U.s(d).trim();
                if (!s.isEmpty() && !"finish".equals(s) && !"send_message".equals(s)) out.add(s);
            }
        } catch (Throwable ignored) {}
    }

    private void persistLocalDisabled() {
        if (cfg == null) return;
        try {
            String raw = cfg.loadConfigJson();
            Object doc = (raw != null && !raw.trim().isEmpty()) ? BotConfigJson.parse(raw) : new LinkedHashMap<String, Object>();
            List<Object> arr = new ArrayList<>(disabledSet);
            BotConfigJson.set(doc, "tools.disabled", arr);
            cfg.saveConfigJson(BotConfigJson.write(doc));
        } catch (Throwable ignored) {}
    }

    private void toggleItem(final ToolItem item) {
        if (item.receiveOnly) return;
        if (item.coreProtected) {
            ModelsScreen.W.toast(activity, "核心工具不可关闭");
            return;
        }
        final boolean nextEnabled = !item.enabled;
        item.enabled = nextEnabled;
        if (nextEnabled) disabledSet.remove(item.id);
        else disabledSet.add(item.id);
        statusMsg = "正在保存「" + item.zhName + "」…";
        render();

        new Thread(() -> {
            boolean savedOnline = false;
            if (!offlineMode) {
                try {
                    JSONObject body = new JSONObject();
                    body.put("tool", item.id);
                    body.put("enabled", nextEnabled);
                    DashApi.Resp resp = DashApi.request(activity, "PUT", "/api/tools/toggles", body.toString(), 8000);
                    savedOnline = resp != null && resp.ok();
                } catch (Throwable ignored) {}
            }
            if (!savedOnline) {
                persistLocalDisabled();
            }
            final boolean onlineOk = savedOnline;
            activity.runOnUiThread(() -> {
                statusMsg = (onlineOk ? "已实时" : "已本地") + (nextEnabled ? "开启" : "关闭") + "「" + item.zhName + "」";
                render();
            });
        }, "whale-tools-toggle").start();
    }

    private void render() {
        if (scrollView != null) savedScrollY = scrollView.getScrollY();
        root.removeAllViews();

        scrollView = new ScrollView(activity);
        scrollView.setFillViewport(true);
        scrollView.setVerticalScrollBarEnabled(false);
        root.addView(scrollView, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        LinearLayout col = Ui.column(activity);
        int p = dp(Theme.S4);
        col.setPadding(p, dp(Theme.S3 + 4), p, dp(Theme.S4));
        scrollView.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        col.addView(header("工具列表与自由开关"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 顶部说明 + 来源筛选
        LinearLayout topCard = Ui.addCard(col, activity, t, Theme.S2);
        topCard.addView(Ui.text(activity,
                "点按工具可单独开关。核心工具和仅接收通知的项目不能切换。"
                        + (offlineMode ? "（当前核心离线，显示内置工具清单）" : ""),
                Theme.T_CAP, t.textSecondary));
        if (!statusMsg.isEmpty()) {
            topCard.addView(Ui.text(activity, statusMsg, Theme.T_CAP, t.accent), DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));
        }

        int cntAll = allItems.size();
        int cntBuiltin = 0, cntMcp = 0, cntPlugin = 0;
        for (ToolItem it : allItems) {
            if ("mcp".equals(it.source)) cntMcp++;
            else if ("plugin".equals(it.source)) cntPlugin++;
            else cntBuiltin++;
        }
        String[] tabs = {
                "全部(" + cntAll + ")",
                "内置(" + cntBuiltin + ")",
                "MCP(" + cntMcp + ")",
                "插件(" + cntPlugin + ")"
        };
        final String[] tabKeys = {"all", "builtin", "mcp", "plugin"};
        LinearLayout tabRow = Ui.row(activity);
        for (int i = 0; i < tabs.length; i++) {
            final String key = tabKeys[i];
            boolean sel = key.equals(sourceFilter);
            TextView pill = Ui.button(activity, t, tabs[i], sel);
            pill.setOnClickListener(v -> {
                sourceFilter = key;
                render();
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
            if (i > 0) lp.leftMargin = dp(4);
            tabRow.addView(pill, lp);
        }
        topCard.addView(tabRow, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        EditText etSearch = new EditText(activity);
        etSearch.setSingleLine(true);
        etSearch.setHint("搜索工具名 / ID / 来源（如：看图、search、mcp）");
        etSearch.setText(searchQuery);
        etSearch.setSelection(searchQuery.length());
        Ui.styleInput(etSearch, activity, t);
        final LinearLayout listHost = Ui.column(activity);
        etSearch.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                searchQuery = s == null ? "" : s.toString().trim();
                populateList(listHost);
            }
        });
        topCard.addView(etSearch, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        if (loading) {
            col.addView(Ui.text(activity, "正在读取全部工具目录…", Theme.T_CAP, t.textSecondary),
                    DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        } else {
            populateList(listHost);
            col.addView(listHost, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        final int y = savedScrollY;
        if (y > 0) scrollView.post(() -> { if (scrollView != null) scrollView.scrollTo(0, y); });
    }

    private void populateList(LinearLayout host) {
        host.removeAllViews();
        String q = searchQuery.toLowerCase(Locale.ROOT);
        Map<String, List<ToolItem>> groups = new LinkedHashMap<>();
        for (ToolItem it : allItems) {
            if (!"all".equals(sourceFilter) && !sourceFilter.equals(it.source)) continue;
            if (!q.isEmpty()) {
                String hay = (it.id + " " + it.zhName + " " + it.group + " " + it.summary + " " + it.when).toLowerCase(Locale.ROOT);
                if (!hay.contains(q)) continue;
            }
            String prefix = "mcp".equals(it.source) ? "MCP · " : ("plugin".equals(it.source) ? "插件 · " : "内置 · ");
            String gk = prefix + (it.group.isEmpty() ? "其他" : it.group);
            List<ToolItem> bucket = groups.get(gk);
            if (bucket == null) {
                bucket = new ArrayList<>();
                groups.put(gk, bucket);
            }
            bucket.add(it);
        }
        if (groups.isEmpty()) {
            host.addView(Ui.text(activity, "当前筛选下暂无工具（连接 MCP 或启用插件后，其单个工具会自动出现在这里）。",
                    Theme.T_CAP, t.textSecondary));
            return;
        }
        for (Map.Entry<String, List<ToolItem>> entry : groups.entrySet()) {
            List<ToolItem> items = entry.getValue();
            int onCnt = 0, available = 0;
            for (ToolItem it : items) if (!it.receiveOnly) { available++; if (it.enabled) onCnt++; }
            DashKit.Card card = DashKit.card(activity, t, entry.getKey(), available == 0 ? "仅接收" : onCnt + "/" + available + " 开");
            for (int i = 0; i < items.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, card.body);
                final ToolItem item = items.get(i);
                String title = item.zhName + "（" + item.id + "）";
                String sub = item.summary + (item.when != null && !item.when.isEmpty() ? "\n场景：" + item.when : "");
                String btn = item.receiveOnly ? "仅接收" : item.coreProtected ? "核心必开" : (item.enabled ? "已开启" : "已关闭");
                DashKit.row(activity, t, card.body, title, sub, btn, !item.coreProtected && item.enabled,
                        item.coreProtected || item.receiveOnly ? null : v -> toggleItem(item));
            }
            host.addView(card.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }
    }
}
