package com.whaleonebot.ui;

import android.app.AlertDialog;
import android.graphics.Typeface;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * 机器人级原生专页（支持离线/在线/P2P 远控）：
 * <ul>
 *   <li>{@code admin}：跨平台管理员账号库（QQ / B站 / 抖音 / 其他）与报错私聊分流开关（默认静默）</li>
 *   <li>{@code canned}：固定回复规则管理（命中零同步模型唤醒 + 双库落盘）</li>
 * </ul>
 */
final class AdminCannedScreen extends Screen {

    private static final String[] PLATFORMS = { "qq", "bilibili", "douyin", "other" };
    private static final String[] PLATFORM_LABELS = { "QQ", "B站", "抖音", "其他平台" };

    private final BotConfigHost cfg;
    private final String mode;
    private ScrollView scrollView;
    private int savedScrollY = 0;
    private Map<String, Object> rootMap = new LinkedHashMap<String, Object>();
    private boolean dirty = false;

    AdminCannedScreen(AppShell shell, BotConfigHost host, String mode) {
        super(shell);
        this.cfg = host;
        this.mode = "canned".equals(mode) ? "canned" : "admin";
    }

    @Override
    void build() {
        root.removeAllViews();
        load();
        render();
    }

    @Override
    boolean hasUnsavedChanges() {
        return dirty;
    }

    @SuppressWarnings("unchecked")
    private void load() {
        try {
            String raw = cfg == null ? null : cfg.loadConfigJson();
            Object parsed = (raw != null && !raw.trim().isEmpty()) ? BotConfigJson.parse(raw) : null;
            if (parsed instanceof Map) {
                rootMap = new LinkedHashMap<String, Object>((Map<String, Object>) parsed);
            } else {
                rootMap = new LinkedHashMap<String, Object>();
            }
        } catch (Throwable ignored) {
            rootMap = new LinkedHashMap<String, Object>();
        }
        dirty = false;
    }

    private void toastMsg(String msg) {
        android.widget.Toast.makeText(activity, msg, android.widget.Toast.LENGTH_SHORT).show();
    }

    private static LinearLayout.LayoutParams marginTop(LinearLayout.LayoutParams lp, int px) {
        lp.topMargin = px;
        return lp;
    }

    private void save(String toastMsg) {
        if (cfg == null) {
            toastMsg("当前无法保存配置");
            return;
        }
        try {
            String json = BotConfigJson.write(rootMap);
            cfg.saveConfigJson(json);
            dirty = false;
            toastMsg(toastMsg == null ? "已保存" : toastMsg);
            render();
        } catch (Throwable err) {
            toastMsg("保存失败：" + err.getMessage());
        }
    }

    private TextView txt(String text, int sp, int color, boolean bold) {
        TextView tv = Ui.text(activity, text, sp, color);
        if (bold) tv.setTypeface(Typeface.DEFAULT_BOLD);
        return tv;
    }

    private LinearLayout addCard(LinearLayout parent, int topMarginDp) {
        FrameLayout frame = Ui.card(activity, t);
        LinearLayout inner = Ui.column(activity);
        int p = dp(Theme.S4);
        inner.setPadding(p, p, p, p);
        frame.addView(inner, new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        parent.addView(frame, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(topMarginDp)));
        return inner;
    }

