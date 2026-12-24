import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { PipeTransport } from "../cdp/pipeTransport.js";

const MAC_CHANNELS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];
const LINUX_CHANNELS = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

export function findChrome(explicit?: string): string {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`Chrome not found at ${explicit}`);
    return explicit;
  }
  const candidates = process.platform === "darwin" ? MAC_CHANNELS : LINUX_CHANNELS;
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `Could not find Chrome. Looked in:\n  ${candidates.join("\n  ")}\nPass --chrome-path to point at it.`,
    );
  }
  return found;
}

/**
 * Delete a Chrome profile whose browser has exited.
 *
 * Chrome's helpers can outlive it and keep writing, so the delete is retried — without
 * blocking, since the daemon serves every agent from the same thread. One that still fails
 * is a warning, not an error: a login already saved must not read as failed over it.
 */
export async function removeProfile(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    let left = "";
    try {
      left = readdirSync(dir, { recursive: true }).slice(0, 10).join(", ");
    } catch {
      /* gone after all */
    }
    console.error(`could not delete the Chrome profile ${dir}: ${err instanceof Error ? err.message : String(err)}; left: ${left}`);
  }
}

export type LaunchOptions = {
  chromePath?: string;
  headless?: boolean;
  userDataDir: string;
  extraArgs?: string[];
  /** The first tab's page. `about:blank` unless told otherwise. */
  startUrl?: string;
};

export type LaunchedChrome = {
  process: ChildProcess;
  transport: PipeTransport;
  kill: () => void;
  /** Resolves once the process is really gone, so a caller may delete its profile. */
  exited: () => Promise<void>;
};

/**
 * Baseline flags. Two are load-bearing rather than cosmetic:
 * `--disable-backgrounding-occluded-windows` and `--disable-renderer-backgrounding` stop
 * Chrome throttling the tabs nobody is looking at — with many agents sharing one browser,
 * every tab but one is occluded, and a throttled renderer makes screenshots and timing
 * measurements wrong in ways that read as flaky tests rather than as a config choice.
 */
function baseArgs(opts: LaunchOptions): string[] {
  const args = [
    "--remote-debugging-pipe",
    `--user-data-dir=${opts.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--password-store=basic",
    "--use-mock-keychain",
  ];
  if (opts.headless !== false) args.push("--headless=new");
  if (opts.extraArgs) args.push(...opts.extraArgs);
  args.push(opts.startUrl ?? "about:blank");
  return args;
}

/**
 * The same Chrome with nothing attached: no debugging pipe, so no automation for a page
 * to see. It is headed by definition — the only reason to launch one is for a person.
 */
export function plainChromeArgs(opts: Omit<LaunchOptions, "headless">): string[] {
  return baseArgs({ ...opts, headless: false }).filter((arg) => arg !== "--remote-debugging-pipe");
}

export type PlainChrome = {
  process: ChildProcess;
  /** SIGKILL. Cookies not yet flushed are lost; use it to cancel, never to finish. */
  kill: () => void;
  /**
   * Quit it the way ⌘Q does, so everything is written first. Resolves false where that is
   * not possible, and the person quits it themselves.
   */
  quit: () => Promise<boolean>;
  exited: () => Promise<void>;
};

/**
 * Ask one Chrome to quit normally, by process id.
 *
 * SIGTERM is not a normal quit for Chrome on a Mac: the cookie store is not flushed, and a
 * session saved that way comes back empty (three runs of three). AppKit's terminate sends
 * that one application the same quit ⌘Q does — every Chrome with its own profile is its
 * own application, so the person's own Chrome and the daemon's are left alone — and the
 * cookies survive (three of three).
 */
export function quitGracefully(pid: number | undefined): Promise<boolean> {
  if (process.platform !== "darwin" || !pid) return Promise.resolve(false);
  const script =
    `ObjC.import("AppKit");` +
    `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Math.trunc(pid)});` +
    `app.isNil() ? "none" : String(app.terminate)`;
  return new Promise((resolve) => {
    execFile("osascript", ["-l", "JavaScript", "-e", script], { timeout: 10_000 }, (err, stdout) =>
      resolve(!err && String(stdout).trim() === "true"),
    );
  });
}

/**
 * A Chrome a person signs in with, which this process cannot talk to.
 *
 * Google answers a sign-in from any Chrome with a debugger attached with "This browser
 * or app may not be secure": the page reads `navigator.webdriver` as set, and that is the
 * remote-debugging pipe, not a flag that could be left off. So a login that passes
 * through Google happens in this browser, and the session is read out of its profile
 * afterwards by a second, debuggable launch of the same profile (`LoginSession`, plain
 * mode). Quitting is the person's job: SIGTERM is not a clean exit for Chrome and loses
 * whatever the cookie store has not written yet, while ⌘Q flushes everything.
 */
export function launchPlainChrome(opts: Omit<LaunchOptions, "headless">): PlainChrome {
  const child = spawn(findChrome(opts.chromePath), plainChromeArgs(opts), { stdio: "ignore", detached: false });
  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const exited = (): Promise<void> =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { process: child, kill, quit: () => quitGracefully(child.pid), exited };
}

export function launchChrome(opts: LaunchOptions): LaunchedChrome {
  const chromePath = findChrome(opts.chromePath);
  const child = spawn(chromePath, baseArgs(opts), {
    // fd 3 = Chrome reads our commands, fd 4 = Chrome writes to us.
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    detached: false,
  });

  const writeToChrome = child.stdio[3] as NodeJS.WritableStream;
  const readFromChrome = child.stdio[4] as NodeJS.ReadableStream;
  if (!writeToChrome || !readFromChrome) {
    child.kill("SIGKILL");
    throw new Error("Chrome did not expose the remote-debugging pipe on fds 3/4");
  }

  const transport = new PipeTransport(
    writeToChrome as unknown as import("node:stream").Writable,
    readFromChrome as unknown as import("node:stream").Readable,
  );

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    transport.close();
    if (child.exitCode === null) child.kill("SIGKILL");
  };

  const exited = (): Promise<void> =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once("exit", () => resolve()));

  return { process: child, transport, kill, exited };
}
