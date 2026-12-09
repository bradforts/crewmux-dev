import { describe, expect, it } from "vitest";
import { READY_AFTER_MS, Readiness, WatchScheduler, wakeLine, launchCwd } from "../src/runtime/watch.js";

const cfg = { messages: 5, minutes: 10, quietMinutes: 30 };
const M = 60_000;
const t0 = 1_000_000;
const running = () => true;

function make(): WatchScheduler {
  const s = new WatchScheduler();
  s.setWatchers({ coordinator: cfg });
  return s;
}

describe("WatchScheduler", () => {
  it("wakes when the message count is reached", () => {
    const s = make();
    for (let i = 0; i < 4; i++) s.onMessage("a", t0 + i);
    expect(s.due(t0 + 5, running)).toEqual([]);
    s.onMessage("a", t0 + 5);
    expect(s.due(t0 + 6, running)).toEqual([{ role: "coordinator", reason: "messages", pending: 5 }]);
  });

  it("wakes when the oldest pending message ages out", () => {
    const s = make();
    s.onMessage("a", t0);
    expect(s.due(t0 + 10 * M - 1, running)).toEqual([]);
    expect(s.due(t0 + 10 * M, running)).toEqual([{ role: "coordinator", reason: "minutes", pending: 1 }]);
  });

  it("does not wake again until the watcher has read", () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.onMessage("a", t0);
    expect(s.due(t0, running)).toHaveLength(1);
    for (let i = 0; i < 20; i++) s.onMessage("a", t0 + 1);
    expect(s.due(t0 + 2, running)).toEqual([]);
    s.onRead("coordinator", 0, undefined);
    for (let i = 0; i < 5; i++) s.onMessage("a", t0 + 3);
    expect(s.due(t0 + 4, running)).toHaveLength(1);
  });

  it("retries once after 30 min without a read", () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.onMessage("a", t0);
    s.due(t0, running);
    expect(s.due(t0 + 30 * M - 1, running)).toEqual([]);
    expect(s.due(t0 + 30 * M, running).map((w) => w.reason)).toEqual(["retry"]);
    expect(s.due(t0 + 30 * M + 1, running)).toEqual([]);
    expect(s.due(t0 + 60 * M, running)).toEqual([]);
    expect(s.due(t0 + 90 * M, running)).toEqual([]);
  });

  it("a read after the retry allows a new wake and a new retry", () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.onMessage("a", t0);
    s.due(t0, running);
    s.due(t0 + 30 * M, running);
    s.onRead("coordinator", 5, t0); // read a page, 5 left
    expect(s.due(t0 + 31 * M, running).map((w) => w.reason)).toEqual(["messages"]);
    expect(s.due(t0 + 61 * M, running).map((w) => w.reason)).toEqual(["retry"]);
  });

  it("does not retry when nothing is pending", () => {
    const s = make();
    s.onMessage("a", t0);
    s.onRead("coordinator", 0, undefined);
    expect(s.due(t0 + 30 * M, running).map((w) => w.reason)).toEqual(["quiet"]);
    expect(s.due(t0 + 60 * M, running)).toEqual([]);
  });

  it("awaiting cleared by resetAwaiting → wakes on next due when thresholds met", () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.onMessage("a", t0);
    expect(s.due(t0, running)).toHaveLength(1);
    expect(s.due(t0 + 1, running)).toEqual([]);
    s.resetAwaiting("coordinator");
    expect(s.due(t0 + 2, running)).toEqual([{ role: "coordinator", reason: "messages", pending: 5 }]);
    s.resetAwaiting("nobody"); // unknown roles are ignored
  });

  it("resetAwaiting also clears the retry flag", () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.onMessage("a", t0);
    s.due(t0, running);
    s.due(t0 + 30 * M, running); // the one retry
    s.resetAwaiting("coordinator");
    s.due(t0 + 31 * M, running); // woken again
    expect(s.due(t0 + 61 * M, running).map((w) => w.reason)).toEqual(["retry"]);
  });

  it("ignores the watcher's own messages", () => {
    const s = make();
    for (let i = 0; i < 10; i++) s.onMessage("coordinator", t0);
    expect(s.due(t0 + 60 * M, running)).toEqual([]);
  });

  it("wakes once when quiet and re-arms on a new message", () => {
    const s = make();
    s.onMessage("a", t0);
    s.onRead("coordinator", 0, undefined);
    expect(s.due(t0 + 30 * M, running).map((w) => w.reason)).toEqual(["quiet"]);
    s.onRead("coordinator", 0, undefined);
    expect(s.due(t0 + 90 * M, running)).toEqual([]);
    s.onMessage("a", t0 + 100 * M);
    s.onRead("coordinator", 0, undefined);
    expect(s.due(t0 + 130 * M, running).map((w) => w.reason)).toEqual(["quiet"]);
  });

  it("holds wakes while the watcher is not running", () => {
    const s = make();
    for (let i = 0; i < 5; i++) s.onMessage("a", t0);
    expect(s.due(t0, () => false)).toEqual([]);
    expect(s.due(t0, running)).toHaveLength(1);
  });

  it("keeps state for an unchanged config and drops removed roles", () => {
    const s = make();
    for (let i = 0; i < 3; i++) s.onMessage("a", t0);
    s.setWatchers({ coordinator: { ...cfg } });
    for (let i = 0; i < 2; i++) s.onMessage("a", t0);
    expect(s.due(t0, running)).toEqual([{ role: "coordinator", reason: "messages", pending: 5 }]);
    s.setWatchers({});
    expect(s.isWatcher("coordinator")).toBe(false);
    expect(s.due(t0 + 999 * M, running)).toEqual([]);
  });

  it("a watcher added mid-run starts from the feed's unread messages", () => {
    const s = new WatchScheduler();
    s.setWatchers({});
    s.onMessage("a", t0); // nobody watches yet
    const unread = (role: string) => (role === "coordinator" ? { pending: 7, oldestPendingAt: t0 - 5 * M } : { pending: 0 });
    s.setWatchers({ coordinator: cfg }, unread);
    expect(s.due(t0, running)).toEqual([{ role: "coordinator", reason: "messages", pending: 7 }]);
    // a changed config re-seeds too; the age of the oldest unread message counts
    s.setWatchers({ coordinator: { ...cfg, messages: 50 } }, () => ({ pending: 1, oldestPendingAt: t0 - 10 * M }));
    expect(s.due(t0, running)).toEqual([{ role: "coordinator", reason: "minutes", pending: 1 }]);
  });
});

