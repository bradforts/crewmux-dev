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
  const keepalive: string[] = []; // "METHOD url" of requests sent with keepalive (they survive the page closing)
  if (fetchStub) {
    g.fetch = async (u: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url: String(u) });
      if (init?.keepalive) keepalive.push(`${init.method ?? "GET"} ${String(u)}`);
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
  return { win, doc: win.document, calls, keepalive, advance };
}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

const texts = (doc: Window["document"], sel: string) => [...doc.querySelectorAll(sel)].map((e) => e.textContent ?? "");

describe("board page: checklist layout", () => {
  it("checklist: topics with done/total and %, subtopic status icons, folding", async () => {
    const { doc } = await load(snapshotHtml(template, checklist(), Date.UTC(2026, 11, 10)), "http://localhost/progress.html");
    const tree = doc.querySelector("#tree")!;
    expect(tree).not.toBeNull();
    expect(texts(doc, "#tree .topic-count")).toEqual(["1/2 · 50%", "0/1 · 0%"]);
    expect([...doc.querySelectorAll("#tree .item .g")].map((g) => g.getAttribute("data-s"))).toEqual(["done", "active", "todo"]);
    expect(texts(doc, "#tree .item .g")).toEqual(["✓", "", ""]);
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

  it("a topic with every item done starts folded; clicking it opens it, and that survives a re-render", async () => {
    const b = checklist();
    b.columns[0]!.cards[1]!.status = "done";
    const { doc } = await load(snapshotHtml(template, b, 1), "http://localhost/progress.html");
    const subs = () => [...doc.querySelectorAll("#tree .subs")].map((e) => e.hasAttribute("hidden"));
    expect(subs()).toEqual([true, false]);
    expect(doc.querySelector("#tree .topic")!.classList.contains("complete")).toBe(true);
    (doc.querySelector("#tree .topic-head") as unknown as HTMLElement).click();
    await settle();
    expect(subs()).toEqual([false, false]);
    (doc.querySelector('#tree .item[data-id="t1"]') as unknown as HTMLElement).click();
    await settle();
    expect(subs()).toEqual([false, false]);
  });

  it("detail header has no stray text for a card without preview; its topic, proof and tags are shown", async () => {
    const b = checklist();
    Object.assign(b.columns[0]!.cards[1]!, { tier: "runtime", tags: ["api"] });
    const { doc } = await load(snapshotHtml(template, b, 1), "http://localhost/progress.html");
    (doc.querySelector('#tree .item[data-id="s2"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelector("#panel .ph")!.textContent).toBe("Invite codeactive");
    expect(texts(doc, "#panel .pmeta .tag")).toEqual(["1. Sign up with email", "🟢 runtime", "api"]);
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

  it("a folded topic with a blocked item shows ✕ in its header (a checklist never hides failure)", async () => {
    const b = checklist();
    b.columns[0]!.cards[1]!.status = "blocked";
    const { doc } = await load(snapshotHtml(template, b, 1), "http://localhost/progress.html");
    const heads = () => [...doc.querySelectorAll("#tree .topic-head")];
    expect(doc.querySelectorAll("#tree .topic-head .blocked")).toHaveLength(0); // open: the ✕ item itself shows
    (heads()[0] as unknown as HTMLElement).click();
    (heads()[1] as unknown as HTMLElement).click();
    await settle();
    const marks = doc.querySelectorAll("#tree .topic-head .blocked");
    expect(marks).toHaveLength(1); // only the topic with a blocked item
    expect(heads()[0]!.querySelector(".blocked")!.textContent).toContain("✕");
    expect(heads()[0]!.getAttribute("aria-label")).toContain("1 blocked");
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

  it("closing or switching a card releases its previews (DELETE, keepalive); so does leaving the page", async () => {
    const b = checklist();
    const SHA_C = "c".repeat(40);
    b.columns[1]!.cards.push({ id: "t2", title: "Board view", status: "done", preview: { changes: [{ kind: "new", text: "Board" }], before: SHA_B, after: SHA_C, path: "/" } });
    const boardJson = JSON.stringify(b);
    const { win, doc, calls, keepalive } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url, init) => {
      if (url.startsWith("/board/progress.json")) return new Response(boardJson);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Response(JSON.stringify(ready));
    });
    const preview = () => calls.filter((c) => c.url.includes("/preview/")).map((c) => `${c.method} ${c.url}`);
    const click = async (id: string) => {
      (doc.querySelector(`#tree .item[data-id="${id}"]`) as unknown as HTMLElement).click();
      await settle();
    };
    await click("s1");
    await click("t2"); // another card with previews: release s1 first, then start t2 (they share SHA_B)
    expect(preview()).toEqual(["POST /board/progress/preview/s1?t=x", "DELETE /board/progress/preview/s1?t=x", "POST /board/progress/preview/t2?t=x"]);
    await click("t1"); // a card without previews
    expect(preview().at(-1)).toBe("DELETE /board/progress/preview/t2?t=x");
    await click("t1"); // nothing open with a preview: nothing to release
    expect(preview()).toHaveLength(4);
    await click("s1");
    win.dispatchEvent(new win.Event("pagehide"));
    await settle();
    expect(preview().at(-1)).toBe("DELETE /board/progress/preview/s1?t=x");
    expect(keepalive.filter((k) => k.startsWith("DELETE"))).toEqual(["DELETE /board/progress/preview/s1?t=x", "DELETE /board/progress/preview/t2?t=x", "DELETE /board/progress/preview/s1?t=x"]);
  });

  it("a side refused for 'too many previews open' is started again at the next heartbeat", async () => {
    let status: unknown = { before: { state: "failed", log: "too many previews open — close a tab or raise preview.maxRunning" }, after: ready.after };
    const { doc, calls, advance } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      return new Response(JSON.stringify(status));
    });
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    await advance(30_000);
    expect(calls.filter((c) => c.url.includes("/preview/")).map((c) => c.method)).toEqual(["POST", "GET", "POST"]);
    status = ready;
    await advance(30_000);
    expect(calls.filter((c) => c.url.includes("/preview/")).map((c) => c.method)).toEqual(["POST", "GET", "POST", "GET"]);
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

describe("board page: tabs", () => {
  const list = [
    { name: "review-1", title: "Review", kind: "review", source: "agent", updatedAt: 3 },
    { name: "plan", title: "Plan", kind: "plan", source: "file", updatedAt: 2 },
    { name: "team", title: "Team", source: "generated", updatedAt: 9 },
    { name: "progress", title: "Progress — web-cloner-mcp", kind: "plan", source: "agent", updatedAt: 1 },
  ];

  it("one tab per board, team and progress first; plan and summary are folded into progress; the open one is marked", async () => {
    let boards = list;
    const { doc, advance } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board.json")) return new Response(JSON.stringify({ boards }));
      return new Response("{}", { status: 404 });
    });
    const tabs = [...doc.querySelectorAll("#tabs a")];
    expect(tabs.map((a) => a.textContent)).toEqual(["Team", "Progress", "Review-1"]);
    expect(tabs.map((a) => a.getAttribute("href"))).toEqual(["/board/team?t=x", "/board/progress?t=x", "/board/review-1?t=x"]);
    expect(tabs.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent)).toEqual(["Progress"]);
    expect(doc.querySelector("#tree")).not.toBeNull(); // the checklist itself still renders

    // a board written later shows up without reloading
    boards = [...list, { name: "summary", title: "Summary", kind: "custom", source: "agent", updatedAt: 4 }];
    await advance(2500);
    expect(texts(doc, "#tabs a")).toEqual(["Team", "Progress", "Review-1"]);
  });

  it("plan stays a tab while there is no progress board, and while it is the open page", async () => {
    const withoutProgress = list.filter((b) => b.name !== "progress");
    const plan = { ...checklist(), name: "plan" };
    const { doc } = await load(template, "http://127.0.0.1:4000/board/team?t=x", (url) =>
      url.startsWith("/board.json") ? new Response(JSON.stringify({ boards: withoutProgress })) : new Response("{}", { status: 404 }));
    expect(texts(doc, "#tabs a")).toEqual(["Team", "Plan", "Review-1"]);
    const { doc: doc2 } = await load(template, "http://127.0.0.1:4000/board/plan?t=x", (url) =>
      url.startsWith("/board.json") ? new Response(JSON.stringify({ boards: list })) : new Response(JSON.stringify(plan)));
    expect(texts(doc2, "#tabs a")).toEqual(["Team", "Progress", "Plan", "Review-1"]);
  });

  it("no tabs in a snapshot or when the list cannot be read", async () => {
    const { doc } = await load(snapshotHtml(template, checklist(), 1), "http://localhost/progress.html");
    expect(doc.querySelector("#tabs")!.hasAttribute("hidden")).toBe(true);
    const { doc: doc2 } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) =>
      url.startsWith("/board/progress.json") ? new Response(JSON.stringify(checklist())) : new Response("{}", { status: 404 }));
    expect(doc2.querySelector("#tabs")!.hasAttribute("hidden")).toBe(true);
  });
});
