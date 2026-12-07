import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import hoverGate from "./scripts/postcss-hover-gate.js";

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  /* :hover only under a mouse, and the same look as a press under a finger
     (scripts/postcss-hover-gate.js): a touch screen otherwise leaves the
     hover look stuck on whatever was last tapped. */
  css: { postcss: { plugins: [hoverGate()] } },
  build: {
    /* Font files stay files. Vite inlines anything under 4KB, which put every
       small subset (and its unused .woff fallback) into the stylesheet as
       base64 — 45KB of CSS parsed on every load for glyphs never shown. As
       files, the browser fetches only the subsets a page actually uses. */
    assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined),
  },
  server: {
    proxy: {
      '/api': 'http://localhost:4001',
    },
  },
});
