# Timeburn

A 5-column planner for Obsidian. Put Today, Week, Month, Year, and Lifetime next to each other, backed by plain Markdown notes in your vault.

![Timeburn 5-column planner in Obsidian](./images/screenshot.png)

## How it works

Each column points to a Markdown note. Checkboxes in that note become goals (including Minimal Theme alternative checkbox statuses), and everything else below the separator is a plain notes area that saves automatically as you type without touching your `- [ ]` lines.

Progress bars at the top of each column track elapsed time: a continuous bar for Today and Lifetime, 7 day segments for Week, and a solid bar with remaining dots for Month and Year. Drag goals between columns to reschedule them, click a goal to edit it inline with `[[` note autocomplete, or right-click a checkbox to pick a task type.

Timeburn reads your Obsidian theme variables instead of shipping its own palette, so it follows whatever light or dark theme you already use.

## Weekly notes

If you keep weekly notes with Templater or a custom naming scheme (like `Weekly/2026/42 Focus.md`), set **Weekly notes folder** in Settings. Timeburn matches files by frontmatter (`type: weekly`, `year`, `week`) instead of requiring fixed filenames.

You can also turn on **Use weekly note for day column** to keep `Today` inside the matching `## Day N - YYYY-MM-DD` section of that same weekly note, while weekly goals and weekly notes stay in their own headings.

## Keyboard shortcuts

| Key                       | Action                                      |
| ------------------------- | ------------------------------------------- |
| `1` to `5` or `N`         | Add a goal to a column                      |
| `Arrow keys` or `J` / `K` | Move between goals and columns              |
| `Space`                   | Toggle completion                           |
| `Enter` or `E`            | Edit goal inline                            |
| `S`                       | Change task type (Minimal Theme statuses)   |
| `Alt + Arrows`            | Reorder a goal or move it to another column |
| `R`                       | Focus the inline notes area                 |
| `[` / `]`                 | Step the active column backward or forward  |
| `H`                       | Hide or show completed goals                |
| `T`                       | Return all columns to today                 |

## Install

Install **Timeburn** from **Settings -> Community plugins -> Browse** in Obsidian (requires Obsidian `1.13.0` or later).

To install manually from a GitHub release, download `main.js`, `manifest.json`, and `styles.css` into `<your-vault>/.obsidian/plugins/timeburn/` and enable Timeburn in Community plugins.

## Development

```bash
bun install
bun run dev
bun run verify
```
