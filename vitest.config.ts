import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Tests may use node:fs, node:path, etc.
    environment: "node",
  },
});
