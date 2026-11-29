/**
 * The canvas.
 *
 * Three rules hold this together, and each one is a decision:
 *
 * 1. The browser parses and renders the file itself. It imports the same
 *    `lib/parse.mjs` and `lib/render.mjs` the CLI validates with, so the canvas
 *    cannot disagree with the tool about what a file means. The service sends
 *    text, never a document tree.
 *
 * 2. Each page mounts inside its own shadow root. A page's tokens and page-frame
 *    rule get exactly one scope, so a design cannot restyle this chrome and this
 *    chrome cannot restyle a design. It is also why the canvas never has to
 *    write its own styles into the design file.
 *
 * 3. The canvas only ever sends ops, and the service only ever accepts them
 *    through the same write funnel the CLI uses. A drag is a `set` of
 *    `style:left` and `style:top`; there is no second write path to keep in
 *    sync, and no way for a drag to write something the validator would refuse.
 */

import { parse, getAttr, pagesOf } from "/lib/parse.mjs";
import {
  renderModel, canvasMountCss, pagePaperRadius, renderNodeHtml, styleMapOf, styleStringOf,
  arrangePages, pageTree, resolveTokens, webfontLinks,
} from "/lib/render.mjs";
import { collectTokens, lintContrast } from "/lib/validate.mjs";
import { lintGeometry, overhangOf, MAX_REPORTED_PER_CODE } from "/lib/geometry.mjs";
import {
  newView, pageRoots, isOpen, toggleNode, openPath, visibleNodes, hasChildren, pathTo,
  expandAll, collapseAll, rungAt, selectedPage,
} from "./tree.mjs";
import { CAMERA_ANIMATE_MS, NARROW_FIT_PAD, easedCamera, fitCamera } from "./camera.mjs";
import {
  FOLDED_TAB, FOLDED_TAB_TOUCH, PANEL_DEFAULT, PANEL_MIN,
  clampPanel, clampPanelWidths, defaultOpen, layoutFor, toggleOpen, trackWidths,
} from "./layout.mjs";
import { pinchCamera, pinchRatio, pressIntent, snapToOne } from "./gestures.mjs";
import {
  groupedFields, controlFor, valuesFor, hintFor, rangeFor, scrubFor, isNumericValue,
} from "./groups.mjs";

// -- wire --------------------------------------------------------------------

const TOKEN = new URLSearchParams(location.search).get("t") ?? "";

/**
 * Embedded mode. The DSH plugin iframes the canvas in a narrow right-sidebar
 * tab; there, the layer tree and the inspector are chrome the reader does not
 * need, and the bar has to fit a fraction of the width. The mode changes only
 * presentation: the file, the ops and ⌘C keep working exactly as they do in a
 * normal browser tab. It is opt-in with `?embed=1`, so opening the URL by hand
 * is unchanged.
 */
const EMBED = new URLSearchParams(location.search).get("embed") === "1";

/**
 * One call to the service.
 *
 * The response object comes back with the payload, because the revision lives in
 * a header and the canvas has to record it: it is how the canvas recognises its
 * own write when the change arrives over the event stream, and how it knows the
 * other writer got there first.
 */
async function api(path, options = {}) {
  const url = `/api/${path}?t=${encodeURIComponent(TOKEN)}`;
  const init = { headers: {}, ...options };
  if (options.body !== undefined) {
    init.method = options.method ?? "POST";
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(url, init);
  const type = response.headers.get("content-type") ?? "";
  let payload = null;
  try {
    payload = type.includes("application/json") ? await response.json() : await response.text();
  } catch {
    payload = null;
  }
  return {
    status: response.status,
    ok: response.ok,
    payload,
    revision: response.headers.get("X-Design-Revision"),
  };
}

// -- state -------------------------------------------------------------------

const state = {
  file: "",
  path: "",
  text: "",
  revision: "",
  readOnly: false,
  readOnlyReason: "",
  doc: null,
  model: null,
  diagnostics: [],
  selection: null,
  hovering: null,
  // No `mode`. There was a `mode: "select"` here with no reader anywhere in the canvas —
  // a toggle nothing toggled and nothing consulted, which reads as if the canvas had
  // states it does not have.
  camera: { x: 40, y: 40, zoom: 1 },
  boxes: new Map(),
  canUndo: false,
  canRedo: false,
  busy: false,
  // What the pointer is over, and which page it is over — ids repeat across
  // pages, so the id alone does not name an element. The selection remembers its
  // page for the same reason: the box has to be drawn around the copy the user
  // picked, not around the first copy with that id in the document.
  hoveringPage: null,
  selectionPage: null,
  // The layer tree: the nested nodes, what is open, and which row has the keyboard.
  tree: [],
  treeView: newView(),
  treeFocus: null,
  revealedFor: null,
  lastSelection: null,
  // Set by a selection made on the canvas: the row has to be opened to and
  // scrolled to even when the selection did not change.
  expandRow: false,
  /*
   * The rung the canvas is standing on, as a depth: 1 is "the page's own
   * children", 2 is "their children", and 0 happens when someone selects a page
   * itself. A depth rather than an element, because the solid box follows the
   * pointer — hovering the next section along has to land on *that* section, and
   * an element-shaped level could only ever name one of them.
   */
  levelDepth: 1,
  // The inspector sections the user folded shut, by section id.
  folded: new Set(),
};

/** Counts mounts, so a font callback from a replaced mount can be ignored. */
let mountGeneration = 0;

const ui = {
  viewport: document.getElementById("viewport"),
  canvas: document.getElementById("canvas"),
  overlay: document.getElementById("overlay"),
  layerTree: document.getElementById("layer-tree"),
  treeExpand: document.getElementById("tree-expand"),
  treeCollapse: document.getElementById("tree-collapse"),
  panelLeft: document.getElementById("panel-left"),
  panelRight: document.getElementById("panel-right"),
  dividerLeft: document.getElementById("divider-left"),
  dividerRight: document.getElementById("divider-right"),
  toggleLeft: document.getElementById("toggle-left"),
  toggleRight: document.getElementById("toggle-right"),
  edgeLeft: document.getElementById("edge-left"),
  edgeRight: document.getElementById("edge-right"),
  inspector: document.getElementById("inspector"),
  selectionName: document.getElementById("selection-name"),
  fileName: document.getElementById("file-name"),
  bar: document.querySelector(".bar"),
  barLeft: document.querySelector(".bar-left"),
  barRight: document.querySelector(".bar-right"),
  revision: document.getElementById("revision"),
  readonly: document.getElementById("readonly"),
  zoomLabel: document.getElementById("zoom-label"),
  problemCount: document.getElementById("problem-count"),
  problemSummary: document.getElementById("problem-summary"),
  problems: document.getElementById("problems"),
  fixPane: document.getElementById("fix-pane"),
  fixHint: document.getElementById("fix-hint"),
  fixText: document.getElementById("fix-textarea"),
  problemList: document.getElementById("problem-list"),
  toast: document.getElementById("toast"),
  versionWrap: document.getElementById("version-wrap"),
  packageVersion: document.getElementById("package-version"),
  updateBadge: document.getElementById("update-badge"),
  updateBadgeVersion: document.getElementById("update-badge-version"),
  scrim: document.getElementById("scrim"),
  more: document.getElementById("more"),
  moreOpen: document.getElementById("more-open"),
  moreClose: document.getElementById("more-close"),
  moreFile: document.getElementById("more-file"),
  moreRevision: document.getElementById("more-revision"),
  moreZoom: document.getElementById("more-zoom"),
  moreReadonly: document.getElementById("more-readonly"),
  moreVersion: document.getElementById("more-version"),
  moreUpdate: document.getElementById("more-update"),
  moreUndo: document.getElementById("more-undo"),
  moreRedo: document.getElementById("more-redo"),
  moreExportPage: document.getElementById("more-export-page"),
  moreExportAll: document.getElementById("more-export-all"),
};

let toastTimer = null;
function toast(message, kind = "") {
  ui.toast.textContent = message;
  ui.toast.className = `toast ${kind}`.trim();
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, kind === "refused" ? 7000 : 2600);
}

// -- camera ------------------------------------------------------------------

function applyCamera() {
  const { x, y, zoom } = state.camera;
  ui.canvas.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  // The reciprocal of the zoom, so the chrome that lives *inside* the scaled
  // element can put itself back at its own size: the page labels read it, and
  // styles.css says why they have to. Written here rather than in a per-label
  // loop because the camera is the only thing it depends on.
  ui.canvas.style.setProperty("--chrome-unzoom", String(1 / zoom));
  // The field's dots, in screen pixels: the pitch follows the camera between
  // 14px and 44px, and the position follows the camera offset, so panning moves
  // the paper under the pages instead of sliding them over a fixed texture.
  // Below 30% a 26px dot grid would be 7.8px apart and read as noise, so the
  // pitch stops shrinking and the dots go away entirely.
  const pitch = Math.min(44, Math.max(14, 26 * zoom));
  ui.viewport.style.backgroundSize = `${pitch}px ${pitch}px`;
  const offsetX = ((x % pitch) + pitch) % pitch;
  const offsetY = ((y % pitch) + pitch) % pitch;
  ui.viewport.style.backgroundPosition = `${offsetX}px ${offsetY}px`;
  ui.viewport.dataset.zoom = zoom < 0.3 ? "far" : "";
  ui.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
  // The same number twice: the bar shows it between the panel tabs, the more
  // sheet carries it with the zoom buttons the bar gives up on a phone.
  ui.moreZoom.textContent = ui.zoomLabel.textContent;
}

/**
 * An animated camera move, and the way to stop one.
 *
 * A fit is a move the eye should follow, so it glides: each frame eases the
 * camera from where it was to where the fit wants it, and every pointer gesture
 * — pan, wheel, zoom, another fit — cancels the in-flight move and leaves the
 * camera wherever the interruption caught it. A camera the gesture has to fight
 * is a camera the user works against.
 *
 * A system set to reduce motion gets the destination at once: the glide is a
 * preference, and the destination is not negotiable.
 */
let cameraAnim = null;

function stopCameraAnim() {
  if (cameraAnim === null) return;
  cancelAnimationFrame(cameraAnim.raf);
  cameraAnim = null;
}

function animateCamera(to) {
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  if (reduce) {
    state.camera = to;
    applyCamera();
    drawOverlay();
    return;
  }
  stopCameraAnim();
  const from = { ...state.camera };
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / CAMERA_ANIMATE_MS);
    state.camera = easedCamera(from, to, t);
    applyCamera();
    drawOverlay();
    if (t < 1) cameraAnim.raf = requestAnimationFrame(step);
    else cameraAnim = null;
  };
  cameraAnim = { raf: requestAnimationFrame(step) };
}

/**
 * Where the camera ends up: either straight to the target, or gliding there.
 * Every caller — an instant refit after a panel moved, an animated fit after a
 * gesture — passes through this one place, so an animated move can never
 * survive a change of mind underneath it.
 */
function moveCameraTo(target, animate) {
  stopCameraAnim();
  if (animate) animateCamera(target);
  else {
    state.camera = target;
    applyCamera();
    drawOverlay();
  }
}

function zoomAt(clientX, clientY, factor) {
  stopCameraAnim();
  const rect = ui.viewport.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const { x, y, zoom } = state.camera;
  const raw = Math.min(4, Math.max(0.1, zoom * factor));
  const next = crossesOne(zoom, raw) ? 1 : raw;
  const scale = next / zoom;
  state.camera = { zoom: next, x: px - (px - x) * scale, y: py - (py - y) * scale };
  applyCamera();
  drawOverlay();
}

/**
 * 100% is a stop on the ladder, not a step that happens to land nearby.
 *
 * The zoom steps multiply by 1.15, so from the 10% a fresh canvas opens at they
 * run ... 81% -> 94% -> 108% and step straight over 1:1. A design tool whose
 * zoom cannot reach 1:1 is a tool where every look at the drawing is a scaled
 * raster, and scaled text is soft text. A step that would cross 100% stops on it
 * instead, in both directions.
 */
function crossesOne(from, to) {
  return (from < 1 && to > 1) || (from > 1 && to < 1);
}

/**
 * The margin a fit leaves, for the layout it is fitting in.
 *
 * The wide layout keeps `camera.mjs`'s 60px, sized for a desktop's chrome. A
 * phone has neither the width nor the height to give a third of the screen to
 * air, so it keeps 20px a side — and measures the top from the bar it actually
 * has, because the touch bar is taller than the mouse one and a written-down
 * constant would be wrong on one of them.
 *
 * @returns {{pad?: number, topPad?: number}} the options `fitCamera` takes.
 */
function fitPadding() {
  if (layout !== "narrow") return {};
  const barBottom = ui.bar.getBoundingClientRect().bottom;
  return { pad: NARROW_FIT_PAD, topPad: Math.round(barBottom) + NARROW_FIT_PAD };
}

function fitAll(animate = false) {
  const pages = state.model?.pages ?? [];
  if (pages.length === 0) return;
  const rect = ui.viewport.getBoundingClientRect();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const page of pages) {
    const box = state.boxes.get(page.id);
    const position = box?.position ?? { x: 0, y: 0 };
    const width = box?.width ?? (parseFloat(page.width) || 390);
    const height = box?.height ?? (parseFloat(page.height) || 844);
    minX = Math.min(minX, position.x);
    minY = Math.min(minY, position.y);
    maxX = Math.max(maxX, position.x + width);
    maxY = Math.max(maxY, position.y + height);
  }
  /*
   * The middle of every page, put in the middle of the viewport.
   *
   * This used to anchor the drawing's top-left corner `pad` pixels from the
   * viewport's top-left, which is only centred when the pages and the window have
   * the same shape. They rarely do — a phone-shaped column of artboards in a wide
   * window left the whole right half empty and every page pinned to the corner,
   * which reads as a canvas that failed to fit rather than one that fitted the
   * wrong way.
   */
  moveCameraTo(fitCamera(
    { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
    rect,
    fitPadding(),
  ), animate);
}

/**
 * Fit one page to the viewport: the same math `fitAll` applies to every page,
 * applied to the page a label, a tree row, a shortcut or a host pill names.
 * @param {string} pageId the page to fit.
 * @param {boolean} animate whether the camera glides there.
 * @returns {boolean} whether the page exists and the camera moved.
 */
function fitPage(pageId, animate = false) {
  const page = (state.model?.pages ?? []).find((candidate) => candidate.id === pageId);
  if (!page) return false;
  const box = state.boxes.get(pageId);
  const position = box?.position ?? { x: 0, y: 0 };
  const width = box?.width ?? (parseFloat(page.width) || 390);
  const height = box?.height ?? (parseFloat(page.height) || 844);
  const rect = ui.viewport.getBoundingClientRect();
  moveCameraTo(fitCamera(
    { x: position.x, y: position.y, width, height },
    rect,
    fitPadding(),
  ), animate);
  return true;
}

/**
 * The page the current selection names: the page itself, or the page a selected
 * element was picked in. Nothing selected names nothing.
 * @returns {string | null} a page id, or null when there is no page to name.
 */
function pageOfSelection() {
  if (!state.selection) return null;
  const page = selectedPage(state.model?.pages, state.selection, state.selectionPage);
  if (page) return page.id;
  return state.selectionPage ?? pathNodesOf(state.selection)[0]?.id ?? null;
}

// -- layout and panels -------------------------------------------------------

/**
 * Which layout the canvas is in, and whether the pointer is a finger.
 *
 * Two attributes on `<body>` carry both answers and the stylesheet reads them:
 * `data-layout` picks between three columns and one column with sheets,
 * `data-touch` says a fingertip is doing the pointing, so every target has to be
 * 44px. The decision lives in JS rather than in a media query because the room a
 * canvas has is not always the window's — inside the DSH right-sidebar iframe it
 * is the iframe's — and because the panel geometry below needs the same answer.
 */
const TOUCH_QUERY = window.matchMedia("(any-pointer: coarse)");

let layout = layoutFor(window.innerWidth);

/** Whether a fingertip is doing the pointing. */
function isTouch() {
  return TOUCH_QUERY.matches;
}

/**
 * Publish the mode the stylesheet and the panel geometry both read.
 *
 * @returns {boolean} whether the layout changed, so the caller can re-fit the
 *   tracks through the geometry path.
 */
function syncMode() {
  const next = layoutFor(window.innerWidth);
  const changed = next !== layout;
  layout = next;
  document.body.dataset.layout = layout;
  if (isTouch()) document.body.dataset.touch = "1";
  else delete document.body.dataset.touch;
  return changed;
}

/**
 * Panel geometry: which panels are open, and how wide.
 *
 * This is chrome state and it stays chrome state. It is not written into the
 * design file, it is not sent to the service, and it takes no part in a commit:
 * opening a panel is not an edit, and a design file that changed because someone
 * resized a sidebar would break the one promise this whole tool is built on.
 *
 * It is remembered in `localStorage`, keyed per browser rather than per file —
 * which panel you like open is a fact about you, not about the document. A
 * browser that refuses (private mode throws on write) gets the defaults every
 * time: mildly annoying, never broken.
 */
const PANEL_KEY = "justskill-design.canvas.panels";

