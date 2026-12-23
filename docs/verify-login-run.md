# 跨日核对一次 QQ 登录：24 小时 / 7 天

这是一个只读、离线的本地检查器。**退出码 0 只表示同一次登录的本地采样链覆盖了指定时长。** 它不证明平台始终在线、账号相同、群聊负载足够或对端收到消息。实际验收还要核对设备、实例、账号和自然业务人证。背景见[监测字段说明](monitoring-evidence.md)。

## 输入和命令

### 可选：对正在运行的 Android Debug 做一次只读快照

```powershell
node scripts/check-android-login.mjs --device SERIAL
node scripts/check-android-login.mjs --device SERIAL --hours 168 --json
```

将 `SERIAL` 换成已连接并授权的专用测试设备标识。此入口需要 ADB，限定 `com.whaleonebot` Debug；不调用 OneBot，不唤醒或重启设备，不写手机，不自动执行任何后续动作。按设备时间、登录标记和容器代次只读事件、流量和业务轨的有限前缀，在内存中核对；不读取账号配置或聊天库。每文件最多 256 MiB，合计最多 1.5 GiB。快照不是跨文件原子事务，不能替代正式留档。

- `recent_samples`（退出码 0）：有较近的同段认证采样，不代表达到 24h 或 168h；时长另看 `targetCovered`。`native_end_recorded`（1）：原生生命周期终态与标记结束时间吻合。`local_stop_recorded`（1）：本地票据规则的结束记录与标记吻合，不是平台下线通知。`review_needed`（1）：会话错误待核、缺测、来源或时钟待核等。`no_login_segment`（1）：该启动只有空登录标记，不回退到上一段，且不输出业务汇总。读取过程中换版、换段、发生截断等报 2，不复用上次结果。
- 1.3.18 起，登录采样同时保留本地 `authenticated` 和 `ticketPending`，不把任一字段当作平台判定。命令的 `--json` 输出首个会话错误、待核样本数及最后收发时间；旧记录如无显式待核字段，按同段错误后是否有更新的收发记录复算。`covered` 仍是本地连续采样的时间指标。
- `minutes` 汇总至最后一条连续采样之前已结束的 QQ 分钟，可能含部分窗口；有重叠则不求和。`recent` 最多列四个刻钟，检查同核心的 15 个分钟、关键计数与分位数，群数只取聚合值。`protocol` 和 `core` 的统计止于 `resourcesThrough`，受 `--hours` 限制。跨版本比较应先固定相同的观察区间。
- 正式验收请继续使用下面的离线入口。一次性的手机快照没有导出索引、完整的故障原文或人证。

### 正式验收：单次登录匿名 ZIP 或本地目录

推荐从手机「在线台账」导出**单次登录**匿名 ZIP，或选择从登录前到目标时长后的自定义时间范围；至少等目标后的下一次采样落盘。滚动的「最近 24 小时」或「最近 7 天」很容易恰好裁掉 `LOGIN_OK` 或最后一条样本。一次只用一个实例、一个包；包内别名不跨包关联。脚本不连接手机、不发消息、不上传，也不改动原件。

在仓库根目录使用 Node.js 24+，无须安装 npm 依赖。以下路径仅为示例：

```powershell
node scripts/verify-login-run.mjs "D:\audit\evidence.zip"
node scripts/verify-login-run.mjs "D:\audit\unpacked" --hours 168 --json
node scripts/verify-login-run.mjs "D:\audit\health" --hours 24 --run 1
node --test test/verify-login-run.test.mjs
```

- 默认 24 小时。列出所有候选段，默认选文件顺序中最后一个 `LOGIN_OK`，**不会挑最长的替代**。`--run N` 选第 N 段（从 1 起），只对所选段详列业务和资源。`--hours` 仅接受 `24` 或 `168`。`--json` 输出一个 JSON 对象，时间为 Unix 毫秒；普通文本时间为 UTC，`—` 或 `null` 表示无数据。
- `0`：所选段本地采样覆盖目标；`1`：未证明覆盖（包括没有起点、证据不足、未到时长）；`2`：参数、输入、压缩格式、大小或读取异常。错误输出不包含原始路径、标识、行内容和异常栈。报告只输出固定字段、枚举和数字，时间及负载仍可能敏感，分享前请复核。
- 解压后请传含 `index.json`、`gaps.jsonl`、`health/` 的**根目录**。直接传 `health/` 当作原始目录处理，没有索引时不能审查导出范围、缺失清单或过滤损失。原始数据仅限本地静态副本，勿随报告附送。保留 `events-YYYYMMDD.jsonl`、`traffic-YYYYMMDD.jsonl`、`flow-YYYYMMDD.jsonl` 和 `annotations.jsonl` 原名；不递归找其他来源，不读缓存、日志、配置或聊天库。

## 先看登录，再看业务

