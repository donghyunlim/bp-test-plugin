// Workspace lookup and config loading. Nothing internal is ever defaulted here.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULT_ENTRY_PATH = '/dashboard?menuCd={menuCd}';

export const CONFIG_TEMPLATE = {
  portal: {
    baseUrl: 'https://portal.example.com',
    entryPath: DEFAULT_ENTRY_PATH,
    profileDir: '.profile/portal',
  },
  magma: { windowTitle: 'VI-CHANGE-ME', env: 'DEV', enabled: true },
  prdRoot: '/path/to/docs/prd',
  menuCatalog: '/path/to/legacy-menu-catalog.tsv',
  routeSource: '',
  deepMenus: [],
  write: { mode: 'read', allowMenus: [], prefix: 'BPQA', denyKinds: ['send', 'approve', 'payment'] },
};

/** Order: BPQA_HOME, then --home, then the nearest bp-qa/ found walking up from cwd. */
export function resolveHome({ home, cwd = process.cwd(), env = process.env } = {}) {
  if (env.BPQA_HOME) return resolve(cwd, env.BPQA_HOME);
  if (home) return resolve(cwd, home);
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const candidate = join(dir, 'bp-qa');
    if (existsSync(join(candidate, 'config.json'))) return candidate;
    if (dirname(dir) === dir) break;
  }
  throw new ConfigError('workspace not found: set BPQA_HOME, pass --home <dir>, or run `bpqa init`');
}

export function workspacePaths(home, config = {}) {
  const at = (p) => (isAbsolute(p) ? p : join(home, p));
  return {
    home,
    config: join(home, 'config.json'),
    tc: join(home, 'tc'),
    recipes: join(home, 'recipes', 'magma'),
    runs: join(home, 'runs'),
    sources: join(home, 'sources'),
    profile: at(config.portal?.profileDir || '.profile/portal'),
    tcFile: (key) => join(home, 'tc', `${key}.json`),
    recipeFile: (menuCd) => join(home, 'recipes', 'magma', `${menuCd}.json`),
    runDir: (runId) => join(home, 'runs', runId),
  };
}

export function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return ['config.json must be an object'];
  const errors = [];
  const str = (v) => typeof v === 'string' && v.trim() !== '';
  if (!str(config.portal?.baseUrl) || !/^https?:\/\//.test(config.portal.baseUrl)) {
    errors.push('portal.baseUrl must be an http(s) URL');
  }
  if (!str(config.prdRoot)) errors.push('prdRoot must be a path');
  for (const key of ['menuCatalog', 'routeSource']) {
    if (config[key] !== undefined && typeof config[key] !== 'string') errors.push(`${key} must be a path`);
  }
  if (!['DEV', 'STG', 'PRD'].includes(config.magma.env)) errors.push('magma.env must be DEV, STG or PRD');
  if (config.magma.enabled && !str(config.magma.windowTitle)) {
    errors.push('magma.windowTitle is required when magma.enabled');
  }
  if (!Array.isArray(config.deepMenus)) errors.push('deepMenus must be an array');
  if (!['read', 'write'].includes(config.write.mode)) errors.push('write.mode must be "read" or "write"');
  for (const key of ['allowMenus', 'denyKinds']) {
    if (!Array.isArray(config.write[key])) errors.push(`write.${key} must be an array`);
  }
  return errors;
}

/** Loads config.json. Optional keys get defaults; paths become absolute (relative to the workspace). */
export function loadConfig(options = {}) {
  const home = resolveHome(options);
  const file = join(home, 'config.json');
  if (!existsSync(file)) throw new ConfigError(`config.json not found in ${home} (run \`bpqa init\`)`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new ConfigError(`config.json is not valid JSON: ${error.message}`);
  }
  const config = {
    ...raw,
    portal: { entryPath: DEFAULT_ENTRY_PATH, profileDir: '.profile/portal', ...raw?.portal },
    magma: { env: 'DEV', enabled: true, ...raw?.magma },
    deepMenus: raw?.deepMenus ?? [],
    write: { mode: 'read', allowMenus: [], prefix: 'BPQA', denyKinds: ['send', 'approve', 'payment'], ...raw?.write },
  };
  const errors = validateConfig(config);
  if (errors.length) throw new ConfigError(`invalid ${file}:\n  - ${errors.join('\n  - ')}`);
  for (const key of ['prdRoot', 'menuCatalog', 'routeSource']) {
    if (config[key]) config[key] = resolve(home, config[key]);
  }
  if (Array.isArray(config.deepMenus)) config.deepMenus = config.deepMenus.map(String);
  config.write.allowMenus = config.write.allowMenus.map(String);
  return { home, config, paths: workspacePaths(home, config) };
}

/** Creates the workspace directories and a placeholder config. An existing config is kept. */
export function initWorkspace(dir) {
  const home = resolve(dir);
  const paths = workspacePaths(home);
  for (const path of [paths.tc, paths.recipes, paths.runs, paths.sources]) mkdirSync(path, { recursive: true });
  const created = !existsSync(paths.config);
  if (created) writeFileSync(paths.config, `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`);
  return { home, created, config: paths.config };
}
