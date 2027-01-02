import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repoRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const oxlintBinary = path.join(repoRoot, 'node_modules', '.bin', 'oxlint');

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly filename: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlint = (fixture: string) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', 'oxlintrc.json', '--format', 'json', fixture],
    { cwd: fixtureDirectory },
    (error, stdout) => {
      resolve({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
        stdout,
      });
    }
  );
  return promise;
};

test('reports exactly the credentialed fetches without redirect refusal', async () => {
  const fixture = 'credentialed-fetch.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.endsWith('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      d =>
        d.code === 'credentialed-fetch(require-redirect-refusal)' &&
        d.message.includes("redirect: 'manual'") &&
        d.message.includes('fetch_redirect_error')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(d => source.slice(0, d.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 31);
  assert.equal(exitCode, 1);
});

test('accepts uncredentialed calls, redirected calls, and forwarding wrappers', async () => {
  const { exitCode, stdout } = await runOxlint('valid-fetch.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('enforces redirect refusal on web routers and scripts', async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'credentialed-fetch-'));
  try {
    symlinkSync(path.join(repoRoot, 'node_modules'), path.join(tempRoot, 'node_modules'), 'dir');
    writeFileSync(
      path.join(tempRoot, 'oxlintrc.json'),
      JSON.stringify({ extends: [path.join(repoRoot, '.oxlintrc.json')] })
    );
    const routerDirectory = path.join(tempRoot, 'apps/web/src/routers');
    const scriptDirectory = path.join(tempRoot, 'apps/web/src/scripts');
    mkdirSync(routerDirectory, { recursive: true });
    mkdirSync(scriptDirectory, { recursive: true });
    const routerViolation = path.join(routerDirectory, 'violation.ts');
    const routerSafe = path.join(routerDirectory, 'safe.ts');
    const scriptViolation = path.join(scriptDirectory, 'violation.ts');
    const scriptSafe = path.join(scriptDirectory, 'safe.ts');
    const scriptFixture = path.join(scriptDirectory, 'fixtures', 'violation.ts');
    mkdirSync(path.dirname(scriptFixture), { recursive: true });

    writeFileSync(
      routerViolation,
      "export const run = (token: string) => fetch('https://example.test', { headers: { authorization: `Bearer ${token}` } });\n"
    );
    writeFileSync(
      routerSafe,
      "export const run = (token: string) => fetch('https://example.test', { headers: { authorization: `Bearer ${token}` }, redirect: 'error' });\n"
    );
    writeFileSync(
      scriptViolation,
      "export const run = (token: string) => fetch('https://example.test', { headers: { authorization: `Bearer ${token}` } });\n"
    );
    writeFileSync(
      scriptSafe,
      "export const run = (headers: Record<string, string>) => fetch('https://example.test', { headers, redirect: 'error' });\n"
    );
    writeFileSync(
      scriptFixture,
      "export const run = (token: string) => fetch('https://example.test', { headers: { authorization: `Bearer ${token}` } });\n",
      { flag: 'wx' }
    );

    const targetPaths = [
      path.relative(tempRoot, routerViolation),
      path.relative(tempRoot, routerSafe),
      path.relative(tempRoot, scriptViolation),
      path.relative(tempRoot, scriptSafe),
      path.relative(tempRoot, scriptFixture),
    ];
    const { exitCode, stdout } = await new Promise<{
      exitCode: number | undefined;
      stdout: string;
    }>(resolve => {
      execFile(
        oxlintBinary,
        ['--config', 'oxlintrc.json', '--format', 'json', ...targetPaths],
        { cwd: tempRoot },
        (error, stdout) => {
          resolve({
            exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
            stdout,
          });
        }
      );
    });
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.deepEqual(
      report.diagnostics.map(diagnostic => diagnostic.filename).sort(),
      [path.relative(tempRoot, routerViolation), path.relative(tempRoot, scriptViolation)].sort()
    );
    assert.ok(
      report.diagnostics.every(
        diagnostic => diagnostic.code === 'credentialed-fetch(require-redirect-refusal)'
      )
    );
    assert.equal(exitCode, 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
