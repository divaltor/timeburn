import { PluginSettingTab } from "obsidian";
import type { App, Setting, SettingDefinitionItem } from "obsidian";
import { normalizeFolderPath, resolveHorizonPath } from "./dates";
import type TimeburnPlugin from "./main";
import { ALL_HORIZONS, DEFAULT_SETTINGS } from "./types";
import type { HorizonKind } from "./types";

const HORIZON_PILLS: readonly { kind: HorizonKind; label: string }[] = [
  { kind: "day", label: "Day" },
  { kind: "week", label: "Week" },
  { kind: "month", label: "Month" },
  { kind: "year", label: "Year" },
  { kind: "lifetime", label: "Life" },
];

type SettingControlKey =
  | "weeklyNotesFolder"
  | "useWeeklyNoteForDays"
  | "weeklyGoalsHeading"
  | "weeklyNotesHeading"
  | "dayPathTemplate"
  | "weekPathTemplate"
  | "monthPathTemplate"
  | "yearPathTemplate"
  | "lifetimePath"
  | "taskSectionHeading"
  | "showInlineNotes"
  | "showYesterdayCatchup"
  | "birthYear"
  | "lifespanYears";

type SettingControlValue = string | number | boolean;

export class TimeburnSettingTab extends PluginSettingTab {
  private readonly plugin: TimeburnPlugin;

