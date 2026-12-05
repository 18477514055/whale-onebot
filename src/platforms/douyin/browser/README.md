# 抖音浏览器传输层（自建转发路线）

> 本目录是**抖音端真正的后端**，接在 `../protocol/`（OneBot 风格分发层）之下。
> 它**不登录、不破解签名、不绕验证码**；它附着到**你自己启动的 Chrome** 上干活。

---

## 为什么是浏览器，不是纯 Node

这是实测结论，不是选择偏好。证据在 `_notes/douyin-handoff/`（2026-11-20 交接包）：

| 事实 | 证据 |
|---|---|
| `window.fetch` 被 bdms 劫持，页面内 fetch **自动补 `a_bogus` + `msToken`** | `fixtures/runtime/page-signed-fetch.json` → `hasABogus:true, hasMsToken:true, paramCount:7` |
| 该调用返回 **200 + 真实业务 JSON** | 同上 `fetchResult` |
| 103 个已下载脚本里**没有一处 `a_bogus` 字面量** | `fixtures/runtime/js-keyword-scan.json` |
| `frontierSign()` 只回 `X-Bogus`，不回 `a_bogus` | `fixtures/runtime/frontier-sign.json` |
| headless 进 `/search/` 落「验证码中间页」；`/jingxuan` 正常 | 本机实测 |

**结论**：签名算法在运行时钩子里，**不复刻**（投入产出比极低且随时失效）。正确做法是**让页面自己签**。
所以抖音这条线与 B 站相反 —— **浏览器是主路径，Node 只做编排**。

---

## 五个模块

| 文件 | 职责 | 边界 |
|---|---|---|
| `cdp.mjs` | CDP 客户端 | **只接受回环地址**；不启动浏览器；超时与断连都是类型化失败 |
| `page-fetch.mjs` | 页面内 fetch 代理 | **路径白名单**（13 条读接口），**写接口一条都不在里面**；查询值用约束不用转义；串行（一次一条） |
| `session.mjs` | 会话监测 | 双信号（cookie 在不在 + 真实读通不通）合成六态判定；记录时间线 |
| `read-provider.mjs` | 读侧 provider | 只提供 `get_feed`；`online` 只能由真实读成功翻真 |
| `cli.mjs` | 操作台 | `probe` / `watch` / `read` |

---

## 为什么现在只有读侧

因为**「我们自己搭的正式转发会不会被踢下线」还没有被测量过**。

在那之前写账号是不划算的：一次评论失败我们连"是被风控还是被踢"都分不清，而账号已经付出代价。
所以写侧（`send_private_msg` / `post_comment` / `set_like` / …）**不在 provider 里**——
服务会如实报 `capability_unavailable`，而不是发到一半失败。

`session.mjs` 就是那个测量仪器。它跑出「连续健康 X 小时」之后，写侧才有讨论的前提。

---

## 判定六态

| 判定 | 含义 | 是否终止 |
|---|---|---|
| `healthy` | cookie 在 + 真实读通 | — |
| `logged_out` | cookie 没了，或服务端明确说未登录 | **终止**（要人重登） |
| `challenge` | 落到验证码 / 安全验证页 | **终止**（要人手动过） |
| `risk` | 平台风控码（`status_code` 8 / 2154）或 HTTP 429 | 不终止，但记录 |
| `degraded` | cookie 在但读不通（上游 5xx 一类） | 不终止，不是账号证据 |
| `unknown` | 判不出来 | 不终止 |

**为什么双信号**：cookie 在但读被拒 —— 那正是"被踢"发生前的状态，值得单独看见，不该被平均掉。

**为什么 `-101` / `10008` 不当作登出**：那些是 B 站的错误码。抖音这边我们**只有 `8` / `2154` 的实测依据**，
所以其余码一律报 `unavailable`，不装作知道含义。借别的平台的码表会产出自信的胡话。

---

## 用法

### 1. 自己起一个 Chrome（这一步必须是人做）

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 `
  --user-data-dir="<repo>\.tmp\chrome-douyin" `
  https://www.douyin.com