describe("Readiness", () => {
  it("is ready after the first request on the session, or READY_AFTER_MS after launch", () => {
    const r = new Readiness();
    r.launch("s1", t0);
    expect(r.isReady("s1", t0 + READY_AFTER_MS - 1)).toBe(false);
    expect(r.isReady("s1", t0 + READY_AFTER_MS)).toBe(true);
    r.launch("s2", t0);
    r.request("s2");
    expect(r.isReady("s2", t0)).toBe(true);
    expect(READY_AFTER_MS).toBe(60_000);
  });

  it("a request that arrives before launch is recorded still counts; forget drops the session", () => {
    const r = new Readiness();
    r.request("s1"); // the CLI can connect before launch() has finished
    r.launch("s1", t0);
    expect(r.isReady("s1", t0)).toBe(true);
    r.forget("s1");
    expect(r.isReady("s1", t0 + 999 * M)).toBe(false); // unknown session
  });
});

describe("launchCwd", () => {
  it("keeps watchers at the project root", () => {
    expect(launchCwd("/p", "worktree", { watch: {} })).toBe("root");
    expect(launchCwd("/p", "worktree", {})).toBe("worktree");
    expect(launchCwd("/p", "shared", {})).toBe("root");
  });
});

describe("wakeLine", () => {
  it("renders both prompts", () => {
    expect(wakeLine({ role: "c", reason: "messages", pending: 5 }, cfg)).toBe(
      '[crewmux] coordination round: 5 new message(s) — call read_messages until "more" is false, then update the summary and progress boards.',
    );
    expect(wakeLine({ role: "c", reason: "quiet", pending: 0 }, cfg)).toBe(
      "[crewmux] the team has been quiet for 30 min — call read_messages, then check the progress board for stuck items.",
    );
  });
});
