# 多端快速开始

> 所有发行包均内置精准 Node.js v24.20.0 与自研原生扩展，**无需在宿主机安装 Node.js**，且**绝不包含任何腾讯二进制**（首次运行时按需免安装获取官方客户端）。

## 1. 电脑端唯一入口：桌面控制台（Windows / Linux）

在 [Releases](https://github.com/18477514055/whale-onebot/releases) 选择对应系统实际发布的桌面控制台。下文介绍当前源码功能；仓库版本号不代表安装包已经发布。

- **一键部署中心**：支持本机 Windows、本机 Linux、本机 WSL2、云服务器（SSH / 单行脚本）、局域网电脑（P2P 配对码）五类目标；
- **工作台**：事故分型监测中心、手动快登、21 组 422 项搜索与撤销配置、B 站五类写权限、全局模型库/扩展库及本机授权独立聊天室。不同客户端按实际支持的回执显示。

## 2. Linux（x86_64 / arm64）无头裸包

```bash
# VERSION 和 ARCH 填已获取包的版本和架构（x64 或 arm64）
tar -xzf "whale-onebot-linux-${ARCH}-${VERSION}.tar.gz"
cd "whale-onebot-linux-${ARCH}-${VERSION}"

# 1. 运行健康自检
./bin/whale doctor

# 2. 从官方源免 root 下载解包 QQ 运行时（或通过 --deb 导入本地 .deb）
./bin/whale qq-install

# 3. 启动宿主管家（或执行 ./install.sh 安装 systemd --user 常驻服务）
./bin/whale daemon

# 4. 另开终端建机。根据本机记录二选一，不要连跑两种登录命令
./bin/whale quickstart
./bin/whale qr --request
# 已有本机凭据时可按需尝试一次免扫码快登：
# ./bin/whale quick-login
# 离线复算登录段、终止路径与双轨分钟统计：
./bin/whale verify-run --hours 24
```

## 3. Docker（纯无头，无需 X11 / Xvfb）

```bash
docker compose up -d

# 健康探针
curl http://127.0.0.1:41909/healthz

# 获取带 Token 免密控制台链接
docker exec whale-onebot whale auth-url

# 启动并按需获取终端二维码或复算监测轨
docker exec whale-onebot whale start --role all
docker exec whale-onebot whale qr --request
docker exec whale-onebot whale verify-run
```

## 4. Windows x64 命令行自包含包

解压 `whale-onebot-win-x64-<版本>.zip`：

```powershell
.\bin\whale.cmd doctor
.\bin\whale.cmd qq-install
.\start-whale.cmd
```

## 5. Android arm64

安装已发布的签名 APK，按内置引导完成体检、内置环境与核心就绪、模型库/扩展库配置及多平台上线。
