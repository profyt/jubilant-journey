import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Not *.test.ts: the library's own test run at the repo root would pick
    // that up without this package's dependencies installed.
    include: ['test/**/*.suite.ts'],
  },
});
