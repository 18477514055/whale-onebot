# Whale OneBot `v1.3.11`（桌面控制台 · Linux 壳 · Windows 壳 · Docker）发布说明

> 发布单元：P14 第 7 / 8 / 9 / 10 单元（Linux 壳 ×2、Windows 壳、桌面控制台 Win+Linux、Docker 镜像）
> tag：`shell-desktop-v1.3.11` / `shell-linux-v1.3.11` / `shell-windows-v1.3.11` / `ghcr.io/18477514055/whale-onebot:1.3.11`

---

## 一、这一版改了什么

**主题：同步 `container-bot.mjs` 内置运行端依赖相对软链兜底与异常退出 stderr 诊断日志，保持全端壳版本一致。**

- 同步随壳内嵌的 `android/container-bot.mjs` 改进：`startAgent()` 启动前自动用相对路径补齐 `node_modules` 软链（不覆盖已有真实目录、自动修复悬空坏链，并兜底 `package.json`）；运行端异常退出时将 `agent-stderr.log` 最后 12 行摘要写入主日志与健康事件。
- 同步更新桌面控制台、Linux/Windows 自包含裸包、`ssh-deployer.mjs`、`Dockerfile` 与 `docker-compose.yml` 版本号至 `1.3.11`（桌面端内嵌核心仍为 `1.2.43`，电脑视图索引延续 `shell-desktop-v1.3.10`）。

## 二、目前还没有验证过的（只列主要项）
- **Linux AppImage**：由 GitHub Actions Ubuntu runner 构建与签名，尚未在实体 Linux 桌面 GUI 环境中交互启动实测。
- **B 站写操作 / 抖音读侧**：需真实登录态在桌面端逐项验证。

---

*本版按 P11 发正式 Release。*
