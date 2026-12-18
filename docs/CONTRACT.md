# bp-test-plugin contracts

This file fixes the data shapes every module shares. Change it first, then the code.

## Principle

Compile once, replay by machine, use a model only for exceptions.

1. Test cases (TC) are generated from PRD tables by a parser. No model call.
2. The same TC runs on two targets: `portal` (Sales Portal, browser DOM) and `magma` (legacy xPlatform inside a Citrix window, pixels + OCR).
3. Judgement is mechanical (row counts, column names, texts, totals). Only rows whose mechanical judgement is `unsure` or `fail` go to a model with the screenshot.
4. Nothing internal lives in this repository. Hosts, accounts, PRD text, TC files, screenshots and reports stay in the QA workspace (`BPQA_HOME`).

## Layout

```
bp-test-plugin/                 public repository (code only)
  cli/bpqa.mjs                  entry: bpqa <command>
  cli/lib/config.mjs            workspace + config loading
  cli/lib/prd.mjs               PRD markdown -> parsed menu model
  cli/lib/tcgen.mjs             parsed menu model -> TC file
  cli/lib/portal.mjs            portal runner (Playwright)
  cli/lib/magma.mjs             magma runner (calls native/bpvi)
  cli/lib/judge.mjs             mechanical judgement + parity compare
  cli/lib/report.mjs            results -> report.html
  native/bpvi/main.swift        window capture, OCR, background input
  skills/                       Claude Code skills

$BPQA_HOME/                     private workspace (never committed here)
  config.json
  tc/<menuCd>.json
  tc-overrides/<menuCd>.json    hand-reviewed cases merged over the generated ones (same id replaces, new id appends)
  recipes/magma/<menuCd>.json   learned anchors (label -> x,y) per screen
  runs/<runId>/results.jsonl, shots/, report.html, summary.json
```

## config.json

```json
{
  "portal": { "baseUrl": "https://…", "entryPath": "/dashboard?menuCd={menuCd}", "profileDir": ".profile/portal" },
  "magma":  { "windowTitle": "VI-…", "env": "DEV|STG|PRD", "enabled": true },
  "prdRoot": "/path/to/sales-portal/docs/prd",
  "menuCatalog": "/path/to/legacy-menu-catalog.tsv",
  "deepMenus": ["9001"],
  "write": { "mode": "read|write", "allowMenus": [], "prefix": "BPQA", "denyKinds": ["send", "approve", "payment"] }
}
```

## TC file: `tc/<menuCd>.json`

```json
{
  "menuCd": "9001",
  "menuName": "샘플 조회",
  "path": ["샘플", "조회", "샘플 조회"],
  "status": "40-implemented",
  "legacy": { "xfdl": "SMP::SMP_SampleList.xfdl" },
  "portal": { "route": "/samples" },
  "tier": "smoke|deep",
  "source": { "prd": "relative/path-PRD.md", "sha1": "…" },
  "model": {
    "filters": [{ "label": "날짜", "input": "date|text|select|check|lookup", "required": true, "default": "오늘", "sample": "2026-01-02" }],
    "buttons": [{ "label": "조회", "kind": "search|write|open|download|other", "note": "" }],
    "columns": ["이름", "…"],
    "popups":  [{ "name": "…", "trigger": "…" }]
  },
  "cases": [
    {
      "id": "9001-S01",
      "title": "메뉴 진입",
      "kind": "enter|search|filter|grid|button|popup|write",
      "tier": "smoke|deep",
      "write": false,
      "targets": ["portal", "magma"],
      "steps": [
        { "do": "open" },
        { "do": "fill",   "label": "날짜", "value": "2026-01-02" },
        { "do": "select", "label": "부서", "value": "샘플팀" },
        { "do": "check",  "label": "재직", "value": true },
        { "do": "click",  "label": "조회" },
        { "do": "waitIdle" }
      ],
      "expect": [
        { "type": "noError" },
        { "type": "visible", "text": "샘플 조회" },
        { "type": "columns", "includes": ["이름"] },
        { "type": "rows", "op": ">=", "value": 1 },
        { "type": "parity", "fields": ["rows", "columns"] }
      ]
    }
  ]
}
```

Step verbs: `open`, `fill`, `select`, `check`, `click`, `dblclick`, `press`, `waitIdle`, `openPopup`, `closePopup`.
A step addresses a control by its visible `label` (PRD wording). Runners resolve the label themselves:
portal by `data-ui-field` / `data-ui-action` / label text, magma by OCR anchor (cached in `recipes/magma`).

## Result line: `runs/<runId>/results.jsonl`

One JSON object per (case, target):

```json
{
  "runId": "20261217-1900", "menuCd": "9001", "caseId": "9001-S01", "target": "portal|magma",
  "verdict": "pass|fail|unsure|blocked|skipped",
  "reason": "short machine reason",
  "checks": [{ "type": "rows", "ok": true, "actual": 12, "expected": ">=1" }],
  "observed": { "rows": 12, "columns": ["…"], "texts": ["…"], "errors": [] },
  "shots": ["shots/9001-S01-portal-1.png"],
  "ms": 842, "startedAt": "ISO", "judgedBy": "machine|model"
}
```

`blocked` = precondition missing (login, permission, write scope). `skipped` = target not applicable.
Parity is a separate line with `"target": "parity"` produced by `judge.mjs` after both targets ran.

## CLI

```
bpqa init [dir]                     create workspace + config template
bpqa doctor                         check node, playwright, bpvi, permissions, logins
bpqa tc build [--menu <cd>…]        PRD -> tc/*.json (smoke for all, deep for config.deepMenus)
bpqa run [--menu <cd|name>…] [--tier smoke|deep] [--target portal|magma|both] [--workers N]
bpqa report [runId]                 build report.html (run does this automatically)
bpqa menus [--grep text]            list menus with TC counts
```

bpqa review [runId] [--fails]       rows the machine could not decide, with failed checks and screenshot paths
bpqa verdict <caseId> <target> <pass|fail|blocked> --reason "…"   record a reviewed decision and rebuild the report
```

```
Exit code of `run`: 0 all pass, 1 any fail, 2 infrastructure blocked.

## Data layer

A case may carry `data` (see `cli/lib/data.mjs`). The database is the oracle for what the screen must show; the legacy
and the new system read the same database, so comparing the new screen with the query result also covers their parity
for read flows. The legacy screen lane is then needed only for cases that must prove the legacy screen itself.

`bpqa data plan` lists pending SQL; `bpqa data record <caseId> --file result.json` judges and adds a result line with
`"target": "data"` (`data.rows`: screen row count equals the database count; `data.values`: first rows equal cell by cell
through `map`). The CLI never connects to a database.
