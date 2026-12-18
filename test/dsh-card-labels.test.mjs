/**
 * The naming half of a design-file card: a design title or its folder names
 * the card, so a row of files all called design.html is still readable.
 *
 * The helpers live inside the client ModuleLoader factory, so this test takes
 * their declarations from the bundle instead of importing a browser file into
 * Node. No DOM is involved.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const SOURCE = readFileSync(new URL("../dsh/client.js", import.meta.url), "utf8");

function loadHelpers(startMarker, endMarker, names) {
  const start = SOURCE.indexOf(startMarker);
  const end = SOURCE.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `dsh/client.js lost the ${names.join(", ")} helpers`);
  return new Function(`${SOURCE.slice(start, end)}; return { ${names.join(", ")} };`)();
}

const { fileDisplay } = loadHelpers(
  "    function relativeFileParts(",
  "    /**\n     * The @ mention DSH",
  ["fileDisplay"],
);
const { fileMention } = loadHelpers(
  "    function fileMention(",
  "    /** Clipboard write with the textarea fallback",
  ["fileMention"],
);

const WORKSPACE = { path: "/work/app", title: "app" };

test("a design title names the card and the file path sits underneath", () => {
  const display = fileDisplay(
    { path: "/work/app/checkout/design.html", name: "design.html", title: "Checkout" },
    WORKSPACE,
  );
  assert.equal(display.primary, "Checkout");
  assert.equal(display.secondary, "checkout/design.html");
});

test("without a title the folder names the card and design.html moves to the second line", () => {
  const display = fileDisplay(
    { path: "/work/app/checkout/design.html", name: "design.html", title: null },
    WORKSPACE,
  );
  assert.equal(display.primary, "checkout");
  assert.equal(display.secondary, "design.html");
});

test("a design in the workspace root keeps its own name", () => {
  const display = fileDisplay(
    { path: "/work/app/alarm.html", name: "alarm.html", title: "" },
    WORKSPACE,
  );
  assert.equal(display.primary, "alarm.html");
  assert.equal(display.secondary, "");
});

test("a Windows workspace finds the folder as well", () => {
  const display = fileDisplay(
    { path: "C:\\work\\app\\checkout\\design.html", name: "design.html", title: null },
    { path: "C:\\work\\app" },
  );
  assert.equal(display.primary, "checkout");
  assert.equal(display.secondary, "design.html");
});

test("@ file references quote paths with spaces and refuse paths the grammar cannot spell", () => {
  assert.equal(fileMention("/work/app/design.html"), "@/work/app/design.html");
  assert.equal(fileMention("/work/my app/design.html"), '@"/work/my app/design.html"');
  assert.equal(fileMention('/work/a"b/design.html'), null);
});
