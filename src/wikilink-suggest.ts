import { prepareFuzzySearch, renderMatches } from "obsidian";
import type { App, SearchMatches, TFile } from "obsidian";
import { applyWikilinkReplacement, findWikilinkTrigger } from "./markdown";
import type { WikilinkTrigger } from "./markdown";

const MAX_SUGGESTIONS = 12;
const MIN_POPOVER_WIDTH = 220;
const MAX_POPOVER_WIDTH = 340;
const VIEWPORT_MARGIN = 8;
const SELECTED_CLASS = "is-selected";
const ARIA_ACTIVEDESCENDANT = "aria-activedescendant";

interface WikilinkCandidate {
  file: TFile;
  displayText: string;
  subtext: string;
  alias?: string;
  matches: SearchMatches | null;
  score: number;
}

export interface WikilinkSuggestHandle {
  isOpen: () => boolean;
  close: () => void;
  destroy: () => void;
}

let listboxSeq = 0;

function extractFileAliases(app: App, file: TFile): string[] {
  const raw: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.aliases;

  if (typeof raw === "string") {
    const trimmed = raw.trim();

    return trimmed.length > 0 ? [trimmed] : [];
  }

  if (!Array.isArray(raw)) return [];

  return raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function getParentSubtext(file: TFile): string {
  const parentPath = file.parent?.path ?? "";

  return parentPath === "/" ? "" : parentPath;
}

function scoreFileMatch(
  app: App,
  file: TFile,
  fuzzy: (text: string) => { score: number; matches: SearchMatches } | null,
): WikilinkCandidate | null {
  const baseMatch = fuzzy(file.basename);
  const pathWithoutExt = file.path.endsWith(".md") ? file.path.slice(0, -3) : file.path;
  const pathMatch = fuzzy(pathWithoutExt);

  let best: WikilinkCandidate | null = null;

  if (baseMatch !== null) {
    best = {
      file,
      displayText: file.basename,
      subtext: getParentSubtext(file),
      matches: baseMatch.matches,
      score: baseMatch.score + 0.1,
    };
  } else if (pathMatch !== null) {
    best = {
      file,
      displayText: file.basename,
      subtext: getParentSubtext(file),
      matches: null,
      score: pathMatch.score,
    };
  }

  for (const alias of extractFileAliases(app, file)) {
    const aliasMatch = fuzzy(alias);

    if (aliasMatch !== null && (best === null || aliasMatch.score > best.score)) {
      best = {
        file,
        displayText: alias,
        subtext: pathWithoutExt,
        alias,
        matches: aliasMatch.matches,
        score: aliasMatch.score,
      };
    }
  }

  return best;
}

function collectSuggestions(app: App, rawQuery: string): WikilinkCandidate[] {
  const files = app.vault.getMarkdownFiles();
  const query = rawQuery.trim();

  if (query.length === 0) {
    return files
      .toSorted((a, b) => b.stat.mtime - a.stat.mtime)
      .slice(0, MAX_SUGGESTIONS)
      .map((file) => ({
        file,
        displayText: file.basename,
        subtext: getParentSubtext(file),
        matches: null,
        score: 0,
      }));
  }

  const fuzzy = prepareFuzzySearch(query);
  const scored: WikilinkCandidate[] = [];

  for (const file of files) {
    const match = scoreFileMatch(app, file, fuzzy);

    if (match !== null) scored.push(match);
  }

  return scored
    .toSorted(
      (a, b) => b.score - a.score || a.file.path.length - b.file.path.length || b.file.stat.mtime - a.file.stat.mtime,
    )
    .slice(0, MAX_SUGGESTIONS);
}

/**
 * Attaches native-styled Obsidian `[[` wikilink autocomplete to a `<textarea>`.
 * Register before the textarea's own Enter/Escape handlers so the open popover
 * consumes navigation and dismisses as the topmost layer first.
 */
export function attachWikilinkSuggest(
  app: App,
  textarea: HTMLTextAreaElement,
  sourcePath: string | (() => string),
  onAfterInsert?: () => void,
): WikilinkSuggestHandle {
  const doc = textarea.ownerDocument;
  const win = doc.defaultView ?? window;
  listboxSeq += 1;
  const listboxId = `tb-wikilink-listbox-${listboxSeq}`;

  let popoverEl: HTMLElement | null = null;
  let itemEls: HTMLElement[] = [];
  let items: WikilinkCandidate[] = [];
  let selectedIndex = 0;
  let activeTrigger: WikilinkTrigger | null = null;
  let destroyed = false;

  const updateAria = (open: boolean): void => {
    textarea.setAttr("aria-expanded", String(open));

    if (open) {
      textarea.setAttr("aria-controls", listboxId);
      textarea.setAttr(ARIA_ACTIVEDESCENDANT, `${listboxId}-opt-${selectedIndex}`);
    } else {
      textarea.removeAttribute("aria-controls");
      textarea.removeAttribute(ARIA_ACTIVEDESCENDANT);
    }
  };

  const close = (): void => {
    activeTrigger = null;
    items = [];
    itemEls = [];
    selectedIndex = 0;

    if (popoverEl !== null) {
      popoverEl.remove();
      popoverEl = null;
    }

    updateAria(false);
  };

  const setSelectedIndex = (nextIndex: number, scrollIntoView: boolean): void => {
    if (items.length === 0) return;

    const wrapped = (nextIndex + items.length) % items.length;
    const prevEl = itemEls[selectedIndex];
    prevEl?.removeClass(SELECTED_CLASS);
    prevEl?.setAttr("aria-selected", "false");

    selectedIndex = wrapped;

    const nextEl = itemEls[selectedIndex];
    nextEl?.addClass(SELECTED_CLASS);
    nextEl?.setAttr("aria-selected", "true");
    textarea.setAttr(ARIA_ACTIVEDESCENDANT, `${listboxId}-opt-${selectedIndex}`);

    if (scrollIntoView && nextEl !== undefined) {
      const container = nextEl.parentElement;

      if (container !== null) {
        const itemTop = nextEl.offsetTop;
        const itemBottom = itemTop + nextEl.offsetHeight;

        if (itemTop < container.scrollTop) {
          container.scrollTop = itemTop;
        } else if (itemBottom > container.scrollTop + container.clientHeight) {
          container.scrollTop = itemBottom - container.clientHeight;
        }
      }
    }
  };

  const applySelection = (index: number): void => {
    const candidate = items[index];

    if (candidate === undefined || activeTrigger === null) return;

    const resolvedSourcePath = typeof sourcePath === "function" ? sourcePath() : sourcePath;
    const linktext = app.metadataCache.fileToLinktext(candidate.file, resolvedSourcePath, true);
    const replaced = applyWikilinkReplacement(textarea.value, activeTrigger, linktext, candidate.alias);

    textarea.value = replaced.value;
    textarea.setSelectionRange(replaced.cursor, replaced.cursor);
    close();
    textarea.focus({ preventScroll: true });
    onAfterInsert?.();
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const positionPopover = (): void => {
    if (popoverEl === null) return;

    const rect = textarea.getBoundingClientRect();
    const vv = win.visualViewport;
    const viewportLeft = vv?.offsetLeft ?? 0;
    const viewportTop = vv?.offsetTop ?? 0;
    const viewportWidth = vv?.width ?? win.innerWidth;
    const viewportHeight = vv?.height ?? win.innerHeight;
    const viewportBottom = viewportTop + viewportHeight;

    const maxWidth = Math.max(160, Math.floor(viewportWidth - VIEWPORT_MARGIN * 2));
    const width = Math.min(maxWidth, Math.max(MIN_POPOVER_WIDTH, Math.min(MAX_POPOVER_WIDTH, Math.round(rect.width))));
    const minLeft = viewportLeft + VIEWPORT_MARGIN;
    const maxLeft = Math.max(minLeft, viewportLeft + viewportWidth - width - VIEWPORT_MARGIN);
    const left = Math.max(minLeft, Math.min(Math.round(rect.left), maxLeft));

    const popoverHeight = popoverEl.offsetHeight || 220;
    const spaceBelow = viewportBottom - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - viewportTop - VIEWPORT_MARGIN;
    const fitsBelow = spaceBelow >= Math.min(popoverHeight, 160) || spaceBelow >= spaceAbove;
    const availableSpace = fitsBelow ? spaceBelow : spaceAbove;
    const maxHeight = Math.max(120, Math.min(260, Math.floor(availableSpace - 4)));
    const effectiveHeight = Math.min(popoverHeight, maxHeight);

    const top = fitsBelow
      ? Math.round(rect.bottom + 4)
      : Math.max(Math.round(viewportTop + VIEWPORT_MARGIN), Math.round(rect.top - effectiveHeight - 4));

    popoverEl.setCssProps({
      "--tb-suggest-left": `${left}px`,
      "--tb-suggest-top": `${top}px`,
      "--tb-suggest-width": `${width}px`,
      "--tb-suggest-max-height": `${maxHeight}px`,
    });
  };

  const renderPopover = (): void => {
    if (popoverEl === null) {
      popoverEl = doc.body.createDiv({
        cls: "suggestion-container tb-wikilink-suggest",
      });

      // Prevent clicking a suggestion from blurring the textarea before click fires without blocking touch scroll.
      popoverEl.addEventListener("pointerdown", (evt) => {
        if (evt.pointerType === "mouse") evt.preventDefault();
      });
      popoverEl.addEventListener("mousedown", (evt) => {
        evt.preventDefault();
      });
    }

    popoverEl.empty();

    const listEl = popoverEl.createDiv({
      cls: "suggestion",
      attr: { id: listboxId, role: "listbox" },
    });

    itemEls = items.map((candidate, idx) => {
      const isSelected = idx === selectedIndex;

      const itemEl = listEl.createDiv({
        cls: `suggestion-item mod-complex ${isSelected ? SELECTED_CLASS : ""}`,
        attr: {
          id: `${listboxId}-opt-${idx}`,
          role: "option",
          "aria-selected": String(isSelected),
        },
      });

      const contentEl = itemEl.createDiv({ cls: "suggestion-content" });
      const titleEl = contentEl.createDiv({ cls: "suggestion-title" });
      renderMatches(titleEl, candidate.displayText, candidate.matches);

      if (candidate.subtext.length > 0) {
        contentEl.createDiv({ cls: "suggestion-note", text: candidate.subtext });
      }

      // Highlight on pointermove (mouse only) so an idle cursor never steals keyboard nav.
      itemEl.addEventListener("pointermove", (evt) => {
        if (evt.pointerType === "mouse" && selectedIndex !== idx) {
          setSelectedIndex(idx, false);
        }
      });

      itemEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        applySelection(idx);
      });

      return itemEl;
    });

    updateAria(true);
    positionPopover();
  };

  const refresh = (): void => {
    if (destroyed) return;

    const cursor = textarea.selectionStart;

    if (cursor !== textarea.selectionEnd) {
      close();

      return;
    }

    const trigger = findWikilinkTrigger(textarea.value, cursor);

    if (trigger === null) {
      close();

      return;
    }

    const nextItems = collectSuggestions(app, trigger.query);

    if (nextItems.length === 0) {
      close();

      return;
    }

    activeTrigger = trigger;
    items = nextItems;
    selectedIndex = 0;
    renderPopover();
  };

  const onInput = (): void => {
    refresh();
  };

  const onKeyup = (evt: KeyboardEvent): void => {
    if (evt.key === "ArrowLeft" || evt.key === "ArrowRight" || evt.key === "Home" || evt.key === "End") {
      refresh();
    }
  };

  const onClick = (): void => {
    refresh();
  };

  const onKeydown = (evt: KeyboardEvent): void => {
    if (popoverEl === null || items.length === 0) return;

    if (evt.isComposing || evt.key === "Process") return;

    if (evt.key === "ArrowDown") {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      setSelectedIndex(selectedIndex + 1, true);

      return;
    }

    if (evt.key === "ArrowUp") {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      setSelectedIndex(selectedIndex - 1, true);

      return;
    }

    if (evt.key === "Enter" || evt.key === "Tab") {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      applySelection(selectedIndex);

      return;
    }

    if (evt.key === "Escape") {
      evt.preventDefault();
      evt.stopImmediatePropagation();
      close();
    }
  };

  const onBlur = (): void => {
    close();
  };

  const onViewportChange = (): void => {
    if (popoverEl !== null) positionPopover();
  };

  const resizeObserver = new ResizeObserver(onViewportChange);
  resizeObserver.observe(textarea);
  resizeObserver.observe(doc.documentElement);
  // oxlint-disable-next-line github/prefer-observers -- VisualViewport is not an Element and cannot be observed by ResizeObserver.
  win.visualViewport?.addEventListener("resize", onViewportChange);
  // oxlint-disable-next-line github/prefer-observers -- VisualViewport scroll tracks iOS software keyboard panning and has no observer API.
  win.visualViewport?.addEventListener("scroll", onViewportChange);

  textarea.setAttr("aria-autocomplete", "list");
  textarea.setAttr("aria-expanded", "false");

  textarea.addEventListener("input", onInput);
  textarea.addEventListener("keyup", onKeyup);
  textarea.addEventListener("click", onClick);
  textarea.addEventListener("keydown", onKeydown);
  textarea.addEventListener("blur", onBlur);

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    close();
    resizeObserver.disconnect();
    win.visualViewport?.removeEventListener("resize", onViewportChange);
    win.visualViewport?.removeEventListener("scroll", onViewportChange);
    textarea.removeEventListener("input", onInput);
    textarea.removeEventListener("keyup", onKeyup);
    textarea.removeEventListener("click", onClick);
    textarea.removeEventListener("keydown", onKeydown);
    textarea.removeEventListener("blur", onBlur);
  };

  return {
    isOpen: () => popoverEl !== null,
    close,
    destroy,
  };
}
