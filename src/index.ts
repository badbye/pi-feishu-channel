/**
 * Pi-Feishu 扩展主入口
 *
 * 使用飞书官方 Bot API（WebSocket 长连接）将飞书作为聊天渠道控制 Pi。
 *
 * 功能：
 * 1. 通过飞书官方 Node.js SDK 连接飞书 WebSocket 长连接
 * 2. 接收飞书消息 → 转发为 Pi 用户消息（每个聊天独立 session）
 * 3. 监听 Pi 响应 → 回传给飞书（回复/新消息/交互卡片）
 * 4. 媒体收发：下载图片/文件 → 上传到 Pi，Pi 生成的图片/文件 → 上传到飞书
 * 5. Reaction 输入指示：处理中显示 Typing，失败显示 CrossMark
 * 6. 工具进度：每个工具调用都实时推送到飞书（可编辑卡片）
 * 7. 中间文本：assistant 思考过程中的文本也推送到飞书
 * 8. 注册 /feishu 命令管理连接状态
 * 9. 注册 /sessions 命令查看 session 映射
 *
 * 消息流程：
 *
 *   Feishu 消息 → FeishuClient 解析
 *     → ConversationManager.prompt(chatKey, text)
 *       → 创建/复用对应的 AgentSession
 *         → session.prompt(text)
 *           → turn_end → 回复飞书
 *           → agent_end → 清理
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
  TurnEndEvent,
  AgentEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { FeishuClient } from "./feishu-client.js";
import type { InboundResource } from "./feishu-client.js";
import type { FeishuConfig } from "./types.js";
import { ConversationManager, type FeishuSessionMeta } from "./conversation-manager.js";

// ─── 常量 ─────────────────────────────────────────────

/** 飞书 post 消息单条最大字符数（约 4000） */
const MAX_TEXT_CHUNK = 4000;

/** 工具名到友好名称的映射 */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  bash: "Shell",
  read: "读取文件",
  edit: "编辑文件",
  write: "写入文件",
  grep: "搜索",
  find: "查找文件",
  ls: "列出目录",
  glob: "匹配文件",
  agent: "子代理",
  send_to_feishu: "发送消息",
  send_image_to_feishu: "发送图片",
  send_file_to_feishu: "发送文件",
};

/** 友好化工具名 */
function toolDisplayName(name: string): string {
  return TOOL_DISPLAY_NAMES[name] ?? name;
}

// ─── 从 Pi settings.json 读取 feishu 配置段 ──────────────

function readFeishuFromSettingsFile(filePath: string): Record<string, string | boolean | string[]> {
  try {
    if (!existsSync(filePath)) return {};
    const raw = readFileSync(filePath, "utf-8");
    const json = JSON.parse(raw);
    const fs = json?.feishu;
    if (!fs || typeof fs !== "object") return {};
    const result: Record<string, string | boolean | string[]> = {
      appId: fs.appId ?? fs.app_id ?? "",
      appSecret: fs.appSecret ?? fs.app_secret ?? "",
      domain: fs.domain ?? "",
      encryptKey: fs.encryptKey ?? fs.encrypt_key ?? "",
      verificationToken: fs.verificationToken ?? fs.verification_token ?? "",
    };
    if (typeof fs.groupMentionOnly === "boolean") {
      result.groupMentionOnly = fs.groupMentionOnly;
    }
    if (Array.isArray(fs.messageFields)) {
      result.messageFields = fs.messageFields;
    }
    if (typeof fs.userNameCachePath === "string") {
      result.userNameCachePath = fs.userNameCachePath;
    }
    if (typeof fs.sessionMapPath === "string") {
      result.sessionMapPath = fs.sessionMapPath;
    }
    return result;
  } catch {
    return {};
  }
}

function loadConfig(): FeishuConfig {
  const globalSettings = readFeishuFromSettingsFile(
    join(homedir(), ".pi", "agent", "settings.json"),
  );
  const projectSettings = readFeishuFromSettingsFile(
    join(process.cwd(), ".pi", "settings.json"),
  );
  const s: Record<string, any> = { ...globalSettings, ...projectSettings };

  const domain = (process.env.FEISHU_DOMAIN || s.domain || "feishu") as "feishu" | "lark";

  let groupMentionOnly = false;
  if (process.env.FEISHU_GROUP_MENTION_ONLY !== undefined) {
    groupMentionOnly = process.env.FEISHU_GROUP_MENTION_ONLY === "1" || process.env.FEISHU_GROUP_MENTION_ONLY === "true";
  } else if (typeof s.groupMentionOnly === "boolean") {
    groupMentionOnly = s.groupMentionOnly;
  }

  const defaultFields = [
    "message_id", "message_type", "content", "root_id", "parent_id",
    "thread_id", "create_time", "mentions", "sender_open_id", "sender_name",
  ];
  let messageFields: string[];
  if (process.env.FEISHU_MESSAGE_FIELDS !== undefined) {
    messageFields = process.env.FEISHU_MESSAGE_FIELDS.split(",").map((f) => f.trim()).filter(Boolean);
  } else if (Array.isArray(s.messageFields)) {
    messageFields = s.messageFields;
  } else {
    messageFields = defaultFields;
  }

  const userNameCachePath = process.env.FEISHU_USER_NAME_CACHE_PATH || s.userNameCachePath || undefined;
  const sessionMapPath = process.env.FEISHU_SESSION_MAP_PATH || s.sessionMapPath || undefined;

  return {
    appId: process.env.FEISHU_APP_ID || s.appId || "",
    appSecret: process.env.FEISHU_APP_SECRET || s.appSecret || "",
    domain,
    encryptKey: process.env.FEISHU_ENCRYPT_KEY || s.encryptKey || undefined,
    verificationToken: process.env.FEISHU_VERIFICATION_TOKEN || s.verificationToken || undefined,
    groupMentionOnly,
    messageFields,
    userNameCachePath,
    sessionMapPath,
  };
}

