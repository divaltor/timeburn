import type {
  HorizonColumnMeta,
  HorizonKind,
  HorizonOffsets,
  NavigableHorizon,
  SectionTarget,
  TimeburnSettings,
  TimelineModel,
  TimelineSegment,
} from "./types";

const MS_PER_DAY = 86_400_000;

const WEEKDAY_NAMES_EN = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export function createDefaultOffsets(): HorizonOffsets {
  return { day: 0, week: 0, month: 0, year: 0 };
}

export function formatIsoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${date.getFullYear()}-${month}-${day}`;
}

export function addDays(base: Date, days: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, 12, 0, 0, 0);
}

export function addMonths(base: Date, months: number): Date {
  return new Date(base.getFullYear(), base.getMonth() + months, 1, 12, 0, 0, 0);
}

export function addYears(base: Date, years: number): Date {
  return new Date(base.getFullYear() + years, 0, 1, 12, 0, 0, 0);
}

export interface IsoWeekInfo {
  isoYear: number;
  week: number;
  weeksInYear: number;
  /** 1 = Monday, 7 = Sunday */
  dayOfWeek: number;
}

export function getIsoWeekInfo(date: Date): IsoWeekInfo {
  const utc = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayOfWeek = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayOfWeek);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / MS_PER_DAY + 1) / 7);
  const weeksInYear = getIsoWeeksInYear(isoYear);

  return { isoYear, week, weeksInYear, dayOfWeek };
}

export function getIsoWeeksInYear(isoYear: number): number {
  const dec28 = new Date(Date.UTC(isoYear, 11, 28));
  const dayOfWeek = dec28.getUTCDay() || 7;
  dec28.setUTCDate(dec28.getUTCDate() + 4 - dayOfWeek);
  const yearStart = new Date(Date.UTC(dec28.getUTCFullYear(), 0, 1));

  return Math.ceil(((dec28.getTime() - yearStart.getTime()) / MS_PER_DAY + 1) / 7);
}

export function getIsoWeekDates(date: Date): Date[] {
  const { dayOfWeek } = getIsoWeekInfo(date);
  const monday = addDays(date, 1 - dayOfWeek);

  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

export function buildWeeklyNoteTemplate(targetDate: Date, goalsHeading: string, notesHeading: string): string {
  const info = getIsoWeekInfo(targetDate);
  const days = getIsoWeekDates(targetDate);
  const trimmedGoals = goalsHeading.trim() || "# Weekly goals";
  const cleanGoals = trimmedGoals.startsWith("#") ? trimmedGoals : `# ${trimmedGoals}`;
  const trimmedNotes = notesHeading.trim() || "# Weekly notes";
  const cleanNotes = trimmedNotes.startsWith("#") ? trimmedNotes : `# ${trimmedNotes}`;

  const lines: string[] = ["---", "type: weekly", `week: ${info.week}`, `year: ${info.isoYear}`, "---"];

  for (let i = 0; i < days.length; i++) {
    lines.push(`## Day ${i + 1} - ${formatIsoDate(days[i])} - ${WEEKDAY_NAMES_EN[i]}`, "");
  }

  lines.push(cleanGoals, "", cleanNotes, "", "");

  return lines.join("\n");
}

export function extractWeeklyNoteTitle(filePath: string, week: number): string | undefined {
  const fileName = filePath.split("/").at(-1) ?? "";
  const base = fileName.replace(/\.md$/iu, "").trim();

  if (base.length === 0) return undefined;

  if (/^\d{4}-W\d{1,2}$/iu.test(base) || /^\d{1,2}$/u.test(base)) {
    return undefined;
  }

  const stripped = base.replace(new RegExp(`^0?${week}(?:\\s*[-·:]\\s*|\\s+)`, "iu"), "").trim();

  if (stripped.length === 0 || /^week\s+\d+$/iu.test(stripped)) {
    return undefined;
  }

  return stripped;
}

export function getDaysInMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}

export function getDayOfYear(date: Date): number {
  const start = new Date(date.getFullYear(), 0, 1);
  const current = new Date(date.getFullYear(), date.getMonth(), date.getDate());

  return Math.floor((current.getTime() - start.getTime()) / MS_PER_DAY) + 1;
}

