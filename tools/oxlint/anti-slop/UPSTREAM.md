# Vendored anti-slop rules

This directory holds the anti-slop Oxlint rules that `@cloudflare/oxlint-config` does not enable. The config in `oxlint.config.ts` registers them under the `anti-slop/` prefix and sets each one to `error`.

- Upstream: https://github.com/dmmulroy/anti-slop
- Commit copied: `63dbb09f73438e550a6991dc6d778f979ffbf183` (subject: "docs: recommend cloudflare/oxlint-config over anti-slop")
- License: MIT. Upstream's `LICENSE` is copied to `LICENSE` in this directory.
- Copied by hand. The `install-anti-slop` skill was not run, because the Epic (pp-ajm) says neither upstream installer is run.

## What was copied

Only the six rules the preset lacks, and the helpers they import. Each file is copied unchanged from upstream's `src/` at the commit above, at the same relative path, so the `../shared/` and `../vendor/` imports resolve as written.

- `rules/no-module-mocking.ts`, `rules/no-runtime-typeof.ts`, `rules/no-shape-in-symbol-names.ts`, `rules/no-unknown-parameters.ts`, `rules/require-readable-spacing.ts`, `rules/require-safety-comment-for-type-assertion.ts`
- `shared/scope.ts` (used by `no-module-mocking`) and `shared/function-parameters.ts` (used by `no-unknown-parameters`)
- `vendor/eslint-stylistic/` (used by `require-readable-spacing`), with its `LICENSE` (MIT, ESLint Stylistic and OpenJS notices) and its `UPSTREAM.md`, which records ESLint Stylistic commit `435c3ea0fd26a5fef9042c4b36b6e165fbbf8d08`.

Written for this repo:

- `index.ts` registers only the six rules above. Upstream's `src/index.ts` registers all eighteen generic rules and the Effect rules; neither is copied.

Not copied: upstream's `*.test.ts` files, the Effect rules under `src/effect/`, the `install-anti-slop` skill and its assets, and upstream's `.oxlintrc.json`, `package.json` and CI files.

## Rule coverage

Every anti-slop generic rule, plus `oxc/no-accumulating-spread`, appears below. "Covered by the preset" means `@cloudflare/oxlint-config` enables the named rule at `error` through `@nkzw/oxlint-config`. The `quality/*` rules in that config are, per their header comment, adapted from anti-slop commit `13909c9e07590f5a85d93c62712259fe14a883f7`, which is older than the commit copied here. The names in the coverage column were checked against the resolved config (`npx oxlint --print-config`), where every `quality/*` rule and `oxc/no-accumulating-spread` is set to `deny`. The rules' behavior was not compared with commit `63dbb09`, so the preset's rules may differ from anti-slop's rules at that commit.

| anti-slop rule | Status |
| --- | --- |
| `no-array-filter-map` | covered by the preset as `quality/no-array-filter-map` |
| `no-reduce-accumulator-copy` | covered by the preset as `quality/no-reduce-accumulator-copy` |
| `no-chained-type-assertions` | covered by the preset as `quality/no-chained-type-assertions` |
| `no-conditional-empty-object-spread` | covered by the preset as `quality/no-conditional-empty-object-spread` |
| `no-known-value-widening` | covered by the preset as `quality/no-known-value-widening` |
| `no-module-mocking` | vendored |
| `no-object-parameters` | covered by the preset as `quality/no-object-parameters` |
| `no-reflect-apply` | covered by the preset as `quality/no-reflect-apply` |
| `no-reflect-get` | covered by the preset as `quality/no-reflect-get` |
| `no-runtime-typeof` | vendored |
| `no-shape-in-symbol-names` | vendored |
| `no-unknown-parameters` | vendored |
| `no-unknown-returns` | covered by the preset as `quality/no-unknown-returns` |
| `no-unknown-type-aliases` | covered by the preset as `quality/no-unknown-type-aliases` |
| `no-unsafe-dictionary-type` | covered by the preset as `quality/no-unsafe-dictionary-type` |
| `no-widen-then-assert` | covered by the preset as `quality/no-widen-then-assert` |
| `require-readable-spacing` | vendored |
| `require-safety-comment-for-type-assertion` | vendored |
| `oxc/no-accumulating-spread` (native, listed in anti-slop's README) | covered by the preset as `oxc/no-accumulating-spread` |

The six vendored rules are the only anti-slop entries enabled in `oxlint.config.ts`. The twelve `quality/*` rules and `oxc/no-accumulating-spread` are enabled by the preset, and the config turns none of them off.

## Updating

To move to a newer anti-slop commit, fetch it, diff the six vendored rules and their helpers against the commit above, port the changes that matter, and update the commit hash in this file. Do not replace the directory wholesale, because the `require-readable-spacing` rule has local adaptations recorded in `vendor/eslint-stylistic/UPSTREAM.md`.
