import { Component, ItemView, MarkdownRenderer, Menu, Notice, Platform, normalizePath, setIcon } from "obsidian";
import type { App, TAbstractFile, WorkspaceLeaf } from "obsidian";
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
const KEYBOARD_OPEN_CLASS = "is-keyboard-open";
const BRAND_TITLE_ID = "tb-brand-title";
const EDIT_HEIGHT_VAR = "--tb-edit-height";
const SCROLL_PADDING_PX = 16;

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

interface TaskFocusRef {
  filePath: string;
  lineIndex: number;
}

interface ShellMount {
  shellEl: HTMLElement;
  liveRegionEl: HTMLElement;
  gridEl: HTMLElement;
  tagFilterBtn: HTMLButtonElement;
  hideDoneBtn: HTMLButtonElement;
  todayBtn: HTMLButtonElement;
}

interface ColumnMount {
  kind: HorizonKind;
  el: HTMLElement;
  progressTrackEl: HTMLElement;
  progressIndicatorEl: HTMLElement;
  titleEl: HTMLElement;
  metaEl: HTMLElement;
  scrollEl: HTMLElement;
  catchupSlotEl: HTMLElement;
  emptyHintEl: HTMLElement;
  taskListEl: HTMLElement;
  quickAddTextarea: HTMLTextAreaElement;
  quickAddLabelEl: HTMLElement;
  quickAddFlush: () => Promise<void>;
  notesAreaEl: HTMLElement;
  notesTextarea: HTMLTextAreaElement;
  notesLabelEl: HTMLElement;
  syncNotes: (notes: string, meta: HorizonColumnMeta) => void;
  flushNotes: () => Promise<void>;
  updateFooter: (meta: HorizonColumnMeta) => void;
  setMeta: (meta: HorizonColumnMeta) => void;
  columnComp: Component;
  tasksComp: Component | null;
  hasInlineEdit: boolean;
}

interface AutosizeTextareaHandle {
  syncHeight: () => void;
  isComposing: (evt: KeyboardEvent) => boolean;
  destroy: () => void;
}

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

function syncTextareaHeight(textarea: HTMLTextAreaElement, cssVar: string, minHeight = 0): void {
  textarea.addClass(MEASURING_CLASS);
  const nextHeight = Math.max(textarea.scrollHeight, minHeight);
  textarea.removeClass(MEASURING_CLASS);

  if (nextHeight > 0) {
    textarea.setCssProps({ [cssVar]: `${nextHeight}px` });
  }
}

function getCheckboxAriaChecked(task: TimeburnTask): "true" | "mixed" | "false" {
  if (task.completed) return "true";

  if (task.status === "/") return "mixed";

  return "false";
}

/**
 * Scrolls `el` into view inside Timeburn's own scroll containers (`.tb-col-scroll` and `.tb-columns`)
 * without invoking native `scrollIntoView()`, which walks ancestor containers and pans iOS WKWebView.
 */
function scrollElementIntoTimeburn(el: HTMLElement): void {
  const scrollEl = el.closest<HTMLElement>(".tb-col-scroll");

  if (scrollEl !== null) {
    const elRect = el.getBoundingClientRect();
    const boxRect = scrollEl.getBoundingClientRect();

    if (elRect.top < boxRect.top + SCROLL_PADDING_PX) {
      scrollEl.scrollTop -= boxRect.top + SCROLL_PADDING_PX - elRect.top;
    } else if (elRect.bottom > boxRect.bottom - SCROLL_PADDING_PX) {
      scrollEl.scrollTop += elRect.bottom - (boxRect.bottom - SCROLL_PADDING_PX);
    }
  }

  const colEl = el.closest<HTMLElement>(COLUMN_SELECTOR);
  const gridEl = colEl?.closest<HTMLElement>(".tb-columns") ?? null;

  if (colEl !== null && gridEl !== null) {
    const colRect = colEl.getBoundingClientRect();
    const gridRect = gridEl.getBoundingClientRect();

    if (colRect.left < gridRect.left) {
      gridEl.scrollLeft -= gridRect.left - colRect.left;
    } else if (colRect.right > gridRect.right) {
      gridEl.scrollLeft += colRect.right - gridRect.right;
    }
  }
}

function focusElement(el: HTMLElement, options?: { scroll?: boolean }): void {
  el.focus({ preventScroll: true });

  if (options?.scroll !== false) {
    scrollElementIntoTimeburn(el);
  }
}

function attachAutosizeTextarea(
  app: App,
  textarea: HTMLTextAreaElement,
  getSourcePath: () => string,
  ownerComp: Component | null,
  options: { cssVar: string; minHeight?: number; onInput?: () => void },
): AutosizeTextareaHandle {
  const syncHeight = (): void => {
    syncTextareaHeight(textarea, options.cssVar, options.minHeight ?? 0);
  };

  const wikilinkSuggest = attachWikilinkSuggest(app, textarea, getSourcePath, syncHeight);
  ownerComp?.register(() => {
    wikilinkSuggest.destroy();
  });

  let composingEndedRecently = false;
  textarea.addEventListener("compositionend", () => {
    composingEndedRecently = true;
    window.setTimeout(() => {
      composingEndedRecently = false;
    }, 10);
  });

  textarea.addEventListener("input", () => {
    syncHeight();
    options.onInput?.();
  });

  return {
    syncHeight,
    isComposing: (evt: KeyboardEvent) => isImeComposing(evt) || composingEndedRecently,
    destroy: () => {
      wikilinkSuggest.destroy();
    },
  };
}

function wireSingleLineKeydown(
  textarea: HTMLTextAreaElement,
  isComposing: (evt: KeyboardEvent) => boolean,
  handlers: {
    onEnter: () => void;
    onEscape: () => void;
    onArrowUpEmpty?: () => void;
  },
): void {
  textarea.addEventListener("keydown", (evt) => {
    if (isComposing(evt)) return;

    if (evt.key === "Enter") {
      evt.preventDefault();
      evt.stopPropagation();
      handlers.onEnter();

      return;
    }

    if (evt.key === "Escape") {
      evt.preventDefault();
      evt.stopPropagation();
      handlers.onEscape();

      return;
    }

    if (evt.key === "ArrowUp" && textarea.value.length === 0 && handlers.onArrowUpEmpty !== undefined) {
      evt.preventDefault();
      handlers.onArrowUpEmpty();
    }
  });
}

function buildStatusBadgeIcon(parent: HTMLElement, status: string, cls: string): void {
  const statusDef = getTaskStatusDef(status);

  if (statusDef?.icon !== null && statusDef?.icon !== undefined) {
    const iconEl = parent.createSpan({ cls, attr: { "aria-hidden": "true" } });
    setIcon(iconEl, statusDef.icon);
  } else if (statusDef === undefined && status !== " ") {
    parent.createSpan({
      cls: "tb-checkbox-glyph",
      text: status,
      attr: { "aria-hidden": "true" },
    });
  }
}

