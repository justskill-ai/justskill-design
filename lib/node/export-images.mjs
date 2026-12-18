/**
 * lib/node/export-images.mjs — render exported pages as one image per page.
 *
 * This is the loop `preview` and `export --all --format <image>` share. It takes
 * the page results the HTML exporter already built, writes each one through
 * `exportFile`, and returns the report the CLI prints. The renderer can be
 * injected so tests do not have to start a browser.
 *
 * Node-only: `lib/` is served to the canvas, which must never download `node:fs`.
 */

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { ExportFormatError, IMAGE_FORMATS, extensionFor } from "../export-svg.mjs";
import { exportFile } from "./export-svg.mjs";

/**
 * @param {object} options `{ pages, format, outDir, scale, size, raster, render }`
 * @returns {Promise<Array<{ file: string, page: string, bytes: number, route?: string }>>}
 */
export async function renderPagesAsImages(options) {
  const format = String(options.format).toLowerCase();
  if (!IMAGE_FORMATS.has(format)) {
    throw new ExportFormatError(
      "export/unknown-format",
      `There is no ${format} writer.`,
      "Formats: html, svg, png, jpeg, webp.",
    );
  }

  const dir = resolve(options.outDir);
  mkdirSync(dir, { recursive: true });

  const render = options.render ?? exportFile;
  const extension = extensionFor(format);
  const written = [];

  for (const item of options.pages) {
    const target = join(dir, `${item.page.id}.${extension}`);
    const result = await render({
      html: item.html,
      page: item.page,
      format,
      out: target,
      scale: options.scale,
      size: options.size,
      raster: options.raster,
    });
    const row = { file: result.path, page: item.page.id, bytes: result.bytes };
    if (result.route) row.route = result.route;
    written.push(row);
  }

  return written;
}
