/**
 * lib/node/preview.mjs — the image side of an AI self-check.
 *
 * A preview is not a deliverable. It lives in the operating system's temp
 * directory, keyed to the design file so a second preview replaces the first
 * instead of piling up under the project. The CLI verb only parses arguments
 * and prints what this module returns.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { basename, join, resolve } from "node:path";

import { renderPagesAsImages } from "./export-images.mjs";

function previewSlug(file) {
  const base = basename(file).replace(/\.[^.]+$/, "");
  return base.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 40) || "design";
}

/**
 * The directory one design file's previews live in.
 *
 * @param {string} file the design file's path
 * @param {{ tmpdir?: string }} [options]
 * @returns {string}
 */
export function previewDirectory(file, options = {}) {
  const root = resolve(options.tmpdir ?? os.tmpdir());
  const absolute = resolve(file);
  const hash = createHash("sha1").update(absolute).digest("hex").slice(0, 8);
  return join(root, "justskill-preview", `${previewSlug(absolute)}-${hash}`);
}

/**
 * Render the pages and replace the previous preview for this file.
 *
 * @param {object} options `{ file, results, scale, tmpdir, directory, render }`
 * @returns {Promise<Array<{ file: string, page: string, bytes: number }>>}
 */
export async function renderPreview(options) {
  const dir = options.directory ?? previewDirectory(options.file, { tmpdir: options.tmpdir });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    return await renderPagesAsImages({
      pages: options.results,
      format: "png",
      outDir: dir,
      scale: options.scale,
      render: options.render,
    });
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }
}