const panels = {
  left: { open: true, width: PANEL_DEFAULT.left },
  right: { open: true, width: PANEL_DEFAULT.right },
};

function loadPanels() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(PANEL_KEY) ?? "null");
  } catch {
    saved = null; // no storage, or something else owns that key
  }
  const remembered = saved !== null && typeof saved === "object";
  if (!remembered) {
    // Nothing remembered: a wide window has room for both panels, and a phone
    // has room for the design. A sheet opens on request.
    const open = defaultOpen(layout);
    panels.left.open = open.left;
    panels.right.open = open.right;
  }
  for (const side of ["left", "right"]) {
    const entry = remembered ? saved[side] : null;
    if (!entry) continue;
    if (typeof entry.open === "boolean") panels[side].open = entry.open;
    if (Number.isFinite(entry.width)) panels[side].width = entry.width;
  }
  // Read first, clamp after: a remembered width is clamped against the *other*
  // remembered width, whichever order the two happen to be read in.
  reclampPanels();
}

function savePanels() {
  try {
    localStorage.setItem(PANEL_KEY, JSON.stringify(panels));
  } catch {
    /* the canvas works without remembering anything */
  }
}

/**
 * Bring both panel widths inside the window.
 *
 * The arithmetic is `clampPanel`/`clampPanelWidths` in `layout.mjs`, where the two
 * passes and the ceiling have answers that can be checked without a window —
 * including the case that once broke this: two panels dragged to half the window
 * each add up to more than the window, the centre track resolves to zero, and
 * `overflow: hidden` hides the canvas and the two buttons that live on it.
 */
function clampWidthsToWindow() {
  const widths = clampPanelWidths(panels, window.innerWidth);
  panels.left.width = widths.left;
  panels.right.width = widths.right;
}

/** The same, through the geometry path, so the drawing does not slide. */
function reclampPanels() {
  withPanelGeometry(clampWidthsToWindow);
}

/** The horizontal space the left panel takes from the viewport, in pixels. */
function leftTrackWidth() {
  const tracks = trackWidths({ layout, panels, tab: tabSlot() });
  return tracks.left + tracks.gutterLeft;
}

/** The width a folded panel's tab keeps in the bar, in this pointer mode. */
function tabSlot() {
  return isTouch() ? FOLDED_TAB_TOUCH : FOLDED_TAB;
}

/**
 * Run a geometry change and keep the drawing where it was on screen.
 *
 * The canvas is anchored to the viewport's top-left corner, and collapsing or
 * resizing the left panel moves exactly that corner — so the whole design slides
 * sideways with it. A panel is chrome: changing one must not move the thing
 * being designed. The correction is the change in the left track, measured
 * rather than assumed, and the right panel needs none because it moves no
 * corner.
 */
function withPanelGeometry(change) {
  const before = leftTrackWidth();
  change();
  applyPanels();
  const after = leftTrackWidth();
  if (after !== before) {
    state.camera.x -= after - before;
    applyCamera();
  }
  drawOverlay();
}

/**
 * Write the geometry into the six variables the layout reads.
 *
 * `#stage` sizes its tracks from them and `.drawer` anchors its edges to them.
 * A collapsed panel sets its own to 0, gutter included: a hidden panel that
 * leaves a 6px slot behind is a hidden panel you can still see. In the narrow
 * layout every track is 0 — the canvas is the whole column and the panels are
 * sheets over it — so a sheet never takes the design's room away.
 */
function applyPanels() {
  const root = document.documentElement.style;
  const tracks = trackWidths({ layout, panels, tab: tabSlot() });
  root.setProperty("--panel-left", `${tracks.left}px`);
  root.setProperty("--gutter-left", `${tracks.gutterLeft}px`);
  root.setProperty("--panel-right", `${tracks.right}px`);
  root.setProperty("--gutter-right", `${tracks.gutterRight}px`);
  // The bar leaves a slot for a folded panel's tab, so the tab and the pills
  // share the top row instead of stacking. One variable per side; 0 when the
  // panel is open and there is no tab. The narrow layout writes 0 for both: its
  // tabs are placed by the stylesheet, which insets the bar itself.
  root.setProperty("--edge-left", `${tracks.edgeLeft}px`);
  root.setProperty("--edge-right", `${tracks.edgeRight}px`);
  const narrow = layout === "narrow";
  ui.panelLeft.hidden = !panels.left.open;
  ui.panelRight.hidden = !panels.right.open;
  // A sheet's width is the stylesheet's business, so its edge has nothing to drag.
  ui.dividerLeft.hidden = narrow || !panels.left.open;
  ui.dividerRight.hidden = narrow || !panels.right.open;
  // A focusable `separator` is a widget, and a widget reports its value. Written
  // here rather than in the HTML so the bounds have one definition: `PANEL_MIN`
  // and the same ceiling the clamp in `layout.mjs` uses.
  if (!narrow) {
    for (const [side, divider] of [["left", ui.dividerLeft], ["right", ui.dividerRight]]) {
      divider.setAttribute("aria-valuenow", String(panels[side].width));
      divider.setAttribute("aria-valuemin", String(PANEL_MIN));
      divider.setAttribute("aria-valuemax", String(Math.max(PANEL_MIN, Math.round(window.innerWidth / 2))));
    }
  }
  // A sheet is over the canvas, so the canvas behind it must not take the tap
  // that closes it. This stays hidden in the wide layout, where a panel is a
  // column beside the design and there is nothing to cover.
  ui.scrim.hidden = !narrow || !(panels.left.open || panels.right.open);
  applyBarFit();
  for (const [side, toggle, edge] of [
    ["left", ui.toggleLeft, ui.edgeLeft],
    ["right", ui.toggleRight, ui.edgeRight],
  ]) {
    const name = side === "left" ? "layers panel" : "inspector";
    // A shortcut in a tooltip is noise on a hand that has no keyboard.
    const keys = isTouch() ? "" : ` (${side === "left" ? "⌘\\" : "⇧⌘\\"})`;
    toggle.setAttribute("aria-pressed", String(panels[side].open));
    toggle.title = `Hide the ${name}${keys}`;
    // One panel, two homes for its control: the header when the panel is open,
    // the edge tab when it is closed. In the narrow layout the tab is also the
    // only way back into a folded sheet, so it stays put and reports the state.
    edge.hidden = !narrow && panels[side].open;
    edge.setAttribute("aria-pressed", String(panels[side].open));
    edge.title = `${panels[side].open ? "Hide" : "Show"} the ${name}${keys}`;
  }
}

/**
 * The widest bar that fits the room the bar has.
 *
 * `styles.css` defines what each step hides. Measured rather than guessed: the
 * groups are `flex: none`, so their widths are the content widths, and the only
 * unknowns are the labels a step already hid. Five reads on a panel change is a
 * fair price for "it never overflows at any window size".
 *
 * The room is the bar's own laid-out width, read once. It used to be recomputed
 * as "window minus both tracks minus the folded tabs minus the insets", a second
 * copy of an expression `styles.css` already carries — and the copy was wrong
 * once, which is how the bar came to overflow in embed mode. The element knows
 * its own width in both layouts, including the narrow one where the bar is inset
 * past two tabs.
 */
const BAR_FIT_STEPS = ["full", "tight", "narrow", "mini", "micro"];
function applyBarFit() {
  const room = ui.bar.getBoundingClientRect().width;
  for (const fit of BAR_FIT_STEPS) {
    ui.bar.dataset.fit = fit;
    const needed = ui.barLeft.getBoundingClientRect().width + ui.barRight.getBoundingClientRect().width + 12;
    if (needed <= room) return;
  }
  // Nothing fits: the narrowest step stays, and `.bar` is allowed to clip rather
  // than to overlap the tabs. A window this narrow cannot draw a canvas anyway.
}

function setPanelWidth(side, width, { remember = true } = {}) {
  withPanelGeometry(() => {
    panels[side].width = clampPanel(side, width, { panels, windowWidth: window.innerWidth });
  });
  if (remember) savePanels();
}

/**
 * Open or close one panel, from its header control or its edge tab.
 *
 * On a phone opening one sheet closes the other, because there is room for one;
 * `toggleOpen` in `layout.mjs` owns that rule.
 */
function togglePanel(side) {
  withPanelGeometry(() => {
    const flags = toggleOpen(panels, side, layout);
    panels.left.open = flags.left;
    panels.right.open = flags.right;
  });
  savePanels();
}

/**
 * Put focus on whichever control is still on screen.
 *
 * Closing a panel hides the header the button lives in, so the click would land
 * focus on nothing and the next Tab would start from the top of the document.
 */
function focusPanelControl(side) {
  const target = panels[side].open
    ? (side === "left" ? ui.toggleLeft : ui.toggleRight)
    : (side === "left" ? ui.edgeLeft : ui.edgeRight);
  target.focus();
}

/**
 * A panel edge, dragged.
 *
 * Pointer capture is what makes this feel like an edge instead of a 6px strip:
 * the pointer is free to leave the divider, and the width still follows it. The
 * keyboard gets the same two keys the divider's `separator` role implies, so the
 * layout is not mouse-only.
 */
function initDivider(side, element) {
  const outward = side === "left" ? 1 : -1; // which way grows this panel
  let dragging = null;

  element.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    dragging = { pointerId: event.pointerId, startX: event.clientX, startWidth: panels[side].width };
    capturePointer(element, event.pointerId);
    element.classList.add("dragging");
    event.preventDefault();
  });

  element.addEventListener("pointermove", (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return;
    setPanelWidth(side, dragging.startWidth + (event.clientX - dragging.startX) * outward, { remember: false });
  });

  const end = (event) => {
    if (!dragging || event.pointerId !== dragging.pointerId) return;
    dragging = null;
    element.classList.remove("dragging");
    try { element.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    savePanels();
  };
  element.addEventListener("pointerup", end);
  element.addEventListener("pointercancel", end);

  element.addEventListener("dblclick", () => setPanelWidth(side, PANEL_DEFAULT[side]));

  element.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 40 : 8;
    if (event.key === "ArrowLeft") setPanelWidth(side, panels[side].width - step * outward);
    else if (event.key === "ArrowRight") setPanelWidth(side, panels[side].width + step * outward);
    else return;
    event.preventDefault();
    // And it stops here. The canvas nudges the selected element on the same two
    // keys, so a resize keypress that was allowed to bubble resized a panel *and*
    // committed a one-pixel move — a write from a gesture that is supposed to
    // touch nothing but chrome.
    event.stopPropagation();
  });
}

/**
 * Fold both panels and close the more sheet — what a tap on the scrim means.
 *
 * The scrim covers the canvas while a sheet is open, so this is the gesture that
 * does not also change the selection: a tap meant to dismiss a panel must not
 * reach the design underneath it.
 */
function closeOverlays() {
  let closed = false;
  withPanelGeometry(() => {
    for (const side of ["left", "right"]) {
      if (panels[side].open) {
        panels[side].open = false;
        closed = true;
      }
    }
  });
  if (closed) savePanels();
  closeMore();
}

function wirePanels() {
  syncMode();
  loadPanels();
  applyPanels();
  initDivider("left", ui.dividerLeft);
  initDivider("right", ui.dividerRight);
  const flip = (side) => {
    togglePanel(side);
    focusPanelControl(side);
  };
  ui.toggleLeft.addEventListener("click", () => flip("left"));
  ui.toggleRight.addEventListener("click", () => flip("right"));
  for (const [side, edge] of [["left", ui.edgeLeft], ["right", ui.edgeRight]]) {
    edge.addEventListener("click", () => flip(side));
  }
  ui.scrim.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    closeOverlays();
  });
  // A window that crosses the narrow width swaps the layout; one that stays wide
  // may still have squeezed a panel. Both go through the geometry path, so the
  // drawing does not slide sideways with the viewport edge.
  window.addEventListener("resize", () => {
    const flipped = syncMode();
    if (flipped) withPanelGeometry(clampWidthsToWindow);
    else if (layout === "wide") reclampPanels();
    else applyPanels();
  });
  // Touch and mouse can arrive on the same machine — a tablet with a keyboard,
  // a laptop with a touchscreen — so the targets follow the pointer, not the page.
  TOUCH_QUERY.addEventListener("change", () => {
    syncMode();
    applyPanels();
  });
}

// -- load and mount ----------------------------------------------------------

async function loadDocument({ keepCamera = false } = {}) {
  const [stateResponse, fileResponse] = await Promise.all([api("state"), api("file")]);
  if (fileResponse.status !== 200) {
    toast(`Cannot read the file: ${fileResponse.status}`, "refused");
    return;
  }
  state.file = stateResponse.payload?.file ?? state.file;
  state.path = stateResponse.payload?.path ?? state.path;
  state.readOnly = Boolean(stateResponse.payload?.readOnly);
  state.readOnlyReason = stateResponse.payload?.readOnlyReason ?? "";
  state.canUndo = Boolean(stateResponse.payload?.canUndo);
  state.canRedo = Boolean(stateResponse.payload?.canRedo);
  state.text = fileResponse.payload;
  state.revision = fileResponse.revision ?? stateResponse.payload?.revision ?? "";

  document.title = `${state.file} — JustSkill Design`;

  mountAll();
  if (!keepCamera) fitAll();
  buildTree();
  renderChrome();
  // The host's `@` menu and its paste recognition are only as current as this
  // post: both writers (canvas and agent) land here, so a file the agent just
  // edited re-publishes its elements instead of leaving the menu stale.
  postElements();
}

/**
 * The geometric findings, in the shape the drawer already renders.
 *
 * The service sends the file text and its metadata, never a document tree, so
 * the browser is the one that decides what the file means. This check is pure,
 * so it runs here on the same parse the canvas renders — the arithmetic and the
 * drawing cannot disagree about what the file says.
 *
 * It is deliberately the only validator family the drawer shows. The rest of the
 * report belongs to `node design.mjs validate`, which is where a writer reads it.
 */
function geometryDiagnostics(doc) {
  const { tokens } = collectTokens(doc);
  return lintGeometry(doc, tokens).map((entry) => ({
    severity: entry.severity,
    code: entry.code,
    message: entry.message,
    target: entry.target,
    path: entry.path,
    hint: entry.hint,
  }));
}

/**
 * Contrast, as the drawer wants it.
 *
 * Contrast is in the drawer because of what the count on the Problems button
 * means. It is read as "this file has this many problems", and the canvas is the
 * only place a reader sees the drawing they are being told about. A file the
 * canvas called clean and `design.mjs validate` called 22 warnings is the canvas
 * lying by omission — the same disagreement between two readers of one result that
 * the `add` receipt used to have.
 *
 * The rest of `validateDesign` is deliberately not run. Structure and property
 * findings are about the file's shape, not the drawing, and a file being edited is
 * allowed to be half-written; 43 rows of `structure/missing-id` in a layout tool is
 * noise that buries the layout. `design.mjs validate` is the full report, and it is
 * the one the write funnel consults.
 */
function contrastDiagnostics(doc) {
  const { tokens } = collectTokens(doc);
  return lintContrast(doc, tokens).map((entry) => ({
    severity: entry.severity ?? "warning",
    code: entry.code,
    message: entry.message,
    target: entry.target,
    path: entry.path,
    hint: entry.hint,
  }));
}

/**
 * The box an absolutely positioned element is really laid out against.
 *
 * A child in flow is laid out by its parent, so the parent is the box to compare
 * it with. An absolutely positioned child is not: it resolves against its nearest
 * positioned ancestor, and a static parent in between is not that box. Comparing
 * with it reported boxes as leaving a parent they were never inside — and the
 * arithmetic pass in `lib/geometry.mjs` applies the same rule, so both passes name
 * the same box and the merge can still collapse them.
 *
 * A page counts, the same way it does there, because a page may not be positioned.
 */
