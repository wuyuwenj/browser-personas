import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import WebSocket from "ws";
import { McpClient } from "./mcpClient.js";
import { startPersonaHarness, type PersonaHarness } from "./personaHarness.js";
import { jarPath } from "../../src/personas/manifest.js";
import { readJar, vaultKey, writeJar } from "../../src/personas/vault.js";

const require = createRequire(import.meta.url);
const CLI = require.resolve("../../src/cli.ts");

/**
 * A site that behaves like the ones that kept signing personas out.
 *
 * Google replaces its session cookies while a session is in use and stops honouring the
 * old ones soon after; a jar saved only when an agent disconnects therefore holds a dead
 * copy by the time it is replayed. Supabase keeps its token in localStorage, which no
 * cookie jar holds. This app does both, on a timescale a test can wait out.
 */
const ROTATE_AFTER_MS = 400;
const OLD_SID_GRACE_MS = 1_200;

type Sid = { user: string; issued: number; replacedAt: number | null };

function startApp(): Promise<{ srv: Server; origin: string; logins: () => number }> {
  const sids = new Map<string, Sid>();
  const tokens = new Map<string, string>();
  let logins = 0;

  const sidOf = (req: IncomingMessage): string | null => /(?:^|; )sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? null;
  const issue = (user: string): string => {
    const sid = randomUUID();
    sids.set(sid, { user, issued: Date.now(), replacedAt: null });
    return sid;
  };
  const cookieHeader = (sid: string) => `sid=${sid}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`;

  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://app");
    const html = (title: string, script = "") => {
      res.setHeader("content-type", "text/html");
      res.end(`<!doctype html><title>${title}</title>${script ? `<script>${script}</script>` : ""}`);
    };

    if (url.pathname === "/login") {
      const user = url.searchParams.get("user") ?? "nobody";
      logins++;
      const token = randomUUID();
      tokens.set(token, user);
      res.setHeader("set-cookie", cookieHeader(issue(user)));
      return html(`user:${user}`, `localStorage.setItem("sb-token", ${JSON.stringify(token)})`);
    }

    if (url.pathname === "/") {
      // A home page that drops an analytics cookie on every visitor, signed in or not.
      res.setHeader("set-cookie", `visitor=${randomUUID()}; Path=/; Max-Age=31536000`);
      return html("home");
    }

    if (url.pathname === "/api/token") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ user: tokens.get(url.searchParams.get("t") ?? "") ?? null }));
    }

    if (url.pathname === "/app") {
      // The storage half of a login: only a page script can read it.
      return html(
        "token:checking",
        `fetch("/api/token?t=" + encodeURIComponent(localStorage.getItem("sb-token") ?? ""))
           .then((r) => r.json()).then((j) => { document.title = "token:" + (j.user ?? "none"); });`,
      );
    }

    // Everything else is the cookie half, rotating as it is used.
    const sid = sidOf(req);
    const record = sid ? sids.get(sid) : undefined;
    const now = Date.now();
    const alive = record && (record.replacedAt === null || now - record.replacedAt < OLD_SID_GRACE_MS);
    if (!record || !alive) return html("user:anon");
    if (record.replacedAt === null && now - record.issued > ROTATE_AFTER_MS) {
      record.replacedAt = now;
      res.setHeader("set-cookie", cookieHeader(issue(record.user)));
    }
    return html(`user:${record.user}`);
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      resolve({ srv, origin, logins: () => logins });
    });
  });
}

/** One sub-agent: a real chrome-devtools-mcp, launched the way `init` wires it up. */
type SubAgent = { name: string; mcp: McpClient; pageArg: (pageId: number) => { pageId?: number }; page?: number };

