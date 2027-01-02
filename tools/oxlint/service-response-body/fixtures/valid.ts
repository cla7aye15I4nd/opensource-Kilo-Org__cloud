import { readBoundedBody, readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  readJsonWithinBudget,
  readTextWithinBudget,
} from '../../../../apps/web/src/lib/bounded-service-fetch';
import {
  readBoundedBytes,
  readBoundedJsonBody,
} from '../../../../services/git-token-service/src/lib/bounded-read.js';

async function boundedReads(response: Response): Promise<unknown> {
  const json = await readBoundedJsonBody(response.body!, 64 * 1024);
  const bytes = await readBoundedBytes(response.body!, 64 * 1024);
  const streamed = await readBoundedStream(response.body!, 64 * 1024);
  return { bytes, json, streamed };
}

async function cancellationAndStreams(response: Response): Promise<unknown> {
  await response.body?.cancel();
  const clone = response.clone();
  const reader = response.body?.getReader();
  const headers = response.headers.get('content-type');
  return { clone, headers, reader };
}

function staticResponse(): Response {
  return Response.json({ ok: true });
}

async function locallyConstructedResponse(): Promise<unknown> {
  const response = Response.json({ ok: true });
  return response.json();
}

type LocalBody = {
  json(): Promise<unknown>;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array>;
};

async function nonFetchObjects(body: LocalBody, request: Request): Promise<unknown> {
  const parsed = await body.json();
  const text = await body.text();
  const bytes = await body.bytes();
  const requestBody = await request.json();
  const local = { json: () => ({ local: true }) };
  const localResult = local.json();
  return { bytes, localResult, parsed, requestBody, text };
}

async function providedResponse(response: Response): Promise<unknown> {
  return response.json();
}

async function thenCallbackOfNonFetchPromise(): Promise<unknown> {
  return Promise.resolve({ json: () => ({ local: true }) }).then(value => value.json());
}

async function thenPassThroughOfNonFetchPromise(): Promise<unknown> {
  const value = await Promise.resolve({ json: () => ({ local: true }) }).then(result => result);
  return value.json();
}

async function thenNullAndCatchOfNonFetchPromise(): Promise<unknown> {
  const first = await Promise.resolve({ json: () => ({ local: true }) }).then(null, () => null);
  const second = await Promise.resolve({ json: () => ({ local: true }) }).catch(() => null);
  return { first: first?.json(), second: second?.json() };
}

const fetchWithTimeout = async (_url: string) => ({
  json: async () => ({ local: true }),
});

async function locallyDefinedFetchWithTimeout(): Promise<unknown> {
  const fetched = await fetchWithTimeout('https://example.invalid/');
  return fetched.json();
}

const fetchWithinBudget = async (_url: string) => ({
  json: async () => ({ local: true }),
});

async function locallyDefinedFetchWithinBudget(): Promise<unknown> {
  const fetched = await fetchWithinBudget('https://example.invalid/');
  return fetched.json();
}

async function fetchWithinBudgetBoundedReads(response: Response): Promise<unknown> {
  const bounded = await readBoundedBody(response.body!, 64 * 1024);
  const parsed = await readJsonWithinBudget(response, 5_000, 64 * 1024);
  const text = await readTextWithinBudget(response, 5_000, 64 * 1024);
  return { bounded, parsed, text };
}

const options = {
  fetch: async (_key: string) => ({ json: async () => ({ local: true }) }),
};

async function unrelatedFetchHelper(): Promise<unknown> {
  return options.fetch('key').then(value => value.json());
}

async function passthroughProvidedResponse(response: Response): Promise<Response> {
  return response;
}

async function readProvidedThroughHelper(response: Response): Promise<unknown> {
  const returned = await passthroughProvidedResponse(response);
  return returned.json();
}

function locallyCreatedResponseHelper(): Response {
  return Response.json({ ok: true });
}

async function readsLocallyCreatedHelper(): Promise<unknown> {
  return (await locallyCreatedResponseHelper()).json();
}

async function postWeb(_binding: unknown) {
  return { status: 'sent' as const, response: Response.json({ ok: true }) };
}

async function locallyDefinedPostWeb(): Promise<unknown> {
  const posted = await postWeb(undefined);
  return posted.response.json();
}

