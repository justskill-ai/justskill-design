import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DESIGN_MARKER, readDesignFile, scanWorkspace, SKIP_DIRS } from "../dsh/scan.js";
import { readSkill, SKILL_DESCRIPTION, SKILL_NAME } from "../dsh/skill.js";

const ROOT = new URL("..", import.meta.url).pathname;

function designDocument(title, pages = 2) {
  const body = Array.from({ length: pages }, (_, index) => (
    `<section data-id="page${index}" data-type="page" data-canvas="0,0" style="width:390px;height:844px">` +
    `<p data-id="page${index}__title" data-type="text" style="font-size:24px">${title} ${index}</p>` +
    `</section>`
  )).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
    `<meta name="design-schema" content="3.0"></head><body>${body}</body></html>`;
}

async function workspaceFixture() {
  const root = await mkdtemp(join(tmpdir(), "justskill-dsh-"));
  await writeFile(join(root, "design.html"), designDocument("Home", 3));
  await writeFile(join(root, "notes.html"), "<!doctype html><title>notes</title><p>not a design</p>");
  await mkdir(join(root, "nested"), { recursive: true });
  await writeFile(join(root, "nested", "checkout.html"), designDocument("Checkout", 1));
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(root, "node_modules", "pkg", "design.html"), designDocument("Ignored", 1));
  await mkdir(join(root, "deep", "a", "b"), { recursive: true });
  await writeFile(join(root, "deep", "a", "b", "design.html"), designDocument("Deep", 1));
  return root;
}

test("the design marker is the one the format already writes", () => {
  assert.equal(DESIGN_MARKER.test('<meta name="design-schema" content="3.0">'), true);
  assert.equal(DESIGN_MARKER.test("<meta content='3.0' name='design-schema'>"), true);
  assert.equal(DESIGN_MARKER.test('<meta name="theme-color" content="#fff">'), false);
});

test("readDesignFile reads a design and ignores ordinary HTML", async (t) => {
  const root = await workspaceFixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const design = await readDesignFile(join(root, "design.html"));
  assert.notEqual(design, null);
  assert.equal(design.name, "design.html");
  assert.equal(design.title, "Home");
  assert.equal(design.pages, 3);
  assert.match(design.uri, /^file:\/\//);
  assert.ok(design.size > 0);
  assert.ok(design.mtime > 0);

  assert.equal(await readDesignFile(join(root, "notes.html")), null);
});

test("scanWorkspace groups design files, skips ignored directories and respects depth", async (t) => {
  const root = await workspaceFixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await scanWorkspace({ path: root });
  const names = result.files.map((file) => file.name);
  assert.equal(names.includes("design.html"), true);
  assert.equal(names.includes("checkout.html"), true);
  assert.equal(result.files.some((file) => file.path.includes("node_modules")), false);
  assert.equal(result.incomplete, false);

  // depth 6 from root: design.html is depth 0, nested/checkout depth 1,
  // deep/a/b/design depth 3; all inside the default bound.
  assert.equal(result.files.length, 3);

  const shallow = await scanWorkspace({ path: root }, { maxDepth: 0 });
  assert.equal(shallow.files.length, 1);
  assert.equal(shallow.files[0].name, "design.html");

  const capped = await scanWorkspace({ path: root }, { maxFiles: 1 });
  assert.equal(capped.files.length, 1);
  assert.equal(capped.incomplete, true);
});

test("a scan that runs out of budget reports an incomplete empty result", async (t) => {
  const root = await workspaceFixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const result = await scanWorkspace({ path: root }, { deadline: Date.now() - 1 });
  assert.deepEqual(result.files, []);
  assert.equal(result.incomplete, true);
});

test("a root design file is found before a sibling directory can spend the budget", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "justskill-dsh-bfs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "design.html"), designDocument("Home", 1));
  await mkdir(join(root, "aaa"), { recursive: true });
  await writeFile(join(root, "aaa", "nested.html"), designDocument("Nested", 1));

  // Breadth-first: the root file is read before the scan descends into `aaa`,
  // so a capped scan still returns the file the picker was opened for.
  const capped = await scanWorkspace({ path: root }, { maxFiles: 1 });
  assert.equal(capped.files.length, 1);
  assert.equal(capped.files[0].name, "design.html");
  assert.equal(capped.incomplete, true);
});

test("scanWorkspace reports each file as it is found, shallow files first", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "justskill-dsh-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "design.html"), designDocument("Home", 1));
  await mkdir(join(root, "aaa"), { recursive: true });
  await writeFile(join(root, "aaa", "nested.html"), designDocument("Nested", 1));

  const seen = [];
  const result = await scanWorkspace({ path: root }, { onFile: (file) => seen.push(file.name) });
  assert.deepEqual(seen, ["design.html", "nested.html"]);
  assert.equal(result.files.length, 2);
  assert.equal(result.incomplete, false);
  assert.equal(result.cancelled, false);
});

