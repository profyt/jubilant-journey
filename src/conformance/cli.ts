#!/usr/bin/env node
import { runConformance } from './index.js';

// The package has no Node typings; this is all the CLI needs.
declare const process: { argv: string[]; exitCode?: number };

const HELP = `Check a sync server against the worker-sync-db protocol.

WARNING: this writes about 200 test documents with random ids and does not
remove them. Use a development server and test users.

Usage:
  worker-sync-db-conformance --push <url> --pull <url> --header 'K: V' [options]

Options:
  --push <url>            Push endpoint, e.g. http://localhost:8787/sync/push
  --pull <url>            Pull endpoint, e.g. http://localhost:8787/sync/pull
  --header 'K: V'         Header for the test user, repeatable
  --other-header 'K: V'   Header for a second user, repeatable; enables the
                          user isolation check
  --collection <name>     Collection to write to (default: conformance)
  --help                  Show this help

Exit code: 0 when no check failed, 1 when a check failed, 2 on wrong usage.`;

class UsageError extends Error {}

function addHeader(headers: Record<string, string>, flag: string, value: string): void {
  const colon = value.indexOf(':');
  // The value may be a credential, so it is not echoed.
  if (colon < 1) throw new UsageError(`${flag} needs the form 'Name: value'`);
  headers[value.slice(0, colon).trim()] = value.slice(colon + 1).trim();
}

function httpUrl(flag: string, value: string | undefined): string {
  if (!value) throw new UsageError(`${flag} is required`);
  if (!/^https?:\/\/[^/]/i.test(value)) {
    throw new UsageError(`${flag} needs an absolute http(s) URL`);
  }
  return value;
}

async function main(args: string[]): Promise<void> {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    if (args.length === 0) process.exitCode = 2;
    return;
  }

  const values = new Map<string, string>();
  const headers: Record<string, string> = {};
  const otherUserHeaders: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    const value = args[i + 1];
    if (!['--push', '--pull', '--header', '--other-header', '--collection'].includes(flag)) {
      throw new UsageError(`Unknown option ${flag}`);
    }
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    if (flag === '--header') addHeader(headers, flag, value);
    else if (flag === '--other-header') addHeader(otherUserHeaders, flag, value);
    else values.set(flag, value);
  }

  const { passed, results } = await runConformance({
    pushUrl: httpUrl('--push', values.get('--push')),
    pullUrl: httpUrl('--pull', values.get('--pull')),
    headers,
    otherUserHeaders:
      Object.keys(otherUserHeaders).length > 0 ? otherUserHeaders : undefined,
    collection: values.get('--collection'),
  });
  for (const { name, status, detail } of results) {
    console.log(`${status.toUpperCase()}  ${name}${detail ? `\n      ${detail}` : ''}`);
  }
  const count = (status: string) => results.filter((r) => r.status === status).length;
  console.log(
    `\n${count('pass')} passed, ${count('fail')} failed, ${count('skip')} skipped`,
  );
  if (!passed) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  if (error instanceof UsageError) console.error('Run with --help for usage.');
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
