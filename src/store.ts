import { type App, normalizePath, TFile } from "obsidian";
import {
  addDays,
  buildWeeklyNoteTemplate,
  extractWeeklyNoteTitle,
  formatIsoDate,
  getHorizonMeta,
  getIsoWeekInfo,
  getTargetDate,
  normalizeFolderPath,
} from "./dates";
import {
  appendTask,
  deleteTaskAtLine,
  insertTaskAtLine,
  moveTaskBetweenSectionsInFile,
  parseSectionNotes,
  parseTasks,
  reorderTaskInFile,
  type SectionSpec,
  sectionTargetsEqual,
  toggleTaskAtLine,
  updateSectionNotes,
  updateTaskAtLine,
} from "./markdown";
import type {
  HorizonColumnMeta,
  HorizonKind,
  HorizonOffsets,
  SectionTarget,
  TimeburnSettings,
  TimeburnTask,
} from "./types";

export interface ResolvedWeeklyNote {
  filePath: string;
  noteTitle?: string;
  exists: boolean;
}

export interface TaskLocation {
  filePath: string;
  section?: SectionTarget;
  anchorDate?: Date;
}

export class TimeburnStore {
  constructor(
    private readonly app: App,
    private readonly getSettings: () => TimeburnSettings
  ) {}

  private getFile(rawPath: string): TFile | null {
    const normalized = normalizePath(rawPath);
    const abstract = this.app.vault.getAbstractFileByPath(normalized);
    return abstract instanceof TFile ? abstract : null;
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const normalized = normalizePath(filePath);
    const parts = normalized.split("/");
    parts.pop();
    if (parts.length === 0) return;

    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private isInsideWeeklyFolder(filePath: string): boolean {
    const folder = normalizeFolderPath(this.getSettings().weeklyNotesFolder);
    if (!folder) return false;
    const normalized = normalizePath(filePath);
    return normalized === folder || normalized.startsWith(`${folder}/`);
  }

  private async ensureFile(
    rawPath: string,
    initialContent = "",
    anchorDate?: Date
  ): Promise<TFile> {
    const existing = this.getFile(rawPath);
    if (existing) return existing;

    const normalized = normalizePath(rawPath);
    await this.ensureParentFolders(normalized);

    let seed = initialContent;
    if (!seed && anchorDate && this.isInsideWeeklyFolder(normalized)) {
      const settings = this.getSettings();
      seed = buildWeeklyNoteTemplate(
        anchorDate,
        settings.weeklyGoalsHeading,
        settings.weeklyNotesHeading
      );
    }
    return this.app.vault.create(normalized, seed);
  }

  /**
   * Resolves a weekly note under `weeklyNotesFolder` using Obsidian's metadataCache
   * (`type: weekly`, `year`, `week`), with a folder/filename prefix fallback.
   */
  resolveWeeklyNote(targetDate: Date): ResolvedWeeklyNote | null {
    const folder = normalizeFolderPath(this.getSettings().weeklyNotesFolder);
    if (!folder) return null;

    const { isoYear, week } = getIsoWeekInfo(targetDate);
    const folderPrefix = `${folder}/`;
    const candidates = this.app.vault
      .getMarkdownFiles()
      .filter((file) => file.path.startsWith(folderPrefix));

    for (const file of candidates) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm) continue;
      const fmType = fm.type !== undefined ? String(fm.type).toLowerCase() : "";
      if (fmType && fmType !== "weekly") continue;
      const fmYear = Number(fm.year);
      const fmWeek = Number(fm.week);
      if (fmYear === isoYear && fmWeek === week) {
        return {
          filePath: file.path,
          noteTitle: extractWeeklyNoteTitle(file.path, week),
          exists: true,
        };
      }
    }

    const yearPrefix = `${folder}/${isoYear}/`;
    const weekPrefixRe = new RegExp(`^0?${week}(?:\\s|$|[-·:])`);
    for (const file of candidates) {
      if (!file.path.startsWith(yearPrefix)) continue;
      if (weekPrefixRe.test(file.basename)) {
        return {
          filePath: file.path,
          noteTitle: extractWeeklyNoteTitle(file.path, week),
          exists: true,
        };
      }
    }

