package com.whaleonebot.ui;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;

import com.whaleonebot.ContainerService;
import com.whaleonebot.BackgroundPolicy;
import com.whaleonebot.backup.CoreBackupSaf;
import com.whaleonebot.install.CoreInstaller;
import com.whaleonebot.remote.RemoteCrypto;
import com.whaleonebot.remote.RemoteTransport;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * [layer: shell-android] 被控端全量 RPC 路由器与双向文件流处理器（覆盖全部 36 个界面的远程完全控制）。
 *
 * <p>严格遵守安全与 P13 纪律：
 * <ul>
 *   <li>仅在端到端加密且通过双向公钥认证的会话内分发请求；</li>
 *   <li>绝不将任何配置 Key、Cookie、Token 打印到日志；</li>
 *   <li>核心更新/插件切换静默完成；远端 App APK 下载校验后在远端拉起安装确认通知（守 Android 非 Root 限制）。</li>
 * </ul>
 */
public final class RemoteHostDispatcher implements RemoteTransport.RpcHandler, RemoteTransport.StreamReceiver {

    private static final long QR_TTL_MS = 115_000L;
    private static final String CHANNEL_UPDATE = "whale-remote-update";

    private final Context ctx;
    private volatile long qrRequestedAt = 0L;
    private final Map<String, Runnable> biliEnrollCancels = new ConcurrentHashMap<String, Runnable>();

    public RemoteHostDispatcher(Context ctx) {
        this.ctx = ctx.getApplicationContext();
    }