    private void openFormDialog(String title, LinearLayout form, Runnable onSave) {
        ScrollView sv = new ScrollView(activity);
        int p = dp(Theme.S4);
        form.setPadding(p, dp(Theme.S2), p, dp(Theme.S2));
        sv.addView(form);
        new AlertDialog.Builder(activity)
                .setTitle(title)
                .setView(sv)
                .setNegativeButton("取消", null)
                .setPositiveButton("保存", (d, w) -> onSave.run())
                .show();
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> ensureSection(String key) {
        Object cur = rootMap.get(key);
        if (cur instanceof Map) return (Map<String, Object>) cur;
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        rootMap.put(key, m);
        return m;
    }

    @SuppressWarnings("unchecked")
    private List<Object> ensureList(Map<String, Object> parent, String key) {
        Object cur = parent.get(key);
        if (cur instanceof List) return (List<Object>) cur;
        List<Object> l = new ArrayList<Object>();
        parent.put(key, l);
        return l;
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> ensureSubMap(Map<String, Object> parent, String key) {
        Object o = parent.get(key);
        if (o instanceof Map) return (Map<String, Object>) o;
        Map<String, Object> m = new LinkedHashMap<String, Object>();
        parent.put(key, m);
        return m;
    }

    private static String str(Object o) {
        return o == null ? "" : String.valueOf(o).trim();
    }

    private static String platformName(String p) {
        for (int i = 0; i < PLATFORMS.length; i++) {
            if (PLATFORMS[i].equalsIgnoreCase(p)) return PLATFORM_LABELS[i];
        }
        return "其他平台";
    }

    private void render() {
        if (scrollView != null) savedScrollY = scrollView.getScrollY();
        root.removeAllViews();

        scrollView = new ScrollView(activity);
        scrollView.setFillViewport(true);
        scrollView.setClipChildren(false);
        scrollView.setVerticalScrollBarEnabled(false);
        root.addView(scrollView, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        LinearLayout col = Ui.column(activity);
        int pad = dp(Theme.S4);
        col.setPadding(pad, dp(Theme.S3 + 4), pad, pad);
        scrollView.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        col.addView(header("canned".equals(mode) ? "固定回复规则" : "管理员与报错分流"),
                Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if ("canned".equals(mode)) {
            renderCanned(col);
        } else {
            renderAdmin(col);
        }

        if (savedScrollY > 0) {
            final int y = savedScrollY;
            scrollView.post(() -> scrollView.scrollTo(0, y));
        }
    }

    @SuppressWarnings("unchecked")
    private void renderAdmin(LinearLayout col) {
        Map<String, Object> admin = ensureSection("admin");
        List<Object> accounts = ensureList(admin, "accounts");
        String ownerUin = str(admin.get("ownerUin"));
        if (!ownerUin.isEmpty()) {
            boolean hasOwner = false;
            for (Object o : accounts) {
                if (o instanceof Map) {
                    Map<String, Object> m = (Map<String, Object>) o;
                    if ("qq".equalsIgnoreCase(str(m.get("platform"))) && ownerUin.equals(str(m.get("accountId")))) {
                        hasOwner = true;
                        break;
                    }
                }
            }
            if (!hasOwner) {
                Map<String, Object> entry = new LinkedHashMap<String, Object>();
                entry.put("id", "adm_qq_" + ownerUin);
                entry.put("platform", "qq");
                entry.put("accountId", ownerUin);
                entry.put("label", "主管理员");
                entry.put("primary", Boolean.TRUE);
                accounts.add(0, entry);
            }
        }

        LinearLayout accCard = addCard(col, Theme.S3);
        accCard.addView(txt("跨平台管理员账号库", 15, t.textPrimary, true), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        accCard.addView(txt("归属机器人本体，登记管理员在各平台的账号后，机器人会在对话与管理操作中统一识别。", 12, t.textSecondary, false),
                marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));

        if (accounts.isEmpty()) {
            accCard.addView(txt("尚未登记管理员账号，点击下方按钮添加。", 13, t.textSecondary, false),
                    marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));
        } else {
            for (int idx = 0; idx < accounts.size(); idx++) {
                Object item = accounts.get(idx);
                if (!(item instanceof Map)) continue;
                final int index = idx;
                final Map<String, Object> acc = (Map<String, Object>) item;
                String plat = str(acc.get("platform"));
                String aid = str(acc.get("accountId"));
                String label = str(acc.get("label"));
                boolean primary = Boolean.TRUE.equals(acc.get("primary"));

                LinearLayout row = Ui.row(activity);
                LinearLayout info = Ui.column(activity);
                String title = platformName(plat) + " · " + aid + (primary ? "  [主]" : "");
                info.addView(txt(title, 14, t.textPrimary, true), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                if (!label.isEmpty()) {
                    info.addView(txt("备注：" + label, 12, t.textSecondary, false), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                }
                row.addView(info, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

                TextView delBtn = Ui.button(activity, t, "删除", false);
                delBtn.setOnClickListener(v -> {
                    accounts.remove(index);
                    syncOwnerUin(admin, accounts);
                    dirty = true;
                    save("已删除管理员账号");
                });
                row.addView(delBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
                accCard.addView(row, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));
            }
        }

        TextView addBtn = Ui.button(activity, t, "+ 添加管理员账号", true);
        addBtn.setOnClickListener(v -> showAddAdminDialog(admin, accounts));
        accCard.addView(addBtn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(12)));

        LinearLayout errCard = addCard(col, Theme.S3);
        errCard.addView(txt("报错私聊分流", 15, t.textPrimary, true), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        errCard.addView(txt("默认关闭向管理员私聊发送技术报错，避免打扰日常私聊。所有异常仍会完整记录在监测中心。", 12, t.textSecondary, false),
                marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));

        final boolean sendToAdmin = Boolean.TRUE.equals(admin.get("sendErrorsToAdmin"));
        TextView toggleBtn = Ui.button(activity, t,
                sendToAdmin ? "向管理员账号发送报错：已开启（点此关闭）" : "向管理员账号发送报错：已关闭（推荐 · 点此开启）",
                sendToAdmin);
        toggleBtn.setOnClickListener(v -> {
            admin.put("sendErrorsToAdmin", !sendToAdmin);
            dirty = true;
            save(!sendToAdmin ? "已开启向管理员私聊发送报错" : "已关闭向管理员私聊发送报错");
        });
        errCard.addView(toggleBtn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));

        Map<String, Object> receiver = ensureSubMap(admin, "errorReceiver");
        String recPlat = str(receiver.get("platform"));
        if (recPlat.isEmpty()) recPlat = "qq";
        String recId = str(receiver.get("accountId"));

        errCard.addView(txt("独立报错接收账号（可选 · 支持跨平台汇总，留空则完全静默）：", 12, t.textSecondary, false),
                marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(12)));
        errCard.addView(txt(
                recId.isEmpty() ? "当前状态：未设置（关闭上方开关时私聊完全静默）"
                        : ("当前接收账号：" + platformName(recPlat) + " · " + recId),
                13, t.textPrimary, true), marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));

        TextView editRecBtn = Ui.button(activity, t, "设置 / 清空报错接收账号", false);
        editRecBtn.setOnClickListener(v -> showErrorReceiverDialog(receiver));
        errCard.addView(editRecBtn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));
    }

    @SuppressWarnings("unchecked")
    private void syncOwnerUin(Map<String, Object> admin, List<Object> accounts) {
        String qqPrimary = "";
        for (Object o : accounts) {
            if (!(o instanceof Map)) continue;
            Map<String, Object> m = (Map<String, Object>) o;
            if ("qq".equalsIgnoreCase(str(m.get("platform")))) {
                String aid = str(m.get("accountId"));
                if (aid.matches("\\d{5,15}")) {
                    if (Boolean.TRUE.equals(m.get("primary")) || qqPrimary.isEmpty()) {
                        qqPrimary = aid;
                        if (Boolean.TRUE.equals(m.get("primary"))) break;
                    }
                }
            }
        }
        admin.put("ownerUin", qqPrimary);
    }

    private void showAddAdminDialog(Map<String, Object> admin, List<Object> accounts) {
        LinearLayout form = Ui.column(activity);
        final int[] platIdx = { 0 };
        final TextView platPick = Ui.button(activity, t, "平台：" + PLATFORM_LABELS[0] + "（点此切换）", false);
        platPick.setOnClickListener(v -> {
            platIdx[0] = (platIdx[0] + 1) % PLATFORMS.length;
            platPick.setText("平台：" + PLATFORM_LABELS[platIdx[0]] + "（点此切换）");
        });
        form.addView(platPick, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        EditText idInput = new EditText(activity);
        idInput.setSingleLine(true);
        idInput.setHint("账号 ID（如 QQ 号 / B站 UID / 抖音号）");
        Ui.styleInput(idInput, activity, t);
        form.addView(idInput, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));

        EditText labelInput = new EditText(activity);
        labelInput.setSingleLine(true);
        labelInput.setHint("备注（可选，如 主号 / 工作号）");
        Ui.styleInput(labelInput, activity, t);
        form.addView(labelInput, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));

        openFormDialog("添加管理员账号", form, () -> {
            String plat = PLATFORMS[platIdx[0]];
            String aid = str(idInput.getText());
            if (aid.isEmpty()) {
                toastMsg("请填写账号 ID");
                return;
            }
            if ("qq".equals(plat) && !aid.matches("\\d{5,15}")) {
                toastMsg("QQ 号必须为 5-15 位数字");
                return;
            }
            Map<String, Object> entry = new LinkedHashMap<String, Object>();
            entry.put("id", "adm_" + plat + "_" + aid);
            entry.put("platform", plat);
            entry.put("accountId", aid);
            entry.put("label", str(labelInput.getText()));
            entry.put("primary", Boolean.TRUE);
            accounts.add(entry);
            syncOwnerUin(admin, accounts);
            dirty = true;
            save("已添加管理员账号");
        });
    }

