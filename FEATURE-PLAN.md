# pi-feishu 功能扩展需求文档

## 背景

pi-feishu（surenkid/pi-feishu）是一个 Pi 扩展，通过飞书 Bot API 将飞书作为聊天渠道控制 Pi。
当前缺少两个功能：

1. `groupMentionOnly` — 群聊中只有被 @ 时才回复
2. 可配置的飞书消息字段选择器，控制传给 Pi 的消息体中包含哪些字段

以下参考了 AX1202/pi-feishu-lark 的实现进行分析。

---

## 需求一：groupMentionOnly

### 目标

增加一个配置项 `groupMentionOnly`，当为 `true` 时，在**群聊**(group chat)中，只有在 Bot 被 @ 的情况下才处理消息；私聊(p2p)不受影响，始终处理。

### 设计

#### 1. 配置项

在 `FeishuConfig` 类型中增加字段：

```typescript
export interface FeishuConfig {
  appId: string;
  appSecret: string;
  domain?: "feishu" | "lark";
  encryptKey?: string;
  verificationToken?: string;
  // 新增
  groupMentionOnly?: boolean;  // 默认 false
}
```

- `groupMentionOnly: true` — 群聊中只有被 @ 才回复
- `groupMentionOnly: false`（默认）— 群聊中所有消息都处理（当前行为）

#### 2. 配置来源（按优先级从高到低）

1. CLI 标志：`--feishu-group-mention-only`（`pi` CLI 标志）
2. 环境变量：`FEISHU_GROUP_MENTION_ONLY=1`
3. `settings.json` 中的 `feishu.groupMentionOnly` 字段

#### 3. 实现位置

在 `feishu-client.ts` 的 `handleInboundMessage()` 方法中（`FeishuClient` 类），在解析消息后检查：

```typescript
// 群聊 + groupMentionOnly → 检查是否被 @
if (chatType === "group" && config.groupMentionOnly) {
  if (!this.isMentioned(msg.mentions)) {
    _log(`Ignored (not mentioned): ${msg.message_id}`);
    return;
  }
}
```

需要新增 `isMentioned()` 方法，逻辑参考 pi-feishu-lark 的 `transport.ts`：

```typescript
private isMentioned(mentions?: FeishuMessageEvent["message"]["mentions"]): boolean {
  const list = mentions ?? [];
  if (!list.length) return false;
  if (!this.botOpenId) return true;  // botOpenId 未知时不判断
  return list.some(m => m.id.open_id === this.botOpenId || m.id.union_id === this.botOpenId);
}
```

需要先探测 `botOpenId`。当前 `FeishuClient` 中没有探测 bot open_id 的逻辑，需要新增。参考 pi-feishu-lark 在 `transport.ts` 中通过 API 请求 `/open-apis/bot/v3/info` 获取。

#### 4. 流程概览

```
用户发消息 → handleInboundMessage() 被调用
  ↓
群聊 + groupMentionOnly=true？
  ├─ 否 → 继续处理
  └─ 是 → 检查 mentions 里是否有 botOpenId
      ├─ 有（被@了）→ 继续处理
      └─ 无 → return 忽略
```

---

## 需求二：可配置消息字段选择器

### 目标

增加一个配置项，允许用户指定飞书消息体中的哪些字段要传给 Pi。用户可以按需增删字段，灵活控制传给 LLM 的上下文内容。

### 核心问题

当前 pi-feishu 在 `handleInboundMessage()` 中调用 `parseContentWithResources()`，该方法解析消息后只通过 `onMessageCallback` 传出去三个东西：

```typescript
onMessageCallback?.(chatId, messageId, text, chatType, resources);
```

传到 `index.ts` 后，`text` 被直接发给 Pi 作为用户消息：

```typescript
const fullContent = item.text + (resourceDescription ? "\n" + resourceDescription : "");
pi.sendUserMessage(fullContent);
```

这完全丢失了消息的元数据（如 sender 信息、时间戳、mention 信息、消息类型、thread/root/parent ID 等）。

### 配置项设计

#### 字段命名：`messageFields`

类型：`string[]`，表示要附加到用户消息中的飞书消息字段列表。

```typescript
export interface FeishuConfig {
  // ... 其他字段
  messageFields?: string[];  // 默认 []
}
```

默认值 `[]` 表示不附加任何额外字段，仅传文本内容（与当前行为一致）。

#### 可选字段列表

飞书 `im.message.receive_v1` 事件的消息体结构如下（以 FeishuMessageEvent["message"] 为准）：

