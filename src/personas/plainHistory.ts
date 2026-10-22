import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeOrigin } from "./manifest.js";

/**
 * Reading a plain sign-in window from the outside.
 *
 * Nothing is attached to that window — that is the point of it — so where the person is
 * can only be learned from what Chrome writes to the profile. The History database has it:
 * every visit, redirects included, committed about every ten seconds. Chrome holds the
 * file open, so it is copied and the copy is read.
 */

type Sqlite = typeof import("node:sqlite");
let sqlite: Sqlite | null = null;

// Loaded with require rather than import: bundlers and test runners that predate it do not
// know node:sqlite is built in, and fail to resolve it.
const require = createRequire(import.meta.url);

async function loadSqlite(): Promise<Sqlite> {
  if (sqlite) return sqlite;
  // Node 22's SQLite is stable in use but still flagged experimental, and says so on
  // stderr once. That line lands in the daemon's terminal looking like a fault; drop it.
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning instanceof Error ? warning.message : warning).includes("SQLite")) return;
    (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    sqlite = require("node:sqlite") as Sqlite;
  } finally {
    process.emitWarning = emit;
  }
  return sqlite;
}

/** Recent visits in the profile, newest first. Null when there is nothing readable yet. */
export async function recentVisits(profileDir: string, limit = 50): Promise<string[] | null> {
  const source = join(profileDir, "Default", "History");
  if (!existsSync(source)) return null;
  const dir = mkdtempSync(join(tmpdir(), "bp-history-"));
  try {
    const copy = join(dir, "History");
    copyFileSync(source, copy);
    for (const ext of ["-journal", "-wal"]) {
      if (existsSync(source + ext)) copyFileSync(source + ext, copy + ext);
    }
    const { DatabaseSync } = await loadSqlite();
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT u.url AS url FROM visits v JOIN urls u ON u.id = v.url ORDER BY v.visit_time DESC LIMIT ?")
        .all(limit) as { url: string }[];
      return rows.map((r) => r.url);
    } finally {
      db.close();
    }
  } catch {
    // Copied mid-write; the next read gets a whole one.
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SIGN_IN_PATH = /\/(log-?in|sign-?in|auth|oauth|sso|callback)\b/i;

/**
 * Where the person has landed, if that looks like a finished sign-in; null otherwise.
 *
 * Judged on the newest visit only, which is the page they are on: a redirect away from a
 * signed-in page (to /login, say) is a newer visit and so counts against it.
 *
 * - With a probe, the newest visit must be the probe's page on the app's origin. A probe
 *   is a page that only a signed-in user stays on, so arriving there is the app's answer.
 * - Without one, it must be a non-sign-in page on the app's origin, reached after a visit
 *   somewhere else: the trip out to the identity provider and back.
 */
export function plainLanding(visits: string[], appUrl: string, probe?: string): string | null {
  const newest = visits[0];
  if (!newest) return null;
  const app = normalizeOrigin(appUrl);
  let url: URL;
  try {
    url = new URL(newest);
  } catch {
    return null;
  }
  if (normalizeOrigin(newest) !== app) return null;
  if (probe) {
    let path = probe;
    try {
      path = new URL(probe, appUrl).pathname;
    } catch {
      /* a bare path */
    }
    const base = path.replace(/\/+$/, "") || "/";
    return url.pathname === base || url.pathname.startsWith(`${base}/`) ? newest : null;
  }
  if (SIGN_IN_PATH.test(url.pathname)) return null;
  const leftAndCameBack = visits.slice(1).some((v) => {
    try {
      return /^https?:/.test(v) && normalizeOrigin(v) !== app;
    } catch {
      return false;
    }
  });
  return leftAndCameBack ? newest : null;
}
