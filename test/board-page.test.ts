import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { Board } from "../src/protocol/index.js";
import { BOARD_PAGE, snapshotHtml } from "../src/runtime/board-export.js";

// The board page (templates/board.html) run for real in happy-dom: the script, the clicks, the fetches.

const template = readFileSync(BOARD_PAGE, "utf8");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const checklist = (): Board => Board.parse({
  name: "progress", updatedAt: Date.UTC(2026, 11, 10, 9, 0), updatedBy: "coordinator", layout: "checklist",
  title: "Progress",
  columns: [
    { id: "signup", title: "1. Sign up with email", cards: [
      { id: "s1", title: "Sign-up page", status: "done", preview: {
        changes: [{ kind: "new", text: "Sign-up page" }, { kind: "changed", text: "Login link" }, { kind: "removed", text: "Ask the admin text" }],
        before: SHA_A, after: SHA_B, path: "/register" } },
      { id: "s2", title: "Invite code", status: "active", body: "only when the admin turns it on" },
    ] },
    { id: "tasks", title: "2. Task list", cards: [{ id: "t1", title: "Kanban view", status: "todo" }] },
  ],
});

type Timer = { id: number; at: number; fn: () => void; every?: number };
const opened: Window[] = [];
afterEach(async () => {
  for (const w of opened.splice(0)) await w.happyDOM.close();
});

/**
 * Load the page in happy-dom with JavaScript on. Timers are replaced by a manual clock (the page polls
 * forever, which would keep happy-dom busy) and fetch by a stub when given.
 */
async function load(html: string, url: string, fetchStub?: (url: string, init?: RequestInit) => Response) {
  const win = new Window({ url, width: 1400, height: 900, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  opened.push(win);
  let now = 0;
  let seq = 0;
  const timers: Timer[] = [];
  const g = win as unknown as Record<string, unknown>;
  g.setTimeout = (fn: () => void, ms = 0) => { timers.push({ id: ++seq, at: now + ms, fn }); return seq; };
  g.setInterval = (fn: () => void, ms = 0) => { timers.push({ id: ++seq, at: now + ms, fn, every: ms }); return seq; };
  g.clearTimeout = g.clearInterval = (id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
  const calls: { method: string; url: string }[] = [];
  if (fetchStub) {
    g.fetch = async (u: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(u) });
      return fetchStub(String(u), init);
    };
  }
  win.document.write(html);
  await settle();
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      now = t.at;
      if (t.every) t.at += Math.max(1, t.every);
      else timers.shift();
      t.fn();
      await settle();
    }
    now = end;
  };
  return { win, doc: win.document, calls, advance };
}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

const texts = (doc: Window["document"], sel: string) => [...doc.querySelectorAll(sel)].map((e) => e.textContent ?? "");

