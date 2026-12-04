import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    // macOS writes AppleDouble sidecars (._foo.ts) on exFAT/FAT volumes such as
    // USB drives; they are binary metadata, not source, and esbuild chokes on
    // them when the glob above matches.
    exclude: ["**/node_modules/**", "**/dist/**", "**/._*", "**/.{idea,git,cache,output,temp}/**"],
    globals: false,
  },
});
