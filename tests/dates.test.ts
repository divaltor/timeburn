import { describe, expect, test } from "bun:test";
import {
  buildWeeklyNoteTemplate,
  createDefaultOffsets,
  extractWeeklyNoteTitle,
  formatPathTemplate,
  getHorizonMeta,
  getIsoWeekInfo,
  getIsoWeeksInYear,
  resolveHorizonPath,
} from "../src/dates";
import { DEFAULT_SETTINGS, type TimeburnSettings } from "../src/types";

describe("dates", () => {
  test("ISO week math handles 53-week years and year boundaries", () => {
    expect(getIsoWeeksInYear(2026)).toBe(53);
    const w53 = getIsoWeekInfo(new Date(2026, 11, 28, 12, 0, 0));
    expect(w53).toEqual({ isoYear: 2026, week: 53, weeksInYear: 53, dayOfWeek: 1 });

    const crossYear = getIsoWeekInfo(new Date(2025, 11, 29, 12, 0, 0));
    expect(crossYear.isoYear).toBe(2026);
    expect(crossYear.week).toBe(1);
    expect(crossYear.dayOfWeek).toBe(1);
  });

  test("formatPathTemplate supports both W[WW] and [W]WW templates", () => {
    const tokens = { year: 2026, month: 10, day: 12, week: 41 };
    expect(formatPathTemplate("Timeburn/Weekly/YYYY-W[WW].md", tokens)).toBe(
      "Timeburn/Weekly/2026-W41.md"
    );
    expect(formatPathTemplate("Periodic/YYYY-[W]WW", tokens)).toBe("Periodic/2026-W41.md");
    expect(formatPathTemplate("/Daily//YYYY-MM-DD.md", tokens)).toBe("Daily/2026-10-12.md");
  });

  test("resolveHorizonPath uses ISO year for week paths across year boundary", () => {
    const settings: TimeburnSettings = { ...DEFAULT_SETTINGS };
    const dec29_2025 = new Date(2025, 11, 29, 12, 0, 0);
    expect(resolveHorizonPath("week", settings, dec29_2025, 0)).toBe(
      "Timeburn/Weekly/2026-W01.md"
    );
    expect(resolveHorizonPath("day", settings, dec29_2025, 1)).toBe(
      "Timeburn/Daily/2025-12-30.md"
    );
    expect(resolveHorizonPath("month", settings, dec29_2025, 1)).toBe(
      "Timeburn/Monthly/2026-01.md"
    );
    expect(resolveHorizonPath("year", settings, dec29_2025, 1)).toBe(
      "Timeburn/Yearly/2026.md"
    );
    expect(resolveHorizonPath("lifetime", settings, dec29_2025, 0)).toBe(
      "Timeburn/Lifetime.md"
    );
  });

  test("getHorizonMeta computes labels, age, and progress", () => {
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

  test("weekly note template generation and custom title extraction", () => {
    expect(extractWeeklyNoteTitle("01 Personal/weekly notes/2026/53 Decisions.md", 53)).toBe(
      "Decisions"
    );
    expect(extractWeeklyNoteTitle("01 Personal/weekly notes/2026/52 Lost Love.md", 52)).toBe(
      "Lost Love"
    );
    expect(extractWeeklyNoteTitle("Timeburn/Weekly/2026-W53.md", 53)).toBeUndefined();
    expect(
      extractWeeklyNoteTitle("01 Personal/weekly notes/2026/53 Week 53.md", 53)
    ).toBeUndefined();

    const generated = buildWeeklyNoteTemplate(
      new Date(2026, 11, 28, 12, 0, 0),
      "# Weekly goals",
      "# Weekly notes"
    );
    expect(generated).toContain("type: weekly\nweek: 53\nyear: 2026");
    expect(generated).toContain("## Day 1 - 2026-12-28 - Monday");
    expect(generated).toContain("## Day 7 - 2027-01-03 - Sunday");
    expect(generated).toContain("# Weekly goals");
    expect(generated).toContain("# Weekly notes");
  });
});
