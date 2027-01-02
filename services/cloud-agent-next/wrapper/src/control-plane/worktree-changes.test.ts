import { afterEach, describe, expect, it } from 'bun:test';
import type { ControlPlaneWrapperFrame } from '../../../src/shared/control-plane-protocol.js';
import type {
  SessionGitSummaryPayload,
  SessionGitSummaryResult,
  WorktreeSnapshotCapture,
} from '../../../src/shared/worktree-changes-wire.js';
import {
  createControlPlaneWorktreeChanges,
  type ControlPlaneWorktreeChangesDeps,
} from './worktree-changes.js';
import { WorktreeGitError } from '../control/worktree-git-operations.js';
import {
  fenceDirectoryOperations,
  resetDirectoryOperationState,
} from '../control/worktree-operations.js';

afterEach(() => resetDirectoryOperationState());

const session = {
  sessionId: 'workspace_x',
  kiloSessionId: 'kilo_x',
  directory: '/workspace/x',
};

const SUMMARY = {
  revision: 1,
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  files: [],
  truncated: false,
};
const SNAPSHOT = { summary: SUMMARY, files: [] } as unknown as WorktreeSnapshotCapture;

function harness(
  overrides: Partial<
    Pick<
      ControlPlaneWorktreeChangesDeps,
      | 'captureSnapshot'
      | 'captureChanges'
      | 'isPrepared'
      | 'gitContext'
      | 'refreshRemotes'
      | 'roots'
      | 'workload'
    >
  > = {}
) {
  const frames: ControlPlaneWrapperFrame[] = [];
  const adapter = createControlPlaneWorktreeChanges({
    emit: frame => frames.push(frame),
    isPrepared: () => true,
    ...overrides,
  });
  return { adapter, frames };
}

