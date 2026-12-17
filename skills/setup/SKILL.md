---
name: setup
description: Use when the user asks to install, set up or repair the bp-test-plugin QA environment on their computer ("bp QA 세팅해줘", "QA 환경 점검", "bpqa doctor가 실패해요"): dependencies, the native capture tool, the workspace, config, logins and permissions. Not needed once `bpqa doctor` passes.
---

# Setup

`<plugin>` is the plugin root. Everything internal (hosts, PRD paths, accounts, test cases, reports) lives in the workspace, never in the plugin folder.

1. `cd <plugin> && npm install` (installs Playwright) and `npx playwright install chromium`.
2. macOS only, for the legacy remote-desktop target: `sh <plugin>/native/build.sh` builds `bin/bpvi`. Capture needs Screen Recording permission for the terminal app that runs the commands; input needs Accessibility (or a running Hammerspoon with its `hs` command line installed). `bin/bpvi doctor` prints which are granted; ask the user to grant the missing ones in System Settings and do not try to click through system permission dialogs.
3. `node <plugin>/cli/bpqa.mjs init <dir>` creates the workspace with a `config.json` template. Ask the user for: the portal base URL, the PRD folder (a local clone), the remote-desktop window title, and the environment name. Fill them in; keep `write.mode` as `read` unless the user asks for write tests.
4. Portal login: `node <plugin>/cli/portal-login.mjs` opens a browser window; the user signs in once and the session is saved in the workspace. Never type the password yourself.
5. `bpqa tc build`, then `bpqa doctor`. Report each failed check with the one action that fixes it.
