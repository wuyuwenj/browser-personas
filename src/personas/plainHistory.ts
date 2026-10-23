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

/**
 * Recent visits in the profile, newest first. Null when there is nothing readable yet.
 *
 * `sinceMs` leaves out what came before the person's window: the profile is filled from
 * the jar first, and the visits that does are not the person's.
 */
export async function recentVisits(profileDir: string, limit = 50, sinceMs = 0): Promise<string[] | null> {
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
        .prepare(
          "SELECT u.url AS url FROM visits v JOIN urls u ON u.id = v.url WHERE v.visit_time >= ? ORDER BY v.visit_time DESC LIMIT ?",
        )
        // Chrome counts microseconds from 1601.
        .all(sinceMs > 0 ? (sinceMs + 11_644_473_600_000) * 1000 : 0, limit) as { url: string }[];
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
 * - With a probe, the newest visit must be the probe's page on the app's origin, reached
 *   after a sign-in step: a sign-in page of the app's own, or a trip somewhere else. The
 *   page alone is not enough, since a probe is chosen to answer a fetch and some apps show
 *   it signed out too — Intuit's developer homepage does, and a window that opened on the
 *   site went there by itself and was closed before anyone had signed in.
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
    const onProbe = url.pathname === base || url.pathname.startsWith(`${base}/`);
    return onProbe && signedInOnTheWay(visits.slice(1), app) ? newest : null;
  }
  if (SIGN_IN_PATH.test(url.pathname)) return null;
  return leftApp(visits.slice(1), app) ? newest : null;
}

function leftApp(visits: string[], app: string): boolean {
  return visits.some((v) => {
    try {
      return /^https?:/.test(v) && normalizeOrigin(v) !== app;
    } catch {
      return false;
    }
  });
}

function signedInOnTheWay(visits: string[], app: string): boolean {
  return (
    leftApp(visits, app) ||
    visits.some((v) => {
      try {
        return normalizeOrigin(v) === app && SIGN_IN_PATH.test(new URL(v).pathname);
      } catch {
        return false;
      }
    })
  );
}
