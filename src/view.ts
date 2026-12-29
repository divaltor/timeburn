import { Component, ItemView, MarkdownRenderer, Menu, Notice, Platform, normalizePath, setIcon } from "obsidian";
import type { TAbstractFile, WorkspaceLeaf } from "obsidian";
import { createDefaultOffsets, formatIsoDate, getTimelineModel, normalizeFolderPath } from "./dates";
import type TimeburnPlugin from "./main";
import { sectionTargetsEqual, splitTrailingTags } from "./markdown";
import type { TaskLocation } from "./store";
import {
  MINIMAL_TASK_STATUSES,
  getTaskStatusDef,
  isTaskCanceled,
  isTaskClosed,
  isTaskResolvedForCatchup,
  parseLeadingStatusPrefix,
} from "./task-status";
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
import { attachWikilinkSuggest } from "./wikilink-suggest";

export const VIEW_TYPE_TIMEBURN = "timeburn-view";

const COLUMN_SELECTOR = ".tb-column";
const TASK_SELECTOR = ".tb-task";
const QUICK_ADD_SELECTOR = ".tb-quick-add-input";
const NOTES_CANVAS_SELECTOR = ".tb-notes-canvas";
const SR_ONLY_CLASS = "tb-sr-only";
const DROP_BEFORE_CLASS = "is-drop-before";
const DROP_TARGET_CLASS = "is-drop-target";
const MEASURING_CLASS = "is-measuring";
const EDITING_CLASS = "is-editing";
const TAG_FILTER_CONTROL = "tag-filter";
const BRAND_TITLE_ID = "tb-brand-title";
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

function isDomNode(value: EventTarget | null): value is Node {
  return value !== null && "nodeType" in value;
}

function isDomHtmlElement(value: EventTarget | null): value is HTMLElement {
  return isDomNode(value) && value.nodeType === 1 && "dataset" in value && "closest" in value;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!isDomHtmlElement(target)) return false;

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

function syncAutoGrowTextarea(textarea: HTMLTextAreaElement): void {
  textarea.addClass(MEASURING_CLASS);
  const nextHeight = textarea.scrollHeight;
  textarea.removeClass(MEASURING_CLASS);

  if (nextHeight > 0) {
    textarea.setCssProps({ "--tb-edit-height": `${nextHeight}px` });
  }
}

