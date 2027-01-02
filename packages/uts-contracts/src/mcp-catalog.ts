import { z } from 'zod';

/**
 * One published tRPC procedure, as recorded in services/kilo-mcp/catalog.json.
 * `kind` is the procedure's own kind: a `query` reads data, a `mutation`
 * changes it. Guard markers are literal `true` only. Absent markers mean the
 * catalog dump did not record that schema-level guard; they do not guarantee
 * the path is available to every grant. Delegated MCP callers also apply
 * path-based restrictions via `isGuardedMcpTarget` in `mcp-invoke.ts`
 * (exact paths in `GUARDED_MCP_TARGETS`, admin/debug path prefixes, and the
 * `userExports.` prefix).
 */
export const CatalogRowSchema = z.object({
  path: z.string(),
  kind: z.enum(['query', 'mutation']),
  summary: z.string(),
  /** Published JSON Schema (draft 2020-12) of the procedure input, `{}` when it takes none. */
  inputSchema: z.record(z.string(), z.unknown()),
  tags: z.array(z.string()),
  searchBlob: z.string(),
  /**
   * Set by the catalog dump only on rows whose tRPC procedure sits behind
   * `adminProcedure` (or a guard derived from it). Absent means the catalog
   * dump did not record this marker; path-based guards may still apply via
   * `isGuardedMcpTarget`.
   */
  admin: z.literal(true).optional(),
  /**
   * Set by the catalog dump only on rows from the `debug` router. Absent means
   * the catalog dump did not record this marker; path-based guards may still
   * apply via `isGuardedMcpTarget`. `isGuardedRow` (in
   * services/kilo-mcp/src/search.ts) is the marker-only check: it treats a row
   * as guarded when either this or `admin` is present.
   */
  debug: z.literal(true).optional(),
});

export type CatalogRow = z.infer<typeof CatalogRowSchema>;

/** The whole catalog: keyed by procedure path. */
export const CatalogSchema = z.record(z.string(), CatalogRowSchema);

export type Catalog = z.infer<typeof CatalogSchema>;
