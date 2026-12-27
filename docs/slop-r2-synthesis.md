# slop alignment round 2/3 — synthesis (2026-12-27)

Status: proposed, no build. Provenance for the r2/r3 delta, now
folded into `slop-alignment-index.md` (§§3.2–3.4, 3.12, 5–6;
2026-12-28, r5 §3 fix 2) — the index no longer defers to this file.
Impasse = Patrik taps in the canonical list, index §2 (not §4 here).

## 1. Round 2/3 files
- slop-r2-contracts-amendments.md (1,271) A1–A14 normative amendments
- slop-r2-adr00-daemon.md (1,060) ADR-00 full
- slop-r2-examples.md (1,842) Counter/SnippetVault/legacy/eject full
- slop-r2-verification-spikes.md (728) parity/traps/V-report/F1–F12
- slop-r2-adversarial-audit.md (516) P0/P1 findings
- slop-r3-schedule-scaffold.md (335) feasible schedule/lanes/tree/CI/PRD table
- slop-r3-grammar-public-boundaries.md C-EX fixes/public/boundaries/maturita

## 2. Inter-round conflicts resolved
1. Wire protocol name: `slop.rpc/1`; daemon.json schema `slop.daemon/1`.
   (contracts `slop-daemon/1` messages renamed to rpc/1.)
2. Diagnostic codes: union, contracts ranges win; daemon adds
   SLOP-DAEMON-001..008, SLOP-STORE-003..006, SLOP-CLI-001,
   SLOP-SURFACE-002, SLOP-LOSS-004. No code reused with two meanings;
   integrator freezes table preflight.
3. Expose at committed L2: [gui,cli,mcp], no tui anywhere (override,
   defaults, verify counts, README). TUI = L0 stretch decided preflight,
   not midpoint. Dead-exposure rule stands.
4. Schedule: r3 schedule supersedes index §5 entirely. 90-min preflight
   + 11:15 elapsed, or hard-10:00 with pre-agreed cuts. Rehearsal/buffer
   immovable. F9 stub spike labelled transport-only; real F9 after MCP.
5. Public repo: Patrik order supersedes local/private/publish-closed in
   all round-1 docs. Availability+license+secret-scan move to preflight,
   before further pushes of seed/evidence. Synthetic seed only.
6. Grammar blockers C-EX-01..13: r3 fixes normative (HandApp/PresetApp,
   singleton seed, fail/?, view binding/theme.accent, closed keymap,
   test isolation, slugify downgraded).
7. Envelope/exit/loss/ledger/hash/effects: r2 contracts amendments win
   over ADR prose and round-1 index §3.10 where finer.
8. Boundaries: Dockflow=Percy app, slop=standalone slice, darkfactory-new
   =factory; shared concepts not code, no mutual blocking. Percy not
   slop builder unless Patrik reassigns.
9. Maturita: one arc, DarkFactory thesis leads, slop honesty beats,
   Czech narration recommended, re-rehearsal spring 2027.
10. Staffing truth: 4 builders assumed; 2 builders=2 days; 1=pre-cut.
    Integrator non-feature. Daemon owner = kernel lane, not integrator.

## 3. Remaining honest impasses (not paper-fixable)
- L0+10h+quality impossible; L2 committed is the yield.
- Preset engine as pure data not proven by slice.
- GUI polish acceptance = Patrik live view, midpoint F11.
- PGlite/MCP/Bun on demo machine = F6/F9 evidence only.
- Name collision/license = preflight check + Patrik tap.
- Builder count/Percy assignment, build day/start, seed content.

## 4. Patrik taps — SUPERSEDED list

**SUPERSEDED as a tap list (2026-12-28, r5 §3 fix 1): do not tap from here. The one canonical tap list is `slop-alignment-index.md` §2 (20 taps, build gate = tap 14).** Below is provenance only.

Original list (build gate first — the A5 contradiction; canonical
order puts the build gate at tap 14, after all slop scope taps):
1. Build gate + day + hard stop + midpoint time
2. L2 committed / L0 stretch; 11:15 elapsed vs hard-10 cuts
3. ADR-00 daemon (r2-adr00)
4. Naming slop + public repo + license (MIT rec / Apache / other)
5. Grammar fixes C-EX (r3) + DSL freeze
6. Contracts amendments A1–A14 freeze
7. Exposure explicit, API off, MCP destructive opt-in
8. Verification honesty (front-door, trap classes, no waivers)
9. Builder split / Percy role
10. Maturita arc + Czech narration
Then remaining ADR-01..04 items per index §2 order, amended by above.

## 5. Push status
Docs ready in hidden_files. Push to public slop repo blocked this run:
exec listing of ~/workspace/slop failed execution-risk check; git inside
that content prohibited without explicit go. Needs Patrik/parent go to
push via git despite flag, or alternate approved route.
