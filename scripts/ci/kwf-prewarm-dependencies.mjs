#!/usr/bin/env node
// Build one prelinked dependency graph from a verified checkout using the same
// frozen install plan as kwf-task.mjs, then extract only node_modules trees and
// write the strict manifest that attests the graph identity.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { workspaceDirs } from '../affected-workspaces.mjs';
import { installArgsForPlan, prelinkedGraphInstallPlan } from './kwf-task.mjs';
import {
  PRELINKED_DEPS_MANIFEST_VERSION,
  computePnpmSeedKey,
  computePrelinkedGraphKey,
  validatePrelinkedDepsManifest,
  validatePrelinkedWorkspaceDirs,
} from './pnpm-seed-key.mjs';

const USAGE =
  'usage: kwf-prewarm-dependencies.mjs --graph full-static|wiring --out-dir DIR ' +
  '[--root DIR] [--runner-image-digest DIGEST] [--seed-manifest FILE] ' +
  '[--seed-store DIR] [--tracked-patches-file FILE]';
const HOOK_CONFIG_RE = /(?:^|\n)\s*(?:global[-_]?pnpmfile|pnpmfile|pnpm-file|hooks)\s*[:=]/i;
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

function fail(message) {
  throw new Error(message);
}

function bounded(message) {
  return String(message ?? 'unknown')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function parseArgs(argv) {
  const options = {
    graph: null,
    outDir: null,
    root: process.cwd(),
    runnerImageDigest: process.env.KWF_RUNNER_IMAGE_DIGEST ?? null,
    seedManifest: process.env.KWF_SEED_MANIFEST_PATH,
    seedStore: process.env.KWF_SEED_STORE_DIR,
    trackedPatchesFile: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (typeof token !== 'string' || !token.startsWith('--')) {
      fail(`unexpected argument: ${String(token)}`);
    }
    const equals = token.indexOf('=');
    const flag = equals >= 0 ? token.slice(0, equals) : token;
    let value;
    if (equals >= 0) {
      value = token.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) fail(`missing value for ${flag}`);
      index += 1;
    }
    if (!value) fail(`missing value for ${flag}`);
    if (flag === '--graph') options.graph = value;
    else if (flag === '--out-dir') options.outDir = value;
    else if (flag === '--root') options.root = value;
    else if (flag === '--runner-image-digest') options.runnerImageDigest = value;
    else if (flag === '--seed-manifest') options.seedManifest = value;
    else if (flag === '--seed-store' || flag === '--store-dir') options.seedStore = value;
    else if (flag === '--tracked-patches-file') options.trackedPatchesFile = value;
    else fail(`unknown option: ${flag}`);
  }
  if (options.graph === null) fail('missing --graph');
  if (options.outDir === null) fail('missing --out-dir');
  if (!options.runnerImageDigest) fail('missing runner image digest');
  return options;
}

function trackedPatchesFromFile(path) {
  if (path === null) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail('--tracked-patches-file must contain a JSON array');
  }
  if (!Array.isArray(parsed)) fail('--tracked-patches-file must contain a JSON array');
  return parsed;
}

function scanManifestForLocalDependencies(label, manifest) {
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    fail(`invalid package.json: ${label}`);
  }
  const maps = [];
  for (const field of DEPENDENCY_FIELDS) {
    if (manifest[field] && typeof manifest[field] === 'object') maps.push(manifest[field]);
  }
  if (manifest.overrides && typeof manifest.overrides === 'object') maps.push(manifest.overrides);
  if (manifest.resolutions && typeof manifest.resolutions === 'object') {
    maps.push(manifest.resolutions);
  }
  if (manifest.pnpm && typeof manifest.pnpm === 'object') {
    for (const key of Object.keys(manifest.pnpm)) {
      const lower = key.toLowerCase();
      if (lower.includes('pnpmfile') || lower === 'hooks') {
        fail(`unsupported pnpm hook configuration in ${label}`);
      }
    }
    if (manifest.pnpm.overrides && typeof manifest.pnpm.overrides === 'object') {
      maps.push(manifest.pnpm.overrides);
    }
  }
  for (const key of Object.keys(manifest)) {
    if (key.toLowerCase().includes('pnpmfile')) {
      fail(`unsupported pnpm hook configuration in ${label}`);
    }
  }
  for (const map of maps) {
    for (const [name, spec] of Object.entries(map)) {
      if (typeof spec === 'string' && isLocalDependencySpec(spec)) {
        fail(`unkeyed local dependency ${label}:${name}=${spec}`);
      }
    }
  }
}

