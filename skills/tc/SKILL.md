---
name: tc
description: Use when the user asks to create or refresh the QA test cases from the planning documents (PRD, TECH-SPEC), mockups or screenshots ("TC 만들어줘", "기획서 기준으로 TC 갱신", "이 목업으로 TC 보강", "1218 심층 TC"), or to promote menus to deep coverage or enable a write case. Not for running the QA (use qa).
---

# Test cases from planning documents

`bpqa` is `node <plugin>/cli/bpqa.mjs`; the workspace is `$BPQA_HOME`. The TC shape is fixed by `<plugin>/docs/CONTRACT.md`.

## Steps

1. **Machine build first.** `bpqa tc build [--menu <cd>…]` parses every PRD under `config.prdRoot` into `tc/<menuCd>.json` without a model: smoke cases for every menu, deep cases for menus in `config.deepMenus`. Read its printed counts and the list of menus whose tables could not be parsed.
2. **Deep menus.** To deepen a menu, add its menuCd to `config.deepMenus` and rebuild that menu. Then read the PRD once and check the generated cases against it; fix only what the parser got wrong by adding an override file `tc-overrides/<menuCd>.json` (same shape; cases with the same `id` replace generated ones, new ids are appended). Never hand-edit `tc/*.json`: the next build overwrites it.
3. **Mockups and screenshots.** When the user gives a mockup or screenshot for a menu, look at it once and add override cases for what the PRD tables do not state: default values, visible totals, column order, texts that must appear, popups. Cite the image file in the case `title`.
4. **Write cases.** Generated write cases are skeletons and never run. To enable one, the override must contain reviewed `steps`, a unique marker using `config.write.prefix`, and a `cleanup` step list that removes exactly the created row; then add the menuCd to `config.write.allowMenus` only after the user approves that menu. Do not enable writes on order, sales, payment, settlement, approval or send flows on a shared environment.
5. **Data specs.** For a deep menu, read the search procedure the screen uses (TECH-SPEC names it; read its definition with the database tool) and add to the override file a `data` entry per search case: `"data": { "<caseId>": { "database", "count": "<SELECT COUNT(*) equivalent to the procedure for this case's filter values>", "rows": "<EXEC of the procedure with the same values, or SELECT TOP 5 …>", "map": { "<screen column>": "<DB column>" } } }`. Parameters must be the values the case's steps type. Verify once: run the case, run the SQL, `bpqa data record`; if the count differs, first suspect your SQL (defaults the screen adds, such as the logged-in user's department) before calling it a defect.
6. **Check.** `bpqa menus --grep <name>` shows the case counts. Run `bpqa run --menu <cd> --target portal` once and fix label mismatches the runner reports (`label not found`) in the override, not in the PRD.

Write only what the documents or images show. When the documents are silent, do not invent expected behaviour; leave the case out and list it for the user as an open question.
