# pi-feishu 功能扩展

## ✅ 已完成

### 1. groupMentionOnly
群聊中只有被 @ 时才回复。
- 配置：`groupMentionOnly: boolean`（默认 false）
- 支持 settings.json / 环境变量 / CLI flag

### 2. messageFields
可配置的飞书消息字段选择器，控制传给 Pi 的上下文。
- 配置：`messageFields: string[]`
- 默认包含 10 个字段
- 空值字段自动裁剪

### 3. sender_name 缓存
通过飞书联系人 API 查询发送者昵称，缓存到内存和文件。
- 文件：`~/.pi/agent/feishu-user-names.json`
- 路径可配置：`userNameCachePath`

### 4. 多 Session 支持
每个飞书聊天（私聊/群聊/话题）对应独立的 Pi session。
- `ConversationManager` 管理 chatKey → AgentSession 映射
- 映射持久化到 `~/.pi/agent/feishu-session-map.json`
- 各聊天队列独立，串行处理
- 新增 `/sessions` 命令查看映射
- 新增 `get_feishu_session_info` 工具查询当前 session 信息