function stripYamlComment(rawLine) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let index = 0; index < rawLine.length; index += 1) {
    const character = rawLine[index];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (character === "'") {
        if (rawLine[index + 1] === "'") index += 1;
        else inSingle = false;
      }
      continue;
    }
    if (character === '"') inDouble = true;
    else if (character === "'") inSingle = true;
    else if (character === '#' && (index === 0 || /\s/.test(rawLine[index - 1]))) {
      return rawLine.slice(0, index);
    }
  }
  return rawLine;
}

function parseYamlScalar(raw) {
  const value = raw.trim();
  if (value === '') return '';
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) {
      throw new Error('unterminated single-quoted YAML scalar');
    }
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) {
      throw new Error('unterminated double-quoted YAML scalar');
    }
    try {
      return JSON.parse(value);
    } catch {
      throw new Error('invalid escape in double-quoted YAML scalar');
    }
  }
  if (value.startsWith('&') || value.startsWith('*') || value.startsWith('!')) {
    throw new Error('YAML anchors, aliases, and tags are not supported');
  }
  return value;
}

function splitYamlMappingEntry(content) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (character === "'") {
        if (content[index + 1] === "'") index += 1;
        else inSingle = false;
      }
      continue;
    }
    if (character === '"') inDouble = true;
    else if (character === "'") inSingle = true;
    else if (character === ':' && (index + 1 === content.length || /\s/.test(content[index + 1]))) {
      const rawKey = content.slice(0, index).trim();
      if (!rawKey) throw new Error('empty YAML mapping key');
      return { key: parseYamlScalar(rawKey), rest: content.slice(index + 1).trim() };
    }
  }
  return null;
}

function parseYamlFlow(text) {
  let position = 0;
  const skipSpace = () => {
    while (position < text.length && /\s/.test(text[position])) position += 1;
  };
  const readQuoted = quote => {
    const start = position;
    position += 1;
    while (position < text.length) {
      const character = text[position];
      if (quote === "'" && character === "'") {
        if (text[position + 1] === "'") {
          position += 2;
          continue;
        }
        position += 1;
        return parseYamlScalar(text.slice(start, position));
      }
      if (quote === '"') {
        if (character === '\\') {
          position += 2;
          continue;
        }
        if (character === '"') {
          position += 1;
          return parseYamlScalar(text.slice(start, position));
        }
      }
      position += 1;
    }
    throw new Error('unterminated quoted YAML scalar');
  };
  const readPlain = stopCharacters => {
    const start = position;
    while (position < text.length && !stopCharacters.includes(text[position])) position += 1;
    return parseYamlScalar(text.slice(start, position));
  };
  const parseArray = () => {
    position += 1;
    const items = [];
    skipSpace();
    if (text[position] === ']') {
      position += 1;
      return items;
    }
    while (position < text.length) {
      items.push(parseValue());
      skipSpace();
      if (text[position] === ',') {
        position += 1;
        skipSpace();
        if (text[position] === ']') {
          position += 1;
          return items;
        }
        continue;
      }
      if (text[position] === ']') {
        position += 1;
        return items;
      }
      throw new Error('invalid YAML flow sequence');
    }
    throw new Error('unterminated YAML flow sequence');
  };
  const parseMap = () => {
    position += 1;
    const map = {};
    skipSpace();
    if (text[position] === '}') {
      position += 1;
      return map;
    }
    while (position < text.length) {
      skipSpace();
      let key;
      if (text[position] === "'" || text[position] === '"') {
        key = readQuoted(text[position]);
      } else {
        key = readPlain([':', ',', '}']);
      }
      skipSpace();
      if (text[position] !== ':') throw new Error('invalid YAML flow mapping key');
      position += 1;
      map[key] = parseValue();
      skipSpace();
      if (text[position] === ',') {
        position += 1;
        skipSpace();
        if (text[position] === '}') {
          position += 1;
          return map;
        }
        continue;
      }
      if (text[position] === '}') {
        position += 1;
        return map;
      }
      throw new Error('invalid YAML flow mapping');
    }
    throw new Error('unterminated YAML flow mapping');
  };
  const parseValue = () => {
    skipSpace();
    if (position >= text.length) return null;
    const character = text[position];
    if (character === '{') return parseMap();
    if (character === '[') return parseArray();
    if (character === "'" || character === '"') return readQuoted(character);
    return readPlain([',', '}', ']']);
  };
  const value = parseValue();
  skipSpace();
  if (position !== text.length) throw new Error('invalid trailing YAML flow content');
  return value;
}

