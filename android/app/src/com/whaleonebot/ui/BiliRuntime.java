package com.whaleonebot.ui;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/**
 * 运行端（容器里跑的行为层）与 App 之间的**文件通道**。
 *
 * 为什么不走网络：行为层和 App 用的是同一块 files 目录，读写同一个文件最省事，
 * 也不会在回环上多开一个没有身份的口子。
 *
 * 约定（与 {@code input/agent-app/src/features/bili-behavior/scheduler.mjs} 一致）：
 *   {@code <dataDir>/bili-behavior.json}  App 写的行为配置（键名与 BiliSettings 相同）
 *   {@code <dataDir>/bili-actions.jsonl}  行为层追加的动作流水
 *   {@code <dataDir>/bili-library/}       资料库与配额
 *
 * dataDir 有两种来源：
 *   1. 旧式容器：{@code files/rootfs/agent/data}
 *   2. 受管实例：{@code files/rootfs/opt/whale/instance-data/<core>/channels/<binding>/<bot>/workers/<binding>/<platform>-<selfId>}
 * 这里只认「已经存在的目录」——目录还没建出来就写配置，等于给下一轮留垃圾。
 */
public final class BiliRuntime {

    public static final String CONFIG_FILE = "bili-behavior.json";
    public static final String PROTOCOL_FILE = "bili-protocol.json";
    public static final String ACTIONS_FILE = "bili-actions.jsonl";
    public static final String PENDING_COMMAND_FILE = "bili-pending-cmd.jsonl";
    public static final String LIBRARY_DIR = "bili-library";

    private BiliRuntime() {
    }

    // Match the actual worker contract (binding-supervisor.mjs). Never broadcast
    // one account's policy or its protocol grant into all worker directories.
    private static boolean safe(String value) {
        return value != null && value.matches("[A-Za-z0-9_-]{1,128}");
    }
    private static BotRegistry.Binding slot(BotRegistry.Bot bot,String id) {
        if (bot == null || !safe(id) || !safe(bot.id) || !BotRegistry.KIND_BUILTIN.equals(bot.runtimeKind)) return null;
        BotRegistry.Binding found=null;
        for (BotRegistry.Binding b:bot.bindings) if (id.equalsIgnoreCase(b.id)) {
            if(found!=null || !id.equals(b.id) || !b.hostedBili()
                    || !b.accountId.matches("[1-9][0-9]{0,15}") || Long.parseLong(b.accountId)>9007199254740991L) return null;
            found=b;
        }
        return found;
    }
    private static boolean managed(BotRegistry.Bot bot) {
        return bot.coreInstanceId!=null && !bot.coreInstanceId.isEmpty() && !bot.coreInstanceId.equals("legacy-"+bot.id);
    }
    public static boolean ownsBehavior(String botId,String bindingId) {
        if(BotRegistry.isRemoteMode() || RemoteBridge.isRemote())return false;
        BotRegistry.Bot bot=BotRegistry.get(botId);
        if (slot(bot,bindingId)==null) return false;
        if (managed(bot)) return safe(bot.coreInstanceId);
        BotRegistry.Bot primary=BotRegistry.primary();
        if(primary==null || !bot.id.equals(primary.id)) return false;
        for (BotRegistry.Binding b:bot.bindings) if(b.hostedBili())return b.id.equals(bindingId);
        return false;
    }
    static File targetDir(Context ctx,String botId,String bindingId) {
        if(ctx==null || !ownsBehavior(botId,bindingId))return null;
        BotRegistry.Bot bot=BotRegistry.get(botId);
        BotRegistry.Binding row=slot(bot,bindingId);
        if(row==null)return null;
        File base=new File(ctx.getFilesDir(),"rootfs");
        File dir=new File(base,managed(bot)?"opt/whale/instance-data/"+bot.coreInstanceId+"/channels/"+bindingId+"/"+botId+"/workers/"+bindingId+"/bilibili-"+row.accountId:"agent/data");
        try {
            if (!dir.isDirectory() || !dir.getCanonicalFile().equals(dir.getAbsoluteFile())) return null;
            if (managed(bot)) {
                // managedInstance() must claim the empty worker directory first. An early
                // config write would prevent it starting; a foreign marker is never ours.
                File marker = new File(dir,".whale-binding");
                String identity = new JSONArray().put(botId).put(bindingId).put("bilibili").put(row.accountId).toString();
                if (!Files.isRegularFile(marker.toPath(), LinkOption.NOFOLLOW_LINKS) || marker.length()!=identity.length()
                        || !identity.equals(new String(Files.readAllBytes(marker.toPath()),StandardCharsets.UTF_8))) return null;
            }
            return dir;
        }
        catch(Exception unavailable){return null;}
    }
    /** 只列该机器人负责运行行为调度的目录。 */
    public static List<File> dataDirs(Context ctx, String botId) {
        List<File> out = new ArrayList<File>();
        BotRegistry.Bot bot=BotRegistry.get(botId);
        if (bot!=null) for(BotRegistry.Binding b:bot.bindings){
            File dir=targetDir(ctx,botId,b.id);
            if(dir!=null&&!out.contains(dir))out.add(dir);
        }
        return out;
    }

