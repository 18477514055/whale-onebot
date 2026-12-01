import com.whaleonebot.ui.NetworkRiskLogic;
import com.whaleonebot.ui.QqAuthState;

import java.util.Arrays;
import java.util.Collections;

/**
 * 纯 Java 回归测试：验证网络出口代理劫持区分（Tailscale 组网 vs 全局 TUN/Fake-IP）及 QQ 多步验证状态。
 */
public final class LoginHealthAndRiskTest {

    private static int passed = 0;

    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError("FAIL: " + msg);
        passed++;
    }

    public static void main(String[] args) {
        testTailscaleVsGlobalProxy();
        testOfflineAndDirect();
        testQqNewDeviceVerifyState();
        System.out.println("LoginHealthAndRiskTest OK (" + passed + " checks passed)");
    }

    private static void testTailscaleVsGlobalProxy() {
        check(NetworkRiskLogic.isTailscaleCgnatIp("100.122.52.103"), "100.122.52.103 is Tailscale CGNAT");
        check(!NetworkRiskLogic.isTailscaleCgnatIp("192.168.1.15"), "LAN IP is not Tailscale");
        check(NetworkRiskLogic.isFakeIpAddress("198.18.0.2"), "198.18.0.2 is fake-IP");
        check(!NetworkRiskLogic.isFakeIpAddress("223.5.5.5"), "Alidns is not fake-IP");

        // 纯 Tailscale：无默认路由且无 fake-IP DNS -> 安全
        NetworkRiskLogic.Report ts = NetworkRiskLogic.classify(
                true, true, false,
                "tun0",
                Arrays.asList("100.122.52.103", "fd7a:115c:a1e0::123"),
                Collections.singletonList("223.5.5.5"),
                false, true
        );
        check(ts.level == NetworkRiskLogic.RISK_TAILSCALE_ONLY, "Tailscale-only is safe");
        check(!ts.proxyHijack && ts.tailscaleOnly && !ts.isWarn(), "Tailscale does not trigger hijack warn");

        // sing-box/Clash TUN：接管默认路由或 DNS 为 198.18.x.x -> 强告警
        NetworkRiskLogic.Report sb = NetworkRiskLogic.classify(
                true, true, false,
                "singbox_tun",
                Arrays.asList("172.19.0.1"),
                Collections.singletonList("198.18.0.2"),
                true, false
        );
        check(sb.level == NetworkRiskLogic.RISK_PROXY_HIJACK, "sing-box TUN triggers proxy hijack");
        check(sb.proxyHijack && sb.hasFakeIpDns && sb.isWarn(), "proxy hijack warns user");

        String snippet = NetworkRiskLogic.bypassRuleSnippet("com.whaleonebot");
        check(snippet.contains("com.whaleonebot") && snippet.contains("qq.com"), "bypass snippet contains package and qq.com");
    }

    private static void testOfflineAndDirect() {
        NetworkRiskLogic.Report off = NetworkRiskLogic.classify(
                false, false, false, "", null, null, false, false);
        check(off.level == NetworkRiskLogic.RISK_OFFLINE && off.isWarn(), "offline report warns");

        NetworkRiskLogic.Report ok = NetworkRiskLogic.classify(
                true, true, false, "", null, Collections.singletonList("223.5.5.5"), false, true);
        check(ok.level == NetworkRiskLogic.RISK_SAFE_DIRECT && !ok.isWarn(), "direct Wi-Fi is safe");
    }

    private static void testQqNewDeviceVerifyState() {
        QqAuthState st = QqAuthState.parseBotJson(
                "{\"phase\":\"verify-required\",\"offlineReason\":\"new_device_verify_required\","
                        + "\"verifyUrl\":\"https://ti.qq.com/safe/verify?sid=123\",\"needsManualLogin\":true}");
        check(st.hasVerifyChallenge(), "ti.qq.com verifyUrl accepted");
        check(st.isOfflineAlert(), "verify-required raises alert");
    }
}
