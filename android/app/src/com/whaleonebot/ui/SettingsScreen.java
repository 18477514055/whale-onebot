package com.whaleonebot.ui;

import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;

import com.whaleonebot.BackgroundPolicy;
import com.whaleonebot.net.MirrorFetch;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 设置主页（2026-11-26 全面重做，对齐问答报告 Q7 / Q8）：
 * <ol>
 *   <li>顶部状态横幅：远程控制时高亮展示远端设备名并区分远端/本机作用范围，本机展示环境与机器人摘要；</li>
 *   <li>顶置主推卡：「一键部署向导」（选平台 → 环境核心 → 建档 → 大模型 Key → 登录启动，自动回到本页）；</li>
 *   <li>三大分组白底卡片（每项配专属矢量图标 + 实时状态摘要，彻底消灭全页重复齿轮/推子图标与平铺杂乱感）：
 *       ① 机器人与部署（机器人与核心 / 环境配置）
 *       ② 更新与数据（版本与国内镜像 / 备份中心 / 远程设备与配对）
 *       ③ 本机后台运行、外观与系统检查。</li>
 * </ol>
 */
final class SettingsScreen extends Screen {

    private TextView themeValue;

    SettingsScreen(AppShell shell) {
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

        col.addView(header("设置"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        final com.whaleonebot.remote.RemoteControlManager rm = com.whaleonebot.remote.RemoteControlManager.peek();
        final boolean remote = rm != null && rm.isRemote();

        // ---------------- 顶部作用域横幅（远程时醒目高亮防误操作） ----------------
        if (remote) {
            com.whaleonebot.remote.RemoteStore.PairedPeer peer = rm.activePeer();
            String peerName = peer == null ? "远端设备" : peer.displayName();
            LinearLayout banner = Ui.column(activity);
            banner.setBackground(Drawables.round(
                    Ui.alpha(t.accent, t.dark ? 0.20f : 0.10f),
                    t.accent, dp(1.2f), dp(Theme.R_CARD)));
            banner.setPadding(dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3), dp(Theme.S2 + 2));
            LinearLayout top = Ui.row(activity);
            top.addView(Ui.strong(activity, "正在远程设置：" + peerName, Theme.T_BODY, t.toneStrong),
                    new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            top.addView(Ui.pill(activity, t, "远端生效", Ui.TONE_OK));
            banner.addView(top, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            banner.addView(Ui.text(activity, "标有「远端」的设置将直接作用在远端手机；主题与设备配对始终仅作用于本机。",
                    Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
            col.addView(banner, topMargin(dp(Theme.S3)));
        }

        // ---------------- 顶置主推卡：一键部署向导 ----------------
        col.addView(buildWizardHeroCard(remote), topMargin(dp(Theme.S3)));

        // ---------------- 分组 1：机器人与部署 ----------------
        col.addView(groupLabel("全局资源与部署"));
        LinearLayout g1 = Ui.addCard(col, activity, t, 0);

        int providerCount = 0;
        try {
            org.json.JSONObject libView = AndroidModelLibrary.loadLibraryView(activity);
            org.json.JSONArray chs = libView == null ? null : libView.optJSONArray("channels");
            providerCount = chs == null ? 0 : chs.length();
        } catch (Throwable ignored) {}
        g1.addView(groupRow(
                IconView.TUNE,
                "全局模型库",
                "跨全部机器人共享服务商、模型与 API Key（全 App 统一管理）",
                providerCount > 0 ? (providerCount + " 个渠道") : "待配置",
                providerCount > 0 ? Ui.TONE_OK : Ui.TONE_WARN,
                v -> shell.pushModelLibrary()));

        g1.addView(Ui.divider(activity, t));
        g1.addView(groupRow(IconView.BOX, "全局扩展库",
                remote ? "请在目标设备上管理插件、MCP 和技能" : "集中配置插件、MCP 和技能，再由各机器人选用",
                remote ? "需在本机管理" : "本机", Ui.TONE_NEUTRAL,
                v -> shell.pushExtensionLibrary(null)));

        g1.addView(Ui.divider(activity, t));

        int botCount = BotRegistry.list().size();
        int freeCores = 0;
        for (CoreInventory.Instance c : BotRegistry.cores()) if (c.ownerId.isEmpty()) freeCores++;
        g1.addView(groupRow(
                IconView.CHAT,
                "机器人与核心",
                "管理 " + botCount + " 台机器人 · 空闲核心 " + freeCores + " 份",
                remote ? "远端" : (botCount + " 台"),
                remote ? Ui.TONE_OK : Ui.TONE_NEUTRAL,
                v -> shell.pushBotList()));

        g1.addView(Ui.divider(activity, t));

        boolean envReady = remote
                ? rm.activeSnapshot().setupEnv
                : QqClientInstaller.usable(new java.io.File(activity.getFilesDir(), "rootfs"));
        g1.addView(groupRow(
                IconView.CPU,
                "环境配置",
                remote ? "远端运行环境与 QQ 客户端（支持本机推 .deb）" : "底层运行环境与 Linux QQ 安装包",
                envReady ? "已就绪" : "待配置",
                envReady ? Ui.TONE_OK : Ui.TONE_WARN,
                v -> shell.pushEnv()));

        // ---------------- 分组 2：更新与数据 ----------------
        col.addView(groupLabel("更新与数据"));
        LinearLayout g2 = Ui.addCard(col, activity, t, 0);

        String prefMirror = MirrorFetch.preferredPrefix();
        String mirrorHint = prefMirror.isEmpty()
                ? "自动无 VPN 国内镜像路由 · App / 核心 / 部件"
                : ("当前优选镜像：" + shortHost(prefMirror) + " · 支持一键测速");
        g2.addView(groupRow(
                IconView.GLOBE,
                "版本与国内镜像",
                mirrorHint,
                remote ? "远端" : "镜像池",
                Ui.TONE_OK,
                v -> shell.pushVersion()));

        g2.addView(Ui.divider(activity, t));

        g2.addView(groupRow(
                IconView.SHIELD,
                "备份中心",
                remote ? "P2P 流式导出、恢复或维护远端机器人备份" : "导出、恢复或清理本机机器人数据备份",
                remote ? "远端" : null,
                Ui.TONE_OK,
                v -> shell.corePage("backups", null)));

        g2.addView(Ui.divider(activity, t));

        int peerCount = com.whaleonebot.remote.RemoteControlManager.get(activity).store().listPeers().size();
        g2.addView(groupRow(
                IconView.QR,
                "远程设备与配对",
                "已配对 " + peerCount + " 台设备 · 扫码直连与本机配对码",
                peerCount > 0 ? (peerCount + " 台") : "本机",
                Ui.TONE_NEUTRAL,
                v -> shell.pushRemoteDevices(false)));

        if (!remote && !BotRegistry.isRemoteMode()) addBackgroundSettings(col);
        else col.addView(Ui.text(activity, "后台运行与最近任务请在对应手机上设置。", Theme.T_CAP, t.textSecondary), topMargin(dp(Theme.S3)));
        col.addView(groupLabel("外观与系统检查"));
        LinearLayout g3 = Ui.addCard(col, activity, t, 0);

        themeValue = Ui.text(activity, "当前主题：" + t.name + "（仅作用于本机 App）", Theme.T_CAP, t.textSecondary);
        g3.addView(groupRowWithSub(
                IconView.PALETTE,
                "外观主题",
                themeValue,
                "本机",
                Ui.TONE_NEUTRAL,
                v -> shell.push(AppShell.P_THEME)));

        g3.addView(Ui.divider(activity, t));
        int kaScore = remote ? rm.activeSnapshot().keepAliveScore : KeepAliveInspector.inspect(activity).score;
        String kaBadge = remote ? (rm.activeSnapshot().netProxyHijack ? "代理或 VPN" : (kaScore + " 分"))
                : (kaScore + " 分");
        g3.addView(groupRow(
                IconView.SHIELD,
                "监测中心",
                "平台登录、故障档案、网络自检与保活设置",
                kaBadge,
                kaScore < 70 || (remote && rm.activeSnapshot().netProxyHijack) ? Ui.TONE_WARN : Ui.TONE_OK,
                v -> shell.pushLoginHealth()));
        if (!remote) {
            g3.addView(Ui.divider(activity, t));
            g3.addView(groupRow(
                    IconView.GLOBE,
                    "网络出口监控与代理配置",
                    "查看当前公网出口 IP、配置 HTTP/SOCKS5 应用层代理与 Android 分应用 VPN 透明代理指引",
                    readLocalProxyBadge(),
                    Ui.TONE_NEUTRAL,
                    v -> showNetworkProxyDialog()));
        }
        // 原「分组 4：高级与开发者维护」中的下载新核心/接入自定义核心已统一收敛至「机器人与核心」页（A24）
    }

    private FrameLayout buildWizardHeroCard(boolean remote) {
        FrameLayout card = new FrameLayout(activity);
        card.setBackground(Drawables.round(
                Ui.alpha(t.accent, t.dark ? 0.24f : 0.12f),
                t.accent, dp(1.2f), dp(Theme.R_CARD)));

        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3 + 2), dp(Theme.S3 + 2), dp(Theme.S3), dp(Theme.S3 + 2));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(t.accent, 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.WIZARD, t.onAccent),
                new FrameLayout.LayoutParams(dp(26), dp(26), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(48), dp(48)));

        LinearLayout txt = Ui.column(activity);
        LinearLayout.LayoutParams tlp = Ui.llp(0, WRAP_CONTENT);
        tlp.weight = 1f;
        tlp.leftMargin = dp(Theme.S3);
        tlp.rightMargin = dp(Theme.S2);

        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity, "一键部署向导", Theme.T_CARD, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        LinearLayout.LayoutParams plp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        plp.leftMargin = dp(8);
        head.addView(Ui.pill(activity, t, remote ? "远端可用" : "推荐", Ui.TONE_OK), plp);
        txt.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        txt.addView(Ui.text(activity,
                "选平台（QQ / B站 / 抖音测试版）→ 自动检测环境与核心 → 配模型 Key → 扫码上线",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
        row.addView(txt, tlp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.accent), Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(v -> shell.pushDeployWizard());
        return card;
    }

    private LinearLayout groupRow(int icon, String title, String sub,
                                  String pillText, int pillTone, View.OnClickListener click) {
        return groupRowWithSub(icon, title, Ui.text(activity, sub, Theme.T_CAP, t.textSecondary),
                pillText, pillTone, click);
    }

    private LinearLayout groupRowWithSub(int icon, String title, TextView subView,
                                         String pillText, int pillTone, View.OnClickListener click) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(Theme.S1 + 2), 0, dp(Theme.S1 + 2));
        row.setMinimumHeight(dp(Theme.TOUCH + 8));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.14f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, icon, t.accent),
                new FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(40), dp(40)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);

        LinearLayout titleRow = Ui.row(activity);
        titleRow.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        if (pillText != null && pillText.length() > 0) {
            LinearLayout.LayoutParams plp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            plp.leftMargin = dp(8);
            titleRow.addView(Ui.pill(activity, t, pillText, pillTone), plp);
        }
        box.addView(titleRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        box.addView(subView, topMargin(dp(3)));
        row.addView(box, blp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(18), dp(18)));
        row.setClickable(true);
        row.setFocusable(true);
        Ui.press(row, 0.985f);
        row.setOnClickListener(click);
        return row;
    }