test("an aborted scan stops early and reports the partial result", async (t) => {
  const root = await workspaceFixture();
  t.after(() => rm(root, { recursive: true, force: true }));

  const controller = new AbortController();
  controller.abort();
  const result = await scanWorkspace({ path: root }, { signal: controller.signal });
  assert.deepEqual(result.files, []);
  assert.equal(result.cancelled, true);
  assert.equal(result.incomplete, true);
});

test("package stores, agent caches and the export temp directory are ignored", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "justskill-dsh-skip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "design.html"), designDocument("Home", 1));
  for (const name of [".pnpm-store", ".justskill-design-tmp", ".claude", ".yarn"]) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "design.html"), designDocument("Temp", 1));
  }

  const result = await scanWorkspace({ path: root });
  assert.deepEqual(result.files.map((file) => file.name), ["design.html"]);
  for (const name of [".pnpm-store", ".justskill-design-tmp", ".claude", ".yarn"]) {
    assert.equal(SKIP_DIRS.has(name), true);
  }
});

test("scanWorkspace never follows a symlink out of the workspace", async (t) => {
  const outside = await mkdtemp(join(tmpdir(), "justskill-outside-"));
  const root = await mkdtemp(join(tmpdir(), "justskill-inside-"));
  t.after(() => Promise.all([
    rm(outside, { recursive: true, force: true }),
    rm(root, { recursive: true, force: true }),
  ]));
  await writeFile(join(outside, "secret.html"), designDocument("Secret", 1));
  try {
    await symlink(join(outside, "secret.html"), join(root, "linked.html"));
  } catch {
    return; // a platform without symlink permission
  }

  const result = await scanWorkspace({ path: root });
  assert.equal(result.files.some((file) => file.name === "linked.html"), false);
});

test("the ignored directory list covers dependency and build output", () => {
  for (const name of ["node_modules", ".git", "dist", "build", "coverage"]) {
    assert.equal(SKIP_DIRS.has(name), true);
  }
});

test("readSkill strips frontmatter and keeps the package root as the resource base", () => {
  const skill = readSkill(ROOT);
  assert.equal(skill.name, SKILL_NAME);
  assert.equal(skill.description, SKILL_DESCRIPTION);
  assert.ok(skill.description.length <= 500, "the DSH catalog truncates at 500 characters");
  assert.equal(skill.content.includes("---\nname:"), false);
  assert.match(skill.content, /^# justSkill/m);
  assert.equal(skill.path, join(ROOT, "SKILL.md"));
  assert.deepEqual(skill.resourceBase, { kind: "directory", path: ROOT });
  assert.match(skill.whenToUse, /product idea/);
  assert.deepEqual(skill.metadata, {
    category: "workflow",
    tags: ["design", "ui", "canvas", "html", "prototyping", "product"],
  });
});

test("SKILL.md keeps the frontmatter top level to the fields the Skill format allows", () => {
  const source = readFileSync(join(ROOT, "SKILL.md"), "utf8");
  const frontmatter = source.slice(4, source.indexOf("\n---", 4));
  assert.notEqual(frontmatter, "", "SKILL.md must open with a frontmatter block");
  const topLevel = [...frontmatter.matchAll(/^([A-Za-z][\w-]*):/gm)].map((match) => match[1]);
  assert.deepEqual(
    [...topLevel].sort(),
    ["allowed-tools", "compatibility", "description", "metadata", "name"],
    "the Skill format closes the top level, so product metadata belongs under `metadata:`",
  );

  // The markets read these from SKILL.md, so they stay in the file — under the
  // one key the format sets aside for custom metadata.
  assert.match(source, /^  version: "3\.6\.0"$/m);
  assert.match(source, /^  category: "workflow"$/m);
  assert.match(source, /^  tags: ".*"$/m);
  assert.match(source, /^  whenToUse: >-$/m);
});

test("every place the release version is written tracks package.json", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const version = pkg.version;

  // SKILL.md carries the version the skill markets read.
  const skill = readFileSync(join(ROOT, "SKILL.md"), "utf8");
  assert.match(
    skill,
    new RegExp(`^  version: "${version.replaceAll(".", "\\.")}"$`, "m"),
    "bump metadata.version in SKILL.md whenever package.json's version changes",
  );

  // Both READMEs carry the install line a reader copies and runs. A stale pin
  // there installs the previous release without anyone noticing, which is why
  // this is a test and not a note in a checklist.
  for (const name of ["README.md", "README.en.md"]) {
    const source = readFileSync(join(ROOT, name), "utf8");
    const pins = [...source.matchAll(/justskill-design@(\d+\.\d+\.\d+(?:-[\w.]+)?)/g)].map((match) => match[1]);
    assert.notEqual(pins.length, 0, `${name} must show the install command with a pinned version`);
    assert.deepEqual(
      [...new Set(pins)],
      [version],
      `${name} pins ${pins.join(", ")} but package.json is ${version}`,
    );
  }
});

