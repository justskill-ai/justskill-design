/**
 * test/canvas-gestures.test.mjs — the finger's maths, without a phone.
 *
 * `canvas/gestures.mjs` exists for the same reason `camera.mjs` does: a pinch is
 * a promise ("the drawing stays under my fingers"), and a promise is testable.
 * What is pinned here:
 *
 *   1. The world point under the midpoint where the gesture started is still
 *      under the midpoint now — through a zoom, and through a two-finger drag,
 *      which is the same formula with a ratio of 1.
 *   2. The zoom stops at the same limits the wheel stops at, and a degenerate
 *      finger distance is a ratio of 1 rather than a division by zero.
 *   3. A pinch that ends within 5% of 1:1 lands exactly on it, holding the
 *      anchor still; one that ends anywhere else is left alone.
 *   4. The press table: the mouse and the finger are different gestures.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  SNAP_TO_ONE, ZOOM_MAX, ZOOM_MIN, clampZoom, pinchCamera, pinchRatio, pressIntent, snapToOne,
} from "../canvas/gestures.mjs";

/** The world point under a viewport point, in the camera's own coordinates. */
const worldOf = (camera, point) => ({
  x: (point.x - camera.x) / camera.zoom,
  y: (point.y - camera.y) / camera.zoom,
});

const near = (actual, expected, message) => {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual} vs ${expected}`);
};

// -- the ratio ----------------------------------------------------------------

test("a pinch scaled the drawing by the distance it gained", () => {
  assert.equal(pinchRatio(100, 200), 2);
  assert.equal(pinchRatio(200, 100), 0.5);
  assert.equal(pinchRatio(80, 80), 1);
});

test("a degenerate finger distance is a ratio of 1, not a division by zero", () => {
  assert.equal(pinchRatio(0, 120), 1);
  assert.equal(pinchRatio(120, 0), 0);
  assert.equal(pinchRatio(100, Number.NaN), 1);
});

// -- the camera ---------------------------------------------------------------

test("the world point under the midpoint stays under the midpoint", () => {
  const camera = { x: 40, y: 60, zoom: 0.8 };
  const from = { x: 200, y: 400 };
  const to = { x: 260, y: 330 };
  const next = pinchCamera({ camera, from, to, ratio: 1.5 });

  near(next.zoom, 0.8 * 1.5, "zoom followed the ratio");
  const held = worldOf(camera, from);
  const landed = worldOf(next, to);
  near(landed.x, held.x, "held x");
  near(landed.y, held.y, "held y");
});

test("two fingers moving together pan the canvas by their own delta", () => {
  const camera = { x: 0, y: 0, zoom: 1 };
  const from = { x: 300, y: 300 };
  const to = { x: 340, y: 260 };
  const next = pinchCamera({ camera, from, to, ratio: 1 });
  assert.deepEqual(next, { zoom: 1, x: 40, y: -40 });
});

test("a pinch cannot leave the zoom ladder the wheel uses", () => {
  assert.equal(pinchCamera({ camera: { x: 0, y: 0, zoom: 3.5 }, from: { x: 0, y: 0 }, to: { x: 0, y: 0 }, ratio: 2 }).zoom, ZOOM_MAX);
  assert.equal(pinchCamera({ camera: { x: 0, y: 0, zoom: 0.11 }, from: { x: 0, y: 0 }, to: { x: 0, y: 0 }, ratio: 0.1 }).zoom, ZOOM_MIN);
  assert.equal(clampZoom(2), 2);
  assert.equal(ZOOM_MIN, 0.1);
  assert.equal(ZOOM_MAX, 4);
});

// -- landing on 1:1 -----------------------------------------------------------

test("a pinch that ends near 1:1 lands exactly on it", () => {
  const anchor = { x: 320, y: 500 };
  const camera = { x: 120, y: 90, zoom: 1 + SNAP_TO_ONE * 0.5 };
  const next = snapToOne(camera, anchor);

  assert.equal(next.zoom, 1);
  const held = worldOf(camera, anchor);
  const landed = worldOf(next, anchor);
  near(landed.x, held.x, "held x");
  near(landed.y, held.y, "held y");
});

test("a pinch that ends anywhere else is left alone", () => {
  const camera = { x: 0, y: 0, zoom: 1.4 };
  assert.equal(snapToOne(camera, { x: 10, y: 10 }), camera);
  const exact = { x: 0, y: 0, zoom: 1 };
  assert.equal(snapToOne(exact, { x: 10, y: 10 }), exact);
});

// -- the press table ----------------------------------------------------------

test("a mouse press selects and drags, except on a handle or a page label", () => {
  assert.equal(pressIntent({ touch: false }), "pick");
  assert.equal(pressIntent({ touch: false, onSelection: true }), "pick");
  assert.equal(pressIntent({ touch: false, onHandle: true }), "resize");
  assert.equal(pressIntent({ touch: false, onLabel: true }), "page-move");
  assert.equal(pressIntent({ touch: false, onBackground: true }), "pan");
});

test("a finger press pans unless it lands on what is already selected", () => {
  assert.equal(pressIntent({ touch: true }), "pan");
  assert.equal(pressIntent({ touch: true, onSelection: true }), "move");
  assert.equal(pressIntent({ touch: true, onBackground: true, onSelection: true }), "pan");
  assert.equal(pressIntent({ touch: true, onHandle: true, onSelection: true }), "resize");
  assert.equal(pressIntent({ touch: true, onLabel: true, onSelection: true }), "page-move");
});
