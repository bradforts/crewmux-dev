import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

// templates/picker.js run in happy-dom the way the proxy injects it (board-origin marker replaced by JSON).

const SOURCE = readFileSync(new URL("../templates/picker.js", import.meta.url), "utf8");
const BOARD = "http://127.0.0.1:4000";
const opened: Window[] = [];
afterEach(async () => {
  for (const w of opened.splice(0)) await w.happyDOM.close();
});

function boot(body: string) {
  const win = new Window({ url: "http://localhost:5001/register", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  opened.push(win);
  win.document.body.innerHTML = body;
  // no layout in happy-dom: every element is 10x10 unless marked data-norender (as display:none would be)
  (win.Element.prototype as unknown as { getBoundingClientRect(this: Element): object }).getBoundingClientRect = function (this: Element) {
    const z = this.hasAttribute("data-norender") ? 0 : 10;
    return { left: 5, top: 5, width: z, height: z, right: 5 + z, bottom: 5 + z, x: 5, y: 5 };
  };
  const parent = { postMessage: () => {} };
  Object.defineProperty(win, "parent", { configurable: true, value: parent });
  win.eval(SOURCE.split("__CREWMUX_BOARD_ORIGIN__").join(JSON.stringify(BOARD)));
  const send = (data: unknown, source: unknown = parent) =>
    win.dispatchEvent(new win.MessageEvent("message", { data, source } as never) as never);
  const badges = () => [...win.document.querySelectorAll("[data-crewmux-pin]")] as unknown as HTMLElement[];
  const calls: string[] = [];
  const add = win.addEventListener.bind(win), rem = win.removeEventListener.bind(win);
  win.addEventListener = ((t: string, ...a: unknown[]) => { calls.push("+" + t); return (add as Function)(t, ...a); }) as never;
  win.removeEventListener = ((t: string, ...a: unknown[]) => { calls.push("-" + t); return (rem as Function)(t, ...a); }) as never;
  return { win, parent, send, badges, calls };
}

const PAGE = `<form><button id="a">One</button><button id="b">Two</button><button id="h" data-norender>Hidden</button></form>`;

describe("picker pins", () => {
  it("draws one badge per matching selector with the number as text, not catching the pointer", () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }, { n: 2, selector: "#b" }] });
    expect(t.badges().map((b) => b.textContent)).toEqual(["1", "2"]);
    for (const b of t.badges()) expect(b.style.pointerEvents).toBe("none");
  });

  it("skips selectors that match nothing or are invalid, keeping the numbers of the others", () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#gone" }, { n: 2, selector: "#b" }, { n: 3, selector: "((" }] });
    expect(t.badges().map((b) => b.textContent)).toEqual(["2"]);
  });

  it("removes badges dropped from the list, and when the selector stops matching", () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }, { n: 2, selector: "#b" }] });
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#b" }] });
    expect(t.badges().map((b) => b.textContent)).toEqual(["1"]);
    t.win.document.getElementById("b")!.remove();
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#b" }] });
    expect(t.badges()).toHaveLength(0);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] });
    t.send({ crewmux: "pins", pins: [] });
    expect(t.badges()).toHaveLength(0);
  });

  it("flash outlines the pinned element and then restores it", async () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] });
    const a = t.win.document.getElementById("a")! as unknown as HTMLElement;
    t.send({ crewmux: "flash", n: 1 });
    expect(a.style.outline).toContain("solid");
    await new Promise((r) => setTimeout(r, 1700));
    expect(a.style.outline).toBe("");
  });

  it("a double flash restores the true original outline once the time has passed", async () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] });
    const a = t.win.document.getElementById("a") as unknown as HTMLElement;
    a.style.outline = "1px dotted blue";
    const original = a.style.outline; // as the engine normalises it
    t.send({ crewmux: "flash", n: 1 });
    await new Promise((r) => setTimeout(r, 700));
    t.send({ crewmux: "flash", n: 1 });
    await new Promise((r) => setTimeout(r, 1000)); // past the first timer (1.5s), before the second (2.2s)
    expect(a.style.outline).toContain("solid");
    await new Promise((r) => setTimeout(r, 900));
    expect(a.style.outline).toBe(original);
  });

  it("skips an element that is not rendered, and reuses badge nodes between redraws", () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#h" }, { n: 2, selector: "#b" }] });
    expect(t.badges().map((b) => b.textContent)).toEqual(["2"]);
    const node = t.badges()[0];
    t.win.dispatchEvent(new t.win.Event("resize") as never);
    expect(t.badges()[0]).toBe(node);
  });

  it("redraws on scroll and resize, and stops listening when the pins are emptied", () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] });
    expect(t.calls).toEqual(expect.arrayContaining(["+scroll", "+resize"]));
    t.win.document.getElementById("a")!.remove();
    t.win.dispatchEvent(new t.win.Event("scroll") as never);
    expect(t.badges()).toHaveLength(0);
    t.send({ crewmux: "pins", pins: [] });
    expect(t.calls).toEqual(expect.arrayContaining(["-scroll", "-resize"]));
  });

  it("ignores pins and flash from anything but the parent window", () => {
    const t = boot(PAGE);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] }, {});
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] }, t.win);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] }, null);
    expect(t.badges()).toHaveLength(0);
    t.send({ crewmux: "pins", pins: [{ n: 1, selector: "#a" }] });
    t.send({ crewmux: "flash", n: 1 }, {});
    expect((t.win.document.getElementById("a") as unknown as HTMLElement).style.outline).toBe("");
  });
});
