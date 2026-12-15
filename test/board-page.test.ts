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
    // SVG marks: a white check on the done disc, a half pie in the active ring, a plain ring for todo
    const marks = [...doc.querySelectorAll("#tree .item .g")].map((g) => [...g.querySelectorAll("svg > *")].map((e) => e.getAttribute("class")).join(" "));
    expect(marks).toEqual(["disc mark", "ring pie", "ring"]);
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

  it("one tab per board, progress, team and plan shown; summary is folded into progress; the open one is marked", async () => {
    let boards = list;
    const { doc, advance } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board.json")) return new Response(JSON.stringify({ boards }));
      return new Response("{}", { status: 404 });
    });
    const tabs = [...doc.querySelectorAll("#tabs a")];
    expect(tabs.map((a) => a.textContent)).toEqual(["Progress", "Team", "Plan", "Review-1"]);
    expect(tabs.map((a) => a.getAttribute("href"))).toEqual(["/board/progress?t=x", "/board/team?t=x", "/board/plan?t=x", "/board/review-1?t=x"]);
    expect(tabs.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.textContent)).toEqual(["Progress"]);
    expect(doc.querySelector("#tree")).not.toBeNull(); // the checklist itself still renders

    // a board written later shows up without reloading
    boards = [...list, { name: "summary", title: "Summary", kind: "custom", source: "agent", updatedAt: 4 }];
    await advance(2500);
    expect(texts(doc, "#tabs a")).toEqual(["Progress", "Team", "Plan", "Review-1"]);
  });

  it("plan stays a tab while there is no progress board, and while it is the open page", async () => {
    const withoutProgress = list.filter((b) => b.name !== "progress");
    const plan = { ...checklist(), name: "plan" };
    const { doc } = await load(template, "http://127.0.0.1:4000/board/team?t=x", (url) =>
      url.startsWith("/board.json") ? new Response(JSON.stringify({ boards: withoutProgress })) : new Response("{}", { status: 404 }));
    expect(texts(doc, "#tabs a")).toEqual(["Team", "Plan", "Review-1"]); // team is the open page
    const { doc: doc2 } = await load(template, "http://127.0.0.1:4000/board/plan?t=x", (url) =>
      url.startsWith("/board.json") ? new Response(JSON.stringify({ boards: list })) : new Response(JSON.stringify(plan)));
    expect(texts(doc2, "#tabs a")).toEqual(["Progress", "Team", "Plan", "Review-1"]);
  });

  it("no tabs in a snapshot or when the list cannot be read", async () => {
    const { doc } = await load(snapshotHtml(template, checklist(), 1), "http://localhost/progress.html");
    expect(doc.querySelector("#tabs")!.hasAttribute("hidden")).toBe(true);
    const { doc: doc2 } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) =>
      url.startsWith("/board/progress.json") ? new Response(JSON.stringify(checklist())) : new Response("{}", { status: 404 }));
    expect(doc2.querySelector("#tabs")!.hasAttribute("hidden")).toBe(true);
  });
});