function containingBlockOf(element) {
  let node = element.parentElement;
  while (node) {
    const position = getComputedStyle(node).position;
    if ((position && position !== "static") || node.getAttribute?.("data-type") === "page") return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * What the browser can prove and the arithmetic cannot.
 *
 * `lib/geometry.mjs` works on the file, so it is blind to anything that needs a
 * measurement: a run of text, the intrinsic size of an image. Here the page is
 * mounted, so every one of those has a real box. This pass reads them.
 *
 * Three traps, each one a way to report something untrue:
 *
 *   - **Zoom.** `applyCamera` puts `transform: scale(zoom)` on `ui.canvas`, so
 *     every rectangle is in screen pixels. Both rectangles are scaled the same way,
 *     so the comparison itself does not care — but the numbers in the message do, so
 *     everything is divided back to CSS pixels first.
 *   - **A repeated id.** A file can carry the same `data-id` twice — that is a
 *     validation error, and the canvas goes read-only for it, but the pages still
 *     mount and an op could not tell the two apart. A finding about one of them
 *     would name an element the writer cannot address, so a repeated id is skipped.
 *   - **Sub-pixel layout.** A fraction of a pixel of overhang is rounding, not a
 *     defect. `lib/geometry.mjs` holds the tolerance.
 */
function measuredGeometryDiagnostics() {
  const zoom = state.camera.zoom || 1;
  const mounted = [];
  const counts = new Map();

  for (const host of ui.canvas.querySelectorAll(".page-box .page-host")) {
    const root = host.shadowRoot;
    if (!root) continue;
    for (const element of root.querySelectorAll("[data-id]")) {
      const id = element.getAttribute("data-id");
      counts.set(id, (counts.get(id) || 0) + 1);
      mounted.push([element, id]);
    }
  }

  const worstByParent = new Map();
  for (const [element, id] of mounted) {
    if (counts.get(id) > 1) continue;
    // A turned box has no axis-aligned answer: its painted rect is the bounding
    // box, not the box. Saying anything about it would be a guess dressed as a
    // measurement, so this pass says nothing — the same abstention
    // `lib/geometry.mjs` makes for the arithmetic one.
    if (rotationOfElement(element) !== 0) continue;
    // Which box this element is measured against. A positioned element is the one
    // case where the parent is the wrong answer; for everything else it is right,
    // and it is also the element the finding has to name.
    const selfStyle = getComputedStyle(element);
    const parent = selfStyle.position === "absolute"
      ? containingBlockOf(element)
      : element.parentElement?.closest?.("[data-id]") ?? null;
    if (!parent) continue;

    const self = element.getBoundingClientRect();
    if (self.width < 1 || self.height < 1) continue;
    const outer = parent.getBoundingClientRect();
    if (outer.width < 1 || outer.height < 1) continue;

    // Back to CSS pixels, where `getComputedStyle` also lives.
    const style = getComputedStyle(parent);
    const num = (value) => parseFloat(value) || 0;
    const padLeft = num(style.paddingLeft) + num(style.borderLeftWidth);
    const padTop = num(style.paddingTop) + num(style.borderTopWidth);
    const contentW = outer.width / zoom - padLeft - num(style.paddingRight) - num(style.borderRightWidth);
    const contentH = outer.height / zoom - padTop - num(style.paddingBottom) - num(style.borderBottomWidth);

    const left = (self.left - outer.left) / zoom - padLeft;
    const top = (self.top - outer.top) / zoom - padTop;
    const width = self.width / zoom;
    const height = self.height / zoom;

    const clipped = ["hidden", "auto", "scroll"].includes(style.overflow);
    const measured = overhangOf(
      { left, top, width, height },
      { width: contentW, height: contentH },
      { positioned: selfStyle.position === "absolute", clips: clipped },
    );
    if (!measured) continue;
    const { over, code } = measured;

    const parentId = parent.getAttribute("data-id");

    // Who the finding is about, and how many of them to emit.
    //
    // `geometry/absolute-outside` is about the node that is out of place, so it
    // is reported per node, exactly as `lib/geometry.mjs` reports it. The other
    // two are about the frame that is too small: a row of three children that do
    // not fit produces the same fact three times, and three copies of one fact is
    // how a report stops being read. One per frame is also what the writer has to
    // change, and it is what the arithmetic pass names, so the two passes
    // describe the same defect the same way and the merge can collapse them.
    const aboutChild = code === "geometry/absolute-outside";
    const key = aboutChild ? `${code}|${id}` : `${code}|${parentId}`;
    const previous = worstByParent.get(key);
    if (previous && previous.over >= over) continue;
    worstByParent.set(key, {
      severity: "warning",
      code,
      target: aboutChild ? id : parentId,
      over,
      message: code === "geometry/absolute-outside"
        ? `A positioned child ${Math.round(width)}x${Math.round(height)} at (${Math.round(left)}, ${Math.round(top)}) is not fully inside this box's content area of ${Math.round(contentW)}x${Math.round(contentH)}`
        : code === "geometry/clipped"
          ? `A child overhangs this box's content area of ${Math.round(contentW)}x${Math.round(contentH)} by ${Math.round(over)}px, and the box hides the rest`
          : `A child overhangs this box's content area of ${Math.round(contentW)}x${Math.round(contentH)} by ${Math.round(over)}px`,
      hint: `measured on the canvas: the widest child is ${Math.round(width)}x${Math.round(height)}, so this is the box the browser drew, not an estimate`,
    });
  }
  return [...worstByParent.values()].map(({ over, ...entry }) => entry);
}

/**
 * The arithmetic findings, with the measured ones given precedence.
 *
 * Both passes can name the same element and the same code. The measured one
 * carries the box the browser actually drew, so it is the one worth reading.
 *
 * The per-code limit is applied **after** the merge, because the merge is where
 * the findings the reader will see are finally assembled. `lintGeometry` keeps the
 * limit on its own half, and the measured half can add more of a code the
 * arithmetic half never saw at all — 25 frames whose text overflows are invisible
 * to the arithmetic and 25 rows in the drawer is exactly the report §6 promises
 * not to hand anyone.
 */
function mergeGeometry(arithmetic, measured) {
  const measuredKeys = new Set(measured.map((entry) => `${entry.code}|${entry.target}`));
  const merged = [
    ...arithmetic.filter((entry) => !measuredKeys.has(`${entry.code}|${entry.target}`)),
    ...measured,
  ];
  const counts = new Map();
  return merged.filter((entry) => {
    const seen = counts.get(entry.code) || 0;
    counts.set(entry.code, seen + 1);
    return seen < MAX_REPORTED_PER_CODE;
  });
}

function recomputeDiagnostics() {
  if (!state.doc) return;
  const arithmetic = geometryDiagnostics(state.doc);
  state.diagnostics = [
    ...(state.doc.diagnostics ?? []),
    ...mergeGeometry(arithmetic, measuredGeometryDiagnostics()),
    ...contrastDiagnostics(state.doc),
  ];
  // `renderProblems` writes the badge as well as the list, so the two cannot
  // disagree. The badge used to be written only by `renderChrome`, which runs
  // before the measured pass finishes: the drawer filled in and the badge went on
  // showing the arithmetic count.
  renderProblems();
}

/**
 * Wait until the mounted pages can be measured.
 *
 * Text laid out in a fallback family is a different width, and an image with no
 * bytes yet is 0x0. A box measured before either arrives is a box the reader never
 * sees, reported as overflow that is not there. Fonts first, then the images that
 * are still loading.
 *
 * The images are given a deadline. An image that never answers — a host that
 * accepts the connection and then says nothing — must not leave the drawer
 * showing a half-finished report for the rest of the session. Two seconds is
 * longer than a local file takes and shorter than a reader's patience; an image
 * that misses it is measured as it stands, and the next mount measures it again.
 */
const IMAGE_WAIT_MS = 2000;

function layoutSettled() {
  const fonts = typeof document.fonts?.ready?.then === "function" ? document.fonts.ready : Promise.resolve();
  return fonts.then(() => {
    const pending = [];
    for (const host of ui.canvas.querySelectorAll(".page-box .page-host")) {
      for (const image of host.shadowRoot?.querySelectorAll("img") ?? []) {
        if (image.complete) continue;
        pending.push(
          new Promise((resolve) => {
            const done = () => resolve();
            image.addEventListener("load", done, { once: true });
            image.addEventListener("error", done, { once: true });
          }),
        );
      }
    }
    if (pending.length === 0) return undefined;
    return Promise.race([
      Promise.all(pending),
      new Promise((resolve) => setTimeout(resolve, IMAGE_WAIT_MS)),
    ]);
  });
}

function mountAll() {
  const started = performance.now();
  const generation = ++mountGeneration;
  state.doc = parse(state.text);
  state.model = renderModel(state.doc);
  // The parser's syntax findings, plus what the layout arithmetic can prove.
  // The parser's syntax findings, plus what the file itself can be held to. The
  // measured pass adds the rest once the page has settled.
  state.diagnostics = [
    ...(state.doc.diagnostics ?? []),
    ...geometryDiagnostics(state.doc),
    ...contrastDiagnostics(state.doc),
  ];
  state.boxes = new Map();
  const positions = arrangePages(state.model.pages, { gap: 48, perRow: 4 });
  state.model.pages.forEach((page, index) => {
    const position = positions[index] ?? { x: 0, y: 0 };
    const declaredHeight = parseFloat(page.height) || 0;
    state.boxes.set(page.id, {
      position,
      width: parseFloat(page.width) || 390,
      // The content decides, unless the page declares a height. The number here
      // is provisional and `measurePageBoxes` replaces it before the camera
      // fits the view.
      height: declaredHeight || 844,
      declaredHeight,
    });
  });

  applyWebfonts();

  ui.canvas.textContent = "";
  for (const page of state.model.pages) {
    ui.canvas.appendChild(buildPageBox(page));
  }
  measurePageBoxes();
  applyCamera();
  drawOverlay();
  renderProblems();

  // The measured pass has to wait until the page has settled. Text laid out in a
  // fallback family is a different width, and an image with no bytes yet is 0x0; a
  // box measured before either arrives is a box the reader never sees, reported as
  // overflow that is not there. The arithmetic pass above needs no waiting, so the
  // drawer is never empty while this runs.
  //
  // It runs once per mount. A later change — a resize, an edit, a font that
  // arrives after its deadline — is measured by the next mount, not by this one.
  layoutSettled().then(() => {
    // A newer mount has already replaced this one; its own pass will run.
    if (generation !== mountGeneration) return;
    recomputeDiagnostics();
  });

  const ms = Math.round(performance.now() - started);
  ui.revision.textContent = `${state.revision} · ${ms}ms`;
  // The same revision and the same read-only warning, in the sheet the bar hands
  // its identity rows to on a phone. One write, two places that read it.
  ui.moreRevision.textContent = ui.revision.textContent;
  ui.readonly.hidden = !state.readOnly;
  ui.moreReadonly.hidden = !state.readOnly;
  if (state.readOnly) {
    ui.readonly.title = state.readOnlyReason;
    ui.moreReadonly.title = state.readOnlyReason;
  }
  // Ops need a document to apply to, so a file that does not parse can only be repaired
  // by writing its text back. That is the one thing `/api/save` is for, and this button
  // is the only client that calls it.
  document.getElementById("fix-text").hidden = !state.readOnly;
}

/**
 * Ask for the same fonts `export` declares.
 *
 * A design that wraps differently on the canvas than in the deliverable is a
 * design the author approved without seeing. The canvas cannot inline a font, so
 * it requests the same stylesheets the deliverable will, and a machine with no
 * network falls back exactly as the deliverable would.
 */
function applyWebfonts() {
  for (const link of document.querySelectorAll("link[data-canvas-font]")) link.remove();
  // One request per family for the whole file. One per PAGE is a request per
  // page for the same family — ten stylesheets for two families, and the same
  // face declared more than once.
  const hrefs = new Set(webfontLinks(state.model));
  for (const href of hrefs) {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.canvasFont = "";
    document.head.appendChild(link);
  }
}

function buildPageBox(page) {
  const box = state.boxes.get(page.id);
  const element = document.createElement("div");
  element.className = "page-box";
  element.dataset.pageId = page.id;
  element.style.left = `${box.position.x}px`;
  element.style.top = `${box.position.y}px`;
  element.style.width = `${box.width}px`;
  // A page that declares no height is as tall as its content. Pinning it to a
  // guessed 844 is how a page gets a scrollbar in the file and a hard cut on the
  // canvas, with the bottom third of the design simply not drawn.
  if (box.declaredHeight) element.style.height = `${box.declaredHeight}px`;

  // The paper is the page's own shape. A page can round its own corners — a card
  // artboard is a 24px card, not a screen — and the paper sits behind
  // it: a paper with the chrome's own 10px radius under a 24px page shows a white
  // crescent in every corner, a shape the page never drew. The page's radius
  // reaches the paper and the clip, so a page that declares a height is cut at
  // its own shape and not at the paper's.
  const pageRadius = pagePaperRadius(page, state.model.tokens);
  if (pageRadius) element.style.borderRadius = pageRadius;

  const label = document.createElement("div");
  label.className = "page-label";
  label.textContent = page.name;
  element.appendChild(label);

  const host = document.createElement("div");
  host.className = "page-host";
  host.style.width = "100%";
  host.style.height = box.declaredHeight ? "100%" : "auto";
  host.style.overflow = box.declaredHeight ? "hidden" : "visible";
  host.style.borderRadius = pageRadius || "9px";
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  // `canvasMountCss` is the file's rules plus the one rule the canvas owns: a
  // page's outer margin is the document flow's business, and on the canvas the
  // paper is exactly the page. See that function for what goes wrong without it.
  style.textContent = canvasMountCss(state.model);
  root.appendChild(style);

  // The mount IS the page: same tag, same declarations, same `data-id`. The
  // canvas used to mount the page's children into a plain block `<div>`, which
  // threw away `display:flex`, `align-items`, `gap`, `padding` and the
  // background in one go. Every child with no width of its own then filled the
  // page instead of hugging its content, and every padded child grew by its own
  // padding. The file said one thing; the canvas drew another.
  const mount = document.createElement("section");
  mount.setAttribute("data-id", page.id);
  mount.setAttribute("data-type", "page");
  mount.setAttribute("data-name", page.name);
  mount.style.cssText = styleStringOf(page.declarations);
  mount.innerHTML = page.markup;
  root.appendChild(mount);
  element.appendChild(host);

  return element;
}

/** The height a page takes on the canvas: its own, or what its content needs. */
function measurePageBoxes() {
  for (const page of state.model.pages) {
    const box = state.boxes.get(page.id);
    if (!box || box.declaredHeight) continue;
    const host = ui.canvas.querySelector(`.page-box[data-page-id="${CSS.escape(page.id)}"] .page-host`);
    const mount = host?.shadowRoot?.querySelector("section[data-type=\"page\"]");
    if (!mount) continue;
    const height = mount.getBoundingClientRect().height;
    if (Number.isFinite(height) && height > 0) box.height = height;
  }
}

// -- mapping a click back to a data-id --------------------------------------

/** The nearest ancestor-or-self that carries a `data-id`. */
function addressOf(node) {
  let current = node;
  while (current && current.nodeType === 1) {
    const id = current.getAttribute?.("data-id");
    if (id) return { id, element: current };
    current = current.parentNode;
  }
  return null;
}

/**
 * What a canvas event is over, and *which page* it is over.
 *
 * The page is not decoration. The canvas mounts every page of the document, and a
 * page is a separate shadow root, so an id names one element *per page it appears
 * in* — the same id in two artboards is two mounts, and a lookup that does not say
 * which artboard to look in answers with the one somewhere else on the canvas.
 * The composed path knows: the page box is in it, after the element.
 */
function targetFromEvent(event) {
  const path = event.composedPath ? event.composedPath() : [];
  const pageBox = path.find((entry) => entry?.classList?.contains("page-box")) ?? null;
  const pageId = pageBox?.dataset.pageId ?? null;
  for (const entry of path) {
    if (entry?.nodeType !== 1) continue;
    if (entry === pageBox) {
      const pageNode = state.model.pages.find((p) => p.id === pageId)?.node;
      return pageNode ? { id: pageId, element: entry, kind: "page", pageId } : null;
    }
    if (entry.hasAttribute?.("data-id")) {
      return { id: entry.getAttribute("data-id"), element: entry, kind: "element", pageId };
    }
  }
  return null;
}

/** The live shadow-root element for a data-id, so the overlay can measure it. */
function elementForId(id) {
  for (const host of ui.canvas.querySelectorAll("*")) {
    const root = host.shadowRoot;
    if (!root) continue;
    const found = root.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (found) return found;
  }
  const pageBox = ui.canvas.querySelector(`.page-box[data-page-id="${CSS.escape(id)}"]`);
  return pageBox ?? null;
}

// -- overlay -----------------------------------------------------------------

/**
 * The boxes on the canvas, in the order they are painted.
 *
 *   the selection   solid, the saturated blue, with the four resize handles
 *   the level       solid, the same two pixels, lighter, no handles — what the
 *                   pointer is standing on
 *   its children    dashed, one pixel — what a double-click steps into
 *   the one under the pointer   dashed, two pixels and brighter, so "what will I
 *                               get" is not a guess between two boxes that overlap
 *
 * Weight says what kind of box it is — a level, or a child of one — and the
 * colour says *which* level: the committed one or the one the pointer is standing
 * on. The other way round made the hover box thinner than the children it was
 * framing, which is backwards; `styles.css` carries the measurements.
 *
 * The level is drawn as a box of its own only when it is not already the
 * selection, because two borders on one element reads as a mistake.
 */
function drawOverlay() {
  ui.overlay.textContent = "";
  const rect = ui.viewport.getBoundingClientRect();

  if (state.selection) {
    // The page it was picked in, when that is known; otherwise the id is all
    // there is and the first match is the answer, as it always was.
    const element = (state.selectionPage ? elementInPage(state.selectionPage, state.selection) : null)
      ?? elementForId(state.selection);
    if (element) ui.overlay.appendChild(boxOver(element, rect, "outline", { handles: true, id: state.selection }));
  }

  const picture = hoverPicture();
  if (!picture) return;

  if (picture.levelId !== state.selection) {
    const element = elementInPage(picture.pageId, picture.levelId);
    if (element) ui.overlay.appendChild(boxOver(element, rect, "outline level", { id: picture.levelId }));
  }

  for (const child of picture.children) {
    const element = elementInPage(picture.pageId, child.id);
    if (!element) continue;
    const className = child.id === picture.underId ? "outline child under" : "outline child";
    ui.overlay.appendChild(boxOver(element, rect, className, { id: child.id }));
  }
}

/**
 * The angle, in degrees, that an element and its ancestors are turned by.
 *
 * The format writes a rotation as `transform: rotate(<deg>)` and nothing else, so
 * the inline style is the whole truth: no computed matrix to parse, no camera
 * scale to divide out, no transition to race. The chain stops at the page,
 * because a page cannot be rotated (`style/transform-on-page`).
 */
const INLINE_ROTATE = /rotate\(\s*(-?\d+(?:\.\d+)?)\s*deg\s*\)/;

function ownRotationOf(element) {
  const raw = element?.style?.transform;
  if (!raw) return 0;
  const match = INLINE_ROTATE.exec(raw);
  return match ? Number(match[1]) : 0;
}

function rotationOfElement(element) {
  let total = 0;
  for (let node = element; node; node = node.parentElement) {
    total += ownRotationOf(node);
    if (node.getAttribute?.("data-type") === "page") break;
  }
  return total;
}

/** Turn a vector by `-degrees`, which is how a screen delta becomes a local one. */
function unturn(dx, dy, degrees) {
  if (!degrees) return [dx, dy];
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [dx * cos + dy * sin, -dx * sin + dy * cos];
}

/**
 * A screen-space delta, expressed in the axes of the element's parent.
 *
 * `left` and `top` live in the parent's coordinate system, so a drag inside a
 * rotated card has to be unturned before it is written. The element's own
 * rotation is not part of this: turning a card does not change which way its
 * parent's axes point.
 */
function parentDelta(element, dx, dy) {
  return unturn(dx, dy, rotationOfElement(element) - ownRotationOf(element));
}

function boxOver(element, rect, className, { handles = false, id = null } = {}) {
  const box = element.getBoundingClientRect();
  const angle = rotationOfElement(element);
  const node = document.createElement("div");
  node.className = className;
  // Which element this box is around. Nothing reads it but a test and a
  // console; a box that cannot say what it is a box around is a box nobody can
  // debug.
  if (id) node.dataset.id = id;
  let width = box.width;
  let height = box.height;
  if (angle === 0) {
    node.style.left = `${box.left - rect.left}px`;
    node.style.top = `${box.top - rect.top}px`;
  } else {
    // A turned box has an axis-aligned bounding rect, which is bigger than the
    // box. Its centre is the same point either way, so the outline is drawn at
    // the element's real size around that centre and turned with it — otherwise
    // every tilted card would wear a box with four corners of air in it.
    const zoom = state.camera.zoom || 1;
    width = element.offsetWidth * zoom;
    height = element.offsetHeight * zoom;
    node.style.left = `${box.left - rect.left + box.width / 2 - width / 2}px`;
    node.style.top = `${box.top - rect.top + box.height / 2 - height / 2}px`;
    node.style.transform = `rotate(${angle}deg)`;
  }
  node.style.width = `${width}px`;
  node.style.height = `${height}px`;
  // At 10% a phone page is 39px wide and a card inside it is 32×15: four 9px
  // handles on that box cover the thing they are supposed to be grabbing, and a
  // corner drag at that size cannot be aimed anyway. The ring stays; the handles
  // wait until the box is big enough to have corners. A finger needs a bigger box
  // than a cursor before four corners stop overlapping each other.
  const cornerBox = isTouch() ? { width: 56, height: 48 } : { width: 32, height: 24 };
  if (width < cornerBox.width || height < cornerBox.height) node.classList.add("small");
  if (!handles) return node;
  for (const [hx, hy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const handle = document.createElement("div");
    handle.className = "handle";
    handle.dataset.handle = `${hx}${hy}`;
    handle.style.left = `${hx ? width : 0}px`;
    handle.style.top = `${hy ? height : 0}px`;
    node.appendChild(handle);
  }
  return node;
}

// -- chrome ------------------------------------------------------------------

function renderChrome() {
  ui.fileName.textContent = state.file;
  renderLayerTree();

  document.getElementById("undo").disabled = !state.canUndo || state.readOnly;
  document.getElementById("redo").disabled = !state.canRedo || state.readOnly;
  // A file that does not parse has nothing to export, and the service would answer 409.
  // A disabled button says so before the click.
  //
  // `Export` writes one page, so it needs a page to name. A selected element cannot name
  // one — a canvas shows every page at once, each a separate shadow root, so an id is not
  // unique — and the service's answer to a missing `page` is the first page, which is how
  // a canvas showing page four came to write page one. `Export all` asks nothing of the
  // selection.
  const page = selectedPage(state.model?.pages, state.selection, state.selectionPage);
  const exportButton = document.getElementById("export-page");
  exportButton.disabled = state.readOnly || !page;
  // A disabled button cannot be asked why, so its title carries the reason, and there
  // are two: a file that does not parse has nothing to export at all, while an
  // exportable file is only waiting for a page to be selected. "Select a page first" on
  // a file that cannot be exported is the one answer that would be wrong.
  exportButton.title = state.readOnly
    ? "The file does not parse, so there is nothing to export."
    : page
      ? `Write ${page.name} as a standalone HTML file`
      : "Select a page first — its row in the Layers panel, or its label on the canvas";
  document.getElementById("export-all").disabled = state.readOnly;

  // The more sheet repeats four of these controls. One state, written to both
  // homes, so a phone cannot show an enabled Undo above a disabled one.
  ui.moreFile.textContent = state.file;
  ui.moreUndo.disabled = !state.canUndo || state.readOnly;
  ui.moreRedo.disabled = !state.canRedo || state.readOnly;
  ui.moreExportPage.disabled = exportButton.disabled;
  ui.moreExportPage.title = exportButton.title;
  ui.moreExportAll.disabled = state.readOnly;

  renderProblems();
  renderInspector();
}

// -- the layer tree ----------------------------------------------------------

/**
 * Rebuild the nested tree from the model.
 *
 * Called when the document changes, not when the selection does: `pageTree()`
 * walks every element of every page, and doing that on each selection change
 * (which the first version of this panel did, at more than ten times the data)
 * is a walk whose result nobody edited.
 */
function buildTree() {
  state.tree = state.model ? pageRoots(state.model.pages, (page) => pageTree(page.node)) : [];
}

/**
 * The two buttons in the Layers header.
 *
 * They are the standing intent — "everything open" or "everything closed" — not
 * a loop over the rows that are open right now. That is what makes them O(1) on
 * a file with three thousand rows, and what makes an expanded branch survive:
 * the exceptions a person made with a chevron stay exceptions.
 */
ui.treeExpand.addEventListener("click", () => {
  expandAll(state.treeView);
  renderLayerTree();
});

ui.treeCollapse.addEventListener("click", () => {
  collapseAll(state.treeView);
  renderLayerTree();
});

/** id -> <li>, rebuilt with the tree, so focus and scrolling need no selector. */
let treeRows = new Map();

function renderLayerTree() {
  const hadFocus = ui.layerTree.contains(document.activeElement);
  // A row selected from the canvas has to be reachable — a selection hidden
  // inside a closed ancestor looks like a panel that lost it. Opened on a
  // *change* of selection, and on an explicit `expand` from the canvas, but not
  // on every render: doing that re-opened an ancestor the user had just
  // collapsed, because the chevron's own click renders the tree it folded, and
  // the chevron became a control that did nothing.
  const pending = state.expandRow;
  if (state.selection && (pending || state.selection !== state.lastSelection)) {
    openPath(state.tree, state.selection, state.treeView);
  }
  state.lastSelection = state.selection;
  state.expandRow = false;

  ui.layerTree.textContent = "";
  treeRows = new Map();

  if (state.tree.length === 0) {
    const empty = document.createElement("li");
    empty.className = "tree-empty";
    empty.textContent = state.model ? "No pages." : "Loading…";
    ui.layerTree.appendChild(empty);
    return;
  }

  const visible = visibleNodes(state.tree, state.treeView);
  // Roving tabindex: exactly one row carries the tab stop, and it is the row the
  // arrow keys are standing on.
  if (!state.treeFocus || !visible.some((node) => node.id === state.treeFocus)) {
    state.treeFocus = state.selection && visible.some((node) => node.id === state.selection)
      ? state.selection
      : visible[0]?.id ?? null;
  }

  // Rendered by recursing from the roots, not by walking the flat visible list:
  // the list contains a node *and* its descendants, so drawing from it would
  // draw every subtree once for the node and once for each of its ancestors.
  appendTreeItems(ui.layerTree, state.tree);

  const selected = state.selection ? treeRows.get(state.selection) : null;
  if (selected && (pending || state.revealedFor !== state.selection)) {
    state.revealedFor = state.selection;
    selected.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  // Focus is only taken back if the tree had it: after an edit the canvas
  // re-renders, and stealing focus out of an inspector field mid-typing would
  // close the field the user is working in.
  if (hadFocus && state.treeFocus) treeRows.get(state.treeFocus)?.focus({ preventScroll: true });
}

/**
 * Append a list of nodes, and the children of the ones that are open.
 *
 * The rows are a real nesting — a `<ul>` inside the `<li>` it belongs to — not
 * the flat list with `padding-left: depth * 13px` this panel used to draw. A flat
 * list looks the same and cannot be collapsed, and collapse is the reason the
 * panel exists.
 */
function appendTreeItems(list, nodes) {
  for (const node of nodes) {
    const open = isOpen(node, state.treeView);
    const item = document.createElement("li");
    item.className = "tree-item";
    item.setAttribute("role", "treeitem");
    item.setAttribute("aria-level", String(node.depth + 1));
    item.setAttribute("aria-selected", String(state.selection === node.id));
    if (hasChildren(node)) item.setAttribute("aria-expanded", String(open));
    if (node.hidden) item.dataset.hidden = "true";
    item.dataset.nodeId = node.id;
    item.tabIndex = state.treeFocus === node.id ? 0 : -1;
    item.appendChild(treeRow(node));

    if (open) {
      const children = document.createElement("ul");
      children.className = "tree-children";
      // A `treeitem`'s children are a group, not a list: the role is what makes
      // the nesting legible to anything that reads the tree rather than sees it.
      children.setAttribute("role", "group");
      appendTreeItems(children, node.children);
      item.appendChild(children);
    }

    treeRows.set(node.id, item);
    list.appendChild(item);
  }
}

function treeRow(node) {
  const row = document.createElement("div");
  row.className = "tree-row";

  // The chevron is decorative: the state it shows is `aria-expanded` on the
  // item, which is what the keyboard and the screen reader read.
  const chevron = document.createElement("span");
  if (hasChildren(node)) chevron.className = "chevron";
  else chevron.className = "chevron leaf";
  chevron.setAttribute("aria-hidden", "true");
  row.appendChild(chevron);

  const label = document.createElement("span");
  label.className = "tree-label";
  label.textContent = node.name || node.id || `(${node.tag})`;
  row.appendChild(label);

  const type = document.createElement("span");
  type.className = "tree-type";
  type.textContent = node.type ?? node.tag;
  row.appendChild(type);

  if (node.kind === "page") {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = pageBadge(node);
    row.appendChild(badge);
  }
  return row;
}

function pageBadge(node) {
  const box = state.boxes.get(node.id);
  return box ? `${box.width}×${Math.round(box.height)}` : "";
}

/**
 * The nodes from a page down to `id`, or an empty list if it is not in the tree.
 *
 * One walk, because everything the pointer needs is a *chain*: which rung to
 * stand on, which child is under the pointer, and what a click would select are
 * three readings of the same chain.
 */
function pathNodesOf(id, pageId = null) {
  // Scoped to a page when the caller knows one, because a chain found in the
  // wrong page is a chain of the wrong elements.
  const root = pageId ? state.tree.filter((node) => node.id === pageId) : state.tree;
  const trail = [];
  const descend = (nodes) => {
    for (const node of nodes) {
      trail.push(node);
      if (node.id === id) return true;
      if (descend(node.children)) return true;
      trail.pop();
    }
    return false;
  };
  return descend(root) ? [...trail] : [];
}

function treeNodeFor(id) {
  const path = pathNodesOf(id);
  return path.length > 0 ? path[path.length - 1] : null;
}

/**
 * The element for `id`, inside the page it belongs to.
 *
 * Ids are unique in the file, but the canvas mounts every page of it, so the same
 * id can be on screen more than once when a file carries a duplicate. A lookup that
 * does not say *which page* can answer with the element in a different artboard,
 * and the box is then drawn around something off screen. Scoping the search to the
 * page the pointer is in is what keeps the boxes on the thing they name.
 */
function elementInPage(pageId, id) {
  const pageBox = ui.canvas.querySelector(`.page-box[data-page-id="${CSS.escape(pageId)}"]`);
  if (!pageBox) return null;
  if (id === pageId) return pageBox;
  for (const host of pageBox.querySelectorAll("*")) {
    const root = host.shadowRoot;
    if (!root) continue;
    const found = root.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (found) return found;
  }
  return null;
}

/**
 * What the pointer is offering: the level it is standing on, and the children
 * of that level — one of which a click will select.
 *
 * A finger has no hover, so on touch the last thing pressed is what the pointer
 * is standing on: the selection. Without this the canvas showed one box with
 * handles after a tap and nothing else, and the dashed boxes that say "a second
 * tap goes in here" never appeared — the rung model's whole vocabulary was
 * invisible on the device it was being used on.
 */
function hoverPicture() {
  const id = state.hovering ?? state.selection;
  if (!id) return null;
  const pageId = state.hovering !== null ? state.hoveringPage : state.selectionPage;
  const path = pathNodesOf(id, pageId);
  if (path.length === 0) return null;
  const rung = rungAt(path.map((node) => node.id), state.levelDepth);
  const level = path[rung.depth];
  return {
    pageId: path[0].id,
    levelId: rung.levelId,
    level,
    children: level.children ?? [],
    underId: rung.underId,
    insideChild: rung.insideChild,
  };
}

/**
 * The element a gesture would select.
 *
 * A plain press takes the **level** — the box the pointer is standing on, the
 * same one the solid hover box draws — so clicking anywhere inside a card picks
 * the card and the drag that may follow moves the card. Stepping into the card
 * is a deliberate second gesture: `drill` takes the child under the pointer.
 */
/**
 * Is this press the second of a double-click?
 *
 * The `dblclick` event cannot answer this: the press captures the pointer on the
 * viewport so a drag keeps receiving moves, and the spec sends `click` and
 * `dblclick` to the capture target — measured: the event arrives at the viewport
 * with no page in its composed path, so the element under the pointer is not in
 * it any more. Two presses close together in time and place are what a
 * double-click is, and here both are still measurable.
 *
 * The record is kept across presses rather than reset, so a third quick click
 * steps in again — each extra click goes one rung deeper, which is what the
 * gesture means everywhere else.
 */
const DRILL_INTERVAL_MS = 400;
const DRILL_SLOP_PX = 4;
let lastPress = null;

function isRepeatPress(event, id) {
  const now = performance.now();
  const repeat = lastPress !== null
    && lastPress.id === id
    && now - lastPress.time <= DRILL_INTERVAL_MS
    && Math.abs(event.clientX - lastPress.x) <= DRILL_SLOP_PX
    && Math.abs(event.clientY - lastPress.y) <= DRILL_SLOP_PX;
  lastPress = { id, x: event.clientX, y: event.clientY, time: now };
  return repeat;
}

function pressTarget(hoveredId, pageId = null, { drill = false } = {}) {
  const path = pathNodesOf(hoveredId, pageId);
  if (path.length === 0) return null;
  const rung = rungAt(path.map((node) => node.id), state.levelDepth);
  const index = drill && rung.insideChild ? rung.depth + 1 : rung.depth;
  return { pageId: path[0].id, node: path[index] };
}

function setHovering(id, pageId = null) {
  if (state.hovering === id && state.hoveringPage === pageId) return;
  state.hovering = id;
  state.hoveringPage = pageId;
  drawOverlay();
}

/** The page a tree row belongs to: the outermost row it sits in. */
function pageIdOfTreeRow(item) {
  let root = item;
  for (let el = item?.parentElement; el && el.id !== "layer-tree"; el = el.parentElement) {
    if (el.classList.contains("tree-item")) root = el;
  }
  return root?.dataset.nodeId ?? null;
}

/**
 * Nothing in the canvas is text to select while the canvas is being dragged.
 *
 * Two guards, because this event cannot do the whole job: `selectstart` does not
 * reach the viewport from inside a page's shadow root, so a listener here only
 * covers the chrome. The design's own text is covered by `.moving` — the page
 * hosts resolve their `user-select: auto` against the viewport's `none` — and by
 * cancelling the press itself in the drag branches. Scoped to a drag in progress:
 * outside one, selecting a string in a page still works the way it did.
 */
ui.viewport.addEventListener("selectstart", (event) => {
  if (drag || ui.viewport.classList.contains("panning")) event.preventDefault();
});

/**
 * The item a pointer event is really over.
 *
 * A child list is a `<ul>` inside the parent `<li>`, so the 13px indent band
 * beside a nested row belongs to the *parent's* item. Resolving `.tree-item`
 * alone therefore selected the parent when someone clicked just left of a child
 * — the canvas jumping to a different element than the one under the pointer —
 * and hover outlined the parent too. A row is what a row is; the band between
 * rows is nobody's, and does nothing.
 */
function rowItemOf(target) {
  return target?.closest?.(".tree-row")?.closest(".tree-item") ?? null;
}

/**
 * Rows are one delegated listener, not one per row.
 *
 * An imported design can be thousands of rows; two listeners each is a cost paid
 * on every render, and the row identity is already in `data-node-id`.
 */
ui.layerTree.addEventListener("mouseover", (event) => {
  const item = rowItemOf(event.target);
  setHovering(item?.dataset.nodeId ?? null, item ? pageIdOfTreeRow(item) : null);
});
ui.layerTree.addEventListener("mouseleave", () => setHovering(null));

ui.layerTree.addEventListener("click", (event) => {
  const item = rowItemOf(event.target);
  const id = item?.dataset.nodeId;
  if (!id) return;
  const node = treeNodeFor(id);
  if (!node) return;
  state.treeFocus = id;

  if (event.target.closest?.(".chevron") && hasChildren(node)) {
    // The chevron opens; it does not select. Selecting on the way to a chevron
    // is how a tree jumps the canvas to a different element than the one asked for.
    toggleNode(node, state.treeView);
    renderLayerTree();
    return;
  }
  item.focus({ preventScroll: true });
  select(id, { reveal: true, pageId: pageIdOfTreeRow(item) });
  // The second press inside the double-click window fits the page. The panel
  // re-renders on every selection — `renderChrome` rebuilds the rows — so the
  // browser's own `dblclick` lands wherever the row before it and the row after
  // it happen to meet, and two presses measured in place is the gesture that
  // survives the rebuild. Only a page row fits: its outermost row is itself, so
  // a row naming the page it sits in is an element and stays inert.
  if (isRepeatPress(event, id) && id === pageIdOfTreeRow(item)) fitPage(id, true);
});

/**
 * The keys the tree owns, and only those.
 *
 * The canvas already listens on `window` for the arrow keys — they nudge the
 * selected element one pixel, and that is a write to the file — so a key the
 * tree handles has to stop here. Declaring the set is what makes that true in
 * both directions: `⌘Z`, `Delete` and `Escape` still mean what they mean
 * everywhere else, and an arrow key pressed on a leaf, where the tree can do
 * nothing with it, is still an arrow key the tree consumed. Letting that one
 * fall through moved an element in the design by one pixel — a write nobody
 * asked for, from a keypress that looked inert.
 */
const TREE_KEYS = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "Enter", " "]);

ui.layerTree.addEventListener("keydown", (event) => {
  if (!TREE_KEYS.has(event.key)) return;
  event.preventDefault();
  event.stopPropagation();

  const visible = visibleNodes(state.tree, state.treeView);
  if (visible.length === 0) return;
  const at = Math.max(0, visible.findIndex((node) => node.id === state.treeFocus));
  const node = visible[at];
  const standOn = (next) => {
    state.treeFocus = next;
    renderLayerTree();
    treeRows.get(next)?.focus({ preventScroll: true });
  };

  switch (event.key) {
    case "ArrowDown": standOn(visible[Math.min(visible.length - 1, at + 1)].id); break;
    case "ArrowUp": standOn(visible[Math.max(0, at - 1)].id); break;
    case "ArrowRight":
      if (hasChildren(node) && !isOpen(node, state.treeView)) { toggleNode(node, state.treeView); renderLayerTree(); }
      else if (hasChildren(node)) standOn(visible[at + 1].id);
      break;
    case "ArrowLeft": {
      const path = pathTo(state.tree, node.id);
      if (hasChildren(node) && isOpen(node, state.treeView)) { toggleNode(node, state.treeView); renderLayerTree(); }
      else if (path.length > 1) standOn(path[path.length - 2]);
      break;
    }
    case "Home": standOn(visible[0].id); break;
    case "End": standOn(visible[visible.length - 1].id); break;
    case "Enter":
    case " ":
      select(node.id, { reveal: true, pageId: pageIdOfTreeRow(treeRows.get(node.id) ?? ui.layerTree) });
      break;
  }
});

/**
 * The count on the Problems button.
 *
 * It is a summary of the list beside it, so it is written wherever the list is.
 * Keeping it inside `renderChrome` meant the measured pass — which only redrew the
 * list — left a badge reading 2 above a drawer holding 7 rows.
 */
function renderProblemCount() {
  const errors = state.diagnostics.filter((d) => d.severity === "error").length;
  ui.problemCount.textContent = String(state.diagnostics.length);
  ui.problemCount.classList.toggle("has-errors", errors > 0);
  // The drawer's own subtitle: the same count, said in words. The button keeps
  // the number because a button is a shape you glance at; the sheet has room for
  // "2 errors · 1 warning".
  const warnings = state.diagnostics.length - errors;
  const parts = [];
  if (errors > 0) parts.push(`${errors} error${errors === 1 ? "" : "s"}`);
  if (warnings > 0) parts.push(`${warnings} warning${warnings === 1 ? "" : "s"}`);
  ui.problemSummary.textContent = parts.join(" · ");
}

function renderProblems() {
  renderProblemCount();
  ui.problemList.textContent = "";
  if (state.diagnostics.length === 0) {
    const row = document.createElement("div");
    row.className = "issue empty";
    row.textContent = "No problems. Every check passed on this file.";
    ui.problemList.appendChild(row);
    return;
  }
  for (const diagnostic of state.diagnostics) {
    const row = document.createElement("div");
    row.className = "issue";
    const sev = document.createElement("span");
    sev.className = `sev ${diagnostic.severity}`;
    sev.textContent = diagnostic.severity;
    const body = document.createElement("div");
    body.className = "issue-body";
    const code = document.createElement("span");
    code.className = "code";
    code.textContent = diagnostic.code;
    const message = document.createElement("p");
    message.className = "msg";
    message.textContent = diagnostic.message;
    body.appendChild(code);
    body.appendChild(message);
    if (diagnostic.hint) {
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = diagnostic.hint;
      body.appendChild(hint);
    }
    row.appendChild(sev);
    row.appendChild(body);
    if (diagnostic.target) {
      // A row that jumps to the element is a control, so the keyboard gets it
      // too: focusable, announced as a button, and Enter/Space do what a click
      // does. The ring it gets is the same one every other control has.
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      row.addEventListener("click", () => select(diagnostic.target, { reveal: true, expand: true }));
      row.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        row.click();
      });
    }
    ui.problemList.appendChild(row);
  }
}

