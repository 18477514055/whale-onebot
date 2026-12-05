# whale-onebot QQ 防风控与保号深度代码审计报告

- 日期：2026-12-05
- 来源：Gemini 网页版 Tasks 工作模式，Neon 模型，账号 zjh18477514055@gmail.com（手机浏览器，已登录态，未切换账号）
- Task 地址：https://gemini.google.com/app/48985f9076163005
- 报告分享链接（HTML 版）：https://share.gemini.google/yiZV3K1R0JI8
- 分析对象：GitHub 项目 whale-onebot 完整源码（2026-12-05 从 GitHub main 分支浅克隆，打包 whale-onebot.zip，5.7MB，1123 个文件，不含 .git 与依赖）
- 提问：综合参考社区最新情况（QQ 风控、反检测、保号经验），分析目前实现，告诉我究竟该怎么改良，才能让腾讯少踢号、少封号。重点方向：设备环境营造（设备指纹、协议版本、登录环境）、QQ 行为模式（消息频率、好友/群行为、心跳包、登录时长等），以及更多我没有考虑到的方向，给出具体、可落地的改良建议，按优先级排序。

## 本地审查备注（Muse 2026-12-05）

下文为 Gemini 回答的完整正文（原文照录，未做总结或删减）。我拿到回答后，对照克隆下来的源码抽查了报告里 6 个关键代码事实，全部属实：

- `input/agent-app/src/core/config-legacy.js:462-463`：`maxPerMinute: 80`、`maxPerHour: 500`，属实。
- `input/agent-app/src/core/config-legacy.js:470`：`humanize.enabled: false`，属实。
- `src/native/device-identity.c:22-23`：`WHALE_FAKE_REL` 默认写死 `"6.1.0-28-arm64"`，属实。
- `src/protocol-standalone.mjs:214-227` 与 `ContainerService.java:1087`：`LD_PRELOAD` 与 `WHALE_FAKE_HOSTNAME` 直接留在 QQ 进程环境变量里，属实。
- `src/bridge/web-cgi.mjs:11`：默认 UA 是 `Mozilla/5.0 (Linux; Android 13) ... Chrome/124.0.0.0 Mobile Safari/537.36`，属实。
- `src/protocol/core.mjs:44`：`minimumWriteIntervalMs = 750`（固定写间隔，无抖动），属实。

也就是说，报告的 P0/P1 结论有源码依据，不是空话。但报告里关于腾讯服务端检测逻辑、社区经验的部分属于 Gemini 的综合判断，无法逐条验证，落地时按 P0 → P1 的顺序先做、做完观察踢号率变化再继续，是最稳妥的。

---

# 修补三处设备伪装破绽与发信节拍，即可显著降低 whale-onebot 踢号率

基于对 whale-onebot 完整源码（协议端、原生桥、Android proot 容器、Linux Daemon 与 whale-core）的逐层审计，并结合 2026 年底 NTQQ 安全加固现状给出的按优先级排序改良方案。

核心结论概览：
- 3 处 P0（设备环境与指纹「自爆」）：LD_PRELOAD 与 WHALE_* 环境变量明文暴露、x86_64 报 arm64 内核串、桌面协议票据配 Android Mobile UA。
- 3 项 P1（高频发信与行为断层）：默认 80/分 与 500/时 且无全局总量桶、人类化默认关闭、只发不读且 7×24 恒定前台在线。
- 已建护城河（架构大方向正确）：免注入直载官方 wrapper.node、默认被动保活（零主动 SSO 探活）、24h 至多 1 次快登重拉已领先多数社区方案。

## 一、先保住你已做对的护城河，再直击真正的踢号根因

在动手改代码之前，必须明确一点：whale-onebot 的底层技术路线比传统协议模拟或内存 Hook 方案更抗封。你已经在 android/health/keepalive-config.mjs 和 android/container-bot.mjs 里亲手排掉了最容易诱发 -10003 / -10004 票据吊销的几颗大雷——默认 probe.mode='passive'（杜绝 90 秒主动 SSO 探活）、严格三重硬假死判据、24 小时最多 1 次复用快登重拉、绝不后台循环刷码，且在 src/bridge/native-bridge.mjs:836 默认关闭了持续返 result:145 的 rkey 探测包。

但在 2026 年末社区生态（随着 NapCatQQ 在 v4.18.42 宣布归档停更）与腾讯 NTQQ 安全加固的背景下，QQ 安全中心对「黑盒调用、虚拟环境执行、外挂与动态库注入」及「在线行为序列与设备指纹一致性」的检测权重极高。审计源码后，真正让你被踢号或冻结的风险集中在下面四层交互面中的具体缺口。