    /** 把 App 侧配置拼成行为层要读的那份 JSON。键名一一对应，只加几个信封字段。 */
    public static JSONObject compose(Context ctx, String botId, String bindingId) {
        if (!ownsBehavior(botId,bindingId)) return new JSONObject();
        JSONObject src = BiliSettings.get(ctx, botId, bindingId);
        JSONObject out = new JSONObject();
        try {
            JSONArray names = src.names();
            if (names != null) {
                for (int i = 0; i < names.length(); i++) {
                    String key = names.getString(i);
                    out.put(key, src.opt(key));
                }
            }
            // 顶层 enabled 是「这个平台现在开着吗」，不是「巡看开着吗」——
            // 后者是 browse.enabled，两回事：平台关掉就该整层停，而不是只剩配额在跑。
            out.put("enabled", BotRegistry.platformEnabled(botId, "bilibili"));
            out.put("botId", botId == null ? "" : botId);
            out.put("bindingId", bindingId == null ? "" : bindingId);
            BotRegistry.Bot bot=BotRegistry.get(botId);
            BotRegistry.Binding row=slot(bot,bindingId);
            if(row==null)return new JSONObject();
            out.put("selfId",row.accountId);
            out.put("behaviorOwner",managed(bot)?"managed":"worker");
            // 作息窗（browse.windows）是用户在自己手机上填的钟点，而容器跑的是 UTC。
            // 不把手机时区偏移一起下发，「活跃时段 09:00-12:00」在东八区会整体偏 8 小时
            // （真机实测 2026-11-22：设了时段却整天不动作，因为容器里算出来是 01:00-04:00）。
            // getOffset 已经把夏令时算进去了，随系统设置变。
            out.put("browse.tzOffsetMinutes",
                    java.util.TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60000);
            out.put("updatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {
            return new JSONObject();
        }
        return out;
    }

    /**
     * 只写当前绑定已认领的目录。返回写成功的目录数。
     * 先写临时文件再改名：行为层可能正好在同一个目录里读，读到半份 JSON 会静默不启动。
     */
    public static int publish(Context ctx, String botId, String bindingId) {
        File dir=targetDir(ctx,botId,bindingId);
        if (dir==null) return 0;
        JSONObject config = compose(ctx, botId, bindingId);
        return config.has("behaviorOwner") && writeEach(Collections.singletonList(dir), CONFIG_FILE, config.toString()) ? 1 : 0;
    }

    /** 关闭：写一份 enabled=false，让行为层下一轮不再自己起（不停进程）。 */
    public static int disable(Context ctx, String botId) {
        List<File> dirs = dataDirs(ctx, botId);
        if (dirs.isEmpty()) return 0;
        String text = "{\"enabled\":false,\"updatedAt\":" + System.currentTimeMillis() + "}";
        return writeEach(dirs, CONFIG_FILE, text) ? dirs.size() : 0;
    }

    /**
     * 把「协议端端点 + 令牌」交给容器里的行为 worker。
     *
     * 为什么必须 App 来写：这个端口是每次运行随机挑的、令牌是每次运行新生成的随机串，
     * 只有持有那一次 Run 的 App 知道。行为 worker 如果自己猜端口/令牌，只会一直 401。
     * 令牌只落在应用私有目录（与配置同一层信任），不上网、不进日志。
     */
    public static boolean publishProtocol(Context ctx, String botId, String bindingId, String selfId, int port, String token) {
        BotRegistry.Bot bot=BotRegistry.get(botId);
        BotRegistry.Binding row=slot(bot,bindingId);
        File dir=targetDir(ctx,botId,bindingId);
        if(row==null || !row.accountId.equals(selfId) || dir==null)return false;
        // Managed schedulers already own an authenticated client; no second bearer file.
        if(managed(bot))return true;
        if (port < 1024 || port > 65535) return false;
        if (token == null || token.length() < 16) return false;
        JSONObject doc = new JSONObject();
        try {
            doc.put("httpUrl", "http://127.0.0.1:" + port);
            doc.put("token", token);
            doc.put("selfId", selfId == null ? "" : selfId);
            doc.put("botId", botId == null ? "" : botId);
            doc.put("bindingId",bindingId);
            doc.put("behaviorOwner","worker");
            doc.put("updatedAt", System.currentTimeMillis());
        } catch (Exception ignored) {
            return false;
        }
        return writeEach(Collections.singletonList(dir), PROTOCOL_FILE, doc.toString());
    }

    public static void clearSlot(Context ctx,String botId,String bindingId){
        File dir=targetDir(ctx,botId,bindingId);
        if(dir!=null)new File(dir,PROTOCOL_FILE).delete();
    }

    /** 协议端停了就把端点抹掉：留着一份过期端口只会让 worker 一直连不上还以为是网络问题。 */
    public static void clearProtocol(Context ctx, String botId) {
        for (File dir : dataDirs(ctx, botId)) {
            File target = new File(dir, PROTOCOL_FILE);
            if (target.isFile()) target.delete();
        }
    }

    /**
     * 读行为层写下的待审评论（`bili-library/pending.jsonl`，只取 status=pending）。
     * 新的在前：用户点进看板时最想先看刚生成的那条。
     */
    public static List<JSONObject> pendingComments(Context ctx, String botId) {
        List<JSONObject> out = new ArrayList<JSONObject>();
        BotRegistry.Bot bot=BotRegistry.get(botId);
        if (bot==null) return out;
        for (BotRegistry.Binding binding:bot.bindings) {
            File dir=targetDir(ctx,botId,binding.id);
            if (dir==null) continue;
            File file = new File(new File(dir, LIBRARY_DIR), "pending.jsonl");
            if (!file.isFile()) continue;
            BufferedReader reader = null;
            try {
                if(!file.getCanonicalFile().equals(file.getAbsoluteFile()))continue;
                reader = new BufferedReader(new InputStreamReader(new FileInputStream(file), "UTF-8"));
                String line;
                while ((line = reader.readLine()) != null) {
                    String trimmed = line.trim();
                    if (trimmed.isEmpty() || !trimmed.startsWith("{")) continue;
                    try {
                        JSONObject row = new JSONObject(trimmed);
                        if (!"pending".equals(row.optString("status", ""))) continue;
                        if (!ownedDraft(row,botId,binding)) continue;
                        row.put("botId",botId);
                        row.put("bindingId",binding.id);
                        row.put("decisionKey",decisionKey(botId,binding,row.getString("id")));
                        out.add(row);
                    } catch (Exception ignored) {
                    }
                }
            } catch (Exception ignored) {
            } finally {
                try {
                    if (reader != null) reader.close();
                } catch (Exception ignored) {
                }
            }
        }
        Collections.sort(out, new Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject a, JSONObject b) {
                long x = a.optLong("createdAt", a.optLong("at", 0L));
                long y = b.optLong("createdAt", b.optLong("at", 0L));
                return x < y ? 1 : (x > y ? -1 : 0);   // 新的在前
            }
        });
        return out;
    }

    // The legacy worker directory survives account changes. Never infer its draft
    // owner from the current login. The UI key is not the worker's on-disk id.
    private static boolean ownedDraft(JSONObject row,String botId,BotRegistry.Binding binding) {
        Object id=row.opt("id");
        return id instanceof String && !((String)id).isEmpty() && ((String)id).length()<=128
                && binding.accountId.equals(row.opt("accountId"))
                && (!row.has("selfId") || binding.accountId.equals(row.opt("selfId")))
                && (!row.has("botId") || botId.equals(row.opt("botId")))
                && (!row.has("bindingId") || binding.id.equals(row.opt("bindingId")));
    }
    private static String decisionKey(String botId,BotRegistry.Binding binding,String id) {
        return "@"+botId+":"+binding.id+":"+binding.accountId+":"+id;
    }

    /**
     * 给运行端下一条「通过 / 不通过」命令。
     * App 不自己发评论：协议端令牌那套语义只属于运行端（D287），App 只表达意图。
     */
    public static boolean commandPending(Context ctx, String botId, String action, String id) {
        if (!"approve".equals(action) && !"reject".equals(action)) return false;
        // Two safe identifiers, numeric UID, raw draft id and four separators.
        if (id == null || id.isEmpty() || id.length() > 128+128+16+128+4) return false;
        BotRegistry.Bot bot=BotRegistry.get(botId);
        if(bot==null || RemoteBridge.isRemote() || BotRegistry.isRemoteMode())return false;
        File owner=null;
        String draftId=null;
        BotRegistry.Binding selected=null;
        for(BotRegistry.Binding binding:bot.bindings){
            if(id.startsWith("@") && !id.startsWith(decisionKey(botId,binding,""))) continue;
            File dir=targetDir(ctx,botId,binding.id);
            if(dir==null)continue;
            File file=new File(new File(dir,LIBRARY_DIR),"pending.jsonl");
            if(!file.isFile())continue;
            try {
                if(!file.getCanonicalFile().equals(file.getAbsoluteFile()))return false;
            } catch(Exception invalid){return false;}
            try(BufferedReader reader=Files.newBufferedReader(file.toPath(),StandardCharsets.UTF_8)){
                String line;
                while((line=reader.readLine())!=null){
                    if(line.trim().isEmpty())continue;
                    JSONObject candidate=new JSONObject(line);
                    if(!"pending".equals(candidate.optString("status")))continue;
                    String raw=candidate.optString("id");
                    if(!id.equals(id.startsWith("@") ? decisionKey(botId,binding,raw) : raw))continue;
                    if(owner!=null || !ownedDraft(candidate,botId,binding))return false;
                    owner=dir;draftId=raw;selected=binding;
                }
            }catch(Exception invalid){return false;}
        }
        if (owner==null || selected!=slot(BotRegistry.get(botId),selected.id)
                || !owner.equals(targetDir(ctx,botId,selected.id)))return false;
        JSONObject row = new JSONObject();
        try {
            row.put("id", draftId);
            row.put("action", action);
            row.put("accountId",selected.accountId);
            row.put("bindingId",selected.id);
            row.put("botId",botId);
            row.put("at", System.currentTimeMillis());
            Files.write(new File(owner,PENDING_COMMAND_FILE).toPath(),(row.toString()+"\n").getBytes(StandardCharsets.UTF_8),
                    StandardOpenOption.CREATE,StandardOpenOption.APPEND,LinkOption.NOFOLLOW_LINKS);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static synchronized boolean writeEach(List<File> dirs, String name, String text) {
        if (dirs.isEmpty()) return false;
        boolean any = false;
        for (File dir : dirs) {
            File target = new File(dir, name);
            File temp = null;
            try {
                temp = File.createTempFile(name, ".tmp", dir);
                Files.write(temp.toPath(),text.getBytes(StandardCharsets.UTF_8),StandardOpenOption.WRITE,LinkOption.NOFOLLOW_LINKS);
                Files.move(temp.toPath(),target.toPath(),java.nio.file.StandardCopyOption.ATOMIC_MOVE,java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                any = true;
            } catch (Exception ignored) {
            } finally {
                if (temp!=null) temp.delete();
            }
        }
        return any;
    }

    /**
     * 读行为层写下的动作流水，归一成看板能直接用的形状：{t, kind, title, result, detail}。
     * 单文件最多读 512 KB 尾部，避免资料库长起来之后每次开看板都整文件扫描。
     */
    public static List<JSONObject> actionRecords(Context ctx, String botId) {
        List<JSONObject> out = new ArrayList<JSONObject>();
        for (File dir : dataDirs(ctx, botId)) {
            File file = new File(dir, ACTIONS_FILE);
            if (!file.isFile()) continue;
            BufferedReader reader = null;
            try {
                if(!file.getCanonicalFile().equals(file.getAbsoluteFile()))continue;
                long length = file.length();
                long skip = Math.max(0L, length - 512L * 1024L);
                FileInputStream in = new FileInputStream(file);
                if (skip > 0L) {
                    long skipped = 0L;
                    while (skipped < skip) {
                        long step = in.skip(skip - skipped);
                        if (step <= 0L) break;
                        skipped += step;
                    }
                }
                reader = new BufferedReader(new InputStreamReader(in, "UTF-8"));
                String line;
                while ((line = reader.readLine()) != null) {
                    JSONObject row = normalize(line);
                    if (row != null) out.add(row);
                }
            } catch (Exception ignored) {
            } finally {
                try {
                    if (reader != null) reader.close();
                } catch (Exception ignored) {
                }
            }
        }
        Collections.sort(out, new Comparator<JSONObject>() {
            @Override
            public int compare(JSONObject a, JSONObject b) {
                long x = a.optLong("t", 0L);
                long y = b.optLong("t", 0L);
                return x < y ? -1 : (x > y ? 1 : 0);
            }
        });
        return out;
    }

    /** 一行 JSONL → 看板条目；坏行返回 null（不因为是半行就整份不显示）。 */
    private static JSONObject normalize(String line) {
        if (line == null) return null;
        String trimmed = line.trim();
        if (trimmed.isEmpty() || !trimmed.startsWith("{")) return null;
        try {
            JSONObject row = new JSONObject(trimmed);
            long at = row.optLong("at", row.optLong("ts", row.optLong("t", 0L)));
            if (at <= 0L) return null;
            // The scheduler writes event provenance in kind; action can be the
            // underlying operation even for a local block or an unconfirmed call.
            String type = row.optString("type", row.optString("kind", row.optString("action", "")));
            String kind = dashboardKind(type);
            JSONObject out = new JSONObject();
            out.put("t", at);
            out.put("kind", kind);
            out.put("title", row.optString("bvid", row.optString("title", "")));
            // 跳过 / 被限流不是「成功」：看板上的三个字得对得上真实发生的事。
            String result = "record";
            if(type.endsWith("_unknown"))result="unknown";
            else if(type.endsWith("_error")||type.endsWith("_failed")||type.equals("error"))result="fail";
            else if(type.endsWith("_skipped")||type.endsWith("blocked")||type.endsWith("_rejected")||type.equals("read_cooldown")||type.equals("backoff_set"))result="skip";
            else if(type.equals("comment_queued"))result="pending";
            else if(type.equals("comment_sent")||type.equals("dm_replied")||type.equals("browse_recorded")||
                    (type.equals("comment")&&row.optString("detail").startsWith("平台已受理（rpid ")))result="ok";
            out.put("event",type);
            out.put("result", result);
            out.put("detail", row.optString("detail", row.optString("reason", "")));
            out.put("source", "runtime");
            return out;
        } catch (Exception ignored) {
            return null;
        }
    }

    /** 行为层的事件名 → 看板分类。认不出来的原样保留（看板会显示成「动作」）。 */
    private static String dashboardKind(String type) {
        if (type == null) return "";
        String t = type.toLowerCase();
        if (t.startsWith("browse") || t.equals("tick") || t.startsWith("watch")) return "browse";
        if (t.equals("comment") || t.equals("comment_sent") || t.equals("comment_unknown") || t.equals("comment_blocked")) return "comment";
        if (t.equals("comment_error")) return t;   // 失败单独一类：不能被算进「发出评论」
        if (t.startsWith("like")) return "like";
        if (t.startsWith("coin")) return "coin";
        if (t.startsWith("follow")) return "follow";
        if (t.startsWith("dm") || t.startsWith("message")) return "dm";
        if (t.equals("worker") || t.equals("worker_error")) return t;
        if (t.equals("maintenance")) return t;
        if (t.endsWith("_error") || t.equals("blocked")) return "error";
        return type;
    }
}
