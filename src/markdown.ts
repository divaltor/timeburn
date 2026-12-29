import { isTaskCompleted } from "./task-status";
import type { SectionTarget, TimeburnTask } from "./types";

const TASK_LINE_RE = /^(?<indent>[ \t]*)(?<bullet>[-*+])[ \t]+\[(?<mark>[^\]\r\n])\](?<rest>.*)$/u;
const HEADING_RE = /^(?<hashes>#{1,6})[ \t]+(?<title>\S.*)$/u;
const FENCE_RE = /^[ \t]*(?<fence>`{3,}|~{3,})/u;
const TAG_BODY_RE = /^#[\p{L}\p{N}_/-]+$/u;
const TAG_HAS_WORD_RE = /[\p{L}_-]/u;
const INLINE_TAG_RE = /(?:^|\s)(?<tag>#[\p{L}\p{N}_/-]+)/gu;

function isTaskLine(line: string): boolean {
  const rest = TASK_LINE_RE.exec(line)?.groups?.rest;

  return rest !== undefined && (rest.length === 0 || rest.startsWith(" ") || rest.startsWith("\t"));
}

export interface SectionRange {
  startLine: number;
  endLine: number;
  found: boolean;
  headingLine?: number;
}

export type SectionSpec = string | SectionTarget | undefined;

export function normalizeSectionTarget(spec: SectionSpec): SectionTarget | undefined {
  if (spec === undefined) return undefined;

  if (typeof spec === "string") {
    const trimmed = spec.trim();

    return trimmed.length > 0 ? { heading: trimmed } : undefined;
  }

  const heading = spec.heading?.trim() ?? "";
  const date = spec.date?.trim() ?? "";

  if (heading.length === 0 && date.length === 0) return undefined;

  const beforeHeading = spec.insertBeforeHeading?.trim() ?? "";

  return {
    heading: heading.length > 0 ? heading : undefined,
    date: date.length > 0 ? date : undefined,
    insertBeforeHeading: beforeHeading.length > 0 ? beforeHeading : undefined,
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

  for (const match of text.matchAll(INLINE_TAG_RE)) {
    const tag = match.groups?.tag;

    if (tag !== undefined && TAG_HAS_WORD_RE.test(tag)) {
      const key = tag.toLowerCase();

      if (!seen.has(key)) {
        seen.add(key);
        tags.push(tag);
      }
    }
  }

  return tags;
}

export function splitTrailingTags(text: string): {
  body: string;
  trailingTags: string[];
} {
  const tokens = text.trimEnd().split(/\s+/u);
  const trailing: string[] = [];

  while (tokens.length > 1) {
    const last = tokens.at(-1);

    if (last !== undefined && TAG_BODY_RE.test(last) && TAG_HAS_WORD_RE.test(last)) {
      const popped = tokens.pop();

      if (popped !== undefined) trailing.unshift(popped);
    } else {
      break;
    }
  }

  return {
    body: tokens.join(" "),
    trailingTags: trailing,
  };
}

function stripTrailingHashes(title: string): string {
  let end = title.length;

  while (end > 0 && title[end - 1] === "#") end--;

  return title.slice(0, end).trim();
}

function parseHeadingLine(line: string): { level: number; text: string } | null {
  const match = HEADING_RE.exec(line);

  if (match?.groups === undefined) return null;

  return {
    level: match.groups.hashes.length,
    text: stripTrailingHashes(match.groups.title),
  };
}

function parseHeadingSpec(spec: string): { level: number | null; text: string } | null {
  const trimmed = spec.trim();

  if (trimmed.length === 0) return null;

  const parsed = parseHeadingLine(trimmed);

  if (parsed !== null) {
    return { level: parsed.level, text: parsed.text.toLowerCase() };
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

function iterateLinesWithFences(
  lines: string[],
  start: number,
  end: number,
  visitor: (line: string, index: number, inFence: boolean, stop: () => void) => void,
): void {
  let inFence = false;
  let fenceChar = "";
  let stopped = false;

  const stop = (): void => {
    stopped = true;
  };

  for (let i = start; i < end; i++) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line)?.groups?.fence;

    if (fence !== undefined) {
      const [char] = fence;

      if (!inFence) {
        inFence = true;
        fenceChar = char;
      } else if (char === fenceChar) {
        inFence = false;
      }
    }

    visitor(line, i, fence !== undefined || inFence, stop);

    if (stopped) break;
  }
}

function matchesHeadingTarget(
  heading: { level: number; text: string },
  dateToken: string | undefined,
  headingSpec: { level: number | null; text: string } | null,
): boolean {
  if (dateToken !== undefined) {
    return heading.text.includes(dateToken);
  }

  if (headingSpec !== null) {
    const levelMatches = headingSpec.level === null || headingSpec.level === heading.level;

    return levelMatches && heading.text.toLowerCase() === headingSpec.text;
  }

  return false;
}

export function findSectionRange(lines: string[], sectionSpec?: SectionSpec): SectionRange {
  const startAfterFrontmatter = getFrontmatterEndLine(lines);
  const target = normalizeSectionTarget(sectionSpec);

  if (target === undefined) {
    return { startLine: startAfterFrontmatter, endLine: lines.length, found: true };
  }

  const headingSpec = target.heading === undefined ? null : parseHeadingSpec(target.heading);
  let sectionStart = -1;
  let headingLine = -1;
  let sectionEnd = lines.length;
  let sectionLevel = 6;

  iterateLinesWithFences(lines, startAfterFrontmatter, lines.length, (line, i, inFence, stop) => {
    if (inFence) return;

    const heading = parseHeadingLine(line);

    if (heading === null) return;

    if (sectionStart === -1) {
      if (matchesHeadingTarget(heading, target.date, headingSpec)) {
        headingLine = i;
        sectionStart = i + 1;
        sectionLevel = heading.level;
      }

      return;
    }

    if (heading.level <= sectionLevel) {
      sectionEnd = i;
      stop();
    }
  });

  if (sectionStart !== -1) {
    return { startLine: sectionStart, endLine: sectionEnd, found: true, headingLine };
  }

  return { startLine: lines.length, endLine: lines.length, found: false };
}

function parseTaskMatch(line: string): {
  indent: string;
  bullet: string;
  status: string;
  completed: boolean;
  text: string;
} | null {
  const groups = TASK_LINE_RE.exec(line)?.groups;

  if (groups === undefined) return null;

  const { rest } = groups;

  if (rest.length > 0 && !rest.startsWith(" ") && !rest.startsWith("\t")) {
    return null;
  }

  const status = groups.mark;

  return {
    indent: groups.indent,
    bullet: groups.bullet,
    status,
    completed: isTaskCompleted(status),
    text: rest.trim(),
  };
}

function indentVisualWidth(indent: string): number {
  let width = 0;

  for (const ch of indent) {
    width += ch === "\t" ? 4 : 1;
  }

  return width;
}

export function parseTasks(content: string, filePath: string, sectionSpec?: SectionSpec): TimeburnTask[] {
  const lines = content.split(/\r?\n/u);
  const range = findSectionRange(lines, sectionSpec);

  if (!range.found) return [];

  const tasks: TimeburnTask[] = [];
  const indentStack: number[] = [];

  iterateLinesWithFences(lines, range.startLine, range.endLine, (line, i, inFence) => {
    if (inFence) return;

    const parsed = parseTaskMatch(line);

    if (parsed !== null) {
      const width = indentVisualWidth(parsed.indent);

      while (indentStack.length > 0 && (indentStack.at(-1) ?? 0) >= width) {
        indentStack.pop();
      }

      const depth = indentStack.length;
      indentStack.push(width);

      tasks.push({
        id: `${filePath}:${i}`,
        filePath,
        lineIndex: i,
        status: parsed.status,
        completed: parsed.completed,
        text: parsed.text,
        indent: parsed.indent,
        depth,
        bullet: parsed.bullet,
        tags: extractTags(parsed.text),
      });
    }
  });

  return tasks;
}

export function parseSectionNotes(content: string, sectionSpec?: SectionSpec): string {
  if (content.length === 0) return "";

  const lines = content.split(/\r?\n/u);
  const range = findSectionRange(lines, sectionSpec);

  if (!range.found) return "";

  const proseLines: string[] = [];
  iterateLinesWithFences(lines, range.startLine, range.endLine, (line, _i, inFence) => {
    if (inFence || !isTaskLine(line)) {
      proseLines.push(line);
    }
  });

  while (proseLines.length > 0 && proseLines[0].trim().length === 0) {
    proseLines.shift();
  }

  while (proseLines.length > 0 && (proseLines.at(-1)?.trim().length ?? 0) === 0) {
    proseLines.pop();
  }

  return proseLines.join("\n");
}

function normalizeTaskMark(statusOrCompleted: string | boolean): string {
  if (typeof statusOrCompleted === "boolean") {
    return statusOrCompleted ? "x" : " ";
  }

  return statusOrCompleted.length === 1 && statusOrCompleted !== "]" ? statusOrCompleted : " ";
}

export function formatTaskLine(
  text: string,
  statusOrCompleted: string | boolean = " ",
  indent = "",
  bullet = "-",
): string {
  const mark = normalizeTaskMark(statusOrCompleted);
  const cleanText = text.replaceAll(/\r?\n/gu, " ").trim();

  return `${indent}${bullet} [${mark}] ${cleanText}`;
}

export function toggleTaskAtLine(content: string, lineIndex: number): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const parsed = parseTaskMatch(lines[lineIndex]);

  if (parsed === null) return content;

  const nextStatus = parsed.completed ? " " : "x";
  lines[lineIndex] = formatTaskLine(parsed.text, nextStatus, parsed.indent, parsed.bullet);

  return lines.join(eol);
}

export function setTaskStatusAtLine(content: string, lineIndex: number, status: string): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const parsed = parseTaskMatch(lines[lineIndex]);

  if (parsed === null) return content;

  lines[lineIndex] = formatTaskLine(parsed.text, status, parsed.indent, parsed.bullet);

  return lines.join(eol);
}

export function updateTaskAtLine(content: string, lineIndex: number, newText: string): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const parsed = parseTaskMatch(lines[lineIndex]);

  if (parsed === null) return content;

  lines[lineIndex] = formatTaskLine(newText, parsed.status, parsed.indent, parsed.bullet);

  return lines.join(eol);
}

export function deleteTaskAtLine(content: string, lineIndex: number): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  lines.splice(lineIndex, 1);

  return lines.join(eol);
}

export function indentTaskAtLine(content: string, lineIndex: number, delta: 1 | -1): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (lineIndex < 0 || lineIndex >= lines.length) return content;

  const parsed = parseTaskMatch(lines[lineIndex]);

  if (parsed === null) return content;

  let nextIndent = parsed.indent;

  if (delta === 1) {
    const unit = parsed.indent.includes(" ") && !parsed.indent.includes("\t") ? "  " : "\t";
    nextIndent = `${parsed.indent}${unit}`;
  } else if (nextIndent.endsWith("\t")) {
    nextIndent = nextIndent.slice(0, -1);
  } else if (nextIndent.endsWith("  ")) {
    nextIndent = nextIndent.slice(0, -2);
  } else if (nextIndent.length > 0) {
    nextIndent = nextIndent.slice(0, -1);
  }

  lines[lineIndex] = formatTaskLine(parsed.text, parsed.status, nextIndent, parsed.bullet);

  return lines.join(eol);
}

export function insertSubtaskAfterLine(
  content: string,
  parentLineIndex: number,
  text: string,
  statusOrCompleted: string | boolean = " ",
): { content: string; insertedLineIndex: number } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (parentLineIndex < 0 || parentLineIndex >= lines.length) {
    return { content, insertedLineIndex: parentLineIndex };
  }

  const parent = parseTaskMatch(lines[parentLineIndex]);

  if (parent === null) {
    return { content, insertedLineIndex: parentLineIndex };
  }

  const parentWidth = indentVisualWidth(parent.indent);
  let insertAt = parentLineIndex + 1;
  let childIndent = `${parent.indent}${parent.indent.includes(" ") && !parent.indent.includes("\t") ? "  " : "\t"}`;
  let sawDirectChild = false;

  while (insertAt < lines.length) {
    const candidate = parseTaskMatch(lines[insertAt]);

    if (candidate === null || indentVisualWidth(candidate.indent) <= parentWidth) {
      break;
    }

    if (!sawDirectChild) {
      childIndent = candidate.indent;
      sawDirectChild = true;
    }

    insertAt += 1;
  }

  lines.splice(insertAt, 0, formatTaskLine(text, statusOrCompleted, childIndent, parent.bullet));

  return { content: lines.join(eol), insertedLineIndex: insertAt };
}

function findInsertionPointForNewSection(lines: string[], insertBeforeHeading?: string): number {
  if (insertBeforeHeading !== undefined && insertBeforeHeading.length > 0) {
    const beforeRange = findSectionRange(lines, { heading: insertBeforeHeading });

    if (beforeRange.found && beforeRange.headingLine !== undefined) {
      return beforeRange.headingLine;
    }
  }

  return lines.length;
}

function findTaskInsertIndexInSection(lines: string[], range: SectionRange): number {
  let lastTaskLine = -1;
  let firstContentLine = -1;

  iterateLinesWithFences(lines, range.startLine, range.endLine, (line, i, inFence) => {
    if (firstContentLine === -1 && line.trim().length > 0) {
      firstContentLine = i;
    }

    if (!inFence && isTaskLine(line)) {
      lastTaskLine = i;
    }
  });

  if (lastTaskLine !== -1) return lastTaskLine + 1;

  if (firstContentLine !== -1) return firstContentLine;

  let insertAt = range.endLine;

  while (insertAt > range.startLine && lines[insertAt - 1].trim().length === 0) {
    insertAt--;
  }

  return insertAt;
}

function spliceTaskIntoRange(lines: string[], range: SectionRange, taskLine: string): void {
  const insertAt = findTaskInsertIndexInSection(lines, range);

  const nextLineIsProse = insertAt < range.endLine && lines[insertAt].trim().length > 0 && !isTaskLine(lines[insertAt]);

  if (nextLineIsProse) {
    lines.splice(insertAt, 0, taskLine, "");
  } else {
    lines.splice(insertAt, 0, taskLine);
  }
}

function resolveSectionHeadingLine(target: SectionTarget): string {
  if (target.heading !== undefined) return formatHeadingText(target.heading);

  return `## ${target.date ?? ""}`;
}

export function appendTask(
  content: string,
  text: string,
  sectionSpec?: SectionSpec,
  statusOrCompleted: string | boolean = " ",
): string {
  const taskLine = formatTaskLine(text, statusOrCompleted);
  const target = normalizeSectionTarget(sectionSpec);

  if (content.trim().length === 0) {
    if (target === undefined) return `${taskLine}\n`;

    return `${resolveSectionHeadingLine(target)}\n\n${taskLine}\n`;
  }

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);
  const range = findSectionRange(lines, target);

  if (range.found) {
    spliceTaskIntoRange(lines, range, taskLine);

    return lines.join(eol);
  }

  const heading = target === undefined ? "" : resolveSectionHeadingLine(target);
  const anchorIndex = findInsertionPointForNewSection(lines, target?.insertBeforeHeading);

  if (anchorIndex < lines.length) {
    const prefix = anchorIndex > 0 && lines[anchorIndex - 1].trim().length > 0 ? [""] : [];
    lines.splice(anchorIndex, 0, ...prefix, heading, taskLine, "");

    return lines.join(eol);
  }

  while (lines.length > 0 && (lines.at(-1)?.trim().length ?? 0) === 0) {
    lines.pop();
  }

  lines.push("", heading, taskLine, "");

  return lines.join(eol);
}

