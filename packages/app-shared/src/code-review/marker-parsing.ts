// Shared parsing primitives for review-marker payloads in free-form model output.
// Kept platform-agnostic (no Node APIs) so web and worker parsers harden these
// security-sensitive routines together.

export type FenceRange = { start: number; end: number };

/** Constant-time string equality for fixed-shape provenance tokens. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isInFencedCode(index: number, ranges: readonly FenceRange[]): boolean {
  return ranges.some(range => index >= range.start && index < range.end);
}

/**
 * Balanced-brace scan from `open`, honoring JSON string literals and escapes, returning
 * the JSON object substring (inclusive of its braces) or null if never balanced. Because
 * it tracks string state, a `-->` or `}` inside a string value does not truncate it.
 *
 * The scan is bounded: it aborts (returns null) once it has traversed more than `maxChars`
 * characters, so an oversized untrusted payload cannot cause unbounded scanning or
 * materialize an oversized slice. `maxChars` is a byte budget used as a character bound;
 * since a string's byte length is >= its character length, a payload within the byte cap
 * is never aborted, and one that would exceed the cap in characters certainly exceeds it
 * in bytes (fail closed either way — both null results are treated as invalid upstream).
 */
export function scanBalancedJson(text: string, open: number, maxChars: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    if (i - open > maxChars) return null; // oversized — abort before allocating a slice
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  return null; // unbalanced
}
