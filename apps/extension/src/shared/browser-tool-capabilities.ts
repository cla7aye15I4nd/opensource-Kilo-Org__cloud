import {
  BROWSER_TOOL_CONTRACT,
  KILO_BROWSER_TOOL_PREFIX,
  toKiloBrowserToolName,
} from './browser-tool-contract';

export type BrowserGrantClass = 'read' | 'act' | 'navigate';
export type BrowserToolFamily = 'read' | 'interact' | 'page';
export type BrowserToolDownload = 'always' | 'tab-new' | 'none';
export type BrowserToolScriptingSupport = 'supported' | 'tab-only' | 'firefox-unsupported';

type CapabilityRow = readonly [
  name: string,
  family: BrowserToolFamily,
  grant: BrowserGrantClass,
  download: BrowserToolDownload,
  targeted: boolean,
  runsPageCode: boolean,
  unserved: boolean,
  scripting: BrowserToolScriptingSupport,
];

/**
 * The single browser-tool capability table. Every capability predicate derives
 * from these rows, which are keyed to the generated contract's upstream names;
 * stale or unknown names resolve to no capability at all.
 */
const BROWSER_TOOL_CAPABILITY_ROWS = [
  ['browser_close', 'page', 'act', 'none', false, false, false, 'tab-only'],
  ['browser_resize', 'page', 'act', 'always', false, false, false, 'supported'],
  ['browser_console_messages', 'read', 'read', 'none', false, false, false, 'firefox-unsupported'],
  ['browser_handle_dialog', 'page', 'act', 'always', false, false, false, 'firefox-unsupported'],
  ['browser_evaluate', 'page', 'act', 'always', false, true, false, 'supported'],
  ['browser_file_upload', 'page', 'act', 'always', false, false, false, 'firefox-unsupported'],
  ['browser_drop', 'interact', 'act', 'always', false, false, false, 'supported'],
  ['browser_find', 'read', 'read', 'none', false, false, false, 'supported'],
  ['browser_fill_form', 'interact', 'act', 'always', true, false, false, 'supported'],
  ['browser_press_key', 'interact', 'act', 'always', true, false, false, 'supported'],
  ['browser_type', 'interact', 'act', 'always', true, false, false, 'supported'],
  ['browser_navigate', 'page', 'navigate', 'always', false, false, false, 'supported'],
  ['browser_navigate_back', 'page', 'navigate', 'always', false, false, false, 'supported'],
  ['browser_network_requests', 'read', 'read', 'none', false, false, false, 'firefox-unsupported'],
  ['browser_network_request', 'read', 'read', 'none', false, false, false, 'firefox-unsupported'],
  ['browser_run_code_unsafe', 'page', 'act', 'always', false, true, true, 'firefox-unsupported'],
  ['browser_take_screenshot', 'read', 'read', 'none', false, false, false, 'supported'],
  ['browser_snapshot', 'read', 'read', 'none', false, false, false, 'supported'],
  ['browser_click', 'interact', 'act', 'always', true, false, false, 'supported'],
  ['browser_drag', 'interact', 'act', 'always', true, false, false, 'firefox-unsupported'],
  ['browser_hover', 'interact', 'act', 'always', false, false, false, 'supported'],
  ['browser_select_option', 'interact', 'act', 'always', true, false, false, 'supported'],
  ['browser_tabs', 'page', 'act', 'tab-new', false, false, false, 'tab-only'],
  ['browser_wait_for', 'read', 'read', 'none', false, false, false, 'supported'],
  ['browser_webmcp_list', 'page', 'read', 'none', false, false, false, 'supported'],
  ['browser_webmcp_call', 'page', 'act', 'always', false, true, false, 'supported'],
] as const satisfies readonly CapabilityRow[];

type CapabilityRowEntry = (typeof BROWSER_TOOL_CAPABILITY_ROWS)[number];

export type BrowserToolName = CapabilityRowEntry[0];

type CapabilityRowForFamily<Family extends BrowserToolFamily> = Extract<
  CapabilityRowEntry,
  readonly [string, Family, ...unknown[]]
>;

type NamesForFamily<Family extends BrowserToolFamily> = CapabilityRowForFamily<Family>[0];

export type ReadBrowserToolName = NamesForFamily<'read'>;
export type InteractBrowserToolName = NamesForFamily<'interact'>;
export type PageBrowserToolName = NamesForFamily<'page'>;

export interface BrowserToolCapability {
  readonly name: BrowserToolName;
  readonly family: BrowserToolFamily;
  readonly grant: BrowserGrantClass;
  readonly download: BrowserToolDownload;
  readonly targeted: boolean;
  readonly runsPageCode: boolean;
  readonly unserved: boolean;
  readonly scripting: BrowserToolScriptingSupport;
}

export const BROWSER_TOOL_CAPABILITIES: readonly BrowserToolCapability[] =
  BROWSER_TOOL_CAPABILITY_ROWS.map(
    ([name, family, grant, download, targeted, runsPageCode, unserved, scripting]) => ({
      download,
      family,
      grant,
      name,
      runsPageCode,
      scripting,
      targeted,
      unserved,
    })
  );

const BROWSER_TOOL_CAPABILITY_BY_NAME: ReadonlyMap<string, BrowserToolCapability> = new Map(
  BROWSER_TOOL_CAPABILITIES.map((capability): [string, BrowserToolCapability] => [
    capability.name,
    capability,
  ])
);

export const getBrowserToolCapability = (name: string): BrowserToolCapability | undefined =>
  BROWSER_TOOL_CAPABILITY_BY_NAME.get(name);

