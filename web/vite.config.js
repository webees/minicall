import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

function routePages(server) {
  server.middlewares.use((request, response, next) => {
    const path = request.url.split("?")[0];
    if (["/", "/debug", "/debug/", "/diagnose", "/diagnose/"].includes(path)) {
      request.url = "/app.html" + request.url.slice(path.length);
    }
    next();
  });
}

export default defineConfig({
  define: { __VUE_OPTIONS_API__: false },
  plugins: [vue(), {
    name: "minicall-pages",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "LICENSE", source: readFileSync(new URL("../LICENSE", import.meta.url)) });
    },
    configureServer: routePages,
    configurePreviewServer: routePages
  }, {
    name: "preload-app-styles",
    apply: "build",
    transformIndexHtml(html) {
      return html.replaceAll('<link rel="stylesheet"', '<link rel="preload" as="style"');
    }
  }],
  build: {
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: "app.html"
    }
  },
  server: {
    port: 5173,
    proxy: {
      "/ws": {
        target: "ws://localhost:8080",
        ws: true
      }
    }
  }
});
