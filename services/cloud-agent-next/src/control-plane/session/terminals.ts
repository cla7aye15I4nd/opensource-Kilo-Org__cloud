import { z } from 'zod';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import type { OperationResult } from '../../persistence/types.js';
import {
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxStatusSnapshot,
} from '../../shared/sandbox-status.js';
import {
  createSandboxTerminalBridge,
  terminalWrapperIdSchema,
  type SandboxTerminalLookup,
  type SandboxTerminalRecord,
} from '../../sandbox-session/terminal-bridge.js';
import {
  sessionTerminalClosePayloadSchema,
  sessionTerminalCloseResultSchema,
  sessionTerminalConnectPayloadSchema,
  sessionTerminalConnectResultSchema,
  sessionTerminalCreatePayloadSchema,
  sessionTerminalCreateResultSchema,
  sessionTerminalResizePayloadSchema,
  sessionTerminalResizeResultSchema,
  terminalPtyIdSchema,
  terminalSizeSchema,
  type SessionTerminalConnectPayload,
  type TerminalPty,
} from '../../shared/sandbox-control-protocol.js';
import type {
  ControlPlaneControlResult,
  ControlPlaneControlSession,
  ControlPlaneRequestError,
  ControlPlaneTerminalInput,
} from '../../shared/control-plane-protocol.js';
import {
  TERMINAL_ERROR_CODES,
  TERMINAL_SESSION_NOT_FOUND_MESSAGE,
  TERMINAL_WORKSPACE_NOT_READY_MESSAGE,
  classifyTerminalErrorMessage,
  terminalErrorRetryable,
  type TerminalErrorCode,
} from '../../shared/terminal-errors.js';
import { isTerminalSessionEligible } from '../../terminal/access.js';
import type { UtsSocketRevocationChecker } from '../../uts-socket-revocation.js';

const TERMINAL_PREFIX = 'control_terminal:';
const TERMINAL_OPERATION_PREFIX = 'control_terminal_operation:';
const TERMINAL_CLEANUP_PREFIX = 'terminal_cleanup:';
const TERMINAL_RECORD_CURSOR_KEY = `${TERMINAL_CLEANUP_PREFIX}record_cursor`;
const TERMINAL_OPERATION_CURSOR_KEY = `${TERMINAL_CLEANUP_PREFIX}operation_cursor`;
const TERMINAL_CLEANUP_PAGE_SIZE = 32;
const TERMINAL_UNAVAILABLE = TERMINAL_WORKSPACE_NOT_READY_MESSAGE;
const TERMINAL_SLEEPING = SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped;

const terminalRecordSchema = z
  .object({
    ptyId: terminalPtyIdSchema,
    ownerId: z.string().min(1),
    sessionId: z.string().min(1),
    kiloSessionId: z.string().min(1),
    directory: z.string().min(1),
    sandboxId: z.string().min(1),
    wrapperId: terminalWrapperIdSchema,
    organizationId: z.string().min(1).optional(),
    operationId: z.string().uuid().optional(),
    state: z.enum(['running', 'ended']),
  })
  .strict();

const completedCreationSchema = z
  .object({
    operationId: z.string().uuid(),
    record: terminalRecordSchema,
    result: sessionTerminalCreateResultSchema,
  })
  .extend(terminalSizeSchema.partial().shape)
  .strict();

const cleanupCursorSchema = z.object({ after: z.string().min(1) }).strict();

type TerminalRecord = z.infer<typeof terminalRecordSchema>;
type CompletedCreation = z.infer<typeof completedCreationSchema>;

type TerminalCreateResult = OperationResult<{ pty: TerminalPty }>;

type ReadyTerminalContext = {
  metadata: SessionMetadata;
  sandboxId: string;
  wrapperId: string;
  session: ControlPlaneControlSession;
};