export const READ_BROWSER_TOOL_NAMES: readonly ReadBrowserToolName[] =
  BROWSER_TOOL_CAPABILITY_ROWS.filter(
    (row): row is CapabilityRowForFamily<'read'> => row[1] === 'read'
  ).map(row => row[0]);
export const INTERACT_BROWSER_TOOL_NAMES: readonly InteractBrowserToolName[] =
  BROWSER_TOOL_CAPABILITY_ROWS.filter(
    (row): row is CapabilityRowForFamily<'interact'> => row[1] === 'interact'
  ).map(row => row[0]);
export const PAGE_BROWSER_TOOL_NAMES: readonly PageBrowserToolName[] =
  BROWSER_TOOL_CAPABILITY_ROWS.filter(
    (row): row is CapabilityRowForFamily<'page'> => row[1] === 'page'
  ).map(row => row[0]);

const toUpstreamToolName = (name: string): string =>
  name.startsWith(KILO_BROWSER_TOOL_PREFIX) ? name.slice(KILO_BROWSER_TOOL_PREFIX.length) : name;

const READ_BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(READ_BROWSER_TOOL_NAMES);

export const isReadBrowserToolName = (name: string): name is ReadBrowserToolName =>
  READ_BROWSER_TOOL_NAME_SET.has(name);

export const isInteractBrowserToolName = (name: string): boolean =>
  getBrowserToolCapability(toUpstreamToolName(name))?.family === 'interact';

export const isPageBrowserToolName = (name: string): boolean =>
  getBrowserToolCapability(toUpstreamToolName(name))?.family === 'page';

export const toolGrantClass = (toolName: string): BrowserGrantClass =>
  getBrowserToolCapability(toolName)?.grant ?? 'act';

export const canStartDownload = (toolName: string, args: Record<string, unknown> = {}): boolean => {
  const download = getBrowserToolCapability(toolName)?.download;

  if (download === 'tab-new') {
    return args['action'] === 'new';
  }

  return download === 'always';
};

export const isTargetedBrowserTool = (toolName: string): boolean =>
  getBrowserToolCapability(toolName)?.targeted === true;

export const runsPageCode = (toolName: string): boolean =>
  getBrowserToolCapability(toolName)?.runsPageCode === true;

export const isUnservedBrowserTool = (toolName: string): boolean =>
  getBrowserToolCapability(toolName)?.unserved === true;

export const isTabOnlyBrowserTool = (toolName: string): boolean =>
  getBrowserToolCapability(toolName)?.scripting === 'tab-only';

export const isFirefoxUnsupportedBrowserTool = (toolName: string): boolean =>
  getBrowserToolCapability(toolName)?.scripting === 'firefox-unsupported';

export const getBrowserToolScriptingSupport = (
  toolName: string
): BrowserToolScriptingSupport | undefined => getBrowserToolCapability(toolName)?.scripting;

export const UNSERVED_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set(
  BROWSER_TOOL_CAPABILITIES.filter(capability => capability.unserved).map(
    capability => capability.name
  )
);

export const FIREFOX_PLATFORM_LIMIT = 'this browser exposes no debugger protocol';

export const FIREFOX_UNSUPPORTED_BROWSER_TOOL_BASE_NAMES: readonly string[] =
  BROWSER_TOOL_CAPABILITIES.filter(
    capability => capability.scripting === 'firefox-unsupported'
  ).map(capability => capability.name);

/** The model-facing names of the tools Firefox cannot express through the scripting API. */
export const FIREFOX_UNSUPPORTED_BROWSER_TOOLS: readonly string[] =
  FIREFOX_UNSUPPORTED_BROWSER_TOOL_BASE_NAMES.map(baseName => toKiloBrowserToolName(baseName));

/**
 * The tool error the scripting backend returns for a tool the platform cannot
 * express, or `undefined` when the tool has a scripting implementation.
 * Accepts the model-facing `kilo_browser_*` name or the upstream `browser_*`
 * one and names the tool the way the caller did, so a CLI model reads the
 * `browser_*` name it called.
 */
export const getFirefoxUnsupportedToolError = (tool: string): string | undefined =>
  isFirefoxUnsupportedBrowserTool(toUpstreamToolName(tool))
    ? `${tool} is not available in Firefox: ${FIREFOX_PLATFORM_LIMIT}.`
    : undefined;

export interface BrowserToolCapabilityCoverage {
  readonly capabilitiesWithoutContract: readonly string[];
  readonly contractToolsWithoutCapability: readonly string[];
}

/** Coverage both ways: every contract entry has a capability row and no row lacks a contract entry. */
export const getBrowserToolCapabilityCoverage = (): BrowserToolCapabilityCoverage => {
  const contractNames = BROWSER_TOOL_CONTRACT.map(entry => entry.name);

  return {
    capabilitiesWithoutContract: BROWSER_TOOL_CAPABILITIES.map(
      capability => capability.name
    ).filter(name => !contractNames.includes(name)),
    contractToolsWithoutCapability: contractNames.filter(
      name => !BROWSER_TOOL_CAPABILITY_BY_NAME.has(name)
    ),
  };
};

/** Throws when the capability table and the generated contract drifted apart. */
export const assertBrowserToolCapabilityCoverage = (): void => {
  const coverage = getBrowserToolCapabilityCoverage();

  if (
    coverage.contractToolsWithoutCapability.length === 0 &&
    coverage.capabilitiesWithoutContract.length === 0
  ) {
    return;
  }

  throw new Error(
    `Browser tool capability coverage is incomplete. Contract tools without capabilities: ${
      coverage.contractToolsWithoutCapability.join(', ') || '(none)'
    }. Capabilities without contract entries: ${
      coverage.capabilitiesWithoutContract.join(', ') || '(none)'
    }.`
  );
};