  constructor(app: App, plugin: TimeburnPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const now = new Date();
    const { settings } = this.plugin;
    const hasWeeklyFolder = () => normalizeFolderPath(settings.weeklyNotesFolder).length > 0;
    const resolvedWeekly = this.plugin.store.resolveWeeklyNote(now);
    const weeklySuffix = resolvedWeekly === null ? "" : ` Current week resolves to: ${resolvedWeekly.filePath}`;

    const pathDesc = (horizon: HorizonKind): string =>
      `Tokens: YYYY, MM, DD, WW. Resolves to: ${resolveHorizonPath(horizon, settings, now, 0)}`;

    return [
      {
        type: "group",
        heading: "Weekly notes",
        items: [
          {
            name: "Weekly notes folder",
            desc: `Optional folder matched by frontmatter (type: weekly, year, week) so custom filenames like "42 Focus.md" resolve automatically.${weeklySuffix}`,
            control: {
              type: "folder",
              key: "weeklyNotesFolder",
              placeholder: "Weekly",
              defaultValue: DEFAULT_SETTINGS.weeklyNotesFolder,
            },
          },
          {
            name: "Use weekly note for day column",
            desc: "Read and write today's goals and day notes inside the matching ## Day N - YYYY-MM-DD heading of your weekly note.",
            visible: hasWeeklyFolder,
            control: {
              type: "toggle",
              key: "useWeeklyNoteForDays",
              defaultValue: DEFAULT_SETTINGS.useWeeklyNoteForDays,
            },
          },
          {
            name: "Weekly goals heading",
            desc: "Heading inside weekly notes where weekly goals are stored.",
            visible: hasWeeklyFolder,
            control: {
              type: "text",
              key: "weeklyGoalsHeading",
              placeholder: DEFAULT_SETTINGS.weeklyGoalsHeading,
              defaultValue: DEFAULT_SETTINGS.weeklyGoalsHeading,
            },
          },
          {
            name: "Weekly notes heading",
            desc: "Heading inside weekly notes shown in the inline notes area.",
            visible: hasWeeklyFolder,
            control: {
              type: "text",
              key: "weeklyNotesHeading",
              placeholder: DEFAULT_SETTINGS.weeklyNotesHeading,
              defaultValue: DEFAULT_SETTINGS.weeklyNotesHeading,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Note paths",
        items: [
          {
            name: "Day note path",
            desc: pathDesc("day"),
            visible: () => !(hasWeeklyFolder() && settings.useWeeklyNoteForDays),
            control: {
              type: "text",
              key: "dayPathTemplate",
              placeholder: DEFAULT_SETTINGS.dayPathTemplate,
              defaultValue: DEFAULT_SETTINGS.dayPathTemplate,
            },
          },
          {
            name: "Week note path",
            desc: pathDesc("week"),
            visible: () => !hasWeeklyFolder(),
            control: {
              type: "text",
              key: "weekPathTemplate",
              placeholder: DEFAULT_SETTINGS.weekPathTemplate,
              defaultValue: DEFAULT_SETTINGS.weekPathTemplate,
            },
          },
          {
            name: "Month note path",
            desc: pathDesc("month"),
            control: {
              type: "text",
              key: "monthPathTemplate",
              placeholder: DEFAULT_SETTINGS.monthPathTemplate,
              defaultValue: DEFAULT_SETTINGS.monthPathTemplate,
            },
          },
          {
            name: "Year note path",
            desc: pathDesc("year"),
            control: {
              type: "text",
              key: "yearPathTemplate",
              placeholder: DEFAULT_SETTINGS.yearPathTemplate,
              defaultValue: DEFAULT_SETTINGS.yearPathTemplate,
            },
          },
          {
            name: "Lifetime note path",
            desc: pathDesc("lifetime"),
            control: {
              type: "text",
              key: "lifetimePath",
              placeholder: DEFAULT_SETTINGS.lifetimePath,
              defaultValue: DEFAULT_SETTINGS.lifetimePath,
            },
          },
          {
            name: "Task section heading",
            desc: 'Optional heading to scope tasks inside non-weekly notes (for example, "## Goals"). Leave empty to read and write tasks across the whole file.',
            control: {
              type: "text",
              key: "taskSectionHeading",
              placeholder: "## Goals",
              defaultValue: DEFAULT_SETTINGS.taskSectionHeading,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Planning",
        items: [
          {
            id: "visibleHorizons",
            name: "Visible columns",
            desc: "Choose which horizons appear in the planner.",
            aliases: ["Day", "Week", "Month", "Year", "Lifetime", "horizons", "panes"],
            render: (setting) => {
              this.renderVisibleColumnsRow(setting);
            },
          },
          {
            name: "Show inline notes editor",
            desc: "Show a borderless inline Markdown notes area below the separator in each column.",
            control: {
              type: "toggle",
              key: "showInlineNotes",
              defaultValue: DEFAULT_SETTINGS.showInlineNotes,
            },
          },
          {
            name: "Show catch-up from yesterday",
            desc: "Display unfinished tasks from yesterday at the top of the day column.",
            control: {
              type: "toggle",
              key: "showYesterdayCatchup",
              defaultValue: DEFAULT_SETTINGS.showYesterdayCatchup,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Life horizon",
        items: [
          {
            name: "Birth year",
            desc: "Optional. Displays your age in the year column and life progress in lifetime.",
            control: {
              type: "text",
              key: "birthYear",
              placeholder: "1994",
              defaultValue: "",
              validate: (value) => {
                const trimmed = value.trim();

                if (trimmed.length === 0) return "";

                const parsed = Math.trunc(Number(trimmed));

                if (!Number.isFinite(parsed) || parsed < 1900 || parsed > 2100) {
                  return "Enter a valid year between 1900 and 2100, or leave empty.";
                }

                return "";
              },
            },
          },
          {
            name: "Expected lifespan (years)",
            desc: "Used for the lifetime progress bar when a birth year is set.",
            control: {
              type: "number",
              key: "lifespanYears",
              placeholder: "85",
              min: 1,
              max: 150,
              step: 1,
              defaultValue: DEFAULT_SETTINGS.lifespanYears,
            },
          },
        ],
      },
    ];
  }

  override getControlValue(key: SettingControlKey): SettingControlValue {
    const { settings } = this.plugin;

    if (key === "birthYear") {
      return settings.birthYear === null ? "" : String(settings.birthYear);
    }

    return settings[key];
  }

  override async setControlValue(key: SettingControlKey, value: SettingControlValue): Promise<void> {
    const shouldRefreshDom = this.applySettingValue(key, value);
    await this.plugin.saveSettings();

    if (shouldRefreshDom) {
      this.refreshDomState();
    }
  }

  private isLastVisibleHorizon(kind: HorizonKind): boolean {
    const { visibleHorizons } = this.plugin.settings;

    if (!visibleHorizons[kind]) return false;

    return ALL_HORIZONS.filter((horizon) => visibleHorizons[horizon]).length <= 1;
  }

  private renderVisibleColumnsRow(setting: Setting): void {
    setting.settingEl.addClass("tb-columns-setting");
    const labelId = "tb-visible-columns-label";
    setting.nameEl.setAttr("id", labelId);

    const groupEl = setting.controlEl.createDiv({
      cls: "tb-settings-horizon-pills",
      attr: { role: "group", "aria-labelledby": labelId },
    });

    const buttons = new Map<HorizonKind, HTMLButtonElement>();

    const syncButtons = (): void => {
      const { visibleHorizons } = this.plugin.settings;

      for (const { kind } of HORIZON_PILLS) {
        const btn = buttons.get(kind);

        if (btn !== undefined) {
          const isVisible = visibleHorizons[kind];
          btn.toggleClass("is-visible", isVisible);
          btn.setAttr("aria-pressed", String(isVisible));
          btn.disabled = this.isLastVisibleHorizon(kind);
        }
      }
    };

    for (const { kind, label } of HORIZON_PILLS) {
      const btn = groupEl.createEl("button", {
        cls: "tb-settings-horizon-pill",
        text: label,
        attr: { type: "button" },
      });

      btn.addEventListener("click", () => {
        const { visibleHorizons } = this.plugin.settings;
        const nextVisible = !visibleHorizons[kind];

        if (!nextVisible && this.isLastVisibleHorizon(kind)) return;

        visibleHorizons[kind] = nextVisible;
        syncButtons();
        void this.plugin.saveSettings();
      });

      buttons.set(kind, btn);
    }

    syncButtons();
  }

  private applySettingValue(key: SettingControlKey, value: SettingControlValue): boolean {
    const { settings } = this.plugin;

    switch (key) {
      case "weeklyNotesFolder": {
        const prevHas = normalizeFolderPath(settings.weeklyNotesFolder).length > 0;
        settings.weeklyNotesFolder = String(value).trim();

        return prevHas !== normalizeFolderPath(settings.weeklyNotesFolder).length > 0;
      }

      case "useWeeklyNoteForDays": {
        settings.useWeeklyNoteForDays = Boolean(value);

        return true;
      }

      case "weeklyGoalsHeading":
      case "weeklyNotesHeading":
      case "dayPathTemplate":
      case "weekPathTemplate":
      case "monthPathTemplate":
      case "yearPathTemplate":
      case "lifetimePath": {
        settings[key] = String(value).trim() || DEFAULT_SETTINGS[key];

        return false;
      }

      case "taskSectionHeading": {
        settings.taskSectionHeading = String(value).trim();

        return false;
      }

      case "showInlineNotes":
      case "showYesterdayCatchup": {
        settings[key] = Boolean(value);

        return false;
      }

      case "birthYear": {
        this.applyBirthYear(String(value));

        return false;
      }

      case "lifespanYears": {
        const parsed = Math.trunc(Number(value));

        if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 150) {
          settings.lifespanYears = parsed;
        }

        return false;
      }

      default: {
        return false;
      }
    }
  }

  private applyBirthYear(raw: string): void {
    const trimmed = raw.trim();

    if (trimmed.length === 0) {
      this.plugin.settings.birthYear = null;

      return;
    }

    const parsed = Math.trunc(Number(trimmed));

    if (Number.isFinite(parsed) && parsed >= 1900 && parsed <= 2100) {
      this.plugin.settings.birthYear = parsed;
    }
  }
}
