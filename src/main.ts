import { Plugin, type WorkspaceLeaf } from "obsidian";
import { TimeburnSettingTab } from "./settings";
import { TimeburnStore } from "./store";
import {
  ALL_HORIZONS,
  DEFAULT_SETTINGS,
  type HorizonKind,
  type TimeburnSettings,
} from "./types";
import { TimeburnView, VIEW_TYPE_TIMEBURN } from "./view";

const HORIZON_COMMAND_LABEL: Record<HorizonKind, string> = {
  day: "today",
  week: "week",
  month: "month",
  year: "year",
  lifetime: "lifetime",
};

export default class TimeburnPlugin extends Plugin {
  settings: TimeburnSettings = { ...DEFAULT_SETTINGS };
  store!: TimeburnStore;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.store = new TimeburnStore(this.app, () => this.settings);

    this.registerView(VIEW_TYPE_TIMEBURN, (leaf) => new TimeburnView(leaf, this));

    this.addRibbonIcon("calendar-range", "Open Timeburn", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-planner",
      name: "Open planner",
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "jump-to-today",
      name: "Jump to today",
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
        callback: async () => {
          const view = await this.activateView();
          view?.focusQuickAdd(kind);
        },
      });
    }

    this.addSettingTab(new TimeburnSettingTab(this.app, this));
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<TimeburnSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      visibleHorizons: {
        ...DEFAULT_SETTINGS.visibleHorizons,
        ...(saved?.visibleHorizons ?? {}),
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
    const settingApi = (
      this.app as unknown as {
        setting?: { open: () => void; openTabById: (id: string) => void };
      }
    ).setting;
    if (settingApi) {
      settingApi.open();
      settingApi.openTabById(this.manifest.id);
    }
  }

  async activateView(): Promise<TimeburnView | null> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_TIMEBURN)[0] ?? null;

    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE_TIMEBURN, active: true });
    }

    await workspace.revealLeaf(leaf);
    return leaf.view instanceof TimeburnView ? leaf.view : null;
  }
}
