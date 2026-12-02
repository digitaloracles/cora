import assert from "node:assert/strict";
import { test } from "node:test";
import { panelHarness } from "./panel.js";

/** A pick list as the Brain draws one (the reasoning level), with a page around it to tap on. */
function pickList() {
  const panel = panelHarness({ fetch: async () => ({ ok: true, json: async () => ({}) }) });
  const document = panel.run("document");
  const select = panel.run('h("select", {}, h("option", { value: "low" }, "Low"), h("option", { value: "medium" }, "Medium"), h("option", { value: "high", selected: true }, "High"))');
  const page = panel.run('h("div", { class: "page" })');
  const row = panel.run('h("div", { class: "row" })');
  row.append(select);
  page.append(row);
  document.body.append(page);
  const wrap = panel.run("searchSelect")(select, { placeholder: "Cerca un livello" });
  const [button, pop, input] = [".search-select-button", ".search-select-pop", ".search-select-input"].map((selector) => wrap.querySelector(selector));
  // A browser reflects the hidden attribute in the property the component reads.
  pop.hidden = true;
  const scrolled = [];
  pop.scrollIntoView = (options) => scrolled.push(options);
  const tap = (node, pointerType, pointerId = 1) => {
    node.dispatch("pointerdown", { pointerType, pointerId, target: node });
    node.dispatch("click", { target: node });
  };
  const outside = (type, pointerType, pointerId) => document.dispatch(type, { type, pointerType, pointerId, target: page });
  return { document, wrap, button, pop, input, scrolled, tap, outside };
}

test("a pick list opened by a finger shows its options without the keyboard, and a scroll of the page leaves it open", () => {
  const { document, button, pop, input, scrolled, tap, outside } = pickList();
  const listening = () => (document.listeners.pointerdown || []).length + (document.listeners.pointerup || []).length + (document.listeners.pointercancel || []).length;
  const before = listening();

  tap(button, "touch");
  assert.equal(pop.hidden, false, "the list opens");
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.notEqual(document.activeElement, input, "the search field does not take the focus, so a phone keeps its keyboard down");
  assert.deepEqual(scrolled.map((options) => options.block), ["nearest"], "the list is brought into view");

  outside("pointerdown", "touch", 2);
  outside("pointercancel", "touch", 2);
  assert.equal(pop.hidden, false, "a finger that scrolls the page does not close the list");

  outside("pointerdown", "touch", 3);
  outside("pointerup", "touch", 3);
  assert.equal(pop.hidden, true, "a tap outside closes it");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.equal(listening(), before, "closing stops listening to the page");
});

test("a pick list opened with a mouse or the keyboard still puts the cursor in its search, and a click outside closes it", () => {
  const { document, button, pop, input, scrolled, tap, outside } = pickList();

  tap(button, "mouse");
  assert.equal(pop.hidden, false);
  assert.equal(document.activeElement, input, "with a mouse the search takes the focus at once");
  assert.deepEqual(scrolled, [], "the focused search scrolls itself into view");
  outside("pointerdown", "mouse", 1);
  assert.equal(pop.hidden, true, "a mouse press outside closes it at once");
  assert.equal(document.activeElement, input, "and leaves the focus where the press goes");

  button.dispatch("click", { target: button });
  assert.equal(pop.hidden, false, "Enter or Space on the button opens it too");
  assert.equal(document.activeElement, input);
  tap(button, "touch");
  assert.equal(pop.hidden, true, "a tap on the button closes an open list");
});
