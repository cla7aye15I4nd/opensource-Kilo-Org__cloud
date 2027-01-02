import { z } from 'zod';

/**
 * Internal routes for Web authority readiness heartbeats and checks.
 */
export const UTS_AUTHORITY_READINESS_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const UTS_AUTHORITY_READINESS_CHECK_PATH = '/internal/authority/readiness/check';
/**
 * Nominal accepted freshness window granted by a heartbeat.
 */
export const UTS_WEB_HEARTBEAT_MAX_WINDOW_MS = 15_000;
/**
 * Clock-skew allowance added to the nominal freshness window.
 */
export const UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS = 250;
/**
 * Acceptance ceiling (`15_250` ms) applied to a heartbeat's `accept_by` cutoff:
 * the receiver requires `clock < accept_by <= clock + ceiling`. This is an
 * upper bound on acceptance, not a granted lifetime. Transit time shortens the
 * remaining window and clock skew shifts it either way up to the ceiling.
 */
export const UTS_WEB_HEARTBEAT_ACCEPTANCE_CEILING_MS =
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS + UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS;
/**
 * Request payload for renewing an environment's Web authority readiness.
 *
 * - `accept_by` is an absolute UTC epoch-millisecond freshness cutoff stored
 *   verbatim as `fresh_until`, so a late commit cannot extend freshness past
 *   it.
 * - `generation` is strictly monotone per environment: generations lower than
 *   the stored generation are rejected, and equal-generation requests succeed
 *   only as exact-cutoff replays (`accept_by` equals the stored `fresh_until`)
 *   that remain inside the live acceptance window.
 */
export const WebAuthorityHeartbeatRequestSchema = z.strictObject({
  accept_by: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type WebAuthorityHeartbeatRequest = z.infer<typeof WebAuthorityHeartbeatRequestSchema>;
/**
 * Answer to a readiness heartbeat: `ready: true` echoes the accepted
 * `{ accept_by, generation }`, while `ready: false` signals refusal.
 */
export const WebAuthorityHeartbeatAnswerSchema = z.union([
  WebAuthorityHeartbeatRequestSchema.extend({ ready: z.literal(true) }),
  z.strictObject({ ready: z.literal(false) }),
]);
export const WebAuthorityReadinessCheckRequestSchema = z.strictObject({});
export type WebAuthorityReadinessCheckRequest = z.infer<
  typeof WebAuthorityReadinessCheckRequestSchema
>;
export const WebAuthorityReadinessCheckAnswerSchema = z.strictObject({
  outcome: z.literal('ready'),
});
export type WebAuthorityReadinessCheckAnswer = z.infer<
  typeof WebAuthorityReadinessCheckAnswerSchema
>;
