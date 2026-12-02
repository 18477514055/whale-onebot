# 独立协议端 `whale-onebot-protocol` 与第三方框架接入

`whale-onebot-protocol`（`v1.0.0`）是与 NapCat / SnowLuma 同性质的独立 OneBot 11 协议端，以 **Node 24 SEA 单可执行文件**分发，不捆绑内置 AI 机器人核心。

## 支持的三平台单可执行文件

- `whale-onebot-protocol-1.0.0-win-x64.exe`
- `whale-onebot-protocol-1.0.0-linux-x64`
- `whale-onebot-protocol-1.0.0-linux-arm64`

## 常用命令

```bash
# 查看版本与 SEA 运行形态
./whale-onebot-protocol-1.0.0-linux-x64 --version

# 首次自动免 root/免安装获取官方 QQ 运行时
./whale-onebot-protocol-1.0.0-linux-x64 qq-install

# 正常启动并按需获取登录二维码，同时开放 HTTP + 正向 WS + 反向 WS
./whale-onebot-protocol-1.0.0-linux-x64 serve \
  --qr \
  --port 3000 \
  --ws-port 3001 \
  --token your_secure_token_16chars \
  --reverse-ws ws://127.0.0.1:8080/onebot/v11/ws
```

## 对接 NoneBot2（反向 WebSocket）

在 NoneBot2 `.env` 中配置：

```ini
DRIVER=~fastapi+~websockets
HOST=127.0.0.1
PORT=8080
ONEBOT_ACCESS_TOKEN=your_secure_token_16chars
```

然后启动 `whale-onebot-protocol` 并传入 `--reverse-ws ws://127.0.0.1:8080/onebot/v11/ws --token your_secure_token_16chars`。

## 对接 Koishi（`adapter-onebot`）

在 Koishi 插件 `adapter-onebot` 中选择 `ws-reverse` 或 `ws`，填写相同端口与 `token` 即可直连全部 130 个标准 OneBot 11 action。

## HTTP 调用约定

- 统一使用 `POST /` + JSON 请求体 `{"action": "get_version_info", "params": {}, "echo": "1"}`，携带请求头 `Authorization: Bearer <token>`。
