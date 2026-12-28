import { Component, ItemView, MarkdownRenderer, Menu, Notice, normalizePath, setIcon } from "obsidian";
import type { TAbstractFile, WorkspaceLeaf } from "obsidian";
import { createDefaultOffsets, formatIsoDate, getTimelineModel, normalizeFolderPath } from "./dates";
import type TimeburnPlugin from "./main";
import { sectionTargetsEqual, splitTrailingTags } from "./markdown";
import type { TaskLocation } from "./store";
import { ALL_HORIZONS } from "./types";
import type {
  HorizonColumnMeta,
  HorizonKind,
  HorizonOffsets,
  NavigableHorizon,
  SectionTarget,
  TimeburnTask,
  TimelineModel,
} from "./types";

export const VIEW_TYPE_TIMEBURN = "timeburn-view";

const COLUMN_SELECTOR = ".tb-column";
const TASK_SELECTOR = ".tb-task";
const QUICK_ADD_SELECTOR = ".tb-quick-add-input";
const NOTES_CANVAS_SELECTOR = ".tb-notes-canvas";
const SR_ONLY_CLASS = "tb-sr-only";
const DROP_BEFORE_CLASS = "is-drop-before";
const DROP_TARGET_CLASS = "is-drop-target";
const TAG_FILTER_CONTROL = "tag-filter";
const NOTES_EDIT_TYPE = "notes-edit";

interface DragPayload {
  filePath: string;
  lineIndex: number;
  section?: SectionTarget;
  kind: HorizonKind | "catchup";
}

interface ColumnSnapshot {
  meta: HorizonColumnMeta;
  tasks: TimeburnTask[];
  notes: string;
}

type FocusTarget =
  | { type: "quick-add"; kind: HorizonKind }
  | { type: "task"; filePath: string; lineIndex: number }
  | { type: typeof NOTES_EDIT_TYPE; kind: HorizonKind }
  | { type: "control"; controlId: string };

const HORIZON_SHORT_LABEL: Record<HorizonKind, string> = {
  day: "Day",
  week: "Week",
  month: "Month",
  year: "Year",
  lifetime: "Life",
};

const HORIZON_KEY_HINT: Record<HorizonKind, string> = {
  day: "1",
  week: "2",
  month: "3",
  year: "4",
  lifetime: "5",
};

const HORIZON_BY_DIGIT: Record<string, HorizonKind> = {
  "1": "day",
  "2": "week",
  "3": "month",
  "4": "year",
  "5": "lifetime",
};

function parseHorizonKind(value: string | undefined): HorizonKind | undefined {
  if (value === undefined) return undefined;

  return ALL_HORIZONS.find((kind) => kind === value);
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;

  if (target.isContentEditable) return true;

  const { tagName } = target;

  return tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";
}

function isImeComposing(evt: KeyboardEvent): boolean {
  return evt.isComposing || evt.key === "Process";
}

function hasNoModifiers(evt: KeyboardEvent): boolean {
  return !evt.metaKey && !evt.ctrlKey && !evt.altKey && !evt.shiftKey;
}

function hasNoPrimaryModifiers(evt: KeyboardEvent): boolean {
  return !evt.metaKey && !evt.ctrlKey && !evt.altKey;
}

export class TimeburnView extends ItemView {
  private readonly plugin: TimeburnPlugin;
  private offsets: HorizonOffsets = createDefaultOffsets();
  private activeTag: string | null = null;
  private catchupCollapsed = false;
  private dragPayload: DragPayload | null = null;
  private watchedPaths = new Set<string>();
  private refreshTimer: number | null = null;
  private renderComponent: Component | null = null;
  private pendingFocus: FocusTarget | null = null;
  private pendingAnnouncement: string | null = null;
  private lastSnapshots: ColumnSnapshot[] = [];
  private isRendering = false;
  private pendingRender = false;
  private isEditingInline = false;
  private liveRegionEl: HTMLElement | null = null;
  private lastRenderedDayKey = "";
  private lastLifetimeProgress = 0;
  private readonly timelineTracks = new Map<HorizonKind, HTMLElement>();
  private readonly pendingFlushes = new Set<() => Promise<void>>();

  constructor(leaf: WorkspaceLeaf, plugin: TimeburnPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_TIMEBURN;
  }

  getDisplayText(): string {
    return "Timeburn";
  }

