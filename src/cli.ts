#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromeProfileDir, configDir, DEFAULT_HOST, DEFAULT_PORT, personasDir, runtimeDir } from "./config.js";
import { DaemonLock } from "./cli/lock.js";
import { knownHosts, proxyUrl, revertHostFile, rewriteHostFile, selfLauncher } from "./cli/mcpConfig.js";
import { deriveOwner, planShim, resolveUpstream, runShim } from "./cli/shim.js";
import { findChrome } from "./chrome/launch.js";
import { existsSync } from "node:fs";
import { readSettings, writeSettings } from "./settings.js";
import { BrowserPersonasDaemon } from "./proxy/server.js";
import { loginPersona } from "./cli/login.js";
import { allowedOrigins, loadManifest } from "./personas/manifest.js";

type Flags = Record<string, string | boolean | string[]>;

function pinFlags(flags: Flags): string[] {
  const v = flags["pin-persona"];
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [v];
  return [];
}

/** `--persona a --persona b` collects; a single `--persona a` is a string. */
function personaFlags(flags: Flags): string[] {
  const v = flags["persona"];
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [v];
  return [];
}

function parseFlags(argv: string[]): { command: string; flags: Flags } {
  const [command = "help", ...rest] = argv;
  const flags: Flags = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("--")) continue;
    if (token === "--") break; // everything after belongs to the wrapped command
    const eq = token.indexOf("=");
    let key: string;
    let value: string | boolean;
    if (eq !== -1) {
      key = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      key = token.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith("--")) {
        value = next;
        i++;
      } else value = true;
    }
    const prev = flags[key];
    if (typeof value === "string" && prev !== undefined) {
      flags[key] = Array.isArray(prev) ? [...prev, value] : typeof prev === "string" ? [prev, value] : value;
    } else flags[key] = value;
  }
  return { command, flags };
}

const HELP = `browser-personas — one Chrome, many agents

  init                                 route your chrome-devtools-mcp entry through the proxy,
                                       add the registry; agents switch with use_persona
  init --pin-persona NAME              also add a chrome-devtools-NAME entry locked to NAME
  init --no-registry                   skip the registry server
  init --replace-launcher              swap a custom launcher script for the bundled upstream
  init --revert                        restore the agent configs init changed
  exec [--persona NAME] -- CMD...      (what init installs) run chrome-devtools-mcp through
                                       the proxy with a per-session owner id
  login NAME --url URL [--env staging] log a persona in once; the cookies persist
  login NAME --url URL --plain         same, in a Chrome with no debugger attached (Google
                                       refuses the other kind); quit it when you are done
  personas                             list personas, their scope and login state
  console                              print the local console link (token included)
  mcp                                  the persona registry as an MCP server (6 tools)
  start [--port N] [--headed]          run the daemon in the foreground
  config [headless on|off]             show or change settings (headless is the default)
  restart-browser                      relaunch Chrome in the saved mode
  status [--port N]                    who holds which tabs
  stop [--config-dir DIR]              stop a running daemon

Flags: --config-dir, --port, --host, --chrome-path, --headed, --max-tabs
`;

