type TestFunction = (name: string, fn: () => void | Promise<void>) => unknown;

export const test: TestFunction = (name, fn) => {
  const globalTest = (globalThis as { test?: TestFunction }).test;
  if (!globalTest) {
    throw new Error('Jest test global is unavailable');
  }
  return globalTest(name, fn);
};

export const it = test;

export const before = (fn: () => void | Promise<void>): unknown => {
  const globalBeforeAll = (
    globalThis as { beforeAll?: (fn: () => void | Promise<void>) => unknown }
  ).beforeAll;
  if (!globalBeforeAll) {
    throw new Error('Jest beforeAll global is unavailable');
  }
  return globalBeforeAll(fn);
};

export const after = (fn: () => void | Promise<void>): unknown => {
  const globalAfterAll = (globalThis as { afterAll?: (fn: () => void | Promise<void>) => unknown })
    .afterAll;
  if (!globalAfterAll) {
    throw new Error('Jest afterAll global is unavailable');
  }
  return globalAfterAll(fn);
};

export const describe: TestFunction = (name, fn) => {
  const globalDescribe = (globalThis as { describe?: TestFunction }).describe;
  if (!globalDescribe) {
    throw new Error('Jest describe global is unavailable');
  }
  return globalDescribe(name, fn);
};

export default test;
