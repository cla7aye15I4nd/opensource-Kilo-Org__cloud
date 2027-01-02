import { describe, expect, it, vi } from 'vitest';
import { parseSessionMetadata } from '../../persistence/session-metadata.js';
import type { ControlPlaneControlResult } from '../../shared/control-plane-protocol.js';
import {
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxStatusSnapshot,
} from '../../shared/sandbox-status.js';
import { createControlPlaneTerminals } from './terminals.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const SANDBOX_ID = 'ses-11111111111141118111111111111111';
const DIRECTORY = '/workspace/terminal';
const CURRENT_WRAPPER = 'wr_current';

type FakeListOptions = { prefix?: string; startAfter?: string; limit?: number };

type ListCall = FakeListOptions & { keys: string[] };

function listValues<T>(values: Map<string, unknown>, options?: FakeListOptions): Map<string, T> {
  const listed = new Map<string, T>();
  const keys = [...values.keys()]
    .filter(key => !options?.prefix || key.startsWith(options.prefix))
    .filter(key => options?.startAfter === undefined || key > options.startAfter)
    .sort();
  const limited = options?.limit === undefined ? keys : keys.slice(0, options.limit);
  for (const key of limited) {
    listed.set(key, structuredClone(values.get(key)) as T);
  }
  return listed;
}

function fakeStorage() {
  const values = new Map<string, unknown>();
  const storage = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      return structuredClone(values.get(key)) as T | undefined;
    },
    async put<T>(key: string, value: T): Promise<void> {
      values.set(key, structuredClone(value));
    },
    async delete(keys: string | string[]): Promise<void> {
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
    },
    async list<T = unknown>(options?: FakeListOptions): Promise<Map<string, T>> {
      return listValues<T>(values, options);
    },
  };
  return { storage, values };
}

function metadata(overrides: { createdOnPlatform?: string; worktreeId?: string } = {}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: SESSION_ID,
      userId: 'user_1',
      createdOnPlatform: overrides.createdOnPlatform ?? 'cloud-agent-web',
    },
    auth: { kiloSessionId: 'kilo_session_1' },
    agent: { mode: 'code', model: 'test-model' },
    workspace: {
      sandboxId: SANDBOX_ID,
      sandboxProvider: 'cloudflare',
      ...(overrides.worktreeId ? { worktreeId: overrides.worktreeId } : {}),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function pty(id: string) {
  return {
    id,
    title: 'Terminal',
    command: '/bin/sh',
    args: [],
    cwd: DIRECTORY,
    status: 'running' as const,
    pid: 1,
  };
}

function sandboxStatus(status: 'active' | 'sleeping'): SandboxStatusSnapshot {
  return {
    status,
    provider: 'Cloudflare',
    observedAt: 1,
    detailCode: status === 'sleeping' ? 'sandbox_stopped' : 'sandbox_ready',
    inactivityTimeoutMs: 600_000,
    estimatedSleepAt: null,
  };
}

function record(wrapperId: string, ptyId: string) {
  return {
    ptyId,
    ownerId: 'user_1',
    sessionId: SESSION_ID,
    kiloSessionId: 'kilo_session_1',
    directory: DIRECTORY,
    sandboxId: SANDBOX_ID,
    wrapperId,
    state: 'running',
  };
}

const BRIDGE_GENERATION = '1f0c6d9a-2b3c-4d5e-8f90-123456789abc';

type FakeSocket = {
  readyState: number;
  close: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  serializeAttachment: (value: unknown) => void;
  deserializeAttachment: () => unknown;
  tags: string[];
};

function socket(tags: string[], attachment: unknown): FakeSocket {
  let current = attachment;
  return {
    readyState: 1,
    close: vi.fn(),
    send: vi.fn(),
    serializeAttachment: (value: unknown) => {
      current = value;
    },
    deserializeAttachment: () => current,
    tags,
  };
}

function fakeState(
  values: Map<string, unknown>,
  sockets: FakeSocket[],
  putFailure?: (key: string) => boolean,
  listCalls?: ListCall[],
  onList?: (options?: FakeListOptions) => void,
  onPut?: (key: string, value: unknown) => void
): DurableObjectState {
  const storage = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      return structuredClone(values.get(key)) as T | undefined;
    },
    async put<T = unknown>(key: string, value: T): Promise<void> {
      if (putFailure?.(key)) throw new Error('storage unavailable');
      values.set(key, structuredClone(value));
      onPut?.(key, value);
    },
    async delete(keys: string | string[]): Promise<void> {
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
    },
    async list<T = unknown>(options?: FakeListOptions): Promise<Map<string, T>> {
      const listed = listValues<T>(values, options);
      listCalls?.push({ ...options, keys: [...listed.keys()] });
      onList?.(options);
      return listed;
    },
  };
  return {
    storage: {
      ...storage,
      transaction: async <T>(closure: (txn: typeof storage) => Promise<T>): Promise<T> =>
        closure(storage),
    },
    waitUntil: vi.fn(),
    getWebSockets: (tag: string) =>
      tag === undefined ? sockets : sockets.filter(candidate => candidate.tags.includes(tag)),
  } as unknown as DurableObjectState;
}

