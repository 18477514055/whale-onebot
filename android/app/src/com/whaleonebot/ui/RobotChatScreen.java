package com.whaleonebot.ui;

import android.app.Dialog;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.os.PersistableBundle;
import android.text.InputType;
import android.text.TextUtils;
import android.text.format.DateUtils;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.ArrayAdapter;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import com.whaleonebot.ContainerService;
import com.whaleonebot.remote.RemoteControlManager;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** 本机本体聊天室；与平台消息看板、配对设备控制及绑定进程完全分开。 */
final class RobotChatScreen extends Screen {
    private final String botId;
    private final BotRegistry.Bot bot;
    private final BotRegistry.Bot openingPrimary;
    private final List<View> controls = new ArrayList<>();
    private LinearLayout feed, listBar, roomBar, dock;
    private TextView roomTitle;
    private int oldInputMode, listScrollY;
    private boolean inRoom;
    private Dialog settings;
    private View sending;
    private ScrollView scroll;
    private TextView status;
    private EditText editor;
    private Spinner permission;
    private Dialog pairing;
    private RoomClient.Page page;
    private boolean busy, taskMode;
    private volatile int generation;
    private String pendingText, pendingPermission, requestId;

    RobotChatScreen(AppShell shell, String botId) {
        super(shell);
        this.botId = botId;
        bot = BotRegistry.get(botId);
        openingPrimary = BotRegistry.primary();
    }

    @Override void build() {
        LinearLayout column = Ui.column(activity);
        root.addView(column, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        listBar = Ui.row(activity);
        listBar.setPadding(dp(16), dp(12), dp(16), dp(4));
        listBar.addView(header("聊天室"), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        TextView reload = Ui.button(activity, t, "刷新", false);
        reload.setOnClickListener(v -> { if (!busy) load(currentRoom()); });
        listBar.addView(reload);
        column.addView(listBar);
        roomBar = Ui.row(activity);
        roomBar.setPadding(dp(8), dp(8), dp(8), dp(8));
        roomBar.setBackgroundColor(t.cardFill);
        roomBar.addView(navButton(IconView.CHEV_L, "返回聊天室列表", () -> shell.handleBack()));
        roomTitle = Ui.strong(activity, "", Theme.T_CARD, t.textPrimary);
        roomTitle.setMaxLines(1);
        roomTitle.setEllipsize(TextUtils.TruncateAt.END);
        roomTitle.setGravity(Gravity.CENTER);
        roomTitle.setAccessibilityHeading(true);
        roomBar.addView(roomTitle, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        roomBar.addView(navButton(IconView.TUNE, "聊天室设置", this::roomSettings));
        roomBar.setVisibility(View.GONE);
        column.addView(roomBar);
        status = Ui.text(activity, "", Theme.T_CAP, t.textSecondary);
        status.setGravity(Gravity.CENTER);
        status.setPadding(dp(16), dp(6), dp(16), dp(6));
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        column.addView(status);
        scroll = new ScrollView(activity);
        scroll.setScrollContainer(true);
        scroll.setClipToPadding(false);
        feed = Ui.column(activity);
        feed.setPadding(dp(16), 0, dp(16), dp(16));
        scroll.addView(feed);
        column.addView(scroll, new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1));
        dock = Ui.column(activity);
        dock.setBackgroundColor(t.cardFill);
        dock.setPadding(dp(12), dp(8), dp(12), dp(10));
        dock.setVisibility(View.GONE);
        column.addView(dock, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        scroll.addOnLayoutChangeListener((v,l,y,r,b,ol,oy,or,ob) -> {
            int oldHeight = ob - oy;
            if (inRoom && oldHeight > b-y && feed.getHeight()-scroll.getScrollY() <= oldHeight+dp(24)) {
                followLatest();
            }
        });
        root.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View v) { }
            @Override public void onViewDetachedFromWindow(View v) { generation++; clear(); }
        });
    }

    @Override void onAttach() {
        oldInputMode = activity.getWindow().getAttributes().softInputMode;
        load("");
    }

    private FrameLayout navButton(int icon, String label, Runnable action) {
        FrameLayout hit = new FrameLayout(activity);
        hit.setLayoutParams(Ui.llp(dp(Theme.TOUCH), dp(Theme.TOUCH)));
        hit.addView(new IconView(activity, icon, t.textPrimary), new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        hit.setContentDescription(label);
        hit.setFocusable(true);
        hit.setOnClickListener(v -> action.run());
        Ui.press(hit, .92f);
        return hit;
    }

    private void followLatest() {
        positionAfterLayout(-1);
    }

    private void positionAfterLayout(int y) {
        final int expected = generation;
        scroll.getViewTreeObserver().addOnPreDrawListener(new android.view.ViewTreeObserver.OnPreDrawListener() {
            @Override public boolean onPreDraw() {
                scroll.getViewTreeObserver().removeOnPreDrawListener(this);
                if (generation == expected && (y >= 0 || inRoom)) scroll.scrollTo(0, y < 0 ? feed.getHeight() : y);
                return true;
            }
        });
    }

    private void showConversation(RoomClient.Room room) {
        boolean open = room != null;
        if (open != inRoom) {
            if (!open && editor != null && editor.getWindowToken() != null) {
                InputMethodManager ime = activity.getSystemService(InputMethodManager.class);
                if (ime != null) ime.hideSoftInputFromWindow(editor.getWindowToken(), 0);
            }
            if (open) listScrollY = scroll.getScrollY();
            WindowManager.LayoutParams attrs = activity.getWindow().getAttributes();
            attrs.softInputMode = open ? (oldInputMode & ~WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST)
                    | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE : oldInputMode;
            activity.getWindow().setAttributes(attrs);
        }
        inRoom = open;
        listBar.setVisibility(open ? View.GONE : View.VISIBLE);
        roomBar.setVisibility(open ? View.VISIBLE : View.GONE);
        roomTitle.setText(open ? room.title : "");
        dock.removeAllViews();
        dock.setVisibility(open ? View.VISIBLE : View.GONE);
        status.setVisibility(View.VISIBLE);
    }

    private boolean local() {
        RemoteControlManager remote = RemoteControlManager.peek();
        return !BotRegistry.isRemoteMode() && remote != null && !remote.isRemote()
                && openingPrimary != null && openingPrimary == BotRegistry.primary()
                && bot != null && botId.equals(bot.id) && bot == BotRegistry.get(botId) && bot.enabled
                && BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind);
    }

    @Override void refresh() {
        super.refresh();
        if ((page != null || busy) && !local()) unavailable();
    }

    private void unavailable() {
        generation++;
        clear();
        status.setText("本机身份或主机器人已变化。请切回本机，重新选择已启动的内置机器人。");
    }

    private String currentRoom() { return page == null || page.room == null ? "" : page.room.id; }
    private String draft() { return editor == null ? "" : editor.getText().toString(); }
    @Override boolean hasUnsavedChanges() { return !draft().trim().isEmpty(); }

