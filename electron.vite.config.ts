import { defineConfig } from 'electron-vite'

// 目录遵循 electron-vite 约定：
//   src/main/index.ts       → out/main/index.js
//   src/preload/index.ts    → out/preload/index.mjs
//   src/renderer/index.html → out/renderer/
export default defineConfig({
  main: {},
  preload: {},
  renderer: {},
})