### 图 1：当前实现的主要风控暴露集中在设备伪装痕迹与默认发信节拍两层

| 运行层级 | 已具备的防风控优势 | 当前高危暴露点（待修） |
|---|---|---|
| 1. 容器与 OS 层（proot / Docker / LD） | 稳定 machine-id 与 hostname；同步 /etc/hostname 与 hosts | P0：LD_PRELOAD 与 WHALE_* 裸露；P0：x86_64 报 arm64 内核 / UID 0 |
| 2. 原生协议桥层（wrapper.node / MSF） | 官方 N-API 直载，免内存 Hook；被动保活，零主动 SSO 探活包 | P0：rdeliveryConfig 全空 / 空回调；P2：非标准路径与版本-AppID 漂移 |
| 3. CGI 与网络层（web-cgi / IP / TLS） | 默认关闭报错 145 的 rkey 探测；手机端天然具备家宽/蜂窝出口 | P0：桌面票据配 Android Mobile UA；P2：多实例共享机房 IP 无密度告警 |
| 4. 行为与发信层（core.mjs / sender.js） | 60s 群 @/戳一戳独立冷却；禁言拦截 + 对数正态延迟引擎 | P1：默认 80/分 500/时 且无全局桶；P1：未自动标已读 + 24h 前台在线 |

## 二、P0 立刻修复：消除设备环境的「自爆」与交叉穿帮

你在 2026-11-26 的代码注释里记录过一次典型的安全中心强踢：「设备存在外挂或其他软件影响 QQ 正常使用」。你随后用 libwhale-device.so 解决了 localhost 主机名问题，但当前实现留下了更隐蔽的交叉校验漏洞——NTQQ 内置的反动态库注入与外挂检测模块（包括 NodeIO3MiscService 等端侧安全组件）一旦扫描进程自身元数据，就能直接抓到伪装本身。

| 暴露项与源码位置 | 当前实现（穿帮原因） | 具体可落地修复方案 |
|---|---|---|
| 环境变量与映射自爆 — protocol-standalone.mjs:220、bot-registry.mjs:477、ContainerService.java:1087 | 把 LD_PRELOAD=.../libwhale-device.so 和 WHALE_FAKE_HOSTNAME 直接留在 QQ 进程环境里；/proc/self/maps 出现 libwhale-device.so 与 libonebot-node-host.so。 | 在 device-identity.c 的 __attribute__((constructor)) 读完参数后立刻 unsetenv("LD_PRELOAD") 及全部 WHALE_* 变量；拦截对 /proc/self/maps、/proc/self/environ、/proc/self/cmdline 的读取并过滤/脱敏；将状态目录迁至标准 ~/.config/QQ。 |
| 架构与内核串自相矛盾 — device-identity.c:22-26、protocol-standalone.mjs:217 | 默认 WHALE_FAKE_REL 写死 6.1.0-28-arm64，x86_64 宿主机未覆盖，导致 uname().machine=x86_64 却报 arm64 内核；主机名 deb-arm64-<8hex> 模板特征极强。 | 在 device-identity.c 用 #if defined(__x86_64__) / __aarch64__ 分别提供 amd64 与 arm64 内核默认串；将主机名生成改为自然桌面池（如 thinkpad-x1、ubuntu-workstation、desktop-<4位词> 由设备种子稳定映射）。 |
| proot 挂载与 UID 0 裸奔 — ContainerService.java:1915、ContainerService.java:2172 | 生成了假 mounts 文件但 proot 启动命令未绑定覆盖 /proc/mounts；直接 -b /proc -b /sys 暴露 Android SoC 与内核；全程 --root-id（UID 0）跑 QQ。 | 在 proot 参数中显式绑定伪造的 /proc/mounts、/proc/version、/etc/os-release；Docker 镜像（Dockerfile）改为普通用户（uid=1000）启动 QQ，并提供固定 hostname 与持久 MAC 的 Compose 模板。 |
| 协议初始化字段空壳化 — protocol-standalone.mjs:402、container-bot.mjs:2244 | rdeliveryConfig 全部字段为空串；deviceInfo.vendorName 为空；osVer 传内核编译串而非发行版；onGetSrvCalTime、getAppSetting、O3Misc 全为空函数。 | 对照官方 Linux/Windows QQ 实测日志补全 deviceInfo（规范 osVer 与 vendorOsName）和 rdeliveryConfig；在 onGetSrvCalTime 正确回填校时逻辑，避免客户端启动上报呈"空壳特征"。 |
| Web CGI 跨端人格分裂 — src/bridge/web-cgi.mjs:11 | 桌面端 NTQQ 拿到的 p_skey，请求空间和群 CGI 时却发 Android 13 Mobile Chrome 124 的 UA，且底层是 Node TLS 指纹，与声明的移动端浏览器完全不符。 | 按当前协议端平台动态生成匹配的桌面 Electron/Chrome UA，补齐域名对应的 Referer（如 qun.qq.com / user.qzone.qq.com），并给空间/群 CGI 增加独立调用频控与默认关闭高频轮询。 |

