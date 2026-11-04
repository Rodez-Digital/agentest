export default {
  test: {
    include: ['*.e2e.test.ts'],
    exclude: ['.repo-*/**'],
    testTimeout: 120_000,
    maxWorkers: 1,
  },
}
