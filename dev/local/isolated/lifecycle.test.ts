import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import {
  cleanupIsolatedInstance,
  isVanishedProcError,
  prepareNextApp,
  probeHttp,
  procGroupOwnsListener,
  processGroups,
  processGroupsFromProc,
  recordService,
  startLongRunning,
  stopServiceGroups,
} from './lifecycle';
import { planIsolatedEnvironment, writeConnectionDescriptor, writeIsolatedPlanFiles } from './plan';
import { tempBundle } from './test-bundle';
import { acquirePortTestLock } from '../../test-port-lock';

let releasePortTestLock: (() => Promise<void>) | undefined;
before(async () => {
  releasePortTestLock = await acquirePortTestLock();
});
after(async () => {
  await releasePortTestLock?.();
});

function worktree(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'local-lifecycle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function procStat(
  pid: number,
  options: { comm?: string; state?: string; groupId?: number; startedAt?: string } = {}
): string {
  const { comm = 'node', state = 'S', groupId = pid, startedAt = '123456789' } = options;
  const fields = [
    state,
    '1',
    String(groupId),
    '1',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '1',
    '0',
    startedAt,
  ];
  return `${pid} (${comm}) ${fields.join(' ')}\n`;
}

function writeProcEntry(procRoot: string, pid: number, stat?: string): void {
  const directory = join(procRoot, String(pid));
  mkdirSync(directory, { recursive: true });
  if (stat !== undefined) writeFileSync(join(directory, 'stat'), stat);
}

void test('readiness rejects server failures even for probes without an explicit status list', async t => {
  let status = 503;
  const server = createServer((_, response) => response.writeHead(status).end());
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  assert.equal(await probeHttp(url), false);
  status = 404;
  assert.equal(await probeHttp(url), true);
  assert.equal(await probeHttp(url, { expectStatus: [200] }), false);
});

void test('Linux process table fallback parses proc stat fields and skips vanished or zombie entries', t => {
  const procRoot = worktree(t);
  writeFileSync(join(procRoot, 'self'), 'ignored');
  writeProcEntry(
    procRoot,
    process.pid,
    procStat(process.pid, { comm: 'node (worker) extra', groupId: 2000, startedAt: '111' })
  );
  writeProcEntry(
    procRoot,
    4242,
    procStat(4242, { comm: 'a b)c', groupId: 1234, startedAt: '222' })
  );
  writeProcEntry(procRoot, 4243, procStat(4243, { state: 'Z', groupId: 1234, startedAt: '333' }));
  writeProcEntry(procRoot, 4244);
  writeProcEntry(procRoot, 4245, 'malformed\n');

  const groups = processGroupsFromProc(procRoot);

  assert.deepEqual(groups.get(2000), new Map([[process.pid, '111']]));
  assert.deepEqual(groups.get(1234), new Map([[4242, '222']]));
  assert.equal(groups.has(4243), false);
  assert.equal(groups.has(4244), false);
  assert.equal(groups.has(4245), false);
});

void test('proc stat race detection only ignores vanished entries', () => {
  const withCode = (code: string) => Object.assign(new Error(code), { code });
  assert.equal(isVanishedProcError(withCode('ENOENT')), true);
  assert.equal(isVanishedProcError(withCode('ESRCH')), true);
  assert.equal(isVanishedProcError(withCode('EACCES')), false);
  assert.equal(isVanishedProcError(new Error('missing')), false);
  assert.equal(isVanishedProcError('ENOENT'), false);
});

void test('Linux process table fallback rejects a table missing the current process', t => {
  const procRoot = worktree(t);
  writeProcEntry(procRoot, 4242, procStat(4242));

  assert.throws(() => processGroupsFromProc(procRoot), /Cannot verify the local process table/);
});

void test('Linux process table fallback rethrows unexpected stat read errors', t => {
  const procRoot = worktree(t);
  mkdirSync(join(procRoot, '4242', 'stat'), { recursive: true });

  assert.throws(
    () => processGroupsFromProc(procRoot),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.notEqual(error.message, 'Cannot verify the local process table');
      assert.equal((error as { code?: string }).code, 'EISDIR');
      return true;
    }
  );
});

void test(
  'ps lookup falls back to the proc table when ps is unavailable on Linux',
  { skip: process.platform !== 'linux' },
  t => {
    const path = process.env.PATH;
    process.env.PATH = worktree(t);
    t.after(() => {
      process.env.PATH = path;
    });

    const groups = processGroups();

    assert.ok([...groups.values()].some(group => group.has(process.pid)));
  }
);

void test('ps lookup rethrows non-ENOENT failures instead of reading proc', t => {
  const binDir = worktree(t);
  writeFileSync(join(binDir, 'ps'), '#!/bin/sh\nexit 7\n', { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = binDir;
  t.after(() => {
    process.env.PATH = path;
  });

  assert.throws(
    () => processGroups(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { status?: number }).status, 7);
      return true;
    }
  );
});

