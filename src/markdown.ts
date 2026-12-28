import type { SectionTarget, TimeburnTask } from "./types";

const TASK_LINE_RE = /^(\s*)([-*+])\s+\[([ xX])\](?:\s+(.*))?$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})/;

/**
 * Matches Obsidian-style tags with full Unicode support (e.g. #work, #planning, #dev/obsidian).
 * Requires start-of-string or whitespace before `#`, and at least one non-digit character.
 */
const TAG_RE = /(?:^|\s)(#[\p{L}\p{N}_/-]*[\p{L}_-][\p{L}\p{N}_/-]*)/gu;

export interface SectionRange {
  startLine: number;
  endLine: number;
  found: boolean;
  headingLine?: number;
}

export type SectionSpec = string | SectionTarget | undefined;

export function normalizeSectionTarget(spec: SectionSpec): SectionTarget | undefined {
  if (!spec) return undefined;
  if (typeof spec === "string") {
    const trimmed = spec.trim();
    return trimmed ? { heading: trimmed } : undefined;
  }
  const heading = spec.heading?.trim();
  const date = spec.date?.trim();
  if (!heading && !date) return undefined;
  return {
    heading: heading || undefined,
    date: date || undefined,
    insertBeforeHeading: spec.insertBeforeHeading?.trim() || undefined,
  };
}

export function sectionTargetsEqual(a?: SectionTarget, b?: SectionTarget): boolean {
  const na = normalizeSectionTarget(a);
  const nb = normalizeSectionTarget(b);
  return na?.heading?.toLowerCase() === nb?.heading?.toLowerCase() && na?.date === nb?.date;
}

export function extractTags(text: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  TAG_RE.lastIndex = 0;

  let match = TAG_RE.exec(text);
  while (match !== null) {
    const tag = match[1];
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
    match = TAG_RE.exec(text);
  }
  return tags;
}

/**
 * Splits trailing tags off the end of a task string so they can be rendered
 * cleanly on a secondary muted line, while keeping inline tags untouched.
 */
export function splitTrailingTags(text: string): {
  body: string;
  trailingTags: string[];
} {
  const trimmed = text.trimEnd();
  const tokens = trimmed.split(/\s+/);
  const trailing: string[] = [];

  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (/^#[\p{L}\p{N}_/-]*[\p{L}_-][\p{L}\p{N}_/-]*$/u.test(last)) {
      const popped = tokens.pop();
      if (popped) trailing.unshift(popped);
    } else {
      break;
    }
  }

  return {
    body: tokens.join(" "),
    trailingTags: trailing,
  };
}

function parseHeadingSpec(spec: string): { level: number | null; text: string } | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const match = HEADING_RE.exec(trimmed);
  if (match) {
    return { level: match[1].length, text: match[2].trim().toLowerCase() };
  }
  return { level: null, text: trimmed.toLowerCase() };
}

function formatHeadingText(heading: string, defaultPrefix = "##"): string {
  const trimmed = heading.trim();
  return trimmed.startsWith("#") ? trimmed : `${defaultPrefix} ${trimmed}`;
}

function getFrontmatterEndLine(lines: string[]): number {
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return 0;
  }
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "---" || trimmed === "...") {
      return i + 1;
    }
  }
  return 0;
}

