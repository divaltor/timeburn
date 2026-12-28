import { type App, PluginSettingTab, Setting } from "obsidian";
import { normalizeFolderPath, resolveHorizonPath } from "./dates";
import type TimeburnPlugin from "./main";
import { DEFAULT_SETTINGS } from "./types";

export class TimeburnSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: TimeburnPlugin
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const now = new Date();
    const { settings } = this.plugin;
    const hasWeeklyFolder = Boolean(normalizeFolderPath(settings.weeklyNotesFolder));

    new Setting(containerEl).setName("Weekly notes").setHeading();

    const weeklyFolderSetting = new Setting(containerEl).setName("Weekly notes folder");
    const updateWeeklyFolderDesc = () => {
      const resolved = this.plugin.store.resolveWeeklyNote(now);
      const suffix = resolved ? ` Current week resolves to: ${resolved.filePath}` : "";
      weeklyFolderSetting.setDesc(
        `Optional folder matched by frontmatter (type: weekly, year, week) so custom filenames like "53 Decisions.md" resolve automatically.${suffix}`
      );
    };
    updateWeeklyFolderDesc();

    weeklyFolderSetting.addText((text) =>
      text
        .setPlaceholder("01 Personal/weekly notes")
        .setValue(settings.weeklyNotesFolder)
        .onChange(async (value) => {
          const prevHas = Boolean(normalizeFolderPath(settings.weeklyNotesFolder));
          settings.weeklyNotesFolder = value.trim();
          const nextHas = Boolean(normalizeFolderPath(settings.weeklyNotesFolder));
          await this.plugin.saveSettings();
          if (prevHas !== nextHas) {
            this.display();
          } else {
            updateWeeklyFolderDesc();
          }
        })
    );

    if (hasWeeklyFolder) {
      new Setting(containerEl)
        .setName("Use weekly note for day column")
        .setDesc(
          "Read and write today's goals and day notes inside the matching ## Day N - YYYY-MM-DD heading of your weekly note."
        )
        .addToggle((toggle) =>
          toggle.setValue(settings.useWeeklyNoteForDays).onChange(async (value) => {
            settings.useWeeklyNoteForDays = value;
            await this.plugin.saveSettings();
            this.display();
          })
        );

      new Setting(containerEl)
        .setName("Weekly goals heading")
        .setDesc("Heading inside weekly notes where weekly goals are stored.")
        .addText((text) =>
          text
            .setPlaceholder("# Weekly goals")
            .setValue(settings.weeklyGoalsHeading)
            .onChange(async (value) => {
              settings.weeklyGoalsHeading =
                value.trim() || DEFAULT_SETTINGS.weeklyGoalsHeading;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Weekly notes heading")
        .setDesc("Heading inside weekly notes shown in the inline notes area.")
        .addText((text) =>
          text
            .setPlaceholder("# Weekly notes")
            .setValue(settings.weeklyNotesHeading)
            .onChange(async (value) => {
              settings.weeklyNotesHeading =
                value.trim() || DEFAULT_SETTINGS.weeklyNotesHeading;
              await this.plugin.saveSettings();
            })
        );
    }

    new Setting(containerEl).setName("Note paths").setHeading();

    const addPathSetting = (
      name: string,
      templateKey:
        | "dayPathTemplate"
        | "weekPathTemplate"
        | "monthPathTemplate"
        | "yearPathTemplate"
        | "lifetimePath",
      horizon: "day" | "week" | "month" | "year" | "lifetime",
      placeholder: string
    ) => {
      const setting = new Setting(containerEl).setName(name);
      const updateDesc = () => {
        const preview = resolveHorizonPath(horizon, settings, now, 0);
        setting.setDesc(`Tokens: YYYY, MM, DD, WW. Resolves to: ${preview}`);
      };
      updateDesc();

      setting.addText((text) =>
        text
          .setPlaceholder(placeholder)
          .setValue(settings[templateKey])
          .onChange(async (value) => {
            settings[templateKey] = value.trim() || DEFAULT_SETTINGS[templateKey];
            updateDesc();
            await this.plugin.saveSettings();
          })
      );
    };

    if (!(hasWeeklyFolder && settings.useWeeklyNoteForDays)) {
      addPathSetting(
        "Day note path",
        "dayPathTemplate",
        "day",
        DEFAULT_SETTINGS.dayPathTemplate
      );
    }
    if (!hasWeeklyFolder) {
      addPathSetting(
        "Week note path",
        "weekPathTemplate",
        "week",
        DEFAULT_SETTINGS.weekPathTemplate
      );
    }
    addPathSetting(
      "Month note path",
      "monthPathTemplate",
      "month",
      DEFAULT_SETTINGS.monthPathTemplate
    );
    addPathSetting(
      "Year note path",
      "yearPathTemplate",
      "year",
      DEFAULT_SETTINGS.yearPathTemplate
    );
    addPathSetting(
      "Lifetime note path",
      "lifetimePath",
      "lifetime",
      DEFAULT_SETTINGS.lifetimePath
    );

    new Setting(containerEl)
      .setName("Task section heading")
      .setDesc(
        'Optional heading to scope tasks inside non-weekly notes (for example, "## Goals"). Leave empty to read and write tasks across the whole file.'
      )
      .addText((text) =>
        text
          .setPlaceholder("## Goals")
          .setValue(settings.taskSectionHeading)
          .onChange(async (value) => {
            settings.taskSectionHeading = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Planning").setHeading();

    new Setting(containerEl)
      .setName("Show inline notes editor")
      .setDesc(
        "Show a borderless inline Markdown notes area below the separator in each column."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.showInlineNotes).onChange(async (value) => {
          settings.showInlineNotes = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Show catch-up from yesterday")
      .setDesc("Display unfinished tasks from yesterday at the top of the day column.")
      .addToggle((toggle) =>
        toggle.setValue(settings.showYesterdayCatchup).onChange(async (value) => {
          settings.showYesterdayCatchup = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName("Life horizon").setHeading();

    new Setting(containerEl)
      .setName("Birth year")
      .setDesc("Optional. Displays your age in the year column and life progress in lifetime.")
      .addText((text) =>
        text
          .setPlaceholder("1994")
          .setValue(settings.birthYear !== null ? String(settings.birthYear) : "")
          .onChange(async (value) => {
            const trimmed = value.trim();
            if (!trimmed) {
              settings.birthYear = null;
            } else {
              const parsed = Number.parseInt(trimmed, 10);
              if (Number.isFinite(parsed) && parsed >= 1900 && parsed <= 2100) {
                settings.birthYear = parsed;
              }
            }
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Expected lifespan (years)")
      .setDesc("Used for the lifetime progress bar when a birth year is set.")
      .addText((text) =>
        text
          .setPlaceholder("85")
          .setValue(String(settings.lifespanYears))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value.trim(), 10);
            if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 150) {
              settings.lifespanYears = parsed;
              await this.plugin.saveSettings();
            }
          })
      );
  }
}
