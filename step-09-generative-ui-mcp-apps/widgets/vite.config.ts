import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import { defineConfig, type InlineConfig } from "vite";

const widgetsDir = dirname(fileURLToPath(import.meta.url));

/**
 * The Vite config for one widget. Each widget is its own folder with an
 * index.html, and builds to one self-contained HTML file: viteSingleFile
 * inlines every script and stylesheet, so React and the ext-apps runtime
 * travel inside the page. The host's iframe blocks outside script and style
 * fetches by default, so a page that loaded anything from a CDN would render
 * blank.
 */
export function widgetConfig(name: string): InlineConfig {
  return {
    configFile: false,
    root: join(widgetsDir, name),
    // Lets every widget import from widgets/shared/ with a short path.
    resolve: { alias: { "@shared": join(widgetsDir, "shared") } },
    plugins: [react(), viteSingleFile()],
    logLevel: "warn",
    build: {
      outDir: join(widgetsDir, "dist", name),
      emptyOutDir: true,
      // Keep one file: no separate chunk or asset files to serve.
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    },
  };
}

// `npx vite --config widgets/vite.config.ts` with WIDGET=<name> serves one
// widget in a normal browser tab, for quick local work on its layout.
export default defineConfig(widgetConfig(process.env.WIDGET ?? "orders-table"));
