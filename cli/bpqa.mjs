#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, initWorkspace, loadConfig } from './lib/config.mjs';

const USAGE = `bpqa init [dir]                     create workspace + config template
bpqa doctor                         check node, playwright, bpvi, permissions, logins
bpqa tc build [--menu <cd>...]      PRD -> tc/*.json (smoke for all, deep for config.deepMenus)
bpqa run [--menu <cd|name>...] [--tier smoke|deep] [--target portal|magma|both] [--workers N]
bpqa report [runId]                 build report.html
bpqa review [runId] [--fails]       list results that need a model or a person
bpqa verdict <caseId> <target> <pass|fail|blocked> [--reason text] [--run runId]
bpqa menus [--grep text]            list menus with TC counts
bpqa data plan [runId]              data-layer checks (SQL) still to run for a run
bpqa data record <caseId> --file f  record a query result and judge screen vs data

Options: --home <dir> (workspace; BPQA_HOME wins)`;

/** --menu takes several values; other flags take one; a flag without a value is true. */
export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) {
      positional.push(argv[i]);
      continue;
    }
    const [, name, inline] = match;
    const hasNext = () => i + 1 < argv.length && !argv[i + 1].startsWith('--');
    if (name === 'menu') {
      flags.menu ??= [];
      if (inline !== undefined) flags.menu.push(...inline.split(','));
      else while (hasNext()) flags.menu.push(argv[(i += 1)]);
    } else flags[name] = inline ?? (hasNext() ? argv[(i += 1)] : true);
  }
  return { positional, flags };
}

function readText(file, label) {
  if (!file) return '';
  if (!existsSync(file)) {
    console.error(`warning: ${label} not found: ${file}`);
    return '';
  }
  return readFileSync(file, 'utf8');
}

/** Merge a reviewed override file over generated cases: same id replaces, new id appends, `remove` drops ids. */
export function applyOverride(tc, file) {
  if (!existsSync(file)) return 0;
  const over = JSON.parse(readFileSync(file, 'utf8'));
  const byId = new Map(tc.cases.map((k) => [k.id, k]));
  for (const id of over.remove ?? []) byId.delete(id);
  for (const k of over.cases ?? []) byId.set(k.id, { tier: 'deep', write: false, targets: ['portal'], ...k, reviewed: true });
  // `data` attaches a data-layer check to an existing case without replacing its steps.
  for (const [id, data] of Object.entries(over.data ?? {})) if (byId.has(id)) byId.get(id).data = data;
  tc.cases = [...byId.values()];
  if (over.portal) tc.portal = { ...tc.portal, ...over.portal };
  if (over.magma) tc.magma = { ...tc.magma, ...over.magma };
  return (over.cases ?? []).length;
}

async function tcBuild({ flags, workspace }) {
  const { listPrds, loadMenu, parseMenuCatalog, parseRouteSource } = await import('./lib/prd.mjs');
  const { buildTc } = await import('./lib/tcgen.mjs');
  const { config, paths } = workspace;
  if (!existsSync(config.prdRoot)) throw new ConfigError(`prdRoot does not exist: ${config.prdRoot}`);
  if (!existsSync(paths.tc)) throw new ConfigError(`missing ${paths.tc} (run \`bpqa init ${paths.home}\`)`);
  if (flags.menu && !flags.menu.length) throw new ConfigError('--menu needs at least one menuCd');

  const prdRoot = config.prdRoot;
  const catalog = parseMenuCatalog(readText(config.menuCatalog, 'menuCatalog'));
  const routes = parseRouteSource(readText(config.routeSource, 'routeSource'));
  const stats = { overridden: 0, menus: 0, cases: 0, deep: 0, navigation: 0, xfdl: 0, routes: {}, empty: [], conflicts: [], shared: [], seen: new Set(), files: new Set() };
  const perMenu = new Map();

  for (const prd of listPrds(prdRoot)) {
    const menu = loadMenu(prd, { prdRoot, catalog, routes });
    if (!menu.menuCd) {
      console.error(`warning: no menuCd, skipped: ${menu.source.prd}`);
      continue;
    }
    // Two PRDs can document different screens under one menuCd; keep both. Keys are assigned before
    // --menu filtering so that a partial build writes the same file names as a full build.
    const nth = (perMenu.get(menu.menuCd) ?? 0) + 1;
    perMenu.set(menu.menuCd, nth);
    const key = nth === 1 ? menu.menuCd : `${menu.menuCd}-${nth}`;
    stats.files.add(`${key}.json`);
    if (flags.menu && !flags.menu.includes(menu.menuCd)) continue;
    if (nth > 1) stats.shared.push(key);

    const tc = buildTc(menu, { deep: config.deepMenus.includes(menu.menuCd), key });
    stats.overridden += applyOverride(tc, join(paths.home, 'tc-overrides', `${key}.json`));
    writeFileSync(paths.tcFile(key), `${JSON.stringify(tc, null, 2)}\n`);
    stats.seen.add(menu.menuCd);
    stats.menus += 1;
    stats.cases += tc.cases.length;
    if (tc.tier === 'deep') stats.deep += 1;
    if (menu.xfdl) stats.xfdl += 1;
    if (menu.routeFrom) stats.routes[menu.routeFrom] = (stats.routes[menu.routeFrom] ?? 0) + 1;
    const table = routes.get(menu.menuCd);
    if (menu.routeFrom === 'tech-spec' && table && table !== menu.route) stats.conflicts.push(`${key} ${menu.route} != ${table}`);
    if (menu.navigation) stats.navigation += 1;
    else if (!menu.model.filters.length && !menu.model.columns.length) stats.empty.push(`${key} ${menu.menuName}`);
  }

  const list = (title, items, limit = 20) => {
    if (!items.length) return;
    console.log(`${title}: ${items.length}`);
    for (const item of items.slice(0, limit)) console.log(`  - ${item}`);
    if (items.length > limit) console.log(`  ... ${items.length - limit} more`);
  };
  const routed = Object.values(stats.routes).reduce((a, b) => a + b, 0);
  const screens = stats.menus - stats.navigation;
  const parsed = screens - stats.empty.length;
  console.log(`menus: ${stats.menus} (navigation only: ${stats.navigation}, deep: ${stats.deep})`);
  console.log(`cases: ${stats.cases}${stats.overridden ? ` (cases from tc-overrides: ${stats.overridden})` : ''}`);
  console.log(`menus with route: ${routed} (${Object.entries(stats.routes).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`);
  console.log(`menus with xfdl: ${stats.xfdl}`);
  console.log(`parsed filters or columns: ${parsed}/${screens} non-navigation menus (${screens ? ((parsed / screens) * 100).toFixed(1) : '0.0'}%)`);
  console.log(`menus with zero parsed filters/columns: ${stats.empty.length}`);
  for (const item of stats.empty.slice(0, 20)) console.log(`  - ${item}`);
  list('route differs between TECH-SPEC and routeSource (TECH-SPEC used)', stats.conflicts);
  list('menuCd shared by several PRDs (written with a suffix)', stats.shared);
  if (flags.menu) list('requested but not found', flags.menu.filter((m) => !stats.seen.has(m)));
  else list('stale TC files without a PRD (not deleted)', readdirSync(paths.tc).filter((f) => f.endsWith('.json') && !stats.files.has(f)));
  return flags.menu?.some((m) => !stats.seen.has(m)) ? 1 : 0;
}