// -- inspector ---------------------------------------------------------------

/**
 * The inspector: the selected element's own properties, in sections.
 *
 * Every row here edits one declaration of the selected element, and every edit
 * goes through `commit` — the same funnel the CLI writes through. There is no
 * second write path, so a value typed here is refused exactly when the CLI would
 * refuse it, and the refusal names the same reason.
 *
 * Only the properties the element actually carries are drawn. A property that is
 * not in the file is not a row: an empty field would be a promise that writing
 * it adds the declaration and an empty value is the same as no value, which is
 * not true of this format. (Adding a property is a separate feature.)
 */
function renderInspector() {
  ui.inspector.textContent = "";
  const id = state.selection;
  if (!id) {
    ui.selectionName.textContent = "Nothing selected";
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = pickVerb("Click an element on the canvas, or a row in the layer tree.", "Tap an element on the canvas, or a row in the layer tree.");
    ui.inspector.appendChild(empty);
    // The copy handshake is the way a change gets back to the agent, and an
    // empty inspector is exactly where a user has not heard of it yet.
    const copyHint = document.createElement("p");
    copyHint.className = "empty";
    copyHint.textContent = isTouch()
      ? "Select an element, then use Copy pointer to hand it to the agent."
      : "Select an element and press ⌘C (Ctrl+C on Windows/Linux) to copy a pointer to it for the agent.";
    ui.inspector.appendChild(copyHint);
    return;
  }
  const node = findNode(id);
  if (!node) {
    ui.selectionName.textContent = id;
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "This element is no longer in the file.";
    ui.inspector.appendChild(empty);
    return;
  }

  const name = getAttr(node, "data-name") || id;
  ui.selectionName.textContent = `${name}`;
  if (isTouch()) {
    // A finger has no ⌘C and no Delete key. The two controls replace both, and
    // the sentence that named the shortcut would be an instruction nobody can
    // follow.
    ui.inspector.appendChild(touchActions(id, name));
  } else {
    const copyHint = document.createElement("p");
    copyHint.className = "empty";
    copyHint.textContent = "Press ⌘C (Ctrl+C on Windows/Linux) to copy a pointer to this element for the agent.";
    ui.inspector.appendChild(copyHint);
  }
  ui.inspector.appendChild(identityBlock(id, node));

  const styleMap = styleMapOf(node);
  for (const section of groupedFields(styleMap.keys())) {
    ui.inspector.appendChild(sectionBlock(id, section, styleMap));
  }

  if (node.kind === "element" && ["p", "h1", "h2", "h3", "h4", "h5", "h6", "span"].includes(node.tag)) {
    ui.inspector.appendChild(contentBlock(id, node));
  }
}

