/**
 * Type-checks every TypeScript example in the docs against the built package,
 * the way a reader's strict project would. Run `npm run build` first.
 *
 * Opt out with ```ts nocheck, for signatures and pseudocode.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'node_modules/.cache/doc-snippets');
const inDir = (dir) =>
  readdirSync(path.join(root, dir))
    .filter((name) => name.endsWith('.md'))
    .map((name) => `${dir}/${name}`);
const documents = [
  'README.md',
  'llms.txt',
  'llms-full.txt',
  'examples/sync-server/README.md',
  ...['docs', 'site', 'site/guide', 'site/examples'].flatMap(inDir),
  ...['site/ru', 'site/ru/guide', 'site/ru/examples'].flatMap(inDir),
];

/** Names that examples use without repeating how they were made. */
const context = `
import type * as Lib from 'worker-sync-db';
import type * as Hooks from 'worker-sync-db/react';
import type { schema as appSchema } from './schema';
declare global {
  const schema: typeof appSchema;
  const db: Lib.DatabaseClient<typeof appSchema>;
  const createDatabase: typeof Lib.createDatabase;
  const sharedWorkerUrl: typeof Lib.sharedWorkerUrl;
  const dedicatedWorkerUrl: typeof Lib.dedicatedWorkerUrl;
  const useQuery: typeof Hooks.useQuery;
  const useLiveQuery: typeof Hooks.useLiveQuery;
  const useSubscribe: typeof Hooks.useSubscribe;
  const useDatabase: typeof Hooks.useDatabase;
  const useSyncStatus: typeof Hooks.useSyncStatus;
  const token: string;
  const tenantId: string;
  function getAccessToken(options: { refresh: boolean }): Promise<string>;
}
`;
const schemaModule = `
import { defineCollection, defineSchema } from 'worker-sync-db';
export type Todo = { id: string; title: string; status: string };
export const schema = defineSchema({
  todos: defineCollection<Todo>({ keyPath: 'id', indexes: { byStatus: 'status' } }),
});
`;

mkdirSync(outDir, { recursive: true });
const write = (name, text) => {
  const file = path.join(outDir, name);
  writeFileSync(file, text);
  return file;
};

// Modules that examples import by a relative path.
const dbModule = `
import type { DatabaseClient } from 'worker-sync-db';
import { schema } from './schema';
export { schema };
export type AppSchema = typeof schema;
export declare function openAppDb(): Promise<DatabaseClient<AppSchema>>;
`;
// \`?url\` imports are resolved by the reader's bundler.
const bundler = `declare module '*?url' { const url: string; export default url; }`;

const files = [
  write('schema.ts', schemaModule),
  write('db.ts', dbModule),
  write('AppDatabase.ts', `export { schema } from './schema';`),
  write('context.d.ts', context),
  write('bundler.d.ts', bundler),
];
const origins = new Map();
let skipped = 0;
for (const document of documents) {
  const text = readFileSync(path.join(root, document), 'utf8');
  for (const match of text.matchAll(/^```(typescript|tsx?)([^\n]*)\n(.*?)^```/gms)) {
    const [, language, flags, code] = match;
    if (/\bnocheck\b/.test(flags)) {
      skipped++;
      continue;
    }
    const line = text.slice(0, match.index).split('\n').length + 1;
    // A list of options, such as `remote: { ... },`, belongs to createDatabase.
    const isOptions = /^\s*(remote|resolveConflict|syncOptions|onConflict):/.test(code);
    const body = isOptions
      ? `await createDatabase({ schema, dbName: 'app',\n${code}});`
      : code;
    const name = `${document.replace(/\W/g, '_')}_${line}.${language === 'tsx' ? 'tsx' : 'ts'}`;
    const file = write(name, `${body}\nexport {};\n`);
    files.push(file);
    origins.set(file, { document, line: line - (isOptions ? 1 : 0) });
  }
}

const program = ts.createProgram(files, {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  jsx: ts.JsxEmit.ReactJSX,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
  paths: {
    'worker-sync-db': [path.join(root, 'dist/index.d.ts')],
    'worker-sync-db/react': [path.join(root, 'dist/react/index.d.ts')],
  },
});

let errors = 0;
for (const { file, start = 0, messageText } of ts.getPreEmitDiagnostics(program)) {
  errors++;
  const message = ts.flattenDiagnosticMessageText(messageText, '\n  ');
  const origin = file && origins.get(path.normalize(file.fileName));
  const at = file ? file.getLineAndCharacterOfPosition(start).line : 0;
  console.error(
    origin ? `${origin.document}:${origin.line + at}` : (file?.fileName ?? 'config'),
    message,
  );
}
console.log(`${origins.size} examples checked, ${skipped} skipped, ${errors} errors`);
process.exitCode = errors > 0 ? 1 : 0;