void test('Linux socket fallback ignores a process that vanishes during the scan', t => {
  const procRoot = worktree(t);
  mkdirSync(join(procRoot, 'net'), { recursive: true });
  writeFileSync(
    join(procRoot, 'net', 'tcp'),
    ' 0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 42 1 0 0 0 0 0\n'
  );
  assert.equal(procGroupOwnsListener(procRoot, new Map([[2_147_483_647, 'started']]), 3000), false);
  mkdirSync(join(procRoot, '123', 'fd'), { recursive: true });
  symlinkSync('socket:[42]', join(procRoot, '123', 'fd', '7'));
  assert.equal(procGroupOwnsListener(procRoot, new Map([[123, 'started']]), 3000), true);
  assert.equal(procGroupOwnsListener(procRoot, new Map([[123, 'started']]), 3001), false);
});

void test('Next generates project files in each instance without touching shared config or local env files', t => {
  const worktreeRoot = worktree(t);
  const app = join(worktreeRoot, 'apps', 'web');
  for (const dir of ['packages', 'services', 'config', 'apps/web/src']) {
    mkdirSync(join(worktreeRoot, dir), { recursive: true });
  }
  writeFileSync(join(app, 'tsconfig.json'), '{}');
  writeFileSync(join(app, '.env'), 'POSTGRES_CONNECT_TIMEOUT=30');
  writeFileSync(join(app, '.env.local'), '');
  for (const stateRoot of [join(worktreeRoot, 'a'), join(worktreeRoot, 'b')]) {
    const directory = prepareNextApp({ worktreeRoot, stateRoot }, 'web');
    assert.equal(readFileSync(join(directory, 'tsconfig.json'), 'utf8'), '{}');
    assert.equal(readFileSync(join(directory, '.env'), 'utf8'), 'POSTGRES_CONNECT_TIMEOUT=30');
    assert.ok(!existsSync(join(directory, '.env.local')));
    writeFileSync(join(directory, 'tsconfig.json'), stateRoot);
    writeFileSync(join(directory, 'next-env.d.ts'), stateRoot);
  }
  assert.equal(readFileSync(join(app, 'tsconfig.json'), 'utf8'), '{}');
  assert.ok(!existsSync(join(app, 'next-env.d.ts')));
});

void test('crash recovery verifies an orphaned listener in its wrapper group and escalates SIGTERM', async t => {
  const worktreeRoot = worktree(t);
  const plan = await planIsolatedEnvironment({
    worktreeRoot,
    bundleDir: await tempBundle(worktreeRoot),
  });
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  const { web: port } = plan.ports;
  const listener = `process.on('SIGTERM', () => {});
    require('node:http').createServer((_,res) => res.end()).listen(${port}, '127.0.0.1', () => {
      console.log(process.env.PARENT_ONLY ?? 'isolated'); process.send('ready');
    });`;
  const wrapper = `const child = require('node:child_process').fork('-e', [${JSON.stringify(listener)}]);
    child.once('message', () => process.exit(0));`;
  process.env.PARENT_ONLY = 'ambient';
  t.after(() => {
    delete process.env.PARENT_ONLY;
  });
  const service = startLongRunning({
    name: 'web',
    cwd: plan.root,
    command: process.execPath,
    args: ['-e', wrapper],
    env: {},
    logPath: join(plan.logsDir, 'wrapper.log'),
    port,
    origin: plan.origins.web,
  });
  const runtime = { dockerStarted: false, processes: [] };
  t.after(async () => {
    await stopServiceGroups(runtime, 100);
  });
  recordService(plan.root, runtime, service);
  assert.deepEqual(await once(service.child, 'exit'), [0, null]);
  assert.equal(readFileSync(service.logPath, 'utf8').trim(), 'isolated');
  assert.equal(await probeHttp(service.origin), true);
  assert.deepEqual(JSON.parse(readFileSync(join(plan.root, 'pids.json'), 'utf8')), runtime);

  const sibling = startLongRunning({
    name: 'sibling',
    cwd: plan.root,
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 60000)'],
    env: {},
    logPath: join(plan.logsDir, 'sibling.log'),
    port: plan.ports.uts,
    origin: plan.origins.uts,
  });
  t.after(() => {
    if (sibling.child.signalCode === null) sibling.child.kill('SIGKILL');
  });
  recordService(plan.root, runtime, sibling);
  const siblingExit = once(sibling.child, 'exit');
  const path = process.env.PATH;
  writeFileSync(join(worktreeRoot, 'lsof'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  try {
    process.env.PATH = `${worktreeRoot}:${path}`;
    await assert.rejects(stopServiceGroups(runtime), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.errors[0].message, /Cannot verify the listener/);
      return true;
    });
  } finally {
    process.env.PATH = path;
  }
  assert.deepEqual(await siblingExit, [null, 'SIGTERM']);
  assert.equal(await probeHttp(service.origin), true);
  await stopServiceGroups(runtime, 100);
  assert.equal(await probeHttp(service.origin), false);
  const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
  await cleanupIsolatedInstance(owner);
  await cleanupIsolatedInstance(owner);
  assert.ok(!existsSync(plan.leasePath));
});