/**
 * One sentence, two input methods.
 *
 * The chrome speaks in mouse words — "click", "press ⌘C" — because it grew up on
 * a desktop. A phone reader should not be told to click.
 *
 * @param {string} mouse the sentence for a pointer.
 * @param {string} finger the sentence for a finger.
 * @returns {string}
 */
function pickVerb(mouse, finger) {
  return isTouch() ? finger : mouse;
}

/**
 * Delete, armed by the first tap.
 *
 * A destructive button under a thumb needs one more step than a destructive key
 * under a hand: the keyboard has the whole row of keys between Delete and
 * everything else, and a phone has a fingertip that covers three controls. The
 * second tap within four seconds commits, and anything else disarms it.
 */
let armedDelete = null;

function disarmDelete() {
  if (armedDelete === null) return;
  clearTimeout(armedDelete.timer);
  armedDelete.button.textContent = "Delete";
  delete armedDelete.button.dataset.armed;
  armedDelete = null;
}

function armDelete(button, id) {
  disarmDelete();
  armedDelete = {
    id,
    button,
    timer: setTimeout(() => disarmDelete(), 4000),
  };
  button.dataset.armed = "true";
  button.textContent = "Delete again?";
}

/**
 * The two actions a finger cannot reach otherwise: hand the agent a pointer, and
 * remove an element.
 *
 * Both exist only in the touch layout. A mouse reader keeps the keys, and the
 * inspector stays a list of properties rather than a toolbar.
 */
function touchActions(id, name) {
  const row = document.createElement("div");
  row.className = "inspector-actions";

  const copy = document.createElement("button");
  copy.type = "button";
  copy.textContent = "Copy pointer";
  copy.title = "Copy the pointer to this element for the agent";
  copy.addEventListener("click", () => { void copyPointerForAgent(id, name); });

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "danger";
  remove.textContent = "Delete";
  remove.disabled = state.readOnly;
  remove.title = state.readOnly
    ? "The file is read only, so nothing can be removed"
    : "Remove this element from the file";
  remove.addEventListener("click", () => {
    if (armedDelete !== null && armedDelete.id === id) {
      disarmDelete();
      void commit([{ op: "remove", target: id }]);
      return;
    }
    armDelete(remove, id);
  });

  row.append(copy, remove);
  return row;
}

/**
 * A field the keyboard would cover.
 *
 * iOS overlays the keyboard instead of resizing the layout, so a field focused at
 * the bottom of a full-height inspector sits under the keyboard with nothing
 * scrolling to it: focused and invisible. Chrome on Android resizes the visual
 * viewport instead, which leaves the field visible only if the panel has already
 * scrolled — the same scroll answers both. The delay is the keyboard's animation;
 * measuring before it starts puts the field where the keyboard is about to be.
 */
ui.inspector.addEventListener("focusin", (event) => {
  const field = event.target;
  if (field === null || typeof field.tagName !== "string") return;
  if (!["INPUT", "TEXTAREA", "SELECT"].includes(field.tagName)) return;
  setTimeout(() => field.scrollIntoView({ block: "center" }), 250);
});

function sectionHead(id, label, folded) {
  const head = document.createElement("button");
  head.type = "button";
  head.className = "section-head";
  head.dataset.section = id;
  head.setAttribute("aria-expanded", String(!folded));
  head.textContent = label;
  return head;
}

function focusSectionHead(id) {
  ui.inspector.querySelector(`.section-head[data-section="${id}"]`)?.focus();
}

function identityBlock(id, node) {
  const identity = document.createElement("dl");
  identity.className = "attrs";
  for (const [label, value] of [
    ["data-id", id],
    ["data-type", getAttr(node, "data-type") ?? node.tag],
    ["tag", node.tag],
  ]) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value ?? "—";
    identity.appendChild(dt);
    identity.appendChild(dd);
  }
  return identity;
}

/**
 * One section: a heading that folds it, and a body of rows.
 *
 * Folding is remembered in `state.folded`, not in the DOM: the inspector is
 * rebuilt on every selection, and a `<details>` that closed itself again on the
 * next click would be a control that forgets what it was told.
 */
function sectionBlock(id, section, styleMap) {
  const wrap = document.createElement("div");
  wrap.className = "section";
  const folded = state.folded.has(section.id);
  if (folded) wrap.classList.add("folded");

  const head = sectionHead(section.id, section.label, folded);
  head.addEventListener("click", () => {
    if (state.folded.has(section.id)) state.folded.delete(section.id);
    else state.folded.add(section.id);
    renderInspector();
    // The rebuild replaced the button that was just pressed, so a keyboard user
    // would lose their place on every fold. The tree restores focus the same way.
    focusSectionHead(section.id);
  });
  wrap.appendChild(head);

  const body = document.createElement("div");
  body.className = "section-body";
  for (const row of section.rows) {
    const line = document.createElement("div");
    // A row holds one property or a pair. A lone property gets the whole row:
    // half a row is 105px in this panel, and a four-value `padding` does not fit
    // in it — the value was there, the field just cut it off. A pair still
    // shares the row, because the two numbers are read against each other.
    line.className = row.length === 1 ? "field-grid single" : "field-grid";
    for (const property of row) line.appendChild(buildField(id, property, styleMap.get(property)));
    body.appendChild(line);
  }
  wrap.appendChild(body);
  return wrap;
}

/**
 * The text of a text element, which is not a declaration and so is its own row.
 *
 * Foldable like any other section, under the id `content` — not `text`, which is
 * the Text section's id and would fold two different things with one click.
 */
function contentBlock(id, node) {
  const wrap = document.createElement("div");
  wrap.className = "section";
  const folded = state.folded.has("content");
  if (folded) wrap.classList.add("folded");

  const head = sectionHead("content", "Content", folded);
  head.addEventListener("click", () => {
    if (state.folded.has("content")) state.folded.delete("content");
    else state.folded.add("content");
    renderInspector();
    focusSectionHead("content");
  });
  wrap.appendChild(head);

  const body = document.createElement("div");
  body.className = "section-body";
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.textContent = "text";
  label.htmlFor = "field-content";
  field.appendChild(label);

  const input = document.createElement("input");
  input.type = "text";
  input.id = "field-content";
  input.value = (node.children ?? []).filter((child) => child.kind === "text").map((child) => child.value).join("");
  input.disabled = state.readOnly;
  input.addEventListener("change", () => {
    commit([{ op: "set", target: id, prop: "text", value: input.value }]);
  });
  field.appendChild(input);
  body.appendChild(field);
  wrap.appendChild(body);
  return wrap;
}

/**
 * One property, with the editor its grammar asks for.
 *
 * `controlFor` reads the property's declared kind out of `lib/table.mjs`; this
 * function is the only place that turns a kind into an element. The rule for
 * every branch is the same: never lose a value. A `select` that does not list the
 * current value gets the current value added to it, so an unusual spelling stays
 * visible and stays selectable instead of silently snapping to the first option.
 */
function buildField(id, property, value) {
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.textContent = property;
  label.title = hintFor(property);
  field.appendChild(label);

  const bare = String(value);
  const control = controlFor(property);

  if (control === "segmented" || control === "select") {
    const values = valuesFor(property);
    const options = values.includes(bare) ? values : [...values, bare];
    if (control === "segmented") {
      field.appendChild(segmentedControl(id, property, bare, options));
    } else {
      // A segmented control is a group and names itself; a `select` is a control
      // and needs the label to point at it.
      const select = selectControl(id, property, bare, options);
      label.htmlFor = select.id;
      field.appendChild(select);
    }
    return field;
  }

  if (control === "color" && /^#[0-9a-fA-F]{6,8}$/.test(bare)) {
    const input = document.createElement("input");
    input.type = "color";
    input.id = `field-${property}`;
    input.value = bare.slice(0, 7);
    input.disabled = state.readOnly;
    input.addEventListener("change", () => {
      commit([{ op: "set", target: id, prop: `style:${property}`, value: input.value }]);
    });
    label.htmlFor = input.id;
    field.appendChild(input);
    field.appendChild(valueLine(bare));
    return field;
  }

  const input = textControl(id, property, bare, {
    // A number input sanitizes what it cannot parse to the empty string, which
    // would hide a value the file really carries (`opacity: var(--fade)`).
    type: control === "number" && isNumericValue(bare) ? "number" : "text",
    scrub: scrubFor(property, bare),
    ...rangeFor(property),
  });
  label.htmlFor = input.id;
  field.appendChild(input);

  // A token is worth showing twice: once as what the file says, once as what the
  // browser resolved it to. `var(--color-ink)` is the intent; `#111827` is the
  // colour, and a designer checking contrast needs both.
  const resolved = resolveTokens(bare, state.model.tokens);
  if (resolved !== bare) field.appendChild(valueLine(`→ ${resolved}`));
  return field;
}

