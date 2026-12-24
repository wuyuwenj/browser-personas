import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import puppeteer, { type Browser } from "puppeteer-core";
import { McpClient } from "./mcpClient.js";
import { startPersonaHarness, type PersonaHarness } from "./personaHarness.js";
import { LoginSession, type LoginState } from "../../src/personas/loginSession.js";
import { jarPath } from "../../src/personas/manifest.js";
import { vaultKey, writeJar } from "../../src/personas/vault.js";

const require = createRequire(import.meta.url);
const CLI = require.resolve("../../src/cli.ts");

/**
 * A person asked to sign in sees one window, and only when somebody asked for it.
 *
 * `startLogin` is replaced throughout: the real one opens a visible Chrome, and what these
 * tests are about is whether it is called at all and what is on screen when it is.
 */
describe("one sign-in window", () => {
  let harness: PersonaHarness;
  let app: Server;
  let origin: string;
  const clients: McpClient[] = [];
  const browsers: Browser[] = [];

  beforeEach(async () => {
    app = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://app");
      const html = (body: string) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>${url.pathname}</title>${body}`);
      };
      const redirect = (to: string) => {
        res.writeHead(302, { location: to });
        res.end();
      };
      // By script a moment after loading, the way an app's own sign-in check does it.
      if (url.pathname === "/google") {
        return html(`<script>setTimeout(() => { location.href = "https://accounts.google.com/v3/signin/identifier?continue=x" }, 250)</script>`);
      }
      if (url.pathname === "/admin") return redirect("/login");
      if (url.pathname === "/me") {
        res.writeHead(/sid=good/.test(req.headers.cookie ?? "") ? 200 : 401);
        return res.end();
      }
      if (url.pathname === "/leave") return html(`<button>edit</button><script>addEventListener("beforeunload", (e) => e.preventDefault())</script>`);
      // Slower than the pause a check used to allow before reading the tab.
      if (url.pathname === "/slow") return void setTimeout(() => html("signed in"), 1_800);
      return html("ok");
    });
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const c of clients.splice(0)) await c.stop();
    for (const b of browsers.splice(0)) await b.disconnect().catch(() => undefined);
    await harness?.dispose();
    app.closeAllConnections();
    app.close();
  });

  const stubLogin = () =>
    vi.spyOn(harness.daemon, "startLogin").mockImplementation(async (persona) => ({ persona, url: origin }) as LoginState);

  const connect = async (owner: string, persona: string): Promise<Browser> => {
    const browser = await puppeteer.connect({ browserWSEndpoint: harness.wsUrl(owner, persona) });
    browsers.push(browser);
    return browser;
  };

  describe("a check", () => {
    it("waits for a slow page instead of reading the blank tab it started from", async () => {
      harness = await startPersonaHarness([{ name: "slow", accounts: [{ origin, probe: "/slow" }] }]);
      expect(await harness.daemon.verifyPersona("slow")).toMatchObject({ signedIn: true, status: 200 });
    });

    it("gives every persona its own answer when several run at once beside a connected agent", async () => {
      const names = ["a", "b", "c", "d"];
      harness = await startPersonaHarness([
        ...names.map((name) => ({ name, accounts: [{ origin, probe: "/slow" }] })),
        // Fenced somewhere else: its rules must not be applied to the others' tabs.
        { name: "elsewhere", accounts: [{ origin: "http://127.0.0.1:1", probe: "/x" }] },
      ]);
      await connect("agent-1", "a");
      const results = await Promise.all([...names, "a", "elsewhere"].map((n) => harness.daemon.verifyPersona(n)));
      expect(results.map((r) => r.signedIn)).toEqual([true, true, true, true, true, false]);
      expect(harness.daemon.status().owners.map((o) => o.id)).toEqual(["agent-1"]);
    });

    it.each([false, true])("opens no sign-in window when it lands on Google's sign-in (agent connected: %s)", async (agent) => {
      harness = await startPersonaHarness([{ name: "g", accounts: [{ origin, probe: "/google" }] }]);
      const startLogin = stubLogin();
      if (agent) await connect("agent-1", "g");
      const result = await harness.daemon.verifyPersona("g");
      expect(startLogin).not.toHaveBeenCalled();
      expect(result.signedIn).toBe(false);
      expect(result.landedAt).toContain("https://accounts.google.com/");
    });
  });

  describe("a check around a sign-in", () => {
    /** A sign-in window, minus the window: `settled` is the person quitting it. */
    const fakeWindow = (savesAfterMs = 0) => {
      const session = {
        url: origin,
        settled: false,
        closed: false,
        state: async () => ({ persona: "k", url: origin, needsPlain: false }) as LoginState,
        finish: async () => {
          await new Promise((r) => setTimeout(r, savesAfterMs));
          writeJar(jarPath(harness.personasDir, "k"), vaultKey(harness.root), {
            version: 2,
            cookies: [{ name: "sid", value: "good", domain: "127.0.0.1", path: "/", secure: false, httpOnly: true, session: false, expires: Date.now() / 1000 + 3600 } as never],
            storage: {},
          });
          return 1;
        },
        close: async () => void (session.closed = true),
      };
      return session;
    };

    it("says the window is still open rather than sending the agent to open another", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin, probe: "/me" }] }]);
      vi.spyOn(LoginSession, "start").mockResolvedValue(fakeWindow() as never);
      await harness.daemon.startLogin("k");
      expect(await harness.daemon.verifyPersona("k")).toMatchObject({
        signedIn: false,
        loginOpen: true,
        reason: expect.stringContaining("Do not call request_login again"),
      });
      await harness.daemon.cancelLogin("k");
      expect(await harness.daemon.verifyPersona("k")).toMatchObject({ signedIn: false, loginOpen: false });
    });

    it("waits for a finished sign-in to be saved before answering", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin, probe: "/me" }] }]);
      const session = fakeWindow(1_000);
      vi.spyOn(LoginSession, "start").mockResolvedValue(session as never);
      await harness.daemon.startLogin("k");
      session.settled = true;
      expect(await harness.daemon.verifyPersona("k")).toMatchObject({ signedIn: true, loginOpen: false });
    });

    it("looks again when the sign-in finishes while the check is running", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin, probe: "/me" }] }]);
      const session = fakeWindow(500);
      vi.spyOn(LoginSession, "start").mockResolvedValue(session as never);
      await harness.daemon.startLogin("k");
      const check = harness.daemon.verifyPersona("k");
      setTimeout(() => (session.settled = true), 300);
      expect(await check).toMatchObject({ signedIn: true, loginOpen: false });
    });

    it("finishes a newer window itself, not with the result of the one it replaced", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin, probe: "/me" }] }]);
      const [first, second] = [fakeWindow(1_000), fakeWindow()];
      const finishSecond = vi.spyOn(second, "finish");
      // The second takes a moment to open, and the first starts saving meanwhile.
      vi.spyOn(LoginSession, "start")
        .mockResolvedValueOnce(first as never)
        .mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(second as never), 300)));
      await harness.daemon.startLogin("k");
      const opening = harness.daemon.startLogin("k");
      await new Promise((r) => setTimeout(r, 100));
      const saving = harness.daemon.finishLogin("k");
      await opening;
      await harness.daemon.finishLogin("k");
      expect(finishSecond).toHaveBeenCalledOnce();
      await saving;
    });

    it("opens one window at a time when two sign-ins for a persona start together", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin, probe: "/me" }] }]);
      const sessions: ReturnType<typeof fakeWindow>[] = [];
      vi.spyOn(LoginSession, "start").mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 200));
        sessions.push(fakeWindow());
        return sessions.at(-1) as never;
      });
      await Promise.all([harness.daemon.startLogin("k"), harness.daemon.startLogin("k")]);
      expect(sessions.map((s) => s.closed)).toEqual([true, false]);
    });
  });

  it("never hides an agent that names itself like a check", async () => {
    harness = await startPersonaHarness([{ name: "k", accounts: [{ origin }] }]);
    await connect("__verify:me", "k");
    expect(harness.daemon.status().personas.find((p) => p.name === "k")?.holders.map((h) => h.owner)).toEqual(["__verify:me"]);
  });

  describe("request_login", () => {
    const pagesOf = (owner: string) =>
      harness.daemon.registry.targetsOf(owner).filter((t) => t.type === "page").map((t) => t.url).sort();

    it("closes the caller's own check tab, names it, and leaves every other tab alone", async () => {
      harness = await startPersonaHarness([
        { name: "default", accounts: [{ origin, probe: "/admin" }] },
        { name: "other", accounts: [{ origin }] },
      ]);
      const startLogin = stubLogin();
      const devtools = await McpClient.start(["exec", "--port", String(harness.daemon.port), "--owner", "agent-1"], { entry: CLI });
      const registry = await McpClient.startRegistry({ daemonPort: harness.daemon.port, personasDir: harness.personasDir, owner: "agent-1" });
      clients.push(devtools, registry);

      // The caller's tab on the sign-in page, and another agent's on the very same one.
      await devtools.callTool("new_page", { url: `${origin}/admin` });
      const theirs = await (await connect("agent-2", "default")).newPage();
      await theirs.goto(`${origin}/admin`);
      // The caller's, as another persona: not this sign-in.
      await registry.callTool("use_persona", { name: "other" });
      await devtools.callTool("new_page", { url: `${origin}/work` });
      expect(pagesOf("agent-1")).toEqual(expect.arrayContaining([`${origin}/login`, `${origin}/work`]));

      startLogin.mockImplementation(async (persona) => {
        // Already gone by the time the window opens, not some time after.
        expect(pagesOf("agent-1")).not.toContain(`${origin}/login`);
        return { persona, url: origin } as LoginState;
      });
      const reply = await registry.callTool("request_login", { name: "default" });

      expect(startLogin).toHaveBeenCalledOnce();
      expect(reply).toContain(`Closed your own tab first, so the person sees one sign-in window: ${origin}/login.`);
      expect(reply).toContain('A sign-in window for "default" is open');
      expect(pagesOf("agent-1")).toContain(`${origin}/work`);
      expect(pagesOf("agent-2")).toContain(`${origin}/login`);
    });

    it("leaves the agent's browser usable after closing its last tab", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin }] }]);
      stubLogin();
      const devtools = await McpClient.start(["exec", "--port", String(harness.daemon.port), "--owner", "agent-1", "--persona", "k"], { entry: CLI });
      const registry = await McpClient.startRegistry({ daemonPort: harness.daemon.port, personasDir: harness.personasDir, owner: "agent-1" });
      clients.push(devtools, registry);
      await devtools.callTool("new_page", { url: `${origin}/login` });
      await registry.callTool("request_login", { name: "k" });
      expect(pagesOf("agent-1").filter((u) => u.startsWith("http"))).toEqual([]);
      expect(await devtools.callTool("new_page", { url: `${origin}/after` })).toContain(`${origin}/after`);
      expect(await devtools.callTool("list_pages")).toContain(`${origin}/after`);
    });

    it("gets a page that asks before leaving out of the person's way too", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin }] }]);
      stubLogin();
      const page = await (await connect("agent-1", "k")).newPage();
      await page.goto(`${origin}/leave`);
      await page.click("button");
      const { clearedTabs } = await harness.daemon.requestLogin("k", { owner: "agent-1" });
      expect(clearedTabs).toEqual([{ url: `${origin}/leave`, outcome: "closed" }]);
    });

    it("reports a tab that will neither close nor go blank", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin }] }]);
      stubLogin();
      const page = await (await connect("agent-1", "k")).newPage();
      await page.goto(`${origin}/login`);
      // Chrome does say "Specified target doesn't support closing"; stand in for it by
      // having the registry keep the tab, which is what the proxy goes by.
      const { registry } = harness.daemon;
      const id = registry.targetsOf("agent-1").find((t) => t.url === `${origin}/login`)!.targetId;
      const real = registry.target.bind(registry);
      const stuck = { ...real(id)! };
      vi.spyOn(registry, "target").mockImplementation((t) => (t === id ? stuck : real(t)));
      vi.spyOn(registry, "targetsOf").mockReturnValue([stuck]);
      expect((await harness.daemon.requestLogin("k", { owner: "agent-1" })).clearedTabs).toEqual([
        { url: `${origin}/login`, outcome: "left" },
      ]);
    });

    it("closes nothing when the sign-in is refused, or when no agent asked", async () => {
      harness = await startPersonaHarness([{ name: "k", accounts: [{ origin }] }]);
      stubLogin();
      const page = await (await connect("agent-1", "k")).newPage();
      await page.goto(`${origin}/login`);
      await expect(harness.daemon.requestLogin("k", { owner: "agent-1", origin: "https://nowhere.test" })).rejects.toThrow(/no website/);
      expect((await harness.daemon.requestLogin("k")).clearedTabs).toEqual([]);
      expect(pagesOf("agent-1")).toContain(`${origin}/login`);
    });
  });
});