export function getDaysInYear(year: number): number {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

  return isLeap ? 366 : 365;
}

export function normalizeFolderPath(rawFolder: string): string {
  const segments = rawFolder
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);

  return segments.join("/");
}

export function normalizeVaultPath(rawPath: string): string {
  const collapsed = normalizeFolderPath(rawPath);

  if (collapsed.length === 0) {
    return "Timeburn/Untitled.md";
  }

  return collapsed.endsWith(".md") ? collapsed : `${collapsed}.md`;
}

export function formatPathTemplate(
  template: string,
  tokens: { year: number; month: number; day: number; week: number },
): string {
  const values: Record<string, string> = {
    YYYY: String(tokens.year),
    MM: String(tokens.month).padStart(2, "0"),
    DD: String(tokens.day).padStart(2, "0"),
    WW: String(tokens.week).padStart(2, "0"),
  };

  let result = "";
  let i = 0;

  // Single-pass scan prevents an escaped literal like `[W]` from merging into `WW`.
  while (i < template.length) {
    const close = template[i] === "[" ? template.indexOf("]", i + 1) : -1;

    if (close !== -1) {
      const inside = template.slice(i + 1, close);
      result += values[inside] ?? inside;
      i = close + 1;
    } else if (template.startsWith("YYYY", i)) {
      result += values.YYYY;
      i += 4;
    } else {
      const two = template.slice(i, i + 2);

      if (two === "MM" || two === "DD" || two === "WW") {
        result += values[two];
        i += 2;
      } else {
        result += template[i];
        i += 1;
      }
    }
  }

  return normalizeVaultPath(result);
}

export function getTargetDate(kind: NavigableHorizon, now: Date, offset: number): Date {
  switch (kind) {
    case "day": {
      return addDays(now, offset);
    }

    case "week": {
      return addDays(now, offset * 7);
    }

    case "month": {
      return addMonths(now, offset);
    }

    case "year": {
      return addYears(now, offset);
    }

    default: {
      return now;
    }
  }
}

export function resolveHorizonPath(kind: HorizonKind, settings: TimeburnSettings, now: Date, offset: number): string {
  if (kind === "lifetime") {
    return normalizeVaultPath(settings.lifetimePath);
  }

  const target = getTargetDate(kind, now, offset);
  const weekInfo = getIsoWeekInfo(target);
  const yearForTemplate = kind === "week" ? weekInfo.isoYear : target.getFullYear();

  const templateMap: Record<NavigableHorizon, string> = {
    day: settings.dayPathTemplate,
    week: settings.weekPathTemplate,
    month: settings.monthPathTemplate,
    year: settings.yearPathTemplate,
  };

  return formatPathTemplate(templateMap[kind], {
    year: yearForTemplate,
    month: target.getMonth() + 1,
    day: target.getDate(),
    week: weekInfo.week,
  });
}

function formatDaySubtitle(date: Date, includeYear: boolean, locale?: string): string {
  if (includeYear) {
    return new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(date);
  }

  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(date);
}

function formatWeekDateRange(date: Date, locale?: string): string {
  const days = getIsoWeekDates(date);
  const [start] = days;
  const end = days.at(-1) ?? start;
  const fmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });

  return `${fmt.format(start)} – ${fmt.format(end)}`;
}

export function getHorizonProgress(
  kind: HorizonKind,
  now: Date,
  offset: number,
  settings: TimeburnSettings,
  lifetimeTaskProgress = 0,
): number {
  const dayFraction = (now.getHours() * 60 + now.getMinutes()) / 1440;

  if (kind === "lifetime") {
    if (settings.birthYear !== null && settings.lifespanYears > 0) {
      const age =
        now.getFullYear() -
        settings.birthYear +
        (getDayOfYear(now) - 1 + dayFraction) / getDaysInYear(now.getFullYear());

      return Math.max(0, Math.min(1, age / settings.lifespanYears));
    }

    return Math.max(0, Math.min(1, lifetimeTaskProgress));
  }

  if (offset < 0) return 1;

  if (offset > 0) return 0;

  switch (kind) {
    case "day": {
      return Math.max(0, Math.min(1, dayFraction));
    }

    case "week": {
      const { dayOfWeek } = getIsoWeekInfo(now);

      return Math.max(0, Math.min(1, (dayOfWeek - 1 + dayFraction) / 7));
    }

    case "month": {
      const days = getDaysInMonth(now.getFullYear(), now.getMonth());

      return Math.max(0, Math.min(1, (now.getDate() - 1 + dayFraction) / days));
    }

    case "year": {
      const dayOfYear = getDayOfYear(now);
      const totalDays = getDaysInYear(now.getFullYear());

      return Math.max(0, Math.min(1, (dayOfYear - 1 + dayFraction) / totalDays));
    }

    default: {
      return 0;
    }
  }
}

