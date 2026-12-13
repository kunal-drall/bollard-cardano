// Browser tests of the app (see e2e/). The app is built for VITE_NETWORK=devnet
// and served by `vite preview`, which proxies /yaci to the devnet's Yaci Store
// API. With BOLLARD_APP_DIR set, an already-built app is served from there
// instead (the deploy script smoke-tests its upload that way).

import { defineConfig, devices } from "@playwright/test";

const PORT = 4173;
const prebuilt = process.env.BOLLARD_APP_DIR;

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
    command: prebuilt
      ? `npx vite preview --outDir ${prebuilt} --port ${PORT} --strictPort`
      : `npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    timeout: 300_000,
    reuseExistingServer: false,
    env: {
      VITE_NETWORK: "devnet",
      VITE_BLOCKFROST_PROJECT_ID: "",
      VITE_DEMETER_API_KEY: "",
      VITE_KOIOS_API_KEY: "",
      VITE_CHAIN_PROXY: "",
    },
  },
});
