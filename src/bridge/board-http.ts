import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { BoardName, ProposalAnswer } from "../protocol/index.js";
import { ProposalError, type BoardAccess, type PreviewAccess, type PreviewStatus } from "./tools.js";

/**
 * Read-only board pages on the harness HTTP server (same 127.0.0.1 port as /mcp):
 *
 *   GET /board              → list page          GET /board.json        → list data
 *   GET /board/<name>       → board page         GET /board/<name>.json → board data
 *
 *   GET|POST|DELETE /board/<name>/preview/<cardId> → live preview status / start / release (see servePreview)
 *
 *   GET /board/proposals.json                          → { proposals: open ones, answered: the last 5 answered }
 *   POST /board/proposals/<id>/answer                  → the human's answer (the only write route; same-origin JSON only)
 *   GET|POST|DELETE /board/proposals/<id>/preview/<optionId> → live preview of base vs option commit
 *
 * Every route needs ?t=<view token>. The page passes its own ?t= on to the JSON fetch.
 * Returns false when the path is not a board route (the caller answers 404 / handles /mcp).
 */
export function handleBoardRequest(req: IncomingMessage, res: ServerResponse, boards: BoardAccess | undefined): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const prop = /^\/board\/proposals(?:\.json|\/([^/]+)\/(answer)|\/([^/]+)\/preview\/([^/]+))$/.exec(url.pathname);
  const pv = /^\/board\/([^/]+)\/preview\/([^/]+)$/.exec(url.pathname);
  const m = pv || prop ? null : /^\/board(?:\/([^/]+?))?(\.json)?$/.exec(url.pathname);
  if (!pv && !m && !prop) return false;

  // The token is in the URL: never let it leak through Referer, caches or a framing page.
  const common = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY" };
  const send = (status: number, type: string, body: string, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...common, "content-type": type, ...extra }).end(req.method === "HEAD" ? undefined : body);
  };
  const error = (status: number, message: string): void => send(status, "application/json", JSON.stringify({ error: message }));
  if (prop) {
    serveProposals(req, res, url, prop, boards, send, error);
    return true;
  }
  if (pv) {
    const method = req.method;
    if (method !== "GET" && method !== "POST" && method !== "DELETE") error(405, "previews: GET (status), POST (start) or DELETE (release) only");
    else servePreview(url, safeDecode(pv[1]!), safeDecode(pv[2]!), method, boards, send, error, () => res.writeHead(204, common).end());
    return true;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    error(405, "boards are read-only: GET only");
    return true;
  }

  const [, name, json] = m!;
  serve(url, name, Boolean(json), boards, send, error);
  return true;
}

function serve(
  url: URL, name: string | undefined, json: boolean, boards: BoardAccess | undefined,
  send: (status: number, type: string, body: string, extra?: Record<string, string>) => void,
  error: (status: number, message: string) => void,
): void {
  if (!boards) return error(404, "boards are not enabled");
  if (!tokenMatches(url.searchParams.get("t"), boards.viewToken)) {
    return error(401, "missing or wrong board token — open the board with `crewmux-leap board` or Ctrl-b B");
  }
  if (name !== undefined && !BoardName.safeParse(name).success) return error(404, "no such board");
  if (!json) {
    return send(200, "text/html; charset=utf-8", boards.page(), {
      // Inline script/style only; data comes from this origin. No external loads at all.
      "content-security-policy": "default-src 'none'; frame-src http://127.0.0.1:* http://localhost:*; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'",
    });
  }
  if (name === undefined) return send(200, "application/json", JSON.stringify({ boards: boards.list() }));
  const board = boards.get(name);
  if (!board) return error(404, `no board named "${name}"`);
  send(200, "application/json", JSON.stringify(board));
}

const MAX_ANSWER_BYTES = 64 * 1024;

