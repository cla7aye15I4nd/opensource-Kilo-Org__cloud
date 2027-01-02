import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireProcessLock } from './local/process-lock';

const LOCK_PATH = join(tmpdir(), 'kilo-dev-port-tests.lock');

// Port probes and test servers share one host network namespace. Serialize the
// test files that bind or probe local ports so concurrent dev-local suites do
// not see each other's listeners as foreign occupancy.
export async function acquirePortTestLock(): Promise<() => Promise<void>> {
  return acquireProcessLock(LOCK_PATH, 'local port tests', 120_000);
}
