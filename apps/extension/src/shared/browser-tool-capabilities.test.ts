import { describe, expect, it } from 'vitest';
import { BROWSER_TOOL_CONTRACT, SAFE_BROWSER_TOOL_NAMES } from './browser-tool-contract';
import {
  assertBrowserToolCapabilityCoverage,
  BROWSER_TOOL_CAPABILITIES,
  canStartDownload,
  FIREFOX_UNSUPPORTED_BROWSER_TOOL_BASE_NAMES,
  getBrowserToolCapability,
  getBrowserToolCapabilityCoverage,
  getBrowserToolScriptingSupport,
  getFirefoxUnsupportedToolError,
  INTERACT_BROWSER_TOOL_NAMES,
  isTabOnlyBrowserTool,
  isTargetedBrowserTool,
  PAGE_BROWSER_TOOL_NAMES,
  READ_BROWSER_TOOL_NAMES,
  runsPageCode,
  toolGrantClass,
  UNSERVED_BROWSER_TOOL_NAMES,
} from './browser-tool-capabilities';

describe('browser tool capability coverage', () => {
  it('covers every contract entry and no stale names', () => {
    const contractNames = BROWSER_TOOL_CONTRACT.map(entry => entry.name);

    expect(getBrowserToolCapabilityCoverage()).toStrictEqual({
      capabilitiesWithoutContract: [],
      contractToolsWithoutCapability: [],
    });
    expect(BROWSER_TOOL_CAPABILITIES).toHaveLength(contractNames.length);
    expect(() => {
      assertBrowserToolCapabilityCoverage();
    }).not.toThrow();
    expect(getBrowserToolCapability('browser_reload')).toBeUndefined();
    expect(getBrowserToolCapability('browser_navigate_forward')).toBeUndefined();
  });

  it('partitions contract tools across the read, interact, and page families', () => {
    const combined = [
      ...READ_BROWSER_TOOL_NAMES,
      ...INTERACT_BROWSER_TOOL_NAMES,
      ...PAGE_BROWSER_TOOL_NAMES,
    ];

    expect(new Set(combined).size).toBe(combined.length);
    expect(combined.toSorted()).toStrictEqual(
      BROWSER_TOOL_CONTRACT.map(entry => entry.name).toSorted()
    );
    expect(READ_BROWSER_TOOL_NAMES).toStrictEqual(
      BROWSER_TOOL_CAPABILITIES.filter(capability => capability.family === 'read').map(
        capability => capability.name
      )
    );
    expect(INTERACT_BROWSER_TOOL_NAMES).toStrictEqual(
      BROWSER_TOOL_CAPABILITIES.filter(capability => capability.family === 'interact').map(
        capability => capability.name
      )
    );
    expect(PAGE_BROWSER_TOOL_NAMES).toStrictEqual(
      BROWSER_TOOL_CAPABILITIES.filter(capability => capability.family === 'page').map(
        capability => capability.name
      )
    );
  });

  it('derives grant classes from the table and the contract read-only flags', () => {
    for (const capability of BROWSER_TOOL_CAPABILITIES) {
      expect(toolGrantClass(capability.name)).toBe(capability.grant);
    }
    for (const name of SAFE_BROWSER_TOOL_NAMES) {
      expect(toolGrantClass(name)).toBe('read');
    }
    expect(toolGrantClass('browser_navigate')).toBe('navigate');
    expect(toolGrantClass('browser_navigate_back')).toBe('navigate');
    expect(toolGrantClass('browser_teleport')).toBe('act');
  });

  it('derives download capability from the table and rejects stale names', () => {
    const alwaysDownloadNames = BROWSER_TOOL_CAPABILITIES.filter(
      capability => capability.download === 'always'
    ).map(capability => capability.name);

    for (const name of alwaysDownloadNames) {
      expect(canStartDownload(name)).toBe(true);
    }
    expect([
      canStartDownload('browser_tabs', { action: 'new' }),
      canStartDownload('browser_tabs', { action: 'list' }),
    ]).toStrictEqual([true, false]);
    expect([
      canStartDownload('browser_reload'),
      canStartDownload('browser_navigate_forward'),
      canStartDownload('browser_snapshot'),
    ]).toStrictEqual([false, false, false]);
  });

  it('derives page-code and unserved classifications from the same rows', () => {
    for (const capability of BROWSER_TOOL_CAPABILITIES) {
      expect(runsPageCode(capability.name)).toBe(capability.runsPageCode);
    }
    expect(
      ['browser_evaluate', 'browser_run_code_unsafe', 'browser_webmcp_call'].map(name =>
        runsPageCode(name)
      )
    ).toStrictEqual([true, true, true]);
    expect(['browser_click', 'browser_reload'].map(name => runsPageCode(name))).toStrictEqual([
      false,
      false,
    ]);
    expect([...UNSERVED_BROWSER_TOOL_NAMES]).toStrictEqual(['browser_run_code_unsafe']);
  });

  it('derives targeted classifications from the same rows', () => {
    for (const capability of BROWSER_TOOL_CAPABILITIES) {
      expect(isTargetedBrowserTool(capability.name)).toBe(capability.targeted);
    }
    expect(
      ['browser_click', 'browser_reload'].map(name => isTargetedBrowserTool(name))
    ).toStrictEqual([true, false]);
  });

  it('classifies every contract tool for scripting support', () => {
    for (const entry of BROWSER_TOOL_CONTRACT) {
      const support = getBrowserToolScriptingSupport(entry.name);

      expect(['supported', 'tab-only', 'firefox-unsupported']).toContain(support);
      expect(isTabOnlyBrowserTool(entry.name)).toBe(support === 'tab-only');
      expect(getFirefoxUnsupportedToolError(entry.name) !== undefined).toBe(
        support === 'firefox-unsupported'
      );
    }
    expect([...FIREFOX_UNSUPPORTED_BROWSER_TOOL_BASE_NAMES].toSorted()).toStrictEqual(
      BROWSER_TOOL_CAPABILITIES.filter(capability => capability.scripting === 'firefox-unsupported')
        .map(capability => capability.name)
        .toSorted()
    );
    expect([
      isTabOnlyBrowserTool('browser_close'),
      isTabOnlyBrowserTool('browser_tabs'),
    ]).toStrictEqual([true, true]);
    expect([
      getFirefoxUnsupportedToolError('browser_close'),
      getFirefoxUnsupportedToolError('browser_tabs'),
      getFirefoxUnsupportedToolError('browser_reload'),
    ]).toStrictEqual([undefined, undefined, undefined]);
  });
});