function fixture(
  overrides: {
    isRouteReady?: boolean;
    getWrapperId?: () => Promise<string | undefined>;
    getSandboxStatus?: () => Promise<SandboxStatusSnapshot>;
    sockets?: FakeSocket[];
    metadata?: ReturnType<typeof metadata>;
    checkUtsRevoked?: () => Promise<'live'>;
    putFailure?: (key: string) => boolean;
    values?: Map<string, unknown>;
    onList?: (options?: FakeListOptions) => void;
    onPut?: (key: string, value: unknown) => void;
  } = {}
) {
  const values = overrides.values ?? fakeStorage().values;
  const listCalls: ListCall[] = [];
  const request = vi.fn(async (): Promise<ControlPlaneControlResult> => ({
    ok: true,
    result: { pty: pty('pty_new') },
  }));
  const terminals = createControlPlaneTerminals({
    state: fakeState(
      values,
      overrides.sockets ?? [],
      overrides.putFailure,
      listCalls,
      overrides.onList,
      overrides.onPut
    ),
    sessionId: SESSION_ID,
    getMetadata: () => overrides.metadata ?? metadata(),
    getDirectory: () => DIRECTORY,
    getWrapperId: overrides.getWrapperId ?? (async () => CURRENT_WRAPPER),
    isRouteReady: () => overrides.isRouteReady ?? true,
    getSandboxStatus: overrides.getSandboxStatus ?? (async () => sandboxStatus('active')),
    checkUtsRevoked: overrides.checkUtsRevoked,
    request,
  });
  return { terminals, values, request, listCalls };
}

