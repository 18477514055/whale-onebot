# 协议端接口文档（OneBot 11）

> 写给**要把自己的机器人接进来的人**。看完这篇你应该能：连上它、发一条消息、收到消息、
> 知道哪些动作能用、失败时拿到什么结果。想看产品怎么用，回 [README](../README.md)。

## 1. 它是什么

一个 **OneBot 11 服务端**：你的机器人是**客户端**，通过 HTTP 或 WebSocket 调它、从它收事件。
它自己不管人格、不管记忆、不管该不该回复 —— 那些是你机器人的事。

## 2. 连接

| 项 | 值 |
|---|---|
| 监听地址 | 默认 `127.0.0.1:13800`（`WHALE_ONEBOT_PORT` 可改） |
| 鉴权 | 所有请求带 `Authorization: Bearer <令牌>`；令牌由 `WHALE_ONEBOT_TOKEN` 给，长度至少 16 |
| HTTP 动作 | `POST /{action}`，body 是参数对象；或 `POST /`，body 是 `{action, params, echo}` |
| 正向 WS | `/` 通用、`/api` 只发动作、`/event` 只收事件（前缀可用 `WHALE_ONEBOT_WS_PATH` 改） |
| 反向 WS | 见下节 |

**必读的一条**：动作请用 `POST`。用路径式 GET 调写类动作会得到 `1400`，别把"路径里写了 action 名"当成调通了。

## 3. 响应格式

```json
{ "status": "ok", "retcode": 0, "data": { "message_id": 795087261 }, "echo": "你传的 echo" }
```

| retcode | HTTP | 含义 |
|---:|---:|---|
| `0` | 200 | 协议返回 OK；发送时另查消息 ID 与回执标记，不代表收件人已收到 |
| `1400` | 400 | 参数不对 / 请求形状不对 |
| `1403` | 403 | 没有权限（只读模式、非管理者动作等） |
| `1404` | 404 | 数据取不到 / 桥接不可用 |
| `1429` | 429 | 操作繁忙或被限流，以当次返回为准 |
| `1500` | 500 | 操作异常；具体原因以对应来源记录为准 |
| `1502` | 502 | 请求未完成；也可能出现在媒体准备阶段 |
| `1503` | 503 | **动作没有被提交**：可以安全重试 |
| `1504` | 504 | 结果未知：**不要自动重试**（可能已经生效） |

`1503` / `1504` 的区别很重要：前者确定没发生，后者不确定。发送类动作要特别注意 —— 见第 6 节。

## 4. 收事件

标准 OneBot 11 事件，`post_type` 分四类：

| post_type | 说明 |
|---|---|
| `message` | 收到消息；`message_type` 为 `group` / `private` / `discuss` |
| `message_sent` | **自己发出的**消息回显（用来对账） |
| `notice` | 群成员变动、撤回、戳一戳、禁言等 |
| `meta_event` | 生命周期与心跳 |

`message` 里的消息段与标准一致：`text` / `at` / `reply` / `image` / `record` / `video` / `file` /
`face` / `json` / `forward`，另有本实现的两个扩展段：

- `qq_graytip`：群里的灰条（只透出 `busi_id`，不带正文）；
- `qq_unknown`：暂时解析不了的元素，带 `element_type`（看到它就说明有元素没映射，值得提 issue）。

## 5. 支持哪些动作

`get_supported_actions` 返回当前实例的真实清单。按用途分组：

| 组 | 动作 |
|---|---|
| 元信息 | `get_login_info` `get_status` `get_version_info` `get_supported_actions` |
| 发消息 | `send_msg` `send_private_msg` `send_group_msg` `send_group_forward_msg` `send_private_forward_msg` `send_forward_msg` |
| 消息操作 | `delete_msg` `get_msg` `get_forward_msg` `mark_msg_as_read` `mark_group_msg_as_read` `mark_private_msg_as_read` `set_msg_emoji_like` `get_msg_emoji_likes` |
| 拍一拍 | 接收 `notify/poke` 通知；内置原生桥默认不提供发送 |
| 历史 | `get_group_msg_history` `get_friend_msg_history` |
| 好友/群信息 | `get_friend_list` `get_group_list` `get_group_info` `get_group_member_list` `get_group_member_info` `get_stranger_info` `get_group_honor_info` |
| 群管理 | `set_group_kick` `set_group_ban` `set_group_admin` `set_group_card` `set_group_name` `set_group_whole_ban` `set_group_leave` |
| 群文件 | `get_group_root_files` `get_group_files_by_folder` `upload_group_file` `delete_group_file` `move_group_file` |
| 请求处理 | `set_friend_add_request` `set_group_add_request` |
| 媒体 | `get_image` `get_record` `get_message_images` `get_message_videos` `fetch_ptt_text` `get_ptt_text` `get_record_text` `upload_private_file` |
| 其他 | `send_like` `set_qq_profile` `set_self_longnick` `clean_cache` `set_restart` |

