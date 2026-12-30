export type HorizonKind = "day" | "week" | "month" | "year" | "lifetime";

export type NavigableHorizon = Exclude<HorizonKind, "lifetime">;

export const ALL_HORIZONS: readonly HorizonKind[] = ["day", "week", "month", "year", "lifetime"];

export interface HorizonOffsets {
  day: number;
  week: number;
  month: number;
  year: number;
}

/**
 * Identifies a target section inside a Markdown note.
 * - `heading`: exact/case-insensitive heading match (e.g. "# Weekly goals", "# Weekly notes")
 * - `date`: matches a Day heading containing this YYYY-MM-DD date (e.g. "## Day 1 - 2026-12-28 - Monday")
 */
export interface SectionTarget {
  heading?: string;
  date?: string;
  /** Optional heading to insert before when lazily creating a missing `heading` section. */
  insertBeforeHeading?: string;
}

export interface TimeburnTask {
  /** Unique transient identifier for DOM reconciliation and drag-and-drop */
  id: string;
  /** Vault-relative file path containing this task */
  filePath: string;
  /** 0-based line index within the file */
  lineIndex: number;
  /** Single character inside `[...]` (e.g. `" "`, `"x"`, `"/"`, `"-"`, `"!"`, `"?"`) */
  status: string;
  /** Whether the task checkbox is checked (`x` or `X`) */
  completed: boolean;
  /** Raw Markdown text after `- [ ] ` */
  text: string;
  /** Leading indentation (preserved on edits) */
  indent: string;
  /** Nesting level derived from indentation (0 = top-level, 1+ = subtask) */
  depth: number;
  /** Bullet marker (-, *, +) */
  bullet: string;
  /** Extracted Obsidian tags (including leading `#`) */
  tags: string[];
}

export interface TimelineSegment {
  fill: number;
  state: "past" | "current" | "future";
  label: string;
}

export type TimelineModel =
  | {
      variant: "segments";
      progress: number;
      segments: TimelineSegment[];
    }
  | {
      variant: "bar-dots";
      progress: number;
      totalUnits: number;
      elapsedUnits: number;
      currentGapUnits: number;
      remainingDots: number;
      dotSize: "sm" | "md";
    }
  | {
      variant: "continuous";
      progress: number;
    };

export interface HorizonColumnMeta {
  kind: HorizonKind;
  title: string;
  subtitle: string;
  /** Optional custom title extracted from a weekly note filename (e.g. "Focus") */
  noteTitle?: string;
  filePath: string;
  /** Section target for tasks in this column (undefined = global taskSectionHeading / whole file) */
  taskSection?: SectionTarget;
  /** Section target for inline prose notes in this column */
  notesSection?: SectionTarget;
  /** Display label for the inline notes area (e.g. "Weekly notes", "Daily notes", "Notes") */
  notesLabel: string;
  /** Date used when lazily creating a new weekly note */
  anchorDate?: Date;
  offset: number;
  isCurrent: boolean;
  progress: number;
  timeline: TimelineModel;
  prevTitle?: string;
  prevSubtitle?: string;
  footerTitle?: string;
  footerSubtitle?: string;
  nextTitle?: string;
  nextSubtitle?: string;
}

export interface TimeburnSettings {
  /** Path templates per horizon. Tokens: YYYY, MM, DD, WW */
  dayPathTemplate: string;
  weekPathTemplate: string;
  monthPathTemplate: string;
  yearPathTemplate: string;
  lifetimePath: string;
  /** Optional folder for Templater-style weekly notes matched by frontmatter (type: weekly, year, week). */
  weeklyNotesFolder: string;
  /** When true and weeklyNotesFolder is set, Day column reads/writes ## Day N - YYYY-MM-DD inside the weekly note. */
  useWeeklyNoteForDays: boolean;
  /** Heading inside weekly notes where weekly - [ ] goals live. */
  weeklyGoalsHeading: string;
  /** Heading inside weekly notes where weekly prose notes live. */
  weeklyNotesHeading: string;
  /** Optional Markdown heading to scope tasks for non-weekly notes. Empty = entire file. */
  taskSectionHeading: string;
  /** Show direct borderless inline notes editor under goals in each column */
  showInlineNotes: boolean;
  /** Show uncompleted tasks from yesterday inside Today's column */
  showYesterdayCatchup: boolean;
  /** Optional birth year (e.g. 1994) to show age in Year column and Lifetime progress */
  birthYear: number | null;
  /** Expected lifespan in years for Lifetime progress bar (used only when birthYear is set) */
  lifespanYears: number;
  /** Visible columns persisted across sessions */
  visibleHorizons: Record<HorizonKind, boolean>;
  /** Hide completed tasks toggle */
  hideCompleted: boolean;
}

export const DEFAULT_SETTINGS: TimeburnSettings = {
  dayPathTemplate: "Timeburn/Daily/YYYY-MM-DD.md",
  weekPathTemplate: "Timeburn/Weekly/YYYY-W[WW].md",
  monthPathTemplate: "Timeburn/Monthly/YYYY-MM.md",
  yearPathTemplate: "Timeburn/Yearly/YYYY.md",
  lifetimePath: "Timeburn/Lifetime.md",
  weeklyNotesFolder: "",
  useWeeklyNoteForDays: false,
  weeklyGoalsHeading: "# Weekly goals",
  weeklyNotesHeading: "# Weekly notes",
  taskSectionHeading: "",
  showInlineNotes: true,
  showYesterdayCatchup: true,
  birthYear: null,
  lifespanYears: 85,
  visibleHorizons: {
    day: true,
    week: true,
    month: true,
    year: true,
    lifetime: true,
  },
  hideCompleted: false,
};
