import { UTS_RUNTIME_DELEGATION_ACTOR as STS_RUNTIME_DELEGATION_ACTOR } from '@kilocode/sts-contracts/service-names';
import { describe, expect, it } from 'vitest';
import {
  RuntimeDelegationDeadlineSchema,
  RuntimeDelegationRequestSchema,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_TOKEN_EXCHANGE_MAX_RETRY_AFTER_SECONDS,
  readUtsTokenExchangeJson,
  utsTokenExchangeErrorCode,
  utsTokenExchangeRetryAfterSeconds,
} from './exchange';

describe('token-exchange response helpers', () => {
  it('clamps Retry-After to the one-minute limiter window and defaults malformed headers', () => {
    expect(utsTokenExchangeRetryAfterSeconds(null)).toBe(5);
    expect(utsTokenExchangeRetryAfterSeconds('later')).toBe(5);
    expect(utsTokenExchangeRetryAfterSeconds('0')).toBe(1);
    expect(utsTokenExchangeRetryAfterSeconds('7')).toBe(7);
    expect(utsTokenExchangeRetryAfterSeconds('60')).toBe(60);
    expect(utsTokenExchangeRetryAfterSeconds('61')).toBe(
      UTS_TOKEN_EXCHANGE_MAX_RETRY_AFTER_SECONDS
    );
    expect(utsTokenExchangeRetryAfterSeconds('3600')).toBe(
      UTS_TOKEN_EXCHANGE_MAX_RETRY_AFTER_SECONDS
    );
  });

  it('extracts only contract error codes', () => {
    expect(utsTokenExchangeErrorCode({ error: 'invalid_grant' })).toBe('invalid_grant');
    expect(utsTokenExchangeErrorCode({ error: 'temporarily_unavailable' })).toBe(
      'temporarily_unavailable'
    );
    expect(utsTokenExchangeErrorCode({ error: 'other' })).toBe('other');
    expect(utsTokenExchangeErrorCode(null)).toBe('other');
  });

  it('parses empty and non-JSON bodies as null and reports unreadable bodies', async () => {
    await expect(readUtsTokenExchangeJson(new Response(''))).resolves.toEqual({
      ok: true,
      body: null,
    });
    await expect(readUtsTokenExchangeJson(new Response('not-json'))).resolves.toEqual({
      ok: true,
      body: null,
    });
    await expect(readUtsTokenExchangeJson(Response.json({ error: 'slow_down' }))).resolves.toEqual({
      ok: true,
      body: { error: 'slow_down' },
    });
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"ok":true}')]);
    await expect(readUtsTokenExchangeJson(new Response(withBom))).resolves.toEqual({
      ok: true,
      body: { ok: true },
    });
    await expect(
      readUtsTokenExchangeJson(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(16_384 + 1));
            },
          })
        )
      )
    ).resolves.toEqual({ ok: false, reason: 'too_large' });
    await expect(
      readUtsTokenExchangeJson(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue('not-bytes' as unknown as Uint8Array);
            },
          })
        )
      )
    ).resolves.toEqual({ ok: false, reason: 'non_byte_chunk' });
    await expect(
      readUtsTokenExchangeJson(
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array([0xff]));
            },
          })
        )
      )
    ).resolves.toEqual({ ok: false, reason: 'invalid_utf8' });
    await expect(
      readUtsTokenExchangeJson(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              c.error(new Error('stream interrupted'));
            },
          })
        )
      )
    ).resolves.toEqual({ ok: false, reason: 'stream_error' });
  });
});

describe('Cloud Agent delegation input', () => {
  it('re-exports the canonical runtime delegation workload identity', () => {
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe('cloud-agent-next');
    expect(UTS_RUNTIME_DELEGATION_ACTOR).toBe(STS_RUNTIME_DELEGATION_ACTOR);
  });
  it('reads Unix seconds without accepting milliseconds, fractional seconds or exponents', () => {
    expect(RuntimeDelegationDeadlineSchema.parse('1796230800')).toBe(1796230800);
    for (const value of ['1796230800000', '1796230800.5', '1e9', ' 1796230800']) {
      expect(RuntimeDelegationDeadlineSchema.safeParse(value).success).toBe(false);
    }
  });

  it('does not accept subject or tenant overrides on a renewal request', () => {
    const request = { delegation_id: 'b6806bf2-2f0f-421d-a010-30b3c8873da2' };
    expect(RuntimeDelegationRequestSchema.safeParse(request).success).toBe(true);
    for (const field of ['sub', 'org', 'scope']) {
      const parsed = RuntimeDelegationRequestSchema.safeParse({ ...request, [field]: 'override' });
      expect(parsed.success).toBe(false);
    }
  });
});
