/**
 * Touch gestures, as arithmetic and as a rule about presses.
 *
 * `app.mjs` reads the pointer and writes the camera; the two decisions a finger
 * needs — what a pinch lands on, and what a press means — live here so they can
 * be checked without opening the canvas on a phone.
 *
 * The pinch is not a wheel event with a nicer name: two fingers have a midpoint
 * and a distance, and the camera has to keep the world point under that midpoint
 * for the whole gesture. A wheel zooms around one point; a pinch zooms *and*
 * pans, because both fingers move. Getting that wrong shows up as a drawing that
 * slides out from under your fingers while you zoom, which is the one thing a
 * touch canvas must not do.
 */

/** The zoom limits a gesture may land on. The wheel clamps to the same pair. */
export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 4;

/**
 * How close to 1:1 a pinch has to end to be put exactly on it.
 *
 * `crossesOne` in app.mjs stops a *step* from stepping over 1:1, which is how the
 * zoom ladder can reach a true 100%. A pinch has no steps: it arrives wherever
 * the fingers left it, so it would pass 1:1 without ever stopping on it. Five
 * percent at release is close enough that the reader meant 100%.
 */
export const SNAP_TO_ONE = 0.05;

/** The zoom a factor would produce, kept inside the ladder. */
export function clampZoom(zoom) {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
}

/**
 * How much a pinch has scaled the drawing by.
 *
 * @param {number} fromDistance the finger distance the gesture started at.
 * @param {number} toDistance the finger distance now.
 * @returns {number} the factor, or 1 when the start distance is degenerate.
 */
export function pinchRatio(fromDistance, toDistance) {
  if (!(fromDistance > 0) || !Number.isFinite(toDistance)) return 1;
  return toDistance / fromDistance;
}

/**
 * The camera a pinch lands on.
 *
 * The world point under `from` is put under `to`: that one line is both the zoom
 * and the pan, because a two-finger drag moves `to` without changing `ratio`.
 *
 * @param {{camera: {x: number, y: number, zoom: number}, from: {x: number, y: number}, to: {x: number, y: number}, ratio: number}} input
 *   `camera` is the camera the gesture started at, `from` the midpoint it
 *   started at, `to` the midpoint now, `ratio` the distance factor.
 * @returns {{x: number, y: number, zoom: number}}
 */
export function pinchCamera({ camera, from, to, ratio }) {
  const zoom = clampZoom(camera.zoom * ratio);
  const worldX = (from.x - camera.x) / camera.zoom;
  const worldY = (from.y - camera.y) / camera.zoom;
  return { zoom, x: to.x - worldX * zoom, y: to.y - worldY * zoom };
}

/**
 * Put a zoom that ended near 1:1 exactly on it, keeping the point under the
 * anchor where it is.
 *
 * @param {{x: number, y: number, zoom: number}} camera
 * @param {{x: number, y: number}} anchor the point to hold still, in viewport pixels.
 * @param {number} [tolerance] how close counts as 1:1.
 * @returns {{x: number, y: number, zoom: number}} the same camera when it is not close.
 */
export function snapToOne(camera, anchor, tolerance = SNAP_TO_ONE) {
  if (Math.abs(camera.zoom - 1) > tolerance || camera.zoom === 1) return camera;
  const scale = 1 / camera.zoom;
  return {
    zoom: 1,
    x: anchor.x - (anchor.x - camera.x) * scale,
    y: anchor.y - (anchor.y - camera.y) * scale,
  };
}

/**
 * What a press means.
 *
 * The mouse and the finger are told apart on purpose. A mouse press on an element
 * selects it and then drags it — one gesture, and the pointer is precise enough
 * to mean it. A finger cannot mean both: it covers the thing it presses, and a
 * press that starts a drag whenever it lands on a page leaves nowhere to pan a
 * canvas whose pages fill the screen. So on touch a press outside the current
 * selection pans, and a press that does not move is a tap that selects; a press
 * *inside* the selection moves the thing the reader has already chosen.
 *
 * @param {{touch: boolean, onHandle?: boolean, onLabel?: boolean, onBackground?: boolean, onSelection?: boolean}} press
 * @returns {"resize" | "page-move" | "move" | "pan" | "pick"}
 *   `pick` selects what is under the pointer and may drag it; `pan` also selects
 *   on a tap that never moved.
 */
export function pressIntent({ touch, onHandle = false, onLabel = false, onBackground = false, onSelection = false }) {
  if (onHandle) return "resize";
  if (onLabel) return "page-move";
  if (onBackground) return "pan";
  if (touch) return onSelection ? "move" : "pan";
  return "pick";
}
