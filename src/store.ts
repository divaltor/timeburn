import { TFile, TFolder, normalizePath } from "obsidian";
import type { App } from "obsidian";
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
  indentTaskAtLine,
  insertSubtaskAfterLine,
  insertTaskAtLine,
  moveTaskBetweenSectionsInFile,
  parseSectionNotes,
  parseTasks,
  reorderTaskInFile,
  sectionTargetsEqual,
  setTaskStatusAtLine,
  toggleTaskAtLine,
  updateSectionNotes,
  updateTaskAtLine,
} from "./markdown";
import type { SectionSpec } from "./markdown";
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
  private readonly app: App;
  private readonly getSettings: () => TimeburnSettings;

  constructor(app: App, getSettings: () => TimeburnSettings) {
    this.app = app;
    this.getSettings = getSettings;
  }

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
      current = current.length > 0 ? `${current}/${part}` : part;

      if (this.app.vault.getAbstractFileByPath(current) === null) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  private isInsideWeeklyFolder(filePath: string): boolean {
    const folder = normalizeFolderPath(this.getSettings().weeklyNotesFolder);

    if (folder.length === 0) return false;

    const normalized = normalizePath(filePath);

    return normalized === folder || normalized.startsWith(`${folder}/`);
  }

  private async ensureFile(rawPath: string, initialContent = "", anchorDate?: Date): Promise<TFile> {
    const existing = this.getFile(rawPath);

    if (existing !== null) return existing;

    const normalized = normalizePath(rawPath);
    await this.ensureParentFolders(normalized);

    let seed = initialContent;

    if (seed.length === 0 && anchorDate !== undefined && this.isInsideWeeklyFolder(normalized)) {
      const settings = this.getSettings();
      seed = buildWeeklyNoteTemplate(anchorDate, settings.weeklyGoalsHeading, settings.weeklyNotesHeading);
    }

    return await this.app.vault.create(normalized, seed);
  }

  private matchesWeeklyFrontmatter(file: TFile, isoYear: number, week: number): boolean {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;

    if (fm === undefined) return false;

    const fmType = fm.type === undefined ? "" : String(fm.type).toLowerCase();

    if (fmType.length > 0 && fmType !== "weekly") return false;

    return Number(fm.year) === isoYear && Number(fm.week) === week;
  }

  private collectMarkdownFilesInFolder(folderPath: string): TFile[] {
    const root = this.app.vault.getAbstractFileByPath(normalizePath(folderPath));

    if (!(root instanceof TFolder)) return [];

    const files: TFile[] = [];
    const stack: TFolder[] = [root];

    while (stack.length > 0) {
      const current = stack.pop();

      if (current !== undefined) {
        for (const child of current.children) {
          if (child instanceof TFile && child.extension === "md") {
            files.push(child);
          } else if (child instanceof TFolder) {
            stack.push(child);
          }
        }
      }
    }

    return files;
  }

  resolveWeeklyNote(targetDate: Date): ResolvedWeeklyNote | null {
    const folder = normalizeFolderPath(this.getSettings().weeklyNotesFolder);

    if (folder.length === 0) return null;

    const { isoYear, week } = getIsoWeekInfo(targetDate);
    const candidates = this.collectMarkdownFilesInFolder(folder);

    const matchedByFrontmatter = candidates.find((file) => this.matchesWeeklyFrontmatter(file, isoYear, week));

    if (matchedByFrontmatter !== undefined) {
      return {
        filePath: matchedByFrontmatter.path,
        noteTitle: extractWeeklyNoteTitle(matchedByFrontmatter.path, week),
        exists: true,
      };
    }

    const yearPrefix = `${folder}/${isoYear}/`;
    const weekPrefixRe = new RegExp(`^0?${week}(?:\\s|$|[-·:])`, "u");

    const matchedByName = candidates.find(
      (file) => file.path.startsWith(yearPrefix) && weekPrefixRe.test(file.basename),
    );

    if (matchedByName !== undefined) {
      return {
        filePath: matchedByName.path,
        noteTitle: extractWeeklyNoteTitle(matchedByName.path, week),
        exists: true,
      };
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
    lifetimeTaskProgress = 0,
  ): HorizonColumnMeta {
    const settings = this.getSettings();
    const meta = getHorizonMeta(kind, now, offsets, settings, lifetimeTaskProgress);
    const weeklyFolder = normalizeFolderPath(settings.weeklyNotesFolder);

    if (weeklyFolder.length === 0) {
      return meta;
    }

    const goalsHeading = settings.weeklyGoalsHeading.trim() || "# Weekly goals";
    const notesHeading = settings.weeklyNotesHeading.trim() || "# Weekly notes";

    if (kind === "week") {
      const target = getTargetDate("week", now, offsets.week);
      const resolved = this.resolveWeeklyNote(target);

      if (resolved !== null) {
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

      if (resolved !== null) {
        const daySection: SectionTarget = {
          date: formatIsoDate(target),
          insertBeforeHeading: goalsHeading,
        };

        return {
          ...meta,
          filePath: resolved.filePath,
          taskSection: daySection,
          notesSection: daySection,
          notesLabel: "Daily notes",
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

    if (weeklyFolder.length > 0 && settings.useWeeklyNoteForDays) {
      const resolved = this.resolveWeeklyNote(yesterday);

      if (resolved !== null) {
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

    return heading.length > 0 ? { heading } : undefined;
  }

  async readTasks(filePath: string, section?: SectionSpec): Promise<TimeburnTask[]> {
    const file = this.getFile(filePath);

    if (file === null) return [];

    const content = await this.app.vault.cachedRead(file);

    return parseTasks(content, file.path, section ?? this.getDefaultSection());
  }

  async readNotes(filePath: string, section?: SectionSpec): Promise<string> {
    const file = this.getFile(filePath);

    if (file === null) return "";

    const content = await this.app.vault.cachedRead(file);

    return parseSectionNotes(content, section);
  }

  async saveNotes(target: TaskLocation, newNotes: string): Promise<void> {
    const existing = this.getFile(target.filePath);

    if (existing === null) {
      if (newNotes.trim().length === 0) return;

      const created = await this.ensureFile(target.filePath, "", target.anchorDate);
      await this.app.vault.process(created, (content) => updateSectionNotes(content, newNotes, target.section));

      return;
    }

    await this.app.vault.process(existing, (content) => updateSectionNotes(content, newNotes, target.section));
  }

  async addTask(target: TaskLocation, text: string, status = " "): Promise<void> {
    const trimmed = text.trim();

    if (trimmed.length === 0) return;

    const section = target.section ?? this.getDefaultSection();
    const existing = this.getFile(target.filePath);

    if (existing === null) {
      const created = await this.ensureFile(target.filePath, "", target.anchorDate);
      await this.app.vault.process(created, (content) => appendTask(content, trimmed, section, status));

      return;
    }

    await this.app.vault.process(existing, (content) => appendTask(content, trimmed, section, status));
  }

  async toggleTask(filePath: string, lineIndex: number): Promise<void> {
    const file = this.getFile(filePath);

    if (file === null) return;

    await this.app.vault.process(file, (content) => toggleTaskAtLine(content, lineIndex));
  }

  async setTaskStatus(filePath: string, lineIndex: number, status: string): Promise<void> {
    const file = this.getFile(filePath);

    if (file === null) return;

    await this.app.vault.process(file, (content) => setTaskStatusAtLine(content, lineIndex, status));
  }

  async updateTask(filePath: string, lineIndex: number, newText: string): Promise<void> {
    const file = this.getFile(filePath);

    if (file === null) return;

    const trimmed = newText.trim();

    if (trimmed.length === 0) {
      await this.deleteTask(filePath, lineIndex);

      return;
    }

    await this.app.vault.process(file, (content) => updateTaskAtLine(content, lineIndex, trimmed));
  }

  async deleteTask(filePath: string, lineIndex: number): Promise<void> {
    const file = this.getFile(filePath);

    if (file === null) return;

    await this.app.vault.process(file, (content) => deleteTaskAtLine(content, lineIndex));
  }

  async indentTask(filePath: string, lineIndex: number, delta: 1 | -1): Promise<void> {
    const file = this.getFile(filePath);

    if (file === null) return;

    await this.app.vault.process(file, (content) => indentTaskAtLine(content, lineIndex, delta));
  }

  async addSubtask(filePath: string, parentLineIndex: number, text: string, status = " "): Promise<number | null> {
    const trimmed = text.trim();

    if (trimmed.length === 0) return null;

    const file = this.getFile(filePath);

    if (file === null) return null;

    let insertedLine: number | null = null;
    await this.app.vault.process(file, (content) => {
      const result = insertSubtaskAfterLine(content, parentLineIndex, trimmed, status);
      insertedLine = result.insertedLineIndex;

      return result.content;
    });

    return insertedLine;
  }

  async reorderTask(filePath: string, fromLineIndex: number, targetLineIndex: number): Promise<void> {
    const file = this.getFile(filePath);

    if (file === null) return;

    await this.app.vault.process(file, (content) => reorderTaskInFile(content, fromLineIndex, targetLineIndex));
  }

  async moveTask(
    from: { filePath: string; lineIndex: number; section?: SectionTarget },
    to: TaskLocation,
    targetLineIndex?: number,
  ): Promise<void> {
    const sourceFile = this.getFile(from.filePath);

    if (sourceFile === null) return;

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
        moveTaskBetweenSectionsInFile(content, from.lineIndex, targetSection, targetLineIndex),
      );

      return;
    }

    const sourceContent = await this.app.vault.read(sourceFile);
    const sourceSection = from.section ?? this.getDefaultSection();
    const tasks = parseTasks(sourceContent, sourceFile.path, sourceSection);
    const task = tasks.find((item) => item.lineIndex === from.lineIndex);

    if (task === undefined) return;

    const targetSection = to.section ?? this.getDefaultSection();
    let targetFile = this.getFile(to.filePath);

    // Write destination first so a failed write never drops the task.
    if (targetFile === null) {
      targetFile = await this.ensureFile(to.filePath, "", to.anchorDate);
      await this.app.vault.process(targetFile, (content) => appendTask(content, task.text, targetSection, task.status));
    } else if (targetLineIndex === undefined) {
      await this.app.vault.process(targetFile, (content) => appendTask(content, task.text, targetSection, task.status));
    } else {
      await this.app.vault.process(targetFile, (content) =>
        insertTaskAtLine(content, task.text, targetLineIndex, task.status),
      );
    }

    await this.app.vault.process(sourceFile, (content) => deleteTaskAtLine(content, from.lineIndex));
  }

  async openNote(filePath: string, createIfMissing = true, anchorDate?: Date): Promise<void> {
    let file = this.getFile(filePath);

    if (file === null) {
      if (!createIfMissing) return;
      file = await this.ensureFile(filePath, "", anchorDate);
    }

    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.openFile(file);
  }
}
