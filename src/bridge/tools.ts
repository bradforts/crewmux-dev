import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { ArtifactKind, BoardContent, BoardName, CHECKLIST_BOARDS, MessageType, newId, PLAN_BOARD, type Pin, Proposal, ProposalAnswer, ProposalOption, ReviewVerdict, TEAM_BOARD, USER, type AgentEnvelope, type Board, type BoardSummary } from "../protocol/index.js";
import type { EventBus } from "../core/event-bus.js";
import type { PathPolicy } from "../core/policy-engine.js";
import type { SessionRegistry } from "../core/session-registry.js";
import { formatPlanHeader, specStatus } from "../spec/status.js";
import { addWaiver, assertFeature } from "../spec/store.js";
import { writeArtifact } from "../workspace/artifacts.js";
import { findSections, loadSections } from "./guide.js";

/**
 * Who is calling. Derived ONLY from the bearer token the harness issued for this
 * agent session — never from tool arguments, so an agent cannot impersonate another.
 */
export interface CallerIdentity {
  runId: string;
  sessionId: string;
  role: string;
  agentId: string;
  cwd: string;
}

/**
 * Boards as the bridge sees them. Injected by runtime (which owns storage and generates the team
 * board), so bridge never touches files or sessions-to-board logic itself.
 */
export interface BoardAccess {
  /** Random per harness run; browsers send it as ?t= because they cannot send the MCP bearer. */
  viewToken: string;
  /** The board web page (templates/board.html). */
  page: () => string;
  /** An authored board, or the generated "team" board. undefined = unknown name. */
  get: (name: string) => Board | undefined;
  list: () => BoardSummary[];
  put: (board: Board) => void;
  /** Live before/after previews of card commits; absent when the project configures none. */
  previews?: PreviewAccess;
  /** Open team proposals the human can answer from the board page; absent = none offered. */
  proposals?: ProposalAccess;
}

/** One open proposal as the board page shows it. */
export interface ProposalView {
  id: string;
  from: string;
  ts: number;
  question: string;
  item?: string;
  base: string;
  path: string;
  options: ProposalOption[];
  /** False when the asker's role is not running: still listed (open it first, then answer), but the answer is refused with 409. */
  running: boolean;
  /** 1 + the earlier proposals from the same role for the same item. */
  round: number;
  /** What the asker says it changed since the last round. */
  changes?: string[];
  /** The human's last answer to this item before this proposal. */
  previous?: { kind: ProposalAnswer["kind"]; option?: string; note?: string; pins?: Pin[] };
}

/** A recently answered proposal, for the board's history lines. */
export interface AnsweredView {
  id: string;
  from: string;
  item?: string;
  question: string;
  path: string;
  base: string;
  answeredTs: number;
  answer: { kind: ProposalAnswer["kind"]; option?: string };
  /** The picked option, or the single option when approved. */
  chosen?: { id: string; title: string; commit: string };
}

export interface ProposalAccess {
  list(): ProposalView[];
  /** The 5 most recently answered proposals, newest first. */
  answered(): AnsweredView[];
  /** Throws ProposalError(status, message): 404 unknown/closed id, 409 already answered or asker not running, 400 option id not in the proposal / approve|changes on a multi-option proposal / pick on a 1-option proposal. */
  answer(id: string, answer: ProposalAnswer): void;
}

export class ProposalError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ProposalError";
  }
}

/** One message as read_messages shows it. `seq` is the feed's own 1-based counter. */
export interface MessageView {
  seq: number;
  ts: number;
  from: string;
  to: string;
  type: AgentEnvelope["type"];
  content: string;
  replyTo?: string;
  verdict?: ReviewVerdict;
  artifacts: { id: string; kind: string; path: string; summary: string }[];
}

export interface MessagePage {
  messages: MessageView[];
  /** More unread messages remain after this page. */
  more: boolean;
  /** The plan file name, or null when there is none. */
  plan: string | null;
  /** This run's id: with isolation: worktree, role R works on branch agent/<runId>/<R>. */
  runId: string;
  /** config.yaml → baseBranch, the branch those worktree branches start from. */
  baseBranch: string;
}