    return {
      filePath: normalizePath(`${folder}/${isoYear}/${week} Week ${week}.md`),
      exists: false,
    };
  }

  resolveColumnMeta(
    kind: HorizonKind,
    now: Date,
    offsets: HorizonOffsets,
    lifetimeTaskProgress = 0
  ): HorizonColumnMeta {
    const settings = this.getSettings();
    const meta = getHorizonMeta(kind, now, offsets, settings, lifetimeTaskProgress);
    const weeklyFolder = normalizeFolderPath(settings.weeklyNotesFolder);

    if (!weeklyFolder) {
      return meta;
    }

    const goalsHeading = settings.weeklyGoalsHeading.trim() || "# Weekly goals";
    const notesHeading = settings.weeklyNotesHeading.trim() || "# Weekly notes";

    if (kind === "week") {
      const target = getTargetDate("week", now, offsets.week);
      const resolved = this.resolveWeeklyNote(target);
      if (resolved) {
        return {
          ...meta,
          filePath: resolved.filePath,
          noteTitle: resolved.noteTitle,
          taskSection: {
            heading: goalsHeading,
            insertBeforeHeading: notesHeading,
          },
          notesSection: {
            heading: notesHeading,
          },
          notesLabel: "Weekly notes",
          anchorDate: target,
        };
      }
    }

    if (kind === "day" && settings.useWeeklyNoteForDays) {
      const target = getTargetDate("day", now, offsets.day);
      const resolved = this.resolveWeeklyNote(target);
      if (resolved) {
        const isoDate = formatIsoDate(target);
        const daySection: SectionTarget = {
          date: isoDate,
          insertBeforeHeading: goalsHeading,
        };
        return {
          ...meta,
          filePath: resolved.filePath,
          taskSection: daySection,
          notesSection: daySection,
          notesLabel: "Day notes",
          anchorDate: target,
        };
      }
    }

    return meta;
  }

  resolveYesterdayTarget(now: Date): TaskLocation {
    const settings = this.getSettings();
    const yesterday = addDays(now, -1);
    const weeklyFolder = normalizeFolderPath(settings.weeklyNotesFolder);

    if (weeklyFolder && settings.useWeeklyNoteForDays) {
      const resolved = this.resolveWeeklyNote(yesterday);
      if (resolved) {
        return {
          filePath: resolved.filePath,
          section: {
            date: formatIsoDate(yesterday),
            insertBeforeHeading: settings.weeklyGoalsHeading.trim() || "# Weekly goals",
          },
          anchorDate: yesterday,
        };
      }
    }

    const meta = getHorizonMeta("day", now, { day: -1, week: 0, month: 0, year: 0 }, settings);
    return {
      filePath: meta.filePath,
      section: meta.taskSection,
      anchorDate: yesterday,
    };
  }

  private getDefaultSection(): SectionSpec {
    const heading = this.getSettings().taskSectionHeading.trim();
    return heading ? { heading } : undefined;
  }

  async readTasks(filePath: string, section?: SectionSpec): Promise<TimeburnTask[]> {
    const file = this.getFile(filePath);
    if (!file) return [];
    const content = await this.app.vault.cachedRead(file);
    return parseTasks(content, file.path, section ?? this.getDefaultSection());
  }

  async readNotes(filePath: string, section?: SectionSpec): Promise<string> {
    const file = this.getFile(filePath);
    if (!file) return "";
    const content = await this.app.vault.cachedRead(file);
    return parseSectionNotes(content, section);
  }

  async saveNotes(target: TaskLocation, newNotes: string): Promise<void> {
    const existing = this.getFile(target.filePath);
    if (!existing) {
      if (!newNotes.trim()) return;
      const created = await this.ensureFile(target.filePath, "", target.anchorDate);
      await this.app.vault.process(created, (content) =>
        updateSectionNotes(content, newNotes, target.section)
      );
      return;
    }

    await this.app.vault.process(existing, (content) =>
      updateSectionNotes(content, newNotes, target.section)
    );
  }

  async addTask(target: TaskLocation, text: string, completed = false): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;

    const section = target.section ?? this.getDefaultSection();
    const existing = this.getFile(target.filePath);

    if (!existing) {
      const created = await this.ensureFile(target.filePath, "", target.anchorDate);
      await this.app.vault.process(created, (content) =>
        appendTask(content, trimmed, section, completed)
      );
      return;
    }

    await this.app.vault.process(existing, (content) =>
      appendTask(content, trimmed, section, completed)
    );
  }

  async toggleTask(filePath: string, lineIndex: number): Promise<void> {
    const file = this.getFile(filePath);
    if (!file) return;
    await this.app.vault.process(file, (content) => toggleTaskAtLine(content, lineIndex));
  }

  async updateTask(filePath: string, lineIndex: number, newText: string): Promise<void> {
    const file = this.getFile(filePath);
    if (!file) return;
    const trimmed = newText.trim();
    if (!trimmed) {
      await this.deleteTask(filePath, lineIndex);
      return;
    }
    await this.app.vault.process(file, (content) =>
      updateTaskAtLine(content, lineIndex, trimmed)
    );
  }

  async deleteTask(filePath: string, lineIndex: number): Promise<void> {
    const file = this.getFile(filePath);
    if (!file) return;
    await this.app.vault.process(file, (content) => deleteTaskAtLine(content, lineIndex));
  }

  async reorderTask(
    filePath: string,
    fromLineIndex: number,
    targetLineIndex: number
  ): Promise<void> {
    const file = this.getFile(filePath);
    if (!file) return;
    await this.app.vault.process(file, (content) =>
      reorderTaskInFile(content, fromLineIndex, targetLineIndex)
    );
  }

  async moveTask(
    from: { filePath: string; lineIndex: number; section?: SectionTarget },
    to: TaskLocation,
    targetLineIndex?: number
  ): Promise<void> {
    const sourceFile = this.getFile(from.filePath);
    if (!sourceFile) return;

    const sameFile = normalizePath(from.filePath) === normalizePath(to.filePath);
    const sameSection = sectionTargetsEqual(from.section, to.section);

    if (sameFile && sameSection) {
      if (targetLineIndex !== undefined) {
        await this.reorderTask(from.filePath, from.lineIndex, targetLineIndex);
      }
      return;
    }

    if (sameFile) {
      const targetSection = to.section ?? this.getDefaultSection();
      await this.app.vault.process(sourceFile, (content) =>
        moveTaskBetweenSectionsInFile(content, from.lineIndex, targetSection, targetLineIndex)
      );
      return;
    }

    const sourceContent = await this.app.vault.read(sourceFile);
    const sourceSection = from.section ?? this.getDefaultSection();
    const tasks = parseTasks(sourceContent, sourceFile.path, sourceSection);
    const task = tasks.find((item) => item.lineIndex === from.lineIndex);
    if (!task) return;

    const targetSection = to.section ?? this.getDefaultSection();
    let targetFile = this.getFile(to.filePath);

    // Write destination first so a failed write never drops the task.
    if (!targetFile) {
      targetFile = await this.ensureFile(to.filePath, "", to.anchorDate);
      await this.app.vault.process(targetFile, (content) =>
        appendTask(content, task.text, targetSection, task.completed)
      );
    } else if (targetLineIndex !== undefined) {
      await this.app.vault.process(targetFile, (content) =>
        insertTaskAtLine(content, task.text, targetLineIndex, task.completed)
      );
    } else {
      await this.app.vault.process(targetFile, (content) =>
        appendTask(content, task.text, targetSection, task.completed)
      );
    }

    await this.app.vault.process(sourceFile, (content) =>
      deleteTaskAtLine(content, from.lineIndex)
    );
  }

  async openNote(filePath: string, createIfMissing = true, anchorDate?: Date): Promise<void> {
    let file = this.getFile(filePath);
    if (!file) {
      if (!createIfMissing) return;
      file = await this.ensureFile(filePath, "", anchorDate);
    }
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.openFile(file);
  }
}
