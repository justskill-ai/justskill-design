/**
 * Panel geometry, and the layout a window width allows, without a browser.
 *
 * `app.mjs` owns the writing — it puts these numbers on the root element and
 * toggles the panels — and the decisions it would otherwise make twice live
 * here, for the same reason `camera.mjs` exists: a bug in this arithmetic has
 * already cost a canvas. Two panels dragged to half the window each add up to
 * more than the window, the centre track resolves to zero, and the canvas and
 * the two buttons that live on it disappear — with the state saved for the next
 * visit.
 *
 * The one new decision is the narrow layout. A phone, or the DSH right sidebar,
 * has no room for three columns: the panels become sheets over the canvas, and
 * they stop taking a track. That switch is a width, and a width belongs here
 * rather than in a media query, because the room a canvas has is not always the
 * window's — inside the plugin's iframe it is the iframe's.
 */

/**
 * The width below which the canvas is laid out as one column with sheets.
 *
 * 840 is read off the wide layout rather than picked: two panels at their
 * minimum (160 + 160) plus both gutters (12) plus the narrowest canvas (160) is
 * 492, which is only the width at which nothing collapses; the widths a canvas
 * is actually used at (240 + 260 + 12) leave 320 for the drawing at 832. So at
 * 840 and below the wide layout is already a canvas nobody wants.
 */
export const NARROW_MAX = 840;

/** The narrowest a panel may be dragged to, and still be a column. */
export const PANEL_MIN = 160;

/** The width of a panel's drag handle. `styles.css` starts from the same 6. */
export const PANEL_GUTTER = 6;

/** The narrowest centre column that is still a canvas. */
export const CANVAS_MIN = 160;

/** The width a panel returns to when its edge is double-pressed. */
export const PANEL_DEFAULT = { left: 240, right: 260 };

/**
 * The room a folded panel's tab keeps in the bar.
 *
 * The tab sits on the canvas edge, beside the pills rather than over them, so
 * the bar is inset by this much on that side. It is a screen constant: the tab
 * is chrome, and chrome does not zoom.
 */
export const FOLDED_TAB = 36;

/**
 * The same slot when the tab is a fingertip target.
 *
 * The tab grows from 28px to 44px under a finger, and the pills beside it have
 * to move with it — a slot sized for the mouse tab is 8px too narrow, which puts
 * the folded-panel button under the nearest pill.
 */
export const FOLDED_TAB_TOUCH = 52;

/**
 * Which of the two layouts a window width gets.
 *
 * @param {number} width the width of the canvas's own window, in pixels.
 * @returns {"narrow" | "wide"}
 */
export function layoutFor(width) {
  return width <= NARROW_MAX ? "narrow" : "wide";
}

/**
 * Whether each panel starts open when nothing is remembered.
 *
 * A wide window has room for both, and a design is easier to read with the tree
 * and the inspector beside it. A phone has room for the design: a sheet opens
 * on request.
 *
 * @param {"narrow" | "wide"} layout
 * @returns {{left: boolean, right: boolean}}
 */
export function defaultOpen(layout) {
  const open = layout === "wide";
  return { left: open, right: open };
}

/**
 * Never narrower than a usable column, and never so wide that the canvas — or
 * the other panel — is squeezed out of the window.
 *
 * The ceiling used to be half the window per side, which is a rule that only
 * holds while one panel is open. Measured against the space that is actually
 * left, the two sides cannot starve the middle.
 *
 * @param {"left" | "right"} side the panel being clamped.
 * @param {number} width the width asked for.
 * @param {{panels: {left: {open: boolean, width: number}, right: {open: boolean, width: number}}, windowWidth: number}} geometry
 * @returns {number} the width that fits.
 */
export function clampPanel(side, width, { panels, windowWidth }) {
  const other = side === "left" ? "right" : "left";
  const otherTrack = panels[other].open ? panels[other].width + PANEL_GUTTER : 0;
  const ceiling = Math.max(PANEL_MIN, windowWidth - otherTrack - PANEL_GUTTER - CANVAS_MIN);
  return Math.round(Math.min(Math.max(width, PANEL_MIN), ceiling));
}

/**
 * Bring both panels back inside the window.
 *
 * Two passes, because the ceiling of one side is computed from the other: a
 * shrink on the right can be what makes room on the left.
 *
 * @param {{left: {open: boolean, width: number}, right: {open: boolean, width: number}}} panels
 * @param {number} windowWidth
 * @returns {{left: number, right: number}} the widths to keep.
 */
export function clampPanelWidths(panels, windowWidth) {
  const widths = { left: panels.left.width, right: panels.right.width };
  const probe = () => ({
    left: { open: panels.left.open, width: widths.left },
    right: { open: panels.right.open, width: widths.right },
  });
  widths.left = clampPanel("left", widths.left, { panels: probe(), windowWidth });
  widths.right = clampPanel("right", widths.right, { panels: probe(), windowWidth });
  widths.right = clampPanel("right", widths.right, { panels: probe(), windowWidth });
  widths.left = clampPanel("left", widths.left, { panels: probe(), windowWidth });
  return widths;
}

/**
 * What each panel contributes to the layout, as the four widths the grid reads.
 *
 * A sheet takes no track and no gutter: the canvas is the whole column, and the
 * sheet floats over it. `edgeLeft`/`edgeRight` are the folded-panel tab slots,
 * and a sheet leaves none — its tab lives in the bar, which the stylesheet
 * insets itself.
 *
 * @param {{layout: "narrow" | "wide", panels: {left: {open: boolean, width: number}, right: {open: boolean, width: number}}, tab?: number}} geometry
 *   `tab` is the width a folded panel's control keeps in the bar.
 * @returns {{left: number, gutterLeft: number, right: number, gutterRight: number, edgeLeft: number, edgeRight: number}}
 */
export function trackWidths({ layout, panels, tab = FOLDED_TAB }) {
  if (layout === "narrow") {
    return { left: 0, gutterLeft: 0, right: 0, gutterRight: 0, edgeLeft: 0, edgeRight: 0 };
  }
  const left = panels.left.open ? panels.left.width : 0;
  const right = panels.right.open ? panels.right.width : 0;
  return {
    left,
    gutterLeft: panels.left.open ? PANEL_GUTTER : 0,
    right,
    gutterRight: panels.right.open ? PANEL_GUTTER : 0,
    edgeLeft: panels.left.open ? 0 : tab,
    edgeRight: panels.right.open ? 0 : tab,
  };
}

/**
 * The open flags after one panel's control is pressed.
 *
 * On a phone there is room for one sheet: opening one closes the other. Closing
 * one leaves the other exactly as it was, because closing is not a request to
 * open something.
 *
 * @param {{left: {open: boolean}, right: {open: boolean}}} panels
 * @param {"left" | "right"} side the panel whose control was pressed.
 * @param {"narrow" | "wide"} layout
 * @returns {{left: boolean, right: boolean}}
 */
export function toggleOpen(panels, side, layout) {
  const other = side === "left" ? "right" : "left";
  const open = !panels[side].open;
  const flags = { left: panels.left.open, right: panels.right.open };
  flags[side] = open;
  if (layout === "narrow" && open) flags[other] = false;
  return flags;
}
