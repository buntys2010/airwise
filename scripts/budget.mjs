/**
 * Bundle budget. Fails if any page's first-load JS is over budget.
 * Next 16 no longer prints a size table, so the sizes are measured from the build output: the gzipped
 * chunks a page loads (the shared runtime, the root layout and the page itself).
 * Usage: node scripts/budget.mjs .next      (after `npm run build`)
 *        node scripts/budget.mjs build.log  (older Next versions that print the table)
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

// Re-baselined for Next 16 (Turbopack), in gzipped kB: home was 180 and shared 156 when measured.
export const PAGE_BUDGET_KB = 190;
export const SHARED_BUDGET_KB = 165;

const toKb = (n, unit) => (unit === "B" ? Number(n) / 1000 : Number(n));

/** Parses the route table from `next build` output. API routes are left out: they ship no page JS. */
export function parseBuildLog(log) {
  const pages = {};
  let shared = null;
  for (const line of String(log).split(/\r?\n/)) {
    const row = /^\W*[○ƒ●λ]\s+(\/\S*)\s+([\d.]+)\s*(kB|B)\s+([\d.]+)\s*(kB|B)\s*$/u.exec(line);
    if (row && !row[1].startsWith("/api/") && row[1] !== "/_not-found")
      pages[row[1]] = toKb(row[4], row[5]);
    const sh = /First Load JS shared by all\s+([\d.]+)\s*(kB|B)/.exec(line);
    if (sh) shared = toKb(sh[1], sh[2]);
  }
  return { pages, shared };
}

/** Reads a page's client-reference manifest: a script that assigns one JSON object (parsed, never run). */
function readClientManifest(file) {
  const source = readFileSync(file, "utf8");
  const start = source.indexOf("= {");
  const end = source.lastIndexOf("}");
  return start === -1 || end < start ? undefined : JSON.parse(source.slice(start + 2, end + 1));
}

function* manifestFiles(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) yield* manifestFiles(full);
    else if (name === "page_client-reference-manifest.js") yield full;
  }
}

/** Measures first-load JS per page from a finished `next build` (the `.next` directory). */
export function measureBuild(nextDir) {
  const gzipKb = (file) => gzipSync(readFileSync(path.join(nextDir, file))).length / 1000;
  const build = JSON.parse(readFileSync(path.join(nextDir, "build-manifest.json"), "utf8"));
  // Polyfills load only on legacy browsers (nomodule), so they are not first-load JS.
  const runtime = build.rootMainFiles;
  const sizeOf = (files) =>
    Math.round([...new Set(files)].reduce((sum, f) => sum + gzipKb(f), 0) * 10) / 10;
  const appDir = path.join(nextDir, "server", "app");
  const pages = {};
  let shared = null;
  for (const file of manifestFiles(appDir)) {
    const rel = path.relative(appDir, path.dirname(file)).split(path.sep).join("/");
    const route = rel === "" ? "/" : `/${rel}`;
    if (route.startsWith("/api/") || route === "/_not-found" || route === "/_global-error")
      continue;
    const entries = readClientManifest(file)?.entryJSFiles ?? {};
    const layout = entries["[project]/app/layout"] ?? [];
    const page = entries[`[project]/app${rel === "" ? "" : `/${rel}`}/page`] ?? [];
    pages[route] = sizeOf([...runtime, ...layout, ...page]);
    shared = sizeOf([...runtime, ...layout]);
  }
  return { pages, shared };
}

export function checkBudget(parsed, { pageKb = PAGE_BUDGET_KB, sharedKb = SHARED_BUDGET_KB } = {}) {
  const violations = [];
  const entries = Object.entries(parsed.pages);
  if (entries.length === 0) violations.push("no pages found in the build output");
  for (const [route, kb] of entries)
    if (kb > pageKb) violations.push(`${route} is ${kb} kB, over the ${pageKb} kB page budget`);
  if (parsed.shared === null) violations.push("shared JS size not found in the build output");
  else if (parsed.shared > sharedKb)
    violations.push(`shared JS is ${parsed.shared} kB, over the ${sharedKb} kB budget`);
  const worst = entries.sort((a, b) => b[1] - a[1])[0] ?? null;
  return {
    ok: violations.length === 0,
    violations,
    worst: worst ? { route: worst[0], kb: worst[1] } : null,
    home: parsed.pages["/"] ?? null,
    shared: parsed.shared,
  };
}

/**
 * Command-line entry: reads a `next build` log, prints the figures, and sets the exit code (0 ok, 1
 * over budget, 2 bad usage).
 */
function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/budget.mjs .next");
    process.exitCode = 2;
    return;
  }
  const isDir = existsSync(file) && statSync(file).isDirectory();
  const result = checkBudget(
    isDir ? measureBuild(file) : parseBuildLog(readFileSync(file, "utf8")),
  );
  console.log(
    `First-load JS: home ${result.home} kB, largest ${result.worst?.route} ${result.worst?.kb} kB, shared ${result.shared} kB (budget ${PAGE_BUDGET_KB} kB per page, ${SHARED_BUDGET_KB} kB shared)`,
  );
  for (const v of result.violations) console.error(`FAIL ${v}`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("budget.mjs")) main();
