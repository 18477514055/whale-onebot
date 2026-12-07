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
 * [layer: shell-android] 机器人中心页（三组清晰切换：全局设置 / 三平台设置 / 三平台运行看板）。
 *
 * <p>同时保留对外部 OneBot 账号绑定编辑器（{@code editorId != null}）的兼容入口。
 */
final class BotDetailScreen extends Screen {
    private static final int TAB_GLOBAL = 0;
    private static final int TAB_PLATFORMS = 1;
    private static final int TAB_DASHBOARD = 2;

    private final BotRegistry.Bot bot;
    private final String editorId;

    private int activeTab = TAB_GLOBAL;
    private int dashPlatform = 0; // 0 = QQ, 1 = bilibili, 2 = 抖音
    private boolean renaming = false;

    BotDetailScreen(AppShell shell, BotRegistry.Bot bot) { this(shell, bot, null); }
    BotDetailScreen(AppShell shell, BotRegistry.Bot bot, String editorId) {
        super(shell);
        this.bot = bot;
        this.editorId = editorId;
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

        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        LinearLayout col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        col.addView(header(bot == null ? "找不到机器人" : bot.name));
        if (bot == null) return;

        // 顶部紧凑机器人身份条
        buildIdentityCard(col);

        // 三大主分组切换：全局设置 / 平台 / 运行看板
        col.addView(DashKit.facets(activity, t,
                new String[]{"全局设置", "平台（3）", "运行看板"},
                activeTab,
                idx -> {
                    if (idx == activeTab) return;
                    activeTab = idx;
                    build();
                }), topMargin(Theme.S3));

        if (activeTab == TAB_GLOBAL) {
            buildGlobalTab(col);
        } else if (activeTab == TAB_PLATFORMS) {
            buildPlatformsTab(col);
        } else {
            buildDashboardTab(col);
        }
    }

    private void buildIdentityCard(LinearLayout col) {
        LinearLayout idCard = Ui.addCard(col, activity, t, Theme.S2);
        CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
        LinearLayout head = Ui.row(activity);
        head.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout left = Ui.column(activity);
        left.addView(Ui.strong(activity, bot.name, Theme.T_CARD, t.textPrimary));
        String meta = core != null ? Ui.coreMetaLine(core)
                : (BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind) ? "内置运行端" : "自定义运行端");
        left.addView(Ui.text(activity, meta, Theme.T_CAP, t.textSecondary));
        head.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView renameBtn = Ui.pill(activity, t, renaming ? "取消" : "改名", Ui.TONE_NEUTRAL);
        renameBtn.setClickable(true);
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

    // ---------------------------------------------------------------- Tab 1：机器人全局设置

    private void buildGlobalTab(LinearLayout col) {
        if (!BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind)) {
            LinearLayout customCard = Ui.addCard(col, activity, t, Theme.S3);
            customCard.addView(Ui.strong(activity, "自定义外部运行端", Theme.T_BODY, t.textPrimary));
            customCard.addView(Ui.text(activity, "该机器人使用外部运行端，可通过下方按钮管理外部网页入口。",
                    Theme.T_CAP, t.textSecondary), topMargin(Theme.S1));
            cardButton(customCard, "管理外部网页入口", true, v -> new RuntimeUiEditor(this, bot).show());
            return;
        }

        // 读取当前生效预设名
        String activePreset = "日常群友（默认）";
        try {
            if (activity instanceof BotConfigHost) {
                String raw = ((BotConfigHost) activity).loadConfigJson();
                if (raw != null && !raw.trim().isEmpty()) {
                    activePreset = BehaviorPresets.activePresetName(BotConfigJson.parse(raw));
                }
            }
        } catch (Throwable ignored) {}

        col.addView(sectionLabel("核心能力（跨平台共享）"));
        LinearLayout coreCard = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(coreCard, IconView.WIZARD, "行为场景预设与完整配置",
                "当前：" + activePreset + " · 支持一键切换与详细微调",
                "进入", v -> shell.pushBotConfig(bot.id));
        coreCard.addView(Ui.divider(activity, t));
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

        col.addView(sectionLabel("全局模型库与维护"));
        LinearLayout utilCard = Ui.addCard(col, activity, t, 0);
        addUnifiedRow(utilCard, IconView.CPU, "APK 全局模型库",
                "管理全部服务商与 API Key（全 App 机器人共用）",
                "全局", v -> shell.pushModelLibrary());

        CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
        if (core != null && CoreManagerScreen.managed(core)) {
            utilCard.addView(Ui.divider(activity, t));
            addUnifiedRow(utilCard, IconView.BOX, "内置核心维护",
                    Ui.coreMetaLine(core),
                    null, v -> shell.corePage("instance", core.id));
        }
    }

    // ---------------------------------------------------------------- Tab 2：三个平台（QQ / bilibili / 抖音）

    private void buildPlatformsTab(LinearLayout col) {
        CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);

        // ① QQ 平台卡
        col.addView(sectionLabel("QQ 平台"));
        LinearLayout qqCard = Ui.addCard(col, activity, t, 0);
        boolean contRun = host().containerRunning();
        BotRegistry.Bot primaryBot = BotRegistry.primary();
        boolean isPrimaryBot = primaryBot == null || bot.id.equals(primaryBot.id);
        QqAuthState qqState = host().qqAuthState();
        String qqSub = !isPrimaryBot ? "独立机器人实例 · 点击管理账号绑定与启停"
                : (!contRun ? "容器未启动 · 点击进入扫码或免扫码上线"
                : (qqState.isOnline() ? ("在线 · QQ " + host().loginUin()) : ("容器运行中 · " + qqState.shortBadge(true))));
        addUnifiedRow(qqCard, IconView.PLAY, "QQ 登录与启停", qqSub,
                isPrimaryBot && qqState.isOnline() && contRun ? "在线" : "管理",
                v -> shell.pushBotStart(bot.id));
        qqCard.addView(Ui.divider(activity, t));
        addUnifiedRow(qqCard, IconView.CHECK, "白名单与黑名单",
                "支持拉取全部已加群与好友（含群名与昵称）",
                null, v -> shell.pushBotConfigGroup(bot.id, "白名单"));
        qqCard.addView(Ui.divider(activity, t));
        addUnifiedRow(qqCard, IconView.CHAT, "全部群全局默认与按群设置",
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
        addUnifiedRow(qqCard, IconView.GLOBE, "高级接入 · 外部 OneBot 服务",
                "接入外部协议端 HTTP / WebSocket 地址",
                null, v -> edit(null));

        // ② bilibili 平台卡
        col.addView(sectionLabel("bilibili 平台"));
        LinearLayout biliCard = Ui.addCard(col, activity, t, 0);
        boolean hasBili = bot.platforms != null && bot.platforms.contains(BotRegistry.P_BILIBILI);
        if (hasBili) {
            int bound = 0;
            for (BotRegistry.Binding b : bot.bindings) if (b.hostedBili()) bound++;
            addUnifiedRow(biliCard, IconView.TV, "bilibili 登录与平台设置",
                    bound > 0 ? ("已绑定 " + bound + " 个 B 站账号 · 巡看、评论、私信与配额")
                            : "尚未扫码登录 B 站账号 · 点击绑定与配置",
                    bound > 0 ? "已绑" : "去绑定",
                    v -> shell.pushBiliAccounts(bot.id, "config"));
        } else {
            addUnifiedRow(biliCard, IconView.TV, "启用 bilibili 平台",
                    "为本机器人添加 B 站账号绑定与互动配置",
                    "启用", v -> enablePlatform(core, BotRegistry.P_BILIBILI));
        }

        // ③ 抖音平台卡
        col.addView(sectionLabel("抖音平台（测试版）"));
        LinearLayout dyCard = Ui.addCard(col, activity, t, 0);
        boolean hasDy = bot.platforms != null && bot.platforms.contains(BotRegistry.P_DOUYIN);
        if (hasDy) {
            DouyinSettings.SessionSummary dy = RemoteBridge.douyinSummary(activity, bot.id);
            String dySub = dy.saved ? ("状态：" + dy.state + " · 浏览、授权策略与队列") : "尚未登录抖音 · 点击进入实验性工作台";
            addUnifiedRow(dyCard, IconView.MUSIC, "抖音登录与平台设置", dySub,
                    dy.saved ? "已保存" : "测试版",
                    v -> shell.pushDouyinPlatform(bot.id, "config"));
        } else {
            addUnifiedRow(dyCard, IconView.MUSIC, "启用抖音平台（测试版）",
                    "为本机器人添加抖音互动与作品队列管理",
                    "启用", v -> enablePlatform(core, BotRegistry.P_DOUYIN));
        }
    }

    // ---------------------------------------------------------------- Tab 3：分三平台运行看板

    private void buildDashboardTab(LinearLayout col) {
        col.addView(DashKit.facets(activity, t,
                new String[]{"QQ 看板", "bilibili 看板", "抖音 看板"},
                dashPlatform,
                idx -> {
                    if (idx == dashPlatform) return;
                    dashPlatform = idx;
                    build();
                }), topMargin(Theme.S2));

        if (dashPlatform == 0) {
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
            addUnifiedRow(c2, IconView.TUNE, "用量统计与运维日志",
                    "7 日费用分布、模型命中率、技能与观测日志",
                    null, v -> shell.pushOps());
            c2.addView(Ui.divider(activity, t));
            addUnifiedRow(c2, IconView.CPU, "运行状态与主机资源",
                    "协议连接、内存/磁盘/进程、时间控制与健康自检",
                    null, v -> shell.pushControl());
            c2.addView(Ui.divider(activity, t));
            addUnifiedRow(c2, IconView.SHIELD, "QQ 专项监控与黑匣子",
                    "掉线档案、防风控灯态与实时自检",
                    null, v -> shell.pushPlatformMonitor("qq"));
        } else if (dashPlatform == 1) {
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
            col.addView(sectionLabel("抖音运行看板（测试版）"));
            LinearLayout cd = Ui.addCard(col, activity, t, 0);
            addUnifiedRow(cd, IconView.MUSIC, "抖音工作台与候选队列",
                    "登录态、定时浏览状态、待审作品队列与写授权日志",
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

    private void enablePlatform(CoreInventory.Instance core, String platform) {
        final String label = BotRegistry.PLATFORM_LABEL(platform);
        if (core != null && BotRegistry.addPlatform(bot.id, core.id, platform)) {
            host().toast("已为机器人启用 " + label + " 平台");
            build();
            return;
        }
        // 兜底直接追加至本机器人平台列表
        if (bot.platforms != null && !bot.platforms.contains(platform)) {
            bot.platforms.add(platform);
            BotRegistry.syncPlatforms(bot);
            host().toast("已开启 " + label + " 平台");
            build();
        } else {
            host().toast("请先检查核心是否支持 " + label);
        }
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