/** The message feed as the bridge sees it. Injected by runtime, which owns the cursor per role. */
export interface MessageAccess {
  canRead(role: string): boolean;
  /** Returns the next unread messages of other roles (at most `limit`) and advances the role's cursor. */
  read(role: string, limit: number): MessagePage;
}

/** Life of one preview program (one per commit sha). */
export type PreviewState = "starting" | "ready" | "failed";

export interface PreviewStatus {
  state: PreviewState;
  /** Port on 127.0.0.1 the program listens on, once known. */
  port?: number;
  /** Last log lines when `failed`. */
  log?: string;
  /** false when the ready response refuses framing (X-Frame-Options / CSP frame-ancestors). */
  framable?: boolean;
}

/** Preview programs as the bridge sees them. Injected by runtime (which owns the processes). */
export interface PreviewAccess {
  /** Idempotent: starts the program at this full sha if it is not running, returns its status. */
  start(sha: string): PreviewStatus;
  /** undefined when this sha was never started. */
  status(sha: string): PreviewStatus | undefined;
  /** Marks the preview as being looked at (idle tracking). */
  touch(sha: string): void;
  /** No board tab shows it any more: not in use, so it may make room for another. It keeps running. */
  release(sha: string): void;
}

export interface BridgeDeps {
  bus: EventBus;
  sessions: SessionRegistry;
  policy: PathPolicy;
  agentDir: string;
  /** The one role that may waive spec findings and add plan items (config.project.spec.leadRole); absent = nobody. */
  leadRole?: string;
  /** Latest known context size of a role (runtime reads it from the CLI's session files). */
  usage?: (role: string) => { tokens: number; window?: number } | undefined;
  /** Anything the agent must know about that size, e.g. a compaction that did not take effect. */
  contextNote?: (role: string) => string | undefined;
  /** Type the CLI's compact command into a role's session. Throws ToolError when not allowed. */
  compact?: (by: string, target: string, focus: string) => Promise<void>;
  boards?: BoardAccess;
  /** Resolves a git ref of the project to its full commit sha, or undefined when it is not a commit. */
  resolveCommit?: (ref: string) => Promise<string | undefined>;
  /** Files a commit changes relative to a base (at most 20), for the boxes of a proposal. */
  changedFiles?: (base: string, commit: string) => Promise<string[]>;
  /** The team message feed behind read_messages. */
  messages?: MessageAccess;
  /** Clock for timestamps the bridge sets itself (board updatedAt). Default Date.now. */
  now?: () => number;
}

export class ToolError extends Error {}

/** Most `git rev-parse` calls one update_board runs at once. */
const RESOLVE_CONCURRENCY = 8;

