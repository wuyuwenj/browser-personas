import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Daemon settings the user can change without editing a command line.
 *
 * `headless` is the one that matters today. It is read at `start` and by the console's
 * toggle; a flag on `start` still wins for that one run. Chrome cannot change mode while
 * running, so a change reaches a live daemon only through a browser relaunch.
 */
export type Settings = { headless: boolean };

export const DEFAULT_SETTINGS: Settings = { headless: true };

export function settingsPath(configDir: string): string {
  return join(configDir, "settings.json");
}

export function readSettings(configDir: string): Settings {
  const file = settingsPath(configDir);
  if (!existsSync(file)) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Settings>;
    return { headless: typeof parsed.headless === "boolean" ? parsed.headless : DEFAULT_SETTINGS.headless };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function writeSettings(configDir: string, patch: Partial<Settings>): Settings {
  const next = { ...readSettings(configDir), ...patch };
  mkdirSync(configDir, { recursive: true });
  writeFileSync(settingsPath(configDir), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