/** Routes under /board/proposals. Always returns synchronously; the answer finishes asynchronously and never rejects. */
function serveProposals(
  req: IncomingMessage, res: ServerResponse, url: URL, prop: RegExpExecArray, boards: BoardAccess | undefined,
  send: (status: number, type: string, body: string, extra?: Record<string, string>) => void,
  error: (status: number, message: string) => void,
): void {
  if (!boards) return error(404, "boards are not enabled");
  if (!tokenMatches(url.searchParams.get("t"), boards.viewToken)) {
    return error(401, "missing or wrong board token — open the board with `crewmux-leap board` or Ctrl-b B");
  }
  const proposals = boards.proposals;
  const noContent = (): void => void res.writeHead(204, { "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();

  if (prop[2] === "answer") {
    if (req.method !== "POST") return error(405, "answer: POST only");
    // The only write route: the page must be the board's own origin (a framed preview or another site cannot answer).
    if (!req.headers.host || req.headers.origin !== `http://${req.headers.host}`) return error(403, "answers must come from the board page itself");
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return error(415, "content-type must be application/json");
    if (!proposals) return error(404, "proposals are not enabled");
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_ANSWER_BYTES) {
      req.resume();
      return error(413, "answer too large (64 KiB at most)");
    }
    const id = safeDecode(prop[1]!);
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_ANSWER_BYTES) tooBig = true;
      else chunks.push(c);
    });
    req.on("error", () => {});
    req.on("end", () => {
      try {
        if (tooBig) return error(413, "answer too large (64 KiB at most)");
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return error(400, "body is not valid JSON");
        }
        const parsed = ProposalAnswer.safeParse(json);
        if (!parsed.success) return error(400, parsed.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; "));
        proposals.answer(id, parsed.data);
        noContent();
      } catch (e) {
        if (res.headersSent) return void res.destroy(); // already answered (204 sent): nothing left to report
        if (e instanceof ProposalError) error(e.status, e.message);
        else error(500, "could not record the answer");
      }
    });
    return;
  }

  if (prop[4] !== undefined) {
    const method = req.method;
    if (method !== "GET" && method !== "POST" && method !== "DELETE") return error(405, "previews: GET (status), POST (start) or DELETE (release) only");
    const previews = boards.previews;
    if (!previews) return error(404, "live preview not configured — add a preview block to .agents/config.yaml (docs/usage.md)");
    const wantId = safeDecode(prop[3]!);
    const wantOpt = safeDecode(prop[4]!);
    let proposal: { base: string; path: string } | undefined;
    let option: { commit: string } | undefined;
    const open = proposals?.list().find((p) => p.id === wantId);
    if (open) {
      proposal = open;
      option = open.options.find((o) => o.id === wantOpt);
    } else {
      // an answered proposal: only the chosen version can be looked at again
      const done = proposals?.answered().find((p) => p.id === wantId);
      if (done?.chosen?.id === wantOpt) {
        proposal = done;
        option = done.chosen;
      }
    }
    if (!proposal || !option) return error(404, "no such proposal option");
    if (method === "DELETE") {
      for (const sha of [proposal.base, option.commit]) previews.release(sha);
      return noContent();
    }
    const start = method === "POST";
    return send(200, "application/json", JSON.stringify({
      before: side(previews, proposal.base, "localhost", proposal.path, start),
      after: side(previews, option.commit, "127.0.0.1", proposal.path, start),
    }));
  }

  if (req.method !== "GET" && req.method !== "HEAD") return error(405, "proposals.json: GET only");
  send(200, "application/json", JSON.stringify({ proposals: proposals?.list() ?? [], answered: proposals?.answered() ?? [] }));
}

type SideStatus = { state: "none" | PreviewStatus["state"]; url?: string; log?: string; framable?: boolean };

/**
 * POST starts both commits of the card; GET reports them and marks them as watched. GET never calls
 * start(): that would retry a failed program on every poll. DELETE (the page closed the card)
 * releases both: no longer in use, so they may make room for another card; they keep running.
 * The "before" side is served on localhost and the "after" side on 127.0.0.1 so the two frames are
 * different origins.
 */
function servePreview(
  url: URL, name: string, cardId: string, method: "GET" | "POST" | "DELETE", boards: BoardAccess | undefined,
  send: (status: number, type: string, body: string, extra?: Record<string, string>) => void,
  error: (status: number, message: string) => void,
  noContent: () => void,
): void {
  if (!boards) return error(404, "boards are not enabled");
  if (!tokenMatches(url.searchParams.get("t"), boards.viewToken)) {
    return error(401, "missing or wrong board token — open the board with `crewmux-leap board` or Ctrl-b B");
  }
  const previews = boards.previews;
  if (!previews) return error(404, "live preview not configured — add a preview block to .agents/config.yaml (docs/usage.md)");
  if (!BoardName.safeParse(name).success) return error(404, "no such board");
  const board = boards.get(name);
  if (!board) return error(404, `no board named "${name}"`);
  const preview = board.columns.flatMap((c) => c.cards).find((c) => c.id === cardId)?.preview;
  if (!preview) return error(404, `no card "${cardId}" with a preview on board "${name}"`);
  if (method === "DELETE") {
    for (const sha of [preview.before, preview.after]) if (sha) previews.release(sha);
    return noContent();
  }
  const path = preview.path ?? "/";
  const start = method === "POST";
  const body = {
    before: side(previews, preview.before, "localhost", path, start),
    after: side(previews, preview.after, "127.0.0.1", path, start),
  };
  send(200, "application/json", JSON.stringify(body));
}

function side(previews: PreviewAccess, sha: string | undefined, host: string, path: string, start: boolean): SideStatus {
  if (!sha) return { state: "none" };
  let st: PreviewStatus | undefined;
  if (start) {
    try {
      st = previews.start(sha);
    } catch (e) {
      return { state: "failed", log: e instanceof Error ? e.message : String(e) };
    }
  } else {
    st = previews.status(sha);
    previews.touch(sha);
  }
  if (!st) return { state: "none" };
  const out: SideStatus = { state: st.state };
  if (st.port !== undefined) out.url = `http://${host}:${st.port}${path}`;
  if (st.log !== undefined) out.log = st.log;
  if (st.framable !== undefined) out.framable = st.framable;
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function tokenMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