    @Override
    public String handleRpc(String method, String paramsJson, RemoteTransport.Session session) throws Exception {
        JSONObject p = (paramsJson == null || paramsJson.trim().isEmpty())
                ? new JSONObject() : new JSONObject(paramsJson);
        switch (method) {
            case "system.snapshot":
                return handleSystemSnapshot(p);
            case "container.start":
                return handleContainerStart();
            case "container.stop":
                ContainerService.stop(ctx);
                return "{\"ok\":true}";
            case "container.stopAgent":
                ContainerService.stopAgent(ctx);
                return "{\"ok\":true}";
            case "container.restartQq":
                ContainerService.restartQqOnly(ctx);
                return "{\"ok\":true}";
            case "container.stopQq":
                ContainerService.stopQqOnly(ctx);
                return "{\"ok\":true}";
            case "container.startQq":
                ContainerService.startQqOnly(ctx);
                return "{\"ok\":true}";
            case "container.hotReconnectQq":
                ContainerService.hotReconnectQq(ctx);
                return "{\"ok\":true}";
            case "container.restartAgent":
                try {
                    int port = resolveBotConsolePort(p, "/api/config/reload");
                    if (port <= 0) return "{\"ok\":false}";
                    return new JSONObject().put("ok", DashApi.postLocal(port, "/api/config/reload", "{}", 10000).ok()).toString();
                } catch (Throwable ignored) {}
                return "{\"ok\":false}";
            case "container.restartFull":
                ContainerService.restartFullContainer(ctx);
                return "{\"ok\":true}";
            case "login.requestQr":
                return handleRequestQr();
            case "login.quickLogin": {
                String intentId = ContainerService.startQuickLogin(ctx);
                boolean ok = intentId != null && !intentId.isEmpty();
                return new JSONObject()
                        .put("ok", ok)
                        .put("intentId", ok ? intentId : "")
                        .put("msg", ok ? "已请求一次免扫码快登（不自动重试）" : "未能发起免扫码快登")
                        .toString();
            }
            case "login.password":
            case "login.savedPassword":
            case "login.submitCaptcha":
                return new JSONObject()
                        .put("ok", false)
                        .put("error", "password_login_removed")
                        .put("msg", "已移除账号密码登录，请使用扫码登录或本机免扫码快登")
                        .toString();
            case "login.forgetSavedPassword":
                return new JSONObject().put("ok", com.whaleonebot.QqCredentialVault.clear(ctx)).toString();
            case "login.safeLogout":
                return handleSessionAction("safe_logout", p);
            case "login.switchAccount":
                return handleSessionAction("switch_account", p);
            case "login.forceRelogin":
                return handleSessionAction("force_relogin", p);
            case "login.wakeSession":
                return handleWakeSession();
            case "watchdog.set":
                // Compatibility with old paired consoles. A preference is not a command to start.
                BackgroundPolicy.setEnabled(ctx, p.getBoolean("enabled"));
                return new JSONObject().put("enabled", BackgroundPolicy.enabled(ctx)).toString();
            case "health.getConfig": {
                File f = ctx.getFilesDir();
                KeepAliveProfile prof = ContainerService.readKeepAliveProfile(f);
                return new JSONObject()
                        .put("ok", true)
                        .put("configJson", prof.toMergedJson(ContainerService.readHealthConfigRaw(f)))
                        .put("dailyRestartsUsed", ContainerService.readDailyRestartCount(f))
                        .toString();
            }
            case "health.setConfig": {
                File f = ctx.getFilesDir();
                String cfgJson = p.optString("configJson", "");
                String legacyMode = "";
                if (cfgJson.isEmpty() && p.has("mode")) {
                    String m = p.optString("mode", "limited").trim().toLowerCase();
                    // PC 旧值 standard/enhanced/extreme 一律保守迁到 limited；全面必须由用户主动选。
                    if ("standard".equals(m) || "enhanced".equals(m) || "extreme".equals(m)) {
                        m = KeepAliveProfile.MODE_LIMITED;
                        legacyMode = "standard";
                    }
                    cfgJson = new JSONObject()
                            .put("keepaliveMode", m)
                            .put("selfHealEnabled", !KeepAliveProfile.MODE_OFF.equals(m))
                            .toString();
                }
                KeepAliveProfile next = KeepAliveProfile.fromJson(cfgJson);
                String summary = p.optString("summary", "");
                if (legacyMode.isEmpty()) {
                    summary = "远控设置保活模式 -> " + next.modeDisplayTitle()
                            + (summary.isEmpty() ? "" : ("（" + summary + "）"));
                } else {
                    summary = "远控下发旧模式值 " + legacyMode + "，已保守迁移为「有限」（全面须在本机主动选择）";
                }
                boolean ok = ContainerService.saveKeepAliveProfile(ctx, f, next, summary);
                return new JSONObject()
                        .put("ok", ok)
                        .put("keepAliveMode", next.mode)
                        .put("configJson", next.toMergedJson(ContainerService.readHealthConfigRaw(f)))
                        .put("fullModeRejected", next.fullModeRejected)
                        .put("legacyModeMigrated", !legacyMode.isEmpty())
                        .toString();
            }
            case "health.archive": {
                File healthDir = com.whaleonebot.HealthEventWriter.healthDir(ctx.getFilesDir());
                int rangeDays = p.optInt("rangeDays", 7);
                HealthArchiveEngine.Report rep = HealthArchiveEngine.loadFromDir(healthDir, rangeDays, System.currentTimeMillis());
                return new JSONObject()
                        .put("ok", true)
                        .put("archiveJson", HealthArchiveEngine.toCompactJson(rep, 80, 40, 40))
                        .toString();
            }
            case "health.annotate": {
                File healthDir = com.whaleonebot.HealthEventWriter.healthDir(ctx.getFilesDir());
                boolean ok = HealthArchiveEngine.appendAnnotation(
                        healthDir,
                        p.optString("incidentKey", ""),
                        p.optString("code", ""),
                        p.optString("label", ""),
                        p.optString("note", ""),
                        "remote",
                        System.currentTimeMillis());
                return new JSONObject().put("ok", ok).toString();
            }
            case "health.exportBundle": {
                int rangeDays = p.optInt("rangeDays", 1);
                String text = com.whaleonebot.HealthBundle.exportText(ctx, ctx.getFilesDir(), rangeDays);
                if (text.length() > 180_000) {
                    text = text.substring(0, 180_000) + "\n…(远端传输已截断，完整文件请在本机导出)";
                }
                return new JSONObject().put("ok", true).put("bundleText", text).toString();
            }
            case "health.clearTraffic": {
                File healthDir = com.whaleonebot.HealthEventWriter.healthDir(ctx.getFilesDir());
                int removed = HealthArchiveEngine.clearTrafficFiles(healthDir);
                return new JSONObject().put("ok", true).put("removed", removed).toString();
            }

            // ---- 机器人与绑定管理 ----
            case "bots.syncWrite": {
                boolean ok = BotRegistry.applyIncomingRemoteSnapshot(p.optString("snapshot", ""));
                return new JSONObject().put("ok", ok).toString();
            }
            case "bots.create": {
                String bName = p.optString("name", "新机器人").trim();
                String bPersona = p.optString("persona", "");
                JSONArray pArr = p.optJSONArray("platforms");
                java.util.List<String> plats = new java.util.ArrayList<String>();
                if (pArr != null) {
                    for (int i = 0; i < pArr.length(); i++) {
                        String pl = pArr.optString(i, "");
                        if ("bili".equals(pl)) pl = BotRegistry.P_BILIBILI;
                        if (!pl.isEmpty() && !plats.contains(pl)) plats.add(pl);
                    }
                }
                if (plats.isEmpty()) plats.add(BotRegistry.P_QQ);
                CoreInventory.Instance freeCore = null;
                for (CoreInventory.Instance c : BotRegistry.cores()) {
                    if (c.ownerId == null || c.ownerId.isEmpty()) { freeCore = c; break; }
                }
                if (freeCore == null) {
                    return new JSONObject().put("ok", false).put("error", "被控手机暂无空闲核心，请先点击「一键下载推荐核心」").toString();
                }
                BotRegistry.Bot nb = BotRegistry.createOnCore(freeCore.id, bName, bPersona, plats);
                if (nb == null) {
                    return new JSONObject().put("ok", false).put("error", "创建失败（可能存在同名机器人或核心不支持所选平台）").toString();
                }
                return new JSONObject().put("ok", true).put("botId", nb.id).put("name", nb.name).toString();
            }
            case "bots.delete": {
                String targetId = p.optString("botId", "");
                BotRegistry.Bot target = BotRegistry.get(targetId);
                boolean ok = target != null && BotRegistry.releaseOwner(target.coreInstanceId, target.id);
                return new JSONObject().put("ok", ok).toString();
            }
            case "bots.update":
                return handleBotsUpdate(p);
            case "bots.setActive":
                return new JSONObject().put("ok", true).put("activeBotId", p.optString("botId", "")).toString();
            case "bots.setBindingToken":
                ContainerService.setBindingToken(ctx, p.optString("botId"), p.optString("bindingId"), p.optString("token"));
                return "{\"ok\":true}";
            case "bots.start":
                ContainerService.startBoundBot(ctx, p.optString("botId"));
                return "{\"ok\":true}";
            case "bots.startBot":
                ContainerService.startBot(ctx);
                return "{\"ok\":true}";
            case "bots.stop":
                ContainerService.stopBoundBot(p.optString("botId"));
                return "{\"ok\":true}";
            case "bots.startPlatform":
                ContainerService.startInstalledPlatform(ctx, p.optString("botId"), p.optString("platform"));
                return "{\"ok\":true}";
            case "bots.stopPlatform":
                ContainerService.stopInstalledPlatform(ctx, p.optString("botId"), p.optString("platform"));
                return "{\"ok\":true}";
            case "bots.stopBinding":
                ContainerService.stopInstalledBinding(p.optString("botId"), p.optString("bindingId"));
                return "{\"ok\":true}";
            case "bots.bindingStatus":
                return ContainerService.bindingStatus(ctx, p.optString("botId")).toString();

            // ---- B 站远程登录与运维 ----
            case "bili.status":
                return handleBiliStatus(p);
            case "bili.enroll":
                return handleBiliEnroll(p);
            case "bili.enrollCancel":
                return handleBiliEnrollCancel(p);
            case "bili.start":
                ContainerService.startBiliProtocol(ctx, p.optString("botId"), p.optString("bindingId"), p.optString("peer"));
                return "{\"ok\":true}";
            case "bili.restart":
                ContainerService.restartBiliProtocol(ctx, p.optString("botId"), p.optString("bindingId"), p.optString("peer"));
                return "{\"ok\":true}";
            case "bili.blackbox":
                return new JSONObject().put("log", ContainerService.biliBlackboxLog(p.optInt("lines", 80))).toString();
            case "bili.importCookie":
                return ContainerService.importBiliCookie(
                        ctx,
                        p.optString("botId"),
                        p.optString("bindingId"),
                        p.optString("expectedUid", ""),
                        p.optBoolean("newSlot", false),
                        p.optString("rawCookie", ""),
                        p.optString("acTimeValue", "")
                ).toString();
            case "bili.stop":
                ContainerService.stopBiliProtocol(p.optString("botId"), p.optString("bindingId"));
                return "{\"ok\":true}";
            case "bili.reauthorize":
                ContainerService.reauthorizeBiliProtocol(ctx, p.optString("botId"), p.optString("bindingId"), p.optString("peer"));
                return "{\"ok\":true}";
            case "bili.forget":
                return new JSONObject().put("ok", ContainerService.forgetBiliSession(ctx, p.optString("botId"), p.optString("bindingId"))).toString();
            case "bili.settingsGet":
                return BiliSettings.get(ctx, p.optString("botId"), p.optString("bindingId")).toString();
            case "bili.settingsSet":
                BiliSettings.put(ctx, p.optString("botId"), p.optString("bindingId"),
                        new JSONObject(p.optString("json", "{}")));
                return "{\"ok\":true}";
            case "bili.actionLog":
                return handleBiliActionLog(p);

            // ---- 抖音全量远程登录、保活校验与策略 ----
            case "douyin.summary":
                return DouyinSettings.sessionSummary(ctx, p.optString("botId", "default")).toJson().toString();
            case "douyin.importCookie": {
                com.whaleonebot.DouyinSessionStore.Summary s =
                        com.whaleonebot.DouyinSessionVerifier.saveAndVerify(
                                ctx, p.optString("botId", "default"), p.optString("rawCookie", ""));
                return new DouyinSettings.SessionSummary(s.saved, s.verified, s.savedAt, s.lastCheckAt,
                        s.cookieFieldCount, s.hasSessionId, s.uid, s.nickname, s.state, s.lastError).toJson().toString();
            }
            case "douyin.probe": {
                com.whaleonebot.DouyinSessionStore.Summary s =
                        com.whaleonebot.DouyinSessionVerifier.probeOnce(ctx, p.optString("botId", "default"));
                return new DouyinSettings.SessionSummary(s.saved, s.verified, s.savedAt, s.lastCheckAt,
                        s.cookieFieldCount, s.hasSessionId, s.uid, s.nickname, s.state, s.lastError).toJson().toString();
            }
            case "douyin.forget":
                return new JSONObject().put("ok", DouyinSettings.forgetWebSession(ctx, p.optString("botId", "default"))).toString();
            case "douyin.blackbox":
                return new JSONObject().put("log", com.whaleonebot.DouyinSessionVerifier.blackboxLog(p.optInt("lines", 60))).toString();
            case "douyin.configGet":
                return DouyinSettings.loadConfig(ctx.getFilesDir(), p.optString("botId", "default")).toJson().toString();
            case "douyin.configSet":
                return new JSONObject().put("ok", DouyinSettings.saveConfig(
                        ctx.getFilesDir(), p.optString("botId", "default"),
                        DouyinSettings.Config.fromJson(p.optJSONObject("config")))).toString();
            case "douyin.queueGet": {
                JSONArray arr = new JSONArray();
                for (String item : DouyinSettings.listCandidates(ctx.getFilesDir(), p.optString("botId", "default"))) {
                    arr.put(item);
                }
                return new JSONObject().put("items", arr).toString();
            }
            case "douyin.queueAdd":
                return new JSONObject().put("ok", DouyinSettings.enqueueCandidate(
                        ctx.getFilesDir(), p.optString("botId", "default"), p.optString("url", ""))).toString();
            case "douyin.queueClear":
                return new JSONObject().put("ok", DouyinSettings.clearCandidates(
                        ctx.getFilesDir(), p.optString("botId", "default"))).toString();

            // ---- 运行端配置（端到端加密完整读写含 API Key，严禁打日志） ----
            case "config.load":
                return handleConfigLoad(p);
            case "config.save":
                return handleConfigSave(p);

            // ---- 看板 10 子页与待对账（DashApi 回环代理） ----
            case "dash.get":
                return handleDashGet(p);
            case "dash.post":
                return handleDashPost(p);
            case "console_http":
                return handleConsoleHttp(p);

            // ---- 全端对等模型库 RPC ----
            case "modelLibrary.get":
            case "modelLibrary.preferences":
            case "modelLibrary.upsertChannel":
            case "modelLibrary.deleteChannel":
            case "modelLibrary.probeLocal":
            case "modelLibrary.fetchModels":
            case "modelLibrary.testModel":
            case "modelLibrary.localCatalog":
            case "modelLibrary.downloadLocal":
            case "modelLibrary.downloads":
            case "modelLibrary.deleteLocal":
            case "modelLibrary.resolvePatch":
            case "modelLibrary.migrateFromBot":
            case "modelLibrary.exportSync":
            case "modelLibrary.applySync":
                return AndroidModelLibrary.dispatch(ctx, method, p);

            // ---- 知识库 ----
            case "kb.load":
                return handleKbLoad();
            case "kb.saveLibs":
                return handleKbSaveLibs(p);
            case "kb.saveEnv":
                return handleKbSaveEnv(p);

            // ---- 环境配置与 QQ 客户端 ----
            case "env.status":
                return handleEnvStatus();
            case "env.ensureBundled":
                return new JSONObject().put("ok", BundledEnvironment.ensure(ctx)).toString();
            case "env.scanQqDebs":
                return handleScanQqDebs();
            case "env.installQqDeb":
                return handleInstallQqDeb(p);
            case "env.downloadQqOfficial":
                return handleDownloadQqOfficial();

            // ---- 核心、插件与版本管理 ----
            case "cores.download":
                return handleCoresDownload(p);
            case "cores.downloadStatus":
                return handleCoresDownloadStatus();
            case "cores.pluginStage":
                return handleCoresPluginStage(p);
            case "cores.storage":
                return handleCoresStorage(p);
            case "version.status":
                return handleVersionStatus();
            case "version.setAuto":
                CoreInstaller.setAuto(ctx.getFilesDir(), p.optBoolean("enabled", false));
                return "{\"ok\":true}";
            case "version.downloadAppApk":
                return handleVersionDownloadAppApk(p);

            // ---- 备份维护 ----
            case "backup.releaseCore":
                CoreBackupSaf.release(ctx, p.optString("coreId"), p.optString("botId"));
                return "{\"ok\":true}";
            case "backup.recoverPending":
                CoreBackupSaf.recoverPending(ctx, p.optString("coreId"));
                return "{\"ok\":true}";
            case "extensionLibrary.get":
                return handleExtensionLibraryGet();
            case "extensionLibrary.change":
                return handleExtensionLibraryChange(p);

            default:
                throw new UnsupportedOperationException("未知远程方法：" + method);
        }
    }