function buildUniformSegments(
  labels: readonly string[],
  offset: number,
  currentIndex: number,
  currentFill: number,
): TimelineSegment[] {
  return labels.map((label, index) => {
    if (offset < 0 || (offset === 0 && index < currentIndex)) {
      return { fill: 1, state: "past", label };
    }

    if (offset === 0 && index === currentIndex) {
      return { fill: Math.max(0, Math.min(1, currentFill)), state: "current", label };
    }

    return { fill: 0, state: "future", label };
  });
}

export function getTimelineModel(
  kind: HorizonKind,
  now: Date,
  offset: number,
  settings: TimeburnSettings,
  lifetimeTaskProgress = 0,
): TimelineModel {
  const progress = getHorizonProgress(kind, now, offset, settings, lifetimeTaskProgress);
  const dayFraction = (now.getHours() * 60 + now.getMinutes()) / 1440;

  if (kind === "week") {
    const dayIndex = getIsoWeekInfo(now).dayOfWeek - 1;

    return {
      variant: "segments",
      progress,
      segments: buildUniformSegments(WEEKDAY_NAMES_EN, offset, dayIndex, dayFraction),
    };
  }

  if (kind === "month") {
    const target = getTargetDate("month", now, offset);
    const totalUnits = getDaysInMonth(target.getFullYear(), target.getMonth());

    if (offset < 0) {
      return {
        variant: "bar-dots",
        progress,
        totalUnits,
        elapsedUnits: totalUnits,
        currentGapUnits: 0,
        remainingDots: 0,
        dotSize: "sm",
      };
    }

    if (offset > 0) {
      return {
        variant: "bar-dots",
        progress,
        totalUnits,
        elapsedUnits: 0,
        currentGapUnits: 0,
        remainingDots: totalUnits,
        dotSize: "sm",
      };
    }

    const currentDay = now.getDate();

    return {
      variant: "bar-dots",
      progress,
      totalUnits,
      elapsedUnits: currentDay - 1 + dayFraction,
      currentGapUnits: 1 - dayFraction,
      remainingDots: Math.max(0, totalUnits - currentDay),
      dotSize: "sm",
    };
  }

  if (kind === "year") {
    if (offset < 0) {
      return {
        variant: "bar-dots",
        progress,
        totalUnits: 12,
        elapsedUnits: 12,
        currentGapUnits: 0,
        remainingDots: 0,
        dotSize: "md",
      };
    }

    if (offset > 0) {
      return {
        variant: "bar-dots",
        progress,
        totalUnits: 12,
        elapsedUnits: 0,
        currentGapUnits: 0,
        remainingDots: 12,
        dotSize: "md",
      };
    }

    const monthIndex = now.getMonth();
    const daysInMonth = getDaysInMonth(now.getFullYear(), monthIndex);
    const monthFraction = Math.max(0, Math.min(1, (now.getDate() - 1 + dayFraction) / daysInMonth));

    return {
      variant: "bar-dots",
      progress,
      totalUnits: 12,
      elapsedUnits: monthIndex + monthFraction,
      currentGapUnits: 1 - monthFraction,
      remainingDots: Math.max(0, 11 - monthIndex),
      dotSize: "md",
    };
  }

  return {
    variant: "continuous",
    progress,
  };
}

