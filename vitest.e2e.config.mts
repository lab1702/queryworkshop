import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/e2e/*.test.ts'],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    // expect.poll gives up after a second unless told otherwise, which a loaded machine does not always meet.
    expect: { poll: { timeout: 15_000 } },
    fileParallelism: false
  }
})
