import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The crewmux-leap manuals, served to agents through the `guide` MCP tool so they can walk the
 * user through setup instead of the user reading docs. Read from the installed repo (one source).
 */
export const GUIDE_FILES = {
  agent: fileURLToPath(new URL("../../docs/agent-guide.md", import.meta.url)), // English, for AI
  user: fileURLToPath(new URL("../../docs/usage.md", import.meta.url)), // Thai, the human manual
  spec: fileURLToPath(new URL("../../docs/spec-format.md", import.meta.url)), // English, the spec block grammar and finding codes
} as const;

/** Topics that return a whole document, every section in order, ahead of the search hits: guide("spec") is the full grammar. */
const WHOLE_DOC_TOPICS: Readonly<Record<string, keyof typeof GUIDE_FILES>> = { spec: "spec" };

export interface Section {
  doc: keyof typeof GUIDE_FILES;
  title: string;
  body: string; // heading line included
}

/** Split markdown into sections at ## / ### headings (fenced code blocks are not headings). Pure. */
export function parseSections(doc: Section["doc"], markdown: string): Section[] {
  const out: Section[] = [];
  let current: Section | undefined;
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) inFence = !inFence;
    const h = !inFence && /^(#{2,3})\s+(.*)$/.exec(line);
    if (h) {
      if (current) out.push(current);
      current = { doc, title: h[2]!.trim(), body: line };
    } else if (current) {
      current.body += `\n${line}`;
    }
  }
  if (current) out.push(current);
  return out.map((s) => ({ ...s, body: s.body.trimEnd() }));
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).filter((w) => w.length > 1);

/** Best sections for a free-text topic: title hits weigh more than body hits. Pure. */
export function searchSections(sections: Section[], topic: string, limit = 3): Section[] {
  const terms = words(topic);
  if (!terms.length) return [];
  return sections
    .map((s) => {
      const title = s.title.toLowerCase();
      const body = s.body.toLowerCase();
      const score = terms.reduce((n, t) => n + (title.includes(t) ? 5 : 0) + Math.min(body.split(t).length - 1, 5), 0);
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.s);
}

/** Sections for a guide topic: the whole document for a WHOLE_DOC_TOPICS key, then the search hits. Pure. */
export function findSections(sections: Section[], topic: string): Section[] {
  const hits = searchSections(sections, topic);
  const doc = Object.hasOwn(WHOLE_DOC_TOPICS, topic.trim().toLowerCase()) ? WHOLE_DOC_TOPICS[topic.trim().toLowerCase()] : undefined;
  if (!doc) return hits;
  const whole = sections.filter((s) => s.doc === doc);
  return [...whole, ...hits.filter((h) => !whole.includes(h))];
}

export function loadSections(): Section[] {
  return (Object.keys(GUIDE_FILES) as Section["doc"][]).flatMap((doc) =>
    existsSync(GUIDE_FILES[doc]) ? parseSections(doc, readFileSync(GUIDE_FILES[doc], "utf8")) : [],
  );
}