const localStubFetch = (async (_url: string) => ({
  json: async () => ({ local: true }),
})) as unknown as typeof fetch;

async function parameterDefaultedToLocalStub(
  url: string,
  fetchImpl: typeof fetch = localStubFetch
): Promise<unknown> {
  const response = await fetchImpl(url);
  return response.json();
}

async function destructuredDefaultToLocalStub(options: {
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const { fetchImpl = localStubFetch } = options;
  const response = await fetchImpl('https://example.invalid/');
  return response.json();
}

async function injectedNonFetchCallback(
  fetchSomething: (url: string) => Promise<{ json(): Promise<unknown> }>,
  url: string
): Promise<unknown> {
  const response = await fetchSomething(url);
  return response.json();
}

async function unDefaultedFetcherParameter(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url);
  return response.json();
}

async function promiseAllNonFetchObjects(): Promise<unknown> {
  const [first, second] = await Promise.all([
    Promise.resolve({ json: () => ({ local: true }) }),
    { text: () => 'local' },
  ]);
  return { first: first.json(), second: second.text() };
}

async function promiseAllSettledNonFetchObjects(): Promise<unknown> {
  const [first, second] = await Promise.allSettled([
    { json: async () => ({ local: true }) },
    Promise.resolve({ text: async () => 'local' }),
  ]);
  return {
    first: first.status === 'fulfilled' ? first.value.json() : null,
    second: second.status === 'fulfilled' ? second.value.text() : null,
  };
}

async function promiseAllLocallyCreatedResponses(): Promise<unknown> {
  const [first, second] = await Promise.all([Response.json({ ok: true }), new Response('ok')]);
  return { first: await first.json(), second: await second.text() };
}

async function promiseAllSettledLocallyCreatedResponse(): Promise<unknown> {
  const [first] = await Promise.allSettled([Response.json({ ok: true })]);
  return first.status === 'fulfilled' ? first.value.json() : null;
}

async function promiseAllIndexMapping(url: string): Promise<unknown> {
  const [fetched, local] = await Promise.all([fetch(url), { json: async () => ({ local: true }) }]);
  return { status: fetched.status, local: local.json() };
}

async function promiseAllSettledIndexMapping(url: string): Promise<unknown> {
  const results = await Promise.allSettled([fetch(url), { json: async () => ({ local: true }) }]);
  const localResult = results[1];
  return localResult.status === 'fulfilled' ? localResult.value.json() : null;
}

async function promiseAllSettledIndexMappingReversed(url: string): Promise<unknown> {
  const results = await Promise.allSettled([{ json: async () => ({ local: true }) }, fetch(url)]);
  const first = results[0];
  return first.status === 'fulfilled' ? first.value.json() : null;
}

async function locallyShadowedPromise(url: string): Promise<unknown> {
  const Promise = {
    all: async (_values: readonly unknown[]) => [{ json: async () => ({ local: true }) }],
  };
  const [response] = await Promise.all([fetch(url)]);
  return response.json();
}

async function promiseAllSpreadBeforeIndex(url: string): Promise<unknown> {
  const prefix = [{ json: async () => ({ local: true }) }];
  const [, second] = await Promise.all([...prefix, fetch(url)]);
  return second.json();
}

async function promiseAllRestElementBinding(url: string): Promise<unknown> {
  const [first, ...rest] = await Promise.all([fetch(url), fetch(url)]);
  void first;
  return (rest as { json(): Promise<unknown> }).json();
}

async function arrayPatternAssignmentLocal(): Promise<unknown> {
  let response!: { json: () => unknown };
  [response] = await Promise.all([{ json: () => ({ local: true }) }]);
  return response.json();
}

async function destructuringDefaultLocal(): Promise<unknown> {
  const [response = { json: async () => ({ local: true }) }] = await Promise.all([undefined]);
  return response.json();
}

async function cyclicPromiseAllWithoutFetch(): Promise<unknown> {
  let first: Response[] = [];
  let second: Response[] = [];
  first = await Promise.all([second[0]!]);
  second = await Promise.all([first[0]!]);
  const response = first[0] as unknown as { json(): Promise<unknown> };
  return response.json();
}

async function callWorkspaceUtsGrant(_env: unknown, _ctx: unknown, _path: string, _body: unknown) {
  return { json: async () => ({ local: true }) };
}

