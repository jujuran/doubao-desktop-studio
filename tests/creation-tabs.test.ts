import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { inspectCreationTabs, type CreationTabs } from "../electron/creation-tabs.js";

class FixtureElement {
  parentElement: FixtureElement | null = null;
  children: FixtureElement[] = [];
  ownerDocument!: FixtureDocument;
  shadowRoot: FixtureRoot | null = null;
  contentDocument: FixtureDocument | null = null;
  clientLeft = 0;
  clientTop = 0;

  constructor(readonly localName: string, readonly rect: [number, number, number, number],
    readonly value = "", readonly attributes: Record<string, string> = {}) {}

  get childElementCount() { return this.children.length; }
  get childNodes() { return this.value ? [{ nodeType: 3, textContent: this.value }] : this.children; }
  get firstChild() { return this.childNodes[0]; }
  get textContent(): string { return this.value + this.children.map(child => child.textContent).join(""); }
  get offsetWidth() { return this.rect[2]; }
  get offsetHeight() { return this.rect[3]; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  querySelectorAll(selector: string): FixtureElement[] {
    return this.children.flatMap(child => [
      ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)
    ]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  matches(selector: string) {
    return selector.split(",").some(part => {
      const value = part.trim();
      const attr = /^\[([^=\]^]+)(?:(\^?=)"([^"]+)")?\]$/.exec(value);
      if (!attr) return value === "*" || value === this.localName || value === "#" + this.attributes.id;
      const item = this.getAttribute(attr[1]);
      return item !== null && (!attr[2] || (attr[2] === "^=" ? item.startsWith(attr[3]) : item === attr[3]));
    });
  }
  closest(selector: string): FixtureElement | null {
    return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  contains(other: FixtureElement): boolean {
    return other === this || this.children.some(child => child.contains(other));
  }
  getBoundingClientRect() {
    const [x, y, width, height] = this.rect;
    return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
  }
}

type FixtureRoot = Pick<FixtureElement, "querySelectorAll">;
type FixtureDocument = FixtureRoot & {
  body: FixtureElement;
  defaultView: { frameElement: FixtureElement | null; getComputedStyle(): object };
};

function root(body: FixtureElement, frameElement: FixtureElement | null = null): FixtureDocument {
  const document = { body, querySelectorAll: body.querySelectorAll.bind(body), defaultView: {
    frameElement, getComputedStyle: () => ({
      display: "block", visibility: "visible", backgroundColor: "transparent", boxShadow: "none"
    })
  } };
  function bind(element: FixtureElement, parent: FixtureElement | null) {
    element.ownerDocument = document;
    element.parentElement = parent;
    element.children.forEach(child => bind(child, element));
  }
  bind(body, null);
  return document;
}

function element(tag: string, rect: FixtureElement["rect"], value = "",
  attributes: FixtureElement["attributes"] = {}, children: FixtureElement[] = []) {
  const node = new FixtureElement(tag, rect, value, attributes);
  node.children = children;
  return node;
}

function inspect(document: FixtureDocument, mode = "image", debug = false): CreationTabs {
  return runInNewContext('(' + inspectCreationTabs.toString() + ')(mode, debug)', { document, mode, debug });
}

describe("AI creation tab discovery", () => {
  it.each(["模型 Seedream 5.0 Flash", "模型 Seedream 5.5"])("finds the creation tablist with %s", (model) => {
    const image = element("button", [371, 262, 42, 30], "图像", { role: "tab", "data-state": "active" });
    const video = element("button", [414, 262, 42, 30], "视频", { role: "tab", "data-state": "inactive" });
    const slide = (tab: FixtureElement) => element("div", tab.rect, "", { "data-slot": "carousel-item" }, [tab]);
    const track = element("div", [373, 262, 85, 30], "", {}, [slide(image), slide(video)]);
    const carousel = element("div", track.rect, "", { "data-slot": "carousel" }, [track]);
    const tablist = element("div", track.rect, "", { role: "tablist" }, [carousel]);
    const editor = element("div", [300, 184, 780, 120], "", { id: "input-engine-container" }, [
      tablist, element("p", [320, 200, 430, 30], "", { "data-placeholder": "描述你想要的图片" }),
      element("div", [480, 262, 160, 28], model)
    ]);
    const top = root(element("body", [0, 0, 1160, 780], "", {}, [editor]));
    expect(inspect(top, "image", true)).toMatchObject({
      target: { x: 392, y: 277 }, selected: true, hasSeedream: true,
      diagnostics: { matchedScope: "document", matches: expect.arrayContaining([
        expect.objectContaining({ tag: "button", word: ["图像"], parents: expect.arrayContaining([
          expect.objectContaining({ role: "tablist" })
        ]) })
      ]) }
    });
    expect(inspect(top, "video")).toMatchObject({ target: { x: 435, y: 277 }, selected: false });
  });

  it("pairs arbitrary leaves inside a same-origin frame and offsets the click", () => {
    const image = element("label", [16, 40, 36, 30], "图片");
    const video = element("li", [52, 40, 36, 30], "视频");
    const wrap = (node: FixtureElement) => element("div", node.rect, "", {}, [node]);
    const group = element("div", [10, 39, 80, 32], "", {}, [wrap(wrap(wrap(image))), wrap(video)]);
    const frame = element("iframe", [100, 200, 500, 360]);
    frame.contentDocument = root(element("body", [0, 0, 500, 360], "", {}, [group]), frame);
    const top = root(element("body", [0, 0, 1160, 780], "", {}, [
      frame, element("a", [6, 42, 35, 30], "视频")
    ]));
    expect(inspect(top, "image", true)).toMatchObject({
      target: { x: 134, y: 255 }, diagnostics: { matchedScope: "document/iframe" }
    });
  });

  it("searches open shadow roots and records their scope", () => {
    const host = element("doubao-control", [0, 0, 100, 100]);
    const tabs = element("div", [10, 30, 80, 32], "", { role: "tablist" }, [
      element("p", [10, 30, 36, 30], "图像", { role: "tab" }),
      element("a", [48, 30, 36, 30], "视频", { role: "tab" })
    ]);
    const top = root(element("body", [0, 0, 1160, 780], "", {}, [host, tabs]));
    host.shadowRoot = { querySelectorAll: () => [tabs, ...tabs.children] };
    top.body.children = [host];
    expect(inspect(top, "video", true)).toMatchObject({
      target: { x: 66, y: 45 }, diagnostics: { matchedScope: "document/shadow:doubao-control" }
    });
  });
});
