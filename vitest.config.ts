import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    setupFiles: ["./src/test-support/vitest-setup.ts"],
  },
});
