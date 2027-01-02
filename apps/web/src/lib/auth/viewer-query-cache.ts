import type { QueryClient } from '@tanstack/react-query';

/** The viewer scope appended to cached queries inside UtsSessionProvider. */
export type ViewerQueryScope = {
  viewer: string | null;
  reset: number;
};

/**
 * Appends the viewer scope to a query key without changing the prefix callers invalidate. The
 * return type intentionally keeps the caller's key type so tRPC query option types stay intact;
 * the scope is appended at runtime.
 */
export function scopeViewerQueryKey<T extends readonly unknown[]>(
  queryKey: T,
  scope: ViewerQueryScope
): T {
  return [...queryKey, scope] as unknown as T;
}

export function matchesViewerQueryScope(
  queryKey: readonly unknown[],
  scope: ViewerQueryScope
): boolean {
  const last = queryKey[queryKey.length - 1];
  return (
    typeof last === 'object' &&
    last !== null &&
    'viewer' in last &&
    'reset' in last &&
    (last as { viewer?: unknown }).viewer === scope.viewer &&
    (last as { reset?: unknown }).reset === scope.reset
  );
}

function queryPath(queryKey: readonly unknown[]): readonly unknown[] | null {
  const root = queryKey[0];
  if (Array.isArray(root)) return root;
  if (typeof root === 'string') return queryKey;
  return null;
}

/** Whether a query key reads the custom router list, regardless of viewer scope. */
export function isCustomRoutersQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === 'auto-routing-custom-routers';
}

/** Whether a query key belongs to usage analytics, including sub-organization usage history. */
export function isUsageAnalyticsQueryKey(queryKey: readonly unknown[]): boolean {
  const path = queryPath(queryKey);
  if (path === null) return false;
  return (
    path[0] === 'usageAnalytics' ||
    (path[0] === 'organizations' && path[1] === 'subOrganizations' && path[2] === 'usage')
  );
}

/** Whether a query key reads cloud environment build logs, regardless of viewer scope. */
export function isEnvironmentBuildLogsQueryKey(queryKey: readonly unknown[]): boolean {
  const path = queryPath(queryKey);
  if (path === null) return false;
  return path[0] === 'cloudEnvironments' && path[1] === 'buildLogs';
}

function isViewerScopedQueryKey(queryKey: readonly unknown[]): boolean {
  return (
    isCustomRoutersQueryKey(queryKey) ||
    isUsageAnalyticsQueryKey(queryKey) ||
    isEnvironmentBuildLogsQueryKey(queryKey)
  );
}

export type ClearViewerScopedQueriesOptions = {
  /** Leave entries for this viewer scope in place while clearing all other scoped entries. */
  keep?: ViewerQueryScope;
};

/**
 * Cancels in-flight reads and removes cached custom routers, usage analytics, and environment build
 * logs. These queries are scoped to the viewer that fetched them, so none of their cached data may
 * cross an account transition. A scope passed as `keep` preserves queries already created for the
 * next viewer.
 */
export function clearViewerScopedQueries(
  queryClient: QueryClient,
  options?: ClearViewerScopedQueriesOptions
): void {
  const predicate = (query: { queryKey: readonly unknown[] }) => {
    if (!isViewerScopedQueryKey(query.queryKey)) return false;
    return options?.keep === undefined || !matchesViewerQueryScope(query.queryKey, options.keep);
  };
  void queryClient.cancelQueries({ predicate });
  // Reset before removing so mounted observers immediately drop their previous result instead of
  // retaining the detached query's data until the next render.
  for (const query of queryClient.getQueryCache().findAll({ predicate })) {
    query.reset();
  }
  queryClient.removeQueries({ predicate });
}
