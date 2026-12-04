# herdweb

Purpose-built Web UI for [herdr](https://github.com/ogulcancelik/herdr) — monitor and drive your coding agents from your phone.

risk-tier: personal

Fork status: this project is forked from upstream [connorads/remobi](https://github.com/connorads/remobi) (independent since 2026-08-20) — not tracking upstream, not published to npm. Focus: optimizing the herdr mobile WebUI experience. See `docs/decisions/2026-08-20-fork-herdr-focus.md`.

## Stack

See `docs/architecture/stack.md`.

## Key Commands

This repo assumes [mise](https://mise.jdx.dev/). After clone, install mise and run `mise install`. Without it, `pnpm run ci-check` fails at `lint:typos` with `typos: not found` after minutes of tests (#131).

```bash
git config core.hooksPath .hk-hooks  # Run once after clone (hk is from mise)
pnpm test              # Run all tests
pnpm run test:pw       # Playwright e2e tests (chromium + webkit)
pnpm run check         # Biome lint + format check
pnpm run check:fix     # Auto-fix lint + format
pnpm run ci-check      # Same checks as CI's check job (parity-tested). Run this before opening a PR.
pnpm run build         # Deprecated legacy command
pnpm run build:dist    # Transpile for publishing (tsdown)
```

## Local Development

See `docs/architecture/local-development.md`.

## Module Layout

See `docs/architecture/module-layout.md`.

## Publishing

See `docs/architecture/publishing.md`.

## Issue triage

标签沿用 gate-hub 的前缀体系：`type:bug|docs|feature|maintenance`（单选）、`priority:P1`–`P3`、
`area:ci|notify|testing`（可多选）、`status:ready|needs-investigation|needs-design|blocked`（单选）。
标签只是索引，判据在正文。

每条 `status:needs-investigation` 的 issue **顶楼**必须带一个 `## Repro / 最后确认` 块：
一段可直接复跑的命令 + 一行 `最后确认于 <sha> / <date> / n/N`（n = 命中次数，N = 尝试次数）。
分诊的动作就是跑一次那条命令并更新这一行；**复现不出来的断言直接关单**——git log 是历史，
issue 清单不是，而腐烂的前提会被下一张卡当成事实引用（实例：herdweb#175 声称的「main 长期红」
在分诊时已不复现，而 herdweb#190 在同一轮里仍真实成立）。

## Conventions

- `fix` → patch/npm release only for consumer-visible changes; `feat` → minor; `BREAKING CHANGE:` footer → major; `ci`, `chore`, `docs`, `refactor`, and `test` do not release.

- Help overlay is config-driven and must be fail-safe (never break core controls if help fails)
- Mobile viewport handling: see `docs/architecture/mobile-viewport.md`.
- Versioning and release notes: the repository `CHANGELOG.md` is no longer automatically updated; use GitHub Releases.

- All DOM creation in `util/dom.ts` helpers
- Keyboard state preserved: capture `isKeyboardOpen()` before action, use `conditionalFocus()` after
- Agent skill: `.agents/skills/herdweb-setup/SKILL.md` provides AI agents with onboarding and config guidance; `tests/hooks-skill-sync.test.ts` checks its hook source reference stays synchronized.

- Agent onboarding: when helping a user set up herdweb (not develop it), read `.agents/skills/herdweb-setup/SKILL.md` and follow its workflow.
- Voice input: `{ type: 'voice-input' }` is a toolbar-only voice-composer entry; it opens the second-layer composer, whose internal Mic uses tap-to-toggle. It requires `asr.enabled`, HTTPS (except localhost), and a private `.local` provider key. Drawer/floating placement is invalid.
- Select mode: `{ type: 'select-mode' }` is valid in drawer, toolbar, or floating buttons; it freezes a plain-text terminal snapshot for native selection/copy. Exit with the overlay button, the entry button, or Esc; opening does not auto-exit after copying.
