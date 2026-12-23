import { defineConfig } from 'tsup';

const shared = {
  format: ['esm'] as const,
  dts: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  target: 'es2022' as const,
};

export default defineConfig([
  {
    ...shared,
    // Built together so that both share one declaration of `DatabaseClient`.
    // With a copy in each, the hooks cannot infer the schema from `db`.
    entry: { index: 'src/index.ts', 'react/index': 'src/react/index.ts' },
    clean: true,
    external: ['idb', 'react', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
  },
  {
    ...shared,
    entry: {
      'shared-worker/entry': 'src/shared-worker/entry.ts',
      'dedicated-worker/entry': 'src/dedicated-worker/entry.ts',
    },
    // Bundle idb so worker scripts are self-contained for SharedWorker /
    // static hosts (GitHub Pages). Bare `import 'idb'` cannot resolve in-browser.
    noExternal: ['idb'],
  },
  {
    ...shared,
    entry: {
      'conformance/index': 'src/conformance/index.ts',
      'conformance/cli': 'src/conformance/cli.ts',
    },
    dts: { entry: { 'conformance/index': 'src/conformance/index.ts' } },
  },
]);

