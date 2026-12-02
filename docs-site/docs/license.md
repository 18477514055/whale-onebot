# 开源许可证（分层声明）与零腾讯二进制声明

## 分层许可证说明

1. **原创源码自全仓开源版起采用 `AGPL-3.0-only`**：
   自独立协议端 `v1.0.0`、Linux/Windows/桌面壳 `v1.3.0`、Android 壳 `v1.2.32` 起，本仓库的原创源码按根目录 `LICENSE`（GNU Affero General Public License v3.0）发布。允许自由使用、修改与商业化部署，但任何通过分发或网络交互提供修改版本的行为均须遵循 AGPL-3.0 公开相应源码修改。
2. **既往已发布版本仍按原 MIT 有效**：
   在全仓开源许可切换前已公开发布的 `v1.2.31` 及更早版本和历史提交，仍按发布当时的 MIT 许可证持续有效。
3. **上游与第三方组件保留原许可证**：
   内置机器人核心 `input/agent-app/` 中衍生自 `sakurawwwxh/qq-agent-plus`（基线 `v0.9.13 / 4488db7`）与 `K0nd1us/QQ-agent` 的部分继续完整保留其原 MIT 许可证与版权声明；`ws`（MIT）、`sharp`（Apache-2.0 / LGPL-3.0）等依赖各自受原上游协议约束。详见仓库根目录 `THIRD_PARTY_NOTICES.md`。

## 零腾讯二进制分发原则

- 本仓库源码、GitHub Releases 产物、Node 24 SEA 单可执行文件与 Docker 镜像**均不包含**任何腾讯官方客户端二进制（如 `wrapper.node`、`QQNT.dll`、官方 `.deb`/`.exe` 安装包）。
- 协议端仅包含本工程原创的 N-API 宿主适配代码与公开接口调用逻辑；用户需自行从腾讯官网获取官方客户端或通过内置工具在本地隔离下载解包。
