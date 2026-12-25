import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    env: { QSB_NETWORK: "mainnet" },
    include: ["examples/sdk/simulation.test.ts"],
    setupFiles: ["tests/setup/network-guard.ts"],
    testTimeout: 30000,
  },
});
