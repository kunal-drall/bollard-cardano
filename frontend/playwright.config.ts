// Browser tests of the app against a local devnet (see e2e/). The app is built
// for VITE_NETWORK=devnet and served by `vite preview`, which proxies /yaci to
// the devnet's Yaci Store API.

import { defineConfig, devices } from "@playwright/test";

const PORT = 4173;

export default defineConfig({
  testDir: "e2e",
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: "test-results",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    timeout: 300_000,
    reuseExistingServer: false,
    env: {
      VITE_NETWORK: "devnet",
      VITE_BLOCKFROST_PROJECT_ID: "",
      VITE_KOIOS_API_KEY: "",
      VITE_CHAIN_PROXY: "",
    },
  },
});
