import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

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
  },
  build: { target: "es2022", chunkSizeWarningLimit: 8000 },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
