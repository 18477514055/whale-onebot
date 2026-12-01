# GitHub 发行布局及干净手机验收

公开产品仓库：`18477514055/whale-onebot`。Git 跟踪可审阅的源码、构建脚本、文档、合成测试、依赖锁文件、许可与必要的第三方版权；不要把运行环境、ZIP、APK、签名私钥、账号、授权态、模型配置、聊天/知识库、工作台账、设备备份或本地绝对路径提交进 Git 历史。公开提交须从干净公开基线审核，不把本地工程历史整段推送。

## 下载从哪里来

每次发布都是**不可变 tag + 一个正式 Release**（没有预发布这一档），不把 `main` 分支的源码 ZIP 当安装包，也不用可变的 latest 下载地址标识具体版本。App 用自己内置的信任根 `core-release-pin.json` 校验下载文件。

**每个版本 Release 固定四件资产**（以 `v1.2.27` 为例）：

| 资产 | 消费者 | 规则 |
|---|---|---|
| `whale-onebot-<ver>.apk` | 新用户 / 升级 | 正式签名、非 debuggable；不使用新签名顶替老用户的升级链 |
| `bot-core-<ver>.zip` | 内置机器人核心 | 内含 `payload/` 目录与根 `manifest.json`（逐文件 SHA-256）；由 `scripts/pack-core.mjs` 生成 |
| `release-index.json` | App 安装器 | `schemaVersion: 2`；`releases[]` 为兼容旧 App 只增不改，`components{}` 按部件索引；`current` = `components.core[0].version`（**不是 App 版本**） |
| `SHA256SUMS` | 人工核对 | 上面三件的 SHA-256 清单 |

**滚动指针**单独放在 `core-channel-v1` 这个 Release 上（`channel.json`：RSA-3072 / `SHA256withRSA`、`sequence` 单调递增、180 天有效）。它的意义是：推出新索引时**不必重编已装的 APK** —— App 先用 pin 里的公钥验这个指针，再按指针指向去取索引。那个 Release 的标题写着「勿下载」，它是给程序读的，不是给人手动取的。

下载地址形态固定为 `https://github.com/18477514055/whale-onebot/releases/download/<tag>/<asset>`。不通过 Release 附件分发账号态、API Key 或任何测试设备数据。

> **历史说明**：`bot-qq-*.zip` / `bot-bilibili-*.zip` 这类「平台插件单独成包」的形态只出现在早期规划里，**从未实际发布**；当前插件信息随 `components.plugins` 走。`v1.1.0-rc.1` 是早期测试候选 tag，早已不再使用。

## 旧包及发布门禁

2026-11-20 只读检查：公开 v1.0.1 只有 `whale-onebot-release.apk` 和 `rootfs.tar.gz`，没有独立核心/插件。旧 rootfs 的 GitHub SHA-256 为 `2df2ccb1a844b265f6e382266459b677a7ea3cf346bf6e339fe2db61cebd67f4`；不将它用作新公共环境，不覆盖同名历史资产。见 [旧资产审计](release-audit.md)。若处理既有公开资产，应单独确认处置范围。

1. 用干净源码导出构建，扫描候选源码和最终各 ZIP。检查归档内容本身，不只扫描扩展名；确认无生产资料、未经许可的二进制或真实账户默认值。
2. 验目录→归档→逐文件 SHA、模块 ABI、实际端口/路径、目标 CPU 与依赖；测试错误摘要、下载中断、磁盘不足及不兼容版本不会污染已有实例。
3. 用原正式签名身份构建 non-debuggable APK，并保存本地 release 清单。签发和上传分开：发布测试版本前由操作者确认目标 tag、提交和附件列表。不要把密码贴在聊天或写进命令行。
4. 批准后从审核通过的公开源创建测试 Release，上传附件并从公开 URL 回读核验。未经批准不创建 tag、不推代码、不上传或删除远端资产。
5. 只用明确指定的干净手机，从公开 Release 安装；检查无预置机器人/登录态，按“首次下载环境及核心→创建两份实例→选空闲核心建机器人→两平台分别登录→备份并释放一个实例→另一实例数据和运行不变”验收。生产手机不作为干净安装替代品。
