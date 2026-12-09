// Shared modal infrastructure for the F1-F4 feature panels (CleanupPanel,
// CompareView, CloneDialog, RebasePanel). See REVIEW-UX.md section 2 for the
// full shell/keyboard/CSS contract this pairs with. Svelte 5 legacy-mode
// action (no runes) — usable as `use:trapFocus={{ initial: "#cleanup-base" }}`.

type TrapFocusOptions = { initial?: string };

export const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Svelte action: traps Tab/Shift+Tab inside `node`, focuses the element
 * matching `initial` (a CSS selector) or the first focusable element, and
 * restores focus to whatever was focused before the node was attached once
 * the action is destroyed (i.e. when the panel closes).
 */
export function trapFocus(node: HTMLElement, opts: TrapFocusOptions = {}) {
  const previouslyFocused = document.activeElement as HTMLElement | null;
  let options = opts;

  function focusableElements(): HTMLElement[] {
    return Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (el) => !el.hasAttribute("disabled") && el.getClientRects().length > 0,
    );
  }

  // A disabled or unrendered match cannot take focus, so treat it as missing
  // rather than letting focus silently go nowhere.
  function usable(el: HTMLElement | null): HTMLElement | null {
    if (!el || el.hasAttribute("disabled") || el.getClientRects().length === 0) return null;
    return el;
  }

  // Focus the dialog itself: it must be focusable for that, but it is not a
  // control, so making it focusable here adds no focus ring of its own.
  function focusContainer() {
    if (!node.hasAttribute("tabindex")) {
      node.setAttribute("tabindex", "-1");
      if (!node.style.outline) node.style.outline = "none";
    }
    node.focus();
  }

  function focusInitial() {
    const match = options.initial ? node.querySelector<HTMLElement>(options.initial) : null;
    if (match) {
      const target = usable(match);
      if (target) target.focus();
      // The intended field exists but cannot take focus yet (e.g. disabled while
      // the panel loads). Falling back to the first focusable element would land on
      // the close button, where Enter/Space closes the dialog; hold focus on the
      // dialog instead, so the panel can move it to the field once it is ready.
      else focusContainer();
      return;
    }
    (focusableElements()[0] || node).focus();
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key !== "Tab") return;
    const items = focusableElements();
    if (!items.length) {
      event.preventDefault();
      node.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement as HTMLElement | null;
    // Focus on the dialog itself counts as outside its controls: Shift+Tab from it
    // must not leave the dialog.
    const outside = !active || active === node || !node.contains(active);
    if (event.shiftKey) {
      if (active === first || outside) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || outside) {
      event.preventDefault();
      first.focus();
    }
  }

  // Deferred so any {#if}/{#await}-rendered children (and the element the
  // `initial` selector targets) are in the DOM before we try to focus them.
  queueMicrotask(focusInitial);
  node.addEventListener("keydown", onKeydown);

  return {
    update(nextOpts: TrapFocusOptions = {}) {
      options = nextOpts;
    },
    destroy() {
      node.removeEventListener("keydown", onKeydown);
      previouslyFocused?.focus();
    },
  };
}
