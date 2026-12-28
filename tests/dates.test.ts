import { describe, expect, test } from "bun:test";
import {
  buildWeeklyNoteTemplate,
  createDefaultOffsets,
  extractWeeklyNoteTitle,
  formatPathTemplate,
  getHorizonMeta,
  getIsoWeekInfo,
  getIsoWeeksInYear,
  getTimelineModel,
  resolveHorizonPath,
} from "../src/dates";
import { DEFAULT_SETTINGS } from "../src/types";
import type { TimeburnSettings } from "../src/types";

describe("dates", () => {
  test("test_iso_week_math_handles_53_week_years_when_crossing_year_boundaries", () => {
    expect(getIsoWeeksInYear(2026)).toBe(53);
    const w53 = getIsoWeekInfo(new Date(2026, 11, 28, 12, 0, 0));
    expect(w53).toEqual({ isoYear: 2026, week: 53, weeksInYear: 53, dayOfWeek: 1 });

    const crossYear = getIsoWeekInfo(new Date(2025, 11, 29, 12, 0, 0));
    expect(crossYear.isoYear).toBe(2026);
    expect(crossYear.week).toBe(1);
    expect(crossYear.dayOfWeek).toBe(1);
  });

  test("test_format_path_template_expands_tokens_when_using_bracket_escapes", () => {
    const tokens = { year: 2026, month: 10, day: 12, week: 41 };
    expect(formatPathTemplate("Timeburn/Weekly/YYYY-W[WW].md", tokens)).toBe("Timeburn/Weekly/2026-W41.md");
    expect(formatPathTemplate("Periodic/YYYY-[W]WW", tokens)).toBe("Periodic/2026-W41.md");
    expect(formatPathTemplate("/Daily//YYYY-MM-DD.md", tokens)).toBe("Daily/2026-10-12.md");
  });

  test("test_resolve_horizon_path_uses_iso_year_when_week_crosses_year_boundary", () => {
    const settings: TimeburnSettings = { ...DEFAULT_SETTINGS };
    const dec292025 = new Date(2025, 11, 29, 12, 0, 0);
    expect(resolveHorizonPath("week", settings, dec292025, 0)).toBe("Timeburn/Weekly/2026-W01.md");
    expect(resolveHorizonPath("day", settings, dec292025, 1)).toBe("Timeburn/Daily/2025-12-30.md");
    expect(resolveHorizonPath("month", settings, dec292025, 1)).toBe("Timeburn/Monthly/2026-01.md");
    expect(resolveHorizonPath("year", settings, dec292025, 1)).toBe("Timeburn/Yearly/2026.md");
    expect(resolveHorizonPath("lifetime", settings, dec292025, 0)).toBe("Timeburn/Lifetime.md");
  });

  test("test_get_horizon_meta_computes_labels_age_and_progress_when_birth_year_set", () => {
    const now = new Date(2026, 9, 12, 14, 15, 0);
    const offsets = createDefaultOffsets();

    const settings: TimeburnSettings = {
      ...DEFAULT_SETTINGS,
      birthYear: 1994,
      lifespanYears: 80,
    };

    const dayMeta = getHorizonMeta("day", now, offsets, settings, 0, "en-GB");
    expect(dayMeta.title).toBe("Today");
    expect(dayMeta.nextTitle).toBe("Tomorrow");
    expect(dayMeta.progress).toBeGreaterThan(0.5);
    expect(dayMeta.progress).toBeLessThan(0.7);

    const yearMeta = getHorizonMeta("year", now, offsets, settings, 0, "en-GB");
    expect(yearMeta.subtitle).toBe("2026 · 32 years");
    expect(yearMeta.nextSubtitle).toBe("2027 · 33 years");

    const lifeMeta = getHorizonMeta("lifetime", now, offsets, settings, 0, "en-GB");
    expect(lifeMeta.subtitle).toBe("32 of 80 years");
    expect(lifeMeta.progress).toBeGreaterThan(0.4);
    expect(lifeMeta.progress).toBeLessThan(0.42);
  });

  test("test_weekly_note_template_and_title_extraction_when_using_custom_titles", () => {
    expect(extractWeeklyNoteTitle("01 Personal/weekly notes/2026/53 Decisions.md", 53)).toBe("Decisions");
    expect(extractWeeklyNoteTitle("01 Personal/weekly notes/2026/52 Lost Love.md", 52)).toBe("Lost Love");
    expect(extractWeeklyNoteTitle("Timeburn/Weekly/2026-W53.md", 53)).toBeUndefined();
    expect(extractWeeklyNoteTitle("01 Personal/weekly notes/2026/53 Week 53.md", 53)).toBeUndefined();

    const generated = buildWeeklyNoteTemplate(new Date(2026, 11, 28, 12, 0, 0), "# Weekly goals", "# Weekly notes");
    expect(generated).toContain("type: weekly\nweek: 53\nyear: 2026");
    expect(generated).toContain("## Day 1 - 2026-12-28 - Monday");
    expect(generated).toContain("## Day 7 - 2027-01-03 - Sunday");
    expect(generated).toContain("# Weekly goals");
    expect(generated).toContain("# Weekly notes");
  });

  test("test_get_timeline_model_splits_segments_and_remaining_dots_when_computing_horizons", () => {
    const oct12 = new Date(2026, 9, 12, 15, 0, 0);
    const settings: TimeburnSettings = { ...DEFAULT_SETTINGS, birthYear: 1994, lifespanYears: 80 };

    const day = getTimelineModel("day", oct12, 0, settings);
    expect(day.variant).toBe("segments");

    if (day.variant === "segments") {
      expect(day.segments).toHaveLength(4);
      expect(day.segments.map((s) => s.state)).toEqual(["past", "past", "current", "future"]);
      expect(day.segments[2].fill).toBeCloseTo(0.5, 4);
    }

    const week = getTimelineModel("week", oct12, 0, settings);
    expect(week.variant).toBe("segments");

    if (week.variant === "segments") {
      expect(week.segments).toHaveLength(7);
      expect(week.segments[0].state).toBe("current");
      expect(week.segments[0].fill).toBeCloseTo(15 / 24, 4);
      expect(week.segments[1].state).toBe("future");
    }

    const month = getTimelineModel("month", oct12, 0, settings);
    expect(month.variant).toBe("bar-dots");

    if (month.variant === "bar-dots") {
      expect(month.totalUnits).toBe(31);
      expect(month.remainingDots).toBe(19);
      expect(month.elapsedUnits + month.currentGapUnits + month.remainingDots).toBeCloseTo(31, 6);
    }

    const year = getTimelineModel("year", oct12, 0, settings);
    expect(year.variant).toBe("bar-dots");

    if (year.variant === "bar-dots") {
      expect(year.totalUnits).toBe(12);
      expect(year.remainingDots).toBe(2);
      expect(year.elapsedUnits + year.currentGapUnits + year.remainingDots).toBeCloseTo(12, 6);
    }

    const futureMonth = getTimelineModel("month", oct12, 1, settings);
    expect(futureMonth.variant).toBe("bar-dots");

    if (futureMonth.variant === "bar-dots") {
      expect(futureMonth.elapsedUnits).toBe(0);
      expect(futureMonth.remainingDots).toBe(30);
    }

    const lifetime = getTimelineModel("lifetime", oct12, 0, settings);
    expect(lifetime.variant).toBe("continuous");
  });
});