1. **登录起点**：仅事件轨中的 `src=container`、`domain=qq_auth`（或明确 QQ 且未标 domain）、`source=native.login`、`evidence=observed` 的 `LOGIN_OK`，须有登录段、容器代次、墙钟和单调时间。真实容器通常没有 `platform`，明确非 QQ 的记录排除。`ONEBOT_READY` 的来源是 `local.protocol`，另列 `readyAt`，不拿业务段或就绪时间起算。
2. **同段连续性**：按日期文件及文件内追加顺序，不按墙钟重排。只接受同容器代次、同登录段、实测且 `source=local.lifecycle`、`snapshot.authenticated=true` 的 `LOGIN_SAMPLE`。墙钟和单调时钟都须递增，双方有 `seq` 时也须递增。两种时差及自报 `snapshot.intervalMs` 各自须在 `(0,120000]` 毫秒；自报与墙钟差异超过 5 秒按不一致待核（本工具为写入时差保留的容差，非平台超时值）。身份字段若存在，检查同字段是否变更；当前原生轨通常没有账号，需人工确认。
3. **何处停止**：`sample_gap`、`interval_mismatch`、`clock_or_sequence_order`、缺证据、换代次/段/身份或重新登录等均截断，不跳过缺口续算。`KICKED_OFFLINE`、`TOKEN_EXPIRED` 是事件轨终止记录；`endSource` 区分 `native.lifecycle`、`local.ticket_rule`、`local.lifecycle`，未知则空，不从名称推断原因。`LOGIN_OBSERVATION_END` 仅表示观测结束。终点优先用 `observedAt`；早于已计采样、晚于记录时刻等冲突需核实。遇到后续新登录按新段独立计。
4. **实际覆盖**：`through` 是最后一条连续采样的时间（无样本时为起点），`coveredMs` 取墙钟、单调时长较小值。`targetSampleAt` 是首次两钟均达目标的采样时刻。终止、导出时刻、电脑当前时间均不补时。`unclosed` 不证明仍在线；`tailGap` 表示最后采样至终点或索引末尾超过 120 秒。已覆盖的早期窗口与其后缺测分开看；`covered` 还检查证据损失和时间冲突。
5. **先查质量**：`quality` 中 `eventLoss`、`businessLoss` 为对应轨的缺口提示计数（含索引异常、坏行、缺文件、整行过滤等，非丢失事件数）。包内事件轨缺口无法安全定位到具体时段，保守将整个输入的时长结论留待核对；业务轨损失不改变时长。缺 `gaps.jsonl` 的索引包也待核。只过滤字段或终态风险文本不等于丢行，另计 `filtered`。无起点的采样不单独计时。
6. **负载与交付**：业务区间止于目标、最后有效采样和可用停止时间中的最早者。只取明确 `platform=qq/QQ`、`src=agent`、同段且不为 `time_only` 的完整落入区间的 `FLOW_15M` 桶，不拆跨边界的桶。列出每窗 `effective`、窗口内去重群数、分钟有效量的峰值和 p50/p95/p99；无硬性消息门槛。整 15 分钟且连接覆盖全程、关键统计齐备、无 `partial`、未决、丢弃、写错或重叠才计入 `totals`；不完整窗仍逐条显示。`withoutCompleteWindowMs` 是区间内这些完整桶未覆盖的时间，可能包含首尾不满窗，不能当作离线时间。
7. **按阶段取证**：`totals` 各字段独立给出有值窗口数 `n` 和 `sum`；无样本不是 0。较早群消息仅记录、较早直接消息、历史读取和表情读取/跳过/错误也分别列出。提交、协议返回、拒绝、获得消息 ID 次数、回显互不替代。`annotations` 仅统计有明确 QQ 同段和时间的收到／未见标注行；当前手机常只写事故键，这些人证列为 `unlinked` 待人工回查。标注行数不是独立交付数，冲突不互相抵消，`delivery` 始终需人工核验。
8. **资源趋势**：`protocol` 取同容器代次、同段 `TRAFFIC_MINUTE`，`core` 取同段 QQ `FLOW_MINUTE`，按核心自己的代次分开，不强求核心与协议 `bootId` 相同。给出观测行数、部分行数和每项可用数、首末值及极值；缺字段不填零。包括 RSS、堆、FD、memfd、磁盘余量、循环采样、CPU、队列状态年龄、延迟任务和入站等待等。峰值或累计计数不跨进程相加，资源增长本身不证明泄漏。

## 读取边界与离线验证

只支持本机导出的 v1 普通单卷 ZIP（STORE 或 DEFLATE，无加密、ZIP64、归档注释）。按中央目录只解压所需条目到内存，验证所读条目的长度与 CRC32，不落地解包；这不是签名或来源真实性检查。ZIP 文件和单个待读文件各限 256 MiB，索引限 4 MiB，待读文件合计 1.5 GiB，单行 256 KiB；最多 4096 个 ZIP 条目、4096 个候选段、4096 个业务窗口和每类 1024 个进程代次。超限请重新导出合适区间，不能将多个短包拼成一次长测。

离线测试用临时合成样本检查跨日、缺口、重登、终态、平台隔离、匿名 ZIP、重叠窗口、缺字段及错误脱敏。它验证的是检查器，而非任何真实设备的 24 小时或 7 天表现。
