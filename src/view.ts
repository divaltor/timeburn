import {
  Component,
  ItemView,
  MarkdownRenderer,
  Menu,
  Notice,
  normalizePath,
  setIcon,
  type TAbstractFile,
  type WorkspaceLeaf,
} from "obsidian";
import { createDefaultOffsets, normalizeFolderPath } from "./dates";
import type TimeburnPlugin from "./main";
import { sectionTargetsEqual, splitTrailingTags } from "./markdown";
import type { TaskLocation } from "./store";
import {
  ALL_HORIZONS,
  type HorizonColumnMeta,
  type HorizonKind,
  type HorizonOffsets,
  type NavigableHorizon,
  type SectionTarget,
  type TimeburnTask,
} from "./types";

export const VIEW_TYPE_TIMEBURN = "timeburn-view";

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
  | { type: "notes-edit"; kind: HorizonKind }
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

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !target.instanceOf(HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isImeComposing(evt: KeyboardEvent): boolean {
  return evt.isComposing || evt.key === "Process";
}

export class TimeburnView extends ItemView {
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
  private pendingFlushes = new Set<() => Promise<void>>();

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: TimeburnPlugin
  ) {
    super(leaf);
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

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("tb-view-root");
    this.contentEl.setAttr("tabindex", "-1");

    const isRelevantPath = (rawPath: string): boolean => {
      const normalized = normalizePath(rawPath);
      if (this.watchedPaths.has(normalized)) return true;
      const weeklyFolder = normalizeFolderPath(this.plugin.settings.weeklyNotesFolder);
      return Boolean(weeklyFolder && normalized.startsWith(`${weeklyFolder}/`));
    };

    const onVaultChange = (file: TAbstractFile, oldPath?: string) => {
      if (isRelevantPath(file.path) || (oldPath && isRelevantPath(oldPath))) {
        this.scheduleRefresh();
      }
    };

    this.registerEvent(this.app.vault.on("modify", (f) => onVaultChange(f)));
    this.registerEvent(this.app.vault.on("create", (f) => onVaultChange(f)));
    this.registerEvent(this.app.vault.on("delete", (f) => onVaultChange(f)));
    this.registerEvent(this.app.vault.on("rename", (f, oldPath) => onVaultChange(f, oldPath)));
    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        if (isRelevantPath(file.path)) {
          this.scheduleRefresh();
        }
      })
    );

    this.registerDomEvent(this.contentEl, "keydown", (evt) => {
      this.handleViewKeydown(evt);
    });

    this.registerInterval(
      window.setInterval(() => {
        if (!activeDocument.hidden) {
          this.scheduleRefresh();
        }
      }, 5 * 60_000)
    );

    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (!activeDocument.hidden) {
        this.scheduleRefresh();
      }
    });

    await this.refresh();
  }

  async onClose(): Promise<void> {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    const flushes = Array.from(this.pendingFlushes);
    this.pendingFlushes.clear();
    await Promise.allSettled(flushes.map((fn) => fn()));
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

    const input = this.contentEl.querySelector<HTMLInputElement>(
      `.tb-quick-add-input[data-horizon="${kind}"]`
    );
    if (input) {
      input.focus();
      input.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else {
      this.pendingFocus = { type: "quick-add", kind };
      void this.refresh();
    }
  }

  focusNotesEditor(kind: HorizonKind): void {
    const textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
      `.tb-notes-canvas[data-horizon="${kind}"]`
    );
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      return;
    }
    this.pendingFocus = { type: "notes-edit", kind };
    void this.refresh();
  }

  private announce(message: string): void {
    this.pendingAnnouncement = message;
    if (this.liveRegionEl) {
      this.liveRegionEl.textContent = "";
      window.requestAnimationFrame(() => {
        if (this.liveRegionEl) {
          this.liveRegionEl.textContent = message;
        }
      });
    }
  }

  private handleViewKeydown(evt: KeyboardEvent): void {
    if (isImeComposing(evt)) return;
    if (evt.metaKey || evt.ctrlKey) return;
    if (isEditableElement(evt.target)) return;

    const key = evt.key.toLowerCase();

    const horizonByDigit: Record<string, HorizonKind> = {
      "1": "day",
      "2": "week",
      "3": "month",
      "4": "year",
      "5": "lifetime",
    };
    if (!evt.altKey && !evt.shiftKey && horizonByDigit[key]) {
      if (evt.repeat) return;
      evt.preventDefault();
      this.focusQuickAdd(horizonByDigit[key]);
      return;
    }

    if (!evt.altKey && !evt.shiftKey && (key === "n" || key === "c")) {
      if (evt.repeat) return;
      evt.preventDefault();
      const activeEl = activeDocument.activeElement;
      const colEl = activeEl?.closest<HTMLElement>(".tb-column");
      const kind =
        (colEl?.dataset.horizon as HorizonKind | undefined) ??
        this.lastSnapshots[0]?.meta.kind ??
        "day";
      this.focusQuickAdd(kind);
      return;
    }

    if (!evt.altKey && ((key === "r" && !evt.shiftKey) || (key === "n" && evt.shiftKey))) {
      if (evt.repeat) return;
      if (!this.plugin.settings.showInlineNotes) return;
      evt.preventDefault();
      const activeEl = activeDocument.activeElement;
      const colEl = activeEl?.closest<HTMLElement>(".tb-column");
      const kind =
        (colEl?.dataset.horizon as HorizonKind | undefined) ??
        this.lastSnapshots[0]?.meta.kind ??
        "day";
      this.focusNotesEditor(kind);
      return;
    }

    if (!evt.altKey && !evt.shiftKey && (evt.key === "[" || evt.key === "]")) {
      const activeEl = activeDocument.activeElement;
      const colEl = activeEl?.closest<HTMLElement>(".tb-column");
      const kind =
        (colEl?.dataset.horizon as HorizonKind | undefined) ??
        this.lastSnapshots[0]?.meta.kind ??
        "day";
      if (kind !== "lifetime") {
        evt.preventDefault();
        const navKind: NavigableHorizon = kind;
        this.offsets[navKind] += evt.key === "[" ? -1 : 1;
        void this.refresh();
      }
      return;
    }

    if (!evt.altKey && !evt.shiftKey && key === "t") {
      if (evt.repeat) return;
      const hasOffset =
        this.offsets.day !== 0 ||
        this.offsets.week !== 0 ||
        this.offsets.month !== 0 ||
        this.offsets.year !== 0;
      if (hasOffset) {
        evt.preventDefault();
        this.resetToToday();
      }
      return;
    }

    if (!evt.altKey && !evt.shiftKey && key === "h") {
      if (evt.repeat) return;
      evt.preventDefault();
      this.plugin.settings.hideCompleted = !this.plugin.settings.hideCompleted;
      this.announce(
        this.plugin.settings.hideCompleted ? "Completed goals hidden" : "Completed goals shown"
      );
      void this.plugin.saveSettings();
    }
  }

  private clearRenderComponent(): void {
    if (this.renderComponent) {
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
    } catch (err) {
      console.error("Timeburn failed to render:", err);
      this.renderErrorState(
        err instanceof Error ? err.message : "Could not read planner notes."
      );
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
    retryBtn.addEventListener("click", () => void this.refresh());
  }

  private finishInlineEditMode(shouldRefresh = true): void {
    this.isEditingInline = false;
    if (shouldRefresh || this.pendingRender) {
      this.pendingRender = false;
      void this.refresh();
    }
  }

  private captureCurrentFocus(): FocusTarget | null {
    if (this.pendingFocus) return this.pendingFocus;
    const active = activeDocument.activeElement;
    if (!active?.instanceOf(HTMLElement) || !this.contentEl.contains(active)) {
      return null;
    }
    if (active.matches(".tb-quick-add-input")) {
      const kind = active.dataset.horizon as HorizonKind | undefined;
      if (kind) return { type: "quick-add", kind };
    }
    if (active.matches(".tb-notes-canvas")) {
      const kind = active.dataset.horizon as HorizonKind | undefined;
      if (kind) return { type: "notes-edit", kind };
    }
    const controlId = active.dataset.controlId;
    if (controlId) {
      return { type: "control", controlId };
    }
    const taskRow = active.closest<HTMLElement>(".tb-task");
    if (taskRow?.dataset.file && taskRow.dataset.line) {
      return {
        type: "task",
        filePath: taskRow.dataset.file,
        lineIndex: Number.parseInt(taskRow.dataset.line, 10),
      };
    }
    return null;
  }

  private restoreFocus(target: FocusTarget | null): void {
    if (!target) return;

    if (target.type === "quick-add") {
      const input = this.contentEl.querySelector<HTMLInputElement>(
        `.tb-quick-add-input[data-horizon="${target.kind}"]`
      );
      input?.focus();
      return;
    }

    if (target.type === "notes-edit") {
      const textarea = this.contentEl.querySelector<HTMLTextAreaElement>(
        `.tb-notes-canvas[data-horizon="${target.kind}"]`
      );
      if (textarea) {
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      }
      return;
    }

    if (target.type === "control") {
      const btn = this.contentEl.querySelector<HTMLElement>(
        `[data-control-id="${CSS.escape(target.controlId)}"]`
      );
      btn?.focus();
      return;
    }

    if (target.type === "task") {
      const escapedPath = CSS.escape(target.filePath);
      const exact = this.contentEl.querySelector<HTMLElement>(
        `.tb-task[data-file="${escapedPath}"][data-line="${target.lineIndex}"]`
      );
      if (exact) {
        exact.focus();
        return;
      }
      const siblings = Array.from(
        this.contentEl.querySelectorAll<HTMLElement>(`.tb-task[data-file="${escapedPath}"]`)
      );
      if (siblings.length > 0) {
        const nearest =
          siblings.find(
            (el) => Number.parseInt(el.dataset.line ?? "0", 10) >= target.lineIndex
          ) ?? siblings[siblings.length - 1];
        nearest.focus();
        return;
      }
      const snap = this.lastSnapshots.find(
        (s) => normalizePath(s.meta.filePath) === normalizePath(target.filePath)
      );
      if (snap) {
        const input = this.contentEl.querySelector<HTMLInputElement>(
          `.tb-quick-add-input[data-horizon="${snap.meta.kind}"]`
        );
        input?.focus();
      }
    }
  }

  private async renderView(): Promise<void> {
    const now = new Date();
    const { settings, store } = this.plugin;

    const focusToRestore = this.captureCurrentFocus();
    this.pendingFocus = null;

    const existingGrid = this.contentEl.querySelector<HTMLElement>(".tb-columns");
    const prevGridScrollLeft = existingGrid?.scrollLeft ?? 0;
    const prevColScrolls = new Map<string, number>();
    this.contentEl.querySelectorAll<HTMLElement>(".tb-col-scroll").forEach((el) => {
      const kind = el.dataset.horizon;
      if (kind) prevColScrolls.set(kind, el.scrollTop);
    });

    const visibleKinds = ALL_HORIZONS.filter((k) => settings.visibleHorizons[k]);
    const activeKinds: HorizonKind[] = visibleKinds.length > 0 ? visibleKinds : ["day"];

    const initialMetas = new Map<HorizonKind, HorizonColumnMeta>();
    const nextWatched = new Set<string>();
    for (const kind of activeKinds) {
      const meta = store.resolveColumnMeta(kind, now, this.offsets, 0);
      initialMetas.set(kind, meta);
      nextWatched.add(normalizePath(meta.filePath));
    }

    const showCatchup =
      settings.showYesterdayCatchup && activeKinds.includes("day") && this.offsets.day === 0;
    const yesterdayTarget = showCatchup ? store.resolveYesterdayTarget(now) : null;
    if (yesterdayTarget) {
      nextWatched.add(normalizePath(yesterdayTarget.filePath));
    }
    this.watchedPaths = nextWatched;

    const tasksByKind = new Map<HorizonKind, TimeburnTask[]>();
    const notesByKind = new Map<HorizonKind, string>();
    await Promise.all(
      activeKinds.map(async (kind) => {
        const meta = initialMetas.get(kind);
        if (!meta) return;
        const [tasks, notes] = await Promise.all([
          store.readTasks(meta.filePath, meta.taskSection),
          settings.showInlineNotes
            ? store.readNotes(meta.filePath, meta.notesSection)
            : Promise.resolve(""),
        ]);
        tasksByKind.set(kind, tasks);
        notesByKind.set(kind, notes);
      })
    );

    const catchupTasks = yesterdayTarget
      ? (await store.readTasks(yesterdayTarget.filePath, yesterdayTarget.section)).filter(
          (t) => !t.completed
        )
      : [];

    const lifetimeTasks = tasksByKind.get("lifetime") ?? [];
    const lifetimeTaskProgress =
      lifetimeTasks.length > 0
        ? lifetimeTasks.filter((t) => t.completed).length / lifetimeTasks.length
        : 0;

    const snapshots: ColumnSnapshot[] = activeKinds.map((kind) => {
      const meta =
        kind === "lifetime"
          ? store.resolveColumnMeta("lifetime", now, this.offsets, lifetimeTaskProgress)
          : (initialMetas.get(kind) ?? store.resolveColumnMeta(kind, now, this.offsets));
      return {
        meta,
        tasks: tasksByKind.get(kind) ?? [],
        notes: notesByKind.get(kind) ?? "",
      };
    });
    this.lastSnapshots = snapshots;

    const allTagsMap = new Map<string, string>();
    for (const snap of snapshots) {
      for (const task of snap.tasks) {
        for (const tag of task.tags) {
          const lower = tag.toLowerCase();
          if (!allTagsMap.has(lower)) allTagsMap.set(lower, tag);
        }
      }
    }
    for (const task of catchupTasks) {
      for (const tag of task.tags) {
        const lower = tag.toLowerCase();
        if (!allTagsMap.has(lower)) allTagsMap.set(lower, tag);
      }
    }
    const sortedTags = Array.from(allTagsMap.values()).sort((a, b) => a.localeCompare(b));

    if (this.activeTag && !allTagsMap.has(this.activeTag.toLowerCase())) {
      this.activeTag = null;
    }

    this.pendingFlushes.clear();
    this.clearRenderComponent();
    const renderComp = new Component();
    this.renderComponent = renderComp;
    this.addChild(renderComp);

    const fragment = createFragment();
    const shell = createDiv({ cls: "tb-shell" });

    this.liveRegionEl = shell.createDiv({
      cls: "tb-sr-only",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });

    this.buildTopBar(shell, sortedTags);

    const grid = shell.createDiv({
      cls: "tb-columns",
      attr: { role: "region" },
    });
    for (const snap of snapshots) {
      this.buildColumn(
        grid,
        snap,
        snap.meta.kind === "day" && showCatchup ? catchupTasks : [],
        yesterdayTarget,
        renderComp
      );
    }

    fragment.appendChild(shell);
    this.contentEl.empty();
    this.contentEl.appendChild(fragment);

    const newGrid = this.contentEl.querySelector<HTMLElement>(".tb-columns");
    if (newGrid) newGrid.scrollLeft = prevGridScrollLeft;
    this.contentEl.querySelectorAll<HTMLElement>(".tb-col-scroll").forEach((el) => {
      const kind = el.dataset.horizon;
      if (kind && prevColScrolls.has(kind)) {
        el.scrollTop = prevColScrolls.get(kind) ?? 0;
      }
    });

    this.restoreFocus(focusToRestore);

    if (this.pendingAnnouncement && this.liveRegionEl) {
      const msg = this.pendingAnnouncement;
      this.pendingAnnouncement = null;
      this.liveRegionEl.textContent = msg;
    }
  }

  private buildTopBar(parent: HTMLElement, allTags: string[]): void {
    const { settings } = this.plugin;
    const bar = parent.createDiv({
      cls: "tb-topbar",
      attr: { role: "toolbar" },
    });

    const left = bar.createDiv({ cls: "tb-topbar-group tb-topbar-left" });
    left.createSpan({ cls: "tb-brand", text: "Timeburn" });

    if (allTags.length > 0 || this.activeTag !== null) {
      const tagBtn = left.createEl("button", {
        cls: `tb-pill-btn tb-tag-filter ${this.activeTag ? "is-active" : ""}`,
        text: this.activeTag ?? "#all-tags",
        attr: {
          type: "button",
          "aria-label": "Filter goals by tag",
          "aria-haspopup": "menu",
          "data-control-id": "tag-filter",
        },
      });
      tagBtn.addEventListener("click", (evt) => {
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle("#all-tags")
            .setChecked(this.activeTag === null)
            .onClick(() => {
              this.activeTag = null;
              this.pendingFocus = { type: "control", controlId: "tag-filter" };
              this.announce("Showing all tags");
              void this.refresh();
            })
        );
        if (allTags.length > 0) {
          menu.addSeparator();
          for (const tag of allTags) {
            menu.addItem((item) =>
              item
                .setTitle(tag)
                .setChecked(this.activeTag?.toLowerCase() === tag.toLowerCase())
                .onClick(() => {
                  this.activeTag = tag;
                  this.pendingFocus = { type: "control", controlId: "tag-filter" };
                  this.announce(`Filtered by ${tag}`);
                  void this.refresh();
                })
            );
          }
        }
        menu.showAtMouseEvent(evt);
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
    const hasOffset =
      this.offsets.day !== 0 ||
      this.offsets.week !== 0 ||
      this.offsets.month !== 0 ||
      this.offsets.year !== 0;

    if (hasOffset) {
      const todayBtn = right.createEl("button", {
        cls: "tb-pill-btn tb-today-reset is-accent",
        text: "Today",
        attr: {
          type: "button",
          title: "Jump all columns back to today (T)",
          "data-control-id": "reset-today",
        },
      });
      todayBtn.addEventListener("click", () => this.resetToToday());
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
    settingsBtn.addEventListener("click", () => this.plugin.openSettings());
  }

  private filterTasks(tasks: TimeburnTask[]): TimeburnTask[] {
    const { hideCompleted } = this.plugin.settings;
    const tagLower = this.activeTag?.toLowerCase() ?? null;

    return tasks.filter((task) => {
      if (hideCompleted && task.completed) return false;
      if (tagLower && !task.tags.some((t) => t.toLowerCase() === tagLower)) {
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
    renderComp: Component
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

    if (meta.kind === "day" && filteredCatchup.length > 0 && yesterdayTarget) {
      this.buildCatchupSection(
        scrollArea,
        filteredCatchup,
        yesterdayTarget,
        targetLoc,
        renderComp
      );
    }

    if (meta.kind === "lifetime" && filteredTasks.length === 0 && !this.activeTag) {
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
      cls: "tb-sr-only",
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

    let lastSaved = notes.replace(/\r\n/g, "\n").trim();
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
      const nextValue = textarea.value.replace(/\r\n/g, "\n").trim();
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
          nextValue
        );
      } catch (err) {
        lastSaved = previousSaved;
        console.error("Timeburn failed to save notes:", err);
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
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
      }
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
      if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        textarea.blur();
        this.contentEl.focus({ preventScroll: true });
      } else if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
        evt.preventDefault();
        evt.stopPropagation();
        textarea.blur();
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

  private wireRenderedLinks(container: HTMLElement, sourcePath: string): void {
    container.querySelectorAll<HTMLAnchorElement>("a.internal-link").forEach((anchor) => {
      const href = anchor.getAttribute("data-href") ?? anchor.getAttribute("href");
      if (!href) return;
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
    });

    container.querySelectorAll<HTMLAnchorElement>("a.external-link").forEach((anchor) => {
      anchor.addEventListener("click", (e) => e.stopPropagation());
    });

    container.querySelectorAll<HTMLAnchorElement>("a.tag").forEach((tagLink) => {
      tagLink.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const label = tagLink.textContent?.trim();
        if (label) {
          this.activeTag = this.activeTag === label ? null : label;
          void this.refresh();
        }
      });
    });
  }

  private buildProgressStripe(
    col: HTMLElement,
    meta: HorizonColumnMeta,
    allTasks: TimeburnTask[]
  ): void {
    const percent = Math.round(meta.progress * 100);
    const row = col.createDiv({ cls: "tb-progress-row" });
    const track = row.createDiv({
      cls: "tb-progress-track",
      attr: {
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": String(percent),
      },
    });
    const fill = track.createDiv({ cls: "tb-progress-fill" });
    fill.setCssProps({
      transform: `scaleX(${Math.max(0, Math.min(1, meta.progress))})`,
    });

    const remaining = allTasks.filter((t) => !t.completed).length;
    const completed = allTasks.length - remaining;

    if (allTasks.length > 0) {
      const indicator = row.createDiv({
        cls: "tb-progress-indicator",
        attr: {
          title: `${completed} completed, ${remaining} remaining`,
        },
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

  private buildColumnHeader(
    col: HTMLElement,
    meta: HorizonColumnMeta,
    headingId: string
  ): void {
    const header = col.createDiv({
      cls: `tb-col-header ${meta.kind === "day" ? "tb-col-header--day" : ""}`,
    });

    const titleGroup = header.createDiv({ cls: "tb-col-title-group" });
    titleGroup.createEl("h2", {
      cls: "tb-col-title",
      text: meta.title,
      attr: { id: headingId },
    });

    if (meta.subtitle || meta.noteTitle) {
      const metaBlock = titleGroup.createDiv({ cls: "tb-col-meta" });
      if (meta.subtitle) {
        metaBlock.createSpan({ cls: "tb-col-subtitle", text: meta.subtitle });
      }
      if (meta.noteTitle) {
        metaBlock.createSpan({ cls: "tb-col-note-sep", text: "·" });
        metaBlock.createSpan({ cls: "tb-col-note-title", text: meta.noteTitle });
      }
    }

    if (meta.kind !== "lifetime" && meta.offset !== 0) {
      const navKind: NavigableHorizon = meta.kind;
      const currentLabel = navKind === "day" ? "Today" : "Current";
      const resetBtn = header.createEl("button", {
        cls: "tb-col-reset-btn",
        text: currentLabel,
        attr: {
          type: "button",
          title: `Return ${meta.kind} column to ${currentLabel.toLowerCase()}`,
          "data-control-id": `reset-${meta.kind}`,
        },
      });
      resetBtn.addEventListener("click", () => {
        this.offsets[navKind] = 0;
        this.announce(`Returned ${meta.kind} to ${currentLabel.toLowerCase()}`);
        void this.refresh();
      });
    }

    header.addEventListener("contextmenu", (evt) => {
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("Open note")
          .setIcon("file-text")
          .onClick(() => void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate))
      );
      if (this.plugin.settings.showInlineNotes) {
        menu.addItem((item) =>
          item
            .setTitle(`Edit ${meta.notesLabel.toLowerCase()}`)
            .setIcon("pen-line")
            .onClick(() => this.focusNotesEditor(meta.kind))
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
              })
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
    renderComp: Component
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
    toggleBtn.createSpan({
      text: `Catch up with yesterday (${tasks.length})`,
    });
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
      void (async () => {
        const ordered = [...tasks].sort((a, b) => b.lineIndex - a.lineIndex);
        for (const task of ordered) {
          await this.plugin.store.moveTask(
            {
              filePath: yesterdayTarget.filePath,
              lineIndex: task.lineIndex,
              section: yesterdayTarget.section,
            },
            todayTarget
          );
        }
        this.announce(`Moved ${tasks.length} goals to today`);
      })();
    });

    if (!this.catchupCollapsed) {
      const list = section.createDiv({
        cls: "tb-task-list tb-catchup-list",
        attr: { role: "list", "aria-labelledby": catchupHeadingId },
      });
      for (const task of tasks) {
        this.buildTaskRow(
          list,
          task,
          "catchup",
          yesterdayTarget.section,
          todayTarget,
          renderComp
        );
      }
    }
  }

  private buildTaskRow(
    listEl: HTMLElement,
    task: TimeburnTask,
    sourceKind: HorizonKind | "catchup",
    sourceSection: SectionTarget | undefined,
    columnTarget: TaskLocation,
    renderComp: Component
  ): void {
    const row = listEl.createDiv({
      cls: `tb-task ${task.completed ? "is-completed" : ""}`,
      attr: {
        role: "listitem",
        tabindex: "0",
        draggable: "true",
        "data-file": task.filePath,
        "data-line": String(task.lineIndex),
        "data-horizon": sourceKind,
        "aria-label": `${task.text}${task.completed ? ", completed" : ""}. Press Space to toggle, Enter to edit.`,
      },
    });

    const checkBtn = row.createEl("button", {
      cls: `tb-checkbox ${task.completed ? "is-checked" : ""}`,
      attr: {
        type: "button",
        role: "checkbox",
        tabindex: "-1",
        "aria-checked": String(task.completed),
        "aria-label": task.completed
          ? `Mark "${task.text}" incomplete`
          : `Mark "${task.text}" complete`,
      },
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
      this.pendingFocus = {
        type: "task",
        filePath: task.filePath,
        lineIndex: task.lineIndex,
      };
      this.announce(
        task.completed ? `Marked incomplete: ${task.text}` : `Completed: ${task.text}`
      );
      void this.plugin.store.toggleTask(task.filePath, task.lineIndex);
    });

    const bodyWrap = row.createDiv({ cls: "tb-task-body" });
    const { body, trailingTags } = splitTrailingTags(task.text);

    const textEl = bodyWrap.createDiv({ cls: "tb-task-text" });
    void MarkdownRenderer.render(this.app, body, textEl, task.filePath, renderComp).then(
      () => {
        this.wireRenderedLinks(textEl, task.filePath);
      }
    );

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
            "aria-label": `Filter by ${tag}`,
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
      const target = evt.target as HTMLElement | null;
      if (target?.closest("a, button")) return;
      this.startInlineEdit(bodyWrap, task);
    });

    row.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt)) return;
      if (isEditableElement(evt.target)) return;

      if (evt.key === " " && !evt.metaKey && !evt.ctrlKey && !evt.altKey) {
        if (evt.repeat) return;
        evt.preventDefault();
        evt.stopPropagation();
        this.pendingFocus = {
          type: "task",
          filePath: task.filePath,
          lineIndex: task.lineIndex,
        };
        this.announce(
          task.completed ? `Marked incomplete: ${task.text}` : `Completed: ${task.text}`
        );
        void this.plugin.store.toggleTask(task.filePath, task.lineIndex);
        return;
      }

      if (
        (evt.key === "Enter" || evt.key.toLowerCase() === "e") &&
        !evt.metaKey &&
        !evt.ctrlKey &&
        !evt.altKey
      ) {
        if (evt.repeat) return;
        evt.preventDefault();
        evt.stopPropagation();
        this.startInlineEdit(bodyWrap, task);
        return;
      }

      if (
        ((evt.key.toLowerCase() === "m" && !evt.shiftKey && !evt.altKey) ||
          (evt.key === "F10" && evt.shiftKey)) &&
        !evt.metaKey &&
        !evt.ctrlKey
      ) {
        if (evt.repeat) return;
        evt.preventDefault();
        evt.stopPropagation();
        this.openTaskMenuAtElement(row, task, sourceSection, bodyWrap);
        return;
      }

      if (evt.altKey && (evt.key === "ArrowUp" || evt.key === "ArrowDown")) {
        if (sourceKind === "catchup") return;
        evt.preventDefault();
        evt.stopPropagation();
        void this.keyboardReorderTask(row, task, evt.key === "ArrowUp" ? -1 : 1);
        return;
      }

      if (evt.altKey && (evt.key === "ArrowLeft" || evt.key === "ArrowRight")) {
        evt.preventDefault();
        evt.stopPropagation();
        void this.keyboardMoveAcrossColumns(
          sourceKind,
          sourceSection,
          task,
          evt.key === "ArrowLeft" ? -1 : 1
        );
        return;
      }

      if (
        !evt.altKey &&
        !evt.metaKey &&
        !evt.ctrlKey &&
        (evt.key === "ArrowDown" ||
          evt.key === "ArrowUp" ||
          evt.key.toLowerCase() === "j" ||
          evt.key.toLowerCase() === "k")
      ) {
        evt.preventDefault();
        evt.stopPropagation();
        const dir = evt.key === "ArrowDown" || evt.key.toLowerCase() === "j" ? 1 : -1;
        this.moveFocusVertically(row, dir);
        return;
      }

      if (
        !evt.altKey &&
        !evt.metaKey &&
        !evt.ctrlKey &&
        (evt.key === "ArrowLeft" || evt.key === "ArrowRight")
      ) {
        evt.preventDefault();
        evt.stopPropagation();
        this.moveFocusHorizontally(row, evt.key === "ArrowLeft" ? -1 : 1);
      }
    });

    const actions = row.createDiv({ cls: "tb-task-actions" });
    if (sourceKind === "catchup") {
      const moveBtn = actions.createEl("button", {
        cls: "tb-icon-btn tb-task-action-btn",
        attr: {
          type: "button",
          title: "Move to today",
          "aria-label": `Move "${task.text}" to today`,
        },
      });
      setIcon(moveBtn, "arrow-down");
      moveBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        this.announce(`Moved "${task.text}" to today`);
        void this.plugin.store.moveTask(
          { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
          columnTarget
        );
      });
    }

    const menuBtn = actions.createEl("button", {
      cls: "tb-icon-btn tb-task-action-btn",
      attr: {
        type: "button",
        title: "Task options (M)",
        "aria-label": `Options for "${task.text}"`,
        "aria-haspopup": "menu",
      },
    });
    setIcon(menuBtn, "more-horizontal");
    menuBtn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.openTaskMenu(evt, task, sourceSection, bodyWrap);
    });

    row.addEventListener("contextmenu", (evt) => {
      evt.preventDefault();
      this.openTaskMenu(evt, task, sourceSection, bodyWrap);
    });

    row.addEventListener("dragstart", (evt) => {
      this.dragPayload = {
        filePath: task.filePath,
        lineIndex: task.lineIndex,
        section: sourceSection,
        kind: sourceKind,
      };
      row.addClass("is-dragging");
      evt.dataTransfer?.setData("text/plain", task.text);
      if (evt.dataTransfer) {
        evt.dataTransfer.effectAllowed = "move";
      }
    });

    row.addEventListener("dragend", () => {
      this.dragPayload = null;
      row.removeClass("is-dragging");
      this.clearDropHighlights();
    });

    if (sourceKind !== "catchup") {
      row.addEventListener("dragover", (evt) => {
        if (!this.dragPayload) return;
        evt.preventDefault();
        evt.stopPropagation();
        if (evt.dataTransfer) evt.dataTransfer.dropEffect = "move";
        row.addClass("is-drop-before");
      });

      row.addEventListener("dragleave", () => {
        row.removeClass("is-drop-before");
      });

      row.addEventListener("drop", (evt) => {
        if (!this.dragPayload) return;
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
          task.lineIndex
        );
      });
    }
  }

  private moveFocusVertically(currentRow: HTMLElement, delta: 1 | -1): void {
    const col = currentRow.closest<HTMLElement>(".tb-column");
    if (!col) return;
    const focusables = Array.from(
      col.querySelectorAll<HTMLElement>(".tb-task, .tb-quick-add-input, .tb-notes-canvas")
    );
    const idx = focusables.indexOf(currentRow);
    if (idx === -1) return;
    const next = focusables[idx + delta];
    next?.focus();
  }

  private moveFocusHorizontally(currentEl: HTMLElement, delta: 1 | -1): void {
    const cols = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".tb-column"));
    const currentCol = currentEl.closest<HTMLElement>(".tb-column");
    if (!currentCol) return;
    const colIdx = cols.indexOf(currentCol);
    const targetCol = cols[colIdx + delta];
    if (!targetCol) return;

    const firstTask = targetCol.querySelector<HTMLElement>(".tb-task");
    if (firstTask) {
      firstTask.focus();
    } else {
      targetCol.querySelector<HTMLInputElement>(".tb-quick-add-input")?.focus();
    }
  }

  private async keyboardReorderTask(
    row: HTMLElement,
    task: TimeburnTask,
    delta: 1 | -1
  ): Promise<void> {
    const list = row.closest<HTMLElement>(".tb-task-list");
    if (!list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>(".tb-task"));
    const idx = rows.indexOf(row);
    const swapWith = rows[idx + delta];
    if (!swapWith?.dataset.line) return;

    const neighborLine = Number.parseInt(swapWith.dataset.line, 10);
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
    delta: 1 | -1
  ): Promise<void> {
    const snapshots = this.lastSnapshots;
    if (snapshots.length < 2) return;

    const currentIdx =
      sourceKind === "catchup" ? 0 : snapshots.findIndex((s) => s.meta.kind === sourceKind);
    if (currentIdx === -1) return;

    const targetSnap = snapshots[currentIdx + delta];
    if (!targetSnap) return;

    this.pendingFocus = { type: "quick-add", kind: targetSnap.meta.kind };
    this.announce(`Moved "${task.text}" to ${targetSnap.meta.title}`);
    await this.plugin.store.moveTask(
      { filePath: task.filePath, lineIndex: task.lineIndex, section: sourceSection },
      this.columnTaskLocation(targetSnap.meta)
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
          this.announce(nextValue ? `Updated goal: ${nextValue}` : "Deleted goal");
        } catch (err) {
          console.error("Timeburn failed to update goal:", err);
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

  private createTaskMenu(
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement
  ): Menu {
    const now = new Date();
    const { store } = this.plugin;
    const menu = new Menu();

    menu.addItem((item) =>
      item
        .setTitle("Edit")
        .setIcon("pencil")
        .onClick(() => this.startInlineEdit(bodyWrap, task))
    );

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

    const moveTargets: Array<{ label: string; target: TaskLocation }> = [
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
      if (sameFile && sameSec) continue;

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
              entry.target
            );
          })
      );
    }

    menu.addSeparator();

    menu.addItem((item) =>
      item
        .setTitle("Open source note")
        .setIcon("file-text")
        .onClick(() => void store.openNote(task.filePath, false))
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
        })
    );

    return menu;
  }

  private openTaskMenu(
    evt: MouseEvent,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement
  ): void {
    this.createTaskMenu(task, sourceSection, bodyWrap).showAtMouseEvent(evt);
  }

  private openTaskMenuAtElement(
    el: HTMLElement,
    task: TimeburnTask,
    sourceSection: SectionTarget | undefined,
    bodyWrap: HTMLElement
  ): void {
    const rect = el.getBoundingClientRect();
    this.createTaskMenu(task, sourceSection, bodyWrap).showAtPosition({
      x: Math.round(rect.left + Math.min(rect.width - 24, 160)),
      y: Math.round(rect.bottom + 4),
    });
  }

  private buildQuickAdd(parent: HTMLElement, meta: HorizonColumnMeta): void {
    const inputId = `tb-add-${meta.kind}`;
    const form = parent.createEl("form", {
      cls: "tb-quick-add",
    });

    const label = form.createEl("label", {
      cls: "tb-quick-add-label",
      attr: { for: inputId },
    });
    label.createSpan({
      cls: "tb-sr-only",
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
      if (!value) return;

      isSubmitting = true;
      input.disabled = true;
      try {
        const withTag =
          this.activeTag && !value.toLowerCase().includes(this.activeTag.toLowerCase())
            ? `${value} ${this.activeTag}`
            : value;
        await this.plugin.store.addTask(this.columnTaskLocation(meta), withTag);
        input.value = "";
        this.pendingFocus = { type: "quick-add", kind: meta.kind };
        this.announce(`Added goal to ${meta.title}`);
      } catch (err) {
        console.error("Timeburn failed to add goal:", err);
        new Notice("Could not save goal. Check note path settings and try again.");
      } finally {
        isSubmitting = false;
        input.disabled = false;
        if (input.value) {
          input.focus();
        }
      }
    };

    form.addEventListener("submit", (evt) => {
      evt.preventDefault();
      if (composingEndedRecently) return;
      void submit();
    });

    input.addEventListener("keydown", (evt) => {
      if (isImeComposing(evt) || composingEndedRecently) return;

      if (evt.key === "Escape") {
        evt.preventDefault();
        evt.stopPropagation();
        input.value = "";
        input.blur();
        this.contentEl.focus({ preventScroll: true });
        return;
      }

      if (evt.key === "ArrowUp" && input.value.length === 0) {
        const col = form.closest<HTMLElement>(".tb-column");
        const tasks = col ? Array.from(col.querySelectorAll<HTMLElement>(".tb-task")) : [];
        const lastTask = tasks[tasks.length - 1];
        if (lastTask) {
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
        cls: "tb-footer-main",
        attr: {
          type: "button",
          title: `Open ${meta.filePath}`,
          "data-control-id": "footer-lifetime",
        },
      });
      const titleRow = openBtn.createSpan({ cls: "tb-footer-title-row" });
      titleRow.createSpan({
        cls: "tb-footer-title",
        text: meta.nextTitle ?? "Open note",
      });
      const iconEl = titleRow.createSpan({
        cls: "tb-footer-arrow",
        attr: { "aria-hidden": "true" },
      });
      setIcon(iconEl, "arrow-up-right");
      if (meta.nextSubtitle) {
        openBtn.createSpan({ cls: "tb-footer-subtitle", text: meta.nextSubtitle });
      }
      openBtn.addEventListener("click", () => {
        void this.plugin.store.openNote(meta.filePath, true, meta.anchorDate);
      });
      return;
    }

    const navKind: NavigableHorizon = meta.kind;

    const prevBtn = footer.createEl("button", {
      cls: `tb-icon-btn tb-footer-step ${meta.offset !== 0 ? "is-shifted" : ""}`,
      attr: {
        type: "button",
        "aria-label": `Previous ${meta.kind} ([)`,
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

    const nextBtn = footer.createEl("button", {
      cls: "tb-footer-main tb-footer-main--next",
      attr: {
        type: "button",
        title: `Go to ${meta.nextTitle} (])`,
        "data-control-id": `next-${meta.kind}`,
      },
    });
    const titleRow = nextBtn.createSpan({ cls: "tb-footer-title-row" });
    titleRow.createSpan({ cls: "tb-footer-title", text: meta.nextTitle ?? "Next" });
    const arrowEl = titleRow.createSpan({
      cls: "tb-footer-arrow",
      attr: { "aria-hidden": "true" },
    });
    setIcon(arrowEl, "arrow-right");
    if (meta.nextSubtitle) {
      nextBtn.createSpan({ cls: "tb-footer-subtitle", text: meta.nextSubtitle });
    }
    nextBtn.addEventListener("click", () => {
      this.offsets[navKind] += 1;
      this.pendingFocus = { type: "control", controlId: `next-${meta.kind}` };
      void this.refresh();
    });
  }

  private wireColumnDropTarget(col: HTMLElement, target: TaskLocation): void {
    col.addEventListener("dragover", (evt) => {
      if (!this.dragPayload) return;
      evt.preventDefault();
      if (evt.dataTransfer) evt.dataTransfer.dropEffect = "move";
      col.addClass("is-drop-target");
    });

    col.addEventListener("dragleave", (evt) => {
      const related = evt.relatedTarget as Node | null;
      if (related && col.contains(related)) return;
      col.removeClass("is-drop-target");
    });

    col.addEventListener("drop", (evt) => {
      if (!this.dragPayload) return;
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
        target
      );
    });
  }

  private clearDropHighlights(): void {
    this.contentEl.querySelectorAll(".is-drop-target").forEach((el) => {
      el.removeClass("is-drop-target");
    });
    this.contentEl.querySelectorAll(".is-drop-before").forEach((el) => {
      el.removeClass("is-drop-before");
    });
  }
}