export type ControlPlaneTerminalsDeps = {
  state: DurableObjectState;
  sessionId: string;
  getMetadata: () => SessionMetadata | null;
  /** The registered route directory (spec §3). */
  getDirectory: () => string | undefined;
  /** The connected wrapper identity, or undefined when no wrapper is bound. */
  getWrapperId: () => Promise<string | undefined>;
  /** True when the route is ready to accept terminals (spec §5). */
  isRouteReady: () => boolean;
  /** Passive sandbox snapshot used to distinguish an asleep sandbox from a starting one. */
  getSandboxStatus: () => Promise<SandboxStatusSnapshot>;
  /** Forwards one terminal request to the Sandbox DO (spec §10). */
  request: (
    sandboxId: string,
    input: ControlPlaneTerminalInput
  ) => Promise<ControlPlaneControlResult>;
  /** Rechecks a UTS-opened terminal socket's grant against the revocation feed. */
  checkUtsRevoked?: UtsSocketRevocationChecker;
  armUtsSocketAlarm?: () => Promise<void>;
};

function failed<T>(error: string, errorCode: TerminalErrorCode): OperationResult<T> {
  return { success: false, error, errorCode, retryable: terminalErrorRetryable(errorCode) };
}

function failedFrom<T>(result: OperationResult<unknown>): OperationResult<T> {
  return {
    success: false,
    ...(result.error === undefined ? {} : { error: result.error }),
    ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
    ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
  };
}

function denied<T>(reason: string): OperationResult<T> {
  return failed(`Terminal access denied: ${reason}`, TERMINAL_ERROR_CODES.ACCESS_DENIED);
}

function unavailable<T>(): OperationResult<T> {
  return failed(TERMINAL_UNAVAILABLE, TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY);
}

function sleeping<T>(): OperationResult<T> {
  return failed(TERMINAL_SLEEPING, TERMINAL_ERROR_CODES.SANDBOX_SLEEPING);
}

function thrownFailure<T>(error: unknown): OperationResult<T> {
  const message =
    error instanceof Error && error.message ? error.message : 'Terminal request failed';
  return failed(
    message,
    classifyTerminalErrorMessage(message) ?? TERMINAL_ERROR_CODES.REQUEST_FAILED
  );
}

function sameTerminalIdentity(left: SandboxTerminalRecord, right: SandboxTerminalRecord): boolean {
  return (
    left.ptyId === right.ptyId &&
    left.ownerId === right.ownerId &&
    left.sessionId === right.sessionId &&
    left.kiloSessionId === right.kiloSessionId &&
    left.directory === right.directory &&
    left.sandboxId === right.sandboxId &&
    left.wrapperId === right.wrapperId &&
    left.organizationId === right.organizationId
  );
}

/**
 * Whether a stored record still denotes the exact creation attempt a caller
 * observed. New records carry their operation ID so PTY ID reuse cannot make a
 * stale close or failed-create rollback touch a newer terminal.
 */
function sameTerminalAttempt(current: TerminalRecord, observed: SandboxTerminalRecord): boolean {
  if (!sameTerminalIdentity(current, observed)) return false;
  const observedOperationId = (observed as TerminalRecord).operationId;
  if (current.operationId === undefined && observedOperationId === undefined) return true;
  return current.operationId === observedOperationId;
}

function completionMatchesRecord(record: TerminalRecord, completed: CompletedCreation): boolean {
  if (!sameTerminalIdentity(record, completed.record)) return false;
  if (record.operationId === undefined && completed.record.operationId === undefined) return true;
  return (
    record.operationId === completed.operationId &&
    completed.record.operationId === completed.operationId
  );
}

/**
 * The V2 Session DO's terminal projection (plan B10). It owns only the terminal
 * record and creation idempotency and forwards every operation to the Sandbox
 * DO's `terminal` RPC. The sockets themselves are bridged by the shared
 * `terminal-bridge.ts`; records are keyed by the V2 `wrapperId` (spec §6).
 */