    private void addBackgroundSettings(LinearLayout col) {
        col.addView(groupLabel("后台运行 · 本机"));
        LinearLayout card = Ui.addCard(col, activity, t, 0);
        TextView summary = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        Runnable update = () -> summary.setText(BackgroundPolicy.enabled(activity)
                ? "划掉任务卡后，允许的机器人继续运行。按 Home 不停止。系统仍可能限制后台运行。"
                : "划掉任务卡后全部停止。按 Home 或关闭开关本身不会停机。下方选择保留，重新开启后生效。");
        update.run();
        card.addView(groupSwitchRow(IconView.POWER, "本机后台运行", summary, BackgroundPolicy.enabled(activity), on -> {
            BackgroundPolicy.setEnabled(activity, on);
            update.run();
            return true;
        }));
        int count = 0;
        for (BotRegistry.Bot bot : BotRegistry.list()) {
            if (!BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind)) continue;
            count++;
            card.addView(Ui.divider(activity, t));
            card.addView(groupSwitchRow(IconView.CHAT, bot.name,
                    Ui.text(activity, "划卡后继续运行，不改变平台开关。", Theme.T_CAP, t.textSecondary),
                    BackgroundPolicy.botEnabled(activity, bot.id), on -> {
                        BackgroundPolicy.setBotEnabled(activity, bot.id, on);
                        return true;
                    }));
        }
        if (count == 0) card.addView(Ui.text(activity, "新建本机机器人后，可在这里单独设置。", Theme.T_CAP, t.textSecondary));
        card.addView(Ui.divider(activity, t));
        boolean restricted = android.os.Build.VERSION.SDK_INT >= 35;
        card.addView(groupSwitchRow(IconView.CPU, "开机恢复",
                Ui.text(activity, restricted ? "当前系统不支持开机启动此服务，请手动打开。"
                        : "需开启后台运行和自愈。仅尝试恢复上次运行的服务，不自动登录 QQ。", Theme.T_CAP, t.textSecondary),
                !restricted && BackgroundPolicy.bootEnabled(activity),
                restricted ? null : on -> BackgroundPolicy.setBootEnabled(activity, on)));
        card.addView(Ui.divider(activity, t));
        card.addView(groupSwitchRow(IconView.PALETTE, "隐藏最近任务卡",
                Ui.text(activity, "仅隐藏本机任务卡。前台通知保留，点击返回工作台；隐藏后请在应用内停止。", Theme.T_CAP, t.textSecondary),
                BackgroundPolicy.hidden(activity), on -> BackgroundPolicy.setHidden(activity, on)));
    }

    private interface Toggle { boolean change(boolean on); }

    private LinearLayout groupSwitchRow(int icon, String title, TextView subView, boolean checked, Toggle toggle) {
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, dp(Theme.S1 + 2), 0, dp(Theme.S1 + 2));
        row.setMinimumHeight(dp(Theme.TOUCH + 8));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.14f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, icon, t.accent),
                new FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(40), dp(40)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);

        box.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        box.addView(subView, topMargin(dp(3)));
        row.addView(box, blp);

        Switch sw = new Switch(activity);
        sw.setContentDescription(title + "，" + subView.getText());
        sw.setMinimumHeight(dp(Theme.TOUCH));
        sw.setMinimumWidth(dp(Theme.TOUCH));
        sw.setChecked(checked);
        row.addView(sw, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        if (toggle == null) {
            sw.setEnabled(false);
            return row;
        }
        sw.setOnCheckedChangeListener((button, on) -> {
            if (RemoteBridge.isRemote() || !toggle.change(on)) {
                sw.setChecked(!on);
                host().toast("未能更改本机设置，请检查系统限制后重试");
            }
            sw.setContentDescription(title + "，" + subView.getText());
        });
        row.setOnClickListener(v -> sw.performClick());
        return row;
    }

    private TextView groupLabel(String text) {
        TextView tv = Ui.text(activity, text, Theme.T_CAP, t.textTertiary);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setLetterSpacing(0.06f);
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(Theme.S4);
        lp.bottomMargin = dp(Theme.S1);
        tv.setLayoutParams(lp);
        return tv;
    }

    private LinearLayout.LayoutParams topMargin(int px) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = px;
        return lp;
    }

    private static String shortHost(String url) {
        try {
            String h = new java.net.URL(url).getHost();
            return h == null || h.isEmpty() ? url : h;
        } catch (Throwable ignored) {
            return url;
        }
    }

    private String readLocalProxyBadge() {
        try {
            java.io.File cfgFile = new java.io.File(activity.getFilesDir(), "rootfs/agent/data/config.json");
            if (cfgFile.isFile()) {
                String txt = new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), java.nio.charset.StandardCharsets.UTF_8);
                org.json.JSONObject obj = new org.json.JSONObject(txt);
                org.json.JSONObject net = obj.optJSONObject("network");
                if (net != null && net.optBoolean("proxyEnabled", false) && !net.optString("proxyUrl", "").isEmpty()) {
                    return "代理已开";
                }
            }
        } catch (Throwable ignored) {}
        return "直连";
    }

    private void showNetworkProxyDialog() {
        final java.io.File cfgFile = new java.io.File(activity.getFilesDir(), "rootfs/agent/data/config.json");
        final java.io.File egressFile = new java.io.File(activity.getFilesDir(), "rootfs/opt/whale/qq-state/egress.json");
        boolean initEnabled = false;
        String initUrl = "";
        String egressInfo = "待首次在线观测";
        try {
            if (cfgFile.isFile()) {
                org.json.JSONObject obj = new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), java.nio.charset.StandardCharsets.UTF_8));
                org.json.JSONObject net = obj.optJSONObject("network");
                if (net != null) {
                    initEnabled = net.optBoolean("proxyEnabled", false);
                    initUrl = net.optString("proxyUrl", "");
                }
            }
            if (egressFile.isFile()) {
                org.json.JSONObject eg = new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(egressFile.toPath()), java.nio.charset.StandardCharsets.UTF_8));
                String cur = eg.optString("currentIp", "");
                String login = eg.optString("loginIp", "");
                if (!cur.isEmpty()) {
                    egressInfo = cur + (!login.isEmpty() && !login.equals(cur) ? "（登录时：" + login + "，已变动）" : "（稳定）");
                }
            }
        } catch (Throwable ignored) {}

        LinearLayout box = Ui.column(activity);
        int pad = dp(16);
        box.setPadding(pad, dp(10), pad, dp(4));
        box.addView(Ui.text(activity, "当前公网出口 IP：" + egressInfo, Theme.T_CAP, t.textPrimary));

        final Switch sw = new Switch(activity);
        sw.setText("启用应用层代理（覆盖 Web CGI 与出口观测）");
        sw.setChecked(initEnabled);
        box.addView(sw, topMargin(dp(10)));

        final android.widget.EditText urlInput = new android.widget.EditText(activity);
        urlInput.setHint("http://127.0.0.1:7890 或 socks5://127.0.0.1:1080");
        urlInput.setText(initUrl);
        urlInput.setSingleLine(true);
        box.addView(urlInput, topMargin(dp(8)));

        box.addView(Ui.text(activity,
                "【Android 全流量透明代理指引】\n"
                + "• 腾讯官方 wrapper.node 长连接走底层 Socket，优先直接使用手机 Wi-Fi / 运营商直连（与手机 QQ 同城同出口最稳）；\n"
                + "• 如需指定固定出口，请在 Clash / v2rayNG / sing-box 中开启「分应用代理（仅代理 Whale OneBot）」并锁定固定节点，切勿开启高频自动换节点。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(10)));

        new android.app.AlertDialog.Builder(activity)
                .setTitle("网络出口监控与代理配置")
                .setView(box)
                .setPositiveButton("保存", (d, w) -> {
                    try {
                        String u = urlInput.getText().toString().trim();
                        boolean en = sw.isChecked() && !u.isEmpty();
                        if (en && !u.startsWith("http://") && !u.startsWith("https://") && !u.startsWith("socks5://") && !u.startsWith("socks5h://")) {
                            host().toast("代理地址需以 http://、https:// 或 socks5:// 开头");
                            return;
                        }
                        org.json.JSONObject obj = cfgFile.isFile()
                                ? new org.json.JSONObject(new String(java.nio.file.Files.readAllBytes(cfgFile.toPath()), java.nio.charset.StandardCharsets.UTF_8))
                                : new org.json.JSONObject();
                        org.json.JSONObject net = obj.optJSONObject("network");
                        if (net == null) net = new org.json.JSONObject();
                        net.put("proxyEnabled", en);
                        net.put("proxyUrl", u);
                        obj.put("network", net);
                        if (cfgFile.getParentFile() != null) cfgFile.getParentFile().mkdirs();
                        java.nio.file.Files.write(cfgFile.toPath(), (obj.toString(2) + "\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
                        host().toast(en ? "已保存应用层代理配置" : "已切换为直连出口");
                        build();
                    } catch (Throwable ex) {
                        host().toast("保存失败：" + ex.getMessage());
                    }
                })
                .setNegativeButton("取消", null)
                .show();
    }

    @Override
    void refresh() {
        super.refresh();
        if (themeValue == null) return;
        String want = "当前主题：" + shell.theme.name + "（仅作用于本机 App）";
        if (!want.equals(themeValue.getText().toString())) themeValue.setText(want);
    }
}
