package com.whaleonebot.ui;

import android.graphics.Typeface;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.whaleonebot.ui.LoginShortcutPolicy.State;

import java.util.ArrayList;
import java.util.List;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 首页（机器人中心架构）：
 * <ul>
 *   <li>顶部居中设备切换胶囊（本机 / 远端 P2P）+ 左上角设置 FAB（含 APK 级全局模型库、环境、保活、主题）；</li>
 *   <li>监测中心及当前设备各账号的异常登录入口；</li>
 *   <li>一台机器人一张卡：本体状态独立于平台账号。点击进入该机器人的工作台。</li>
 * </ul>
 */
final class HomeScreen extends Screen {

    private final ArrayList<View> cards = new ArrayList<View>();
    private final ArrayList<BotCardRefs> botCardRefs = new ArrayList<BotCardRefs>();

    private static final class BotCardRefs {
        final String botId;
        final String name;
        final String runtimeKind;
        final View dot;
        final TextView sub;
        final TextView qqBadge;
        final TextView biliBadge;
        final TextView dyBadge;

        BotCardRefs(BotRegistry.Bot bot, View dot, TextView sub, TextView qqBadge, TextView biliBadge, TextView dyBadge) {
            this.botId = bot.id;
            this.name = bot.name;
            this.runtimeKind = bot.runtimeKind;
            this.dot = dot;
            this.sub = sub;
            this.qqBadge = qqBadge;
            this.biliBadge = biliBadge;
            this.dyBadge = dyBadge;
        }
    }

    private LinearLayout col;
    private LinearLayout botsListBox;
    private TextView healthSummaryText;
    private TextView healthScorePill;
    private LoginShortcuts loginShortcuts;
    private View fab;
    private LinearLayout devicePill;
    private View deviceDot;
    private TextView devicePillText;
    private IconView deviceArrow;
    private TextView headerSub;
    private TextView footView;

    HomeScreen(AppShell shell) {
        super(shell);
    }