export function findSectionRange(lines: string[], sectionSpec?: SectionSpec): SectionRange {
  const startAfterFrontmatter = getFrontmatterEndLine(lines);
  const target = normalizeSectionTarget(sectionSpec);

  if (!target) {
    return { startLine: startAfterFrontmatter, endLine: lines.length, found: true };
  }

  const headingSpec = target.heading ? parseHeadingSpec(target.heading) : null;
  const dateToken = target.date;

  let inFence = false;
  let fenceChar = "";
  let sectionStart = -1;
  let headingLine = -1;
  let sectionLevel = 6;

  for (let i = startAfterFrontmatter; i < lines.length; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const char = fence[2][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const heading = HEADING_RE.exec(line);
    if (!heading) continue;

    const level = heading[1].length;
    const text = heading[2].trim();

    if (sectionStart === -1) {
      let matched = false;
      if (dateToken) {
        matched = text.includes(dateToken);
      } else if (headingSpec) {
        const levelMatches = headingSpec.level === null || headingSpec.level === level;
        matched = levelMatches && text.toLowerCase() === headingSpec.text;
      }
      if (matched) {
        headingLine = i;
        sectionStart = i + 1;
        sectionLevel = level;
      }
    } else if (level <= sectionLevel) {
      return { startLine: sectionStart, endLine: i, found: true, headingLine };
    }
  }

  if (sectionStart !== -1) {
    return { startLine: sectionStart, endLine: lines.length, found: true, headingLine };
  }

  return { startLine: lines.length, endLine: lines.length, found: false };
}

export function parseTasks(
  content: string,
  filePath: string,
  sectionSpec?: SectionSpec
): TimeburnTask[] {
  const lines = content.split(/\r?\n/);
  const range = findSectionRange(lines, sectionSpec);
  if (!range.found) return [];

  const tasks: TimeburnTask[] = [];
  let inFence = false;
  let fenceChar = "";

  for (let i = range.startLine; i < range.endLine; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const char = fence[2][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const match = TASK_LINE_RE.exec(line);
    if (!match) continue;

    const indent = match[1];
    const bullet = match[2];
    const completed = match[3].toLowerCase() === "x";
    const text = (match[4] ?? "").trim();

    tasks.push({
      id: `${filePath}:${i}`,
      filePath,
      lineIndex: i,
      completed,
      text,
      indent,
      bullet,
      tags: extractTags(text),
    });
  }

  return tasks;
}

/**
 * Extracts non-task prose lines inside a section (preserving code blocks and blank lines
 * between paragraphs, while trimming outer blank lines).
 */
export function parseSectionNotes(content: string, sectionSpec?: SectionSpec): string {
  if (!content) return "";
  const lines = content.split(/\r?\n/);
  const range = findSectionRange(lines, sectionSpec);
  if (!range.found) return "";

  const proseLines: string[] = [];
  let inFence = false;
  let fenceChar = "";

  for (let i = range.startLine; i < range.endLine; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const char = fence[2][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
      proseLines.push(line);
      continue;
    }
    if (!inFence && TASK_LINE_RE.test(line)) {
      continue;
    }
    proseLines.push(line);
  }

  while (proseLines.length > 0 && proseLines[0].trim() === "") {
    proseLines.shift();
  }
  while (proseLines.length > 0 && proseLines[proseLines.length - 1].trim() === "") {
    proseLines.pop();
  }

  return proseLines.join("\n");
}

function detectLineEnding(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

export function formatTaskLine(
  text: string,
  completed = false,
  indent = "",
  bullet = "-"
): string {
  const mark = completed ? "x" : " ";
  const cleanText = text.replace(/\r?\n/g, " ").trim();
  return `${indent}${bullet} [${mark}] ${cleanText}`;
}

export function toggleTaskAtLine(content: string, lineIndex: number): string {
  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const match = TASK_LINE_RE.exec(lines[lineIndex]);
  if (!match) return content;

  const nextCompleted = match[3].toLowerCase() !== "x";
  lines[lineIndex] = formatTaskLine(match[4] ?? "", nextCompleted, match[1], match[2]);
  return lines.join(eol);
}

export function updateTaskAtLine(content: string, lineIndex: number, newText: string): string {
  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const match = TASK_LINE_RE.exec(lines[lineIndex]);
  if (!match) return content;

  const completed = match[3].toLowerCase() === "x";
  lines[lineIndex] = formatTaskLine(newText, completed, match[1], match[2]);
  return lines.join(eol);
}

export function deleteTaskAtLine(content: string, lineIndex: number): string {
  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  lines.splice(lineIndex, 1);
  return lines.join(eol);
}

function findInsertionPointForNewSection(
  lines: string[],
  insertBeforeHeading?: string
): number {
  if (insertBeforeHeading) {
    const beforeRange = findSectionRange(lines, { heading: insertBeforeHeading });
    if (beforeRange.found && beforeRange.headingLine !== undefined) {
      return beforeRange.headingLine;
    }
  }
  return lines.length;
}

/**
 * Finds the cleanest line index to insert a new task inside an existing section:
 * right after the last task line (so tasks stay grouped above any free-form prose),
 * or at the start of the section if no tasks exist yet.
 */
function findTaskInsertIndexInSection(lines: string[], range: SectionRange): number {
  let inFence = false;
  let fenceChar = "";
  let lastTaskLine = -1;
  let firstContentLine = -1;

  for (let i = range.startLine; i < range.endLine; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const char = fence[2][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
      if (firstContentLine === -1) firstContentLine = i;
      continue;
    }
    if (inFence) continue;

    if (TASK_LINE_RE.test(line)) {
      lastTaskLine = i;
    }
    if (firstContentLine === -1 && line.trim() !== "") {
      firstContentLine = i;
    }
  }

  if (lastTaskLine !== -1) {
    return lastTaskLine + 1;
  }
  if (firstContentLine !== -1) {
    return firstContentLine;
  }
  let insertAt = range.endLine;
  while (insertAt > range.startLine && lines[insertAt - 1].trim() === "") {
    insertAt--;
  }
  return insertAt;
}

export function appendTask(
  content: string,
  text: string,
  sectionSpec?: SectionSpec,
  completed = false
): string {
  const taskLine = formatTaskLine(text, completed);
  const target = normalizeSectionTarget(sectionSpec);

  if (!content.trim()) {
    if (target?.heading) {
      const heading = formatHeadingText(target.heading);
      return `${heading}\n\n${taskLine}\n`;
    }
    if (target?.date) {
      return `## ${target.date}\n\n${taskLine}\n`;
    }
    return `${taskLine}\n`;
  }

  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);

  if (!target) {
    const range = findSectionRange(lines);
    const insertAt = findTaskInsertIndexInSection(lines, range);
    const nextLineIsProse =
      insertAt < lines.length &&
      lines[insertAt].trim() !== "" &&
      !TASK_LINE_RE.test(lines[insertAt]);
    if (nextLineIsProse) {
      lines.splice(insertAt, 0, taskLine, "");
    } else {
      lines.splice(insertAt, 0, taskLine);
    }
    return lines.join(eol);
  }

  const range = findSectionRange(lines, target);
  if (range.found) {
    const insertAt = findTaskInsertIndexInSection(lines, range);
    const nextLineIsProse =
      insertAt < range.endLine &&
      lines[insertAt].trim() !== "" &&
      !TASK_LINE_RE.test(lines[insertAt]);
    if (nextLineIsProse) {
      lines.splice(insertAt, 0, taskLine, "");
    } else {
      lines.splice(insertAt, 0, taskLine);
    }
    return lines.join(eol);
  }

  const heading = target.heading ? formatHeadingText(target.heading) : `## ${target.date}`;
  const anchorIndex = findInsertionPointForNewSection(lines, target.insertBeforeHeading);

  if (anchorIndex < lines.length) {
    const prefix = anchorIndex > 0 && lines[anchorIndex - 1].trim() !== "" ? [""] : [];
    lines.splice(anchorIndex, 0, ...prefix, heading, taskLine, "");
    return lines.join(eol);
  }

  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }
  lines.push("", heading, taskLine, "");
  return lines.join(eol);
}

/**
 * Updates only the non-task prose inside a section while preserving all `- [ ]` task lines
 * and every other section in the note untouched.
 */
export function updateSectionNotes(
  content: string,
  newNotes: string,
  sectionSpec?: SectionSpec
): string {
  const trimmedNotes = newNotes.replace(/\r\n/g, "\n").trim();
  const target = normalizeSectionTarget(sectionSpec);

  if (!content.trim()) {
    if (!trimmedNotes) return content;
    if (target?.heading) {
      return `${formatHeadingText(target.heading)}\n\n${trimmedNotes}\n`;
    }
    if (target?.date) {
      return `## ${target.date}\n\n${trimmedNotes}\n`;
    }
    return `${trimmedNotes}\n`;
  }

  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  const range = findSectionRange(lines, target);

  if (!range.found && target) {
    if (!trimmedNotes) return content;
    const heading = target.heading ? formatHeadingText(target.heading) : `## ${target.date}`;
    const anchorIndex = findInsertionPointForNewSection(lines, target.insertBeforeHeading);
    const noteLines = trimmedNotes.split("\n");
    if (anchorIndex < lines.length) {
      const prefix = anchorIndex > 0 && lines[anchorIndex - 1].trim() !== "" ? [""] : [];
      lines.splice(anchorIndex, 0, ...prefix, heading, "", ...noteLines, "");
      return lines.join(eol);
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
    lines.push("", heading, "", ...noteLines, "");
    return lines.join(eol);
  }

  const keptTasks: string[] = [];
  let inFence = false;
  let fenceChar = "";
  for (let i = range.startLine; i < range.endLine; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const char = fence[2][0];
      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
      continue;
    }
    if (!inFence && TASK_LINE_RE.test(line)) {
      keptTasks.push(line);
    }
  }

  const rebuiltSection: string[] = [];
  if (keptTasks.length > 0) {
    rebuiltSection.push(...keptTasks);
  }
  if (trimmedNotes) {
    if (rebuiltSection.length > 0) {
      rebuiltSection.push("");
    }
    rebuiltSection.push(...trimmedNotes.split("\n"));
  }

  const hasFollowingSection = range.endLine < lines.length;
  if (hasFollowingSection) {
    rebuiltSection.push("");
  }

  lines.splice(range.startLine, range.endLine - range.startLine, ...rebuiltSection);
  return lines.join(eol);
}

export function insertTaskAtLine(
  content: string,
  text: string,
  targetLineIndex: number,
  completed = false
): string {
  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  const clamped = Math.max(0, Math.min(lines.length, targetLineIndex));
  lines.splice(clamped, 0, formatTaskLine(text, completed));
  return lines.join(eol);
}

export function reorderTaskInFile(
  content: string,
  fromLineIndex: number,
  targetLineIndex: number
): string {
  if (fromLineIndex === targetLineIndex) return content;

  const eol = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  if (fromLineIndex < 0 || fromLineIndex >= lines.length) return content;

  const [moved] = lines.splice(fromLineIndex, 1);
  const adjustedTarget =
    fromLineIndex < targetLineIndex ? targetLineIndex - 1 : targetLineIndex;
  const clamped = Math.max(0, Math.min(lines.length, adjustedTarget));
  lines.splice(clamped, 0, moved);
  return lines.join(eol);
}

/**
 * Atomically moves a task line from one section to another inside the same Markdown file.
 */
export function moveTaskBetweenSectionsInFile(
  content: string,
  fromLineIndex: number,
  toSection?: SectionSpec,
  targetLineIndex?: number
): string {
  const lines = content.split(/\r?\n/);
  if (fromLineIndex < 0 || fromLineIndex >= lines.length) return content;

  const match = TASK_LINE_RE.exec(lines[fromLineIndex]);
  if (!match) return content;

  const completed = match[3].toLowerCase() === "x";
  const text = (match[4] ?? "").trim();

  if (targetLineIndex !== undefined) {
    return reorderTaskInFile(content, fromLineIndex, targetLineIndex);
  }

  const withoutSource = deleteTaskAtLine(content, fromLineIndex);
  return appendTask(withoutSource, text, toSection, completed);
}