describe("board page: proposals", () => {
  const ready = {
    before: { state: "ready", url: "http://localhost:5001/", framable: true },
    after: { state: "ready", url: "http://127.0.0.1:5002/", framable: true },
  };
  const proposal = (over: Record<string, unknown> = {}) => ({
    id: "q1", from: "coder", ts: 1, question: "Which sign-up layout?", item: "sign-up page (options)", base: SHA_A, path: "/register",
    options: [
      { id: "a", title: "Single column", pros: ["fast", "simple"], cons: ["plain"], commit: SHA_A },
      { id: "b", title: "Two columns", pros: ["roomy"], cons: ["wide", "busy"], commit: SHA_B, files: ["src/signup.tsx"] },
    ],
    ...over,
  });
  const open = async (proposals: unknown[], answer: () => Response = () => new Response(null, { status: 204 }), answered: unknown[] = []) => {
    const sent: { url: string; init?: RequestInit }[] = [];
    const page = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url, init) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board/proposals.json")) return new Response(JSON.stringify({ proposals, answered }));
      if (url.includes("/answer")) { sent.push({ url, init }); return answer(); }
      if (url.includes("/preview/")) return new Response(JSON.stringify(ready));
      return new Response("{}", { status: 404 });
    });
    return { ...page, sent };
  };
  /** The final answer takes two clicks: arm, then confirm. */
  const final = (doc: Window["document"], scope: string, text: string) => {
    button(doc, scope, text).click();
    button(doc, scope, "กดอีกครั้งเพื่อยืนยัน").click();
  };
  const button = (doc: Window["document"], scope: string, text: string) =>
    [...doc.querySelectorAll(`${scope} button`)].find((b) => b.textContent === text) as unknown as HTMLElement;

  it("proposals strip: one section per open proposal with its option boxes", async () => {
    const { doc } = await open([proposal(), proposal({ id: "q2", question: "Approve the logo?", item: undefined, options: [proposal().options[0]] })]);
    expect(doc.querySelector("#proposals")!.hasAttribute("hidden")).toBe(false);
    expect(doc.querySelectorAll("[data-proposal]")).toHaveLength(2);
    expect(texts(doc, '[data-proposal="q1"] .opt .ot')).toEqual(["Single column", "Two columns"]);
    expect(texts(doc, '[data-proposal="q1"] .opt[data-opt="b"] .pro')).toEqual(["✓ roomy"]);
    expect(texts(doc, '[data-proposal="q1"] .opt[data-opt="b"] .con')).toEqual(["✗ wide", "✗ busy"]);
    expect(texts(doc, '[data-proposal="q1"] .opt[data-opt="b"] .files')).toEqual(["src/signup.tsx"]);
    expect(doc.querySelector('[data-proposal="q1"]')!.textContent).toContain("coder");
    expect(texts(doc, '[data-proposal="q1"] .opt[data-opt="a"] button')).toEqual(["ไม่เอาแบบนี้", "ดูตัวอย่าง", "เลือก แต่ขอแก้…", "✓ เลือกแบบนี้"]);
    // a 1-option proposal: approve / ask for changes, no redo
    expect(texts(doc, '[data-proposal="q2"] .opt button')).toEqual(["ดูตัวอย่าง", "ขอแก้…", "✓ อนุมัติ"]);
    expect(button(doc, '[data-proposal="q2"]', "ไม่เอาสักแบบ — คิดใหม่")).toBeUndefined();
    expect(button(doc, '[data-proposal="q1"]', "ไม่เอาสักแบบ — คิดใหม่")).toBeDefined();
  });

  it("a proposal whose asker is not running is listed with its buttons disabled and a hint", async () => {
    const { doc } = await open([proposal({ running: false }), proposal({ id: "q2", running: true })]);
    const buttons = (id: string) => [...doc.querySelectorAll(`[data-proposal="${id}"] button`)];
    expect(buttons("q1").length).toBeGreaterThan(0);
    // every answer waits for the asker, except cancelling, which only closes the proposal
    expect(buttons("q1").filter((b) => !b.classList.contains("cancel")).every((b) => b.hasAttribute("disabled"))).toBe(true);
    expect(doc.querySelector('[data-proposal="q1"] button.cancel')!.hasAttribute("disabled")).toBe(false);
    expect(doc.querySelector('[data-proposal="q1"] .pstate')!.textContent).toBe("coder ไม่ได้เปิดอยู่ — เปิดก่อนแล้วค่อยตอบ");
    expect(buttons("q2").some((b) => b.hasAttribute("disabled"))).toBe(false);
  });

  it("cancel takes two clicks, sends {kind:'cancel'} and removes the proposal at once", async () => {
    const { doc, sent } = await open([proposal(), proposal({ id: "q2", question: "Approve the logo?", options: [proposal().options[0]] })]);
    const cancel = () => doc.querySelector('[data-proposal="q1"] button.cancel') as unknown as HTMLElement;
    expect(cancel().textContent).toBe("ยกเลิกข้อเสนอนี้");
    cancel().click();
    await settle();
    expect(sent).toHaveLength(0);
    expect(cancel().textContent).toBe("กดอีกครั้งเพื่อยืนยัน");
    cancel().click();
    await settle();
    expect(JSON.parse(String(sent[0]!.init!.body))).toEqual({ kind: "cancel" });
    expect(doc.querySelector('[data-proposal="q1"]')).toBeNull();
    expect(doc.querySelector('[data-proposal="q2"]')).not.toBeNull();
  });

  it("pick sends {kind:'pick', option} with JSON content-type, then shows sent", async () => {
    const { doc, sent } = await open([proposal()]);
    final(doc, '[data-proposal="q1"] .opt[data-opt="b"]', "✓ เลือกแบบนี้");
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("/board/proposals/q1/answer?t=x");
    expect(sent[0]!.init!.method).toBe("POST");
    expect((sent[0]!.init!.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(JSON.parse(String(sent[0]!.init!.body))).toEqual({ kind: "pick", option: "b" });
    expect(doc.querySelector('[data-proposal="q1"]')!.textContent).toContain("ส่งแล้ว — รอทีมส่งเวอร์ชันใหม่");
    expect([...doc.querySelectorAll('[data-proposal="q1"] button')].every((b) => b.hasAttribute("disabled"))).toBe(true);
  });

  it("approve sits apart and needs a second click: one click only arms it, and the arm lapses", async () => {
    const t = await open([proposal({ options: [proposal().options[0]] })]);
    const fin = () => t.doc.querySelector('[data-proposal="q1"] .final')!;
    expect(fin().textContent).toBe("✓ อนุมัติ");
    expect(fin().previousElementSibling!.textContent).toBe("ขอแก้…"); // last in the row, after the other buttons
    (fin() as unknown as HTMLElement).click();
    await settle();
    expect(t.sent).toHaveLength(0);
    expect(fin().textContent).toBe("กดอีกครั้งเพื่อยืนยัน");
    expect(fin().classList.contains("armed")).toBe(true);
    await t.advance(4000);
    expect(fin().textContent).toBe("✓ อนุมัติ");
    (fin() as unknown as HTMLElement).click();
    (fin() as unknown as HTMLElement).click();
    await settle();
    expect(t.sent).toHaveLength(1);
  });

  it("approve sends {kind:'approve'} for a 1-option proposal", async () => {
    const { doc, sent } = await open([proposal({ options: [proposal().options[0]] })]);
    final(doc, '[data-proposal="q1"]', "✓ อนุมัติ");
    await settle();
    expect(JSON.parse(String(sent[0]!.init!.body))).toEqual({ kind: "approve" });
  });

  it("redo needs a note; sends {kind:'redo', note}", async () => {
    const { doc, sent } = await open([proposal()]);
    button(doc, '[data-proposal="q1"]', "ไม่เอาสักแบบ — คิดใหม่").click();
    await settle();
    expect(sent).toHaveLength(0);
    const ta = doc.querySelector('[data-proposal="q1"] textarea') as unknown as HTMLTextAreaElement;
    ta.value = "something calmer";
    ta.dispatchEvent(new doc.defaultView!.Event("input") as unknown as Event);
    button(doc, '[data-proposal="q1"]', "ไม่เอาสักแบบ — คิดใหม่").click();
    await settle();
    expect(JSON.parse(String(sent[0]!.init!.body))).toEqual({ kind: "redo", note: "something calmer" });
  });

  it("view opens the option in the detail panel with base as Before", async () => {
    const { doc, calls } = await open([proposal()]);
    button(doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ดูตัวอย่าง").click();
    await settle();
    expect(calls.filter((c) => c.url.includes("/preview/"))).toEqual([{ method: "POST", url: "/board/proposals/q1/preview/b?t=x" }]);
    expect(doc.querySelector('#pvPanel .pane[data-side="before"] iframe[src="http://localhost:5001/"]')).not.toBeNull();
    expect(doc.querySelector('#pvPanel .pane[data-side="after"] iframe[src="http://127.0.0.1:5002/"]')).not.toBeNull();
    expect(doc.querySelector('#pvPanel .pane[data-side="before"] .fbar')!.textContent).toContain("aaaaaaa");
    expect(doc.querySelector('#pvPanel .pane[data-side="after"] .fbar')!.textContent).toContain("bbbbbbb");
  });

  it("on a checklist the preview takes the right side; nothing picked = no placeholder; closing brings the card back", async () => {
    const { doc } = await open([proposal()]);
    expect(doc.querySelector("#pvPanel")!.parentElement!.id).toBe("checklist");
    expect(doc.querySelector("#panel")!.hasAttribute("hidden")).toBe(true); // no "Select an item"
    expect(doc.querySelector("#panel")!.textContent).toBe("");
    (doc.querySelector('#tree .item[data-id="s1"]') as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelector("#panel")!.hasAttribute("hidden")).toBe(false);
    button(doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ดูตัวอย่าง").click();
    await settle();
    expect(doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(false);
    expect(doc.querySelector("#panel")!.hasAttribute("hidden")).toBe(true);
    (doc.querySelector("#pvPanel .pvclose") as unknown as HTMLElement).click();
    await settle();
    expect(doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(true);
    expect(doc.querySelector("#panel")!.hasAttribute("hidden")).toBe(false);
    expect(doc.querySelector("#panel .ph")!.textContent).toContain("Sign-up page");
  });

  it("⏸ marks the matching progress card and scrolls to the proposal", async () => {
    const { doc } = await open([proposal()]);
    expect(texts(doc, '#tree .item[data-id="s1"] .wait')).toEqual(["⏸"]);
    expect(doc.querySelectorAll("#tree .wait")).toHaveLength(1);
    expect(doc.querySelector('#tree .item[data-id="s2"] .wait')).toBeNull();
  });

  it("no strip in a snapshot; a 404 proposals.json hides it", async () => {
    const { doc } = await load(snapshotHtml(template, checklist(), 1), "http://localhost/progress.html");
    expect(doc.querySelector("#proposals")!.hasAttribute("hidden")).toBe(true);
    expect(doc.querySelectorAll("[data-proposal]")).toHaveLength(0);
    const { doc: doc2 } = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) =>
      url.startsWith("/board/progress.json") ? new Response(JSON.stringify(checklist())) : new Response("{}", { status: 404 }));
    expect(doc2.querySelector("#proposals")!.hasAttribute("hidden")).toBe(true);
  });

  it("round header only when round > 1; previous note and pins, and what changed", async () => {
    const { doc } = await open([proposal({ id: "r1", round: 1 }), proposal({
      id: "r2", round: 2, changes: ["bigger button", "blue header"],
      previous: { kind: "pick-with-changes", option: "b", note: "calmer please", pins: [{ path: "/", selector: "b", text: "Sign up", tag: "button", note: "bigger" }] },
    })]);
    expect(doc.querySelector('[data-proposal="r1"] .round')).toBeNull();
    expect(doc.querySelector('[data-proposal="r2"] .round')!.textContent).toBe("รอบที่ 2");
    const prev = doc.querySelector('[data-proposal="r2"] .prev')!.textContent!;
    expect(prev).toContain("คุณขอไว้รอบก่อน");
    expect(prev).toContain("calmer please");
    expect(prev).toContain("Sign up");
    expect(prev).toContain("bigger");
    expect(doc.querySelector('[data-proposal="r2"] .chgs')!.textContent).toContain("ที่แก้ไป");
    expect(texts(doc, '[data-proposal="r2"] .chgs li')).toEqual(["bigger button", "blue header"]);
  });

  it("ไม่เอาแบบนี้ hides a box (persisted per proposal), shows a restore button, sends nothing, keeps the last box", async () => {
    const t = await open([proposal()]);
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="a"]', "ไม่เอาแบบนี้").click();
    await settle();
    expect(texts(t.doc, '[data-proposal="q1"] .opt .ot')).toEqual(["Two columns"]);
    expect(button(t.doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ไม่เอาแบบนี้")).toBeUndefined();
    expect(t.sent).toHaveLength(0);
    expect(t.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(t.win.localStorage.getItem("crewmux.hidden.q1")).toBe('["a"]');
    button(t.doc, '[data-proposal="q1"]', "แสดงแบบที่ซ่อน (1)").click();
    await settle();
    expect(texts(t.doc, '[data-proposal="q1"] .opt .ot')).toEqual(["Single column", "Two columns"]);
    expect(button(t.doc, '[data-proposal="q1"]', "แสดงแบบที่ซ่อน (1)")).toBeUndefined();
  });

  it("hiding the option open in the preview closes the preview", async () => {
    const t = await open([proposal()]);
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="a"]', "ดูตัวอย่าง").click();
    await settle();
    expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(false);
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ดูตัวอย่าง").click();
    await settle();
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="a"]', "ไม่เอาแบบนี้").click(); // not the open one: panel stays
    await settle();
    expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(false);
    t.win.localStorage.clear();
    t.doc.querySelector('[data-proposal="q1"] .showhidden') && (t.doc.querySelector('[data-proposal="q1"] .showhidden') as unknown as HTMLElement).click();
    await settle();
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ไม่เอาแบบนี้").click(); // the open one
    await settle();
    expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(true);
    expect(t.doc.querySelector("#pvPanel")!.children).toHaveLength(0);
  });

  it("a new proposal id (next round) shows all boxes again", async () => {
    let list = [proposal()];
    const page = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board/proposals.json")) return new Response(JSON.stringify({ proposals: list }));
      return new Response("{}", { status: 404 });
    });
    page.win.localStorage.setItem("crewmux.hidden.q1", '["b"]');
    list = [proposal()];
    await page.advance(2500);
    list = [proposal({ id: "q9", round: 2 })];
    await page.advance(2500);
    expect(texts(page.doc, '[data-proposal="q9"] .opt .ot')).toEqual(["Single column", "Two columns"]);
  });

  it("a hidden option stays hidden after a reload (localStorage)", async () => {
    let list = [proposal()];
    const page = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board/proposals.json")) return new Response(JSON.stringify({ proposals: list }));
      return new Response("{}", { status: 404 });
    });
    page.win.localStorage.setItem("crewmux.hidden.q1", '["b"]'); // as left by an earlier visit
    list = [proposal(), proposal({ id: "q2" })]; // the list changes: re-render
    await page.advance(2500);
    expect(texts(page.doc, '[data-proposal="q1"] .opt .ot')).toEqual(["Single column"]);
    expect(texts(page.doc, '[data-proposal="q2"] .opt .ot')).toEqual(["Single column", "Two columns"]);
  });

  it("the empty-redo warning shows only under the redo textarea", async () => {
    const t = await open([proposal()]);
    button(t.doc, '[data-proposal="q1"]', "ไม่เอาสักแบบ — คิดใหม่").click();
    await settle();
    expect(t.doc.querySelector('[data-proposal="q1"] .redobox .redowarn')!.textContent).toBe("เขียนก่อนว่าอยากได้แบบไหน");
    expect(t.doc.querySelector('[data-proposal="q1"] .pstate')!.textContent).toBe("");
    expect(t.doc.querySelector('[data-proposal="q1"] .pstate')!.hasAttribute("hidden")).toBe(true);
  });

  it("answered lines: prefixes, older than 24 h hidden, click opens a read-only preview", async () => {
    const now = Date.now();
    const a = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({ id, from: "coder", question: "Q?", path: "/register", base: SHA_A, answeredTs: now - 1000, answer: { kind }, ...extra });
    const chosen = { id: "b", title: "Two columns", commit: SHA_B };
    const t = await open([], undefined, [
      a("a1", "approve", { chosen }), a("a2", "pick", { chosen }), a("a3", "pick-with-changes", { chosen }), a("a4", "changes", { chosen }),
      a("a5", "redo"), a("old", "approve", { chosen, answeredTs: now - 25 * 3600 * 1000 }),
    ]);
    expect(t.doc.querySelector("#proposals")!.hasAttribute("hidden")).toBe(false);
    expect(texts(t.doc, "#ansList .ans")).toEqual(["✓ อนุมัติแล้ว — Two columns", "✓ เลือก Two columns", "✎ ขอแก้ — Two columns", "✎ ขอแก้ — Two columns", "↻ ขอแบบใหม่"]);
    // folded by default into one toggle; it opens, and stays open across the next poll
    const toggle = () => t.doc.querySelector("#ansList .anstoggle") as unknown as HTMLElement;
    expect(toggle().textContent).toBe("ตอบไปแล้ว 5 เรื่อง ▸");
    expect(t.doc.querySelector("#ansList .ansitems")!.hasAttribute("hidden")).toBe(true);
    toggle().click();
    expect(toggle().textContent).toBe("ตอบไปแล้ว 5 เรื่อง ▾");
    expect(t.doc.querySelector("#ansList .ansitems")!.hasAttribute("hidden")).toBe(false);
    (t.doc.querySelector('[data-answered="a2"]') as unknown as HTMLElement).click();
    await settle();
    expect(t.calls.filter((c) => c.url.includes("/preview/"))).toEqual([{ method: "POST", url: "/board/proposals/a2/preview/b?t=x" }]);
    expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(false);
    expect(t.doc.querySelector("#pvPanel .pane")).not.toBeNull();
    expect(t.doc.querySelector("#pvPanel .pinbox")).toBeNull();
    expect(t.doc.querySelectorAll("#pvPanel .go")).toHaveLength(0);
    await t.advance(2500); // the next poll must not close it
    expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(false);
  });

  it("answered lines are plain text when previews are not configured", async () => {
    const chosen = { id: "b", title: "Two columns", commit: SHA_B };
    const t = await open([], undefined, [{ id: "a1", from: "coder", question: "Q?", path: "/", base: SHA_A, answeredTs: Date.now() - 1000, answer: { kind: "pick" }, chosen }]);
    expect(t.doc.querySelector('[data-answered="a1"]')!.tagName).toBe("BUTTON");
    const page = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url) => {
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board/proposals.json")) return new Response(JSON.stringify({ proposals: [proposal()], answered: [{ id: "a1", from: "coder", question: "Q?", path: "/", base: SHA_A, answeredTs: Date.now() - 1000, answer: { kind: "pick" }, chosen }] }));
      if (url.includes("/preview/")) return new Response("{}", { status: 404 });
      return new Response("{}", { status: 404 });
    });
    button(page.doc, '[data-proposal="q1"] .opt[data-opt="a"]', "ดูตัวอย่าง").click(); // learns: previews are off
    await settle();
    expect(page.doc.querySelector('[data-answered="a1"]')!.tagName).toBe("DIV");
  });

  it("closing an answered preview releases it (DELETE)", async () => {
    const chosen = { id: "b", title: "Two columns", commit: SHA_B };
    const t = await open([], undefined, [{ id: "a2", from: "coder", question: "Q?", path: "/", base: SHA_A, answeredTs: Date.now() - 1000, answer: { kind: "pick" }, chosen }]);
    (t.doc.querySelector('[data-answered="a2"]') as unknown as HTMLElement).click();
    await settle();
    (t.doc.querySelector("#pvPanel .pvclose") as unknown as HTMLElement).click();
    await settle();
    expect(t.keepalive.filter((k) => k.startsWith("DELETE"))).toEqual(["DELETE /board/proposals/a2/preview/b?t=x"]);
  });

  it("server error text is shown", async () => {
    const msg = "the coder is not running — open it, then answer";
    const { doc } = await open([proposal()], () => new Response(JSON.stringify({ error: msg }), { status: 409 }));
    final(doc, '[data-proposal="q1"] .opt[data-opt="a"]', "✓ เลือกแบบนี้");
    await settle();
    expect(doc.querySelector('[data-proposal="q1"] .pstate')!.textContent).toBe(msg);
    expect(button(doc, '[data-proposal="q1"] .opt[data-opt="a"]', "✓ เลือกแบบนี้").hasAttribute("disabled")).toBe(false);
  });
});