test("SKILL.md describes the tool-first canvas step with a serve fallback", () => {
  const source = readFileSync(join(ROOT, "SKILL.md"), "utf8");
  assert.match(source, /\| 6 \| Canvas \| Open the canvas: if a `justskill_canvas` tool is available/);
  assert.match(source, /never start a server yourself/);
  assert.match(source, /Otherwise start `serve` in the background/);
  assert.match(source, /right-sidebar \*\*Canvas\*\* tab/);
});

test("package.json declares the DSH bundle and client and ships every runtime file", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "justskill-design");
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(pkg.dsh.client.platform, "web");
  assert.equal(pkg.main, "./dsh/index.js");
  assert.equal(pkg.exports["./client"], "./dsh/client.js");
  assert.match(pkg.engines.dsh, /0\.2\.1-rc\.3/);

  const files = new Set(pkg.files);
  for (const required of ["SKILL.md", "lib", "canvas", "references", "dsh", "cordis.patch.yml"]) {
    assert.equal(files.has(required), true, `files must include ${required}`);
  }

  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
  assert.match(patch, /name:\s*'justskill-design'/);
});

test("the client bundle loads through the ModuleLoader factory and registers both surfaces", () => {
  const client = readFileSync(join(ROOT, "dsh/client.js"), "utf8");
  let definition = null;
  const window = { __ModuleLoader__: { load: (value) => { definition = value; } } };
  new Function("window", client)(window);

  assert.equal(definition.id, "justskill-design");
  assert.equal(typeof definition.factory, "function");
  const React = {
    createElement: () => null,
    Fragment: "fragment",
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: () => ({ current: 0 }),
    useCallback: (fn) => fn,
  };
  const module = definition.factory((name) => {
    if (name === "react") return React;
    throw new Error(`unexpected require(${name})`);
  });
  assert.deepEqual(module.inject, ["slots"]);
  assert.equal(typeof module.apply, "function");
  assert.match(client, /sidebar\.panellist/);
  assert.match(client, /sidebarRightTabs/);
  assert.match(client, /embed=1/);
  assert.match(client, /Do NOT run `node design\.mjs serve`/);
  assert.match(client, /canvas request watcher/);
  assert.match(client, /pending\/clear/);
  assert.match(client, /function CanvasPicker/);
  assert.match(client, /function fileDisplay/);
  assert.match(client, /jsk-pick-more/);
  assert.match(client, /jsk-picker-menu/);
  assert.match(client, /复制引用/);
  assert.match(client, /复制路径/);
  assert.match(client, /jsk-picker/);
  assert.match(client, /function renderFileCard/);
  assert.match(client, /jsk-grid/);
  assert.match(client, /jsk-pick-card/);
  assert.match(client, /function readSessionWorkspace/);
  assert.match(client, /usePackageUpdate/);
  assert.match(client, /jsk-update-badge/);
  assert.match(client, /releases\/latest/);
  assert.match(client, /post\('version'/);

  const host = readFileSync(join(ROOT, "dsh/index.js"), "utf8");
  assert.match(host, /\/api\/justskill-design\/version/);
  assert.match(host, /checkForUpdate/);

  const shell = readFileSync(join(ROOT, "canvas/index.html"), "utf8");
  assert.match(shell, /id="package-version"/);
  assert.match(shell, /id="update-badge"/);
  assert.match(shell, /releases\/latest/);

  const canvas = readFileSync(join(ROOT, "canvas/app.mjs"), "utf8");
  assert.match(canvas, /initPackageUpdate/);
  assert.match(canvas, /api\("version"\)/);
  assert.match(client, /setTabFile/);
  // Regression: the icon helper must pop a trailing numeric size instead of
  // passing the first child as `width` (rendered `[object Object]`).
  assert.match(client, /typeof args\[args\.length - 1\] === 'number'/);
});

test("the client apply registers the workbench panel and the Canvas tab in the right sidebar", () => {
  const client = readFileSync(join(ROOT, "dsh/client.js"), "utf8");
  let definition = null;
  const window = { __ModuleLoader__: { load: (value) => { definition = value; } } };
  new Function("window", client)(window);
  const React = {
    createElement: () => null,
    Fragment: "fragment",
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: () => ({ current: 0 }),
    useCallback: (fn) => fn,
  };
  const module = definition.factory(() => React);

  const registrations = [];
  const tabs = [];
  const effects = [];
  const ctx = {
    effect(fn) { effects.push(fn); return () => {}; },
    slots: {
      inject(key, callback) { callback(); },
      register(options, component) { registrations.push({ ...options, component }); return () => {}; },
    },
    inject(names, callback) {
      callback({
        get: (name) => (name === "sidebarRightTabs" ? { register: (options) => { tabs.push(options); return () => {}; } } : undefined),
        effect(fn) { fn(); return () => {}; },
      });
    },
  };
  module.apply(ctx);
  const names = registrations.map((entry) => entry.name);
  assert.equal(names.includes("sidebar.panellist"), true);
  assert.equal(names.includes("main"), true);
  const panel = registrations.find((entry) => entry.name === "sidebar.panellist");
  assert.equal(panel.label(), "JustSkill Design 工作台");
  assert.equal(names.includes("sidebar.right.pane.tab"), true);
  assert.equal(names.includes("sidebar.right.pane.tab.title"), true);
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].kind, "justskill-canvas");
  assert.equal(tabs[0].keepMounted, true);
  assert.equal(typeof tabs[0].title, "function");
});

