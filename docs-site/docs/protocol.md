# 独立协议端 `whale-onebot-protocol` 与第三方框架接入

`whale-onebot-protocol` 是独立 OneBot 11 协议端，以 **Node 24 SEA 单可执行文件**分发，不捆绑内置 AI 机器人核心。以下是源码 1.1.6 的构建示例，不是已发布资产清单。

## 三平台单可执行文件

- `whale-onebot-protocol-1.1.6-win-x64.exe`
- `whale-onebot-protocol-1.1.6-linux-x64`
- `whale-onebot-protocol-1.1.6-linux-arm64`

## 常用命令

```bash
# 查看版本与 SEA 运行形态
./whale-onebot-protocol-1.1.6-linux-x64 --version

# 首次自动免 root/免安装获取官方 QQ 运行时
./whale-onebot-protocol-1.1.6-linux-x64 qq-install

# 按需获取单张二维码登录（绝不自动循环刷码），开放 HTTP + 正向 WS + 反向 WS
./whale-onebot-protocol-1.1.6-linux-x64 serve \
  --qr \
  --port 3000 \
  --ws-port 3001 \
  --token your_secure_token_16chars \
  --reverse-ws ws://127.0.0.1:8080/onebot/v11/ws

# 已有本机凭据时按需触发一次免扫码快登（如返回 140022015 则改用 --qr）
./whale-onebot-protocol-1.1.6-linux-x64 serve --quick-login --port 3000 --ws-port 3001
```

## 稳定性与取证特性

- **终止路径分离**：`local.ticket_rule` 要求同一回调来源至少 3 次票据错误，相邻间隔和最后一次错误距判定均不超过 120 秒，持续至少 180 秒且入站静默至少 180 秒。成功出站或消息入站会清零错误序列。`native.lifecycle` 指原生明确下线通知。退出码 42 本身不代表平台给出的原因。
- **行为取证与冷启动预热**：内置 60 分钟动作/原生拒绝/FD 取证与 48h 冷启动阶梯限速，掉线时自动落盘 `forensics-latest.json`。

## 对接 NoneBot2 / Koishi

- **NoneBot2**：在 `.env` 配置 `ONEBOT_ACCESS_TOKEN`，启动协议端时指定 `--reverse-ws ws://127.0.0.1:8080/onebot/v11/ws --token <token>`。
- **Koishi**：在 `adapter-onebot` 选择 `ws` 或 `ws-reverse`，填入对应地址与 `token`。
- **HTTP 调用**：统一 `POST /` + JSON `{"action":"get_version_info","params":{},"echo":"1"}`，带请求头 `Authorization: Bearer <token>`。
