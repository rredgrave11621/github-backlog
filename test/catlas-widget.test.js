import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../public/catlas.js", import.meta.url), "utf8");

function mount(storage, context) {
  function element() {
    const listeners = new Map();
    return {
      hidden: true, children: [], dataset: {},
      addEventListener(name, fn) { listeners.set(name, fn); },
      emit(name, event) { return listeners.get(name)?.(event); },
      append(...children) { this.children.push(...children); },
      replaceChildren() { this.children.length = 0; },
      showModal() { this.open = true; },
      close() { this.open = false; this.emit("close"); },
      querySelector() { return null; }, querySelectorAll() { return []; },
      focus() { this.focused = true; }
    };
  }
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  runInNewContext(`${source.replace("export function", "function")}\nmountCatlas(getContext);`, {
    document: { getElementById: get, createElement: element }, window: element(),
    localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    getContext: () => context
  });
  return get;
}

test("Catlas welcomes a browser once without opening the dialog or moving focus", () => {
  const storage = new Map();
  const get = mount(storage, { home: true, organization: "" });
  assert.equal(get("catlasWelcome").hidden, false);
  assert.notEqual(get("catlasDialog").open, true);
  assert.notEqual(get("openCatlas").focused, true);
  get("dismissCatlasWelcome").emit("click");
  assert.equal(get("catlasWelcome").hidden, true);
  assert.equal(get("openCatlas").focused, true);
  const revisit = mount(storage, { home: true, organization: "" });
  assert.equal(revisit("catlasWelcome").hidden, true);
});

test("the floating launcher does not scope chat to a previously viewed organization on Home", () => {
  const context = { home: true, organization: "example-org" };
  const get = mount(new Map(), context);
  get("openCatlas").emit("click");
  assert.equal(get("catlasForm").hidden, true);
  assert.equal(get("catlasChooseOrg").hidden, false);
  get("catlasChooseOrg").emit("click", { preventDefault() {} });
  assert.equal(get("catlasDialog").open, false);
  assert.equal(get("homeOrganizationsHeading").focused, true);

  context.home = false;
  get("openCatlas").emit("click");
  assert.equal(get("catlasForm").hidden, false);
  assert.equal(get("catlasChooseOrg").hidden, true);
  assert.equal(get("catlasScope").textContent, "Organization: example-org");
});