    // ------------------------------------------------------------------ 双向加密流（备份 & QQ .deb 互传）

    @Override
    public void onUploadStream(String streamId, String metaJson, InputStream data, RemoteTransport.Session session) throws Exception {
        JSONObject meta = new JSONObject(metaJson == null || metaJson.isEmpty() ? "{}" : metaJson);
        String kind = meta.optString("kind", "");
        File tmpDir = new File(ctx.getFilesDir(), "tmp/remote-uploads");
        tmpDir.mkdirs();
        File temp = new File(tmpDir, "up-" + System.currentTimeMillis() + "-" + streamId + ".bin");
        try {
            try (FileOutputStream out = new FileOutputStream(temp)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = data.read(buf)) > 0) out.write(buf, 0, n);
                out.getFD().sync();
            }
            if ("qq_deb".equals(kind)) {
                QqClientInstaller.ensureBusybox(ctx);
                QqClientInstaller.Result r = QqClientInstaller.install(ctx.getFilesDir(), temp, null);
                if (!r.ok) throw new IOException(r.detail == null ? "QQ 安装包安装失败" : r.detail);
            } else if ("backup_restore".equals(kind)) {
                String coreId = resolveBackupCoreId(meta.optString("coreId", ""), meta.optString("botId", ""));
                CoreBackupSaf.restoreFromFile(ctx, coreId, temp);
            } else {
                throw new IOException("不支持的上传流类型：" + kind);
            }
        } finally {
            temp.delete();
        }
    }

    @Override
    public void onDownloadStream(String streamId, String metaJson, OutputStream out, RemoteTransport.Session session) throws Exception {
        JSONObject meta = new JSONObject(metaJson == null || metaJson.isEmpty() ? "{}" : metaJson);
        String kind = meta.optString("kind", "");
        if ("openai_chat_stream".equals(kind)) {
            String bodyStr = meta.optString("body", "{}");
            int port = resolveBotConsolePort(meta, "/api/openai/v1/chat/completions");
            if (port <= 0) throw new IOException("No matching bot console");
            java.net.HttpURLConnection conn = null;
            try {
                java.net.URL u = new java.net.URL("http://127.0.0.1:" + port + "/api/openai/v1/chat/completions");
                conn = (java.net.HttpURLConnection) u.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(0); // 流式推理无限等待，随客户端或远端结束
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                conn.setRequestProperty("Accept", "text/event-stream, application/json");
                byte[] reqBytes = bodyStr.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(reqBytes.length);
                try (OutputStream reqOut = conn.getOutputStream()) {
                    reqOut.write(reqBytes);
                }
                int code = conn.getResponseCode();
                String ct = conn.getContentType();
                if (ct == null || ct.isEmpty()) ct = "application/json; charset=utf-8";
                JSONObject hdr = new JSONObject();
                hdr.put("status", code);
                hdr.put("contentType", ct);
                out.write((hdr.toString() + "\n").getBytes(StandardCharsets.UTF_8));
                java.io.InputStream in = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
                if (in != null) {
                    try {
                        byte[] buf = new byte[4096];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            out.write(buf, 0, n);
                        }
                    } finally {
                        try { in.close(); } catch (Throwable ignored) {}
                    }
                }
            } finally {
                if (conn != null) try { conn.disconnect(); } catch (Throwable ignored) {}
            }
            return;
        }
        if ("backup_export".equals(kind)) {
            String botId = meta.optString("botId", "");
            String coreId = resolveBackupCoreId(meta.optString("coreId", ""), botId);
            boolean release = meta.optBoolean("release", false);
            File tmpDir = new File(ctx.getFilesDir(), "tmp/remote-exports");
            tmpDir.mkdirs();
            File temp = new File(tmpDir, "exp-" + System.currentTimeMillis() + ".zip");
            try {
                CoreBackupSaf.exportToFile(ctx, coreId, botId, temp, release);
                try (FileInputStream in = new FileInputStream(temp)) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                }
            } finally {
                temp.delete();
            }
            return;
        }
        throw new IOException("不支持的下载流类型：" + kind);
    }

    // ------------------------------------------------------------------ 本地执行实现

    /**
     * 方案 A 哈希增量快照（向下兼容旧版无参调用）：
     * 若控制端已持有相同 botsHash / loginLogHash / containerLogHash / qrMtime，
     * 跳过重复传输大块 JSON、日志与二维码 PNG，常规轮询包体从 ~40KB 压到 ~350B。
     */
    private String handleSystemSnapshot(JSONObject req) throws Exception {
        File files = ctx.getFilesDir();
        SetupState.Steps st = SetupState.read(files);
        File qqDir = new File(files, "rootfs/opt/whale/qq-state");
        File qrFile = new File(qqDir, "qr.png");
        long mtime = qrFile.isFile() ? qrFile.lastModified() : 0L;
        boolean qrLive = qrFile.isFile() && mtime >= qrRequestedAt - 2000
                && (System.currentTimeMillis() - mtime <= QR_TTL_MS);
        long qrLeft = qrLive ? Math.max(0L, (QR_TTL_MS - (System.currentTimeMillis() - mtime)) / 1000L) : 0L;

        String prevBotsHash = req == null ? "" : req.optString("botsHash", "");
        String prevLoginHash = req == null ? "" : req.optString("loginLogHash", "");
        String prevContHash = req == null ? "" : req.optString("containerLogHash", "");
        long prevQrMtime = req == null ? -1L : req.optLong("qrMtime", -1L);

        JSONObject o = new JSONObject();
        o.put("hostOs", "android");
        o.put("containerRunning", ContainerService.isRunning());
        o.put("botRunning", ContainerService.botRunning(ctx));
        String botStateJson = ContainerService.readBotStateJson(files);
        QqAuthState auth = QqAuthState.parseBotJson(botStateJson);
        String uin = auth.isOnline() ? auth.uin : "";
        o.put("loginUin", uin);
        o.put("qqOnline", auth.isOnline());
        o.put("qqPhase", auth.phase == null ? "" : auth.phase);
        BotRegistry.Bot primaryBot = BotRegistry.primary();
        o.put("activeBotId", primaryBot != null && primaryBot.id != null ? primaryBot.id : "");
        o.put("botStateJson", botStateJson);
        com.whaleonebot.QqCredentialVault.Summary cred = com.whaleonebot.QqCredentialVault.summary(ctx);
        o.put("hasSavedCred", cred.hasSaved);
        o.put("savedCredUin", cred.uin);
        o.put("qrLive", qrLive);
        o.put("qrLeftSeconds", qrLeft);
        o.put("qrMtime", mtime);
        if (qrLive) {
            o.put("qrUrl", ContainerService.readQrUrl(files));
        }
        if (qrLive && mtime != prevQrMtime && qrFile.length() > 0 && qrFile.length() < 512 * 1024) {
            o.put("qrPngB64", RemoteCrypto.b64Encode(readBytes(qrFile)));
        }
        o.put("setupEnv", st.env);
        o.put("setupQq", st.qq);
        o.put("setupBot", st.bot);
        o.put("watchdogEnabled", BackgroundPolicy.enabled(ctx));
        String qv = QqClientInstaller.clientVersion(files);
        o.put("qqClientVersion", qv == null ? "" : qv);
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            o.put("appVersionName", pi.versionName == null ? "" : pi.versionName);
            o.put("appVersionCode", pi.versionCode);
        } catch (Throwable ignored) {
        }
        // 改读真实 bot.log（单进程合流后登录/断连/看门狗全在这里），若无再退回 login.log
        File botLogFile = new File(qqDir, "bot.log");
        String loginLog = botLogFile.isFile() ? tailFile(botLogFile, 50) : tailFile(new File(qqDir, "login.log"), 40);
        String loginHash = shortHash(loginLog);
        o.put("loginLogHash", loginHash);
        if (!loginHash.equals(prevLoginHash)) o.put("loginLog", loginLog);

        String contLog = tailFile(new File(files, "logs/container.log"), 40);
        String contHash = shortHash(contLog);
        o.put("containerLogHash", contHash);
        if (!contHash.equals(prevContHash)) o.put("containerLog", contLog);

        String botsJson = BotRegistry.exportLocalSnapshotJson();
        String botsHash = shortHash(botsJson);
        o.put("botsHash", botsHash);
        if (!botsHash.equals(prevBotsHash)) {
            o.put("botsJson", botsJson);
            o.put("coresJson", "");
        }
        try {
            NetworkRiskLogic.Report nr = NetworkRiskDetector.inspect(ctx);
            o.put("netRisk", new JSONObject()
                    .put("level", nr.level)
                    .put("badge", nr.badge)
                    .put("summary", nr.summary)
                    .put("proxyHijack", nr.proxyHijack));
            KeepAliveInspector.Summary ka = KeepAliveInspector.inspect(ctx);
            o.put("keepAlive", new JSONObject()
                    .put("score", ka.score)
                    .put("badge", ka.badge));
            KeepAliveProfile kaProf = ContainerService.readKeepAliveProfile(files);
            o.put("keepAliveConfigJson", kaProf.toMergedJson(ContainerService.readHealthConfigRaw(files)));
            o.put("dailyRestartsUsed", ContainerService.readDailyRestartCount(files));
            // 扫描三平台异常告警摘要推往主力机
            for (BotRegistry.Bot bot : BotRegistry.list()) {
                for (BotRegistry.Binding row : bot.bindings) {
                    if (row.hostedBili() && !row.accountId.isEmpty()) {
                        JSONObject bs = ContainerService.biliProtocolStatus(bot.id, row.id);
                        String bState = bs.optString("state", "");
                        if ("reauth_required".equals(bState) || "expired".equals(bState)) {
                            o.put("biliAlert", new JSONObject()
                                    .put("title", "B 站账号需要重新授权（UID " + row.accountId + "）")
                                    .put("message", "登录态已过期，原有配置已保留，点击前往重新上线"));
                            break;
                        }
                    }
                }
                DouyinSettings.SessionSummary dy = DouyinSettings.sessionSummary(ctx, bot.id);
                if (dy.saved && "expired".equals(dy.state)) {
                    o.put("douyinAlert", new JSONObject()
                            .put("title", "抖音账号登录已失效")
                            .put("message", dy.lastError.isEmpty() ? "请重新扫码或短信登录" : dy.lastError));
                }
            }
        } catch (Throwable ignored) {}
        return o.toString();
    }

    private static String shortHash(String s) {
        byte[] h = RemoteCrypto.sha256((s == null ? "" : s).getBytes(StandardCharsets.UTF_8));
        return RemoteCrypto.hex(h).substring(0, 16);
    }

    private String handleContainerStart() {
        new Thread(() -> {
            BundledEnvironment.ensure(ctx);
            ContainerService.start(ctx);
        }, "remote-start-container").start();
        return "{\"ok\":true}";
    }

    private String handleRequestQr() throws Exception {
        File files = ctx.getFilesDir();
        QqAuthState auth = QqAuthState.parseBotJson(ContainerService.readBotStateJson(files), ContainerService.botStateAgeMs(files));
        if (auth.isOnline()) {
            return new JSONObject().put("ok", false).put("msg", "远端当前已在线（" + auth.uin + "），如需重登请先点「强制重登」或「安全下线」").toString();
        }
        File qqDir = new File(files, "rootfs/opt/whale/qq-state");
        new File(qqDir, "qr.png").delete();
        new File(qqDir, "qr.url").delete();
        qrRequestedAt = System.currentTimeMillis();
        if (!ContainerService.isRunning()) ContainerService.start(ctx);
        ContainerService.startLogin(ctx);
        return new JSONObject().put("ok", true).put("msg", "已向远端请求 1 张新二维码（按需出码）").toString();
    }

    private String handleSessionAction(String action, JSONObject p) throws Exception {
        if (p.optBoolean("clearSavedCred", false)) {
            com.whaleonebot.QqCredentialVault.clear(ctx);
        }
        if ("force_relogin".equals(action) && "qr".equals(p.optString("mode", ""))) {
            qrRequestedAt = System.currentTimeMillis();
            ContainerService.startLogin(ctx, true);
            return new JSONObject().put("ok", true).put("msg", "已请求一次二维码，等待旧会话释放").toString();
        }
        JSONObject cmd = new JSONObject()
                .put("action", action)
                .put("mode", p.optString("mode", ""))
                .put("at", System.currentTimeMillis());
        boolean sent = ContainerService.sendBotCommand(ctx, cmd);
        return new JSONObject().put("ok", sent).toString();
    }

    private String handleWakeSession() throws Exception {
        JSONObject cmd = new JSONObject()
                .put("action", "wake_session")
                .put("reason", "manual")
                .put("at", System.currentTimeMillis());
        boolean sent = ContainerService.sendBotCommand(ctx, cmd);
        return new JSONObject().put("ok", sent)
                .put("msg", sent ? "已下发温和重连唤醒指令（不杀进程）" : "唤醒指令发送失败").toString();
    }

    private String handleBiliStatus(JSONObject p) throws Exception {
        String botId = p.optString("botId");
        String bindingId = p.optString("bindingId");
        JSONObject st = ContainerService.biliProtocolStatus(botId, bindingId);
        st.put("authLink", nz(ContainerService.biliAuthorizationLink(botId, bindingId)));
        st.put("hasSaved", ContainerService.hasBiliSession(ctx, botId, bindingId));
        BotRegistry.Bot bot = BotRegistry.get(botId);
        if (bot != null) {
            for (BotRegistry.Binding row : bot.bindings) {
                if (bindingId.equals(row.id) && !row.accountId.isEmpty()) {
                    st.put("refreshSummary", com.whaleonebot.BiliRefreshStore.shortStatus(ctx, botId, bindingId, row.accountId));
                    break;
                }
            }
        }
        return st.toString();
    }

    private String handleBiliEnroll(JSONObject p) throws Exception {
        String botId = p.optString("botId");
        String slot = p.optString("slot");
        boolean fresh = p.optBoolean("fresh", false);
        Runnable cancel = ContainerService.enrollBiliAccount(ctx, botId, slot, fresh);
        if (cancel == null) return new JSONObject().put("ok", false).toString();
        biliEnrollCancels.put(botId + ":" + slot, cancel);
        return new JSONObject().put("ok", true).toString();
    }

    private String handleBiliEnrollCancel(JSONObject p) throws Exception {
        Runnable r = biliEnrollCancels.remove(p.optString("botId") + ":" + p.optString("slot"));
        if (r != null) r.run();
        return "{\"ok\":true}";
    }

    private String handleBiliActionLog(JSONObject p) throws Exception {
        String botId = p.optString("botId");
        int page = p.optInt("page", 0);
        int size = p.optInt("size", BiliActionLog.DEFAULT_PAGE_SIZE);
        List<JSONObject> rows = BiliActionLog.page(ctx, botId, page, size);
        JSONArray arr = new JSONArray();
        for (JSONObject r : rows) arr.put(r);
        return new JSONObject().put("rows", arr).put("total", BiliActionLog.count(ctx, botId)).toString();
    }

    private String handleConfigLoad(JSONObject p) throws Exception {
        String botId = p.optString("botId", "");
        File f = resolveConfigFile(botId);
        String text = readUtf8File(f);
        return new JSONObject().put("json", text == null ? "{}" : text).toString();
    }

    private String handleConfigSave(JSONObject p) throws Exception {
        String botId = p.optString("botId", "");
        String json = p.optString("json", "");
        if (json.isEmpty()) return "{\"ok\":false}";
        File f = resolveConfigFile(botId);
        boolean ok = writeUtf8Atomic(f, json);
        boolean reloaded = false;
        if (ok && ContainerService.botRunning(ctx)) {
            int port = ModelsScreen.U.consolePortOf(json);
            if (port <= 0) port = 41907;
            DashApi.Resp r = DashApi.postLocal(port, "/api/config/reload", "{}", 15000);
            reloaded = r.ok();
        }
        return new JSONObject().put("ok", ok).put("reloaded", reloaded).toString();
    }

    private File resolveConfigFile(String botId) {
        File files = ctx.getFilesDir();
        BotRegistry.Bot primary = BotRegistry.primary();
        String use = (botId == null || botId.isEmpty()) ? (primary == null ? "whale-1" : primary.id) : botId;
        // 与 MainActivity.isLiveBot 对齐：主机器人（无论 whale-1 还是新建 bot-<uuid>）的活配置统一在 rootfs/agent/data/config.json
        if (primary == null || primary.id == null || primary.id.isEmpty() || use.equals(primary.id) || "whale-1".equals(use)) {
            return new File(files, "rootfs/agent/data/config.json");
        }
        File managed = ContainerService.managedConfigFile(files, use);
        if (managed != null) return managed;
        return new File(files, "rootfs/agent/data/bots/" + use.replaceAll("[^A-Za-z0-9_-]", "_") + "/config.json");
    }

    private String resolveBackupCoreId(String coreId, String botId) {
        if (coreId != null && !coreId.trim().isEmpty()) return coreId.trim();
        BotRegistry.Bot target = (botId != null && !botId.trim().isEmpty()) ? BotRegistry.get(botId.trim()) : null;
        if (target == null) {
            List<BotRegistry.Bot> all = BotRegistry.list();
            if (all != null && !all.isEmpty()) target = all.get(0);
        }
        if (target != null && target.coreInstanceId != null && !target.coreInstanceId.isEmpty()) {
            return target.coreInstanceId;
        }
        return "legacy-whale-1";
    }

    private String handleBotsUpdate(JSONObject p) throws Exception {
        String botId = p.optString("botId", "").trim();
        BotRegistry.Bot cur = botId.isEmpty() ? null : BotRegistry.get(botId);
        if (cur == null) {
            List<BotRegistry.Bot> all = BotRegistry.list();
            if (botId.isEmpty() && all != null && !all.isEmpty()) cur = all.get(0);
        }
        if (cur == null) {
            return new JSONObject().put("ok", false).put("error", "Bot not found: " + botId).toString();
        }
        String nextName = p.has("name") ? p.optString("name", cur.name).trim() : cur.name;
        if (!nextName.isEmpty() && !nextName.equals(cur.name)) {
            String err = BotRegistry.rename(cur.id, nextName);
            if (err != null) return new JSONObject().put("ok", false).put("error", err).toString();
        }
        if (p.has("platforms") && p.optJSONArray("platforms") != null) {
            JSONArray arr = p.optJSONArray("platforms");
            java.util.List<String> plats = new java.util.ArrayList<String>();
            for (int i = 0; i < arr.length(); i++) {
                String pl = arr.optString(i, "").trim();
                if ("bili".equals(pl)) pl = BotRegistry.P_BILIBILI;
                if (!pl.isEmpty() && !plats.contains(pl)) plats.add(pl);
            }
            if (!plats.isEmpty()) {
                BotRegistry.Bot copy = BotRegistry.get(cur.id);
                if (copy != null) {
                    copy.platforms = plats;
                    if (p.has("persona")) copy.persona = p.optString("persona", copy.persona);
                    BotRegistry.update(copy);
                }
            }
        }
        BotRegistry.Bot updated = BotRegistry.get(cur.id);
        JSONObject botOut = new JSONObject()
                .put("id", updated != null ? updated.id : cur.id)
                .put("name", updated != null ? updated.name : cur.name)
                .put("coreInstanceId", updated != null ? updated.coreInstanceId : cur.coreInstanceId);
        JSONArray platsOut = new JSONArray();
        if (updated != null && updated.platforms != null) {
            for (String pl : updated.platforms) platsOut.put(pl);
        }
        botOut.put("platforms", platsOut);
        return new JSONObject().put("ok", true).put("bot", botOut).toString();
    }

    /** Host lookup must not use the UI's active bot or its projection of another peer. */
    private int resolveBotConsolePort(JSONObject p, String path) throws Exception {
        if (p.has("botId") && (!(p.opt("botId") instanceof String) || p.optString("botId").isEmpty()))
            throw new IllegalArgumentException();
        String id = DashApi.remoteTarget(path, p.optString("botId", ""));
        File files = ctx.getFilesDir();
        List<BotRegistry.Bot> bots = new java.util.ArrayList<>();
        // BotStore validates unique IDs and one owner per core, including pre-v3 legacy migration.
        File registry = new File(files, BotStore.FILE_NAME);
        if (!registry.exists() && id.isEmpty() && !p.has("coreId") && !p.has("coreInstanceId"))
            return DashApi.botPort(files, null, true); // pre-registry single-bot client
        if (!registry.isFile()) return 0;
        BotStore.load(registry, bots, new java.util.LinkedHashMap<>());
        BotRegistry.Bot primary = null, selected = null;
        for (BotRegistry.Bot bot : bots) {
            if (bot.enabled && (primary == null || bot.createdAt < primary.createdAt)) primary = bot;
            if (id.equals(bot.id)) selected = bot;
        }
        if (id.isEmpty()) selected = primary;
        if (selected == null || !selected.enabled || !BotRegistry.KIND_BUILTIN.equals(selected.runtimeKind)) return 0;
        if ((p.has("coreId") && !selected.coreInstanceId.equals(p.opt("coreId")))
                || (p.has("coreInstanceId") && !selected.coreInstanceId.equals(p.opt("coreInstanceId"))))
            throw new IllegalArgumentException();
        int port = DashApi.botPort(files, selected, selected == primary);
        if (port <= 0) return 0;
        for (BotRegistry.Bot other : bots) {
            if (other != selected && port == DashApi.botPort(files, other, other == primary)) return 0;
        }
        return port;
    }

    private String handleConsoleHttp(JSONObject p) throws Exception {
        return forwardConsole(p, "console_http");
    }

    private String handleDashGet(JSONObject p) throws Exception {
        return forwardConsole(p, "dash.get");
    }

    private String handleDashPost(JSONObject p) throws Exception {
        return forwardConsole(p, "dash.post");
    }

    private static String consoleReply(String rpc, int code, String body) throws Exception {
        JSONObject reply = new JSONObject().put("body", body);
        if ("dash.get".equals(rpc)) reply.put("ok", code >= 200 && code < 300);
        return reply.put("dash.post".equals(rpc) ? "code" : "status", code).toString();
    }

    private String forwardConsole(JSONObject p, String rpc) throws Exception {
        boolean post = "dash.post".equals(rpc);
        boolean dash = !"console_http".equals(rpc);
        String method = p.optString("method", post ? "POST" : "GET").toUpperCase(java.util.Locale.ROOT);
        boolean write = "POST".equals(method) || "PUT".equals(method) || "DELETE".equals(method) || "PATCH".equals(method);
        if (!"GET".equals(method) && !(write && !"dash.get".equals(rpc)) && !("HEAD".equals(method) && !dash))
            return consoleReply(rpc, 405, "{\"error\":\"Unsupported method\"}");
        String reqPath = p.optString("path", post ? "/" : "/api/status");
        int port;
        try {
            port = resolveBotConsolePort(p, reqPath);
        } catch (SecurityException denied) {
            return consoleReply(rpc, 403, "{\"error\":\"Local only\"}");
        } catch (Exception invalid) {
            return consoleReply(rpc, 400, "{\"error\":\"Invalid console target\"}");
        }
        if (port <= 0) return consoleReply(rpc, 404, "{\"error\":\"No matching bot console\"}");
        if (!reqPath.startsWith("/")) reqPath = "/" + reqPath;
        String body = p.isNull("body") ? (post && "POST".equals(method) ? "{}" : null) : p.optString("body", null);
        int timeout = dash ? Math.max(2000, Math.min(post ? 30000 : 95000, p.optInt("timeoutMs", post ? 10000 : 8000)))
                : (reqPath.startsWith("/api/openai/") ? 180000 : 15000);
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL("http://127.0.0.1:" + port + reqPath).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestMethod(method);
            conn.setConnectTimeout(dash ? timeout : 4000);
            conn.setReadTimeout(timeout);
            conn.setRequestProperty("Host", "127.0.0.1:" + port);
            conn.setRequestProperty("Accept", "application/json");
            if (body != null && write) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            }
            int code = conn.getResponseCode();
            InputStream in = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            if (in != null) {
                try {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0 && bos.size() < (dash ? 8 : 2) * 1024 * 1024) bos.write(buf, 0, n);
                } finally {
                    try { in.close(); } catch (Throwable ignored) {}
                }
            }
            return consoleReply(rpc, code, new String(bos.toByteArray(), StandardCharsets.UTF_8));
        } catch (Throwable ex) {
            return consoleReply(rpc, post ? -1 : 503, "{\"error\":\"Agent unreachable\"}");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String handleKbLoad() throws Exception {
        File files = ctx.getFilesDir();
        File libs = new File(files, "rootfs/agent/data/knowledge-lib/libraries.json");
        File stats = new File(files, "rootfs/agent/data/knowledge-lib/stats.json");
        File env = new File(files, "rootfs/agent/home/.hindsight/profiles/ecnu.env");
        return new JSONObject()
                .put("libs", nz(readUtf8File(libs)))
                .put("stats", nz(readUtf8File(stats)))
                .put("env", nz(readUtf8File(env)))
                .toString();
    }

    private String handleKbSaveLibs(JSONObject p) throws Exception {
        File libs = new File(ctx.getFilesDir(), "rootfs/agent/data/knowledge-lib/libraries.json");
        return new JSONObject().put("ok", writeUtf8Atomic(libs, p.optString("json", "{}"))).toString();
    }

    private String handleKbSaveEnv(JSONObject p) throws Exception {
        File env = new File(ctx.getFilesDir(), "rootfs/agent/home/.hindsight/profiles/ecnu.env");
        return new JSONObject().put("ok", writeUtf8Atomic(env, p.optString("text", ""))).toString();
    }

    private String handleEnvStatus() throws Exception {
        File files = ctx.getFilesDir();
        boolean envReady = QqClientInstaller.usable(new File(files, "rootfs"));
        String qv = QqClientInstaller.clientVersion(files);
        int packs = SetupState.environmentPackCount(files);
        return new JSONObject()
                .put("envReady", envReady)
                .put("qqReady", qv != null)
                .put("qqVersion", qv == null ? "" : qv)
                .put("packs", packs)
                .put("containerRunning", ContainerService.isRunning())
                .toString();
    }

    private String handleScanQqDebs() throws Exception {
        JSONArray arr = new JSONArray();
        File dl = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (dl != null && dl.isDirectory()) {
            File[] fs = dl.listFiles();
            if (fs != null) {
                for (File f : fs) {
                    if (f.isFile() && f.getName().toLowerCase().endsWith(".deb")
                            && f.getName().toLowerCase().contains("qq")) {
                        arr.put(new JSONObject()
                                .put("name", f.getName())
                                .put("path", f.getAbsolutePath())
                                .put("size", f.length()));
                    }
                }
            }
        }
        return new JSONObject().put("files", arr).toString();
    }

    private String handleInstallQqDeb(JSONObject p) throws Exception {
        File deb = new File(p.optString("path", ""));
        if (!deb.isFile()) throw new IOException("远端找不到指定的 .deb 文件");
        QqClientInstaller.ensureBusybox(ctx);
        QqClientInstaller.Result r = QqClientInstaller.install(ctx.getFilesDir(), deb, null);
        return new JSONObject().put("ok", r.ok).put("version", nz(r.version)).put("detail", nz(r.detail)).toString();
    }

    private String handleDownloadQqOfficial() throws Exception {
        File dir = new File(ctx.getFilesDir(), "qq-packages");
        dir.mkdirs();
        QqDebFetch.Result r = QqDebFetch.download(dir, null);
        if (r == null || r.file == null) {
            return new JSONObject().put("ok", false).put("detail", r == null ? "下载失败" : nz(r.error)).toString();
        }
        QqClientInstaller.ensureBusybox(ctx);
        QqClientInstaller.Result ir = QqClientInstaller.install(ctx.getFilesDir(), r.file, null);
        return new JSONObject().put("ok", ir.ok).put("version", nz(ir.version)).put("detail", nz(ir.detail)).toString();
    }

    private String handleCoresDownload(JSONObject p) throws Exception {
        int count = Math.max(1, Math.min(8, p.optInt("count", 1)));
        String version = p.optString("version", "");
        CoreInstaller ci = CoreInstaller.open(ctx);
        String ver = (version == null || version.isEmpty()) ? ci.current() : version;
        CoreManagerScreen.createCores(ci, ver, count);
        return "{\"ok\":true}";
    }

    private String handleCoresDownloadStatus() throws Exception {
        CoreManagerScreen.Download ds = CoreManagerScreen.currentDownload();
        JSONObject o = new JSONObject();
        if (ds == null) {
            o.put("active", false);
        } else {
            o.put("active", ds.running);
            o.put("done", !ds.running);
            o.put("stage", nz(ds.label));
            o.put("read", ds.bytes);
            o.put("total", ds.total);
        }
        return o.toString();
    }

    private String handleCoresPluginStage(JSONObject p) throws Exception {
        String coreId = p.optString("coreId", "");
        String platform = p.optString("platform", "");
        String pluginRelease = p.optString("version", "");
        CoreInstaller.open(ctx).stagePlugin(coreId, platform, pluginRelease, null);
        return "{\"ok\":true}";
    }

    private String handleCoresStorage(JSONObject p) throws Exception {
        String coreId = p.optString("coreId", "");
        File dir = new File(ctx.getFilesDir(), "core-instances/" + coreId);
        return new JSONObject().put("bytes", dirSize(dir)).toString();
    }

    private String handleVersionStatus() throws Exception {
        JSONObject o = new JSONObject();
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            String ver = nz(pi.versionName);
            o.put("versionName", ver);
            o.put("appVersionName", ver);
            o.put("currentVersion", ver);
            o.put("versionCode", pi.versionCode);
        } catch (Throwable ignored) {
        }
        try {
            byte[] idxBytes = CoreInstaller.indexBytes(ctx, false);
            if (idxBytes != null && idxBytes.length > 0) {
                com.whaleonebot.install.ComponentIndex ci = com.whaleonebot.install.ComponentIndex.of(idxBytes);
                for (com.whaleonebot.install.ComponentIndex.Entry e : ci.all()) {
                    if ("core".equals(e.id) && e.version != null && !e.version.isEmpty()) {
                        o.put("latestCoreVersion", e.version);
                        break;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        o.put("autoCore", CoreInstaller.auto(ctx.getFilesDir()));
        return o.toString();
    }

    /** Q18：远端后台下载 APK 并在远端拉起系统安装确认界面/通知（受 Android 非 Root 系统限制）。 */
    private String handleVersionDownloadAppApk(JSONObject p) throws Exception {
        String urlStr = p.optString("url", "");
        String name = p.optString("name", "whale-update.apk");
        if (!urlStr.startsWith("https://")) throw new IOException("仅允许 HTTPS 下载地址");
        File dlDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (dlDir == null || (!dlDir.isDirectory() && !dlDir.mkdirs())) {
            dlDir = new File(ctx.getFilesDir(), "tmp/updates");
            dlDir.mkdirs();
        }
        File outFile = new File(dlDir, name.replaceAll("[^A-Za-z0-9._-]", "_"));
        HttpURLConnection c = (HttpURLConnection) new URL(urlStr).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(60000);
        c.setInstanceFollowRedirects(true);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("下载失败 HTTP " + code);
            try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(outFile)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            }
        } finally {
            c.disconnect();
        }
        raiseHostApkInstallPrompt(outFile);
        return new JSONObject()
                .put("ok", true)
                .put("path", outFile.getAbsolutePath())
                .put("status", "downloaded_pending_host_confirm")
                .put("msg", "APK 已下载到远端 " + outFile.getName() + "，请在远端设备屏幕上点击确认安装")
                .toString();
    }

    private void raiseHostApkInstallPrompt(File apk) {
        try {
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(Uri.fromFile(apk), "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                if (Build.VERSION.SDK_INT >= 26) {
                    nm.createNotificationChannel(new NotificationChannel(CHANNEL_UPDATE, "远程应用更新", NotificationManager.IMPORTANCE_HIGH));
                }
                PendingIntent pi = PendingIntent.getActivity(ctx, 0x77, install,
                        Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE : PendingIntent.FLAG_UPDATE_CURRENT);
                Notification.Builder b = Build.VERSION.SDK_INT >= 26
                        ? new Notification.Builder(ctx, CHANNEL_UPDATE) : new Notification.Builder(ctx);
                nm.notify(77, b.setContentTitle("WhaleOneBot 更新已就绪")
                        .setContentText("点击安装 " + apk.getName())
                        .setSmallIcon(android.R.drawable.stat_sys_download_done)
                        .setContentIntent(pi).setAutoCancel(true).build());
            }
            try {
                ctx.startActivity(install);
            } catch (Throwable ignored) {
            }
        } catch (Throwable ignored) {
        }
    }

    // ------------------------------------------------------------------ 小工具

    private static String readIdentityUin(File qqDir) {
        String s = readUtf8File(new File(qqDir, "identity.json"));
        if (s == null) return null;
        int i = s.indexOf("\"uin\":\"");
        if (i < 0) return null;
        int j = s.indexOf('"', i + 7);
        return j > i ? s.substring(i + 7, j) : null;
    }

    private static byte[] readBytes(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] b = new byte[8192];
            int n;
            while ((n = in.read(b)) > 0) bos.write(b, 0, n);
            return bos.toByteArray();
        }
    }

    private static String readUtf8File(File f) {
        if (f == null || !f.isFile()) return null;
        try {
            return new String(readBytes(f), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return null;
        }
    }

    private static boolean writeUtf8Atomic(File f, String text) {
        try {
            File dir = f.getParentFile();
            if (dir != null && !dir.isDirectory()) dir.mkdirs();
            File tmp = new File(dir, f.getName() + ".next");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
                out.getFD().sync();
            }
            if (tmp.renameTo(f)) return true;
            try (FileOutputStream out = new FileOutputStream(f)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            tmp.delete();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    private static String tailFile(File f, int maxLines) {
        if (f == null || !f.isFile()) return "";
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            long len = raf.length();
            int take = (int) Math.min(len, 16 * 1024);
            raf.seek(len - take);
            byte[] buf = new byte[take];
            raf.readFully(buf);
            String[] lines = new String(buf, StandardCharsets.UTF_8).split("\n");
            int from = Math.max(0, lines.length - maxLines);
            StringBuilder sb = new StringBuilder();
            for (int i = from; i < lines.length; i++) sb.append(lines[i]).append('\n');
            return sb.toString();
        } catch (Throwable t) {
            return "";
        }
    }

    private static long dirSize(File f) {
        if (f == null || !f.exists()) return 0L;
        if (f.isFile()) return f.length();
        long sum = 0L;
        File[] list = f.listFiles();
        if (list != null) {
            for (File ch : list) sum += dirSize(ch);
        }
        return sum;
    }

    private String handleExtensionLibraryGet() throws Exception {
        JSONArray catalog = new JSONArray();
        JSONArray items = new JSONArray();
        String[] kinds = new String[]{"plugins", "mcp", "skills"};
        for (String kind : kinds) {
            try {
                JSONObject cat = ExtensionLibrary.catalog(ctx, kind);
                JSONArray rows = cat.optJSONArray("mcp".equals(kind) ? "servers" : kind);
                if (rows != null) {
                    for (int i = 0; i < rows.length(); i++) {
                        JSONObject r = rows.optJSONObject(i);
                        if (r == null) continue;
                        JSONObject entry = new JSONObject();
                        entry.put("kind", kind);
                        entry.put("id", r.optString("id", ""));
                        entry.put("title", r.optString("title", r.optString("name", r.optString("id", ""))));
                        entry.put("description", r.optString("description", ""));
                        if (r.has("version")) entry.put("version", r.optString("version", ""));
                        if (r.has("sha256")) entry.put("sha256", r.optString("sha256", ""));
                        JSONObject cfg = r.optJSONObject("config");
                        if (cfg != null) {
                            entry.put("transport", cfg.optString("transport", ""));
                            entry.put("url", cfg.optString("url", ""));
                            entry.put("timeoutMs", cfg.optInt("timeoutMs", 20000));
                            entry.put("maxCallsPerMinute", cfg.optInt("maxCallsPerMinute", 30));
                        }
                        catalog.put(entry);
                    }
                }
            } catch (Throwable ignored) {}
            try {
                List<JSONObject> saved = ExtensionLibrary.list(ctx, kind);
                for (JSONObject row : saved) {
                    JSONObject it = new JSONObject();
                    it.put("kind", kind);
                    it.put("id", row.optString("id", ""));
                    it.put("title", row.optString("name", row.optString("id", "")));
                    it.put("description", row.optString("description", ""));
                    it.put("digest", row.optString("digest", ""));
                    JSONObject payload = row.optJSONObject("payload");
                    if (payload != null) {
                        if (payload.has("version")) it.put("version", payload.optString("version", ""));
                        if (payload.has("sha256")) it.put("sha256", payload.optString("sha256", ""));
                        if (payload.has("timeoutMs")) it.put("timeoutMs", payload.optInt("timeoutMs", 20000));
                        if (payload.has("maxCallsPerMinute")) it.put("maxCallsPerMinute", payload.optInt("maxCallsPerMinute", 30));
                    }
                    items.put(it);
                }
            } catch (Throwable ignored) {}
        }
        String revision = Integer.toHexString((catalog.toString() + items.toString()).hashCode());
        return new JSONObject()
                .put("ok", true)
                .put("peerId", "android")
                .put("revision", revision)
                .put("catalog", catalog)
                .put("items", items)
                .toString();
    }

    private String handleExtensionLibraryChange(JSONObject p) throws Exception {
        String op = p.optString("op", "").trim();
        String kind = p.optString("kind", "").trim();
        String id = p.optString("id", "").trim();
        String expectedDigest = p.optString("expectedDigest", "");
        if ("remove".equals(op)) {
            ExtensionLibrary.remove(ctx, kind, id, expectedDigest);
            return handleExtensionLibraryGet();
        }
        if ("add".equals(op) || "configure".equals(op)) {
            JSONObject payload = new JSONObject();
            if ("mcp".equals(kind)) {
                payload.put("transport", p.optString("transport", "http"));
                payload.put("url", p.optString("url", ""));
                payload.put("timeoutMs", p.optInt("timeoutMs", 20000));
                payload.put("maxCallsPerMinute", p.optInt("maxCallsPerMinute", 30));
            } else {
                payload.put("version", p.optString("version", ""));
                payload.put("sha256", p.optString("sha256", ""));
            }
            ExtensionLibrary.put(ctx, kind, id, p.optString("title", id), p.optString("description", ""), payload, expectedDigest);
            return handleExtensionLibraryGet();
        }
        return new JSONObject().put("ok", false).put("error", "不支持的远端扩展库操作: " + op).toString();
    }

    private static String nz(String s) {
        return s == null ? "" : s;
    }
}