function getDayMeta(
  now: Date,
  offset: number,
  filePath: string,
  timeline: TimelineModel,
  defaultSection: SectionTarget | undefined,
  locale?: string,
): HorizonColumnMeta {
  const target = getTargetDate("day", now, offset);
  const prev = getTargetDate("day", now, offset - 1);
  const next = getTargetDate("day", now, offset + 1);
  const sameYear = target.getFullYear() === now.getFullYear();
  const weekdayFmt = new Intl.DateTimeFormat(locale, { weekday: "long" });

  let title = weekdayFmt.format(target);

  if (offset === 0) title = "Today";
  else if (offset === 1) title = "Tomorrow";
  else if (offset === -1) title = "Yesterday";

  let prevTitle = weekdayFmt.format(prev);

  if (offset === 0) prevTitle = "Yesterday";
  else if (offset === 1) prevTitle = "Today";

  let nextTitle = weekdayFmt.format(next);

  if (offset === 0) nextTitle = "Tomorrow";
  else if (offset === -1) nextTitle = "Today";

  const todaySubtitle = formatDaySubtitle(now, false, locale);

  return {
    kind: "day",
    title,
    subtitle: formatDaySubtitle(target, !sameYear, locale),
    filePath,
    taskSection: defaultSection,
    notesSection: defaultSection,
    notesLabel: "Daily notes",
    anchorDate: target,
    offset,
    isCurrent: offset === 0,
    progress: timeline.progress,
    timeline,
    prevTitle,
    prevSubtitle: formatDaySubtitle(prev, prev.getFullYear() !== now.getFullYear(), locale),
    footerTitle: "Today",
    footerSubtitle: todaySubtitle,
    nextTitle,
    nextSubtitle: formatDaySubtitle(next, next.getFullYear() !== now.getFullYear(), locale),
  };
}

function getWeekMeta(
  now: Date,
  offset: number,
  filePath: string,
  timeline: TimelineModel,
  defaultSection: SectionTarget | undefined,
  locale?: string,
): HorizonColumnMeta {
  const target = getTargetDate("week", now, offset);
  const prev = getTargetDate("week", now, offset - 1);
  const next = getTargetDate("week", now, offset + 1);
  const info = getIsoWeekInfo(target);
  const prevInfo = getIsoWeekInfo(prev);
  const nextInfo = getIsoWeekInfo(next);
  const currentInfo = getIsoWeekInfo(now);

  const yearSuffix = info.isoYear === currentInfo.isoYear ? "" : ` · ${info.isoYear}`;
  const prevYearSuffix = prevInfo.isoYear === currentInfo.isoYear ? "" : ` · ${prevInfo.isoYear}`;
  const nextYearSuffix = nextInfo.isoYear === currentInfo.isoYear ? "" : ` · ${nextInfo.isoYear}`;

  return {
    kind: "week",
    title: "Week",
    subtitle: `${info.week} of ${info.weeksInYear}${yearSuffix}`,
    filePath,
    taskSection: defaultSection,
    notesSection: defaultSection,
    notesLabel: "Weekly notes",
    anchorDate: target,
    offset,
    isCurrent: offset === 0,
    progress: timeline.progress,
    timeline,
    prevTitle: "Previous week",
    prevSubtitle: `${prevInfo.week} of ${prevInfo.weeksInYear}${prevYearSuffix}`,
    footerTitle: offset === 0 ? `Week ${info.week}` : "This week",
    footerSubtitle:
      offset === 0 ? formatWeekDateRange(target, locale) : `${currentInfo.week} of ${currentInfo.weeksInYear}`,
    nextTitle: "Next week",
    nextSubtitle: `${nextInfo.week} of ${nextInfo.weeksInYear}${nextYearSuffix}`,
  };
}

