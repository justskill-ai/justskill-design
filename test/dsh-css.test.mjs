/**
 * test/dsh-css.test.mjs — the workbench's responsive rules name classes its components render.
 *
 * `dsh/client.js` is a ModuleLoader registration: a stylesheet in a template
 * string, and JSX that returns class names as strings. Nothing type-checks the
 * two against each other, and a selector with a typo is silent in the worst way —
 * the rule simply never applies, on the device it was written for, where nobody
 * is looking.
 *
 * The narrow and touch block is checked, not the whole sheet: the older rules are
 * not this test's business, and a stale selector there is a separate cleanup.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SOURCE = readFileSync(new URL("../dsh/client.js", import.meta.url), "utf8");

const STYLESHEET = (() => {
  const match = /const CSS = `([\s\S]*?)`;\n/.exec(SOURCE);
  assert.ok(match !== null, "dsh/client.js has no CSS template string");
  return match[1];
})();

const COMPONENTS = SOURCE.replace(/const CSS = `[\s\S]*?`;\n/, "");

/** The rules added for a phone, from their banner comment to the end of the sheet. */
const RESPONSIVE = (() => {
  const at = STYLESHEET.indexOf("/* ---- 窄屏与触屏 ----");
  assert.ok(at > 0, "the responsive block is not in the stylesheet");
  return STYLESHEET.slice(at);
})();

test("the responsive rules only name classes the components render", () => {
  const named = new Set([...RESPONSIVE.matchAll(/\.(jsk-[a-z0-9-]+)/g)].map((match) => match[1]));
  assert.ok(named.size > 20, `only ${named.size} class selectors were found`);
  const missing = [...named].filter((name) => !COMPONENTS.includes(name));
  assert.deepEqual(missing, [], `no component renders: ${missing.join(", ")}`);
});

test("the narrow layout is a container query, not a viewport media query", () => {
  // The page renders in DSH's main area, whose width is smaller than the window's
  // while the left sidebar is open: a viewport breakpoint would call a 700px pane
  // wide. The one exception is the page's own padding, which a container query
  // cannot reach because it styles descendants only.
  assert.match(STYLESHEET, /\.jsk-page\{[^}]*container:workbench \/ inline-size/);
  assert.match(RESPONSIVE, /@container workbench \(max-width:640px\)\{/);

  const narrow = /@media \(max-width:640px\)\{([\s\S]*?)\n\}/.exec(RESPONSIVE);
  assert.ok(narrow !== null, "the page padding has no narrow media query");
  const selectors = [...narrow[1].matchAll(/\.([a-z0-9-]+)/g)].map((match) => match[1]);
  assert.deepEqual(selectors, ["jsk-page"], `a viewport query sizes more than the page frame: ${selectors.join(", ")}`);
});

test("a fingertip gets 40 pixels where 27 was enough for a cursor", () => {
  const hoverless = /@media \(hover:none\)\{([\s\S]*?)\n\}/.exec(RESPONSIVE);
  assert.ok(hoverless !== null, "the touch block is missing");
  assert.match(hoverless[1], /\.jsk-switch\{height:40px/);
  assert.match(hoverless[1], /\.jsk-picker-workbench\{height:40px/);
});
