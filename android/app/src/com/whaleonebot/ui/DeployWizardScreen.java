package com.whaleonebot.ui;

import android.view.Gravity;
import android.view.View;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import com.whaleonebot.install.CoreInstaller;

import java.io.File;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/**
 * [layer: shell-android] 全流程一键部署向导（设置主页顶置入口）。
 *
 * <p>对齐 2026-11-26 需求问答报告 Q3 / Q4：
 * <ol>
 *   <li>第 1 步：选择部署方式（新建机器人 / 给已有机器人追加平台）并多选目标平台（QQ / bilibili / 抖音测试版）；</li>
 *   <li>第 2 步：自动体检底层环境、QQ 客户端（仅选了 QQ 时检查）与空闲核心，已就绪项自动绿勾，缺失项页内一键铺开或走国内镜像下载；</li>
 *   <li>第 3 步：填写机器人名称与人设并自动绑定空闲核心（已有机器人则直接挂载所选平台）；</li>
 *   <li>第 4 步：快捷配置大模型渠道与 API Key（支持一键套用国内常用预设，也支持「已有配置，跳过」）；</li>
 *   <li>第 5 步：逐个所选平台登录绑定与启动（QQ 扫码 / B 站网页 / 抖音测试版网页），点「完成部署」自动退回设置主页。</li>
 * </ol>
 *
 * <p>同时兼容本机与远程模式（底层动作走 {@link RemoteBridge}），且每次新增机器人均可重复进入。
 */
final class DeployWizardScreen extends Screen {

    private static final int TOTAL_STEPS = 5;