  getIcon(): string {
    return "calendar-range";
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("tb-view-root");
    this.contentEl.setAttr("tabindex", "-1");

    const isRelevantPath = (rawPath: string): boolean => {
      const normalized = normalizePath(rawPath);

      if (this.watchedPaths.has(normalized)) return true;

      const weeklyFolder = normalizeFolderPath(this.plugin.settings.weeklyNotesFolder);

      return weeklyFolder.length > 0 && normalized.startsWith(`${weeklyFolder}/`);
    };

    const onVaultChange = (file: TAbstractFile, oldPath?: string): void => {
      const oldRelevant = oldPath !== undefined && isRelevantPath(oldPath);

      if (isRelevantPath(file.path) || oldRelevant) {
        this.scheduleRefresh();
      }
    };

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        onVaultChange(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        onVaultChange(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        onVaultChange(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        onVaultChange(file, oldPath);
      }),
    );
    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        if (isRelevantPath(file.path)) {
          this.scheduleRefresh();
        }
      }),
    );

    this.registerDomEvent(this.contentEl, "keydown", (evt) => {
      this.handleViewKeydown(evt);
    });

    this.registerInterval(
      window.setInterval(() => {
        if (activeDocument.hidden) return;

        const now = new Date();

        if (this.lastRenderedDayKey !== formatIsoDate(now)) {
          this.scheduleRefresh();

          return;
        }

        this.updateTimelinesInPlace(now);
      }, 60_000),
    );

    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (!activeDocument.hidden) {
        this.scheduleRefresh();
      }
    });

    await this.refresh();
  }

  override async onClose(): Promise<void> {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }

    const flushes = [...this.pendingFlushes];
    this.pendingFlushes.clear();
    await Promise.allSettled(
      flushes.map(async (fn) => {
        await fn();
      }),
    );
    this.clearRenderComponent();
  }

  resetToToday(): void {
    this.offsets = createDefaultOffsets();
    this.announce("Returned all columns to today");
    void this.refresh();
  }

  focusQuickAdd(kind: HorizonKind): void {
    const { settings } = this.plugin;

    if (!settings.visibleHorizons[kind]) {
      settings.visibleHorizons[kind] = true;
      this.pendingFocus = { type: "quick-add", kind };
      void this.plugin.saveSettings();

      return;
    }

    const input = this.contentEl.querySelector<HTMLInputElement>(`${QUICK_ADD_SELECTOR}[data-horizon="${kind}"]`);

    if (input === null) {
      this.pendingFocus = { type: "quick-add", kind };
      void this.refresh();
    } else {
      input.focus();
      input.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  focusNotesEditor(kind: HorizonKind): void {
    const textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
      `${NOTES_CANVAS_SELECTOR}[data-horizon="${kind}"]`,
    );

    if (textarea !== null) {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);

      return;
    }

    this.pendingFocus = { type: NOTES_EDIT_TYPE, kind };
    void this.refresh();
  }

  private resolveActiveHorizon(): HorizonKind {
    const colEl = activeDocument.activeElement?.closest<HTMLElement>(COLUMN_SELECTOR);

    return parseHorizonKind(colEl?.dataset.horizon) ?? this.lastSnapshots.at(0)?.meta.kind ?? "day";
  }

  private hasAnyOffset(): boolean {
    return this.offsets.day !== 0 || this.offsets.week !== 0 || this.offsets.month !== 0 || this.offsets.year !== 0;
  }

  private announce(message: string): void {
    this.pendingAnnouncement = message;

    if (this.liveRegionEl !== null) {
      this.liveRegionEl.textContent = "";
      window.requestAnimationFrame(() => {
        if (this.liveRegionEl !== null) {
          this.liveRegionEl.textContent = message;
        }
      });
    }
  }

  private handleViewKeydown(evt: KeyboardEvent): void {
    if (isImeComposing(evt) || evt.metaKey || evt.ctrlKey || evt.altKey) return;

    if (isEditableElement(evt.target)) return;

    const key = evt.key.toLowerCase();

    if (evt.shiftKey) {
      if (key === "n" && !evt.repeat && this.plugin.settings.showInlineNotes) {
        evt.preventDefault();
        this.focusNotesEditor(this.resolveActiveHorizon());
      }

      return;
    }

    const digitHorizon = HORIZON_BY_DIGIT[key];

    if (digitHorizon !== undefined) {
      if (!evt.repeat) {
        evt.preventDefault();
        this.focusQuickAdd(digitHorizon);
      }

      return;
    }

    this.handlePlainViewShortcut(evt, key);
  }

  private handlePlainViewShortcut(evt: KeyboardEvent, key: string): void {
    if (evt.key === "[" || evt.key === "]") {
      const kind = this.resolveActiveHorizon();

      if (kind !== "lifetime") {
        evt.preventDefault();
        this.offsets[kind] += evt.key === "[" ? -1 : 1;
        void this.refresh();
      }

      return;
    }

    if (evt.repeat) return;

    if (key === "n" || key === "c") {
      evt.preventDefault();
      this.focusQuickAdd(this.resolveActiveHorizon());
    } else if (key === "r" && this.plugin.settings.showInlineNotes) {
      evt.preventDefault();
      this.focusNotesEditor(this.resolveActiveHorizon());
    } else if (key === "t" && this.hasAnyOffset()) {
      evt.preventDefault();
      this.resetToToday();
    } else if (key === "h") {
      evt.preventDefault();
      this.plugin.settings.hideCompleted = !this.plugin.settings.hideCompleted;
      this.announce(this.plugin.settings.hideCompleted ? "Completed goals hidden" : "Completed goals shown");
      void this.plugin.saveSettings();
    }
  }

  private clearRenderComponent(): void {
    if (this.renderComponent !== null) {
      this.removeChild(this.renderComponent);
      this.renderComponent = null;
    }
  }

  private scheduleRefresh(): void {
    if (this.isEditingInline) {
      this.pendingRender = true;

      return;
    }

    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 100);
  }

  async refresh(): Promise<void> {
    if (this.isRendering || this.isEditingInline) {
      this.pendingRender = true;

      return;
    }

    this.isRendering = true;

    try {
      await this.renderView();
    } catch (error) {
      console.error("Timeburn failed to render:", error);
      this.renderErrorState(error instanceof Error ? error.message : "Could not read planner notes.");
    } finally {
      this.isRendering = false;

      if (this.pendingRender && !this.isEditingInline) {
        this.pendingRender = false;
        void this.refresh();
      }
    }
  }

  private renderErrorState(message: string): void {
    this.contentEl.empty();

    const wrap = this.contentEl.createDiv({
      cls: "tb-error-state",
      attr: { role: "alert" },
    });

    wrap.createEl("p", {
      cls: "tb-error-title",
      text: "Could not load Timeburn.",
    });
    wrap.createEl("p", {
      cls: "tb-error-detail",
      text: message,
    });

    const retryBtn = wrap.createEl("button", {
      cls: "tb-pill-btn is-accent",
      text: "Retry",
      attr: { type: "button" },
    });

    retryBtn.addEventListener("click", () => {
      void this.refresh();
    });
  }

  private finishInlineEditMode(shouldRefresh = true): void {
    this.isEditingInline = false;

    if (shouldRefresh || this.pendingRender) {
      this.pendingRender = false;
      void this.refresh();
    }
  }

  private captureCurrentFocus(): FocusTarget | null {
    if (this.pendingFocus !== null) return this.pendingFocus;

    const active = activeDocument.activeElement;

    if (!(active instanceof HTMLElement) || !this.contentEl.contains(active)) {
      return null;
    }

    if (active.matches(QUICK_ADD_SELECTOR)) {
      const kind = parseHorizonKind(active.dataset.horizon);

      if (kind !== undefined) return { type: "quick-add", kind };
    }

    if (active.matches(NOTES_CANVAS_SELECTOR)) {
      const kind = parseHorizonKind(active.dataset.horizon);

      if (kind !== undefined) return { type: NOTES_EDIT_TYPE, kind };
    }

    const { controlId } = active.dataset;

    if (controlId !== undefined && controlId.length > 0) {
      return { type: "control", controlId };
    }

    const taskRow = active.closest<HTMLElement>(TASK_SELECTOR);
    const file = taskRow?.dataset.file;
    const line = taskRow?.dataset.line;

    if (file !== undefined && line !== undefined) {
      return {
        type: "task",
        filePath: file,
        lineIndex: Math.trunc(Number(line)),
      };
    }

    return null;
  }

  private restoreTaskFocus(filePath: string, lineIndex: number): void {
    const escapedPath = CSS.escape(filePath);

    const exact = this.contentEl.querySelector<HTMLElement>(
      `${TASK_SELECTOR}[data-file="${escapedPath}"][data-line="${lineIndex}"]`,
    );

    if (exact !== null) {
      exact.focus();

      return;
    }

    const siblings = [...this.contentEl.querySelectorAll<HTMLElement>(`${TASK_SELECTOR}[data-file="${escapedPath}"]`)];

    if (siblings.length > 0) {
      const nearest = siblings.find((el) => Math.trunc(Number(el.dataset.line ?? "0")) >= lineIndex) ?? siblings.at(-1);

      nearest?.focus();

      return;
    }

    const snap = this.lastSnapshots.find((s) => normalizePath(s.meta.filePath) === normalizePath(filePath));

    if (snap !== undefined) {
      this.contentEl
        .querySelector<HTMLInputElement>(`${QUICK_ADD_SELECTOR}[data-horizon="${snap.meta.kind}"]`)
        ?.focus();
    }
  }

  private restoreFocus(target: FocusTarget | null): void {
    if (target === null) return;

    if (target.type === "quick-add") {
      this.contentEl.querySelector<HTMLInputElement>(`${QUICK_ADD_SELECTOR}[data-horizon="${target.kind}"]`)?.focus();

      return;
    }

    if (target.type === NOTES_EDIT_TYPE) {
      const textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
        `${NOTES_CANVAS_SELECTOR}[data-horizon="${target.kind}"]`,
      );

      if (textarea !== null) {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }

      return;
    }

    if (target.type === "control") {
      this.contentEl.querySelector<HTMLElement>(`[data-control-id="${CSS.escape(target.controlId)}"]`)?.focus();

      return;
    }

    this.restoreTaskFocus(target.filePath, target.lineIndex);
  }

  private hasTagInSnapshots(tag: string, snapshots: ColumnSnapshot[], catchupTasks: TimeburnTask[]): boolean {
    const lower = tag.toLowerCase();
    const matches = (tasks: TimeburnTask[]) => tasks.some((task) => task.tags.some((t) => t.toLowerCase() === lower));

    return snapshots.some((snap) => matches(snap.tasks)) || matches(catchupTasks);
  }

  private captureScrollState(): { gridLeft: number; colTops: Map<string, number> } {
    const existingGrid = this.contentEl.querySelector<HTMLElement>(".tb-columns");
    const colTops = new Map<string, number>();

    for (const el of this.contentEl.querySelectorAll<HTMLElement>(".tb-col-scroll")) {
      const kind = el.dataset.horizon;

      if (kind !== undefined) colTops.set(kind, el.scrollTop);
    }

    return { gridLeft: existingGrid?.scrollLeft ?? 0, colTops };
  }

  private restoreScrollState(state: { gridLeft: number; colTops: Map<string, number> }): void {
    const newGrid = this.contentEl.querySelector<HTMLElement>(".tb-columns");

    if (newGrid !== null) newGrid.scrollLeft = state.gridLeft;

    for (const el of this.contentEl.querySelectorAll<HTMLElement>(".tb-col-scroll")) {
      const kind = el.dataset.horizon;

      if (kind !== undefined && state.colTops.has(kind)) {
        el.scrollTop = state.colTops.get(kind) ?? 0;
      }
    }
  }

  private async loadSnapshots(
    now: Date,
    activeKinds: HorizonKind[],
  ): Promise<{
    snapshots: ColumnSnapshot[];
    catchupTasks: TimeburnTask[];
    yesterdayTarget: TaskLocation | null;
    showCatchup: boolean;
  }> {
    const { settings, store } = this.plugin;
    const initialMetas = new Map<HorizonKind, HorizonColumnMeta>();
    const nextWatched = new Set<string>();

    for (const kind of activeKinds) {
      const meta = store.resolveColumnMeta(kind, now, this.offsets, 0);
      initialMetas.set(kind, meta);
      nextWatched.add(normalizePath(meta.filePath));
    }

    const showCatchup = settings.showYesterdayCatchup && activeKinds.includes("day") && this.offsets.day === 0;

    const yesterdayTarget = showCatchup ? store.resolveYesterdayTarget(now) : null;

    if (yesterdayTarget !== null) {
      nextWatched.add(normalizePath(yesterdayTarget.filePath));
    }

    this.watchedPaths = nextWatched;

    const tasksByKind = new Map<HorizonKind, TimeburnTask[]>();
    const notesByKind = new Map<HorizonKind, string>();
    await Promise.all(
      activeKinds.map(async (kind) => {
        const meta = initialMetas.get(kind);

        if (meta === undefined) return;

        const [tasks, notes] = await Promise.all([
          store.readTasks(meta.filePath, meta.taskSection),
          settings.showInlineNotes ? store.readNotes(meta.filePath, meta.notesSection) : Promise.resolve(""),
        ]);

        tasksByKind.set(kind, tasks);
        notesByKind.set(kind, notes);
      }),
    );

    let catchupTasks: TimeburnTask[] = [];

    if (yesterdayTarget !== null) {
      const yesterdayTasks = await store.readTasks(yesterdayTarget.filePath, yesterdayTarget.section);
      catchupTasks = yesterdayTasks.filter((t) => !t.completed);
    }

    const lifetimeTasks = tasksByKind.get("lifetime") ?? [];

    const lifetimeProgress =
      lifetimeTasks.length > 0 ? lifetimeTasks.filter((t) => t.completed).length / lifetimeTasks.length : 0;

    this.lastLifetimeProgress = lifetimeProgress;
    this.lastRenderedDayKey = formatIsoDate(now);

    const snapshots: ColumnSnapshot[] = activeKinds.map((kind) => ({
      meta:
        kind === "lifetime"
          ? store.resolveColumnMeta("lifetime", now, this.offsets, lifetimeProgress)
          : (initialMetas.get(kind) ?? store.resolveColumnMeta(kind, now, this.offsets)),
      tasks: tasksByKind.get(kind) ?? [],
      notes: notesByKind.get(kind) ?? "",
    }));

    return { snapshots, catchupTasks, yesterdayTarget, showCatchup };
  }

  private async renderView(): Promise<void> {
    const now = new Date();
    const { settings } = this.plugin;
    const focusToRestore = this.captureCurrentFocus();
    this.pendingFocus = null;
    const scrollState = this.captureScrollState();

    const visibleKinds = ALL_HORIZONS.filter((k) => settings.visibleHorizons[k]);
    const activeKinds: HorizonKind[] = visibleKinds.length > 0 ? visibleKinds : ["day"];

    const { snapshots, catchupTasks, yesterdayTarget, showCatchup } = await this.loadSnapshots(now, activeKinds);

    this.lastSnapshots = snapshots;

    if (this.activeTag !== null && !this.hasTagInSnapshots(this.activeTag, snapshots, catchupTasks)) {
      this.activeTag = null;
    }

    this.pendingFlushes.clear();
    this.clearRenderComponent();
    const renderComp = new Component();
    this.renderComponent = renderComp;
    this.addChild(renderComp);
    this.timelineTracks.clear();

    const fragment = createFragment();
    const shell = createDiv({ cls: "tb-shell" });

    this.liveRegionEl = shell.createDiv({
      cls: SR_ONLY_CLASS,
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });

    this.buildTopBar(shell);

    const grid = shell.createDiv({
      cls: "tb-columns",
      attr: { role: "region" },
    });

    for (const snap of snapshots) {
      const colCatchup = snap.meta.kind === "day" && showCatchup ? catchupTasks : [];
      this.buildColumn(grid, snap, colCatchup, yesterdayTarget, renderComp);
    }

    fragment.append(shell);
    this.contentEl.empty();
    this.contentEl.append(fragment);

    this.restoreScrollState(scrollState);
    this.restoreFocus(focusToRestore);

    if (this.pendingAnnouncement !== null && this.liveRegionEl !== null) {
      const msg = this.pendingAnnouncement;
      this.pendingAnnouncement = null;
      this.liveRegionEl.textContent = msg;
    }
  }

  private buildTopBar(parent: HTMLElement): void {
    const { settings } = this.plugin;

    const bar = parent.createDiv({
      cls: "tb-topbar",
      attr: { role: "toolbar" },
    });

    const left = bar.createDiv({ cls: "tb-topbar-group tb-topbar-left" });
    left.createSpan({ cls: "tb-brand", text: "Timeburn" });

    if (this.activeTag !== null) {
      const clearTagBtn = left.createEl("button", {
        cls: "tb-pill-btn tb-tag-filter is-active",
        text: `${this.activeTag} ×`,
        attr: {
          type: "button",
          "aria-label": `Clear ${this.activeTag} filter`,
          title: `Clear ${this.activeTag} filter`,
          "data-control-id": TAG_FILTER_CONTROL,
        },
      });

      clearTagBtn.addEventListener("click", () => {
        this.activeTag = null;
        this.announce("Cleared tag filter");
        void this.refresh();
      });
    }

    const hideDoneBtn = left.createEl("button", {
      cls: `tb-text-btn ${settings.hideCompleted ? "is-active" : ""}`,
      text: settings.hideCompleted ? "Show completed" : "Hide completed",
      attr: {
        type: "button",
        "aria-pressed": String(settings.hideCompleted),
        title: settings.hideCompleted ? "Show completed (H)" : "Hide completed (H)",
        "data-control-id": "hide-completed",
      },
    });

    hideDoneBtn.addEventListener("click", () => {
      settings.hideCompleted = !settings.hideCompleted;
      this.pendingFocus = { type: "control", controlId: "hide-completed" };
      void this.plugin.saveSettings();
    });

    const right = bar.createDiv({ cls: "tb-topbar-group tb-topbar-right" });

    if (this.hasAnyOffset()) {
      const todayBtn = right.createEl("button", {
        cls: "tb-pill-btn tb-today-reset is-accent",
        text: "Today",
        attr: {
          type: "button",
          title: "Jump all columns back to today (T)",
          "data-control-id": "reset-today",
        },
      });

      todayBtn.addEventListener("click", () => {
        this.resetToToday();
      });
    }

    const toggles = right.createDiv({
      cls: "tb-topbar-group tb-horizon-toggles",
      attr: { role: "group" },
    });

    for (const kind of ALL_HORIZONS) {
      const isVisible = settings.visibleHorizons[kind];

      const btn = toggles.createEl("button", {
        cls: `tb-horizon-toggle ${isVisible ? "is-visible" : ""}`,
        text: HORIZON_SHORT_LABEL[kind],
        attr: {
          type: "button",
          "aria-pressed": String(isVisible),
          "aria-label": `Toggle ${HORIZON_SHORT_LABEL[kind]} column`,
          title: `Toggle ${HORIZON_SHORT_LABEL[kind]} column (press ${HORIZON_KEY_HINT[kind]} to add goal)`,
          "data-control-id": `toggle-${kind}`,
        },
      });

      btn.addEventListener("click", () => {
        const visibleCount = ALL_HORIZONS.filter((k) => settings.visibleHorizons[k]).length;

        if (isVisible && visibleCount <= 1) return;

        settings.visibleHorizons[kind] = !isVisible;
        this.pendingFocus = { type: "control", controlId: `toggle-${kind}` };
        void this.plugin.saveSettings();
      });
    }

    const settingsBtn = right.createEl("button", {
      cls: "tb-icon-btn",
      attr: {
        type: "button",
        "aria-label": "Timeburn settings",
        title: "Settings",
        "data-control-id": "open-settings",
      },
    });

    setIcon(settingsBtn, "settings");
    settingsBtn.addEventListener("click", () => {
      this.plugin.openSettings();
    });
  }

  private filterTasks(tasks: TimeburnTask[]): TimeburnTask[] {
    const { hideCompleted } = this.plugin.settings;
    const tagLower = this.activeTag?.toLowerCase() ?? null;

    return tasks.filter((task) => {
      if (hideCompleted && task.completed) return false;

      if (tagLower !== null && !task.tags.some((t) => t.toLowerCase() === tagLower)) {
        return false;
      }

      return true;
    });
  }

  private columnTaskLocation(meta: HorizonColumnMeta): TaskLocation {
    return {
      filePath: meta.filePath,
      section: meta.taskSection,
      anchorDate: meta.anchorDate,
    };
  }

  private buildColumn(
    grid: HTMLElement,
    snapshot: ColumnSnapshot,
    catchupTasks: TimeburnTask[],
    yesterdayTarget: TaskLocation | null,
    renderComp: Component,
  ): void {
    const { meta, tasks } = snapshot;
    const { settings } = this.plugin;
    const filteredTasks = this.filterTasks(tasks);
    const filteredCatchup = this.filterTasks(catchupTasks);
    const headingId = `tb-heading-${meta.kind}`;

    const col = grid.createEl("section", {
      cls: `tb-column tb-column--${meta.kind}`,
      attr: {
        "data-horizon": meta.kind,
        "aria-labelledby": headingId,
      },
    });

    const targetLoc = this.columnTaskLocation(meta);
    this.wireColumnDropTarget(col, targetLoc);

    this.buildProgressStripe(col, meta, tasks);
    this.buildColumnHeader(col, meta, headingId);

    const scrollArea = col.createDiv({
      cls: "tb-col-scroll",
      attr: { "data-horizon": meta.kind },
    });

    if (meta.kind === "day" && filteredCatchup.length > 0 && yesterdayTarget !== null) {
      this.buildCatchupSection(scrollArea, filteredCatchup, yesterdayTarget, targetLoc, renderComp);
    }

    if (meta.kind === "lifetime" && filteredTasks.length === 0 && this.activeTag === null) {
      scrollArea.createDiv({
        cls: "tb-empty-hint",
        text: "So far, you haven’t added any lifetime goal.",
      });
    }

    const listEl = scrollArea.createDiv({
      cls: "tb-task-list",
      attr: { role: "list" },
    });

    for (const task of filteredTasks) {
      this.buildTaskRow(listEl, task, meta.kind, meta.taskSection, targetLoc, renderComp);
    }

    this.buildQuickAdd(scrollArea, meta);

    if (settings.showInlineNotes) {
      this.buildInlineNotesCanvas(scrollArea, snapshot);
    }

    this.buildColumnFooter(col, meta);
  }

  private buildInlineNotesCanvas(parent: HTMLElement, snapshot: ColumnSnapshot): void {
    const { meta, notes } = snapshot;
    const notesId = `tb-notes-${meta.kind}`;

    const area = parent.createDiv({ cls: "tb-notes-area" });
    area.createEl("label", {
      cls: SR_ONLY_CLASS,
      text: meta.notesLabel,
      attr: { for: notesId },
    });

    const textarea = area.createEl("textarea", {
      cls: "tb-notes-canvas",
      attr: {
        id: notesId,
        "data-horizon": meta.kind,
        placeholder: `${meta.notesLabel}…`,
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    textarea.value = notes;

    let lastSaved = notes.replaceAll("\r\n", "\n").trim();
    let saveTimer: number | null = null;
    let composingEndedRecently = false;

    const syncHeight = () => {
      textarea.addClass("is-measuring");
      const minH = Math.max(textarea.scrollHeight, 120);
      textarea.removeClass("is-measuring");
      textarea.setCssProps({ "--tb-notes-height": `${minH}px` });
    };

    const persistNow = async () => {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
        saveTimer = null;
      }

      const nextValue = textarea.value.replaceAll("\r\n", "\n").trim();

      if (nextValue === lastSaved) return;

      const previousSaved = lastSaved;
      lastSaved = nextValue;

      try {
        await this.plugin.store.saveNotes(
          {
            filePath: meta.filePath,
            section: meta.notesSection,
            anchorDate: meta.anchorDate,
          },
          nextValue,
        );
      } catch (error) {
        lastSaved = previousSaved;
        console.error("Timeburn failed to save notes:", error);
        new Notice("Could not save notes. Check note path settings and try again.");
      }
    };

    this.pendingFlushes.add(persistNow);

    textarea.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    textarea.addEventListener("focus", () => {
      this.isEditingInline = true;
    });

    textarea.addEventListener("input", () => {
      syncHeight();

      if (saveTimer !== null) window.clearTimeout(saveTimer);

      saveTimer = window.setTimeout(() => {
        saveTimer = null;
        void persistNow();
      }, 450);
    });

    textarea.addEventListener("blur", () => {
      void persistNow().finally(() => {
        this.isEditingInline = false;

        if (this.pendingRender) {
          this.pendingRender = false;
          void this.refresh();
        }
      });
    });

    textarea.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      const isExitKey = evt.key === "Escape" || ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter");

      if (isExitKey) {
        evt.preventDefault();
        evt.stopPropagation();
        this.contentEl.focus({ preventScroll: true });
      }
    });

    area.addEventListener("click", (evt) => {
      if (evt.target === area) {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
    });

    window.requestAnimationFrame(syncHeight);
  }

  private async renderTaskMarkdown(
    body: string,
    textEl: HTMLElement,
    filePath: string,
    renderComp: Component,
  ): Promise<void> {
    await MarkdownRenderer.render(this.app, body, textEl, filePath, renderComp);
    this.wireRenderedLinks(textEl, filePath);
  }

  private wireRenderedLinks(container: HTMLElement, sourcePath: string): void {
    for (const anchor of container.querySelectorAll<HTMLAnchorElement>("a.internal-link")) {
      const href = anchor.dataset.href ?? anchor.getAttribute("href") ?? "";

      if (href.length > 0) {
        anchor.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          void this.app.workspace.openLinkText(href, sourcePath, e.metaKey || e.ctrlKey);
        });
        anchor.addEventListener("mouseenter", (e) => {
          this.app.workspace.trigger("hover-link", {
            event: e,
            source: VIEW_TYPE_TIMEBURN,
            hoverParent: this,
            targetEl: anchor,
            linktext: href,
            sourcePath,
          });
        });
      }
    }

    for (const anchor of container.querySelectorAll<HTMLAnchorElement>("a.external-link")) {
      anchor.addEventListener("click", (e) => {
        e.stopPropagation();
      });
    }

    for (const tagLink of container.querySelectorAll<HTMLAnchorElement>("a.tag")) {
      tagLink.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const label = tagLink.textContent.trim();

        if (label.length > 0) {
          this.activeTag = this.activeTag === label ? null : label;
          void this.refresh();
        }
      });
    }
  }

  private updateTimelinesInPlace(now: Date): void {
    const { settings } = this.plugin;

    for (const [kind, track] of this.timelineTracks) {
      const offset = kind === "lifetime" ? 0 : this.offsets[kind];
      const timeline = getTimelineModel(kind, now, offset, settings, this.lastLifetimeProgress);
      this.renderTimelineTrack(track, timeline);
    }
  }

  private renderTimelineTrack(track: HTMLElement, timeline: TimelineModel): void {
    const percent = Math.round(timeline.progress * 100);
    track.setAttr("aria-valuenow", String(percent));
    track.empty();
    track.removeClasses([
      "tb-timeline--segments",
      "tb-timeline--bar-dots",
      "tb-timeline--continuous",
      "is-dots-sm",
      "is-dots-md",
    ]);

    if (timeline.variant === "segments") {
      track.addClass("tb-timeline--segments");

      for (const segment of timeline.segments) {
        const segEl = track.createDiv({
          cls: `tb-timeline-seg is-${segment.state}`,
          attr: { title: segment.label },
        });

        const fillEl = segEl.createDiv({ cls: "tb-timeline-seg-fill" });
        fillEl.setCssProps({ "--tb-fill": String(segment.fill) });
      }

      return;
    }

    if (timeline.variant === "bar-dots") {
      track.addClass("tb-timeline--bar-dots", `is-dots-${timeline.dotSize}`);

      if (timeline.elapsedUnits > 0) {
        const barEl = track.createDiv({ cls: "tb-timeline-bar" });
        barEl.setCssProps({ "--tb-flex": String(timeline.elapsedUnits) });
      }

      if (timeline.currentGapUnits > 0) {
        const gapEl = track.createDiv({ cls: "tb-timeline-gap" });
        gapEl.setCssProps({ "--tb-flex": String(timeline.currentGapUnits) });
      }

      for (let i = 0; i < timeline.remainingDots; i++) {
        const slot = track.createDiv({ cls: "tb-timeline-dot-slot" });
        slot.createSpan({ cls: "tb-timeline-dot" });
      }

      return;
    }

    track.addClass("tb-timeline--continuous");
    const fill = track.createDiv({ cls: "tb-progress-fill" });
    fill.setCssProps({ "--tb-fill": String(timeline.progress) });
  }

  private buildProgressStripe(col: HTMLElement, meta: HorizonColumnMeta, allTasks: TimeburnTask[]): void {
    const row = col.createDiv({ cls: "tb-progress-row" });

    const track = row.createDiv({
      cls: "tb-progress-track",
      attr: {
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": String(Math.round(meta.progress * 100)),
      },
    });

    this.renderTimelineTrack(track, meta.timeline);
    this.timelineTracks.set(meta.kind, track);

    const remaining = allTasks.filter((t) => !t.completed).length;
    const completed = allTasks.length - remaining;

    if (allTasks.length > 0) {
      const indicator = row.createDiv({
        cls: "tb-progress-indicator",
        attr: { title: `${completed} completed, ${remaining} remaining` },
      });

      if (remaining > 0) {
        indicator.createSpan({ cls: "tb-progress-count", text: String(remaining) });
      }

      const dotsWrap = indicator.createSpan({
        cls: "tb-progress-dots",
        attr: { "aria-hidden": "true" },
      });

      const maxDots = Math.min(allTasks.length, 4);
      const filledDots = Math.round((completed / allTasks.length) * maxDots);

      for (let i = 0; i < maxDots; i++) {
        dotsWrap.createSpan({
          cls: `tb-progress-dot ${i < filledDots ? "is-done" : ""}`,
        });
      }
    }
  }

  private buildColumnHeader(col: HTMLElement, meta: HorizonColumnMeta, headingId: string): void {
    const header = col.createDiv({
      cls: `tb-col-header ${meta.kind === "day" ? "tb-col-header--day" : ""}`,
    });

    const titleGroup = header.createDiv({ cls: "tb-col-title-group" });
    titleGroup.createEl("h2", {
      cls: "tb-col-title",
      text: meta.title,
      attr: { id: headingId },
    });

    const hasSubtitle = meta.subtitle.length > 0;
    const hasNoteTitle = meta.noteTitle !== undefined && meta.noteTitle.length > 0;

    if (hasSubtitle || hasNoteTitle) {
      const metaBlock = titleGroup.createDiv({ cls: "tb-col-meta" });

      if (hasSubtitle) {
        metaBlock.createSpan({ cls: "tb-col-subtitle", text: meta.subtitle });
      }

      if (hasNoteTitle && meta.noteTitle !== undefined) {
        metaBlock.createSpan({ cls: "tb-col-note-sep", text: "·" });
        metaBlock.createSpan({ cls: "tb-col-note-title", text: meta.noteTitle });
      }
    }

    header.addEventListener("contextmenu", (evt) => {
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("Open note")
          .setIcon("file-text")
          .onClick(() => {
            void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate);
          }),
      );

      if (this.plugin.settings.showInlineNotes) {
        menu.addItem((item) =>
          item
            .setTitle(`Edit ${meta.notesLabel.toLowerCase()}`)
            .setIcon("pen-line")
            .onClick(() => {
              this.focusNotesEditor(meta.kind);
            }),
        );
      }

      if (meta.kind !== "lifetime") {
        const navKind: NavigableHorizon = meta.kind;

        if (this.offsets[navKind] !== 0) {
          menu.addItem((item) =>
            item
              .setTitle("Return to current")
              .setIcon("rotate-ccw")
              .onClick(() => {
                this.offsets[navKind] = 0;
                void this.refresh();
              }),
          );
        }
      }

      menu.showAtMouseEvent(evt);
    });
  }

  private buildCatchupSection(
    parent: HTMLElement,
    tasks: TimeburnTask[],
    yesterdayTarget: TaskLocation,
    todayTarget: TaskLocation,
    renderComp: Component,
  ): void {
    const section = parent.createDiv({ cls: "tb-catchup" });
    const headerRow = section.createDiv({ cls: "tb-catchup-header" });

    const catchupHeadingId = "tb-catchup-heading";

    const toggleBtn = headerRow.createEl("button", {
      cls: "tb-catchup-toggle",
      attr: {
        id: catchupHeadingId,
        type: "button",
        "aria-expanded": String(!this.catchupCollapsed),
        "data-control-id": "catchup-toggle",
      },
    });

    toggleBtn.createSpan({ text: `Catch up with yesterday (${tasks.length})` });

    const chev = toggleBtn.createSpan({
      cls: "tb-catchup-chevron",
      attr: { "aria-hidden": "true" },
    });

    setIcon(chev, this.catchupCollapsed ? "chevron-right" : "chevron-down");
    toggleBtn.addEventListener("click", () => {
      this.catchupCollapsed = !this.catchupCollapsed;
      this.pendingFocus = { type: "control", controlId: "catchup-toggle" };
      void this.refresh();
    });

    const moveAllBtn = headerRow.createEl("button", {
      cls: "tb-catchup-move-all",
      text: "Move all",
      attr: {
        type: "button",
        title: "Move all unfinished tasks from yesterday to today",
      },
    });

    moveAllBtn.addEventListener("click", () => {
      void this.moveAllCatchupTasks(tasks, yesterdayTarget, todayTarget);
    });

    if (!this.catchupCollapsed) {
      const list = section.createDiv({
        cls: "tb-task-list tb-catchup-list",
        attr: { role: "list", "aria-labelledby": catchupHeadingId },
      });

      for (const task of tasks) {
        this.buildTaskRow(list, task, "catchup", yesterdayTarget.section, todayTarget, renderComp);
      }
    }
  }

  private async moveAllCatchupTasks(
    tasks: TimeburnTask[],
    yesterdayTarget: TaskLocation,
    todayTarget: TaskLocation,
  ): Promise<void> {
    const ordered = tasks.toSorted((a, b) => b.lineIndex - a.lineIndex);

    for (const task of ordered) {
      await this.plugin.store.moveTask(
        {
          filePath: yesterdayTarget.filePath,
          lineIndex: task.lineIndex,
          section: yesterdayTarget.section,
        },
        todayTarget,
      );
    }

    this.announce(`Moved ${tasks.length} goals to today`);
  }

  private buildTaskRow(
    listEl: HTMLElement,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    columnTarget: TaskLocation,
    renderComp: Component,
  ): void {
    const clampedDepth = Math.min(task.depth, 4);
    const subtaskCls = clampedDepth > 0 ? "is-subtask" : "";

    const row = listEl.createDiv({
      cls: `tb-task ${task.completed ? "is-completed" : ""} ${subtaskCls}`.trim(),
      attr: {
        role: "listitem",
        tabindex: "0",
        draggable: "true",
        "data-file": task.filePath,
        "data-line": String(task.lineIndex),
        "data-horizon": sourceKind,
      },
    });

    if (clampedDepth > 0) {
      row.setCssProps({ "--tb-depth": String(clampedDepth) });
    }

    this.buildTaskCheckbox(row, task);
    const bodyWrap = this.buildTaskBody(row, task, renderComp);

    row.addEventListener("keydown", (evt) => {
      this.handleTaskRowKeydown(evt, row, task, sourceKind, sourceSection, bodyWrap);
    });

    this.buildTaskActions(row, task, sourceKind, sourceSection, columnTarget, bodyWrap);
    this.wireTaskDrag(row, task, sourceKind, sourceSection, columnTarget);
  }

  private buildTaskCheckbox(row: HTMLElement, task: TimeburnTask): void {
    const checkBtn = row.createEl("button", {
      cls: `tb-checkbox ${task.completed ? "is-checked" : ""}`,
      attr: {
        type: "button",
        role: "checkbox",
        tabindex: "-1",
        "aria-checked": String(task.completed),
      },
    });

    checkBtn.createSpan({
      cls: SR_ONLY_CLASS,
      text: task.completed ? `Mark "${task.text}" incomplete` : `Mark "${task.text}" complete`,
    });

    if (task.completed) {
      const tick = checkBtn.createSpan({
        cls: "tb-checkbox-icon",
        attr: { "aria-hidden": "true" },
      });

      setIcon(tick, "check");
    }

    checkBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.toggleTaskWithFocus(task);
    });
  }

  private buildTaskBody(row: HTMLElement, task: TimeburnTask, renderComp: Component): HTMLElement {
    const bodyWrap = row.createDiv({ cls: "tb-task-body" });
    const { body, trailingTags } = splitTrailingTags(task.text);

    const textEl = bodyWrap.createDiv({ cls: "tb-task-text" });
    void this.renderTaskMarkdown(body, textEl, task.filePath, renderComp);

    if (trailingTags.length > 0) {
      const tagsEl = bodyWrap.createDiv({ cls: "tb-task-tags" });

      for (const tag of trailingTags) {
        const isActive = this.activeTag?.toLowerCase() === tag.toLowerCase();

        const tagBtn = tagsEl.createEl("button", {
          cls: `tb-task-tag ${isActive ? "is-active" : ""}`,
          text: tag,
          attr: {
            type: "button",
            "aria-pressed": String(isActive),
          },
        });

        tagBtn.addEventListener("click", (evt) => {
          evt.stopPropagation();
          this.activeTag = isActive ? null : tag;
          void this.refresh();
        });
      }
    }

    bodyWrap.addEventListener("click", (evt) => {
      const target = evt.target instanceof HTMLElement ? evt.target : null;

      if (target === null || target.closest("a, button") !== null) return;

      this.startInlineEdit(bodyWrap, task);
    });

    return bodyWrap;
  }

  private buildTaskActions(
    row: HTMLElement,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    columnTarget: TaskLocation,
    bodyWrap: HTMLElement,
  ): void {
    const actions = row.createDiv({ cls: "tb-task-actions" });

    if (sourceKind === "catchup") {
      const moveBtn = actions.createEl("button", {
        cls: "tb-icon-btn tb-task-action-btn",
        attr: {
          type: "button",
        },
      });

      moveBtn.createSpan({ cls: SR_ONLY_CLASS, text: `Move "${task.text}" to today` });
      setIcon(moveBtn, "arrow-down");
      moveBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        this.announce(`Moved "${task.text}" to today`);
        void this.plugin.store.moveTask(
          { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
          columnTarget,
        );
      });
    }

    const menuBtn = actions.createEl("button", {
      cls: "tb-icon-btn tb-task-action-btn",
      attr: {
        type: "button",
        "aria-haspopup": "menu",
      },
    });

    menuBtn.createSpan({ cls: SR_ONLY_CLASS, text: `Options for "${task.text}"` });
    setIcon(menuBtn, "more-horizontal");
    menuBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.openTaskMenu(evt, row, task, sourceSection, bodyWrap);
    });

    row.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      this.openTaskMenu(evt, row, task, sourceSection, bodyWrap);
    });
  }

  private wireTaskDrag(
    row: HTMLElement,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    columnTarget: TaskLocation,
  ): void {
    row.addEventListener("dragstart", (evt) => {
      this.dragPayload = {
        filePath: task.filePath,
        lineIndex: task.lineIndex,
        section: sourceSection,
        kind: sourceKind,
      };
      row.addClass("is-dragging");
      evt.dataTransfer?.setData("text/plain", task.text);

      if (evt.dataTransfer !== null) {
        evt.dataTransfer.effectAllowed = "move";
      }
    });

    row.addEventListener("dragend", () => {
      this.dragPayload = null;
      row.removeClass("is-dragging");
      this.clearDropHighlights();
    });

    if (sourceKind === "catchup") return;

    row.addEventListener("dragover", (evt) => {
      if (this.dragPayload === null) return;

      evt.preventDefault();
      evt.stopPropagation();

      if (evt.dataTransfer !== null) evt.dataTransfer.dropEffect = "move";
      row.addClass(DROP_BEFORE_CLASS);
    });

    row.addEventListener("dragleave", () => {
      row.removeClass(DROP_BEFORE_CLASS);
    });

    row.addEventListener("drop", (evt) => {
      if (this.dragPayload === null) return;

      evt.preventDefault();
      evt.stopPropagation();
      const payload = this.dragPayload;
      this.dragPayload = null;
      this.clearDropHighlights();

      void this.plugin.store.moveTask(
        {
          filePath: payload.filePath,
          lineIndex: payload.lineIndex,
          section: payload.section,
        },
        columnTarget,
        task.lineIndex,
      );
    });
  }

  private toggleTaskWithFocus(task: TimeburnTask): void {
    this.pendingFocus = {
      type: "task",
      filePath: task.filePath,
      lineIndex: task.lineIndex,
    };
    this.announce(task.completed ? `Marked incomplete: ${task.text}` : `Completed: ${task.text}`);
    void this.plugin.store.toggleTask(task.filePath, task.lineIndex);
  }

  private handleTaskRowKeydown(
    evt: KeyboardEvent,
    row: HTMLElement,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): void {
    if (isImeComposing(evt) || isEditableElement(evt.target)) return;

    if (evt.altKey && !evt.metaKey && !evt.ctrlKey) {
      this.handleTaskAltMove(evt, row, task, sourceKind, sourceSection);

      return;
    }

    const key = evt.key.toLowerCase();
    const isMenuKey = (key === "m" && hasNoModifiers(evt)) || (evt.key === "F10" && evt.shiftKey);

    if (isMenuKey) {
      if (!evt.repeat) {
        evt.preventDefault();
        evt.stopPropagation();
        this.openTaskMenuAtElement(row, task, sourceSection, bodyWrap);
      }

      return;
    }

    const isPrimaryOnly = (evt.metaKey || evt.ctrlKey) && !evt.altKey && !evt.shiftKey;

    if (isPrimaryOnly && (evt.key === "]" || evt.key === "[")) {
      evt.preventDefault();
      evt.stopPropagation();

      const delta: 1 | -1 = evt.key === "]" ? 1 : -1;
      this.pendingFocus = { type: "task", filePath: task.filePath, lineIndex: task.lineIndex };
      void this.plugin.store.indentTask(task.filePath, task.lineIndex, delta);

      return;
    }

    if (!hasNoPrimaryModifiers(evt)) return;

    this.handleTaskPrimaryKey(evt, row, task, bodyWrap, key);
  }

  private handleTaskAltMove(
    evt: KeyboardEvent,
    row: HTMLElement,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
  ): void {
    if (evt.key === "ArrowUp" || evt.key === "ArrowDown") {
      if (sourceKind === "catchup") return;

      evt.preventDefault();
      evt.stopPropagation();
      void this.keyboardReorderTask(row, task, evt.key === "ArrowUp" ? -1 : 1);

      return;
    }

    if (evt.key === "ArrowLeft" || evt.key === "ArrowRight") {
      evt.preventDefault();
      evt.stopPropagation();
      void this.keyboardMoveAcrossColumns(sourceKind, sourceSection, task, evt.key === "ArrowLeft" ? -1 : 1);
    }
  }

  private handleTaskPrimaryKey(
    evt: KeyboardEvent,
    row: HTMLElement,
    task: TimeburnTask,
    bodyWrap: HTMLElement,
    key: string,
  ): void {
    if (evt.key === " ") {
      if (!evt.repeat) {
        evt.preventDefault();
        evt.stopPropagation();
        this.toggleTaskWithFocus(task);
      }

      return;
    }

    if (evt.key === "Enter" || key === "e") {
      if (!evt.repeat) {
        evt.preventDefault();
        evt.stopPropagation();
        this.startInlineEdit(bodyWrap, task);
      }

      return;
    }

    const verticalDelta = this.getVerticalDelta(evt.key, key);

    if (verticalDelta !== null) {
      evt.preventDefault();
      evt.stopPropagation();
      this.moveFocusVertically(row, verticalDelta);

      return;
    }

    if (evt.key === "ArrowLeft" || evt.key === "ArrowRight") {
      evt.preventDefault();
      evt.stopPropagation();
      this.moveFocusHorizontally(row, evt.key === "ArrowLeft" ? -1 : 1);
    }
  }

  private getVerticalDelta(rawKey: string, lowerKey: string): 1 | -1 | null {
    if (rawKey === "ArrowDown" || lowerKey === "j") return 1;

    if (rawKey === "ArrowUp" || lowerKey === "k") return -1;

    return null;
  }

  private moveFocusVertically(currentRow: HTMLElement, delta: 1 | -1): void {
    const col = currentRow.closest<HTMLElement>(COLUMN_SELECTOR);

    if (col === null) return;

    const focusables = [
      ...col.querySelectorAll<HTMLElement>(`${TASK_SELECTOR}, ${QUICK_ADD_SELECTOR}, ${NOTES_CANVAS_SELECTOR}`),
    ];

    const idx = focusables.indexOf(currentRow);

    if (idx === -1) return;

    focusables.at(idx + delta)?.focus();
  }

  private moveFocusHorizontally(currentEl: HTMLElement, delta: 1 | -1): void {
    const cols = [...this.contentEl.querySelectorAll<HTMLElement>(COLUMN_SELECTOR)];
    const currentCol = currentEl.closest<HTMLElement>(COLUMN_SELECTOR);

    if (currentCol === null) return;

    const targetCol = cols.at(cols.indexOf(currentCol) + delta);

    if (targetCol === undefined) return;

    const firstTask = targetCol.querySelector<HTMLElement>(TASK_SELECTOR);

    if (firstTask === null) {
      targetCol.querySelector<HTMLInputElement>(QUICK_ADD_SELECTOR)?.focus();
    } else {
      firstTask.focus();
    }
  }

  private async keyboardReorderTask(row: HTMLElement, task: TimeburnTask, delta: 1 | -1): Promise<void> {
    const list = row.closest<HTMLElement>(".tb-task-list");

    if (list === null) return;

    const rows = [...list.querySelectorAll<HTMLElement>(TASK_SELECTOR)];
    const swapWith = rows.at(rows.indexOf(row) + delta);
    const neighborLineStr = swapWith?.dataset.line;

    if (neighborLineStr === undefined) return;

    const neighborLine = Math.trunc(Number(neighborLineStr));
    const targetLine = delta < 0 ? neighborLine : neighborLine + 1;

    this.pendingFocus = {
      type: "task",
      filePath: task.filePath,
      lineIndex: neighborLine,
    };
    await this.plugin.store.reorderTask(task.filePath, task.lineIndex, targetLine);
  }

  private async keyboardMoveAcrossColumns(
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    task: TimeburnTask,
    delta: 1 | -1,
  ): Promise<void> {
    const snapshots = this.lastSnapshots;

    if (snapshots.length < 2) return;

    const currentIdx = sourceKind === "catchup" ? 0 : snapshots.findIndex((s) => s.meta.kind === sourceKind);

    if (currentIdx === -1) return;

    const targetSnap = snapshots.at(currentIdx + delta);

    if (targetSnap === undefined) return;

    this.pendingFocus = { type: "quick-add", kind: targetSnap.meta.kind };
    this.announce(`Moved "${task.text}" to ${targetSnap.meta.title}`);
    await this.plugin.store.moveTask(
      { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
      this.columnTaskLocation(targetSnap.meta),
    );
  }

  private startInlineEdit(bodyWrap: HTMLElement, task: TimeburnTask): void {
    if (bodyWrap.hasClass("is-editing")) return;

    this.isEditingInline = true;
    bodyWrap.addClass("is-editing");
    bodyWrap.empty();

    const input = bodyWrap.createEl("input", {
      cls: "tb-inline-edit",
      type: "text",
      value: task.text,
      attr: {
        "aria-label": "Edit goal text",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    let finished = false;
    let composingEndedRecently = false;

    input.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    const commit = async () => {
      if (finished) return;
      finished = true;

      const nextValue = input.value.trim();
      this.pendingFocus = {
        type: "task",
        filePath: task.filePath,
        lineIndex: task.lineIndex,
      };

      if (nextValue !== task.text) {
        try {
          await this.plugin.store.updateTask(task.filePath, task.lineIndex, nextValue);
          this.announce(nextValue.length > 0 ? `Updated goal: ${nextValue}` : "Deleted goal");
        } catch (error) {
          console.error("Timeburn failed to update goal:", error);
          new Notice("Could not update goal. Please try again.");
        }
      }

      this.finishInlineEditMode(true);
    };

    const cancel = () => {
      if (finished) return;
      finished = true;
      this.pendingFocus = {
        type: "task",
        filePath: task.filePath,
        lineIndex: task.lineIndex,
      };
      this.finishInlineEditMode(true);
    };

    input.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        void commit();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        cancel();
      }
    });
    input.addEventListener("blur", () => {
      void commit();
    });

    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  private startInlineSubtaskAdd(parentRow: HTMLElement, parentTask: TimeburnTask): void {
    const existingInput = parentRow.parentElement?.querySelector<HTMLInputElement>(".tb-subtask-add-input");

    if (existingInput !== null && existingInput !== undefined) {
      existingInput.focus();

      return;
    }

    const nextDepth = Math.min(parentTask.depth + 1, 4);
    const draftRow = createDiv({ cls: "tb-task is-subtask tb-subtask-draft" });
    draftRow.setCssProps({ "--tb-depth": String(nextDepth) });
    draftRow.createDiv({ cls: "tb-ghost-checkbox", attr: { "aria-hidden": "true" } });

    const input = draftRow.createEl("input", {
      cls: "tb-inline-edit tb-subtask-add-input",
      type: "text",
      attr: {
        placeholder: "Add subtask…",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    parentRow.after(draftRow);

    let finished = false;
    let composingEndedRecently = false;

    input.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    const cancel = () => {
      if (finished) return;

      finished = true;
      draftRow.remove();
      parentRow.focus();
    };

    const commit = async () => {
      if (finished) return;

      finished = true;
      const value = input.value.trim();
      draftRow.remove();

      if (value.length === 0) {
        parentRow.focus();

        return;
      }

      const insertedLine = await this.plugin.store.addSubtask(parentTask.filePath, parentTask.lineIndex, value);

      if (insertedLine !== null) {
        this.pendingFocus = { type: "task", filePath: parentTask.filePath, lineIndex: insertedLine };
        this.announce(`Added subtask: ${value}`);
      }
    };

    input.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        void commit();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        cancel();
      }
    });
    input.addEventListener("blur", () => {
      void commit();
    });

    input.focus();
  }

  private createTaskMenu(
    row: HTMLElement,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): Menu {
    const now = new Date();
    const { store } = this.plugin;
    const menu = new Menu();

    menu.addItem((item) =>
      item
        .setTitle("Edit")
        .setIcon("pencil")
        .onClick(() => {
          this.startInlineEdit(bodyWrap, task);
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle("Add subtask")
        .setIcon("corner-down-right")
        .onClick(() => {
          this.startInlineSubtaskAdd(row, task);
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle("Indent")
        .setIcon("indent-increase")
        .onClick(() => {
          this.pendingFocus = { type: "task", filePath: task.filePath, lineIndex: task.lineIndex };
          void store.indentTask(task.filePath, task.lineIndex, 1);
        }),
    );

    if (task.depth > 0) {
      menu.addItem((item) =>
        item
          .setTitle("Outdent")
          .setIcon("indent-decrease")
          .onClick(() => {
            this.pendingFocus = { type: "task", filePath: task.filePath, lineIndex: task.lineIndex };
            void store.indentTask(task.filePath, task.lineIndex, -1);
          }),
      );
    }

    menu.addSeparator();

    const dayNow = store.resolveColumnMeta("day", now, this.offsets);

    const dayNext = store.resolveColumnMeta("day", now, {
      ...this.offsets,
      day: this.offsets.day + 1,
    });

    const weekNow = store.resolveColumnMeta("week", now, this.offsets);
    const monthNow = store.resolveColumnMeta("month", now, this.offsets);
    const yearNow = store.resolveColumnMeta("year", now, this.offsets);
    const lifeNow = store.resolveColumnMeta("lifetime", now, this.offsets);

    const moveTargets: { label: string; target: TaskLocation }[] = [
      { label: "Move to today", target: this.columnTaskLocation(dayNow) },
      { label: "Move to tomorrow", target: this.columnTaskLocation(dayNext) },
      { label: "Move to week", target: this.columnTaskLocation(weekNow) },
      { label: "Move to month", target: this.columnTaskLocation(monthNow) },
      { label: "Move to year", target: this.columnTaskLocation(yearNow) },
      { label: "Move to lifetime", target: this.columnTaskLocation(lifeNow) },
    ];

    for (const entry of moveTargets) {
      const sameFile = normalizePath(entry.target.filePath) === normalizePath(task.filePath);
      const sameSec = sectionTargetsEqual(entry.target.section, sourceSection);

      if (!(sameFile && sameSec)) {
        menu.addItem((item) =>
          item
            .setTitle(entry.label)
            .setIcon("arrow-right")
            .onClick(() => {
              this.announce(`${entry.label}: ${task.text}`);
              void store.moveTask(
                {
                  filePath: task.filePath,
                  lineIndex: task.lineIndex,
                  section: sourceSection,
                },
                entry.target,
              );
            }),
        );
      }
    }

    menu.addSeparator();

    menu.addItem((item) =>
      item
        .setTitle("Open source note")
        .setIcon("file-text")
        .onClick(() => {
          void store.openNote(task.filePath, false);
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle("Delete")
        .setIcon("trash-2")
        .onClick(() => {
          this.pendingFocus = {
            type: "task",
            filePath: task.filePath,
            lineIndex: task.lineIndex,
          };
          this.announce(`Deleted goal: ${task.text}`);
          void store.deleteTask(task.filePath, task.lineIndex);
        }),
    );

    return menu;
  }

  private openTaskMenu(
    evt: MouseEvent,
    row: HTMLElement,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): void {
    this.createTaskMenu(row, task, sourceSection, bodyWrap).showAtMouseEvent(evt);
  }

  private openTaskMenuAtElement(
    el: HTMLElement,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): void {
    const rect = el.getBoundingClientRect();
    this.createTaskMenu(el, task, sourceSection, bodyWrap).showAtPosition({
      x: Math.round(rect.left + Math.min(rect.width - 24, 160)),
      y: Math.round(rect.bottom + 4),
    });
  }

  private buildQuickAdd(parent: HTMLElement, meta: HorizonColumnMeta): void {
    const inputId = `tb-add-${meta.kind}`;
    const form = parent.createEl("form", { cls: "tb-quick-add" });

    const label = form.createEl("label", {
      cls: "tb-quick-add-label",
      attr: { for: inputId },
    });

    label.createSpan({
      cls: SR_ONLY_CLASS,
      text: `Add goal to ${meta.title}`,
    });
    label.createDiv({ cls: "tb-ghost-checkbox", attr: { "aria-hidden": "true" } });

    const input = label.createEl("input", {
      cls: "tb-quick-add-input",
      type: "text",
      attr: {
        id: inputId,
        "data-horizon": meta.kind,
        placeholder: "Add goal…",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
        title: `Add goal to ${meta.title} (press ${HORIZON_KEY_HINT[meta.kind]})`,
      },
    });

    let isSubmitting = false;
    let composingEndedRecently = false;

    input.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    const submit = async () => {
      if (isSubmitting) return;

      const value = input.value.trim();

      if (value.length === 0) return;

      isSubmitting = true;
      input.disabled = true;

      try {
        const shouldAppendTag = this.activeTag !== null && !value.toLowerCase().includes(this.activeTag.toLowerCase());

        const withTag = shouldAppendTag ? `${value} ${this.activeTag}` : value;
        await this.plugin.store.addTask(this.columnTaskLocation(meta), withTag);
        input.value = "";
        this.pendingFocus = { type: "quick-add", kind: meta.kind };
        this.announce(`Added goal to ${meta.title}`);
      } catch (error) {
        console.error("Timeburn failed to add goal:", error);
        new Notice("Could not save goal. Check note path settings and try again.");
      } finally {
        isSubmitting = false;
        input.disabled = false;

        if (input.value.length > 0) input.focus();
      }
    };

    form.addEventListener("submit", (evt) => {
      evt.preventDefault();

      if (!composingEndedRecently) void submit();
    });

    input.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        input.value = "";
        this.contentEl.focus({ preventScroll: true });

        return;
      }

      if (evt.key === "ArrowUp" && input.value.length === 0) {
        const col = form.closest<HTMLElement>(COLUMN_SELECTOR);

        const tasks = col === null ? [] : [...col.querySelectorAll<HTMLElement>(TASK_SELECTOR)];

        const lastTask = tasks.at(-1);

        if (lastTask !== undefined) {
          evt.preventDefault();
          lastTask.focus();
        }
      }
    });
  }

  private buildColumnFooter(col: HTMLElement, meta: HorizonColumnMeta): void {
    const footer = col.createDiv({ cls: "tb-col-footer" });

    if (meta.kind === "lifetime") {
      const openBtn = footer.createEl("button", {
        cls: "tb-footer-main tb-footer-main--center tb-footer-main--full",
        attr: {
          type: "button",
          title: `Open ${meta.filePath}`,
          "data-control-id": "footer-lifetime",
        },
      });

      const titleRow = openBtn.createSpan({ cls: "tb-footer-title-row" });
      titleRow.createSpan({
        cls: "tb-footer-title",
        text: meta.footerTitle ?? "Open note",
      });

      const iconEl = titleRow.createSpan({
        cls: "tb-footer-arrow",
        attr: { "aria-hidden": "true" },
      });

      setIcon(iconEl, "arrow-up-right");

      if (meta.footerSubtitle !== undefined && meta.footerSubtitle.length > 0) {
        openBtn.createSpan({ cls: "tb-footer-subtitle", text: meta.footerSubtitle });
      }

      openBtn.addEventListener("click", () => {
        void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate);
      });

      return;
    }

    const navKind: NavigableHorizon = meta.kind;

    const prevHint =
      meta.prevTitle !== undefined && meta.prevSubtitle !== undefined
        ? `${meta.prevTitle}: ${meta.prevSubtitle} ([)`
        : `Previous ${meta.kind} ([)`;

    const prevBtn = footer.createEl("button", {
      cls: `tb-footer-step tb-footer-step--prev ${meta.offset === 0 ? "" : "is-shifted"}`,
      attr: {
        type: "button",
        "aria-label": prevHint,
        title: prevHint,
        "data-control-id": `prev-${meta.kind}`,
      },
    });

    setIcon(prevBtn, "arrow-left");
    prevBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.offsets[navKind] -= 1;
      this.pendingFocus = { type: "control", controlId: `prev-${meta.kind}` };
      void this.refresh();
    });

    const isOffset = meta.offset !== 0;
    const centerTitle = meta.footerTitle ?? meta.title;

    const centerTooltip = isOffset
      ? `Return ${meta.kind} column to ${centerTitle.toLowerCase()}`
      : `Open ${meta.filePath}`;

    const centerBtn = footer.createEl("button", {
      cls: `tb-footer-main tb-footer-main--center ${isOffset ? "is-reset" : ""}`,
      attr: {
        type: "button",
        title: centerTooltip,
        "data-control-id": `footer-${meta.kind}`,
      },
    });

    centerBtn.createSpan({ cls: "tb-footer-title", text: centerTitle });

    if (meta.footerSubtitle !== undefined && meta.footerSubtitle.length > 0) {
      centerBtn.createSpan({ cls: "tb-footer-subtitle", text: meta.footerSubtitle });
    }

    centerBtn.addEventListener("click", () => {
      if (isOffset) {
        this.offsets[navKind] = 0;
        this.pendingFocus = { type: "control", controlId: `footer-${meta.kind}` };
        this.announce(`Returned ${meta.kind} to ${centerTitle.toLowerCase()}`);
        void this.refresh();

        return;
      }

      void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate);
    });

    const nextHint =
      meta.nextTitle !== undefined && meta.nextSubtitle !== undefined
        ? `${meta.nextTitle}: ${meta.nextSubtitle} (])`
        : `Next ${meta.kind} (])`;

    const nextBtn = footer.createEl("button", {
      cls: "tb-footer-step tb-footer-step--next",
      attr: {
        type: "button",
        "aria-label": nextHint,
        title: nextHint,
        "data-control-id": `next-${meta.kind}`,
      },
    });

    setIcon(nextBtn, "arrow-right");
    nextBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.offsets[navKind] += 1;
      this.pendingFocus = { type: "control", controlId: `next-${meta.kind}` };
      void this.refresh();
    });
  }

  private wireColumnDropTarget(col: HTMLElement, target: TaskLocation): void {
    col.addEventListener("dragover", (evt) => {
      if (this.dragPayload === null) return;

      evt.preventDefault();

      if (evt.dataTransfer !== null) evt.dataTransfer.dropEffect = "move";
      col.addClass(DROP_TARGET_CLASS);
    });

    col.addEventListener("dragleave", (evt) => {
      const related = evt.relatedTarget instanceof Node ? evt.relatedTarget : null;

      if (related !== null && col.contains(related)) return;

      col.removeClass(DROP_TARGET_CLASS);
    });

    col.addEventListener("drop", (evt) => {
      if (this.dragPayload === null) return;

      evt.preventDefault();
      const payload = this.dragPayload;
      this.dragPayload = null;
      this.clearDropHighlights();

      const sameFile = normalizePath(payload.filePath) === normalizePath(target.filePath);
      const sameSec = sectionTargetsEqual(payload.section, target.section);

      if (sameFile && sameSec) return;

      void this.plugin.store.moveTask(
        {
          filePath: payload.filePath,
          lineIndex: payload.lineIndex,
          section: payload.section,
        },
        target,
      );
    });
  }

  private clearDropHighlights(): void {
    for (const el of this.contentEl.querySelectorAll(`.${DROP_TARGET_CLASS}`)) {
      el.removeClass(DROP_TARGET_CLASS);
    }

    for (const el of this.contentEl.querySelectorAll(`.${DROP_BEFORE_CLASS}`)) {
      el.removeClass(DROP_BEFORE_CLASS);
    }
  }
}