function menus({ flags, workspace }) {
  const { tc } = workspace.paths;
  const files = existsSync(tc) ? readdirSync(tc).filter((f) => f.endsWith('.json')).sort() : [];
  if (!files.length) {
    console.error('no TC files yet: run `bpqa tc build`');
    return 1;
  }
  const needle = typeof flags.grep === 'string' ? flags.grep.normalize('NFC').toLowerCase() : '';
  let shown = 0;
  for (const file of files) {
    const item = JSON.parse(readFileSync(join(tc, file), 'utf8'));
    const key = item.key ?? item.menuCd;
    if (!`${key} ${item.menuName} ${item.path.join(' > ')}`.toLowerCase().includes(needle)) continue;
    const smoke = item.cases.filter((c) => c.tier === 'smoke').length;
    console.log(`${key}\t${item.menuName}\tsmoke ${smoke}\tdeep ${item.cases.length - smoke}\t${item.path.join(' > ')}`);
    shown += 1;
  }
  console.log(`${shown} menus`);
  return 0;
}

/** Commands owned by other modules, loaded only when used: command -> [module, export]. */
const EXTERNAL = {
  run: ['run', 'runCommand'],
  report: ['run', 'reportCommand'],
  review: ['run', 'reviewCommand'],
  verdict: ['run', 'verdictCommand'],
  doctor: ['doctor', 'doctorCommand'],
  data: ['data', 'dataCommand'],
};

async function external(command, context) {
  const [file, name] = EXTERNAL[command];
  const url = new URL(`./lib/${file}.mjs`, import.meta.url);
  if (!existsSync(url)) {
    console.error(`bpqa ${command}: not installed yet (cli/lib/${file}.mjs is missing)`);
    return 2;
  }
  const handler = (await import(url))[name];
  if (typeof handler !== 'function') {
    console.error(`bpqa ${command}: not installed yet (cli/lib/${file}.mjs does not export ${name})`);
    return 2;
  }
  const code = await handler(context);
  return Number.isInteger(code) ? code : 0;
}

export async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...args] = positional;
  if (!command || command === 'help' || flags.help) {
    console.log(USAGE);
    return command || flags.help ? 0 : 2;
  }
  if (command === 'init') {
    const result = initWorkspace(args[0] ?? (process.env.BPQA_HOME || flags.home || 'bp-qa'));
    console.log(`workspace: ${result.home}`);
    console.log(result.created ? `created ${result.config}: fill in the placeholders` : `kept existing ${result.config}`);
    return 0;
  }
  const open = () => loadConfig({ home: typeof flags.home === 'string' ? flags.home : undefined });
  if (command === 'tc' && args[0] === 'build') return tcBuild({ flags, workspace: open() });
  if (command === 'menus') return menus({ flags, workspace: open() });
  if (Object.hasOwn(EXTERNAL, command)) {
    const context = { flags, positional: args, workspace: null };
    try {
      context.workspace = open();
    } catch (error) {
      // doctor reports a missing or broken workspace by itself.
      if (command !== 'doctor' || !(error instanceof ConfigError)) throw error;
      context.workspaceError = error;
    }
    return external(command, context);
  }
  console.error(`unknown command: ${positional.join(' ')}\n\n${USAGE}`);
  return 2;
}

// realpath: an installed bin is a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof ConfigError ? `bpqa: ${error.message}` : error);
    process.exitCode = 2;
  }
}