async function locallyDefinedCallWorkspaceUtsGrant(): Promise<unknown> {
  const response = await callWorkspaceUtsGrant(undefined, undefined, '/local', {});
  return response.json();
}

async function withTimeoutSignal(
  _timeoutMs: number,
  callback: (signal: AbortSignal) => Promise<unknown>
): Promise<unknown> {
  return callback(new AbortController().signal);
}

async function locallyDefinedWithTimeoutSignal(): Promise<unknown> {
  const value = await withTimeoutSignal(1_000, async () => ({
    json: async () => ({ local: true }),
  }));
  return value.json();
}

async function locallyWrappedResponse(): Promise<{ response: Response }> {
  const response = Response.json({ ok: true });
  return { response };
}

async function readsLocallyWrappedResponse(): Promise<unknown> {
  const fetched = await locallyWrappedResponse();
  return fetched.response.json();
}

async function locallyDefinedFetchWithTimeoutWrapper(url: string): Promise<{ response: Response }> {
  void url;
  const response = Response.json({ ok: true });
  return { response };
}

async function readsLocallyDefinedFetchWithTimeoutWrapper(url: string): Promise<unknown> {
  const fetched = await locallyDefinedFetchWithTimeoutWrapper(url);
  return fetched.response.text();
}

async function boundedWrapperRead(response: Response): Promise<unknown> {
  const bounded = await readBoundedJsonBody(response.body!, 64 * 1024);
  return { bounded };
}

function makeLocalResponseWrapper(): { response: Response } {
  return { response: Response.json({ ok: true }) };
}

async function conciseArrowLocalWrapperRead(): Promise<unknown> {
  const wrap = () => makeLocalResponseWrapper();
  const fetched = await wrap();
  return fetched.response.json();
}

async function awaitedConciseArrowLocalWrapperRead(): Promise<unknown> {
  const wrap = async () => await makeLocalResponseWrapper();
  const fetched = await wrap();
  return fetched.response.text();
}

async function namedInjectedFetchDefaultedToLocalStub(
  url: string,
  githubFetch: typeof fetch = localStubFetch
): Promise<unknown> {
  const response = await githubFetch(url);
  return response.json();
}

async function forwardingInjectedFetch(
  url: string,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  return fetchImpl(url);
}

async function boundedNamedInjectedFetchRead(
  url: string,
  githubFetch: typeof fetch = fetch
): Promise<unknown> {
  const response = await githubFetch(url);
  return readBoundedJsonBody(response.body!, 64 * 1024);
}

export {
  boundedReads,
  cancellationAndStreams,
  fetchWithinBudgetBoundedReads,
  locallyConstructedResponse,
  locallyDefinedFetchWithTimeout,
  locallyDefinedFetchWithinBudget,
  locallyDefinedPostWeb,
  nonFetchObjects,
  providedResponse,
  readProvidedThroughHelper,
  readsLocallyCreatedHelper,
  staticResponse,
  parameterDefaultedToLocalStub,
  destructuredDefaultToLocalStub,
  injectedNonFetchCallback,
  unDefaultedFetcherParameter,
  namedInjectedFetchDefaultedToLocalStub,
  forwardingInjectedFetch,
  boundedNamedInjectedFetchRead,
  thenCallbackOfNonFetchPromise,
  thenNullAndCatchOfNonFetchPromise,
  thenPassThroughOfNonFetchPromise,
  unrelatedFetchHelper,
  promiseAllNonFetchObjects,
  promiseAllSettledNonFetchObjects,
  promiseAllLocallyCreatedResponses,
  promiseAllSettledLocallyCreatedResponse,
  promiseAllIndexMapping,
  promiseAllSettledIndexMapping,
  promiseAllSettledIndexMappingReversed,
  locallyShadowedPromise,
  promiseAllSpreadBeforeIndex,
  promiseAllRestElementBinding,
  arrayPatternAssignmentLocal,
  destructuringDefaultLocal,
  cyclicPromiseAllWithoutFetch,
  locallyDefinedCallWorkspaceUtsGrant,
  locallyDefinedWithTimeoutSignal,
  readsLocallyWrappedResponse,
  readsLocallyDefinedFetchWithTimeoutWrapper,
  boundedWrapperRead,
  conciseArrowLocalWrapperRead,
  awaitedConciseArrowLocalWrapperRead,
};
