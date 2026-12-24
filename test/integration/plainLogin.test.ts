import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, removeProfile, type LaunchedChrome } from "../../src/chrome/launch.js";
import { CdpClient } from "../../src/cdp/client.js";
import { LoginSession, seedProfile } from "../../src/personas/loginSession.js";
import { jarPath, loadManifest, saveManifest } from "../../src/personas/manifest.js";
import { readJar, vaultKey, writeJar } from "../../src/personas/vault.js";

/**
 * A plain login is one this process cannot see into: the person signs in in a Chrome with
 * nothing attached and quits it, and the session is read out of the profile afterwards.
 *
 * The test stands in for the person with a Chrome it launched itself — debuggable, so it
 * can quit it the clean way, which is what ⌘Q does — and hands it to the session as the
 * plain window. Everything after the exit is the real path: the headless relaunch, the
 * restored session, the capture, the merge with the jar on disk.
 */
describe("a plain login", () => {
  let root: string;
  let profile: string;
  let app: Server;
  let origin: string;
  /** How long the home page takes to answer. */
  let slowMs = 0;
  let chrome: LaunchedChrome | null = null;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "bp-plain-"));
    profile = mkdtempSync(join(tmpdir(), "bp-plain-profile-"));
    slowMs = 0;
    app = createServer(async (req, res) => {
      if (req.url === "/blank") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><title>blank</title>");
        return;
      }
      if (req.url === "/me") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (slowMs > 0) await new Promise((r) => setTimeout(r, slowMs));
      res.writeHead(200, {
        "content-type": "text/html",
        // One session cookie and one persistent: the session one is the interesting case,
        // since Chrome keeps it across a restart only when asked to restore the session.
        "set-cookie": ["session=abc; Path=/", "keep=1; Path=/; Max-Age=86400"],
      });
      res.end('<!doctype html><title>home</title><script>localStorage.setItem("token","t1")</script><p>home');
    });
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    chrome?.kill();
    await chrome?.exited();
    app.close();
    await removeProfile(root);
    await removeProfile(profile);
  });

  it("reads the session once the window has been quit, and keeps the jar's other sites", async () => {
    const personasDir = join(root, "personas");
    saveManifest(personasDir, { name: "katy", accounts: [{ origin, probe: "/me" }] });
    // Another site already in the jar. This window was not seeded with it (the test hands
    // in its own), so finish must merge rather than replace.
    writeJar(jarPath(personasDir, "katy"), vaultKey(root), {
      version: 2,
      cookies: [{ name: "other", value: "x", domain: "other.test", path: "/", secure: false, httpOnly: false, session: false, expires: Date.now() / 1000 + 3600 } as never],
      storage: {},
    });

    // The person's window, with the page already loaded and its cookies set.
    chrome = launchChrome({ headless: true, userDataDir: profile, startUrl: `${origin}/` });
    const cdp = new CdpClient(chrome.transport);
    for (let i = 0; i < 40; i++) {
      const all = await cdp.send("Target.getTargets", {});
      const pages = (all["targetInfos"] as { type: string; url: string }[]).filter((t) => t.type === "page");
      if (pages.some((p) => p.url.startsWith(origin))) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 1_000));

    const session = await LoginSession.start({
      personasDir,
      configDir: root,
      persona: "katy",
      url: origin,
      probe: "/me",
      // A quit that cannot be sent from here: the person quits it, as on Linux.
      plainChrome: { chrome: { process: chrome.process, kill: chrome.kill, quit: async () => false, exited: chrome.exited }, profileDir: profile },
    });

    const before = await session.state();
    expect(before.plain).toBe(true);
    expect(before.signedIn).toBe(false);
    expect(session.settled).toBe(false);
    // Finishing early must refuse, not kill the window the person is still using.
    await expect(session.finish()).rejects.toThrow(/still open/);
    expect(chrome.process.exitCode).toBeNull();

    // The person quits. Browser.close is Chrome's own clean exit, the one ⌘Q takes.
    await cdp.send("Browser.close", {}).catch(() => undefined);
    await chrome.exited();
    for (let i = 0; i < 50 && !session.settled; i++) await new Promise((r) => setTimeout(r, 100));
    expect(session.settled).toBe(true);
    expect((await session.state()).signedIn).toBe(true);

    const saved = await session.finish();
    chrome = null; // the session closed it
    expect(saved).toBeGreaterThanOrEqual(3);

    const jar = readJar(jarPath(personasDir, "katy"), vaultKey(root));
    const names = jar.cookies.map((c) => c.name).sort();
    expect(names).toEqual(["keep", "other", "session"]);
    expect(jar.storage[origin]?.local).toEqual({ token: "t1" });

    const manifest = loadManifest(personasDir, "katy");
    expect(manifest?.accounts?.[0]).toMatchObject({ origin, probe: "/me" });
    expect(manifest?.auth_origins ?? []).toEqual([]);
  }, 60_000);

  it.each([0, 800])("opens the window already signed in to the jar's sites, session cookies and storage too (site takes %i ms)", async (ms) => {
    slowMs = ms;
    await seedProfile(
      profile,
      [
        { name: "session", value: "s1", domain: "127.0.0.1", path: "/", secure: false, httpOnly: true, session: true, expires: -1 },
        { name: "keep", value: "k1", domain: "127.0.0.1", path: "/", secure: false, httpOnly: false, session: false, expires: Date.now() / 1000 + 3600 },
        { name: "vercel", value: "v1", domain: "other.test", path: "/", secure: false, httpOnly: true, session: false, expires: Date.now() / 1000 + 3600 },
      ] as never,
      { [origin]: { local: { token: "t0" }, session: {} } },
    );

    // What the person's window starts with: the profile alone, nothing restored.
    chrome = launchChrome({ headless: true, userDataDir: profile, startUrl: `${origin}/blank` });
    const cdp = new CdpClient(chrome.transport);
    const cookies = (await cdp.send("Storage.getCookies", {}))["cookies"] as { name: string; value: string }[];
    expect(cookies.map((c) => `${c.name}=${c.value}`).sort()).toEqual(["keep=k1", "session=s1", "vercel=v1"]);

    let page: { targetId: string } | undefined;
    for (let i = 0; i < 40 && !page; i++) {
      const all = await cdp.send("Target.getTargets", {});
      page = (all["targetInfos"] as { targetId: string; type: string; url: string }[]).find((t) => t.type === "page" && t.url.startsWith(origin));
      if (!page) await new Promise((r) => setTimeout(r, 250));
    }
    const attached = await cdp.send("Target.attachToTarget", { targetId: page!.targetId, flatten: true });
    // Chrome lists the tab under its address before the page is there; reading storage from
    // the blank document it still holds throws, which comes back as no value at all.
    let token: unknown;
    for (let i = 0; i < 40 && token === undefined; i++) {
      const read = await cdp.send(
        "Runtime.evaluate",
        { expression: 'localStorage.getItem("token")', returnByValue: true },
        attached["sessionId"] as string,
      );
      token = (read["result"] as { value?: unknown }).value;
      if (token === undefined) await new Promise((r) => setTimeout(r, 100));
    }
    expect(token).toBe("t0");
  }, 60_000);

  it("quits the window by itself once the person reaches the signed-in page, and saves", async () => {
    const personasDir = join(root, "personas");
    saveManifest(personasDir, { name: "katy", accounts: [{ origin, probe: "/me" }] });
    const previous = LoginSession.PLAIN_SETTLE_MS;
    LoginSession.PLAIN_SETTLE_MS = 300;
    try {
      chrome = launchChrome({ headless: true, userDataDir: profile, startUrl: `${origin}/` });
      const cdp = new CdpClient(chrome.transport);
      let quitAsked = 0;
      const session = await LoginSession.start({
        personasDir,
        configDir: root,
        persona: "katy",
        url: origin,
        probe: "/me",
        plainChrome: {
          chrome: {
            process: chrome.process,
            kill: chrome.kill,
            // Browser.close is Chrome's own clean exit, the one ⌘Q and AppKit's terminate take.
            quit: async () => {
              quitAsked++;
              await cdp.send("Browser.close", {}).catch(() => undefined);
              return true;
            },
            exited: chrome.exited,
          },
          profileDir: profile,
        },
      });

      // Still on the home page: not signed in, so nothing is quit however long it sits.
      await new Promise((r) => setTimeout(r, 1_500));
      const { targetInfos } = (await cdp.send("Target.getTargets", {})) as { targetInfos: { targetId: string; type: string }[] };
      const page = targetInfos.find((t) => t.type === "page")!;
      const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })) as { sessionId: string };
      expect(session.settled).toBe(false);

      // The person signs in and arrives on the probe's page. History reaches the file within
      // ~10s. The sign-in page on the way matters: the probe's page alone may be one the
      // site shows signed out too.
      await cdp.send("Page.navigate", { url: `${origin}/login` }, sessionId);
      await new Promise((r) => setTimeout(r, 500));
      await cdp.send("Page.navigate", { url: `${origin}/me` }, sessionId);
      for (let i = 0; i < 100 && !session.settled; i++) {
        await session.state();
        await new Promise((r) => setTimeout(r, 300));
      }
      expect(quitAsked).toBe(1);
      expect(session.settled).toBe(true);

      await session.finish();
      chrome = null;
      const jar = readJar(jarPath(personasDir, "katy"), vaultKey(root));
      expect(jar.cookies.map((c) => c.name).sort()).toEqual(["keep", "session"]);
    } finally {
      LoginSession.PLAIN_SETTLE_MS = previous;
    }
  }, 60_000);
});
