import { z } from "zod";
import { ArtifactRef } from "./artifacts.js";
import { AgentEnvelope } from "./messages.js";
import { AgentSessionInfo } from "./sessions.js";

const base = { id: z.string(), ts: z.number(), runId: z.string() };

/** Everything the harness does is one of these, appended to SQLite and printed in the harness window. */
export const HarnessEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("run.status"), status: z.enum(["started", "stopped"]), project: z.string() }),
  z.object({ ...base, type: z.literal("session.status"), session: AgentSessionInfo }),
  z.object({ ...base, type: z.literal("message"), envelope: AgentEnvelope }),
  z.object({ ...base, type: z.literal("message.delivery"), messageId: z.string(), to: z.string(), ok: z.boolean(), detail: z.string().optional() }),
  z.object({ ...base, type: z.literal("artifact.created"), artifact: ArtifactRef }),
  /**
   * Context size of a running agent, read from its CLI's own session files.
   * No `tokens` = unknown again: the last reading predates a compaction, so it describes a
   * conversation that no longer exists. A newer reading publishes a number again.
   */
  z.object({ ...base, type: z.literal("session.usage"), role: z.string(), tokens: z.number().optional(), window: z.number().optional() }),
  /** A compaction was typed into an agent's CLI. `by` = requesting role, or "user". */
  z.object({ ...base, type: z.literal("session.compact"), role: z.string(), by: z.string(), focus: z.string().optional() }),
  /** The context never shrank after a compaction was sent — the CLI most likely never ran it. */
  z.object({ ...base, type: z.literal("session.compact.failed"), role: z.string(), waitedMs: z.number(), tokens: z.number().optional() }),
  /** An authored board was written (content lives in .crewmux/state/boards/<name>.json). `by` = writing role. */
  z.object({ ...base, type: z.literal("board.updated"), name: z.string(), by: z.string() }),
  /** The harness nudged a watcher role (coordinator) to run a coordination round. */
  z.object({ ...base, type: z.literal("watch.wake"), role: z.string(), reason: z.enum(["messages", "minutes", "quiet", "retry"]), pending: z.number() }),
  /** A live preview of a commit (full sha) answers on its port — shared by every card that shows that sha. */
  z.object({ ...base, type: z.literal("preview.started"), sha: z.string(), port: z.number() }),
  /** idle: nobody looked for idleMinutes · full: made room for another · down: harness stopping · pruned: no board references the sha. */
  z.object({ ...base, type: z.literal("preview.stopped"), sha: z.string(), reason: z.enum(["idle", "full", "down", "pruned"]) }),
  /** A preview could not start or its program died; `detail` says why (the log tail is in the board's status). */
  z.object({ ...base, type: z.literal("preview.failed"), sha: z.string(), detail: z.string() }),
]);
export type HarnessEvent = z.infer<typeof HarnessEvent>;
export type HarnessEventType = HarnessEvent["type"];

/** Distributive Omit so each union member keeps its own fields. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewHarnessEvent = DistributiveOmit<HarnessEvent, "id" | "ts">;
