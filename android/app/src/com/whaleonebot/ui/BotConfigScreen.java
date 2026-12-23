package com.whaleonebot.ui;

import android.app.Activity;
import android.graphics.Typeface;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * 运行端配置面板：分组列表 → 逐项编辑 → 只把改动过的字段写回 config.json。
 *
 * <p>三层结构，<pre>
 *   列表页           搜索、专页快捷入口与完整目录（每组写明有多少项）
 *     └ 组页          小节 → 字段（开关 / 数字 / 单行 / 多行 / 枚举 / 字符串列表 / 键值映射）
 *          └ 保存栏  「有 N 项未保存」 放弃 + 保存
 * </pre>
 *
 * <p><b>写回策略</b>：进页面时把整份 JSON 解析成一棵保序树（{@link BotConfigJson}），
 * 用户改一项只在 {@code pending} 里记下「这条路径的新值」；点保存时深拷贝原树、把 pending
 * 逐条 set 进去、合入刚重读的配置后交给宿主。<b>没改过的键、键序、没改过的数字字面量全部原样保留</b>
 * —— 不重排、不丢字段。密钥类字段既不进 schema，也有 {@link BotConfigJson#isSecret(String)}
 * 兜底过滤，双保险。
 *
 * <p>接线：宿主实现 {@link BotConfigHost}，构造本页后用 AppShell 调 {@code build()}（与其它页面一致）。
 * {@link #getView()} 会自动补一次 build，方便宿主直接挂视图；{@link #handleBack()} 用于把
 * 系统返回键交给本页先消费（在组页里先退回列表页）。
 */
public final class BotConfigScreen extends Screen {

    private static final int PAGE_LIST = 0;

    private static final int SEARCH_PAGE_SIZE = 20;
    private boolean shortcuts;
    private int resultPage;
    private String searchQuery = "";
    private final String initialGroupPrefix;

    private final BotConfigHost cfg;
    private final SaveSession saves;

    private FrameLayout body;
    private FrameLayout saveBar;
    /** 当前正文（列表页或组页）。切换时交给 {@link Motion#swap} 做退出入场。*/
    private View content;
    private TextView saveStatus;
    private TextView saveAction;
    private TextView discardAction;
    private TextView onlineLine;

    /** 路径 → 待写回的新值。改一项进来一条，保存成功清空。*/
    private final LinkedHashMap<String, Pending> pending = new LinkedHashMap<String, Pending>();
    /** 路径 → 标签旁那颗「已改」小圆点（页面重建时重置）。*/
    private final HashMap<String, View> dots = new HashMap<String, View>();

    private Object data;
    private boolean loaded;
    private String loadError;
    private int page = PAGE_LIST;
    private boolean built;
    private int savedListScrollY = 0;
    private int savedGroupScrollY = 0;

    private String lastOnlineText;
    private TextView saveHintLine;

    public BotConfigScreen(Activity activity, AppShell shell, BotConfigHost host) {
        this(activity, shell, host, null);
    }

    public BotConfigScreen(Activity activity, AppShell shell, BotConfigHost host, String initialGroupPrefix) {
        super(shell);
        if (host == null) throw new IllegalArgumentException("BotConfigHost 不能为空");
        this.cfg = host;
        this.saves = new SaveSession(this, host);
        this.initialGroupPrefix = initialGroupPrefix;
    }

    // ================================================================ 骨架

    @Override
    void build() {
        if (built) root.removeAllViews();
        built = true;
        content = null;

        LinearLayout pageStack = Ui.column(activity);
        root.addView(pageStack, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        body = new FrameLayout(activity);
        body.setClipChildren(false);
        body.setClipToPadding(false);
        pageStack.addView(body, new LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f));

        saveBar = Ui.card(activity, t);
        LinearLayout inner = Ui.row(activity);
        inner.setPadding(dp(Theme.S3), dp(Theme.S2), dp(Theme.S2), dp(Theme.S2));
        saveBar.addView(inner, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout statusBox = Ui.column(activity);
        LinearLayout.LayoutParams sbLp = Ui.llp(0, WRAP_CONTENT);
        sbLp.weight = 1f;
        sbLp.rightMargin = dp(Theme.S1);
        saveStatus = Ui.strong(activity, "没有未保存的改动", Theme.T_CAP, t.textPrimary);
        statusBox.addView(saveStatus, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        saveHintLine = Ui.text(activity, "点保存才写回 config.json", Theme.T_CAP, t.textTertiary);
        LinearLayout.LayoutParams hlLp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        hlLp.topMargin = dp(3);
        statusBox.addView(saveHintLine, hlLp);
        inner.addView(statusBox, sbLp);

        discardAction = Ui.button(activity, t, "放弃", false);
        discardAction.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (pending.isEmpty()) {
                    saves.undo(result -> { data = result; renderPage(); });
                    return;
                }
                // 清空 pending + 整页重建 = 所有改动一起回滚。
                // 键值映射也走这条路：Pending.map 被丢掉，mapBlock 重新从 config.json 取种子，
                // 控件是重建出来的新实例，旧的行状态不会残留。
                confirmReload();
            }
        });
        inner.addView(discardAction, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

        saveAction = Ui.button(activity, t, "保存", true);
        saveAction.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                doSave();
            }
        });
        LinearLayout.LayoutParams saveLp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        saveLp.leftMargin = dp(Theme.S1);
        inner.addView(saveAction, saveLp);

        // Let the save bar reserve its measured height, including wrapped hints and undo labels.
        LinearLayout.LayoutParams barLp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        barLp.leftMargin = dp(Theme.S3);
        barLp.rightMargin = dp(Theme.S3);
        barLp.bottomMargin = dp(Theme.S3);
        pageStack.addView(saveBar, barLp);

        ensureLoaded();
        if (loaded && initialGroupPrefix != null && initialGroupPrefix.trim().length() > 0 && page == PAGE_LIST) {
            int targetIdx = findGroupIndexByTitle(initialGroupPrefix.trim());
            if (targetIdx >= 0) page = targetIdx + 1;
        }
        // 首帧不做动效：整页入场由 AppShell 的 PUSH 统一负责，同一段动画不叠两遍。
        renderPage(Motion.NONE);
    }

    /** 宿主若不起 AppShell 的 create()，可直接用这个方法拿视图（内部保证已 build）。*/
    public android.view.View getView() {
        if (!built) build();
        return root;
    }

    /**
     * 让系统返回键先问本页：在组页里返回 true 并退回列表页，
     * 已经在列表页返回 false，交回 AppShell 正常出栈。
     */
    @Override
    boolean handleBack() {
        if (page != PAGE_LIST) {
            goList();
            return true;
        }
        if (shortcuts || !searchQuery.isEmpty()) {
            shortcuts = false;
            searchQuery = "";
            resultPage = 0;
            renderPage();
            return true;
        }
        if (!pending.isEmpty()) {
            saves.confirmDiscard(() -> { pending.clear(); shell.handleBack(); });
            return true;
        }
        return false;
    }

    @Override
    boolean hasUnsavedChanges() {
        return !pending.isEmpty();
    }

    @Override
    void onAttach() {
        super.onAttach();
        // 从子页（模型与 Key / 按群设置 / 人格模板）返回时，若当前无未保存改动则静默重载最新 config.json，防止冲掉刚保存的 Key
        if (built && pending.isEmpty()) {
            loaded = false;
            data = null;
            loadError = null;
            ensureLoaded();
            renderPage(Motion.NONE);
        }
    }

    // 注意：本页不在 onAttach 里做入场动效 —— 整页入场统一由 AppShell 的 Motion 负责。
    // 以前这里自己把内容容器 alpha 置 0 再花 260ms 淡进来，和 AppShell 的整页位移淡入叠在一起：
    // 整页已经滑到位置了，内容却还是全透明、然后才慢慢浮出来 —— 看起来就是「闪一下、动效没了」。
    // 页面内部「列表页 ↔ 组页」的切换走 Motion.swap，与整页跳转用同一套参数。
    @Override
    void refresh() {
        // 列表页有一行「运行端在线 / 离线」，值没变就一个 View 都不碰。
        if (onlineLine == null || page != PAGE_LIST) return;
        String want = onlineText();
        if (want.equals(lastOnlineText)) return;
        onlineLine.setText(want);
        lastOnlineText = want;
    }

    // ================================================================ 载入

    private void ensureLoaded() {
        if (loaded) return;
        String txt = null;
        try {
            txt = cfg.loadConfigJson();
        } catch (Throwable th) {
            loadError = "读取配置时抛异常：" + describe(th);
            return;
        }
        if (txt == null || txt.trim().length() == 0) {
            loadError = "读不到 /agent/data/config.json（容器未启动或运行端尚未生成配置）。";
            return;
        }
        try {
            Object parsed = BotConfigJson.parse(txt);
            if (!(parsed instanceof Map)) throw new IllegalArgumentException("根节点不是 JSON 对象");
            data = parsed;
            loaded = true;
            loadError = null;
        } catch (Throwable th) {
            loadError = "JSON 解析失败：" + describe(th);
        }
    }

    private void confirmReload() {
        if (pending.isEmpty()) reload();
        else saves.confirmDiscard(this::reload);
    }

    private void reload() {
        Object previous = data;
        loaded = false;
        data = null;
        loadError = null;
        ensureLoaded();
        if (loaded) {
            // 重新读回来的树才是真源：之前挂着的改动全部作废，避免用旧值覆盖新文件。
            // 注意 pending 是按路径整条替换的（Pending 一个类型装所有值），
            // 所以这里的 clear() 同样覆盖 map ——「重新载入」后键值映射回到文件里的样子。
            pending.clear();
            cfg.toast("已重新读取 config.json");
        } else if (previous != null) {
            data = previous;
            loaded = true;
            cfg.toast("重新读取失败，保留原草稿");
        }
        renderPage();
    }

    private static String describe(Throwable th) {
        if (th == null) return "未知错误";
        String m = th.getMessage();
        if (m == null || m.length() == 0) return th.getClass().getSimpleName();
        return m;
    }

    // ================================================================ 页面

    /** 同层内容替换（重新读取配置 / 保存 / 放弃改动）。*/
    private void renderPage() {
        renderPage(Motion.FADE);
    }

    /**
     * 换正文。
     *
     * <p>动效不再在这里手写：交给 {@link Motion#swap}，与整页跳转用同一套参数，
     * 所以「进更深入的功能」和「进这个页面本身」看到的是同一种位移 + 淡入。
     *
     * @param motion {@link Motion#PUSH} 进组页 / {@link Motion#POP} 回列表页 /
     *               {@link Motion#FADE} 同层替换 / {@link Motion#NONE} 首帧
     */
    private void renderPage(int motion) {
        if (body == null) return;
        // 保存滚动位置：同页保存/放弃/开关切换后不回顶
        if (content instanceof ScrollView && motion != Motion.PUSH && motion != Motion.POP) {
            int curY = ((ScrollView) content).getScrollY();
            if (page == PAGE_LIST) savedListScrollY = curY;
            else savedGroupScrollY = curY;
        }
        dots.clear();
        onlineLine = null;

        View v;
        if (!loaded) {
            v = errorPage(loadError == null ? "配置尚未载入" : loadError);
        } else if (page == PAGE_LIST) {
            v = listPage();
        } else {
            v = groupPage(BotConfigSchema.GROUPS[page - 1]);
        }

        View old = content;
        content = v;
        Motion.swap(body, old, v, motion);
        if ((motion == Motion.FADE || motion == Motion.NONE) && v instanceof ScrollView) {
            final ScrollView targetScroll = (ScrollView) v;
            final int keepY = (page == PAGE_LIST) ? savedListScrollY : savedGroupScrollY;
            if (keepY > 0) {
                targetScroll.post(new Runnable() {
                    @Override
                    public void run() {
                        targetScroll.scrollTo(0, keepY);
                    }
                });
            }
        }
        refreshSaveBar();
    }

    private void goList() {
        if (page == PAGE_LIST) return;
        savedGroupScrollY = 0;
        page = PAGE_LIST;
        renderPage(Motion.POP);
        if (content instanceof ScrollView && savedListScrollY > 0) {
            final ScrollView sv = (ScrollView) content;
            final int y = savedListScrollY;
            sv.post(() -> sv.scrollTo(0, y));
        }
    }

    private void openGroup(int index) {
        if (index < 0 || index >= BotConfigSchema.GROUPS.length) return;
        if (content instanceof ScrollView && page == PAGE_LIST) {
            savedListScrollY = ((ScrollView) content).getScrollY();
        }
        savedGroupScrollY = 0;
        page = index + 1;
        renderPage(Motion.PUSH);
    }

    private ScrollView pageShell(LinearLayout col, int bottomPad) {
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setClipChildren(false);
        scroll.setVerticalScrollBarEnabled(false);
        col.setPadding(dp(Theme.S4), dp(Theme.S3 + 4), dp(Theme.S4), bottomPad);
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        return scroll;
    }

    private int bottomPad() {
        return dp(Theme.S4);
    }

    // ---------------------------------------------------------------- 列表页
    private View listPage() {
        LinearLayout col = Ui.column(activity);

        col.addView(pageHeader("全部设置", false), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        col.addView(statusCard(), marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S3)));

        LinearLayout search = Ui.row(activity);
        EditText input = new EditText(activity);
        input.setSingleLine(true);
        input.setHint("搜设置、专页或平台");
        input.setContentDescription("搜索全部设置、专页或平台");
        input.setText(searchQuery);
        input.setSelection(searchQuery.length());
        Ui.styleInput(input, activity, t);
        input.setMinimumHeight(dp(Theme.TOUCH));
        search.addView(input, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView action = Ui.button(activity, t, shortcuts ? "完整分组" : searchQuery.isEmpty() ? "常用快捷" : "清空", false);
        LinearLayout.LayoutParams ap = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
        ap.leftMargin = dp(Theme.S1);
        search.addView(action, ap);
        LinearLayout results = Ui.column(activity);
        input.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                searchQuery = s.toString().trim();
                resultPage = 0;
                shortcuts = false;
                action.setText(searchQuery.isEmpty() ? "常用快捷" : "清空");
                populateExpertList(results);
            }
        });
        action.setOnClickListener(v -> {
            if (!searchQuery.isEmpty()) { input.setText(""); return; }
            shortcuts = !shortcuts;
            action.setText(shortcuts ? "完整分组" : "常用快捷");
            resultPage = 0;
            populateExpertList(results);
        });
        col.addView(search, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        populateExpertList(results);
        col.addView(results, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        return pageShell(col, bottomPad());
    }

    private void openDestination(BotConfigSchema.Destination d) {
        String bot = shell.currentBotId();
        switch (d) {
            case PRESET: showPresetSheet(); break;
            case MODELS: shell.pushModels(); break;
            case ACCESS: openGroupByTitle("白名单"); break;
            case GROUP: shell.pushPerGroup(); break;
            case PRIVATE: shell.pushPrivateChat(); break;
            case SAFETY: openGroupByTitle("回复与发送"); break;
            case PERSONAS: shell.pushPersonaTemplates(); break;
            case MEMORY: shell.pushMemory(); break;
            case KNOWLEDGE: shell.pushKnowledge(); break;
            case LIBRARY: shell.pushModelLibrary(); break;
            case EXTENSIONS: shell.pushExtensionLibrary(null); break;
            case TOOLS: shell.pushToolsManage(); break;
            case SKILLS: shell.pushNativeManage("skills"); break;
            case PLUGINS: shell.pushPlugins(); break;
            case MCP: shell.pushNativeManage("mcp"); break;
            case WEB: shell.pushWebSearch(); break;
            case ADMIN: shell.pushAdminCanned("admin"); break;
            case CANNED: shell.pushAdminCanned("canned"); break;
            case PLATFORMS: shell.pushBotPlatforms(bot); break;
            case QQ: shell.pushBotStart(bot); break;
            case BILI: shell.pushBiliAccounts(bot, "config"); break;
            case DOUYIN: shell.pushDouyinPlatform(bot, "config"); break;
            case CHAT: shell.pushRobotChat(bot); break;
            case RESET: confirmResetRecommendedDefaults(); break;
        }
    }

    /** 统一风格分组卡行：36dp 图标块 + 标题/说明 + 可选胶囊 + 右箭头。 */
    private void addConfigRow(LinearLayout parent, int icon, String title, String desc,
                              String pillText, View.OnClickListener click) {
        LinearLayout row = Ui.row(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(Theme.S2), 0, dp(Theme.S2));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.14f), 0, 0, dp(10)));
        tile.addView(new IconView(activity, icon, t.accent),
                new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(36), dp(36)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S2 + 2);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        if (desc != null && desc.length() > 0) {
            TextView sub = Ui.text(activity, desc, Theme.T_CAP, t.textSecondary);
            sub.setLineSpacing(dp(2), 1f);
            box.addView(sub, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(2)));
        }
        row.addView(box, blp);

        if (pillText != null && pillText.length() > 0) {
            TextView pill = Ui.pill(activity, t, pillText, Ui.TONE_OK);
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

    /** 行为场景预设选择器弹窗：4 套内置预设 + 自定义预设保存/导出/导入。 */
    @SuppressWarnings("unchecked")
    private void showPresetSheet() {
        if (!pending.isEmpty()) { cfg.toast("请先保存或放弃当前草稿，再管理预设"); return; }
        LinearLayout box = Ui.column(activity);
        final android.app.Dialog[] dlgHolder = new android.app.Dialog[1];
        String currentId = ModelsScreen.U.s(BotConfigJson.get(data, "behaviorPreset")).trim();
        if (currentId.isEmpty()) currentId = "daily-friend";

        List<BehaviorPresets.Preset> all = new ArrayList<BehaviorPresets.Preset>();
        for (BehaviorPresets.Preset p : BehaviorPresets.BUILTIN) all.add(p);
        all.addAll(BehaviorPresets.readCustomPresets(data));

        for (int i = 0; i < all.size(); i++) {
            if (i > 0) box.addView(Ui.divider(activity, t));
            final BehaviorPresets.Preset p = all.get(i);
            boolean active = p.id.equals(currentId);
            LinearLayout row = Ui.row(activity);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(Theme.S1), dp(Theme.S2), dp(Theme.S1), dp(Theme.S2));
            if (active) {
                row.setBackground(Drawables.round(Ui.alpha(t.accent, 0.12f), t.accent, dp(1), dp(Theme.R_BTN)));
            }
            LinearLayout info = Ui.column(activity);
            info.addView(Ui.strong(activity, p.name, Theme.T_BODY, t.textPrimary));
            TextView sum = Ui.text(activity, p.summary, Theme.T_CAP, t.textSecondary);
            sum.setLineSpacing(dp(2), 1f);
            info.addView(sum, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(2)));
            row.addView(info, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            row.addView(Ui.pill(activity, t, active ? "当前" : p.badge, active ? Ui.TONE_OK : Ui.TONE_NEUTRAL),
                    Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            row.setClickable(true);
            row.setOnClickListener(v -> {
                if (dlgHolder[0] != null) dlgHolder[0].dismiss();
                applyBehaviorPreset(p);
            });
            box.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }

        dlgHolder[0] = PromptSheet.custom(
                activity, t, "选择行为场景预设", box,
                "保存当前为自定义预设", (d, btn) -> {
                    d.dismiss();
                    askSaveCustomPreset();
                },
                "导出/导入脱敏预设 JSON", (d, btn) -> {
                    d.dismiss();
                    showExportImportPresetDialog();
                },
                "关闭", (d, btn) -> d.dismiss(),
                false, false, null, null
        );
    }

    private void applyBehaviorPreset(BehaviorPresets.Preset p) {
        if (!pending.isEmpty()) { cfg.toast("请先保存或放弃当前草稿，再切换预设"); return; }
        try {
            Object merged = BehaviorPresets.applyPatch(data, p.id, p.patchJson);
            BotConfigJson.syncPresetAliases(merged, BotConfigJson.parse(p.patchJson));
            saves.save(data, merged, result -> {
                data = result;
                cfg.toast("已切换至预设「" + p.name + "」");
                renderPage(Motion.FADE);
            });
        } catch (Throwable ex) {
            cfg.toast("应用预设出错：" + describe(ex));
        }
    }

    @SuppressWarnings("unchecked")
    private void askSaveCustomPreset() {
        ModelsScreen.W.textDialog(activity, t, "保存当前配置为自定义预设",
                "给这套行为配置起个名字（不含 API Key 与白名单）", "",
                InputType.TYPE_CLASS_TEXT, false, null, name -> {
                    String n = name == null ? "" : name.trim();
                    if (n.isEmpty()) return;
                    try {
                        Object base = (data instanceof Map) ? BotConfigJson.deepCopy(data) : new LinkedHashMap<String, Object>();
                        Map<String, Object> rootMap = (Map<String, Object>) base;
                        List<Object> list = BotConfigJson.asArray(rootMap.get("customBehaviorPresets"));
                        if (list == null) {
                            list = new ArrayList<Object>();
                            rootMap.put("customBehaviorPresets", list);
                        }
                        String id = "custom-" + Long.toString(System.currentTimeMillis(), 36);
                        Map<String, Object> item = new LinkedHashMap<String, Object>();
                        item.put("id", id);
                        item.put("name", n);
                        item.put("summary", "自定义保存于 " + DashApi.when(System.currentTimeMillis()));
                        item.put("patch", BehaviorPresets.extractSafePatch(data));
                        list.add(item);
                        rootMap.put("behaviorPreset", id);
                        saves.save(data, rootMap, result -> {
                            data = result;
                            cfg.toast("已保存自定义预设「" + n + "」");
                            renderPage(Motion.FADE);
                        });
                    } catch (Throwable ex) {
                        cfg.toast("保存失败：" + describe(ex));
                    }
                });
    }

    private void showExportImportPresetDialog() {
        String exported = BehaviorPresets.exportCurrentSanitized(data, BehaviorPresets.activePresetName(data));
        new android.app.AlertDialog.Builder(activity)
                .setTitle("脱敏预设导入 / 导出")
                .setMessage("导出仅包含行为参数（已自动剔除全部 API Key、令牌、QQ 号与白名单），可放心分享或导入他人预设。")
                .setPositiveButton("复制当前脱敏 JSON", (d, w) -> {
                    android.content.ClipboardManager cm = (android.content.ClipboardManager)
                            activity.getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(android.content.ClipData.newPlainText("whale-preset", exported));
                        cfg.toast("已复制脱敏预设 JSON 到剪贴板");
                    }
                })
                .setNeutralButton("粘贴 JSON 导入", (d, w) -> ModelsScreen.W.textDialog(
                        activity, t, "导入脱敏行为预设 JSON",
                        "粘贴 whale-behavior-preset-v1 JSON（自动过滤密钥与白名单）", "",
                        InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true, null,
                        raw -> {
                            try {
                                BehaviorPresets.Preset imported = BehaviorPresets.parseImported(raw);
                                applyBehaviorPreset(imported);
                            } catch (Throwable ex) {
                                cfg.toast("导入失败：" + describe(ex));
                            }
                        }))
                .setNegativeButton("取消", null)
                .show();
    }

    private TextView blockLabel(String title, boolean accent) {
        TextView tv = Ui.strong(activity, title, Theme.T_CAP, accent ? t.accent : t.textTertiary);
        tv.setLetterSpacing(0.08f);
        return tv;
    }

    private int findGroupIndexByTitle(String prefix) {
        if (prefix == null) return -1;
        for (int i = 0; i < BotConfigSchema.GROUPS.length; i++) {
            String title = BotConfigSchema.GROUPS[i].title;
            if (title != null && title.startsWith(prefix)) return i;
        }
        return -1;
    }

    /**
     * 一键恢复推荐默认行为与 QQ 防风控基线（仅重置行为参数，绝不清除 API Key / 白名单 / 人设 / 管理员库 / 固定回复 / MCP / 插件）。
     */
    private void confirmResetRecommendedDefaults() {
        new android.app.AlertDialog.Builder(activity)
                .setTitle("恢复默认行为预设（日常群友）")
                .setMessage("将发信限频（10/分、180/时、单群 6/分 80/时、850ms+950ms 抖动）、防风控、拟人化、记忆、免密搜索与默认行为恢复为「日常群友（默认）」预设。\n\n你的 API Key、模型供应商、白名单/黑名单、人设、管理员库、固定回复、MCP 与插件均完整保留。")
                .setNegativeButton("取消", null)
                .setPositiveButton("确认恢复", (d, w) -> applyBehaviorPreset(BehaviorPresets.BUILTIN[0]))
                .show();
    }

    private void openGroupByTitle(String prefix) {
        int idx = findGroupIndexByTitle(prefix);
        if (idx >= 0) openGroup(idx);
    }

    private View l1EntryCard(int icon, String title, String desc, View.OnClickListener click) {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3));
        card.addView(row, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, icon, t.accent),
                new FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(44), dp(44)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        TextView sub = Ui.text(activity, desc, Theme.T_CAP, t.textSecondary);
        sub.setLineSpacing(dp(2), 1f);
        box.addView(sub, marginTop(Ui.llp(WRAP_CONTENT, WRAP_CONTENT), dp(4)));
        row.addView(box, blp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));
        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(click);
        return card;
    }

    private void populateExpertList(LinearLayout host) {
        host.removeAllViews();
        dots.clear();
        if (shortcuts || !searchQuery.isEmpty()) {
            List<BotConfigSchema.Hit> hits = BotConfigSchema.search(searchQuery, shortcuts, BotConfigJson::isSecret);
            if (hits.isEmpty()) {
                host.addView(hintText("没有匹配项。试试分组名、配置路径或平台名。"));
                return;
            }
            int pages = (hits.size() + SEARCH_PAGE_SIZE - 1) / SEARCH_PAGE_SIZE;
            resultPage = Math.min(resultPage, pages - 1);
            int start = resultPage * SEARCH_PAGE_SIZE;
            host.addView(blockLabel((shortcuts ? "常用快捷" : "搜索结果") + " · " + hits.size() + " 项", true),
                    marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
            if (pages > 1) addPager(host, pages);
            for (int i = start; i < Math.min(start + SEARCH_PAGE_SIZE, hits.size()); i++) {
                BotConfigSchema.Hit hit = hits.get(i);
                LinearLayout inner = Ui.addCard(host, activity, t, Theme.S2);
                if (hit.destination != null) {
                    addDestination(inner, hit.destination);
                    continue;
                }
                BotConfigSchema.Group group = BotConfigSchema.GROUPS[hit.group];
                addConfigRow(inner, group.icon, group.title + " / " + hit.section.title, hit.field.path,
                        null, v -> locate(hit));
                inner.addView(fieldBlock(hit.field), marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
            }
            if (pages > 1) addPager(host, pages);
            return;
        }
        LinearLayout directory = Ui.row(activity);
        directory.addView(blockLabel("完整分组 · " + BotConfigSchema.totalFieldCount() + " 项", true),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView jump = Ui.button(activity, t, "专页与平台", false);
        directory.addView(jump, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        host.addView(directory, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        LinearLayout groupsCard = Ui.addCard(host, activity, t, Theme.S1);
        boolean first = true;
        for (int i = 0; i < BotConfigSchema.GROUPS.length; i++) {
            final int gi = i;
            BotConfigSchema.Group g = BotConfigSchema.GROUPS[i];
            if (g.fieldCount() == 0) continue;
            if (!first) groupsCard.addView(Ui.divider(activity, t));
            first = false;
            addConfigRow(groupsCard, g.icon, g.title, g.desc, g.fieldCount() + " 项", v -> openGroup(gi));
        }
        TextView title = blockLabel("专页与平台", true);
        host.addView(title, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S3)));
        jump.setOnClickListener(v -> { if (content instanceof ScrollView) scrollTo((ScrollView) content, title); });
        LinearLayout destinations = Ui.addCard(host, activity, t, Theme.S1);
        for (BotConfigSchema.Destination d : BotConfigSchema.Destination.values()) {
            if (destinations.getChildCount() > 0) destinations.addView(Ui.divider(activity, t));
            addDestination(destinations, d);
        }
    }

    private void addDestination(LinearLayout host, BotConfigSchema.Destination d) {
        String desc = d == BotConfigSchema.Destination.PRESET ? "当前：" + BehaviorPresets.activePresetName(data) : d.desc;
        addConfigRow(host, d.icon, d.title, desc, null, v -> openDestination(d));
    }

    private void addPager(LinearLayout host, int pages) {
        LinearLayout row = Ui.row(activity);
        for (int step : new int[]{-1, 1}) {
            if (step == 1) {
                TextView counter = hintText((resultPage + 1) + " / " + pages);
                counter.setGravity(Gravity.CENTER);
                counter.setPadding(dp(Theme.S1), 0, dp(Theme.S1), 0);
                row.addView(counter, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
            }
            TextView button = Ui.button(activity, t, step < 0 ? "上一页" : "下一页", false);
            Ui.enabled(button, resultPage + step >= 0 && resultPage + step < pages);
            button.setOnClickListener(v -> {
                resultPage = Math.max(0, Math.min(resultPage + step, pages - 1));
                populateExpertList(host);
                if (content instanceof ScrollView) ((ScrollView) content).scrollTo(0, 0);
            });
            row.addView(button, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        }
        host.addView(row, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
    }

    private void locate(BotConfigSchema.Hit hit) {
        openGroup(hit.group);
        if (!(content instanceof ScrollView)) return;
        ScrollView scroll = (ScrollView) content;
        View field = scroll.findViewWithTag(hit.field.path);
        if (field != null) scrollTo(scroll, field);
    }

    private void scrollTo(ScrollView scroll, View field) {
        scroll.post(() -> {
            if (scroll != content || !field.isAttachedToWindow()) return;
            android.graphics.Rect rect = new android.graphics.Rect();
            field.getDrawingRect(rect);
            scroll.offsetDescendantRectToMyCoords(field, rect);
            scroll.scrollTo(0, Math.max(0, rect.top - dp(Theme.S2)));
        });
    }

    private View statusCard() {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout box = Ui.column(activity);
        box.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));
        card.addView(box, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout row = Ui.row(activity);
        IconView dot = new IconView(activity, IconView.DOT, cfg.botRunning() ? t.accent : t.textTertiary);
        row.addView(dot, Ui.llp(dp(8), dp(8)));
        lastOnlineText = onlineText();
        onlineLine = Ui.text(activity, lastOnlineText, Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams olLp = Ui.llp(0, WRAP_CONTENT);
        olLp.weight = 1f;
        olLp.leftMargin = dp(6);
        row.addView(onlineLine, olLp);

        TextView again = Ui.button(activity, t, "重新读取", false);
        again.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                confirmReload();
            }
        });
        row.addView(again, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        box.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        String summary = loaded
                ? ("可搜 " + BotConfigSchema.totalFieldCount() + " 个字段及专页、平台入口")
                : "未载入配置。";
        TextView info = Ui.text(activity, summary, Theme.T_CAP, t.textSecondary);
        info.setLineSpacing(dp(3), 1f);
        box.addView(info, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        if (pending.size() > 0) {
            TextView dirty = Ui.text(activity,
                    "有 " + pending.size() + " 项改动还没保存", Theme.T_CAP, t.toneStrong);
            dirty.setTypeface(Typeface.DEFAULT_BOLD);
            box.addView(dirty, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        }
        return card;
    }

    private String onlineText() {
        return cfg.botRunning() ? "运行端在线" : "运行端离线 · 保存后下次启动生效";
    }

    private View groupCard(final int index) {
        final BotConfigSchema.Group g = BotConfigSchema.GROUPS[index];
        FrameLayout card = Ui.card(activity, t);

        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3));
        card.addView(row, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, g.icon, t.accent),
                new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(46), dp(46)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, g.title, Theme.T_CARD, t.textPrimary),
                Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        if (g.desc != null && g.desc.length() > 0) {
            TextView desc = Ui.text(activity, g.desc, Theme.T_CAP, t.textSecondary);
            desc.setLineSpacing(dp(2), 1f);
            desc.setMaxLines(3);
            box.addView(desc, marginTop(Ui.llp(WRAP_CONTENT, WRAP_CONTENT), dp(4)));
        }
        row.addView(box, blp);

        TextView badge = Ui.text(activity, g.fieldCount() + " 项", Theme.T_CAP, t.toneStrong);
        badge.setTypeface(Typeface.DEFAULT_BOLD);
        badge.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), Ui.alpha(t.accent, 0.30f),
                dp(1), dp(Theme.R_PILL)));
        badge.setPadding(dp(8), dp(4), dp(8), dp(4));
        row.addView(badge, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

        IconView chev = new IconView(activity, IconView.CHEV_R, t.textTertiary);
        LinearLayout.LayoutParams clp = Ui.llp(dp(20), dp(20));
        clp.leftMargin = dp(Theme.S1);
        row.addView(chev, clp);

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                openGroup(index);
            }
        });
        return card;
    }

    // ---------------------------------------------------------------- 组页

    /**
     * 「模型与接口」组顶部的入口卡：进「模型与 Key」页（{@link ModelsScreen}）。
     *
     * <p>为什么不把 Key 直接做成这一页的文本框：密钥**永远不能回显**（运行端只给 hasXxx），
     * 一个用途又要同时选「渠道 + 模型 + 思考档位」，普通表单控件表达不了 —— 那三件事都在专门页里做。
     */
    private View modelsEntryCard() {
        FrameLayout card = Ui.card(activity, t);

        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.TUNE, t.accent),
                new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(46), dp(46)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, "模型与 Key", Theme.T_CARD, t.textPrimary),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        TextView sub = Ui.text(activity,
                "选模型、填 Key、调思考强度",
                Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(Theme.S1 + 2);
        box.addView(sub, slp);
        row.addView(box, blp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                shell.pushModels();
            }
        });
        return card;
    }

    /** 白名单组顶部的入口卡：进「按群设置」。 */
    private View perGroupEntryCard() {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.TUNE, t.accent),
                new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(46), dp(46)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, "按群设置", Theme.T_CARD, t.textPrimary),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        TextView sub = Ui.text(activity, "每个群单独定模式与回复概率", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(Theme.S1 + 2);
        box.addView(sub, slp);
        row.addView(box, blp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                shell.pushPerGroup();
            }
        });
        return card;
    }

    /** 人格组顶部的入口卡：进「人格模板」。 */
    private View personaEntryCard() {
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
        box.addView(Ui.strong(activity, "人格模板", Theme.T_CARD, t.textPrimary),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        TextView sub = Ui.text(activity, "多个模板随时切换", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(Theme.S1 + 2);
        box.addView(sub, slp);
        row.addView(box, blp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                shell.pushPersonaTemplates();
            }
        });
        return card;
    }

    /** 知识库组顶部的入口卡：进我们自己的「知识库」页。 */
    private View kbEntryCard() {
        FrameLayout card = Ui.card(activity, t);
        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S2 + 2), dp(Theme.S3));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout tile = new FrameLayout(activity);
        tile.setBackground(Drawables.round(Ui.alpha(t.accent, 0.16f), 0, 0, dp(Theme.R_TILE)));
        tile.addView(new IconView(activity, IconView.BOX, t.accent),
                new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        row.addView(tile, Ui.llp(dp(46), dp(46)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, "资料库与向量模型", Theme.T_CARD, t.textPrimary),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        TextView sub = Ui.text(activity, "管资料库、填向量模型", Theme.T_CAP, t.textSecondary);
        LinearLayout.LayoutParams slp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        slp.topMargin = dp(Theme.S1 + 2);
        box.addView(sub, slp);
        row.addView(box, blp);

        row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(20), dp(20)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                shell.pushKnowledge();
            }
        });
        return card;
    }

    private View groupPage(BotConfigSchema.Group g) {
        LinearLayout col = Ui.column(activity);

        col.addView(pageHeader(g.title, true), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        // 一级「核心配置」页已统一提供「模型分配 / 按群设置 / 人设管理 / 知识库」入口，分组内不再重复堆叠跳转卡（A25）

        for (int i = 0; i < g.sections.length; i++) {
            BotConfigSchema.Section sec = g.sections[i];
            TextView label = Ui.strong(activity, sec.title, Theme.T_CAP, t.textTertiary);
            label.setLetterSpacing(0.08f);
            col.addView(label, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S4)));

            if (sec.note != null && sec.note.length() > 0) {
                TextView note = Ui.text(activity, sec.note, Theme.T_CAP, t.textTertiary);
                note.setLineSpacing(dp(3), 1f);
                col.addView(note, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(6)));
            }

            FrameLayout card = Ui.card(activity, t);
            LinearLayout inner = Ui.column(activity);
            inner.setPadding(dp(Theme.S3 + 2), dp(Theme.S3), dp(Theme.S3 + 2), dp(Theme.S3 + 2));
            card.addView(inner, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

            int shown = 0;
            for (int k = 0; k < sec.fields.length; k++) {
                BotConfigSchema.Field f = sec.fields[k];
                if (f == null || BotConfigJson.isSecret(f.path)) continue; // 兜底过滤
                View block = fieldBlock(f);
                block.setTag(f.path);
                inner.addView(block, shown == 0
                        ? Ui.llp(MATCH_PARENT, WRAP_CONTENT)
                        : marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S3)));
                shown++;
            }
            if (shown == 0) {
                inner.addView(Ui.text(activity, "这一节没有可编辑项。", Theme.T_CAP, t.textTertiary),
                        Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            }
            col.addView(card, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));
        }

        // 只有真的有字段时才显示「保存与生效」这张提示卡（空的组页只剩一张入口卡，不需要它）。
        FrameLayout note = Ui.card(activity, t);
        LinearLayout noteBox = Ui.column(activity);
        noteBox.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));
        note.addView(noteBox, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        TextView noteTitle = Ui.strong(activity, "保存与生效", Theme.T_CAP, t.textPrimary);
        noteBox.addView(noteTitle, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        TextView noteBody = Ui.text(activity, "点保存才写回；没改过的字段原样保留。",
                Theme.T_CAP, t.textSecondary);
        noteBody.setLineSpacing(dp(3), 1f);
        noteBox.addView(noteBody, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        if (g.fieldCount() > 0) {
            col.addView(note, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S3)));
        }

        return pageShell(col, bottomPad());
    }

    private LinearLayout pageHeader(String title, final boolean backToList) {
        LinearLayout row = Ui.row(activity);

        FrameLayout back = new FrameLayout(activity);
        back.setBackground(Drawables.circle(t.ghostFill, t.ghostStroke, dp(1)));
        back.setClickable(true);
        back.setFocusable(true);
        IconView chev = new IconView(activity, IconView.CHEV_L, t.textPrimary);
        back.addView(chev, new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        back.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                if (backToList) {
                    goList();
                } else {
                    shell.handleBack();
                }
            }
        });
        Ui.press(back, 0.9f);
        row.addView(back, Ui.llp(dp(Theme.TOUCH), dp(Theme.TOUCH)));

        TextView tv = Ui.strong(activity, title, Theme.T_TITLE, t.textPrimary);
        tv.setSingleLine(true);
        tv.setAutoSizeTextTypeUniformWithConfiguration(
                14, Theme.T_TITLE, 1, TypedValue.COMPLEX_UNIT_SP);
        LinearLayout.LayoutParams tlp = Ui.llp(0, WRAP_CONTENT);
        tlp.weight = 1f;
        tlp.leftMargin = dp(Theme.S3);
        row.addView(tv, tlp);

        row.setLayoutParams(new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        return row;
    }

    // ================================================================ 字段控件

    private View fieldBlock(BotConfigSchema.Field f) {
        switch (f.type) {
            case BotConfigSchema.BOOL:
                return boolBlock(f);
            case BotConfigSchema.ENUM:
                return enumBlock(f);
            case BotConfigSchema.LIST:
                return listBlock(f);
            case BotConfigSchema.MULTI:
                return editBlock(f, true);
            case BotConfigSchema.MAP:
                return mapBlock(f);
            default:
                return editBlock(f, false);
        }
    }

    private View boolBlock(final BotConfigSchema.Field f) {
        LinearLayout row = Ui.row(activity);

        LinearLayout txt = Ui.column(activity);
        txt.addView(labelRow(f), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        LinearLayout.LayoutParams tlp = Ui.llp(0, WRAP_CONTENT);
        tlp.weight = 1f;
        tlp.rightMargin = dp(Theme.S2);
        row.addView(txt, tlp);

        BotConfigToggle toggle = new BotConfigToggle(activity, t, boolOf(f),
                new BotConfigToggle.OnChange() {
                    @Override
                    public void onChanged(boolean on) {
                        Pending p = new Pending();
                        p.bool = Boolean.valueOf(on);
                        pending.put(f.path, p);
                        afterEdit(f);
                    }
                });
        row.addView(toggle, Ui.llp(dp(46), dp(28)));
        return row;
    }

    private View editBlock(final BotConfigSchema.Field f, boolean multiline) {
        LinearLayout col = Ui.column(activity);
        col.addView(labelRow(f), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        String notice = BotConfigJson.aliasNotice(data, f.path);
        if (!notice.isEmpty()) col.addView(hintText(notice));

        final EditText e = new EditText(activity);
        e.setTextSize(Theme.T_BODY);
        e.setTextColor(t.textPrimary);
        e.setHintTextColor(Ui.alpha(t.textSecondary, 0.75f));
        e.setBackground(Drawables.round(Ui.alpha(t.textPrimary, t.dark ? 0.08f : 0.05f),
                t.ghostStroke, dp(1), dp(Theme.R_BTN)));
        e.setPadding(dp(Theme.S2), dp(Theme.S2), dp(Theme.S2), dp(Theme.S2));
        e.setSelectAllOnFocus(false);
        e.setImeOptions(android.view.inputmethod.EditorInfo.IME_FLAG_NO_EXTRACT_UI);

        if (multiline) {
            e.setSingleLine(false);
            e.setMinLines(4);
            e.setMaxLines(12);
            e.setGravity(Gravity.TOP | Gravity.START);
            e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                    | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
            e.setLineSpacing(dp(2), 1f);
        } else {
            e.setSingleLine(true);
            e.setInputType(inputTypeOf(f));
        }
        if (f.maxChars > 0) {
            e.setFilters(new InputFilter[]{new InputFilter.LengthFilter(f.maxChars)});
        }
        e.setHint(f.placeholder == null ? "未设置" : f.placeholder);

        String current = displayOf(f);
        e.setText(current == null ? "" : current);

        e.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
            }

            @Override
            public void afterTextChanged(Editable s) {
                Pending p = new Pending();
                p.text = s == null ? "" : s.toString();
                pending.put(f.path, p);
                afterEdit(f);
            }
        });

        if (multiline && ("persona.roleText".equals(f.path) || "persona.customRules".equals(f.path))) {
            col.addView(ToolsManageScreen.buildQuickInsertBar(activity, t, () -> e),
                    marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        }
        col.addView(e, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        return col;
    }

    private int inputTypeOf(BotConfigSchema.Field f) {
        if (f.type == BotConfigSchema.INT) {
            return InputType.TYPE_CLASS_NUMBER | (f.min < 0 ? InputType.TYPE_NUMBER_FLAG_SIGNED : 0);
        }
        if (f.type == BotConfigSchema.DEC) {
            return InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL | InputType.TYPE_NUMBER_FLAG_SIGNED;
        }
        return InputType.TYPE_CLASS_TEXT;
    }

    private View enumBlock(final BotConfigSchema.Field f) {
        LinearLayout col = Ui.column(activity);
        col.addView(labelRow(f), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        HorizontalScrollView hs = new HorizontalScrollView(activity);
        hs.setHorizontalScrollBarEnabled(false);
        hs.setClipToPadding(false);
        LinearLayout row = Ui.row(activity);
        row.setPadding(0, 0, dp(Theme.S1), 0);
        hs.addView(row, new LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT));

        final ArrayList<TextView> chips = new ArrayList<TextView>();
        final String[] values = f.values == null ? new String[0] : f.values;
        final String[] labels = f.valueLabels == null ? values : f.valueLabels;
        String current = displayOf(f);

        for (int i = 0; i < values.length; i++) {
            final int idx = i;
            TextView chip = Ui.text(activity, labels[i], Theme.T_CAP, t.textSecondary);
            chip.setTypeface(Typeface.DEFAULT_BOLD);
            chip.setPadding(dp(Theme.S2), dp(8), dp(Theme.S2), dp(8));
            chip.setClickable(true);
            chip.setFocusable(true);
            chip.setMinHeight(dp(36));
            chip.setGravity(Gravity.CENTER);
            chips.add(chip);
            Ui.press(chip, 0.95f);
            chip.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    Pending p = new Pending();
                    p.text = values[idx];
                    pending.put(f.path, p);
                    for (int k = 0; k < chips.size(); k++) paintChip(chips.get(k), k == idx);
                    afterEdit(f);
                }
            });
            LinearLayout.LayoutParams clp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            if (i > 0) clp.leftMargin = dp(Theme.S1);
            row.addView(chip, clp);
            boolean on = current != null && current.equals(values[i]);
            paintChip(chip, on);
        }

        col.addView(hs, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        return col;
    }

    private void paintChip(TextView chip, boolean selected) {
        if (selected) {
            chip.setTextColor(t.onAccent);
            chip.setBackground(Drawables.round(t.accent, 0, 0, dp(Theme.R_PILL)));
            chip.setElevation(dp(2));
        } else {
            chip.setTextColor(t.ghostText);
            chip.setBackground(Drawables.round(t.ghostFill, t.ghostStroke, dp(1), dp(Theme.R_PILL)));
            chip.setElevation(dp(0));
        }
    }

    // ---------------------------------------------------------------- 字符串列表
    private static final class ListState {
        final ArrayList<String> values = new ArrayList<String>();
        LinearLayout rows;
    }

    private View listBlock(final BotConfigSchema.Field f) {
        LinearLayout col = Ui.column(activity);
        col.addView(labelRow(f), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        final ListState st = new ListState();
        Pending p = pending.get(f.path);
        if (p != null && p.list != null) {
            st.values.addAll(p.list);
        } else {
            List<Object> arr = BotConfigJson.asArray(BotConfigJson.get(data, f.path));
            if (arr != null) {
                for (int i = 0; i < arr.size(); i++) {
                    Object o = arr.get(i);
                    if (o == null || o == BotConfigJson.NULL) continue;
                    if (o instanceof BotConfigJson.Num) {
                        st.values.add(((BotConfigJson.Num) o).raw);
                    } else {
                        st.values.add(String.valueOf(o));
                    }
                }
            }
        }

        st.rows = Ui.column(activity);
        col.addView(st.rows, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));

        TextView add = Ui.button(activity, t, "＋ 添加一行", false);
        add.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                st.values.add("");
                putList(f, st);
                rebuildListRows(f, st);
            }
        });

        // 白名单 / 黑名单那四个 LIST 字段：在「添加一行」旁边多一个「从会话选择」。
        // 其它 LIST 字段（关键词、群游戏…）走 else 分支，布局与以前逐像素一致。
        boolean pickable = f.path != null
                && (f.path.startsWith("allow.") || f.path.startsWith("deny."));
        if (pickable) {
            final int kind = f.path.endsWith(".groups")
                    ? WhitelistPicker.KIND_GROUP : WhitelistPicker.KIND_PRIVATE;

            LinearLayout bar = Ui.row(activity);
            LinearLayout.LayoutParams alp = Ui.llp(0, WRAP_CONTENT);
            alp.weight = 1f;
            bar.addView(add, alp);

            TextView pick = Ui.button(activity, t, "从会话选择", false);
            pick.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    // already 传的是 pending 里的当前值（含本次已编辑但没保存的），不是配置里的旧值
                    WhitelistPicker.show(activity, t, f.label,
                            new ArrayList<String>(st.values), kind,
                            new WhitelistPicker.Callback() {
                                @Override
                                public void onPicked(List<String> ids, List<String> removed) {
                                    boolean changed = false;
                                    // 先做「取消勾选 = 移除」：只动列表里真的显示过的号码，
                                    // 手填的号码（不在会话列表里）原样保留。
                                    if (removed != null && !removed.isEmpty()) {
                                        for (int i = st.values.size() - 1; i >= 0; i--) {
                                            String one = st.values.get(i) == null ? "" : st.values.get(i).trim();
                                            if (removed.contains(one)) {
                                                st.values.remove(i);
                                                changed = true;
                                            }
                                        }
                                    }
                                    if (ids != null && !ids.isEmpty()) {
                                        ArrayList<String> merged = WhitelistPicker.mergeIds(st.values, ids);
                                        if (merged.size() != st.values.size()) changed = true;
                                        st.values.clear();
                                        st.values.addAll(merged);
                                    }
                                    if (!changed) return;
                                    putList(f, st);          // 写 pending + 点「已改」+ 刷保存栏
                                    rebuildListRows(f, st);  // 立刻重绘行
                                }
                            });
                }
            });
            LinearLayout.LayoutParams plp = Ui.llp(0, WRAP_CONTENT);
            plp.weight = 1f;
            plp.leftMargin = dp(Theme.S1);
            bar.addView(pick, plp);
            col.addView(bar, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        } else {
            col.addView(add, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        }

        rebuildListRows(f, st);
        return col;
    }

    private void rebuildListRows(final BotConfigSchema.Field f, final ListState st) {
        st.rows.removeAllViews();
        if (st.values.isEmpty()) {
            st.rows.addView(Ui.text(activity, "（空）", Theme.T_CAP, t.textTertiary),
                    Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            return;
        }
        for (int i = 0; i < st.values.size(); i++) {
            final int idx = i;

            LinearLayout row = Ui.row(activity);

            final EditText e = new EditText(activity);
            e.setTextSize(Theme.T_BODY);
            e.setTextColor(t.textPrimary);
            e.setHintTextColor(Ui.alpha(t.textSecondary, 0.75f));
            e.setBackground(Drawables.round(Ui.alpha(t.textPrimary, t.dark ? 0.08f : 0.05f),
                    t.ghostStroke, dp(1), dp(Theme.R_BTN)));
            e.setPadding(dp(Theme.S2), dp(8), dp(Theme.S2), dp(8));
            e.setSingleLine(true);
            e.setInputType(InputType.TYPE_CLASS_TEXT);
            e.setHint(f.placeholder == null ? "留空则忽略这一行" : f.placeholder);
            e.setText(st.values.get(idx));
            e.addTextChangedListener(new TextWatcher() {
                @Override
                public void beforeTextChanged(CharSequence s, int start, int count, int after) {
                }

                @Override
                public void onTextChanged(CharSequence s, int start, int before, int count) {
                }

                @Override
                public void afterTextChanged(Editable s) {
                    if (idx >= st.values.size()) return;
                    st.values.set(idx, s == null ? "" : s.toString());
                    putList(f, st);
                }
            });
            LinearLayout.LayoutParams elp = Ui.llp(0, WRAP_CONTENT);
            elp.weight = 1f;
            row.addView(e, elp);

            FrameLayout del = new FrameLayout(activity);
            del.setBackground(Drawables.circle(t.ghostFill, t.ghostStroke, dp(1)));
            del.setClickable(true);
            del.setFocusable(true);
            del.setContentDescription("删除第 " + (idx + 1) + " 行");
            del.addView(new IconView(activity, IconView.CLOSE, t.textSecondary),
                    new FrameLayout.LayoutParams(dp(Theme.S4), dp(Theme.S4), Gravity.CENTER));
            del.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    if (idx >= st.values.size()) return;
                    st.values.remove(idx);
                    putList(f, st);
                    rebuildListRows(f, st);
                }
            });
            Ui.press(del, 0.9f);
            LinearLayout.LayoutParams dlp = Ui.llp(dp(Theme.TOUCH), dp(Theme.TOUCH));
            dlp.leftMargin = dp(Theme.S1);
            row.addView(del, dlp);

            LinearLayout.LayoutParams rlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            if (idx > 0) rlp.topMargin = dp(Theme.S1);
            st.rows.addView(row, rlp);
        }
    }

    private void putList(BotConfigSchema.Field f, ListState st) {
        Pending p = new Pending();
        p.list = new ArrayList<String>(st.values);
        pending.put(f.path, p);
        afterEdit(f);
    }

    // ---------------------------------------------------------------- 键值映射
    /**
     * 键值映射（{@link BotConfigSchema#MAP}）：每群回复概率这类「群号 → 值」的配置。
     *
     * <p>种子取值顺序：**pending 优先**（页面重建后改动还在），其次配置里现成的对象。
     * 每次增删改都写回 {@code pending.map} 并走 {@link #afterEdit}，写盘仍然只发生在点保存时。
     */
    private View mapBlock(BotConfigSchema.Field f) {
        LinearLayout col = Ui.column(activity);
        col.addView(labelRow(f), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        BotConfigMap ctl = new BotConfigMap(activity, f, mapSeed(f), new BotConfigMap.Listener() {
            @Override
            public void onChanged(LinkedHashMap<String, String> entries) {
                Pending p = new Pending();
                p.map = entries == null
                        ? new LinkedHashMap<String, String>()
                        : new LinkedHashMap<String, String>(entries);
                pending.put(f.path, p);
                afterEdit(f);
            }
        }, t);
        col.addView(ctl, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S1)));
        return col;
    }

    /**
     * 控件的初始值：pending 里已有改动就用它，否则读配置里的对象。
     *
     * <p>数字按 {@link BotConfigJson.Num} 的原始字面量取（{@code 0.5} 不会变成
     * {@code 0.5000000000000001}）；值是 {@code null} 的条目直接跳过 —— 映射里没有「空值」这种状态，
     * 硬塞一个空串会让用户在保存时才撞上校验。
     */
    private LinkedHashMap<String, String> mapSeed(BotConfigSchema.Field f) {
        LinkedHashMap<String, String> out = new LinkedHashMap<String, String>();
        Pending p = pending.get(f.path);
        if (p != null && p.map != null) {
            out.putAll(p.map);
            return out;
        }
        Map<String, Object> obj = BotConfigJson.asObject(BotConfigJson.get(data, f.path));
        if (obj == null) return out;
        for (Map.Entry<String, Object> en : obj.entrySet()) {
            String k = en.getKey() == null ? "" : en.getKey().trim();
            if (k.length() == 0 || !k.equals(en.getKey()) || out.containsKey(k)) continue;
            Object v = en.getValue();
            if (v == null || v == BotConfigJson.NULL) continue;
            if (v instanceof BotConfigJson.Num) {
                out.put(k, ((BotConfigJson.Num) v).raw);
            } else if (v instanceof Map || v instanceof List) {
                continue; // 嵌套结构不是这个控件能编辑的，别把它拍平成"[object]"
            } else {
                out.put(k, String.valueOf(v));
            }
        }
        return out;
    }

    // ================================================================ 通用小件

    private LinearLayout labelRow(final BotConfigSchema.Field f) {
        LinearLayout row = Ui.row(activity);
        TextView label = Ui.text(activity, f.label, Theme.T_BODY, t.textPrimary);
        label.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams llp = Ui.llp(0, WRAP_CONTENT);
        llp.weight = 1f;
        row.addView(label, llp);

        if (isHighRiskField(f.path)) {
            TextView risk = Ui.pill(activity, t, "高危", Ui.TONE_WARN);
            LinearLayout.LayoutParams rlp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            rlp.leftMargin = dp(6);
            row.addView(risk, rlp);
        }

        View dot = new View(activity);
        dot.setBackground(Drawables.circle(t.accent, 0, 0));
        dot.setVisibility(pending.containsKey(f.path) ? View.VISIBLE : View.GONE);
        LinearLayout.LayoutParams dlp = Ui.llp(dp(6), dp(6));
        dlp.leftMargin = dp(6);
        row.addView(dot, dlp);
        dots.put(f.path, dot);

        // ★ 轻量「?」按需说明按钮：行内零长灰字，点击弹出完整解释、范围与风险提示（彻底废除 10 字截断）
        if (f.hint != null && f.hint.trim().length() > 0) {
            FrameLayout q = new FrameLayout(activity);
            q.setContentDescription(f.label + "，查看说明");
            IconView question = new IconView(activity, IconView.HELP, t.toneStrong);
            question.setBackground(Drawables.circle(Ui.alpha(t.accent, 0.14f), Ui.alpha(t.accent, 0.35f), dp(1)));
            q.addView(question, new FrameLayout.LayoutParams(dp(Theme.S4), dp(Theme.S4), Gravity.CENTER));
            q.setClickable(true);
            q.setFocusable(true);
            q.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    StringBuilder info = new StringBuilder();
                    if (isHighRiskField(f.path)) {
                        info.append("【高风险配置】修改前请确认影响范围。\n\n");
                    }
                    info.append(f.hint.trim());
                    if (f.type == BotConfigSchema.INT || f.type == BotConfigSchema.DEC) {
                        info.append("\n\n允许范围：").append(BotConfigJson.pretty(f.min, 3))
                                .append(" ~ ").append(BotConfigJson.pretty(f.max, 3));
                    }
                    info.append("\n配置路径：").append(f.path);
                    ModelsScreen.W.infoDialog(activity, t, f.label, info.toString());
                }
            });
            LinearLayout.LayoutParams qlp = Ui.llp(dp(Theme.TOUCH), dp(Theme.TOUCH));
            row.addView(q, qlp);
        }

        return row;
    }

    private static boolean isHighRiskField(String path) {
        if (path == null) return false;
        return "allowAllWhenEmpty".equals(path)
                || "qzoneInteractions.enabled".equals(path)
                || "moderation.actions.kick".equals(path)
                || "moderation.actions.ban".equals(path)
                || "identityPilot.incomingFriendRequest.autoWhitelist".equals(path)
                || "plugins.requireNetworkIsolation".equals(path);
    }

    private TextView hintText(String hint) {
        TextView v = Ui.text(activity, hint, Theme.T_CAP, t.textSecondary);
        v.setLineSpacing(dp(3), 1f);
        return v;
    }

    private LinearLayout.LayoutParams marginTop(LinearLayout.LayoutParams lp, int top) {
        lp.topMargin = top;
        return lp;
    }

    // ================================================================ 值模型
    /**
     * 一项待写回的改动：开关存 bool，文本（数字 / 枚举）存显示文本，列表存副本，
     * 键值映射存「键 → 显示文本」的副本。
     */
    private static final class Pending {
        String text;
        Boolean bool;
        ArrayList<String> list;
        /** 键值映射：键 → 显示文本（数字存字面量）。null 表示这一项不是映射改动。*/
        LinkedHashMap<String,String> map;
    }

    private void afterEdit(BotConfigSchema.Field f) {
        View dot = dots.get(f.path);
        if (dot != null) dot.setVisibility(View.VISIBLE);
        refreshSaveBar();
    }

    private boolean boolOf(BotConfigSchema.Field f) {
        Pending p = pending.get(f.path);
        if (p != null && p.bool != null) return p.bool.booleanValue();
        Object v = BotConfigJson.get(data, f.path);
        if (v instanceof Boolean) return ((Boolean) v).booleanValue();
        return f.defBool;
    }

    /** 当前显示值（字符串控件用）。null = 配置里没有这一项。*/
    private String displayOf(BotConfigSchema.Field f) {
        Pending p = pending.get(f.path);
        if (p != null && p.text != null) return p.text;

        Object v = BotConfigJson.displayValue(data, f.path);
        if (v == BotConfigJson.MISSING || v == BotConfigJson.NULL) {
            // 旧配置缺项也显示核心的默认档；只有实际点选才写回。
            return BotConfigSchema.isExpressionLevel(f.path) ? "2" : null;
        }

        if (f.type == BotConfigSchema.INT) {
            double d = BotConfigJson.numOf(v);
            if (Double.isNaN(d)) return null;
            return BotConfigJson.pretty(d / f.factor, 0);
        }
        if (f.type == BotConfigSchema.DEC) {
            double d = BotConfigJson.numOf(v);
            if (Double.isNaN(d)) return null;
            return BotConfigJson.pretty(d / f.factor, 3);
        }
        if (v instanceof String) return (String) v;
        if (v instanceof Boolean) return ((Boolean) v).booleanValue() ? "true" : "false";
        return String.valueOf(v);
    }

    private BotConfigSchema.Field fieldByPath(String path) {
        for (int i = 0; i < BotConfigSchema.GROUPS.length; i++) {
            BotConfigSchema.Section[] secs = BotConfigSchema.GROUPS[i].sections;
            for (int k = 0; k < secs.length; k++) {
                BotConfigSchema.Field[] fs = secs[k].fields;
                for (int n = 0; n < fs.length; n++) {
                    if (fs[n] != null && fs[n].path.equals(path)) return fs[n];
                }
            }
        }
        return null;
    }

    /** 显示值 → 要写进 JSON 的值。校验不过抛 {@link IllegalArgumentException}。*/
    private Object jsonOf(BotConfigSchema.Field f, Pending p) {
        switch (f.type) {
            case BotConfigSchema.BOOL:
                return (p.bool != null && p.bool.booleanValue()) ? Boolean.TRUE : Boolean.FALSE;

            case BotConfigSchema.INT:
            case BotConfigSchema.DEC: {
                String txt = p.text == null ? "" : p.text.trim();
                if (txt.length() == 0) throw new IllegalArgumentException(f.label + " 不能为空");
                double shown;
                try {
                    shown = Double.parseDouble(txt);
                } catch (NumberFormatException e) {
                    throw new IllegalArgumentException(f.label + " 不是数字：" + txt);
                }
                if (Double.isNaN(shown) || Double.isInfinite(shown)) {
                    throw new IllegalArgumentException(f.label + " 不是有效数字");
                }
                if (f.hasRange && (shown < f.min || shown > f.max)) {
                    throw new IllegalArgumentException(f.label + " 必须在 "
                            + BotConfigJson.pretty(f.min, 3) + " ~ "
                            + BotConfigJson.pretty(f.max, 3) + " 之间（现在填的是 "
                            + BotConfigJson.pretty(shown, 3) + "）");
                }
                double stored = shown * f.factor;
                if (f.type == BotConfigSchema.INT) {
                    return new BotConfigJson.Num(Long.toString(Math.round(stored)));
                }
                return new BotConfigJson.Num(scale(stored));
            }

            case BotConfigSchema.TEXT:
                return p.text == null ? "" : p.text.trim();

            case BotConfigSchema.MULTI:
                return p.text == null ? "" : p.text;

            case BotConfigSchema.ENUM: {
                String val = p.text == null ? "" : p.text;
                boolean ok = false;
                for (int i = 0; f.values != null && i < f.values.length; i++) {
                    if (f.values[i].equals(val)) {
                        ok = true;
                        break;
                    }
                }
                if (!ok) throw new IllegalArgumentException(f.label + " 的取值不认识：" + val);
                // 两种表达档位始终写数字（包括首次设置和旧版字符串值），其他枚举仍跟原值走。
                if (BotConfigSchema.isExpressionLevel(f.path)
                        || BotConfigJson.get(data, f.path) instanceof BotConfigJson.Num) {
                    try {
                        return new BotConfigJson.Num(Long.toString(Math.round(Double.parseDouble(val))));
                    } catch (NumberFormatException e) {
                        throw new IllegalArgumentException(f.label + " 需要数字取值：" + val);
                    }
                }
                return val;
            }

            case BotConfigSchema.LIST: {
                ArrayList<Object> out = new ArrayList<Object>();
                if (p.list != null) {
                    for (int i = 0; i < p.list.size(); i++) {
                        String one = p.list.get(i);
                        if (one == null) continue;
                        String t = one.trim();
                        if (t.length() == 0) continue; // 空行 = 忽略
                        out.add(t);
                    }
                }
                return out;
            }

            case BotConfigSchema.MAP: {
                // 空表必须是*空对象*而不是 null：写回后运行端要拿到 {}，不是把整条键删掉。
                LinkedHashMap<String, Object> out = new LinkedHashMap<String, Object>();
                LinkedHashMap<String, String> src = p.map;
                // 只允许删除 mapSeed 实际呈现过的键，不能把隐藏的旧结构当作用户删除。
                Map<String, Object> old = BotConfigJson.asObject(BotConfigJson.get(data, f.path));
                if (old != null) for (Map.Entry<String, Object> en : old.entrySet()) {
                    String k = en.getKey();
                    Object value = en.getValue();
                    if (src == null || k.isEmpty() || !k.equals(k.trim()) || value == BotConfigJson.NULL
                            || value instanceof Map || value instanceof List) out.put(k, BotConfigJson.deepCopy(value));
                }
                if (src == null) return out;
                for (Map.Entry<String, String> en : src.entrySet()) {
                    String k = en.getKey() == null ? "" : en.getKey().trim();
                    if (k.length() == 0) {
                        throw new IllegalArgumentException(f.label + " 里有一个空的键（键不能为空）");
                    }
                    if (k.indexOf(':') >= 0 || k.indexOf('\uFF1A') >= 0) {
                        throw new IllegalArgumentException("键里不能有冒号：" + k);
                    }
                    if (hasWhitespace(k)) {
                        throw new IllegalArgumentException("键里不能有空白：" + k);
                    }
                    if (out.containsKey(k)) {
                        throw new IllegalArgumentException("群号重复：" + k);
                    }
                    String raw = en.getValue() == null ? "" : en.getValue().trim();
                    if (raw.length() == 0) {
                        throw new IllegalArgumentException(f.label + " 里 " + k + " 的值是空的");
                    }
                    if (old != null && old.containsKey(k) && raw.equals(String.valueOf(old.get(k)))) {
                        out.put(k, old.get(k));
                        continue;
                    }
                    if (f.mapValueNum) {
                        // 数字：写原字面量，*不做 factor 换算*（groupSliderPos 存的就是 0~100 本身）。
                        String num = BotConfigMap.jsonNumberOrNull(raw);
                        if (num == null) {
                            throw new IllegalArgumentException("「" + k + "」的值不是数字：" + raw);
                        }
                        out.put(k, new BotConfigJson.Num(num));
                    } else {
                        out.put(k, raw);
                    }
                }
                return out;
            }

            default:
                throw new IllegalArgumentException("未知字段类型：" + f.type);
        }
    }

    /** 键里有没有空白（含全角空格）。映射的键要原样写进 JSON，空白只会制造看不见的重复键。*/
    private static boolean hasWhitespace(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (Character.isWhitespace(c) || Character.isSpaceChar(c)) return true;
        }
        return false;
    }

    /** 0.33000000000000002 → "0.33"；整数值不动 .0。*/
    private static String scale(double v) {
        if (Double.isNaN(v) || Double.isInfinite(v)) return "0";
        if (v == Math.rint(v) && Math.abs(v) < 1e15) return Long.toString((long) v);
        return java.math.BigDecimal.valueOf(v).setScale(6, java.math.RoundingMode.HALF_UP)
                .stripTrailingZeros().toPlainString();
    }

    // ================================================================ 保存

    private void doSave() {
        if (!loaded || data == null) {
            cfg.toast("配置还没有载入，先点「重新读取」");
            return;
        }
        if (pending.isEmpty()) {
            cfg.toast("没有需要保存的改动");
            return;
        }

        // 1) 在*副本*上改，校验失败或写回失败都不会污染内存里的原树。
        Object working = BotConfigJson.deepCopy(data);
        ArrayList<String> errors = new ArrayList<String>();
        for (Map.Entry<String, Pending> en : pending.entrySet()) {
            String path = en.getKey();
            if (BotConfigJson.isSecret(path)) continue; // 兜底：密钥路径永不写
            BotConfigSchema.Field f = fieldByPath(path);
            if (f == null) continue;
            try {
                BotConfigJson.setEdited(working, path, jsonOf(f, en.getValue()));
            } catch (IllegalArgumentException ex) {
                errors.add(ex.getMessage());
            }
        }
        if (!errors.isEmpty()) {
            String first = errors.get(0);
            cfg.toast(errors.size() > 1 ? (first + "（共 " + errors.size() + " 项没通过校验）") : first);
            return;
        }

        saves.save(data, working, result -> {
            data = result;
            int n = pending.size();
            pending.clear();
            cfg.toast(cfg.botRunning()
                    ? "已保存 " + n + " 项 · 部分配置需要重启机器人后生效"
                    : "已保存 " + n + " 项 · 运行端离线，下次启动时生效");
            renderPage();
        });
    }

    /** 三个编辑页共用；保存前重新读取。远端普通读取有缓存，复用向导已绑定目标的直读写通道。 */
    static final class SaveSession {
        private final Screen screen;
        private final BotConfigHost host;
        private final String bot, peer;
        // 不持有页面/回调；仅本次 AppShell 会话最近一次成功写入可撤销。
        private static final Map<AppShell, Receipt> history = new java.util.WeakHashMap<>();
        private TextView undoButton;

        private static final class Receipt {
            final String bot, peer;
            final BotConfigJson.Undo undo;
            Receipt(String bot, String peer, BotConfigJson.Undo undo) {
                this.bot = bot;
                this.peer = peer;
                this.undo = undo;
            }
            boolean matches(String id, String device) {
                return bot != null && bot.equals(id) && peer != null && peer.equals(device);
            }
        }

        private boolean targetMatches() {
            return peer != null && peer.equals(currentPeer()) && bot != null && bot.equals(screen.shell.currentBotId());
        }

        boolean canUndo() {
            Receipt last = history.get(screen.shell);
            return last != null && last.matches(bot, peer) && targetMatches();
        }

        // 只用内置中文标签；输入正文、账号、动态映射键、预设名、地址及凭据均不进入预览。
        static String preview(BotConfigJson.Change change) {
            java.util.Set<String> labels = new java.util.LinkedHashSet<>();
            for (BotConfigSchema.Group g : BotConfigSchema.GROUPS) for (BotConfigSchema.Section s : g.sections)
                for (BotConfigSchema.Field f : s.fields)
                    if (f != null && !BotConfigJson.isSecret(f.path) && change.touches(f.path)) labels.add(f.label);
            String[][] extra = {
                {"groupDefaults.replySliderPos", "群回复概率兼容值"}, {"privateChat.replyCooldownSec", "私聊冷却兼容值"},
                {"privateChat.maxMessagesPerRun", "私聊气泡数兼容值"}, {"privateChat.allowImage", "私聊图片"},
                {"privateChat.allowVoice", "私聊语音"}, {"privateChat.personaId", "私聊人设"},
                {"conversation.groupPokeCooldownSec", "单群拍一拍冷却"}, {"conversation.groupMentionCooldownSec", "单群 @ 冷却"},
                {"personaPerChat", "会话人设"}, {"memoryPerChat", "会话记忆隔离"},
                {"behaviorPreset", "行为预设"}, {"customBehaviorPresets", "自定义预设"}
            };
            for (String[] row : extra) if (change.touches(row[0])) labels.add(row[1]);
            StringBuilder text = new StringBuilder();
            for (String label : labels) text.append("• ").append(label).append('\n');
            return labels.isEmpty() ? "• 其他配置项\n" : text.toString();
        }

        SaveSession(Screen screen, BotConfigHost host) {
            this.screen = screen;
            this.host = host;
            bot = screen.shell.currentBotId();
            peer = currentPeer();
        }

        private static String currentPeer() {
            return RemoteBridge.isRemote() ? RemoteBridge.mgr().activePeerId() : "";
        }

        void confirmDiscard(Runnable discard) {
            new android.app.AlertDialog.Builder(screen.activity).setTitle("放弃未保存的改动？")
                    .setNegativeButton("继续编辑", null).setPositiveButton("放弃", (d, w) -> discard.run()).show();
        }

        void save(Object base, Object draft, java.util.function.Consumer<Object> done) {
            BotConfigJson.Change edit = new BotConfigJson.Change(base, draft);
            if (edit.empty()) {
                if (screen instanceof BotConfigScreen) {
                    BotConfigScreen panel = (BotConfigScreen) screen;
                    panel.pending.clear();
                    panel.renderPage();
                }
                host.toast("没有需要保存的改动");
                return;
            }
            String conflicts = BotConfigJson.conflictingAliases(base, draft);
            new android.app.AlertDialog.Builder(screen.activity)
                    .setTitle(conflicts.isEmpty() ? "保存这些改动？" : "新旧设置值冲突")
                    .setMessage(conflicts + preview(edit) + "\n保存后可在「全部设置」撤销最近一次改动。仅本次使用期间有效。")
                    .setNegativeButton("取消", null).setPositiveButton(conflicts.isEmpty() ? "保存" : "同步并保存",
                            (d, w) -> commit(base, draft, null, done)).show();
        }

        void undo(java.util.function.Consumer<Object> done) {
            if (!canUndo()) { host.toast("没有可撤销的保存"); return; }
            if (screen.hasUnsavedChanges()) { host.toast("请先处理未保存的草稿"); return; }
            Receipt last = history.get(screen.shell);
            new android.app.AlertDialog.Builder(screen.activity).setTitle("撤销上次保存？")
                    .setMessage(preview(last.undo.changes) + "\n只恢复上次改动的设置，保留其他修改。")
                    .setNegativeButton("取消", null).setPositiveButton("撤销", (d,w) -> commit(null, null, last, done)).show();
        }

        private void completed(Object result, Receipt receipt, java.util.function.Consumer<Object> done) {
            if (undoButton != null) screen.root.removeView(undoButton);
            if (receipt == null) history.remove(screen.shell);
            else history.put(screen.shell, receipt);
            done.accept(result);
            if (receipt == null) { host.toast("已撤销上次保存"); return; }
            if (screen instanceof BotConfigScreen || !screen.root.isAttachedToWindow()) return;
            // 两个专页的即时操作；离开专页后仍可从同一机器人的「全部设置」撤销。
            TextView button = Ui.button(screen.activity, screen.t, "撤销上次保存", true);
            undoButton = button;
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT,
                    Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            lp.bottomMargin = screen.dp(Theme.TOUCH + Theme.S2 * 2 + Theme.S3 + Theme.S1);
            button.setOnClickListener(v -> {
                if (history.get(screen.shell) == receipt) undo(done);
                else screen.root.removeView(button);
            });
            screen.root.addView(button, lp);
            button.postDelayed(() -> screen.root.removeView(button), 8000);
        }

        private Runnable prepare(Object base, Object draft, Receipt previous, String latest,
                                 java.util.function.Predicate<String> writer, java.util.function.Consumer<Object> done) {
            BotConfigJson.Prepared save = previous == null ? new BotConfigJson.Prepared(base, draft, latest) : null;
            Object result = previous == null ? save.result : previous.undo.apply(latest);
            if (save != null && save.undo.changes.empty()) return () -> {
                done.accept(result);
                host.toast("这些设置已是最新值，未重复写入");
            };
            if (!writer.test(BotConfigJson.write(result))) return () -> host.toast("未确认写入，请重新核对配置");
            Receipt receipt = save == null ? null : new Receipt(bot, peer, save.undo);
            return () -> completed(result, receipt, done);
        }

        private void commit(Object base, Object draft, Receipt previous, java.util.function.Consumer<Object> done) {
            if (!targetMatches()) {
                host.toast("目标设备或机器人已切换，未保存");
                return;
            }
            if (previous != null && (history.get(screen.shell) != previous || screen.hasUnsavedChanges())) {
                host.toast("改动已更新，请重新核对");
                return;
            }
            if (peer.isEmpty()) {
                try {
                    prepare(base, draft, previous, host.loadConfigJson(),
                            json -> targetMatches() && host.saveConfigJson(json), done).run();
                } catch (IllegalArgumentException e) { host.toast(describe(e)); }
                catch (Exception e) { host.toast("写入失败，请核对配置后重试"); }
                return;
            }
            Activity activity = screen.activity;
            if (!(activity instanceof com.whaleonebot.MainActivity)) { host.toast("未连接远端，草稿保留"); return; }
            com.whaleonebot.MainActivity main = (com.whaleonebot.MainActivity) activity;
            android.app.AlertDialog busy = new android.app.AlertDialog.Builder(activity)
                    .setMessage("正在核对远端配置…").setCancelable(false).show();
            new Thread(() -> {
                Runnable finish;
                try {
                    finish = prepare(base, draft, previous, main.loadWizardConfig(bot, peer),
                            json -> main.saveWizardConfig(bot, peer, json), done);
                } catch (IllegalArgumentException e) { finish = () -> host.toast(describe(e)); }
                catch (Exception e) { finish = () -> host.toast("远端写入失败，请核对配置后重试"); }
                Runnable action = finish;
                activity.runOnUiThread(() -> {
                    if (activity.isDestroyed() || activity.isFinishing()) return;
                    busy.dismiss();
                    if (peer.equals(currentPeer()) && bot.equals(screen.shell.currentBotId())) action.run();
                });
            }, "bot-settings-save").start();
        }
    }

    private void refreshSaveBar() {
        if (saveBar == null) return;
        int n = pending.size();
        boolean undo = n == 0 && saves.canUndo();
        boolean show = page != PAGE_LIST || n > 0 || undo;
        saveBar.setVisibility(show ? View.VISIBLE : View.GONE);
        if (!show) return;

        String text = n == 0 ? "没有未保存的改动" : ("有 " + n + " 项未保存");
        if (saveStatus != null && !text.equals(saveStatus.getText().toString())) {
            saveStatus.setText(text);
        }
        if (saveHintLine != null) {
            String hint = cfg.botRunning() ? "部分配置需重启机器人后生效" : "运行端离线，保存后下次启动生效";
            if (!hint.equals(saveHintLine.getText().toString())) saveHintLine.setText(hint);
        }
        boolean canSave = loaded && n > 0;
        Ui.enabled(saveAction, canSave);
        discardAction.setText(undo ? "撤销上次保存" : "放弃");
        saveAction.setVisibility(undo ? View.GONE : View.VISIBLE);
        Ui.enabled(discardAction, n > 0 || undo);
    }

    // ================================================================ 错误页
    private View errorPage(String msg) {
        LinearLayout col = Ui.column(activity);
        col.addView(pageHeader("运行端配置", false), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout card = Ui.card(activity, t);
        LinearLayout box = Ui.column(activity);
        box.setPadding(dp(Theme.S3 + 2), dp(Theme.S3 + 2), dp(Theme.S3 + 2), dp(Theme.S3 + 2));
        card.addView(box, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        TextView title = Ui.strong(activity, "读不到配置文件", Theme.T_CARD, t.textPrimary);
        box.addView(title, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

        TextView body = Ui.text(activity, msg, Theme.T_CAP, t.textSecondary);
        body.setLineSpacing(dp(4), 1f);
        box.addView(body, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S2)));

        TextView retry = Ui.button(activity, t, "重新读取", true);
        retry.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                reload();
            }
        });
        box.addView(retry, marginTop(Ui.llp(WRAP_CONTENT, WRAP_CONTENT), dp(Theme.S3)));

        TextView tip = Ui.text(activity,
                "请先启动容器并等待运行端生成 config.json 后重试。",
                Theme.T_CAP, t.textTertiary);
        tip.setLineSpacing(dp(3), 1f);
        box.addView(tip, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S3)));

        col.addView(card, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(Theme.S3)));
        return pageShell(col, bottomPad());
    }
}
