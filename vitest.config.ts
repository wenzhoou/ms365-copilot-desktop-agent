import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // 受限环境下 fork 会被沙箱拒绝（EPERM），统一用单线程 worker
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
  },
})
