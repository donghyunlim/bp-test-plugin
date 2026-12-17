#!/usr/bin/env node
// One-time human login for the portal runner.
//
//   node cli/portal-login.mjs [--home <BPQA_HOME>] [--base-url <url>] [--timeout-min 10]
//
// Opens a headed browser on the portal. A person finishes SSO in that window (this script
// never types or reads a password). When the browser reaches the dashboard, the storage
// state is saved to $BPQA_HOME/<portal.profileDir>/state.json (default .profile/portal) and
// every later run reuses it headless.

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { launchBrowser, portalStatePath } from './lib/portal.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function findHome() {
  if (process.env.BPQA_HOME) return resolve(process.env.BPQA_HOME);
  if (arg('home')) return resolve(arg('home'));
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, 'bp-qa');
    if (existsSync(join(candidate, 'config.json'))) return candidate;
    if (dirname(dir) === dir) break;
  }
  return null;
}

async function main() {
  const home = findHome();
  if (!home) throw new Error('workspace not found: set BPQA_HOME or pass --home <dir>');
  const configFile = join(home, 'config.json');
  const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {};
  const baseUrl = String(arg('base-url') || config.portal?.baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(baseUrl)) throw new Error('portal.baseUrl missing: set it in config.json or pass --base-url');
  const origin = new URL(baseUrl).origin;
  const statePath = portalStatePath(config, home);
  const timeoutMs = Number(arg('timeout-min') || 10) * 60_000;

  const browser = await launchBrowser({ portal: { ...config.portal, headless: false } }, { headless: false });
  const context = await browser.newContext({
    viewport: null,
    ...(existsSync(statePath) ? { storageState: statePath } : {}),
  });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' });
  process.stdout.write(`Finish the login in the opened browser window (waiting up to ${timeoutMs / 60_000} min)...\n`);

  const loggedIn = (url) => {
    try {
      const u = new URL(url);
      return u.origin === origin && !/^\/login/.test(u.pathname) && !/^\/(oauth2|sso)/.test(u.pathname);
    } catch {
      return false;
    }
  };
  if (!loggedIn(page.url())) {
    await page.waitForURL((url) => loggedIn(url.href), { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
  }
  await page.waitForLoadState('load').catch(() => {});

  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  await context.storageState({ path: statePath });
  chmodSync(statePath, 0o600);
  process.stdout.write(`saved login state: ${statePath}\n`);
  await browser.close();
}

main().catch((error) => {
  process.stderr.write(`portal-login: ${error.message}\n`);
  process.exit(1);
});
