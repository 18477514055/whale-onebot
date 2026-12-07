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
        boolean enabled;

        ToolItem(String id, String source, String group, String zhName, String summary, String when, boolean coreProtected, boolean enabled) {
            this.id = id;
            this.source = source;
            this.group = group;
            this.zhName = zhName;
            this.summary = summary;
            this.when = when;
            this.coreProtected = coreProtected;
            this.enabled = enabled;
        }
    }

    /** 离线兜底内置工具目录（同步供「新建/编辑人设 → 一键填充内置工具说明」复用）。 */
    static List<ToolItem> builtinFallbackSpecs() {
        List<ToolItem> list = new ArrayList<>();
        list.add(new ToolItem("send_message", "builtin", "聊天表达", "发送文字消息", "向当前群聊或私聊发送一条或多条分气泡文字消息", "正式开口回复时调用，传数组即可自然分条", true, true));
        list.add(new ToolItem("finish", "builtin", "聊天表达", "结束本轮思考", "宣布本轮处理结束（决定安静潜水时也调用）", "回复完毕或决定不插话时收尾", true, true));
        list.add(new ToolItem("send_sticker", "builtin", "聊天表达", "发表情包", "从收藏库中挑选并单独发送一张表情包图片", "斗图、被逗笑、无语或活跃气氛时", false, true));
        list.add(new ToolItem("send_face", "builtin", "聊天表达", "发 QQ 系统表情", "发送 QQ 内置小黄脸系统表情", "想轻度附和或表达情绪时", false, true));
        list.add(new ToolItem("react_to_message", "builtin", "聊天表达", "给消息贴表情回应", "给群友某条消息点一个 Emoji / QQ 表情回应", "不想刷屏但想表示看到了或觉得好笑时", false, true));
        list.add(new ToolItem("send_poke", "builtin", "聊天表达", "拍一拍群友", "戳一戳 / 拍一拍指定群友或好友", "被拍后回拍、或偶尔轻戳熟人打招呼时", false, true));
        list.add(new ToolItem("send_voice", "builtin", "聊天表达", "发语音消息（TTS）", "把文字合成为语音条发送出去", "群友点名想听语音或特定播报场景时", false, true));
        list.add(new ToolItem("list_stickers", "builtin", "表情包", "查看表情包库存", "列出已收藏的表情包及其备注、标签和使用次数", "发表情包前挑一张最贴合语境的图", false, true));
        list.add(new ToolItem("collect_sticker", "builtin", "表情包", "收藏群友的表情包", "把群聊中好玩的图片/表情收藏进自己的库", "遇到搞笑新表情想留着以后接梗时", false, true));
        list.add(new ToolItem("get_message_images", "builtin", "多模态与阅读", "查看消息里的图片/视频帧", "读取聊天消息中的图片或视频抽帧进行视觉理解", "群友发了图、截图、表情包或短视频时必用", false, true));
        list.add(new ToolItem("read_image_text", "builtin", "多模态与阅读", "识别图片文字（OCR）", "提取图片里的清晰文字内容", "群友发了长文字截图或报错截图时", false, true));
        list.add(new ToolItem("get_message_audio", "builtin", "多模态与阅读", "听取语音消息（转文字）", "把群友发来的语音消息转写为文字", "群友发了语音条需要听懂内容时", false, true));
        list.add(new ToolItem("read_forward", "builtin", "多模态与阅读", "展开合并转发聊天记录", "读取 QQ 合并转发卡片里的完整对话内容", "群友丢来合并转发记录让你看时", false, true));
        list.add(new ToolItem("get_recent_messages", "builtin", "多模态与阅读", "翻看更早的聊天记录", "拉取本群或私聊更早一段时间的历史消息", "刚加入话题或没看懂上下文时", false, true));
        list.add(new ToolItem("get_active_members", "builtin", "多模态与阅读", "查看近期活跃群友", "列出本群最近发言的群友列表", "需要知道刚才谁在聊天时", false, true));
        list.add(new ToolItem("memory_append", "builtin", "记忆与学习", "记录人物印象", "记住关于某位群友的偏好、习惯、重要近况或事件", "对方透露了长期偏好或重要近况时", false, true));
        list.add(new ToolItem("memory_query", "builtin", "记忆与学习", "检索人物与长期记忆", "按关键词或人物检索历史印象与记忆卡片", "想回忆某人的喜好、旧梗或约定时", false, true));
        list.add(new ToolItem("memory_remove", "builtin", "记忆与学习", "删除过时/错误印象", "清理本会话中已过时或记错的人物印象", "发现旧印象不对或对方更正时", false, true));
        list.add(new ToolItem("person_memory_lookup", "builtin", "记忆与学习", "深度查阅人物档案", "查看某位群友的 6 维画像、近况与跨群记忆", "想更全面了解老熟人时", false, true));
        list.add(new ToolItem("set_member_note", "builtin", "记忆与学习", "设置群友专属称呼", "给某位群友记录专属外号或称呼备注", "群友要求你用固定外号称呼他时", false, true));
        list.add(new ToolItem("meme_remember", "builtin", "记忆与学习", "记住本群新梗/黑话", "把群友解释过的新梗、黑话存进本群梗库", "群友科普了本群专有梗时", false, true));
        list.add(new ToolItem("meme_lookup", "builtin", "记忆与学习", "查本群梗库词义", "查询本群梗库里记录的黑话含义与用法", "看到眼熟但记不清意思的黑话时", false, true));
        list.add(new ToolItem("lesson_remember", "builtin", "记忆与学习", "记录已核验纠错教训", "将经过查证确认的纠错结论存入经验教训库", "答错后经查证确认，避免下次再犯时", false, true));
        list.add(new ToolItem("web_search", "builtin", "搜索与知识", "联网搜索实时信息", "搜索互联网最新新闻、百科、攻略与时效信息", "遇到不确定事实、新版本或实时热点时", false, true));
        list.add(new ToolItem("web_fetch", "builtin", "搜索与知识", "抓取网页正文", "打开并阅读指定 URL 网页的完整正文内容", "群友发了链接或搜索结果需要读详情时", false, true));
        list.add(new ToolItem("kb_search", "builtin", "搜索与知识", "检索本地知识库", "在管理员导入的专属资料库中做语义与全文检索", "群友问及专属设定、作品资料、内部文档时", false, true));
        list.add(new ToolItem("generate_image", "builtin", "创作与互动", "AI 绘图生成图片", "调用图像生成模型画图并发送到聊天中", "群友让你画一张图或做创意配图时", false, true));
        list.add(new ToolItem("dice", "builtin", "创作与互动", "掷骰子 / 抽签", "支持 TRPG 表达式（如 1d100）或随机抽签", "跑团判定或抽签决定吃什么时", false, true));
        list.add(new ToolItem("remind", "builtin", "效率与群务", "定时提醒", "设定在指定时间提醒某位群友或本群做某件事", "群友说“半小时后/明天提醒我…”时", false, true));
        return list;
    }

    /** 把勾选的内置工具生成防重复的中文指引片段，供 PersonaEditScreen 一键填充。 */
    static String buildPromptSnippet(List<ToolItem> selected) {
        if (selected == null || selected.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        sb.append(TOOL_GUIDE_START).append("\n");
        sb.append("## 可用内置工具与调用约定\n");
        sb.append("以下是本角色优先善用的真实工具名，请按语境自然调用，严禁编造不存在的工具名：\n");
        for (ToolItem it : selected) {
            sb.append("- `").append(it.id).append("`（").append(it.zhName).append("）：").append(it.summary);
            if (it.when != null && !it.when.isEmpty()) {
                sb.append("（适用场景：").append(it.when).append("）");
            }
            sb.append("\n");
        }
        sb.append(TOOL_GUIDE_END);
        return sb.toString();
    }

    static String mergeSnippetIntoText(String baseText, String snippet) {
        String base = baseText == null ? "" : baseText.trim();
        String block = snippet == null ? "" : snippet.trim();
        int s = base.indexOf(TOOL_GUIDE_START);
        int e = base.indexOf(TOOL_GUIDE_END);
        if (s >= 0 && e > s) {
            String before = base.substring(0, s).trim();
            String after = base.substring(e + TOOL_GUIDE_END.length()).trim();
            StringBuilder out = new StringBuilder();
            if (!before.isEmpty()) out.append(before);
            if (!block.isEmpty()) {
                if (out.length() > 0) out.append("\n\n");
                out.append(block);
            }
            if (!after.isEmpty()) {
                if (out.length() > 0) out.append("\n\n");
                out.append(after);
            }
            return out.toString();
        }
        if (block.isEmpty()) return base;
        return base.isEmpty() ? block : (base + "\n\n" + block);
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
                    fb.enabled = fb.coreProtected || !dis.contains(fb.id);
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
                "独立于 MCP / 插件服务器配置，在此可逐个自由开关任意内置工具、MCP 单个工具或插件单个工具。"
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
            int onCnt = 0;
            for (ToolItem it : items) if (it.enabled) onCnt++;
            DashKit.Card card = DashKit.card(activity, t, entry.getKey(), onCnt + "/" + items.size() + " 开");
            for (int i = 0; i < items.size(); i++) {
                if (i > 0) DashKit.divider(activity, t, card.body);
                final ToolItem item = items.get(i);
                String title = item.zhName + "（" + item.id + "）";
                String sub = item.summary + (item.when != null && !item.when.isEmpty() ? "\n场景：" + item.when : "");
                String btn = item.coreProtected ? "核心必开" : (item.enabled ? "已开启" : "已关闭");
                DashKit.row(activity, t, card.body, title, sub, btn, !item.coreProtected && item.enabled,
                        item.coreProtected ? null : v -> toggleItem(item));
            }
            host.addView(card.view, DashKit.mt(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }
    }
}