function collectTasksInRange(lines: string[], range: SectionRange): string[] {
  const keptTasks: string[] = [];
  iterateLinesWithFences(lines, range.startLine, range.endLine, (line, _i, inFence) => {
    if (!inFence && isTaskLine(line)) {
      keptTasks.push(line);
    }
  });

  return keptTasks;
}

function insertMissingNotesSection(lines: string[], target: SectionTarget, trimmedNotes: string, eol: string): string {
  const heading = resolveSectionHeadingLine(target);
  const anchorIndex = findInsertionPointForNewSection(lines, target.insertBeforeHeading);
  const noteLines = trimmedNotes.split("\n");

  if (anchorIndex < lines.length) {
    const prefix = anchorIndex > 0 && lines[anchorIndex - 1].trim().length > 0 ? [""] : [];
    lines.splice(anchorIndex, 0, ...prefix, heading, "", ...noteLines, "");

    return lines.join(eol);
  }

  while (lines.length > 0 && (lines.at(-1)?.trim().length ?? 0) === 0) {
    lines.pop();
  }

  lines.push("", heading, "", ...noteLines, "");

  return lines.join(eol);
}

export function updateSectionNotes(content: string, newNotes: string, sectionSpec?: SectionSpec): string {
  const trimmedNotes = newNotes.replaceAll("\r\n", "\n").trim();
  const target = normalizeSectionTarget(sectionSpec);

  if (content.trim().length === 0) {
    if (trimmedNotes.length === 0) return content;

    if (target === undefined) return `${trimmedNotes}\n`;

    return `${resolveSectionHeadingLine(target)}\n\n${trimmedNotes}\n`;
  }

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);
  const range = findSectionRange(lines, target);

  if (!range.found && target !== undefined) {
    if (trimmedNotes.length === 0) return content;

    return insertMissingNotesSection(lines, target, trimmedNotes, eol);
  }

  const rebuiltSection: string[] = collectTasksInRange(lines, range);

  if (trimmedNotes.length > 0) {
    if (rebuiltSection.length > 0) rebuiltSection.push("");
    rebuiltSection.push(...trimmedNotes.split("\n"));
  }

  if (range.endLine < lines.length) {
    rebuiltSection.push("");
  }

  lines.splice(range.startLine, range.endLine - range.startLine, ...rebuiltSection);

  return lines.join(eol);
}