| 字段路径 | 含义 | 示例值 | 推荐加入默认值 |
|---------|------|--------|------------|
| `message_id` | 消息 ID | `om_xxx` | 否 |
| `chat_id` | 聊天 ID | `oc_xxx` | 否 |
| `chat_type` | 聊天类型 | `"group"` 或 `"p2p"` | 是 |
| `sender_type` | 发送者类型 | `"user"` 或 `"bot"` | 是 |
| `sender_name` | 发送者名称 | `张三` | 是 |
| `message_type` | 消息类型 | `"text"`, `"post"`, `"image"` 等 | 是 |
| `create_time` | 消息创建时间 | 时间戳毫秒 | 否 |
| `root_id` | 根消息 ID（话题） | `om_xxx` | 是 |
| `parent_id` | 父消息 ID（回复） | `om_xxx` | 是 |
| `thread_id` | 话题 ID | `omt_xxx` | 是 |
| `mentions` | @ 提及列表 | `[{name: "张三", ...}]` | 否 |
| `content` | 消息原始 JSON | 各类型不同 | 否 |

#### 建议默认值

```typescript
messageFields: ["chat_type", "sender_type", "sender_name", "message_type", "root_id", "parent_id", "thread_id"]
```

这样发到给 Pi 的消息体示例（原始文本内容 `"帮我查一下数据库"`）会变成：

```
消息元数据：
- 聊天类型：group
- 发送者类型：user
- 发送者名称：张三
- 消息类型：post
- 话题根消息：om_abc123
- 父消息：om_def456

帮我查一下数据库
```

#### 配置来源（按优先级从高到低）

1. CLI 标志：`--feishu-message-fields`（逗号分隔，如 `chat_type,sender_name`）
2. 环境变量：`FEISHU_MESSAGE_FIELDS=chat_type,sender_name`
3. `settings.json` 中的 `feishu.messageFields` 字段

#### 实现位置

在 `FeishuClient` 中新增方法 `buildMessageContext()`，在 `handleInboundMessage()` 中调用。

```typescript
private buildMessageContext(
  msg: FeishuMessageEvent["message"],
  sender: FeishuMessageEvent["sender"],
  chatType: "p2p" | "group",
  fields: string[],
): string {
  if (!fields.length) return "";

  const parts: string[] = [];
  
  // 字段-值映射
  const fieldMap: Record<string, () => string | undefined> = {
    message_id: () => msg.message_id,
    chat_id: () => msg.chat_id,
    chat_type: () => chatType,
    sender_type: () => sender.sender_type,
    sender_name: () => this.getSenderName(msg, sender),  // 需要解析 mention 或 sender 信息
    message_type: () => msg.message_type,
    create_time: () => msg.create_time ? new Date(parseInt(msg.create_time)).toISOString() : undefined,
    root_id: () => msg.root_id,
    parent_id: () => msg.parent_id,
    thread_id: () => msg.thread_id,
  };

  for (const field of fields) {
    const fn = fieldMap[field];
    if (fn) {
      const value = fn();
      if (value !== undefined) {
        // 字段名友好化
        const label = FIELD_LABELS[field] ?? field;
        parts.push(`- ${label}：${value}`);
      }
    }
  }

  return parts.length ? `消息元数据：\n${parts.join("\n")}\n` : "";
}
```

然后修改 `handleInboundMessage()` 和 `dequeueAndProcess()`，将 context 拼入发送给 Pi 的完整消息中：

```typescript
// dequeueAndProcess() 中：
const context = this.buildMessageContext(msgEvent, sender, chatType, config.messageFields ?? []);
const fullContent = context + item.text + (resourceDescription ? "\n" + resourceDescription : "");
pi.sendUserMessage(fullContent);
```

#### 友好化字段名

```typescript
const FIELD_LABELS: Record<string, string> = {
  message_id: "消息 ID",
  chat_id: "聊天 ID",
  chat_type: "聊天类型",
  sender_type: "发送者类型",
  sender_name: "发送者名称",
  message_type: "消息类型",
  create_time: "发送时间",
  root_id: "话题根消息 ID",
  parent_id: "回复的父消息 ID",
  thread_id: "话题 ID",
};
```

当 domain 为 `"lark"` 可用英文标签。

---

## 总结对比

| 需求 | 修改位置 | 涉及文件 | 复杂度 |
|------|---------|---------|--------|
| groupMentionOnly | FeishuClient + Config 类型 | `types.ts`, `feishu-client.ts`, `index.ts` | 低 |
| messageFields | 新增 buildMessageContext() + Config 类型 | `types.ts`, `feishu-client.ts`, `index.ts` | 中 |

两个功能互不依赖，可以分别实现。
