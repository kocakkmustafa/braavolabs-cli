import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    setupFiles: ["./src/test-support/vitest-setup.ts"],
    // BRA-069: measurement only; no thresholds yet.
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/__tests__/**", "src/**/__fixtures__/**", "src/**/fixtures/**", "src/test-support/**"],
    },
  },
});