    @Override boolean handleBack() {
        if (hasUnsavedChanges()) {
            PromptSheet.confirm(activity, t, "放弃草稿？", "返回后不会保留未发送的内容。", "放弃草稿", true,
                    () -> { if (editor != null) editor.setText(""); shell.handleBack(); });
            return true;
        }
        if (!currentRoom().isEmpty()) {
            generation++;
            clear();
            load("");
            return true;
        }
        generation++;
        return false;
    }

    private void clear() {
        if (settings != null) settings.dismiss();
        settings = null;
        showConversation(null);
        if (pairing != null) pairing.dismiss();
        pairing = null;
        busy = taskMode = false;
        page = null;
        pendingText = pendingPermission = requestId = null;
        if (editor != null) editor.setText("");
        editor = null;
        permission = null;
        sending = null;
        controls.clear();
        feed.removeAllViews();
    }

    private void load(String room) { request(room, "", null, "正在读取聊天室…"); }

    private void request(String room, String suffix, Map<String, Object> body, String progress) {
        request(room, suffix, body, progress, null);
    }

    private void request(String room, String suffix, Map<String, Object> body, String progress, BotRegistry.Bot speaker) {
        if (busy) return;
        if (!local() || !botId.equals(shell.currentBotId())) { unavailable(); return; }
        if (("/invite".equals(suffix) || "/revoke".equals(suffix))
                && (page == null || page.room == null || page.room.joined || !currentRoom().equals(room))) return;
        final int ticket = ++generation;
        final String expected = page == null ? "" : page.scope;
        final RoomClient.Room source = page == null ? null : page.room;
        busy = true;
        for (View v : controls) Ui.enabled(v, false);
        status.setVisibility(View.VISIBLE);
        status.setText(progress);
        new Thread(() -> {
            RoomClient.Page result = null;
            boolean reset = false;
            String problem = "本体未响应。请检查核心是否已启动，刷新后核对结果。";
            try {
                RoomClient.Target target = RoomClient.target(activity.getFilesDir(), bot);
                RoomClient.Target other = speaker == null ? null : RoomClient.target(activity.getFilesDir(), speaker);
                RoomClient.Guard active = () -> ticket == generation && local()
                        && target.stillBound(activity.getFilesDir(), bot)
                        && (other == null || other.stillBound(activity.getFilesDir(), speaker));
                RoomClient api = RoomClient.open(target, expected, active);
                if ("/invite".equals(suffix)) {
                    RoomClient.Invitation invite = api.invite(room, body);
                    activity.runOnUiThread(() -> {
                        if (ticket != generation || activity.isFinishing() || activity.isDestroyed()) return;
                        if (!local() || !botId.equals(shell.currentBotId())) { unavailable(); return; }
                        busy = false;
                        for (View v : controls) Ui.enabled(v, true);
                        status.setText("邀请已生成。来宾加入后请刷新话题。");
                        showInvitation(invite);
                    });
                    return;
                }
                if (other != null) {
                    RoomClient.Guard selected = () -> active.active() && speaker != bot && other.id.equals(speaker.id);
                    result = api.turn(source, RoomClient.open(other, "", selected));
                } else result = api.fetch(room, suffix, body);
            } catch (RoomClient.Changed changed) {
                reset = true;
                problem = "未能核验本机核心，或核心已重启。请启动所选本体后刷新列表。";
            } catch (RoomClient.Rejected rejected) {
                reset = rejected.code == 401 || rejected.code == 403 || rejected.code == 404;
                problem = rejected.hint(suffix);
            } catch (Exception ignored) { /* Do not show transport bodies, paths, keys or parser errors. */ }
            final RoomClient.Page next = result;
            final boolean invalidate = reset && speaker == null;
            final String error = speaker == null ? problem
                    : "接话未确认。请核对两台本机核心、末条回复和成员状态后刷新。疑似敏感内容不会转发，未自动重试。";
            activity.runOnUiThread(() -> {
                if (ticket != generation || activity.isFinishing() || activity.isDestroyed()) return;
                if (!local() || !botId.equals(shell.currentBotId())) { unavailable(); return; }
                busy = false;
                if (next == null) {
                    if (sending != null) {
                        feed.removeView(sending);
                        sending = null;
                        if (!invalidate && editor != null && pendingText != null) {
                            editor.setText(pendingText);
                            editor.setSelection(pendingText.length());
                        }
                    }
                    if (invalidate) clear();
                    for (View v : controls) Ui.enabled(v, true);
                    status.setText(error);
                    return;
                }
                boolean same = currentRoom().equals(room) && (next.room == null) == room.isEmpty();
                boolean preservePosition = same && next.room != null && body == null && speaker == null
                        && feed.getHeight() - scroll.getScrollY() > scroll.getHeight() + dp(36);
                int oldY = scroll.getScrollY();
                boolean keep = same && (speaker != null || body == null || suffix.startsWith("/tasks/") || "/revoke".equals(suffix) || "/forget".equals(suffix));
                if ("/leave".equals(suffix) && currentRoom().isEmpty()) keep = true;
                if (keep && taskMode && (next.room == null || !next.room.privateRoom)) keep = false;
                String copy = keep ? draft() : "";
                int selected = permission == null ? 1 : permission.getSelectedItemPosition();
                boolean work = keep && taskMode && next.room != null && next.room.privateRoom;
                if (!keep) pendingText = pendingPermission = requestId = null;
                if (next.room != null && page != null) next.friends.addAll(page.friends);
                page = next;
                render(copy, work, selected);
                if (preservePosition) positionAfterLayout(oldY);
                if ("/revoke".equals(suffix) || "/join".equals(suffix)) status.setVisibility(View.VISIBLE);
                if ("/revoke".equals(suffix)) status.setText("已撤销邀请并断开所有来宾连接。");
                if ("/join".equals(suffix)) status.setText("已加入话题 · 仅聊天");
                if ("/leave".equals(suffix)) status.setText("本机已退出话题。");
                if ("/forget".equals(suffix)) status.setText("已从本机移除聊天好友。");
            });
        }, "robot-room").start();
    }

    private LinearLayout.LayoutParams top(int gap) {
        return Ui.llp(MATCH_PARENT, WRAP_CONTENT, 0, dp(gap), 0, 0);
    }

    private void note(LinearLayout parent, String text) {
        parent.addView(Ui.text(activity, text, Theme.T_CAP, t.textSecondary), top(Theme.S1));
    }

