import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adminUiRoot = path.resolve(__dirname, "..");

class FakeElement {
  constructor(tagName = "div", attrs = {}) {
    this.tagName = tagName.toUpperCase();
    this.attrs = new Map(Object.entries(attrs));
    this.children = [];
    this.parentElement = null;
    this._inert = this.attrs.has("inert");
  }

  get inert() {
    return this._inert;
  }

  set inert(value) {
    this._inert = Boolean(value);
    if (this._inert) {
      this.attrs.set("inert", "");
    } else {
      this.attrs.delete("inert");
    }
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  hasAttribute(name) {
    return this.attrs.has(name);
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null;
  }

  setAttribute(name, value) {
    this.attrs.set(name, String(value));
    if (name === "inert") {
      this._inert = true;
    }
  }

  removeAttribute(name) {
    this.attrs.delete(name);
    if (name === "inert") {
      this._inert = false;
    }
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(selector) {
    if (selector === "[aria-live]") {
      return this.attrs.has("aria-live");
    }
    if (selector === '[data-aria-hidden="true"]') {
      return this.attrs.get("data-aria-hidden") === "true";
    }
    return false;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }
}

class FakeMutationObserver {
  static instances = [];

  constructor(callback) {
    this.callback = callback;
    this.disconnected = false;
    FakeMutationObserver.instances.push(this);
  }

  observe() {
    this.disconnected = false;
  }

  disconnect() {
    this.disconnected = true;
  }

  trigger() {
    if (!this.disconnected) {
      this.callback([], this);
    }
  }
}

describe("select-inert ref-counted synchronization", () => {
  let vite;
  let mod;

  before(async () => {
    vite = await createServer({
      root: adminUiRoot,
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true },
      appType: "custom",
    });
    mod = await vite.ssrLoadModule("/src/components/ui/select-inert.ts");
  });

  after(async () => {
    if (vite) {
      await vite.close();
    }
  });

  it("sets inert on data-aria-hidden elements, excludes SelectContent and aria-live regions, and cleans up on stop", () => {
    FakeMutationObserver.instances = [];
    const body = new FakeElement("body");
    const appRoot = body.appendChild(new FakeElement("div", { "data-aria-hidden": "true" }));
    const toastWrapper = body.appendChild(new FakeElement("div", { "data-aria-hidden": "true" }));
    toastWrapper.appendChild(new FakeElement("div", { "aria-live": "polite" }));
    const directLive = body.appendChild(
      new FakeElement("div", { "data-aria-hidden": "true", "aria-live": "assertive" })
    );
    const selectPortal = body.appendChild(new FakeElement("div", { "data-aria-hidden": "true" }));
    const selectContent = selectPortal.appendChild(new FakeElement("div"));

    const doc = { body };
    const controller = mod.createSelectInertController(
      () => doc,
      () => selectContent,
      {
        supportsInertCheck: () => true,
        MutationObserverImpl: FakeMutationObserver,
      }
    );

    controller.start();
    assert.equal(appRoot.inert, true, "background app root must become inert");
    assert.equal(toastWrapper.inert, false, "ancestor of aria-live must stay non-inert");
    assert.equal(directLive.inert, false, "aria-live element must stay non-inert");
    assert.equal(selectPortal.inert, false, "ancestor of active SelectContent must stay non-inert");
    assert.equal(selectContent.inert, false, "active SelectContent must stay non-inert");

    // Dynamic data-aria-hidden element added later (like Radix SelectContentImpl's delayed hideOthers)
    const sheetOverlay = body.appendChild(new FakeElement("div"));
    sheetOverlay.setAttribute("data-aria-hidden", "true");
    FakeMutationObserver.instances.at(-1).trigger();
    assert.equal(sheetOverlay.inert, true, "newly hidden background element must become inert");

    // Removing data-aria-hidden while open releases inert immediately
    sheetOverlay.removeAttribute("data-aria-hidden");
    FakeMutationObserver.instances.at(-1).trigger();
    assert.equal(sheetOverlay.inert, false, "element unhidden while open must lose inert");

    controller.stop();
    assert.equal(appRoot.inert, false, "stop() must remove inert from background app root");
    assert.equal(appRoot.hasAttribute("inert"), false, "stop() must remove inert attribute");
  });

  it("maintains reference counts across nested overlays and preserves preexisting inert attributes", () => {
    const body = new FakeElement("body");
    const appRoot = body.appendChild(new FakeElement("div", { "data-aria-hidden": "true" }));
    const preexisting = body.appendChild(
      new FakeElement("div", { "data-aria-hidden": "true", inert: "" })
    );
    const doc = { body };

    const outer = mod.createSelectInertController(
      () => doc,
      () => null,
      { supportsInertCheck: () => true, MutationObserverImpl: FakeMutationObserver }
    );
    const inner = mod.createSelectInertController(
      () => doc,
      () => null,
      { supportsInertCheck: () => true, MutationObserverImpl: FakeMutationObserver }
    );

    outer.start();
    inner.start();
    assert.equal(appRoot.inert, true);
    assert.equal(preexisting.inert, true);

    // Closing inner must not remove inert while outer still holds a reference
    inner.stop();
    assert.equal(appRoot.inert, true, "refcount > 0 must keep inert active");
    assert.equal(preexisting.inert, true);

    // Closing outer drops refcount to 0, clearing appRoot but preserving preexisting inert
    outer.stop();
    assert.equal(appRoot.inert, false, "refcount === 0 must remove temporary inert");
    assert.equal(preexisting.inert, true, "preexisting inert attribute must be preserved");
  });

  it("falls back cleanly when HTMLElement.prototype.inert is unsupported", () => {
    const body = new FakeElement("body");
    const appRoot = body.appendChild(new FakeElement("div", { "data-aria-hidden": "true" }));
    const doc = { body };

    const controller = mod.createSelectInertController(
      () => doc,
      () => null,
      { supportsInertCheck: () => false, MutationObserverImpl: FakeMutationObserver }
    );

    controller.start();
    assert.equal(appRoot.inert, false);
    controller.stop();
    assert.equal(appRoot.inert, false);
  });
});
