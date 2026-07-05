# pi-feishu 多 Session 改造方案

## 问题

当前 pi-feishu 所有飞书消息都通过 `pi.sendUserMessage()` 发送给 Pi 的**单一个当前 session**。
这意味着：
- 群聊 A 和群聊 B 的消息混在同一个 Pi session 里
- 私聊和群聊的消息也混在一起
- Pi 无法区分消息来源，上下文会互相污染

## 改造目标

1. 每个飞书聊天（私聊/群聊/话题）对应一个独立的 Pi session
2. session 映射关系持久化到文件，重启后可恢复
3. 通过 `sessionManager.appendCustomEntry()` 将飞书 chatId 和 chatMode 存入 Pi session

## 参考：pi-feishu-lark 的做法

pi-feishu-lark 通过一个 `ConversationManager` 类来管理多个 session：

```
chatKey (如 "group:oc_xxx") → FeishuRoute { sessionId, chatId, chatType, ... }
                               ↓
                          AgentSession (独立的 Pi session)
```

关键设计：
- `conversationKey()` 生成唯一 key：`p2p:${senderOpenId}` / `group:${chatId}` / `group:${chatId}:thread:${threadId}`
- `ConversationManager` 内部维护 `Map<string, Promise<AgentSession>>` — 每个 key 一个独立的 AgentSession
- `getOrCreateSession(key)` 根据 key 创建/复用 session，每个 session 有独立的对话历史
- session 文件路径通过 `FeishuState`（state.json）持久化，记录 `key → sessionFile` 的映射
- 回复时根据 key 找到对应的 chatId 发回正确的飞书聊天

## 方案：为 pi-feishu 引入 ConversationManager

### 新增文件

#### `src/conversation-manager.ts`

核心逻辑，参考 pi-feishu-lark 的 ConversationManager，但适配 pi-feishu 的简单架构：

```typescript
export class ConversationManager {
  // chatKey → AgentSession 的映射（内存）
  private sessions: Map<string, AgentSession> = new Map();
  // chatKey → sessionFile 的映射（持久化到文件）
  private sessionMap: Map<string, string> = new Map();
  // 当前活跃的 chatKey（用于 turn_end 回发消息）
  private activeChatKey: string | null = null;
  
  constructor(
    private cwd: string,
    private mapFilePath: string,
  ) {
    this.loadSessionMap();
  }

  /** 获取或创建 chatKey 对应的 session */
  async getOrCreateSession(chatKey: string): Promise<AgentSession> { ... }
  
  /** 发送消息到指定聊天的 session */
  async prompt(chatKey: string, content: string): Promise<void> { ... }
  
  /** 获取当前活跃的 chatKey */
  getActiveChatKey(): string | null { ... }
  
  /** 设置当前活跃的 chatKey（在 turn_end 中使用） */
  setActiveChatKey(key: string | null): void { ... }
}
```

### 修改文件

#### `src/index.ts` — 主要改动

1. **删除 `chatQueues` 和 `chatStates`** — 由 ConversationManager 接管
2. **将 `pi.sendUserMessage()` 替换为 `conversationManager.prompt(chatKey, content)`**
3. **事件处理调整**：
   - `turn_end` — 根据 `activeChatKey` 找到对应的飞书 chatId，回复到正确的聊天
   - `agent_end` — 清理当前活跃状态
4. **每个聊天独立的状态管理** — 工具进度、typing 等

### chatKey 生成规则

参考 pi-feishu-lark，但 pi-feishu 的 FeishuClient 回调目前只传了 `(chatId, msgId, text, chatType, resources)`，缺少 senderOpenId。
需要扩展回调参数或让 FeishuClient 直接返回 FeishuMessageEvent 以获取完整信息。

chatKey 生成：
```
私聊:  "p2p:${senderOpenId}"
群聊:  "group:${chatId}"
话题:  "group:${chatId}:thread:${threadId}"
```

### 持久化映射关系

使用一个独立的 JSON 文件（如 `~/.pi/agent/feishu-session-map.json`）存储：

```json
{
  "p2p:ou_xxx": "/home/user/.pi/agent/sessions/code/my-project/ses_xxx.jsonl",
  "group:oc_xxx": "/home/user/.pi/agent/sessions/code/my-project/ses_yyy.jsonl",
  "group:oc_xxx:thread:omt_zzz": "/home/user/.pi/agent/sessions/code/my-project/ses_zzz.jsonl"
}
```

同时在每个 Pi session 文件中通过 `sessionManager.appendCustomEntry("feishu_meta", { chatId, chatKey, chatMode })` 写入元数据。

### 核心流程对比

| 步骤 | 当前（坏的） | 改造后（好的） |
|------|------------|--------------|
| 收到飞书消息 | `pi.sendUserMessage(text)` → 全部发到同一个 session | `cm.prompt(chatKey, text)` → 自动路由到对应 session |
| LLM 回复 | `turn_end` → 用 `findActiveState()` 猜 chatId | `turn_end` → 从 `activeChatKey` 准确找到 chatId |
| 重启后 | 所有飞书消息继续混在同一个 session | 从 `session-map.json` 恢复映射，各聊天的上下文独立 |

### 注意事项

1. **扩展 FeishuClient 的回调**：需要传入 senderOpenId 和 threadId，否则无法生成正确的 chatKey
2. **`senderOpenId`**：在 `handleInboundMessage()` 中已提取（`sender.sender_id?.open_id`），只需添加到回调中
3. **兼容 /new 和 /stop 命令**：这些命令需要对应到正确的 chatKey
4. **Pi 的 ExtensionAPI**：`pi.sendUserMessage()` 向当前 session 发送消息；为了支持多 session，需要改用 `createAgentSession()` 手动创建 session（类似 pi-feishu-lark 的做法）

### 关键问题：`pi.sendUserMessage()` 的局限性

pi-feishu 使用的是 `pi.sendUserMessage(fullContent)` — 这是 `ExtensionAPI` 的接口。
这个方法**只能发送到 Pi 当前唯一的 active session**。

如果要支持多 session，需要**放弃 `pi.sendUserMessage()`**，改用：
1. `createAgentSession()` → 创建独立的 AgentSession
2. `session.prompt()` → 发送消息到指定 session
3. 手动监听 session 的事件（text 输出、工具调用等）

这正是 pi-feishu-lark 的做法。