describe("several sub-agents sharing one signed-in persona", () => {
  let harness: PersonaHarness;
  let app: Awaited<ReturnType<typeof startApp>>;
  const agents: SubAgent[] = [];

  beforeEach(async () => {
    app = await startApp();
  });
  afterEach(async () => {
    await Promise.all(agents.splice(0).map((a) => a.mcp.stop()));
    await harness?.dispose();
    app.srv.close();
  });

  async function spawnAgent(name: string): Promise<SubAgent> {
    const mcp = await McpClient.start(
      ["exec", "--port", String(harness.daemon.port), "--owner", name, "--persona", "shared"],
      { entry: CLI },
    );
    const agent: SubAgent = { name, mcp, pageArg: () => ({}) };
    agents.push(agent);
    // chrome-devtools-mcp 1.7 takes no pageId on these tools and acts on the selected page,
    // which is the only one each agent here has.
    const { tools } = (await mcp.request("tools/list", {})) as { tools: { name: string; inputSchema: { properties?: object } }[] };
    const takesPageId = "pageId" in (tools.find((t) => t.name === "evaluate_script")?.inputSchema.properties ?? {});
    agent.pageArg = (pageId) => (takesPageId ? { pageId } : {});
    return agent;
  }

  /**
   * Show `path` in the agent's tab, opening one the first time. Agents are capped at a few
   * tabs each, so like a real one this reuses its tab; after a crash the tab is gone and a
   * new one is opened.
   */
  async function open(agent: SubAgent, path: string): Promise<number> {
    const url = `${app.origin}${path}`;
    if (agent.page !== undefined) {
      const text = await agent.mcp.callTool("navigate_page", { ...agent.pageArg(agent.page), type: "url", url }).catch((e: Error) => e.message);
      if (!/error|no page|not found|closed|restarted/i.test(text)) return agent.page;
    }
    const text = await agent.mcp.callTool("new_page", { url });
    const line = text.split("\n").find((l) => l.includes(url) && l.includes("[selected]"));
    const id = Number(/^(\d+):/.exec(line ?? "")?.[1]);
    if (!Number.isFinite(id)) throw new Error(`no page id for ${path} in:\n${text}`);
    agent.page = id;
    return id;
  }

  async function title(agent: SubAgent, pageId: number, settleFor = /./): Promise<string> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const text = await agent.mcp.callTool("evaluate_script", { ...agent.pageArg(pageId), function: "() => document.title" });
      const value = /"([^"]*)"/.exec(text)?.[1] ?? text;
      if (settleFor.test(value) || Date.now() > deadline) return value;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  const whoAmI = async (agent: SubAgent): Promise<string> => title(agent, await open(agent, "/whoami"));
  const tokenUser = async (agent: SubAgent): Promise<string> => title(agent, await open(agent, "/app"), /^token:(?!checking)/);

  const jarSid = (): string | undefined =>
    readJar(jarPath(harness.personasDir, "shared"), vaultKey(harness.root)).cookies.find((c) => c.name === "sid")
      ?.value as string | undefined;

  const until = async (check: () => boolean, ms: number, what: string): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it("signs in once, serves every agent's tabs, and stays signed in through a crash and a restart", async () => {
    harness = await startPersonaHarness([{ name: "shared", env: "staging", accounts: [{ origin: app.origin }] }], {
      daemon: { saveIntervalMs: 300 },
    });

    // Three agents on the same persona, at the same time.
    const [first, second, third] = await Promise.all(["agent-a", "agent-b", "agent-c"].map(spawnAgent));
    expect(await title(first!, await open(first!, "/login?user=kobe"))).toBe("user:kobe");

    // The others reuse that sign-in rather than making their own.
    const seen = await Promise.all([second!, third!].map(whoAmI));
    expect(seen).toEqual(["user:kobe", "user:kobe"]);
    expect(await tokenUser(second!)).toBe("token:kobe");
    expect(app.logins()).toBe(1);

    // Each agent's tab list is its own, even on a shared persona: one tab apiece.
    for (const agent of [first!, second!, third!]) {
      const list = await agent.mcp.callTool("list_pages");
      const pages = list.split("\n").filter((l) => /^\d+:/.test(l));
      expect(pages, `${agent.name}'s list_pages:\n${list}`).toHaveLength(1);
    }

    // Use the session long enough for the site to replace the cookie the login set.
    const loginSid = jarSid();
    for (let i = 0; i < 6; i++) {
      await Promise.all([first!, second!, third!].map(whoAmI));
      await new Promise((r) => setTimeout(r, ROTATE_AFTER_MS / 2));
    }
    // Saved while running, not only when an agent leaves.
    await until(() => jarSid() !== undefined && jarSid() !== loginSid, 5_000, "the replaced cookie to be saved");

    // Chrome dies with all three connected. Nothing may be saved over the jar while the
    // new browser comes up empty.
    const before = harness.daemon.chromePid!;
    await new Promise((r) => setTimeout(r, 1_000));
    process.kill(before, "SIGKILL");
    await until(() => harness.daemon.chromePid !== null && harness.daemon.chromePid !== before, 20_000, "Chrome to relaunch");
    expect(jarSid()).toBeDefined();
    await new Promise((r) => setTimeout(r, OLD_SID_GRACE_MS + 500));

    // The same agents carry on, still signed in, and so does a newcomer.
    expect(await whoAmI(second!)).toBe("user:kobe");
    const late = await spawnAgent("agent-late");
    expect(await whoAmI(late)).toBe("user:kobe");
    expect(await tokenUser(late)).toBe("token:kobe");

    // And the daemon restarting is no different.
    await Promise.all(agents.splice(0).map((a) => a.mcp.stop()));
    await harness.restart();
    await new Promise((r) => setTimeout(r, OLD_SID_GRACE_MS + 500));
    const afterRestart = await spawnAgent("agent-after-restart");
    expect(await whoAmI(afterRestart)).toBe("user:kobe");
    expect(await tokenUser(afterRestart)).toBe("token:kobe");
    expect(app.logins()).toBe(1);
  }, 240_000);

  it("does not let a context that lost its cookies erase the saved login", async () => {
    harness = await startPersonaHarness([{ name: "shared", env: "staging", accounts: [{ origin: app.origin }] }], {
      daemon: { saveIntervalMs: 0 },
    });
    // A login saved with web storage beside its cookies, as kobe-stage's was.
    const login = await fetch(`${app.origin}/login?user=kobe`);
    const sid = /sid=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
    writeJar(jarPath(harness.personasDir, "shared"), vaultKey(harness.root), {
      version: 2,
      cookies: [{ name: "sid", value: sid, domain: "127.0.0.1", path: "/", httpOnly: true }],
      storage: { [app.origin]: { local: { "sb-token": "t" }, session: {} } },
    });

    const agent = await spawnAgent("agent-a");
    await open(agent, "/app");
    const ctx = harness.daemon.personas.context("shared")!;
    expect(jarSid()).toBe(sid);

    // What a failed restore used to leave behind: the persona's context, emptied.
    await new Promise<void>((resolve, reject) => {
      const sock = new WebSocket(harness.wsUrl("eraser", "shared"));
      sock.once("open", () => {
        sock.send(JSON.stringify({ id: 1, method: "Storage.clearCookies", params: { browserContextId: ctx.browserContextId } }));
      });
      sock.on("message", (data) => {
        if (JSON.parse(String(data)).id === 1) {
          sock.close();
          resolve();
        }
      });
      sock.once("error", reject);
    });

    await harness.daemon.personas.persistAll();
    expect(jarSid()).toBe(sid);
  }, 120_000);
});