防检测的核心不是"把伪装藏得多深"，而是消灭一切"只有机器人才会出现的矛盾"——比如 x86 电脑报 arm64 内核、Linux 桌面票据顶着 Android 13 手机 UA 发请求。

## 三、P1 行为风控重构：收紧发信配额、补齐已读与作息闭环

就算设备环境伪装天衣无缝，只要账号开始以非人类节奏发消息，腾讯服务端的实时行为序列风控模型依然会迅速出手。审计 input/agent-app/src/ 和 src/protocol/core.mjs 后，发现你虽然写了很漂亮的 group-dynamics.js（对数正态三段式延迟）和 persona-state.js（作息与精力），但有三个关键开关和默认值处于"裸奔"状态。

### 图 2：默认发信配额高出安全基线近十倍且缺少全局总量约束

- 单群每分钟上限（config-legacy.js:462）：当前默认 80 条/分（高危）→ 推荐保号安全基线 6–8 条/分
- 单群每小时上限（config-legacy.js:463）：当前默认 500 条/时（高危）→ 推荐保号安全基线 40–60 条/时
- 全账号跨群总上限（sender.js:361-369）：当前默认 无全局限制（高危，多群并发时总发信速率线性放大）→ 推荐保号安全基线 ≤12 条/分 · ≤120 条/时
- 协议层写操作间隔（src/protocol/core.mjs:44）：当前默认 固定 750ms（无抖动）（高危）→ 推荐保号安全基线 850–1800ms 随机抖动

### 1. 默认收紧发信配额，并在协议层与核心层双加全局速率桶

在 input/agent-app/src/core/config-legacy.js:462-470 中，maxPerMinute: 80、maxPerHour: 500 远超真人打字极限，而且 humanize.enabled 默认为 false。建议将"防风控节拍"（阅读延迟 + 打字延迟 + 协议层随机抖动）与"拟人文风/梗密度"解耦：文风可以默认关闭，但防风控发信节拍必须默认开启。同时在 sender.js 和独立协议端 src/protocol/core.mjs 各加一层账号级全局滑动窗口桶（如全账号每分钟 ≤ 12 条、每小时 ≤ 120 条），这样即便用户拿 whale-onebot-protocol 接 NoneBot2 / Koishi，也能兜底防刷屏。

### 2. 补齐「已读回执」与「作息状态」两项真人行为闭环

全库检索显示，src/bridge/native-bridge.mjs 已经实现了 mark_msg_as_read 和 set_online_status，但 whale-core 从未自动调用过它们。一个账号连续数周每天发几百条群消息，却从未产生过任何已读上报，且凌晨 3 点依然处于活跃前台态，这在服务端行为画像里非常扎眼。落地做法很轻量：

- 延迟标已读：进入回复流程时，在模拟阅读延迟（1.2–3.8 秒）后调用 mark_msg_as_read（私聊 100%，活跃群 75%–90%）；对 SILENT_ABSORB 忽略的消息也以 30%–50% 概率延迟标已读，模拟真人"扫了一眼没接话"。
- 作息联动在线态：把 persona-state.js 的 sleeping 窗口（默认 00:00–07:00）接入协议端，入睡时调用一次 session.switchToBackGround()（可选切 set_online_status 为离开/忙碌），并自动把主动发言与群水聊概率压到极低；起床时再 switchToFront()。

### 3. 跨群内容去重闸门与高危群管操作节流

在 sender.js 与 core.mjs 维护一个 10 分钟滑动窗口的出站内容指纹表（对纯文本、链接、图片 MD5 做归一化哈希）：若 10 分钟内向 3 个及以上不同群/私聊发送高度相似内容或同一外链/二维码图片，直接拦截或要求人工确认——这是触发 QQ 内容安全实时串联阻断的第一大红线。对 set_group_kick_members（当前一次最多踢 50 人）、批量加好友、自动通过陌生人验证、空间批量评论点赞等高危写操作，强制拆分执行并加 3–8 秒随机间隔与每日上限。

## 四、P2 长期保号基建：版本耦合、IP 拓扑与新号冷启动

### 1. 版本与 AppID 强耦合校验

