package com.whaleonebot.ui;

import android.graphics.Typeface;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * 主题、多字体（零 APK 增重按需下载 + 本地导入）与自定义背景（图片/PNG/GIF/视频 + 遮罩/卡片透明度微调）设置页。
 */
final class ThemeScreen extends Screen {

    private TextView stateText;
    private TextView reset;
    private TextView overlayLabel;
    private TextView cardOpacityLabel;
    private boolean fontBusy = false;

    ThemeScreen(AppShell shell) {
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

        col.addView(header("主题与外观"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // ---------------- 1. 六套渐变主题 ----------------
        col.addView(sectionLabel("渐变主题"));
        for (int i = 0; i < Theme.ALL.length; i++) {
            Theme item = Theme.ALL[i];
            boolean selected = item.id.equals(t.id);
            LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
            if (i > 0) lp.topMargin = dp(Theme.S2);
            col.addView(themeRow(item, selected), lp);
        }

        // ---------------- 2. 界面字体风格（默认霞鹜文楷 · 零 APK 增重按需下载） ----------------
        col.addView(sectionLabel("界面字体（不占 APK 体积 · 按需下载或本地导入）"));
        FrameLayout fontCard = Ui.card(activity, t);
        LinearLayout fontBox = Ui.column(activity);
        fontBox.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));

        String curFont = shell.store.fontId();
        for (int i = 0; i < ThemeStore.FONT_SPECS.length; i++) {
            final ThemeStore.FontSpec spec = ThemeStore.FONT_SPECS[i];
            if (i > 0) fontBox.addView(Ui.divider(activity, t));
            final boolean available = shell.store.isFontAvailable(spec.id);
            final boolean active = spec.id.equals(curFont);

            LinearLayout row = Ui.row(activity);
            row.setPadding(0, dp(8), 0, dp(8));
            LinearLayout left = Ui.column(activity);
            left.addView(Ui.strong(activity, spec.name, Theme.T_BODY, t.textPrimary));
            left.addView(Ui.text(activity, spec.desc, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
            row.addView(left, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

            String btnLabel = active
                    ? (available ? "使用中" : "一键下载")
                    : (available ? "切换" : "下载");
            TextView actBtn = Ui.button(activity, t, btnLabel, active && available);
            actBtn.setOnClickListener(v -> {
                if (fontBusy) {
                    host().toast("正在下载字体，请稍候…");
                    return;
                }
                if (available) {
                    shell.useFont(spec.id);
                    host().toast("已切换字体：" + spec.name);
                } else {
                    fontBusy = true;
                    host().toast("正经国内镜像下载「" + spec.name + "」…");
                    new Thread(() -> {
                        String err = null;
                        try {
                            shell.store.downloadFont(spec);
                        } catch (Throwable ex) {
                            err = ex.getMessage() == null ? ex.getClass().getSimpleName() : ex.getMessage();
                        }
                        final String finalErr = err;
                        activity.runOnUiThread(() -> {
                            fontBusy = false;
                            if (finalErr != null) {
                                host().toast("字体下载失败：" + finalErr);
                            } else {
                                shell.useFont(spec.id);
                                host().toast("字体已下载并全局生效：" + spec.name);
                            }
                        });
                    }, "font-dl-" + spec.id).start();
                }
            });
            LinearLayout.LayoutParams blp = Ui.llp(WRAP_CONTENT, dp(36));
            blp.leftMargin = dp(Theme.S2);
            row.addView(actBtn, blp);
            fontBox.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }

        fontBox.addView(Ui.divider(activity, t));
        LinearLayout customFontRow = Ui.row(activity);
        customFontRow.setPadding(0, dp(8), 0, 0);
        TextView importFontBtn = Ui.button(activity, t, "导入本地字体（.ttf / .otf）", false);
        importFontBtn.setOnClickListener(v -> shell.pickFont());
        customFontRow.addView(importFontBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        if (shell.store.hasCustomFont() && !ThemeStore.FONT_CUSTOM.equals(curFont)) {
            TextView useCustomBtn = Ui.button(activity, t, "使用已导入", true);
            useCustomBtn.setOnClickListener(v -> {
                shell.useFont(ThemeStore.FONT_CUSTOM);
                host().toast("已切换为本地导入字体");
            });
            LinearLayout.LayoutParams ulp = Ui.llp(WRAP_CONTENT, dp(Theme.TOUCH));
            ulp.leftMargin = dp(Theme.S2);
            customFontRow.addView(useCustomBtn, ulp);
        }
        fontBox.addView(customFontRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        fontCard.addView(fontBox, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        col.addView(fontCard, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // ---------------- 3. 自定义背景（静图 / PNG / GIF / 视频 + 透明度调节） ----------------
        col.addView(sectionLabel("自定义背景（图片 · PNG · GIF · 视频）"));

        FrameLayout card = Ui.card(activity, t);
        LinearLayout box = Ui.column(activity);
        box.setPadding(dp(Theme.S3), dp(Theme.S3), dp(Theme.S3), dp(Theme.S3));

        TextView pick = Ui.button(activity, t, "选择图片 / GIF / 视频作为背景", true);
        pick.setOnClickListener(v -> shell.pickImage());
        box.addView(pick, Ui.llp(MATCH_PARENT, dp(Theme.TOUCH)));

        reset = Ui.button(activity, t, "恢复默认渐变", false);
        reset.setOnClickListener(v -> {
            shell.clearCustomBg();
            host().toast("已恢复渐变背景");
        });
        LinearLayout.LayoutParams rlp = Ui.llp(MATCH_PARENT, dp(Theme.TOUCH));
        rlp.topMargin = dp(Theme.S2);
        box.addView(reset, rlp);

        stateText = Ui.text(activity, "", Theme.T_CAP, t.textTertiary);
        LinearLayout.LayoutParams stlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        stlp.topMargin = dp(Theme.S3);
        box.addView(stateText, stlp);

        // 遮罩压暗浓度滑块（15% ~ 92%，彻底解放原先写死 86%–90% 遮罩）
        box.addView(Ui.divider(activity, t));
        overlayLabel = Ui.text(activity, "背景遮罩压暗浓度：" + shell.store.bgOverlayOpacity() + "%", Theme.T_CAP, t.textSecondary);
        box.addView(overlayLabel, topMargin(dp(Theme.S2)));
        SeekBar overlayBar = new SeekBar(activity);
        overlayBar.setMax(92 - 15);
        overlayBar.setProgress(Math.max(0, shell.store.bgOverlayOpacity() - 15));
        overlayBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar sb, int p, boolean fromUser) {
                int val = 15 + p;
                if (overlayLabel != null) overlayLabel.setText("背景遮罩压暗浓度：" + val + "%");
                if (fromUser) shell.setBgOverlayOpacity(val);
            }
            @Override public void onStartTrackingTouch(SeekBar sb) {}
            @Override public void onStopTrackingTouch(SeekBar sb) {}
        });
        box.addView(overlayBar, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 卡片不透明度滑块（45% ~ 100%）
        cardOpacityLabel = Ui.text(activity, "卡片毛玻璃不透明度：" + shell.store.cardOpacity() + "%", Theme.T_CAP, t.textSecondary);
        box.addView(cardOpacityLabel, topMargin(dp(Theme.S2)));
        SeekBar cardBar = new SeekBar(activity);
        cardBar.setMax(100 - 45);
        cardBar.setProgress(Math.max(0, shell.store.cardOpacity() - 45));
        cardBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar sb, int p, boolean fromUser) {
                int val = 45 + p;
                if (cardOpacityLabel != null) cardOpacityLabel.setText("卡片毛玻璃不透明度：" + val + "%");
            }
            @Override public void onStartTrackingTouch(SeekBar sb) {}
            @Override public void onStopTrackingTouch(SeekBar sb) {
                shell.setCardOpacity(45 + sb.getProgress());
            }
        });
        box.addView(cardBar, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 动态壁纸暂停开关
        LinearLayout pauseRow = Ui.row(activity);
        pauseRow.setPadding(0, dp(Theme.S2), 0, 0);
        TextView pauseLbl = Ui.text(activity, "暂停动态壁纸（切后台也会自动暂停省电）", Theme.T_CAP, t.textSecondary);
        pauseRow.addView(pauseLbl, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        Switch pauseSw = new Switch(activity);
        pauseSw.setChecked(shell.store.bgMotionPaused());
        pauseSw.setOnCheckedChangeListener((b, checked) -> shell.setBgMotionPaused(checked));
        pauseRow.addView(pauseSw, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        box.addView(pauseRow, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        card.addView(box, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));
        col.addView(card, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        TextView note = Ui.text(activity,
                "背景文件会原样复制到应用私有目录（完整保留 GIF 动画与静音循环 MP4/WebM 视频），不再依赖相册原件。",
                Theme.T_CAP, t.textTertiary);
        LinearLayout.LayoutParams nlp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        nlp.topMargin = dp(Theme.S2);
        col.addView(note, nlp);

        refresh();
    }

    private LinearLayout.LayoutParams topMargin(int px) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = px;
        return lp;
    }

    private TextView sectionLabel(String text) {
        TextView label = Ui.text(activity, text, Theme.T_CAP, t.textSecondary);
        label.setTypeface(Typeface.DEFAULT_BOLD);
        label.setLetterSpacing(0.08f);
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = dp(Theme.S4);
        lp.bottomMargin = dp(Theme.S2);
        label.setLayoutParams(lp);
        return label;
    }

    private View themeRow(final Theme item, boolean selected) {
        int fill = selected ? Ui.alpha(t.accent, 0.14f) : t.cardFill;
        FrameLayout card = new FrameLayout(activity);
        card.setBackground(Drawables.round(fill, t.cardStroke, dp(1), dp(Theme.R_PANEL)));
        Ui.elevate(card, selected ? 3f : 1f, t);

        LinearLayout row = Ui.row(activity);
        row.setPadding(dp(Theme.S2), dp(Theme.S2), dp(Theme.S2 + 4), dp(Theme.S2));
        card.addView(row, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        GradientSwatch swatch = new GradientSwatch(activity, item, dp(Theme.R_TILE));
        row.addView(swatch, Ui.llp(dp(64), dp(48)));

        LinearLayout box = Ui.column(activity);
        LinearLayout.LayoutParams blp = Ui.llp(0, WRAP_CONTENT);
        blp.weight = 1f;
        blp.leftMargin = dp(Theme.S3);
        blp.rightMargin = dp(Theme.S2);
        box.addView(Ui.strong(activity, item.name, Theme.T_CARD, t.textPrimary),
                Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        card.setSelected(selected);
        card.setContentDescription(item.name);
        row.addView(box, blp);

        IconView check = new IconView(activity, IconView.CHECK, selected ? t.accent : 0x00000000);
        check.setVisibility(selected ? View.VISIBLE : View.INVISIBLE);
        row.addView(check, Ui.llp(dp(22), dp(22)));

        card.setClickable(true);
        card.setFocusable(true);
        Ui.press(card, 0.985f);
        card.setOnClickListener(v -> {
            if (!item.id.equals(shell.theme.id)) shell.useTheme(item.id);
        });
        return card;
    }

    @Override
    void refresh() {
        boolean custom = shell.store.hasCustomBg();
        if (stateText != null) {
            String kindLabel = ThemeStore.BG_VIDEO.equals(shell.store.bgKind())
                    ? "循环视频"
                    : (ThemeStore.BG_GIF.equals(shell.store.bgKind()) ? "动态 GIF" : "静态图片");
            String s = custom
                    ? "当前：" + kindLabel + "（" + shell.store.bgFile().getName() + "），叠加「" + shell.theme.name + "」遮罩"
                    : "当前：「" + shell.theme.name + "」渐变背景";
            if (!s.equals(stateText.getText().toString())) stateText.setText(s);
        }
        if (reset != null) Ui.enabled(reset, custom);
    }
}
