import { describe, it, expect } from "vitest";
import { FeishuClient } from "./feishu-client.js";

// Tests for static methods that don't need API access
describe("FeishuClient", () => {
  describe("buildTextCard", () => {
    it("should produce valid card JSON", () => {
      const card = FeishuClient.buildTextCard("hello");
      const str = JSON.stringify(card);
      expect(str).toContain("hello");
      expect(str).toContain('"schema":"2.0"');
      expect(str).toContain('"tag":"markdown"');
    });

    it("should truncate long text", () => {
      const long = "a".repeat(4000);
      const card = FeishuClient.buildTextCard(long);
      const str = JSON.stringify(card);
      expect(str.length).toBeLessThan(5000);
    });
  });

  describe("buildStreamingCard", () => {
    it("should include status and content", () => {
      const card = FeishuClient.buildStreamingCard("working...", "In Progress");
      const str = JSON.stringify(card);
      expect(str).toContain("In Progress");
      expect(str).toContain("working...");
    });

    it("should work without status", () => {
      const card = FeishuClient.buildStreamingCard("done");
      expect(JSON.stringify(card)).toContain("done");
    });
  });

  describe("buildFinalCard", () => {
    it("should produce clean markdown card", () => {
      const card = FeishuClient.buildFinalCard("final answer");
      const str = JSON.stringify(card);
      expect(str).toContain("final answer");
      expect(str).toContain('"markdown"');
    });
  });

  describe("safeText", () => {
    it("should truncate over 3500 chars", () => {
      const safe = (FeishuClient as any).safeText("a".repeat(4000), 3500);
      expect(safe.length).toBeLessThanOrEqual(3550);
      expect(safe).toContain("...");
    });

    it("should keep short text", () => {
      const safe = (FeishuClient as any).safeText("hello", 3500);
      expect(safe).toBe("hello");
    });
  });

  describe("v2Card", () => {
    it("should produce valid v2 card schema", () => {
      const card = (FeishuClient as any).v2Card([{ tag: "markdown", content: "test" }]);
      expect(card.schema).toBe("2.0");
      expect(card.body.elements).toHaveLength(1);
      expect(card.body.elements[0].tag).toBe("markdown");
    });
  });
});