export function insertTaskAtLine(
  content: string,
  text: string,
  targetLineIndex: number,
  statusOrCompleted: string | boolean = " ",
): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);
  const clamped = Math.max(0, Math.min(lines.length, targetLineIndex));
  lines.splice(clamped, 0, formatTaskLine(text, statusOrCompleted));

  return lines.join(eol);
}

export function reorderTaskInFile(content: string, fromLineIndex: number, targetLineIndex: number): string {
  if (fromLineIndex === targetLineIndex) return content;

  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/u);

  if (fromLineIndex < 0 || fromLineIndex >= lines.length) return content;

  const [moved] = lines.splice(fromLineIndex, 1);

  const adjustedTarget = fromLineIndex < targetLineIndex ? targetLineIndex - 1 : targetLineIndex;

  const clamped = Math.max(0, Math.min(lines.length, adjustedTarget));
  lines.splice(clamped, 0, moved);

  return lines.join(eol);
}

export function moveTaskBetweenSectionsInFile(
  content: string,
  fromLineIndex: number,
  toSection?: SectionSpec,
  targetLineIndex?: number,
): string {
  const lines = content.split(/\r?\n/u);

  if (fromLineIndex < 0 || fromLineIndex >= lines.length) return content;

  const parsed = parseTaskMatch(lines[fromLineIndex]);

  if (parsed === null) return content;

  if (targetLineIndex !== undefined) {
    return reorderTaskInFile(content, fromLineIndex, targetLineIndex);
  }

  const withoutSource = deleteTaskAtLine(content, fromLineIndex);

  return appendTask(withoutSource, parsed.text, toSection, parsed.status);
}