目前 protocol-standalone.mjs:340-343 与 container-bot.mjs:95-101 对 Linux 默认回退 3.2.35-54395 / appid 537403759，Windows 回退 9.9.37-54395 / appid 537291048。若用户升级了官方 wrapper.node，但代码仍沿用旧的硬编码 appid 或 qua，就会产生"新版二进制 + 旧版 AppID"的协议错配。

建议维护一份经实测验证的版本-AppID 映射表，启动时校验 package.json 版本号是否在已验证白名单内；同时把 linux/daemon/qq-client.mjs:99,122 下载官方包的 User-Agent: WhaleOneBot-Linux/1.0 换成标准桌面浏览器 UA，减少同 IP 请求腾讯域名的非官方指纹。

### 2. IP 拓扑卫生与单机多号隔离

社区保号实战中，IDC 机房 IP + 异地扫码 + 同 IP 多号齐登是仅次于外挂检测的封号主因。你的 Android 本地容器与桌面端其实天然拥有家宽/蜂窝 IP 优势；但 Linux Docker 与云服务器部署极易踩机房 IP 坑。

建议在 linux/daemon/bot-registry.mjs 和 UI 中增加两项护栏：一是同一宿主机并发运行超过 2 个 QQ 实例时给出风控预警，并强制错峰启动（随机错开 30–120 秒，避免重启后多号同秒发起登录包）；二是为云服务器用户提供代理出口配置指引，强调"扫码手机与协议端出口同城同省"。

### 3. 新增「新设备 / 新号 48 小时冷启动预热期」

刚在一个全新设备指纹（或新 machine-id）上完成扫码登录的前 24–72 小时，是腾讯风控最敏感的观察窗口。如果启动瞬间就触发全量拉取 get_friend_list、遍历所有群的 get_group_member_list、拉群相册与空间动态，几乎等于主动举手报到。建议在 qq-state 持久化记录首次绑定时间戳 firstBoundAt：前 48 小时自动进入预热态——禁用所有主动发言与空间 CGI、发信配额自动减半、群成员/好友资料改为纯懒加载并缓存 ≥ 6–12 小时。

## 五、P3 进阶防线：把被动黑匣子升级为「自动防御状态机」

你已经在 container-bot.mjs 里建了一套非常扎实的 blackboxRing 与错误码观测体系（捕获 -10003、-10004、140022015、1006501 与出站连败），但目前它主要负责"事后留证和告警"。真正能保号的进阶做法，是把这套观测信号直接接成三档自动退避状态机，在风控苗头刚出现时就自动收手，避免把一次临时降权拖成永久冻结。

- Green · 常态运行：按安全基线发信（单群 ≤ 8/分、全局 ≤ 12/分），正常执行延迟标已读、作息切前后台与被动保活。
- Yellow · 疑似风控降速：触发条件：出现 -10003、发送超时吞消息、result=120 或连续 2 次出站失败。自动动作：发信上限立即腰斩、发信延迟 ×2、关闭主动水群与全部 QZone/群 CGI 请求，持续观察 30–60 分钟无异常再恢复。
- Red · 强制熔断静默：触发条件：出现 -10004、1006501、140022015、安全中心踢下线或连续 3 次发送失败。自动动作：立刻停止一切自动发信与自动快登重连，冻结出站队列并推高优人工告警，等待至少数小时人工核查后再恢复。

此外，从长期架构看，建议在桌面端（Windows / 带桌面的 Linux）预留"轻量化官方 Electron 宿主回退模式"的接口抽象：当未来某个 NTQQ 大版本进一步强化对无头裸载 wrapper.node（缺少渲染进程与部分 O3 回调）的检测时，桌面端可平滑切到完整官方进程，而不影响上层 OneBot 11 契约与 whale-core。

## 六、按优先级排期的可落地改良路线图

下表按"投入产出比 × 降踢号收益"排序。完成前 5 项（P0 + P1 核心）通常只需要 2–3 天工程量，就能把当前最容易触发安全中心强踢与行为风控的硬伤全部堵住。

