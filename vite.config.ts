import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:3001",
    },
  },
  build: {
    target: ["chrome87", "edge88", "firefox78", "safari14.1"],
    outDir: "dist/public",
    emptyOutDir: true,
  },
});
