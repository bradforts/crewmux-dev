import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProjectSignals {
  deps: ReadonlySet<string>;
  scripts: Readonly<Record<string, string>>;
  files: ReadonlySet<string>;
}

export interface DetectedPreview {
  label: string;
  yaml: string;
  extraFiles?: Record<string, string>;
}

const PREVIEW_MONGO_SCRIPT = [
  "// Throwaway in-memory MongoDB for crewmux live previews (config.yaml → preview.service).",
  'import { MongoMemoryServer } from "mongodb-memory-server";',
  'await MongoMemoryServer.create({ instance: { port: Number(process.argv[2]), ip: "127.0.0.1" } });',
  "",
].join("\n");

const EXTERNAL_DB_DEPS = ["mongodb", "mongoose", "pg", "mysql", "mysql2", "prisma", "@prisma/client", "typeorm"];

const PROBE_FILES = ["server/index.ts", "server/index.js"] as const;

const singleCommandPreview = (label: string, command: string): DetectedPreview => ({
  label,
  yaml: [
    "preview:                   # auto-detected by `crewmux-dev init` (docs/usage.md)",
    `  command: ${JSON.stringify(command)}`,
  ].join("\n"),
});

/** Pure detection from parsed package.json signals + known entry files. */
export function detectPreview(signals: ProjectSignals): DetectedPreview | undefined {
  const { deps, scripts, files } = signals;
  const usesTsx = deps.has("tsx") || /\btsx\b/.test(`${scripts.dev ?? ""} ${scripts.start ?? ""}`);

  if (files.has("server/index.ts") && usesTsx) {
    if (deps.has("mongodb-memory-server")) {
      return {
        label: "tsx server/index.ts + mongodb-memory-server",
        yaml: [
          "preview:                   # auto-detected by `crewmux-dev init` (docs/usage.md)",
          '  command: "node_modules/.bin/tsx server/index.ts"',
          "  env:",
          '    MONGODB_URI: "mongodb://127.0.0.1:{servicePort}"',
          '    MONGODB_DB: "preview_{sha}"',
          "  service:",
          '    command: "node .crewmux/preview-mongo.mjs {servicePort}"',
        ].join("\n"),
        extraFiles: { "preview-mongo.mjs": PREVIEW_MONGO_SCRIPT },
      };
    }
    if (!EXTERNAL_DB_DEPS.some((d) => deps.has(d))) {
      return singleCommandPreview("tsx server/index.ts", "node_modules/.bin/tsx server/index.ts");
    }
    return undefined;
  }

  if (deps.has("next")) {
    return singleCommandPreview("next dev", "node_modules/.bin/next dev -p {port} -H 127.0.0.1");
  }
  if (deps.has("nuxt")) {
    return singleCommandPreview("nuxt dev", "node_modules/.bin/nuxt dev --port {port} --host 127.0.0.1");
  }
  if (deps.has("astro")) {
    return singleCommandPreview("astro dev", "node_modules/.bin/astro dev --port {port} --host 127.0.0.1");
  }
  if (deps.has("vite")) {
    return singleCommandPreview("vite", "node_modules/.bin/vite --port {port} --strictPort --host 127.0.0.1");
  }
  return undefined;
}

/** Inspect `root` (package.json + entry files) and return a ready-to-use preview block if recognized. */
export function detectProjectPreview(root: string): DetectedPreview | undefined {
  const pkgFile = join(root, "package.json");
  if (!existsSync(pkgFile)) return undefined;
  let pkg: { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>; scripts?: Record<string, unknown> };
  try {
    pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as typeof pkg;
  } catch {
    return undefined;
  }
  const deps = new Set<string>([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries(pkg.scripts ?? {})) {
    if (typeof v === "string") scripts[k] = v;
  }
  const files = new Set<string>(PROBE_FILES.filter((f) => existsSync(join(root, f))));
  return detectPreview({ deps, scripts, files });
}