    private void showErrorReceiverDialog(Map<String, Object> receiver) {
        LinearLayout form = Ui.column(activity);
        String curPlat = str(receiver.get("platform"));
        int startIdx = 0;
        for (int i = 0; i < PLATFORMS.length; i++) {
            if (PLATFORMS[i].equalsIgnoreCase(curPlat)) { startIdx = i; break; }
        }
        final int[] platIdx = { startIdx };
        final TextView platPick = Ui.button(activity, t, "接收平台：" + PLATFORM_LABELS[platIdx[0]] + "（点此切换）", false);
        platPick.setOnClickListener(v -> {
            platIdx[0] = (platIdx[0] + 1) % PLATFORMS.length;
            platPick.setText("接收平台：" + PLATFORM_LABELS[platIdx[0]] + "（点此切换）");
        });
        form.addView(platPick, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        EditText idInput = new EditText(activity);
        idInput.setSingleLine(true);
        idInput.setHint("接收报错的账号 ID（留空表示清空并静默）");
        idInput.setText(str(receiver.get("accountId")));
        Ui.styleInput(idInput, activity, t);
        form.addView(idInput, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));

        openFormDialog("设置独立报错接收账号", form, () -> {
            String plat = PLATFORMS[platIdx[0]];
            String aid = str(idInput.getText());
            if (!aid.isEmpty() && "qq".equals(plat) && !aid.matches("\\d{5,15}")) {
                toastMsg("QQ 号必须为 5-15 位数字");
                return;
            }
            receiver.put("platform", plat);
            receiver.put("accountId", aid);
            dirty = true;
            save(aid.isEmpty() ? "已清空独立报错接收账号" : "已保存独立报错接收账号");
        });
    }

