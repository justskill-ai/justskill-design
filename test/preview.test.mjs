/**
 * `preview` is the agent's way to look at a page without building its own
 * screenshot harness. These tests pin the two promises that make that safe:
 * images live under the OS temp directory, and the design file is untouched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { previewDirectory, renderPreview } from "../lib/node/preview.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "design.mjs");

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "justskill-preview-test-"));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

const fakeRender = async (options) => {
  writeFileSync(options.out, options.html);
  return { path: options.out, bytes: Buffer.byteLength(options.html), route: "chrome (Fake)" };
};

test("a file's preview directory is stable and lives under the OS temp root", () => {
  const { dir, clean } = workspace();
  try {
    const file = join(dir, "design.html");
    const first = previewDirectory(file, { tmpdir: dir });
    const second = previewDirectory(file, { tmpdir: dir });
    assert.equal(first, second);
    assert.ok(first.startsWith(join(dir, "justskill-preview")));
    assert.match(first, /design-[0-9a-f]{8}$/);
    assert.notEqual(first, previewDirectory(join(dir, "other.html"), { tmpdir: dir }));
  } finally {
    clean();
  }
});

test("renderPreview replaces the previous images rather than piling them up", async () => {
  const { dir, clean } = workspace();
  try {
    const design = join(dir, "design.html");
    writeFileSync(design, "design bytes", "utf8");
    const directory = join(dir, "preview");
    mkdirSync(directory);
    writeFileSync(join(directory, "stale.txt"), "stale");
    const first = await renderPreview({
      file: design,
      results: [
        { page: { id: "home" }, html: "home" },
        { page: { id: "settings" }, html: "settings" },
      ],
      directory,
      render: fakeRender,
    });
    assert.deepEqual(first.map((item) => item.page), ["home", "settings"]);
    assert.ok(existsSync(join(directory, "home.png")));
    assert.ok(existsSync(join(directory, "settings.png")));
    assert.ok(!existsSync(join(directory, "stale.txt")), "the previous directory was cleared");

    await renderPreview({
      file: design,
      results: [{ page: { id: "home" }, html: "home" }],
      directory,
      render: fakeRender,
    });
    assert.ok(existsSync(join(directory, "home.png")));
    assert.ok(!existsSync(join(directory, "settings.png")), "the previous page image is gone");
    assert.equal(readFileSync(design, "utf8"), "design bytes", "the design file was not changed");
  } finally {
    clean();
  }
});

test("a failed render leaves no half-set of previews", async () => {
  const { dir, clean } = workspace();
  try {
    const design = join(dir, "design.html");
    const directory = join(dir, "preview");
    await assert.rejects(
      renderPreview({
        file: design,
        results: [
          { page: { id: "home" }, html: "home" },
          { page: { id: "settings" }, html: "settings" },
        ],
        directory,
        render: async (options) => {
          if (options.page.id === "settings") throw new Error("browser failed");
          return fakeRender(options);
        },
      }),
      /browser failed/,
    );
    assert.ok(!existsSync(directory), "the preview directory was removed after the failure");
  } finally {
    clean();
  }
});

test("the CLI requires exactly one of --page and --all", () => {
  const missing = spawnSync(process.execPath, [CLI, "preview", "missing-design.html"], { encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--page <data-id> or --all/);

  const both = spawnSync(process.execPath, [CLI, "preview", "missing-design.html", "--page", "home", "--all"], { encoding: "utf8" });
  assert.equal(both.status, 2);
  assert.match(both.stderr, /not both/);
});
