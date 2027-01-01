import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    // Starting a program takes several times longer on Windows, and many tests start a row of them (git, the command line itself).
    ...(process.platform === "win32" ? { testTimeout: 30_000, hookTimeout: 60_000 } : {}),
    setupFiles: ["./src/test-support/vitest-setup.ts"],
    // BRA-069: coverage floor set at the current level (CI baseline minus ~1 point
    // for platform variance) so regressions fail the build. Ratchet plan: raise the
    // floor by 5 points per week toward the 80% target, one PR per increase.
    coverage: {
      thresholds: { statements: 71, branches: 64, functions: 75, lines: 73 },
      provider: "v8",
      reporter: ["text-summary", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/__tests__/**", "src/**/__fixtures__/**", "src/**/fixtures/**", "src/test-support/**"],
    },
  },
});