function valueLine(text) {
  const line = document.createElement("div");
  line.className = "value-line";
  line.textContent = text;
  return line;
}

function textControl(id, property, value, { type = "text", scrub = false, min, max } = {}) {
  const input = document.createElement("input");
  input.type = type;
  input.id = `field-${property}`;
  input.value = value;
  input.disabled = state.readOnly;
  const hint = hintFor(property);
  if (hint) input.placeholder = hint;
  // The full value on hover: a field can be narrower than its value, and the
  // value it holds is the one thing this control must not hide.
  input.title = value;
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);

  const send = (next) => commit([{ op: "set", target: id, prop: `style:${property}`, value: next }]);
  input.addEventListener("change", () => send(input.value));
  if (scrub) {
    // Dragging a number sideways is a mouse gesture. A finger on a field wants the
    // keyboard, and a scrub cancels the press — the tap would focus nothing and the
    // keyboard would never open.
    input.title = isTouch() ? "Type a value" : "Drag left or right to change, or type a value";
    if (!isTouch()) {
      input.className = "scrub";
      attachScrub(input, send);
    }
  }
  return input;
}

function segmentedControl(id, property, value, options) {
  const group = document.createElement("div");
  group.className = "seg";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", property);
  for (const option of options) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "seg-option";
    if (option === value) button.classList.add("active");
    button.textContent = option;
    button.disabled = state.readOnly;
    button.addEventListener("click", () => {
      commit([{ op: "set", target: id, prop: `style:${property}`, value: option }]);
    });
    group.appendChild(button);
  }
  return group;
}

function selectControl(id, property, value, options) {
  const select = document.createElement("select");
  select.id = `field-${property}`;
  select.disabled = state.readOnly;
  for (const option of options) {
    const entry = document.createElement("option");
    entry.value = option;
    entry.textContent = option;
    if (option === value) entry.selected = true;
    select.appendChild(entry);
  }
  select.addEventListener("change", () => {
    commit([{ op: "set", target: id, prop: `style:${property}`, value: select.value }]);
  });
  return select;
}

/**
 * A number that scrubs.
 *
 * Only the value is previewed while the pointer moves; the op is sent on
 * release. Sending an op per pixel would fill the change log with steps nobody
 * asked for, and every one of them is an undo step.
 */
function attachScrub(input, onCommit) {
  let startX = 0;
  let startValue = 0;
  let unit = "";
  let original = "";
  let moved = false;
  let active = false;

  input.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    active = true;
    moved = false;
    startX = event.clientX;
    original = input.value;
    const match = /^(-?\d+(?:\.\d+)?)(.*)$/.exec(input.value.trim());
    startValue = match ? Number(match[1]) : 0;
    unit = match ? match[2] : "";
    capturePointer(input, event.pointerId);
    event.preventDefault();
  });

  input.addEventListener("pointermove", (event) => {
    if (!active) return;
    if (event.clientX !== startX) moved = true;
    const delta = Math.round((event.clientX - startX) / 2);
    input.value = `${startValue + delta}${unit}`;
  });

  input.addEventListener("pointerup", (event) => {
    if (!active) return;
    active = false;
    try { input.releasePointerCapture(event.pointerId); } catch { /* released */ }
    if (!moved) {
      // A press that never moved is a press, not a drag. The value goes back
      // exactly as the file spells it — `0.50` is not rewritten to `0.5`, and
      // `var(--space-md)` cannot be re-read as `0` — so touching a field can
      // never be the thing that changed it.
      input.value = original;
      return;
    }
    const next = input.value.trim();
    if (next !== `${startValue}${unit}`) onCommit(next);
  });
}

function findNode(id) {
  if (!state.doc) return null;
  let found = null;
  const visit = (node) => {
    if (found) return;
    if (node.kind === "element" && getAttr(node, "data-id") === id) { found = node; return; }
    for (const child of node.children ?? []) visit(child);
  };
  visit(state.doc);
  return found;
}

// -- selection ---------------------------------------------------------------

/**
 * Select an element.
 *
 * `reveal` pans the canvas to it; `expand` opens the layer tree down to it. They
 * are two different questions and the answer differs by who asked: a row click
 * in the tree needs the canvas moved but the tree is already there, while a pick
 * on the canvas — or a row in the Problems drawer — has to open the tree, even
 * when the element was already the selection. Without that second half, picking
 * the same element twice, or picking it after "collapse all", leaves the panel
 * showing nothing selected, which reads as a panel that missed the click.
 */
function select(id, options = {}) {
  state.selection = id;
  state.selectionPage = id ? options.pageId ?? null : null;
  // An armed Delete belongs to the element it was armed on. Selecting anything
  // else — including nothing — puts it back to "Delete".
  disarmDelete();
  // Selecting something is also standing on it: the canvas then shows it solid
  // and its own children dashed, ready for the next click down. Nothing selected
  // is back to the first rung — the page's own children.
  state.levelDepth = id ? pathNodesOf(id).length - 1 : 1;
  if (options.reveal) reveal(id);
  if (options.expand) state.expandRow = true;
  renderChrome();
  // The outline is drawn from `state.selection`, so a selection that does not
  // redraw it leaves the canvas boxing whatever was selected before. A click on
  // the canvas forces the redraw by moving the pointer over a different element
  // first; a row in the Problems drawer never touches the canvas at all, so it
  // was the case that showed it — the drawer named one element and the canvas
  // went on highlighting another, for as long as the pointer stayed off the page.
  drawOverlay();
}

/** Bring an element into view. Camera only: `select` redraws the overlay once. */
function reveal(id) {
  const element = elementForId(id);
  if (!element) return;
  const rect = ui.viewport.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const inside = box.left >= rect.left && box.right <= rect.right && box.top >= rect.top && box.bottom <= rect.bottom;
  if (inside) return;
  stopCameraAnim();
  const zoom = state.camera.zoom;
  state.camera.x += rect.left + rect.width / 2 - (box.left + box.width / 2);
  state.camera.y += rect.top + rect.height / 2 - (box.top + box.height / 2);
  applyCamera();
}

// -- writes ------------------------------------------------------------------

/**
 * Every write from the canvas goes through here, and every one of them goes
 * through the service's funnel: revalidate, refuse on a new error, write
 * atomically. The canvas has no privileged path.
 */
/**
 * Write ops, re-render, then put the optimistic preview back.
 *
 * `onSettled` is what a drag uses to undo the styles it painted on the live
 * element while it followed the pointer. It runs at every exit — after the
 * re-render on success, after the re-render on a refusal, and immediately when
 * the write never happened (read-only, busy) — because the preview has to stay
 * on screen until the re-rendered element replaces it. Clearing it earlier is
 * the flash: the card jumps back to where it was dragged from and jumps to the
 * drop point again when the round trip lands.
 */
async function commit(ops, { onSettled } = {}) {
  const settle = () => {
    try { onSettled?.(); } catch { /* cleanup must not mask the op result */ }
  };
  if (state.readOnly) {
    toast("The file is read only. Fix the problem it reports first.", "refused");
    settle();
    return;
  }
  if (state.busy) {
    settle();
    return;
  }
  state.busy = true;
  const originalText = state.text;
  try {
    const { status, payload } = await api("ops", { body: { baseRevision: state.revision, ops } });
    if (status === 200 && payload?.ok) {
      state.revision = payload.revision;
      state.canUndo = true;
      state.canRedo = false;
      await loadDocument({ keepCamera: true });
      return;
    }
    // A refusal is a result. The whole point of refusing is to show what the
    // edit would have introduced, so that is what the drawer shows.
    state.text = originalText;
    if (payload?.diagnostics?.length) {
      state.diagnostics = payload.diagnostics;
      renderProblems();
      ui.problems.hidden = false;
      toast(`Refused: ${payload.diagnostics[0].message}`, "refused");
    } else {
      toast(`Refused: ${payload?.code ?? status}`, "refused");
    }
    await loadDocument({ keepCamera: true });
  } catch (error) {
    toast(`The service did not accept that: ${error.message}`, "refused");
  } finally {
    state.busy = false;
    settle();
  }
}

// -- gestures ----------------------------------------------------------------

let drag = null;

/**
 * Capture is an optimisation, not a requirement: it keeps the events coming when
 * the pointer leaves the element. It throws when there is no live pointer for
 * the id, and an uncaught throw here would abort the rest of the handler and
 * leave the interaction half-applied. So it is attempted, never trusted.
 */
/**
 * Turn text selection off for the whole duration of a geometry drag.
 *
 * One class on the viewport, set at press and cleared on release, covering every
 * drag kind. `user-select: none` here also reaches the pages: the shadow host
 * resolves `auto` against it, so the design's own text stops being selectable
 * while an element is being moved — but only while it is being moved.
 */
function setDragging(on) {
  ui.viewport.classList.toggle("moving", on);
}

function capturePointer(element, pointerId) {
  try {
    element.setPointerCapture(pointerId);
  } catch {
    /* the drag still works without capture */
  }
}

/**
 * A press on the canvas must also give this document keyboard focus.
 *
 * The selection path calls `preventDefault()` on `pointerdown`, which suppresses
 * the browser's normal focus change. That is invisible in a normal browser tab
 * (the tab already owns the keyboard), but this page is also embedded in a DSH
 * right-sidebar iframe: without taking focus, ⌘C goes to the host page and the
 * canvas never hears it, so the pointer is never copied.
 */
function claimKeyboardFocus() {
  try {
    window.focus();
  } catch {
    /* an embedding shell may refuse; the parent is the fallback path */
  }
  try {
    document.body?.focus({ preventScroll: true });
  } catch {
    /* focus is best effort; a non-focusable body just keeps the old target */
  }
}

/**
 * Every finger on the viewport, by pointer id.
 *
 * One finger pans, moves or resizes; two fingers pinch. This table is what tells
 * the two apart — `pointerType` says "touch" for all of them, and the second
 * finger has to cancel whatever the first one started.
 */
const pointers = new Map();

/** The pinch in flight: the midpoint and camera it started from. */
let pinch = null;