/** `fn` over every item, at most `limit` running at once; results in input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const ONE_LINE = /^[^\r\n]*$/;

/** Input schemas (zod raw shapes) — shared by the MCP server and by tests. */
export const TOOL_INPUTS = {
  list_agents: {},
  send_message: {
    to: z.string().describe('Recipient role (see list_agents), or "user" for the human'),
    type: MessageType.exclude(["review_result"]).default("request"),
    content: z.string().min(1),
    artifacts: z.array(z.string()).default([]).describe("Artifact ids to attach (from report_artifact)"),
    replyTo: z.string().optional().describe("Message id you are answering"),
  },
  submit_review: {
    to: z.string().describe("Role whose work you reviewed"),
    verdict: ReviewVerdict,
    notes: z.string().min(1).describe("Findings, tagged [BLOCKER]/[MAJOR]/[MINOR] with file:line"),
    replyTo: z.string().optional(),
  },
  report_artifact: {
    kind: ArtifactKind,
    path: z.string().describe("Path relative to your working directory"),
    summary: z.string().default(""),
  },
  ask_user: {
    question: z.string().min(1),
    item: z.string().max(300).optional().describe("The plan item this proposal is for (same text as on the plan board)"),
    base: z.string().optional().describe("Git ref the options are measured from; required with options"),
    path: z.string().optional().describe('Page of the app the options change, default "/"'),
    options: z.array(ProposalOption.omit({ files: true }).extend({ pros: z.array(z.string().max(120)).max(3).optional(), cons: z.array(z.string().max(120)).max(3).optional() })).min(1).max(3).optional()
      .describe("1-3 options, ids a/b/c, each a commit the human can preview"),
    changes: z.array(z.string().min(1).max(200)).max(5).optional().describe("When re-proposing a revised version: one line per pin/note saying what you changed"),
  },
  compact: {
    target: z.string().optional().describe("Role to compact; omit for yourself"),
    focus: z.string().default("").describe("What the summary must keep: decisions, file paths, open TODOs, pending message ids"),
  },
  update_board: {
    name: BoardName.describe('Board to create or replace, e.g. "plan". "team" is reserved (generated by the harness).'),
    board: BoardContent.describe("Full board content — replaces the previous version"),
  },
  read_messages: {
    limit: z.number().int().min(1).max(200).default(100).describe("Most messages to return in one call"),
  },
  guide: {
    topic: z.string().default("").describe('What the user wants, e.g. "add grok", "bypass permissions", "resume", "keys". Empty = list all topics.'),
  },
  spec_status: {
    feature: z.string().describe("Feature name, lowercase letters, digits and dashes"),
  },
  spec_waive: {
    feature: z.string(),
    code: z.string().describe("Finding code from spec_status"),
    path: z.string().describe("Finding path from spec_status"),
    reason: z.string().min(1),
    answerQuote: z.string().min(1).describe("The human's own words granting the waiver"),
  },
  plan_add: {
    feature: z.string(),
    title: z.string().min(1).max(200).regex(ONE_LINE, "no line breaks"),
    items: z.array(z.string().min(1).regex(ONE_LINE, "no line breaks")).min(1).max(100).describe("One checklist item each"),
  },
} as const;

export const TOOL_DESCRIPTIONS: Record<keyof typeof TOOL_INPUTS, string> = {
  list_agents: "Who you are and which other agent roles are running right now.",
  send_message: "Send a message to another agent role (or the user). It is typed into that agent's session. Never contact agents any other way.",
  submit_review: "Send your review verdict to the role whose work you reviewed.",
  report_artifact: "Register a file you produced (diff, test report, analysis, ...) so you can attach it to a message by id.",
  ask_user:
    "Ask the human a question. The answer arrives later as normal input. A plain question: end your turn after asking. " +
    "With `options` (each a commit, plus `base`) it is a proposal: the human picks on the progress page; continue with work that does not depend on it; " +
    "a newer proposal for the same item replaces the old one. When re-proposing a revised version, pass `changes`: one line per pin/note saying what you did.",
  compact:
    "Compact an agent's conversation (yours by default) to save tokens. It runs after the target's current turn. " +
    "Use at task boundaries — after a task is finished and reported, before unrelated new work, after reading long logs/diffs — " +
    "never mid-task or while you wait for an answer that needs the details. Put what must survive in `focus`.",
  update_board:
    "Create or replace a status board the human watches in a browser (Ctrl-b B): banner, KPI tiles, columns of cards " +
    "with status done|active|blocked|todo|info and proof tier runtime|compile|static|none, edges between cards, out-of-scope list. " +
    "Send the whole board each time. Use it for plans, progress and verification status; keep cards short. " +
    'Set `kind` (plan|release|review|debug|handoff|custom) and follow its layout from guide("board <kind>"); a release banner starts with GO or NO-GO.',
  read_messages:
    "Read the whole team's messages since your last call (this run only, oldest first, your own excluded). " +
    "Only roles with watch in roles.yaml. Call again while more is true.",
  guide:
    "The crewmux-leap manual. Call it BEFORE answering any question about using or configuring crewmux-leap " +
    "(roles, adding a CLI such as grok, models, bypass/permissions, resume, keys, troubleshooting) or editing .agents/. " +
    "Then walk the user through the returned steps (or do them if asked) — do not tell them to go read docs.",
  spec_status:
    "Is the spec of a feature signed? Re-checks flow.md and db-relationship.md and returns clean, the reasons it is not, the findings and the auditors' receipts.",
  spec_waive:
    "Lead only. Record the human's waiver of one open finding (code + path from spec_status), with their own words in answerQuote. " +
    "It covers the spec files exactly as they are now; any edit voids it.",
  plan_add:
    "Lead only. Add a plan for a feature to .agents/plans/<feature>/PLAN.md. Refused with the reasons unless spec_status is clean " +
    "(both auditors' receipts current, no unwaived BLOCKER/MAJOR finding).",
};