    private static final String[][] LLM_PRESETS = {
            {"DeepSeek 官方", "https://api.deepseek.com/v1", "deepseek-chat"},
            {"硅基流动（国内直连）", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3"},
            {"Kimi 月之暗面", "https://api.moonshot.cn/v1", "moonshot-v1-auto"},
            {"通义千问（百炼）", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"},
            {"智谱 GLM", "https://open.bigmodel.cn/api/paas/v4", "glm-4-plus"},
            {"自定义 OpenAI 兼容地址", "", ""},
    };

    private int step = 1;
    private boolean addToExisting = false;
    private String existingBotId = "";
    private final Set<String> selectedPlatforms = new LinkedHashSet<>();

    // Step 2 实时状态
    private volatile boolean busyAction;
    private String busyMessage = "";

    // Step 3 建档表单缓存
    private String draftName = "";
    private String draftPersona = "";
    private int behaviorPresetIdx = 0;
    private String createdBotId = "";

    // Step 4 模型表单缓存
    private int presetIdx = 0;
    private String draftBaseUrl = LLM_PRESETS[0][1];
    private String draftModel = LLM_PRESETS[0][2];
    private String draftApiKey = "";
    private boolean modelSaved = false;
    private final String peerId = currentPeer();
    private TextView progressLabel;
    private String draftGroups = "";
    private int replyPercent = 0;
    private EditText etGroups;
    private boolean profileSaved;
    private ScrollView scroll;
    private int renderedStep;
    private boolean prepareAll;
    private String preparationError = "";

    private static String currentPeer() {
        if (!RemoteBridge.isRemote()) return "";
        return RemoteBridge.mgr().activePeerId();
    }

    private boolean sameDevice() {
        return peerId != null && peerId.equals(currentPeer());
    }

    private void showProgress(String message) {
        busyMessage = message;
        if (step == 2 && progressLabel != null) progressLabel.setText("正在执行：" + message);
    }

    private LinearLayout stepHost;
    private TextView stepBadge;
    private TextView stepTitleView;
    private ProgressBar stepBar;
    private TextView prevBtn;
    private TextView skipBtn;
    private TextView nextBtn;

    DeployWizardScreen(AppShell shell) {
        super(shell);
        selectedPlatforms.add(BotRegistry.P_QQ);
    }

    @Override
    void build() {
        root.removeAllViews();

        FrameLayout page = new FrameLayout(activity);
        root.addView(page, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setClipChildren(false);
        page.addView(scroll, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));

        LinearLayout col = Ui.column(activity);
        int p = dp(Theme.S4);
        col.setPadding(p, dp(Theme.S3 + 4), p, dp(Theme.TOUCH + Theme.S4 * 2));
        scroll.addView(col, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        col.addView(header("一键部署向导"), Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        // 顶部步骤进度卡
        LinearLayout progCard = Ui.addCard(col, activity, t, Theme.S2);
        LinearLayout pHead = Ui.row(activity);
        stepTitleView = Ui.strong(activity, "", Theme.T_CARD, t.textPrimary);
        pHead.addView(stepTitleView, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        stepBadge = Ui.pill(activity, t, "1 / " + TOTAL_STEPS, Ui.TONE_OK);
        pHead.addView(stepBadge, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        progCard.addView(pHead, Ui.llp(MATCH_PARENT, WRAP_CONTENT));

        if (RemoteBridge.isRemote()) {
            com.whaleonebot.remote.RemoteStore.PairedPeer peer = RemoteBridge.mgr().activePeer();
            String peerName = peer == null ? "远端设备" : peer.displayName();
            progCard.addView(Ui.text(activity, "当前目标：远端设备「" + peerName + "」",
                    Theme.T_CAP, t.toneStrong), topMargin(dp(4)));
        }

        stepBar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        stepBar.setMax(TOTAL_STEPS);
        progCard.addView(stepBar, topMargin(dp(Theme.S2)));

        stepHost = Ui.column(activity);
        col.addView(stepHost, topMargin(dp(Theme.S3)));

        // 底部固定导航栏
        FrameLayout footer = Ui.card(activity, t);
        LinearLayout bar = Ui.row(activity);
        bar.setPadding(dp(Theme.S3), dp(Theme.S2), dp(Theme.S3), dp(Theme.S2));
        prevBtn = Ui.button(activity, t, "上一步", false);
        prevBtn.setOnClickListener(v -> onPrev());
        skipBtn = Ui.button(activity, t, "跳过", false);
        skipBtn.setOnClickListener(v -> onSkip());
        nextBtn = Ui.button(activity, t, "下一步", true);
        nextBtn.setOnClickListener(v -> onNext());

        bar.addView(prevBtn, new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1f));
        LinearLayout.LayoutParams skLp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 0.9f);
        skLp.leftMargin = dp(Theme.S1);
        bar.addView(skipBtn, skLp);
        LinearLayout.LayoutParams nxLp = new LinearLayout.LayoutParams(0, dp(Theme.TOUCH), 1.3f);
        nxLp.leftMargin = dp(Theme.S1);
        bar.addView(nextBtn, nxLp);
        footer.addView(bar, new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT));

        FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        flp.gravity = Gravity.BOTTOM;
        flp.leftMargin = dp(Theme.S4);
        flp.rightMargin = dp(Theme.S4);
        flp.bottomMargin = dp(Theme.S3);
        page.addView(footer, flp);

        renderStep();
    }

    @Override
    boolean handleBack() {
        if (busyAction) { host().toast("正在处理，请稍候"); return true; }
        if (step > 1 && (step > 3 || createdBotId.isEmpty())) {
            onPrev();
            return true;
        }
        return false;
    }

    private void renderStep() {
        stepHost.removeAllViews();
        if (renderedStep != step) scroll.scrollTo(0, 0);
        renderedStep = step;
        prevBtn.setEnabled(!busyAction);
        skipBtn.setEnabled(!busyAction);
        stepBadge.setText("第 " + step + " / " + TOTAL_STEPS + " 步");
        stepBar.setProgress(step);

        switch (step) {
            case 1:
                stepTitleView.setText("选择部署目标与平台");
                renderStep1();
                prevBtn.setVisibility(View.GONE);
                skipBtn.setVisibility(View.GONE);
                nextBtn.setText("下一步：环境与核心体检");
                nextBtn.setEnabled(!selectedPlatforms.isEmpty());
                break;
            case 2:
                stepTitleView.setText("底层环境与核心就绪");
                renderStep2();
                prevBtn.setVisibility(View.VISIBLE);
                skipBtn.setVisibility(View.GONE);
                if (busyAction) nextBtn.setText("正在准备…");
                nextBtn.setEnabled(!busyAction);
                break;
            case 3:
                stepTitleView.setText(addToExisting ? "挂载平台到已有机器人" : "填写机器人档案");
                renderStep3();
                prevBtn.setVisibility(createdBotId.isEmpty() ? View.VISIBLE : View.GONE);
                skipBtn.setVisibility(View.GONE);
                nextBtn.setText(createdBotId.isEmpty() ? "确认建档" : "继续配置");
                nextBtn.setEnabled(true);
                break;
            case 4:
                stepTitleView.setText("配置大模型与 API Key");
                renderStep4();
                prevBtn.setVisibility(View.VISIBLE);
                skipBtn.setVisibility(View.VISIBLE);
                skipBtn.setText("跳过");
                nextBtn.setText("保存并继续");
                nextBtn.setEnabled(true);
                break;
            case 5:
            default:
                stepTitleView.setText("平台登录与启动");
                renderStep5();
                prevBtn.setVisibility(View.VISIBLE);
                skipBtn.setVisibility(View.GONE);
                nextBtn.setText("退出向导");
                nextBtn.setEnabled(true);
                break;
        }
    }

    // ------------------------------------------------------------------ Step 1

    private void renderStep1() {
        List<BotRegistry.Bot> existing = BotRegistry.list();
        if (existing != null && !existing.isEmpty()) {
            LinearLayout modeCard = Ui.addCard(stepHost, activity, t, 0);
            modeCard.addView(Ui.strong(activity, "部署方式", Theme.T_BODY, t.textPrimary));
            LinearLayout chips = Ui.row(activity);
            TextView newChip = modeChip("新建一台机器人", !addToExisting);
            newChip.setOnClickListener(v -> {
                addToExisting = false;
                renderStep();
            });
            TextView addChip = modeChip("给已有机器人加平台", addToExisting);
            addChip.setOnClickListener(v -> {
                addToExisting = true;
                if (existingBotId.isEmpty()) existingBotId = existing.get(0).id;
                renderStep();
            });
            chips.addView(newChip, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
            LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
            alp.leftMargin = dp(Theme.S2);
            chips.addView(addChip, alp);
            modeCard.addView(chips, topMargin(dp(Theme.S2)));

            if (addToExisting) {
                modeCard.addView(Ui.divider(activity, t));
                modeCard.addView(Ui.text(activity, "选择要追加平台的机器人：", Theme.T_CAP, t.textSecondary));
                for (final BotRegistry.Bot b : existing) {
                    boolean picked = b.id.equals(existingBotId);
                    LinearLayout r = Ui.row(activity);
                    r.setPadding(dp(Theme.S2), dp(8), dp(Theme.S2), dp(8));
                    r.setBackground(Drawables.round(
                            picked ? Ui.alpha(t.accent, 0.14f) : t.ghostFill,
                            picked ? t.accent : t.ghostStroke, dp(1), dp(Theme.R_BTN)));
                    r.addView(Ui.strong(activity, b.name + "（" + b.platformSummary() + "）",
                            Theme.T_BODY, t.textPrimary), new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
                    if (picked) r.addView(Ui.pill(activity, t, "已选", Ui.TONE_OK));
                    r.setOnClickListener(v -> {
                        existingBotId = b.id;
                        renderStep();
                    });
                    modeCard.addView(r, topMargin(dp(Theme.S1)));
                }
            }
        }

        LinearLayout platCard = Ui.addCard(stepHost, activity, t, Theme.S2);
        platCard.addView(Ui.strong(activity, "选择要部署的平台（可多选）", Theme.T_BODY, t.textPrimary));
        platCard.addView(Ui.text(activity, "接下来向导只会带你完成所选平台必需的步骤，已就绪的项自动打勾跳过。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        addPlatformCheck(platCard, BotRegistry.P_QQ, "QQ", "支持群聊 / 私聊 / 看图看视频 / 戳一戳与 @ 冷却", false);
        addPlatformCheck(platCard, BotRegistry.P_BILIBILI, "bilibili", "支持 B 站评论、私信、定时浏览与配额管理", false);
        addPlatformCheck(platCard, BotRegistry.P_DOUYIN, "抖音", "实验性网页登录、写操作默认需主人审批与公开作品队列", true);
    }

    private void addPlatformCheck(LinearLayout parent, final String pid, String title, String desc, boolean beta) {
        parent.addView(Ui.divider(activity, t));
        LinearLayout row = Ui.row(activity);
        CheckBox cb = new CheckBox(activity);
        cb.setChecked(selectedPlatforms.contains(pid));
        cb.setOnCheckedChangeListener((b, on) -> {
            if (on) selectedPlatforms.add(pid);
            else selectedPlatforms.remove(pid);
            nextBtn.setEnabled(!selectedPlatforms.isEmpty());
        });
        row.addView(cb, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));

        LinearLayout txt = Ui.column(activity);
        LinearLayout titleLine = Ui.row(activity);
        titleLine.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary));
        if (beta) {
            LinearLayout.LayoutParams plp = Ui.llp(WRAP_CONTENT, WRAP_CONTENT);
            plp.leftMargin = dp(6);
            titleLine.addView(Ui.pill(activity, t, "测试版", Ui.TONE_WARN), plp);
        }
        txt.addView(titleLine, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        txt.addView(Ui.text(activity, desc, Theme.T_CAP, t.textSecondary), topMargin(dp(2)));
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
        tlp.leftMargin = dp(Theme.S1);
        row.addView(txt, tlp);
        row.setOnClickListener(v -> cb.setChecked(!cb.isChecked()));
        parent.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    // ------------------------------------------------------------------ Step 2

    private void renderStep2() {
        boolean needQq = selectedPlatforms.contains(BotRegistry.P_QQ);
        boolean envReady = checkEnvReady();
        boolean qqReady = !needQq || checkQqReady();
        int freeCores = countFreeCores();
        boolean coreReady = addToExisting || remoteDesktop() || freeCores > 0;

        LinearLayout card = Ui.addCard(stepHost, activity, t, 0);
        boolean allOk = envReady && qqReady && coreReady;
        nextBtn.setText(allOk || RemoteBridge.isRemote() ? "下一步：机器人建档" : "一键补齐并继续");
        card.addView(Ui.strong(activity,
                allOk ? "全部底层项已就绪，直接点「下一步」即可" : RemoteBridge.isRemote() ? "请先检查远端设备的缺失项" : "可分项准备，也可点底部按钮按顺序补齐缺失项。",
                Theme.T_BODY, allOk ? t.toneStrong : t.textPrimary));
        if (!busyAction && !preparationError.isEmpty()) card.addView(Ui.text(activity, preparationError, Theme.T_BODY, t.textPrimary));

        if (busyAction && !busyMessage.isEmpty()) {
            progressLabel = Ui.text(activity, "正在执行：" + busyMessage, Theme.T_CAP, t.accent);
            card.addView(progressLabel, topMargin(dp(Theme.S2)));
        }

        // 检查项 1：底层运行环境
        card.addView(Ui.divider(activity, t));
        addCheckRow(card, "1. 底层运行环境（bash / node）",
                envReady ? "已就绪，无需重复铺开" : "APK 已自带完整环境包，免联网一键铺开",
                envReady, "一键铺开环境", () -> runDeployEnv());

        // 检查项 2：Linux QQ 客户端（仅勾选 QQ 时显示）
        if (needQq) {
            card.addView(Ui.divider(activity, t));
            addCheckRow(card, "2. Linux QQ 客户端（ARM64）",
                    qqReady ? "已安装，可直接扫码登录" : "未检测到 QQ 客户端，可一键拉取安装或去环境页手动导入",
                    qqReady, "一键拉取并安装 QQ", () -> runFetchQq());
        }

        // 检查项 3：空闲核心（新建机器人时才需要）
        if (!addToExisting && !remoteDesktop()) {
            card.addView(Ui.divider(activity, t));
            addCheckRow(card, (needQq ? "3" : "2") + ". 空闲机器人核心",
                    coreReady ? ("已有 " + freeCores + " 份空闲核心可直接绑定")
                            : "需要一份支持所选平台的空闲内置核心，优先使用安装包缓存",
                    coreReady, "准备内置核心", () -> runDownloadCore());
        }

        // 检查项 4：Android 电池优化白名单（防止锁屏后系统杀后台导致频繁掉线）
        if (!RemoteBridge.isRemote() && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
            boolean batteryOk = false;
            try {
                android.os.PowerManager pm = (android.os.PowerManager) activity.getSystemService(android.content.Context.POWER_SERVICE);
                batteryOk = pm != null && pm.isIgnoringBatteryOptimizations(activity.getPackageName());
            } catch (Throwable ignored) {}
            card.addView(Ui.divider(activity, t));
            addCheckRow(card, "电池优化白名单（强烈建议）",
                    batteryOk ? "已加入系统后台白名单，锁屏不易被杀进程"
                            : "未放行电池优化时锁屏几分钟可能被系统杀掉后台导致掉线",
                    batteryOk, "去开启后台白名单", () -> {
                        try {
                            android.content.Intent intent = new android.content.Intent(
                                    android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    android.net.Uri.parse("package:" + activity.getPackageName()));
                            activity.startActivity(intent);
                        } catch (Throwable ex) {
                            try {
                                activity.startActivity(new android.content.Intent(
                                        android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                            } catch (Throwable ignored2) {
                                host().toast("请在系统设置 → 电池中将本应用设为无限制");
                            }
                        }
                    });
        }
    }

    private void addCheckRow(LinearLayout parent, String title, String sub, boolean ready,
                             String actionLabel, Runnable action) {
        LinearLayout box = Ui.column(activity);
        LinearLayout head = Ui.row(activity);
        head.addView(Ui.strong(activity, (ready ? "✓ " : "○ ") + title, Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        head.addView(Ui.pill(activity, t, ready ? "已就绪" : "待处理", ready ? Ui.TONE_OK : Ui.TONE_WARN));
        box.addView(head, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        box.addView(Ui.text(activity, sub, Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
        if (!ready) {
            TextView btn = Ui.button(activity, t, busyAction ? "处理中…" : actionLabel, true);
            btn.setEnabled(!busyAction);
            btn.setOnClickListener(v -> {
                if (!sameDevice()) { host().toast("设备已切换，请重新打开向导"); return; }
                if (!busyAction) action.run();
            });
            box.addView(btn, topMargin(dp(Theme.S2)));
        }
        parent.addView(box, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
    }

    private void finishPreparation(boolean ok, String message) {
        busyAction = false;
        busyMessage = "";
        if (activity.isFinishing() || activity.isDestroyed()) return;
        preparationError = ok ? "" : message;
        if (prepareAll && ok && sameDevice() && step == 2) {
            continuePreparation();
            return;
        }
        prepareAll = false;
        host().toast(message);
        renderStep();
    }

    // Only advance after verifying the previous postcondition. No automatic retries or login.
    private void continuePreparation() {
        if (!checkEnvReady()) { runDeployEnv(); return; }
        if (!addToExisting && firstFreeCore() == null) { runDownloadCore(); return; }
        if (selectedPlatforms.contains(BotRegistry.P_QQ) && !checkQqReady()) { runFetchQq(); return; }
        prepareAll = false;
        step = 3;
        renderStep();
    }

    private void runDeployEnv() {
        if (busyAction) return;
        busyAction = true;
        busyMessage = "铺开内置运行环境（约 30–60 秒）…";
        renderStep();
        new Thread(() -> {
            boolean ready = false;
            try {
                if (!sameDevice()) throw new IllegalStateException();
                if (!peerId.isEmpty()) {
                    org.json.JSONObject r = RemoteBridge.rpcSync("env.ensureBundled", null, 120000);
                    ready = r != null && r.optBoolean("ok", false);
                    if (RemoteBridge.mgr() != null) RemoteBridge.mgr().triggerSnapshotRefresh();
                } else {
                    ready = BundledEnvironment.ensure(activity) && checkEnvReady();
                }
            } catch (Exception ex) { ready = false; }
            final boolean ok = ready;
            activity.runOnUiThread(() -> finishPreparation(ok, ok ? "运行环境已就绪" : "铺开未完成，可重试或前往「环境配置」查看详情"));
        }, "wizard-env").start();
    }

    private void runFetchQq() {
        if (busyAction) return;
        if (!checkEnvReady()) { host().toast("请先铺开运行环境"); return; }
        if (RemoteBridge.isRemote()) {
            busyAction = true;
            busyMessage = "正在通知远端设备从官方源拉取并安装 QQ 客户端…";
            renderStep();
            new Thread(() -> {
                boolean installed = false;
                String detail = "";
                try {
                    org.json.JSONObject r = RemoteBridge.rpcSync("env.downloadQqOfficial", null, 180000);
                    installed = r != null && r.optBoolean("ok", false);
                    detail = r == null ? "远端请求超时" : r.optString("detail", "");
                    if (RemoteBridge.mgr() != null) RemoteBridge.mgr().triggerSnapshotRefresh();
                } catch (Throwable ex) {
                    detail = ex.getMessage() == null ? "拉取异常" : ex.getMessage();
                }
                final boolean ok = installed;
                final String finalErr = detail;
                activity.runOnUiThread(() -> {
                    busyAction = false;
                    busyMessage = "";
                    host().toast(ok ? "远端 QQ 客户端已安装就绪" : ("远端安装 QQ 未完成：" + (finalErr.isEmpty() ? "可前往环境页传 .deb" : finalErr)));
                    renderStep();
                });
            }, "wizard-remote-qq").start();
            return;
        }
        busyAction = true;
        busyMessage = "经国内镜像探测并拉取 Linux QQ 安装包…";
        renderStep();
        new Thread(() -> {
            boolean installed = false;
            String err;
            try {
                File dlDir = new File(activity.getCacheDir(), "qq-wizard-dl");
                dlDir.mkdirs();
                QqDebFetch.Result r = QqDebFetch.download(dlDir, (stage, done, total) -> {
                    final String msg = total > 0 ? (stage + " " + Ui.formatProgress(done, total)) : stage;
                    activity.runOnUiThread(() -> showProgress(msg));
                });
                err = r.error;
                if (r.file != null && r.file.isFile()) {
                    // ★ 干净机必做：先释放 busybox，避免 install() 报「缺少 busybox」
                    QqClientInstaller.ensureBusybox(activity);
                    QqClientInstaller.Result ir = QqClientInstaller.install(
                            activity.getFilesDir(), r.file, stage -> activity.runOnUiThread(() -> showProgress(stage)));
                    installed = ir != null && ir.ok && QqClientInstaller.clientVersion(activity.getFilesDir()) != null;
                    if (!installed && ir != null && ir.detail != null && !ir.detail.isEmpty()) err = ir.detail;
                }
            } catch (Exception ex) {
                err = ex.getMessage() == null ? ex.getClass().getSimpleName() : ex.getMessage();
            }
            final boolean ok = installed;
            final String finalErr = err;
            activity.runOnUiThread(() -> finishPreparation(ok, ok ? "QQ 客户端已安装就绪" : ("拉取/安装未完成：" + (finalErr == null ? "请重试" : finalErr))));
        }, "wizard-qq").start();
    }

    private void runDownloadCore() {
        if (busyAction) return;
        if (!checkEnvReady()) { host().toast("请先铺开运行环境"); return; }
        busyAction = true;
        busyMessage = RemoteBridge.isRemote() ? "正在通知远端准备内置核心…" : "正在从安装包离线准备内置核心（免联网）…";
        renderStep();
        new Thread(() -> {
            String err = null;
            try {
                if (!sameDevice()) throw new IllegalStateException("设备已切换");
                if (!peerId.isEmpty()) {
                    org.json.JSONObject r = RemoteBridge.mgr().callActiveRpc(
                            "cores.download", new org.json.JSONObject().put("version", "").put("count", 1), 15000);
                    if (r == null || !r.optBoolean("ok", false)) err = "远端核心下载启动失败";
                    RemoteBridge.mgr().triggerSnapshotRefresh();
                } else {
                    CoreInstaller ci = CoreInstaller.openBundled(activity);
                    String ver = ci.current();
                    if (ver == null || ver.isEmpty()) {
                        List<String> vs = ci.versions(true);
                        if (!vs.isEmpty()) ver = vs.get(0);
                    }
                    if (ver == null || ver.isEmpty()) throw new Exception("未读到可用核心版本");
                    CoreManagerScreen.createCores(ci, ver, 1);
                    // 等待本次核心安装/解压完成（最多 240 秒），禁止超时后静默假报成功
                    long deadline = System.currentTimeMillis() + 240_000L;
                    String lastShown = "";
                    while (System.currentTimeMillis() < deadline) {
                        CoreManagerScreen.Download d = CoreManagerScreen.currentDownload();
                        if (d == null || !d.running) break;
                        final String label = d.total > 0
                                ? (d.label + " " + Ui.formatProgress(d.bytes, d.total))
                                : d.label;
                        if (!label.equals(lastShown)) {
                            lastShown = label;
                            activity.runOnUiThread(() -> showProgress(label));
                        }
                        Thread.sleep(600L);
                    }
                    CoreManagerScreen.Download doneState = CoreManagerScreen.currentDownload();
                    if (doneState != null && doneState.running) {
                        err = "核心仍在后台解包，请稍等片刻或前往「核心管理」查看进度";
                    } else if (doneState != null && doneState.label != null && !doneState.label.startsWith("已完成")) {
                        err = doneState.label;
                    }
                }
            } catch (Throwable ex) {
                err = CoreManagerScreen.safe(ex);
            }
            final String finalErr = err;
            activity.runOnUiThread(() -> {
                boolean ready = finalErr == null && firstFreeCore() != null;
                finishPreparation(ready, ready ? "核心已准备就绪" : finalErr == null ? "尚未检测到可用核心，请稍后重新检查" : "核心准备未完成：" + finalErr);
            });
        }, "wizard-core").start();
    }

    // ------------------------------------------------------------------ Step 3

    private EditText etName;
    private EditText etPersona;

    private void renderStep3() {
        LinearLayout card = Ui.addCard(stepHost, activity, t, 0);
        if (addToExisting) {
            BotRegistry.Bot target = BotRegistry.get(existingBotId);
            if (target == null) {
                card.addView(Ui.text(activity, "未找到选中的已有机器人，请退回第 1 步重新选择。", Theme.T_BODY, t.textPrimary));
                return;
            }
            card.addView(Ui.strong(activity, "目标机器人：" + target.name, Theme.T_CARD, t.textPrimary));
            card.addView(Ui.text(activity, "当前已绑定平台：" + target.platformSummary()
                    + "\n将自动挂载所选的新平台：" + joinLabels(selectedPlatforms),
                    Theme.T_BODY, t.textSecondary), topMargin(dp(Theme.S2)));
            return;
        }

        if (!createdBotId.isEmpty() && BotRegistry.get(createdBotId) != null) {
            BotRegistry.Bot b = BotRegistry.get(createdBotId);
            card.addView(Ui.strong(activity, "✓ 机器人已创建：" + b.name, Theme.T_CARD, t.toneStrong));
            card.addView(Ui.text(activity, "已绑定平台：" + b.platformSummary() + "\n点下方「下一步」继续配置大模型与登录。",
                    Theme.T_BODY, t.textSecondary), topMargin(dp(Theme.S2)));
            return;
        }

        card.addView(Ui.strong(activity, "给新机器人起名并设定性格", Theme.T_BODY, t.textPrimary));
        card.addView(Ui.text(activity, "将绑定平台：" + joinLabels(selectedPlatforms),
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        card.addView(Ui.strong(activity, "机器人名称", Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S3)));
        etName = new EditText(activity);
        etName.setHint("例如：小鲸鱼、群聊助手");
        etName.setSingleLine(true);
        etName.setText(draftName);
        Ui.styleInput(etName, activity, t);
        card.addView(etName, topMargin(dp(Theme.S1)));

        card.addView(Ui.strong(activity, "行为场景预设（决定回复积极度、防风控与记忆深度）", Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S3)));
        for (int row = 0; row < BehaviorPresets.BUILTIN.length; row += 2) {
            LinearLayout line = Ui.row(activity);
            for (int col = 0; col < 2 && row + col < BehaviorPresets.BUILTIN.length; col++) {
                final int idx = row + col;
                BehaviorPresets.Preset bp = BehaviorPresets.BUILTIN[idx];
                TextView chip = modeChip(bp.name, behaviorPresetIdx == idx);
                chip.setOnClickListener(v -> {
                    rememberDraft();
                    behaviorPresetIdx = idx;
                    renderStep();
                });
                LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
                if (col > 0) clp.leftMargin = dp(Theme.S1);
                line.addView(chip, clp);
            }
            card.addView(line, topMargin(dp(Theme.S1)));
        }
        card.addView(Ui.text(activity, BehaviorPresets.BUILTIN[behaviorPresetIdx].summary,
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        LinearLayout pHead = Ui.row(activity);
        pHead.addView(Ui.strong(activity, "人设提示词（选填，随时可改）", Theme.T_BODY, t.textPrimary),
                new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f));
        TextView pickTpl = Ui.pill(activity, t, "选内置 9 套人设", Ui.TONE_OK);
        pickTpl.setClickable(true);
        pickTpl.setOnClickListener(v -> showBuiltinPersonaPicker());
        pHead.addView(pickTpl, Ui.llp(WRAP_CONTENT, WRAP_CONTENT));
        card.addView(pHead, topMargin(dp(Theme.S3)));

        etPersona = new EditText(activity);
        etPersona.setHint("例如：你是一个说话轻松幽默、简洁自然的朋友…");
        etPersona.setMinLines(3);
        etPersona.setText(draftPersona);
        Ui.styleInput(etPersona, activity, t);
        card.addView(ToolsManageScreen.buildQuickInsertBar(activity, t, () -> etPersona), topMargin(dp(Theme.S1)));
        card.addView(etPersona, topMargin(dp(Theme.S1)));
    }

    private void showBuiltinPersonaPicker() {
        String[] labels = new String[PersonaEditScreen.BUILTIN_ROLES.length];
        for (int i = 0; i < PersonaEditScreen.BUILTIN_ROLES.length; i++) {
            labels[i] = PersonaEditScreen.BUILTIN_ROLES[i][1];
        }
        new android.app.AlertDialog.Builder(activity)
                .setTitle("选择内置高质量人设模板")
                .setItems(labels, (d, idx) -> {
                    rememberDraft();
                    String roleId = PersonaEditScreen.BUILTIN_ROLES[idx][0];
                    String roleName = PersonaEditScreen.BUILTIN_ROLES[idx][1];
                    String md = PersonaEditScreen.readBuiltinRoleMarkdown(activity, roleId);
                    if (md != null && !md.trim().isEmpty()) {
                        draftPersona = md.trim();
                        if (etPersona != null) etPersona.setText(draftPersona);
                    }
                    if (draftName.isEmpty()) {
                        draftName = roleName;
                        if (etName != null) etName.setText(draftName);
                    }
                    host().toast("已载入人设「" + roleName + "」");
                })
                .setNegativeButton("取消", null)
                .show();
    }

    // ------------------------------------------------------------------ Step 4

    private EditText etBaseUrl;
    private EditText etModel;
    private EditText etApiKey;

    private void renderStep4() {
        LinearLayout card = Ui.addCard(stepHost, activity, t, 0);
        card.addView(Ui.strong(activity, "选择大模型渠道并填写 API Key", Theme.T_BODY, t.textPrimary));
        card.addView(Ui.text(activity, "只需选一个常见国内渠道并贴入 Key 就能开口对话；若之前配过可点下方「已有配置，跳过」。",
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        // 预设快选（2 列）
        for (int row = 0; row < LLM_PRESETS.length; row += 2) {
            LinearLayout line = Ui.row(activity);
            for (int col = 0; col < 2 && row + col < LLM_PRESETS.length; col++) {
                final int idx = row + col;
                TextView chip = modeChip(LLM_PRESETS[idx][0], presetIdx == idx);
                chip.setOnClickListener(v -> {
                    if (presetIdx == idx) return;
                    presetIdx = idx;
                    draftBaseUrl = LLM_PRESETS[idx][1];
                    draftModel = LLM_PRESETS[idx][2];
                    draftApiKey = "";
                    modelSaved = false;
                    renderStep();
                });
                LinearLayout.LayoutParams clp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
                if (col > 0) clp.leftMargin = dp(Theme.S1);
                line.addView(chip, clp);
            }
            card.addView(line, topMargin(dp(Theme.S2)));
        }

        card.addView(Ui.strong(activity, "接口地址（Base URL）", Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S3)));
        etBaseUrl = new EditText(activity);
        etBaseUrl.setSingleLine(true);
        etBaseUrl.setHint("https://api.deepseek.com/v1");
        etBaseUrl.setText(draftBaseUrl);
        Ui.styleInput(etBaseUrl, activity, t);
        card.addView(etBaseUrl, topMargin(dp(Theme.S1)));

        card.addView(Ui.strong(activity, "模型名（Model）", Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S2)));
        etModel = new EditText(activity);
        etModel.setSingleLine(true);
        etModel.setHint("例如 deepseek-chat / qwen-plus");
        etModel.setText(draftModel);
        Ui.styleInput(etModel, activity, t);
        card.addView(etModel, topMargin(dp(Theme.S1)));

        card.addView(Ui.strong(activity, "API Key（仅存本机/远端私有配置，绝不外传）", Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S2)));
        etApiKey = new EditText(activity);
        etApiKey.setSingleLine(true);
        etApiKey.setHint("sk-...");
        etApiKey.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        etApiKey.setText(draftApiKey);
        Ui.styleInput(etApiKey, activity, t);
        card.addView(etApiKey, topMargin(dp(Theme.S1)));

        if (modelSaved) {
            card.addView(Ui.text(activity, "✓ 大模型配置已写入 config.json", Theme.T_CAP, t.toneStrong), topMargin(dp(Theme.S2)));
        }
    }

    // ------------------------------------------------------------------ Step 5

    private void renderStep5() {
        BotRegistry.Bot b = BotRegistry.get(createdBotId);
        if (b == null || !sameDevice()) {
            TextView retry = Ui.button(activity, t, "未找到目标机器人，点此重新检查", false);
            retry.setOnClickListener(v -> renderStep());
            stepHost.addView(retry);
            return;
        }
        final BotRegistry.Bot bot = b;

        LinearLayout card = Ui.addCard(stepHost, activity, t, 0);
        card.addView(Ui.strong(activity, "登录与验证 · " + bot.name, Theme.T_CARD, t.textPrimary));
        card.addView(Ui.text(activity,
                (modelSaved ? "模型配置已保存，尚未验证模型回复。" : "已跳过模型配置，请确认已有可用模型。")
                        + "完成平台登录后返回本页。" + (selectedPlatforms.contains(BotRegistry.P_QQ) ? "保存允许回复的群，再在群里 @ 机器人验证。" : ""),
                Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

        for (final String pid : selectedPlatforms) {
            card.addView(Ui.divider(activity, t));
            LinearLayout row = Ui.column(activity);
            String title = BotRegistry.PLATFORM_LABEL(pid) + (BotRegistry.P_DOUYIN.equals(pid) ? "（实验预览）" : "");
            row.addView(Ui.strong(activity, title, Theme.T_BODY, t.textPrimary));
            String desc;
            String btnText;
            if (BotRegistry.P_QQ.equals(pid)) {
                desc = "进入 QQ 启动页启动容器并一键拉起 QQ / 扫码登录（QQ 桥接已内置于核心）。";
                btnText = "去 QQ 启动与上线";
            } else if (BotRegistry.P_BILIBILI.equals(pid)) {
                desc = "进入 B 站平台页打开官方网页登录（安全默认仅浏览，写操作需你手动开启）。";
                btnText = "去 bilibili 登录与启动";
            } else {
                desc = "进入抖音实验预览页查看本地授权策略与候选队列配置。";
                btnText = "去抖音（实验预览）";
            }
            row.addView(Ui.text(activity, desc, Theme.T_CAP, t.textSecondary), topMargin(dp(4)));
            TextView go = Ui.button(activity, t, btnText, false);
            go.setOnClickListener(v -> {
                if (busyAction || !sameDevice() || BotRegistry.get(bot.id) == null) {
                    host().toast("请先完成上一步机器人建档");
                    return;
                }
                shell.setCurrentBotId(bot.id);
                if (BotRegistry.P_QQ.equals(pid)) shell.pushBotStart(bot.id);
                else if (BotRegistry.P_BILIBILI.equals(pid)) shell.pushBiliAccounts(bot.id, "start");
                else if (BotRegistry.P_DOUYIN.equals(pid)) shell.pushDouyinPlatform(bot.id, "start");
            });
            row.addView(go, topMargin(dp(Theme.S2)));
            card.addView(row, Ui.llp(MATCH_PARENT, WRAP_CONTENT));
        }

        // ★ 新手临门一脚：配置首批白名单群 + 回复积极度安全档 + 自动切 active（解决装完不说话 & 解锁烧钱两大痛点）
        if (selectedPlatforms.contains(BotRegistry.P_QQ)) {
            LinearLayout wlCard = Ui.addCard(stepHost, activity, t, Theme.S3);
            wlCard.addView(Ui.strong(activity, "让机器人开口说话（首批群白名单与安全护栏）", Theme.T_CARD, t.textPrimary));
            wlCard.addView(Ui.text(activity,
                    "输入或勾选测试群（逗号或换行分隔）。保存会启用回复、解除暂停，并更新全局群聊积极度。已有白名单会保留。",
                    Theme.T_CAP, t.textSecondary), topMargin(dp(4)));

            etGroups = new EditText(activity);
            etGroups.setText(draftGroups);
            etGroups.setSingleLine(false);
            etGroups.setMinLines(2);
            etGroups.setHint("输入允许回复的 QQ 群号，例如 123456789（多个用换行或逗号隔开）");
            Ui.styleInput(etGroups, activity, t);
            wlCard.addView(etGroups, topMargin(dp(Theme.S2)));

            TextView pickBtn = Ui.button(activity, t, "从已登录的 QQ 会话里勾选群", false);
            pickBtn.setOnClickListener(v -> {
                java.util.List<String> cur = parseGroupIds(etGroups.getText().toString());
                WhitelistPicker.show(activity, t, "选择首批允许回复的 QQ 群", cur, WhitelistPicker.KIND_GROUP, new WhitelistPicker.Callback() {
                    @Override
                    public void onPicked(java.util.List<String> ids, java.util.List<String> removed) {
                        java.util.List<String> merged = WhitelistModel.merge(cur, ids);
                        if (removed != null) merged.removeAll(removed);
                        StringBuilder sb = new StringBuilder();
                        for (int i = 0; i < merged.size(); i++) {
                            if (i > 0) sb.append('\n');
                            sb.append(merged.get(i));
                        }
                        etGroups.setText(sb.toString());
                    }
                });
            });
            wlCard.addView(pickBtn, topMargin(dp(Theme.S1)));

            wlCard.addView(Ui.strong(activity, "群聊回复积极度（可随时改）", Theme.T_BODY, t.textPrimary), topMargin(dp(Theme.S2)));
            final TextView[] tierChips = new TextView[3];
            final String[] tierLabels = new String[] { "仅被 @（推荐省钱）", "适度插话 20%", "积极参与 50%" };
            final int[] tierVals = new int[] { 0, 20, 50 };
            LinearLayout tierRow = Ui.row(activity);
            Runnable refreshTiers = () -> {
                for (int i = 0; i < 3; i++) {
                    boolean sel = replyPercent == tierVals[i];
                    tierChips[i].setTextColor(sel ? t.onAccent : t.textPrimary);
                    tierChips[i].setBackground(Drawables.round(
                            sel ? t.accent : t.ghostFill,
                            sel ? t.accent : t.ghostStroke, dp(1), dp(Theme.R_PILL)));
                }
            };
            for (int i = 0; i < 3; i++) {
                final int idx = i;
                TextView ch = modeChip(tierLabels[i], replyPercent == tierVals[i]);
                ch.setOnClickListener(v -> {
                    replyPercent = tierVals[idx];
                    refreshTiers.run();
                });
                tierChips[i] = ch;
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f);
                if (i > 0) lp.leftMargin = dp(Theme.S1);
                tierRow.addView(ch, lp);
            }
            wlCard.addView(tierRow, topMargin(dp(Theme.S1)));

            TextView saveWlBtn = Ui.button(activity, t, "保存群聊并启用回复", true);
            saveWlBtn.setOnClickListener(v -> {
                java.util.List<String> groups = parseGroupIds(etGroups.getText().toString());
                if (groups.isEmpty()) {
                    host().toast("请先输入或勾选至少 1 个 QQ 群号");
                    return;
                }
                final int percent = replyPercent;
                saveTarget(doc -> WizardConfig.enableGroups(doc, groups, percent), () ->
                        host().toast("群配置已保存，请在群里 @ 机器人验证回复"));
            });
            wlCard.addView(saveWlBtn, topMargin(dp(Theme.S2)));

            TextView testSendBtn = Ui.button(activity, t, "发送首条测试消息验证（向首个群问好）", false);
            testSendBtn.setOnClickListener(v -> {
                java.util.List<String> groups = parseGroupIds(etGroups.getText().toString());
                if (groups.isEmpty()) {
                    host().toast("请先在上方填写或勾选至少 1 个测试群号");
                    return;
                }
                final String targetGroup = groups.get(0);
                if (busyAction) return;
                new android.app.AlertDialog.Builder(activity).setTitle("确认发送到群 " + targetGroup)
                        .setMessage("将发送「大家好，这是一条机器人上线测试消息。」仅验证发送通道，不调用模型。")
                        .setNegativeButton("取消", null).setPositiveButton("发送一次", (d, w) -> testGroup(targetGroup)).show();
            });
            wlCard.addView(testSendBtn, topMargin(dp(Theme.S1)));
        }
    }

    private static java.util.List<String> parseGroupIds(String raw) {
        java.util.List<String> out = new java.util.ArrayList<String>();
        if (raw == null) return out;
        String[] parts = raw.split("[,，\\s;；]+");
        for (String p : parts) {
            String s = p.trim();
            if (s.matches("\\d{5,15}") && !out.contains(s)) out.add(s);
        }
        return out;
    }

    // ------------------------------------------------------------------ 导航按钮逻辑

    private void rememberDraft() {
        if (step == 3 && !addToExisting && createdBotId.isEmpty() && etName != null) {
            draftName = etName.getText().toString();
            draftPersona = etPersona.getText().toString();
        } else if (step == 4) {
            draftBaseUrl = etBaseUrl.getText().toString().trim();
            draftModel = etModel.getText().toString().trim();
            draftApiKey = etApiKey.getText().toString().trim();
        } else if (step == 5 && etGroups != null) draftGroups = etGroups.getText().toString();
    }

    private void onPrev() {
        if (busyAction) return;
        rememberDraft();
        if (step > 1) {
            step--;
            renderStep();
        }
    }

    private void onSkip() {
        if (!busyAction && step == 4) {
            rememberDraft();
            step++;
            renderStep();
        }
    }

    private void onNext() {
        if (busyAction) return;
        if (!sameDevice() && step < 5) { host().toast("设备已切换，请重新打开向导"); return; }
        if (step == 1) {
            if (selectedPlatforms.isEmpty()) {
                host().toast("请至少勾选一个平台");
                return;
            }
            step = 2;
            renderStep();
            return;
        }
        if (step == 2) {
            if (peerId.isEmpty()) {
                if (selectedPlatforms.contains(BotRegistry.P_QQ) && !checkQqReady()) {
                    new android.app.AlertDialog.Builder(activity).setTitle("准备运行环境并下载 QQ？")
                            .setMessage("将补齐缺少的环境、核心和 Linux QQ 客户端。安装包较大，建议使用 Wi-Fi。不会自动登录。")
                            .setNegativeButton("取消", null).setPositiveButton("开始准备", (d, w) -> {
                                if (sameDevice() && step == 2 && !busyAction) { prepareAll = true; continuePreparation(); }
                            }).show();
                } else { prepareAll = true; continuePreparation(); }
                return;
            }
            if (!remoteDesktop() && (!checkEnvReady() || (selectedPlatforms.contains(BotRegistry.P_QQ) && !checkQqReady())
                    || (!addToExisting && firstFreeCore() == null))) {
                renderStep();
                host().toast("请先完成环境、所选客户端和核心准备");
                return;
            }
            step = 3;
            renderStep();
            return;
        }
        if (step == 3) {
            if (remoteDesktop() && !addToExisting && createdBotId.isEmpty()) { createRemote(); return; }
            if (!commitStep3()) return;
            shell.setCurrentBotId(createdBotId);
            if (!addToExisting && !profileSaved) syncPersonaToConfig(draftName, draftPersona);
            else { step = 4; renderStep(); }
            return;
        }
        if (step == 4) {
            commitStep4();
            return;
        }
        // Step 5 完成：按用户要求自动退回设置主页
        step = 1;
        shell.handleBack();
    }

    private boolean commitStep3() {
        if (addToExisting) {
            BotRegistry.Bot target = BotRegistry.get(existingBotId);
            if (target == null) {
                host().toast("未找到选中的机器人");
                return false;
            }
            CoreInventory.Instance core = BotRegistry.coreForBot(target.id);
            if (core == null || !core.platforms.containsAll(selectedPlatforms)) {
                host().toast("该核心不支持所选平台，请返回调整"); return false;
            }
            for (String p : selectedPlatforms) {
                if (!target.platforms.contains(p) && !BotRegistry.addPlatform(target.id, core.id, p)) {
                    host().toast("未能绑定 " + BotRegistry.PLATFORM_LABEL(p) + "，请检查后重试"); return false;
                }
            }
            createdBotId = target.id;
            return true;
        }
        if (!createdBotId.isEmpty()) {
            if (BotRegistry.get(createdBotId) != null) return true;
            host().toast("机器人列表尚未同步，请稍后继续"); return false;
        }
        draftName = etName == null ? "" : etName.getText().toString().trim();
        draftPersona = etPersona == null ? "" : etPersona.getText().toString().trim();
        String problem = BotRegistry.nameProblem(draftName, null);
        if (problem != null) {
            host().toast(problem);
            return false;
        }
        CoreInventory.Instance free = firstFreeCore();
        if (free == null) {
            host().toast("当前没有空闲核心，请先返回第 2 步准备核心");
            return false;
        }
        BotRegistry.Bot bot = BotRegistry.createOnCore(free.id, draftName, draftPersona, new ArrayList<>(selectedPlatforms));
        if (bot == null) {
            host().toast("创建机器人失败，请确认核心空闲且支持所选平台");
            return false;
        }
        createdBotId = bot.id;
        return true;
    }

    private boolean remoteDesktop() {
        if (!RemoteBridge.isRemote()) return false;
        String os = RemoteBridge.mgr().activeSnapshot().remoteHostOs;
        return "linux".equalsIgnoreCase(os) || "windows".equalsIgnoreCase(os);
    }

    private void createRemote() {
        rememberDraft();
        draftName = draftName.trim();
        String problem = BotRegistry.nameProblem(draftName, null);
        if (problem != null) { host().toast(problem); return; }
        runTask("远端建档", () -> {
            com.whaleonebot.remote.RemoteControlManager rm = RemoteBridge.mgr();
                try {
                    org.json.JSONArray arr = new org.json.JSONArray();
                    for (String p : selectedPlatforms) arr.put(BotRegistry.P_BILIBILI.equals(p) ? "bili" : p);
                    com.whaleonebot.remote.RemoteTransport.Session session = rm.activeSession();
                    if (session == null || !peerId.equals(session.peerDeviceId)) throw new IllegalStateException();
                    org.json.JSONObject r = new org.json.JSONObject(session.callRpc("bots.create",
                            new org.json.JSONObject().put("name", draftName).put("persona", draftPersona).put("platforms", arr).toString(), 15000));
                    if (r != null && r.optBoolean("ok", false)) {
                        String newId = r.optString("activeBotId", "");
                        if (newId.isEmpty() && r.optJSONObject("bot") != null) newId = r.optJSONObject("bot").optString("id", "");
                        if (newId.isEmpty()) throw new IllegalStateException();
                        final String id = newId;
                        return () -> {
                            createdBotId = id;
                            shell.setCurrentBotId(id);
                            rm.triggerSnapshotRefresh();
                            syncPersonaToConfig(draftName, draftPersona);
                        };
                    }
                    throw new IllegalStateException();
                } catch (Exception ex) { throw new IllegalStateException(ex); }
        });
    }

    /** 将向导填写的机器人名称与人设真实同步写入目标机器人的 config.json。 */
    private void syncPersonaToConfig(String botName, String roleText) {
        saveTarget(root -> {
            BehaviorPresets.Preset preset = BehaviorPresets.BUILTIN[behaviorPresetIdx];
            Object doc = BehaviorPresets.applyPatch(root, preset.id, preset.patchJson);
            WizardConfig.mirrorPreset(doc);
            if (botName != null && !botName.trim().isEmpty()) {
                BotConfigJson.set(doc, "persona.botName", botName.trim());
            }
            if (roleText != null && !roleText.trim().isEmpty()) {
                BotConfigJson.set(doc, "persona.roleText", roleText.trim());
            }
            return doc;
        }, () -> { profileSaved = true; step = 4; renderStep(); });
    }

    private void commitStep4() {
        rememberDraft();
        if (draftApiKey.isEmpty()) {
            host().toast("请填写 API Key，或点「跳过」保留原配置");
            return;
        }
        if (!WizardConfig.validEndpoint(draftBaseUrl) || draftModel.isEmpty()) {
            host().toast("请填写有效的 HTTP(S) 接口地址和模型名"); return;
        }
        saveTarget(doc -> {
            String providerId = inferWizardProviderId(draftBaseUrl, presetIdx);
            String providerName = (presetIdx >= 0 && presetIdx < LLM_PRESETS.length) ? LLM_PRESETS[presetIdx][0] : "自定义渠道";
            if (!draftBaseUrl.isEmpty()) BotConfigJson.set(doc, "api.baseUrl", draftBaseUrl);
            if (!draftModel.isEmpty()) BotConfigJson.set(doc, "api.model", draftModel);
            BotConfigJson.set(doc, "api.provider", providerId);
            BotConfigJson.set(doc, "api.apiKey", draftApiKey);
            // 同步写入与 ModelsScreen 统一的多渠道结构（providers[] + providerKeys[id]），确保打开「模型与 Key」可见
            upsertWizardProvider(doc, providerId, providerName, draftBaseUrl, draftModel, draftApiKey);
            return doc;
        }, () -> {
            modelSaved = true;
            draftApiKey = "";
            etApiKey.setText("");
            step = 5;
            renderStep();
        });
    }

    private void setBusy(View view, boolean enabled) {
        view.setEnabled(enabled);
        if (view instanceof android.view.ViewGroup) {
            android.view.ViewGroup group = (android.view.ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) setBusy(group.getChildAt(i), enabled);
        }
    }

    private void runTask(String label, java.util.concurrent.Callable<Runnable> task) {
        if (busyAction) return;
        if (!sameDevice()) { host().toast("设备已切换，请重新打开向导"); return; }
        busyAction = true;
        String old = nextBtn.getText().toString();
        nextBtn.setText(label + "中…");
        setBusy(root, false);
        new Thread(() -> {
            Runnable done;
            try { done = task.call(); }
            catch (Exception ex) { done = () -> host().toast(label + "未确认，请核对目标和连接后再试"); }
            final Runnable callback = done;
            activity.runOnUiThread(() -> {
                busyAction = false;
                if (activity.isDestroyed() || activity.isFinishing()) return;
                setBusy(root, true);
                nextBtn.setText(old);
                if (sameDevice()) callback.run();
                else host().toast("设备已切换，请重新打开向导核对结果");
            });
        }, "wizard-io").start();
    }

    private void saveTarget(java.util.function.UnaryOperator<Object> update, Runnable success) {
        final String id = createdBotId;
        runTask("保存配置", () -> {
            com.whaleonebot.MainActivity main = (com.whaleonebot.MainActivity) activity;
            Object doc = WizardConfig.read(main.loadWizardConfig(id, peerId));
            String json = BotConfigJson.write(update.apply(doc));
            if (!main.saveWizardConfig(id, peerId, json)) throw new IllegalStateException();
            return success;
        });
    }

    private void testGroup(String group) {
        final String id = createdBotId;
        runTask("验证发送", () -> {
            if (!peerId.isEmpty()) return () -> host().toast("请在目标设备上验证发送，或在群内 @ 机器人");
            Object doc = WizardConfig.read(((com.whaleonebot.MainActivity) activity).loadWizardConfig(id, peerId));
            if (!WizardConfig.allowed(doc, group)) return () -> host().toast("请先保存该群到白名单");
            BotRegistry.Bot primary = BotRegistry.primary();
            if (primary == null || BotRegistry.get(id) == null) throw new IllegalStateException();
            int port = ModelsScreen.U.consolePortOf(BotConfigJson.write(doc));
            if (!id.equals(primary.id)) {
                if (!com.whaleonebot.ContainerService.isExtraBotAgentRunning(id)) return () -> host().toast("请先启动目标机器人的本体");
                port = 41930 + Math.abs(id.hashCode() % 400);
            }
            if (id.equals(primary.id) && !com.whaleonebot.ContainerService.isAgentRunning()) return () -> host().toast("请先启动目标机器人的本体");
            Object token = BotConfigJson.get(doc, "server.token");
            DashApi.Resp r = DashApi.postLocal(port > 0 ? port : 41907, WizardConfig.testPath(group),
                    "{\"text\":\"大家好，这是一条机器人上线测试消息。\"}", 15000, token instanceof String ? ((String) token).trim() : "");
            if (r == null || r.code <= 0) return () -> host().toast("发送结果未知，请先查看群消息，避免重复发送");
            if (!r.ok()) return () -> host().toast("测试未通过：" + r.reason());
            org.json.JSONObject result = new org.json.JSONObject(r.body);
            boolean confirmed = result.optBoolean("ok") && !result.isNull("messageId");
            return () -> host().toast(confirmed ? "已收到发送回执，请到群中核对" : "未收到发送回执，请在群中核对，勿重复发送");
        });
    }

    private static String inferWizardProviderId(String baseUrl, int idx) {
        String u = baseUrl == null ? "" : baseUrl.toLowerCase(java.util.Locale.US);
        if (u.contains("deepseek.com")) return "deepseek";
        if (u.contains("dashscope.aliyuncs.com")) return "qwen";
        if (u.contains("bigmodel.cn")) return "zhipu";
        if (u.contains("siliconflow.cn")) return "siliconflow";
        if (u.contains("moonshot.cn")) return "moonshotai-cn";
        return "wizard-" + Math.max(0, idx);
    }

    @SuppressWarnings("unchecked")
    private static void upsertWizardProvider(Object doc, String id, String name, String baseUrl, String model, String apiKey) {
        if (!(doc instanceof java.util.Map)) return;
        java.util.List<Object> providers = BotConfigJson.asArray(BotConfigJson.get(doc, "providers"));
        if (providers == null) {
            providers = new java.util.ArrayList<Object>();
            BotConfigJson.set(doc, "providers", providers);
        }
        java.util.Map<String, Object> target = null;
        for (int i = 0; i < providers.size(); i++) {
            java.util.Map<String, Object> item = BotConfigJson.asObject(providers.get(i));
            if (item != null && id.equals(String.valueOf(item.get("id")))) {
                target = item;
                break;
            }
        }
        if (target == null) {
            target = new java.util.LinkedHashMap<String, Object>();
            target.put("id", id);
            providers.add(target);
        }
        target.put("displayName", name);
        target.put("name", name);
        target.put("api", "openai");
        target.put("type", "openai");
        if (!baseUrl.isEmpty()) {
            target.put("baseURL", baseUrl);
            target.put("baseUrl", baseUrl);
        }
        java.util.List<Object> models = BotConfigJson.asArray(target.get("models"));
        if (models == null) {
            models = new java.util.ArrayList<Object>();
            target.put("models", models);
        }
        if (!model.isEmpty() && !models.contains(model)) models.add(model);
        BotConfigJson.set(doc, "providerKeys." + id, apiKey);
    }

    // ------------------------------------------------------------------ 辅助方法

    private boolean checkEnvReady() {
        if (RemoteBridge.isRemote()) {
            org.json.JSONObject st = RemoteBridge.rpcSwr("env.status", null, 3000L, 5000);
            if (st != null) return st.optBoolean("envReady", false);
            return RemoteBridge.mgr().activeSnapshot().setupEnv;
        }
        return QqClientInstaller.usable(new File(activity.getFilesDir(), "rootfs"));
    }

    private boolean checkQqReady() {
        if (RemoteBridge.isRemote()) {
            return RemoteBridge.qqClientVersion(activity) != null || RemoteBridge.mgr().activeSnapshot().setupQq;
        }
        return QqClientInstaller.clientVersion(activity.getFilesDir()) != null;
    }

    private int countFreeCores() {
        int n = 0;
        for (CoreInventory.Instance c : BotRegistry.cores()) {
            if (eligible(c)) n++;
        }
        return n;
    }

    private CoreInventory.Instance firstFreeCore() {
        for (CoreInventory.Instance c : BotRegistry.cores()) {
            if (eligible(c)) return c;
        }
        return null;
    }

    private boolean eligible(CoreInventory.Instance c) {
        return !c.legacy && BotRegistry.KIND_BUILTIN.equals(c.kind) && c.ownerId.isEmpty()
                && c.platforms.containsAll(selectedPlatforms) && (RemoteBridge.isRemote() ||
                (!new File(activity.getFilesDir(), "rootfs/opt/whale/instance-data/.maintenance-" + c.id).exists()
                && CoreInventory.hasReceipt(activity.getFilesDir(), c.id, c.version)));
    }

    private TextView modeChip(String label, boolean active) {
        TextView tv = Ui.text(activity, label, Theme.T_CAP, active ? t.onAccent : t.textPrimary);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(10), dp(10), dp(10), dp(10));
        tv.setBackground(Drawables.round(
                active ? t.accent : t.ghostFill,
                active ? 0 : t.ghostStroke,
                dp(1), dp(Theme.R_BTN)));
        tv.setClickable(true);
        return tv;
    }

    private static String joinLabels(Set<String> ps) {
        StringBuilder sb = new StringBuilder();
        for (String p : ps) {
            if (sb.length() > 0) sb.append(" · ");
            sb.append(BotRegistry.PLATFORM_LABEL(p));
            if (BotRegistry.P_DOUYIN.equals(p)) sb.append("(测试版)");
        }
        return sb.toString();
    }

    private LinearLayout.LayoutParams topMargin(int top) {
        LinearLayout.LayoutParams lp = Ui.llp(MATCH_PARENT, WRAP_CONTENT);
        lp.topMargin = top;
        return lp;
    }
}
