/**
 * user-name-cache.ts — 飞书用户名称缓存
 *
 * 通过飞书联系人 API 查询用户昵称，缓存到内存和文件。
 * 避免每次消息都重复请求，启动时加载已有缓存。
 *
 * 查询接口：POST /open-apis/contact/v3/users/batch_get_id
 * 响应格式：{ data: { user_list: [{ open_id, name }] } }
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

// ─── 日志 ─────────────────────────────────────────────

const DEBUG = false;
function _log(...args: unknown[]): void {
  if (DEBUG) console.log("[UserNameCache]", ...args);
}
function _warn(...args: unknown[]): void {
  console.warn("[UserNameCache]", ...args);
}

// ─── Lark SDK client 的类型（只取我们需要的部分）──────────

interface ApiClient {
  request: (opts: { url: string; method: string; params?: any; data?: any }) => Promise<any>;
}

// ─── UserNameCache ────────────────────────────────────

export class UserNameCache {
  /** open_id → name */
  private cache: Map<string, string> = new Map();
  /** 持久化文件路径 */
  private readonly filePath: string;
  /** 是否已加载 */
  private loaded = false;
  /** 最近持久化时间戳（防抖） */
  private lastPersistAt = 0;
  private readonly PERSIST_DEBOUNCE_MS = 5000;
  /** 自上次持久化以来的新增数 */
  private pendingCount = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  // ─── 加载/持久化 ────────────────────────────────────

  /** 从文件加载缓存 */
  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (existsSync(this.filePath)) {
        const raw = readFileSync(this.filePath, "utf-8");
        const data = JSON.parse(raw);
        if (data && typeof data === "object" && !Array.isArray(data)) {
          for (const [openId, name] of Object.entries(data)) {
            if (typeof openId === "string" && typeof name === "string") {
              this.cache.set(openId, name);
            }
          }
        }
        _log(`Loaded ${this.cache.size} user names from ${this.filePath}`);
      }
    } catch (err) {
      _warn(`Failed to load user name cache: ${err}`);
    }
  }

  /** 写入文件 */
  persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const obj: Record<string, string> = {};
      for (const [openId, name] of this.cache) {
        obj[openId] = name;
      }
      writeFileSync(this.filePath, JSON.stringify(obj, null, 2), "utf-8");
      this.lastPersistAt = Date.now();
      this.pendingCount = 0;
      _log(`Persisted ${this.cache.size} user names`);
    } catch (err) {
      _warn(`Failed to persist user name cache: ${err}`);
    }
  }

  /** 带防抖的持久化 */
  private persistDebounced(): void {
    this.pendingCount++;
    const now = Date.now();
    if (now - this.lastPersistAt < this.PERSIST_DEBOUNCE_MS) return;
    this.persist();
  }

  // ─── 查询 ──────────────────────────────────────────

  /** 获取缓存的用户名（不发起网络请求） */
  get(openId: string): string | undefined {
    return this.cache.get(openId);
  }

  /** 添加用户名到缓存 */
  set(openId: string, name: string): void {
    this.cache.set(openId, name);
    this.persistDebounced();
  }

  /**
   * 异步获取用户名：先查缓存，未命中则调飞书 API。
   * 查询成功后自动缓存并持久化。
   * 查询失败时不阻塞，返回 undefined。
   */
  async resolve(
    openId: string,
    client: ApiClient,
  ): Promise<string | undefined> {
    const cached = this.get(openId);
    if (cached) return cached;

    try {
      const res = await client.request({
        url: `/open-apis/contact/v3/users/${openId}`,
        method: "GET",
        params: { user_id_type: "open_id" },
      });
      const user = (res as any)?.data?.user;
      const name = user?.name;
      if (name) {
        this.cache.set(openId, name);
        this.persistDebounced();
        return name;
      }
      _warn(`No name in API response for ${openId}`);
      return undefined;
    } catch (err) {
      _warn(`Failed to resolve user name for ${openId}: ${err}`);
      return undefined;
    }
  }
}