describe("board page: checklist layout", () => {
  it("checklist: topics with done/total, subtopic glyphs, folding", async () => {
    const { doc } = await load(snapshotHtml(template, checklist(), Date.UTC(2026, 11, 10)), "http://localhost/progress.html");
    const tree = doc.querySelector("#tree")!;
    expect(tree).not.toBeNull();
    expect(texts(doc, "#tree .topic-count")).toEqual(["1/2", "0/1"]);
    expect(texts(doc, "#tree .topic-head .g")).toEqual(["☐", "☐"]);
    expect(texts(doc, "#tree .item .g")).toEqual(["☑", "◐", "☐"]);
    expect(tree.textContent).toContain("Sign-up page");
    // columns-only pieces are not shown
    expect(doc.querySelector(".canvas")!.hasAttribute("hidden")).toBe(true);
    // fold the first topic: its subtopics hide; the second stays open
    (doc.querySelector("#tree .topic-head") as unknown as HTMLElement).click();
    await settle();
    const subs = doc.querySelectorAll("#tree .subs");
    expect(subs[0]!.hasAttribute("hidden")).toBe(true);
    expect(subs[1]!.hasAttribute("hidden")).toBe(false);
    // the fold survives a re-render (select an item → render())
    (doc.querySelector('#tree .item[data-id="t1"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelectorAll("#tree .subs")[0]!.hasAttribute("hidden")).toBe(true);
  });

  it("checklist detail: chips and the snapshot notice, no frames", async () => {
    const { doc } = await load(snapshotHtml(template, checklist(), Date.UTC(2026, 11, 10)), "http://localhost/progress.html");
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    const panel = doc.querySelector("#panel")!;
    expect(panel.querySelector("h2")!.textContent).toBe("Sign-up page");
    expect(texts(doc, "#panel .chg")).toEqual(["+ Sign-up page", "~ Login link", "− Ask the admin text"]);
    expect(panel.textContent).toContain("live preview needs crewmux running");
    expect(panel.textContent).toContain("aaaaaaa");
    expect(panel.textContent).toContain("bbbbbbb");
    expect(panel.textContent).not.toContain(SHA_A);
    expect(doc.querySelector("iframe")).toBeNull();
    expect(texts(doc, "#panel .seg button")).toEqual(["Before", "After", "Side by side"]);
    // a card without preview shows its body as text
    (doc.querySelector('#tree .item[data-id="s2"]') as unknown as HTMLElement).click();
    await settle();
    expect(panel.textContent).toContain("only when the admin turns it on");
    expect(doc.querySelectorAll("#panel .chg")).toHaveLength(0);
  });

  it("card text is never parsed as HTML", async () => {
    const b = checklist();
    b.columns[0]!.title = "<img src=x onerror=alert(1)>";
    b.columns[0]!.cards[0]!.title = "<img src=x onerror=alert(2)>";
    b.columns[0]!.cards[0]!.preview!.changes[0]!.text = "<img src=x onerror=alert(3)>";
    const { doc } = await load(snapshotHtml(template, b, 1), "http://localhost/progress.html");
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelectorAll("img")).toHaveLength(0);
    expect(doc.querySelector("#tree")!.textContent).toContain("<img src=x onerror=alert(2)>");
    expect(doc.querySelector("#panel")!.textContent).toContain("<img src=x onerror=alert(3)>");
  });

  it("columns layout still renders columns", async () => {
    const b = Board.parse({
      name: "plan", updatedAt: 1, title: "Plan",
      columns: [{ id: "c1", title: "Now", cards: [{ id: "a", title: "A", status: "todo" }, { id: "b", title: "B", status: "done" }] }],
      edges: [{ from: "a", to: "b" }],
    });
    const { doc } = await load(snapshotHtml(template, b, 1), "http://localhost/plan.html");
    expect(doc.querySelectorAll(".col")).toHaveLength(1);
    expect(doc.querySelectorAll(".card")).toHaveLength(2);
    expect(doc.querySelector(".canvas")!.hasAttribute("hidden")).toBe(false);
    expect(doc.querySelector("#checklist")!.hasAttribute("hidden")).toBe(true);
    expect(doc.querySelectorAll("#tree .item")).toHaveLength(0);
  });
});

describe("board page: live previews", () => {
  const ready = {
    before: { state: "ready", url: "http://localhost:5001/register", framable: true },
    after: { state: "ready", url: "http://127.0.0.1:5002/register", framable: false },
  };

  it("live mode: frames by side host, new-tab fallback, failed log", async () => {
    let boardJson = JSON.stringify(checklist());
    let status: unknown = ready;
    const { doc, calls, advance } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(boardJson);
      if (url.startsWith("/board/progress/preview/s1")) return new Response(JSON.stringify(status));
      return new Response("{}", { status: 404 });
    });
    expect(doc.querySelectorAll("#tree .item")).toHaveLength(3);
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    expect(calls.filter((c) => c.url.includes("/preview/"))).toEqual([{ method: "POST", url: "/board/progress/preview/s1?t=x" }]);

    // Before is framed, After (refuses framing) is a new-tab link
    const iframe = doc.querySelector('#panel .pane[data-side="before"] iframe[src="http://localhost:5001/register"]');
    expect(iframe).not.toBeNull();
    const link = doc.querySelector('#panel .pane[data-side="after"] a[target="_blank"]')!;
    expect(link.getAttribute("href")).toBe("http://127.0.0.1:5002/register");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");

    // heartbeat: a GET (never a POST) while the detail stays open; a changed board re-renders but
    // keeps the same iframe (reloading it would wipe what the human clicked inside the app)
    boardJson = JSON.stringify({ ...checklist(), updatedAt: Date.UTC(2026, 11, 10, 9, 5) });
    await advance(30_000);
    expect(doc.querySelector("#updated")!.textContent).toContain("updated");
    const previewCalls = calls.filter((c) => c.url.includes("/preview/"));
    expect(previewCalls.at(-1)).toEqual({ method: "GET", url: "/board/progress/preview/s1?t=x" });
    expect(previewCalls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(doc.querySelector('#panel .pane[data-side="before"] iframe')).toBe(iframe);

    // the tab choice survives the refresh: pick Before only
    (doc.querySelector('#panel .seg button[data-v="before"]') as unknown as HTMLElement).click();
    await settle();
    boardJson = JSON.stringify({ ...checklist(), updatedAt: Date.UTC(2026, 11, 10, 9, 6) });
    await advance(2500);
    expect(doc.querySelector('#panel .pane[data-side="after"]')!.hasAttribute("hidden")).toBe(true);
    expect(doc.querySelector('#panel .pane[data-side="before"] iframe')).toBe(iframe);

    // a failed side shows its log; a stopped side with a commit is started again with POST
    status = { before: { state: "failed", log: "npm ERR! missing script: dev" }, after: { state: "none" } };
    await advance(30_000);
    expect(doc.querySelector('#panel .pane[data-side="before"] pre')!.textContent).toContain("npm ERR! missing script: dev");
    const after = calls.filter((c) => c.url.includes("/preview/"));
    expect(after.at(-2)!.method).toBe("GET");
    expect(after.at(-1)!.method).toBe("POST");
    expect(doc.querySelector('#panel .seg button[data-v="before"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  it("live mode: starting polls every second; 404 shows the chips and the error as the hint", async () => {
    const boardJson = JSON.stringify(checklist());
    let reply = () => new Response(JSON.stringify({ before: { state: "starting" }, after: { state: "starting" } }));
    const { doc, calls, advance } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(boardJson);
      return reply();
    });
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelector('#panel .pane[data-side="before"]')!.textContent).toContain("starting the old version…");
    expect(doc.querySelector('#panel .pane[data-side="after"]')!.textContent).toContain("starting the new version…");
    await advance(1000);
    expect(calls.filter((c) => c.url.includes("/preview/")).map((c) => c.method)).toEqual(["POST", "GET"]);

    reply = () => new Response(JSON.stringify({ error: "live preview not configured — add a preview block" }), { status: 404 });
    await advance(1000);
    const panel = doc.querySelector("#panel")!;
    expect(texts(doc, "#panel .chg")).toHaveLength(3);
    expect(panel.querySelector(".hint")!.textContent).toBe("live preview not configured — add a preview block");
    expect(panel.querySelector("iframe")).toBeNull();
    // stops asking after a 404
    const n = calls.length;
    await advance(60_000);
    expect(calls.slice(n).filter((c) => c.url.includes("/preview/"))).toHaveLength(0);
  });

  it("missing versions: no before → did not exist before, no after → not built yet", async () => {
    const b = checklist();
    delete b.columns[0]!.cards[0]!.preview!.before;
    const { doc } = await load(snapshotHtml(template, b, 1), "http://localhost/progress.html");
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelector('#panel .pane[data-side="before"]')!.textContent).toContain("did not exist before");
    const b2 = checklist();
    delete b2.columns[0]!.cards[0]!.preview!.after;
    const { doc: doc2 } = await load(snapshotHtml(template, b2, 1), "http://localhost/progress.html");
    (doc2.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc2.querySelector('#panel .pane[data-side="after"]')!.textContent).toContain("not built yet");
  });
});
