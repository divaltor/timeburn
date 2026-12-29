import { Plugin } from "obsidian";
import type { App, WorkspaceLeaf } from "obsidian";
import { TimeburnSettingTab } from "./settings";
import { TimeburnStore } from "./store";
import { ALL_HORIZONS, DEFAULT_SETTINGS } from "./types";
import type { HorizonKind, TimeburnSettings } from "./types";
import { TimeburnView, VIEW_TYPE_TIMEBURN } from "./view";

const HORIZON_COMMAND_LABEL: Record<HorizonKind, string> = {
  day: "today",
  week: "week",
  month: "month",
  year: "year",
  lifetime: "lifetime",
};

interface SettingManager {
  open: () => void;
  openTabById: (id: string) => void;
}

interface AppWithSetting extends App {
  setting?: {
    open?: () => void;
    openTabById?: (id: string) => void;
  };
}

function getSettingManager(app: App): SettingManager | null {
  const { setting }: AppWithSetting = app;

  if (setting === undefined) return null;

  const { open, openTabById } = setting;

  if (typeof open !== "function" || typeof openTabById !== "function") {
    return null;
  }

  return {
    open: () => {
      open.call(setting);
    },
    openTabById: (id: string) => {
      openTabById.call(setting, id);
    },
  };
}

export default class TimeburnPlugin extends Plugin {
  settings: TimeburnSettings = { ...DEFAULT_SETTINGS };
  store!: TimeburnStore;

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.store = new TimeburnStore(this.app, () => this.settings);

    this.registerView(VIEW_TYPE_TIMEBURN, (leaf) => new TimeburnView(leaf, this));

    this.addRibbonIcon("calendar-range", "Open Timeburn", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-planner",
      name: "Open planner",
      icon: "calendar-range",
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "jump-to-today",
      name: "Jump to today",
      icon: "rotate-ccw",
      callback: async () => {
        const view = await this.activateView();
        view?.resetToToday();
      },
    });

    for (const kind of ALL_HORIZONS) {
      const label = HORIZON_COMMAND_LABEL[kind];
      this.addCommand({
        id: `add-goal-${kind}`,
        name: `Add goal to ${label}`,
        icon: "plus",
        callback: async () => {
          const view = await this.activateView();
          view?.focusQuickAdd(kind);
        },
      });
    }

    this.addSettingTab(new TimeburnSettingTab(this.app, this));
  }

  async loadSettings(): Promise<void> {
    const raw: unknown = await this.loadData();

    const saved = typeof raw === "object" && raw !== null ? (raw as Partial<TimeburnSettings>) : null;

    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      visibleHorizons: {
        ...DEFAULT_SETTINGS.visibleHorizons,
        ...saved?.visibleHorizons,
      },
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshOpenViews();
  }

  refreshOpenViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TIMEBURN)) {
      if (leaf.view instanceof TimeburnView) {
        void leaf.view.refresh();
      }
    }
  }

  openSettings(): void {
    const manager = getSettingManager(this.app);

    if (manager !== null) {
      manager.open();
      manager.openTabById(this.manifest.id);
    }
  }

  async activateView(): Promise<TimeburnView | null> {
    const { workspace } = this.app;
    const existingLeaf = workspace.getLeavesOfType(VIEW_TYPE_TIMEBURN).at(0) ?? null;
    let leaf: WorkspaceLeaf;

    if (existingLeaf === null) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE_TIMEBURN, active: true });
    } else {
      leaf = existingLeaf;
    }

    await workspace.revealLeaf(leaf);

    return leaf.view instanceof TimeburnView ? leaf.view : null;
  }
}
