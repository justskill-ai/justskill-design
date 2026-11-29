/**
 * test/canvas-layout.test.mjs — panel geometry and the two layouts, without a browser.
 *
 * `canvas/layout.mjs` exists so these questions have answers that can be checked
 * here instead of by opening the canvas and squinting. Four of them were bugs in
 * the shipped canvas at some point:
 *
 *   1. Two panels at half the window each add up to more than the window; the
 *      centre track resolves to zero and the canvas and its two buttons go with
 *      it. `clampPanelWidths` has to leave `CANVAS_MIN` standing, whatever the
 *      two sides ask for.
 *   2. A folded panel leaves no track behind, and its tab needs a slot in the
 *      bar, or the pills sit on top of the button that reopens the panel.
 *   3. A phone gets one column and no tracks at all, because the panels are
 *      sheets over the canvas rather than columns beside it.
 *   4. A phone has room for one sheet: opening one closes the other.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CANVAS_MIN, FOLDED_TAB, FOLDED_TAB_TOUCH, NARROW_MAX, PANEL_DEFAULT, PANEL_GUTTER, PANEL_MIN,
  clampPanel, clampPanelWidths, defaultOpen, layoutFor, toggleOpen, trackWidths,
} from "../canvas/layout.mjs";

/** A panel pair in the shape the canvas keeps it in. */
const panelsOf = ({ left = PANEL_DEFAULT.left, right = PANEL_DEFAULT.right, openLeft = true, openRight = true } = {}) => ({
  left: { open: openLeft, width: left },
  right: { open: openRight, width: right },
});

// -- which layout -------------------------------------------------------------

test("a phone and a narrow sidebar are narrow, a laptop is wide", () => {
  for (const width of [320, 390, 430, 744, 820, 839, 840]) {
    assert.equal(layoutFor(width), "narrow", `${width} should be narrow`);
  }
  for (const width of [841, 1024, 1180, 1440]) {
    assert.equal(layoutFor(width), "wide", `${width} should be wide`);
  }
  assert.equal(NARROW_MAX, 840);
});

test("nothing remembered: a wide window opens both panels, a phone opens neither", () => {
  assert.deepEqual(defaultOpen("wide"), { left: true, right: true });
  assert.deepEqual(defaultOpen("narrow"), { left: false, right: false });
});

// -- tracks -------------------------------------------------------------------

test("two open panels take their widths and both gutters", () => {
  assert.deepEqual(trackWidths({ layout: "wide", panels: panelsOf() }), {
    left: 240, gutterLeft: PANEL_GUTTER, right: 260, gutterRight: PANEL_GUTTER, edgeLeft: 0, edgeRight: 0,
  });
});

test("a folded panel takes no track, no gutter, and interleaves a tab slot", () => {
  const tracks = trackWidths({ layout: "wide", panels: panelsOf({ openLeft: false }) });
  assert.equal(tracks.left, 0);
  assert.equal(tracks.gutterLeft, 0);
  assert.equal(tracks.edgeLeft, FOLDED_TAB);
  assert.equal(tracks.right, PANEL_DEFAULT.right);
  assert.equal(tracks.edgeRight, 0);
});

test("a narrow layout takes no track even with both panels open", () => {
  const tracks = trackWidths({ layout: "narrow", panels: panelsOf() });
  assert.deepEqual(tracks, {
    left: 0, gutterLeft: 0, right: 0, gutterRight: 0, edgeLeft: 0, edgeRight: 0,
  });
});

test("a folded panel's tab slot widens for a fingertip", () => {
  const folded = panelsOf({ openLeft: false });
  assert.equal(trackWidths({ layout: "wide", panels: folded }).edgeLeft, FOLDED_TAB);
  assert.equal(
    trackWidths({ layout: "wide", panels: folded, tab: FOLDED_TAB_TOUCH }).edgeLeft,
    FOLDED_TAB_TOUCH,
  );
  // The slot has to hold a 44px target and the 8px gap the pills already use.
  assert.ok(FOLDED_TAB_TOUCH >= 44 + 8, `the tab slot is ${FOLDED_TAB_TOUCH}px`);
});

// -- clamping -----------------------------------------------------------------

test("a panel never goes below its minimum", () => {
  assert.equal(clampPanel("left", 20, { panels: panelsOf(), windowWidth: 1440 }), PANEL_MIN);
});

test("a panel never squeezes the canvas out of the window", () => {
  const panels = panelsOf();
  const ceiling = 1000 - (PANEL_DEFAULT.right + PANEL_GUTTER) - PANEL_GUTTER - CANVAS_MIN;
  assert.equal(clampPanel("left", 2000, { panels, windowWidth: 1000 }), ceiling);
  // A closed neighbour leaves its room to this one.
  const closed = panelsOf({ openRight: false });
  assert.equal(
    clampPanel("left", 2000, { panels: closed, windowWidth: 1000 }),
    1000 - PANEL_GUTTER - CANVAS_MIN,
  );
});

test("two panels dragged to half the window each still leave a canvas", () => {
  const panels = panelsOf({ left: 450, right: 450 });
  const widths = clampPanelWidths(panels, 900);
  const tracks = trackWidths({ layout: "wide", panels: {
    left: { open: true, width: widths.left },
    right: { open: true, width: widths.right },
  } });
  const canvas = 900 - tracks.left - tracks.gutterLeft - tracks.right - tracks.gutterRight;
  assert.ok(canvas >= CANVAS_MIN, `canvas was ${canvas}px`);
  assert.ok(widths.left >= PANEL_MIN);
  assert.ok(widths.right >= PANEL_MIN);
});

test("a window too narrow for both minimums still keeps the canvas on its floor", () => {
  const widths = clampPanelWidths(panelsOf({ left: 900, right: 900 }), 500);
  assert.ok(widths.left >= PANEL_MIN, `left was ${widths.left}`);
  assert.ok(widths.right >= PANEL_MIN, `right was ${widths.right}`);
  const canvas = 500 - widths.left - PANEL_GUTTER - widths.right - PANEL_GUTTER;
  assert.equal(canvas, CANVAS_MIN);
});

test("clamping an already-fitting pair changes nothing", () => {
  assert.deepEqual(clampPanelWidths(panelsOf(), 1440), { left: PANEL_DEFAULT.left, right: PANEL_DEFAULT.right });
});

// -- opening and closing ------------------------------------------------------

test("on a wide window a panel opens and closes on its own", () => {
  const both = panelsOf();
  assert.deepEqual(toggleOpen(both, "left", "wide"), { left: false, right: true });
  assert.deepEqual(toggleOpen(both, "right", "wide"), { left: true, right: false });
});

test("on a phone opening one sheet closes the other", () => {
  const closed = panelsOf({ openLeft: false, openRight: false });
  assert.deepEqual(toggleOpen(closed, "left", "narrow"), { left: true, right: false });
  // Opening the other side swaps, it does not add.
  assert.deepEqual(toggleOpen({ left: { open: true }, right: { open: false } }, "right", "narrow"), { left: false, right: true });
  // Closing is not a request to open the neighbour.
  assert.deepEqual(toggleOpen({ left: { open: true }, right: { open: false } }, "left", "narrow"), { left: false, right: false });
});
