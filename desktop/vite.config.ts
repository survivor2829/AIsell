import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { isBuiltin } from "node:module";
import path from "node:path";

const privilegedRoots = ["src/main", "rpa"].map(dir => path.resolve(__dirname, dir));

export default defineConfig({
  base: "./",
  // node_modules may be shared read-only between worktrees; cache stays local.
  cacheDir: ".build/vite",
  plugins: [react(), {
    name: "renderer-ipc-boundary",
    enforce: "pre",
    resolveId(id, importer) {
      if (importer && !importer.replaceAll("\\", "/").includes("/node_modules/") &&
          (isBuiltin(id) || id === "electron" || id.startsWith("electron/"))) {
        this.error(`Renderer must access ${id} through preload IPC (${importer})`);
      }
    },
    load(id) {
      const file = path.resolve(id.split("?")[0]);
      if (privilegedRoots.some(root => {
        const relative = path.relative(root, file);
        return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
      })) {
        this.error(`Renderer must access ${file} through preload IPC`);
      }
    }
  }],
  build: {
    outDir: process.env.VITE_XIAOXI_EDITION === "development"
      ? "dist-development"
      : process.env.VITE_XIAOXI_EDITION === "pilot" ? "dist-pilot" : "dist"
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    watch: {
      // Electron caches and generated media can be exclusively locked on Windows.
      ignored: ["**/.build/**", "**/sidecars/**", "**/dist*/**"]
    }
  }
});