export function createControlPlaneTerminals(deps: ControlPlaneTerminalsDeps) {
  const inFlightCreations = new Map<
    string,
    { fingerprint: string; promise: Promise<TerminalCreateResult> }
  >();

  async function withStorageTransaction<T>(
    callback: (storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>) => Promise<T>
  ): Promise<T> {
    const storage = deps.state.storage;
    if (typeof storage.transaction === 'function') {
      return storage.transaction(transaction => callback(transaction));
    }
    return callback(storage);
  }

  async function readRecord(ptyId: string): Promise<TerminalRecord | null> {
    if (!terminalPtyIdSchema.safeParse(ptyId).success) return null;
    const raw = await deps.state.storage.get<unknown>(`${TERMINAL_PREFIX}${ptyId}`);
    if (raw === undefined) return null;
    const parsed = terminalRecordSchema.safeParse(raw);
    return parsed.success && parsed.data.ptyId === ptyId ? parsed.data : null;
  }

  async function readCompleted(operationId: string): Promise<CompletedCreation | null> {
    const raw = await deps.state.storage.get<unknown>(`${TERMINAL_OPERATION_PREFIX}${operationId}`);
    if (raw === undefined) return null;
    const parsed = completedCreationSchema.safeParse(raw);
    return parsed.success && parsed.data.operationId === operationId ? parsed.data : null;
  }

  async function readCleanupCursor(key: string): Promise<string | undefined> {
    const raw = await deps.state.storage.get<unknown>(key);
    if (raw === undefined) return undefined;
    const parsed = cleanupCursorSchema.safeParse(raw);
    return parsed.success ? parsed.data.after : undefined;
  }

  async function writeCleanupCursor(key: string, after: string | undefined): Promise<void> {
    if (after === undefined) {
      await deps.state.storage.delete(key);
      return;
    }
    await deps.state.storage.put(key, { after });
  }

  /**
   * Removes one completed creation only when the exact record it points at is
   * still obsolete. Re-reading both keys inside a transaction prevents deleting
   * a completion that a concurrent create just attached to a live terminal.
   */
  async function cleanupCompletedInStorage(
    storage: Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>,
    key: string,
    operationId?: string
  ): Promise<void> {
    const raw = await storage.get<unknown>(key);
    if (raw === undefined) return;
    const parsed = completedCreationSchema.safeParse(raw);
    if (!parsed.success) {
      await storage.delete(key);
      return;
    }
    const completed = parsed.data;
    if (operationId !== undefined && completed.operationId !== operationId) {
      await storage.delete(key);
      return;
    }
    const recordKey = `${TERMINAL_PREFIX}${completed.record.ptyId}`;
    const recordRaw = await storage.get<unknown>(recordKey);
    const recordParsed = terminalRecordSchema.safeParse(recordRaw);
    if (!recordParsed.success || recordParsed.data.ptyId !== completed.record.ptyId) {
      await storage.delete(key);
      return;
    }
    if (
      recordParsed.data.state !== 'running' ||
      !completionMatchesRecord(recordParsed.data, completed)
    ) {
      await storage.delete(key);
    }
  }

  async function cleanupCompletedKey(key: string, operationId?: string): Promise<void> {
    await withStorageTransaction(async storage => {
      await cleanupCompletedInStorage(storage, key, operationId);
    });
  }

  async function markEnded(record: SandboxTerminalRecord): Promise<void> {
    let endedOperationId: string | undefined;
    await withStorageTransaction(async storage => {
      const recordKey = `${TERMINAL_PREFIX}${record.ptyId}`;
      const raw = await storage.get<unknown>(recordKey);
      if (raw === undefined) return;
      const parsed = terminalRecordSchema.safeParse(raw);
      if (!parsed.success) return;
      const current = parsed.data;
      if (!sameTerminalAttempt(current, record)) return;
      // An ended observation must never end a record that a later retry reused.
      if (record.state === 'ended' && current.state === 'running') return;
      if (current.state === 'running') {
        await storage.put(recordKey, { ...current, state: 'ended' });
      }
      endedOperationId = current.operationId;
    });
    if (endedOperationId !== undefined) {
      await cleanupCompletedKey(
        `${TERMINAL_OPERATION_PREFIX}${endedOperationId}`,
        endedOperationId
      );
    }
  }

  async function getTerminal(ptyId: string): Promise<SandboxTerminalLookup> {
    const record = await readRecord(ptyId);
    if (!record) return undefined;
    const wrapperId = await deps.getWrapperId();
    if (wrapperId === undefined) return 'wrapper-unavailable';
    if (record.wrapperId !== wrapperId) return undefined;
    return record;
  }

  async function isSandboxSleeping(): Promise<boolean> {
    try {
      const status = await deps.getSandboxStatus();
      return status.status === 'sleeping' && status.detailCode === 'sandbox_stopped';
    } catch {
      return false;
    }
  }

  async function readyContext(): Promise<OperationResult<ReadyTerminalContext>> {
    const metadata = deps.getMetadata();
    if (metadata === null) {
      return failed(TERMINAL_SESSION_NOT_FOUND_MESSAGE, TERMINAL_ERROR_CODES.SESSION_NOT_FOUND);
    }
    if (!isTerminalSessionEligible(metadata)) {
      return denied('terminals are only available for interactive Cloud Agent sessions');
    }
    const directory = deps.getDirectory();
    const sandboxId = metadata.workspace?.sandboxId;
    const kiloSessionId = metadata.auth.kiloSessionId;
    if (!directory || !sandboxId || !kiloSessionId) return unavailable();
    if (!deps.isRouteReady()) {
      return (await isSandboxSleeping()) ? sleeping() : unavailable();
    }
    const wrapperId = await deps.getWrapperId();
    if (wrapperId === undefined) {
      return (await isSandboxSleeping()) ? sleeping() : unavailable();
    }
    if (!terminalWrapperIdSchema.safeParse(wrapperId).success) {
      return denied('the running wrapper does not support terminals');
    }
    // Settle a bounded page of stale records and obsolete completions on every
    // terminal RPC. Cursors make the work resumable without unbounded scans.
    await endStaleRecords(wrapperId);
    await cleanupCompletedCreations();
    return {
      success: true,
      data: {
        metadata,
        sandboxId,
        wrapperId,
        session: { sessionId: metadata.identity.sessionId, kiloSessionId, directory },
      },
    };
  }

  function makeRecord(
    context: ReadyTerminalContext,
    ptyId: string,
    operationId?: string
  ): TerminalRecord {
    return {
      ptyId,
      ownerId: context.metadata.identity.userId,
      sessionId: context.metadata.identity.sessionId,
      kiloSessionId: context.session.kiloSessionId,
      directory: context.session.directory,
      sandboxId: context.sandboxId,
      wrapperId: context.wrapperId,
      ...(context.metadata.identity.orgId
        ? { organizationId: context.metadata.identity.orgId }
        : {}),
      ...(operationId === undefined ? {} : { operationId }),
      state: 'running',
    };
  }

  function creationFingerprint(
    context: ReadyTerminalContext,
    payload: { cols?: number; rows?: number }
  ): string {
    return JSON.stringify([
      context.metadata.identity.userId,
      context.session.sessionId,
      context.session.kiloSessionId,
      context.session.directory,
      context.sandboxId,
      context.wrapperId,
      context.metadata.identity.orgId ?? null,
      payload.cols ?? null,
      payload.rows ?? null,
    ]);
  }

  function wrapperFailureCode(error: ControlPlaneRequestError): TerminalErrorCode {
    if (error.code === 'unauthorized') return TERMINAL_ERROR_CODES.ACCESS_DENIED;
    if (error.code === 'protocol_error') return TERMINAL_ERROR_CODES.PROTOCOL_ERROR;
    const messageCode = classifyTerminalErrorMessage(error.message);
    if (messageCode === TERMINAL_ERROR_CODES.WORKSPACE_NOT_READY) return messageCode;
    if (error.retryable) return TERMINAL_ERROR_CODES.UNAVAILABLE;
    return messageCode ?? TERMINAL_ERROR_CODES.REQUEST_FAILED;
  }

  function requestFailure<T>(result: ControlPlaneControlResult): OperationResult<T> {
    if (result.ok) return unavailable();
    return failed(result.error.message, wrapperFailureCode(result.error));
  }

  /**
   * Best-effort close of a PTY the wrapper already created. Used on every
   * post-create rejection so an orphaned shell cannot keep the sandbox active.
   */
  async function closeWrapperTerminal(context: ReadyTerminalContext, ptyId: string): Promise<void> {
    try {
      await deps.request(context.sandboxId, {
        operation: 'close',
        session: context.session,
        payload: { ptyId },
      });
    } catch {
      // The original rejection is the result the caller needs.
    }
  }

  /** Best-effort delete of the keys a creation attempt wrote. */
  async function deleteCreationKeys(keys: string[]): Promise<void> {
    try {
      await deps.state.storage.delete(keys);
    } catch {
      // The returned failure is what the caller needs.
    }
  }

  /**
   * Advances one bounded page of legacy record cleanup. Running records left
   * behind by a replaced wrapper are marked ended; ended records stay readable.
   * The cursor is persisted so progress resumes after Durable Object eviction
   * and wraps back to the start so keys inserted before it are revisited.
   */
  async function endStaleRecords(currentWrapperId: string): Promise<void> {
    const cursor = await readCleanupCursor(TERMINAL_RECORD_CURSOR_KEY);
    const rows = await deps.state.storage.list<unknown>({
      prefix: TERMINAL_PREFIX,
      ...(cursor === undefined ? {} : { startAfter: cursor }),
      limit: TERMINAL_CLEANUP_PAGE_SIZE,
    });
    for (const [key, raw] of rows) {
      const parsed = terminalRecordSchema.safeParse(raw);
      if (!parsed.success || parsed.data.state !== 'running') continue;
      if (parsed.data.wrapperId === currentWrapperId) continue;
      const observed = parsed.data;
      await withStorageTransaction(async storage => {
        const rawCurrent = await storage.get<unknown>(key);
        const current = terminalRecordSchema.safeParse(rawCurrent);
        if (!current.success) return;
        if (current.data.state !== 'running') return;
        if (!sameTerminalAttempt(current.data, observed)) return;
        await storage.put(key, { ...current.data, state: 'ended' });
      });
    }
    const keys = [...rows.keys()];
    const lastKey = keys.at(-1);
    if (rows.size === TERMINAL_CLEANUP_PAGE_SIZE && lastKey !== undefined) {
      if (lastKey !== cursor) {
        await writeCleanupCursor(TERMINAL_RECORD_CURSOR_KEY, lastKey);
      }
    } else if (cursor !== undefined) {
      await writeCleanupCursor(TERMINAL_RECORD_CURSOR_KEY, undefined);
    }
  }

  /**
   * Advances one bounded page of obsolete creation completions. A completion
   * stays while its exact terminal record is still running for that operation.
   */
  async function cleanupCompletedCreations(): Promise<void> {
    const cursor = await readCleanupCursor(TERMINAL_OPERATION_CURSOR_KEY);
    const rows = await deps.state.storage.list<unknown>({
      prefix: TERMINAL_OPERATION_PREFIX,
      ...(cursor === undefined ? {} : { startAfter: cursor }),
      limit: TERMINAL_CLEANUP_PAGE_SIZE,
    });
    const keys = [...rows.keys()];
    if (keys.length > 0) {
      await withStorageTransaction(async storage => {
        for (const key of keys) {
          await cleanupCompletedInStorage(
            storage,
            key,
            key.slice(TERMINAL_OPERATION_PREFIX.length)
          );
        }
      });
    }
    const lastKey = keys.at(-1);
    if (rows.size === TERMINAL_CLEANUP_PAGE_SIZE && lastKey !== undefined) {
      if (lastKey !== cursor) {
        await writeCleanupCursor(TERMINAL_OPERATION_CURSOR_KEY, lastKey);
      }
    } else if (cursor !== undefined) {
      await writeCleanupCursor(TERMINAL_OPERATION_CURSOR_KEY, undefined);
    }
  }

  async function requiredRecord(
    input: { ptyId: string },
    allowEnded = false
  ): Promise<OperationResult<{ context: ReadyTerminalContext; record: SandboxTerminalRecord }>> {
    const ready = await readyContext();
    if (!ready.success || !ready.data) return failedFrom(ready);
    const context = ready.data;
    const record = await readRecord(input.ptyId);
    if (!record || record.sessionId !== context.metadata.identity.sessionId) {
      return denied('terminal does not belong to this session');
    }
    if (record.wrapperId !== context.wrapperId) {
      return denied('terminal does not belong to the current runtime');
    }
    if (!allowEnded && record.state !== 'running') {
      return failed('PTY session ended', TERMINAL_ERROR_CODES.REQUEST_FAILED);
    }
    return { success: true, data: { context, record } };
  }

  async function create(input: {
    operationId: string;
    cols?: number;
    rows?: number;
  }): Promise<OperationResult<{ pty: TerminalPty }>> {
    const parsed = sessionTerminalCreatePayloadSchema.safeParse(input);
    if (!parsed.success) return denied('invalid terminal creation request');
    const ready = await readyContext();
    if (!ready.success || !ready.data) return failedFrom(ready);
    const context = ready.data;

    const completed = await readCompleted(parsed.data.operationId);
    if (completed) {
      const expected = makeRecord(context, completed.result.pty.id, completed.operationId);
      const stored = await readRecord(completed.result.pty.id);
      if (
        !sameTerminalIdentity(completed.record, expected) ||
        (completed.record.operationId !== undefined &&
          completed.record.operationId !== completed.operationId) ||
        completed.cols !== parsed.data.cols ||
        completed.rows !== parsed.data.rows ||
        !stored ||
        stored.state !== 'running' ||
        !completionMatchesRecord(stored, completed)
      ) {
        return denied('terminal creation operation conflicts with its existing identity');
      }
      return { success: true, data: completed.result };
    }

    const fingerprint = creationFingerprint(context, parsed.data);
    const existing = inFlightCreations.get(parsed.data.operationId);
    if (existing) {
      return existing.fingerprint === fingerprint
        ? existing.promise
        : denied('terminal creation operation conflicts with its existing identity');
    }

    const promise = performCreation(context, parsed.data);
    const inFlight = { fingerprint, promise };
    inFlightCreations.set(parsed.data.operationId, inFlight);
    try {
      return await promise;
    } finally {
      if (inFlightCreations.get(parsed.data.operationId) === inFlight) {
        inFlightCreations.delete(parsed.data.operationId);
      }
    }
  }

  async function performCreation(
    context: ReadyTerminalContext,
    payload: { operationId: string; cols?: number; rows?: number }
  ): Promise<OperationResult<{ pty: TerminalPty }>> {
    let response: ControlPlaneControlResult;
    try {
      response = await deps.request(context.sandboxId, {
        operation: 'create',
        session: context.session,
        payload,
      });
    } catch (error) {
      return thrownFailure(error);
    }
    if (!response.ok) return requestFailure(response);
    const result = sessionTerminalCreateResultSchema.safeParse(response.result);
    if (!result.success) {
      return failed('Terminal is unavailable', TERMINAL_ERROR_CODES.UNAVAILABLE);
    }
    const pty = result.data.pty;
    if (pty.cwd !== context.session.directory || pty.status !== 'running') {
      await closeWrapperTerminal(context, pty.id);
      return denied('the wrapper returned an invalid terminal workspace');
    }
    // The wrapper may have been replaced while the create was in flight; a
    // record stamped with a dead identity would be unreachable.
    let latestWrapperId: string | undefined;
    try {
      latestWrapperId = await deps.getWrapperId();
    } catch {
      latestWrapperId = undefined;
    }
    if (!deps.isRouteReady() || latestWrapperId !== context.wrapperId) {
      await closeWrapperTerminal(context, pty.id);
      return unavailable();
    }
    const record = makeRecord(context, pty.id, payload.operationId);
    const existing = await readRecord(pty.id);
    if (existing && !sameTerminalIdentity(existing, record)) {
      await closeWrapperTerminal(context, pty.id);
      return denied('the wrapper returned a terminal owned by another session');
    }
    if (
      existing?.state === 'running' &&
      existing.operationId !== undefined &&
      existing.operationId !== payload.operationId
    ) {
      await closeWrapperTerminal(context, pty.id);
      return denied('the wrapper returned a terminal owned by another session');
    }
    const completion: CompletedCreation = {
      operationId: payload.operationId,
      record,
      result: result.data,
      ...(payload.cols === undefined ? {} : { cols: payload.cols }),
      ...(payload.rows === undefined ? {} : { rows: payload.rows }),
    };
    try {
      await deps.state.storage.put(`${TERMINAL_PREFIX}${pty.id}`, record);
      await deps.state.storage.put(
        `${TERMINAL_OPERATION_PREFIX}${payload.operationId}`,
        completion
      );
    } catch (error) {
      // The shell is closed below, so no record may stay `running`. A record this
      // attempt wrote is dropped or ended; a newer concurrent attempt is untouched.
      await closeWrapperTerminal(context, pty.id);
      await withStorageTransaction(async storage => {
        const recordKey = `${TERMINAL_PREFIX}${pty.id}`;
        const raw = await storage.get<unknown>(recordKey);
        if (raw === undefined) return;
        const parsed = terminalRecordSchema.safeParse(raw);
        if (!parsed.success) {
          if (existing === null) await storage.delete(recordKey);
          return;
        }
        const current = parsed.data;
        const ours = sameTerminalAttempt(current, record);
        const previous = existing !== null && sameTerminalAttempt(current, existing);
        if (!ours && !previous) return;
        if (existing === null) {
          if (ours) await storage.delete(recordKey);
          return;
        }
        if (current.state === 'running' || ours) {
          await storage.put(recordKey, { ...current, state: 'ended' });
        }
      }).catch(() => undefined);
      await deleteCreationKeys([`${TERMINAL_OPERATION_PREFIX}${payload.operationId}`]);
      return thrownFailure(error);
    }
    return { success: true, data: result.data };
  }

  async function resize(input: {
    ptyId: string;
    cols: number;
    rows: number;
  }): Promise<OperationResult<{ pty: TerminalPty }>> {
    const parsed = sessionTerminalResizePayloadSchema.safeParse(input);
    if (!parsed.success) return denied('invalid terminal resize request');
    const ownership = await requiredRecord(parsed.data);
    if (!ownership.success || !ownership.data) {
      return failedFrom(ownership);
    }
    const { context, record } = ownership.data;
    let response: ControlPlaneControlResult;
    try {
      response = await deps.request(context.sandboxId, {
        operation: 'resize',
        session: context.session,
        payload: parsed.data,
      });
    } catch (error) {
      return thrownFailure(error);
    }
    if (!response.ok) return requestFailure(response);
    const latest = await readRecord(record.ptyId);
    if (latest?.state !== 'running' || !sameTerminalIdentity(latest, record)) {
      return denied('terminal does not belong to the current runtime');
    }
    const result = sessionTerminalResizeResultSchema.safeParse(response.result);
    if (
      !result.success ||
      result.data.pty.id !== record.ptyId ||
      result.data.pty.cwd !== record.directory
    ) {
      return denied('the wrapper returned an invalid terminal identity');
    }
    return { success: true, data: result.data };
  }

  async function close(input: { ptyId: string }): Promise<OperationResult<{ success: boolean }>> {
    const parsed = sessionTerminalClosePayloadSchema.safeParse(input);
    if (!parsed.success) return denied('invalid terminal close request');
    const ownership = await requiredRecord(parsed.data, true);
    if (!ownership.success || !ownership.data) {
      return failedFrom(ownership);
    }
    const { context, record } = ownership.data;
    let response: ControlPlaneControlResult;
    try {
      response = await deps.request(context.sandboxId, {
        operation: 'close',
        session: context.session,
        payload: parsed.data,
      });
    } catch (error) {
      return thrownFailure(error);
    }
    if (!response.ok) return requestFailure(response);
    const result = sessionTerminalCloseResultSchema.safeParse(response.result);
    if (!result.success || !result.data.success) {
      return failed('Terminal closure failed; please retry', TERMINAL_ERROR_CODES.REQUEST_FAILED);
    }
    await markEnded(record);
    bridge.closeTerminal(record.ptyId, 1000, 'PTY session ended');
    return { success: true, data: { success: true } };
  }

  async function requestConnect(
    record: SandboxTerminalRecord,
    input: SessionTerminalConnectPayload
  ): Promise<ControlPlaneControlResult> {
    const payload = sessionTerminalConnectPayloadSchema.parse(input);
    if (payload.ptyId !== record.ptyId || payload.ownerId !== record.ownerId) {
      return {
        ok: false,
        error: {
          code: 'unauthorized',
          message: 'Terminal connection identity mismatch',
          retryable: false,
        },
      };
    }
    const ownership = await requiredRecord({ ptyId: payload.ptyId });
    if (!ownership.success || !ownership.data) {
      return {
        ok: false,
        error: {
          code: 'not_ready',
          message: ownership.error ?? TERMINAL_UNAVAILABLE,
          retryable: true,
        },
      };
    }
    const { context, record: current } = ownership.data;
    if (current.state !== 'running' || !sameTerminalIdentity(current, record)) {
      return {
        ok: false,
        error: {
          code: 'unauthorized',
          message: 'Terminal runtime mismatch',
          retryable: false,
        },
      };
    }
    let response: ControlPlaneControlResult;
    try {
      response = await deps.request(context.sandboxId, {
        operation: 'connect',
        session: context.session,
        payload,
      });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'not_ready',
          message: error instanceof Error && error.message ? error.message : TERMINAL_UNAVAILABLE,
          retryable: true,
        },
      };
    }
    if (response.ok && !sessionTerminalConnectResultSchema.safeParse(response.result).success) {
      return {
        ok: false,
        error: { code: 'protocol_error', message: 'Invalid terminal response', retryable: false },
      };
    }
    return response;
  }

  const bridge = createSandboxTerminalBridge({
    state: deps.state,
    getMetadata: async () => deps.getMetadata(),
    getTerminal,
    requestConnect,
    // Terminal input must not renew sandbox activity (spec §6).
    reportActivity: async () => undefined,
    markEnded,
    resolveDirectory: () => deps.getDirectory(),
    ...(deps.checkUtsRevoked === undefined ? {} : { checkUtsRevoked: deps.checkUtsRevoked }),
    ...(deps.armUtsSocketAlarm === undefined ? {} : { armUtsSocketAlarm: deps.armUtsSocketAlarm }),
  });

  return {
    create,
    resize,
    close,
    requestConnect,
    getTerminal,
    markEnded,
    handleBrowserUpgrade: bridge.handleBrowserUpgrade,
    handleWrapperUpgrade: bridge.handleWrapperUpgrade,
    handleMessage: bridge.handleMessage,
    handleClose: bridge.handleClose,
    handleError: bridge.handleError,
    closeAll: bridge.closeAll,
    closeBrowserSockets: bridge.closeBrowserSockets,
    closeRuntime: bridge.closeRuntime,
    closeTerminal: bridge.closeTerminal,
  };
}

export type ControlPlaneTerminals = ReturnType<typeof createControlPlaneTerminals>;
