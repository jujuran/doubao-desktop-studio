export interface CreationTabs {
  target: { x: number; y: number } | null;
  selected: boolean;
  imagePlaceholder: boolean;
  videoPlaceholder: boolean;
  hasSeedream: boolean;
  diagnostics?: Record<string, unknown>;
}

// Runs in the account renderer. Keep all helpers inside the function for serialization.
export function inspectCreationTabs(mode: "image" | "video", debug: boolean): CreationTabs {
  type Scope = { root: Document | ShadowRoot; name: string; frameDepth: number; shadowDepth: number };
  const scopes: Scope[] = [{ root: document, name: "document", frameDepth: 0, shadowDepth: 0 }];
  const inaccessibleFrames: Array<{ scope: string; rect: ReturnType<typeof describeRect> }> = [];
  const matches: Array<Record<string, unknown>> = [];
  const visible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style?.visibility === "visible" && style.display !== "none";
  };
  const label = (element: Element) => ((element as HTMLElement).innerText || element.textContent || "").replace(/\s+/g, "");
  const compact = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.width <= 120 && rect.height <= 48 && visible(element);
  };
  const tabGroup = '[role="tablist"], [data-slot="tabs-list"]';
  const editors = 'textarea, [contenteditable="true"], [data-placeholder], [aria-placeholder]';
  const tabSelector = '[role="tab"], [data-slot="tabs-trigger"], [data-testid^="creation-skill-switch-tab-"]';
  const inactive = '[aria-hidden="true"], [disabled], [aria-disabled="true"], [data-disabled]';
  const active = '[aria-selected="true"], [aria-pressed="true"], [data-state="active"], [data-state="on"], [data-state="checked"], [data-state="selected"], [data-active="true"], [data-selected="true"]';
  let best: { score: number; image: Element; video: Element; scope: Scope } | undefined;
  let hasSeedream = false;
  let imagePlaceholder = false;
  let videoPlaceholder = false;

  function describeRect(element: Element) {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }

  function describeElement(node: Element) {
    // Retain structural attributes only. Page text, links, and paths can contain user data.
    return { tag: node.localName, role: node.getAttribute("role"), slot: node.getAttribute("data-slot"),
      roleDescription: node.getAttribute("aria-roledescription"), state: node.getAttribute("data-state"), rect: describeRect(node) };
  }

  function consider(image: Element, video: Element, scope: Scope, score: number) {
    if (image === video || image.contains(video) || video.contains(image)) return;
    if (!best || score < best.score) best = { image, video, scope, score };
  }

  for (let index = 0; index < scopes.length && index < 64; index += 1) {
    const scope = scopes[index];
    const elements = Array.from(scope.root.querySelectorAll("*"));
    const imageTabs = new Set<Element>();
    const videoTabs = new Set<Element>();
    let loggedInScope = 0;
    for (const element of elements) {
      if (element.shadowRoot) scopes.push({ root: element.shadowRoot, name: scope.name + "/shadow:" + element.localName,
        frameDepth: scope.frameDepth, shadowDepth: scope.shadowDepth + 1 });
      if (element.localName === "iframe") {
        const frame = element as HTMLIFrameElement;
        const child = frame.contentDocument;
        if (child && visible(frame)) scopes.push({ root: child, name: scope.name + "/iframe", frameDepth: scope.frameDepth + 1,
          shadowDepth: scope.shadowDepth });
        else if (debug && !child && inaccessibleFrames.length < 12) {
          inaccessibleFrames.push({ scope: scope.name, rect: describeRect(frame) });
        }
      }
      if (element.matches(editors) && visible(element)) {
        const placeholder = element.getAttribute("placeholder") || element.getAttribute("data-placeholder") ||
          element.getAttribute("aria-placeholder") || "";
        imagePlaceholder ||= /描述.{0,12}(图像|图片)/.test(placeholder);
        videoPlaceholder ||= /描述.{0,12}视频/.test(placeholder);
      }
      if (!hasSeedream && /^\s*(?:模型\s*)?Seedream\s*5\.\d+(?:\s+Flash)?\s*[›>]?\s*$/i.test(element.textContent || "") &&
          visible(element)) hasSeedream = true;

      const explicit = element.getAttribute("data-testid");
      const semantic = element.matches(tabSelector);
      if (!debug && !semantic && (element.childElementCount > 1 || !element.firstChild)) continue;
      const ownText = Array.from(element.childNodes).filter(node => node.nodeType === 3)
        .map(node => node.textContent || "").join("").replace(/\s+/g, "");
      const diagnosticText = ownText || (semantic || element.childElementCount === 0 ? element.textContent || "" : "");
      if (debug && matches.length < 48 && (semantic || loggedInScope < 10) && /图像|图片|视频/.test(diagnosticText) && visible(element)) {
        const parents = [];
        for (let parent = element.parentElement, depth = 0; parent && depth < 8; parent = parent.parentElement, depth += 1) {
          parents.push(describeElement(parent));
        }
        const matchedWords = diagnosticText.match(/图像|图片|视频/g);
        matches.push({ scope: scope.name, word: [...new Set(matchedWords)], ...describeElement(element), parents });
        loggedInScope += 1;
      }
      if (!semantic && !/^(图像|图片|视频)$/.test(ownText)) continue;
      const text = label(element);
      const image = explicit === "creation-skill-switch-tab-image" || /^(图像|图片)$/.test(text);
      const video = explicit === "creation-skill-switch-tab-video" || text === "视频";
      if ((!image && !video) || !(semantic ? visible(element) : compact(element))) continue;
      const tab = element.closest(tabSelector) || element;
      if (!tab.closest(inactive)) (image ? imageTabs : videoTabs).add(tab);
    }

    for (const image of imageTabs) {
      for (const video of videoTabs) {
        const group = image.closest(tabGroup);
        if (group && group === video.closest(tabGroup)) {
          const panel = group.closest("#input-engine-container");
          consider(image, video, scope, panel ? -200 : -100);
          continue;
        }
        if (image.getAttribute("data-testid") === "creation-skill-switch-tab-image" &&
            video.getAttribute("data-testid") === "creation-skill-switch-tab-video") {
          consider(image, video, scope, -150);
          continue;
        }
        const a = image.getBoundingClientRect(), b = video.getBoundingClientRect();
        const verticalDistance = Math.abs((a.top + a.bottom - b.top - b.bottom) / 2);
        const gap = Math.max(a.left, b.left) - Math.min(a.right, b.right);
        if (verticalDistance > 12 || gap < -4 || gap > 64) continue;
        let parent = image.parentElement;
        for (let depth = 0; parent && depth < 6; parent = parent.parentElement, depth += 1) {
          if (parent === image.ownerDocument.body) break;
          if (parent.contains(video) && parent.getBoundingClientRect().height <= 88) {
            const editorBonus = parent.closest("#input-engine-container") ? -50 : 0;
            consider(image, video, scope, depth * 10 + verticalDistance + Math.max(0, gap) + editorBonus);
            break;
          }
        }
      }
    }
  }

  const target = best && (mode === "image" ? best.image : best.video);
  const other = best && (mode === "image" ? best.video : best.image);
  let point = null;
  if (target) {
    const rect = target.getBoundingClientRect();
    let x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    for (let owner = target.ownerDocument; owner !== document;) {
      const frame = owner.defaultView?.frameElement;
      if (!frame) break;
      const bounds = frame.getBoundingClientRect();
      const scaleX = bounds.width / ((frame as HTMLElement).offsetWidth || bounds.width);
      const scaleY = bounds.height / ((frame as HTMLElement).offsetHeight || bounds.height);
      x = bounds.left + (x + frame.clientLeft) * scaleX;
      y = bounds.top + (y + frame.clientTop) * scaleY;
      owner = frame.ownerDocument;
    }
    point = { x: Math.round(x), y: Math.round(y) };
  }
  const marked = (tab?: Element) => Boolean(tab?.matches(active) || tab?.querySelector(active) ||
    /(?:^|[\s_-])(?:active|selected|checked)(?=$|[\s_-])/i.test(String(tab?.className || "")));
  const highlighted = (tab?: Element) => {
    const style = tab && tab.ownerDocument.defaultView?.getComputedStyle(tab);
    return Boolean(style && (!["transparent", "rgba(0, 0, 0, 0)"].includes(style.backgroundColor) || style.boxShadow !== "none"));
  };
  let selected = highlighted(target) && !highlighted(other);
  if (marked(target) !== marked(other)) selected = marked(target);
  if (imagePlaceholder !== videoPlaceholder) selected = mode === "image" ? imagePlaceholder : videoPlaceholder;
  return {
    target: point, selected, imagePlaceholder, videoPlaceholder, hasSeedream,
    ...(debug && { diagnostics: { scopes: scopes.slice(0, 64).map(({ name, frameDepth, shadowDepth }) =>
      ({ name, frameDepth, shadowDepth })), inaccessibleFrames, matches,
      matchedScope: best?.scope.name ?? null, imagePlaceholder, videoPlaceholder, hasSeedream } })
  };
}
