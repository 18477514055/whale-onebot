package com.whaleonebot.ui;

import android.content.Intent;
import android.net.Uri;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 「模型库」独立页面：
 * <ul>
 *   <li>与桌面端共用同一真源 {@link AndroidModelLibrary}（{@code files/model-library.json}），首开自动无损导入现有 {@code config.json}；</li>
 *   <li>向量/重排区提供硅基流动官网注册跳转链接（Q7），并开放国内镜像轻量本地模型下载（向量/重排/STT/TTS，&gt;500MB 标内存风险提示，Q8/Q9）。</li>
 * </ul>
 */
final class ModelLibraryScreen extends Screen {

    private final BotConfigHost cfg;
    private ScrollView scrollView;
    private int savedScrollY = 0;
    private JSONObject viewData;
    private String selectedMirror = "hf-mirror";

    ModelLibraryScreen(AppShell shell, BotConfigHost host) {
        super(shell);
        this.cfg = host;
    }

    @Override
    void build() {
        root.removeAllViews();
        load();
        render();
    }

    @Override
    void onAttach() {
        super.onAttach();
        load();
        render();
    }

    private void load() {
        try {
            viewData = AndroidModelLibrary.loadLibraryView(activity);
            if (viewData != null) {
                String mp = viewData.optString("mirrorPreference", "hf-mirror");
                if (!mp.isEmpty()) selectedMirror = mp;
            }
        } catch (Throwable ignored) {
            viewData = new JSONObject();
        }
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
        int p = dp(Theme.S4);
        col.setPadding(p, dp(Theme.S3 + 4), p, p);
        scrollView.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        col.addView(header("模型库"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 1. 操作栏：从预设添加 / 自定义 / 前往模型分配
        LinearLayout actCard = Ui.addCard(col, activity, t, Theme.S3);
        TextView addPreset = Ui.button(activity, t, "＋ 从预设添加服务商（" + ModelPresets.all().length + " 家）", true);
        addPreset.setOnClickListener(v -> showPresetPicker());
        actCard.addView(addPreset, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        LinearLayout row2 = Ui.row(activity);
        TextView addCustom = Ui.button(activity, t, "＋ 自定义服务商", false);
        addCustom.setOnClickListener(v -> shell.pushProvider(null, null));
        TextView toAssign = Ui.button(activity, t, "前往模型分配 →", false);
        toAssign.setOnClickListener(v -> shell.pushModels());
        row2.addView(addCustom, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        lp2.leftMargin = dp(Theme.S1);
        row2.addView(toAssign, lp2);
        actCard.addView(row2, mt(dp(Theme.S2)));

        // 2. 已添加服务商列表（来自统一真源 AndroidModelLibrary）
        JSONArray channels = viewData != null ? viewData.optJSONArray("channels") : null;
        int chCount = channels == null ? 0 : channels.length();
        LinearLayout listCard = Ui.addCard(col, activity, t, Theme.S3);
        listCard.addView(Ui.strong(activity, "已配置渠道（" + chCount + "，与桌面端实时同步）",
                Theme.T_CARD, t.textPrimary));

        if (chCount == 0) {
            listCard.addView(Ui.text(activity, "模型库为空。点上方「从预设添加服务商」或从桌面端同步渠道。",
                    Theme.T_CAP, t.textTertiary), mt(dp(Theme.S2)));
        } else {
            for (int i = 0; i < chCount; i++) {
                JSONObject ch = channels.optJSONObject(i);
                if (ch == null) continue;
                listCard.addView(Ui.divider(activity, t));
                final String pid = ch.optString("id", "").trim();
                final String proto = ch.optString("protocol", "openai");
                String pname = ch.optString("name", pid).trim();
                String baseUrl = ch.optString("baseUrl", "");
                JSONArray models = ch.optJSONArray("models");
                int mCount = models == null ? 0 : models.length();
                boolean hasKey = ch.optBoolean("hasKey", ch.optBoolean("hasApiKey", false));
                boolean isLocal = "local-onnx".equals(proto) || "edge-tts".equals(proto) || "local".equals(ch.optString("kind"));

                LinearLayout row = Ui.row(activity);
                row.setPadding(0, dp(Theme.S1), 0, dp(Theme.S1));
                if (!"local-onnx".equals(proto) && !"edge-tts".equals(proto)) {
                    row.setClickable(true);
                    row.setOnClickListener(v -> shell.pushProvider(pid, null));
                }

                LinearLayout txt = Ui.column(activity);
                LinearLayout head = Ui.row(activity);
                head.addView(Ui.strong(activity, pname, Theme.T_BODY, t.textPrimary), Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
                String pillTxt = "local-onnx".equals(proto) ? "本地权重" : ("edge-tts".equals(proto) ? "免费免 Key" : (hasKey ? "Key 已配" : (isLocal ? "本地" : "未填 Key")));
                TextView pill = Ui.pill(activity, t, pillTxt, (hasKey || isLocal) ? Ui.TONE_OK : Ui.TONE_WARN);
                LinearLayout.LayoutParams plp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                plp.leftMargin = dp(8);
                head.addView(pill, plp);
                txt.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

                String host = baseUrl.isEmpty() ? proto : ModelsScreen.U.hostOf(baseUrl);
                String meta = host + " · " + mCount + " 个模型";
                txt.addView(Ui.text(activity, meta, Theme.T_CAP, t.textSecondary), mt(dp(4)));
                row.addView(txt, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                if (!"local-onnx".equals(proto) && !"edge-tts".equals(proto)) {
                    row.addView(new IconView(activity, IconView.CHEV_R, t.textTertiary), Ui.llp(dp(18), dp(18)));
                }
                listCard.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            }
        }

        // 3. 向量 / 重排与开源语音模型区：硅基流动官网跳转 + 国内镜像按需下载（Q7/Q8/Q9）
        LinearLayout localCard = Ui.addCard(col, activity, t, Theme.S3);
        localCard.addView(Ui.strong(activity, "本地向量 / 重排 & 开源语音模型（国内镜像）", Theme.T_CARD, t.textPrimary));
        localCard.addView(Ui.text(activity,
                "推荐使用硅基流动（SiliconFlow）在线强力向量（BAAI/bge-m3）与重排（bge-reranker-v2-m3），或按需下载开源轻量本地模型；>500MB 模型已标注内存风险提示。",
                Theme.T_CAP, t.textSecondary), mt(dp(4)));

        LinearLayout linkRow = Ui.row(activity);
        TextView sfBtn = Ui.button(activity, t, "🌐 前往硅基流动注册拿 Key", false);
        sfBtn.setOnClickListener(v -> openUrl(AndroidModelLibrary.SILICONFLOW_URL));
        TextView mirrorBtn = Ui.button(activity, t, "镜像：" + ("modelscope".equals(selectedMirror) ? "魔搭" : ("huggingface".equals(selectedMirror) ? "HF官方" : "HF-Mirror")), false);
        mirrorBtn.setOnClickListener(v -> pickMirror());
        linkRow.addView(sfBtn, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1.3f));
        LinearLayout.LayoutParams mlp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 0.9f);
        mlp.leftMargin = dp(Theme.S1);
        linkRow.addView(mirrorBtn, mlp);
        localCard.addView(linkRow, mt(dp(Theme.S2)));

        JSONArray catalog = viewData != null ? viewData.optJSONArray("localCatalog") : null;
        if (catalog != null) {
            for (int i = 0; i < catalog.length(); i++) {
                JSONObject item = catalog.optJSONObject(i);
                if (item == null) continue;
                localCard.addView(Ui.divider(activity, t));
                final String mid = item.optString("id", "");
                final String mname = item.optString("name", mid);
                final int sizeMB = item.optInt("sizeMB", 0);
                final boolean heavy = item.optBoolean("heavyWarning", sizeMB > 500);
                final boolean installed = item.optBoolean("installed", false);
                final String runtime = item.optString("runtime", "");
                JSONObject dl = item.optJSONObject("download");
                boolean downloading = dl != null && "downloading".equals(dl.optString("status"));

                LinearLayout row = Ui.row(activity);
                row.setPadding(0, dp(Theme.S1), 0, dp(Theme.S1));
                LinearLayout info = Ui.column(activity);
                info.addView(Ui.strong(activity, mname, Theme.T_BODY, t.textPrimary), Ui.llp(MATCH_PARENT, WRAP_CONTENT));
                String sub = (sizeMB == 0 ? "0 MB · 免下载免费" : ("~" + sizeMB + " MB"))
                        + " · " + item.optString("lang", "")
                        + (heavy ? " · ⚠ 手机内存风险" : "");
                info.addView(Ui.text(activity, sub, Theme.T_CAP, heavy ? t.toneStrong : t.textSecondary), mt(dp(2)));
                if (downloading) {
                    long done = dl.optLong("bytesDone", 0);
                    long tot = dl.optLong("bytesTotal", 0);
                    String prog = "下载中 " + (done / 1048576) + " MB" + (tot > 0 ? (" / " + (tot / 1048576) + " MB") : "");
                    info.addView(Ui.text(activity, prog, Theme.T_CAP, t.accent), mt(dp(2)));
                } else {
                    info.addView(Ui.text(activity, item.optString("desc", ""), Theme.T_CAP, t.textTertiary), mt(dp(2)));
                }
                row.addView(info, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));

                String btnLabel = downloading ? "下载中" : (installed ? ("edge-tts".equals(runtime) ? "启用" : "已装/删") : "下载");
                TextView btn = Ui.button(activity, t, btnLabel, !installed && !downloading);
                btn.setEnabled(!downloading);
                btn.setOnClickListener(v -> handleLocalAction(mid, mname, sizeMB, heavy, installed, runtime));
                LinearLayout.LayoutParams blp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
                blp.leftMargin = dp(Theme.S1);
                row.addView(btn, blp);
                localCard.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
            }
        }

        final int y = savedScrollY;
        if (y > 0) scrollView.post(() -> { if (scrollView != null) scrollView.scrollTo(0, y); });
    }

    private void handleLocalAction(final String id, final String name, int sizeMB, boolean heavy, boolean installed, final String runtime) {
        if (installed && !"edge-tts".equals(runtime)) {
            ModelsScreen.W.confirmDialog(activity, t, "删除本地模型？", "将删除「" + name + "」本地权重文件释放空间。", "删除", () -> {
                try {
                    AndroidModelLibrary.deleteLocalModel(activity, id);
                    ModelsScreen.W.toast(activity, "已删除 " + name);
                    load();
                    render();
                } catch (Throwable e) {
                    ModelsScreen.W.toast(activity, "删除失败：" + e.getMessage());
                }
            });
            return;
        }
        Runnable startDl = () -> {
            try {
                AndroidModelLibrary.startLocalDownload(activity, id, selectedMirror, "");
                ModelsScreen.W.toast(activity, "edge-tts".equals(runtime) ? "已启用 Edge-TTS" : ("已开始后台下载 " + name));
                load();
                render();
            } catch (Throwable e) {
                ModelsScreen.W.toast(activity, "启动失败：" + e.getMessage());
            }
        };
        if (heavy) {
            ModelsScreen.W.confirmDialog(activity, t, "大体积模型内存提示",
                    "「" + name + "」约 " + sizeMB + " MB，手机端推理内存占用较高，建议优先用硅基流动在线版。确定仍要下载到手机吗？",
                    "继续下载", startDl);
        } else {
            startDl.run();
        }
    }

    private void pickMirror() {
        String[] labels = new String[]{"HF-Mirror 国内加速（推荐）", "ModelScope 魔搭社区", "HuggingFace 官方源"};
        String[] ids = new String[]{"hf-mirror", "modelscope", "huggingface"};
        ModelsScreen.W.chooseDialog(activity, t, "选择模型下载镜像源", "优先国内镜像免梯加速下载", labels, ids, selectedMirror, val -> {
            if (val != null && !val.isEmpty()) {
                selectedMirror = val;
                try {
                    AndroidModelLibrary.dispatch(activity, "modelLibrary.preferences", new JSONObject().put("mirrorPreference", val));
                } catch (Throwable ignored) {}
                load();
                render();
            }
        });
    }

    private void openUrl(String url) {
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
        } catch (Throwable ignored) {
            ModelsScreen.W.toast(activity, "请打开浏览器访问：" + url);
        }
    }

    private void showPresetPicker() {
        ModelPresets.Provider[] all = ModelPresets.all();
        String[] labels = new String[all.length];
        String[] ids = new String[all.length];
        for (int i = 0; i < all.length; i++) {
            String note = (all[i].note != null && !all[i].note.isEmpty()) ? (" · " + all[i].note) : "";
            labels[i] = all[i].label + note;
            ids[i] = all[i].id;
        }
        ModelsScreen.W.chooseDialog(activity, t, "选择服务商预设", "选择后自动预填地址与常用模型，只需填 API Key",
                labels, ids, "", value -> {
                    if (value != null && !value.trim().isEmpty()) {
                        shell.pushProvider(null, value.trim());
                    }
                });
    }

    private LinearLayout.LayoutParams mt(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
