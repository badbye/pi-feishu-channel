/**
 * conversation-manager.ts — 每个飞书聊天对应独立的 Pi session
 *
 * 支持私聊/群聊/话题各自独立 session，映射关系持久化到文件。
 * 参考 pi-feishu-lark 的 ConversationManager，适配 pi-feishu 架构。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRegistry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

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

// ─── Constants ────────────────────────────────────────

export const DEFAULT_MAP_PATH = join(homedir(), ".pi", "agent", "feishu-session-map.json");

// ─── ConversationManager ──────────────────────────────

export class ConversationManager {
  /** chatKey → { sessionFile, meta } 映射（持久化） */
  private readonly sessionMap: Map<string, FeishuSessionMeta & { sessionFile: string }> = new Map();
  /** chatKey → AgentSession 缓存（内存，可重建） */
  private readonly sessionCache: Map<string, any> = new Map();
  /** 当前活跃的 chatKey（用于事件路由） */
  private activeChatKey: string | null = null;

  private readonly mapFilePath: string;

  constructor(
    private readonly cwd: string,
    mapFilePath?: string,
  ) {
    this.mapFilePath = mapFilePath || DEFAULT_MAP_PATH;
    this.loadMap();
  }

  /** 获取当前使用的映射文件路径 */
  getMapFilePath(): string {
    return this.mapFilePath;
  }

  // ─── 公开 API ─────────────────────────────────────

  /**
   * 生成 chatKey。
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
   * 如果该聊天还没有 session 则自动创建。
   */
  async prompt(chatKey: string, text: string, meta: FeishuSessionMeta): Promise<void> {
    this.activeChatKey = chatKey;

    // 持久化元数据
    this.ensureMapEntry(chatKey, meta);

    // 获取或创建 session
    const session = await this.getOrCreateSession(chatKey, meta);
    if (!session) {
      _warn(`No session for ${chatKey}, skipping`);
      return;
    }

    // 发送消息（await 确保异常能被捕获，不变成 unhandled rejection）
    try {
      await session.prompt(text);
    } catch (err) {
      _warn(`session.prompt failed for ${chatKey}: ${err}`);
    }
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
    const entry = this.sessionMap.get(chatKey);
    if (entry) {
      return {
        chatId: entry.chatId,
        chatKey,
        chatType: entry.chatType,
        threadId: entry.threadId,
        senderOpenId: entry.senderOpenId,
      };
    }
    return undefined;
  }

  /** 获取所有 session 映射信息 */
  getAllSessions(): SessionInfo[] {
    const result: SessionInfo[] = [];
    for (const [chatKey, entry] of this.sessionMap) {
      result.push({
        chatKey,
        sessionFile: entry.sessionFile,
        meta: {
          chatId: entry.chatId,
          chatKey,
          chatType: entry.chatType,
          threadId: entry.threadId,
          senderOpenId: entry.senderOpenId,
        },
      });
    }
    return result;
  }

  /** 重置指定聊天（/new 命令） */
  async resetChat(chatKey: string): Promise<void> {
    const cached = this.sessionCache.get(chatKey);
    if (cached) {
      try { (await cached).dispose(); } catch {}
    }
    this.sessionCache.delete(chatKey);
    this.sessionMap.delete(chatKey);
    this.persistMap();
  }

  // ─── 内部方法 ─────────────────────────────────────

  private async getOrCreateSession(chatKey: string, meta: FeishuSessionMeta): Promise<any> {
    // 先查缓存
    const cached = this.sessionCache.get(chatKey);
    if (cached) {
      try {
        return await cached;
      } catch {
        this.sessionCache.delete(chatKey);
      }
    }

    // 创建 session
    const promise = this.createSession(chatKey, meta);
    this.sessionCache.set(chatKey, promise);
    const session = await promise;

    // 写入元数据到 Pi session 文件
    try {
      session.sessionManager?.appendCustomEntry?.("feishu_meta", {
        chatKey,
        chatId: meta.chatId,
        chatType: meta.chatType,
        threadId: meta.threadId,
        senderOpenId: meta.senderOpenId,
      });
    } catch (err) {
      _warn(`Failed to appendCustomEntry: ${err}`);
    }

    return session;
  }

  private async createSession(chatKey: string, meta: FeishuSessionMeta): Promise<any> {
    const entry = this.sessionMap.get(chatKey);

    try {
      let sessionManager: SessionManager | undefined;

      if (entry?.sessionFile && existsSync(entry.sessionFile)) {
        // 恢复已有 session
        sessionManager = SessionManager.open(entry.sessionFile, undefined, this.cwd);
      } else {
        // 创建新 session
        sessionManager = SessionManager.create(this.cwd);
      }

      const authStorage = AuthStorage.create();
      const modelRegistry = ModelRegistry.create(authStorage);
      const loader = new DefaultResourceLoader({ cwd: this.cwd, agentDir: getAgentDir() });
      await loader.reload();

      const { session } = await createAgentSession({
        cwd: this.cwd,
        agentDir: getAgentDir(),
        authStorage,
        modelRegistry,
        sessionManager,
        resourceLoader: loader,
      });

      await session.bindExtensions({});

      // 更新映射文件的 sessionFile
      if (session.sessionFile) {
        const current = this.sessionMap.get(chatKey);
        if (current) {
          current.sessionFile = session.sessionFile;
        } else {
          this.sessionMap.set(chatKey, {
            chatId: meta.chatId,
            chatKey,
            chatType: meta.chatType,
            threadId: meta.threadId,
            senderOpenId: meta.senderOpenId,
            sessionFile: session.sessionFile,
          });
        }
        this.persistMap();
      }

      _log(`Session created/restored for ${chatKey}: ${session.sessionId}`);

      // 订阅事件以跟踪活跃状态
      // 注意：这里不清空 activeChatKey，让 pi.on("agent_end") 全局事件处理
      session.subscribe((event: any) => {
        if (event.type === "turn_end") {
          this.activeChatKey = chatKey;
        }
      });

      return session;
    } catch (err) {
      _warn(`Failed to create session for ${chatKey}: ${err}`);
      throw err;
    }
  }

  // ─── 持久化 ───────────────────────────────────────

  private ensureMapEntry(chatKey: string, meta: FeishuSessionMeta): void {
    if (this.sessionMap.has(chatKey)) return;
    this.sessionMap.set(chatKey, {
      chatId: meta.chatId,
      chatKey,
      chatType: meta.chatType,
      threadId: meta.threadId,
      senderOpenId: meta.senderOpenId,
      sessionFile: "",
    });
    this.persistMap();
  }

  private loadMap(): void {
    try {
      if (existsSync(this.mapFilePath)) {
        const raw = readFileSync(this.mapFilePath, "utf-8");
        const data = JSON.parse(raw);
        if (data && typeof data === "object") {
          for (const [key, val] of Object.entries(data)) {
            const entry = val as any;
            if (entry?.chatId && entry?.chatType) {
              this.sessionMap.set(key, {
                chatId: entry.chatId,
                chatKey: key,
                chatType: entry.chatType,
                threadId: entry.threadId,
                senderOpenId: entry.senderOpenId,
                sessionFile: entry.sessionFile || "",
              });
            }
          }
        }
        _log(`Loaded ${this.sessionMap.size} session mappings from ${this.mapFilePath}`);
      }
    } catch (err) {
      _warn(`Failed to load session map: ${err}`);
    }
  }

  private persistMap(): void {
    try {
      mkdirSync(dirname(this.mapFilePath), { recursive: true });
      const obj: Record<string, any> = {};
      for (const [key, entry] of this.sessionMap) {
        obj[key] = {
          chatId: entry.chatId,
          chatType: entry.chatType,
          threadId: entry.threadId,
          senderOpenId: entry.senderOpenId,
          sessionFile: entry.sessionFile,
        };
      }
      writeFileSync(this.mapFilePath, JSON.stringify(obj, null, 2), "utf-8");
    } catch (err) {
      _warn(`Failed to persist session map: ${err}`);
    }
  }
}
