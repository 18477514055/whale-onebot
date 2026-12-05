import com.whaleonebot.ui.QqAuthState;

/**
 * 纯 Java 回归测试：验证 QQ 上下线统一状态真源、离线原因告警判定、腾讯官方 URL 安全白名单与手机 QQ 拉起协议构造。
 */
public final class QqAuthStateTest {

    private static int passed = 0;

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
        passed++;
    }

    public static void main(String[] args) {
        testOnlineState();
        testOfflineAlertStates();
        testTerminalEvidenceAndStaleness();
        testVerifyAndDeepLinkSafety();
        System.out.println("QqAuthStateTest OK (" + passed + " checks passed)");
    }

    private static void testOnlineState() {
        String json = "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"canQuickLogin\":true,"
                + "\"needsManualLogin\":false,\"clientVer\":\"3.2.35-54395\",\"hostname\":\"deb-arm64-11223344\","
                + "\"kernelRelease\":\"6.1.0-28-arm64\"}";
        QqAuthState st = QqAuthState.parseBotJson(json);
        check(st.isOnline(), "agent-running with uin is online");
        check(!st.isOfflineAlert(), "online is not offline alert");
        check(st.healthLevel(true) == QqAuthState.LEVEL_ONLINE, "health level online");
        check(st.shortBadge(true).contains("100000001"), "short badge shows uin");
        check("6.1.0-28-arm64".equals(st.kernelRelease), "kernel release parsed");

        // 2026-12-02 回归：扫码后处于 waiting-session-ready / authenticated（sessionId=null）绝不得提前亮绿灯报在线
        for (String initPhase : new String[]{"authenticated", "initializing-session", "starting-session", "waiting-session-ready", "session-ready"}) {
            QqAuthState initSt = QqAuthState.parseBotJson(
                    "{\"phase\":\"" + initPhase + "\",\"uin\":\"100000001\",\"msfStatus\":\"1\"}");
            check(!initSt.isOnline(), initPhase + " must NOT report online before onebot-ready");
            check(initSt.isSessionInitializing(), initPhase + " recognized as session initializing");
            check(initSt.healthLevel(true) == QqAuthState.LEVEL_CONNECTING, initPhase + " health level is connecting");
            check(initSt.shortBadge(true).contains("初始化"), initPhase + " badge explains initializing");
        }
    }

    private static void testOfflineAlertStates() {
        QqAuthState expired = QqAuthState.parseBotJson(
                "{\"phase\":\"token-expired\",\"uin\":\"\",\"needsManualLogin\":true,"
                        + "\"offlineReason\":\"token_expired_140022015\",\"offlineMessage\":\"快登令牌已过期\"}");
        check(!expired.isOnline(), "token-expired is offline");
        check(expired.isOfflineAlert(), "token-expired triggers offline alert");
        check(expired.healthLevel(true) == QqAuthState.LEVEL_OFFLINE_ACTION, "level offline action");
        check(expired.shortBadge(true).contains("票据过期"), "badge labels token expired");

        QqAuthState kicked = QqAuthState.parseBotJson(
                "{\"phase\":\"kicked-offline\",\"uin\":\"\",\"offlineReason\":\"kicked_1006501\"}");
        check(kicked.isOfflineAlert(), "kicked-offline triggers alert");
        check(kicked.shortBadge(true).contains("被踢"), "badge labels kicked");

        QqAuthState degraded = QqAuthState.parseBotJson(
                "{\"phase\":\"degraded\",\"uin\":\"100000001\",\"needsManualLogin\":false}");
        check(!degraded.isOnline(), "degraded is not full online");
        check(degraded.healthLevel(true) == QqAuthState.LEVEL_DEGRADED, "level degraded");

        // MSF 长连接断开（status=2）即使 phase 尚未切换也绝不报假绿在线
        QqAuthState msfDown = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"2\",\"canQuickLogin\":true}");
        check(msfDown.isMsfDisconnected(), "msfStatus=2 detected as disconnected");
        check(!msfDown.isOnline(), "msfStatus=2 must not report online");
        check(msfDown.healthLevel(true) == QqAuthState.LEVEL_DEGRADED, "msfStatus=2 reports degraded health");
        check(msfDown.shortBadge(true).contains("长连接断开"), "msfStatus=2 badge surfaces disconnect");

        QqAuthState loginDisc = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"login-disconnected\"}");
        check(loginDisc.isMsfDisconnected() && !loginDisc.isOnline(), "login-disconnected must not report online");

        // msfStatus 仍假报 "1"，但连环 -10003 票据失效风暴激活（且未恢复）时，严禁显示在线
        QqAuthState storm = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"1\","
                        + "\"lastMsfError\":\"-10003\",\"health\":{\"sso\":{\"ticketErrorCount\":5,\"ticketStormSince\":1700000000000}}}");
        check(storm.isSsoTicketInvalid(), "continuous -10003 storm marks ticket invalid");
        check(!storm.isOnline(), "sso ticket storm must not report green online");
        check(storm.healthLevel(true) == QqAuthState.LEVEL_DEGRADED, "sso storm level degraded");
        check(storm.shortBadge(true).contains("票据异常") && storm.shortBadge(true).contains("-10003"),
                "sso storm badge surfaces -10003");
        check(storm.detailMessage(true).contains("静默掉线"), "sso storm detail explains silent offline");

        // 单次 -10004 且无连续风暴（ticketErrorCount=1）不得误报掉线
        QqAuthState single10004 = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"1\","
                        + "\"lastMsfError\":\"-10004\",\"health\":{\"sso\":{\"ticketErrorCount\":1,\"ticketStormSince\":1700000000000}}}");
        check(!single10004.isSsoTicketInvalid() && single10004.isOnline(), "single -10004 must not false-alarm offline");

        // bot-start-failed 等致命崩溃态必须明确标红告警并展示真实 error，严禁显示「启动中…」
        QqAuthState fatal = QqAuthState.parseBotJson(
                "{\"phase\":\"bot-start-failed\",\"uin\":\"\",\"error\":\"IDENTITY_REJECTED\",\"offlineReason\":\"bot-start-failed\"}");
        check(fatal.isFatalError(), "bot-start-failed recognized as fatal error");
        check(!fatal.isOnline(), "fatal error is not online");
        check(fatal.healthLevel(true) == QqAuthState.LEVEL_OFFLINE_ACTION, "fatal error raises action level");
        check(fatal.shortBadge(true).contains("启动异常"), "fatal badge says 启动异常");
        check(fatal.detailMessage(true).contains("IDENTITY_REJECTED"), "fatal detail surfaces real error");

        // 2026-12-02 新增：唤醒后哑火 / MSF=0>=60s / 连出1504>=2 与账密实时回执字段解析
        QqAuthState postWakeDead = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"1\","
                        + "\"health\":{\"anomaly\":{\"postWakeSilentSuspected\":true,\"msfZeroHeldMs\":0,\"outboundFailCount\":0}}}");
        check(postWakeDead.isAnomalyDegraded(), "postWakeSilentSuspected triggers anomaly degraded");
        check(!postWakeDead.isOnline(), "postWakeSilentSuspected must not report green online");
        check(postWakeDead.healthLevel(true) == QqAuthState.LEVEL_DEGRADED, "postWakeSilentSuspected raises degraded level");
        check(postWakeDead.silenceAlertBadge().contains("唤醒后零入站"), "silenceAlertBadge highlights wake silence");
        check(postWakeDead.shortBadge(true).contains("哑火"), "shortBadge mentions 疑似哑火");

        QqAuthState fail1504 = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"1\","
                        + "\"health\":{\"anomaly\":{\"outboundFailCount\":3,\"lastOutboundFailCode\":\"1504\"}}}");
        check(fail1504.isAnomalyDegraded() && !fail1504.isOnline(), "1504 streak turns off green online");
        check(fail1504.shortBadge(true).contains("1504"), "shortBadge shows outbound fail code 1504");

        QqAuthState msfZero = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"100000001\",\"msfStatus\":\"0\","
                        + "\"health\":{\"anomaly\":{\"msfZeroHeldMs\":75000}}}");
        check(msfZero.isAnomalyDegraded() && !msfZero.isOnline(), "sustained msf=0 >=60s marks degraded");
        check(msfZero.silenceAlertBadge().contains("MSF=0"), "silenceAlertBadge notes MSF=0 hold");

        QqAuthState pwd = QqAuthState.parseBotJson(
                "{\"phase\":\"verify-required\",\"pwdLoginStatus\":{\"requestId\":\"req-1\",\"status\":\"verify_required\",\"message\":\"需要安全滑块验证\",\"uin\":\"100000001\",\"at\":1700000123}}");
        check("req-1".equals(pwd.pwdLoginRequestId), "pwdLoginRequestId parsed");
        check("verify_required".equals(pwd.pwdLoginStatus), "pwdLoginStatus parsed");
        check("需要安全滑块验证".equals(pwd.pwdLoginMessage), "pwdLoginMessage parsed");
        check("100000001".equals(pwd.pwdLoginUin), "pwdLoginUin parsed");
    }

    private static void testTerminalEvidenceAndStaleness() {
        long staleAge = QqAuthState.STALE_AFTER_MS + 1;
        QqAuthState latestIncident = QqAuthState.parseBotJson(
                "{\"phase\":\"recovering\",\"needsManualLogin\":true,\"canQuickLogin\":true,"
                        + "\"msfStatus\":\"online\",\"offlineReason\":\"sso_ticket_revoked_-10003\"}", staleAge);
        check(latestIncident.hasConfirmedSessionEnd(), "legacy final ticket evidence remains valid after expiry");
        check(!latestIncident.isOnline(), "legacy MSF flag never overrides the terminal evidence");
        check(latestIncident.shortBadge(true).equals("QQ 会话失效 · 待人工登录"), "ticket failure is explicit");
        check(latestIncident.monitorDetail(true).contains("-10003"), "detail preserves observed error code");
        check(latestIncident.monitorDetail(true).contains("数据已过期"), "freshness stays visible separately");
        check(!latestIncident.monitorDetail(true).contains("平台的下线通知"), "ticket failure is not a kick notification");
        check(latestIncident.shortBadge(false).contains("会话失效"), "stopped host does not erase the final fault");

        QqAuthState lastOnline = QqAuthState.parseBotJson(
                "{\"phase\":\"agent-running\",\"uin\":\"12345678\",\"msfStatus\":\"online\"}", staleAge);
        check(!lastOnline.isOnline(), "stale online snapshot remains non-online");
        check(lastOnline.shortBadge(true).equals("当前状态未知"), "unconfirmed stale state is unknown");
        QqAuthState transition = QqAuthState.parseBotJson(
                "{\"phase\":\"recovering\",\"needsManualLogin\":true,\"offlineReason\":\"force_relogin_qr\"}", staleAge);
        check(!transition.hasConfirmedSessionEnd(), "manual transition is not a terminal QQ fault");
        check(transition.shortBadge(true).equals("当前状态未知"), "stale manual transition stays unknown");
        QqAuthState ended = QqAuthState.parseBotJson(
                "{\"phase\":\"token-expired\",\"needsManualLogin\":true,\"offlineReason\":\"sso_ticket_revoked_-10004\"}", staleAge);
        check(ended.shortBadge(true).contains("会话失效"), "new terminal phase retains qualified ticket evidence");
        QqAuthState platformNotice = QqAuthState.parseBotJson("{\"phase\":\"kicked-offline\"}", staleAge);
        check(platformNotice.hasConfirmedSessionEnd(), "platform kick remains a known historical terminal event");
        check(platformNotice.shortBadge(true).contains("平台通知"), "only kick phase labels platform notification");
    }

    private static void testVerifyAndDeepLinkSafety() {
        QqAuthState verify = QqAuthState.parseBotJson(
                "{\"phase\":\"verify-required\",\"verifyUrl\":\"https://ssl.captcha.qq.com/cap_union_new_show?sid=99\"}");
        check(verify.hasVerifyChallenge(), "valid https qq verifyUrl accepted");

        QqAuthState phish = QqAuthState.parseBotJson(
                "{\"phase\":\"verify-required\",\"verifyUrl\":\"https://evil.example.com/fake\"}");
        check(!phish.hasVerifyChallenge(), "non-tencent verifyUrl rejected");

        check(QqAuthState.isSafeHttpsTencentUrl("https://txz.qq.com/p?k=yyDjcWEF4pZA4fwPsiHsB8"), "txz.qq.com accepted");
        check(!QqAuthState.isSafeHttpsTencentUrl("http://txz.qq.com/p?k=abc"), "http rejected");
        check(!QqAuthState.isSafeHttpsTencentUrl("javascript:alert(1)"), "javascript scheme rejected");

        String deep = QqAuthState.buildMobileQqDeepLink("https://txz.qq.com/p?k=test123");
        check(deep.startsWith("mqqapi://forward/url?url_prefix="), "mobile qq deeplink generated");
        check(QqAuthState.buildMobileQqDeepLink("https://evil.com/x").isEmpty(), "deeplink refuses evil host");
    }
}
