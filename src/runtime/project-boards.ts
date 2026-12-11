import { existsSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { BoardStore } from "../persistence/boards.js";
import { PLAN_BOARD, TEAM_BOARD, type Board, type BoardSummary } from "../protocol/index.js";
import { headerMatches, parsePlanHeader, type PlanHeader, specStatus } from "../spec/status.js";
import { FEATURE_RE } from "../spec/store.js";
import { planBoard, planNotice } from "./plan-board.js";

/**
 * Every board of one project, resolved the same way for the web server and `crewmux-leap board export`:
 *
 *   team → generated from the run (needs a running harness: `team` option)
 *   plan → the plan_add plan (.agents/state/current-plan) if it exists; else the authored board if an agent wrote one; else generated from the plan markdown file
 *   else → authored (.agents/state/boards/<name>.json)
 *
 * This is the IO edge for the plan file: it is re-parsed only when its mtime/size change.
 */
export interface ProjectBoardsOptions {
  root: string; // project root (parent of .agents)
  agentDir: string;
  planPath?: string; // config.yaml → boards.plan (already checked to be relative, no "..")
  leadRole?: string; // config.yaml → spec.leadRole: a receipt this role signed does not count
  team?: () => Board; // absent = no running harness (offline export)
  now?: () => number;
  warn?: (what: string, err: unknown) => void;
}

/** Tried in order when config.yaml does not name the plan file. */
export const DEFAULT_PLAN_FILES = (agentDirName: string) => ["plan.md", "PLAN.md", `${agentDirName}/plan.md`];

/** Plans bigger than this are not parsed (the board would be cut to its limits anyway). */
const MAX_PLAN_BYTES = 512 * 1024;

/** The plans plan_add writes: .agents/plans/<feature>/PLAN.md. */
const PLAN_OF_FEATURE = /^\.agents\/plans\/([^/]+)\/PLAN\.md$/;

export class ProjectBoards {
  readonly store: BoardStore;
  private cache?: { key: string; board: Board; header?: PlanHeader };

  constructor(private readonly opts: ProjectBoardsOptions) {
    this.store = new BoardStore(join(opts.agentDir, "state", "boards"));
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get(name: string): Board | undefined {
    if (name === TEAM_BOARD) return this.opts.team?.();
    if (name === PLAN_BOARD && this.pointedPlan()) return this.planFromFile();
    const authored = this.store.get(name);
    if (authored || name !== PLAN_BOARD) return authored;
    return this.planFromFile();
  }

  put(board: Board): void {
    this.store.put(board);
  }

  list(): BoardSummary[] {
    const rows: BoardSummary[] = [];
    if (this.opts.team) rows.push({ name: TEAM_BOARD, title: "Team (generated)", source: "generated", updatedAt: this.now(), updatedBy: "harness" });
    const pointed = this.pointedPlan();
    const names = this.store.names().filter((n) => !(pointed && n === PLAN_BOARD)); // plan_add's plan wins over an authored one
    for (const name of names) {
      try {
        const b = this.store.get(name);
        if (b) rows.push(summary(b, "agent"));
      } catch (err) {
        this.opts.warn?.(`board ${name}`, err); // one broken file must not hide the other boards
      }
    }
    if (!names.includes(PLAN_BOARD)) {
      const plan = this.planFromFile();
      if (plan) rows.splice(this.opts.team ? 1 : 0, 0, summary(plan, "file"));
    }
    return rows;
  }

  /**
   * The plan file's path relative to the project root, as read_messages reports it; undefined when
   * there is none, or when it resolves outside the project (the plan board then shows a notice).
   */
  planFile(): string | undefined {
    const found = this.locatePlan();
    return found && !found.outside ? found.rel : undefined;
  }

  /** The plan plan_add last wrote (.agents/state/current-plan), when that file exists; locatePlan checks it stays inside the project. */
  private currentPlan(): string[] {
    try {
      const rel = readFileSync(join(this.opts.agentDir, "state", "current-plan"), "utf8").trim();
      const inside = relative(this.opts.root, resolve(this.opts.root, rel));
      return rel && !inside.startsWith("..") && !isAbsolute(inside) ? [rel] : [];
    } catch {
      return [];
    }
  }

  /** True when current-plan names a plan file that exists inside the project. */
  private pointedPlan(): boolean {
    const [pointer] = this.currentPlan();
    const found = pointer ? this.locatePlan() : undefined;
    return found !== undefined && !found.outside && found.rel === pointer;
  }

  private planCandidates(): string[] {
    const configured = this.opts.planPath ? [this.opts.planPath] : DEFAULT_PLAN_FILES(relative(this.opts.root, this.opts.agentDir));
    return [...this.currentPlan(), ...configured];
  }

  /**
   * The first plan candidate that exists and is a file. Symlinks are resolved before the containment
   * check, so a link can't make the harness show a file outside the project: a candidate that resolves
   * outside stops the search with `outside: true`.
   */
  private locatePlan(): { rel: string; outside: true } | { rel: string; outside: false; real: string; st: Stats } | undefined {
    for (const rel of this.planCandidates()) {
      const abs = resolve(this.opts.root, rel);
      if (!existsSync(abs)) continue;
      const real = realpathSync(abs);
      const inside = relative(realpathSync(this.opts.root), real);
      if (inside.startsWith("..") || isAbsolute(inside)) return { rel, outside: true };
      const st = statSync(real);
      if (!st.isFile()) continue;
      return { rel, outside: false, real, st };
    }
    return undefined;
  }

  /** The plan file as a board; undefined when no plan file exists. */
  private planFromFile(): Board | undefined {
    const found = this.locatePlan();
    if (!found) return undefined;
    const { rel } = found;
    if (found.outside) return planNotice(rel, `${rel} resolves outside the project — not shown`, this.now());
    const { real, st } = found;
    if (st.size > MAX_PLAN_BYTES) return planNotice(rel, `${rel} is larger than ${MAX_PLAN_BYTES / 1024} KB — split it into smaller plans`, this.now());
    const key = `${real}\0${st.mtimeMs}\0${st.size}`;
    if (this.cache?.key !== key) {
      const markdown = readFileSync(real, "utf8");
      const header = parsePlanHeader(markdown);
      this.cache = { key, board: planBoard({ markdown, source: rel, mtime: Math.round(st.mtimeMs) }), ...(header ? { header } : {}) };
    }
    return this.withSpecBanner(rel, this.cache.board, this.cache.header);
  }

  /**
   * A plan under .agents/plans/<feature>/ keeps its cards but is flagged while that feature's spec is not signed, or
   * while its spec-gate header (written by plan_add) does not name the spec and receipts that are signed now.
   * Not cached: the spec changes without the plan.
   */
  private withSpecBanner(rel: string, board: Board, header: PlanHeader | undefined): Board {
    const feature = PLAN_OF_FEATURE.exec(rel)?.[1];
    if (!feature) return board;
    if (!FEATURE_RE.test(feature)) return { ...board, banner: { text: "spec not signed: invalid feature name", status: "blocked" } };
    const status = specStatus(this.opts.agentDir, feature, this.opts.leadRole === undefined ? {} : { leadRole: this.opts.leadRole });
    if (!status.clean) return { ...board, banner: { text: `spec not signed: ${status.reasons.join("; ")}`.slice(0, 500), status: "blocked" } };
    if (!header) return { ...board, banner: { text: "spec not signed: PLAN.md has no spec-gate header", status: "blocked" } };
    if (!headerMatches(header, status)) return { ...board, banner: { text: "spec not signed: PLAN.md was written for a different spec version", status: "blocked" } };
    return board;
  }
}

const summary = (b: Board, source: BoardSummary["source"]): BoardSummary => ({
  name: b.name, title: b.title, source, updatedAt: b.updatedAt,
  ...(b.kind ? { kind: b.kind } : {}),
  ...(b.updatedBy ? { updatedBy: b.updatedBy } : {}),
});