function midpointOf(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function distanceOf(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** The two fingers a pinch is made of, in the order they arrived. */
function pinchFingers() {
  return [...pointers.values()];
}

/**
 * Drop the drag in flight and put back whatever it had painted.
 *
 * `pointercancel` and the second finger of a pinch both need this. It used to be
 * written once, inside the cancel handler, and the pinch would have been a second
 * copy of it: a cancelled gesture left `.moving` on (so the design's text stopped
 * being selectable) and left the preview transform on the element.
 *
 * @returns {object|null} the drag that was dropped, or null when there was none.
 */
function cancelDrag() {
  if (drag === null) return null;
  const current = drag;
  drag = null;
  ui.viewport.classList.remove("panning");
  setDragging(false);
  if (current.element) {
    if (current.kind === "maybe-move") current.element.style.translate = "";
    if (current.kind === "page") {
      current.element.style.left = `${current.originX}px`;
      current.element.style.top = `${current.originY}px`;
    }
    if (current.kind === "resize") {
      current.element.style.width = `${current.startWidth}px`;
      current.element.style.height = `${current.startHeight}px`;
    }
  }
  drawOverlay();
  return current;
}

/** Begin a pinch from the two fingers that are down. */
function startPinch() {
  cancelDrag();
  const [a, b] = pinchFingers();
  const mid = midpointOf(a, b);
  pinch = {
    camera: { ...state.camera },
    from: mid,
    last: mid,
    distance: distanceOf(a, b),
  };
  ui.viewport.classList.add("panning");
}

/**
 * End a pinch, landing on 1:1 when the fingers stopped near it.
 *
 * The ladder keeps 100% as a stop, and a wheel step is what normally stops on it.
 * A pinch arrives wherever the fingers left it, so the stop is applied once, at
 * release, holding the point under the fingers still. The anchor is the last
 * midpoint, not the finger that happened to lift first: lifting one finger is not
 * a move of the other.
 */
function endPinch() {
  if (pinch === null) return;
  const anchor = pinch.last;
  pinch = null;
  ui.viewport.classList.remove("panning");
  const snapped = snapToOne(state.camera, anchor);
  if (snapped === state.camera) return;
  state.camera = snapped;
  applyCamera();
  drawOverlay();
}

/**
 * Whether a viewport point is inside the selected element's box.
 *
 * A selected *page* is not a box to drag by its body: its label is, and a finger
 * anywhere else on a full-page artboard means "pan".
 */
function pointInSelection(clientX, clientY) {
  if (!state.selection) return false;
  const element = (state.selectionPage ? elementInPage(state.selectionPage, state.selection) : null)
    ?? elementForId(state.selection);
  if (!element || element.classList?.contains("page-box")) return false;
  const rect = element.getBoundingClientRect();
  return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
}

/**
 * Select what a press landed on, stepping down a rung when the press is the
 * second of a double-press.
 *
 * @param {{id: string, pageId: string|null, kind: string, element: Element}} hit
 *   what `targetFromEvent` answered.
 * @param {PointerEvent} event the press itself, for the double-press measurement.
 * @returns {{pageId: string, node: object}} the selection it made.
 */
function selectAtPress(hit, event) {
  const target = pressTarget(hit.id, hit.pageId, { drill: isRepeatPress(event, hit.id) })
    ?? { pageId: hit.pageId, node: treeNodeFor(hit.id) ?? { id: hit.id } };
  select(target.node.id, { expand: true, pageId: target.pageId });
  return target;
}

ui.viewport.addEventListener("pointerdown", (event) => {
  claimKeyboardFocus();
  // Any press that starts a gesture — pan, drag, a second press of a
  // double-click — is the pointer taking over from the glide.
  stopCameraAnim();
  // A sheet covers the canvas while it is open: the tap that dismisses it is not
  // also a statement about the design.
  closeMore();
  const target = event.target;
  // The panel toggles sit on the canvas but they are not the canvas. Without
  // this the click falls through to "nothing was hit", which clears the
  // selection — folding a panel away would also throw away what was selected.
  if (target?.closest?.(".edge-toggle")) return;

  pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  // Two fingers are a pinch, whatever the first finger had started. A third is
  // ignored: two midpoints make a gesture, three make an argument.
  if (pointers.size === 2) {
    startPinch();
    capturePointer(ui.viewport, event.pointerId);
    event.preventDefault();
    return;
  }
  if (pointers.size > 2) {
    event.preventDefault();
    return;
  }

  const handle = target?.classList?.contains("handle") ? target : null;
  const label = target?.classList?.contains("page-label") ? target : null;
  const onBackground = target === ui.viewport || target === ui.canvas;
  const hit = onBackground ? null : targetFromEvent(event);
  // What the press means is one table in `gestures.mjs`: a mouse selects and
  // drags with one gesture, a finger pans unless it lands on what it has already
  // picked. A finger covers the thing it presses, and a press that dragged
  // whenever it landed on a page would leave nowhere to pan a canvas whose pages
  // fill the screen.
  const intent = pressIntent({
    touch: event.pointerType !== "mouse",
    onHandle: handle !== null && state.selection !== null,
    onLabel: label !== null || event.altKey,
    onBackground,
    onSelection: pointInSelection(event.clientX, event.clientY),
  });

  if (intent === "resize") {
    const element = elementForId(state.selection);
    if (element) {
      setDragging(true);
      // The element's own size, not its painted bounding rect: a rotated box's
      // bounding rect is the AABB, and resizing from that starts too big.
      const start = element.getBoundingClientRect();
      drag = { kind: "resize", corner: handle.dataset.handle, id: state.selection, startX: event.clientX, startY: event.clientY, startWidth: element.offsetWidth, startHeight: element.offsetHeight, startLeft: start.left, startTop: start.top, element };
      capturePointer(ui.viewport, event.pointerId);
      event.preventDefault();
      return;
    }
  }

  if (intent === "page-move") {
    const pageBox = target.closest(".page-box");
    if (pageBox) {
      // A press on the label is also a statement about which page this is. The label is
      // the only part of a page a full-bleed child never covers — every page of
      // `examples/alarm.html` is filled by a `width:100%;height:100%` root frame — so
      // without this a page cannot be selected on the canvas at all, and `Export`, which
      // writes the page that is selected, would be reachable only from the layer tree.
      // The drag is unchanged: a press that moves still moves the page, and one that does
      // not move still writes nothing.
      if (label) {
        select(pageBox.dataset.pageId, { pageId: pageBox.dataset.pageId });
        // The second press inside the double-click window fits the page. The
        // label already owns select and move, and a page has no deeper rung to
        // step into, so the double-press is free to mean "look at this page".
        if (isRepeatPress(event, pageBox.dataset.pageId)) fitPage(pageBox.dataset.pageId, true);
      }
      drag = pageDrag(pageBox, pageBox.dataset.pageId, event);
      setDragging(true);
      capturePointer(ui.viewport, event.pointerId);
      event.preventDefault();
      return;
    }
  }

  if (intent === "move") {
    // A finger inside the selected box moves that box, even where the pixel under
    // it belongs to a child. The child is what the next tap drills into, and a
    // drag that moved it instead would make the selection feel like it had picked
    // something else. A press that never moves is still a tap, which is why the
    // hit travels with the drag.
    const element = elementForId(state.selection);
    if (element) {
      drag = { kind: "maybe-move", id: state.selection, startX: event.clientX, startY: event.clientY, moved: false, element, tapHit: hit };
      setDragging(true);
      capturePointer(ui.viewport, event.pointerId);
      event.preventDefault();
      return;
    }
  }

  if (intent === "pan") {
    // The background, or anywhere on the design when a finger is doing the
    // pointing. What it landed on is remembered, because a press that never moves
    // is a tap that selects it — the finger's substitute for the mouse's
    // select-and-drag.
    drag = {
      kind: "pan", startX: event.clientX, startY: event.clientY,
      originX: state.camera.x, originY: state.camera.y, moved: false,
      tapHit: onBackground ? null : hit,
    };
    ui.viewport.classList.add("panning");
    capturePointer(ui.viewport, event.pointerId);
    // Cancel the press. Without this the pointer drag is *also* the browser's
    // text selection gesture, and panning the canvas drags a blue smear across
    // every string in the design. (Cancelling `pointerdown` suppresses the
    // compatibility mouse events the selection would start from; `user-select`
    // on `.panning` is the belt to this pair of braces.)
    event.preventDefault();
    return;
  }

  if (hit) {
    // A press takes the level the pointer is offering — the box the solid hover
    // outline is already drawing — not the deepest element under the cursor and
    // not one of its children. That is what makes a click a safe gesture: it
    // selects the card, and a drag that follows moves the card, not the word
    // under the cursor. Stepping inside is a double-click (`drill`).
    const target = selectAtPress(hit, event);
    // A page is placed by `data-canvas`, and that is the only spelling for it.
    // This used to fall through to the frame path below, which writes
    // `position:absolute` plus `left`/`top`: the canvas ignores those on a page
    // because it positions one from `data-canvas`, so the file looked right
    // here while `export` shipped the page pushed off its own top-left corner.
    const moving = elementInPage(target.pageId, target.node.id) ?? hit.element;
    drag = hit.kind === "page"
      ? pageDrag(hit.element, hit.id, event)
      : { kind: "maybe-move", id: target.node.id, startX: event.clientX, startY: event.clientY, moved: false, element: moving };
    setDragging(true);
    capturePointer(ui.viewport, event.pointerId);
    // A press on the design is not a press on text. Without this the browser
    // starts its own selection gesture on the text run under the pointer and
    // keeps extending it while the element follows the pointer — a blue smear
    // across every string the drag passes, which is exactly what `panning`
    // already guarded for the background. `selectstart` cannot do this job here:
    // the text lives inside a page's shadow root and that event does not reach
    // the viewport from there.
    event.preventDefault();
  } else {
    select(null);
  }
});

/** A drag that moves a whole page. `data-canvas` is what it commits. */
function pageDrag(pageBox, id, event) {
  const box = state.boxes.get(id);
  return {
    kind: "page", id, element: pageBox,
    startX: event.clientX, startY: event.clientY,
    originX: box?.position?.x ?? 0, originY: box?.position?.y ?? 0,
    zoom: state.camera.zoom,
  };
}

/**
 * Every gesture that moves geometry redraws the boxes, or they do not move.
 *
 * The overlay is a *sibling* of the canvas, not a child of it: it is positioned
 * in viewport pixels and inherits neither the camera transform nor the page's
 * position. So a camera move, a page drag, an element drag and a resize all have
 * to redraw it — and each of them forgot at some point, which is a blue
 * rectangle that stays exactly where it was while the design slides out from
 * under it. The cost is one measured box per pointer move, which is what the
 * pan branch has been paying since it was fixed.
 */
ui.viewport.addEventListener("pointermove", (event) => {
  if (pointers.has(event.pointerId)) pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

  if (pinch !== null) {
    const [a, b] = pinchFingers();
    if (b === undefined) return;
    const mid = midpointOf(a, b);
    pinch.last = mid;
    // The world point under the midpoint it started at is put under the midpoint
    // now: one formula covers the zoom and the two-finger pan, so the drawing
    // never slides out from under the fingers holding it.
    state.camera = pinchCamera({
      camera: pinch.camera,
      from: pinch.from,
      to: mid,
      ratio: pinchRatio(pinch.distance, distanceOf(a, b)),
    });
    applyCamera();
    drawOverlay();
    return;
  }

  if (!drag) {
    // A finger that is down but not dragging is not a hover: the boxes already say
    // what was last touched.
    if (pointers.size > 0) return;
    const hit = targetFromEvent(event);
    setHovering(hit?.id ?? null, hit?.pageId ?? null);
    return;
  }

  if (drag.kind === "pan") {
    if (Math.abs(event.clientX - drag.startX) > 3 || Math.abs(event.clientY - drag.startY) > 3) drag.moved = true;
    state.camera.x = drag.originX + (event.clientX - drag.startX);
    state.camera.y = drag.originY + (event.clientY - drag.startY);
    applyCamera();
    drawOverlay();
    return;
  }

  if (drag.kind === "page") {
    const zoom = drag.zoom || 1;
    const x = Math.round(drag.originX + (event.clientX - drag.startX) / zoom);
    const y = Math.round(drag.originY + (event.clientY - drag.startY) / zoom);
    drag.element.style.left = `${x}px`;
    drag.element.style.top = `${y}px`;
    drag.moved = { x, y };
    drawOverlay();
    return;
  }

  if (drag.kind === "maybe-move") {
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
    if (drag.moved && drag.element) {
      const [lx, ly] = parentDelta(drag.element, dx / state.camera.zoom, dy / state.camera.zoom);
      drag.element.style.translate = `${lx}px ${ly}px`;
      drawOverlay();
    }
    return;
  }

  if (drag.kind === "resize") {
    const zoom = state.camera.zoom || 1;
    // A corner handle turns with its box, so the pointer delta has to be turned
    // back before it means "wider" or "taller" along this element's own axes.
    const [dx, dy] = unturn(
      (event.clientX - drag.startX) / zoom,
      (event.clientY - drag.startY) / zoom,
      rotationOfElement(drag.element),
    );
    const [hx, hy] = drag.corner.split("").map(Number);
    const width = Math.max(1, Math.round(drag.startWidth + (hx ? dx : 0)));
    const height = Math.max(1, Math.round(drag.startHeight + (hy ? dy : 0)));
    drag.element.style.width = `${width}px`;
    drag.element.style.height = `${height}px`;
    drag.pending = { width, height };
    // The four handles are children of the selection box. Without this they stay
    // where the element *was*, so the thing you are dragging a corner of is no
    // longer the thing the corners are on.
    drawOverlay();
  }
});

/**
 * A cancelled gesture puts the design back and drops the drag state.
 *
 * `pointercancel` arrives when the browser takes the pointer over — a touch
 * scroll, a system gesture, a window losing the pointer. There is no commit here,
 * because a cancelled gesture is one the user did not finish.
 */
ui.viewport.addEventListener("pointercancel", (event) => {
  pointers.delete(event.pointerId);
  if (pinch !== null) {
    pinch = null;
    ui.viewport.classList.remove("panning");
  }
  cancelDrag();
});

ui.viewport.addEventListener("pointerup", (event) => {
  pointers.delete(event.pointerId);
  if (pinch !== null) {
    // One finger lifted, so the pinch is over. The remaining finger is left inert
    // until it lifts: a half-pinch that turned into a pan is a jump nobody asked
    // for.
    endPinch();
    return;
  }
  if (!drag) return;
  const current = drag;
  drag = null;
  ui.viewport.classList.remove("panning");
  setDragging(false);

  // A press that never moved is a click: on the empty canvas it clears the
  // selection — the same thing `Escape` does — and on the design it takes what
  // it landed on. The three-pixel threshold is the same one an element drag uses:
  // a click always arrives with a pixel or two of jitter, and a jittery click is
  // still a click.
  if (current.kind === "pan") {
    if (!current.moved) {
      if (current.tapHit) selectAtPress(current.tapHit, event);
      else select(null);
    }
    return;
  }

  if (current.kind === "page" && current.moved) {
    const { x, y } = current.moved;
    const node = state.model.pages.find((p) => p.id === current.id);
    if (node) {
      const preview = current.element;
      commit([{ op: "set", target: current.id, prop: "data-canvas", value: `${x},${y}` }], {
        onSettled: () => {
          if (!preview) return;
          preview.style.left = `${current.originX}px`;
          preview.style.top = `${current.originY}px`;
        },
      });
    }
    return;
  }

  if (current.kind === "maybe-move" && !current.moved) {
    // A press that did not move is a tap on the design — the finger's way of
    // taking the next rung. Without this, a tap inside the selection started a
    // move that never happened and selected nothing, so the second tap of a
    // double-tap was dead exactly where the first one had just put the selection.
    if (current.tapHit) selectAtPress(current.tapHit, event);
    return;
  }

  if (current.kind === "maybe-move" && current.moved) {
    const rawX = (event.clientX - current.startX) / (state.camera.zoom || 1);
    const rawY = (event.clientY - current.startY) / (state.camera.zoom || 1);
    const [movedX, movedY] = current.element ? parentDelta(current.element, rawX, rawY) : [rawX, rawY];
    const dx = Math.round(movedX);
    const dy = Math.round(movedY);
    // The preview transform is left on the element on purpose: it is what the
    // re-render replaces. `onSettled` clears it whatever the write did.
    const preview = current.element;
    const node = findNode(current.id);
    if (!node) return;
    const map = styleMapOf(node);
    // A frame moves by becoming positioned. That is one spelling, not two: the
    // canonical form has absolute placement as `position:absolute` plus
    // `left`/`top`, so the canvas writes exactly that.
    const left = (parseFloat(map.get("left")) || 0) + dx;
    const top = (parseFloat(map.get("top")) || 0) + dy;
    commit([
      { op: "set", target: current.id, prop: "style:position", value: "absolute" },
      { op: "set", target: current.id, prop: "style:left", value: `${Math.round(left)}px` },
      { op: "set", target: current.id, prop: "style:top", value: `${Math.round(top)}px` },
    ], {
      onSettled: () => { if (preview) preview.style.translate = ""; },
    });
    return;
  }

  if (current.kind === "resize" && current.pending) {
    const preview = current.element;
    commit([
      { op: "set", target: current.id, prop: "style:width", value: `${current.pending.width}px` },
      { op: "set", target: current.id, prop: "style:height", value: `${current.pending.height}px` },
    ], {
      onSettled: () => {
        if (!preview) return;
        preview.style.width = `${current.startWidth}px`;
        preview.style.height = `${current.startHeight}px`;
      },
    });
  }
});

ui.viewport.addEventListener("wheel", (event) => {
  event.preventDefault();
  stopCameraAnim();
  if (event.ctrlKey || event.metaKey) {
    zoomAt(event.clientX, event.clientY, event.deltaY < 0 ? 1.08 : 1 / 1.08);
    return;
  }
  if (event.shiftKey) state.camera.x -= event.deltaY;
  else { state.camera.x -= event.deltaX; state.camera.y -= event.deltaY; }
  applyCamera();
  drawOverlay();
}, { passive: false });

window.addEventListener("keydown", (event) => {
  const inField = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
  if (inField) return;
  if ((event.metaKey || event.ctrlKey) && event.code === "Backslash") {
    // The layout, from the keyboard: ⌘\ is the layers panel, ⇧⌘\ the inspector.
    // The *physical* key is what is checked, not `event.key`: with shift held the
    // same key reports `|`, and a shortcut that stops working when you press the
    // modifier it is documented with is a shortcut nobody can use.
    event.preventDefault();
    const side = event.shiftKey ? "right" : "left";
    const before = document.activeElement;
    togglePanel(side);
    // The panel that just closed took the focused control with it. Focus goes to
    // the control that replaced it — the edge tab — so the next Tab continues
    // from the panel, not from the top of the document.
    if (before && before !== document.body && !before.getClientRects().length) focusPanelControl(side);
    return;
  }
  if (event.key === " ") {
    // A focused button activates on space, and that keypress is the button's.
    if (document.activeElement?.tagName === "BUTTON") return;
    ui.viewport.classList.add("move-mode");
    event.preventDefault();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    if (event.shiftKey) redo(); else undo();
    return;
  }
  if (event.key === "Delete" || event.key === "Backspace") {
    if (!state.selection) return;
    event.preventDefault();
    commit([{ op: "remove", target: state.selection }]);
    return;
  }
  if (event.shiftKey && (event.code === "Digit1" || event.code === "Numpad1")) {
    // The *physical* key is what is checked, not `event.key`: with shift held the
    // same key reports `!` or whatever the layout puts on it, and a shortcut that
    // stops working when you press the modifier it is documented with is a
    // shortcut nobody can use.
    event.preventDefault();
    fitAll(true);
    return;
  }
  if (event.shiftKey && (event.code === "Digit2" || event.code === "Numpad2")) {
    event.preventDefault();
    const pageId = pageOfSelection();
    if (pageId) fitPage(pageId, true);
    return;
  }
  if (event.key === "Escape") {
    // Up one rung, and the selection goes with it: from a card to the section it
    // sits in, and from the first rung to nothing selected at all.
    const path = state.selection ? pathNodesOf(state.selection, state.selectionPage) : [];
    if (path.length - 1 > 1) select(path[path.length - 2].id, { pageId: path[0].id });
    else select(null);
    return;
  }
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  if (arrows[event.key] && state.selection) {
    // The nudge is the one branch that writes, so it gets the second guard: the
    // tree and the panel edges handle the arrow keys themselves and stop their
    // own events, and this is what keeps a leaked keypress from moving a design
    // by one pixel. Only the nudge — Delete, ⌘Z, Escape and ⌘\ have to keep
    // working while a row in the tree has focus, and none of them nudges.
    if (event.target?.closest?.("#layer-tree, .divider")) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1;
    const [dx, dy] = arrows[event.key];
    const node = findNode(state.selection);
    if (!node) return;
    const map = styleMapOf(node);
    const left = (parseFloat(map.get("left")) || 0) + dx * step;
    const top = (parseFloat(map.get("top")) || 0) + dy * step;
    commit([
      { op: "set", target: state.selection, prop: "style:position", value: "absolute" },
      { op: "set", target: state.selection, prop: "style:left", value: `${left}px` },
      { op: "set", target: state.selection, prop: "style:top", value: `${top}px` },
    ]);
  }
});

window.addEventListener("keyup", (event) => {
  if (event.key === " ") ui.viewport.classList.remove("move-mode");
});

// -- copy for an agent -------------------------------------------------------

/** `C:\a\b.html` → `file:///c%3A/a/b.html`, `/a/b.html` → `file:///a/b.html`. */
function fileUriOf(absolute) {
  const slashed = absolute.replace(/\\/g, "/");
  const drive = /^([A-Za-z]):\//.exec(slashed);
  const rest = drive ? `/${drive[1].toLowerCase()}%3A${slashed.slice(2)}` : slashed;
  return `file://${rest.split("/").map((part, i) => (drive && i === 1 ? part : encodeURIComponent(part))).join("/")}`;
}

/**
 * ⌘C on a selection copies a pointer to it, not the design: the reader is an
 * agent chat box, and the agent reads the element from the file by its id.
 *
 * `text/plain` is what every chat box receives. `application/x-lexical-editor`
 * is only read by Lexical editors — Cursor's chat input is one — which paste it
 * as a file chip instead of the raw sentence. A custom type can only be written
 * from the `copy` event; `navigator.clipboard.write` refuses it.
 *
 * The DSH composer reads this same string: it recognises the sentence and turns
 * the paste into one atomic reference chip whose model form is this very text
 * (`dsh/client.js`). So the clipboard keeps one honest, portable format and the
 * chip is made on the receiving side.
 */
document.addEventListener("copy", (event) => {
  if (!state.selection || !state.path) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
  if (!(window.getSelection()?.isCollapsed ?? true)) return;

  const id = state.selection;
  const name = getAttr(findNode(id), "data-name") || id;
  const prompt = pointerSentence(id);
  const ext = state.file.split(".").pop()?.toLowerCase() ?? "";

  event.clipboardData.setData("text/plain", prompt);
  event.clipboardData.setData("application/x-lexical-editor", JSON.stringify({
    nodes: [
      {
        detail: 0, format: 0, mode: "segmented", style: "",
        text: prompt,
        mentionName: `${state.file} (${name})`,
        type: "mention", version: 1, typeaheadType: "file",
        metadata: { iconClasses: ["file-icon", "name-file-icon", `${ext}-ext-file-icon`, "ext-file-icon", `${ext}-lang-file-icon`] },
      },
      { detail: 0, format: 0, mode: "normal", style: "", text: " ", type: "text", version: 1 },
    ],
  }));
  event.preventDefault();
  toast(`Copied ${name} for the agent`);
});

/**
 * The sentence a pointer is: the file, the page when the selection is not the
 * page, and the node. One spelling, written by ⌘C and by the copy button, so the
 * agent reads the same thing whichever hand produced it.
 *
 * @param {string} id the selected node.
 * @returns {string}
 */
function pointerSentence(id) {
  const pageId = state.selectionPage ?? pathNodesOf(id)[0]?.id;
  const where = pageId && pageId !== id ? `. Page id: ${pageId}` : "";
  return `Use justSkill tools. Current file ${fileUriOf(state.path)}${where}. Selected node ids: ${id}`;
}

/**
 * The same copy, for a hand with no ⌘C.
 *
 * `text/plain` is all a paste needs; the Lexical type can only be written from a
 * `copy` event, so the button writes the portable half. A refusal is said out
 * loud rather than swallowed: a copy that silently copied nothing is worse than
 * one that says why.
 *
 * @param {string} id the selected node.
 * @param {string} name what to call it in the toast.
 */
async function copyPointerForAgent(id, name) {
  try {
    await navigator.clipboard.writeText(pointerSentence(id));
    toast(`Copied ${name} for the agent`);
  } catch (error) {
    const reason = error && error.message ? error.message : String(error);
    toast(`Could not copy the pointer: ${reason}`, "refused");
  }
}

// -- host bridge (the DSH right-sidebar tab) ---------------------------------

/**
 * The host frames this canvas and cannot read the file or look inside the page
 * shadow roots. Everything its composer needs is therefore posted up from here:
 * which elements exist (the `@` menu and the recognised names), which one is
 * selected, and — in the other direction — which one a clicked chip names.
 *
 * Embed only. A standalone canvas has no host, and a top-level page posting to
 * `window.parent` would only be talking to itself.
 */
function postToHost(event, payload) {
  if (!EMBED) return;
  try {
    window.parent.postMessage({ type: "jsk-canvas", event, ...payload }, "*");
  } catch {
    /* a detached frame has no parent to hear it */
  }
}

/** Every selectable element in the file, page by page, in document order. */
function elementRows() {
  const rows = [];
  for (const page of state.model?.pages ?? []) {
    const pageId = page.id;
    const pageName = page.name || pageId;
    for (const row of pageTree(page.node)) {
      if (typeof row.id !== "string" || row.id === "") continue;
      rows.push({
        id: row.id,
        name: row.name || row.id,
        tag: row.tag,
        type: row.type || row.tag,
        // What the row says next to its name in the host's menu: a named
        // element would repeat itself, so the snippet is the useful half.
        text: typeof row.text === "string" ? row.text.slice(0, 48) : "",
        pageId,
        pageName,
      });
    }
  }
  return rows;
}

function postElements() {
  postToHost("elements", {
    file: state.file,
    path: state.path,
    revision: state.revision,
    elements: elementRows(),
  });
}

/**
 * Select the element a host chip names and bring it into view.
 *
 * The page is derived rather than taken from the message: a chip carries the
 * element id alone (that is also its clipboard text), and the id is enough to
 * find the page unless the same id appears twice — in which case the current
 * selection's page is the better guess, exactly as the copy handshake does.
 */
function selectFromHost(id) {
  if (typeof id !== "string" || id === "") return;
  if (!findNode(id)) {
    toast(`This canvas has no element ${id}`, "refused");
    return;
  }
  const pageId = state.selectionPage ?? pathNodesOf(id)[0]?.id;
  select(id, { pageId, reveal: true, expand: true });
}

/**
 * Focus the canvas on what a host pill names.
 *
 * A pill names a page, so the page is selected as a page and — with `fit` —
 * fitted to the viewport. An id the file has no page for keeps the select
 * handshake, and a `fit` on it fits the page that carries the element.
 * @param {string} id page or element id.
 * @param {boolean} fit whether to fit the target to the viewport.
 */
function focusFromHost(id, fit) {
  if (typeof id !== "string" || id === "") return;
  const page = (state.model?.pages ?? []).find((candidate) => candidate.id === id);
  if (page !== undefined) {
    select(id, { pageId: id, expand: true });
    if (fit) fitPage(id, true);
    return;
  }
  if (!findNode(id)) {
    toast(`This canvas has no element ${id}`, "refused");
    return;
  }
  const pageId = state.selectionPage ?? pathNodesOf(id)[0]?.id;
  select(id, { pageId, reveal: true, expand: true });
  if (fit && pageId) fitPage(pageId, true);
}

window.addEventListener("message", (event) => {
  const data = event.data;
  if (data === null || typeof data !== "object" || data.type !== "jsk-canvas") return;
  if (data.command === "select") selectFromHost(data.id);
  if (data.command === "focus") focusFromHost(data.id, data.fit === true);
});

// -- top bar actions ---------------------------------------------------------

document.getElementById("zoom-in").addEventListener("click", () => {
  const rect = ui.viewport.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1.15);
});
document.getElementById("zoom-out").addEventListener("click", () => {
  const rect = ui.viewport.getBoundingClientRect();
  zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, 1 / 1.15);
});
document.getElementById("fit").addEventListener("click", () => fitAll(true));
document.getElementById("undo").addEventListener("click", undo);
document.getElementById("redo").addEventListener("click", redo);
document.getElementById("toggle-problems").addEventListener("click", () => {
  // Two sheets, one slot at the bottom: opening one closes the other.
  closeMore();
  ui.problems.hidden = !ui.problems.hidden;
});
document.getElementById("export-page").addEventListener("click", () => exportPages(false));
document.getElementById("export-all").addEventListener("click", () => exportPages(true));
document.getElementById("close-problems").addEventListener("click", () => {
  ui.problems.hidden = true;
});
document.getElementById("fix-text").addEventListener("click", openFixText);
document.getElementById("fix-save").addEventListener("click", saveFixText);

