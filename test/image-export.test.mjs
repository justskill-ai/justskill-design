/**
 * Image export's housekeeping, and the two paths that use it.
 *
 * A browser render needs an intermediate HTML page. That page is scaffolding:
 * it must live outside the project and disappear whether the render succeeds
 * or fails. `preview` and `export --all --format <image>` share the same loop,
 * which is tested with an injected renderer rather than a real browser.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ExportFormatError } from "../lib/export-svg.mjs";
import { exportFile } from "../lib/node/export-svg.mjs";
import { renderPagesAsImages } from "../lib/node/export-images.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const CLI = join(ROOT, "design.mjs");

const DESIGN = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Two</title>
<meta name="design-schema" content="3.0">
<style>:root{--color-ink:#111827}</style>
<style>section[data-type="page"]{margin:0 0 24px}</style>
</head>
<body>
<section data-id="home" data-type="page" data-name="Home" style="width:200px;height:300px">
  <p data-id="home__title" data-type="text" style="font-size:16px;color:var(--color-ink)">Home</p>
</section>
<section data-id="settings" data-type="page" data-name="Settings" style="width:200px;height:300px">
  <p data-id="settings__title" data-type="text" style="font-size:16px;color:var(--color-ink)">Settings</p>
</section>
</body>
</html>
`;

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "justskill-image-test-"));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test("image export uses a private OS temp directory and removes it", async () => {
  const { dir, clean } = workspace();
  try {
    let workDir;
    let htmlPath;
    const out = join(dir, "home.png");
    const written = await exportFile({
      html: DESIGN,
      page: { id: "home", width: 200, height: 300 },
      format: "png",
      out,
      renderToImage: async (options) => {
        workDir = dirname(options.htmlPath);
        htmlPath = options.htmlPath;
        assert.equal(readFileSync(htmlPath, "utf8"), DESIGN);
        assert.ok(workDir.startsWith(tmpdir()), `work directory should be under ${tmpdir()}, got ${workDir}`);
        assert.notEqual(workDir, join(process.cwd(), ".justskill-design-tmp"));
        writeFileSync(options.outPath, "png");
        return { path: options.outPath, bytes: 3, route: "chrome (Fake)", browser: "Fake" };
      },
    });

    assert.equal(written.path, out);
    assert.equal(readFileSync(out, "utf8"), "png");
    assert.ok(!existsSync(htmlPath), "the intermediate HTML page was removed");
    assert.ok(!existsSync(workDir), "the work directory was removed");
  } finally {
    clean();
  }
});

test("a failed render still removes its work directory", async () => {
  const { dir, clean } = workspace();
  try {
    let workDir;
    await assert.rejects(
      exportFile({
        html: DESIGN,
        page: { id: "home", width: 200, height: 300 },
        format: "png",
        out: join(dir, "home.png"),
        renderToImage: async (options) => {
          workDir = dirname(options.htmlPath);
          throw new Error("browser refused");
        },
      }),
      /browser refused/,
    );
    assert.ok(!existsSync(workDir), "the work directory was removed on failure");
  } finally {
    clean();
  }
});

test("a page set exports one image per page under the page's id", async () => {
  const { dir, clean } = workspace();
  try {
    const outDir = join(dir, "shots");
    const calls = [];
    const written = await renderPagesAsImages({
      pages: [
        { page: { id: "home" }, html: "home html" },
        { page: { id: "settings" }, html: "settings html" },
      ],
      format: "png",
      outDir,
      scale: 2,
      render: async (options) => {
        calls.push(options);
        writeFileSync(options.out, options.html);
        return { path: options.out, bytes: Buffer.byteLength(options.html), route: "chrome (Fake)" };
      },
    });

    assert.deepEqual(calls.map((call) => call.out), [join(outDir, "home.png"), join(outDir, "settings.png")]);
    assert.deepEqual(calls.map((call) => call.format), ["png", "png"]);
    assert.deepEqual(calls.map((call) => call.scale), [2, 2]);
    assert.equal(readFileSync(join(outDir, "home.png"), "utf8"), "home html");
    assert.deepEqual(written.map((item) => item.page), ["home", "settings"]);
    assert.ok(written.every((item) => item.route === "chrome (Fake)"));
  } finally {
    clean();
  }
});

test("a format that is not an image is refused before anything is written", async () => {
  const { dir, clean } = workspace();
  try {
    const outDir = join(dir, "not-written");
    await assert.rejects(
      renderPagesAsImages({
        pages: [{ page: { id: "home" }, html: "<p>hi</p>" }],
        format: "html",
        outDir,
        render: async () => {
          throw new Error("must not run");
        },
      }),
      (error) => error instanceof ExportFormatError && error.code === "export/unknown-format",
    );
    assert.ok(!existsSync(outDir), "the output directory was not created");
  } finally {
    clean();
  }
});

test("export --all --format svg writes one SVG per page, not HTML", () => {
  const { dir, clean } = workspace();
  try {
    const design = join(dir, "design.html");
    const outDir = join(dir, "dist");
    writeFileSync(design, DESIGN, "utf8");
    const r = spawnSync(process.execPath, [CLI, "export", design, "--all", "--format", "svg", "-o", outDir, "--json"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.deepEqual(report.written.map((item) => item.page), ["home", "settings"]);
    assert.ok(existsSync(join(outDir, "home.svg")));
    assert.ok(existsSync(join(outDir, "settings.svg")));
    assert.ok(!existsSync(join(outDir, "home.html")));
  } finally {
    clean();
  }
});