/** A spec-store failure (bad feature name, corrupt waiver file) as a tool error. */
function specGuard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw err instanceof ToolError ? err : new ToolError(err instanceof Error ? err.message : String(err));
  }
}

const CURRENT_PLAN_FILE = join("state", "current-plan");

type Inputs = { [K in keyof typeof TOOL_INPUTS]: z.infer<z.ZodObject<(typeof TOOL_INPUTS)[K]>> };

/** Transport-independent tool logic. The MCP server is a thin wrapper around this. */
export function createToolHandlers(deps: BridgeDeps, caller: CallerIdentity) {
  const route = (to: string, type: AgentEnvelope["type"], content: string, extra: Partial<AgentEnvelope> = {}) => {
    if (to === caller.role) throw new ToolError("cannot send a message to yourself");
    if (to !== USER && !deps.sessions.byRole(to)) {
      const live = deps.sessions.list().filter((s) => s.status !== "exited").map((s) => s.role);
      throw new ToolError(`no running agent with role "${to}" (running: ${live.join(", ") || "none"})`);
    }
    const envelope: AgentEnvelope = { id: newId("msg"), from: caller.role, to, type, content, artifacts: [], ...extra };
    deps.bus.publish({ type: "message", runId: caller.runId, envelope });
    return { messageId: envelope.id, status: "queued" as const };
  };

  const contextOf = (role: string) => {
    const u = deps.usage?.(role);
    const size = !u ? "unknown" : u.window ? `${u.tokens} tokens (${Math.round((u.tokens / u.window) * 100)}% of ${u.window})` : `${u.tokens} tokens`;
    const note = deps.contextNote?.(role);
    return note ? `${size} · ${note}` : size;
  };

  /** A receipt the lead signed never counts towards clean. */
  const leadOpts = deps.leadRole === undefined ? {} : { leadRole: deps.leadRole };

  const requireLead = (): void => {
    if (!deps.leadRole) throw new ToolError("no lead role is configured in this harness");
    if (caller.role !== deps.leadRole) throw new ToolError(`only the lead role (${deps.leadRole}) may do this`);
  };

  return {
    list_agents(_: Inputs["list_agents"]) {
      return {
        you: { role: caller.role, agentId: caller.agentId },
        yourContext: contextOf(caller.role),
        peers: deps.sessions
          .list()
          .filter((s) => s.status !== "exited" && s.id !== caller.sessionId)
          .map((s) => ({ role: s.role, agentId: s.agentId, kind: s.kind, status: s.status, context: contextOf(s.role) })),
      };
    },

    send_message(input: Inputs["send_message"]) {
      return route(input.to, input.type, input.content, { artifacts: input.artifacts, ...(input.replyTo ? { replyTo: input.replyTo } : {}) });
    },

    submit_review(input: Inputs["submit_review"]) {
      return route(input.to, "review_result", input.notes, { verdict: input.verdict, ...(input.replyTo ? { replyTo: input.replyTo } : {}) });
    },

    report_artifact(input: Inputs["report_artifact"]) {
      if (isAbsolute(input.path)) throw new ToolError("path must be relative to your working directory");
      const abs = resolve(caller.cwd, input.path);
      if (!existsSync(abs)) throw new ToolError(`file not found: ${input.path}`);
      // Resolve symlinks before the containment check so a link can't escape the working directory.
      const rel = relative(realpathSync(caller.cwd), realpathSync(abs));
      if (rel.startsWith("..") || isAbsolute(rel)) throw new ToolError("path escapes your working directory");
      const verdict = deps.policy.check(rel);
      if (!verdict.allowed) throw new ToolError(`denied by policy (${verdict.rule})`);

      const ref = writeArtifact(deps.agentDir, caller.runId, caller.sessionId, caller.role, input.kind, readFileSync(abs, "utf8"), {
        source: rel,
        summary: input.summary,
      });
      deps.bus.publish({ type: "artifact.created", runId: caller.runId, artifact: ref });
      return { artifactId: ref.id };
    },

    async ask_user(input: Inputs["ask_user"]) {
      if (!input.options) return route(USER, "question", input.question);
      if (!input.base) throw new ToolError("options need a base: the git ref they are measured from");
      const parsed = Proposal.safeParse({ item: input.item, base: input.base, path: input.path, options: input.options, changes: input.changes });
      if (!parsed.success) throw new ToolError(parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; "));
      let proposal = parsed.data;
      if (deps.resolveCommit) {
        const refs = [...new Set([proposal.base, ...proposal.options.map((o) => o.commit)])];
        const shas = await mapLimit(refs, RESOLVE_CONCURRENCY, deps.resolveCommit);
        const resolved = new Map(refs.map((ref, i) => [ref, shas[i]]));
        const sha = (ref: string) => {
          const full = resolved.get(ref);
          if (!full) throw new ToolError(`"${ref}" is not a commit in this repository`);
          return full;
        };
        const base = sha(proposal.base);
        const options = proposal.options.map((o) => ({ ...o, commit: sha(o.commit) }));
        proposal = { ...proposal, base, options };
      }
      const changed = deps.changedFiles;
      if (changed) {
        const files = await mapLimit(proposal.options, RESOLVE_CONCURRENCY, (o) => changed(proposal.base, o.commit));
        proposal = { ...proposal, options: proposal.options.map((o, i) => ({ ...o, files: files[i]!.slice(0, 20) })) };
      }
      return route(USER, "question", input.question, { proposal });
    },

    async compact(input: Inputs["compact"]) {
      if (!deps.compact) throw new ToolError("compaction is not available in this harness");
      const target = input.target ?? caller.role;
      await deps.compact(caller.role, target, input.focus);
      return { target, status: "queued", note: "runs when the target's current turn ends" };
    },

    async update_board(input: Inputs["update_board"]) {
      if (!deps.boards) throw new ToolError("boards are not available in this harness");
      if (input.name === "proposals") throw new ToolError(`board "proposals" is reserved`);
      if (input.name === TEAM_BOARD) {
        throw new ToolError(`board "${TEAM_BOARD}" is generated by the harness from sessions and messages — pick another name, e.g. "plan" or "status"`);
      }
      // updatedBy comes from the session token, updatedAt from the harness clock — never from arguments.
      let content = input.board;
      if (deps.resolveCommit) {
        // Each distinct ref once (one card's "after" is often the next card's "before"), 8 git calls at a time.
        const refs = new Set<string>();
        for (const col of content.columns) {
          for (const card of col.cards) for (const ref of [card.preview?.before, card.preview?.after]) if (ref !== undefined) refs.add(ref);
        }
        const shas = await mapLimit([...refs], RESOLVE_CONCURRENCY, deps.resolveCommit);
        const resolved = new Map([...refs].map((ref, i) => [ref, shas[i]]));
        content = { ...content, columns: content.columns.map((col) => ({
          ...col,
          cards: col.cards.map((card) => {
            if (!card.preview) return card;
            const preview = { ...card.preview };
            for (const side of ["before", "after"] as const) {
              const ref = preview[side];
              if (ref === undefined) continue;
              const sha = resolved.get(ref);
              if (!sha) throw new ToolError(`card "${card.id}": "${ref}" is not a commit in this repository`);
              preview[side] = sha;
            }
            return { ...card, preview };
          }),
        })) };
      }
      const layout = content.layout ?? (CHECKLIST_BOARDS.includes(input.name) ? "checklist" : undefined);
      const board: Board = { ...content, ...(layout ? { layout } : {}), name: input.name, updatedAt: (deps.now ?? Date.now)(), updatedBy: caller.role };
      deps.boards.put(board);
      deps.bus.publish({ type: "board.updated", runId: caller.runId, name: input.name, by: caller.role });
      const note = `the human opens it with Ctrl-b B or \`crewmux-leap board ${input.name}\``;
      return {
        name: input.name, status: "saved", path: `/board/${input.name}`,
        note: input.name === PLAN_BOARD
          ? `${note}. This authored "plan" now wins over the board generated from plan.md; delete .agents/state/boards/plan.json to go back to it`
          : note,
      };
    },

    read_messages(input: Inputs["read_messages"]) {
      if (!deps.messages) throw new ToolError("read_messages is not available in this harness");
      if (!deps.messages.canRead(caller.role)) throw new ToolError("read_messages is only for roles with watch in roles.yaml");
      return deps.messages.read(caller.role, input.limit);
    },

    guide(input: Inputs["guide"]) {
      const sections = loadSections();
      if (!input.topic.trim()) {
        return { topics: sections.map((s) => `[${s.doc}] ${s.title}`), hint: "call guide again with a topic to get the full steps" };
      }
      const hits = findSections(sections, input.topic);
      if (!hits.length) return { found: 0, topics: sections.map((s) => `[${s.doc}] ${s.title}`) };
      return { found: hits.length, sections: hits.map((s) => ({ doc: s.doc, title: s.title, text: s.body })) };
    },

    spec_status(input: Inputs["spec_status"]) {
      return specGuard(() => specStatus(deps.agentDir, input.feature, leadOpts));
    },

    spec_waive(input: Inputs["spec_waive"]) {
      requireLead();
      return specGuard(() => {
        const status = specStatus(deps.agentDir, input.feature, leadOpts);
        const finding = status.findings.find((f) => f.code === input.code && f.path === input.path);
        if (!finding) throw new ToolError(`no finding ${input.code} at ${input.path} in ${input.feature} (see spec_status)`);
        if (finding.waived) throw new ToolError(`${input.code} at ${input.path} is already waived`);
        if (finding.code === "SPEC_PARSE_ERROR") throw new ToolError(`${finding.code} cannot be waived — the gate cannot check what it cannot parse; fix ${finding.path} instead`);
        // Hashes come from this fresh run, never from the caller: the waiver binds to the files as they are now.
        if (status.flowSha256 === undefined || status.dbSha256 === undefined) throw new ToolError("flow.md or db-relationship.md is missing — nothing to waive");
        return addWaiver(deps.agentDir, input.feature, {
          code: finding.code, path: finding.path, flowSha256: status.flowSha256, dbSha256: status.dbSha256, reason: input.reason, answerQuote: input.answerQuote,
        }, deps.now);
      });
    },

    plan_add(input: Inputs["plan_add"]) {
      requireLead();
      return specGuard(() => {
        assertFeature(input.feature);
        const status = specStatus(deps.agentDir, input.feature, leadOpts);
        const { taskflow, database } = status.receipts;
        if (!status.clean || !taskflow || !database) throw new ToolError(`spec not signed: ${status.reasons.join("; ")}`);
        const waived = status.findings.filter((f) => f.waived);
        const header = formatPlanHeader({ feature: input.feature, flow: status.flowSha256!, db: status.dbSha256!, taskflow: taskflow.id, database: database.id, waivers: waived.length });
        const lines = [header, `# ${input.title}`];
        if (waived.length) lines.push(`> Active waivers: ${waived.map((f) => `${f.code} ${f.path}`).join(" · ")}`);
        lines.push(...input.items.map((item) => `- [ ] ${item}`));
        const rel = `.agents/plans/${input.feature}/PLAN.md`;
        const file = join(deps.agentDir, "plans", input.feature, "PLAN.md");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${lines.join("\n")}\n`);
        const pointer = join(deps.agentDir, CURRENT_PLAN_FILE);
        mkdirSync(dirname(pointer), { recursive: true });
        writeFileSync(pointer, `${rel}\n`);
        return { path: rel, receipts: { taskflow: taskflow.id, database: database.id }, waivers: waived.length };
      });
    },
  };
}
