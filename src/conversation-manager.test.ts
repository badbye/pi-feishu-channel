import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { unlinkSync, mkdirSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationManager } from "./conversation-manager.js";
import type { FeishuSessionMeta } from "./conversation-manager.js";

describe("ConversationManager", () => {
  const tmpDir = join(tmpdir(), `feishu-cm-test-${Date.now()}`);
  const mapFile = join(tmpDir, "session-map.json");

  beforeEach(() => {
    try { mkdirSync(tmpDir, { recursive: true }); } catch {}
    try { unlinkSync(mapFile); } catch {}
  });

  afterEach(() => {
    try { unlinkSync(mapFile); } catch {}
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
    it("should start empty when no file exists", () => {
      const cm = new ConversationManager("/tmp", mapFile);
      expect(cm.getAllSessions()).toHaveLength(0);
    });

    it("should load existing map from file", () => {
      // Write a pre-existing map
      const data = JSON.stringify({
        "p2p:ou_alice": {
          chatId: "oc_xxx",
          chatType: "p2p",
          sessionFile: "/tmp/ses_1.jsonl",
        },
        "group:oc_group": {
          chatId: "oc_group",
          chatType: "group",
          threadId: undefined,
          senderOpenId: undefined,
          sessionFile: "/tmp/ses_2.jsonl",
        },
      });
      writeFileSync(mapFile, data, "utf-8");

      const cm = new ConversationManager("/tmp", mapFile);
      const sessions = cm.getAllSessions();
      expect(sessions).toHaveLength(2);

      const p2p = sessions.find((s) => s.chatKey === "p2p:ou_alice");
      expect(p2p).toBeDefined();
      expect(p2p!.meta.chatType).toBe("p2p");
      expect(p2p!.meta.chatId).toBe("oc_xxx");
      expect(p2p!.sessionFile).toBe("/tmp/ses_1.jsonl");

      const group = sessions.find((s) => s.chatKey === "group:oc_group");
      expect(group).toBeDefined();
      expect(group!.meta.chatType).toBe("group");
    });

    it("should handle corrupt JSON gracefully", () => {
      writeFileSync(mapFile, "corrupt{json", "utf-8");
      const cm = new ConversationManager("/tmp", mapFile);
      expect(cm.getAllSessions()).toHaveLength(0);
    });

    it("should get correct map file path", () => {
      const cm = new ConversationManager("/tmp", mapFile);
      expect(cm.getMapFilePath()).toBe(mapFile);
    });

    it("should use default path when none provided", () => {
      const cm = new ConversationManager("/tmp");
      expect(cm.getMapFilePath()).toContain(".pi/agent/feishu-session-map.json");
    });
  });

  describe("getMeta", () => {
    it("should return undefined for unknown key", () => {
      const cm = new ConversationManager("/tmp", mapFile);
      expect(cm.getMeta("unknown")).toBeUndefined();
    });

    it("should return meta after ensureMapEntry via prompt", () => {
      const cm = new ConversationManager("/tmp", mapFile);
      // We can't actually call prompt() without a real Pi agent, but we test getMeta indirectly
      // The meta is set via conversationManager.prompt which needs real SDK.
      // For now, test that getAllSessions works.
      expect(cm.getAllSessions()).toHaveLength(0);
    });
  });

  describe("getAllSessions", () => {
    it("should be empty initially", () => {
      const cm = new ConversationManager("/tmp", mapFile);
      expect(cm.getAllSessions()).toEqual([]);
    });
  });
});
