# 独立协议端 `whale-onebot-protocol` 与第三方框架接入

`whale-onebot-protocol`（`v1.1.5`）是与 NapCat / SnowLuma 同性质的独立 OneBot 11 协议端，以 **Node 24 SEA 单可执行文件**分发，不捆绑内置 AI 机器人核心，完整支持标准 OneBot 11 及非 Hook 常用动作（群表情回应 `set_group_reaction`、语音转文字 `get_ptt_text`/`get_record_text`、合并转发只读解包、群公告/搜索/媒体分路）。

## 三平台单可执行文件

- `whale-onebot-protocol-1.1.5-win-x64.exe`
- `whale-onebot-protocol-1.1.5-linux-x64`
- `whale-onebot-protocol-1.1.5-linux-arm64`

## 常用命令

```bash
# 查看版本与 SEA 运行形态
./whale-onebot-protocol-1.1.5-linux-x64 --version

# 首次自动免 root/免安装获取官方 QQ 运行时
./whale-onebot-protocol-1.1.5-linux-x64 qq-install

# 按需获取单张二维码登录（绝不自动循环刷码），开放 HTTP + 正向 WS + 反向 WS
./whale-onebot-protocol-1.1.5-linux-x64 serve \
  --qr \
  --port 3000 \
  --ws-port 3001 \
  --token your_secure_token_16chars \
  --reverse-ws ws://127.0.0.1:8080/onebot/v11/ws

# 已有本机凭据时按需触发一次免扫码快登（如返回 140022015 则改用 --qr）
./whale-onebot-protocol-1.1.5-linux-x64 serve --quick-login --port 3000 --ws-port 3001
```

## 稳定性与取证特性（对齐 1.3.32 协议层）

- **终止路径分离**：严格区分 `local.ticket_rule`（120s 连续窗口 + 180s 无入站触发本地票据保护并退出 42，不注销旧凭据）与 `native.lifecycle`（原生明确下线通知），不自动循环重登。
- **行为取证与冷启动预热**：内置 60 分钟动作/原生拒绝/FD 取证与 48h 冷启动阶梯限速，掉线时自动落盘 `forensics-latest.json`。

## 对接 NoneBot2 / Koishi

- **NoneBot2**：在 `.env` 配置 `ONEBOT_ACCESS_TOKEN`，启动协议端时指定 `--reverse-ws ws://127.0.0.1:8080/onebot/v11/ws --token <token>`。
- **Koishi**：在 `adapter-onebot` 选择 `ws` 或 `ws-reverse`，填入对应地址与 `token`。
- **HTTP 调用**：统一 `POST /` + JSON `{"action":"get_version_info","params":{},"echo":"1"}`，带请求头 `Authorization: Bearer <token>`。
