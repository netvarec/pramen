// The chrome's nav entries and brand are real `<a href>`s now: a PLAIN click is routed (the
// unsaved-changes guard runs), anything else is the browser's (middle-click, Cmd/Ctrl-click
// for a new tab, Shift-click for a window). And the topbar's detail crumb can be turned off.

import { describe, expect, test } from "bun:test";
import { isPlainClick, routedClick } from "../packages/cms-editor/src/chrome-shared";
import { resolveTopbarOptions } from "../packages/cms-editor/src/chrome";

const click = (over: Partial<{ button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; defaultPrevented: boolean }> = {}) => {
  const e = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...over, prevented: false, preventDefault() { e.prevented = true; } };
  return e;
};

describe("in-app links", () => {
  test("only a primary click with no modifier is the router's", () => {
    expect(isPlainClick(click())).toBe(true);
    expect(isPlainClick(click({ button: 1 }))).toBe(false); // middle
    expect(isPlainClick(click({ metaKey: true }))).toBe(false); // Cmd: new tab
    expect(isPlainClick(click({ ctrlKey: true }))).toBe(false); // Ctrl: new tab
    expect(isPlainClick(click({ shiftKey: true }))).toBe(false); // new window
    expect(isPlainClick(click({ altKey: true }))).toBe(false); // download
    expect(isPlainClick(click({ defaultPrevented: true }))).toBe(false);
  });

  test("a plain click is prevented and routed; any other click follows the href", () => {
    let went = 0;
    const handler = routedClick(() => { went++; });
    const plain = click();
    handler(plain);
    expect(plain.prevented).toBe(true);
    expect(went).toBe(1);
    const newTab = click({ metaKey: true });
    handler(newTab);
    expect(newTab.prevented).toBe(false);
    expect(went).toBe(1);
  });
});

describe("topbar options", () => {
  test("the crumb shows by default", () => {
    expect(resolveTopbarOptions(undefined)).toEqual({ crumb: true });
    expect(resolveTopbarOptions({})).toEqual({ crumb: true });
  });

  test("crumb: false turns it off", () => {
    expect(resolveTopbarOptions({ crumb: false })).toEqual({ crumb: false });
  });

  test("anything unusable falls back to the default rather than throwing", () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(resolveTopbarOptions("no")).toEqual({ crumb: true });
      expect(resolveTopbarOptions([false])).toEqual({ crumb: true });
      expect(resolveTopbarOptions({ crumb: "false" })).toEqual({ crumb: true });
    } finally {
      console.warn = warn;
    }
  });
});
