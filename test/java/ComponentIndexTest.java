import com.whaleonebot.install.ComponentIndex;

/** [layer: shell-android] v2 部件索引的纯逻辑测试（不碰 Android、不联网）。 */
public final class ComponentIndexTest {

    private static int pass = 0;

    private static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError("FAIL: " + what);
        pass++;
    }

    private static final String V2 = "{"
            + "\"schemaVersion\":2,\"abi\":1,\"current\":\"1.1.8\","
            + "\"releases\":[{\"version\":\"1.1.8\",\"catalogUrl\":\"https://github.com/o/r/releases/download/v1.1.8/catalog.json\","
            + "\"catalogSha256\":\"" + "a".repeat(64) + "\",\"environment\":{\"version\":\"1.1.8\",\"file\":\"env-1.1.8.tar.gz\","
            + "\"sha256\":\"" + "b".repeat(64) + "\",\"bytes\":123,\"format\":\"ustar-gzip\","
            + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/env-1.1.8.tar.gz\"}}],"
            + "\"components\":{"
            + "\"environment\":[{\"version\":\"1.1.8\",\"file\":\"env-1.1.8.tar.gz\",\"sha256\":\"" + "b".repeat(64) + "\",\"bytes\":123,"
            + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/env-1.1.8.tar.gz\"}],"
            + "\"core\":[{\"version\":\"1.1.8\",\"file\":\"bot-core-1.1.8.zip\",\"sha256\":\"" + "c".repeat(64) + "\",\"bytes\":10,"
            + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/bot-core-1.1.8.zip\"}],"
            + "\"plugins\":{\"qq\":[{\"version\":\"1.1.8\",\"file\":\"bot-qq-1.1.8.zip\",\"sha256\":\"" + "d".repeat(64) + "\",\"bytes\":11,"
            + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/bot-qq-1.1.8.zip\"}],"
            + "\"bilibili\":[{\"version\":\"1.1.8\",\"file\":\"bad.zip\",\"sha256\":\"not-a-sha\",\"bytes\":1}]},"
            + "\"backends\":{\"qq\":[{\"version\":\"1.2.0-beta.1\",\"file\":\"platform-qq.zip\",\"sha256\":\"" + "e".repeat(64) + "\",\"bytes\":12}],"
            + "\"bilibili\":[]},"
            + "\"desktopProtocol\":[{\"version\":\"1.2.0-beta.1\",\"file\":\"desk.zip\",\"sha256\":\"" + "f".repeat(64) + "\",\"bytes\":13}]"
            + "}}";

    private static final String V1 = "{"
            + "\"schemaVersion\":1,\"abi\":1,\"current\":\"1.1.8\","
            + "\"releases\":[{\"version\":\"1.1.8\",\"catalogUrl\":\"https://github.com/o/r/releases/download/v1.1.8/catalog.json\","
            + "\"environment\":{\"version\":\"1.1.8\",\"file\":\"env-1.1.8.tar.gz\",\"sha256\":\"" + "b".repeat(64) + "\",\"bytes\":123,"
            + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/env-1.1.8.tar.gz\"}}]}";

    public static void main(String[] args) throws Exception {
        // ★ D297：默认按手机端解析 —— 服务端虽已切视图，这里再挡一道，
        //   即便读到全量索引，手机端也不显示 desktopProtocol。
        ComponentIndex v2 = ComponentIndex.of(V2);
        check(v2.schemaVersion() == 2, "v2 schemaVersion");
        check(v2.group(ComponentIndex.GROUP_ENVIRONMENT).size() == 1, "v2 environment 1 条");
        check(v2.group(ComponentIndex.GROUP_CORE).size() == 1, "v2 core 1 条");
        check(v2.group(ComponentIndex.GROUP_PLUGIN).size() == 1, "v2 plugin 1 条（sha256 非法那条被丢掉）");
        check(v2.group(ComponentIndex.GROUP_BACKEND).size() == 1, "v2 backend 1 条（bilibili 空数组不产出条目）");
        check(v2.group(ComponentIndex.GROUP_DESKTOP).size() == 0, "v2 手机端不显示 desktopProtocol");
        check(v2.all().size() == 4, "v2 手机端合计 4 条");

        // ★ D297：电脑端视图 —— 无 environment，有 desktopProtocol，共享部件仍在
        ComponentIndex v2d = ComponentIndex.of(V2, ComponentIndex.PLATFORM_DESKTOP);
        check(v2d.group(ComponentIndex.GROUP_ENVIRONMENT).size() == 0, "v2 电脑端不显示 environment");
        check(v2d.group(ComponentIndex.GROUP_CORE).size() == 1, "v2 电脑端有共享 core");
        check(v2d.group(ComponentIndex.GROUP_PLUGIN).size() == 1, "v2 电脑端有共享 plugin");
        check(v2d.group(ComponentIndex.GROUP_BACKEND).size() == 1, "v2 电脑端有共享 backend");
        check(v2d.group(ComponentIndex.GROUP_DESKTOP).size() == 1, "v2 电脑端显示 desktopProtocol 1 条");
        check(v2d.all().size() == 4, "v2 电脑端合计 4 条");

        ComponentIndex.Entry core = v2.pick(ComponentIndex.GROUP_CORE, "", null);
        check(core != null && "1.1.8".equals(core.version), "pick core 最新");
        check("内置核心".equals(core.title()), "core 标题");
        check(core.published(), "core 有下载地址");

        ComponentIndex.Entry qq = v2.pick(ComponentIndex.GROUP_PLUGIN, "qq", null);
        check(qq != null && "平台插件 · qq".equals(qq.title()), "plugin qq 可按 id 取到");

        ComponentIndex.Entry be = v2.pick(ComponentIndex.GROUP_BACKEND, "qq", "1.2.0-beta.1");
        check(be != null && !be.published(), "backend 无 url ⇒ published()=false");

        check(v2.pick(ComponentIndex.GROUP_CORE, "", "9.9.9") == null, "指定不存在的版本取不到");

        ComponentIndex v1 = ComponentIndex.of(V1);
        check(v1.schemaVersion() == 1, "v1 schemaVersion");
        check(v1.group(ComponentIndex.GROUP_ENVIRONMENT).size() == 1, "v1 退回 releases[].environment");
        check(v1.group(ComponentIndex.GROUP_CORE).isEmpty(), "v1 不编造 core");

        check(ComponentIndex.compare("1.2.0", "1.2.0-beta.1") > 0, "正式版 > 预发布");
        check(ComponentIndex.compare("1.2.0-beta.2", "1.2.0-beta.1") > 0, "beta.2 > beta.1");
        check(ComponentIndex.compare("1.2.0-beta.1", "1.1.8") > 0, "1.2.0-beta.1 > 1.1.8");
        check(ComponentIndex.compare("1.10.0", "1.9.9") > 0, "按数字比而不是按字符串比");
        check(ComponentIndex.compare("1.1.8", "1.1.8") == 0, "相等");

        java.util.List<String> avail = java.util.Arrays.asList("1.0.0", "1.1.8");
        java.util.List<String> coreOrder = java.util.Arrays.asList("1.1.8");
        check("1.1.8".equals(ComponentIndex.defaultRelease("1.1.8", avail, coreOrder)), "defaultRelease: declared hit");
        check("1.1.8".equals(ComponentIndex.defaultRelease("1.2.11", avail, coreOrder)), "defaultRelease: app version falls back to newest core");
        check("1.0.0".equals(ComponentIndex.defaultRelease("9.9.9", avail, java.util.Arrays.asList("7.7.7"))), "defaultRelease: unknown core order falls back to first available");
        boolean rejected = false;
        try {
          ComponentIndex.defaultRelease("9.9.9", avail, new java.util.ArrayList<String>());
        } catch (java.io.IOException expected) {
          rejected = true;
        }
        check(rejected, "defaultRelease: v1 style empty coreOrder rejects unknown current");

        String v2NoEnvFile = "{"
                + "\"schemaVersion\":2,\"abi\":1,\"current\":\"1.2.12\","
                + "\"releases\":[{\"version\":\"1.1.8\"}],"
                + "\"components\":{"
                + "\"environment\":[{\"version\":\"1.1.8\",\"sha256\":\"" + "b".repeat(64) + "\",\"bytes\":123,"
                + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/env-1.1.8.tar.gz?dl=1\"}],"
                + "\"core\":[{\"version\":\"1.1.8\",\"file\":\"bot-core-1.1.8.zip\",\"sha256\":\"" + "c".repeat(64) + "\",\"bytes\":10,"
                + "\"url\":\"https://github.com/o/r/releases/download/v1.1.8/bot-core-1.1.8.zip\"}]"
                + "}}";
        ComponentIndex noFileIdx = ComponentIndex.of(v2NoEnvFile);
        ComponentIndex.Entry envEntry = noFileIdx.pick(ComponentIndex.GROUP_ENVIRONMENT, "", "1.1.8");
        check(envEntry != null && "env-1.1.8.tar.gz".equals(envEntry.file), "v2 environment 缺 file 时应从 url 推导文件名");

        System.out.println("ComponentIndexTest: " + pass + " checks PASS");
    }
}