export class TimeburnView extends ItemView {
  private readonly plugin: TimeburnPlugin;
  private offsets: HorizonOffsets = createDefaultOffsets();
  private activeTag: string | null = null;
  private catchupCollapsed = false;
  private dragPayload: DragPayload | null = null;
  private watchedPaths = new Set<string>();
  private refreshTimer: number | null = null;
  private shell: ShellMount | null = null;
  private readonly columnMounts = new Map<HorizonKind, ColumnMount>();
  private pendingTaskFocus: TaskFocusRef | null = null;
  private pendingAnnouncement: string | null = null;
  private lastSnapshots: ColumnSnapshot[] = [];
  private isRendering = false;
  private isClosed = false;
  private pendingRender = false;
  private isPointerDown = false;
  private pointerCleanup: (() => void) | null = null;
  private pointerReleaseTimer: number | null = null;
  private readonly deferredPointerActions: (() => void)[] = [];
  private lastRenderedDayKey = "";
  private lastLifetimeProgress = 0;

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

    this.registerVaultListeners();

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

    if (Platform.isMobile) {
      this.installMobileViewportGuard();
    }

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

    const flushes = [...this.columnMounts.values()].flatMap((mount) => [mount.quickAddFlush(), mount.flushNotes()]);
    await Promise.allSettled(flushes);
    this.destroyShell();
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
      void this.enableAndFocusQuickAdd(kind);

