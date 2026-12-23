package com.whaleonebot.ui;

import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.whaleonebot.ContainerService;
import com.whaleonebot.remote.RemoteControlManager;
import com.whaleonebot.ui.LoginShortcutPolicy.State;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;
import static com.whaleonebot.ui.BotRegistry.*;

/** [layer: shell-android] 首页和监测中心共用。只读取状态、压入页面；不做登录或修复。 */
final class LoginShortcuts {
    private final AppShell shell;
    private final LinearLayout box;
    private final Map<String, Map<String, State>> badges = new HashMap<>();
    private final StringBuilder signature = new StringBuilder();
    private List<Target> shown = new ArrayList<>();
    private String device;
    private RemoteControlManager.RemoteSnapshot snapshot;

    LoginShortcuts(AppShell shell, LinearLayout parent) {
        this.shell = shell;
        box = Ui.column(shell.activity);
        box.setVisibility(View.GONE);
        parent.addView(box, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    /** 空串指本机，null 表示设备切换中、连接断开或快照不可用。 */
    private String currentDevice() {
        snapshot = null;
        if (!RemoteBridge.isRemote()) return BotRegistry.isRemoteMode() ? null : "";
        RemoteControlManager rm = RemoteBridge.mgr();
        if (rm == null || !BotRegistry.isRemoteMode()) return null;
        String peer = rm.activePeerId();
        if (peer == null || peer.isEmpty()) return null;
        RemoteControlManager.PeerStatus status = rm.statusOf(peer);
        RemoteControlManager.RemoteSnapshot s = rm.activeSnapshot();
        if (status == null || status.state != RemoteControlManager.ConnState.CONNECTED || s == null
                || !LoginShortcutPolicy.fresh(s.updatedAt, System.currentTimeMillis())) return null;
        snapshot = s;
        return peer;
    }

    RemoteControlManager.RemoteSnapshot remoteSnapshot() { return snapshot; }

    /** 监测页用同一轮只读结果做变化判断，不再为签名单独请求各账号状态。 */
    void appendSignature(StringBuilder sig) { sig.append(signature); }

    void refresh(QqAuthState qq, boolean contRun) {
        device = currentDevice();
        badges.clear();
        signature.setLength(0);
        signature.append("|device:").append(device);
        List<Target> next = new ArrayList<>();
        if (device != null) {
            Bot primary = BotRegistry.primary();
            boolean stopped = snapshot == null && ContainerService.isQqStoppedByUser();
            boolean live = contRun && !stopped && (snapshot != null ? snapshot.botRunning : ContainerService.botRunning());
            if (stopped && qq != null) qq = qq.forDisplay(false);
            for (Bot bot : BotRegistry.list()) {
                if (!bot.enabled) continue;
                boolean owner = primary != null && bot.id.equals(primary.id)
                        && (snapshot == null || bot.id.equals(snapshot.activeBotId));
                if (RuntimeSurfaces.builtin(bot)) readBindings(next, bot, owner, qq, live);
                // 抖音存储键只有 botId；多槽也只展示这台机器人的一份登录记录。
                if (bot.serves(P_DOUYIN)) {
                    DouyinSettings.SessionSummary dy = RemoteBridge.douyinSummary(shell.activity, bot.id);
                    signature.append("|dy:").append(dy.saved).append(':').append(dy.state).append(':').append(dy.lastCheckAt);
                    State state = LoginShortcutPolicy.douyin(dy.saved, dy.state);
                    if (snapshot != null && !dy.saved) state = State.UNKNOWN;
                    add(next, bot, P_DOUYIN, "", dy.uid, state, false);
                }
            }
        }
        // 刷新频率高，证据没变时保留触控、焦点和滚动位置。
        if (next.size() == shown.size()) {
            int i = 0;
            while (i < next.size() && next.get(i).same(shown.get(i))) i++;
            if (i == next.size()) return;
        }
        shown = next;
        box.removeAllViews();
        box.setVisibility(next.isEmpty() ? View.GONE : View.VISIBLE);
        for (Target target : next) {
            TextView button = Ui.button(shell.activity, shell.theme, target.label(), false);
            button.setOnClickListener(v -> open(target));
            LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            lp.bottomMargin = Ui.dp(shell.activity, Theme.S2);
            box.addView(button, lp);
        }
    }

    private void readBindings(List<Target> next, Bot bot, boolean owner, QqAuthState qq, boolean live) {
        JSONObject workers = null;
        for (Binding row : bot.bindings) {
            if (row.id.isEmpty() || !bot.serves(row.platform)) continue;
            if (BotRegistry.localQqSlot(bot, row)) {
                // 本机 QQ 只有一份状态，绝不复制给另一个机器人或外部 OneBot 账号。
                if (!owner) continue;
                owner = false;
                add(next, bot, P_QQ, row.id, qq == null ? "" : qq.uin, LoginShortcutPolicy.qq(qq, live), false);
            } else if (row.hostedBili()) {
                JSONObject s = RemoteBridge.biliStatus(bot.id, row.id);
                if (s != null) signature.append("|b:").append(s.optString("state")).append(':').append(s.optString("selfId"));
                State state = s == null ? State.UNKNOWN : LoginShortcutPolicy.bili(
                        s.optString("state"), row.accountId, s.optString("selfId"));
                add(next, bot, P_BILIBILI, row.id, row.accountId, state, false);
            } else if ((P_QQ.equals(row.platform) || P_BILIBILI.equals(row.platform))
                    && !row.accountId.isEmpty() && !row.httpUrl.isEmpty() && !row.wsUrl.isEmpty()
                    && BotRegistry.platformEnabled(bot.id, row.platform)) {
                if (workers == null) workers = RemoteBridge.bindingStatus(shell.activity, bot.id);
                add(next, bot, row.platform, row.id, row.accountId, external(workers, row), true);
            }
        }
    }

    private static State external(JSONObject workers, Binding row) {
        JSONArray entries = workers == null ? null : workers.optJSONArray("bindings");
        for (int i = 0; entries != null && i < entries.length(); i++) {
            JSONObject item = entries.optJSONObject(i);
            if (item == null || !row.id.equals(item.optString("id")) || !row.platform.equals(item.optString("platform"))
                    || !row.accountId.equals(item.optString("accountId"))) continue;
            return LoginShortcutPolicy.connection(item.optString("state"));
        }
        return State.UNKNOWN;
    }

    private void add(List<Target> next, Bot bot, String platform, String slot, String account, State state, boolean external) {
        // 远端 RPC 读的是最近记录，未提供逐项心跳年龄，不称为实时在线。
        if (snapshot != null && state == State.ONLINE) state = State.RECORD;
        signature.append('|').append(bot.id).append(':').append(bot.name).append(':').append(platform)
                .append(':').append(slot).append(':').append(account).append(':').append(state);
        record(bot.id, platform, state);
        record("", platform, state);
        if (state.action) next.add(new Target(device, bot, platform, slot, account, state, external));
    }

    private void record(String id, String platform, State state) {
        badges.computeIfAbsent(id, key -> new HashMap<>()).merge(platform, state, State::merge);
    }

    State badge(Bot bot, String platform) {
        if (device == null) return State.UNKNOWN;
        if (bot != null && (!bot.enabled || !bot.serves(platform))) return State.OFF;
        Map<String, State> states = badges.get(bot == null ? "" : bot.id);
        if (states != null && states.containsKey(platform)) return states.get(platform);
        return bot == null ? State.OFF : State.UNKNOWN;
    }

    private void open(Target target) {
        // 点击前重读并核对设备、机器人、槽位和账号；切换设备、删除、换绑或已恢复时不跳转。
        refresh(shell.host.qqAuthState(), shell.host.containerRunning());
        if (shown.stream().noneMatch(target::same)) {
            shell.host.toast("设备或登录状态已变化，请重新选择");
            return;
        }
        if (target.external) shell.externalAccount(target.botId, target.slot);
        else if (P_QQ.equals(target.platform)) shell.pushBotStart(target.botId);
        else if (P_BILIBILI.equals(target.platform)) shell.pushBiliAccounts(target.botId, "login:" + target.slot);
        else if (P_DOUYIN.equals(target.platform)) shell.pushDouyinPlatform(target.botId, "start");
    }

    private static final class Target {
        final String device, botId, name, platform, slot, account;
        final State state;
        final boolean external;

        Target(String device, Bot bot, String platform, String slot, String account, State state, boolean external) {
            this.device = device;
            this.botId = bot.id;
            this.name = bot.name == null || bot.name.isEmpty() ? bot.id : bot.name;
            this.platform = platform;
            this.slot = slot;
            this.account = account;
            this.state = state;
            this.external = external;
        }

        boolean same(Target t) {
            return device.equals(t.device) && botId.equals(t.botId) && name.equals(t.name) && platform.equals(t.platform)
                    && slot.equals(t.slot) && account.equals(t.account) && state == t.state && external == t.external;
        }

        String label() {
            String title = P_QQ.equals(platform) ? "QQ" : P_BILIBILI.equals(platform) ? "B 站" : "抖音";
            return name + " · " + title + (account.isEmpty() ? "" : " " + account)
                    + "\n" + state.label + " · " + (external ? "检查外部接入" : "打开登录页");
        }
    }
}
