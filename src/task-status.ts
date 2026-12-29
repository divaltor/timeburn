export type TaskStatusGroup = "core" | "callout" | "indicator";

export type TaskStatusPresentation = "box" | "box-filled" | "half" | "box-muted" | "icon";

export type TaskStatusTone = "default" | "muted" | "red" | "orange" | "yellow" | "green" | "cyan" | "blue" | "purple";

export interface TaskStatusDef {
  mark: string;
  label: string;
  group: TaskStatusGroup;
  icon: string | null;
  presentation: TaskStatusPresentation;
  tone: TaskStatusTone;
}

/**
 * Minimal Theme by Kepano alternative checkbox definitions.
 * Ordered by practical frequency within each menu group.
 */
export const MINIMAL_TASK_STATUSES: readonly TaskStatusDef[] = [
  { mark: " ", label: "To-do", group: "core", icon: null, presentation: "box", tone: "default" },
  { mark: "/", label: "Incomplete", group: "core", icon: null, presentation: "half", tone: "default" },
  { mark: "x", label: "Done", group: "core", icon: "check", presentation: "box-filled", tone: "default" },
  { mark: "-", label: "Canceled", group: "core", icon: "minus", presentation: "box-muted", tone: "muted" },
  { mark: ">", label: "Forwarded", group: "core", icon: "arrow-right", presentation: "icon", tone: "muted" },
  { mark: "<", label: "Scheduling", group: "core", icon: "calendar", presentation: "icon", tone: "blue" },

  { mark: "!", label: "Important", group: "callout", icon: "alert-circle", presentation: "icon", tone: "red" },
  { mark: "?", label: "Question", group: "callout", icon: "help-circle", presentation: "icon", tone: "orange" },
  { mark: "*", label: "Star", group: "callout", icon: "star", presentation: "icon", tone: "yellow" },
  { mark: "I", label: "Idea", group: "callout", icon: "lightbulb", presentation: "icon", tone: "yellow" },
  { mark: "i", label: "Information", group: "callout", icon: "info", presentation: "icon", tone: "cyan" },
  { mark: '"', label: "Quote", group: "callout", icon: "quote", presentation: "icon", tone: "muted" },
  { mark: "b", label: "Bookmark", group: "callout", icon: "bookmark", presentation: "icon", tone: "purple" },
  { mark: "l", label: "Location", group: "callout", icon: "map-pin", presentation: "icon", tone: "red" },

  { mark: "S", label: "Savings", group: "indicator", icon: "dollar-sign", presentation: "icon", tone: "green" },
  { mark: "f", label: "Fire", group: "indicator", icon: "flame", presentation: "icon", tone: "orange" },
  { mark: "k", label: "Key", group: "indicator", icon: "key-round", presentation: "icon", tone: "yellow" },
  { mark: "w", label: "Win", group: "indicator", icon: "trophy", presentation: "icon", tone: "purple" },
  { mark: "p", label: "Pros", group: "indicator", icon: "thumbs-up", presentation: "icon", tone: "green" },
  { mark: "c", label: "Cons", group: "indicator", icon: "thumbs-down", presentation: "icon", tone: "red" },
  { mark: "u", label: "Up", group: "indicator", icon: "trending-up", presentation: "icon", tone: "green" },
  { mark: "d", label: "Down", group: "indicator", icon: "trending-down", presentation: "icon", tone: "red" },
];

const STATUS_BY_MARK = new Map<string, TaskStatusDef>(MINIMAL_TASK_STATUSES.map((def) => [def.mark, def]));

const LEADING_STATUS_RE = /^\[(?<mark>[^\]\r\n])\][ \t]+(?<text>\S.*)$/u;

export function getTaskStatusDef(mark: string): TaskStatusDef | undefined {
  if (mark === "X") return STATUS_BY_MARK.get("x");

  return STATUS_BY_MARK.get(mark);
}

export function isTaskCompleted(mark: string): boolean {
  return mark === "x" || mark === "X";
}

export function isTaskCanceled(mark: string): boolean {
  return mark === "-";
}

/** Tasks hidden when "Hide completed" is active. */
export function isTaskClosed(mark: string): boolean {
  return isTaskCompleted(mark) || isTaskCanceled(mark);
}

/** Tasks that do not need to nag in "Catch up with yesterday". */
export function isTaskResolvedForCatchup(mark: string): boolean {
  return isTaskClosed(mark) || mark === ">";
}

/**
 * Extracts a leading Minimal Theme status prefix (e.g. `[!] Call doctor` -> `{ status: "!", text: "Call doctor" }`).
 * Only matches recognized Minimal Theme marks so ordinary bracket text and `[[wikilinks]]` stay untouched.
 */
export function parseLeadingStatusPrefix(raw: string): { status: string; text: string } {
  const trimmed = raw.trim();
  const groups = LEADING_STATUS_RE.exec(trimmed)?.groups;

  if (groups === undefined) {
    return { status: " ", text: trimmed };
  }

  const def = getTaskStatusDef(groups.mark);

  if (def === undefined) {
    return { status: " ", text: trimmed };
  }

  return {
    status: def.mark,
    text: groups.text.trim(),
  };
}