```

- `--user-data-dir` **必须固定**：登录态和验证状态都在里面，换目录 = 重新登录。
- **首次不要加 `--headless`**：手动登录、手动过验证码。之后可以切 headless 复用同一 profile。
- 这个目录**不进 git**，也不要提交。

### 2. 探一次

```powershell
node src/platforms/douyin/browser/cli.mjs probe
```

输出形如：

```
time      2026-12-05 01:40:12
verdict   healthy
cookies   present (sessionid, sid_tt)
read      healthy
```

### 3. 长时间浸泡 —— 这就是回答"会不会被踢"

```powershell
node src/platforms/douyin/browser/cli.mjs watch --hours 8 --every 300
```

结束（或被 Ctrl-C）时打印：

```
samples   96
longest continuous healthy   3.4 h
transitions
  2026-12-05 01:40:12  (start) -> healthy
  2026-12-05 05:02:44  healthy -> challenge
```

**读法**：`longest continuous healthy` 是那个数字。
如果 8 小时里它一直是 `healthy`，说明**自建转发可以长期在线**，那就比官方（登录态只有 1 天）强得多。
如果中途掉到 `challenge` / `logged_out`，时间线会告诉你是**第几小时**掉的，这就是风控窗口。

### 4. 单次读

```powershell
node src/platforms/douyin/browser/cli.mjs read /aweme/v1/web/aweme/detail/ aweme_id=7123456789012345678
```

---

## 安全边界（本目录不做的事）

- **不启动浏览器**，不装浏览器，不驱动别人的 profile。
- **不登录**，不填账号密码，不扫二维码。
- **不破验证码**，不做反检测，不改 UA / 指纹 / IP。
- **CDP 只连回环**：远程 CDP 端口等于远程代码执行，所以这里**没有**指向别的主机的入口。
- **写接口不可达**：`WRITE_PATHS` 只用于测试断言"白名单里没有它们"，从不用于构造请求。
- **不把登录态落盘**：cookie 只读名字与过期时间，**不读值**。

---

## 测试

```powershell
node --import ./test/preload.mjs --test test/douyin-browser.test.mjs
```

24 个用例，**全离线**：不启动 Chrome，不解析抖音域名，没有任何凭据。
CDP 层用假传输跑，覆盖协议处理、白名单、查询编码、判定分类、时间线统计与 provider 投影。

真实浏览器联调（可选）：起好 Chrome 后手动跑 `cli.mjs probe`，那是**操作**，不是测试。

---

## 与协议层的关系

```
../protocol/service.mjs      ← 校验 / 授权 / 投影 / 事件广播（不带后端）
        ↑ provider
read-provider.mjs            ← 本目录：真实后端（只读）
        ↑ pageFetch
page-fetch.mjs               ← 路径白名单 + 页面签名
        ↑ cdp
cdp.mjs                      ← 回环 CDP
```

`../protocol/contract.mjs` 的 reads/writes 契约**一个字都没改**。
以后接写侧时，只需在 `read-provider.mjs` 里补 action，`service.mjs` 与 `contract.mjs` 不动。

---

## 已知未做

- **写侧**（评论 / 点赞 / 收藏 / 关注 / 私信 / 图文）—— 等浸泡结果。
- **直播弹幕** —— `signature` 是否等于 `frontierSign({"X-MS-STUB":…})["X-Bogus"]` 未验证。
- **`get_work_media`** —— 归 `../media/ffmpeg.mjs`，需要本地已授权文件，不走本目录。
- **`resolve_public_work`** —— 归 `../public-reader/`，必须匿名视角；**登录态视角不能用来证明公开性**。
- **`get_recent_context`** —— 契约按 `user_id` / `group_id`（私聊 / 群聊）寻址，而抖音评论串按 `work_id` 寻址，
  IM 家族（`im/conversation/*`）的端点形状在本项目**从未验证过**。
  把 `work_id` 塞进 `user_id` 槽会让评论串被标成私信 —— 所以这个 action **直接不提供**，
  而不是返回一个看起来对、实际不对的结果。
