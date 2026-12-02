package com.whaleonebot.ui;

/** Pure allowlist test, never opens a browser or contacts the provider. */
public final class BiliLoginLinkTest {
    static void check(boolean ok){if(!ok)throw new AssertionError();}
    public static void main(String[] args){
        String link="https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=abcdefghijklmnop";
        check(BiliWebLogin.accepts(link+"&from="));check(!BiliWebLogin.accepts(link+"&from=other"));
        check(!BiliWebLogin.accepts(link+"&from=&from=main-fe-header"));check(!BiliWebLogin.accepts(link.replace("passport.bilibili.com","bilibili.com.example.org")));
        check(!BiliWebLogin.accepts(link+"&redirect_uri=https://example.org"));String key="0123456789abcdef0123456789abcdef";
        String modern="https://account.bilibili.com/h5/account-h5/auth/scan-web?from=&callback=close&navhide=1&qrcode_key="+key;
        check(BiliWebLogin.accepts(modern));check(!BiliWebLogin.accepts(modern.replace("close","https://evil.example")));
        check(!BiliWebLogin.accepts(modern.replace("close","%63lose")));check(!BiliWebLogin.accepts(modern+"&from="));
        check(!BiliWebLogin.accepts(modern.replace("from=&","")));check(!BiliWebLogin.accepts(modern+"#frag"));
        check(!BiliWebLogin.accepts(modern+"a"));check(!BiliWebLogin.accepts(modern.replace("account.bilibili.com","passport.bilibili.com")));
        check(io.nayuki.qrcodegen.QrCode.encodeText(modern,io.nayuki.qrcodegen.QrCode.Ecc.MEDIUM).size>21);
        System.out.println("BiliLoginLinkTest: 14 checks passed");
    }
}