**关于群名**：部分 QQ 版本上原生回调不触发，`get_group_list` / `get_group_info` 可能返回空或 `1502`。
仅凭空结果或 `1502` 不能定位失败原因。可核对当次查询和本地群名缓存。

### 5.1 拍一拍、已读和引用转发

- `send_poke`、`group_poke`、`friend_poke` 保留名称和参数解析，但内置原生桥默认从 `get_supported_actions` 撤下，合法请求在通常可写状态返回 `1404`。接收通知不依赖发送能力。`sendNudge` 方法存在并不代表对方能看到。旧版 `0 + null` 也可能是未确认，不据此补拍或写入可见回复。
- 仅实验宿主的发送契约：统一入口按 `group_id` 区分群私，`user_id` 必填，`target_id` 只能校验同一人。调用前 UID 映射超时 `1502`，明确拒绝 `1500`，提交后无有效确认 `1504` 且不重试；明确原生成功也不等于对方可见。
- **读取合并记录**用 `get_forward_msg`，传接收事件的 `forward.data.id`（本会话 `fwd_…`）或外层的 `message_id`，二选一。不要用内层号或裸资源号代替。原生回读可能被拒，历史上有内层 `result=5` 的实测。协议原生结果是 `message:[{type:'node',data:{nickname,user_id,content}}]`；部分适配器提供 `messages:[{sender,message}]`。内置工具 `read_forward` 使用外层消息号，区分节点、空列表、冷却、回读失败、截断和卡片预览。预览不是全文。内层消息不获得新的可操作 ID。
- 已读保留单参数形式。传本会话正整数 `message_id` 时，`mark_msg_as_read` 可附 `target_id`，群、私专用名分别可附 `group_id`、`user_id`。附加值只核对原会话，不用于改选目标；私聊额外校验 UID 映射。会话不符报 `1400`，消息失效或缺少映射能力报 `1404`。
- 三个 `send_*forward_msg` 入口均接受 `message` 或 `messages`，只能选一个，例如 `{"group_id":20001,"message":[{"type":"node","data":{"id":42}}]}`。只支持一个明确目的地、1–100 条同源的已索引消息引用，不支持自定义节点、裸资源号或只上传。`get_forward_msg` 的读取契约不变。

### 5.2 群回应、语音、历史和媒体

- `can_send_image` 与 `can_send_record` 的 `yes` 是本地写权限、消息提交路径和媒体构建依赖的检查，不发探测消息。只读、不可写、缺少必要依赖或旧桥没有返回能力信息时为 `false`。不验证具体文件、目标会话或对端展示。
- `get_group_notice`、`get_group_system_msg`、`get_ai_characters`、`ocr_image` 要求可识别的列表。空数组可以成立；拒绝和缺字段不能解读成“没有任何结果”。`get_group_system_msg` 的 `count` 缺省 20，范围 1–200；不因失败切换签名重试。`del_group_notice` 只在依赖齐备时声明。
- `_get_group_notice`：传 `group_id`，同一原生公告列表的文本兼容接口，返回数组而非 `{notices}`。每项含 `message.text`，有值时附 `notice_id`、`sender_id`、`publish_time`，不承诺图片或新成员设置，不返回原始对象。没有文字不等于没有公告。
- `search_local_msgs`：`keyword` 为去掉首尾空白的 1–200 字符，`count` 默认 20，范围 1–100。带 `group_id` 或 `user_id` 时二选一，只筛选该会话最近一页的文字，返回 `{messages,total}`；`total` 不是全部历史命中数。仅两者都省略时使用独立全局服务，返回 `{results}`。两条路径互不回落；缺能力 1404，原生拒绝 1500，回包异常 1502。
- `get_message_images`、`get_message_videos` 读取途中如果原索引被淘汰或内容改变，终止并在本地诊断记录 `mediaIndexChanged`（1503）；连接切换或取消另记 `mediaCancelled`。旧版 `mediaCancelled` 不足以区分两者。`read_image_text` 是核心工具，只将首张图的有效内联图片交给 `ocr_image`，不把群里提供的文件名作为本地路径。