| 优先级 | 改良任务 | 涉及文件 | 预期收益 |
|---|---|---|---|
| P0-1 | 启动后清理 LD_PRELOAD 与 WHALE_* 环境变量；device-identity.c 过滤 /proc/self/maps 与 cmdline；状态目录迁至 ~/.config/QQ | src/native/device-identity.c、src/protocol-standalone.mjs、linux/daemon/bot-registry.mjs | 直接消除最明显的「外挂/动态库注入」特征 |
| P0-2 | 按 x86_64/arm64 分架构生成内核串；主机名去模板化；proot 绑定假 /proc/mounts 与 /proc/version；Docker 改非 root 运行 | src/native/device-identity.c、ContainerService.java、Dockerfile | 消灭架构自相矛盾与容器/Android 环境穿帮 |
| P0-3 | web-cgi.mjs 的 UA 与桌面 NTQQ 平台对齐，补齐 Referer，并对空间/群 CGI 加独立限频 | src/bridge/web-cgi.mjs | 消除桌面票据配手机 UA 的跨端风控连坐 |
| P1-1 | 默认单群限频降至 8/分、50/时；新增全账号全局限频桶；core.mjs 写间隔改为 850–1800ms 随机抖动；防风控节拍默认开启 | input/agent-app/src/core/config-legacy.js、input/agent-app/src/onebot/sender.js、src/protocol/core.mjs | 大幅降低高频发信与等距脉冲触发行为风控的概率 |
| P1-2 | 接入自动延迟 mark_msg_as_read；persona-state.js 睡眠窗口联动 switchToBackGround / 在线状态 | input/agent-app/src/onebot/sender.js、input/agent-app/src/core/persona-state.js | 补齐真人"先读后回 + 昼夜作息"行为画像 |
| P1-3 | 增加 10 分钟跨群相似文本/外链/图片去重闸门；高危群管与空间写操作拆分节流 | input/agent-app/src/onebot/sender.js、src/bridge/native-bridge.mjs | 避免触发 QQ 内容安全跨群串联阻断 |
| P2-1 | 补全 deviceInfo、rdeliveryConfig 与 onGetSrvCalTime 回调；建立版本-AppID 白名单校验；qq-client.mjs 更换下载 UA | src/protocol-standalone.mjs、android/container-bot.mjs、linux/daemon/qq-client.mjs | 消除协议空壳特征与升级后的版本错配 |
| P2-2 | 新增 48 小时新设备冷启动预热模式（懒加载缓存 + 减半配额）；多实例错峰启动与同 IP 密度告警 | android/container-bot.mjs、linux/daemon/bot-registry.mjs | 保护新号与新设备度过最高危的初始观察期 |
| P3-1 | 基于现有黑匣子升级 Green/Yellow/Red 三档风控自动降级状态机；桌面端预留完整官方宿主回退路径 | android/container-bot.mjs、android/health/events.mjs | 防止偶发风控演变为循环重登导致的永久冻结 |

## 七、References

- QQ在线状态风控检测原理与绕过技术解析 — OSCHINA（2026-04）：剖析 NT 架构下 QQ 在线状态检测、设备指纹、网络拓扑与行为序列风控体系。
- QQ开展外挂专项整治，守护用户社交环境安全 — 品玩：披露 QQ 安全中心针对协议挂、黑盒调用、虚拟环境执行及外挂发送恶意消息串联阻断的治理方向。
- 全新体验版 Windows QQ 正式上线官网 — 中华网：说明 QQ NT 架构在端上全面加强外挂检测、Hook 检测与反动态库注入等核心安全能力。
- NapCatQQ Releases 归档（v4.15.0–v4.18.42）— GitHub：反映 2026 年社区 NTQQ 协议端版本基线与维护状态。
- mcp-qzone-safe — Glama（2026-11）：记录 NapCat 停更背景及 QQ 空间写操作在白名单、限频、去重维度的防风控实践。

---

## 附：Gemini 的原话（Task 首次回答）

> 我已完成对 whale-onebot 完整源码的逐层审计，并结合 2026 年 NTQQ 安全加固与社区保号实践整理了按 P0–P3 优先级排序的防风控改良报告。你现有的免注入直载 wrapper.node 与被动保活方向非常正确，但目前存在 3 处 P0 设备环境穿帮（LD_PRELOAD / WHALE_* 环境变量明文暴露、x86_64 机器报 arm64 内核串、桌面协议票据配 Android Mobile UA）以及 3 项 P1 行为缺口（默认 80/分与 500/时的超高发信配额且无全局桶、人类化默认关闭、只发不读且 7×24 前台在线）。报告中按「四层暴露面」给出具体修复文件、代码级落地建议与 2–3 天可完成的前 5 项路线图。
>
> 如果你准备先落地 P0-1 到 P0-3（例如改造 src/native/device-identity.c 清理环境变量与过滤 /proc/self/maps、按架构区分内核串，或修改 src/bridge/web-cgi.mjs 的桌面 UA 与 config-legacy.js 默认限频），告诉我你想先改哪一块，我可以直接帮你写出对应的代码补丁。

（Gemini 另生成了一份 Canvas HTML 详细报告，见上方分享链接。）
