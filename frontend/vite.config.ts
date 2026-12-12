import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// On a local devnet (VITE_NETWORK=devnet) the app reads Yaci Store's
// Blockfrost-compatible API through this same-origin proxy.
const devnetProxy = {
  "/yaci": {
    target: process.env.YACI_STORE_URL || "http://localhost:8080",
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/yaci/, ""),
  },
};

export default defineConfig({
  plugins: [
    react(),
    // Mesh and its Cardano libraries use a few Node globals (Buffer, process).
    nodePolyfills({ globals: { Buffer: true, process: true, global: true } }),
  ],
  resolve: {
    // Keep the linked client (../off-chain) addressed through node_modules, so
    // its dependencies resolve the polyfill shims this package provides.
    preserveSymlinks: true,
  },
  server: {
    port: 5173,
    // deployments/*.json live at the repository root.
    fs: { allow: [".."] },
    proxy: devnetProxy,
  },
  preview: { proxy: devnetProxy },
  build: { target: "es2022", chunkSizeWarningLimit: 8000 },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
