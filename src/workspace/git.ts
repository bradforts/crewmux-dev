import { execa } from "execa";

export const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await execa("git", args, { cwd })).stdout.trim();

export const currentBranch = (cwd: string) => git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
export const isClean = async (cwd: string) => (await git(cwd, "status", "--porcelain")) === "";

/**
 * A git ref of the repository at `root` → its full commit sha; undefined when it names no commit
 * (unknown ref, a tree or blob, not a repository). What update_board stores for a card's preview.
 */
export async function resolveCommit(root: string, ref: string): Promise<string | undefined> {
  if (ref.startsWith("-")) return undefined; // never an option to git
  try {
    return (await git(root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)) || undefined;
  } catch {
    return undefined; // non-zero exit: not a commit (or not a repository)
  }
}

/** Files a commit changes relative to `base` (at most 20); empty when git cannot say. */
export async function changedFiles(root: string, base: string, commit: string): Promise<string[]> {
  if (base.startsWith("-") || commit.startsWith("-")) return [];
  try {
    const out = await git(root, "diff", "--name-only", base, commit);
    return out.split("\n").filter(Boolean).slice(0, 20);
  } catch {
    return [];
  }
}