function parseYamlValue(text) {
  const value = text.trim();
  if (value.startsWith('{') || value.startsWith('[')) return parseYamlFlow(value);
  return parseYamlScalar(value);
}

function parseYamlDocument(text) {
  const tokens = [];
  const lines = text.split(/\r?\n/);
  for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
    const raw = stripYamlComment(lines[lineNumber]);
    const indentMatch = /^([ \t]*)/.exec(raw);
    const indentPrefix = indentMatch ? indentMatch[1] : '';
    if (indentPrefix.includes('\t')) {
      throw new Error('tabs are not valid YAML indentation');
    }
    if (!raw.trim()) continue;
    const trimmed = raw.trim();
    if (trimmed === '---' || trimmed === '...') continue;
    const indent = indentPrefix.length;
    tokens.push({
      indent,
      content: raw.slice(indent).trimEnd(),
      lineNumber: lineNumber + 1,
    });
  }
  let position = 0;
  const parseBlockScalar = () => {
    throw new Error('YAML block scalars are not supported');
  };
  const parseNested = parentIndent => {
    if (position >= tokens.length) return null;
    if (tokens[position].indent <= parentIndent) return null;
    return parseBlock(tokens[position].indent);
  };
  const parseMapping = indent => {
    const map = {};
    while (position < tokens.length) {
      const token = tokens[position];
      if (token.indent < indent) break;
      if (token.indent > indent) {
        throw new Error(`unexpected YAML indentation on line ${token.lineNumber}`);
      }
      if (/^-(?:\s|$)/.test(token.content)) break;
      const entry = splitYamlMappingEntry(token.content);
      if (entry === null) throw new Error(`unsupported YAML line ${token.lineNumber}`);
      position += 1;
      let value;
      if (entry.rest === '') value = parseNested(indent);
      else if (entry.rest.startsWith('|') || entry.rest.startsWith('>')) {
        value = parseBlockScalar(indent);
      } else value = parseYamlValue(entry.rest);
      map[entry.key] = value;
    }
    return map;
  };
  const parseSequence = indent => {
    const items = [];
    while (position < tokens.length) {
      const token = tokens[position];
      if (token.indent < indent) break;
      if (token.indent > indent) {
        throw new Error(`unexpected YAML indentation on line ${token.lineNumber}`);
      }
      if (!/^-(?:\s|$)/.test(token.content)) break;
      const rest = token.content.slice(1).trim();
      position += 1;
      if (rest === '') {
        items.push(parseNested(indent));
      } else if (rest.startsWith('{') || rest.startsWith('[')) {
        items.push(parseYamlFlow(rest));
      } else if (rest.startsWith('|') || rest.startsWith('>')) {
        items.push(parseBlockScalar(indent));
      } else {
        const entry = splitYamlMappingEntry(rest);
        if (entry !== null) {
          const map = {};
          map[entry.key] =
            entry.rest === ''
              ? parseNested(indent)
              : entry.rest.startsWith('|') || entry.rest.startsWith('>')
                ? parseBlockScalar(indent)
                : parseYamlValue(entry.rest);
          if (position < tokens.length && tokens[position].indent > indent) {
            const continuation = parseBlock(tokens[position].indent);
            if (continuation && typeof continuation === 'object' && !Array.isArray(continuation)) {
              Object.assign(map, continuation);
            }
          }
          items.push(map);
        } else {
          items.push(parseYamlScalar(rest));
        }
      }
    }
    return items;
  };
  const parseBlock = indent => {
    if (position >= tokens.length) return null;
    const first = tokens[position];
    if (first.indent !== indent) {
      throw new Error(`unexpected YAML indentation on line ${first.lineNumber}`);
    }
    if (/^-(?:\s|$)/.test(first.content)) return parseSequence(indent);
    return parseMapping(indent);
  };
  if (tokens.length === 0) return {};
  const value = parseBlock(tokens[0].indent);
  if (position !== tokens.length) {
    throw new Error(`unexpected YAML content on line ${tokens[position].lineNumber}`);
  }
  return value;
}

