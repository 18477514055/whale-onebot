# 四端快速开始

> 所有发行包均内置精准 Node.js v24.20.0 与自研原生扩展，**无需在宿主机安装 Node.js**，且**不包含任何腾讯二进制**。

## 1. Linux（x86_64 / arm64）自包含包

```bash
tar -xzf whale-onebot-linux-x64-1.3.0.tar.gz
cd whale-onebot-linux-x64-1.3.0

# 1. 运行 5 项健康自检
./bin/whale doctor

# 2. 从官方源免 root 下载解包 QQ 运行时（或通过 --deb 导入本地 .deb）
./bin/whale qq-install

# 3. 启动宿主管家（或执行 ./install.sh 安装 systemd --user 常驻服务）
./bin/whale daemon

# 4. 在另一终端启动内置核心与 QQ，并拉取终端二维码
./bin/whale start --role all
./bin/whale qr --request
```

## 2. Docker（纯无头，无需 X11 / Xvfb）

```bash
docker compose up -d

# 健康探针
curl http://127.0.0.1:41909/healthz

# 启动并获取终端二维码
docker exec whale-onebot whale start --role all
docker exec whale-onebot whale qr --request
```

## 3. Windows x64（免安装自包含包 / 桌面双角色）

- **命令行自包含包**：解压 `whale-onebot-win-x64-1.3.0.zip`：

```powershell
.\bin\whale.cmd doctor
# 若本机未安装 QQNT，可执行免安装官方 exe 解包（已安装正版 QQNT 会自动零拷贝复用）
.\bin\whale.cmd qq-install
.\start-whale.cmd
```

- **Electron 桌面双角色控制台**：直接运行 `Whale-OneBot-1.3.0-win-x64-portable.exe`，可同时在本机跑机器人并多页并控手机/服务器。

## 4. Android arm64

下载最新 `WhaleOneBot-v1.2.31-release.apk` 安装，按内置线性向导完成体检、建档、模型 Key 配置与登录即可。
