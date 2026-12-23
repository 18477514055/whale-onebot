package com.whaleonebot.ui;

import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 机器人工作台。聊天是独立栈页，返回时恢复工作台位置。
 *
 * <p>同时保留对外部 OneBot 账号绑定编辑器（{@code editorId != null}）的兼容入口。
 */
final class BotDetailScreen extends Screen {
    private static final int TAB_OVERVIEW = 0;
    private static final int TAB_CHAT = 1;
    private static final int TAB_SETTINGS = 2;
    private static final int TAB_PLATFORMS = 3;
    private static final int TAB_DASHBOARD = 4;
    private static final String[] LABELS = {"概览", "聊天", "设置", "平台", "看板"};
    private static final int[] ICONS = {IconView.CPU, IconView.CHAT, IconView.TUNE, IconView.GLOBE, IconView.TV};

    // 只把位置留在各自的栈项里。平台、账号、配置仍在返回时重新读取。
    static final class Navigation {
        int tab;
        int dashboard;
        int scrollY;

        Navigation(boolean platforms) { tab = platforms ? TAB_PLATFORMS : TAB_OVERVIEW; }
    }

    private final BotRegistry.Bot bot;
    private final String editorId;

    private final Navigation nav;
    private boolean renaming = false;
    private boolean displayedCoreUp;
    private boolean displayedGatewayUp;
    private org.json.JSONObject coreOverviewCache = null;
    private boolean coreOverviewLoading = false;
    private boolean coreOverviewFailed = false;

    BotDetailScreen(AppShell shell, BotRegistry.Bot bot) { this(shell, bot, null); }
    BotDetailScreen(AppShell shell, BotRegistry.Bot bot, String editorId) {
        this(shell, bot, editorId, new Navigation(false));
    }
    BotDetailScreen(AppShell shell, BotRegistry.Bot bot, String editorId, Navigation nav) {
        super(shell);
        this.bot = bot;
        this.editorId = editorId;
        this.nav = nav;
    }