下列 `message_id` 使用本次连接索引里的正整数，不是原生 `msgId`，也不是其他协议端生成的 ID。示例中的 `42` 要换成实际消息号。先用 `get_supported_actions` 核对当前桥的能力。

- `set_group_reaction`：`{"message_id":42,"group_id":20001,"code":"128077","is_set":true}`。可省群号，给出时必须和消息所在群一致；`is_set` 缺省为 `true`，`false` 取消。通过同一条 `set_msg_emoji_like` 写入路径复查序号，共用轻状态限额。成功 `data:null`。
- `get_ptt_text`、`get_record_text`：`{"message_id":42}`，与 `fetch_ptt_text` 共用同一语音段的识别任务，返回 `{"text":"…"}`。不是按文件名获取音频。
- `get_group_msg_history` / `get_friend_msg_history`：分别给 `group_id` / `user_id`。`count` 为 1–100，默认 20。可用 `message_id` 代替 `message_seq` 锚定本会话消息，例如 `{"group_id":20001,"message_id":42,"count":20,"reverse_order":true}`。仅查锚点及以前的范围，不保证返回页包含锚点；按序号升序返回 `messages`。省略游标或单独给 `message_id:0` 取最新页。只在非零 `message_id` 下可显式给 `reverse_order:true`，不支持向更新方向翻页。双游标或未支持的方向报 `1400`；跨会话、索引淘汰或 `message_seq` 不唯一报 `1404`，不回退到最新页。
- `get_message_images`：`{"message_id":42}`，显式取图允许补取原生资源，返回图像段数组。`data.url` 可能是 `base64://…` 或链接；有 `data.path` 时只在同一文件系统使用。普通 `get_msg` 不会为了已有合规链接额外下载。链接存在不等于下载成功。
- `get_message_videos`：`{"message_id":42}`，返回 `{"videos":[{"file":"clip.mp4","path":"…"}],"total":1}`。路径在协议端本机，不等于视频已成功解码。无视频、原消息不可核验或能力缺失可报 `1404`；有视频但全部落盘失败报 `1502`。安卓监测 `MEDIA_READ_RESULT` 区分索引、回读、传输及返回形态，不记录媒体地址或消息号。

## 6. 发送语义（接自己的机器人时最该看的一节）

- **分开核对提交、协议返回、消息 ID、回显和对端可见性**。有 ID 只说明拿到了可引用的 ID。
- 发送结果未确认时，协议可能返回 `retcode: 0`、`data.message_id: null`、`data.accepted_without_receipt: true`。此时没有送达结论，不要自动补发。
- 同一次操作可以同时出现内部 `OUTBOUND_FAIL` 和接口 `OUTBOUND_RESULT`。核对同代次的 `operationId`，不要把内部观测码当成接口最终返回，也不要重复计数。详见[监测与证据导出](monitoring-evidence.md)。

## 7. 部署（三行）

```bash
npm ci --ignore-scripts --include=optional
export WHALE_ONEBOT_TOKEN=$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")
node src/cli.mjs
```

环境变量：

| 变量 | 作用 |
|---|---|
| `WHALE_ONEBOT_TOKEN` | 必填，Bearer 令牌（≥16 字符） |
| `WHALE_ONEBOT_PORT` | HTTP 端口，默认 13800 |
| `WHALE_ONEBOT_WS_PATH` | WS 路径前缀 |
| `WHALE_DEBUG_ELEMENTS` | 设 `1` 时打印元素形状（排查 @/引用/未知元素用，默认关） |

## 8. 兼容性与边界

- **接入方式**：使用 QQ 原生模块提供的 service / listener 契约。接入方式不能保证登录时长，也不说明某次下线的原因。
- 面向 **OneBot 11**；没有实现 OneBot 12 的差异部分。
- 动作是否真的生效取决于底层原生能力：群里拿不到的数据就是拿不到，会返回 `1404` / `1502`，不会编造。
- 只在本机回环上通信；要跨机接入，请自己在前面加反向代理并确保令牌不泄漏。
