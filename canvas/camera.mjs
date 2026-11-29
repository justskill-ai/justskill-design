/**
 * Camera maths, without a browser.
 *
 * `app.mjs` owns the camera — it reads the pointer and writes the style — and
 * the decisions it used to make twice live here:
 *
 *   1. `fitCamera` is the fit as one function, not two: the bar floats over the
 *      viewport's top and a page label sits above each page, so a fit leaves
 *      room for both, and the centre of the drawing goes to the centre of the
 *      space that is left. `fitAll` feeds it the union box of every page,
 *      `fitPage` feeds it one page's box.
 *
 *   2. `easedCamera` interpolates a move, so a fit arrives as a short glide the
 *      pointer can interrupt, rather than a jump the eye has to parse.
 */

/** The zoom limits a fit may land on. Wheel zooms and pan clamp separately. */
export const FIT_MIN_ZOOM = 0.1;
export const FIT_MAX_ZOOM = 1.5;

/**
 * The chrome a fit leaves visible: 60px of margin on every side, and the 48px
 * bar plus one 8px gap above that. The top of the viewport is chrome now, and
 * fitting the drawing into all of it put the page labels under the pills.
 */
export const FIT_PAD = 60;
export const FIT_TOP_PAD = FIT_PAD + 56;

/**
 * The margin a fit leaves on a phone.
 *
 * 60px of air per side is a desktop's idea of breathing room: on a 390px screen
 * it hands a third of the width to nothing, and a 390×844 page lands at 69%. The
 * drawing is the reason the canvas is open, so the narrow layout keeps 20px a
 * side and measures the top from the bar it actually has — the touch bar is
 * taller than the mouse one, and a written-down constant would be wrong on one
 * of them.
 */
export const NARROW_FIT_PAD = 20;

/** How long an animated camera move takes. */
export const CAMERA_ANIMATE_MS = 200;

/**
 * Fit one box into one viewport rect.
 *
 * @param {{x: number, y: number, width: number, height: number}} bounds the box
 *   to fit, in canvas coordinates.
 * @param {{width: number, height: number}} rect the viewport's inner size.
 * @returns {{zoom: number, x: number, y: number}} the camera that fits it.
 */
export function fitCamera(bounds, rect, {
  minZoom = FIT_MIN_ZOOM,
  maxZoom = FIT_MAX_ZOOM,
  pad = FIT_PAD,
  topPad = FIT_TOP_PAD,
} = {}) {
  const usableW = rect.width - pad * 2;
  const usableH = rect.height - topPad - pad;
  // A box of no size would divide by zero, so it reads as one pixel wide.
  const zoom = Math.min(
    maxZoom,
    Math.max(minZoom, Math.min(usableW / (bounds.width || 1), usableH / (bounds.height || 1))),
  );
  return {
    zoom,
    x: rect.width / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: topPad + usableH / 2 - (bounds.y + bounds.height / 2) * zoom,
  };
}

/**
 * The eased share of a move: fast first, settling last. The curve is why a fit
 * reads as "the drawing came to me" instead of a machine step.
 */
export function easeOutCubic(t) {
  return 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
}

const lerp = (a, b, t) => a + (b - a) * t;

/**
 * The camera `t` of the way from `from` to `to`, with `t` eased.
 *
 * @param {{zoom: number, x: number, y: number}} from the camera it starts at.
 * @param {{zoom: number, x: number, y: number}} to the camera it ends at.
 * @param {number} t progress from 0 to 1.
 */
export function easedCamera(from, to, t) {
  const e = easeOutCubic(t);
  return {
    zoom: lerp(from.zoom, to.zoom, e),
    x: lerp(from.x, to.x, e),
    y: lerp(from.y, to.y, e),
  };
}
