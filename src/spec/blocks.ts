export interface Block {
  lang: "api" | "step" | "collection";
  text: string;
  line: number;
}

/** A fence the parser cannot use: it must block, never be read as prose. Lines are 1-based. */
export interface FenceError {
  message: string;
  lines: number[];
}

const OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const LANGS: readonly string[] = ["api", "step", "collection"];

const fenceLabel = (fence: string, lang: string): string => `${fence[0]!.repeat(3)}${lang}`;

/** Markdown lines outside fenced code, with 1-based line numbers; fenced blocks are reported separately. */
export function scanMarkdown(markdown: string): {
  prose: { text: string; line: number }[];
  blocks: Block[];
  fenceErrors: FenceError[];
} {
  const lines = markdown.split(/\r?\n/);
  const prose: { text: string; line: number }[] = [];
  const blocks: Block[] = [];
  const fenceErrors: FenceError[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]!);
    if (!open) {
      prose.push({ text: lines[i]!, line: i + 1 });
      continue;
    }
    const fence = open[1]!;
    const lang = open[2]!;
    const close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`);
    const body: string[] = [];
    let j = i + 1;
    // A spec-block opener this fence could have closed means the fence was left open and swallowed that block.
    let swallowed: { lang: string; line: number } | undefined;
    for (; j < lines.length && !close.test(lines[j]!); j++) {
      const inner = OPEN.exec(lines[j]!);
      if (!swallowed && inner && inner[1]![0] === fence[0] && inner[1]!.length >= fence.length && LANGS.includes(inner[2]!.toLowerCase())) {
        swallowed = { lang: inner[2]!, line: j + 1 };
      }
      body.push(lines[j]!);
    }
    const label = fenceLabel(fence, lang);
    if (j >= lines.length) {
      fenceErrors.push({ message: `unterminated ${label} block (close it with ${fence})`, lines: [i + 1] });
    } else if (swallowed) {
      fenceErrors.push({
        message: `the ${label} fence at line ${i + 1} is not closed before the ${fenceLabel(fence, swallowed.lang)} block at line ${swallowed.line}, so that block is read as part of it — close the ${label} fence first`,
        lines: [i + 1, swallowed.line],
      });
    } else if (LANGS.includes(lang)) {
      blocks.push({ lang: lang as Block["lang"], text: body.join("\n"), line: i + 1 });
    } else if (LANGS.includes(lang.toLowerCase())) {
      fenceErrors.push({ message: `${label} is not a spec block: use ${fenceLabel(fence, lang.toLowerCase())} (lowercase)`, lines: [i + 1] });
    }
    i = j;
  }
  return { prose, blocks, fenceErrors };
}

export const extractBlocks = (markdown: string): Block[] => scanMarkdown(markdown).blocks;