void test('interrupted startup releases an owned lease without deleting malformed recovery records', async t => {
  const worktreeRoot = worktree(t);
  const bundleDir = await tempBundle(worktreeRoot);
  for (const file of [undefined, 'connection.json', 'pids.json']) {
    const plan = await planIsolatedEnvironment({ worktreeRoot, bundleDir });
    writeIsolatedPlanFiles(plan);
    if (file === 'pids.json') writeConnectionDescriptor(plan);
    if (file) writeFileSync(join(plan.root, file), '{');
    const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
    await assert.rejects(cleanupIsolatedInstance(owner), file ? SyntaxError : { code: 'ENOENT' });
    assert.ok(existsSync(plan.ownershipPath));
    assert.ok(!existsSync(plan.leasePath));
  }
});

void test('missing-root cleanup releases only a lease authenticated by the original token', async t => {
  const worktreeRoot = worktree(t);
  const bundleDir = await tempBundle(worktreeRoot);
  const input = { worktreeRoot, bundleDir, instanceId: 'iso-retry' };
  const plan = await planIsolatedEnvironment(input);
  const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
  await cleanupIsolatedInstance({ ...owner, ownerToken: 'wrong' });
  assert.ok(existsSync(plan.leasePath));
  await cleanupIsolatedInstance(owner);
  assert.ok(!existsSync(plan.leasePath));
  const next = await planIsolatedEnvironment({ ...input, portOffset: plan.portOffset });
  await cleanupIsolatedInstance(owner);
  assert.ok(existsSync(next.leasePath));
  await cleanupIsolatedInstance({ ...next, ownerToken: next.secrets.ownershipToken });
  assert.ok(!existsSync(next.leasePath));
});

void test('a lease release failure leaves the owned root available for retry', async t => {
  const worktreeRoot = worktree(t);
  const plan = await planIsolatedEnvironment({
    worktreeRoot,
    bundleDir: await tempBundle(worktreeRoot),
  });
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  writeFileSync(
    join(plan.root, 'pids.json'),
    JSON.stringify({ dockerStarted: false, processes: [] })
  );
  const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
  const lease = readFileSync(plan.leasePath);
  rmSync(plan.leasePath);
  mkdirSync(plan.leasePath);
  await assert.rejects(cleanupIsolatedInstance(owner), /Expected a regular lease file/);
  assert.ok(existsSync(plan.ownershipPath));
  rmSync(plan.leasePath, { recursive: true });
  writeFileSync(plan.leasePath, lease);
  await cleanupIsolatedInstance(owner);
  assert.ok(!existsSync(plan.root));
  assert.ok(!existsSync(plan.leasePath));
});

void test('relative worktree root cleanup still releases the owned lease', async t => {
  const worktreeRoot = worktree(t);
  const plan = await planIsolatedEnvironment({
    worktreeRoot,
    bundleDir: await tempBundle(worktreeRoot),
  });
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  writeFileSync(
    join(plan.root, 'pids.json'),
    JSON.stringify({ dockerStarted: false, processes: [] })
  );
  await cleanupIsolatedInstance({
    worktreeRoot: relative(process.cwd(), worktreeRoot),
    root: plan.root,
    instanceId: plan.instanceId,
    ownerToken: plan.secrets.ownershipToken,
  });
  assert.ok(!existsSync(plan.root));
  assert.ok(!existsSync(plan.leasePath));
});

void test('failed Docker cleanup retains recovery records, releases its lease and retries without compose.env', async t => {
  const worktreeRoot = worktree(t);
  const plan = await planIsolatedEnvironment({
    worktreeRoot,
    bundleDir: await tempBundle(worktreeRoot),
  });
  writeIsolatedPlanFiles(plan);
  writeConnectionDescriptor(plan);
  writeFileSync(
    join(plan.root, 'pids.json'),
    JSON.stringify({ dockerStarted: true, processes: [] })
  );
  const owner = { ...plan, ownerToken: plan.secrets.ownershipToken };
  const path = process.env.PATH;
  process.env.PATH = `${worktreeRoot}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const docker = join(worktreeRoot, 'docker');
  writeFileSync(docker, '#!/bin/sh\nif [ "$1" = compose ]; then exit 1; fi\n', { mode: 0o700 });
  await assert.rejects(cleanupIsolatedInstance(owner), AggregateError);
  assert.ok(existsSync(plan.descriptorPath));
  assert.ok(!existsSync(plan.leasePath));
  assert.ok(existsSync(join(plan.root, 'compose.env')));
  writeFileSync(docker, '#!/bin/sh\nif [ "$1" = ps ]; then echo unexpected; fi\n');
  await assert.rejects(cleanupIsolatedInstance(owner), AggregateError);
  assert.ok(existsSync(plan.ownershipPath));
  writeFileSync(docker, '#!/bin/sh\nexit 0\n');
  await cleanupIsolatedInstance(owner);
  assert.ok(!existsSync(plan.root));
});
