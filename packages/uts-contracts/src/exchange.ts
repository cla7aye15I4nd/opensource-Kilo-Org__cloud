import {
  STS_UTS_DELEGATION_RENEW,
  STS_UTS_TOKEN_EXCHANGE,
  UTS_RUNTIME_DELEGATION_ACTOR,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { UtsScopeSchema } from './token';

/**
 * The RFC 8693 broker exchange at the UTS token endpoint (design 5.9). A workload that holds an
 * STS token for the audience `uts` with the scope `uts:token-exchange` presents a UTS access token
 * of its subject (`subject_token`) and receives a delegated token whose `act` names the workload.
 */

/** RFC 8693 section 3: the token type of an access token, for the subject and the result. */
export const UTS_ACCESS_TOKEN_TYPE_URN = 'urn:ietf:params:oauth:token-type:access_token';

/** The scope of the caller's STS token (audience `uts`); phase 2 owns the workload grant. */
export const UTS_TOKEN_EXCHANGE_STS_SCOPE = STS_UTS_TOKEN_EXCHANGE.scope;

/** The Kilo MCP broker workload, named by `act.sub` and `req` of its exchanged tokens. */
export const UTS_TOKEN_EXCHANGE_ACTOR = 'kilo-mcp';

/**
 * The RFC 8693 form parameter naming the one catalog procedure a `kilo-api:mcp.call` exchange is
 * for. The issuer signs only non-guarded targets; on access-token exchanges only
 * `kilo-api:mcp.call` accepts `target` (one non-guarded catalog procedure; other access-token
 * scopes reject it). Work-grant exchanges (`UTS_WORK_GRANT_TOKEN_TYPE`) require `target` to name
 * the grant's exact persisted resource target across work-grant scopes.
 */
export const UTS_TOKEN_EXCHANGE_TARGET_PARAM = 'target';
export { UTS_RUNTIME_DELEGATION_ACTOR };
export const UTS_RUNTIME_DELEGATION_STS_SCOPE = STS_UTS_DELEGATION_RENEW.scope;
export const UTS_RUNTIME_DELEGATION_PATHS = {
  renew: '/internal/delegations/renew',
  revoke: '/internal/delegations/revoke',
} as const;
export const RuntimeDelegationRequestSchema = z.strictObject({ delegation_id: z.uuid() });
export const RuntimeDelegationSlowDownSchema = z.strictObject({
  error: z.literal('slow_down'),
  limit: z.enum(['caller', 'delegation']),
});
export type RuntimeDelegationSlowDown = z.infer<typeof RuntimeDelegationSlowDownSchema>;
export const UTS_RUNTIME_DELEGATION_LIMITS = { caller: 600, delegation: 12 } as const;
export const RuntimeDelegationDeadlineSchema = z
  .string()
  .regex(/^[0-9]{1,12}$/)
  .transform(Number)
  .pipe(z.number().max(253402300799));
/** A delegation never lasts past this many seconds from its exchange, whatever deadline is asked. */
export const UTS_RUNTIME_DELEGATION_MAX_SECONDS = 24 * 60 * 60;

/** A delegated token lives at most 5 minutes and never past the subject token's own `exp`. */
export const UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS = 300;

/**
 * A subject token with less than this left is refused (`invalid_grant`): the caller refreshes the
 * subject token and exchanges again.
 */
export const UTS_EXCHANGE_MIN_SUBJECT_SECONDS = 30;

/** Exchanges allowed per minute in each UTS isolate, per subject `sid` and per caller workload. */
export const UTS_EXCHANGE_LIMITS = { subject: 60, caller: 600 } as const;

/** The success answer (RFC 8693 section 2.2.1). `expires_in` is the real remaining lifetime. */
export const TokenExchangeResponseSchema = z.strictObject({
  access_token: z.string().min(1),
  issued_token_type: z.literal(UTS_ACCESS_TOKEN_TYPE_URN),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int().positive().max(UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS),
  scope: UtsScopeSchema,
  delegation_id: z.uuid().optional(),
});
export type TokenExchangeResponse = z.infer<typeof TokenExchangeResponseSchema>;

/**
 * The 429 answer, with `Retry-After` set to the whole seconds until the limiting window resets
 * (1 to 60). `subject`: back off only that verified `sid`. `caller`: the calling workload is over
 * its budget in this UTS isolate; pause its exchanges.
 */
export const TokenExchangeSlowDownSchema = z.strictObject({
  error: z.literal('slow_down'),
  limit: z.enum(['subject', 'caller']),
});
export type TokenExchangeSlowDown = z.infer<typeof TokenExchangeSlowDownSchema>;

/** Bound on a token-exchange answer; a token response is far smaller. */
export const UTS_TOKEN_EXCHANGE_RESPONSE_MAX_BYTES = 16_384;

/** Used when a response carries no usable `Retry-After`. */
export const UTS_TOKEN_EXCHANGE_DEFAULT_RETRY_AFTER_SECONDS = 5;

/** The issuer's limiter window: the longest `Retry-After` an answer may carry. */
export const UTS_TOKEN_EXCHANGE_MAX_RETRY_AFTER_SECONDS = 60;

/** The RFC 6749 error codes of the contract; any other value is `other`. */
export const UTS_TOKEN_EXCHANGE_ERROR_CODES = [
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'invalid_scope',
  'invalid_target',
  'temporarily_unavailable',
  'slow_down',
] as const;
export type UtsTokenExchangeErrorCode = (typeof UTS_TOKEN_EXCHANGE_ERROR_CODES)[number];

export function utsTokenExchangeErrorCode(body: unknown): UtsTokenExchangeErrorCode | 'other' {
  if (typeof body !== 'object' || body === null || !('error' in body)) return 'other';
  return UTS_TOKEN_EXCHANGE_ERROR_CODES.find(code => code === body.error) ?? 'other';
}

/** Whole seconds to wait: malformed headers use the default and values clamp to 1..60. */
export function utsTokenExchangeRetryAfterSeconds(header: string | null): number {
  if (header === null || !/^\d{1,9}$/.test(header)) {
    return UTS_TOKEN_EXCHANGE_DEFAULT_RETRY_AFTER_SECONDS;
  }
  return Math.min(Math.max(Number(header), 1), UTS_TOKEN_EXCHANGE_MAX_RETRY_AFTER_SECONDS);
}

export type UtsTokenExchangeReadFailureReason =
  | 'too_large'
  | 'non_byte_chunk'
  | 'invalid_utf8'
  | 'stream_error';

export type UtsTokenExchangeReadResult =
  | { ok: true; body: unknown }
  | { ok: false; reason: UtsTokenExchangeReadFailureReason };

/**
 * Reads a token-exchange answer as JSON within the response bound. Oversized declared or streamed
 * bodies, non-byte chunks, invalid UTF-8, aborted reads, and stream errors are unreadable without
 * waiting on a pending stream cancellation. The reason separates transport read errors from
 * bodies that break the response contract. Empty or non-JSON text parses to `null`.
 */
export async function readUtsTokenExchangeJson(
  response: Response
): Promise<UtsTokenExchangeReadResult> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > UTS_TOKEN_EXCHANGE_RESPONSE_MAX_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (response.body === null) return { ok: true, body: null };
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      let read: Awaited<ReturnType<typeof reader.read>>;
      try {
        read = await reader.read();
      } catch {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'stream_error' };
      }
      if (read.done) {
        try {
          text += decoder.decode();
        } catch {
          return { ok: false, reason: 'invalid_utf8' };
        }
        break;
      }
      const chunk: unknown = read.value;
      if (!(chunk instanceof Uint8Array)) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'non_byte_chunk' };
      }
      if ((bytes += chunk.byteLength) > UTS_TOKEN_EXCHANGE_RESPONSE_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'too_large' };
      }
      try {
        text += decoder.decode(chunk, { stream: true });
      } catch {
        void reader.cancel().catch(() => undefined);
        return { ok: false, reason: 'invalid_utf8' };
      }
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: true, body: null };
  }
}
