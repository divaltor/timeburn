# Timeburn

Five-column **Day, Week, Month, Year, and Lifetime** planner for Obsidian, backed by plain Markdown notes and styled natively with Obsidian design tokens.

## Features

- **Five planning horizons side by side**: `Today`, `Week`, `Month`, `Year`, and `Lifetime` with subtle progress bars, `1 px` dividers, and zero card clutter.
- **Direct borderless notes**: write prose notes below the separator in any column with debounced auto-save—never disturbing your `- [ ]` task lines.
- **Weekly notes (Templater) integration**: optionally point **Weekly notes folder** to a folder such as `01 Personal/weekly notes` to match notes by frontmatter (`type: weekly`, `year`, `week`) even with custom filenames like `53 Decisions.md`. Supports mapping `Today` directly to `## Day N - YYYY-MM-DD` headings inside the same weekly note.
- **Keyboard-first**: press `1`–`5` or `N` to add goals, `↑`/`↓`/`←`/`→` to navigate, `Space` to complete, `Enter` to edit inline, `Alt+Arrows` to reorder or move across columns, `R` to focus notes, `[`/`]` to step periods, `H` to hide completed, and `T` to return to today.
- **Native Light & Dark theme support**: uses Obsidian CSS variables exclusively.

## Installation

### Manual / local development

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub Release (or build locally with `bun run build`).
2. Place them in `<your-vault>/.obsidian/plugins/timeburn/` (or symlink this folder during development).
3. Enable **Timeburn** in **Settings → Community plugins**.

## Development

```bash
bun install
bun run dev       # watch mode
bun run check     # tsgo typecheck + Biome + Obsidian ESLint + tests + production build
```
