/**
 * `node design.mjs preview <file> --page <data-id> | --all [--scale n]`
 *
 * Render pages only to look at them. This is not `export`: a preview is PNG,
 * goes under the operating system's temp directory, and never touches the
 * project or the design file. The design loop uses it so an agent can check
 * pixels without writing its own screenshot script or browser profile.
 */

import { CliError, EXIT_INVALID, EXIT_OK, SHARED_FLAGS, out, parseArgs, readDesignFile } from "../cli.mjs";
import { renderPreview } from "../preview.mjs";

export const USAGE = `Usage: node design.mjs preview <file> [options]

  --page <data-id>   render one page
  --all              render every page
  --scale <n>        image scale, 1 to 3 (default 1)
  --json             print the image paths as JSON
  --quiet            print nothing
  --help             print this usage

One of --page or --all is required. PNGs are written under the operating
system's temp directory and their absolute paths are printed; nothing is
written into the project and the design file is not changed. A preview is for
checking the design; deliver with \`export\`.

Exit codes: 0 written, 1 refused, 2 unreadable or bad arguments.`;

export default async function run(argv) {
  const { values, positionals } = parseArgs(argv, {
    flags: {
      ...SHARED_FLAGS,
      page: { type: "string" },
      all: { type: "boolean" },
      scale: { type: "string" },
    },
    positionals: { min: 1, max: 1 },
    usage: USAGE,
  });

  if (values.help) {
    out(USAGE);
    return EXIT_OK;
  }

  const wantsAll = values.all === true;
  const hasPage = typeof values.page === "string" && values.page !== "";
  if (hasPage === wantsAll) {
    throw new CliError(
      `${hasPage ? "preview takes --page <data-id> or --all, not both." : "preview needs --page <data-id> or --all."}\n\n${USAGE}`,
    );
  }

  const file = positionals[0];
  const loaded = await readDesignFile(file);
  const module = await import("../../export-html.mjs");

  let results;
  try {
    results = wantsAll
      ? module.exportAllPages(loaded.doc)
      : [module.exportPage(loaded.doc, { page: values.page })];
  } catch (error) {
    return refuse(error);
  }

  let written;
  try {
    written = await renderPreview({
      file: loaded.file,
      results,
      scale: values.scale === undefined ? 1 : Number(values.scale),
    });
  } catch (error) {
    return refuse(error);
  }

  if (values.json) {
    out(JSON.stringify({
      ok: true,
      verb: "preview",
      pages: written.map((item) => ({ id: item.page, file: item.file, bytes: item.bytes })),
    }));
    return EXIT_OK;
  }

  for (const item of written) {
    out(`${item.page} → ${item.file}`, { quiet: values.quiet });
  }
  return EXIT_OK;
}

function refuse(error) {
  const hint = error && error.hint ? `\n  ${error.hint}` : "";
  out(`REFUSED  ${error && error.message ? error.message : String(error)}${hint}`);
  return EXIT_INVALID;
}