    @Override
    void build() {
        root.removeAllViews();
        cards.clear();
        botCardRefs.clear();

        android.widget.ScrollView scroll = new android.widget.ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setClipChildren(false);
        scroll.setVerticalScrollBarEnabled(false);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S2), dp(Theme.S4), dp(Theme.S4));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        // ---------- 界面顶端居中设备切换条形框 ----------
        LinearLayout barWrap = Ui.row(activity);
        barWrap.setGravity(Gravity.CENTER);
        devicePill = Ui.row(activity);
        devicePill.setGravity(Gravity.CENTER_VERTICAL);
        devicePill.setMinimumHeight(dp(Theme.TOUCH));
        devicePill.setPadding(dp(14), dp(7), dp(14), dp(7));
        devicePill.setClickable(true);
        devicePill.setFocusable(true);
        Ui.press(devicePill, 0.96f);

        deviceDot = new View(activity);
        LinearLayout.LayoutParams dotLp = Ui.llp(dp(8), dp(8));
        dotLp.rightMargin = dp(8);
        devicePill.addView(deviceDot, dotLp);

        devicePillText = Ui.strong(activity, "本机", Theme.T_CAP, t.textPrimary);
        devicePillText.setSingleLine(true);
        devicePillText.setEllipsize(android.text.TextUtils.TruncateAt.END);
        devicePillText.setMaxWidth(dp(260));
        devicePill.addView(devicePillText, new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, 1f));
        deviceArrow = new IconView(activity, IconView.CHEV_DOWN, t.textPrimary);
        LinearLayout.LayoutParams arrowLp = Ui.llp(dp(Theme.S3), dp(Theme.S3));
        arrowLp.setMarginStart(dp(Theme.S1));
        devicePill.addView(deviceArrow, arrowLp);
        devicePill.setOnClickListener(v -> showDeviceSwitcher());

        barWrap.addView(devicePill, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        LinearLayout.LayoutParams bwlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        bwlp.bottomMargin = dp(Theme.S2);
        col.addView(barWrap, bwlp);

        // 图标和标题共用页头中线，滚动、字体缩放时不再漂到其他行上方。
        LinearLayout head = Ui.row(activity);
        head.setMinimumHeight(dp(64));
        fab = new Fab(activity, t);
        fab.setContentDescription("全局设置");
        fab.setOnClickListener(v -> shell.push(AppShell.P_SETTINGS));
        LinearLayout.LayoutParams flp = Ui.llp(dp(56), dp(56));
        flp.setMarginEnd(dp(Theme.S4));
        head.addView(fab, flp);

        LinearLayout titleBox = Ui.column(activity);
        TextView title = Ui.strong(activity, "WhaleOneBot", Theme.T_TITLE, t.textPrimary);
        title.setSingleLine(true);
        title.setAutoSizeTextTypeUniformWithConfiguration(
                15, Theme.T_TITLE, 1, TypedValue.COMPLEX_UNIT_SP);
        titleBox.addView(title);
        headerSub = Ui.text(activity, "本地容器 · 机器人控制台", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        slp.topMargin = dp(4);
        titleBox.addView(headerSub, slp);
        LinearLayout.LayoutParams boxLp = Ui.llp(0, WRAP_CONTENT);
        boxLp.weight = 1f;
        head.addView(titleBox, boxLp);
        col.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        col.addView(new View(activity), Ui.llp(MATCH_PARENT, dp(Theme.S3)));

        // ---------- 新手指引（未完成准备时展示） ----------
        if (!Onboarding.seen(activity)) addGuide(col);

        // ---------- 顶部三平台登录健康与保活总览条 ----------
        addLoginHealthStrip(col);
        loginShortcuts = new LoginShortcuts(shell, col);

        // ---------- 分区头：我的机器人 + 一键部署按钮 ----------
        LinearLayout secRow = Ui.row(activity);
        secRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView label = Ui.text(activity, "我的机器人", Theme.T_CAP, t.textSecondary);
        label.setTypeface(Typeface.DEFAULT_BOLD);
        label.setLetterSpacing(0.08f);
        secRow.addView(label, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        TextView deployBtn = Ui.pill(activity, t, "+ 一键部署", Ui.TONE_OK);
        deployBtn.setClickable(true);
        deployBtn.setFocusable(true);
        Ui.press(deployBtn, 0.96f);
        deployBtn.setOnClickListener(v -> shell.pushDeployWizard());
        secRow.addView(deployBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

        LinearLayout.LayoutParams secLp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        secLp.bottomMargin = dp(Theme.S2);
        col.addView(secRow, secLp);

        // ---------- 机器人卡片列表（一个机器人一张卡） ----------
        botsListBox = Ui.column(activity);
        col.addView(botsListBox, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        populateBotCards();

        // ---------- 快捷全局入口条（双库与机器人管理） ----------
        TextView modelLibBtn = Ui.button(activity, t, "全局模型库", false);
        modelLibBtn.setOnClickListener(v -> shell.pushModelLibrary());
        TextView extensionBtn = Ui.button(activity, t, "全局扩展库", false);
        if (RemoteBridge.isRemote() || BotRegistry.isRemoteMode()) extensionBtn.setText("扩展库（本机）");
        extensionBtn.setOnClickListener(v -> shell.pushExtensionLibrary(null));
        TextView manageBtn = Ui.button(activity, t, "新建 / 管理机器人", false);
        manageBtn.setOnClickListener(v -> shell.pushBotList());
        LinearLayout quickRow = Ui.actionPair(activity, modelLibBtn, extensionBtn);
        LinearLayout.LayoutParams qlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        qlp.topMargin = dp(Theme.S3);
        col.addView(quickRow, qlp);
        LinearLayout.LayoutParams manageLp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        manageLp.topMargin = dp(Theme.S2);
        col.addView(manageBtn, manageLp);

        col.addView(new View(activity), new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f));

        footView = Ui.text(activity, "所有数据都留在本机", Theme.T_CAP, t.textTertiary);
        footView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams footLp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        footLp.topMargin = dp(Theme.S4);
        col.addView(footView, footLp);

        refresh();
    }

    private void populateBotCards() {
        if (botsListBox == null) return;
        botsListBox.removeAllViews();
        cards.clear();
        botCardRefs.clear();

        List<BotRegistry.Bot> bots = BotRegistry.list();

        if (bots.isEmpty()) {
            FrameLayout empty = Ui.card(activity, t);
            LinearLayout inner = Ui.column(activity);
            inner.setPadding(dp(Theme.S4), dp(Theme.S4), dp(Theme.S4), dp(Theme.S4));
            inner.addView(Ui.strong(activity, "还没有配置机器人", Theme.T_CARD, t.textPrimary));
            TextView tip = Ui.text(activity, "先准备运行环境，选择人设和模型，再按需接入平台账号。",
                    Theme.T_CAP, t.textSecondary);
            tip.setLineSpacing(dp(3), 1f);
            LinearLayout.LayoutParams tlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            tlp.topMargin = dp(Theme.S1);
            inner.addView(tip, tlp);
            TextView go = Ui.button(activity, t, "开始一键部署", true);
            go.setOnClickListener(v -> shell.pushDeployWizard());
            LinearLayout.LayoutParams glp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            glp.topMargin = dp(Theme.S3);
            inner.addView(go, glp);
            empty.addView(inner, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
            botsListBox.addView(empty, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            cards.add(empty);
            return;
        }

        for (int i = 0; i < bots.size(); i++) {
            final BotRegistry.Bot b = bots.get(i);
            FrameLayout card = buildBotCard(b);
            LinearLayout.LayoutParams clp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            if (i > 0) clp.topMargin = dp(Theme.S2);
            botsListBox.addView(card, clp);
            cards.add(card);
        }
    }

    private FrameLayout buildBotCard(final BotRegistry.Bot b) {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout outer = Ui.column(activity);
        outer.setPadding(dp(Theme.S3 + 2), dp(Theme.S3 + 2), dp(Theme.S3), dp(Theme.S3 + 2));
        card.addView(outer, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout topRow = Ui.row(activity);
        topRow.setGravity(Gravity.CENTER_VERTICAL);

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.CPU, t.accent),
                new FrameLayout.LayoutParams(dp(26), dp(26), Gravity.CENTER));
        topRow.addView(tile, Ui.llp(dp(52), dp(52)));

        LinearLayout info = Ui.column(activity);
        LinearLayout.LayoutParams ilp = Ui.llp(0, WRAP_CONTENT);
        ilp.weight = 1f;
        ilp.leftMargin = dp(Theme.S3);
        ilp.rightMargin = dp(Theme.S2);

        LinearLayout nameRow = Ui.row(activity);
        nameRow.setGravity(Gravity.CENTER_VERTICAL);
        View dot = new View(activity);
        LinearLayout.LayoutParams dlp = Ui.llp(dp(8), dp(8));
        dlp.rightMargin = dp(6);
        nameRow.addView(dot, dlp);

        TextView nameTv = Ui.strong(activity,
                (b.name == null || b.name.trim().isEmpty()) ? "未命名机器人" : b.name,
                Theme.T_CARD, t.textPrimary);
        nameRow.addView(nameTv, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

        String kindLabel = BotRegistry.KIND_BUILTIN.equals(b.runtimeKind) ? "内置" : "自定义";
        nameRow.addView(Ui.pill(activity, t, kindLabel, Ui.TONE_NEUTRAL), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        info.addView(nameRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        TextView sub = Ui.text(activity, "打开机器人工作台", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(4);
        info.addView(sub, slp);
        topRow.addView(info, ilp);

        topRow.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));
        outer.addView(topRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 三个独立平台状态徽标行（QQ / bilibili / 抖音）
        LinearLayout badges = Ui.row(activity);
        badges.setGravity(Gravity.CENTER_VERTICAL);
        TextView qqB = makePlatformBadge("QQ · 检测中");
        TextView biliB = makePlatformBadge("B站 · 未启");
        TextView dyB = makePlatformBadge("抖音 · 未启");
        for (TextView badge : new TextView[]{qqB, biliB, dyB}) {
            LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(0, MATCH_PARENT, 1f);
            if (badges.getChildCount() > 0) bp.leftMargin = dp(Theme.S1);
            badges.addView(badge, bp);
        }

        LinearLayout.LayoutParams brlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        brlp.topMargin = dp(Theme.S2 + 2);
        outer.addView(badges, brlp);

        botCardRefs.add(new BotCardRefs(b, dot, sub, qqB, biliB, dyB));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(v -> shell.pushBot(b.id));
        return card;
    }

    private TextView makePlatformBadge(String text) {
        TextView tv = Ui.text(activity, text, Theme.T_CAP, t.textSecondary);
        tv.setGravity(Gravity.CENTER);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(dp(3), dp(3), dp(3), dp(3));
        tv.setBackground(Drawables.round(t.ghostFill, t.ghostStroke, dp(1), dp(Theme.R_PILL)));
        return tv;
    }

    private void styleBadge(TextView tv, String text, int state) {
        // 只有已验证在线使用实心信号色，告警始终带明确文字。
        if (tv == null || (text.contentEquals(tv.getText()) && Integer.valueOf(state).equals(tv.getTag()))) return;
        tv.setText(text);
        tv.setTag(state);
        if (state == 1) {
            tv.setBackground(Drawables.round(t.accent, 0, 0, dp(Theme.R_PILL)));
            tv.setTextColor(t.onAccent);
        } else if (state == 2) {
            tv.setBackground(Drawables.round(t.ghostFill, t.textSecondary, dp(1), dp(Theme.R_PILL)));
            tv.setTextColor(t.textPrimary);
        } else if (state == 3) {
            tv.setBackground(Drawables.round(Ui.alpha(t.accent, 0.14f), Ui.alpha(t.accent, 0.35f), dp(1), dp(Theme.R_PILL)));
            tv.setTextColor(t.textPrimary);
        } else {
            tv.setBackground(Drawables.round(t.ghostFill, t.ghostStroke, dp(1), dp(Theme.R_PILL)));
            tv.setTextColor(t.textTertiary);
        }
    }

    private void refreshBotCards() {
        List<BotRegistry.Bot> nowBots = BotRegistry.list();
        boolean changed = nowBots.size() != botCardRefs.size();
        for (int i = 0; !changed && i < nowBots.size(); i++) {
            BotRegistry.Bot b = nowBots.get(i);
            BotCardRefs ref = botCardRefs.get(i);
            changed = !java.util.Objects.equals(b.id, ref.botId) || !java.util.Objects.equals(b.name, ref.name)
                    || !java.util.Objects.equals(b.runtimeKind, ref.runtimeKind);
        }
        if (changed) populateBotCards();
        BotRegistry.Bot primary = BotRegistry.primary();
        for (BotCardRefs ref : botCardRefs) {
            BotRegistry.Bot b = BotRegistry.get(ref.botId);
            if (b == null) continue;
            platformBadge(ref.qqBadge, "QQ", loginShortcuts.badge(b, BotRegistry.P_QQ));
            platformBadge(ref.biliBadge, "B站", loginShortcuts.badge(b, BotRegistry.P_BILIBILI));
            platformBadge(ref.dyBadge, "抖音", loginShortcuts.badge(b, BotRegistry.P_DOUYIN));

            boolean isPrimaryLocal = primary != null && b.id.equals(primary.id);
            boolean localCore = RuntimeSurfaces.builtin(b) && !RemoteBridge.isRemote() && !BotRegistry.isRemoteMode();
            boolean coreUp = localCore && (isPrimaryLocal
                    ? com.whaleonebot.ContainerService.isAgentRunning()
                    : com.whaleonebot.ContainerService.isExtraBotAgentRunning(b.id));
            if (!Boolean.valueOf(coreUp).equals(ref.dot.getTag())) {
                ref.dot.setTag(coreUp);
                ref.dot.setBackground(Drawables.circle(coreUp ? t.accent : t.textTertiary, 0, 0));
            }

            String personaLine = (b.persona != null && !b.persona.trim().isEmpty())
                    ? DashKit.cut(b.persona.trim().split("\n")[0], 22)
                    : "打开工作台";
            String statusSub = !RuntimeSurfaces.builtin(b) ? "自定义运行端 · 管理网页入口"
                    : (!localCore ? "远端工作台" : coreUp ? "本体运行中" : "本体未启动") + " · " + personaLine;
            if (!statusSub.contentEquals(ref.sub.getText())) ref.sub.setText(statusSub);
        }
    }

    private void platformBadge(TextView view, String name, State state) {
        styleBadge(view, name + " · " + state.label, state == State.ONLINE ? 1 : state.action ? 2
                : state == State.SAVED || state == State.RECORD ? 3 : 0);
    }

    private void addGuide(LinearLayout parent) {
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        SetupState.Steps st;
        if (rm != null && rm.isRemote()) {
            com.whaleonebot.remote.RemoteControlManager.RemoteSnapshot snap = rm.activeSnapshot();
            st = new SetupState.Steps(snap.setupEnv, snap.setupQq, snap.setupBot);
        } else {
            st = SetupState.read(activity.getFilesDir());
        }
        if (st.all()) return;

        LinearLayout card = Ui.column(activity);
        card.setBackground(Drawables.round(t.cardFill, t.accent, dp(1), dp(Theme.R_CARD)));
        int pad = dp(Theme.S3);
        card.setPadding(pad, pad, pad, pad);

        card.addView(Ui.strong(activity, "第一次用？一键向导 5 步开口说话", Theme.T_CARD, t.textPrimary));
        TextView progress = Ui.text(activity, "当前准备进度 " + st.done() + " / 3 · 全程点「下一步」即可完成",
                Theme.T_CAP, st.done() == 0 ? t.textSecondary : t.accent);
        LinearLayout.LayoutParams plp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        plp.topMargin = dp(Theme.S1);
        card.addView(progress, plp);

        LinearLayout steps = Ui.column(activity);
        LinearLayout.LayoutParams stepsLp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        stepsLp.topMargin = dp(Theme.S2);
        card.addView(steps, stepsLp);
        steps.addView(stepLine("1", "自动准备运行环境与内置核心（免折腾底层）", st.env));
        steps.addView(stepLine("2", "选人设与行为预设 + 配置全局模型库", st.qq));
        steps.addView(stepLine("3", "启动本体，按需登录平台账号", st.bot));

        TextView go = Ui.button(activity, t, "开始一键部署向导", true);
        go.setOnClickListener(v -> shell.pushDeployWizard());
        TextView ok = Ui.button(activity, t, "稍后再说", false);
        ok.setOnClickListener(v -> {
            Onboarding.markSeen(activity);
            build();
        });
        LinearLayout actions = Ui.actionPair(activity, go, ok);
        LinearLayout.LayoutParams alp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        alp.topMargin = dp(Theme.S2);
        card.addView(actions, alp);

        if (rm == null || !rm.isRemote()) {
            TextView remoteOnly = Ui.button(activity, t, "仅当遥控器 · 扫码控制其他设备", false);
            remoteOnly.setOnClickListener(v -> {
                Onboarding.markSeen(activity);
                shell.pushQrScan();
            });
            LinearLayout.LayoutParams rlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            rlp.topMargin = dp(Theme.S2);
            card.addView(remoteOnly, rlp);
        }

        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.bottomMargin = dp(Theme.S3);
        parent.addView(card, lp);
    }

    private void updateDevicePill() {
        if (devicePill == null || deviceDot == null || devicePillText == null) return;
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        if (rm == null || !rm.isRemote()) {
            int okGreen = t.dark ? 0xFF34D399 : 0xFF16A34A;
            devicePill.setBackground(Drawables.round(t.cardFill, t.cardStroke, dp(1), dp(Theme.R_PILL)));
            deviceDot.setBackground(Drawables.circle(okGreen, 0, 0));
            String label = "本机";
            if (!label.contentEquals(devicePillText.getText())) devicePillText.setText(label);
            devicePillText.setTextColor(t.textPrimary);
            deviceArrow.setColor(t.textPrimary);
            if (headerSub != null) headerSub.setText("本地容器 · 机器人控制台");
            if (footView != null) footView.setText("所有数据都留在本机");
            return;
        }
        com.whaleonebot.remote.RemoteStore.PairedPeer peer = rm.activePeer();
        com.whaleonebot.remote.RemoteControlManager.PeerStatus st = rm.statusOf(rm.activePeerId());
        String name = peer == null ? "远端设备" : peer.displayName();
        boolean connected = st != null && st.state == com.whaleonebot.remote.RemoteControlManager.ConnState.CONNECTED;
        String ch = (st != null && !st.channelLabel.isEmpty()) ? st.channelLabel : "P2P";
        String pillLabel = connected
                ? ("远程：" + name + "（" + ch + "）")
                : ("远程：" + name + "（重连中…）");
        int warnColor = t.dark ? 0xFFF5B762 : 0xFFB45309;
        int stroke = connected ? t.accent : warnColor;
        devicePill.setBackground(Drawables.round(t.cardFill, stroke, dp(1.5f), dp(Theme.R_PILL)));
        deviceDot.setBackground(Drawables.circle(connected ? t.accent : warnColor, 0, 0));
        if (!pillLabel.contentEquals(devicePillText.getText())) devicePillText.setText(pillLabel);
        devicePillText.setTextColor(connected ? t.toneStrong : warnColor);
        deviceArrow.setColor(connected ? t.toneStrong : warnColor);
        if (headerSub != null) {
            headerSub.setText("远程完全控制 · " + (st == null ? "连接中…" : st.summaryText()));
        }
        if (footView != null) {
            footView.setText("端到端加密连接 · 所有操作将执行在「" + name + "」上");
        }
    }

    private void showDeviceSwitcher() {
        com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.get(activity);
        final java.util.List<com.whaleonebot.remote.RemoteStore.PairedPeer> peers = rm.store().listPeers();
        String activeId = rm.activePeerId();

        LinearLayout box = Ui.column(activity);

        boolean localActive = (activeId == null);
        int okGreen = t.dark ? 0xFF34D399 : 0xFF16A34A;
        int warnColor = t.dark ? 0xFFF5B762 : 0xFFB45309;
        LinearLayout localRow = buildDeviceRow(
                "本机（" + rm.store().identity().deviceName + "）",
                "本地容器与数据",
                okGreen,
                localActive,
                null
        );
        box.addView(localRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        final android.app.Dialog[] holder = new android.app.Dialog[1];
        localRow.setOnClickListener(v -> {
            if (holder[0] != null) holder[0].dismiss();
            if (!localActive) shell.switchTargetDevice(null);
        });

        for (final com.whaleonebot.remote.RemoteStore.PairedPeer peer : peers) {
            box.addView(Ui.divider(activity, t));
            com.whaleonebot.remote.RemoteControlManager.PeerStatus st = rm.statusOf(peer.deviceId);
            boolean online = st != null && st.state == com.whaleonebot.remote.RemoteControlManager.ConnState.CONNECTED;
            boolean active = peer.deviceId.equals(activeId);
            LinearLayout r = buildDeviceRow(
                    peer.displayName(),
                    st == null ? "探测中…" : st.summaryText(),
                    online ? t.accent : warnColor,
                    active,
                    v -> {
                        if (holder[0] != null) holder[0].dismiss();
                        shell.pushRemoteDevices(false);
                    }
            );
            r.setOnClickListener(v -> {
                if (holder[0] != null) holder[0].dismiss();
                if (!active) shell.switchTargetDevice(peer.deviceId);
                else if (!online) {
                    rm.reconnectNow(peer.deviceId);
                    host().toast("正在重连 " + peer.displayName());
                }
            });
            box.addView(r, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }

        if (peers.isEmpty()) {
            TextView empty = Ui.text(activity, "尚未配对远端设备，扫另一台手机的配对码即可无服务器直连。",
                    Theme.T_CAP, t.textTertiary);
            LinearLayout.LayoutParams elp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            elp.topMargin = dp(Theme.S2);
            box.addView(empty, elp);
        }

        holder[0] = PromptSheet.custom(
                activity, t, "选择控制设备", box,
                "扫码配对新设备", (d, btn) -> {
                    d.dismiss();
                    shell.pushQrScan();
                },
                "让别的设备控制本机（配对码）", (d, btn) -> {
                    d.dismiss();
                    shell.pushRemoteDevices(true);
                },
                "取消", (d, btn) -> d.dismiss(),
                false, false, null, null
        );
    }

    private LinearLayout buildDeviceRow(String title, String sub, int dotColor, boolean active,
                                        View.OnClickListener manageClick) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S2), dp(10), dp(Theme.S2), dp(10));
        row.setClickable(true);
        row.setFocusable(true);
        if (active) {
            row.setBackground(Drawables.round(Ui.alpha(t.accent, 0.12f), t.accent, dp(1), dp(Theme.R_BTN)));
        }
        View dot = new View(activity);
        dot.setBackground(Drawables.circle(dotColor, 0, 0));
        LinearLayout.LayoutParams dlp = Ui.llp(dp(10), dp(10));
        dlp.rightMargin = dp(10);
        row.addView(dot, dlp);

        LinearLayout textCol = Ui.column(activity);
        textCol.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary));
        textCol.addView(Ui.text(activity, sub, Theme.T_CAP, t.textSecondary));
        LinearLayout.LayoutParams tclp = Ui.llp(0, WRAP_CONTENT);
        tclp.weight = 1f;
        row.addView(textCol, tclp);

        if (active) {
            row.addView(Ui.pill(activity, t, "当前", Ui.TONE_OK), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        } else if (manageClick != null) {
            TextView m = Ui.pill(activity, t, "管理", Ui.TONE_NEUTRAL);
            m.setClickable(true);
            m.setOnClickListener(manageClick);
            row.addView(m, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        }
        return row;
    }

    private TextView stepLine(String no, String text, boolean done) {
        TextView line = Ui.text(activity, (done ? "✓ " : "○ ") + no + ". " + text,
                Theme.T_BODY, done ? t.textTertiary : t.textPrimary);
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(Theme.S1);
        line.setLayoutParams(lp);
        return line;
    }

    @Override
    void onAttach() {
        Motion.stagger(cards, 60L, 320L, dp(16));
        Motion.popIn(fab, 40L, 260L, 0.86f);
        refresh();
    }

    @Override
    void refresh() {
        updateDevicePill();
        if (loginShortcuts == null) return;
        loginShortcuts.refresh(host().qqAuthState(), host().containerRunning());
        refreshBotCards();
        refreshLoginHealthStrip();
    }

    private void addLoginHealthStrip(LinearLayout parent) {
        FrameLayout strip = Ui.card(activity, t);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3), dp(Theme.S2 + 2));
        strip.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout left = Ui.column(activity);
        left.addView(Ui.strong(activity, "监测中心", Theme.T_BODY, t.textPrimary));
        healthSummaryText = Ui.text(activity, "正在检测三端登录状态与网络出口…", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(2);
        left.addView(healthSummaryText, slp);
        LinearLayout.LayoutParams llp = Ui.llp(0, WRAP_CONTENT);
        llp.weight = 1f;
        row.addView(left, llp);

        healthScorePill = Ui.pill(activity, t, "读取中", Ui.TONE_NEUTRAL);
        LinearLayout.LayoutParams plp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        plp.leftMargin = dp(8);
        row.addView(healthScorePill, plp);

        strip.setClickable(true);
        strip.setFocusable(true);
        Ui.press(strip, 0.985f);
        strip.setOnClickListener(v -> shell.pushLoginHealth());

        LinearLayout.LayoutParams clp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        clp.bottomMargin = dp(Theme.S3);
        parent.addView(strip, clp);
    }

    private void refreshLoginHealthStrip() {
        if (healthSummaryText == null || healthScorePill == null) return;
        State qq = loginShortcuts.badge(null, BotRegistry.P_QQ);
        State bili = loginShortcuts.badge(null, BotRegistry.P_BILIBILI);
        State dy = loginShortcuts.badge(null, BotRegistry.P_DOUYIN);

        boolean proxyWarn;
        int score;
        String netBadge;
        if (RemoteBridge.isRemote() || BotRegistry.isRemoteMode()) {
            com.whaleonebot.remote.RemoteControlManager.RemoteSnapshot snap = loginShortcuts.remoteSnapshot();
            proxyWarn = snap != null && snap.netProxyHijack;
            score = snap == null || snap.keepAliveBadge.isEmpty() ? -1 : snap.keepAliveScore;
            netBadge = (snap == null || snap.netRiskBadge.isEmpty()) ? "远端待核" : snap.netRiskBadge;
        } else {
            NetworkRiskLogic.Report net = NetworkRiskDetector.inspect(activity);
            proxyWarn = net.isWarn();
            KeepAliveInspector.Summary ks = KeepAliveInspector.inspect(activity);
            score = ks.score;
            netBadge = net.badge;
        }

        String line = "QQ:" + qq.label + "  ·  B站:" + bili.label + "  ·  抖音:" + dy.label + "  ·  " + netBadge;
        if (!line.contentEquals(healthSummaryText.getText())) healthSummaryText.setText(line);

        boolean issue = qq.action || bili.action || dy.action;
        boolean warn = proxyWarn || score < 70 || issue;
        String pillText = proxyWarn ? "代理或 VPN" : issue ? "登录待处理"
                : score < 0 ? "保活待核" : "保活 " + score + "分";
        if (!pillText.contentEquals(healthScorePill.getText())) healthScorePill.setText(pillText);
        healthScorePill.setBackground(Drawables.round(
                warn ? t.ghostFill : Ui.alpha(t.accent, 0.16f),
                warn ? t.textSecondary : t.ghostStroke,
                dp(1), dp(Theme.R_PILL)));
        healthScorePill.setTextColor(warn ? t.textPrimary : t.toneStrong);
    }
}