function getMonthMeta(
  now: Date,
  offset: number,
  filePath: string,
  timeline: TimelineModel,
  defaultSection: SectionTarget | undefined,
  locale?: string,
): HorizonColumnMeta {
  const target = getTargetDate("month", now, offset);
  const prev = getTargetDate("month", now, offset - 1);
  const next = getTargetDate("month", now, offset + 1);
  const monthFmt = new Intl.DateTimeFormat(locale, { month: "long" });
  const monthName = monthFmt.format(target);
  const currentMonthName = monthFmt.format(now);
  const prevMonthName = monthFmt.format(prev);
  const nextMonthName = monthFmt.format(next);
  const yearSuffix = target.getFullYear() === now.getFullYear() ? "" : ` ${target.getFullYear()}`;
  const prevYearSuffix = prev.getFullYear() === now.getFullYear() ? "" : ` ${prev.getFullYear()}`;
  const nextYearSuffix = next.getFullYear() === now.getFullYear() ? "" : ` ${next.getFullYear()}`;

  return {
    kind: "month",
    title: "Month",
    subtitle: `${monthName}${yearSuffix} · ${target.getMonth() + 1} of 12`,
    filePath,
    taskSection: defaultSection,
    notesSection: defaultSection,
    notesLabel: "Notes",
    anchorDate: target,
    offset,
    isCurrent: offset === 0,
    progress: timeline.progress,
    timeline,
    prevTitle: "Previous month",
    prevSubtitle: `${prevMonthName}${prevYearSuffix}`,
    footerTitle: offset === 0 ? monthName : "This month",
    footerSubtitle: offset === 0 ? String(target.getFullYear()) : currentMonthName,
    nextTitle: "Next month",
    nextSubtitle: `${nextMonthName}${nextYearSuffix}`,
  };
}

function getYearMeta(
  now: Date,
  offset: number,
  filePath: string,
  timeline: TimelineModel,
  settings: TimeburnSettings,
  defaultSection: SectionTarget | undefined,
): HorizonColumnMeta {
  const target = getTargetDate("year", now, offset);
  const year = target.getFullYear();
  const prevYear = year - 1;
  const nextYear = year + 1;

  const ageLabel = (y: number): string => {
    if (settings.birthYear === null || y < settings.birthYear) return "";
    const age = y - settings.birthYear;

    return ` · ${age} ${age === 1 ? "year" : "years"}`;
  };

  return {
    kind: "year",
    title: "Year",
    subtitle: `${year}${ageLabel(year)}`,
    filePath,
    taskSection: defaultSection,
    notesSection: defaultSection,
    notesLabel: "Notes",
    anchorDate: target,
    offset,
    isCurrent: offset === 0,
    progress: timeline.progress,
    timeline,
    prevTitle: "Previous year",
    prevSubtitle: `${prevYear}${ageLabel(prevYear)}`,
    footerTitle: offset === 0 ? String(year) : "This year",
    footerSubtitle: offset === 0 ? "Open note" : String(now.getFullYear()),
    nextTitle: "Next year",
    nextSubtitle: `${nextYear}${ageLabel(nextYear)}`,
  };
}

export function getHorizonMeta(
  kind: HorizonKind,
  now: Date,
  offsets: HorizonOffsets,
  settings: TimeburnSettings,
  lifetimeTaskProgress = 0,
  locale?: string,
): HorizonColumnMeta {
  const offset = kind === "lifetime" ? 0 : offsets[kind];
  const filePath = resolveHorizonPath(kind, settings, now, offset);
  const timeline = getTimelineModel(kind, now, offset, settings, lifetimeTaskProgress);
  const trimmedHeading = settings.taskSectionHeading.trim();
  const defaultSection = trimmedHeading.length > 0 ? { heading: trimmedHeading } : undefined;

  if (kind === "day") {
    return getDayMeta(now, offset, filePath, timeline, defaultSection, locale);
  }

  if (kind === "week") {
    return getWeekMeta(now, offset, filePath, timeline, defaultSection, locale);
  }

  if (kind === "month") {
    return getMonthMeta(now, offset, filePath, timeline, defaultSection, locale);
  }

  if (kind === "year") {
    return getYearMeta(now, offset, filePath, timeline, settings, defaultSection);
  }

  let subtitle = "";

  if (settings.birthYear !== null) {
    const age = now.getFullYear() - settings.birthYear;

    if (age >= 0) {
      subtitle = `${age} of ${settings.lifespanYears} years`;
    }
  }

  const noteBase = (filePath.split("/").at(-1) ?? "Lifetime").replace(/\.md$/iu, "");

  return {
    kind: "lifetime",
    title: "Lifetime",
    subtitle,
    filePath,
    taskSection: defaultSection,
    notesSection: defaultSection,
    notesLabel: "Notes",
    offset: 0,
    isCurrent: true,
    progress: timeline.progress,
    timeline,
    footerTitle: "Open note",
    footerSubtitle: noteBase,
    nextTitle: "Open note",
    nextSubtitle: noteBase,
  };
}
