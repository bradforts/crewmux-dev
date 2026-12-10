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
  const parent = { postMessage: () => {} };
  Object.defineProperty(win, "parent", { configurable: true, value: parent });
  win.eval(SOURCE.split("__CREWMUX_BOARD_ORIGIN__").join(JSON.stringify(BOARD)));
  const send = (data: unknown, source: unknown = parent) =>
    win.dispatchEvent(new win.MessageEvent("message", { data, source } as never) as never);
  const badges = () => [...win.document.querySelectorAll("[data-crewmux-pin]")] as unknown as HTMLElement[];
  return { win, parent, send, badges };
}

const PAGE = `<form><button id="a">One</button><button id="b">Two</button></form>`;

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
    await new Promise((r) => setTimeout(r, 1000));
    expect(a.style.outline).toBe("");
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