test("the canvas has an opt-in embed mode and it leaves normal tabs alone", () => {
  const app = readFileSync(join(ROOT, "canvas/app.mjs"), "utf8");
  const css = readFileSync(join(ROOT, "canvas/styles.css"), "utf8");
  assert.match(app, /get\("embed"\) === "1"/);
  assert.match(app, /function enterEmbed\(\)/);
  assert.match(app, /panels\.left\.open = false/);
  assert.match(app, /panels\.right\.open = false/);
  assert.match(css, /body\[data-embed\]/);
  assert.match(css, /#export-all/);
  // Selection calls preventDefault on pointerdown, which suppresses the
  // browser's focus change; an embedded canvas must take keyboard focus itself
  // or ⌘C is handled by the host page instead of the canvas.
  const html = readFileSync(join(ROOT, "canvas/index.html"), "utf8");
  assert.match(html, /<body tabindex="-1">/);
  assert.match(app, /function claimKeyboardFocus\(\)/);
  assert.match(app, /window\.focus\(\)/);
});

test("the embedded canvas still says which version is running", () => {
  const css = readFileSync(join(ROOT, "canvas/styles.css"), "utf8");
  const html = readFileSync(join(ROOT, "canvas/index.html"), "utf8");
  // The sidebar tab is the only place a reader sees this canvas, and its bar
  // hides most pills to fit a 460px panel. The version is the one pill that
  // must survive: without it there is no way to tell whether the running build
  // is the one with a fix. The embed rule therefore excludes `.pill.version`
  // instead of hiding every `.bar-left .pill`.
  assert.match(html, /class="pill version" id="package-version"/);
  assert.match(css, /body\[data-embed\][\s\S]*?\.bar-left \.pill:not\(\.version\)/);
  assert.doesNotMatch(css, /body\[data-embed\][\s\S]*?\.bar-left \.pill,/);
});

test("the update prompt opens the release page instead of an in-app command list", () => {
  const client = readFileSync(join(ROOT, "dsh/client.js"), "utf8");
  const shell = readFileSync(join(ROOT, "canvas/index.html"), "utf8");
  const app = readFileSync(join(ROOT, "canvas/app.mjs"), "utf8");
  const url = "https://github.com/justskill-ai/justskill-design/releases/latest";

  // The release page is the one place that answers both "how do I update" and
  // "what changed", for every version. A popover that repeats the commands
  // drifts from the release the first time the commands change, so the badge
  // is a plain link out.
  for (const [name, source] of [["dsh/client.js", client], ["canvas/index.html", shell]]) {
    assert.ok(source.includes(url), `${name} must link the releases/latest page`);
    assert.match(source, /target: '_blank'|target="_blank"/, `${name} must open the release page in a new tab`);
    assert.match(source, /rel: 'noopener noreferrer'|rel="noopener noreferrer"/, `${name} must not hand the opener over`);
  }
  assert.match(app, /const RELEASE_PAGE = "https:\/\/github\.com\/justskill-ai\/justskill-design\/releases\/latest"/);
  assert.doesNotMatch(shell, /id="update-pop"/);
  // The badge must not be dropped by the bar's fit steps: it is the prompt.
  const css = readFileSync(join(ROOT, "canvas/styles.css"), "utf8");
  assert.doesNotMatch(css, /#update-badge\s*\{\s*display:\s*none/);
  assert.match(css, /\.bar\[data-fit="micro"\] #update-badge-version \{ display: none; \}/);
  assert.match(shell, /id="update-badge-version"/);
  assert.doesNotMatch(client, /jsk-update-pop/);
  // The 24-hour dismiss bookkeeping belonged to the popover; with no popover
  // there is nothing to dismiss, and the badge is small enough to keep.
  assert.doesNotMatch(app, /UPDATE_DISMISS/);
  assert.doesNotMatch(client, /UPDATE_DISMISS/);
});