      return;
    }

    const mount = this.columnMounts.get(kind);

    if (mount !== undefined) {
      focusElement(mount.quickAddTextarea);
    }
  }

  private async enableAndFocusQuickAdd(kind: HorizonKind): Promise<void> {
    await this.plugin.saveSettings();
    const mount = this.columnMounts.get(kind);

    if (mount !== undefined) {
      focusElement(mount.quickAddTextarea);
    }
  }

  focusNotesEditor(kind: HorizonKind): void {
    const mount = this.columnMounts.get(kind);

    if (mount === undefined) return;

    focusElement(mount.notesTextarea);
    const len = mount.notesTextarea.value.length;
    mount.notesTextarea.setSelectionRange(len, len);
  }

  private registerVaultListeners(): void {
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
  }

  /**
   * Keeps iOS WKWebView from sticking at a non-zero visual-viewport or UIScrollView offset
   * after focusing a textarea or dismissing the software keyboard.
   */
  private installMobileViewportGuard(): void {
    const doc = this.contentEl.ownerDocument;
    const win = doc.defaultView ?? window;
    const vv = win.visualViewport;

    const isTextEntryFocused = (): boolean => {
      const active = doc.activeElement;

      return (
        active !== null &&
        this.contentEl.contains(active) &&
        (active.tagName === "TEXTAREA" || active.tagName === "INPUT")
      );
    };

    const handleKeyboardShow = (): void => {
      if (this.isClosed || !isTextEntryFocused()) return;

      this.contentEl.addClass(KEYBOARD_OPEN_CLASS);
    };

    const handleKeyboardHide = (): void => {
      if (this.isClosed) return;

      this.contentEl.removeClass(KEYBOARD_OPEN_CLASS);
      scheduleReset();
    };

    const resetViewport = (): void => {
      if (this.isClosed) return;

      if (!isTextEntryFocused()) {
        this.contentEl.removeClass(KEYBOARD_OPEN_CLASS);
      }

      const winScrolled = win.scrollY !== 0 || win.scrollX !== 0;
      const vvScrolled = (vv?.offsetTop ?? 0) > 0 || (vv?.offsetLeft ?? 0) > 0;

      if (winScrolled || vvScrolled) {
        win.scrollTo(0, 0);
      }

      if (doc.documentElement.scrollTop !== 0) doc.documentElement.scrollTop = 0;

      if (doc.body.scrollTop !== 0) doc.body.scrollTop = 0;

      if (this.contentEl.scrollTop !== 0) this.contentEl.scrollTop = 0;

      const parent = this.contentEl.parentElement;

      if (parent !== null && parent.scrollTop !== 0) parent.scrollTop = 0;

      if (this.shell !== null && this.shell.gridEl.scrollTop !== 0) {
        this.shell.gridEl.scrollTop = 0;
      }
    };

    const scheduleReset = (): void => {
      window.requestAnimationFrame(resetViewport);
    };

    // oxlint-disable-next-line github/prefer-observers -- VisualViewport is not an Element and has no observer API.
    vv?.addEventListener("scroll", resetViewport);
    // oxlint-disable-next-line github/prefer-observers -- VisualViewport resize tracks iOS keyboard dismissal.
    vv?.addEventListener("resize", scheduleReset);
    win.addEventListener("keyboardWillShow", handleKeyboardShow);
    win.addEventListener("keyboardDidShow", handleKeyboardShow);
    win.addEventListener("keyboardWillHide", handleKeyboardHide);
    win.addEventListener("keyboardDidHide", handleKeyboardHide);

    this.register(() => {
      this.contentEl.removeClass(KEYBOARD_OPEN_CLASS);
      vv?.removeEventListener("scroll", resetViewport);
      vv?.removeEventListener("resize", scheduleReset);
      win.removeEventListener("keyboardWillShow", handleKeyboardShow);
      win.removeEventListener("keyboardDidShow", handleKeyboardShow);
      win.removeEventListener("keyboardWillHide", handleKeyboardHide);
      win.removeEventListener("keyboardDidHide", handleKeyboardHide);
    });

    this.registerDomEvent(this.contentEl, "focusout", scheduleReset);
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

    if (this.shell !== null) {
      const { liveRegionEl } = this.shell;
      liveRegionEl.textContent = "";
      window.requestAnimationFrame(() => {
        if (this.shell?.liveRegionEl === liveRegionEl) {
          liveRegionEl.textContent = message;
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

  private destroyShell(): void {
    for (const mount of this.columnMounts.values()) {
      this.removeChild(mount.columnComp);
    }

    this.columnMounts.clear();
    this.shell = null;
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
      // Wait past the click dispatch that follows pointerup before running deferred inline-edit blurs.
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
  }

  private runAfterPointerPress(action: () => void): void {
    if (this.isPointerDown) {
      this.deferredPointerActions.push(action);

      return;
    }

    action();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 100);
  }

  async refresh(): Promise<void> {
    if (this.isClosed || this.isRendering) {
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

      if (this.pendingRender && !this.isClosed) {
        const hasAnyInlineEdit = [...this.columnMounts.values()].some((m) => m.hasInlineEdit);

        if (!hasAnyInlineEdit) {
          this.pendingRender = false;
          void this.refresh();
        }
      }
    }
  }

  private renderErrorState(message: string): void {
    this.destroyShell();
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

  private finishColumnInlineEdit(mount: ColumnMount, options?: { refresh?: boolean }): void {
    mount.hasInlineEdit = false;

    if (options?.refresh === true || this.pendingRender) {
      this.pendingRender = false;
      void this.refresh();
    }
  }

  private findTaskRow(filePath: string, lineIndex: number): HTMLElement | null {
    return this.contentEl.querySelector<HTMLElement>(
      `${TASK_SELECTOR}[data-file="${CSS.escape(filePath)}"][data-line="${lineIndex}"]`,
    );
  }

  private captureFocusedTaskIn(container: HTMLElement): TaskFocusRef | null {
    const active = activeDocument.activeElement;

    if (!isDomHtmlElement(active) || !container.contains(active)) return null;

    const row = active.closest<HTMLElement>(TASK_SELECTOR);
    const file = row?.dataset.file;
    const line = row?.dataset.line;

    if (file === undefined || line === undefined) return null;

    return { filePath: file, lineIndex: Math.trunc(Number(line)) };
  }

  private restoreTaskFocus(ref: TaskFocusRef): void {
    const exact = this.findTaskRow(ref.filePath, ref.lineIndex);

    if (exact !== null) {
      focusElement(exact);

      return;
    }

    const escapedPath = CSS.escape(ref.filePath);
    const siblings = [...this.contentEl.querySelectorAll<HTMLElement>(`${TASK_SELECTOR}[data-file="${escapedPath}"]`)];

    if (siblings.length > 0) {
      const nearest =
        siblings.find((el) => Math.trunc(Number(el.dataset.line ?? "0")) >= ref.lineIndex) ?? siblings.at(-1);

      if (nearest !== undefined) focusElement(nearest);

      return;
    }

    const snap = this.lastSnapshots.find((s) => normalizePath(s.meta.filePath) === normalizePath(ref.filePath));
    const mount = snap === undefined ? undefined : this.columnMounts.get(snap.meta.kind);

    if (mount !== undefined) focusElement(mount.quickAddTextarea);
  }

  private hasTagInSnapshots(tag: string, snapshots: ColumnSnapshot[], catchupTasks: TimeburnTask[]): boolean {
    const lower = tag.toLowerCase();
    const matches = (tasks: TimeburnTask[]) => tasks.some((task) => task.tags.some((t) => t.toLowerCase() === lower));

    return snapshots.some((snap) => matches(snap.tasks)) || matches(catchupTasks);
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

  private ensureShell(): ShellMount {
    if (this.shell !== null) return this.shell;

    this.contentEl.empty();
    const shellEl = this.contentEl.createDiv({ cls: "tb-shell" });

    const liveRegionEl = shellEl.createDiv({
      cls: SR_ONLY_CLASS,
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });

    const bar = shellEl.createDiv({
      cls: "tb-topbar",
      attr: { role: "toolbar", "aria-labelledby": BRAND_TITLE_ID },
    });

    const left = bar.createDiv({ cls: "tb-topbar-group tb-topbar-left" });
    left.createSpan({ cls: "tb-brand", text: "Timeburn", attr: { id: BRAND_TITLE_ID } });

    const tagFilterBtn = left.createEl("button", {
      cls: "tb-pill-btn tb-tag-filter is-active",
      attr: { type: "button" },
    });

    tagFilterBtn.hidden = true;
    tagFilterBtn.addEventListener("click", () => {
      this.activeTag = null;
      this.announce("Cleared tag filter");
      void this.refresh();
    });

    const hideDoneBtn = left.createEl("button", {
      cls: "tb-text-btn",
      attr: { type: "button" },
    });

    hideDoneBtn.addEventListener("click", () => {
      const { settings } = this.plugin;
      settings.hideCompleted = !settings.hideCompleted;
      void this.plugin.saveSettings();
    });

    const right = bar.createDiv({ cls: "tb-topbar-group tb-topbar-right" });

    const todayBtn = right.createEl("button", {
      cls: "tb-pill-btn tb-today-reset is-accent",
      text: "Today",
      attr: { type: "button" },
    });

    todayBtn.hidden = true;
    todayBtn.addEventListener("click", () => {
      this.resetToToday();
    });

    const settingsBtn = right.createEl("button", {
      cls: "tb-icon-btn",
      attr: { type: "button" },
    });

    settingsBtn.createSpan({ cls: SR_ONLY_CLASS, text: "Timeburn settings" });
    setIcon(settingsBtn, "settings");
    settingsBtn.addEventListener("click", () => {
      this.plugin.openSettings();
    });

    const gridEl = shellEl.createDiv({
      cls: "tb-columns",
      attr: { role: "region", "aria-labelledby": BRAND_TITLE_ID },
    });

    this.shell = { shellEl, liveRegionEl, gridEl, tagFilterBtn, hideDoneBtn, todayBtn };

    return this.shell;
  }

  private patchTopBar(shell: ShellMount): void {
    const { hideCompleted } = this.plugin.settings;

    shell.tagFilterBtn.hidden = this.activeTag === null;

    if (this.activeTag !== null) {
      shell.tagFilterBtn.textContent = `${this.activeTag} ×`;
    }

    shell.hideDoneBtn.textContent = hideCompleted ? "Show completed" : "Hide completed";
    shell.hideDoneBtn.toggleClass("is-active", hideCompleted);
    shell.hideDoneBtn.setAttr("aria-pressed", String(hideCompleted));

    shell.todayBtn.hidden = !this.hasAnyOffset();
  }

  private async renderView(): Promise<void> {
    const now = new Date();
    const { settings } = this.plugin;

    const visibleKinds = ALL_HORIZONS.filter((k) => settings.visibleHorizons[k]);
    const activeKinds: HorizonKind[] = visibleKinds.length > 0 ? visibleKinds : ["day"];

    const { snapshots, catchupTasks, yesterdayTarget, showCatchup } = await this.loadSnapshots(now, activeKinds);

    if (this.isClosed) return;

    this.lastSnapshots = snapshots;

    if (this.activeTag !== null && !this.hasTagInSnapshots(this.activeTag, snapshots, catchupTasks)) {
      this.activeTag = null;
    }

    const shell = this.ensureShell();
    this.patchTopBar(shell);

    const activeSet = new Set<HorizonKind>(activeKinds);

    for (const [kind, mount] of this.columnMounts) {
      if (!activeSet.has(kind)) {
        this.removeChild(mount.columnComp);
        mount.el.remove();
        this.columnMounts.delete(kind);
      }
    }

    let previousEl: HTMLElement | null = null;

    for (const snap of snapshots) {
      let mount = this.columnMounts.get(snap.meta.kind);

      if (mount === undefined) {
        mount = this.createColumnMount(snap.meta);
        this.columnMounts.set(snap.meta.kind, mount);

        if (previousEl === null) {
          shell.gridEl.prepend(mount.el);
        } else {
          previousEl.after(mount.el);
        }
      }

      previousEl = mount.el;
      const colCatchup = snap.meta.kind === "day" && showCatchup ? catchupTasks : [];
      this.patchColumn(mount, snap, colCatchup, yesterdayTarget);
    }

    if (this.pendingTaskFocus !== null) {
      const target = this.pendingTaskFocus;
      this.pendingTaskFocus = null;
      this.restoreTaskFocus(target);
    }

    if (this.pendingAnnouncement !== null) {
      const msg = this.pendingAnnouncement;
      this.pendingAnnouncement = null;
      shell.liveRegionEl.textContent = msg;
    }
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

  private createColumnMount(initialMeta: HorizonColumnMeta): ColumnMount {
    const { kind } = initialMeta;
    const headingId = `tb-heading-${kind}`;
    const columnComp = new Component();
    this.addChild(columnComp);

    let currentMeta = initialMeta;
    const getMeta = (): HorizonColumnMeta => currentMeta;

    const col = createEl("section", {
      cls: `tb-column tb-column--${kind}`,
      attr: { "data-horizon": kind, "aria-labelledby": headingId },
    });

    const progressRow = col.createDiv({ cls: "tb-progress-row" });

    const progressTrackEl = progressRow.createDiv({
      cls: "tb-progress-track",
      attr: {
        role: "progressbar",
        "aria-labelledby": headingId,
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": "0",
      },
    });

    const progressIndicatorEl = progressRow.createDiv({ cls: "tb-progress-indicator" });
    progressIndicatorEl.hidden = true;

    const headerEl = col.createDiv({
      cls: `tb-col-header ${kind === "day" ? "tb-col-header--day" : ""}`,
    });

    const titleGroup = headerEl.createDiv({ cls: "tb-col-title-group" });
    const titleEl = titleGroup.createEl("h2", { cls: "tb-col-title", attr: { id: headingId } });
    const metaEl = titleGroup.createDiv({ cls: "tb-col-meta" });

    const scrollEl = col.createDiv({ cls: "tb-col-scroll", attr: { "data-horizon": kind } });
    const catchupSlotEl = scrollEl.createDiv({ cls: "tb-catchup-slot" });
    catchupSlotEl.hidden = true;

    const emptyHintEl = scrollEl.createDiv({
      cls: "tb-empty-hint",
      text: "So far, you haven’t added any lifetime goal.",
    });

    emptyHintEl.hidden = true;

    const taskListEl = scrollEl.createDiv({ cls: "tb-task-list", attr: { role: "list" } });
    const quickAdd = this.mountQuickAdd(scrollEl, kind, taskListEl, getMeta, columnComp);
    const notes = this.mountInlineNotes(scrollEl, kind, getMeta, columnComp);
    const updateFooter = this.mountColumnFooter(col, kind, getMeta);

    this.wireColumnDropTarget(col, () => this.columnTaskLocation(getMeta()));
    headerEl.addEventListener("contextmenu", (evt) => {
      this.openColumnHeaderMenu(evt, getMeta());
    });

    return {
      kind,
      el: col,
      progressTrackEl,
      progressIndicatorEl,
      titleEl,
      metaEl,
      scrollEl,
      catchupSlotEl,
      emptyHintEl,
      taskListEl,
      quickAddTextarea: quickAdd.textarea,
      quickAddLabelEl: quickAdd.srLabelEl,
      quickAddFlush: quickAdd.flush,
      notesAreaEl: notes.areaEl,
      notesTextarea: notes.textarea,
      notesLabelEl: notes.srLabelEl,
      syncNotes: notes.syncFromSnapshot,
      flushNotes: notes.flush,
      updateFooter,
      setMeta: (nextMeta: HorizonColumnMeta) => {
        currentMeta = nextMeta;
      },
      columnComp,
      tasksComp: null,
      hasInlineEdit: false,
    };
  }

  private patchColumn(
    mount: ColumnMount,
    snapshot: ColumnSnapshot,
    catchupTasks: TimeburnTask[],
    yesterdayTarget: TaskLocation | null,
  ): void {
    const { meta, tasks, notes } = snapshot;
    const { settings } = this.plugin;
    const filteredTasks = this.filterTasks(tasks);
    const filteredCatchup = this.filterTasks(catchupTasks);

    mount.setMeta(meta);
    this.patchProgressStripe(mount, meta, tasks);
    this.patchColumnHeader(mount, meta);
    mount.quickAddLabelEl.textContent = `Add goal to ${meta.title}`;
    mount.updateFooter(meta);

    mount.notesAreaEl.hidden = !settings.showInlineNotes;

    if (settings.showInlineNotes) {
      mount.syncNotes(notes, meta);
    }

    mount.emptyHintEl.hidden = !(meta.kind === "lifetime" && filteredTasks.length === 0 && this.activeTag === null);

    if (mount.hasInlineEdit) {
      this.pendingRender = true;

      return;
    }

    const focusedCatchupToggle =
      isDomHtmlElement(activeDocument.activeElement) &&
      activeDocument.activeElement.matches(".tb-catchup-toggle") &&
      mount.catchupSlotEl.contains(activeDocument.activeElement);

    const focusedTask =
      this.pendingTaskFocus ??
      this.captureFocusedTaskIn(mount.taskListEl) ??
      this.captureFocusedTaskIn(mount.catchupSlotEl);

    if (mount.tasksComp !== null) {
      mount.columnComp.removeChild(mount.tasksComp);
    }

    const tasksComp = new Component();
    mount.tasksComp = tasksComp;
    mount.columnComp.addChild(tasksComp);

    const targetLoc = this.columnTaskLocation(meta);

    mount.catchupSlotEl.empty();

    if (meta.kind === "day" && filteredCatchup.length > 0 && yesterdayTarget !== null) {
      mount.catchupSlotEl.hidden = false;
      this.buildCatchupSection(mount.catchupSlotEl, mount, filteredCatchup, yesterdayTarget, targetLoc, tasksComp);

      if (focusedCatchupToggle) {
        const toggleBtn = mount.catchupSlotEl.querySelector<HTMLElement>(".tb-catchup-toggle");

        if (toggleBtn !== null) focusElement(toggleBtn, { scroll: false });
      }
    } else {
      mount.catchupSlotEl.hidden = true;
    }

    mount.taskListEl.empty();

    for (const task of filteredTasks) {
      this.buildTaskRow(mount.taskListEl, mount, task, meta.kind, meta.taskSection, targetLoc, tasksComp);
    }

    if (activeDocument.activeElement === mount.quickAddTextarea) {
      scrollElementIntoTimeburn(mount.quickAddTextarea);
    }

    if (focusedTask !== null && this.pendingTaskFocus === null) {
      this.restoreTaskFocus(focusedTask);
    }
  }

  private patchProgressStripe(mount: ColumnMount, meta: HorizonColumnMeta, allTasks: TimeburnTask[]): void {
    this.renderTimelineTrack(mount.progressTrackEl, meta.timeline);

    const activeTasks = allTasks.filter((t) => !isTaskCanceled(t.status));
    const completed = activeTasks.filter((t) => t.completed).length;
    const remaining = allTasks.filter((t) => !isTaskResolvedForCatchup(t.status)).length;

    const indicator = mount.progressIndicatorEl;
    indicator.empty();

    if (activeTasks.length === 0) {
      indicator.hidden = true;

      return;
    }

    indicator.hidden = false;
    indicator.setAttr("title", `${completed} completed, ${remaining} remaining`);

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

  private patchColumnHeader(mount: ColumnMount, meta: HorizonColumnMeta): void {
    mount.titleEl.textContent = meta.title;
    mount.metaEl.empty();

    const hasSubtitle = meta.subtitle.length > 0;
    const hasNoteTitle = meta.noteTitle !== undefined && meta.noteTitle.length > 0;
    mount.metaEl.hidden = !(hasSubtitle || hasNoteTitle);

    if (hasSubtitle) {
      mount.metaEl.createSpan({ cls: "tb-col-subtitle", text: meta.subtitle });
    }

    if (hasNoteTitle && meta.noteTitle !== undefined) {
      mount.metaEl.createSpan({ cls: "tb-col-note-sep", text: "·" });
      mount.metaEl.createSpan({ cls: "tb-col-note-title", text: meta.noteTitle });
    }
  }

  private openColumnHeaderMenu(evt: MouseEvent, meta: HorizonColumnMeta): void {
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
  }

  private mountInlineNotes(
    parent: HTMLElement,
    kind: HorizonKind,
    getMeta: () => HorizonColumnMeta,
    ownerComp: Component,
  ): {
    areaEl: HTMLElement;
    textarea: HTMLTextAreaElement;
    srLabelEl: HTMLElement;
    syncFromSnapshot: (notes: string, meta: HorizonColumnMeta) => void;
    flush: () => Promise<void>;
  } {
    const initialMeta = getMeta();
    const notesId = `tb-notes-${kind}`;
    const areaEl = parent.createDiv({ cls: "tb-notes-area" });

    const srLabelEl = areaEl.createEl("label", {
      cls: SR_ONLY_CLASS,
      text: initialMeta.notesLabel,
      attr: { for: notesId },
    });

    const textarea = areaEl.createEl("textarea", {
      cls: "tb-notes-canvas",
      attr: {
        id: notesId,
        "data-horizon": kind,
        placeholder: `${initialMeta.notesLabel}…`,
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    let currentTarget: TaskLocation = {
      filePath: initialMeta.filePath,
      section: initialMeta.notesSection,
      anchorDate: initialMeta.anchorDate,
    };

    let lastSaved = "";
    let saveTimer: number | null = null;

    const persistTo = async (target: TaskLocation, rawValue: string): Promise<void> => {
      const nextValue = rawValue.replaceAll("\r\n", "\n").trim();

      if (nextValue === lastSaved) return;

      const previousSaved = lastSaved;
      lastSaved = nextValue;

      try {
        await this.plugin.store.saveNotes(target, nextValue);
      } catch (error) {
        lastSaved = previousSaved;
        console.error("Timeburn failed to save notes:", error);
        new Notice("Could not save notes. Check note path settings and try again.");
      }
    };

    const flush = async (): Promise<void> => {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
        saveTimer = null;
      }

      await persistTo(currentTarget, textarea.value);
    };

    const editor = attachAutosizeTextarea(this.app, textarea, () => getMeta().filePath, ownerComp, {
      cssVar: "--tb-notes-height",
      minHeight: 120,
      onInput: () => {
        if (saveTimer !== null) window.clearTimeout(saveTimer);

        saveTimer = window.setTimeout(() => {
          saveTimer = null;
          void persistTo(currentTarget, textarea.value);
        }, 450);
      },
    });

    textarea.addEventListener("blur", () => {
      void flush();
    });

    textarea.addEventListener("keydown", (evt) => {
      if (editor.isComposing(evt)) return;

      const isExitKey = evt.key === "Escape" || ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter");

      if (isExitKey) {
        evt.preventDefault();
        evt.stopPropagation();
        this.contentEl.focus({ preventScroll: true });
      }
    });

    areaEl.addEventListener("click", (evt) => {
      if (evt.target === areaEl) {
        focusElement(textarea, { scroll: false });
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
    });

    const syncFromSnapshot = (notes: string, nextMeta: HorizonColumnMeta): void => {
      srLabelEl.textContent = nextMeta.notesLabel;
      textarea.placeholder = `${nextMeta.notesLabel}…`;

      const nextTarget: TaskLocation = {
        filePath: nextMeta.filePath,
        section: nextMeta.notesSection,
        anchorDate: nextMeta.anchorDate,
      };

      const targetChanged =
        normalizePath(currentTarget.filePath) !== normalizePath(nextTarget.filePath) ||
        !sectionTargetsEqual(currentTarget.section, nextTarget.section);

      if (targetChanged) {
        if (saveTimer !== null) {
          window.clearTimeout(saveTimer);
          saveTimer = null;
        }

        const prevTarget = currentTarget;
        const prevClean = textarea.value.replaceAll("\r\n", "\n").trim();

        if (prevClean !== lastSaved) {
          void this.saveNotesQuietly(prevTarget, prevClean);
        }

        currentTarget = nextTarget;
        textarea.value = notes;
        lastSaved = notes.replaceAll("\r\n", "\n").trim();
        window.requestAnimationFrame(editor.syncHeight);

        return;
      }

      if (activeDocument.activeElement === textarea) return;

      if (textarea.value !== notes) {
        textarea.value = notes;
        lastSaved = notes.replaceAll("\r\n", "\n").trim();
        window.requestAnimationFrame(editor.syncHeight);
      }
    };

    return { areaEl, textarea, srLabelEl, syncFromSnapshot, flush };
  }

  private async saveNotesQuietly(target: TaskLocation, content: string): Promise<void> {
    try {
      await this.plugin.store.saveNotes(target, content);
    } catch (error) {
      console.error("Timeburn failed to save notes:", error);
      new Notice("Could not save notes. Check note path settings and try again.");
    }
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

    for (const [kind, mount] of this.columnMounts) {
      const offset = kind === "lifetime" ? 0 : this.offsets[kind];
      const timeline = getTimelineModel(kind, now, offset, settings, this.lastLifetimeProgress);
      this.renderTimelineTrack(mount.progressTrackEl, timeline);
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
        const segEl = track.createDiv({ cls: `tb-timeline-seg is-${segment.state}` });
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

  private buildCatchupSection(
    parent: HTMLElement,
    mount: ColumnMount,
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
      void this.refresh();
    });

    const moveAllBtn = headerRow.createEl("button", {
      cls: "tb-catchup-move-all",
      text: "Move all",
      attr: { type: "button" },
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
        this.buildTaskRow(list, mount, task, "catchup", yesterdayTarget.section, todayTarget, renderComp);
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
      if (triggerBtn.isConnected) triggerBtn.disabled = false;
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
      if (triggerBtn.isConnected) triggerBtn.disabled = false;
    }
  }

  private buildTaskRow(
    listEl: HTMLElement,
    mount: ColumnMount,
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
    const bodyWrap = this.buildTaskBody(row, mount, task, renderComp);

    row.addEventListener("keydown", (evt) => {
      this.handleTaskRowKeydown(evt, row, mount, task, sourceKind, sourceSection, bodyWrap);
    });

    this.buildTaskActions(row, mount, task, sourceKind, sourceSection, columnTarget, bodyWrap);
    this.wireTaskDrag(row, task, sourceKind, sourceSection, columnTarget);
  }

  private buildTaskCheckbox(row: HTMLElement, task: TimeburnTask): void {
    const statusDef = getTaskStatusDef(task.status);
    const presentation = statusDef?.presentation ?? (task.status === " " ? "box" : "custom");
    const tone = statusDef?.tone ?? "default";

    const checkBtn = row.createEl("button", {
      cls: `tb-checkbox ${task.completed ? "is-checked" : ""}`.trim(),
      attr: {
        type: "button",
        role: "checkbox",
        tabindex: "-1",
        "aria-checked": getCheckboxAriaChecked(task),
        "data-task": task.status,
        "data-presentation": presentation,
        "data-tone": tone,
      },
    });

    const srAction = task.completed ? `Mark "${task.text}" incomplete` : `Mark "${task.text}" complete`;

    const srPrefix =
      statusDef !== undefined && statusDef.mark !== " " && statusDef.mark !== "x" ? `${statusDef.label}: ` : "";

    checkBtn.createSpan({ cls: SR_ONLY_CLASS, text: `${srPrefix}${srAction}` });
    buildStatusBadgeIcon(checkBtn, task.status, "tb-checkbox-icon");

    checkBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.toggleTaskWithFocus(task);
    });

    checkBtn.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      evt.stopPropagation();
      this.createTaskStatusMenu(task).showAtMouseEvent(evt);
    });
  }

  private buildTaskBody(row: HTMLElement, mount: ColumnMount, task: TimeburnTask, renderComp: Component): HTMLElement {
    const bodyWrap = row.createDiv({ cls: "tb-task-body" });
    this.populateTaskBody(bodyWrap, task, renderComp);

    bodyWrap.addEventListener("click", (evt) => {
      if (!isDomHtmlElement(evt.target) || evt.target.closest("a, button") !== null) return;

      this.startInlineEdit(row, bodyWrap, mount, task);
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
          attr: { type: "button", "aria-pressed": String(isActive) },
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
    mount: ColumnMount,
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
        attr: { type: "button" },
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
      attr: { type: "button", "aria-haspopup": "menu" },
    });

    menuBtn.createSpan({ cls: SR_ONLY_CLASS, text: `Options for "${task.text}"` });
    setIcon(menuBtn, "more-horizontal");
    menuBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.createTaskMenu(row, mount, task, sourceKind, sourceSection, bodyWrap).showAtMouseEvent(evt);
    });

    row.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      this.createTaskMenu(row, mount, task, sourceKind, sourceSection, bodyWrap).showAtMouseEvent(evt);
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

      if (evt.dataTransfer !== null) evt.dataTransfer.effectAllowed = "move";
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
    this.pendingTaskFocus = { filePath: task.filePath, lineIndex: task.lineIndex };
    this.announce(task.completed ? `Marked incomplete: ${task.text}` : `Completed: ${task.text}`);
    void this.plugin.store.toggleTask(task.filePath, task.lineIndex);
  }

  private handleTaskRowKeydown(
    evt: KeyboardEvent,
    row: HTMLElement,
    mount: ColumnMount,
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
        this.openTaskMenuAtElement(row, mount, task, sourceKind, sourceSection, bodyWrap);
      }

      return;
    }

    const isPrimaryOnly = (evt.metaKey || evt.ctrlKey) && !evt.altKey && !evt.shiftKey;

    if (isPrimaryOnly && (evt.key === "]" || evt.key === "[")) {
      evt.preventDefault();
      evt.stopPropagation();

      const delta: 1 | -1 = evt.key === "]" ? 1 : -1;
      this.pendingTaskFocus = { filePath: task.filePath, lineIndex: task.lineIndex };
      void this.plugin.store.indentTask(task.filePath, task.lineIndex, delta);

      return;
    }

    if (!hasNoPrimaryModifiers(evt)) return;

    this.handleTaskPrimaryKey(evt, row, mount, task, bodyWrap, key);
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
    mount: ColumnMount,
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
        this.startInlineEdit(row, bodyWrap, mount, task);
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
    ].filter((el) => el.closest("[hidden]") === null);

    const idx = focusables.indexOf(currentRow);
    const nextEl = idx === -1 ? undefined : focusables[idx + delta];

    if (nextEl !== undefined) focusElement(nextEl);
  }

  private moveFocusHorizontally(currentEl: HTMLElement, delta: 1 | -1): void {
    const cols = [...this.contentEl.querySelectorAll<HTMLElement>(COLUMN_SELECTOR)];
    const currentCol = currentEl.closest<HTMLElement>(COLUMN_SELECTOR);

    if (currentCol === null) return;

    const currentIdx = cols.indexOf(currentCol);
    const targetCol = currentIdx === -1 ? undefined : cols[currentIdx + delta];

    if (targetCol === undefined) return;

    const target =
      targetCol.querySelector<HTMLElement>(TASK_SELECTOR) ??
      targetCol.querySelector<HTMLTextAreaElement>(QUICK_ADD_SELECTOR);

    if (target !== null) focusElement(target);
  }

  private async keyboardReorderTask(row: HTMLElement, task: TimeburnTask, delta: 1 | -1): Promise<void> {
    const list = row.closest<HTMLElement>(".tb-task-list");

    if (list === null) return;

    const rows = [...list.querySelectorAll<HTMLElement>(TASK_SELECTOR)];
    const currentIdx = rows.indexOf(row);
    const swapWith = currentIdx === -1 ? undefined : rows[currentIdx + delta];
    const neighborLineStr = swapWith?.dataset.line;

    if (neighborLineStr === undefined) return;

    const neighborLine = Math.trunc(Number(neighborLineStr));
    const targetLine = delta < 0 ? neighborLine : neighborLine + 1;

    this.pendingTaskFocus = { filePath: task.filePath, lineIndex: neighborLine };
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
    const targetSnap = currentIdx === -1 ? undefined : snapshots[currentIdx + delta];

    if (targetSnap === undefined) return;

    this.announce(`Moved "${task.text}" to ${targetSnap.meta.title}`);
    await this.plugin.store.moveTask(
      { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
      this.columnTaskLocation(targetSnap.meta),
    );
    const targetMount = this.columnMounts.get(targetSnap.meta.kind);

    if (targetMount !== undefined) focusElement(targetMount.quickAddTextarea);
  }

  private setTaskStatusWithFocus(task: TimeburnTask, status: string): void {
    const label = getTaskStatusDef(status)?.label ?? `[${status}]`;
    this.pendingTaskFocus = { filePath: task.filePath, lineIndex: task.lineIndex };
    this.announce(`Set status to ${label}: ${task.text}`);
    void this.plugin.store.setTaskStatus(task.filePath, task.lineIndex, status);
  }

  private createTaskStatusMenu(task: TimeburnTask): Menu {
    const menu = new Menu().setUseNativeMenu(false).setNoIcon();
    const currentMark = task.status === "X" ? "x" : task.status;
    let lastGroup: string | null = null;

    for (const def of MINIMAL_TASK_STATUSES) {
      if (lastGroup !== null && def.group !== lastGroup) {
        menu.addSeparator();
      }

      lastGroup = def.group;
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

      if (currentMark === def.mark) {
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

  private openTaskStatusMenuAtElement(row: HTMLElement, task: TimeburnTask): void {
    const anchor = row.querySelector<HTMLElement>(".tb-checkbox") ?? row;
    const rect = anchor.getBoundingClientRect();
    this.createTaskStatusMenu(task).showAtPosition({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 4),
    });
  }

  private mountInlineTaskInput(
    container: HTMLElement,
    mount: ColumnMount,
    options: {
      id: string;
      label: string;
      filePath: string;
      cls: string;
      initialValue?: string;
      placeholder?: string;
      onCommit: (value: string, source: "keyboard" | "blur") => Promise<void>;
      onCancel: () => void;
    },
  ): HTMLTextAreaElement {
    container.createEl("label", {
      cls: SR_ONLY_CLASS,
      text: options.label,
      attr: { for: options.id },
    });

    const attr: Record<string, string> = {
      id: options.id,
      rows: "1",
      enterkeyhint: "done",
      autocomplete: "off",
      "data-1p-ignore": "true",
      "data-lpignore": "true",
    };

    if (options.placeholder !== undefined) attr.placeholder = options.placeholder;

    const textarea = container.createEl("textarea", { cls: options.cls, attr });

    if (options.initialValue !== undefined) textarea.value = options.initialValue;

    const editor = attachAutosizeTextarea(this.app, textarea, () => options.filePath, mount.tasksComp, {
      cssVar: EDIT_HEIGHT_VAR,
    });

    editor.syncHeight();

    let finished = false;

    const runCommit = (source: "keyboard" | "blur"): void => {
      if (finished) return;
      finished = true;
      editor.destroy();
      const value = textarea.value.replaceAll(/\r?\n/gu, " ").trim();
      void options.onCommit(value, source);
    };

    const runCancel = (): void => {
      if (finished) return;
      finished = true;
      editor.destroy();
      options.onCancel();
    };

    wireSingleLineKeydown(textarea, editor.isComposing, {
      onEnter: () => {
        runCommit("keyboard");
      },
      onEscape: runCancel,
    });
    textarea.addEventListener("blur", () => {
      this.runAfterPointerPress(() => {
        runCommit("blur");
      });
    });

    focusElement(textarea);
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    return textarea;
  }

  private startInlineEdit(row: HTMLElement, bodyWrap: HTMLElement, mount: ColumnMount, task: TimeburnTask): void {
    if (bodyWrap.hasClass(EDITING_CLASS)) return;

    mount.hasInlineEdit = true;
    row.addClass(EDITING_CLASS);
    bodyWrap.addClass(EDITING_CLASS);
    bodyWrap.empty();

    const restoreBody = (text: string): void => {
      row.removeClass(EDITING_CLASS);
      bodyWrap.removeClass(EDITING_CLASS);
      bodyWrap.empty();

      if (text.length > 0 && mount.tasksComp !== null) {
        this.populateTaskBody(bodyWrap, { ...task, text }, mount.tasksComp);
      }
    };

    this.mountInlineTaskInput(bodyWrap, mount, {
      id: `tb-edit-${task.lineIndex}`,
      label: "Edit goal text",
      filePath: task.filePath,
      cls: "tb-inline-edit",
      initialValue: task.text,
      onCommit: async (nextValue, source) => {
        const previousText = task.text;
        const didChange = nextValue !== previousText;

        if (didChange) task.text = nextValue;

        restoreBody(nextValue);

        if (source === "keyboard" && row.isConnected) focusElement(row, { scroll: false });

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

        this.finishColumnInlineEdit(mount, { refresh: didChange });
      },
      onCancel: () => {
        restoreBody(task.text);

        if (row.isConnected) focusElement(row, { scroll: false });

        this.finishColumnInlineEdit(mount);
      },
    });
  }

  private startInlineSubtaskAdd(parentRow: HTMLElement, mount: ColumnMount, parentTask: TimeburnTask): void {
    const existingInput = parentRow.parentElement?.querySelector<HTMLTextAreaElement>(".tb-subtask-add-input");

    if (existingInput !== null && existingInput !== undefined) {
      focusElement(existingInput);

      return;
    }

    mount.hasInlineEdit = true;

    const nextDepth = Math.min(parentTask.depth + 1, 4);
    const draftRow = createDiv({ cls: "tb-task is-subtask tb-subtask-draft" });
    draftRow.setCssProps({ "--tb-depth": String(nextDepth) });
    draftRow.createDiv({ cls: "tb-ghost-checkbox", attr: { "aria-hidden": "true" } });
    parentRow.after(draftRow);

    this.mountInlineTaskInput(draftRow, mount, {
      id: `tb-subtask-${parentTask.lineIndex}`,
      label: `Add subtask to ${parentTask.text}`,
      filePath: parentTask.filePath,
      cls: "tb-inline-edit tb-subtask-add-input",
      placeholder: "Add subtask…",
      onCommit: async (rawValue, source) => {
        draftRow.remove();

        if (rawValue.length === 0) {
          if (source === "keyboard" && parentRow.isConnected) focusElement(parentRow, { scroll: false });

          this.finishColumnInlineEdit(mount);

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
            this.pendingTaskFocus = { filePath: parentTask.filePath, lineIndex: insertedLine };
          }

          this.announce(`Added subtask: ${text}`);
        }

        this.finishColumnInlineEdit(mount, { refresh: insertedLine !== null });
      },
      onCancel: () => {
        draftRow.remove();

        if (parentRow.isConnected) focusElement(parentRow, { scroll: false });

        this.finishColumnInlineEdit(mount);
      },
    });
  }

  private createTaskMenu(
    row: HTMLElement,
    mount: ColumnMount,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): Menu {
    const now = new Date();
    const { store } = this.plugin;
    const menu = new Menu();

    const resolveLiveRow = (): HTMLElement | null =>
      row.isConnected ? row : this.findTaskRow(task.filePath, task.lineIndex);

    menu.addItem((item) =>
      item
        .setTitle("Edit")
        .setIcon("pencil")
        .onClick(() => {
          const liveRow = resolveLiveRow();
          const liveBody = liveRow === row ? bodyWrap : liveRow?.querySelector<HTMLElement>(".tb-task-body");

          if (liveRow !== null && liveBody !== null && liveBody !== undefined) {
            this.startInlineEdit(liveRow, liveBody, mount, task);
          }
        }),
    );

    const statusDef = getTaskStatusDef(task.status);
    menu.addItem((item) =>
      item
        .setTitle("Change task type")
        .setIcon(statusDef?.icon ?? "list-checks")
        .onClick(() => {
          window.requestAnimationFrame(() => {
            const liveRow = resolveLiveRow();

            if (liveRow !== null) this.openTaskStatusMenuAtElement(liveRow, task);
          });
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle("Add subtask")
        .setIcon("corner-down-right")
        .onClick(() => {
          const liveRow = resolveLiveRow();

          if (liveRow !== null) this.startInlineSubtaskAdd(liveRow, mount, task);
        }),
    );

    menu.addItem((item) =>
      item
        .setTitle("Indent")
        .setIcon("indent-increase")
        .onClick(() => {
          this.pendingTaskFocus = { filePath: task.filePath, lineIndex: task.lineIndex };
          void store.indentTask(task.filePath, task.lineIndex, 1);
        }),
    );

    if (task.depth > 0) {
      menu.addItem((item) =>
        item
          .setTitle("Outdent")
          .setIcon("indent-decrease")
          .onClick(() => {
            this.pendingTaskFocus = { filePath: task.filePath, lineIndex: task.lineIndex };
            void store.indentTask(task.filePath, task.lineIndex, -1);
          }),
      );
    }

    menu.addSeparator();

    const dayToday = store.resolveColumnMeta("day", now, { ...this.offsets, day: 0 });
    const weekNow = store.resolveColumnMeta("week", now, this.offsets);
    const monthNow = store.resolveColumnMeta("month", now, this.offsets);
    const yearNow = store.resolveColumnMeta("year", now, this.offsets);
    const lifeNow = store.resolveColumnMeta("lifetime", now, this.offsets);
    const showTomorrow = sourceKind === "catchup" || (sourceKind === "day" && this.offsets.day <= 0);

    const moveTargets: { label: string; target: TaskLocation }[] = [
      { label: "Move to today", target: this.columnTaskLocation(dayToday) },
      ...(showTomorrow
        ? [
            {
              label: "Move to tomorrow",
              target: this.columnTaskLocation(store.resolveColumnMeta("day", now, { ...this.offsets, day: 1 })),
            },
          ]
        : []),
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
                { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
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
          this.pendingTaskFocus = { filePath: task.filePath, lineIndex: task.lineIndex };
          this.announce(`Deleted goal: ${task.text}`);
          void store.deleteTask(task.filePath, task.lineIndex);
        }),
    );

    return menu;
  }

  private openTaskMenuAtElement(
    el: HTMLElement,
    mount: ColumnMount,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement,
  ): void {
    const rect = el.getBoundingClientRect();
    this.createTaskMenu(el, mount, task, sourceKind, sourceSection, bodyWrap).showAtPosition({
      x: Math.round(rect.left + Math.min(rect.width - 24, 160)),
      y: Math.round(rect.bottom + 4),
    });
  }

  private mountQuickAdd(
    parent: HTMLElement,
    kind: HorizonKind,
    taskListEl: HTMLElement,
    getMeta: () => HorizonColumnMeta,
    ownerComp: Component,
  ): { textarea: HTMLTextAreaElement; srLabelEl: HTMLElement; flush: () => Promise<void> } {
    const inputId = `tb-add-${kind}`;
    const form = parent.createEl("form", { cls: "tb-quick-add" });

    const label = form.createEl("label", {
      cls: "tb-quick-add-label",
      attr: { for: inputId },
    });

    const srLabelEl = label.createSpan({
      cls: SR_ONLY_CLASS,
      text: `Add goal to ${getMeta().title}`,
    });

    label.createDiv({ cls: "tb-ghost-checkbox", attr: { "aria-hidden": "true" } });

    const textarea = label.createEl("textarea", {
      cls: "tb-quick-add-input",
      attr: {
        id: inputId,
        rows: "1",
        "data-horizon": kind,
        placeholder: "Add goal…",
        enterkeyhint: "done",
        autocomplete: "off",
        "data-1p-ignore": "true",
        "data-lpignore": "true",
      },
    });

    const editor = attachAutosizeTextarea(this.app, textarea, () => getMeta().filePath, ownerComp, {
      cssVar: EDIT_HEIGHT_VAR,
    });

    let isSubmitting = false;

    const submit = async (): Promise<void> => {
      if (isSubmitting) return;

      const rawValue = textarea.value.replaceAll(/\r?\n/gu, " ").trim();

      if (rawValue.length === 0) return;

      isSubmitting = true;
      const targetMeta = getMeta();

      try {
        const { status, text } = parseLeadingStatusPrefix(rawValue);
        const shouldAppendTag = this.activeTag !== null && !text.toLowerCase().includes(this.activeTag.toLowerCase());
        const withTag = shouldAppendTag ? `${text} ${this.activeTag}` : text;

        // Avoid setting `textarea.disabled = true`, which drops focus and dismisses the iOS keyboard.
        await this.plugin.store.addTask(this.columnTaskLocation(targetMeta), withTag, status);
        textarea.value = "";
        editor.syncHeight();
        this.announce(`Added goal to ${targetMeta.title}`);
        this.scheduleRefresh();
      } catch (error) {
        console.error("Timeburn failed to add goal:", error);
        new Notice("Could not save goal. Check note path settings and try again.");
      } finally {
        isSubmitting = false;
      }
    };

    form.addEventListener("submit", (evt) => {
      evt.preventDefault();
      void submit();
    });

    wireSingleLineKeydown(textarea, editor.isComposing, {
      onEnter: () => {
        void submit();
      },
      onEscape: () => {
        textarea.value = "";
        editor.syncHeight();
        this.contentEl.focus({ preventScroll: true });
      },
      onArrowUpEmpty: () => {
        const tasks = [...taskListEl.querySelectorAll<HTMLElement>(TASK_SELECTOR)];
        const lastTask = tasks.at(-1);

        if (lastTask !== undefined) focusElement(lastTask);
      },
    });

    textarea.addEventListener("blur", () => {
      void submit();
    });

    return { textarea, srLabelEl, flush: submit };
  }

  private mountColumnFooter(
    col: HTMLElement,
    kind: HorizonKind,
    getMeta: () => HorizonColumnMeta,
  ): (meta: HorizonColumnMeta) => void {
    const footer = col.createDiv({ cls: "tb-col-footer" });

    if (kind === "lifetime") {
      const openBtn = footer.createEl("button", {
        cls: "tb-footer-main tb-footer-main--center tb-footer-main--full",
        attr: { type: "button" },
      });

      const titleRow = openBtn.createSpan({ cls: "tb-footer-title-row" });
      const titleEl = titleRow.createSpan({ cls: "tb-footer-title" });
      const iconEl = titleRow.createSpan({ cls: "tb-footer-arrow", attr: { "aria-hidden": "true" } });
      setIcon(iconEl, "arrow-up-right");
      const subtitleEl = openBtn.createSpan({ cls: "tb-footer-subtitle" });

      openBtn.addEventListener("click", () => {
        const meta = getMeta();
        void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate);
      });

      return (meta: HorizonColumnMeta): void => {
        titleEl.textContent = meta.footerTitle ?? "Open note";
        const sub = meta.footerSubtitle ?? "";
        subtitleEl.textContent = sub;
        subtitleEl.hidden = sub.length === 0;
      };
    }

    const navKind: NavigableHorizon = kind;

    const prevBtn = footer.createEl("button", {
      cls: "tb-footer-step tb-footer-step--prev",
      attr: { type: "button" },
    });

    const prevSrEl = prevBtn.createSpan({ cls: SR_ONLY_CLASS });
    setIcon(prevBtn, "arrow-left");
    prevBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.offsets[navKind] -= 1;
      void this.refresh();
    });

    const centerBtn = footer.createEl("button", {
      cls: "tb-footer-main tb-footer-main--center",
      attr: { type: "button" },
    });

    const centerTitleEl = centerBtn.createSpan({ cls: "tb-footer-title" });
    const centerSubtitleEl = centerBtn.createSpan({ cls: "tb-footer-subtitle" });

    centerBtn.addEventListener("click", () => {
      const meta = getMeta();

      if (meta.offset !== 0) {
        const label = meta.footerTitle ?? meta.title;
        this.offsets[navKind] = 0;
        this.announce(`Returned ${kind} to ${label.toLowerCase()}`);
        void this.refresh();

        return;
      }

      void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate);
    });

    const nextBtn = footer.createEl("button", {
      cls: "tb-footer-step tb-footer-step--next",
      attr: { type: "button" },
    });

    const nextSrEl = nextBtn.createSpan({ cls: SR_ONLY_CLASS });
    setIcon(nextBtn, "arrow-right");
    nextBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.offsets[navKind] += 1;
      void this.refresh();
    });

    return (meta: HorizonColumnMeta): void => {
      const isOffset = meta.offset !== 0;
      prevBtn.toggleClass("is-shifted", isOffset);
      prevSrEl.textContent =
        meta.prevTitle !== undefined && meta.prevSubtitle !== undefined
          ? `${meta.prevTitle}: ${meta.prevSubtitle} ([)`
          : `Previous ${meta.kind} ([)`;

      centerBtn.toggleClass("is-reset", isOffset);
      centerTitleEl.textContent = meta.footerTitle ?? meta.title;
      const sub = meta.footerSubtitle ?? "";
      centerSubtitleEl.textContent = sub;
      centerSubtitleEl.hidden = sub.length === 0;

      nextSrEl.textContent =
        meta.nextTitle !== undefined && meta.nextSubtitle !== undefined
          ? `${meta.nextTitle}: ${meta.nextSubtitle} (])`
          : `Next ${meta.kind} (])`;
    };
  }

  private wireColumnDropTarget(col: HTMLElement, getTarget: () => TaskLocation): void {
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

      const target = getTarget();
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
