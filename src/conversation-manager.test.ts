import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { unlinkSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationManager } from "./conversation-manager.js";
import type { FeishuSessionMeta } from "./conversation-manager.js";

describe("ConversationManager", () => {
  const tmpDir = join(tmpdir(), `feishu-cm-test-${Date.now()}`);
  const dataDir = join(tmpDir, "feishu-data");
  const statePath = join(dataDir, "session-map.json");

  beforeEach(() => {
    try { mkdirSync(dataDir, { recursive: true }); } catch {}
    try { unlinkSync(statePath); } catch {}
  });

  afterEach(() => {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  describe("makeChatKey", () => {
    it("should generate p2p key", () => {
      expect(ConversationManager.makeChatKey("p2p", "oc_xxx", "ou_alice")).toBe("p2p:ou_alice");
    });

    it("should use chatId as fallback for p2p when senderOpenId is missing", () => {
      expect(ConversationManager.makeChatKey("p2p", "oc_xxx")).toBe("p2p:oc_xxx");
    });

    it("should generate group key", () => {
      expect(ConversationManager.makeChatKey("group", "oc_group")).toBe("group:oc_group");
    });

    it("should generate thread key when threadId is present", () => {
      expect(ConversationManager.makeChatKey("group", "oc_group", "ou_alice", "omt_thread")).toBe("group:oc_group:thread:omt_thread");
    });
  });

  describe("persistence", () => {
    it("should start empty when no state file exists", () => {
      const cm = new ConversationManager(tmpDir, dataDir);
      expect(cm.getAllSessions()).toHaveLength(0);
    });

    it("should load existing session map from state file", () => {
      const data = JSON.stringify({
        sessions: {
          "p2p:ou_alice": "/tmp/ses_1.jsonl",
          "group:oc_group": "/tmp/ses_2.jsonl",
        },
      });
      writeFileSync(statePath, data, "utf-8");

      const cm = new ConversationManager(tmpDir, dataDir);
      const sessions = cm.getAllSessions();
      expect(sessions).toHaveLength(2);

      const p2p = sessions.find((s) => s.chatKey === "p2p:ou_alice");
      expect(p2p).toBeDefined();
      expect(p2p!.meta.chatType).toBe("p2p");
      expect(p2p!.sessionFile).toBe("/tmp/ses_1.jsonl");

      const group = sessions.find((s) => s.chatKey === "group:oc_group");
      expect(group).toBeDefined();
      expect(group!.meta.chatType).toBe("group");
    });

    it("should handle corrupt JSON gracefully", () => {
      writeFileSync(statePath, "corrupt{json", "utf-8");
      const cm = new ConversationManager(tmpDir, dataDir);
      expect(cm.getAllSessions()).toHaveLength(0);
    });

    it("should return data directory path", () => {
      const cm = new ConversationManager(tmpDir, dataDir);
      expect(cm.getDataDir()).toBe(dataDir);
    });

    it("should use default path when none provided", () => {
      const cm = new ConversationManager(tmpDir);
      expect(cm.getDataDir()).toContain(".pi/agent/feishu-data");
    });
  });

  describe("getMeta", () => {
    it("should return undefined for unknown key", () => {
      const cm = new ConversationManager(tmpDir, dataDir);
      expect(cm.getMeta("unknown")).toBeUndefined();
    });
  });

  describe("getAllSessions", () => {
    it("should be empty initially", () => {
      const cm = new ConversationManager(tmpDir, dataDir);
      expect(cm.getAllSessions()).toEqual([]);
    });
  });
});
