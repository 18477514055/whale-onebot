package com.whaleonebot.ui;

import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * 机器人列表页：<b>设置 → 机器人</b>。
 *
 * <p>为什么单独一页：V1 的机器人与平台是多对多（见 {@link BotRegistry}），
 * 所以「管理机器人」必须有一层<b>与具体平台无关</b>的位置 —— 就是这里。
 * 平台页（QQ）只负责「启动 + 配置」，不再兼任机器人列表。
 *
 * <p>数据一律来自 {@link BotRegistry#list()}：本页不缓存、不自己造数据，
 * 每次 {@code build()} 重新读一遍，所以「新建后返回」看到的必然是最新列表。
 * 每行 = 名字 + 平台徽标（{@link BotRegistry#PLATFORM_LABEL}）+ 运行端类型；点击 → {@code shell.pushBot(id)}。
 *
 * <p>动效：本页不写任何入场动画（整页过渡只由 {@link Motion} 在 AppShell 里执行），
 * 只有 {@link Ui#press} 的按下反馈。
 */
final class BotListScreen extends Screen {

    private boolean coresExpanded;

    BotListScreen(AppShell shell) {
        super(shell);
    }

    @Override
    void build() {
        root.removeAllViews();
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setClipChildren(false);
        root.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        LinearLayout col = Ui.column(activity);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), dp(Theme.S4));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        col.addView(header("机器人与核心"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        TextView crumb = Ui.text(activity, RemoteBridge.isRemote() ? "远程主控 / 机器人与核心" : "设置 / 机器人与核心", Theme.T_CAP, t.textTertiary);
        LinearLayout.LayoutParams clp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        clp.topMargin = dp(Theme.S1);
        col.addView(crumb, clp);

        if (RemoteBridge.isRemote()) {
            com.whaleonebot.remote.RemoteControlManager rm = RemoteBridge.mgr();
            com.whaleonebot.remote.RemoteStore.PairedPeer peer = rm == null ? null : rm.activePeer();
            com.whaleonebot.remote.RemoteControlManager.RemoteSnapshot snap = rm == null ? null : rm.activeSnapshot();
            String hOs = snap == null ? "" : snap.remoteHostOs;
            String osTag = "linux".equalsIgnoreCase(hOs) ? "🐧 Linux/WSL2 节点"
                    : ("windows".equalsIgnoreCase(hOs) ? "🪟 Windows 节点" : "📱 远端手机");
            LinearLayout rBanner = Ui.addCard(col, activity, t, Theme.S2);
            rBanner.addView(Ui.strong(activity, osTag + " · " + (peer == null ? "远端" : peer.displayName()), Theme.T_BODY, t.toneStrong));
            rBanner.addView(Ui.text(activity,
                    ("linux".equalsIgnoreCase(hOs) || "windows".equalsIgnoreCase(hOs))
                            ? "可在手机上直接为该桌面/服务器节点新建或切换活跃机器人、安装 QQ、调整全量配置。"
                            : "正在管理该已配对手机上的机器人与核心库存，支持远程下载核心、补装插件与建机。",
                    Theme.T_CAP, t.textSecondary), marginTop(Theme.S1));
            if ("linux".equalsIgnoreCase(hOs) && snap != null && !snap.doctorJson.isEmpty()) {
                TextView docBtn = Ui.button(activity, t, "查看 Linux 5 项开机自检（whale doctor）", false);
                final String rawDoc = snap.doctorJson;
                docBtn.setOnClickListener(v -> {
                    try {
                        org.json.JSONObject jo = new org.json.JSONObject(rawDoc);
                        org.json.JSONArray arr = jo.optJSONArray("checks");
                        StringBuilder sb = new StringBuilder("总评：").append(jo.optString("overall", "unknown").toUpperCase()).append("\n\n");
                        if (arr != null) for (int i = 0; i < arr.length(); i++) {
                            org.json.JSONObject it = arr.optJSONObject(i);
                            if (it != null) sb.append(it.optString("name")).append("：").append(it.optString("status")).append("\n  ").append(it.optString("detail")).append("\n");
                        }
                        PromptSheet.showConfirm(activity, "Linux 宿主机 5 项自检", sb.toString().trim(), "关闭", null, "");
                    } catch (Throwable ex) {
                        host().toast("自检解析失败");
                    }
                });
                rBanner.addView(docBtn, marginTop(Theme.S2));
            }
        }

        // 1. 机器人列表优先置顶（主角先行）
        List<BotRegistry.Bot> bots = BotRegistry.list();
        if (bots == null) bots = new ArrayList<BotRegistry.Bot>();

        if (bots.isEmpty()) {
            LinearLayout.LayoutParams elp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            elp.topMargin = dp(Theme.S3);
            col.addView(emptyCard(), elp);
        } else {
            col.addView(sectionLabel("全部机器人 · " + bots.size()), labelLp(Theme.S3));
            for (int i = 0; i < bots.size(); i++) {
                LinearLayout.LayoutParams rlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
                if (i > 0) rlp.topMargin = dp(Theme.S2);
                col.addView(botCard(bots.get(i)), rlp);
            }
        }

        // 快捷操作行：一键部署向导 + 手动新建机器人
        LinearLayout quickBar = Ui.row(activity);
        TextView wizBtn = Ui.button(activity, t, "一键部署向导", true);
        wizBtn.setOnClickListener(v -> shell.pushDeployWizard());
        TextView newBtn = Ui.button(activity, t, "手动新建机器人", false);
        newBtn.setOnClickListener(v -> shell.pushNewBot());
        quickBar.addView(wizBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams nlp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        nlp.leftMargin = dp(Theme.S2);
        quickBar.addView(newBtn, nlp);
        col.addView(quickBar, marginTop(Theme.S3));

        // 2. 核心库存收纳进可折叠白底卡片（默认空闲为 0 时自动展开，有机器人且有核心时紧凑折叠）
        java.util.List<CoreInventory.Instance> cores = BotRegistry.cores();
        int free = 0;
        for (CoreInventory.Instance c : cores) if (c.ownerId.isEmpty()) free++;
        boolean showCoreDetails = coresExpanded || cores.isEmpty();

        col.addView(sectionLabel("核心库存"), labelLp(Theme.S4));
        LinearLayout coreCard = Ui.addCard(col, activity, t, 0);
        LinearLayout coreHead = Ui.row(activity);
        coreHead.addView(Ui.strong(activity, "已安装核心 · " + cores.size() + " 份", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        coreHead.addView(Ui.pill(activity, t, "空闲 " + free + " 份", free > 0 ? Ui.TONE_OK : Ui.TONE_WARN));
        coreCard.addView(coreHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (cores.isEmpty()) {
            coreCard.addView(Ui.text(activity, "当前还没有核心，请先下载内置核心或接入自定义核心。",
                    Theme.T_BODY, t.textSecondary), marginTop(Theme.S2));
        } else if (showCoreDetails) {
            for (int i = 0; i < cores.size(); i++) {
                coreCard.addView(Ui.divider(activity, t));
                coreCard.addView(coreRow(cores.get(i)), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            }
        } else {
            coreCard.addView(Ui.text(activity, "已折叠核心明细，点击下方按钮可查看每份核心及各平台插件状态。",
                    Theme.T_CAP, t.textSecondary), marginTop(Theme.S1));
        }
        coreCard.addView(Ui.divider(activity, t));
        LinearLayout coreActions = Ui.row(activity);
        TextView dlBtn = Ui.button(activity, t, "下载新核心", false);
        dlBtn.setOnClickListener(v -> shell.corePage("download", null));
        TextView customBtn = Ui.button(activity, t, "接入自定义核心", false);
        customBtn.setOnClickListener(v -> shell.corePage("custom", null));
        LinearLayout.LayoutParams a1 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        LinearLayout.LayoutParams a2 = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f);
        a2.leftMargin = dp(Theme.S2);
        coreActions.addView(dlBtn, a1);
        coreActions.addView(customBtn, a2);
        coreCard.addView(coreActions, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (!cores.isEmpty()) {
            TextView foldBtn = Ui.button(activity, t, showCoreDetails ? "收起核心明细" : ("展开全部 " + cores.size() + " 份核心"), false);
            foldBtn.setOnClickListener(v -> {
                coresExpanded = !showCoreDetails;
                build();
            });
            coreCard.addView(foldBtn, marginTop(Theme.S2));
        }

        TextView note = Ui.text(activity,
                "平台登录与白名单请回首页进入对应平台（QQ / bilibili / 抖音测试版）配置。",
                Theme.T_CAP, t.textTertiary);
        note.setLineSpacing(dp(3), 1f);
        LinearLayout.LayoutParams tlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        tlp.topMargin = dp(Theme.S3);
        col.addView(note, tlp);
    }

    private void control(LinearLayout col,String label,boolean primary,Runnable run){TextView b=Ui.button(activity,t,label,primary);b.setMinimumHeight(dp(Theme.TOUCH));b.setOnClickListener(v->run.run());col.addView(b,marginTop(Theme.S2));}

    /** 本机核心列表行：主标题=归属机器人名或「空闲核心」，次行=类型·版本·短ID，下方直出平台插件状态胶囊。 */
    private View coreRow(final CoreInventory.Instance c) {
        boolean isFree = c.ownerId == null || c.ownerId.isEmpty();
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(Theme.S1), 0, dp(Theme.S1));
        row.setMinimumHeight(dp(Theme.TOUCH));

        LinearLayout left = Ui.column(activity);
        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity, Ui.coreDisplayTitle(c), Theme.T_BODY, t.textPrimary));
        LinearLayout.LayoutParams badgeLp = new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT);
        badgeLp.leftMargin = dp(Theme.S1);
        head.addView(Ui.pill(activity, t, isFree ? "空闲" : "使用中", isFree ? Ui.TONE_NEUTRAL : Ui.TONE_OK), badgeLp);
        left.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        left.addView(Ui.text(activity, Ui.coreMetaLine(c), Theme.T_CAP, t.textSecondary), marginTop(4));

        List<String> ps = CoreManagerScreen.platforms(c);
        if (!ps.isEmpty() && CoreManagerScreen.managed(c) && !RemoteBridge.isRemote()) {
            LinearLayout chips = Ui.row(activity);
            java.io.File active = null;
            try { active = com.whaleonebot.install.CoreInstaller.active(activity.getFilesDir(), c.id); }
            catch (Exception ignored) { }
            for (int i = 0; i < ps.size(); i++) {
                String plat = ps.get(i);
                boolean ok = active != null && (new java.io.File(active, "src/platform-bridges/" + plat + "/index.mjs").isFile() || new java.io.File(active, "src/platform-modules/" + plat + "/.bot-module.json").isFile());
                TextView chip = Ui.pill(activity, t,
                        BotRegistry.PLATFORM_LABEL(plat) + (ok ? " 已装" : " 待装"),
                        ok ? Ui.TONE_OK : Ui.TONE_WARN);
                LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT);
                if (i > 0) clp.leftMargin = dp(6);
                chips.addView(chip, clp);
            }
            left.addView(chips, marginTop(6));
        }

        row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(18), dp(18)));
        row.setClickable(true);
        row.setFocusable(true);
        Ui.press(row, 0.985f);
        row.setOnClickListener(v -> shell.corePage("instance", c.id));
        return row;
    }

    // ------------------------------------------------------------------ 一行机器人

    /**
     * 一张机器人卡：图标块 + 名字 + 运行端类型（右上角）+ 平台徽标行 + 箭头。
     * 整张卡可点，进该机器人的详情页。
     */
    private View botCard(final BotRegistry.Bot b) {
        if (b == null) return new View(activity);

        FrameLayout card = Ui.card(activity, t);

        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.CHAT, t.accent),
                new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(46), dp(46)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(nameLine(b), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        for (BotRegistry.Binding binding : b.bindings) {
            box.addView(Ui.strong(activity, binding.label(), Theme.T_BODY, t.textPrimary), marginTop(Theme.S2));
            box.addView(Ui.text(activity, binding.detail(), Theme.T_BODY, t.textSecondary));
        }
        row.addView(box, blp);

        IconView chev = new IconView(activity, IconView.CHEV_R, t.textTertiary);
        row.addView(chev, Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                shell.pushBot(b.id);
            }
        });
        return card;
    }

    /** 第一行：名字（占满剩余宽度）+ 运行端类型胶囊。 */
    private View nameLine(BotRegistry.Bot b) {
        LinearLayout line = Ui.row(activity);

        TextView name = Ui.strong(activity, b.name == null ? "未命名机器人" : b.name,
                Theme.T_CARD, t.textPrimary);
        LinearLayout.LayoutParams nlp = new LinearLayout.LayoutParams(0, WRAP_CONTENT);
        nlp.weight = 1f;
        nlp.rightMargin = dp(Theme.S1);
        line.addView(name, nlp);

        line.addView(runtimePill(b), new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT));
        return line;
    }

    /**
     * 运行端类型（内置 / 自定义）。只读注册表里的 {@code runtimeKind}，不猜。
     * 认不出的取值照样显示原文，免得以后加新类型时界面变成空白。
     */
    private TextView runtimePill(BotRegistry.Bot b) {
        String kind = b == null ? null : b.runtimeKind;
        String label;
        if ("builtin".equals(kind)) {
            label = "内置运行端";
        } else if ("custom".equals(kind)) {
            label = "自定义运行端";
        } else if (kind != null && kind.length() > 0) {
            label = kind;
        } else {
            label = "运行端未设置";
        }

        TextView pill = Ui.text(activity, label, Theme.T_CAP, t.textSecondary);
        pill.setTypeface(Typeface.DEFAULT_BOLD);
        pill.setLetterSpacing(0.02f);
        pill.setPadding(dp(10), dp(4), dp(10), dp(4));
        pill.setBackground(Drawables.round(t.ghostFill, t.ghostStroke, dp(1), dp(Theme.R_PILL)));
        return pill;
    }

    /** 第二行：平台徽标（名字取自注册表的 PLATFORM_LABEL；多平台时横向可滚）。 */
    private View platformLine(BotRegistry.Bot b) {
        List<String> platforms = b == null ? null : b.platforms;
        if (platforms == null || platforms.isEmpty()) {
            return Ui.text(activity, "未绑定平台", Theme.T_CAP, t.textTertiary);
        }

        HorizontalScrollView hs = new HorizontalScrollView(activity);
        hs.setHorizontalScrollBarEnabled(false);
        hs.setClipToPadding(false);

        LinearLayout chips = Ui.row(activity);
        for (int i = 0; i < platforms.size(); i++) {
            String id = platforms.get(i);
            if (id == null || id.length() == 0) continue;
            TextView chip = Ui.text(activity, BotRegistry.PLATFORM_LABEL(id), Theme.T_CAP, t.onAccent);
            chip.setTypeface(Typeface.DEFAULT_BOLD);
            chip.setPadding(dp(10), dp(4), dp(10), dp(4));
            chip.setGravity(Gravity.CENTER);
            chip.setBackground(Drawables.round(t.accent, 0, 0, dp(Theme.R_PILL)));
            LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT);
            if (chips.getChildCount() > 0) clp.leftMargin = dp(6);
            chips.addView(chip, clp);
        }
        hs.addView(chips, new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT));
        return hs;
    }

    // ------------------------------------------------------------------ 空态

    private View emptyCard() {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout box = Ui.column(activity);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setPadding(dp(Theme.S3 + 2), dp(Theme.S4), dp(Theme.S3 + 2), dp(Theme.S4));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.CHAT, t.accent),
                new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        box.addView(tile, Ui.llp(dp(52), dp(52)));

        TextView title = Ui.strong(activity, "还没有机器人", Theme.T_CARD, t.textPrimary);
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams tlp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        tlp.topMargin = dp(Theme.S3);
        box.addView(title, tlp);

        TextView sub = Ui.text(activity,
                "点击上方「新建机器人」开始。",
                Theme.T_CAP, t.textSecondary);
        sub.setGravity(Gravity.CENTER);
        sub.setLineSpacing(dp(3), 1f);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(Theme.S2);
        box.addView(sub, slp);

        card.addView(box, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        return card;
    }

    // ------------------------------------------------------------------ 小工具

    private TextView sectionLabel(String text) {
        TextView v = Ui.text(activity, text, Theme.T_CAP, t.textSecondary);
        v.setTypeface(Typeface.DEFAULT_BOLD);
        v.setLetterSpacing(0.08f);
        return v;
    }

    private LinearLayout.LayoutParams labelLp(int topMargin) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(topMargin);
        lp.bottomMargin = dp(Theme.S2);
        return lp;
    }

    private LinearLayout.LayoutParams marginTop(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(top);
        return lp;
    }
}
