import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';

const MAX_PLATFORM_RESPONSE_BYTES = 64 * 1024;

export async function readBoundedJsonResponse(response: Response): Promise<unknown> {
  if (response.body === null) {
    throw new SyntaxError('Response body is missing');
  }
  const read = await readBoundedStream(response.body, MAX_PLATFORM_RESPONSE_BYTES);
  if (!read.ok) {
    throw new Error(`Response body exceeds ${MAX_PLATFORM_RESPONSE_BYTES} bytes`);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes));
}
