import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, unlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserNameCache } from "./user-name-cache.js";

describe("UserNameCache", () => {
  const tmpFile = join(tmpdir(), `feishu-user-names-test-${Date.now()}.json`);
  let cache: UserNameCache;

  beforeEach(() => {
    // Ensure no stale file
    try { unlinkSync(tmpFile); } catch {}
    cache = new UserNameCache(tmpFile);
  });

  afterEach(() => {
    try { unlinkSync(tmpFile); } catch {}
  });

  it("should start empty", () => {
    cache.load();
    expect(cache.get("ou_xxx")).toBeUndefined();
  });

  it("should store and retrieve names", () => {
    cache.load();
    cache.set("ou_xxx", "张三");
    expect(cache.get("ou_xxx")).toBe("张三");
  });

  it("should persist to file and reload", () => {
    cache.load();
    cache.set("ou_xxx", "张三");
    cache.set("ou_yyy", "李四");
    cache.persist();

    // Create a new cache loading from the same file
    const cache2 = new UserNameCache(tmpFile);
    cache2.load();
    expect(cache2.get("ou_xxx")).toBe("张三");
    expect(cache2.get("ou_yyy")).toBe("李四");
    expect(cache2.get("ou_zzz")).toBeUndefined();
  });

  it("should overwrite existing entries", () => {
    cache.load();
    cache.set("ou_xxx", "张三");
    cache.set("ou_xxx", "张三三");
    expect(cache.get("ou_xxx")).toBe("张三三");
  });

  it("should handle empty file gracefully", () => {
    // File doesn't exist yet
    cache.load();
    expect(cache.get("ou_xxx")).toBeUndefined();
  });

  it("should handle corrupt JSON gracefully", () => {
    // Write invalid JSON
    const { writeFileSync } = require("node:fs");
    writeFileSync(tmpFile, "not-json{broken", "utf-8");
    cache.load();
    expect(cache.get("ou_xxx")).toBeUndefined();
  });

  it("resolve should return cached name without API call", async () => {
    cache.load();
    cache.set("ou_xxx", "张三");
    // resolve with a mock client that should NOT be called
    const mockClient = {
      request: () => { throw new Error("should not be called"); },
    };
    const name = await cache.resolve("ou_xxx", mockClient);
    expect(name).toBe("张三");
  });

  it("resolve should call API on cache miss", async () => {
    cache.load();
    let called = false;
    const mockClient = {
      request: async (opts: { url: string }) => {
        called = true;
        expect(opts.url).toContain("ou_new");
        return { data: { user: { name: "新用户" } } };
      },
    };
    const name = await cache.resolve("ou_new", mockClient);
    expect(name).toBe("新用户");
    expect(called).toBe(true);
    // Should be cached now
    expect(cache.get("ou_new")).toBe("新用户");
  });

  it("resolve should return undefined on API error", async () => {
    cache.load();
    const mockClient = {
      request: async () => { throw new Error("API failure"); },
    };
    const name = await cache.resolve("ou_fail", mockClient);
    expect(name).toBeUndefined();
  });

  it("resolve should handle missing name in response", async () => {
    cache.load();
    const mockClient = {
      request: async () => ({ data: { user: {} } }), // no name field
    };
    const name = await cache.resolve("ou_noname", mockClient);
    expect(name).toBeUndefined();
  });
});