// -- the more sheet ----------------------------------------------------------

/**
 * Everything the bar gives up on a phone, in one sheet.
 *
 * The narrow bar keeps the actions a finger needs mid-review — the two panel
 * tabs, Fit, Problems and this — and a phone has no room for Undo, Redo, the
 * exports, the zoom steps, the file's identity and the version. Those are not
 * gone: they are one tap away, in the same card language as the Problems sheet,
 * and the identity rows keep a file that is read-only or has a new version
 * honest, which on a phone is otherwise stated nowhere.
 */
function openMore() {
  ui.problems.hidden = true;
  ui.more.hidden = false;
  ui.moreOpen.setAttribute("aria-expanded", "true");
}

function closeMore() {
  if (ui.more.hidden) return;
  ui.more.hidden = true;
  ui.moreOpen.setAttribute("aria-expanded", "false");
}

ui.moreOpen.addEventListener("click", () => {
  if (ui.more.hidden) openMore();
  else closeMore();
});
ui.moreClose.addEventListener("click", closeMore);
// An action closes the sheet it was taken from; the version link does not, because
// it leaves the page and coming back to a closed sheet is not a loss.
ui.more.addEventListener("click", (event) => {
  if (event.target.closest?.("[data-close]")) closeMore();
});
for (const [id, run] of [
  ["more-undo", undo],
  ["more-redo", redo],
  ["more-export-page", () => exportPages(false)],
  ["more-export-all", () => exportPages(true)],
]) {
  document.getElementById(id).addEventListener("click", run);
}
for (const [id, factor] of [["more-zoom-in", 1.15], ["more-zoom-out", 1 / 1.15]]) {
  document.getElementById(id).addEventListener("click", () => {
    const rect = ui.viewport.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
  });
}

/**
 * Read the file back into a textarea so a person can repair what does not parse.
 *
 * `/api/save` has existed since the service did and nothing called it: a file the parser
 * rejects was read-only, with no way out from the canvas but an editor outside it. A
 * broken file is exactly when someone wants the canvas open — it is where the diagnostics
 * are.
 *
 * `baseRevision` is sent with the text, so a save that would land on top of a change made
 * while the textarea was open is answered with `rebased: true` and says so, rather than
 * replacing the other writer's work in silence.
 */
async function openFixText() {
  const { payload } = await api("file");
  if (typeof payload !== "string") {
    toast("Could not read the file.", "refused");
    return;
  }
  ui.fixText.value = payload;
  ui.fixHint.textContent = "This file does not parse, so it cannot be edited one change at a time. Fix the text, then save — the whole file is replaced.";
  ui.fixPane.hidden = false;
  document.getElementById("fix-save").hidden = false;
  ui.problems.hidden = false;
  ui.fixText.focus();
}

async function saveFixText() {
  const text = ui.fixText.value;
  const { payload } = await api("save", { body: { baseRevision: state.revision, text } });
  if (!payload?.ok) {
    const diagnostics = payload?.diagnostics ?? [];
    if (diagnostics.length > 0) {
      state.diagnostics = diagnostics;
      renderProblems();
    }
    ui.fixHint.textContent = payload?.message ?? "The text was refused.";
    toast(payload?.message ?? "The text was refused.", "refused");
    return;
  }
  ui.fixPane.hidden = true;
  document.getElementById("fix-save").hidden = true;
  ui.fixText.value = "";
  if (payload.rebased) {
    toast("Saved, but the file had changed while you were typing.", "refused");
  } else {
    toast("Saved.", "ok");
  }
  await loadDocument({ keepCamera: true });
}

/**
 * Write the deliverable the user is looking at.
 *
 * The canvas cannot write files, so it asks the service to — and the service calls
 * `lib/export-html.mjs`, the same functions `design.mjs export` calls. A deliverable taken
 * from here and one taken from the command line are the same bytes, which is the property
 * that makes "export" mean one thing.
 *
 * Which page is not a default. The service answers a missing `page` with the first page,
 * and a button that silently wrote page one while the canvas showed page four handed over
 * a deliverable nobody asked for, under a name that said it was the right one. So the
 * request names the page, `renderChrome` disables the button until a page is selected, and
 * the check here covers the gap between the click and the render.
 *
 * A refusal with diagnostics opens the drawer rather than flashing a toast: the file has a
 * problem the user has to see, and 7 seconds is not enough time to read a diagnostic.
 */
async function exportPages(all) {
  const page = all ? null : selectedPage(state.model?.pages, state.selection, state.selectionPage);
  if (!all && !page) {
    toast("Select a page first — Export writes the selected page.", "refused");
    return;
  }
  const { payload } = await api("export", { body: all ? { all: true } : { page: page.id } });
  if (payload?.ok) {
    const names = payload.files.map((entry) => entry.path.split("/").pop());
    toast(`Wrote ${names.join(", ")}`, "ok");
    return;
  }
  const diagnostics = payload?.diagnostics ?? [];
  if (diagnostics.length > 0) {
    state.diagnostics = diagnostics;
    renderProblems();
    ui.problems.hidden = false;
  }
  toast(payload?.message ?? "Export refused.", "refused");
}

async function undo() {
  const { payload } = await api("undo", { body: {} });
  if (payload?.ok) {
    state.canUndo = Boolean(payload.canUndo);
    state.canRedo = Boolean(payload.canRedo);
    await loadDocument({ keepCamera: true });
  } else {
    toast("Nothing to undo.", "");
  }
}

async function redo() {
  const { payload } = await api("redo", { body: {} });
  if (payload?.ok) {
    state.canUndo = Boolean(payload.canUndo);
    state.canRedo = Boolean(payload.canRedo);
    await loadDocument({ keepCamera: true });
  } else {
    toast("Nothing to redo.", "");
  }
}

// -- live updates ------------------------------------------------------------

/**
 * The file has two writers, so the canvas has to hear about the other one.
 * A revision it already has is ignored: the canvas caused that write itself.
 */
function subscribe() {
  const events = new EventSource(`/api/events?t=${encodeURIComponent(TOKEN)}`);
  events.addEventListener("changed", async (event) => {
    let revision = null;
    try { revision = JSON.parse(event.data)?.revision; } catch { /* plain text */ }
    if (revision && revision === state.revision) return;
    await loadDocument({ keepCamera: true });
  });
  events.addEventListener("hello", () => { /* the stream is live */ });
  events.onerror = () => { /* EventSource reconnects on its own */ };
}

window.addEventListener("beforeunload", () => {
  navigator.sendBeacon(`/api/bye?t=${encodeURIComponent(TOKEN)}`);
});

window.addEventListener("error", (event) => {
  toast(`Canvas error: ${event.message}`, "refused");
});

// -- start -------------------------------------------------------------------

/**
 * Start. A failure here must be visible: a canvas that renders nothing and says
 * nothing is the worst possible failure mode, because it looks like a design
 * with no pages.
 */
wirePanels();

/**
 * Enter embedded presentation after the first document load: fold both panels,
 * then fit the pages into the remaining width. The fold goes through the same
 * geometry path a click uses, so the camera stays on the design instead of
 * sliding with the closed panel; it deliberately skips `savePanels()` so the
 * reader's normal browser preferences are not overwritten by an embed.
 */
function enterEmbed() {
  document.body.dataset.embed = "1";
  withPanelGeometry(() => {
    panels.left.open = false;
    panels.right.open = false;
  });
  const refit = () => {
    applyBarFit();
    fitAll();
  };
  refit();
  // The right-sidebar tab can still be widening when the iframe's `load`
  // settles (the panel expands as the tab opens). A fit measured against that
  // intermediate width leaves the pages at a needlessly tiny zoom, so fit
  // again after the first frame and once more after the expansion settles.
  requestAnimationFrame(() => requestAnimationFrame(refit));
  setTimeout(refit, 500);
}

// -- package version / update reminder --------------------------------------
//
// The badge is a link, not a popover. The release page is the one place that
// carries both "how do I update" and "what changed" for every version, and an
// in-app copy of those commands goes stale the moment a release changes them.
// `releases/latest` always redirects to the newest published release.

const RELEASE_PAGE = "https://github.com/justskill-ai/justskill-design/releases/latest";

const packageUpdate = {
  local: null,
  latest: null,
  updateAvailable: false,
};


function renderPackageUpdate() {
  if (!ui.versionWrap || !ui.packageVersion) return;
  if (typeof packageUpdate.local !== "string" || packageUpdate.local === "") {
    ui.versionWrap.hidden = true;
    ui.moreVersion.hidden = true;
    return;
  }
  ui.versionWrap.hidden = false;
  ui.packageVersion.textContent = `v${packageUpdate.local}`;
  // The bar hides the version pill on a phone, and the version is the one fact a
  // reader cannot get anywhere else: without it there is no way to tell whether
  // the running build is the one with the fix. The sheet carries the same pair.
  ui.moreVersion.hidden = false;
  ui.moreVersion.textContent = ui.packageVersion.textContent;
  ui.moreUpdate.hidden = !packageUpdate.updateAvailable;
  if (ui.updateBadge) {
    ui.updateBadge.hidden = !packageUpdate.updateAvailable;
    if (ui.updateBadgeVersion) ui.updateBadgeVersion.textContent = packageUpdate.latest ?? "";
    ui.updateBadge.title = packageUpdate.latest
      ? `当前 v${packageUpdate.local}，最新 ${packageUpdate.latest}。打开发布页看怎么更新、这次更新了什么`
      : "打开发布页：怎么更新、这次更新了什么";
  }
  applyBarFit();
}

async function initPackageUpdate() {
  if (!ui.versionWrap) return;
  // The href is in the markup so the link works before this resolves; setting
  // it again keeps one definition of the URL (RELEASE_PAGE) for the tests and
  // for anyone reading this file.
  ui.updateBadge?.setAttribute("href", RELEASE_PAGE);
  try {
    const { ok, payload } = await api("version");
    if (!ok || payload === null || typeof payload !== "object") return;
    packageUpdate.local = typeof payload.local === "string" ? payload.local : null;
    packageUpdate.latest = typeof payload.latest === "string" ? payload.latest : null;
    packageUpdate.updateAvailable = payload.updateAvailable === true
      && packageUpdate.latest !== null;
    renderPackageUpdate();
  } catch (error) {
    console.error("package update check failed:", error);
  }
}

loadDocument()
  .then(() => {
    if (EMBED) {
      try {
        enterEmbed();
      } catch (error) {
        console.error("embed mode failed:", error);
      }
    }
  })
  .then(subscribe)
  .then(() => {
    try {
      initPackageUpdate();
    } catch (error) {
      console.error("package update check failed:", error);
    }
  })
  .catch(async (error) => {
    ui.revision.textContent = "load failed";
    toast(`Cannot load the design: ${error.message}`, "refused");
    const panel = document.createElement("p");
    panel.className = "empty";
    panel.textContent = `${error.message}`;
    ui.inspector.prepend(panel);
    console.error(error);
  });