function isLocalDependencySpec(value) {
  const lower = value.trim().toLowerCase();
  return (
    /^(?:file|link|portal):/.test(lower) ||
    lower === '.' ||
    lower === '..' ||
    lower === '~' ||
    lower.startsWith('./') ||
    lower.startsWith('../') ||
    lower.startsWith('/') ||
    lower.startsWith('~/') ||
    /^[a-z]:[\\/]/.test(lower)
  );
}

export function assertSafePnpmWorkspaceYaml(text) {
  const config = parseYamlDocument(text);
  assertWorkspaceConfigSafe(config);
  return config;
}

function assertWorkspaceConfigSafe(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.toLowerCase().includes('pnpmfile')) {
      fail(`unsupported pnpm hook configuration in pnpm-workspace.yaml: ${trimmed}`);
    }
    if (isLocalDependencySpec(trimmed)) {
      fail(`unkeyed local dependency in pnpm-workspace.yaml: ${trimmed}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertWorkspaceConfigSafe(item);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key.toLowerCase().includes('pnpmfile')) {
        fail(`unsupported pnpm hook configuration in pnpm-workspace.yaml: ${key}`);
      }
      if (isLocalDependencySpec(key)) {
        fail(`unkeyed local dependency in pnpm-workspace.yaml: ${key}`);
      }
      assertWorkspaceConfigSafe(child);
    }
  }
}

function validatedWorkspaceDirectories(root) {
  const directories = validatePrelinkedWorkspaceDirs(workspaceDirs(root));
  const realRoot = realpathSync(root);
  for (const dir of directories) {
    let current = root;
    for (const segment of dir.split('/')) {
      current = join(current, segment);
      const stats = lstatSync(current, { throwIfNoEntry: false });
      if (stats === undefined) fail(`workspace directory is missing: ${dir}`);
      if (stats.isSymbolicLink()) {
        fail(`workspace directory must not contain symlinks: ${dir}`);
      }
      if (!stats.isDirectory()) fail(`workspace path is not a directory: ${dir}`);
    }
    const realDirectoryPath = realpathSync(join(root, dir));
    if (!isWithin(realRoot, realDirectoryPath) || realDirectoryPath === realRoot) {
      fail(`workspace directory escapes source root: ${dir}`);
    }
  }
  return directories;
}

function assertCleanDependencyRoots(root, directories) {
  const moduleDirs = [
    join(root, 'node_modules'),
    ...directories.map(dir => join(root, dir, 'node_modules')),
  ];
  for (const directory of moduleDirs) {
    if (lstatSync(directory, { throwIfNoEntry: false }) !== undefined) {
      fail(
        `refusing to build prelinked graph over existing node_modules: ${pathLabel(root, directory)}`
      );
    }
  }
}

function assertPrelinkedInputs(root, directories) {
  for (const file of ['.pnpmfile.cjs', '.pnpmfile.mjs']) {
    if (lstatSync(join(root, file), { throwIfNoEntry: false }) !== undefined) {
      fail(`unsupported pnpm hook file ${file}`);
    }
  }
  const npmrcPath = join(root, '.npmrc');
  const npmrcStats = lstatSync(npmrcPath, { throwIfNoEntry: false });
  if (npmrcStats !== undefined) {
    if (npmrcStats.isSymbolicLink() || !npmrcStats.isFile()) fail('invalid .npmrc');
    if (HOOK_CONFIG_RE.test(readFileSync(npmrcPath, 'utf8'))) {
      fail('unsupported pnpm hook configuration in .npmrc');
    }
  }
  const workspacePath = join(root, 'pnpm-workspace.yaml');
  const workspaceStats = lstatSync(workspacePath, { throwIfNoEntry: false });
  if (workspaceStats === undefined || workspaceStats.isSymbolicLink() || !workspaceStats.isFile()) {
    fail('invalid pnpm-workspace.yaml');
  }
  try {
    assertSafePnpmWorkspaceYaml(readFileSync(workspacePath, 'utf8'));
  } catch (error) {
    fail(`invalid pnpm-workspace.yaml: ${error instanceof Error ? error.message : String(error)}`);
  }
  const manifests = [
    { label: 'package.json', path: join(root, 'package.json') },
    ...directories.map(dir => ({
      label: `${dir}/package.json`,
      path: join(root, dir, 'package.json'),
    })),
  ];
  for (const { label, path } of manifests) {
    const stats = lstatSync(path, { throwIfNoEntry: false });
    if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) {
      fail(`invalid ${label}`);
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      fail(`invalid ${label}`);
    }
    scanManifestForLocalDependencies(label, manifest);
  }
}

function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function pathLabel(root, path) {
  return relative(root, path) || '.';
}

function assertSafeSymlink(linkPath, target, root) {
  if (
    typeof target !== 'string' ||
    target === '' ||
    isAbsolute(target) ||
    /[\0\r\n]/.test(target)
  ) {
    fail(`unsafe symlink in dependencies: ${pathLabel(root, linkPath)}`);
  }
  const resolved = resolve(dirname(linkPath), target);
  if (!isWithin(root, resolved)) {
    fail(`symlink escapes workspace: ${pathLabel(root, linkPath)}`);
  }
  let realTarget;
  try {
    realTarget = realpathSync(linkPath);
  } catch {
    fail(`symlink target is unavailable: ${pathLabel(root, linkPath)}`);
  }
  if (!isWithin(realpathSync(root), realTarget)) {
    fail(`symlink escapes workspace after resolution: ${pathLabel(root, linkPath)}`);
  }
}

function copyNodeModulesTree(sourceDir, destinationDir, root) {
  const sourceStats = lstatSync(sourceDir);
  if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    fail(`node_modules is not a real directory: ${pathLabel(root, sourceDir)}`);
  }
  mkdirSync(destinationDir, { recursive: true, mode: 0o755 });
  for (const name of readdirSync(sourceDir)) {
    const from = join(sourceDir, name);
    const to = join(destinationDir, name);
    const stats = lstatSync(from);
    if (stats.isSymbolicLink()) {
      const target = readlinkSync(from);
      assertSafeSymlink(from, target, root);
      symlinkSync(target, to);
    } else if (stats.isDirectory()) {
      copyNodeModulesTree(from, to, root);
    } else if (stats.isFile()) {
      copyFileSync(from, to);
      chmodSync(to, stats.mode & 0o777);
    } else {
      fail(`unsupported node_modules entry: ${pathLabel(root, from)}`);
    }
  }
}

function prepareOutDir(root, outDir) {
  if (isWithin(root, outDir)) fail('--out-dir must be outside the source root');
  const existing = lstatSync(outDir, { throwIfNoEntry: false });
  if (existing === undefined) {
    mkdirSync(outDir, { recursive: true, mode: 0o755 });
    return;
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    fail('--out-dir must be a new or empty directory');
  }
  if (readdirSync(outDir).length > 0) fail('--out-dir must be empty');
}

function extractDependencies(root, outDir, directories) {
  const rootModules = join(root, 'node_modules');
  const rootModulesStats = lstatSync(rootModules, { throwIfNoEntry: false });
  if (
    rootModulesStats === undefined ||
    rootModulesStats.isSymbolicLink() ||
    !rootModulesStats.isDirectory()
  ) {
    fail('root node_modules is missing');
  }
  const modulesYamlStats = lstatSync(join(rootModules, '.modules.yaml'), { throwIfNoEntry: false });
  if (
    modulesYamlStats === undefined ||
    modulesYamlStats.isSymbolicLink() ||
    !modulesYamlStats.isFile()
  ) {
    fail('root node_modules/.modules.yaml is missing');
  }
  copyNodeModulesTree(rootModules, join(outDir, 'node_modules'), root);
  const linkedWorkspaceDirs = [];
  for (const dir of directories) {
    const source = join(root, dir, 'node_modules');
    const stats = lstatSync(source, { throwIfNoEntry: false });
    if (stats === undefined) continue;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      fail(`workspace node_modules is not a real directory: ${dir}`);
    }
    copyNodeModulesTree(source, join(outDir, dir, 'node_modules'), root);
    linkedWorkspaceDirs.push(dir);
  }
  return linkedWorkspaceDirs;
}

function runPrewarm(options) {
  const root = resolve(options.root);
  const outDir = resolve(options.outDir);
  const rootStats = lstatSync(root, { throwIfNoEntry: false });
  if (rootStats === undefined || rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    fail('source root is not a directory');
  }
  const plan = prelinkedGraphInstallPlan(options.graph);
  const directories = validatedWorkspaceDirectories(root);
  assertCleanDependencyRoots(root, directories);
  assertPrelinkedInputs(root, directories);
  const trackedPatches = trackedPatchesFromFile(options.trackedPatchesFile);
  const seedKey = computePnpmSeedKey({ root, trackedPatches });
  const graphKey = computePrelinkedGraphKey({
    root,
    trackedPatches,
    seedKey,
    filters: plan.filters,
    ignoreScripts: plan.ignoreScripts,
    runnerImageDigest: options.runnerImageDigest,
    platform: process.platform,
    arch: process.arch,
  });
  const seedOptions = {};
  if (options.seedManifest !== undefined) {
    seedOptions.seedManifestPath = resolve(options.seedManifest);
  }
  if (options.seedStore !== undefined) seedOptions.seedStoreDir = resolve(options.seedStore);
  const install = installArgsForPlan(plan, seedOptions);
  if (!install.offline) fail('prewarm requires a validated pnpm seed store and manifest');
  prepareOutDir(root, outDir);
  const result = spawnSync('pnpm', install.args, {
    cwd: root,
    env: process.env,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  if (result.error) fail(`cannot launch pnpm: ${result.error.message}`);
  if (result.status !== 0) fail(`pnpm install exited with status ${String(result.status)}`);
  const linkedWorkspaceDirs = extractDependencies(root, outDir, directories);
  const manifest = validatePrelinkedDepsManifest({
    version: PRELINKED_DEPS_MANIFEST_VERSION,
    graphKey,
    seedKey,
    filters: plan.filters,
    ignoreScripts: plan.ignoreScripts,
    platform: process.platform,
    arch: process.arch,
    runnerImageDigest: options.runnerImageDigest,
    workspaceDirs: directories,
    linkedWorkspaceDirs,
  });
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    runPrewarm(options);
  } catch (error) {
    process.stderr.write(`kwf-prewarm-dependencies: ${bounded(error?.message)}\n${USAGE}\n`);
    process.exitCode = 1;
  }
}