    @Override
    void build() {
        root.removeAllViews();
        if (editorId != null && bot != null) {
            BotRegistry.Binding match = null;
            for (BotRegistry.Binding b : bot.bindings) if (b.id.equals(editorId)) match = b;
            if (editorId.isEmpty() || match != null) {
                new BindingEditor(this, bot, match).show();
                return;
            }
            root.addView(header("账号已移除"));
            return;
        }

        LinearLayout page = Ui.column(activity);
        root.addView(page, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        page.addView(scroll, new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f));
        LinearLayout col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        if (bot == null || BotRegistry.get(bot.id) == null) {
            col.addView(header("找不到机器人"));
            return;
        }
        col.addView(header(bot.name));
        if (!RuntimeSurfaces.builtin(bot)) {
            buildIdentityCard(col);
            buildExternalLinks(col);
            return;
        }
        if (nav.tab == TAB_OVERVIEW) {
            buildOverviewTab(col);
        } else if (nav.tab == TAB_SETTINGS) {
            buildSettingsTab(col);
        } else if (nav.tab == TAB_PLATFORMS) {
            buildPlatformsTab(col);
        } else {
            buildDashboardTab(col);
        }
        page.addView(bottomNavigation(), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        scroll.setOnScrollChangeListener((v, x, y, oldX, oldY) -> {
            if (shell.isCurrent(this) && page.getParent() == root) nav.scrollY = y;
        });
        int position = nav.scrollY;
        if (position > 0) scroll.post(() -> scroll.scrollTo(0, position));
    }

    private LinearLayout bottomNavigation() {
        LinearLayout bar = Ui.row(activity);
        bar.setBackgroundColor(t.g0);
        bar.setPadding(dp(Theme.S1), dp(Theme.S1), dp(Theme.S1), dp(Theme.S1));
        for (int i = 0; i < LABELS.length; i++) {
            final int index = i;
            boolean selected = index == nav.tab;
            LinearLayout item = Ui.column(activity);
            item.setGravity(Gravity.CENTER);
            item.setMinimumHeight(dp(Theme.TOUCH));
            item.setPadding(0, dp(Theme.S1 / 2), 0, dp(Theme.S1 / 2));
            item.setSelected(selected);
            item.setFocusable(true);
            item.setContentDescription(LABELS[i]);
            int ink = selected ? t.onAccent : t.textSecondary;
            int fill = selected ? t.accent : t.g0;
            android.graphics.drawable.StateListDrawable states = new android.graphics.drawable.StateListDrawable();
            states.addState(new int[]{android.R.attr.state_pressed},
                    Drawables.round(Ui.pressedOf(t, fill), 0, 0, dp(Theme.R_BTN)));
            states.addState(new int[]{android.R.attr.state_focused},
                    Drawables.round(fill, ink, dp(2), dp(Theme.R_BTN)));
            states.addState(new int[0], Drawables.round(fill, 0, 0, dp(Theme.R_BTN)));
            item.setBackground(states);
            item.addView(new IconView(activity, ICONS[index], ink), Ui.llp(dp(Theme.S4), dp(Theme.S4)));
            // A vertical LinearLayout gives an unqualified TextView MATCH_PARENT width.
            // Center its text as well as the view, including the selected (bold) state.
            TextView label = selected ? Ui.strong(activity, LABELS[i], Theme.T_CAP, ink)
                    : Ui.text(activity, LABELS[i], Theme.T_CAP, ink);
            label.setGravity(Gravity.CENTER);
            label.setTextAlignment(View.TEXT_ALIGNMENT_CENTER);
            label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            LinearLayout.LayoutParams caption = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            caption.topMargin = dp(Theme.S1 / 2);
            item.addView(label, caption);
            Ui.press(item, 0.97f);
            item.setOnClickListener(v -> selectTab(index));
            bar.addView(item, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        }
        return bar;
    }

    private void selectTab(int index) {
        if (index == TAB_CHAT) {
            shell.pushRobotChat(bot.id);
            return;
        }
        if (index == nav.tab) return;
        nav.tab = index;
        nav.scrollY = 0;
        renaming = false;
        build();
    }

    private void buildOverviewTab(LinearLayout col) {
        buildIdentityCard(col);
        buildCoreControlCard(col);
        col.addView(sectionLabel("快捷入口"));
        LinearLayout quick = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(quick, IconView.CHAT, "和机器人聊天", "使用本体，不向平台账号发消息", null,
                v -> selectTab(TAB_CHAT));
        quick.addView(Ui.divider(activity, t));
        addUnifiedRow(quick, IconView.TUNE, "全部设置", "查找配置、调整行为预设", null,
                v -> shell.pushBotConfig(bot.id));
        quick.addView(Ui.divider(activity, t));
        addUnifiedRow(quick, IconView.GLOBE, "平台账号", "登录、管理账号和互动设置", null,
                v -> selectTab(TAB_PLATFORMS));
    }

    private void buildExternalLinks(LinearLayout col) {
        LinearLayout customCard = Ui.addCard(col, activity, t, Theme.S3);
        customCard.addView(Ui.strong(activity, "自定义外部运行端", Theme.T_BODY, t.textPrimary));
        customCard.addView(Ui.text(activity, "通过作者提供的网页管理运行端。",
                Theme.T_CAP, t.textSecondary), topMargin(Theme.S1));
        cardButton(customCard, "管理外部网页入口", true, v -> new RuntimeUiEditor(this, bot).show());
    }

    private void buildIdentityCard(LinearLayout col) {
        LinearLayout idCard = Ui.addCard(col, activity, t, Theme.S2);
        CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
        LinearLayout head = Ui.row(activity);
        head.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout left = Ui.column(activity);
        String meta = core != null ? Ui.coreMetaLine(core)
                : (BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind) ? "内置运行端" : "自定义运行端");
        left.addView(Ui.strong(activity, meta, Theme.T_BODY, t.textPrimary));
        head.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView renameBtn = Ui.pill(activity, t, renaming ? "取消" : "改名", Ui.TONE_NEUTRAL);
        renameBtn.setMinimumHeight(dp(Theme.TOUCH));
        renameBtn.setMinimumWidth(dp(Theme.TOUCH));
        renameBtn.setFocusable(true);
        Ui.press(renameBtn, 0.97f);
        renameBtn.setOnClickListener(v -> {
            renaming = !renaming;
            build();
        });
        head.addView(renameBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        idCard.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (renaming) {
            LinearLayout editRow = Ui.row(activity);
            EditText name = new EditText(activity);
            name.setSingleLine(true);
            name.setText(bot.name);
            Ui.styleInput(name, activity, t);
            editRow.addView(name, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            TextView saveBtn = Ui.button(activity, t, "保存", true);
            saveBtn.setOnClickListener(v -> {
                String problem = BotRegistry.rename(bot.id, name.getText().toString());
                if (problem != null) { name.setError(problem); return; }
                renaming = false;
                build();
            });
            LinearLayout.LayoutParams slp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            slp.leftMargin = dp(Theme.S1);
            editRow.addView(saveBtn, slp);
            idCard.addView(editRow, topMargin(Theme.S2));
        }
    }

    private void buildSettingsTab(LinearLayout col) {
        String activePreset = null;
        try {
            if (activity instanceof BotConfigHost) {
                String raw = ((BotConfigHost) activity).loadConfigJson();
                if (raw != null && !raw.trim().isEmpty()) {
                    activePreset = BehaviorPresets.activePresetName(BotConfigJson.parse(raw));
                }
            }
        } catch (Throwable ignored) {}

        LinearLayout all = Ui.addCard(col, activity, t, Theme.S2);
        addUnifiedRow(all, IconView.TUNE, "全部设置",
                activePreset == null ? "搜索配置项，管理行为场景预设" : "行为场景预设：" + activePreset,
                null, v -> shell.pushBotConfig(bot.id));

        col.addView(sectionLabel(RemoteBridge.isRemote() ? "扩展管理（选用请到本机）" : "扩展选用"));
        LinearLayout extensions = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(extensions, IconView.BOX, "插件", "从扩展库选用，QQ 专属插件只在 QQ 账号下生效",
                null, v -> shell.pushPlugins());
        extensions.addView(Ui.divider(activity, t));
        addUnifiedRow(extensions, IconView.GLOBE, "MCP", "选用服务模板，为本机器人设置凭据与开关",
                null, v -> shell.pushNativeManage("mcp"));
        extensions.addView(Ui.divider(activity, t));
        addUnifiedRow(extensions, IconView.CPU, "技能中心", "选择本体技能，设置工具授权与会话范围",
                null, v -> shell.pushNativeManage("skills"));
        col.addView(sectionLabel("工具权限"));
        LinearLayout tools = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(tools, IconView.TUNE, "工具管理", "逐项管理内置、插件和 MCP 工具",
                null, v -> shell.pushToolsManage());

        col.addView(sectionLabel("核心能力（跨平台共享）"));
        LinearLayout coreCard = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(coreCard, IconView.TUNE, "模型分配与参数",
                "聊天、记忆、看图、语音模型与思考强度（从全局模型库选取）",
                null, v -> shell.pushModels());
        coreCard.addView(Ui.divider(activity, t));
        addUnifiedRow(coreCard, IconView.PALETTE, "人设管理",
                "9 套内置人设与自定义角色卡",
                null, v -> shell.pushPersonaTemplates());
        coreCard.addView(Ui.divider(activity, t));
        addUnifiedRow(coreCard, IconView.CHAT, "记忆库（含长期语义记忆）",
                "群印象、事件记忆、长期语义记忆与记忆模型选择",
                null, v -> shell.pushMemory());
        coreCard.addView(Ui.divider(activity, t));
        addUnifiedRow(coreCard, IconView.SHIELD, "知识库",
                "多库文档资料、检索测试与共享向量模型",
                null, v -> shell.pushKnowledge());

        col.addView(sectionLabel("全局资源与维护"));
        LinearLayout utilCard = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(utilCard, IconView.CPU, "APK 全局模型库",
                "管理全部服务商与 API Key（全 App 机器人共用）",
                "全局", v -> shell.pushModelLibrary());
        utilCard.addView(Ui.divider(activity, t));
        addUnifiedRow(utilCard, IconView.BOX, "全局扩展库", "整理可供机器人选用的插件、MCP 和技能",
                "全局", v -> shell.pushExtensionLibrary(null));

        CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
        if (core != null && CoreManagerScreen.managed(core)) {
            utilCard.addView(Ui.divider(activity, t));
            addUnifiedRow(utilCard, IconView.BOX, "内置核心维护",
                    Ui.coreMetaLine(core),
                    null, v -> shell.corePage("instance", core.id));
        }
    }

    private void buildPlatformsTab(LinearLayout col) {
        CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
        col.addView(sectionLabel("平台账号"));
        LinearLayout accounts = Ui.addCard(col, activity, t, 0);
        boolean hasQq = bot.platforms.contains(BotRegistry.P_QQ);
        if (hasQq) {
            addUnifiedRow(accounts, IconView.CHAT, "QQ", "账号登录、启停与连接状态",
                    null, v -> shell.pushBotStart(bot.id));
        } else {
            addPlatformRow(accounts, core, IconView.CHAT, BotRegistry.P_QQ);
        }
        accounts.addView(Ui.divider(activity, t));
        if (bot.platforms.contains(BotRegistry.P_BILIBILI)) {
            addUnifiedRow(accounts, IconView.TV, "bilibili", "账号登录、启停与连接状态",
                    null, v -> shell.pushBiliAccounts(bot.id, "start"));
        } else {
            addPlatformRow(accounts, core, IconView.TV, BotRegistry.P_BILIBILI);
        }
        accounts.addView(Ui.divider(activity, t));
        if (bot.platforms.contains(BotRegistry.P_DOUYIN)) {
            addUnifiedRow(accounts, IconView.MUSIC, "抖音（测试版）", "账号登录、会话与作品队列",
                    null, v -> shell.pushDouyinPlatform(bot.id, "start"));
        } else {
            addPlatformRow(accounts, core, IconView.MUSIC, BotRegistry.P_DOUYIN);
        }
        if (bot.platforms.contains(BotRegistry.P_BILIBILI) || bot.platforms.contains(BotRegistry.P_DOUYIN)) {
            col.addView(sectionLabel("内容平台互动设置"));
            LinearLayout settings = Ui.addCard(col, activity, t, 0);
            if (bot.platforms.contains(BotRegistry.P_BILIBILI)) {
                addUnifiedRow(settings, IconView.TV, "bilibili 设置", "巡看、评论、私信与配额",
                        null, v -> shell.pushBiliAccounts(bot.id, "config"));
            }
            if (bot.platforms.contains(BotRegistry.P_DOUYIN)) {
                if (settings.getChildCount() > 0) settings.addView(Ui.divider(activity, t));
                addUnifiedRow(settings, IconView.MUSIC, "抖音设置", "只读准备 · 浏览与授权偏好，不启动互动",
                        null, v -> shell.pushDouyinPlatform(bot.id, "config"));
            }
        }
        if (hasQq) buildQqOptions(col);

        col.addView(sectionLabel("外部接入"));
        LinearLayout external = Ui.addCard(col, activity, t, 0);
        for (BotRegistry.Binding binding : bot.bindings) {
            if (BotRegistry.P_DOUYIN.equals(binding.platform)
                    || (binding.httpUrl.isEmpty() && binding.wsUrl.isEmpty())) continue;
            addUnifiedRow(external, IconView.GLOBE, binding.label(), binding.detail(), null, v -> edit(binding));
            external.addView(Ui.divider(activity, t));
        }
        addUnifiedRow(external, IconView.GLOBE, "添加外部 OneBot 服务",
                "配置外部协议端 HTTP / WebSocket 地址", null, v -> edit(null));
    }

    private void buildQqOptions(LinearLayout col) {
        col.addView(sectionLabel("QQ 互动设置"));
        LinearLayout qqCard = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(qqCard, IconView.CHECK, "白名单与黑名单",
                "支持拉取全部已加群与好友（含群名与昵称）",
                null, v -> shell.pushBotConfigGroup(bot.id, "白名单"));
        qqCard.addView(Ui.divider(activity, t));
        addUnifiedRow(qqCard, IconView.CHAT, "群聊默认值与按群设置",
                "一键配置全群回复概率与冷却，单群可选跟随全局或独立覆盖",
                null, v -> shell.pushPerGroup());
        qqCard.addView(Ui.divider(activity, t));
        addUnifiedRow(qqCard, IconView.TUNE, "私聊设置",
                "私聊总开关、冷却、主动关怀、多模态与私聊专属人设",
                null, v -> shell.pushPrivateChat());
        qqCard.addView(Ui.divider(activity, t));
        addUnifiedRow(qqCard, IconView.SHIELD, "QQ 防风控与发信安全",
                "限频、发信间隔、夜间作息、48h 冷启动预热与去重",
                null, v -> shell.pushBotConfigGroup(bot.id, "回复与发送"));
        qqCard.addView(Ui.divider(activity, t));
        addUnifiedRow(qqCard, IconView.BOX, "内容运营", "群梗库、表情包与动态草稿",
                null, v -> shell.pushNativeManage("content-ops"));
    }

    private void buildDashboardTab(LinearLayout col) {
        LinearLayout scopes = DashKit.facets(activity, t,
                new String[]{"本体", "QQ", "B 站", "抖音"}, nav.dashboard,
                idx -> {
                    if (idx == nav.dashboard) return;
                    nav.dashboard = idx;
                    nav.scrollY = 0;
                    build();
                });
        for (int i = 0; i < scopes.getChildCount(); i++) {
            View scope = scopes.getChildAt(i);
            scope.setSelected(i == nav.dashboard);
            scope.setMinimumHeight(dp(Theme.TOUCH));
            scope.setPadding(0, dp(Theme.S1), 0, dp(Theme.S1));
        }
        col.addView(scopes, topMargin(Theme.S2));

        if (nav.dashboard == 0) {
            buildCoreDashboardSection(col);
            col.addView(sectionLabel("核心与设备"));
            LinearLayout system = Ui.addCard(col, activity, t, 0);
            addUnifiedRow(system, IconView.SHIELD, "本体专项监控", "模型、工具、记忆与容器错误",
                    null, v -> shell.pushPlatformMonitor("ai_system"));
            system.addView(Ui.divider(activity, t));
            addUnifiedRow(system, IconView.CPU, "运行状态与主机资源", "协议连接、进程、存储与健康检查",
                    null, v -> shell.pushControl());
            system.addView(Ui.divider(activity, t));
            addUnifiedRow(system, IconView.TUNE, "用量统计与运维日志", "费用、模型用量、技能与观测日志",
                    null, v -> shell.pushOps());
            return;
        }
        if (nav.dashboard == 1) {
            col.addView(sectionLabel("QQ 实时观测与档案"));
            LinearLayout c1 = Ui.addCard(col, activity, t, 0);
            addUnifiedRow(c1, IconView.DOT, "总览、心情与精力",
                    "实时状态、今日 Token/费用、当前心情与精力调节",
                    null, v -> shell.pushDashboard());
            c1.addView(Ui.divider(activity, t));
            addUnifiedRow(c1, IconView.WIZARD, "调用记录与思考追踪",
                    "完整输入、注入上下文、思考过程、工具流、逐轮 Token 与原始 JSON",
                    "深度", v -> shell.pushCallLog("qq"));
            c1.addView(Ui.divider(activity, t));
            addUnifiedRow(c1, IconView.CHAT, "群友人物档案",
                    "6 维立体画像、印象锁定/编辑、融合亲密度与历史交流上下文",
                    "新功能", v -> shell.pushPersonDossier("qq", null));
            c1.addView(Ui.divider(activity, t));
            addUnifiedRow(c1, IconView.GLOBE, "会话监控",
                    "各群与私聊未读、为何没回复决策、近期记录（点群友直达档案）",
                    null, v -> shell.pushChatMonitor());

            col.addView(sectionLabel("QQ 运维与健康"));
            LinearLayout c2 = Ui.addCard(col, activity, t, 0);
            addUnifiedRow(c2, IconView.CHECK, "待对账与异常重试",
                    "解锁卡住的会话、重发失败消息",
                    null, v -> shell.pushReconcile());
            c2.addView(Ui.divider(activity, t));
            addUnifiedRow(c2, IconView.SHIELD, "QQ 专项监控与黑匣子",
                    "掉线档案、防风控灯态与实时自检",
                    null, v -> shell.pushPlatformMonitor("qq"));
        } else if (nav.dashboard == 2) {
            col.addView(sectionLabel("bilibili 运行看板"));
            LinearLayout cb = Ui.addCard(col, activity, t, 0);
            addUnifiedRow(cb, IconView.WIZARD, "B 站调用与思考追踪",
                    "查看 B 站评论/私信/归纳的完整提示词、思考过程、Token 与 JSON",
                    "深度", v -> shell.pushCallLog("bilibili"));
            cb.addView(Ui.divider(activity, t));
            addUnifiedRow(cb, IconView.TV, "B 站行为看板与配额",
                    "今日巡看/评论/私信配额、动作流水与账号连接态",
                    null, v -> shell.pushBiliAccounts(bot.id, "dashboard"));
            cb.addView(Ui.divider(activity, t));
            addUnifiedRow(cb, IconView.CHAT, "B 站人物档案",
                    "B 站私信/评论互动过的人物画像、印象与亲密度",
                    null, v -> shell.pushPersonDossier("bilibili", null));
            cb.addView(Ui.divider(activity, t));
            addUnifiedRow(cb, IconView.SHIELD, "B 站专项健康监控",
                    "风控事件、凭证有效性与故障档案",
                    null, v -> shell.pushPlatformMonitor("bilibili"));
        } else {
            col.addView(sectionLabel("抖音看板（只读准备）"));
            LinearLayout cd = Ui.addCard(col, activity, t, 0);
            addUnifiedRow(cd, IconView.MUSIC, "抖音工作台与候选队列",
                    "核对登录状态、公开作品链接和当前支持的能力",
                    null, v -> shell.pushDouyinPlatform(bot.id, "dashboard"));
            cd.addView(Ui.divider(activity, t));
            addUnifiedRow(cd, IconView.WIZARD, "抖音调用与思考追踪",
                    "查看抖音互动的完整模型调用与原始 JSON",
                    null, v -> shell.pushCallLog("douyin"));
            cd.addView(Ui.divider(activity, t));
            addUnifiedRow(cd, IconView.CHAT, "抖音人物档案",
                    "抖音互动人物画像与印象记录",
                    null, v -> shell.pushPersonDossier("douyin", null));
            cd.addView(Ui.divider(activity, t));
            addUnifiedRow(cd, IconView.SHIELD, "抖音专项健康监控",
                    "会话状态检测与黑匣子日志",
                    null, v -> shell.pushPlatformMonitor("douyin"));
        }
    }

    private boolean isPrimaryBot() {
        BotRegistry.Bot primary = BotRegistry.primary();
        return primary != null && bot.id.equals(primary.id);
    }

    private boolean isThisCoreRunning() {
        return isPrimaryBot()
                ? com.whaleonebot.ContainerService.isAgentRunning()
                : com.whaleonebot.ContainerService.isExtraBotAgentRunning(bot.id);
    }

    private static int extraPort(BotRegistry.Bot bot) {
        return 41930 + Math.abs(bot.id.hashCode() % 400);
    }

    @Override void refresh() {
        super.refresh();
        if (editorId != null || !RuntimeSurfaces.builtin(bot) || nav.tab != TAB_OVERVIEW
                || renaming || RemoteBridge.isRemote() || BotRegistry.get(bot.id) != bot) return;
        if (displayedCoreUp != isThisCoreRunning()
                || (isPrimaryBot() && displayedGatewayUp != com.whaleonebot.ContainerService.isMobileGatewayRunning())) {
            coreOverviewCache = null;
            coreOverviewFailed = false;
            build();
        }
    }

    private boolean canControlCore() {
        if (shell.isCurrent(this) && !RemoteBridge.isRemote() && BotRegistry.get(bot.id) == bot) return true;
        host().toast("目标已变化，请返回工作台重新选择机器人");
        return false;
    }

    private void buildCoreControlCard(LinearLayout col) {
        LinearLayout card = Ui.addCard(col, activity, t, Theme.S2);
        if (RemoteBridge.isRemote()) {
            card.addView(Ui.text(activity, "正在控制远端设备。请在目标设备上启停本体核心。",
                    Theme.T_BODY, t.textSecondary));
            return;
        }
        displayedCoreUp = isThisCoreRunning();

        LinearLayout head = Ui.row(activity);
        head.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = Ui.strong(activity, "机器人本体", Theme.T_CARD, t.textPrimary);
        head.addView(title, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        head.addView(Ui.pill(activity, t, displayedCoreUp ? "核心运行中" : "核心未启动", displayedCoreUp ? Ui.TONE_OK : Ui.TONE_NEUTRAL));
        card.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        card.addView(Ui.text(activity,
                "无需登录平台即可与本体聊天、查看记忆和知识库。平台账号单独管理。",
                Theme.T_CAP, t.textSecondary), topMargin(Theme.S1));

        LinearLayout btnRow = Ui.row(activity);
        if (!displayedCoreUp) {
            TextView startBtn = Ui.button(activity, t, "启动核心", true);
            startBtn.setOnClickListener(v -> {
                if (!canControlCore()) return;
                if (isPrimaryBot()) {
                    com.whaleonebot.ContainerService.startAgent(activity);
                } else {
                    com.whaleonebot.ContainerService.startExtraBotAgent(activity, bot.id, bot.coreInstanceId, extraPort(bot));
                }
                host().toast("正在启动机器人本体核心…");
            });
            btnRow.addView(startBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        } else {
            TextView restartBtn = Ui.button(activity, t, "重启核心", false);
            restartBtn.setOnClickListener(v -> {
                if (!canControlCore()) return;
                if (isPrimaryBot()) com.whaleonebot.ContainerService.restartAgent(activity);
                else {
                    com.whaleonebot.ContainerService.stopExtraBotAgent(bot.id);
                    com.whaleonebot.ContainerService.startExtraBotAgent(activity, bot.id, bot.coreInstanceId, extraPort(bot));
                }
                host().toast("已触发重启机器人核心");
            });
            TextView stopBtn = Ui.button(activity, t, "停止核心", false);
            stopBtn.setOnClickListener(v -> {
                if (!canControlCore()) return;
                final boolean primary = isPrimaryBot();
                PromptSheet.confirm(
                        activity, t,
                        "停止机器人核心？",
                        "停止后，本体聊天和依赖该核心的回复将暂停。仅停止核心不会主动断开平台。",
                        "仅停核心",
                        () -> {
                            if (!canControlCore() || isPrimaryBot() != primary) return;
                            if (primary) com.whaleonebot.ContainerService.stopAgent(activity);
                            else com.whaleonebot.ContainerService.stopExtraBotAgent(bot.id);
                            host().toast("已请求停止核心");
                        },
                        primary ? "同时停止 QQ" : "同时停止绑定服务",
                        () -> {
                            if (!canControlCore() || isPrimaryBot() != primary) return;
                            if (primary) {
                                com.whaleonebot.ContainerService.stopAgent(activity);
                                com.whaleonebot.ContainerService.stopQqOnly(activity);
                            } else {
                                com.whaleonebot.ContainerService.stopExtraBotAgent(bot.id);
                                com.whaleonebot.ContainerService.stopBoundBot(bot.id);
                            }
                            host().toast(primary ? "已请求停止核心和 QQ" : "已请求停止核心和绑定服务");
                        },
                        "取消");
            });
            btnRow.addView(restartBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
            slp.leftMargin = dp(8);
            btnRow.addView(stopBtn, slp);
        }
        card.addView(btnRow, topMargin(Theme.S2));

        LinearLayout subRow = Ui.row(activity);
        TextView dashBtn = Ui.button(activity, t, "本体看板", false);
        dashBtn.setOnClickListener(v -> {
            nav.dashboard = 0;
            selectTab(TAB_DASHBOARD);
        });
        subRow.addView(dashBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        if (isPrimaryBot()) {
            displayedGatewayUp = com.whaleonebot.ContainerService.isMobileGatewayRunning();
            TextView gwBtn = Ui.button(activity, t, displayedGatewayUp ? "网关运行中" : "模型网关", false);
            gwBtn.setOnClickListener(v -> { if (canControlCore()) showMobileGatewayDialog(); });
            LinearLayout.LayoutParams glp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
            glp.leftMargin = dp(8);
            subRow.addView(gwBtn, glp);
        }
        card.addView(subRow, topMargin(Theme.S1));
    }

    private void showMobileGatewayDialog() {
        final java.io.File gwFile = new java.io.File(activity.getFilesDir(), "rootfs/opt/whale/gateway-config.json");
        boolean initEn = com.whaleonebot.ContainerService.isMobileGatewayRunning();
        boolean initLan = false;
        String initMode = "work";
        String initKey = "";
        int initPort = 41929;
        try {
            if (gwFile.isFile()) {
                org.json.JSONObject obj = new org.json.JSONObject(new String(
                        java.nio.file.Files.readAllBytes(gwFile.toPath()), java.nio.charset.StandardCharsets.UTF_8));
                initEn = obj.optBoolean("enabled", initEn);
                initLan = obj.optBoolean("lanExposed", false);
                initMode = obj.optString("gatewayMode", "work");
                initKey = obj.optString("apiKey", "");
                initPort = obj.optInt("port", 41929);
            }
        } catch (Throwable ignored) {}
        if (initKey.isEmpty()) {
            initKey = "wh-mob-" + java.util.UUID.randomUUID().toString().replace("-", "").substring(0, 20);
        }
        final String finalKey = initKey;
        final int finalPort = initPort;

        LinearLayout box = Ui.column(activity);
        int pad = dp(16);
        box.setPadding(pad, dp(10), pad, dp(4));
        box.addView(Ui.text(activity,
                "开启后可通过 OpenAI 兼容接口调用手机内置机器人。\nBase URL：http://127.0.0.1:" + finalPort + "/v1",
                Theme.T_CAP, t.textSecondary));

        final android.widget.Switch enSw = new android.widget.Switch(activity);
        enSw.setText("启用手机端本地模型网关（:" + finalPort + "）");
        enSw.setChecked(initEn);
        box.addView(enSw, topMargin(Theme.S2));

        final android.widget.Switch lanSw = new android.widget.Switch(activity);
        lanSw.setText("允许局域网设备访问（绑定 0.0.0.0，强制校验下方 API Key）");
        lanSw.setChecked(initLan);
        box.addView(lanSw, topMargin(Theme.S1));

        final android.widget.Switch modeSw = new android.widget.Switch(activity);
        modeSw.setText("伴侣模式（注入实时心情与作息；关=冷静工作助手模式）");
        modeSw.setChecked("companion".equals(initMode));
        box.addView(modeSw, topMargin(Theme.S1));

        box.addView(Ui.text(activity, "网关 API Key：" + finalKey, Theme.T_CAP, t.textPrimary), topMargin(Theme.S2));

        new android.app.AlertDialog.Builder(activity)
                .setTitle("手机端 OpenAI 兼容模型网关")
                .setView(box)
                .setNeutralButton("复制 Key", (d, w) -> {
                    android.content.ClipboardManager cm = (android.content.ClipboardManager) activity.getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                    if (cm != null) cm.setPrimaryClip(android.content.ClipData.newPlainText("gateway-key", finalKey));
                    host().toast("已复制手机网关 API Key");
                })
                .setPositiveButton("保存并应用", (d, w) -> {
                    if (!canControlCore() || !isPrimaryBot()) return;
                    try {
                        org.json.JSONObject obj = new org.json.JSONObject();
                        obj.put("enabled", enSw.isChecked());
                        obj.put("lanExposed", lanSw.isChecked());
                        obj.put("gatewayMode", modeSw.isChecked() ? "companion" : "work");
                        obj.put("apiKey", finalKey);
                        obj.put("port", finalPort);
                        obj.put("agentPort", DashApi.localPort(activity));
                        if (gwFile.getParentFile() != null) gwFile.getParentFile().mkdirs();
                        java.nio.file.Files.write(gwFile.toPath(), (obj.toString(2) + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                        if (enSw.isChecked()) {
                            com.whaleonebot.ContainerService.stopMobileGateway(activity);
                            com.whaleonebot.ContainerService.startMobileGateway(activity);
                            host().toast("手机端模型网关已启动（:" + finalPort + "）");
                        } else {
                            com.whaleonebot.ContainerService.stopMobileGateway(activity);
                            host().toast("已停止手机端模型网关");
                        }
                    } catch (Throwable ex) {
                        host().toast("保存网关配置失败：" + ex.getMessage());
                    }
                })
                .setNegativeButton("取消", null)
                .show();
    }

    private String readCoreOverview() {
        // 本体不借用 DashApi.localPort 的“任一活跃绑定”兜底。非主实例端口由启动入口指定。
        if (BotRegistry.get(bot.id) == null || !bot.id.equals(DashApi.activeBotId())) return null;
        if (RemoteBridge.isRemote()) {
            return isPrimaryBot() ? DashApi.text(activity, "api/core/overview", 5000) : null;
        }
        if (!isThisCoreRunning()) return null;
        java.io.File primaryConfig = new java.io.File(activity.getFilesDir(), "rootfs/agent/data/config.json");
        int primaryPort = ModelsScreen.U.consolePortOf(DashApi.readText(primaryConfig));
        if (primaryPort == 0) primaryPort = 41907;
        boolean primary = isPrimaryBot();
        int port = primary ? primaryPort : extraPort(bot);
        if (!primary && port == primaryPort) return null;
        for (BotRegistry.Bot other : BotRegistry.list()) {
            if (!bot.id.equals(other.id) && extraPort(other) == port
                    && com.whaleonebot.ContainerService.isExtraBotAgentRunning(other.id)) return null;
        }
        return DashApi.get(port, "api/core/overview", 5000);
    }

    private void buildCoreDashboardSection(LinearLayout col) {
        if (coreOverviewCache == null && !coreOverviewLoading && !coreOverviewFailed) {
            coreOverviewLoading = true;
            new Thread(() -> {
                org.json.JSONObject loaded = null;
                try {
                    String raw = readCoreOverview();
                    if (raw != null && !raw.trim().isEmpty()) {
                        org.json.JSONObject obj = new org.json.JSONObject(raw);
                        if (obj.optBoolean("ok", false)) loaded = obj;
                    }
                } catch (Throwable ignored) {}
                final org.json.JSONObject fin = loaded;
                activity.runOnUiThread(() -> {
                    coreOverviewLoading = false;
                    coreOverviewCache = fin;
                    coreOverviewFailed = fin == null;
                    if (shell.isCurrent(this) && nav.tab == TAB_DASHBOARD && nav.dashboard == 0) build();
                });
            }, "whale-core-ov").start();
        }

        LinearLayout refreshRow = Ui.row(activity);
        refreshRow.setGravity(Gravity.CENTER_VERTICAL);
        refreshRow.addView(Ui.strong(activity, "本体运行状态", Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView refBtn = Ui.pill(activity, t, coreOverviewLoading ? "加载中…" : "刷新", Ui.TONE_NEUTRAL);
        refBtn.setMinimumHeight(dp(Theme.TOUCH));
        refBtn.setMinimumWidth(dp(Theme.TOUCH));
        refBtn.setFocusable(true);
        refBtn.setEnabled(!coreOverviewLoading);
        Ui.press(refBtn, 0.97f);
        refBtn.setOnClickListener(v -> {
            coreOverviewCache = null;
            coreOverviewFailed = false;
            build();
        });
        refreshRow.addView(refBtn);
        col.addView(refreshRow, topMargin(Theme.S2));

        org.json.JSONObject ov = coreOverviewCache;
        if (ov == null) {
            LinearLayout empty = Ui.addCard(col, activity, t, Theme.S3);
            empty.addView(Ui.text(activity,
                    coreOverviewLoading
                            ? "正在读取内置机器人核心实时状态…"
                            : (RemoteBridge.isRemote() ? "未能核实远端本体状态，请在目标设备查看。"
                            : "未连接到本体。请在「概览」确认核心已启动，再点刷新。"),
                    Theme.T_CAP, t.textSecondary));
            return;
        }

        org.json.JSONObject mood = ov.optJSONObject("mood");
        org.json.JSONObject mg = mood != null && mood.optJSONObject("global") != null ? mood.optJSONObject("global") : mood;
        String mLabel = mg != null ? mg.optString("label", mg.optString("moodLabel", "平稳")) : "平稳";
        int mVal = mg != null ? (int) Math.round(mg.optDouble("mood", 50)) : 50;
        int eVal = mg != null ? (int) Math.round(mg.optDouble("energy", 80)) : 80;
        boolean sleeping = mg != null && mg.optBoolean("sleeping", false);
        LinearLayout c1 = Ui.addCard(col, activity, t, Theme.S3);
        c1.addView(Ui.strong(activity, "1. 实时状态与心情精力", Theme.T_BODY, t.textPrimary));
        c1.addView(Ui.text(activity,
                "核心运行中（已运行 " + (ov.optInt("uptimeSec", 0) / 60) + " 分钟） · 模式："
                        + ("observe".equals(ov.optString("runtimeMode")) ? "仅观察" : "主动")
                        + (mg == null ? "\n暂无心情与精力记录" : "\n心情：" + mLabel + " (" + mVal + ") · 精力：" + eVal + " · 作息：" + (sleeping ? "休眠时段" : "清醒活跃")),
                Theme.T_CAP, t.textSecondary), topMargin(Theme.S1));
        cardButton(c1, "进入心情与亲密度调节", false, v -> shell.pushIntimacy());

        org.json.JSONObject usage = ov.optJSONObject("usage");
        org.json.JSONObject assets = ov.optJSONObject("assets");
        org.json.JSONObject gw = ov.optJSONObject("gateway");
        LinearLayout c2 = Ui.addCard(col, activity, t, Theme.S3);
        c2.addView(Ui.strong(activity, "2. 全栈调用、资产与模型网关", Theme.T_BODY, t.textPrimary));
        c2.addView(Ui.text(activity,
                "今日用量：" + (usage == null ? 0 : Math.round(usage.optLong("todayTokens", 0) / 1000.0)) + "k tokens · ¥"
                        + String.format(java.util.Locale.US, "%.2f", usage == null ? 0.0 : usage.optDouble("todayYuan", 0.0))
                        + "\n记忆与资产：长期记忆 " + (assets == null ? 0 : assets.optInt("memories", 0))
                        + " 条 · 人物档案 " + (assets == null ? 0 : assets.optInt("people", 0))
                        + " 人 · 知识库 " + (assets == null ? 0 : assets.optInt("kbDocs", 0)) + " 条"
                        + "\n模型网关调用：今日 " + (gw == null ? 0 : gw.optInt("todayCalls", 0))
                        + " 次 · 累计 " + (gw == null ? 0 : gw.optInt("totalCalls", 0))
                        + " 次 · 人格：" + ("companion".equals(ov.optString("gatewayMode")) ? "伴侣模式" : "工作助手"),
                Theme.T_CAP, t.textSecondary), topMargin(Theme.S1));
        cardButton(c2, "查看全栈调用流水与思考链", false, v -> shell.pushCallLog("all"));

        LinearLayout c3 = Ui.addCard(col, activity, t, Theme.S3);
        c3.addView(Ui.strong(activity, "3. 全栈异常与核心进程资源", Theme.T_BODY, t.textPrimary));
        c3.addView(Ui.text(activity,
                "PID：" + ov.optInt("pid", 0) + " · 端口：" + ov.optInt("port", 41907)
                        + " · 未处置异常：" + ov.optInt("openIncidents", 0) + " 组"
                        + "\nMCP 服务：" + ov.optInt("mcpCount", 0) + " 个 · 已禁用工具：" + ov.optInt("disabledToolsCount", 0) + " 项",
                Theme.T_CAP, t.textSecondary), topMargin(Theme.S1));
    }

    private void addPlatformRow(LinearLayout accounts, CoreInventory.Instance core, int icon, String platform) {
        final String label = BotRegistry.PLATFORM_LABEL(platform);
        addUnifiedRow(accounts, icon, label, "添加平台后可登录账号", "添加", v -> {
            if (core == null || !BotRegistry.addPlatform(bot.id, core.id, platform)) {
                host().toast("未能添加 " + label + "，请检查核心支持和账号数量");
                return;
            }
            host().toast("已添加 " + label + "，请继续登录账号");
            build();
        });
    }

    private void addUnifiedRow(LinearLayout parent, int icon, String title, String desc,
                               String badge, View.OnClickListener click) {
        LinearLayout row = Ui.row(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(Theme.S2), 0, dp(Theme.S2));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.14f), 0, 0, dp(10)));
        tile.addView(new IconView(activity, icon, t.accent),
                new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(36), dp(36)));

        LinearLayout textCol = Ui.column(activity);
        LinearLayout.LayoutParams tlp = Ui.llp(0, WRAP_CONTENT);
        tlp.weight = 1f;
        tlp.leftMargin = dp(Theme.S2 + 2);
        tlp.rightMargin = dp(Theme.S2);
        textCol.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary));
        if (desc != null && !desc.isEmpty()) {
            TextView sub = Ui.text(activity, desc, Theme.T_CAP, t.textSecondary);
            sub.setLineSpacing(dp(2), 1f);
            LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            slp.topMargin = dp(2);
            textCol.addView(sub, slp);
        }
        row.addView(textCol, tlp);

        if (badge != null && !badge.isEmpty()) {
            TextView pill = Ui.pill(activity, t, badge, Ui.TONE_OK);
            LinearLayout.LayoutParams plp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            plp.rightMargin = dp(4);
            row.addView(pill, plp);
        }
        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(18), dp(18)));

        row.setClickable(true);
        row.setFocusable(true);
        Ui.press(row, 0.985f);
        row.setOnClickListener(click);
        parent.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private void edit(BotRegistry.Binding v) { shell.externalAccount(bot.id, v == null ? null : v.id); }

    private TextView sectionLabel(String text) {
        TextView label = Ui.strong(activity, text, Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(Theme.S3);
        lp.bottomMargin = dp(Theme.S1);
        label.setLayoutParams(lp);
        return label;
    }

    private LinearLayout.LayoutParams topMargin(int dpVal) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(dpVal);
        return lp;
    }

    private void cardButton(LinearLayout box, String label, boolean primary, View.OnClickListener click) {
        TextView button = Ui.button(activity, t, label, primary);
        button.setMinimumHeight(dp(Theme.TOUCH));
        button.setOnClickListener(click);
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(Theme.S2);
        box.addView(button, lp);
    }
}