export interface WikilinkTrigger {
  start: number;
  end: number;
  query: string;
}

/**
 * Finds an active `[[query` token ending at `cursorPos` on the current line.
 * Returns `null` when closed by `]]`, inside an alias (`|`), or across a newline.
 */
export function findWikilinkTrigger(value: string, cursorPos: number): WikilinkTrigger | null {
  const clamped = Math.max(0, Math.min(cursorPos, value.length));
  const lineStart = value.lastIndexOf("\n", clamped - 1) + 1;
  const beforeCursor = value.slice(lineStart, clamped);
  const openOffset = beforeCursor.lastIndexOf("[[");

  if (openOffset === -1) return null;

  const afterOpen = beforeCursor.slice(openOffset + 2);

  if (afterOpen.includes("]]") || afterOpen.includes("|") || afterOpen.includes("[")) {
    return null;
  }

  return {
    start: lineStart + openOffset,
    end: clamped,
    query: afterOpen,
  };
}

/**
 * Replaces a detected `[[query` trigger with `[[linktext]]` (or `[[linktext|alias]]`),
 * consuming an adjacent `]]` if already present right after the cursor.
 */
export function applyWikilinkReplacement(
  value: string,
  trigger: WikilinkTrigger,
  linktext: string,
  alias?: string,
): { value: string; cursor: number } {
  const hasClosingBrackets = value.slice(trigger.end, trigger.end + 2) === "]]";
  const replaceEnd = hasClosingBrackets ? trigger.end + 2 : trigger.end;

  const insertion =
    alias !== undefined && alias.length > 0 && alias !== linktext ? `[[${linktext}|${alias}]]` : `[[${linktext}]]`;

  return {
    value: `${value.slice(0, trigger.start)}${insertion}${value.slice(replaceEnd)}`,
    cursor: trigger.start + insertion.length,
  };
}
