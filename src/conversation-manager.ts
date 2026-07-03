/**
 * conversation-manager.ts — 每个飞书聊天对应独立的 Pi session
 *
 * 参考 pi-feishu-lark 的 ConversationManager，使用 Promise 链队列确保
 * 同一 chatKey 的消息串行处理，自动 await session.prompt() 并提取回复。
 *
 * 所有数据文件统一存储在 feishu-data 目录：
 *   - session-map.json  — chatKey → sessionFile 映射
 *   - user-names.json   — open_id → 用户昵称缓存
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { UserNameCache } from "./user-name-cache.js";

// ─── 日志 ─────────────────────────────────────────────

const DEBUG = false;
function _log(...args: unknown[]): void {
  if (DEBUG) console.log("[CM]", ...args);
}
function _warn(...args: unknown[]): void {
  console.warn("[CM]", ...args);
}

// ─── 类型 ─────────────────────────────────────────────

export interface FeishuSessionMeta {
  chatId: string;
  chatKey: string;
  chatType: "p2p" | "group";
  threadId?: string;
  senderOpenId?: string;
}

export interface SessionInfo {
  chatKey: string;
  sessionFile: string;
  meta: FeishuSessionMeta;
}

interface PersistedState {
  sessions: Record<string, string>;
}

// ─── ConversationManager ──────────────────────────────

export class ConversationManager {
  /** chatKey → AgentSession promise（惰性创建，缓存复用） */
  private readonly sessions = new Map<string, Promise<AgentSession>>();
  /** chatKey → 当前处理链的尾 Promise（实现串行队列） */
  private readonly queues = new Map<string, Promise<void>>();
  /** 当前活跃的 chatKey（供工具事件路由使用） */
  private activeChatKey: string | null = null;

  private readonly authStorage: AuthStorage;
  private readonly modelRegistry: ModelRegistry;
  private readonly userNameCache: UserNameCache;
  private state: PersistedState;
  private readonly dataDir: string;
  private readonly statePath: string;

  constructor(
    private readonly cwd: string,
    dataDir?: string,
  ) {
    this.dataDir = dataDir || join(cwd, ".pi", "agent", "feishu-data");
    mkdirSync(this.dataDir, { recursive: true });
    this.statePath = join(this.dataDir, "session-map.json");

    this.authStorage = AuthStorage.create();
    this.modelRegistry = ModelRegistry.create(this.authStorage);
    this.userNameCache = new UserNameCache(join(this.dataDir, "user-names.json"));
    this.userNameCache.load();
    this.state = this.loadState();
  }

  // ─── 公开 API ─────────────────────────────────────

  /** 获取数据目录路径 */
  getDataDir(): string {
    return this.dataDir;
  }

  /** 获取用户名缓存（供 FeishuClient 使用） */
  getUserNameCache(): UserNameCache {
    return this.userNameCache;
  }

  /**
   * 生成 chatKey。
   *
   *   私聊       → p2p:{senderOpenId}
   *   群聊       → group:{chatId}
   *   群聊话题   → group:{chatId}:thread:{threadId}
   */
  static makeChatKey(chatType: "p2p" | "group", chatId: string, senderOpenId?: string, threadId?: string): string {
    if (chatType === "p2p") {
      return `p2p:${senderOpenId || chatId}`;
    }
    if (threadId) {
      return `group:${chatId}:thread:${threadId}`;
    }
    return `group:${chatId}`;
  }

  /**
   * 发送消息到指定聊天的 session。
   *
   * 使用 Promise 链队列：同一 chatKey 的消息严格串行，
   * 上一条的 session.prompt() 完整执行完（含 LLM 调用和工具执行）后才处理下一条。
   *
   * @param key       chatKey
   * @param text      用户消息文本
   * @param meta      聊天元数据
   * @param onReply   回复回调，session.prompt() 完成后传入提取的 assistant 文本
   */
  async prompt(
    key: string,
    text: string,
    meta: FeishuSessionMeta,
    onReply: (text: string) => Promise<void>,
  ): Promise<void> {
    this.activeChatKey = key;

    // 确保元数据已记录
    this.ensureStateEntry(key);

    // Promise 链：接在上一条消息的处理 Promise 之后
    const previous = this.queues.get(key) || Promise.resolve();
    const next = previous.then(async () => {
      const session = await this.getOrCreateSession(key, meta);
      try {
        await session.prompt(text);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        _warn(`session.prompt failed for ${key}: ${msg}`);
      }
      const reply = extractLastAssistantText(session);
      await onReply(reply || "No response.");
    }).catch(async (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      _warn(`prompt error for ${key}: ${msg}`);
      await onReply(`Pi error: ${msg}`);
    });

    this.queues.set(key, next);
    await next;
  }

  /** 获取当前活跃的 chatKey */
  getActiveChatKey(): string | null {
    return this.activeChatKey;
  }

  /** 设置当前活跃的 chatKey */
  setActiveChatKey(key: string | null): void {
    this.activeChatKey = key;
  }

  /** 根据 chatKey 获取 meta */
  getMeta(chatKey: string): FeishuSessionMeta | undefined {
    const sessionFile = this.state.sessions[chatKey];
    if (!sessionFile) return undefined;
    // 从 sessionFile 反向推断元数据
    const parts = chatKey.split(":");
    if (parts[0] === "p2p") {
      return { chatId: "", chatKey, chatType: "p2p", senderOpenId: parts[1] };
    }
    const chatType: "group" = "group";
    const chatId = parts[1];
    const threadId = parts.length > 3 ? parts.slice(2).join(":") : undefined;
    return { chatId, chatKey, chatType, threadId };
  }

  /** 获取所有 session 映射信息 */
  getAllSessions(): SessionInfo[] {
    const result: SessionInfo[] = [];
    for (const [chatKey, sessionFile] of Object.entries(this.state.sessions)) {
      const meta = this.getMeta(chatKey);
      if (!meta) continue;
      result.push({ chatKey, sessionFile, meta });
    }
    return result;
  }

  /** 重置指定聊天（/new 命令） */
  async resetChat(chatKey: string): Promise<void> {
    // 等当前队列处理完
    const previous = this.queues.get(chatKey) || Promise.resolve();
    const next = previous.then(async () => {
      const cached = this.sessions.get(chatKey);
      if (cached) {
        try { (await cached).dispose(); } catch {}
      }
      this.sessions.delete(chatKey);
      delete this.state.sessions[chatKey];
      this.persistState();
    });
    this.queues.set(chatKey, next);
    await next;
  }

  // ─── 内部：Session 管理 ───────────────────────────

  private async getOrCreateSession(key: string, meta: FeishuSessionMeta): Promise<AgentSession> {
    const cached = this.sessions.get(key);
    if (cached) return cached;

    const created = this.createSession(key, meta);
    this.sessions.set(key, created);
    return created;
  }

  private async createSession(key: string, meta: FeishuSessionMeta): Promise<AgentSession> {
    const existingFile = this.state.sessions[key];

    try {
      const sessionManager = existingFile && existsSync(existingFile)
        ? SessionManager.open(existingFile, undefined, this.cwd)
        : SessionManager.create(this.cwd);

      const loader = new DefaultResourceLoader({
        cwd: this.cwd,
        agentDir: getAgentDir(),
      });

      // 避免递归加载扩展
      const prevChildEnv = process.env["PI_CHILD_SESSION"];
      process.env["PI_CHILD_SESSION"] = "1";
      try {
        await loader.reload();
      } finally {
        if (prevChildEnv === undefined) delete process.env["PI_CHILD_SESSION"];
        else process.env["PI_CHILD_SESSION"] = prevChildEnv;
      }

      const { session } = await createAgentSession({
        cwd: this.cwd,
        agentDir: getAgentDir(),
        authStorage: this.authStorage,
        modelRegistry: this.modelRegistry,
        sessionManager,
        resourceLoader: loader,
      });

      await session.bindExtensions({});

      // 持久化 session 文件路径
      if (session.sessionFile && this.state.sessions[key] !== session.sessionFile) {
        this.state.sessions[key] = session.sessionFile;
        this.persistState();
      }

      // 写入飞书元数据到 session 文件
      try {
        session.sessionManager?.appendCustomEntry?.("feishu_meta", {
          chatKey: key,
          chatId: meta.chatId,
          chatType: meta.chatType,
          threadId: meta.threadId,
          senderOpenId: meta.senderOpenId,
        });
      } catch (err) {
        _warn(`Failed to appendCustomEntry: ${err}`);
      }

      _log(`Session created/restored for ${key}: ${session.sessionId}`);
      return session;
    } catch (err) {
      _warn(`Failed to create session for ${key}: ${err}`);
      throw err;
    }
  }

  // ─── 内部：持久化 ─────────────────────────────────

  private ensureStateEntry(key: string): void {
    if (this.state.sessions[key] !== undefined) return;
    this.state.sessions[key] = "";
    this.persistState();
  }

  private loadState(): PersistedState {
    try {
      if (existsSync(this.statePath)) {
        const raw = readFileSync(this.statePath, "utf-8");
        const data = JSON.parse(raw);
        if (data && typeof data.sessions === "object" && !Array.isArray(data.sessions)) {
          _log(`Loaded session map from ${this.statePath}`);
          return { sessions: data.sessions as Record<string, string> };
        }
      }
    } catch (err) {
      _warn(`Failed to load session map: ${err}`);
    }
    return { sessions: {} };
  }

  private persistState(): void {
    try {
      writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), "utf-8");
    } catch (err) {
      _warn(`Failed to persist session map: ${err}`);
    }
  }
}

// ─── 工具函数 ───────────────────────────────────────

function extractLastAssistantText(session: AgentSession): string {
  const messages = [...(session.messages || [])].reverse();
  for (const msg of messages as any[]) {
    if (msg.role !== "assistant") continue;
    const content = msg.content;
    if (typeof content === "string") return content.trim();
    if (Array.isArray(content)) {
      return content
        .map((p: any) => (p?.type === "text" ? p.text : ""))
        .join("")
        .trim();
    }
  }
  return "";
}
