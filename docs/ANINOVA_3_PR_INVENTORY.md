# PR inventory — 2026-12-31T02:18Z (read-only GitHub API, repo Artem6353/anistream)

Integration branch: `integration/aninova-full-stack-2026-12` @ `e0b9f4b221e5e73e7f44c494a0fad01b5bb1c8a1` (pushed, clean).
CI on that SHA: CI 52884706832 success, E2E 52884706801 success, RLS contracts 52884706802 success (all jobs; prod-oracle skipped by design).
`main` untouched; no PR merged into `main` by this pass.

## Merged into integration (not main; PR state=closed, merged_at set, base=integration/aninova-full-stack-2026-12)

| PR  | Head branch @ sha                           | Merge commit | Title                                                      |
| --- | ------------------------------------------- | ------------ | ---------------------------------------------------------- |
| #98 | feat/comics-pipeline-m1 @ 11ffc5c           | 136680d      | feat(comics): implement licensed content pipeline M1       |
| #97 | fix/vercel-isr-usage-optimization @ fb6d993 | 989291d      | fix(vercel): reduce ISR writes and optimize resource usage |

## Content integrated into integration branch (PRs remain OPEN against main/stack)

| PR  | State                                                   | Note                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #79 | open, draft, base=main                                  | automation/radar-ci-hardening-2026-12 @ 84ed187. Unique Discovery changes integrated manually in 91c61a7 (not an ancestor). Superseded in content by W4 commits 5746184/5e621ae.                                                   |
| #82 | open, draft, base=automation/radar-ci-hardening-2026-12 | feat/aninova-discovery-rpc-architecture-b @ 547aab5. Discovery RPC Architecture B content integrated manually in 91c61a7; W4 added final 12 RPC + works_resolve/works_merge in 5746184 and forward-sync 20261231010000 in 5e621ae. |
| #83 | open, base=main                                         | fix/comics-foundation-pr @ 4a17c35 — ancestor of integration (already included).                                                                                                                                                   |
| #84 | open, base=fix/comics-foundation-pr                     | fix/comics-public-views-definer-drift-v2 @ 8fed568 — ancestor of integration.                                                                                                                                                      |
| #85 | open, base=main                                         | feat/redis-staging-prefix @ f171fa3 — ancestor of integration.                                                                                                                                                                     |
| #86 | open, base=main                                         | chore/node24-workflows @ 3580154 — ancestor of integration.                                                                                                                                                                        |
| #87 | open, base=main                                         | fix/providers-embed-rate-limit @ 59b6b65 — ancestor of integration.                                                                                                                                                                |
| #88 | open, base=main                                         | feat/global-search-v2 @ fc0532f — ancestor of integration.                                                                                                                                                                         |
| #89 | open, base=main                                         | fix/anime-catalog-correctness @ cba7af4 — ancestor of integration.                                                                                                                                                                 |
| #90 | open, base=main                                         | fix/player-source-fixes @ 07b323a — ancestor of integration.                                                                                                                                                                       |
| #91 | open, base=main                                         | fix/episode-automation-supabase-url @ a81f0a0 — ancestor of integration.                                                                                                                                                           |
| #92 | open, base=fix/comics-public-views-definer-drift-v2     | feat/comics-reader-stacked @ 5018256 — ancestor of integration.                                                                                                                                                                    |
| #93 | open, base=feat/comics-reader-stacked                   | feat/comics-gb16-reader-rev2 @ c38a475 — ancestor of integration.                                                                                                                                                                  |
| #94 | open, base=main                                         | feat/account-profile-foundation @ 07da867 — ancestor of integration.                                                                                                                                                               |
| #95 | open, base=feat/account-profile-foundation              | feat/social-recommendations @ a001c40 — ancestor of integration.                                                                                                                                                                   |
| #96 | open, base=feat/account-profile-foundation              | feat/notifications-automation @ 4a7d80b — ancestor of integration.                                                                                                                                                                 |

All "ancestor of integration" checks were run in the integration worktree: `git merge-base --is-ancestor <sha> HEAD` exit 0 on 2026-12-31T02:16Z (after `git fetch origin`). PRs stay open until owner merges/rebases them; this pass did not modify them.

## Not integrated / blocked

| PR  | State                                                                | Blocked by                                                                 |
| --- | -------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| #76 | open, base=main, automation/catalog-sync @ 36f101f                   | Owner manual "Approve and run" (workflow requires approval); not bypassed. |
| #99 | open, base=main, dependabot/npm_and_yarn/minimatch-11.0.31 @ 79f7844 | Dependabot bump not merged; owner decision.                                |

## Closed/superseded earlier

- #80 (closed, draft, automation/radar-ci-staging-2026-12 @ dfe194d) — superseded by #79.
- #78/#77/#75/#74/#73/#71/#72 and older — already merged into main before this plan (not part of this pass).

## Residual notes

- PRs #79/#82 base is `main` / automation branch, not integration; their content lives in integration via 91c61a7 + W4 commits. Owner may close them as superseded after review or re-point — no action taken here (GitHub token read-only).
- Staging is NOT updated to W4 final RPCs: applied 20261230010000 is the old draft (no works_resolve/works_merge); forward-sync migration 20261231010000 exists in repo (PGlite 208/208, CI green) but requires fresh backup + restore rehearsal/PITR per §2.1 before apply.
- Staging ledger drift 53 -> 45 and the 2026-12-30T23:24–23:48Z runs remain unexplained by this pass (no logs/backup). See _local-work/w4-evidence.md.