    private TextView button(LinearLayout parent, String label, boolean primary, Runnable action) {
        TextView view = Ui.button(activity, t, label, primary);
        view.setOnClickListener(v -> { if (!busy) action.run(); });
        controls.add(view);
        if (parent.getOrientation() == LinearLayout.HORIZONTAL) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1);
            if (parent.getChildCount() != 0) lp.setMarginStart(dp(Theme.S1));
            parent.addView(view, lp);
        } else parent.addView(view, top(Theme.S1));
        return view;
    }

    private void render(String copy, boolean work, int selected) {
        controls.clear();
        sending = null;
        feed.removeAllViews();
        RoomClient.Room room = page.room;
        showConversation(room);
        status.setText(page.name + " · 本机");
        if (room == null) {
            editor = null;
            permission = null;
            taskMode = false;
            LinearLayout actions = Ui.row(activity);
            feed.addView(actions, top(Theme.S2));
            button(actions, "新建聊天室", true, this::newRoom);
            button(actions, "用邀请码加入", false, () -> pairingForm(null));
            if (page.rooms.isEmpty()) note(feed, "还没有聊天室。新建一个，和机器人说说话吧。");
            for (RoomClient.Room item : page.rooms) {
                LinearLayout row = Ui.row(activity);
                row.setMinimumHeight(dp(72));
                row.addView(new IconView(activity, IconView.CHAT, t.toneStrong), Ui.llp(dp(24),dp(24)));
                LinearLayout caption = Ui.column(activity);
                caption.setPadding(dp(12), dp(12), dp(8), dp(12));
                TextView title = Ui.strong(activity,item.title,16,t.textPrimary);
                title.setMaxLines(2); title.setEllipsize(TextUtils.TruncateAt.END);
                caption.addView(title);
                caption.addView(Ui.text(activity, item.joined ? "已加入 · 仅聊天" : item.privateRoom ? "私有话题" : item.humans + " 位用户 · 仅聊天",Theme.T_CAP,t.textSecondary), top(4));
                row.addView(caption, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
                row.addView(new IconView(activity, IconView.CHEV_R, t.textSecondary),Ui.llp(dp(20),dp(20)));
                row.setFocusable(true);
                row.setOnClickListener(v -> { if (!busy) load(item.id); });
                Ui.press(row,.98f);
                controls.add(row);
                feed.addView(row,top(0));
                feed.addView(Ui.divider(activity,t), Ui.llp(MATCH_PARENT, Math.max(1,dp(1))));
                if (item.joined) button(feed, "移除本机连接", false, () -> leave(item));
            }
            if (!page.friends.isEmpty()) {
                feed.addView(Ui.strong(activity, "聊天好友", Theme.T_CARD, t.textPrimary), top(Theme.S3));
                note(feed, "通过指纹核对身份。移除好友不会断开已加入的聊天。");
                for (RoomClient.Friend peer : page.friends) {
                    String label = peer.shortId() + " · " + DashApi.when(peer.added);
                    button(feed, label + " · 移除", false, () -> PromptSheet.confirm(activity, t,
                            "移除聊天好友？", label, "从本机移除", true,
                            () -> request("", "/forget", RoomClient.body("peer", peer.id), "正在移除…")));
                }
            }
        } else {
            status.setVisibility(room.busy ? View.VISIBLE : View.GONE);
            status.setText(room.busy ? "本体正在处理，可在右上角刷新" : "");
            if (room.entries.isEmpty()) {
                TextView empty = Ui.text(activity, room.privateRoom ? "发送第一条消息，开始聊天" : "这里仅聊天，不执行工作任务", Theme.T_BODY, t.textSecondary);
                empty.setGravity(Gravity.CENTER);
                feed.addView(empty, top(Theme.S4));
            }
            long previous = 0;
            for (RoomClient.Entry item : room.entries) {
                if (item.at > 0 && item.at != Long.MAX_VALUE && (previous == 0 || item.at - previous >= 300000L ||
                        !DateUtils.isToday(previous) && DateUtils.isToday(item.at))) {
                    int flags = DateUtils.FORMAT_SHOW_TIME | DateUtils.FORMAT_24HOUR;
                    if (!DateUtils.isToday(item.at)) flags |= DateUtils.FORMAT_SHOW_DATE | DateUtils.FORMAT_ABBREV_MONTH;
                    TextView time = Ui.text(activity, DateUtils.formatDateTime(activity,item.at,flags), Theme.T_CAP, t.textSecondary);
                    time.setGravity(Gravity.CENTER);
                    feed.addView(time, top(16));
                }
                previous = item.at;
                if (item.task) task(room, item);
                else message(item);
            }
            composer(copy, work, selected);
        }
        Ui.applyFontTree(feed);
        if (room != null) followLatest(); else positionAfterLayout(listScrollY);
    }

    private void newRoom() {
        EditText title = new EditText(activity);
        title.setHint("聊天室名称");
        title.setSingleLine(true);
        title.setSaveEnabled(false);
        Ui.styleInput(title, activity, t);
        settings = PromptSheet.custom(activity, t, "新建聊天室", title, "创建并进入", (d,v) -> {
            String name = title.getText().toString().trim();
            if (name.isEmpty() || name.length()>80 || name.indexOf(0)>=0 || name.contains("WROOM1.")) {
                title.setError("请填写 1–80 个字符的名称，不要粘贴邀请码"); return;
            }
            d.dismiss();
            request("", "", RoomClient.body("title", name), "正在创建聊天室…");
        }, null,null,"取消",null,false,false,null,null);
    }

    private void roomSettings() {
        if (busy) { android.widget.Toast.makeText(activity, "当前请求完成后即可打开设置", android.widget.Toast.LENGTH_SHORT).show(); return; }
        if (page == null || page.room == null || !local()) return;
        RoomClient.Room room = page.room;
        List<String> labels = new ArrayList<>();
        List<Runnable> commands = new ArrayList<>();
        labels.add("刷新消息"); commands.add(() -> load(room.id));
        if (room.privateRoom) {
            labels.add(taskMode ? "回到聊天" : "新建工作任务");
            commands.add(() -> render(draft(), !taskMode, 1));
        }
        if (room.turnSeq > 0) {
            labels.add("点名另一台机器人接话"); commands.add(() -> chooseSpeaker(room));
        }
        if (!room.joined) {
            labels.add("邀请来宾"); commands.add(() -> pairingForm(room));
            labels.add("关闭共享"); commands.add(() -> PromptSheet.confirm(activity,t,"关闭共享？",
                    "撤销未使用的邀请，断开所有来宾连接。曾有来宾加入的话题仍只能聊天。", "撤销并断开", true,
                    () -> { if (page != null && page.room == room) request(room.id,"/revoke",new LinkedHashMap<>(),"正在关闭共享…"); }));
        } else {
            labels.add("退出话题"); commands.add(() -> leave(room));
        }
        settings = PromptSheet.choose(activity,t,"聊天室设置\n" + room.members(), labels.toArray(new String[0]), i -> {
            if (!busy && local() && page != null && page.room == room) commands.get(i).run();
        },null,null);
    }

    private void chooseSpeaker(RoomClient.Room room) {
        if (page == null || page.room != room || room.turnSeq <= 0 || !local()) return;
        List<BotRegistry.Bot> choices = new ArrayList<>();
        List<String> labels = new ArrayList<>();
        for (BotRegistry.Bot candidate : BotRegistry.list()) {
            if (candidate == bot || !candidate.enabled || !BotRegistry.KIND_BUILTIN.equals(candidate.runtimeKind)
                    || candidate.id == null || candidate.id.equals(botId) || "default".equals(candidate.id)) continue;
            boolean running = candidate == openingPrimary ? ContainerService.isAgentRunning()
                    : ContainerService.isExtraBotAgentRunning(candidate.id);
            if (!running) continue;
            choices.add(candidate);
            labels.add(RoomClient.suspicious(candidate.name) ? "机器人 " + choices.size() : candidate.name);
        }
        if (choices.isEmpty()) {
            status.setVisibility(View.VISIBLE);
            status.setText("请先启动另一台本机内置机器人的独立核心。");
            return;
        }
        PromptSheet.choose(activity, t, "选择本机机器人", labels.toArray(new String[0]), index -> {
            BotRegistry.Bot speaker = choices.get(index);
            PromptSheet.confirm(activity, t, "请「" + labels.get(index) + "」接话一次？",
                    "只把末条机器人回复发给所选机器人的模型，不发送草稿、历史或任务。生成的回复会发到当前话题，所有成员可见。不会自动继续或启动工作。",
                    "确认接话一次", false, () -> {
                        if (page != null && page.room == room && speaker == BotRegistry.get(speaker.id))
                            request(room.id, "/turn", null, "正在等待接话…", speaker);
                    });
        }, null, null);
    }

    private void leave(RoomClient.Room room) {
        if (!room.joined) return;
        PromptSheet.confirm(activity, t, "退出话题？", room.title + "\n仅移除本机连接和话题草稿，不删除房主记录。再次加入需要新邀请。",
                "退出", true, () -> {
                    if (page != null && (page.room == room || page.rooms.contains(room)))
                        request(room.id, "/leave", new LinkedHashMap<>(), "正在退出…");
                });
    }

    private void message(RoomClient.Entry item) {
        boolean mine = item.author.isEmpty() && "user".equals(item.kind);
        String label = !item.author.isEmpty() ? "来自 " + item.author : mine ? "我" : "assistant".equals(item.kind)
                ? (page.room.joined ? "房主的机器人" : page.name) : "系统";
        bubble(mine, label, item.text);
    }

    private View bubble(boolean mine, String label, String content) {
        LinearLayout line = Ui.column(activity);
        line.setGravity(mine ? Gravity.END : Gravity.START);
        line.setPaddingRelative(mine ? dp(48) : 0,0,mine ? 0 : dp(48),0);
        if (!mine) line.addView(Ui.strong(activity, label, Theme.T_CAP, t.textSecondary), Ui.llp(WRAP_CONTENT,WRAP_CONTENT,dp(4),0,0,dp(4)));
        TextView text = Ui.text(activity, content, 16, mine ? t.onAccent : t.textPrimary);
        text.setBackground(Drawables.round(mine ? t.accent : t.cardFill, t.cardStroke, mine ? 0 : dp(1),dp(16)));
        text.setPadding(dp(14), dp(10), dp(14), dp(10));
        text.setLineSpacing(dp(2),1f);
        text.setTextIsSelectable(true);
        line.addView(text, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        feed.addView(line, top(12));
        return line;
    }

    private void pairingForm(RoomClient.Room owner) {
        boolean join = owner == null;
        LinearLayout form = Ui.column(activity);
        ScrollView panel = new ScrollView(activity);
        panel.addView(form);
        note(form, "仅在同一局域网聊天，不授予远程控制或工作权限。来宾可见话题标题，看不到加入前的记录。房主离线时暂停，重启后需重新邀请。");
        if (!join) note(form, "生成邀请后才开启局域网监听。有人加入时会停止未完成的任务，此话题此后只能聊天。邀请码 10 分钟内可用一次。");
        TextView label = Ui.strong(activity, join ? "一次性邀请码" : "本设备的局域网 IPv4 地址", Theme.T_BODY, t.textPrimary);
        form.addView(label, top(Theme.S3));
        EditText input = new EditText(activity);
        input.setId(View.generateViewId());
        label.setLabelFor(input.getId());
        input.setSingleLine(true);
        input.setInputType(join ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
                : InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setHint(join ? "粘贴 WROOM1. 开头的口令" : "在本机 Wi-Fi 详情中查看");
        input.setSaveEnabled(false);
        input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        input.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        Ui.styleInput(input, activity, t);
        form.addView(input, top(Theme.S1));
        CheckBox friend = new CheckBox(activity);
        friend.setText("同意保存为聊天好友");
        friend.setChecked(false);
        friend.setTextColor(t.textPrimary);
        friend.setTextSize(Theme.T_BODY);
        friend.setMinHeight(dp(Theme.TOUCH));
        form.addView(friend, top(Theme.S2));
        note(form, "仅当双方都勾选时保存，否则只加入本次聊天。");
        List<RoomClient.Friend> friends = page.friends;
        Spinner restrict = new Spinner(activity);
        if (!join && !friends.isEmpty()) {
            TextView target = Ui.strong(activity, "谁可以使用邀请", Theme.T_BODY, t.textPrimary);
            restrict.setId(View.generateViewId());
            target.setLabelFor(restrict.getId());
            form.addView(target, top(Theme.S2));
            List<String> choices = new ArrayList<>();
            choices.add("持有邀请码的人");
            for (RoomClient.Friend peer : friends) choices.add("仅好友 " + peer.shortId());
            restrict.setAdapter(new ArrayAdapter<>(activity, android.R.layout.simple_spinner_dropdown_item, choices));
            restrict.setMinimumHeight(dp(Theme.TOUCH));
            form.addView(restrict);
            note(form, "定向邀请须双方勾选聊天好友，且对方身份与已保存的指纹一致。");
        }
        pairing = PromptSheet.custom(activity, t, join ? "加入话题" : "邀请来宾", panel,
                join ? "加入聊天" : "开启共享并生成邀请", (d, b) -> {
                    String value = input.getText().toString().trim();
                    if (join ? !RoomClient.validCode(value) : !RoomClient.privateHost(value)) {
                        input.setError(join ? "请粘贴完整的聊天邀请码" : "请填写本设备的内网 IPv4 地址");
                        return;
                    }
                    Map<String, Object> body = RoomClient.body(join ? "code" : "host", value);
                    body.put("friend", friend.isChecked());
                    int index = restrict.getSelectedItemPosition() - 1;
                    if (!join && index >= 0) {
                        if (!friend.isChecked()) { friend.setError("请先同意保存为聊天好友"); return; }
                        body.put("friendId", friends.get(index).id);
                    }
                    d.dismiss();
                    request(join ? "" : owner.id, join ? "/join" : "/invite", body, join ? "正在加入…" : "正在生成邀请…");
                }, null, null, "取消", null, true, true, d -> {
                    input.getText().clear();
                    if (pairing == d) pairing = null;
                }, null);
    }

    private void showInvitation(RoomClient.Invitation invite) {
        ScrollView panel = new ScrollView(activity);
        LinearLayout box = Ui.column(activity);
        panel.addView(box);
        note(box, "10 分钟内仅可加入一次。只发给受邀者。关闭弹窗不会撤销邀请，可在话题中关闭共享。");
        TextView code = Ui.text(activity, invite.code, Theme.T_BODY, t.textPrimary);
        code.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        code.setSaveEnabled(false);
        box.addView(code, top(Theme.S3));
        long expiry = invite.expiresAt;
        Runnable hide = () -> { if (pairing != null && code.isAttachedToWindow()) pairing.dismiss(); };
        pairing = PromptSheet.custom(activity, t, "一次性聊天邀请", panel, "复制邀请码", (d, b) -> {
            if (System.currentTimeMillis() >= expiry || !local() || !botId.equals(shell.currentBotId())) {
                d.dismiss();
                return;
            }
            ClipData clip = ClipData.newPlainText("聊天邀请", code.getText());
            PersistableBundle extras = new PersistableBundle();
            extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
            clip.getDescription().setExtras(extras);
            try {
                activity.getSystemService(ClipboardManager.class).setPrimaryClip(clip);
                status.setText("邀请码已复制，来宾加入后请刷新话题。");
                d.dismiss();
            } catch (RuntimeException ignored) { host().toast("复制失败，请重试。"); }
        }, null, null, "关闭", null, true, true, d -> {
            code.removeCallbacks(hide);
            code.setText("");
            if (pairing == d) pairing = null;
        }, null);
        if (pairing != null) code.postDelayed(hide, Math.min(60000L, Math.max(0L, expiry - System.currentTimeMillis())));
    }

    private void task(RoomClient.Room room, RoomClient.Entry item) {
        LinearLayout box = Ui.addCard(feed, activity, t, Theme.S3);
        box.addView(Ui.strong(activity, "工作任务 · " + item.state(), Theme.T_CARD, t.textPrimary));
        box.addView(Ui.text(activity, item.text, Theme.T_BODY, t.textPrimary), top(Theme.S1));
        note(box, item.permissionLabel() + "权限");
        if (!item.summary.isEmpty()) note(box, item.summary);
        if ("ready".equals(item.kind) && !item.artifact.isEmpty()) {
            TextView artifact = Ui.text(activity, item.artifact, Theme.T_BODY, t.textPrimary);
            artifact.setTextIsSelectable(true);
            artifact.setVisibility(View.GONE);
            TextView toggle = Ui.button(activity, t, "查看候选文本", false);
            controls.add(toggle);
            box.addView(toggle, top(Theme.S1));
            toggle.setOnClickListener(v -> {
                boolean show = artifact.getVisibility() != View.VISIBLE;
                artifact.setVisibility(show ? View.VISIBLE : View.GONE);
                toggle.setText(show ? "收起候选文本" : "查看候选文本");
            });
            box.addView(artifact, top(Theme.S1));
        }
        String change = item.skillAction();
        if (!change.isEmpty() && !room.busy) {
            boolean deploy = "deploy".equals(change);
            String action = deploy ? "安装为未启用技能" : "撤销安装";
            button(box, action, false, () -> PromptSheet.confirm(activity, t, action + "？",
                    item.text + (deploy ? "\n\n仅安装此技能草稿，不会启用或执行。" : "\n\n撤销此任务安装的技能。"),
                    action, true, () -> {
                        if (page != null && page.room == room) request(room.id, "/tasks/" + item.id,
                                RoomClient.body("decision", change), deploy ? "正在安装…" : "正在撤销…");
                    }));
        }
        boolean pending = "pending".equals(item.kind);
        if (!pending && !"confirmed".equals(item.kind)) return;
        LinearLayout row = Ui.row(activity);
        box.addView(row, top(Theme.S1));
        String path = "/tasks/" + item.id;
        button(row, "取消任务", false, () -> request(room.id, path, RoomClient.body("decision", "cancel"), "正在取消…"));
        if (pending && item.canConfirm() && !room.busy) {
            button(row, "确认任务", true, () -> PromptSheet.confirm(activity, t, "确认生成候选？",
                    item.text + "\n\n" + item.permissionLabel() + "权限。只准备候选内容，不会自动部署、替换或重启。",
                    "确认生成", false, () -> {
                        if (page != null && page.room == room) request(room.id, path, RoomClient.body("decision", "confirm"), "正在准备候选…");
                    }));
        }
    }

    private void composer(String copy, boolean work, int selected) {
        RoomClient.Room room = page.room;
        taskMode = work;
        editor = new EditText(activity);
        editor.setId(View.generateViewId());
        editor.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        editor.setMaxLines(activity.getResources().getConfiguration().fontScale > 1.4f ? 2 : 4);
        editor.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        editor.setHint(work ? "输入任务目标" : "输入消息");
        editor.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
        editor.setSaveEnabled(false);
        editor.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        editor.setTextSize(Theme.T_BODY);
        Ui.styleInput(editor, activity, t);
        editor.setText(copy);
        editor.setSelection(copy.length());
        controls.add(editor);
        permission = null;
        if (work) {
            permission = new Spinner(activity);
            permission.setId(View.generateViewId());
            permission.setMinimumHeight(dp(Theme.TOUCH));
            permission.setAdapter(new ArrayAdapter<String>(activity, android.R.layout.simple_spinner_dropdown_item,
                    new String[]{"只读", "有限", "完全"}) {
                @Override public View getView(int position, View convert, ViewGroup parent) {
                    TextView view = (TextView) super.getView(position, convert, parent);
                    view.setTextColor(t.textPrimary);
                    return view;
                }
            });
            permission.setSelection(selected >= 0 && selected <= 2 ? selected : 1);
            LinearLayout tools = Ui.row(activity);
            TextView grant = Ui.strong(activity, "工作权限", Theme.T_CAP, t.textPrimary);
            grant.setLabelFor(permission.getId());
            tools.addView(grant);
            tools.addView(permission,new LinearLayout.LayoutParams(0,WRAP_CONTENT,1));
            TextView cancel = Ui.button(activity,t,"回到聊天",false);
            cancel.setOnClickListener(v -> { if (!busy) render(draft(),false,1); });
            controls.add(cancel);
            tools.addView(cancel);
            dock.addView(tools);
            controls.add(permission);
            note(dock, "创建任务卡后须另行确认，不会直接执行。");
        }
        LinearLayout row = Ui.row(activity);
        row.addView(editor, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        TextView send = Ui.button(activity,t,work ? "创建任务卡" : "发送",true);
        send.setMinWidth(dp(68));
        send.setOnClickListener(v -> { if (!busy && page != null && page.room == room) submit(); });
        controls.add(send);
        row.addView(send, Ui.llp(WRAP_CONTENT, WRAP_CONTENT, dp(8),0,0,0));
        dock.addView(row, top(work ? 8 : 0));
        Ui.applyFontTree(dock);
    }

    private void submit() {
        RoomClient.Room room = page.room;
        String value = draft().trim();
        if (value.contains("WROOM1.")) {
            editor.setError("请通过话题列表中的“用邀请码加入”输入口令，不要将其发进聊天。");
            return;
        }
        int max = taskMode ? 2000 : 6000;
        if (value.isEmpty() || value.length() > max || value.indexOf(0) >= 0) {
            editor.setError("请输入 1–" + max + " 个字符");
            return;
        }
        if (room.busy) { status.setVisibility(View.VISIBLE); status.setText("上条请求仍在处理，请在右上角刷新。"); return; }
        int choice = taskMode ? permission.getSelectedItemPosition() : -1;
        String grant = !taskMode ? "" : choice == 0 ? "read" : choice == 2 ? "full" : "limited";
        if (!value.equals(pendingText) || !grant.equals(pendingPermission)) {
            requestId = UUID.randomUUID().toString();
            pendingText = value;
            pendingPermission = grant;
        }
        Map<String, Object> body = RoomClient.body(taskMode ? "title" : "text", value);
        body.put("requestId", requestId);
        if (taskMode) body.put("permission", grant);
        request(room.id, taskMode ? "/tasks" : "/messages", body, taskMode ? "正在创建任务卡…" : "正在发送，等待本体回复…");
        if (!taskMode && busy && page != null && page.room == room && !RoomClient.suspicious(value)) {
            if (room.entries.isEmpty()) feed.removeAllViews();
            sending = bubble(true, "我", value);
            sending.setAlpha(.72f);
            sending.setContentDescription("发送中，尚未确认");
            editor.setText("");
            followLatest();
        }
    }
}

/** Single-request local client. No grants survive in Page, the View tree or saved state. */
final class RoomClient {
    interface Guard { boolean active(); }
    static final class Changed extends IOException { }
    static final class Rejected extends IOException {
        final int code;
        Rejected(int code) { this.code = code; }
        String hint(String suffix) {
            if ("/join".equals(suffix)) return "加入失败。请确认与房主在同一局域网、邀请码未使用且未过期。";
            if ("/invite".equals(suffix)) return "生成邀请失败。请核对本机 Wi-Fi 地址及本体状态。";
            if ("/revoke".equals(suffix)) return "未确认共享已关闭，请刷新后重试。";
            if (code == 409) return "话题正忙或房主暂不可达，请刷新核对。重启后需重新邀请来宾。";
            return hint();
        }
        String hint() {
            switch (code) {
                case 400: return "请检查输入内容和长度。";
                case 401: case 403: return "没有访问权限，请核对本机核心和话题成员后刷新。";
                case 404: return "未找到话题或任务，请刷新列表。";
                case 409: case 429: return "本体正忙或状态已变化，请稍后刷新核对结果。";
                default: return "本体未完成请求，请刷新核对结果。";
            }
        }
    }

    static final class Target {
        final File data;
        final String id, name;
        final boolean primary;
        Target(File data, BotRegistry.Bot bot, boolean primary) {
            this.data = data;
            this.id = bot.id;
            this.name = bot.name;
            this.primary = primary;
        }
        boolean stillBound(File files, BotRegistry.Bot bot) {
            try {
                Target current = target(files, bot);
                return id.equals(current.id) && primary == current.primary && data.equals(current.data);
            }
            catch (IOException ignored) { return false; }
        }
    }

    // ContainerService uses /agent/data for the main process and an explicit core directory
    // for each extra process. Never use the dashboard's global port or binding worker fallback.
    static Target target(File files, BotRegistry.Bot bot) throws IOException {
        synchronized (BotRegistry.class) {
            if (BotRegistry.isRemoteMode() || bot == null || !bot.enabled || bot != BotRegistry.get(bot.id)
                    || !BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind)) throw new Changed();
            CoreInventory.Instance core = BotRegistry.coreForBot(bot.id);
            if (core == null || !bot.id.equals(core.ownerId) || !core.id.equals(bot.coreInstanceId)
                    || !BotRegistry.KIND_BUILTIN.equals(core.kind) || !core.id.matches("[a-z][a-z0-9-]{0,70}")) throw new Changed();
            boolean primary = bot == BotRegistry.primary();
            if (primary) {
                if (!ContainerService.isAgentRunning() || ContainerService.isExtraBotAgentRunning(bot.id)) throw new Changed();
                for (BotRegistry.Bot other : BotRegistry.list()) {
                    if (other != bot && BotRegistry.legacyQQ(other)) throw new Changed();
                }
            } else if (BotRegistry.legacyQQ(bot) || !ContainerService.isExtraBotAgentRunning(bot.id)) throw new Changed();
            File dir = new File(files.getCanonicalFile(), primary ? "rootfs/agent/data" : "rootfs/opt/whale/instance-data/" + core.id);
            if (!dir.equals(dir.getCanonicalFile())) throw new Changed();
            return new Target(dir, bot, primary);
        }
    }

    private final String id, scope, key, token, name;
    private final int port;
    private final Guard guard;
    private final List<String> secrets = new ArrayList<>();

    static RoomClient open(Target target, String expected, Guard guard) throws Changed {
        try {
            if (!guard.active()) throw new Changed();
            Object grant = read(new File(target.data, ".room-owner.json"), 4096);
            Object config = read(new File(target.data, "config.json"), 8 * 1024 * 1024);
            return new RoomClient(target, expected, guard, grant, config);
        } catch (Exception ignored) { throw new Changed(); }
    }

    RoomClient(Target target, String expected, Guard guard, Object grant, Object config) throws Changed {
        this.guard = guard;
        id = str(grant, "botId");
        scope = uuid(str(grant, "scopeId"));
        key = str(grant, "ownerKey");
        if (!target.id.equals(id) || "default".equals(id)
                || (!expected.isEmpty() && !scope.equals(expected)) || !key.matches("[0-9a-f]{64}")) throw new Changed();
        long number = integer(grant, "port");
        if (number < 1 || number > 65535 || !(config instanceof Map)) throw new Changed();
        port = (int) number;
        Object configured = BotConfigJson.get(config, "server.port");
        if (configured != BotConfigJson.MISSING && !String.valueOf(port).equals(configured.toString())) throw new Changed();
        token = str(config, "server.token").trim();
        if (!token.matches("[ -~]{0,8192}")) throw new Changed();
        secrets.add(key);
        collect(config, "");
        name = safe(target.name == null ? "机器人" : target.name);
    }

    private void collect(Object value, String path) {
        if (value instanceof Map) {
            for (Map.Entry<?, ?> e : ((Map<?, ?>) value).entrySet()) {
                collect(e.getValue(), path.isEmpty() ? String.valueOf(e.getKey()) : path + "." + e.getKey());
            }
        } else if (value instanceof List) {
            for (Object child : (List<?>) value) collect(child, path);
        } else if (value instanceof String && !((String) value).trim().isEmpty() && BotConfigJson.isSecret(path)) {
            secrets.add(((String) value).trim());
        }
    }

    private static final Pattern CREDENTIAL = Pattern.compile("(?i)(?:WROOM1\\.|\\b(?:bearer|basic)\\s+\\S+|(?:sk-|ghp_|github_pat_)[a-z0-9_-]{12,}|(?:api[_ -]?key|token|password|secret|cookie|ownerKey|SESSDATA|bili_jct|密钥|令牌|密码)[\"']?\\s*[:=：]\\s*\\S+|-----BEGIN [^\\n]*PRIVATE KEY)");
    private static final String HIDDEN = "[已隐藏敏感内容]";
    private static final Pattern PRIVATE_TEXT = Pattern.compile("(?i)[0-9a-f]{32,}|eyJ[\\w-]+\\.[\\w-]+\\.[\\w-]+|(?:验证码|一次性口令|登录口令|提取码|授权码)\\s*[:：=是]?\\s*[a-z0-9_-]{4,}");
    static boolean suspicious(String s) {
        return s == null || s.trim().isEmpty() || CREDENTIAL.matcher(s).find() || PRIVATE_TEXT.matcher(s).find();
    }
    private String safe(String s) {
        for (String value : secrets) if (s.contains(value)) return HIDDEN;
        return CREDENTIAL.matcher(s).find() ? HIDDEN : s;
    }

    static Map<String, Object> body(String key, String value) {
        Map<String, Object> map = new LinkedHashMap<>();
        map.put(key, value);
        return map;
    }

    private static String uuid(String value) throws Changed {
        if (!value.matches("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")) throw new Changed();
        return value;
    }

    private static String str(Object obj, String path) {
        Object value = BotConfigJson.get(obj, path);
        return value instanceof String ? (String) value : "";
    }

    private static long integer(Object obj, String key) throws Changed {
        Object n = BotConfigJson.get(obj, key);
        if (!(n instanceof BotConfigJson.Num) || !n.toString().matches("[0-9]{1,18}")) throw new Changed();
        return Long.parseLong(n.toString());
    }

    private static List<?> rows(Object obj, String key, int max) throws Changed {
        List<?> result = BotConfigJson.asArray(BotConfigJson.get(obj, key));
        if (result == null || result.size() > max) throw new Changed();
        return result;
    }

    private static Object read(File file, int limit) throws IOException {
        if (!file.equals(file.getCanonicalFile()) || !file.isFile() || file.length() > limit) throw new Changed();
        try (InputStream in = Files.newInputStream(file.toPath())) { return parse(in, limit); }
    }

    private static Object parse(InputStream in, int limit) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        for (int n; (n = in.read(buf)) >= 0;) {
            if (out.size() + n > limit) throw new IOException();
            out.write(buf, 0, n);
        }
        return BotConfigJson.parse(out.toString("UTF-8"));
    }

    private Object exchange(String path, Map<String, Object> body, boolean signed) throws IOException {
        if (!guard.active()) throw new Changed();
        URL url = new URL("http://127.0.0.1:" + port + path);
        HttpURLConnection c = (HttpURLConnection) url.openConnection(Proxy.NO_PROXY);
        try {
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setConnectTimeout(3000);
            c.setReadTimeout(body == null ? (signed ? 15000 : 6000) : 90000);
            if (signed) {
                c.setRequestProperty("X-Whale-Room-Owner", key);
                if (!token.isEmpty()) c.setRequestProperty("x-console-token", token);
            }
            if (body != null) {
                body.put("scopeId", scope);
                byte[] data = BotConfigJson.write(body).getBytes(StandardCharsets.UTF_8);
                c.setRequestMethod("POST");
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(data.length);
                if (!guard.active()) throw new Changed();
                try (OutputStream out = c.getOutputStream()) { out.write(data); }
            }
            int code = c.getResponseCode();
            if (code != 200) throw new Rejected(code);
            try (InputStream in = c.getInputStream()) { return parse(in, signed ? 8 * 1024 * 1024 : 65536); }
        } finally { c.disconnect(); }
    }

    static boolean privateHost(String host) {
        if (host == null || !host.matches("(?:[0-9]{1,3}\\.){3}[0-9]{1,3}")) return false;
        String[] parts = host.split("\\.");
        for (String part : parts) {
            if ((part.length() > 1 && part.startsWith("0")) || Integer.parseInt(part) > 255) return false;
        }
        int first = Integer.parseInt(parts[0]), second = Integer.parseInt(parts[1]);
        return first == 10 || (first == 172 && second >= 16 && second <= 31) || (first == 192 && second == 168);
    }

    static boolean validCode(String code) {
        if (code == null || code.length() > 128 || !code.startsWith("WROOM1.")) return false;
        String[] parts = code.substring(7).split(":", -1);
        return parts.length == 4 && privateHost(parts[0]) && parts[1].matches("[1-9][0-9]{0,4}")
                && Integer.parseInt(parts[1]) >= 1024 && Integer.parseInt(parts[1]) <= 65535
                && parts[2].matches("[0-9a-f]{32}") && parts[3].matches("[0-9a-f]{64}");
    }

    static final class Invitation {
        final String code;
        final long expiresAt;
        Invitation(String code, long expiresAt) { this.code = code; this.expiresAt = expiresAt; }
    }

    Invitation invite(String room, Map<String, Object> body) throws IOException {
        String host = str(body, "host");
        if (!privateHost(host) || !(body.get("friend") instanceof Boolean)) throw new Changed();
        Object doc = verified("/api/rooms/" + uuid(room) + "/invite", body);
        String code = str(doc, "code");
        long expiry = integer(doc, "expiresAt"), now = System.currentTimeMillis();
        // Node and the JVM may round wall time differently. Never extend the local lifetime.
        if (!validCode(code) || !code.startsWith("WROOM1." + host + ":") || code.contains(key)
                || expiry <= now || expiry > now + 601000L) throw new Changed();
        return new Invitation(code, Math.min(expiry, now + 600000L));
    }

    private Object verified(String path, Map<String, Object> body) throws IOException {
        // A stale file or a reused local port must not receive even the authentication headers.
        if (!scope.equals(str(exchange("/healthz", null, false), "roomScopeId"))) throw new Changed();
        Object doc = exchange(path, body, true);
        if (!guard.active() || !Boolean.TRUE.equals(BotConfigJson.get(doc, "ok"))
                || !id.equals(str(doc, "botId")) || !scope.equals(str(doc, "scopeId"))) throw new Changed();
        return doc;
    }

    // Never reuse a body: verified() adds only that client's own scope. No automatic next turn.
    Page turn(Room room, RoomClient speaker) throws IOException {
        if (room == null || room.joined || room.busy || room.turnSeq <= 0 || !scope.equals(room.ownerScope)
                || id.equals(speaker.id) || port == speaker.port || scope.equals(speaker.scope)
                || !speaker.id.matches("[a-zA-Z0-9_-]{1,64}")) throw new Changed();
        String path = "/api/rooms/" + uuid(room.id);
        checkTransfer(room.turnText, speaker);
        Map<String, Object> start = body("botId", speaker.id);
        start.put("seq", room.turnSeq);
        Object issued = verified(path + "/turn", start);
        String ticket = uuid(str(issued, "ticket"));
        String prompt = str(issued, "text");
        if (!room.turnText.equals(prompt) || prompt.contains(ticket)) throw new Changed();
        checkTransfer(prompt, speaker);
        Object reply = speaker.verified("/api/rooms/speak", body("text", prompt));
        String text = str(reply, "text");
        checkTransfer(text, speaker);
        if (text.contains(ticket)) throw new Changed();
        Map<String, Object> finish = body("ticket", ticket);
        finish.put("text", text);
        Object receipt = verified(path + "/turns", finish);
        Page result = new Page(scope, name);
        result.room = detail(receipt, room.id);
        if (result.room.joined) throw new Changed();
        return result;
    }

    private void checkTransfer(String text, RoomClient other) throws Changed {
        if (!guard.active() || !other.guard.active() || text == null || text.length() > 12000 || text.indexOf(0) >= 0
                || suspicious(text) || text.contains(scope) || text.contains(other.scope)
                || HIDDEN.equals(safe(text)) || HIDDEN.equals(other.safe(text))) throw new Changed();
    }

    Page fetch(String room, String suffix, Map<String, Object> body) throws IOException {
        String path = "/api/rooms";
        if (!room.isEmpty()) path += "/" + uuid(room);
        if ("/leave".equals(suffix) || "/forget".equals(suffix)) {
            boolean forget = "/forget".equals(suffix);
            if (body == null || forget != room.isEmpty() || (forget && !str(body, "peer").matches("[0-9a-f]{64}"))) throw new Changed();
            Object receipt = verified(path + suffix, body);
            if (!forget && !Boolean.TRUE.equals(BotConfigJson.get(receipt, "left"))) throw new Rejected(404);
            return fetch("", "", null);
        }
        boolean join = "/join".equals(suffix);
        if (join) {
            if (!room.isEmpty() || !validCode(str(body, "code")) || !(body.get("friend") instanceof Boolean)) throw new Changed();
        } else if (!suffix.isEmpty()) {
            if (room.isEmpty() || body == null) throw new Changed();
            if (!"/messages".equals(suffix) && !"/tasks".equals(suffix) && !"/revoke".equals(suffix)) {
                if (!suffix.startsWith("/tasks/")) throw new Changed();
                uuid(suffix.substring(7));
            }
        }
        Object doc = verified(path + suffix, body);
        Page page = new Page(scope, name);
        if (room.isEmpty() && body == null) {
            for (Object brief : rows(doc, "rooms", 256 + 32)) page.rooms.add(new Room(this, brief));
            if (BotConfigJson.has(doc, "friends")) {
                for (Object peer : rows(doc, "friends", 2048)) page.friends.add(new Friend(peer));
            }
        } else {
            Room current = detail(doc, room);
            if ((join && !current.joined) || ("/revoke".equals(suffix) && current.joined)) throw new Changed();
            page.room = current;
        }
        return page;
    }

    private Room detail(Object doc, String expectedId) throws Changed {
        Object detail = BotConfigJson.get(doc, "room");
        Room current = new Room(this, detail);
        if (!expectedId.isEmpty() && !expectedId.equals(current.id)) throw new Changed();
        List<?> messages = rows(detail, "messages", 100);
        for (Object m : messages) current.entries.add(new Entry(this, m, false));
        if (!current.busy && Boolean.FALSE.equals(BotConfigJson.get(detail, "joined"))
                && !messages.isEmpty() && BotConfigJson.has(detail, "turnSeq")) {
            long seq = integer(detail, "turnSeq");
            Object last = messages.get(messages.size() - 1);
            Entry shown = current.entries.get(current.entries.size() - 1);
            if (seq > 0 && "assistant".equals(shown.kind) && BotConfigJson.has(last, "seq")
                    && integer(last, "seq") == seq && !HIDDEN.equals(shown.text) && !suspicious(shown.text)) {
                current.turnSeq = seq;
                current.turnText = shown.text;
            }
        }
        if (current.privateRoom) {
            List<?> jobs = rows(detail, "tasks", 30);
            for (int i = jobs.size() - 1; i >= 0; i--) current.entries.add(new Entry(this, jobs.get(i), true));
        }
        Collections.sort(current.entries, (a, b) -> Long.compare(a.at, b.at));
        return current;
    }

    static final class Page {
        final String scope, name;
        final List<Room> rooms = new ArrayList<>();
        final List<Friend> friends = new ArrayList<>();
        Room room;
        Page(String scope, String name) { this.scope = scope; this.name = name; }
    }

    static final class Friend {
        final String id;
        final long added;
        Friend(Object obj) throws Changed {
            id = str(obj, "peer");
            if (!id.matches("[0-9a-f]{64}")) throw new Changed();
            added = integer(obj, "added");
        }
        String shortId() { return id.substring(0, 12); }
    }

    static final class Room {
        final String id, title, ownerScope;
        long turnSeq;
        String turnText;
        final long humans;
        final boolean privateRoom, busy, joined;
        final List<Entry> entries = new ArrayList<>();
        Room(RoomClient api, Object obj) throws Changed {
            ownerScope = api.scope;
            id = uuid(str(obj, "id"));
            title = api.safe(str(obj, "title"));
            humans = integer(obj, "humanCount");
            Object member = BotConfigJson.get(obj, "joined");
            if (member != BotConfigJson.MISSING && !(member instanceof Boolean)) throw new Changed();
            joined = Boolean.TRUE.equals(member);
            privateRoom = !joined && humans == 1 && Boolean.FALSE.equals(BotConfigJson.get(obj, "everMulti"));
            busy = Boolean.TRUE.equals(BotConfigJson.get(obj, "busy"));
        }
        String members() { return (joined ? "已加入 · " : "") + humans + " 位用户 · " + (privateRoom ? "可创建工作任务" : "仅聊天，工作请另开私有话题"); }
    }

    static final class Entry {
        final boolean task;
        final long at;
        final String id, kind, text, permission, summary, artifact, author;
        Entry(RoomClient api, Object obj, boolean task) throws Changed {
            this.task = task;
            at = task && BotConfigJson.get(obj, "at") == BotConfigJson.MISSING ? Long.MAX_VALUE : integer(obj, "at");
            id = task ? uuid(str(obj, "id")) : "";
            kind = str(obj, task ? "status" : "role");
            author = task ? "" : api.safe(str(obj, "author"));
            text = api.safe(str(obj, task ? "title" : "text"));
            permission = task ? str(obj, "permission") : "";
            summary = task ? api.safe(str(obj, "summary")) : "";
            artifact = task && "ready".equals(kind) ? api.safe(str(obj, "artifact")) : "";
        }
        String state() {
            switch (kind) {
                case "pending": return "待确认，未执行";
                case "confirmed": return "已确认，准备中";
                case "cancelled": return "已取消";
                case "ready": return "候选已生成，未应用";
                case "deployed": return "技能已安装，未启用";
                case "rolled_back": return "已撤销安装";
                case "failed": return "生成失败";
                default: return "状态未知";
            }
        }
        String skillAction() {
            if ("deployed".equals(kind)) return "rollback";
            return "ready".equals(kind) && summary.startsWith("SKILL.md 草稿") && !artifact.isEmpty()
                    && !HIDDEN.equals(artifact) && canConfirm() && !"read".equals(permission) ? "deploy" : "";
        }
        boolean canConfirm() {
            return !text.isEmpty() && !HIDDEN.equals(text)
                    && ("read".equals(permission) || "limited".equals(permission) || "full".equals(permission));
        }
        String permissionLabel() {
            switch (permission) {
                case "read": return "只读";
                case "limited": return "有限";
                case "full": return "完全";
                default: return "未知";
            }
        }
    }
}
