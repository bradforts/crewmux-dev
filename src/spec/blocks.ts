export interface Block {
  lang: "api" | "step" | "collection";
  text: string;
  line: number;
}

const OPEN = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const LANGS: readonly string[] = ["api", "step", "collection"];

/** Markdown lines outside fenced code, with 1-based line numbers; fenced blocks are reported separately. */
export function scanMarkdown(markdown: string): {
  prose: { text: string; line: number }[];
  blocks: Block[];
  unterminated: { lang: string; line: number }[];
} {
  const lines = markdown.split(/\r?\n/);
  const prose: { text: string; line: number }[] = [];
  const blocks: Block[] = [];
  const unterminated: { lang: string; line: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]!);
    if (!open) {
      prose.push({ text: lines[i]!, line: i + 1 });
      continue;
    }
    const fence = open[1]!;
    const close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`);
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j]!)) body.push(lines[j++]!);
    if (LANGS.includes(open[2]!)) {
      if (j >= lines.length) unterminated.push({ lang: open[2]!, line: i + 1 });
      else blocks.push({ lang: open[2] as Block["lang"], text: body.join("\n"), line: i + 1 });
    }
    i = j;
  }
  return { prose, blocks, unterminated };
}

export const extractBlocks = (markdown: string): Block[] => scanMarkdown(markdown).blocks;