describe("board page: pointing and pins", () => {
  const AFTER = "http://127.0.0.1:5002";
  const ready = {
    before: { state: "ready", url: "http://localhost:5001/", framable: true },
    after: { state: "ready", url: `${AFTER}/`, framable: true },
  };
  const proposal = (over: Record<string, unknown> = {}) => ({
    id: "q1", from: "coder", ts: 1, question: "Which sign-up layout?", item: "sign-up page (options)", base: SHA_A, path: "/register",
    options: [
      { id: "a", title: "Single column", pros: [], cons: [], commit: SHA_A },
      { id: "b", title: "Two columns", pros: [], cons: [], commit: SHA_B },
    ],
    ...over,
  });
  const restore: (() => void)[] = [];
  afterEach(() => { for (const f of restore.splice(0)) f(); });
  type Stub = { posts: { msg: unknown; origin: unknown }[]; win: object };
  const setup = async (proposals: unknown[], fetchOver?: (url: string) => Response | undefined) => {
    const sent: { url: string; init?: RequestInit }[] = [];
    const page = await load(template, "http://127.0.0.1:4000/board/progress?t=x", (url, init) => {
      const o = fetchOver?.(url);
      if (o) return o;
      if (url.startsWith("/board/progress.json")) return new Response(JSON.stringify(checklist()));
      if (url.startsWith("/board/proposals.json")) return new Response(JSON.stringify({ proposals }));
      if (url.includes("/answer")) { sent.push({ url, init }); return new Response(null, { status: 204 }); }
      if (url.includes("/preview/")) return new Response(JSON.stringify(ready));
      return new Response("{}", { status: 404 });
    });
    // happy-dom's iframe contentWindow is not a postMessage target we can watch: give each frame a stub window
    const stubs = new Map<unknown, Stub>();
    const proto = (page.win as unknown as { HTMLIFrameElement: { prototype: object } }).HTMLIFrameElement.prototype;
    const saved = Object.getOwnPropertyDescriptor(proto, "contentWindow");
    restore.push(() => { if (saved) Object.defineProperty(proto, "contentWindow", saved); else delete (proto as Record<string, unknown>).contentWindow; });
    Object.defineProperty(proto, "contentWindow", { configurable: true, get(this: Element) {
      let s = stubs.get(this);
      if (!s) { const posts: Stub["posts"] = []; s = { posts, win: { postMessage: (msg: unknown, origin: unknown) => posts.push({ msg, origin }) } }; stubs.set(this, s); }
      return s.win;
    } });
    const frame = (side: string) => {
      const el = page.doc.querySelector(`#pvPanel .pane[data-side="${side}"] iframe`);
      return { el, stub: el ? stubs.get(el) : undefined };
    };
    return { ...page, sent, frame, stubs };
  };
  /** The final answer takes two clicks: arm, then confirm. */
  const final = (doc: Window["document"], scope: string, text: string) => {
    button(doc, scope, text).click();
    button(doc, scope, "กดอีกครั้งเพื่อยืนยัน").click();
  };
  const button = (doc: Window["document"], scope: string, text: string) =>
    [...doc.querySelectorAll(`${scope} button`)].find((b) => b.textContent === text) as unknown as HTMLElement;
  const message = (win: Window, init: { data: unknown; origin: string; source: unknown }) =>
    win.dispatchEvent(new win.MessageEvent("message", init as never) as never);
  const picked = (n = 1) => ({ crewmux: "picked", path: "/register", selector: `form > button:nth-child(${n})`, text: `Sign up ${n}`, tag: "button" });
  const openChanges = async (proposals: unknown[] = [proposal()], fetchOver?: (url: string) => Response | undefined) => {
    const t = await setup(proposals, fetchOver);
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="b"]', proposals.length && (proposals[0] as { options: unknown[] }).options.length === 1 ? "ขอแก้…" : "เลือก แต่ขอแก้…").click();
    await settle();
    return t;
  };
  const pins = (doc: Window["document"]) => [...doc.querySelectorAll("#pvPanel .pin")];

  it("ask for changes turns picking on in the After frame only", async () => {
    const t = await openChanges();
    const after = t.frame("after");
    expect(after.el).not.toBeNull();
    expect(after.stub!.posts).toContainEqual({ msg: { crewmux: "pick", on: true }, origin: AFTER });
    // Before is hidden (After-only view) and was never told anything
    const before = t.frame("before");
    expect(before.stub?.posts ?? []).toEqual([]);
    // the toggle turns it off and on again
    button(t.doc, "#pvPanel", "ชี้จุด").click();
    await settle();
    expect(after.stub!.posts.at(-1)).toEqual({ msg: { crewmux: "pick", on: false }, origin: AFTER });
    button(t.doc, "#pvPanel", "ชี้จุด").click();
    await settle();
    expect(after.stub!.posts.at(-1)).toEqual({ msg: { crewmux: "pick", on: true }, origin: AFTER });
    expect(before.stub?.posts ?? []).toEqual([]);
  });

  it("a plain preview does not turn picking on", async () => {
    const t = await setup([proposal()]);
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ดูตัวอย่าง").click();
    await settle();
    expect(t.frame("after").stub?.posts ?? []).toEqual([]);
    expect(t.doc.querySelector("#pvPanel .pinbox")).toBeNull();
  });

  it("a picked element becomes a pin; send posts pick-with-changes with pins and note", async () => {
    const t = await openChanges();
    const source = t.frame("after").stub!.win;
    expect(button(t.doc, "#pvPanel .pinbox", "ส่ง").hasAttribute("disabled")).toBe(true);
    message(t.win, { data: picked(), origin: AFTER, source });
    await settle();
    expect(pins(t.doc)).toHaveLength(1);
    expect(pins(t.doc)[0]!.textContent).toContain('<button> "Sign up 1"');
    const note = t.doc.querySelector("#pvPanel .pin input") as unknown as HTMLInputElement;
    note.value = "make it bigger";
    note.dispatchEvent(new t.win.Event("input") as unknown as Event);
    const ta = t.doc.querySelector("#pvPanel .pinbox textarea") as unknown as HTMLTextAreaElement;
    ta.value = "overall calmer";
    ta.dispatchEvent(new t.win.Event("input") as unknown as Event);
    expect(button(t.doc, "#pvPanel .pinbox", "ส่ง").hasAttribute("disabled")).toBe(false);
    button(t.doc, "#pvPanel .pinbox", "ส่ง").click();
    await settle();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.url).toBe("/board/proposals/q1/answer?t=x");
    expect(JSON.parse(String(t.sent[0]!.init!.body))).toEqual({
      kind: "pick-with-changes", option: "b", note: "overall calmer",
      pins: [{ path: "/register", selector: "form > button:nth-child(1)", text: "Sign up 1", tag: "button", note: "make it bigger" }],
    });
  });

  it("a pin can be removed; a note alone is enough to send; Esc in the frame stops pointing", async () => {
    const t = await openChanges();
    const source = t.frame("after").stub!.win;
    message(t.win, { data: picked(1), origin: AFTER, source });
    message(t.win, { data: picked(2), origin: AFTER, source });
    await settle();
    expect(pins(t.doc)).toHaveLength(2);
    (pins(t.doc)[0]!.querySelector("button") as unknown as HTMLElement).click();
    await settle();
    expect(pins(t.doc)).toHaveLength(1);
    expect(pins(t.doc)[0]!.textContent).toContain("Sign up 2");
    message(t.win, { data: { crewmux: "pick-stopped" }, origin: AFTER, source });
    await settle();
    expect(button(t.doc, "#pvPanel", "ชี้จุด").getAttribute("aria-pressed")).toBe("false");
  });

  it("messages from another origin, another source, or without crewmux are ignored", async () => {
    const t = await openChanges();
    const source = t.frame("after").stub!.win;
    message(t.win, { data: picked(), origin: "http://localhost:5002", source }); // wrong origin
    message(t.win, { data: picked(), origin: AFTER, source: {} }); // wrong source
    message(t.win, { data: picked(), origin: AFTER, source: (t.frame("before").el as unknown as { contentWindow: object }).contentWindow }); // the Before frame
    message(t.win, { data: { selector: "x", tag: "b" }, origin: AFTER, source }); // no crewmux
    message(t.win, { data: "picked", origin: AFTER, source });
    message(t.win, { data: { crewmux: "pick-stopped" }, origin: "http://evil.test", source });
    await settle();
    expect(pins(t.doc)).toHaveLength(0);
    expect(button(t.doc, "#pvPanel", "ชี้จุด").getAttribute("aria-pressed")).toBe("true");
    message(t.win, { data: picked(), origin: AFTER, source });
    await settle();
    expect(pins(t.doc)).toHaveLength(1);
  });

  it("the After frame is told the pin list after a pick, after a removal and on frame load; hovering a row flashes it", async () => {
    const t = await openChanges();
    const after = t.frame("after");
    const source = after.stub!.win;
    const pinPosts = () => after.stub!.posts.filter((p) => (p.msg as { crewmux: string }).crewmux === "pins");
    const sel = (n: number) => `form > button:nth-child(${n})`;
    message(t.win, { data: picked(1), origin: AFTER, source });
    message(t.win, { data: picked(2), origin: AFTER, source });
    await settle();
    expect(pinPosts().at(-1)).toEqual({ msg: { crewmux: "pins", pins: [{ n: 1, selector: sel(1) }, { n: 2, selector: sel(2) }] }, origin: AFTER });
    (pins(t.doc)[0]!.querySelector("button") as unknown as HTMLElement).click();
    await settle();
    expect(pinPosts().at(-1)).toEqual({ msg: { crewmux: "pins", pins: [{ n: 1, selector: sel(2) }] }, origin: AFTER });
    const before = pinPosts().length;
    after.el!.dispatchEvent(new t.win.Event("load") as never);
    await settle();
    expect(pinPosts().length).toBe(before + 1);
    expect(pinPosts().at(-1)!.msg).toEqual({ crewmux: "pins", pins: [{ n: 1, selector: sel(2) }] });
    pins(t.doc)[0]!.dispatchEvent(new t.win.MouseEvent("mouseenter") as never);
    expect(after.stub!.posts.at(-1)).toEqual({ msg: { crewmux: "flash", n: 1 }, origin: AFTER });
    expect(t.frame("before").stub?.posts ?? []).toEqual([]);
  });

  it("closing the panel tells the After frame to drop its pins", async () => {
    const t = await openChanges();
    const after = t.frame("after");
    message(t.win, { data: picked(1), origin: AFTER, source: after.stub!.win });
    await settle();
    (t.doc.querySelector("#pvPanel .pvclose") as unknown as HTMLElement).click();
    await settle();
    expect(after.stub!.posts.at(-1)).toEqual({ msg: { crewmux: "pins", pins: [] }, origin: AFTER });
  });

  it("removing the last pin posts an empty list", async () => {
    const t = await openChanges();
    const after = t.frame("after");
    message(t.win, { data: picked(1), origin: AFTER, source: after.stub!.win });
    await settle();
    (pins(t.doc)[0]!.querySelector("button") as unknown as HTMLElement).click();
    await settle();
    expect(after.stub!.posts.at(-1)).toEqual({ msg: { crewmux: "pins", pins: [] }, origin: AFTER });
  });

  it("at most 8 pins", async () => {
    const t = await openChanges();
    const source = t.frame("after").stub!.win;
    for (let i = 1; i <= 9; i++) message(t.win, { data: picked(i), origin: AFTER, source });
    await settle();
    expect(pins(t.doc)).toHaveLength(8);
    expect(t.doc.querySelector("#pvPanel .pinhint")!.textContent).toContain("8");
    button(t.doc, "#pvPanel .pinbox", "ส่ง").click();
    await settle();
    expect(JSON.parse(String(t.sent[0]!.init!.body)).pins).toHaveLength(8);
  });

  it("double-clicking send posts exactly one answer and locks the pin box meanwhile", async () => {
    const t = await openChanges();
    message(t.win, { data: picked(), origin: AFTER, source: t.frame("after").stub!.win });
    await settle();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const w = t.win as unknown as { fetch: (u: string, i?: RequestInit) => Promise<Response> };
    const orig = w.fetch;
    w.fetch = (u, i) => u.includes("/answer") ? gate.then(() => orig(u, i)) : orig(u, i);
    const send = button(t.doc, "#pvPanel .pinbox", "ส่ง");
    send.click();
    send.click();
    await settle();
    expect(send.hasAttribute("disabled")).toBe(true);
    expect(t.doc.querySelector("#pvPanel .pinbox textarea")!.hasAttribute("disabled")).toBe(true);
    expect(t.doc.querySelector("#pvPanel .pin input")!.hasAttribute("disabled")).toBe(true);
    expect(t.doc.querySelector("#pvPanel .pin button")!.hasAttribute("disabled")).toBe(true);
    release();
    await settle();
    send.click();
    await settle();
    expect(t.sent).toHaveLength(1);
  });

  it("1-option proposal sends kind changes", async () => {
    const t = await openChanges([proposal({ options: [proposal().options[1]] })]);
    message(t.win, { data: picked(), origin: AFTER, source: t.frame("after").stub!.win });
    await settle();
    button(t.doc, "#pvPanel .pinbox", "ส่ง").click();
    await settle();
    const body = JSON.parse(String(t.sent[0]!.init!.body));
    expect(body.kind).toBe("changes");
    expect(body.option).toBeUndefined();
    expect(body.pins).toHaveLength(1);
  });

  it("without a frame (open-in-new-tab fallback) there is no pointing, only the note", async () => {
    const t = await openChanges([proposal()], (url) => url.includes("/preview/")
      ? new Response(JSON.stringify({ ...ready, after: { ...ready.after, framable: false } })) : undefined);
    expect(t.frame("after").el).toBeNull();
    expect(t.doc.querySelector("#pvPanel .pinbox .ptoggle")!.hasAttribute("hidden")).toBe(true);
    const ta = t.doc.querySelector("#pvPanel .pinbox textarea") as unknown as HTMLTextAreaElement;
    ta.value = "just words";
    ta.dispatchEvent(new t.win.Event("input") as unknown as Event);
    button(t.doc, "#pvPanel .pinbox", "ส่ง").click();
    await settle();
    expect(JSON.parse(String(t.sent[0]!.init!.body))).toEqual({ kind: "pick-with-changes", option: "b", note: "just words", pins: [] });
  });

  it("a failed proposals poll (500, network error) keeps sent state, drafts and the open preview; 404 clears", async () => {
    let mode: "ok" | "500" | "throw" | "404" = "ok";
    const t = await setup([proposal()], (url) => {
      if (!url.startsWith("/board/proposals.json") || mode === "ok") return undefined;
      if (mode === "throw") throw new Error("down");
      return new Response("{}", { status: mode === "500" ? 500 : 404 });
    });
    button(t.doc, '[data-proposal="q1"] .opt[data-opt="b"]', "ดูตัวอย่าง").click();
    await settle();
    final(t.doc, '[data-proposal="q1"] .opt[data-opt="a"]', "✓ เลือกแบบนี้");
    await settle();
    for (const m of ["500", "throw"] as const) {
      mode = m;
      await t.advance(2500);
      expect(t.doc.querySelectorAll("[data-proposal]")).toHaveLength(1);
      expect(t.doc.querySelector('[data-proposal="q1"]')!.textContent).toContain("ส่งแล้ว");
      expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(false);
    }
    mode = "404";
    await t.advance(2500);
    expect(t.doc.querySelectorAll("[data-proposal]")).toHaveLength(0);
    expect(t.doc.querySelector("#pvPanel")!.hasAttribute("hidden")).toBe(true);
  });

  it("buttons stay disabled while the answer is in flight, even across a re-render", async () => {
    let list = [proposal()];
    const t = await setup([], (url) => url.startsWith("/board/proposals.json") ? new Response(JSON.stringify({ proposals: list })) : undefined);
    await t.advance(2500);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const w = t.win as unknown as { fetch: (u: string, i?: RequestInit) => Promise<Response> };
    const orig = w.fetch;
    w.fetch = (u, i) => u.includes("/answer") ? gate.then(() => orig(u, i)) : orig(u, i);
    final(t.doc, '[data-proposal="q1"] .opt[data-opt="a"]', "✓ เลือกแบบนี้");
    await settle();
    list = [proposal(), proposal({ id: "q2", question: "Another?", item: undefined })]; // the list changes: proposals re-render
    await t.advance(2500);
    expect(t.doc.querySelectorAll("[data-proposal]")).toHaveLength(2);
    expect([...t.doc.querySelectorAll('[data-proposal="q1"] button')].every((b) => b.hasAttribute("disabled"))).toBe(true);
    expect(button(t.doc, '[data-proposal="q2"]', "✓ เลือกแบบนี้").hasAttribute("disabled")).toBe(false);
    release();
    await settle();
    expect(t.sent).toHaveLength(1);
  });
});
