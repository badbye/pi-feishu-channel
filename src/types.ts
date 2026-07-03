/**
 * Pi-Feishu 类型定义
 *
 * 使用飞书官方 Bot API（WebSocket 长连接 + REST API）
 */

/** 飞书客户端配置 */
export interface FeishuConfig {
  /** 飞书 App ID */
  appId: string;
  /** 飞书 App Secret */
  appSecret: string;
  /** 域名：feishu（国内）或 lark（海外），默认 feishu */
  domain?: "feishu" | "lark";
  /** 事件加密密钥（可选） */
  encryptKey?: string;
  /** 事件验证令牌（可选） */
  verificationToken?: string;
  /**
   * 群聊中仅当被 @ 时才回复。
   * true  = 群聊中只有被 @ 才处理消息
   * false = 群聊中所有消息都处理（默认）
   */
  groupMentionOnly?: boolean;
  /**
   * 附加到消息前面的飞书消息字段列表。
   * 支持：message_id, chat_id, chat_type, sender_type, sender_open_id,
   *       sender_name, message_type, content, create_time, root_id,
   *       parent_id, thread_id, mentions
   * 默认：["message_id", "message_type", "content", "root_id", "parent_id",
   *       "thread_id", "create_time", "mentions", "sender_open_id", "sender_name"]
   */
  messageFields?: string[];
  /** 用户名缓存文件路径（可选，默认 ~/.pi/agent/feishu-user-names.json） */
  userNameCachePath?: string;
  /** Session 映射文件路径（可选，默认 ~/.pi/agent/feishu-session-map.json） */
  sessionMapPath?: string;
}

/** 桥接服务状态 */
export type BridgeStatus = "disconnected" | "connecting" | "connected" | "error";

/** settings.json 中 feishu 配置段 */
export interface FeishuSettingsSection {
  appId?: string;
  appSecret?: string;
  domain?: string;
  encryptKey?: string;
  verificationToken?: string;
  groupMentionOnly?: boolean;
  messageFields?: string[];
  userNameCachePath?: string;
  sessionMapPath?: string;
}