describe('V2 control-plane terminals projection', () => {
  it('does not report an existing PTY as ended when the wrapper is unavailable', async () => {
    const { terminals, values } = fixture({ getWrapperId: async () => undefined });
    values.set('control_terminal:pty_existing', record(CURRENT_WRAPPER, 'pty_existing'));

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const response = await terminals.handleBrowserUpgrade(
        new Request('https://control.test/terminal/browser?ptyId=pty_existing', {
          headers: { Upgrade: 'websocket' },
        })
      );
      expect(response.status).toBe(503);
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'cloud_agent_terminal_bridge_failure',
          code: 'wrapper_unavailable',
          statusCode: 503,
        })
      );
    } finally {
      log.mockRestore();
    }
  });

  it('reports a sleeping sandbox without forwarding a terminal request', async () => {
    const { terminals, request } = fixture({
      isRouteReady: false,
      getSandboxStatus: async () => sandboxStatus('sleeping'),
    });

    await expect(
      terminals.create({ operationId: '66666666-6666-4666-8666-666666666666' })
    ).resolves.toEqual({
      success: false,
      error: SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped,
      errorCode: 'TERMINAL_SANDBOX_SLEEPING',
      retryable: false,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps the workspace message for a sandbox that is not asleep', async () => {
    const { terminals, request } = fixture({
      isRouteReady: false,
      getSandboxStatus: async () => sandboxStatus('active'),
    });

    await expect(
      terminals.create({ operationId: '77777777-7777-4777-8777-777777777777' })
    ).resolves.toEqual({
      success: false,
      error: 'Terminal unavailable until the workspace is prepared',
      errorCode: 'TERMINAL_WORKSPACE_NOT_READY',
      retryable: true,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['desktop', 'agent-manager'])(
    'allows terminals for an inherited %s hosted worktree session',
    async createdOnPlatform => {
      const { terminals, request } = fixture({
        metadata: metadata({
          createdOnPlatform,
          worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        }),
      });

      await expect(
        terminals.create({ operationId: '99999999-9999-4999-8999-999999999999' })
      ).resolves.toMatchObject({ success: true });
      expect(request).toHaveBeenCalledOnce();
    }
  );

  it('denies terminals for a native desktop session without a hosted worktree', async () => {
    const { terminals, request } = fixture({
      metadata: metadata({ createdOnPlatform: 'desktop' }),
    });

    await expect(
      terminals.create({ operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
    ).resolves.toEqual({
      success: false,
      error:
        'Terminal access denied: terminals are only available for interactive Cloud Agent sessions',
      errorCode: 'TERMINAL_ACCESS_DENIED',
      retryable: false,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('surfaces a real terminal RPC failure instead of the workspace message', async () => {
    const { terminals, request } = fixture();
    request.mockRejectedValueOnce(new Error('PTY allocation failed'));

    await expect(
      terminals.create({ operationId: '88888888-8888-4888-8888-888888888888' })
    ).resolves.toEqual({
      success: false,
      error: 'PTY allocation failed',
      errorCode: 'TERMINAL_REQUEST_FAILED',
      retryable: false,
    });
  });

  it('keeps retryable wrapper failures typed as retryable', async () => {
    const { terminals, request } = fixture();
    request.mockResolvedValueOnce({
      ok: false,
      error: { code: 'not_ready', message: 'Wrapper disconnected', retryable: true },
    });

    await expect(
      terminals.create({ operationId: 'abababab-abab-4bab-8bab-abababababab' })
    ).resolves.toEqual({
      success: false,
      error: 'Wrapper disconnected',
      errorCode: 'TERMINAL_UNAVAILABLE',
      retryable: true,
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('ends running records and clears completions for a replaced wrapper', async () => {
    const { terminals, values, request } = fixture();
    const operationId = '44444444-4444-4444-8444-444444444444';
    values.set(`control_terminal:pty_stale`, record('wr_replaced', 'pty_stale'));
    values.set(`control_terminal_operation:${operationId}`, {
      operationId,
      record: record('wr_replaced', 'pty_stale'),
      result: { pty: pty('pty_stale') },
    });

    await expect(
      terminals.create({ operationId: '55555555-5555-4555-8555-555555555555' })
    ).resolves.toMatchObject({ success: true });
    expect(request).toHaveBeenCalledOnce();

    expect(values.get(`control_terminal:pty_stale`)).toMatchObject({ state: 'ended' });
    expect(values.get(`control_terminal_operation:${operationId}`)).toBeUndefined();
    expect(values.get(`control_terminal:pty_new`)).toMatchObject({
      wrapperId: CURRENT_WRAPPER,
      state: 'running',
    });
  });

  it('stores the terminal record before the creation completes', async () => {
    const { terminals, values, request } = fixture({
      putFailure: key => key === 'control_terminal:pty_new',
    });

    await expect(
      terminals.create({ operationId: '11111111-1111-4111-8111-111111111111' })
    ).resolves.toEqual({
      success: false,
      error: 'storage unavailable',
      errorCode: 'TERMINAL_REQUEST_FAILED',
      retryable: false,
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(2, SANDBOX_ID, {
      operation: 'close',
      session: { sessionId: SESSION_ID, kiloSessionId: 'kilo_session_1', directory: DIRECTORY },
      payload: { ptyId: 'pty_new' },
    });
    expect([...values.keys()].filter(key => key.startsWith('control_terminal'))).toEqual([]);
  });

  it('deletes a terminal record the creation could not finish', async () => {
    const operationId = '22222222-2222-4222-8222-222222222222';
    const { terminals, values, request } = fixture({
      putFailure: key => key === `control_terminal_operation:${operationId}`,
    });

    await expect(terminals.create({ operationId })).resolves.toEqual({
      success: false,
      error: 'storage unavailable',
      errorCode: 'TERMINAL_REQUEST_FAILED',
      retryable: false,
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(2, SANDBOX_ID, {
      operation: 'close',
      session: { sessionId: SESSION_ID, kiloSessionId: 'kilo_session_1', directory: DIRECTORY },
      payload: { ptyId: 'pty_new' },
    });
    expect(
      [...values.keys()].filter(
        key => key.startsWith('control_terminal') || key.startsWith('control_terminal_operation')
      )
    ).toEqual([]);
  });

  it('ends a record that already existed when the creation write fails', async () => {
    const operationId = '33333333-3333-4333-8333-333333333333';
    const { terminals, values, request } = fixture({
      putFailure: key => key === `control_terminal_operation:${operationId}`,
    });
    values.set('control_terminal:pty_new', record(CURRENT_WRAPPER, 'pty_new'));

    await expect(terminals.create({ operationId })).resolves.toEqual({
      success: false,
      error: 'storage unavailable',
      errorCode: 'TERMINAL_REQUEST_FAILED',
      retryable: false,
    });

    expect(request).toHaveBeenNthCalledWith(2, SANDBOX_ID, {
      operation: 'close',
      session: { sessionId: SESSION_ID, kiloSessionId: 'kilo_session_1', directory: DIRECTORY },
      payload: { ptyId: 'pty_new' },
    });
    // The shell is closed, so its record may not stay running.
    expect(values.get('control_terminal:pty_new')).toMatchObject({ state: 'ended' });
    expect(values.get(`control_terminal_operation:${operationId}`)).toBeUndefined();
  });

  it('closes browser terminal sockets and leaves wrapper sockets open', () => {
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      role: 'browser',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
      capabilityHash: 'a'.repeat(64),
      capabilityExpiresAt: Date.now() + 30_000,
    });
    const otherBrowser = socket(['terminal', 'terminal:browser:pty_2'], {
      role: 'browser',
      ptyId: 'pty_2',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const wrapperSocket = socket(['terminal', 'terminal:wrapper:pty_1'], {
      role: 'wrapper',
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    });
    const { terminals } = fixture({ sockets: [browser, otherBrowser, wrapperSocket] });

    expect(terminals.closeBrowserSockets(1000, 'session access revoked')).toBe(2);

    expect(browser.close).toHaveBeenCalledWith(1000, 'session access revoked');
    expect(otherBrowser.close).toHaveBeenCalledWith(1000, 'session access revoked');
    expect(wrapperSocket.close).not.toHaveBeenCalled();
    expect(browser.deserializeAttachment() as Record<string, unknown>).not.toHaveProperty(
      'capabilityHash'
    );
  });

  it('preserves a live UTS recheck when the browser frame also reports terminal activity', async () => {
    const now = Date.now();
    const generation = {
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    };
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      ...generation,
      role: 'browser',
      utsSid: 'abcdefab-0000-4000-8000-000000000001',
      utsSub: 'user_1',
      utsIssuedAt: Math.floor(now / 1000),
      utsAuthorizedAt: now,
      utsRevocationCheckedAt: now - 31_000,
    });
    const wrapper = socket(['terminal', 'terminal:wrapper:pty_1'], {
      ...generation,
      role: 'wrapper',
    });
    const checkUtsRevoked = vi.fn(async () => 'live' as const);
    const { terminals } = fixture({ sockets: [browser, wrapper], checkUtsRevoked });
    await terminals.handleMessage(browser as unknown as WebSocket, 'first');
    await terminals.handleMessage(browser as unknown as WebSocket, 'second');
    expect(wrapper.send.mock.calls).toEqual([['first'], ['second']]);
    expect(checkUtsRevoked).toHaveBeenCalledOnce();
    expect(browser.deserializeAttachment()).toMatchObject({
      lastActivityReportedAt: expect.any(Number),
      utsRevocationCheckedAt: expect.any(Number),
    });
  });

  it.each([
    ['expired', 1008],
    ['stale', 1013],
  ] as const)('does not relay wrapper output to an %s terminal', async (state, code) => {
    const now = Date.now();
    const generation = {
      ptyId: 'pty_1',
      bridgeGeneration: BRIDGE_GENERATION,
      wrapperInstanceId: CURRENT_WRAPPER,
    };
    const browser = socket(['terminal', 'terminal:browser:pty_1'], {
      ...generation,
      role: 'browser',
      utsSid: 'abcdefab-0000-4000-8000-000000000001',
      utsSub: 'user_1',
      utsIssuedAt: Math.floor(now / 1000) - 1800,
      utsAuthorizedAt: now - 1800_000,
      utsExpiresAt: Math.floor(now / 1000) + (state === 'expired' ? -1 : 60),
      utsRevocationCheckedAt: now - (state === 'stale' ? 21 * 60_000 : 1000),
    });
    const wrapper = socket(['terminal', 'terminal:wrapper:pty_1'], {
      ...generation,
      role: 'wrapper',
    });
    const checkUtsRevoked = vi.fn(async () => 'live' as const);
    const { terminals } = fixture({ sockets: [browser, wrapper], checkUtsRevoked });
    await terminals.handleMessage(wrapper as unknown as WebSocket, 'must not relay');
    expect(browser.send).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledWith(code, expect.any(String));
    expect(checkUtsRevoked).not.toHaveBeenCalled();
  });

  it('bounds cleanup list work for a large terminal history', async () => {
    const { terminals, values, request, listCalls } = fixture();
    const total = 120;
    for (let index = 0; index < total; index += 1) {
      const suffix = String(index).padStart(12, '0');
      const operationId = `00000000-0000-4000-8000-${suffix}`;
      const ptyId = `pty_hist_${String(index).padStart(3, '0')}`;
      const ended = {
        ...record(CURRENT_WRAPPER, ptyId),
        operationId,
        state: 'ended' as const,
      };
      values.set(`control_terminal:${ptyId}`, ended);
      values.set(`control_terminal_operation:${operationId}`, {
        operationId,
        record: ended,
        result: { pty: pty(ptyId) },
      });
    }

    await expect(
      terminals.create({ operationId: '99999999-9999-4999-8999-999999999999' })
    ).resolves.toMatchObject({ success: true });
    await expect(terminals.resize({ ptyId: 'pty_new', cols: 80, rows: 24 })).resolves.toMatchObject(
      { success: true }
    );
    expect(request).toHaveBeenCalledTimes(2);

    const recordLists = listCalls.filter(call => call.prefix === 'control_terminal:');
    const operationLists = listCalls.filter(call => call.prefix === 'control_terminal_operation:');
    expect(recordLists).toHaveLength(2);
    expect(operationLists).toHaveLength(2);
    for (const call of [...recordLists, ...operationLists]) {
      expect(call.limit).toBeDefined();
      expect(call.keys.length).toBeLessThanOrEqual(call.limit ?? total);
      expect(call.keys.length).toBeLessThan(total);
    }
  });

  it('resumes bounded stale-record cleanup across eviction and revisits earlier keys', async () => {
    const values = new Map<string, unknown>();
    for (let index = 0; index < 70; index += 1) {
      const ptyId = `hist_${String(index).padStart(3, '0')}`;
      values.set(`control_terminal:${ptyId}`, record('wr_old', ptyId));
    }
    values.set('control_terminal:zz_current', record(CURRENT_WRAPPER, 'zz_current'));

    const resize = async () => {
      const getWrapperId = vi.fn(async () => CURRENT_WRAPPER);
      const { terminals, request, listCalls } = fixture({ values, getWrapperId });
      request.mockResolvedValue({ ok: true, result: { pty: pty('zz_current') } });
      await expect(
        terminals.resize({ ptyId: 'zz_current', cols: 80, rows: 24 })
      ).resolves.toMatchObject({ success: true });
      // The wrapper identity is resolved once per request, not once per stale record.
      expect(getWrapperId).toHaveBeenCalledTimes(1);
      const recordLists = listCalls.filter(call => call.prefix === 'control_terminal:');
      expect(recordLists).toHaveLength(1);
      expect(recordLists[0]?.limit).toBeDefined();
      expect(recordLists[0]?.keys.length).toBeLessThanOrEqual(recordLists[0]?.limit ?? 71);
      expect(recordLists[0]?.keys.length).toBeLessThan(70);
    };

    await resize();
    expect(values.get('control_terminal:hist_031')).toMatchObject({ state: 'ended' });
    expect(values.get('control_terminal:hist_032')).toMatchObject({ state: 'running' });
    expect(values.get('terminal_cleanup:record_cursor')).toEqual({
      after: 'control_terminal:hist_031',
    });

    values.set('control_terminal:aaa_added', record('wr_old', 'aaa_added'));
    await resize();
    expect(values.get('control_terminal:hist_063')).toMatchObject({ state: 'ended' });
    expect(values.get('control_terminal:hist_064')).toMatchObject({ state: 'running' });
    expect(values.get('control_terminal:aaa_added')).toMatchObject({ state: 'running' });
    expect(values.get('terminal_cleanup:record_cursor')).toEqual({
      after: 'control_terminal:hist_063',
    });

    await resize();
    expect(values.get('control_terminal:hist_069')).toMatchObject({ state: 'ended' });
    expect(values.get('terminal_cleanup:record_cursor')).toBeUndefined();
    expect(values.get('control_terminal:aaa_added')).toMatchObject({ state: 'running' });

    await resize();
    expect(values.get('control_terminal:aaa_added')).toMatchObject({ state: 'ended' });
  });

  it('does not end a record that became current after its cleanup page was read', async () => {
    const operationId = '55555555-5555-4555-8555-555555555555';
    const staleKey = 'control_terminal:pty_stale';
    const values = new Map<string, unknown>();
    const writes: Array<{ key: string; value: unknown }> = [];
    let replaced = false;
    const { terminals } = fixture({
      values,
      onList: options => {
        if (options?.prefix !== 'control_terminal:' || replaced) return;
        replaced = true;
        values.set(staleKey, {
          ...record(CURRENT_WRAPPER, 'pty_stale'),
          operationId,
          state: 'running',
        });
      },
      onPut: (key, value) => writes.push({ key, value }),
    });
    values.set(staleKey, record('wr_old', 'pty_stale'));

    await expect(
      terminals.create({ operationId: '66666666-6666-4666-8666-666666666666' })
    ).resolves.toMatchObject({ success: true });
    expect(replaced).toBe(true);
    expect(writes.filter(write => write.key === staleKey)).toEqual([]);
    expect(values.get(staleKey)).toMatchObject({
      wrapperId: CURRENT_WRAPPER,
      operationId,
      state: 'running',
    });
  });

  it('keeps live completions and never replays a stale ended completion', async () => {
    const liveOperationId = '44444444-4444-4444-8444-444444444444';
    const endedOperationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const { terminals, values, request } = fixture();
    const liveRecord = {
      ...record(CURRENT_WRAPPER, 'pty_live'),
      operationId: liveOperationId,
    };
    values.set('control_terminal:pty_live', liveRecord);
    values.set(`control_terminal_operation:${liveOperationId}`, {
      operationId: liveOperationId,
      record: liveRecord,
      result: { pty: pty('pty_live') },
    });

    await expect(terminals.create({ operationId: liveOperationId })).resolves.toMatchObject({
      success: true,
      data: { pty: { id: 'pty_live' } },
    });
    expect(request).not.toHaveBeenCalled();
    expect(values.has(`control_terminal_operation:${liveOperationId}`)).toBe(true);

    for (let index = 1; index <= 40; index += 1) {
      const operationId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const ptyId = `pty_fill_${index}`;
      const ended = { ...record(CURRENT_WRAPPER, ptyId), operationId, state: 'ended' as const };
      values.set(`control_terminal:${ptyId}`, ended);
      values.set(`control_terminal_operation:${operationId}`, {
        operationId,
        record: ended,
        result: { pty: pty(ptyId) },
      });
    }
    const endedRecord = {
      ...record(CURRENT_WRAPPER, 'pty_ended'),
      operationId: endedOperationId,
      state: 'ended' as const,
    };
    values.set('control_terminal:pty_ended', endedRecord);
    values.set(`control_terminal_operation:${endedOperationId}`, {
      operationId: endedOperationId,
      record: endedRecord,
      result: { pty: pty('pty_ended') },
    });

    await expect(terminals.create({ operationId: endedOperationId })).resolves.toMatchObject({
      success: false,
      errorCode: 'TERMINAL_ACCESS_DENIED',
    });
    expect(request).not.toHaveBeenCalled();
    expect(values.has(`control_terminal_operation:${endedOperationId}`)).toBe(true);
  });
});
