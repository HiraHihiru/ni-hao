const inertRefCounts = new WeakMap<HTMLElement, number>();
const preexistingInertNodes = new WeakSet<HTMLElement>();

const ARIA_HIDDEN_MARKER_SELECTOR = '[data-aria-hidden="true"]';
const LIVE_REGION_SELECTOR = "[aria-live]";

export function supportsInert(): boolean {
  return typeof HTMLElement !== "undefined" && "inert" in HTMLElement.prototype;
}

export function acquireInert(element: HTMLElement): void {
  const currentCount = inertRefCounts.get(element) ?? 0;
  const nextCount = currentCount + 1;
  inertRefCounts.set(element, nextCount);

  if (currentCount === 0) {
    const alreadyInert = element.inert || element.hasAttribute("inert");
    if (alreadyInert) {
      preexistingInertNodes.add(element);
    } else {
      element.inert = true;
    }
  }
}

export function releaseInert(element: HTMLElement): void {
  const currentCount = inertRefCounts.get(element);
  if (!currentCount) {
    return;
  }

  const nextCount = currentCount - 1;
  if (nextCount > 0) {
    inertRefCounts.set(element, nextCount);
    return;
  }

  inertRefCounts.delete(element);
  if (preexistingInertNodes.has(element)) {
    preexistingInertNodes.delete(element);
    return;
  }

  element.inert = false;
  element.removeAttribute("inert");
}

export function isExcludedFromInert(
  element: HTMLElement,
  contentNode: HTMLElement | null
): boolean {
  if (
    contentNode &&
    (element === contentNode || element.contains(contentNode) || contentNode.contains(element))
  ) {
    return true;
  }

  if (
    element.matches(LIVE_REGION_SELECTOR) ||
    element.closest(LIVE_REGION_SELECTOR) !== null ||
    element.querySelector(LIVE_REGION_SELECTOR) !== null
  ) {
    return true;
  }

  return false;
}

export interface SelectInertController {
  start: () => void;
  sync: () => void;
  stop: () => void;
}

export function createSelectInertController(
  getOwnerDocument: () => Document | null,
  getContentNode: () => HTMLElement | null,
  options?: {
    supportsInertCheck?: () => boolean;
    MutationObserverImpl?: typeof MutationObserver;
  }
): SelectInertController {
  const checkInertSupport = options?.supportsInertCheck ?? supportsInert;
  const ObserverCtor =
    options?.MutationObserverImpl ??
    (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);

  const acquired = new Set<HTMLElement>();
  let observer: MutationObserver | null = null;
  let active = false;

  const sync = () => {
    if (!active || !checkInertSupport()) {
      return;
    }

    const ownerDocument = getOwnerDocument();
    const root = ownerDocument?.body;
    if (!root) {
      return;
    }

    const contentNode = getContentNode();
    const nextTargets = new Set<HTMLElement>();
    const hiddenNodes = root.querySelectorAll(ARIA_HIDDEN_MARKER_SELECTOR);

    for (const node of hiddenNodes) {
      if (typeof HTMLElement !== "undefined" && !(node instanceof HTMLElement)) {
        continue;
      }
      const el = node as HTMLElement;
      if (isExcludedFromInert(el, contentNode)) {
        continue;
      }
      nextTargets.add(el);
    }

    for (const el of nextTargets) {
      if (!acquired.has(el)) {
        acquireInert(el);
        acquired.add(el);
      }
    }

    for (const el of Array.from(acquired)) {
      if (!nextTargets.has(el)) {
        releaseInert(el);
        acquired.delete(el);
      }
    }
  };

  const start = () => {
    if (!checkInertSupport()) {
      return;
    }
    if (active) {
      sync();
      return;
    }
    const ownerDocument = getOwnerDocument();
    const root = ownerDocument?.body;
    if (!root) {
      return;
    }

    active = true;
    sync();

    if (ObserverCtor) {
      observer = new ObserverCtor(() => {
        sync();
      });
      observer.observe(root, {
        attributes: true,
        attributeFilter: ["data-aria-hidden"],
        subtree: true,
      });
    }
  };

  const stop = () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    active = false;
    for (const el of acquired) {
      releaseInert(el);
    }
    acquired.clear();
  };

  return { start, sync, stop };
}