    @SuppressWarnings("unchecked")
    private void renderCanned(LinearLayout col) {
        Map<String, Object> canned = ensureSection("cannedReplies");
        List<Object> rules = ensureList(canned, "rules");
        final boolean enabled = !Boolean.FALSE.equals(canned.get("enabled"));

        LinearLayout topCard = addCard(col, Theme.S3);
        topCard.addView(txt("自动固定回复机", 15, t.textPrimary, true), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        topCard.addView(txt("命中触发词后直接发出固定内容，零模型唤醒、零 Token；同时写入消息库与长期记忆库，后续聊起时机器人可见。", 12, t.textSecondary, false),
                marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));

        TextView toggleBtn = Ui.button(activity, t,
                enabled ? "固定回复总开关：已开启（点此停用）" : "固定回复总开关：已停用（点此开启）",
                enabled);
        toggleBtn.setOnClickListener(v -> {
            canned.put("enabled", !enabled);
            dirty = true;
            save(!enabled ? "已开启固定回复" : "已停用固定回复");
        });
        topCard.addView(toggleBtn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(10)));

        TextView addBtn = Ui.button(activity, t, "+ 新增固定回复规则", true);
        addBtn.setOnClickListener(v -> showRuleDialog(rules, -1, null));
        topCard.addView(addBtn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(8)));

        if (rules.isEmpty()) {
            LinearLayout empty = addCard(col, Theme.S3);
            empty.addView(txt("暂无固定回复规则。可新增如「指令」「赞赏」「亲密度」等规则。", 13, t.textSecondary, false),
                    Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            return;
        }

        for (int i = 0; i < rules.size(); i++) {
            Object raw = rules.get(i);
            if (!(raw instanceof Map)) continue;
            final int index = i;
            final Map<String, Object> rule = (Map<String, Object>) raw;
            String name = str(rule.get("name"));
            if (name.isEmpty()) name = "规则 #" + (i + 1);
            boolean rOn = !Boolean.FALSE.equals(rule.get("enabled"));
            boolean exact = Boolean.TRUE.equals(rule.get("exactMatch"));
            boolean reqAt = !Boolean.FALSE.equals(rule.get("requireAt"));
            boolean allowPriv = Boolean.TRUE.equals(rule.get("allowPrivate"));
            boolean onlyAdm = Boolean.TRUE.equals(rule.get("onlyAdmin"));
            String triggersText = joinStrings(rule.get("triggers"), " / ");
            String repliesText = joinStrings(rule.get("replies"), "\n");

            LinearLayout card = addCard(col, Theme.S2);
            String platLabel = platformName(str(rule.get("platform")).isEmpty() ? "qq" : str(rule.get("platform")));
            card.addView(txt((rOn ? "● " : "○ ") + name + " [" + platLabel + "]", 14, t.textPrimary, true),
                    Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            String meta = (exact ? "精确匹配" : "包含匹配")
                    + " · " + (reqAt ? "群聊需@" : "免@")
                    + (allowPriv ? " · 含私聊" : " · 仅群聊")
                    + (onlyAdm ? " · 仅管理员" : "");
            card.addView(txt(meta, 11, t.textSecondary, false), marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));
            card.addView(txt("触发词：" + triggersText, 12, t.textPrimary, false), marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(4)));
            card.addView(txt("回复：" + (repliesText.length() > 100 ? repliesText.substring(0, 100) + "…" : repliesText), 12, t.textSecondary, false),
                    marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(2)));

            LinearLayout actions = Ui.row(activity);
            TextView editBtn = Ui.button(activity, t, "编辑", false);
            editBtn.setOnClickListener(v -> showRuleDialog(rules, index, rule));
            actions.addView(editBtn, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

            TextView delBtn = Ui.button(activity, t, "删除", false);
            delBtn.setOnClickListener(v -> {
                rules.remove(index);
                dirty = true;
                save("已删除规则");
            });
            LinearLayout.LayoutParams delLp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            delLp.leftMargin = dp(8);
            actions.addView(delBtn, delLp);

            card.addView(actions, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(8)));
        }
    }

    private static String joinStrings(Object maybeList, String sep) {
        if (!(maybeList instanceof List)) return "";
        List<?> l = (List<?>) maybeList;
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < l.size(); i++) {
            if (i > 0) sb.append(sep);
            sb.append(str(l.get(i)));
        }
        return sb.toString();
    }

    private void showRuleDialog(List<Object> rules, int editIndex, Map<String, Object> existing) {
        LinearLayout form = Ui.column(activity);

        EditText nameIn = new EditText(activity);
        nameIn.setSingleLine(true);
        nameIn.setHint("规则名称（如 群规 / 赞赏 / 指令清单）");
        if (existing != null) nameIn.setText(str(existing.get("name")));
        Ui.styleInput(nameIn, activity, t);
        form.addView(nameIn, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        EditText triggersIn = new EditText(activity);
        triggersIn.setSingleLine(true);
        triggersIn.setHint("触发词（多个用逗号分隔，如 指令,菜单,help）");
        if (existing != null) triggersIn.setText(joinStrings(existing.get("triggers"), ","));
        Ui.styleInput(triggersIn, activity, t);
        form.addView(triggersIn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(8)));

        EditText repliesIn = new EditText(activity);
        repliesIn.setMinLines(3);
        repliesIn.setHint("固定回复正文（每行一条消息；支持动态模板 {commands} / {score}）");
        if (existing != null) repliesIn.setText(joinStrings(existing.get("replies"), "\n"));
        Ui.styleInput(repliesIn, activity, t);
        form.addView(repliesIn, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(8)));

        final boolean[] exact = { existing != null && Boolean.TRUE.equals(existing.get("exactMatch")) };
        final boolean[] reqAt = { existing == null || !Boolean.FALSE.equals(existing.get("requireAt")) };
        final boolean[] allowPriv = { existing != null && Boolean.TRUE.equals(existing.get("allowPrivate")) };
        final boolean[] onlyAdm = { existing != null && Boolean.TRUE.equals(existing.get("onlyAdmin")) };

        TextView bExact = Ui.button(activity, t, "匹配方式：" + (exact[0] ? "精确等于" : "包含关键词"), false);
        bExact.setOnClickListener(v -> { exact[0] = !exact[0]; bExact.setText("匹配方式：" + (exact[0] ? "精确等于" : "包含关键词")); });
        form.addView(bExact, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(8)));

        TextView bAt = Ui.button(activity, t, "群聊需 @ 机器人：" + (reqAt[0] ? "是" : "否"), false);
        bAt.setOnClickListener(v -> { reqAt[0] = !reqAt[0]; bAt.setText("群聊需 @ 机器人：" + (reqAt[0] ? "是" : "否")); });
        form.addView(bAt, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(6)));

        TextView bPriv = Ui.button(activity, t, "允许私聊触发：" + (allowPriv[0] ? "是" : "否"), false);
        bPriv.setOnClickListener(v -> { allowPriv[0] = !allowPriv[0]; bPriv.setText("允许私聊触发：" + (allowPriv[0] ? "是" : "否")); });
        form.addView(bPriv, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(6)));

        TextView bAdm = Ui.button(activity, t, "仅管理员可触发：" + (onlyAdm[0] ? "是" : "否"), false);
        bAdm.setOnClickListener(v -> { onlyAdm[0] = !onlyAdm[0]; bAdm.setText("仅管理员可触发：" + (onlyAdm[0] ? "是" : "否")); });
        form.addView(bAdm, marginTop(Ui.llp(MATCH_PARENT, WRAP_CONTENT), dp(6)));

        openFormDialog(editIndex >= 0 ? "编辑固定回复规则" : "新增固定回复规则", form, () -> {
            List<String> trigs = new ArrayList<String>();
            for (String s : str(triggersIn.getText()).split("[,，\\n]")) {
                String c = s.trim();
                if (!c.isEmpty()) trigs.add(c);
            }
            List<String> reps = new ArrayList<String>();
            for (String s : str(repliesIn.getText()).split("\\n")) {
                String c = s.trim();
                if (!c.isEmpty()) reps.add(c);
            }
            if (trigs.isEmpty() || reps.isEmpty()) {
                toastMsg("触发词与回复正文均不能为空");
                return;
            }
            Map<String, Object> next = existing != null
                    ? new LinkedHashMap<String, Object>(existing)
                    : new LinkedHashMap<String, Object>();
            if (str(next.get("id")).isEmpty()) next.put("id", "rule-" + System.currentTimeMillis());
            next.put("name", str(nameIn.getText()).isEmpty() ? trigs.get(0) : str(nameIn.getText()));
            next.put("enabled", Boolean.TRUE);
            if (str(next.get("platform")).isEmpty()) next.put("platform", "qq");
            next.put("triggers", trigs);
            next.put("replies", reps);
            next.put("exactMatch", exact[0]);
            next.put("requireAt", reqAt[0]);
            next.put("allowPrivate", allowPriv[0]);
            next.put("onlyAdmin", onlyAdm[0]);
            if (!next.containsKey("maskInMemory")) next.put("maskInMemory", Boolean.FALSE);
            if (editIndex >= 0 && editIndex < rules.size()) {
                rules.set(editIndex, next);
            } else {
                rules.add(next);
            }
            dirty = true;
            save("已保存固定回复规则");
        });
    }
}