// ─── Chat 状态（每个聊天的进度追踪）───────────────────────

interface ChatState {
  chatId: string;
  chatKey: string;
  /** 用户原始消息 ID，用于 reply threading */
  userMsgId: string;
  // ── 工具进度追踪 ──
  progressMsgId: string | null;
  progressCreating: boolean;
  toolEntries: Array<{ name: string; status: "running" | "done" | "error" }>;
}

// ─── 扩展入口 ───────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  let client: FeishuClient | null = null;
  let config: FeishuConfig = loadConfig();
  let ctxRef: ExtensionContext | null = null;
  let conversationManager: ConversationManager;
  let feishuStarted = false;

  /** 每个 chatKey 的聊天状态 */
  const chatStates: Map<string, ChatState> = new Map();

  // ─── 消息队列（每个 chatKey 独立排队）────────────────────

  interface QueuedMessage {
    chatId: string;
    msgId: string;
    text: string;
    resources: InboundResource[];
    chatType: "p2p" | "group";
    senderOpenId: string;
    threadId: string | undefined;
  }

  interface ChatQueue {
    processing: boolean;
    queue: QueuedMessage[];
  }

  const chatQueues: Map<string, ChatQueue> = new Map();

  // ─── 注册 CLI 标志 ────────────────────────────────────

  pi.registerFlag("feishu-app-id", {
    description: "飞书 App ID",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-app-secret", {
    description: "飞书 App Secret",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-domain", {
    description: "飞书域名 (feishu 或 lark)",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-encrypt-key", {
    description: "飞书事件加密密钥（可选）",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-verification-token", {
    description: "飞书事件验证令牌（可选）",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-group-mention-only", {
    description: "群聊中仅当被 @ 时才回复 (true/false)",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-message-fields", {
    description: "附加到消息前面的飞书消息字段列表（逗号分隔）",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-user-name-cache-path", {
    description: "用户名缓存文件路径",
    type: "string",
    default: "",
  });
  pi.registerFlag("feishu-session-map-path", {
    description: "Session 映射文件路径",
    type: "string",
    default: "",
  });

  // ─── 启动飞书客户端 ──────────────────────────────────

  async function startFeishuClient(forceRestart?: boolean): Promise<void> {
    if (client) {
      if (client.getStatus() === "connected" && !forceRestart) {
        return; // 已连接，无需重启
      }
      client.disconnect();
      client = null;
    }

    const flagMap: Record<string, string> = {
      appId: "feishu-app-id",
      appSecret: "feishu-app-secret",
      domain: "feishu-domain",
      encryptKey: "feishu-encrypt-key",
      verificationToken: "feishu-verification-token",
      groupMentionOnly: "feishu-group-mention-only",
      messageFields: "feishu-message-fields",
      userNameCachePath: "feishu-user-name-cache-path",
      sessionMapPath: "feishu-session-map-path",
    };
    const overrides: Partial<FeishuConfig> = {};
    for (const [key, flag] of Object.entries(flagMap)) {
      const val = pi.getFlag(flag);
      if (val) {
        if (key === "groupMentionOnly") {
          (overrides as any)[key] = val === "true" || val === "1";
        } else if (key === "messageFields") {
          (overrides as any)[key] = String(val).split(",").map((f) => f.trim()).filter(Boolean);
        } else {
          (overrides as any)[key] = String(val);
        }
      }
    }
    config = { ...config, ...overrides };

    if (!config.appId || !config.appSecret) {
      if (ctxRef?.hasUI) {
        ctxRef.ui.notify("飞书连接失败：缺少 appId/appSecret", "error");
      }
      return;
    }

    client = new FeishuClient(config);

    client.setOnMessage((chatId, msgId, text, chatType, resources, senderOpenId, threadId) => {
      handleFeishuMessage(chatId, msgId, text, chatType, resources, senderOpenId, threadId);
    });
    client.setOnStatusChange((status) => {
      updateStatus(ctxRef, status);
    });

    try {
      await client.connect();
    } catch (err) {
      if (ctxRef?.hasUI) {
        ctxRef.ui.notify(`飞书连接错误: ${err}`, "error");
      }
    }
  }

  // ─── 处理飞书入站消息 → 排队或直接处理 ────────────────

  async function handleFeishuMessage(
    chatId: string,
    msgId: string,
    text: string,
    chatType: "p2p" | "group",
    resources: InboundResource[],
    senderOpenId: string,
    threadId: string | undefined,
  ): Promise<void> {
    const content = text.trim();
    if (!content && resources.length === 0) return;

    const chatKey = ConversationManager.makeChatKey(chatType, chatId, senderOpenId, threadId);

    // ── 拦截斜杠命令 ──
    if (content.startsWith("/")) {
      await handleSlashCommand(chatKey, chatId, msgId, content);
      return;
    }

    // ── 入队 ──
    const queue = chatQueues.get(chatKey) ?? { processing: false, queue: [] };
    chatQueues.set(chatKey, queue);

    queue.queue.push({ chatId, msgId, text: content, resources, chatType, senderOpenId, threadId });

    if (queue.processing) {
      const pos = queue.queue.length;
      await client?.sendMessage(chatId, `已排队 (前面还有 ${pos - 1} 条)`, msgId);
      flashStatus(`飞书: 📥 排队中 (${pos})`);
      return;
    }

    await dequeueAndProcess(chatKey);
  }

  /** 从队列取出下一条消息并开始处理 */
  async function dequeueAndProcess(chatKey: string): Promise<void> {
    const queue = chatQueues.get(chatKey);
    if (!queue || queue.queue.length === 0) {
      if (queue) queue.processing = false;
      return;
    }

    queue.processing = true;
    const item = queue.queue.shift()!;

    flashStatus(`飞书: 📩 ${item.text.substring(0, 20)}${item.text.length > 20 ? "..." : ""}`);

    // 下载入站媒体
    let resourceDescription = "";
    for (const res of item.resources) {
      const localPath = await client!.downloadResource(item.msgId, res.fileKey, res.type, res.fileName);
      if (localPath) {
        const typeLabel =
          res.type === "image" ? "图片" :
          res.type === "audio" ? "语音" :
          res.type === "video" ? "视频" : "文件";
        resourceDescription += `\n[收到${typeLabel}: ${localPath}]`;
      }
    }

    // 初始化聊天状态
    chatStates.set(chatKey, {
      chatId: item.chatId,
      chatKey,
      userMsgId: item.msgId,
      progressMsgId: null,
      progressCreating: false,
      toolEntries: [],
    });

    if (!client) {
      console.warn("[Feishu] dequeueAndProcess: client is null, skipping");
      queue.processing = false;
      return;
    }
    await client.startTyping(item.chatId, item.msgId);

    // 通过 ConversationManager 发送到对应的 session
    const meta: FeishuSessionMeta = {
      chatId: item.chatId,
      chatKey,
      chatType: item.chatType,
      threadId: item.threadId,
      senderOpenId: item.senderOpenId,
    };
    const fullContent = item.text + (resourceDescription ? "\n" + resourceDescription : "");
    // await 确保错误被捕获，不变成 unhandled rejection
    conversationManager.prompt(chatKey, fullContent, meta).catch((err: any) => {
      console.warn("[Feishu] prompt error:", err);
    });
  }

  // ─── 斜杠命令处理 ──────────────────────────────────────

  async function handleSlashCommand(chatKey: string, chatId: string, msgId: string, text: string): Promise<void> {
    const parts = text.split(/\s+/);
    const cmd = parts[0].toLowerCase();

    switch (cmd) {
      case "/new": {
        await conversationManager.resetChat(chatKey);
        const state = chatStates.get(chatKey);
        const queue = chatQueues.get(chatKey);
        if (state) {
          client?.stopTyping(chatId, false).catch(() => {});
          chatStates.delete(chatKey);
        }
        if (queue) {
          queue.queue = [];
          queue.processing = false;
        }
        if (ctxRef && !ctxRef.isIdle()) {
          ctxRef.abort();
        }
        if (ctxRef) {
          ctxRef.compact();
          await client?.sendMessage(chatId, "会话已重置，上下文已清空。", msgId);
        } else {
          await client?.sendMessage(chatId, "无法重置：会话上下文不可用。", msgId);
        }
        break;
      }

      case "/stop": {
        const state = chatStates.get(chatKey);
        const queue = chatQueues.get(chatKey);
        const clearedCount = queue?.queue.length ?? 0;
        if (state) {
          client?.stopTyping(chatId, false).catch(() => {});
          chatStates.delete(chatKey);
        }
        if (queue) {
          queue.queue = [];
          queue.processing = false;
        }
        if (ctxRef && !ctxRef.isIdle()) {
          ctxRef.abort();
          await client?.sendMessage(chatId, "已中断当前处理，队列已清空。", msgId);
        } else if (clearedCount > 0) {
          await client?.sendMessage(chatId, `已清空 ${clearedCount} 条排队消息。`, msgId);
        } else {
          await client?.sendMessage(chatId, "当前没有正在处理的任务。", msgId);
        }
        break;
      }

      case "/queue": {
        const queue = chatQueues.get(chatKey);
        const state = chatStates.get(chatKey);
        const count = queue?.queue.length ?? 0;
        const idle = ctxRef?.isIdle() ?? true;
        if (!state && count === 0) {
          await client?.sendMessage(chatId, "队列为空，当前空闲。", msgId);
        } else {
          let reply = idle ? "状态: 空闲" : "状态: 处理中";
          if (count > 0) reply += `\n排队中: ${count} 条消息`;
          await client?.sendMessage(chatId, reply, msgId);
        }
        break;
      }

      case "/compact": {
        if (ctxRef) {
          ctxRef.compact();
          await client?.sendMessage(chatId, "已触发上下文压缩。", msgId);
        } else {
          await client?.sendMessage(chatId, "无法执行：会话上下文不可用。", msgId);
        }
        break;
      }

      case "/status": {
        const status = client?.getStatus() ?? "未启动";
        const ctxUsage = ctxRef?.getContextUsage();
        const queue = chatQueues.get(chatKey);
        let reply = `Pi 状态:\n- 飞书连接: ${status}\n- App ID: ${config.appId ? "****" + config.appId.slice(-4) : "未设置"}`;
        if (ctxUsage && ctxUsage.tokens !== null) {
          reply += `\n- 上下文: ${ctxUsage.tokens}/${ctxUsage.contextWindow} tokens (${ctxUsage.percent ?? "?"}%)`;
        }
        if (queue && queue.queue.length > 0) {
          reply += `\n- 排队: ${queue.queue.length} 条`;
        }
        await client?.sendMessage(chatId, reply, msgId);
        break;
      }

      case "/sessions": {
        const sessions = conversationManager.getAllSessions();
        if (sessions.length === 0) {
          await client?.sendMessage(chatId, "当前没有活跃的 session。", msgId);
        } else {
          const lines = sessions.map((s) => {
            const typeLabel = s.meta.chatType === "p2p" ? "私聊" : "群聊";
            return `- [${typeLabel}] ${s.meta.chatKey}` +
              (s.meta.threadId ? ` (话题: ${s.meta.threadId})` : "") +
              `\n  file: ${s.sessionFile}`;
          });
          await client?.sendMessage(chatId, `当前 session 映射 (${sessions.length}):\n${lines.join("\n")}`, msgId);
        }
        break;
      }

      case "/help": {
        const helpText = [
          "可用命令:",
          "  /new       - 新建会话（重置当前聊天的上下文）",
          "  /stop      - 中断当前处理，清空排队",
          "  /queue     - 查看排队状态",
          "  /compact   - 压缩上下文",
          "  /status    - 查看 Pi 状态",
          "  /sessions  - 查看 session 映射",
          "  /help      - 显示帮助",
        ].join("\n");
        await client?.sendMessage(chatId, helpText, msgId);
        break;
      }

      default: {
        await client?.sendMessage(chatId, `命令 ${cmd} 不支持通过飞书执行。请在 Pi 终端中使用。`, msgId);
        break;
      }
    }
  }

  // ═══════════════════════════════════════════════════════
  //  Pi 事件处理 — 工具进度 + 文本回复
  // ═══════════════════════════════════════════════════════

  function findActiveState(): ChatState | null {
    const chatKey = conversationManager.getActiveChatKey();
    if (!chatKey) return null;
    return chatStates.get(chatKey) ?? null;
  }

  // ─── tool_execution_start → 更新进度卡片 ──────────────

  pi.on("tool_execution_start", (event: any) => {
    if (!client || client.getStatus() !== "connected") return;
    const state = findActiveState();
    if (!state) return;

    const toolName = event.toolName as string;
    state.toolEntries.push({ name: toolName, status: "running" });
    updateProgressCard(state);
    flashStatus(`飞书: 🔧 ${toolDisplayName(toolName)}...`);
  });

  // ─── tool_execution_end → 更新进度卡片 ────────────────

  pi.on("tool_execution_end", (event: any) => {
    if (!client || client.getStatus() !== "connected") return;
    const state = findActiveState();
    if (!state) return;

    const toolName = event.toolName as string;
    const isError = event.isError as boolean;

    for (let i = state.toolEntries.length - 1; i >= 0; i--) {
      if (state.toolEntries[i].name === toolName && state.toolEntries[i].status === "running") {
        state.toolEntries[i].status = isError ? "error" : "done";
        break;
      }
    }
    updateProgressCard(state);
  });

  // ─── turn_end → 发送中间/最终文本 ─────────────────────

  pi.on("turn_end", (event: TurnEndEvent) => {
    if (!client || client.getStatus() !== "connected") return;
    const state = findActiveState();
    if (!state) return;

    const message = event.message;
    if (!message || message.role !== "assistant") return;

    if (message.stopReason === "error") {
      const errMsg = message.errorMessage ?? "LLM 返回了未知错误";
      client.sendMessage(state.chatId, `LLM 错误: ${errMsg}`, state.userMsgId).catch(() => {});
      client.stopTyping(state.chatId, false).catch(() => {});
      flashStatus("飞书: ⚠️ LLM 错误");
      return;
    }

    const textContent = extractTextFromMessage(message);
    if (!textContent) return;

    const processed = downgradeHeadings(textContent);
    const hasToolCalls = message.content?.some((block: any) => block.type === "toolCall");

    // 始终 reply 到用户消息（除非 userMsgId 为空）
    const replyTo = state.userMsgId || undefined;
    const chunks = chunkText(processed, MAX_TEXT_CHUNK);
    for (const chunk of chunks) {
      client.sendMessage(state.chatId, chunk, replyTo);
    }

    flashStatus(`飞书: 📤 推送中 (${textContent.length}字)`);
  });

  // ─── agent_end → 清理 + 处理下一条排队消息 ──────────

  pi.on("agent_end", (_event: AgentEndEvent) => {
    if (!client || client.getStatus() !== "connected") return;
    const state = findActiveState();
    if (!state) return;

    const { chatId, chatKey } = state;

    client.stopTyping(chatId, true).catch(() => {});
    chatStates.delete(chatKey);

    const queue = chatQueues.get(chatKey);
    if (queue) queue.processing = false;
    flushAllQueues();
    flashStatus("飞书: ✅ 完成");
  });

  // ─── Pi 空闲时刷新所有队列 ─────────────────────────────

  function flushAllQueues(): void {
    if (!client || client.getStatus() !== "connected") return;
    if (ctxRef && !ctxRef.isIdle()) return;

    for (const [chatKey, queue] of chatQueues) {
      if (!queue.processing && queue.queue.length > 0) {
        dequeueAndProcess(chatKey).catch(() => {
          queue.processing = false;
        });
      }
    }
  }

  pi.on("session_compact", async () => {
    setTimeout(() => flushAllQueues(), 500);
  });

  // ═══════════════════════════════════════════════════════
  //  进度卡片
  // ═══════════════════════════════════════════════════════

  function buildProgressCardContent(entries: ChatState["toolEntries"]): string {
    const MAX_DISPLAY = 10;
    const total = entries.length;
    const display = total > MAX_DISPLAY ? entries.slice(-MAX_DISPLAY) : entries;

    const lines: string[] = [];
    if (total > MAX_DISPLAY) {
      lines.push(`... 前 ${total - MAX_DISPLAY} 次操作已折叠\n`);
    }
    for (const entry of display) {
      const displayName = toolDisplayName(entry.name);
      switch (entry.status) {
        case "running":
          lines.push(`⏳ **${displayName}** ...`);
          break;
        case "done":
          lines.push(`✅ ~~${displayName}~~`);
          break;
        case "error":
          lines.push(`❌ **${displayName}**`);
          break;
      }
    }
    return lines.join("\n");
  }

  function updateProgressCard(state: ChatState): void {
    if (!client) return;

    const content = buildProgressCardContent(state.toolEntries);
    const runningCount = state.toolEntries.filter((e) => e.status === "running").length;
    const status = runningCount > 0 ? `执行中 (${runningCount})` : "工具调用";
    const card = FeishuClient.buildStreamingCard(content, status);

    if (state.progressMsgId) {
      client.updateCard(state.progressMsgId, card).catch(() => {
        state.progressMsgId = null;
        state.progressCreating = false;
      });
      return;
    }

    if (state.progressCreating) return;

    state.progressCreating = true;
    client.sendCard(state.chatId, card, state.userMsgId).then((cardMsgId) => {
      state.progressCreating = false;
      if (cardMsgId) {
        state.progressMsgId = cardMsgId;
        const latestContent = buildProgressCardContent(state.toolEntries);
        const latestRunning = state.toolEntries.filter((e) => e.status === "running").length;
        const latestStatus = latestRunning > 0 ? `执行中 (${latestRunning})` : "工具调用";
        const latestCard = FeishuClient.buildStreamingCard(latestContent, latestStatus);
        client?.updateCard(cardMsgId, latestCard).catch(() => {});
      }
    }).catch(() => {
      state.progressCreating = false;
    });
  }

  // ═══════════════════════════════════════════════════════
  //  辅助
  // ═══════════════════════════════════════════════════════

  // ─── 注册 /feishu 命令 ────────────────────────────────

  pi.registerCommand("feishu", {
    description: "管理飞书 Bot 连接 (start/stop/status/config/help)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const action = args.trim().toLowerCase() || "status";

      switch (action) {
        case "start":
          await startFeishuClient();
          ctx.ui.notify("飞书客户端已启动", "info");
          break;

        case "stop":
          if (client) {
            client.disconnect();
            client = null;
          }
          ctx.ui.notify("飞书客户端已停止", "info");
          break;

        case "status": {
          const status = client?.getStatus() ?? "未启动";
          ctx.ui.notify(
            `飞书 Bot 状态: ${status}\n` +
              `App ID: ${config.appId ? "****" + config.appId.slice(-4) : "未设置"}\n` +
              `Domain: ${config.domain || "feishu"}`,
            "info",
          );
          break;
        }

        case "config":
          ctx.ui.notify(
            `当前配置:\n` +
              `App ID: ${config.appId ? "****" + config.appId.slice(-4) : "未设置"}\n` +
              `App Secret: ${config.appSecret ? "****" : "未设置"}\n` +
              `Domain: ${config.domain || "feishu"}\n` +
              `Encrypt Key: ${config.encryptKey ? "已设置" : "未设置"}\n` +
              `Verification Token: ${config.verificationToken ? "已设置" : "未设置"}`,
            "info",
          );
          break;

        case "help":
          ctx.ui.notify(
            `/feishu 命令用法:\n` +
              `  /feishu start   - 启动飞书 Bot 连接\n` +
              `  /feishu stop    - 断开飞书 Bot 连接\n` +
              `  /feishu status  - 查看连接状态\n` +
              `  /feishu config  - 查看当前配置\n` +
              `  /feishu help    - 显示帮助\n\n` +
              `配置优先级（从高到低）:\n` +
              `  1. CLI 标志: --feishu-app-id, --feishu-app-secret\n` +
              `  2. 环境变量: FEISHU_APP_ID, FEISHU_APP_SECRET\n` +
              `  3. settings.json 中的 feishu 字段`,
            "info",
          );
          break;

        default:
          ctx.ui.notify(`未知命令: ${action}，使用 /feishu help 查看帮助`, "warning");
      }
    },
  });

  // ─── 注册自定义工具 ──────────────────────────────────

  const SendToFeishuParams = {
    type: "object" as const,
    properties: {
      message: { type: "string" as const, description: "要发送的消息内容" },
      chat_id: {
        type: "string" as const,
        description: "目标飞书聊天 ID（chat_id），留空则发送到最近活跃的聊天",
      },
    },
    required: ["message"],
  };

  pi.registerTool({
    name: "send_to_feishu",
    label: "发送到飞书",
    description: "发送消息到飞书聊天界面。当用户要求通过飞书发送消息时使用。",
    parameters: SendToFeishuParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof SendToFeishuParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      const message = params.message as string;
      const chatId = (params.chat_id as string) || findActiveState()?.chatId;

      if (!client || client.getStatus() !== "connected") {
        return {
          content: [{ type: "text" as const, text: "错误: 飞书 Bot 未连接。请先运行 /feishu start 启动连接。" }],
          details: {} as Record<string, unknown>,
        };
      }

      if (!chatId) {
        return {
          content: [{ type: "text" as const, text: "错误: 没有活跃的飞书聊天。请先在飞书中发送一条消息。" }],
          details: {} as Record<string, unknown>,
        };
      }

      await client.sendMessage(chatId, downgradeHeadings(message));
      return {
        content: [{ type: "text" as const, text: `已发送到飞书 [${chatId}]: ${message}` }],
        details: { sent: true, chatId, message } as Record<string, unknown>,
      };
    },
  });

  const SendImageToFeishuParams = {
    type: "object" as const,
    properties: {
      file_path: { type: "string" as const, description: "本地图片文件路径" },
      chat_id: { type: "string" as const, description: "目标聊天 ID，留空则发送到最近活跃的聊天" },
    },
    required: ["file_path"],
  };

  pi.registerTool({
    name: "send_image_to_feishu",
    label: "发送图片到飞书",
    description: "将本地图片文件上传到飞书并发送。当需要发送图片到飞书聊天时使用。",
    parameters: SendImageToFeishuParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof SendImageToFeishuParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      const filePath = params.file_path as string;
      const chatId = (params.chat_id as string) || findActiveState()?.chatId;

      if (!client || client.getStatus() !== "connected") {
        return { content: [{ type: "text" as const, text: "错误: 飞书 Bot 未连接。" }], details: {} as Record<string, unknown> };
      }
      if (!chatId) {
        return { content: [{ type: "text" as const, text: "错误: 没有活跃的飞书聊天。" }], details: {} as Record<string, unknown> };
      }

      const imageKey = await client.uploadImage(filePath);
      if (!imageKey) {
        return { content: [{ type: "text" as const, text: "错误: 图片上传失败。" }], details: {} as Record<string, unknown> };
      }
      await client.sendImage(chatId, imageKey);
      return {
        content: [{ type: "text" as const, text: `图片已发送到飞书 [${chatId}]: ${filePath}` }],
        details: { sent: true, chatId, filePath, imageKey } as Record<string, unknown>,
      };
    },
  });

  const SendFileToFeishuParams = {
    type: "object" as const,
    properties: {
      file_path: { type: "string" as const, description: "本地文件路径" },
      file_name: { type: "string" as const, description: "文件名" },
      chat_id: { type: "string" as const, description: "目标聊天 ID，留空则发送到最近活跃的聊天" },
    },
    required: ["file_path", "file_name"],
  };

  pi.registerTool({
    name: "send_file_to_feishu",
    label: "发送文件到飞书",
    description: "将本地文件上传到飞书并发送。当需要发送文件到飞书聊天时使用。",
    parameters: SendFileToFeishuParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof SendFileToFeishuParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      const filePath = params.file_path as string;
      const fileName = params.file_name as string;
      const chatId = (params.chat_id as string) || findActiveState()?.chatId;

      if (!client || client.getStatus() !== "connected") {
        return { content: [{ type: "text" as const, text: "错误: 飞书 Bot 未连接。" }], details: {} as Record<string, unknown> };
      }
      if (!chatId) {
        return { content: [{ type: "text" as const, text: "错误: 没有活跃的飞书聊天。" }], details: {} as Record<string, unknown> };
      }

      const fileKey = await client.uploadFile(filePath, fileName);
      if (!fileKey) {
        return { content: [{ type: "text" as const, text: "错误: 文件上传失败。" }], details: {} as Record<string, unknown> };
      }
      await client.sendFile(chatId, fileKey);
      return {
        content: [{ type: "text" as const, text: `文件已发送到飞书 [${chatId}]: ${fileName}` }],
        details: { sent: true, chatId, filePath, fileName, fileKey } as Record<string, unknown>,
      };
    },
  });

  // ─── 注入 feishu_session_info 工具 ──────────────────────

  const GetSessionInfoParams = {
    type: "object" as const,
    properties: {},
    required: [] as string[],
  };

  pi.registerTool({
    name: "get_feishu_session_info",
    label: "获取飞书会话信息",
    description: "获取当前飞书会话的信息，包括 chatKey、聊天类型（私聊/群聊/话题）、chatId 等。",
    parameters: GetSessionInfoParams,
    async execute(
      _toolCallId: string,
      _params: Static<typeof GetSessionInfoParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      const chatKey = conversationManager.getActiveChatKey();
      if (!chatKey) {
        return {
          content: [{ type: "text" as const, text: "当前没有活跃的飞书会话。" }],
          details: {} as Record<string, unknown>,
        };
      }

      const meta = conversationManager.getMeta(chatKey);
      if (!meta) {
        return {
          content: [{ type: "text" as const, text: `当前活跃但未找到元数据: ${chatKey}` }],
          details: {} as Record<string, unknown>,
        };
      }

      const typeLabel = meta.chatType === "p2p" ? "私聊" : meta.threadId ? "话题讨论" : "群聊";
      const info = [
        `聊天类型: ${typeLabel}`,
        `chatKey: ${meta.chatKey}`,
        `chatId: ${meta.chatId}`,
      ];
      if (meta.threadId) info.push(`threadId: ${meta.threadId}`);
      if (meta.senderOpenId) info.push(`senderOpenId: ${meta.senderOpenId}`);

      return {
        content: [{ type: "text" as const, text: info.join("\n") }],
        details: { meta } as Record<string, unknown>,
      };
    },
  });

  // ─── 注册飞书上下文查询工具 ────────────────────────────

  const GetFeishuMessageParams = {
    type: "object" as const,
    properties: {
      message_id: { type: "string" as const, description: "飞书消息 ID (message_id)" },
    },
    required: ["message_id"],
  };

  pi.registerTool({
    name: "get_feishu_message",
    label: "获取飞书消息详情",
    description: [
      "获取飞书单条消息的完整内容。",
      "仅在以下情况使用：",
      "(1) 消息没有 root_id / parent_id / thread_id（不在回复链中）时，需要查看消息的原始内容",
      "(2) 已有 root_id 但想单独查看某条具体消息的完整信息",
      "返回内容包含：消息 ID、消息类型、发送者 open_id、消息体原始 JSON、发送时间、",
      "mentions 列表、root_id、parent_id、thread_id（如有）",
    ].join("\n"),
    parameters: GetFeishuMessageParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof GetFeishuMessageParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      if (!client || client.getStatus() !== "connected") {
        return { content: [{ type: "text" as const, text: "错误: 飞书 Bot 未连接。" }], details: {} as Record<string, unknown> };
      }
      try {
        const messageId = params.message_id as string;
        const result = await client.getMessage(messageId);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          details: { message: result } as Record<string, unknown>,
        };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `查询失败: ${err?.message || err}` }], details: {} as Record<string, unknown> };
      }
    },
  });

  const GetFeishuThreadContextParams = {
    type: "object" as const,
    properties: {
      root_id: { type: "string" as const, description: "根消息 ID (root_id)，回复链的起点" },
      msg_id: { type: "string" as const, description: "当前消息 ID（可选），不指定则获取 root 到最新的全部消息" },
      include_off_chain: {
        type: "boolean" as const,
        description: "是否包含两条消息之间但不在回复链上的消息（如同时间段的其它并发讨论），默认 false",
      },
    },
    required: ["root_id"],
  };

  /** 递归获取消息的回复链 */
  async function collectThreadMessages(rootId: string, untilMsgId?: string, includeOffChain?: boolean): Promise<any[]> {
    const allMessages: any[] = [];
    const visited = new Set<string>();
    let pageToken: string | undefined;

    // Get the root message chat_id first
    const rootMsg = await client!.getMessage(rootId);
    const rootItem = rootMsg?.items?.[0] || rootMsg?.data?.items?.[0] || rootMsg;
    const chatId = rootItem?.chat_id || rootItem?.chatId;
    if (!chatId) {
      // Try to get from the original response format
      const chatIdField = rootMsg?.chat_id || rootMsg?.chatId;
      if (!chatIdField) return [{ id: rootId, error: "cannot determine chat_id" }];
    }

    do {
      const page = await client!.getChatHistory(chatId, {
        anchorId: pageToken ? undefined : rootId,
        direction: "after",
        pageSize: 50,
        pageToken,
      });
      for (const msg of page.items) {
        const mid = msg.message_id || msg.messageId || msg.id;
        if (!mid || visited.has(mid)) continue;
        visited.add(mid);

        // If not includeOffChain, only keep messages in the reply chain
        if (!includeOffChain) {
          const parentId = msg.parent_id || msg.parentId || msg.root_id || msg.rootId;
          // First message (root) or direct child in chain
          if (mid === rootId || parentId === rootId || allMessages.some((m) => m.id === parentId)) {
            allMessages.push({
              id: mid,
              parent_id: msg.parent_id || msg.parentId,
              root_id: msg.root_id || msg.rootId,
              sender: msg.sender || msg.senderId,
              msg_type: msg.msg_type || msg.messageType,
              content: msg.content,
              create_time: msg.create_time || msg.createTime,
            });
          }
        } else {
          allMessages.push({
            id: mid,
            parent_id: msg.parent_id || msg.parentId,
            root_id: msg.root_id || msg.rootId,
            sender: msg.sender || msg.senderId,
            msg_type: msg.msg_type || msg.messageType,
            content: msg.content,
            create_time: msg.create_time || msg.createTime,
          });
        }

        if (untilMsgId && mid === untilMsgId) break;
      }
      if (untilMsgId && visited.has(untilMsgId)) break;
      pageToken = page.hasMore ? page.pageToken : undefined;
    } while (pageToken);

    return allMessages.sort((a, b) => (a.create_time || "").localeCompare(b.create_time || ""));
  }

  pi.registerTool({
    name: "get_feishu_thread_context",
    label: "获取飞书回复链上下文",
    description: [
      "获取飞书消息的回复链上下文。",
      "传入 root_id（根消息 ID）和可选的 msg_id（当前消息 ID），获取从 root 到 msg 之间的所有消息。",
      "如果 msg_id 为空，则获取 root 到最新的全部回复。",
      "include_off_chain=true 时，还会包含同一时间段内不在回复链上但与主题相关的其它消息。",
      "返回按时间排序的消息列表。",
    ].join("\n"),
    parameters: GetFeishuThreadContextParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof GetFeishuThreadContextParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      if (!client || client.getStatus() !== "connected") {
        return { content: [{ type: "text" as const, text: "错误: 飞书 Bot 未连接。" }], details: {} as Record<string, unknown> };
      }
      try {
        const rootId = params.root_id as string;
        const msgId = params.msg_id as string | undefined;
        const includeOffChain = params.include_off_chain as boolean | undefined;
        const messages = await collectThreadMessages(
          rootId,
          msgId,
          includeOffChain || false,
        );
        const summary = `返回 ${messages.length} 条消息`;
        return {
          content: [{ type: "text" as const, text: `${summary}:\n\n${JSON.stringify(messages, null, 2)}` }],
          details: { messages } as Record<string, unknown>,
        };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `查询失败: ${err?.message || err}` }], details: {} as Record<string, unknown> };
      }
    },
  });

  const GetFeishuChatHistoryParams = {
    type: "object" as const,
    properties: {
      chat_id: { type: "string" as const, description: "飞书聊天 ID (chat_id)" },
      anchor_id: { type: "string" as const, description: "锚点消息 ID（可选），以此消息为基准查询前后消息" },
      direction: {
        type: "string" as const,
        enum: ["before", "after"] as string[],
        description: "查询方向：'before'=获取锚点之前的消息（历史），'after'=获取锚点之后的消息（新消息），默认 'before'",
      },
      page_size: {
        type: "number" as const,
        description: "每页条数（1-100），默认 20",
      },
      page_token: {
        type: "string" as const,
        description: "分页令牌（可选），用于翻页",
      },
    },
    required: ["chat_id"],
  };

  pi.registerTool({
    name: "get_feishu_chat_history",
    label: "获取飞书聊天历史",
    description: [
      "获取飞书聊天的历史消息。支持分页和按锚点消息查询前后消息。",
      "使用场景：",
      "(1) direction='before' + anchor_id=当前消息：查看此消息之前的讨论背景",
      "(2) direction='after' + anchor_id=当前消息：检查此消息之后有没有新消息（判断是否修改已有回复）",
      "(3) 不传 anchor_id：获取最近的消息",
      "返回 has_more 和 page_token 支持翻页。",
    ].join("\n"),
    parameters: GetFeishuChatHistoryParams,
    async execute(
      _toolCallId: string,
      params: Static<typeof GetFeishuChatHistoryParams>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: ExtensionContext,
    ) {
      if (!client || client.getStatus() !== "connected") {
        return { content: [{ type: "text" as const, text: "错误: 飞书 Bot 未连接。" }], details: {} as Record<string, unknown> };
      }
      try {
        const chatIdForHistory: string = (params.chat_id as any) || "";
        const rawDirection: string = (params.direction as any) || "before";
        const direction: "before" | "after" = (rawDirection === "after") ? "after" : "before";
        const anchorId: string | undefined = params.anchor_id as any;
        const pageToken: string | undefined = params.page_token as any;
        const pageSize: number = (params.page_size as any) || 20;
        const result = await client.getChatHistory(chatIdForHistory, {
          anchorId,
          direction,
          pageSize: Math.min(Math.max(pageSize, 1), 100),
          pageToken,
        });
        const summary = `返回 ${result.items.length} 条消息${result.hasMore ? "，还有更多" : "，已到末尾"}`;
        const text = [
          summary,
          "",
          ...result.items.map((msg: any) => {
            const id = msg.message_id || msg.messageId || "?";
            const sender = msg.sender?.id?.open_id || msg.senderId || "?";
            const type = msg.msg_type || msg.messageType || "?";
            const time = msg.create_time || msg.createTime || "?";
            return `[${time}] ${sender} (${type}): ${id}`;
          }),
        ].join("\n");
        return {
          content: [{ type: "text" as const, text }],
          details: { messages: result } as Record<string, unknown>,
        };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `查询失败: ${err?.message || err}` }], details: {} as Record<string, unknown> };
      }
    },
  });

  // ─── 会话生命周期 ─────────────────────────────────────

  pi.on("session_start", async (_event, ctx) => {
    ctxRef = ctx;
    if (!feishuStarted) {
      feishuStarted = true;
      conversationManager = new ConversationManager(process.cwd(), config.sessionMapPath);
      updateStatus(ctx, "disconnected");

      try {
        await startFeishuClient();
      } catch (err) {
        if (ctx.hasUI) {
          ctx.ui.notify(`飞书连接失败: ${err}`, "error");
        }
      }
    }

    flushAllQueues();
  });

  pi.on("session_shutdown", async () => {
    // 注意：不 disconnect client！session 结束不等于飞书 bot 需要下线
    // disconnect 会导致下一个 session_start 重新连接，期间消息会丢失
    // FeishuClient 独立于 Pi session 生命周期运行
    chatStates.clear();
    chatQueues.clear();
  });

  // ─── 工具函数 ────────────────────────────────────────

  function downgradeHeadings(text: string): string {
    const lines = text.split("\n");
    const result: string[] = [];
    let inCodeBlock = false;

    for (const line of lines) {
      if (line.startsWith("```")) {
        inCodeBlock = !inCodeBlock;
        result.push(line);
        continue;
      }
      if (inCodeBlock) {
        result.push(line);
        continue;
      }
      const match = line.match(/^(#{1,6})\s/);
      if (match) {
        const level = match[1].length;
        const newLevel = Math.min(level + 2, 6);
        result.push("#".repeat(newLevel) + line.slice(level));
      } else {
        result.push(line);
      }
    }
    return result.join("\n");
  }

  function extractTextFromMessage(message: any): string | null {
    if (!message?.content) return null;
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text" && block.text) {
        parts.push(block.text);
      }
    }
    return parts.length > 0 ? parts.join("\n") : null;
  }

  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  let currentStatusText: string = "";

  function updateStatus(ctx: ExtensionContext | null, status: string): void {
    try {
      if (!ctx?.hasUI) return;
      if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
      const statusMap: Record<string, string> = {
        connecting: "飞书: 连接中",
        connected: "飞书: 已连接",
        disconnected: "飞书: 未连接",
        error: "飞书: 错误",
      };
      const text = statusMap[status] ?? `飞书: ${status}`;
      if (currentStatusText === text) return;
      currentStatusText = text;
      ctx.ui.setStatus("feishu", text);
    } catch {
      // ctx may be stale after session reload; ignore
    }
  }

  function flashStatus(message: string): void {
    try {
      if (!ctxRef?.hasUI) return;
      if (statusTimer) clearTimeout(statusTimer);
      if (currentStatusText === message) return;
      currentStatusText = message;
      ctxRef.ui.setStatus("feishu", message);
      statusTimer = setTimeout(() => {
        statusTimer = null;
        try {
          if (client && client.getStatus() === "connected") {
            const text = "飞书: 已连接";
            if (currentStatusText !== text) {
              currentStatusText = text;
              ctxRef?.ui.setStatus("feishu", text);
            }
          }
        } catch {}
      }, 3000);
    } catch {
      // ctx may be stale after session reload; ignore
    }
  }

  function chunkText(text: string, maxLen: number): string[] {
    if (text.length <= maxLen) return [text];
    const chunks: string[] = [];
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= maxLen) {
        chunks.push(remaining);
        break;
      }
      let splitPos = remaining.lastIndexOf("\n", maxLen);
      if (splitPos <= 0) {
        splitPos = remaining.lastIndexOf(" ", maxLen);
      }
      if (splitPos <= 0) {
        chunks.push(remaining.substring(0, maxLen));
        remaining = remaining.substring(maxLen);
      } else {
        chunks.push(remaining.substring(0, splitPos + 1));
        remaining = remaining.substring(splitPos + 1);
      }
    }
    return chunks;
  }
}
