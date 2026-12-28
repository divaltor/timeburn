import { describe, expect, test } from "bun:test";
import {
  appendTask,
  deleteTaskAtLine,
  extractTags,
  moveTaskBetweenSectionsInFile,
  parseSectionNotes,
  parseTasks,
  reorderTaskInFile,
  splitTrailingTags,
  toggleTaskAtLine,
  updateSectionNotes,
  updateTaskAtLine,
} from "../src/markdown";

describe("markdown", () => {
  test("parseTasks skips frontmatter and code fences and supports Unicode tags", () => {
    const md = [
      "---",
      "date: 2026-10-12",
      "---",
      "",
      "- [ ] Получить страховку #эмиграция",
      "- [x] Отложить 2000€ #деньги #finance/saving",
      "```md",
      "- [ ] Not a real task inside code fence",
      "```",
      "* [ ] Call [[Alex]] about #work",
    ].join("\n");

    const tasks = parseTasks(md, "Daily/2026-10-12.md");
    expect(tasks).toHaveLength(3);
    expect(tasks[0].tags).toEqual(["#эмиграция"]);
    expect(tasks[0].completed).toBe(false);
    expect(tasks[1].completed).toBe(true);
    expect(tasks[1].tags).toEqual(["#деньги", "#finance/saving"]);
    expect(tasks[2].bullet).toBe("*");
    expect(tasks[2].tags).toEqual(["#work"]);
  });

  test("extractTags ignores URL anchors and pure numeric hashes", () => {
    expect(extractTags("Check https://example.com#anchor issue #123 and #valid-tag")).toEqual([
      "#valid-tag",
    ]);
  });

  test("splitTrailingTags separates trailing tags while preserving inline tags", () => {
    expect(splitTrailingTags("Отложить 2000€ #деньги #эмиграция")).toEqual({
      body: "Отложить 2000€",
      trailingTags: ["#деньги", "#эмиграция"],
    });
    expect(splitTrailingTags("Work on #obsidian plugin today")).toEqual({
      body: "Work on #obsidian plugin today",
      trailingTags: [],
    });
  });

  test("section scoping reads and appends only inside the configured heading", () => {
    const md = [
      "## Notes",
      "- [ ] Unrelated note task",
      "",
      "## Goals",
      "- [ ] Finish book",
      "",
      "## Summary",
      "- [ ] Reflection item",
    ].join("\n");

    const scoped = parseTasks(md, "test.md", "## Goals");
    expect(scoped).toHaveLength(1);
    expect(scoped[0].text).toBe("Finish book");

    const updated = appendTask(md, "New goal", "## Goals");
    const scopedAfter = parseTasks(updated, "test.md", "## Goals");
    expect(scopedAfter.map((t) => t.text)).toEqual(["Finish book", "New goal"]);
    expect(updated.indexOf("- [ ] New goal")).toBeLessThan(updated.indexOf("## Summary"));
  });

  test("unified weekly note separates Day 1..7 tasks, Day prose, Weekly goals, and Weekly notes", () => {
    const weekly = [
      "---",
      "type: weekly",
      "week: 53",
      "year: 2026",
      "---",
      "## Day 1 - 2026-12-28 - Monday",
      "- [ ] Build Timeburn view",
      "",
      "Good progress today.",
      "",
      "## Day 2 - 2026-12-29 - Tuesday",
      "- [ ] Tuesday item",
      "",
      "# Weekly notes",
      "",
      "What worked this week?",
    ].join("\n");

    const day1Tasks = parseTasks(weekly, "53 Decisions.md", { date: "2026-12-28" });
    expect(day1Tasks.map((t) => t.text)).toEqual(["Build Timeburn view"]);

    expect(parseSectionNotes(weekly, { date: "2026-12-28" })).toBe("Good progress today.");
    expect(parseSectionNotes(weekly, { heading: "# Weekly notes" })).toBe(
      "What worked this week?"
    );

    const withWeeklyGoal = appendTask(weekly, "Ship weekly support", {
      heading: "# Weekly goals",
      insertBeforeHeading: "# Weekly notes",
    });
    expect(withWeeklyGoal.indexOf("# Weekly goals")).toBeLessThan(
      withWeeklyGoal.indexOf("# Weekly notes")
    );
    expect(
      parseTasks(withWeeklyGoal, "53 Decisions.md", { heading: "# Weekly goals" }).map(
        (t) => t.text
      )
    ).toEqual(["Ship weekly support"]);

    const withEditedDayNotes = updateSectionNotes(
      withWeeklyGoal,
      "Updated Monday reflection.\nSecond line.",
      { date: "2026-12-28" }
    );
    expect(
      parseTasks(withEditedDayNotes, "53 Decisions.md", { date: "2026-12-28" }).map(
        (t) => t.text
      )
    ).toEqual(["Build Timeburn view"]);
    expect(parseSectionNotes(withEditedDayNotes, { date: "2026-12-28" })).toBe(
      "Updated Monday reflection.\nSecond line."
    );
    expect(
      parseTasks(withEditedDayNotes, "53 Decisions.md", { date: "2026-12-29" }).map(
        (t) => t.text
      )
    ).toEqual(["Tuesday item"]);

    const weeklyGoalTask = parseTasks(withEditedDayNotes, "53 Decisions.md", {
      heading: "# Weekly goals",
    })[0];
    const moved = moveTaskBetweenSectionsInFile(withEditedDayNotes, weeklyGoalTask.lineIndex, {
      date: "2026-12-28",
    });
    expect(parseTasks(moved, "53 Decisions.md", { heading: "# Weekly goals" })).toEqual([]);
    expect(
      parseTasks(moved, "53 Decisions.md", { date: "2026-12-28" }).map((t) => t.text)
    ).toEqual(["Build Timeburn view", "Ship weekly support"]);
    expect(parseSectionNotes(moved, { date: "2026-12-28" })).toBe(
      "Updated Monday reflection.\nSecond line."
    );
  });

  test("toggle, update, delete, and reorder preserve surrounding lines", () => {
    const md = ["# Day", "- [ ] First", "- [ ] Second", "- [ ] Third"].join("\n");

    const toggled = toggleTaskAtLine(md, 1);
    expect(toggled.split("\n")[1]).toBe("- [x] First");

    const edited = updateTaskAtLine(toggled, 1, "First edited");
    expect(edited.split("\n")[1]).toBe("- [x] First edited");

    const reordered = reorderTaskInFile(edited, 3, 1);
    expect(reordered.split("\n")).toEqual([
      "# Day",
      "- [ ] Third",
      "- [x] First edited",
      "- [ ] Second",
    ]);

    const deleted = deleteTaskAtLine(reordered, 2);
    expect(deleted.split("\n")).toEqual(["# Day", "- [ ] Third", "- [ ] Second"]);
  });
});
