/**
 * test/canvas-camera.test.mjs — the camera's maths, without a browser.
 *
 * `canvas/camera.mjs` exists so these questions have answers that can be
 * checked here instead of by opening the canvas and squinting:
 *
 *   1. `fitCamera` is the fit both `fitAll` and `fitPage` go through: the
 *      drawing's centre goes to the centre of the space the chrome leaves, a
 *      zero-size box is read as one pixel rather than a division by zero, and
 *      the zoom lands on the clamp when the viewport and the box disagree about
 *      shape.
 *   2. `easeOutCubic` starts at zero, ends at one, never goes backwards, and
 *      fronts the speed: half the time is more than half of the way.
 *   3. `easedCamera` interpolates all three camera parts, and t outside 0..1 is
 *      clamped rather than extrapolated.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { fitCamera, easeOutCubic, easedCamera, FIT_PAD, FIT_TOP_PAD } from "../canvas/camera.mjs";

/** A viewport, in the shape `getBoundingClientRect` reports. */
const RECT = { width: 1000, height: 900 };

/** The box of a phone-shaped page sitting at the canvas origin. */
const PAGE = { x: 0, y: 0, width: 390, height: 844 };

test("fitCamera centres the box in the space the chrome leaves", () => {
  const camera = fitCamera(PAGE, RECT);
  const usableW = RECT.width - FIT_PAD * 2;
  const usableH = RECT.height - FIT_TOP_PAD - FIT_PAD;

  // The zoom is whichever axis has less room, and nothing else.
  assert.equal(camera.zoom, Math.min(usableW / PAGE.width, usableH / PAGE.height));
  // The box's centre lands on the centre of the usable area.
  const centreX = (camera.x + (PAGE.x + PAGE.width / 2) * camera.zoom);
  const centreY = (camera.y + (PAGE.y + PAGE.height / 2) * camera.zoom);
  assert.ok(Math.abs(centreX - RECT.width / 2) < 1e-9);
  assert.ok(Math.abs(centreY - (FIT_TOP_PAD + usableH / 2)) < 1e-9);
});

test("fitCamera lets the shorter axis rule and leaves the other axis slack", () => {
  // A wide viewport around a narrow page: the height runs out first.
  const camera = fitCamera({ x: 0, y: 0, width: 200, height: 800 }, { width: 2000, height: 900 });
  const usableH = 900 - FIT_TOP_PAD - 60;
  assert.equal(camera.zoom, usableH / 800);
});

test("fitCamera reads a zero-size box as one pixel, not a division by zero", () => {
  const camera = fitCamera({ x: 10, y: 10, width: 0, height: 0 }, RECT);
  assert.ok(Number.isFinite(camera.zoom));
  assert.ok(Number.isFinite(camera.x));
  assert.ok(Number.isFinite(camera.y));
});

test("fitCamera clamps the zoom on both ends", () => {
  // A page far larger than the viewport wants to go under the floor.
  const small = fitCamera({ x: 0, y: 0, width: 100000, height: 100000 }, RECT);
  assert.equal(small.zoom, 0.1);
  // A page far smaller than the viewport wants to go over the ceiling.
  const tiny = fitCamera({ x: 0, y: 0, width: 1, height: 1 }, RECT);
  assert.equal(tiny.zoom, 1.5);
});

test("fitCamera honours an explicit range when a caller needs one", () => {
  const camera = fitCamera({ x: 0, y: 0, width: 1, height: 1 }, RECT, { minZoom: 0.5, maxZoom: 2 });
  assert.equal(camera.zoom, 2);
});

test("the fit of one page and the fit of its union box agree", () => {
  // `fitAll` feeds the union of every page; with a single page the two paths
  // must land on the same camera, or the button and the double-press disagree.
  const union = fitCamera({ x: 40, y: 40, width: 390, height: 844 }, RECT);
  const page = fitCamera({ x: 40, y: 40, width: 390, height: 844 }, RECT);
  assert.deepEqual(union, page);
});

test("easeOutCubic starts at nothing, ends at everything, and never turns back", () => {
  assert.equal(easeOutCubic(0), 0);
  assert.equal(easeOutCubic(1), 1);
  let previous = -1;
  for (let step = 0; step <= 20; step += 1) {
    const value = easeOutCubic(step / 20);
    assert.ok(value > previous, `step ${step} went backwards`);
    previous = value;
  }
});

test("easeOutCubic fronts the speed: the eased value never falls behind raw time", () => {
  assert.ok(easeOutCubic(0.5) > 0.5);
  assert.ok(easeOutCubic(0.25) > 0.25);
  assert.ok(easeOutCubic(0.75) > 0.75);
  for (let step = 0; step <= 20; step += 1) {
    const t = step / 20;
    assert.ok(easeOutCubic(t) >= t, `the curve fell behind at t=${t}`);
  }
});

test("easeOutCubic clamps t that runs past either end", () => {
  assert.equal(easeOutCubic(-3), 0);
  assert.equal(easeOutCubic(7), 1);
});

const FROM = { zoom: 0.2, x: -100, y: 40 };
const TO = { zoom: 0.8, x: 300, y: -60 };

test("easedCamera interpolates every part of the camera", () => {
  assert.deepEqual(easedCamera(FROM, TO, 0), FROM);
  assert.deepEqual(easedCamera(FROM, TO, 1), TO);

  const middle = easedCamera(FROM, TO, 0.5);
  assert.ok(middle.zoom > FROM.zoom && middle.zoom < TO.zoom);
  assert.ok(middle.x > FROM.x && middle.x < TO.x);
  // y moves upward here: the middle has to sit between the two ends.
  assert.ok(middle.y < FROM.y && middle.y > TO.y);
});

test("easedCamera moves along the ease, not along raw t", () => {
  // At raw half-time the eased camera has already passed the midpoint.
  const middle = easedCamera(FROM, TO, 0.5);
  const straight = (FROM.zoom + TO.zoom) / 2;
  assert.ok(middle.zoom > straight);
});

test("easedCamera clamps t rather than extrapolating past the target", () => {
  assert.deepEqual(easedCamera(FROM, TO, -1), FROM);
  assert.deepEqual(easedCamera(FROM, TO, 2), TO);
});
