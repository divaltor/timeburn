import { describe, expect, test } from "bun:test";
import {
  appendTask,
  deleteTaskAtLine,
  extractTags,
  indentTaskAtLine,
  insertSubtaskAfterLine,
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
  test("test_parse_tasks_skips_frontmatter_and_fences_when_extracting_unicode_tags", () => {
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

  test("test_extract_tags_ignores_anchors_and_numbers_when_parsing_inline_text", () => {
    expect(extractTags("Check https://example.com#anchor issue #123 and #valid-tag")).toEqual(["#valid-tag"]);
  });

  test("test_split_trailing_tags_separates_suffix_tags_when_inline_tags_present", () => {
    expect(splitTrailingTags("Отложить 2000€ #деньги #эмиграция")).toEqual({
      body: "Отложить 2000€",
      trailingTags: ["#деньги", "#эмиграция"],
    });
    expect(splitTrailingTags("Work on #obsidian plugin today")).toEqual({
      body: "Work on #obsidian plugin today",
      trailingTags: [],
    });
  });

  test("test_section_scoping_reads_and_appends_only_inside_target_heading_when_configured", () => {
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

  test("test_unified_weekly_note_isolates_day_and_weekly_sections_when_editing_and_moving", () => {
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
    expect(parseSectionNotes(weekly, { heading: "# Weekly notes" })).toBe("What worked this week?");

    const withWeeklyGoal = appendTask(weekly, "Ship weekly support", {
      heading: "# Weekly goals",
      insertBeforeHeading: "# Weekly notes",
    });

    expect(withWeeklyGoal.indexOf("# Weekly goals")).toBeLessThan(withWeeklyGoal.indexOf("# Weekly notes"));
    expect(parseTasks(withWeeklyGoal, "53 Decisions.md", { heading: "# Weekly goals" }).map((t) => t.text)).toEqual([
      "Ship weekly support",
    ]);

    const withEditedDayNotes = updateSectionNotes(withWeeklyGoal, "Updated Monday reflection.\nSecond line.", {
      date: "2026-12-28",
    });

    expect(parseTasks(withEditedDayNotes, "53 Decisions.md", { date: "2026-12-28" }).map((t) => t.text)).toEqual([
      "Build Timeburn view",
    ]);
    expect(parseSectionNotes(withEditedDayNotes, { date: "2026-12-28" })).toBe(
      "Updated Monday reflection.\nSecond line.",
    );
    expect(parseTasks(withEditedDayNotes, "53 Decisions.md", { date: "2026-12-29" }).map((t) => t.text)).toEqual([
      "Tuesday item",
    ]);

    const [weeklyGoalTask] = parseTasks(withEditedDayNotes, "53 Decisions.md", {
      heading: "# Weekly goals",
    });

    const moved = moveTaskBetweenSectionsInFile(withEditedDayNotes, weeklyGoalTask.lineIndex, {
      date: "2026-12-28",
    });

    expect(parseTasks(moved, "53 Decisions.md", { heading: "# Weekly goals" })).toEqual([]);
    expect(parseTasks(moved, "53 Decisions.md", { date: "2026-12-28" }).map((t) => t.text)).toEqual([
      "Build Timeburn view",
      "Ship weekly support",
    ]);
    expect(parseSectionNotes(moved, { date: "2026-12-28" })).toBe("Updated Monday reflection.\nSecond line.");
  });

  test("test_task_mutations_preserve_surrounding_lines_when_toggling_editing_deleting_and_reordering", () => {
    const md = ["# Day", "- [ ] First", "- [ ] Second", "- [ ] Third"].join("\n");

    const toggled = toggleTaskAtLine(md, 1);
    expect(toggled.split("\n")[1]).toBe("- [x] First");

    const edited = updateTaskAtLine(toggled, 1, "First edited");
    expect(edited.split("\n")[1]).toBe("- [x] First edited");

    const reordered = reorderTaskInFile(edited, 3, 1);
    expect(reordered.split("\n")).toEqual(["# Day", "- [ ] Third", "- [x] First edited", "- [ ] Second"]);

    const deleted = deleteTaskAtLine(reordered, 2);
    expect(deleted.split("\n")).toEqual(["# Day", "- [ ] Third", "- [ ] Second"]);
  });

  test("test_nested_subtasks_parse_depth_and_support_indent_outdent_and_insert_when_indented", () => {
    const md = [
      "- [x] Parent A",
      "  - [x] Child A1",
      "- [ ] Parent B",
      "\t- [ ] Child B1",
      "\t\t- [ ] Grandchild B1a",
      "- [ ] Parent C",
    ].join("\n");

    const parsed = parseTasks(md, "Daily/2026-12-29.md");
    expect(parsed.map((t) => [t.text, t.depth])).toEqual([
      ["Parent A", 0],
      ["Child A1", 1],
      ["Parent B", 0],
      ["Child B1", 1],
      ["Grandchild B1a", 2],
      ["Parent C", 0],
    ]);

    const { content: withChild, insertedLineIndex } = insertSubtaskAfterLine(md, 0, "Child A2");
    expect(insertedLineIndex).toBe(2);
    expect(withChild.split("\n")[2]).toBe("  - [ ] Child A2");

    const indented = indentTaskAtLine(withChild, 6, 1);
    expect(indented.split("\n")[6]).toBe("\t- [ ] Parent C");

    const outdented = indentTaskAtLine(indented, 6, -1);
    expect(outdented.split("\n")[6]).toBe("- [ ] Parent C");
  });
});
