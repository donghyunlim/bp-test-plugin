// bpqa doctor: one line per check, with the action that fixes a failure.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export async function doctorCommand({ workspace, workspaceError }) {
  const rows = [];
  const add = (name, ok, detail, fix = '') => rows.push({ name, ok, detail, fix });

  add('node', Number(process.versions.node.split('.')[0]) >= 20, process.versions.node, 'install Node 20 or newer');

  let playwright = false;
  try { await import('playwright'); playwright = true; } catch { /* reported below */ }
  add('playwright', playwright, playwright ? 'installed' : 'missing', `cd ${root} && npm install && npx playwright install chromium`);

  if (workspaceError || !workspace) {
    add('workspace', false, workspaceError?.message ?? 'not found', 'bpqa init <dir>, then set BPQA_HOME');
    return print(rows);
  }
  const { config, paths } = workspace;
  add('workspace', true, paths.home);
  add('prdRoot', existsSync(config.prdRoot ?? ''), config.prdRoot ?? '(unset)', 'set prdRoot in config.json to a local clone of the PRD folder');
  const tcs = existsSync(paths.tc) ? readdirSync(paths.tc).filter((f) => f.endsWith('.json')).length : 0;
  add('test cases', tcs > 0, `${tcs} menus`, 'bpqa tc build');

  if (playwright) {
    try {
      const { portalLoginStatus } = await import('./portal.mjs');
      const s = await portalLoginStatus(config, paths.home);
      add('portal login', Boolean(s.ok ?? s.loggedIn), s.detail ?? s.reason ?? JSON.stringify(s), `LOGIN_NEEDED: node ${join(root, 'cli', 'portal-login.mjs')}`);
    } catch (error) {
      add('portal login', false, error.message, `node ${join(root, 'cli', 'portal-login.mjs')}`);
    }
  }

  if (config.magma?.enabled !== false) {
    const bpvi = join(root, 'bin', 'bpvi');
    if (process.platform !== 'darwin') add('magma capture', false, 'bpvi supports macOS only', 'set magma.enabled to false on this computer');
    else if (!existsSync(bpvi)) add('magma capture', false, 'bin/bpvi missing', `sh ${join(root, 'native', 'build.sh')}`);
    else {
      try {
        const d = JSON.parse(execFileSync(bpvi, ['doctor'], { encoding: 'utf8' }));
        add('screen recording', d.screenRecording, String(d.screenRecording), 'System Settings > Privacy & Security > Screen Recording: allow the terminal app');
        add('input', d.postEvents || d.inputBackend === 'hs', `backend ${d.inputBackend}`, 'allow the terminal app under Accessibility, or run Hammerspoon with its hs command line installed');
        const w = JSON.parse(execFileSync(bpvi, ['windows', '--title', config.magma.windowTitle ?? ''], { encoding: 'utf8' }));
        add('magma window', w.windows.length > 0, w.windows[0] ? `${w.windows[0].owner} ${w.windows[0].w}x${w.windows[0].h}` : `no window titled "${config.magma.windowTitle}"`, 'open the remote desktop session and log in to the legacy app');
      } catch (error) {
        add('magma capture', false, error.message, 'rebuild bpvi');
      }
    }
  }
  return print(rows);
}

function print(rows) {
  for (const r of rows) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name.padEnd(18)} ${r.detail}${r.ok || !r.fix ? '' : `\n     fix: ${r.fix}`}`);
  return rows.every((r) => r.ok) ? 0 : 1;
}