async function main(): Promise<number> {
  const { command, flags } = parseFlags(process.argv.slice(2));
  const dir = typeof flags["config-dir"] === "string" ? flags["config-dir"] : undefined;
  const port = typeof flags["port"] === "string" ? Number(flags["port"]) : DEFAULT_PORT;
  const host = typeof flags["host"] === "string" ? flags["host"] : DEFAULT_HOST;

  switch (command) {
    case "init": {
      if (flags["revert"]) {
        for (const hostCfg of knownHosts()) {
          if (revertHostFile(hostCfg.path)) console.log(`restored ${hostCfg.path}`);
        }
        return 0;
      }
      mkdirSync(configDir(dir), { recursive: true });
      mkdirSync(chromeProfileDir(dir), { recursive: true });
      mkdirSync(runtimeDir(dir), { recursive: true });

      // A browser is the one thing this cannot fetch quietly: a few hundred megabytes
      // should never land on someone's disk without being asked.
      try {
        const chrome = findChrome(typeof flags["chrome-path"] === "string" ? flags["chrome-path"] : undefined);
        console.log(`chrome:      ${chrome}`);
      } catch {
        console.log("chrome:      not found. Install Chrome, Chromium or Edge, or fetch one with:");
        console.log("             npx @puppeteer/browsers install chrome@stable");
        console.log("             then re-run init (or pass --chrome-path to start).");
      }

      // `--pin-persona NAME` keeps a session locked to one identity; the default is one
      // entry plus the registry, and personas are switched at runtime with use_persona.
      const personas = [...personaFlags(flags), ...pinFlags(flags)];
      const options = {
        launcher: selfLauncher(),
        persona: "default",
        personas,
        registry: !flags["no-registry"],
        create: true,
        replaceLaunchers: Boolean(flags["replace-launcher"]),
        collapse: true,
      };
      const hostFiles = flags["host-file"] ? [{ name: "custom" as const, path: String(flags["host-file"]) }] : knownHosts();
      let anything = false;
      for (const hostCfg of hostFiles) {
        if (!existsSync(hostCfg.path) && hostCfg.name !== "claude-code" && hostCfg.name !== "custom") continue;
        const report = rewriteHostFile(hostCfg.path, options);
        for (const n of report.changed) console.log(`${hostCfg.name}: ${n} now runs through the proxy (your flags kept)`);
        for (const n of report.created) console.log(`${hostCfg.name}: added ${n}`);
        for (const n of report.skipped) console.log(`${hostCfg.name}: ${n} already routed`);
        for (const n of report.removed) console.log(`${hostCfg.name}: removed ${n} — switch personas with use_persona instead`);
        for (const n of report.replaced) console.log(`${hostCfg.name}: ${n} launcher replaced by the bundled chrome-devtools-mcp`);
        for (const n of report.warned) {
          console.log(`${hostCfg.name}: ${n} LEFT ALONE — it runs a custom launcher, which may pick its own browser`);
          console.log(`             at runtime and conflict with the proxy. That job is what browser-personas does now:`);
          console.log(`             re-run with --replace-launcher to use the bundled chrome-devtools-mcp instead.`);
        }
        anything ||= report.changed.length + report.created.length + report.replaced.length + report.removed.length > 0;
      }
      const upstream = resolveUpstream([]);
      console.log(`upstream:    chrome-devtools-mcp (${upstream.source === "bundled" ? "bundled with browser-personas" : "npx @latest"}) — your own entry's command wins if it had one`);
      console.log(`proxy:       ${proxyUrl(port)}`);
      console.log(`config dir:  ${configDir(dir)}`);
      if (anything) console.log("Restart every running agent session — an MCP server reads its flags once, at startup.");
      console.log(`Next:        browser-personas start, then browser-personas console --open to add a persona.`);
      return 0;
    }

    case "exec": {
      // The shim. stdout is the MCP stream, so every diagnostic goes to stderr.
      const dash = process.argv.indexOf("--");
      const userCommand = dash === -1 ? [] : process.argv.slice(dash + 1);
      const plan = planShim({
        persona: typeof flags["persona"] === "string" ? flags["persona"] : "default",
        host,
        port,
        userCommand,
        owner: typeof flags["owner"] === "string" ? flags["owner"] : undefined,
      });
      process.stderr.write(
        `browser-personas: persona=${plan.persona} owner=${plan.owner} upstream=${plan.upstream} → ${plan.wsEndpoint}\n`,
      );
      const code = await runShim(plan);
      process.exit(code);
    }

    case "start": {
      const lock = new DaemonLock(join(runtimeDir(dir), "daemon.lock"));
      if (!lock.acquire(port)) {
        const info = lock.read();
        // Loud, and it names the fix. A quiet refusal lets an old daemon keep serving an
        // old build while a restart looks like it worked.
        const message =
          `browser-personas is ALREADY RUNNING (pid ${info?.pid ?? "?"}, port ${info?.port ?? "?"}).\n` +
          `Nothing was started, and that daemon may be running an older build.\n` +
          `Stop it first:  browser-personas stop${dir ? ` --config-dir ${dir}` : ""}\n` +
          `If stop hangs (builds before 0.10.1 could), force it:  kill -9 ${info?.pid ?? "<pid>"}`;
        // Once. It used to go to both streams so a log capturing only stdout would see it,
        // but a terminal shows both and printed it twice; the non-zero exit is the signal
        // a script should read.
        console.error(message);
        return 1;
      }
      mkdirSync(chromeProfileDir(dir), { recursive: true });
      const daemon = new BrowserPersonasDaemon({
        port,
        host,
        userDataDir: chromeProfileDir(dir),
        personasDir: personasDir(dir),
        configDir: configDir(dir),
        chromePath: typeof flags["chrome-path"] === "string" ? flags["chrome-path"] : undefined,
        // A flag wins for this run; otherwise the saved setting (`browser-personas config`).
        headless: flags["headed"] ? false : flags["headless"] ? true : readSettings(configDir(dir)).headless,
        ownership:
          typeof flags["max-tabs"] === "string" ? { maxTabsPerOwner: Number(flags["max-tabs"]) } : undefined,
        log: (line) => console.error(`browser-personas: ${line}`),
        // Without a browser the daemon serves nobody, and a port that answers nothing looks
        // like a hang from every agent. Exit instead, so the lock is released and the next
        // `start` can bring a working one up.
        onChromeLost: (error) => {
          console.error(`browser-personas: Chrome is gone and could not be relaunched (${error.message}); exiting`);
          void shutdown(1);
        },
      });
      const shutdown = async (code = 0): Promise<void> => {
        await daemon.stop();
        lock.release();
        process.exit(code);
      };
      // Every agent shares this process. A promise somebody forgot to catch is a bug to log,
      // not a reason to drop them all mid-task.
      process.on("unhandledRejection", (reason) => {
        console.error(`browser-personas: unhandled rejection (kept running): ${reason instanceof Error ? reason.stack : String(reason)}`);
      });
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      await daemon.start();
      console.log(`browser-personas listening on http://${host}:${daemon.port}`);
      console.log(`point a client at it:  --browserUrl=${proxyUrl(daemon.port)}`);
      console.log(`console:               ${daemon.consoleUrl()}`);
      return -1; // stay in the foreground
    }

    case "login": {
      const name = process.argv[3];
      const url = typeof flags["url"] === "string" ? flags["url"] : undefined;
      if (!name || name.startsWith("--") || !url) {
        console.error("usage: browser-personas login NAME --url https://example.com [--env staging] [--plain]");
        return 1;
      }
      const result = await loginPersona({
        personasDir: personasDir(dir),
        configDir: configDir(dir),
        name,
        url,
        probe: typeof flags["probe"] === "string" ? flags["probe"] : undefined,
        env: typeof flags["env"] === "string" ? flags["env"] : undefined,
        username: typeof flags["username"] === "string" ? flags["username"] : undefined,
        description: typeof flags["description"] === "string" ? flags["description"] : undefined,
        plain: flags["plain"] === true,
      });
      // The count, never the contents.
      console.log(`saved ${result.cookies} cookies for "${name}"${result.identity ? ` (${result.identity})` : ""}`);
      console.log("a running daemon picks it up on the next tab it opens");
      return 0;
    }

    case "personas": {
      const root = personasDir(dir);
      const { readdirSync, existsSync } = await import("node:fs");
      if (!existsSync(root)) {
        console.log(`no personas yet. Create one with: browser-personas login NAME --url URL`);
        return 0;
      }
      const names = readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
      if (names.length === 0) {
        console.log("no personas yet");
        return 0;
      }
      for (const name of names) {
        const manifest = loadManifest(root, name);
        const scope = manifest ? allowedOrigins(manifest) : [];
        const restriction = manifest?.read_only ? ` read-only:${manifest.read_only}` : "";
        const exclusive = manifest?.exclusive ? " exclusive" : "";
        console.log(`${name}${manifest?.env ? `  [${manifest.env}]` : ""}${restriction}${exclusive}`);
        if (manifest?.description) console.log(`    ${manifest.description}`);
        if (scope.length > 0) console.log(`    may reach: ${scope.join(", ")}`);
      }
      return 0;
    }

    case "mcp": {
      const { startRegistry } = await import("./mcp/server.js");
      await startRegistry({
        personasDir: personasDir(dir),
        configDir: configDir(dir),
        owner: typeof flags["owner"] === "string" ? flags["owner"] : deriveOwner(),
        daemonUrl: `http://${host}:${port}`,
      });
      return -1;
    }

    case "console": {
      const { readFileSync, existsSync } = await import("node:fs");
      // runtimeDir() is already <configDir>/run — the daemon writes the token there.
      const file = join(runtimeDir(dir), "console.token");
      if (!existsSync(file)) {
        console.error("No console token yet. Start the daemon first: browser-personas start");
        return 1;
      }
      const url = `http://${host}:${port}/?t=${readFileSync(file, "utf8").trim()}`;
      console.log(url);
      if (flags["open"]) {
        const { spawn } = await import("node:child_process");
        spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" }).unref();
      }
      return 0;
    }

    case "config": {
      // `config` shows; `config headless on|off` sets. A running daemon keeps its current
      // mode until the browser is relaunched.
      const [key, value] = process.argv.slice(3).filter((a) => !a.startsWith("--"));
      if (key === "headless") {
        if (value !== "on" && value !== "off") {
          console.error("usage: browser-personas config headless on|off");
          return 1;
        }
        const next = writeSettings(configDir(dir), { headless: value === "on" });
        console.log(`headless: ${next.headless ? "on" : "off (a visible Chrome window)"}`);
        console.log("A running daemon switches when its browser relaunches: browser-personas restart-browser");
        return 0;
      }
      if (key) {
        console.error(`unknown setting "${key}". Settings: headless`);
        return 1;
      }
      const current = readSettings(configDir(dir));
      console.log(`headless: ${current.headless ? "on" : "off (a visible Chrome window)"}`);
      return 0;
    }

    case "restart-browser": {
      const { readFileSync } = await import("node:fs");
      let token = "";
      try {
        token = readFileSync(join(runtimeDir(dir), "console.token"), "utf8").trim();
      } catch {
        console.error("No daemon token found. Is the daemon running? browser-personas start");
        return 1;
      }
      try {
        const res = await fetch(`http://${host}:${port}/api/browser/restart`, {
          method: "POST",
          headers: { "x-console-token": token, "content-type": "application/json" },
          body: "{}",
        });
        const json = (await res.json()) as { headless?: boolean; disconnected?: string[]; error?: string };
        if (!res.ok) {
          console.error(json.error ?? `restart failed (${res.status})`);
          return 1;
        }
        console.log(`browser relaunched ${json.headless ? "headless" : "with a visible window"}`);
        if (json.disconnected?.length) {
          console.log(`disconnected (their tabs are gone; they reconnect on the next browser call): ${json.disconnected.join(", ")}`);
        }
        return 0;
      } catch {
        console.error(`No daemon answering on http://${host}:${port}.`);
        return 1;
      }
    }

    case "status": {
      try {
        const res = await fetch(`http://${host}:${port}/status`);
        const body = (await res.json()) as {
          owners: { id: string; persona: string; connected: boolean; tabs: { url: string }[] }[];
        };
        if (body.owners.length === 0) {
          console.log("no agents connected");
          return 0;
        }
        for (const owner of body.owners) {
          const state = owner.connected ? "connected" : "disconnected";
          console.log(`${owner.id}  persona=${owner.persona}  ${state}  tabs=${owner.tabs.length}`);
          for (const tab of owner.tabs) console.log(`    ${tab.url}`);
        }
        return 0;
      } catch {
        console.error(`No daemon answering on http://${host}:${port}. Start one with: browser-personas start`);
        return 1;
      }
    }

    case "stop": {
      const lock = new DaemonLock(join(runtimeDir(dir), "daemon.lock"));
      const info = lock.read();
      if (!info) {
        console.log("no daemon running");
        return 0;
      }
      try {
        process.kill(info.pid, "SIGTERM");
      } catch {
        console.log(`daemon pid ${info.pid} was already gone; clearing the lock`);
        lock.release(true);
        return 0;
      }
      // Wait for it to actually go. Returning while the port is still held is what makes
      // a following `start` fail, which is the failure that hid a stale daemon twice.
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          process.kill(info.pid, 0);
        } catch {
          console.log(`stopped daemon pid ${info.pid}`);
          lock.release(true);
          return 0;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      console.error(`daemon pid ${info.pid} did not exit within 10s`);
      return 1;
    }

    default:
      console.log(HELP);
      return command === "help" ? 0 : 1;
  }
}

main()
  .then((code) => {
    if (code >= 0) process.exit(code);
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
