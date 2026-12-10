import { describe, expect, it, vi } from "vitest";
import { MessageFeed } from "../src/runtime/message-feed.js";
import { WatchScheduler } from "../src/runtime/watch.js";
import type { ArtifactRef, HarnessEvent } from "../src/protocol/index.js";

type MessageEvent = Extract<HarnessEvent, { type: "message" }>;

const refs = new Map<string, ArtifactRef>([
  ["a_1", { id: "a_1", kind: "diff", sessionId: "s", role: "dev", path: "run/a_1.patch", meta: { summary: "the diff" } }],
]);

function make(planFile: () => string | undefined = () => undefined) {
  const scheduler = new WatchScheduler();
  scheduler.setWatchers({ coordinator: { messages: 5, minutes: 10, quietMinutes: 30 } });
  const onRead = vi.spyOn(scheduler, "onRead");
  const feed = new MessageFeed({ scheduler, artifacts: (id) => refs.get(id), planFile, artifactRoot: "/art", runId: "r_1", baseBranch: "main" });
  return { feed, onRead };
}

let n = 0;
function msg(from: string, content = "hi", artifacts: string[] = [], ts = ++n): MessageEvent {
  return { id: `e${ts}`, ts, runId: "r", type: "message", envelope: { id: `m${ts}`, from, to: "x", type: "request", content, artifacts } };
}

describe("MessageFeed", () => {
  it("canRead follows the scheduler", () => {
    const { feed } = make();
    expect(feed.canRead("coordinator")).toBe(true);
    expect(feed.canRead("dev")).toBe(false);
  });

  it("excludes the reader's own messages", () => {
    const { feed } = make();
    feed.add(msg("coordinator"));
    feed.add(msg("planner"));
    feed.add(msg("planner"));
    const page = feed.read("coordinator", 100);
    expect(page.messages).toHaveLength(2);
    expect(page.messages.every((m) => m.from === "planner")).toBe(true);
  });

  it("pages without gaps or repeats", () => {
    const { feed } = make();
    for (let i = 0; i < 250; i++) feed.add(msg("dev"));
    const pages = [feed.read("coordinator", 100), feed.read("coordinator", 100), feed.read("coordinator", 100)];
    expect(pages.map((p) => p.messages.length)).toEqual([100, 100, 50]);
    expect(pages.map((p) => p.more)).toEqual([true, true, false]);
    const seqs = pages.flatMap((p) => p.messages.map((m) => m.seq));
    seqs.forEach((s, i) => expect(s).toBe(i + 1));
  });

  it("honours any limit given", () => {
    const { feed } = make();
    for (let i = 0; i < 10; i++) feed.add(msg("dev"));
    const page = feed.read("coordinator", 3);
    expect(page.messages).toHaveLength(3);
    expect(page.more).toBe(true);
  });

  it("shows a proposal's item and option titles after the question", () => {
    const { feed } = make();
    const e = msg("coder", "which sign-up?");
    e.envelope.to = "user";
    e.envelope.type = "question";
    e.envelope.proposal = { item: "Sign-up page", base: "b", path: "/", options: [{ id: "a", title: "Short", pros: [], cons: [], commit: "c1" }, { id: "b", title: "Long", pros: [], cons: [], commit: "c2" }] };
    const noItem = msg("coder", "again?");
    noItem.envelope.proposal = { base: "b", path: "/", options: [{ id: "a", title: "Only", pros: [], cons: [], commit: "c3" }] };
    feed.add(e);
    feed.add(noItem);
    const [first, second] = feed.read("coordinator", 10).messages;
    expect(first!.content).toBe("which sign-up? [proposal: Sign-up page; a) Short, b) Long]");
    expect(second!.content).toBe("again? [proposal: -; a) Only]");
  });

  it("clips long content", () => {
    const { feed } = make();
    feed.add(msg("dev", "a".repeat(5000)));
    feed.add(msg("dev", "b".repeat(4000)));
    const [long, exact] = feed.read("coordinator", 10).messages;
    expect(long!.content.length).toBe(4000 + "…[clipped]".length);
    expect(long!.content.endsWith("…[clipped]")).toBe(true);
    expect(exact!.content).toBe("b".repeat(4000));
  });

  it("cursor survives between reads", () => {
    const { feed } = make();
    for (let i = 0; i < 3; i++) feed.add(msg("dev"));
    expect(feed.read("coordinator", 100).messages).toHaveLength(3);
    feed.add(msg("dev"));
    feed.add(msg("dev"));
    const page = feed.read("coordinator", 100);
    expect(page.messages.map((m) => m.seq)).toEqual([4, 5]);
    expect(feed.read("coordinator", 100).messages).toEqual([]);
  });

  it("resolves artifacts and omits unknown ones", () => {
    const { feed } = make();
    feed.add(msg("dev", "x", ["a_1", "nope"]));
    const [m] = feed.read("coordinator", 10).messages;
    expect(m!.artifacts).toEqual([{ id: "a_1", kind: "diff", path: "/art/run/a_1.patch", summary: "the diff" }]);
  });

  it("reports the plan file or null", () => {
    expect(make(() => "plan.md").feed.read("coordinator", 1).plan).toBe("plan.md");
    expect(make().feed.read("coordinator", 1).plan).toBeNull();
  });

  it("tells the scheduler what remains", () => {
    const { feed, onRead } = make();
    for (let i = 1; i <= 250; i++) feed.add(msg("dev", "hi", [], 1000 + i));
    feed.read("coordinator", 100);
    expect(onRead).toHaveBeenCalledWith("coordinator", 150, 1101);
  });

  it("the reader's own message in the remainder is not counted as remaining", () => {
    const { feed, onRead } = make();
    feed.add(msg("dev", "hi", [], 2001));
    feed.add(msg("coordinator", "mine", [], 2002));
    feed.add(msg("dev", "hi", [], 2003));
    const page = feed.read("coordinator", 1);
    expect(page.more).toBe(true);
    expect(onRead).toHaveBeenCalledWith("coordinator", 1, 2003);
  });

  it("tells the reader the run id and the base branch", () => {
    const page = make().feed.read("coordinator", 1);
    expect(page.runId).toBe("r_1");
    expect(page.baseBranch).toBe("main");
  });

  it("unread() counts other roles' unread messages and the oldest one's time", () => {
    const { feed } = make();
    expect(feed.unread("coordinator")).toEqual({ pending: 0 });
    feed.add(msg("dev", "hi", [], 3001));
    feed.add(msg("coordinator", "mine", [], 3002));
    feed.add(msg("dev", "hi", [], 3003));
    expect(feed.unread("coordinator")).toEqual({ pending: 2, oldestPendingAt: 3001 });
    feed.read("coordinator", 1);
    expect(feed.unread("coordinator")).toEqual({ pending: 1, oldestPendingAt: 3003 });
  });
});
