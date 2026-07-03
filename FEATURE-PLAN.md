# pi-feishu 功能扩展需求文档

## 背景

pi-feishu（surenkid/pi-feishu）是一个 Pi 扩展，通过飞书 Bot API 将飞书作为聊天渠道控制 Pi。
当前缺少两个功能：

1. `groupMentionOnly` — 群聊中只有被 @ 时才回复（✅ 已实现）
2. `messageFields` — 可配置的飞书消息字段选择器，控制传给 Pi 的消息体中包含哪些字段

---

## 需求一：groupMentionOnly（✅ 已完成）

已实现并在 dev 分支提交。

---

## 需求二：messageFields — 可配置消息字段选择器

### 目标

增加一个配置项 `messageFields: string[]`，让用户可以指定飞书消息中的哪些字段要附加到传给 Pi 的消息前面。用户可以按需增删字段，灵活控制传给 LLM 的上下文内容。

### 字段列表

以下是在 pi-feishu 的飞书 SDK 事件中可获取的全部字段。部分字段需要额外 API 查询（标记为 ⚠️）。

| 配置值 | 含义 | 类型 | 能否直接获取 | pi-feishu-lark 是否有 |
|--------|------|------|-------------|---------------------|
| `message_id` | 消息 ID | string | ✅ | ✅ |
| `chat_id` | 聊天 ID | string | ✅ | ✅ |
| `chat_type` | 聊天类型 (p2p/group) | string | ✅ | ✅ |
| `message_type` | 消息类型 (text/post/image 等) | string | ✅ | ✅ (叫 msgType) |
| `content` | 消息体原始 JSON | string | ✅ | ✅ |
| `root_id` | 话题根消息 ID | string? | ✅ | ✅ |
| `parent_id` | 回复的父消息 ID | string? | ✅ | ✅ |
| `thread_id` | 话题 ID | string? | ✅ | ✅ |
| `create_time` | 消息创建时间 | string (时间戳) | ✅ | ❌ |
| `mentions` | @ 提及列表 | Array\n(含 name, open_id) | ✅ | ✅ |
| `sender_type` | 发送者类型 (user/app) | string | ✅ | ❌ (仅过滤用) |
| `sender_open_id` | 发送者的 open_id | string | ✅ | ✅ (叫 senderOpenId) |

### 关于 sender_name

⚠️ 飞书 SDK 的 `im.message.receive_v1` 事件的 `sender` 对象中**没有昵称字段**，只有 `sender_id`（open_id, user_id, union_id）。
mentions 中的 `name` 是**被 @ 的人的名字**，不是发送者的名字。
要获取发送者昵称，需要额外调用飞书联系人 API（`contact/v3/users/{user_id}` 或 `contact/v3/users/batch_get_id`），这会增加请求开销和延迟。
因此 `sender_name` 不纳入 `messageFields` 的可选项，除非用户明确要求通过额外 API 获取。

### 默认值

```
messageFields: ["message_id", "content", "root_id", "parent_id", "thread_id", "create_time", "mentions", "sender_open_id"]
```

### 空值裁剪规则

对于可选字段（root_id, parent_id, thread_id, mentions 等），如果值在飞书消息中不存在（为 undefined / null / []），则**不输出该字段名和值**。

具体规则：

| 原始类型 | 视为"空"的条件 | 行为 |
|---------|---------------|------|
| `string?` | `undefined` / `null` / `""` | 不输出该行 |
| `string[]` (mentions) | `undefined` / `null` / `[]` | 不输出该行 |
| `string` | 总是非空（如 message_id, chat_id） | 始终输出 |

### 输出格式

```
消息元数据：
- 消息 ID：om_abc123
- 聊天类型：group
- 发送者 open_id：ou_xxx
- 消息类型：post
- 话题根消息 ID：om_root_xxx
- 回复的父消息 ID：om_parent_xxx
- 话题 ID：omt_xxx
- 发送时间：2026-07-04T01:30:00.000Z
- @ 提及：张三, 李四

[原始消息文本内容]
```

### 配置来源（按优先级从高到低）

1. CLI 标志：`--feishu-message-fields`（逗号分隔，如 `message_id,content,chat_type`）
2. 环境变量：`FEISHU_MESSAGE_FIELDS=message_id,content,chat_type`
3. `settings.json` 中的 `feishu.messageFields` 字段

### 实现位置

在 `FeishuClient` 中新增方法 `buildMessageContext()`，在 `handleInboundMessage()` 中解析消息时调用。

### 字段中文名映射

```typescript
const FIELD_LABELS: Record<string, string> = {
  message_id: "消息 ID",
  chat_id: "聊天 ID",
  chat_type: "聊天类型",
  sender_type: "发送者类型",
  sender_open_id: "发送者 open_id",
  message_type: "消息类型",
  content: "消息体",
  create_time: "发送时间",
  root_id: "话题根消息 ID",
  parent_id: "回复的父消息 ID",
  thread_id: "话题 ID",
  mentions: "@ 提及",
};
```

英文标签用于 `domain: "lark"` 场景。