describe('control-plane wrapper worktree changes', () => {
  it('refuses a capture for a route that is not prepared', async () => {
    let captured = 0;
    const { adapter, frames } = harness({
      isPrepared: () => false,
      captureSnapshot: async () => {
        captured += 1;
        return SNAPSHOT;
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-guard',
      session,
      payload: { revision: 1 },
    });

    expect(captured).toBe(0);
    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-guard',
        ok: false,
        error: {
          code: 'not_ready',
          message: 'Session directory is not attached',
          retryable: false,
        },
      },
    ]);
  });

  it('runs a full snapshot and emits its validated result', async () => {
    const calls: [string, SessionGitSummaryPayload][] = [];
    const { adapter, frames } = harness({
      captureSnapshot: async (directory, payload) => {
        calls.push([directory, payload]);
        return SNAPSHOT;
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-1',
      session,
      payload: { revision: 1 },
    });

    expect(calls).toEqual([['/workspace/x', { revision: 1 }]]);
    expect(frames).toEqual([
      { type: 'worktree.result', requestId: 'req-1', ok: true, result: SNAPSHOT },
    ]);
  });

  it('runs a summary capture', async () => {
    const { adapter, frames } = harness({
      captureChanges: async () => ({ ...SUMMARY, revision: 2 }) as SessionGitSummaryResult,
    });

    await adapter.handle({
      type: 'worktree.summary',
      requestId: 'req-2',
      session,
      payload: { revision: 2 },
    });

    expect(frames).toMatchObject([{ type: 'worktree.result', requestId: 'req-2', ok: true }]);
  });

  it('rejects a result whose revision does not match the request', async () => {
    const { adapter, frames } = harness({
      captureSnapshot: async () => SNAPSHOT,
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-stale',
      session,
      payload: { revision: 99 },
    });

    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-stale',
        ok: false,
        error: { code: 'protocol_error', message: 'Invalid worktree result', retryable: false },
      },
    ]);
  });

  it('reports a retryable capture failure', async () => {
    const { adapter, frames } = harness({
      captureSnapshot: async () => {
        throw new Error('git failed');
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-3',
      session,
      payload: { revision: 1 },
    });

    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-3',
        ok: false,
        error: { code: 'capture_failed', message: 'git failed', retryable: true },
      },
    ]);
  });

  it('refreshes the base with the prepared environment and adds its fallback', async () => {
    const calls: Array<{
      payload: SessionGitSummaryPayload;
      environment: unknown;
    }> = [];
    const { adapter, frames } = harness({
      gitContext: () => ({ directory: '/workspace/x', env: { HOME: '/home/x' } }),
      refreshRemotes: async (_executor, request) => ({
        request: { ...request, baseRef: 'refs/remotes/origin/main' },
        baseRefFallback: {
          requested: 'refs/remotes/origin/gone',
          used: 'refs/remotes/origin/main',
        },
      }),
      captureSnapshot: async (_directory, payload, environment) => {
        calls.push({ payload, environment });
        return {
          summary: {
            ...SUMMARY,
            comparison: { ...SUMMARY.comparison, baseRef: 'refs/remotes/origin/main' },
          },
          files: [],
        };
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-refresh',
      session,
      payload: { revision: 1, baseRef: 'refs/remotes/origin/gone' },
    });

    expect(calls[0]?.payload.baseRef).toBe('refs/remotes/origin/main');
    expect(calls[0]?.environment).toEqual({ env: { HOME: '/home/x' } });
    expect(frames).toMatchObject([
      {
        type: 'worktree.result',
        requestId: 'req-refresh',
        ok: true,
        result: {
          summary: {
            comparison: {
              baseRef: 'refs/remotes/origin/main',
              baseRefFallback: {
                requested: 'refs/remotes/origin/gone',
                used: 'refs/remotes/origin/main',
              },
            },
          },
        },
      },
    ]);
  });

  it('fences a capture against worktree deletion with a non-retryable not_ready result', async () => {
    await fenceDirectoryOperations(session.directory);
    const { adapter, frames } = harness({ captureSnapshot: async () => SNAPSHOT });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-fenced',
      session,
      payload: { revision: 1 },
    });

    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-fenced',
        ok: false,
        error: {
          code: 'not_ready',
          message: 'Session directory is not attached',
          retryable: false,
        },
      },
    ]);
  });

  it('treats an untyped worktree_deleting error as a retryable capture failure', async () => {
    const { adapter, frames } = harness({
      captureSnapshot: async () => {
        throw new Error('worktree_deleting');
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-untyped',
      session,
      payload: { revision: 1 },
    });

    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-untyped',
        ok: false,
        error: { code: 'capture_failed', message: 'worktree_deleting', retryable: true },
      },
    ]);
  });

  it('reports a retryable error instead of capturing when the refresh fetch fails', async () => {
    let captured = 0;
    const { adapter, frames } = harness({
      gitContext: () => ({ directory: '/workspace/x', env: { HOME: '/home/x' } }),
      refreshRemotes: async () => {
        throw new WorktreeGitError('fetch failed', 'git_network_failed', true);
      },
      captureSnapshot: async () => {
        captured += 1;
        return SNAPSHOT;
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-network',
      session,
      payload: { revision: 1 },
    });

    expect(captured).toBe(0);
    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-network',
        ok: false,
        error: { code: 'git_network_failed', message: 'fetch failed', retryable: true },
      },
    ]);
  });

  it('validates a grouped capture once and reuses its record measurements', async () => {
    const patchLength = 40_000;
    const snapshotFor = (): WorktreeSnapshotCapture => {
      const patch = `diff --git a/file.txt b/file.txt\n+${'x'.repeat(patchLength)}\n`;
      return {
        summary: {
          ...SUMMARY,
          files: [
            {
              path: 'file.txt',
              status: 'added',
              additions: 1,
              deletions: 0,
              tracked: true,
              binary: false,
              countsComplete: true,
            },
          ],
        },
        files: [
          {
            schemaVersion: 1,
            revision: 1,
            path: 'file.txt',
            diff: { status: 'available', patch },
            content: { status: 'unavailable', reason: 'budget_exhausted' },
          },
        ],
      };
    };
    const roots = [
      { directory: '/workspace/a', repoFullName: 'acme/a', requestedBranch: undefined },
      { directory: '/workspace/b', repoFullName: 'acme/b', requestedBranch: undefined },
    ];
    const { adapter, frames } = harness({
      roots: () => roots,
      captureSnapshot: async () => snapshotFor(),
    });
    const originalCharCodeAt = String.prototype.charCodeAt;
    let calls = 0;
    String.prototype.charCodeAt = function (this: string, index: number) {
      calls += 1;
      return originalCharCodeAt.call(this, index);
    } as typeof String.prototype.charCodeAt;
    try {
      await adapter.handle({
        type: 'worktree.snapshot',
        requestId: 'req-grouped-work',
        session: { ...session, directory: '/workspace' },
        payload: { revision: 1 },
      });
    } finally {
      String.prototype.charCodeAt = originalCharCodeAt;
    }
    expect(frames[0]).toMatchObject({ type: 'worktree.result', ok: true });
    const result = frames[0];
    if (result?.type !== 'worktree.result' || !result.ok) return;
    expect(result.result).toMatchObject({ repositories: [{}, {}] });
    const payloadLength =
      (patchLength + 'diff --git a/file.txt b/file.txt\n+'.length + 1) * roots.length;
    expect(calls).toBeGreaterThanOrEqual(payloadLength);
    expect(calls).toBeLessThanOrEqual(payloadLength + 5_000);
  });

  it('reports an invalid injected grouped capture as a protocol error', async () => {
    const { adapter, frames } = harness({
      roots: () => [
        { directory: '/workspace/a', repoFullName: 'acme/a', requestedBranch: undefined },
      ],
      captureSnapshot: async () =>
        ({ ...SNAPSHOT, extra: true }) as unknown as WorktreeSnapshotCapture,
    });
    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-grouped-invalid',
      session: { ...session, directory: '/workspace' },
      payload: { revision: 1 },
    });
    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-grouped-invalid',
        ok: false,
        error: { code: 'protocol_error', message: 'Invalid worktree result', retryable: false },
      },
    ]);
  });

  it('forwards workload identity into worktree capture environments', async () => {
    const workload = {
      uid: 10001,
      gid: 10001,
      user: 'kilo-workload',
      home: '/home/kilo-workload',
    };
    const seenEnvironments: unknown[] = [];
    const { adapter, frames } = harness({
      workload,
      gitContext: () => ({ directory: '/workspace/x', env: { HOME: '/home/x' } }),
      refreshRemotes: async (_executor, request) => ({ request }),
      captureSnapshot: async (_directory, _payload, environment) => {
        seenEnvironments.push(environment);
        return SNAPSHOT;
      },
    });

    await adapter.handle({
      type: 'worktree.snapshot',
      requestId: 'req-workload',
      session,
      payload: { revision: 1 },
    });

    expect(frames).toMatchObject([
      { type: 'worktree.result', requestId: 'req-workload', ok: true },
    ]);
    expect(seenEnvironments).toEqual([{ env: { HOME: '/home/x' }, workload }]);
  });
});