function getCheckboxAriaChecked(task: TimeburnTask): "true" | "mixed" | "false" {
  if (task.completed) return "true";

  if (task.status === "/") return "mixed";

  return "false";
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
  private isClosed = false;
  private pendingRender = false;
  private activeInlineEdits = 0;
  private activeMenus = 0;
  private isPointerDown = false;
  private pointerCleanup: (() => void) | null = null;
  private pointerReleaseTimer: number | null = null;
  private readonly deferredPointerActions: (() => void)[] = [];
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
    this.isClosed = false;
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

    this.registerDomEvent(
      this.contentEl,
      "pointerdown",
      (evt) => {
        if (evt.button !== 0) return;

        this.beginPointerPress();
      },
      { capture: true },
    );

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
    this.isClosed = true;

    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }

    if (this.pointerReleaseTimer !== null) {
      window.clearTimeout(this.pointerReleaseTimer);
      this.pointerReleaseTimer = null;
    }

    this.detachPointerListeners();
    this.isPointerDown = false;
    this.deferredPointerActions.length = 0;
    this.activeInlineEdits = 0;
    this.activeMenus = 0;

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

    const input = this.contentEl.querySelector<HTMLTextAreaElement>(`${QUICK_ADD_SELECTOR}[data-horizon="${kind}"]`);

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

  private isRefreshDeferred(): boolean {
    return this.activeInlineEdits > 0 || this.isPointerDown || this.activeMenus > 0;
  }

  private flushDeferredRefresh(): void {
    if (this.pendingRender && !this.isRefreshDeferred()) {
      this.pendingRender = false;
      void this.refresh();
    }
  }

  private beginPointerPress(): void {
    if (this.pointerReleaseTimer !== null) {
      window.clearTimeout(this.pointerReleaseTimer);
      this.pointerReleaseTimer = null;
    }

    this.detachPointerListeners();
    this.isPointerDown = true;

    const win = this.contentEl.ownerDocument.defaultView ?? window;

    const onRelease = (): void => {
      this.detachPointerListeners();
      // Wait past the click dispatch that follows pointerup before running deferred blur/refresh work.
      this.pointerReleaseTimer = window.setTimeout(() => {
        this.pointerReleaseTimer = null;
        this.finishPointerPress();
      }, 0);
    };

    win.addEventListener("pointerup", onRelease, true);
    win.addEventListener("pointercancel", onRelease, true);
    win.addEventListener("dragend", onRelease, true);
    win.addEventListener("blur", onRelease);

    this.pointerCleanup = () => {
      win.removeEventListener("pointerup", onRelease, true);
      win.removeEventListener("pointercancel", onRelease, true);
      win.removeEventListener("dragend", onRelease, true);
      win.removeEventListener("blur", onRelease);
    };
  }

  private detachPointerListeners(): void {
    if (this.pointerCleanup !== null) {
      this.pointerCleanup();
      this.pointerCleanup = null;
    }
  }

  private finishPointerPress(): void {
    this.isPointerDown = false;

    if (this.deferredPointerActions.length > 0) {
      const actions = this.deferredPointerActions.splice(0);

      for (const action of actions) {
        action();
      }
    }

    this.flushDeferredRefresh();
  }

  private runAfterPointerPress(action: () => void): void {
    if (this.isPointerDown) {
      this.deferredPointerActions.push(action);

      return;
    }

    action();
  }

  private trackMenu(menu: Menu): Menu {
    this.activeMenus += 1;
    let closed = false;
    menu.onHide(() => {
      if (closed) return;

      closed = true;
      this.activeMenus = Math.max(0, this.activeMenus - 1);

      if (this.pendingRender && !this.isRefreshDeferred()) {
        this.scheduleRefresh();
      }
    });

    return menu;
  }

  private scheduleRefresh(): void {
    if (this.isRefreshDeferred()) {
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
    if (this.isClosed || this.isRendering || this.isRefreshDeferred()) {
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
      this.flushDeferredRefresh();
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

  private finishInlineEditMode(options?: { refresh?: boolean }): void {
    this.activeInlineEdits = Math.max(0, this.activeInlineEdits - 1);

    if (options?.refresh === true) {
      this.pendingRender = true;
    }

    this.flushDeferredRefresh();
  }

  private captureCurrentFocus(): FocusTarget | null {
    if (this.pendingFocus !== null) return this.pendingFocus;

    const active = activeDocument.activeElement;

    if (!isDomHtmlElement(active) || !this.contentEl.contains(active)) {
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
        .querySelector<HTMLTextAreaElement>(`${QUICK_ADD_SELECTOR}[data-horizon="${snap.meta.kind}"]`)
        ?.focus();
    }
  }

  private restoreFocus(target: FocusTarget | null): void {
    if (target === null) return;

    if (target.type === "quick-add") {
      const input = this.contentEl.querySelector<HTMLTextAreaElement>(
        `${QUICK_ADD_SELECTOR}[data-horizon="${target.kind}"]`,
      );

      if (input !== null) {
        input.scrollIntoView({ block: "nearest", inline: "nearest" });
        input.focus();
      }

      return;
    }

    if (target.type === NOTES_EDIT_TYPE) {
      const textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
        `${NOTES_CANVAS_SELECTOR}[data-horizon="${target.kind}"]`,
      );

      if (textarea !== null) {
        textarea.scrollIntoView({ block: "nearest", inline: "nearest" });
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
      catchupTasks = yesterdayTasks.filter((t) => !isTaskResolvedForCatchup(t.status));
    }

    const lifetimeTasks = (tasksByKind.get("lifetime") ?? []).filter((t) => !isTaskCanceled(t.status));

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

    const visibleKinds = ALL_HORIZONS.filter((k) => settings.visibleHorizons[k]);
    const activeKinds: HorizonKind[] = visibleKinds.length > 0 ? visibleKinds : ["day"];

    const { snapshots, catchupTasks, yesterdayTarget, showCatchup } = await this.loadSnapshots(now, activeKinds);

    if (this.isRefreshDeferred()) {
      this.pendingRender = true;

      return;
    }

    const focusToRestore = this.captureCurrentFocus();
    this.pendingFocus = null;
    const scrollState = this.captureScrollState();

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
      attr: { role: "region", "aria-labelledby": BRAND_TITLE_ID },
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
      attr: { role: "toolbar", "aria-labelledby": BRAND_TITLE_ID },
    });

    const left = bar.createDiv({ cls: "tb-topbar-group tb-topbar-left" });
    left.createSpan({ cls: "tb-brand", text: "Timeburn", attr: { id: BRAND_TITLE_ID } });

    if (this.activeTag !== null) {
      const clearTagBtn = left.createEl("button", {
        cls: "tb-pill-btn tb-tag-filter is-active",
        text: `${this.activeTag} ×`,
        attr: {
          type: "button",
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
          "data-control-id": "reset-today",
        },
      });

      todayBtn.addEventListener("click", () => {
        this.resetToToday();
      });
    }

    const settingsBtn = right.createEl("button", {
      cls: "tb-icon-btn",
      attr: {
        type: "button",
        "data-control-id": "open-settings",
      },
    });

    settingsBtn.createSpan({ cls: SR_ONLY_CLASS, text: "Timeburn settings" });
    setIcon(settingsBtn, "settings");
    settingsBtn.addEventListener("click", () => {
      this.plugin.openSettings();
    });
  }

  private filterTasks(tasks: TimeburnTask[]): TimeburnTask[] {
    const { hideCompleted } = this.plugin.settings;
    const tagLower = this.activeTag?.toLowerCase() ?? null;

    return tasks.filter((task) => {
      if (hideCompleted && isTaskClosed(task.status)) return false;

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

    this.buildProgressStripe(col, meta, tasks, headingId);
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

    this.buildQuickAdd(scrollArea, meta, renderComp);

    if (settings.showInlineNotes) {
      this.buildInlineNotesCanvas(scrollArea, snapshot, renderComp);
    }

    this.buildColumnFooter(col, meta);
  }

  private buildInlineNotesCanvas(parent: HTMLElement, snapshot: ColumnSnapshot, renderComp: Component): void {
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
      textarea.addClass(MEASURING_CLASS);
      const minH = Math.max(textarea.scrollHeight, 120);
      textarea.removeClass(MEASURING_CLASS);
      textarea.setCssProps({ "--tb-notes-height": `${minH}px` });
    };

    const wikilinkSuggest = attachWikilinkSuggest(this.app, textarea, meta.filePath, syncHeight);
    renderComp.register(() => {
      wikilinkSuggest.destroy();
    });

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

    let isFocused = false;

    textarea.addEventListener("focus", () => {
      if (isFocused) return;

      isFocused = true;
      this.activeInlineEdits += 1;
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
      const wasFocused = isFocused;
      isFocused = false;

      void persistNow().finally(() => {
        if (wasFocused) {
          this.finishInlineEditMode();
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

  private buildProgressStripe(
    col: HTMLElement,
    meta: HorizonColumnMeta,
    allTasks: TimeburnTask[],
    headingId: string,
  ): void {
    const row = col.createDiv({ cls: "tb-progress-row" });

    const track = row.createDiv({
      cls: "tb-progress-track",
      attr: {
        role: "progressbar",
        "aria-labelledby": headingId,
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": String(Math.round(meta.progress * 100)),
      },
    });

    this.renderTimelineTrack(track, meta.timeline);
    this.timelineTracks.set(meta.kind, track);

    const activeTasks = allTasks.filter((t) => !isTaskCanceled(t.status));
    const completed = activeTasks.filter((t) => t.completed).length;
    const remaining = allTasks.filter((t) => !isTaskResolvedForCatchup(t.status)).length;

    if (activeTasks.length > 0) {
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

      const maxDots = Math.min(activeTasks.length, 4);
      const filledDots = Math.round((completed / activeTasks.length) * maxDots);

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
      const menu = this.trackMenu(new Menu());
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
      },
    });

    moveAllBtn.addEventListener("click", () => {
      if (moveAllBtn.disabled) return;

      void this.moveAllCatchupTasks(moveAllBtn, tasks, yesterdayTarget, todayTarget);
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

  private async moveCatchupTask(
    triggerBtn: HTMLButtonElement,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    columnTarget: TaskLocation,
  ): Promise<void> {
    triggerBtn.disabled = true;

    try {
      await this.plugin.store.moveTask(
        { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
        columnTarget,
      );
      this.announce(`Moved "${task.text}" to today`);
    } catch (error) {
      console.error("Timeburn failed to move goal to today:", error);
      new Notice("Could not move goal to today. Please try again.");
    } finally {
      if (triggerBtn.isConnected) {
        triggerBtn.disabled = false;
      }
    }
  }

  private async moveAllCatchupTasks(
    triggerBtn: HTMLButtonElement,
    tasks: TimeburnTask[],
    yesterdayTarget: TaskLocation,
    todayTarget: TaskLocation,
  ): Promise<void> {
    triggerBtn.disabled = true;

    try {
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
    } catch (error) {
      console.error("Timeburn failed to move catch-up goals:", error);
      new Notice("Could not move goals from yesterday. Please try again.");
    } finally {
      if (triggerBtn.isConnected) {
        triggerBtn.disabled = false;
      }
    }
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
    const canceledCls = isTaskCanceled(task.status) ? "is-canceled" : "";

    const row = listEl.createDiv({
      cls: `tb-task ${task.completed ? "is-completed" : ""} ${canceledCls} ${subtaskCls}`.trim(),
      attr: {
        role: "listitem",
        tabindex: "0",
        "data-file": task.filePath,
        "data-line": String(task.lineIndex),
        "data-horizon": sourceKind,
        "data-task": task.status,
      },
    });

    if (Platform.isDesktop) {
      row.setAttr("draggable", "true");
    }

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
    const statusDef = getTaskStatusDef(task.status);
    const presentation = statusDef?.presentation ?? (task.status === " " ? "box" : "custom");
    const tone = statusDef?.tone ?? "default";
    const ariaChecked = getCheckboxAriaChecked(task);

    const checkBtn = row.createEl("button", {
      cls: `tb-checkbox ${task.completed ? "is-checked" : ""}`.trim(),
      attr: {
        type: "button",
        role: "checkbox",
        tabindex: "-1",
        "aria-checked": ariaChecked,
        "data-task": task.status,
        "data-presentation": presentation,
        "data-tone": tone,
      },
    });

    const srAction = task.completed ? `Mark "${task.text}" incomplete` : `Mark "${task.text}" complete`;

    const srPrefix =
      statusDef !== undefined && statusDef.mark !== " " && statusDef.mark !== "x" ? `${statusDef.label}: ` : "";

    checkBtn.createSpan({
      cls: SR_ONLY_CLASS,
      text: `${srPrefix}${srAction}`,
    });

    if (statusDef?.icon !== null && statusDef?.icon !== undefined) {
      const iconEl = checkBtn.createSpan({
        cls: "tb-checkbox-icon",
        attr: { "aria-hidden": "true" },
      });

      setIcon(iconEl, statusDef.icon);
    } else if (statusDef === undefined && task.status !== " ") {
      checkBtn.createSpan({
        cls: "tb-checkbox-glyph",
        text: task.status,
        attr: { "aria-hidden": "true" },
      });
    }

    checkBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.toggleTaskWithFocus(task);
    });

    checkBtn.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.openTaskStatusMenu(evt, task);
    });
  }

  private buildTaskBody(row: HTMLElement, task: TimeburnTask, renderComp: Component): HTMLElement {
    const bodyWrap = row.createDiv({ cls: "tb-task-body" });
    this.populateTaskBody(bodyWrap, task, renderComp);

    bodyWrap.addEventListener("click", (evt) => {
      if (!isDomHtmlElement(evt.target) || evt.target.closest("a, button") !== null) return;

      this.startInlineEdit(row, bodyWrap, task);
    });

    return bodyWrap;
  }

  private populateTaskBody(bodyWrap: HTMLElement, task: TimeburnTask, renderComp: Component): void {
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

        if (moveBtn.disabled) return;

        void this.moveCatchupTask(moveBtn, task, sourceSection, columnTarget);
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
    if (!Platform.isDesktop) return;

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
        this.startInlineEdit(row, bodyWrap, task);
      }

      return;
    }

    if (key === "s" && hasNoModifiers(evt)) {
      if (!evt.repeat) {
        evt.preventDefault();
        evt.stopPropagation();
        this.openTaskStatusMenuAtElement(row, task);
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
    const nextIdx = idx + delta;

    if (idx === -1 || nextIdx < 0 || nextIdx >= focusables.length) return;

    const nextEl = focusables[nextIdx];
    nextEl?.focus();
    nextEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  private moveFocusHorizontally(currentEl: HTMLElement, delta: 1 | -1): void {
    const cols = [...this.contentEl.querySelectorAll<HTMLElement>(COLUMN_SELECTOR)];
    const currentCol = currentEl.closest<HTMLElement>(COLUMN_SELECTOR);

    if (currentCol === null) return;

    const currentIdx = cols.indexOf(currentCol);
    const nextIdx = currentIdx + delta;

    if (currentIdx === -1 || nextIdx < 0 || nextIdx >= cols.length) return;

    const targetCol = cols[nextIdx];

    if (targetCol === undefined) return;

    targetCol.scrollIntoView({ block: "nearest", inline: "nearest" });
    const firstTask = targetCol.querySelector<HTMLElement>(TASK_SELECTOR);

    if (firstTask === null) {
      targetCol.querySelector<HTMLTextAreaElement>(QUICK_ADD_SELECTOR)?.focus();
    } else {
      firstTask.focus();
    }
  }

  private async keyboardReorderTask(row: HTMLElement, task: TimeburnTask, delta: 1 | -1): Promise<void> {
    const list = row.closest<HTMLElement>(".tb-task-list");

    if (list === null) return;

    const rows = [...list.querySelectorAll<HTMLElement>(TASK_SELECTOR)];
    const currentIdx = rows.indexOf(row);
    const nextIdx = currentIdx + delta;

    if (currentIdx === -1 || nextIdx < 0 || nextIdx >= rows.length) return;

    const swapWith = rows[nextIdx];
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
    const nextIdx = currentIdx + delta;

    if (currentIdx === -1 || nextIdx < 0 || nextIdx >= snapshots.length) return;

    const targetSnap = snapshots[nextIdx];

    if (targetSnap === undefined) return;

    this.pendingFocus = { type: "quick-add", kind: targetSnap.meta.kind };
    this.announce(`Moved "${task.text}" to ${targetSnap.meta.title}`);
    await this.plugin.store.moveTask(
      { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
      this.columnTaskLocation(targetSnap.meta),
    );
  }

  private setTaskStatusWithFocus(task: TimeburnTask, status: string): void {
    const label = getTaskStatusDef(status)?.label ?? `[${status}]`;
    this.pendingFocus = {
      type: "task",
      filePath: task.filePath,
      lineIndex: task.lineIndex,
    };
    this.announce(`Set status to ${label}: ${task.text}`);
    void this.plugin.store.setTaskStatus(task.filePath, task.lineIndex, status);
  }

  private createTaskStatusMenu(task: TimeburnTask): Menu {
    const menu = this.trackMenu(new Menu().setUseNativeMenu(false).setNoIcon());
    const currentMark = task.status === "X" ? "x" : task.status;
    let lastGroup: string | null = null;

    for (const def of MINIMAL_TASK_STATUSES) {
      if (lastGroup !== null && def.group !== lastGroup) {
        menu.addSeparator();
      }

      lastGroup = def.group;
      const isCurrent = currentMark === def.mark;
      const fragment = createFragment();

      const rowEl = fragment.createSpan({ cls: "tb-status-menu-item" });

      const badge = rowEl.createSpan({
        cls: `tb-status-menu-badge ${def.mark === "x" ? "is-checked" : ""}`.trim(),
        attr: {
          "aria-hidden": "true",
          "data-task": def.mark,
          "data-presentation": def.presentation,
          "data-tone": def.tone,
        },
      });

      if (def.icon !== null) {
        const iconEl = badge.createSpan({ cls: "tb-status-menu-icon" });
        setIcon(iconEl, def.icon);
      }

      rowEl.createSpan({ cls: "tb-status-menu-label", text: def.label });

      if (isCurrent) {
        const checkEl = rowEl.createSpan({
          cls: "tb-status-menu-check",
          attr: { "aria-hidden": "true" },
        });

        setIcon(checkEl, "check");
      }

      menu.addItem((item) => {
        item.setTitle(fragment).onClick(() => {
          this.setTaskStatusWithFocus(task, def.mark);
        });
      });
    }

    return menu;
  }

  private openTaskStatusMenu(evt: MouseEvent, task: TimeburnTask): void {
    this.createTaskStatusMenu(task).showAtMouseEvent(evt);
  }

  private openTaskStatusMenuAtElement(row: HTMLElement, task: TimeburnTask): void {
    const anchor = row.querySelector<HTMLElement>(".tb-checkbox") ?? row;
    const rect = anchor.getBoundingClientRect();
    this.createTaskStatusMenu(task).showAtPosition({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 4),
    });
  }

  private startInlineEdit(row: HTMLElement, bodyWrap: HTMLElement, task: TimeburnTask): void {
    if (bodyWrap.hasClass(EDITING_CLASS)) return;

    this.activeInlineEdits += 1;
    row.addClass(EDITING_CLASS);
    bodyWrap.addClass(EDITING_CLASS);
    bodyWrap.empty();

    const editId = `tb-edit-${task.lineIndex}`;
    bodyWrap.createEl("label", {
      cls: SR_ONLY_CLASS,
      text: "Edit goal text",
      attr: { for: editId },
    });

    const textarea = bodyWrap.createEl("textarea", {
      cls: "tb-inline-edit",
      attr: {
        id: editId,
        rows: "1",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    textarea.value = task.text;
    syncAutoGrowTextarea(textarea);

    const wikilinkSuggest = attachWikilinkSuggest(this.app, textarea, task.filePath, () => {
      syncAutoGrowTextarea(textarea);
    });

    this.renderComponent?.register(() => {
      wikilinkSuggest.destroy();
    });

    let finished = false;
    let composingEndedRecently = false;

    textarea.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    textarea.addEventListener("input", () => {
      syncAutoGrowTextarea(textarea);
    });

    const restoreBody = (text: string) => {
      wikilinkSuggest.destroy();
      row.removeClass(EDITING_CLASS);
      bodyWrap.removeClass(EDITING_CLASS);
      bodyWrap.empty();

      if (text.length > 0 && this.renderComponent !== null) {
        this.populateTaskBody(bodyWrap, { ...task, text }, this.renderComponent);
      }
    };

    const commit = async (source: "keyboard" | "blur") => {
      if (finished) return;
      finished = true;

      const nextValue = textarea.value.replaceAll(/\r?\n/gu, " ").trim();
      const previousText = task.text;
      const didChange = nextValue !== previousText;

      if (didChange) {
        task.text = nextValue;
      }

      restoreBody(nextValue);

      if (source === "keyboard" && row.isConnected) {
        row.focus();
      }

      if (didChange) {
        try {
          await this.plugin.store.updateTask(task.filePath, task.lineIndex, nextValue);
          this.announce(nextValue.length > 0 ? `Updated goal: ${nextValue}` : "Deleted goal");
        } catch (error) {
          task.text = previousText;
          console.error("Timeburn failed to update goal:", error);
          new Notice("Could not update goal. Please try again.");
        }
      }

      this.finishInlineEditMode({ refresh: didChange });
    };

    const cancel = () => {
      if (finished) return;
      finished = true;
      restoreBody(task.text);

      if (row.isConnected) {
        row.focus();
      }

      this.finishInlineEditMode();
    };

    textarea.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        void commit("keyboard");
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        cancel();
      }
    });
    textarea.addEventListener("blur", () => {
      this.runAfterPointerPress(() => {
        void commit("blur");
      });
    });

    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  private startInlineSubtaskAdd(parentRow: HTMLElement, parentTask: TimeburnTask): void {
    const existingInput = parentRow.parentElement?.querySelector<HTMLTextAreaElement>(".tb-subtask-add-input");

    if (existingInput !== null && existingInput !== undefined) {
      existingInput.focus();

      return;
    }

    this.activeInlineEdits += 1;

    const nextDepth = Math.min(parentTask.depth + 1, 4);
    const draftRow = createDiv({ cls: "tb-task is-subtask tb-subtask-draft" });
    draftRow.setCssProps({ "--tb-depth": String(nextDepth) });
    draftRow.createDiv({ cls: "tb-ghost-checkbox", attr: { "aria-hidden": "true" } });

    const subtaskId = `tb-subtask-${parentTask.lineIndex}`;
    draftRow.createEl("label", {
      cls: SR_ONLY_CLASS,
      text: `Add subtask to ${parentTask.text}`,
      attr: { for: subtaskId },
    });

    const textarea = draftRow.createEl("textarea", {
      cls: "tb-inline-edit tb-subtask-add-input",
      attr: {
        id: subtaskId,
        rows: "1",
        placeholder: "Add subtask…",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    parentRow.after(draftRow);
    syncAutoGrowTextarea(textarea);

    const wikilinkSuggest = attachWikilinkSuggest(this.app, textarea, parentTask.filePath, () => {
      syncAutoGrowTextarea(textarea);
    });

    this.renderComponent?.register(() => {
      wikilinkSuggest.destroy();
    });

    let finished = false;
    let composingEndedRecently = false;

    textarea.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    textarea.addEventListener("input", () => {
      syncAutoGrowTextarea(textarea);
    });

    const cancel = () => {
      if (finished) return;

      finished = true;
      wikilinkSuggest.destroy();
      draftRow.remove();

      if (parentRow.isConnected) {
        parentRow.focus();
      }

      this.finishInlineEditMode();
    };

    const commit = async (source: "keyboard" | "blur") => {
      if (finished) return;

      finished = true;
      wikilinkSuggest.destroy();
      const rawValue = textarea.value.replaceAll(/\r?\n/gu, " ").trim();
      draftRow.remove();

      if (rawValue.length === 0) {
        if (source === "keyboard" && parentRow.isConnected) {
          parentRow.focus();
        }

        this.finishInlineEditMode();

        return;
      }

      const { status, text } = parseLeadingStatusPrefix(rawValue);
      let insertedLine: number | null = null;

      try {
        insertedLine = await this.plugin.store.addSubtask(parentTask.filePath, parentTask.lineIndex, text, status);
      } catch (error) {
        console.error("Timeburn failed to add subtask:", error);
        new Notice("Could not add subtask. Please try again.");
      }

      if (insertedLine !== null) {
        if (source === "keyboard") {
          this.pendingFocus = { type: "task", filePath: parentTask.filePath, lineIndex: insertedLine };
        }

        this.announce(`Added subtask: ${text}`);
      }

      this.finishInlineEditMode({ refresh: insertedLine !== null });
    };

    textarea.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        void commit("keyboard");
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        cancel();
      }
    });
    textarea.addEventListener("blur", () => {
      this.runAfterPointerPress(() => {
        void commit("blur");
      });
    });

    textarea.focus();
  }

  private createTaskMenu(
    row: HTMLElement,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): Menu {
    const now = new Date();
    const { store } = this.plugin;
    const menu = this.trackMenu(new Menu());

    menu.addItem((item) =>
      item
        .setTitle("Edit")
        .setIcon("pencil")
        .onClick(() => {
          this.startInlineEdit(row, bodyWrap, task);
        }),
    );

    const statusDef = getTaskStatusDef(task.status);
    menu.addItem((item) =>
      item
        .setTitle("Change task type")
        .setIcon(statusDef?.icon ?? "list-checks")
        .onClick(() => {
          window.requestAnimationFrame(() => {
            this.openTaskStatusMenuAtElement(row, task);
          });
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

  private buildQuickAdd(parent: HTMLElement, meta: HorizonColumnMeta, renderComp: Component): void {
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

    const textarea = label.createEl("textarea", {
      cls: "tb-quick-add-input",
      attr: {
        id: inputId,
        rows: "1",
        "data-horizon": meta.kind,
        placeholder: "Add goal…",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    const wikilinkSuggest = attachWikilinkSuggest(this.app, textarea, meta.filePath, () => {
      syncAutoGrowTextarea(textarea);
    });

    renderComp.register(() => {
      wikilinkSuggest.destroy();
    });

    let isSubmitting = false;
    let composingEndedRecently = false;
    let holdsEditLock = false;

    const acquireEditLock = () => {
      if (holdsEditLock) return;

      holdsEditLock = true;
      this.activeInlineEdits += 1;
    };

    const releaseEditLock = (options?: { refresh?: boolean }) => {
      if (!holdsEditLock) {
        if (options?.refresh === true) {
          this.pendingRender = true;
          this.flushDeferredRefresh();
        }

        return;
      }

      holdsEditLock = false;
      this.finishInlineEditMode(options);
    };

    textarea.addEventListener("compositionend", () => {
      composingEndedRecently = true;
      window.setTimeout(() => {
        composingEndedRecently = false;
      }, 10);
    });

    textarea.addEventListener("input", () => {
      syncAutoGrowTextarea(textarea);

      if (textarea.value.trim().length > 0) {
        acquireEditLock();
      } else {
        releaseEditLock();
      }
    });

    const submit = async (source: "keyboard" | "blur") => {
      if (isSubmitting) return;

      const rawValue = textarea.value.replaceAll(/\r?\n/gu, " ").trim();

      if (rawValue.length === 0) {
        releaseEditLock();

        return;
      }

      isSubmitting = true;
      textarea.disabled = true;
      let saved = false;

      try {
        const { status, text } = parseLeadingStatusPrefix(rawValue);
        const shouldAppendTag = this.activeTag !== null && !text.toLowerCase().includes(this.activeTag.toLowerCase());
        const withTag = shouldAppendTag ? `${text} ${this.activeTag}` : text;

        await this.plugin.store.addTask(this.columnTaskLocation(meta), withTag, status);
        saved = true;
        textarea.value = "";
        syncAutoGrowTextarea(textarea);

        if (source === "keyboard") {
          this.pendingFocus = { type: "quick-add", kind: meta.kind };
        }

        this.announce(`Added goal to ${meta.title}`);
      } catch (error) {
        console.error("Timeburn failed to add goal:", error);
        new Notice("Could not save goal. Check note path settings and try again.");
      } finally {
        isSubmitting = false;
        textarea.disabled = false;

        if (source === "keyboard" && textarea.value.length > 0) {
          textarea.focus();
        }

        releaseEditLock({ refresh: saved });
      }
    };

    this.pendingFlushes.add(async () => {
      await submit("blur");
    });

    form.addEventListener("submit", (evt) => {
      evt.preventDefault();

      if (!composingEndedRecently) void submit("keyboard");
    });

    textarea.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        void submit("keyboard");

        return;
      }

      if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        textarea.value = "";
        syncAutoGrowTextarea(textarea);
        releaseEditLock();
        this.contentEl.focus({ preventScroll: true });

        return;
      }

      if (evt.key === "ArrowUp" && textarea.value.length === 0) {
        const col = form.closest<HTMLElement>(COLUMN_SELECTOR);

        const tasks = col === null ? [] : [...col.querySelectorAll<HTMLElement>(TASK_SELECTOR)];

        const lastTask = tasks.at(-1);

        if (lastTask !== undefined) {
          evt.preventDefault();
          lastTask.focus();
        }
      }
    });

    textarea.addEventListener("blur", () => {
      this.runAfterPointerPress(() => {
        void submit("blur");
      });
    });
  }

  private buildColumnFooter(col: HTMLElement, meta: HorizonColumnMeta): void {
    const footer = col.createDiv({ cls: "tb-col-footer" });

    if (meta.kind === "lifetime") {
      const openBtn = footer.createEl("button", {
        cls: "tb-footer-main tb-footer-main--center tb-footer-main--full",
        attr: {
          type: "button",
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
        "data-control-id": `prev-${meta.kind}`,
      },
    });

    prevBtn.createSpan({ cls: SR_ONLY_CLASS, text: prevHint });
    setIcon(prevBtn, "arrow-left");
    prevBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.offsets[navKind] -= 1;
      this.pendingFocus = { type: "control", controlId: `prev-${meta.kind}` };
      void this.refresh();
    });

    const isOffset = meta.offset !== 0;
    const centerTitle = meta.footerTitle ?? meta.title;

    const centerBtn = footer.createEl("button", {
      cls: `tb-footer-main tb-footer-main--center ${isOffset ? "is-reset" : ""}`,
      attr: {
        type: "button",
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
        "data-control-id": `next-${meta.kind}`,
      },
    });

    nextBtn.createSpan({ cls: SR_ONLY_CLASS, text: nextHint });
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
      if (isDomNode(evt.relatedTarget) && col.contains(evt.relatedTarget)) return;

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
