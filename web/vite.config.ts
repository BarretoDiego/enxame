import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, "../internal/webui/dist"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5179,
    proxy: {
      "/v1": "http://127.0.0.1:4640",
      "/.well-known": "http://127.0.0.1:4640",
      "/healthz": "http://127.0.0.1:4640",
    },
  },
});
