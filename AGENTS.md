## Critical Rules

1. Use `bun` for package management, bundling, testing, typechecking (`bun check --no-script`), linting (`bun lint --no-script`), and formatting (`bun fmt`).
2. Keep Obsidian runtime code browser/Electron-safe (`src/` must not import Node-only APIs). Use `Bun.*` APIs in build scripts and tooling (`scripts/build.ts`).
3. Use Obsidian design tokens (`--background-primary`, `--text-normal`, `--background-modifier-border`, etc.) exclusively in `styles.css`—never hardcode colors or override user fonts.
4. Keep styling native and compliant with `eslint-plugin-obsidianmd`: use `setCssProps` with CSS variables for dynamic values, `activeDocument` for popout window safety, `createEl`/`createDiv`/`createFragment` instead of `innerHTML`, and sentence case in UI labels.
5. Don't run `test` unless you change code related to those tests.
6. Don't use `git stash` mid-session; other agents or the user can edit files at the same time.
7. Before writing or proposing tests, read `TESTING.md` and pass its admission gate.
8. Never set `aria-label` on Obsidian DOM elements unless a visual hover tooltip is explicitly wanted—Obsidian turns every `aria-label` into a floating hover tooltip. Use `aria-labelledby` or `.tb-sr-only` (`<label>` / `<span>`) for screen-reader names instead.

## Communication

- Human-facing output (replies, commit messages, PR text): fewest words that carry the point.
- No superlatives, praise, or agreement padding. State disagreements and risks plainly.
- Report what you ran. Unqualified "done", "should work", and "probably fixed" are not evidence.

## Design Principles

Optimize the design for the normal flow. If the happy path is 95% of behavior, it should be ~95% of what a reader sees.

- Make top-level code read like a use case: orchestrators call well-named domain methods; push parsing, process plumbing, protocol details, and state surgery into the lowest module that owns them.
- Patterns, layers, interfaces, and files are costs. Add one only when it owns a real invariant, hides real complexity, has multiple real implementations, removes stable duplication, or creates a proven boundary.
- Prefer deletion and the smallest correct diff. Do not add a dependency, abstraction, configuration, or flexibility without a proven present need; explain the cost first.
- Parse untrusted input once at the boundary into trusted domain values; make illegal states unrepresentable; pass trusted values inward instead of re-checking raw data.
- Never reduce validation at trust boundaries, protection against data loss, security, accessibility, or explicitly requested behavior to make a change smaller.
- No speculative safeguards or theoretical race handling. Fix the smallest real, observed failure at the boundary that owns it. Prefer fewer names, fewer branches, and net-negative diffs.
- Before adding code, confirm that a change is needed. Then understand and trace the real flow. Reuse an established local pattern, the standard library, platform features, or an installed dependency before writing custom code.
- For a bug, check all callers and fix the root cause in the lowest shared owner. Do not patch each visible symptom separately.
- For non-trivial business logic owned by this repository, add the smallest focused test or runnable check that proves the changed behavior.

## TypeScript Style

- Use guard clauses and early returns; avoid `else`.
- Access properties with dot notation (`obj.a`) where clearer; inline single-use intermediate bindings.
- Type-guard `filter` callbacks to preserve inference.
- Rely on type inference; annotate at exports and boundaries.
- Avoid the `any` type.
- Prefer `const`; use ternaries or early returns instead of reassignment.
- Never alias imports (`import { x as y }`) and never use star imports (`import/no-namespace`).
- Prefer functional array methods (`map`, `filter`, `flatMap`) over `for` loops where clearer.
- Never extract trivial one-line wrappers (a body that is a single call or expression); write them inline at call sites unless required by an exported API, framework override, or linter complexity limit. Keep helpers below the code they support.
- Comments are rare and explain why, not what; delete any comment a careful reader could reconstruct in one hop.
- Prefer options objects or enums over positional boolean parameters.

## Maintenance & Tasks

- MUST use `bun` for package management (`bun install`, `bun test`, `bun run build`).
- Run `bun run lint` to check linting (`bun lint --no-script` and `bun fmt --check`), then `bun run typecheck` (`bun check --no-script`). Do not use bare `tsc` or `eslint`.
- `bun fmt` reads `.oxfmtrc.jsonc` and `bun lint --no-script` reads `oxlint.config.ts`. `oxfmt`, `oxlint`, and `oxlint-tsgolint` stay installed only for editor LSP support and config imports—do not invoke them directly from scripts.
- Follow conventional commits: `type(scope): summary` with types `feat`, `fix`, `docs`, `chore`, `refactor`, `test`.
- Push only after checks covering the change pass. If a check could not run, report that instead of implying it passed.
