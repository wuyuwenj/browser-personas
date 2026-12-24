import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { LaunchedChrome } from "../chrome/launch.js";
import { launchChrome } from "../chrome/launch.js";
import type { PipeTransport } from "../cdp/pipeTransport.js";
import { OwnershipRegistry, type OwnerId, type OwnershipOptions } from "./ownership.js";
import { PersonaManager } from "./personaManager.js";
import type { OpenTab } from "../personas/storage.js";
import { blockedBody, checkRequest, policyHeaders } from "../personas/policy.js";
import { renderConsole } from "../dashboard/render.js";
import { checkConsoleRequest, loadOrCreateToken } from "../dashboard/guards.js";
import { handleApi } from "../dashboard/api.js";
import { LoginSession, type LoginState } from "../personas/loginSession.js";
import { googleSignInPage, isGoogleAccountsUrl, isGoogleSignInPage, isSignInPage, signsInThroughGoogle, type HandOff } from "../personas/google.js";
import { readSecret } from "../personas/secrets.js";
import { allowedOrigins, findAccount, loadManifest, normalizeOrigin, originAllowed } from "../personas/manifest.js";
import { vaultKey } from "../personas/vault.js";
import type { DaemonStatus } from "./status.js";
import {
  CDP_SERVER_ERROR,
  decideInbound,
  decideOutbound,
  filterTargetInfos,
  type CdpCommand,
} from "./router.js";

export const DEFAULT_PERSONA = "default";

export type DaemonOptions = {
  port: number;
  host: string;
  userDataDir: string;
  /** Where persona directories live. Omit and the daemon runs with the default persona only. */
  personasDir?: string;
  configDir?: string;
  chromePath?: string;
  headless?: boolean;
  ownership?: Partial<OwnershipOptions>;
  /** Injected in tests so reaping can be driven without waiting on wall-clock time. */
  now?: () => number;
  sweepIntervalMs?: number;
  /** Operational notes: Chrome going away, the relaunch that follows. Silent by default. */
  log?: (line: string) => void;
  /**
   * Chrome exited on its own and every relaunch failed. The daemon is still listening but
   * can serve nobody; the caller decides whether to exit. Left out, it just stays up.
   */
  onChromeLost?: (error: Error) => void;
  /** Pauses between relaunch attempts, overridable so a test need not wait. */
  relaunchDelaysMs?: number[];
  /**
   * How often every live persona is saved, in ms; 0 turns it off. Saving only when an agent
   * disconnected lost whatever a site renewed in between — and Google replaces its session
   * cookies while they are in use, so a jar that old is refused when it is replayed.
   */
  saveIntervalMs?: number;
};

type ClientConn = {
  id: string;
  ownerId: OwnerId;
  persona: string;
  ws: WebSocket;
  /** Clients that asked Chrome to pause new targets until they say go. */
  waitsForDebugger: boolean;
  /** Commands that arrived before the persona's browser context existed. */
  pending: string[];
  contextReady: boolean;
};

type Inflight = {
  ownerId: OwnerId;
  connId: string;
  clientId: number;
  method: string;
  params: Record<string, unknown>;
};

/** What "is this persona signed in?" came back with, and why. Cookie values never appear. */
export type VerifyResult = {
  status: number | null;
  url: string | null;
  /** Where the probe tab actually ended up, which is the first thing to read when it failed. */
  landedAt: string | null;
  signedIn: boolean;
  reason: string | null;
  /** The check could not tell: the page never loaded, or never answered. Not a sign-out. */
  inconclusive: boolean;
  /** A sign-in window for this persona is open, so its session is not saved yet. */
  loginOpen: boolean;
};

/** One of the asking agent's own tabs, and what was done with it before the window opened. */
export type ClearedTab = { url: string; outcome: "closed" | "blanked" | "left" };

export type LoginRequestResult = LoginState & { clearedTabs: ClearedTab[] };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export class BrowserPersonasDaemon {
  readonly registry: OwnershipRegistry;
  readonly options: DaemonOptions;
  #http: Server;
  #wss: WebSocketServer;
  #chrome: LaunchedChrome | null = null;
  #transport: PipeTransport | null = null;
  #clients = new Map<string, ClientConn>();
  #inflight = new Map<number, Inflight>();
  /** Proxy-originated calls (discovery, unblocking) that no client should ever see. */
  #internal = new Map<number, { ok: (result: Record<string, unknown>) => void; fail: (error: Error) => void }>();
  #nextUpstreamId = 1;
  /**
   * Only one `Target.createTarget` is ever in flight across all owners.
   *
   * Chrome 152 answers createTarget with the PAGE target's id, but first announces a
   * separate "tab" target that wraps it — a different id, with no field linking the two.
   * The only way to attribute that tab is the window it appeared in, and the window is
   * only unambiguous if one agent is creating at a time. Creating a tab is a few
   * milliseconds, so serialising it costs nothing and removes the guesswork entirely.
   */
  #creatingOwner: OwnerId | null = null;
  #createQueue: (() => void)[] = [];
  #createTimer: NodeJS.Timeout | null = null;
  #sweep: NodeJS.Timeout | null = null;
  #save: NodeJS.Timeout | null = null;
  #now: () => number;
  #personasDir!: string;
  #configDir!: string;
  #started = false;
  #stopping = false;
  #personas: PersonaManager;
  #consoleToken: string;
  #logins = new Map<string, LoginSession>();
  /** Sign-in windows on their way up, which takes seconds: the jar goes into them first. */
  #opening = new Map<string, Promise<LoginState>>();
  /** Finished logins being written and loaded. */
  #saving = new Map<string, { session: LoginSession | undefined; run: Promise<LoginState> }>();
  /**
   * The owners made for the proxy's own checks, with no client behind them. Kept by id
   * rather than told by name, so an agent cannot hide itself by choosing a similar one.
   */
  #checkOwners = new Set<OwnerId>();
  #isCheckOwner(ownerId: OwnerId | null): boolean {
    return ownerId !== null && this.#checkOwners.has(ownerId);
  }
  /** The last page outside Google's sign-in that each tab was on: where to come back to. */
  #lastAppUrl = new Map<string, string>();
  /** The Google URL each tab was last handed off at, so one sign-in opens one window. */
  #handedOff = new Map<string, string>();
  /**
   * The persona each owner chose at runtime with `use_persona`. Kept apart from the live
   * owner record because an agent may choose before its browser has connected at all —
   * chrome-devtools-mcp opens its connection lazily, on the first browser tool call.
   */
  #chosenPersona = new Map<OwnerId, string>();
  #loginWatch: NodeJS.Timeout | null = null;
  /** Sessions the proxy has taken over request interception on, for a restricted persona. */
  #intercepted = new Set<string>();

  constructor(options: DaemonOptions) {
    this.options = options;
    this.#now = options.now ?? (() => Date.now());
    this.registry = new OwnershipRegistry(options.ownership);
    this.#personasDir = options.personasDir ?? join(options.userDataDir, "..", "personas");
    this.#configDir = options.configDir ?? join(options.userDataDir, "..");
    this.#personas = new PersonaManager(
      this.#personasDir,
      this.#configDir,
      {
        call: (method, params, sessionId, timeoutMs) => this.#callUpstream(method, params ?? {}, sessionId, timeoutMs),
        openTabs: (browserContextId) => this.#openTabs(browserContextId),
      },
    );
    this.#consoleToken = loadOrCreateToken(join(this.#configDir, "run", "console.token"));
    // A handler that rejects must answer the request, never the process: Node exits on an
    // unhandled rejection, and `/json/version` rejects whenever Chrome is not there.
    this.#http = createServer((req, res) => {
      this.#onHttp(req, res).catch((err: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.writeHead(502, { "content-type": "application/json; charset=UTF-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      });
    });
    this.#wss = new WebSocketServer({ noServer: true });
    this.#http.on("upgrade", (req, socket, head) => {
      this.#wss.handleUpgrade(req, socket as never, head, (ws) => this.#onClient(ws, req));
    });
  }

  get personas(): PersonaManager {
    return this.#personas;
  }

  /** The running Chrome's pid, or null between browsers. */
  get chromePid(): number | null {
    return this.#chrome?.process.pid ?? null;
  }

  #headless = true;

  /** Whether the running Chrome is headless. The saved setting may differ until a relaunch. */
  get headless(): boolean {
    return this.#headless;
  }

  async #launchBrowser(): Promise<void> {
    const chrome = launchChrome({
      chromePath: this.options.chromePath,
      headless: this.#headless,
      userDataDir: this.options.userDataDir,
    });
    this.#chrome = chrome;
    this.#transport = chrome.transport;
    chrome.transport.on("message", (msg: Record<string, unknown>) => this.#onUpstream(msg));
    // Only the CURRENT browser going away means anything; the one replaced by a relaunch
    // closing a moment later must not tear down the connections made to its successor.
    chrome.transport.on("close", () => {
      if (this.#chrome === chrome) void this.#onChromeExited();
    });

    // The proxy keeps its own view of every target, independent of what any client asks
    // for. Without this a human's pre-existing tabs would be invisible to the registry
    // and the first agent to connect would inherit them.
    // It is also the first thing Chrome is asked, so its deadline covers Chrome starting up,
    // which on a cold or busy machine takes longer than any later answer should.
    await this.#callUpstream("Target.setDiscoverTargets", { discover: true }, undefined, 45_000);

    // Only the personas in use get a context: the ones live before a relaunch, and the
    // ones connected agents are on. Creating every persona up front loaded fifteen logins
    // nobody asked for — in a headed browser, a burst of tabs each time Chrome started.
    const wanted = new Set([...this.#relaunchPersonas, ...[...this.#clients.values()].map((c) => c.persona)]);
    this.#relaunchPersonas = [];
    for (const name of wanted) {
      await this.#personas.ensure(name).catch(() => undefined);
    }
  }

  /** Personas that had a context in the browser a relaunch replaced. */
  #relaunchPersonas: string[] = [];

  /** The pages agents have open in a context, each with a session already attached. */
  #openTabs(browserContextId: string | undefined): OpenTab[] {
    const out: OpenTab[] = [];
    for (const target of this.registry.targets()) {
      if (target.type !== "page" || target.browserContextId !== browserContextId) continue;
      const sessionId = this.registry.sessionsOf(target.targetId)[0];
      if (sessionId) out.push({ url: target.url, sessionId });
    }
    return out;
  }

  /**
   * Relaunch Chrome, headless or with a window.
   *
   * Chrome cannot change mode while it runs, so this replaces the browser: jars are saved
   * first, every connected agent is told its browser closed (their tabs cannot survive),
   * and the new browser comes up with each persona's context and login restored. Each
   * agent's persona choice is kept, so its next page lands where it was.
   */
  async restartBrowser(headless: boolean): Promise<{ headless: boolean; disconnected: string[] }> {
    const disconnected = [...new Set([...this.#clients.values()].map((c) => c.ownerId))];
    await this.#personas.persistAll().catch(() => undefined);

    const old = this.#dropBrowser();
    this.#headless = headless;
    old?.kill();
    await Promise.race([old?.exited() ?? Promise.resolve(), new Promise((r) => setTimeout(r, 5_000))]);
    await this.#launchBrowser();
    return { headless, disconnected };
  }

  /**
   * Forget the current browser. Every client is told, every pending proxy call fails now
   * rather than at its deadline, and every target and context is gone with the process.
   */
  #dropBrowser(): LaunchedChrome | null {
    const old = this.#chrome;
    this.#chrome = null;
    this.#transport = null;
    this.#onChromeGone();
    this.#intercepted.clear();
    this.#lastAppUrl.clear();
    this.#handedOff.clear();
    this.#inflight.clear();
    for (const call of this.#internal.values()) call.fail(new Error("Chrome exited"));
    this.#internal.clear();
    this.#createQueue = [];
    this.#endCreate();
    this.registry.resetTargets();
    this.#relaunchPersonas = this.#personas.resetContexts();
    return old;
  }

  /**
   * Chrome went away on its own: a window closed, a crash, a kill from outside.
   *
   * Before this, the daemon kept its port and answered nothing. Every call from an agent
   * waited out a 15-second deadline, and the first `/json/version` crashed the process.
   * Now the browser is relaunched with each persona's context restored, so the next
   * agent to connect finds a working one. A relaunch that keeps failing is reported, once.
   */
  async #onChromeExited(): Promise<void> {
    if (this.#stopping || !this.#started) return;
    this.#dropBrowser();
    this.options.log?.("Chrome exited; relaunching");
    const delays = this.options.relaunchDelaysMs ?? [0, 2_000, 5_000];
    let last: Error = new Error("Chrome exited");
    for (const delay of delays) {
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      if (this.#stopping) return;
      try {
        await this.#launchBrowser();
        this.options.log?.("Chrome is back");
        return;
      } catch (err) {
        last = err instanceof Error ? err : new Error(String(err));
        this.options.log?.(`relaunch failed: ${last.message}`);
        this.#dropBrowser();
      }
    }
    this.options.onChromeLost?.(last);
  }

  /** The console link, token and all. Printed by `start`, never logged elsewhere. */
  consoleUrl(): string {
    return `http://${this.options.host}:${this.port}/?t=${this.#consoleToken}`;
  }

  // ---- login sessions -----------------------------------------------------

  /**
   * `origin` picks which of the persona's websites to sign in to; the first, by default.
   * `plain` opens a Chrome with nothing attached, for sites that sign in through Google.
   */
  async startLogin(persona: string, origin?: string, plain = false, startUrl?: string): Promise<LoginState> {
    // One at a time: two starts at once each opened a window, and only the second was watched.
    while (this.#opening.has(persona)) await this.#opening.get(persona)!.catch(() => undefined);
    const run = this.#openLogin(persona, origin, plain, startUrl).finally(() => this.#opening.delete(persona));
    this.#opening.set(persona, run);
    return run;
  }

  /**
   * A login an agent asked a person for. The agent's own tabs on that sign-in go first: in
   * a visible Chrome the person saw two windows asking the same thing (12/23), and only
   * the one opened here saves the session.
   */
  async requestLogin(
    persona: string,
    request: { origin?: string; plain?: boolean; owner?: string } = {},
  ): Promise<LoginRequestResult> {
    // Refused before anything is closed, not after.
    this.#loginAccount(persona, request.origin);
    const clearedTabs = request.owner ? await this.#clearSignInTabs(request.owner, persona) : [];
    try {
      return { ...(await this.startLogin(persona, request.origin, request.plain ?? false)), clearedTabs };
    } catch (err) {
      const gone = clearedTabs.filter((t) => t.outcome !== "left").map((t) => t.url.replace(/[?#].*$/, ""));
      if (gone.length === 0) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`${reason} No sign-in window opened, but your own tabs were already closed for it: ${gone.join(", ")}.`);
    }
  }

  /**
   * Put away one agent's pages that a person could mistake for the sign-in window: those in
   * this persona's context, on its websites or on a sign-in page. Closed, or sent to
   * about:blank when Chrome will not close them; one that will do neither is reported.
   */
  async #clearSignInTabs(ownerId: OwnerId, persona: string): Promise<ClearedTab[]> {
    const manifest = loadManifest(this.#personasDir, persona);
    const allowed = manifest ? allowedOrigins(manifest) : [];
    const tabs = this.registry
      .targetsOf(ownerId)
      .filter((t) => t.type === "page" && this.#personas.personaOfContext(t.browserContextId) === persona)
      .filter((t) => originAllowed(allowed, t.url) || isSignInPage(t.url));
    const happens = async (done: () => boolean): Promise<boolean> => {
      for (const deadline = Date.now() + 2_000; Date.now() < deadline; await sleep(50)) if (done()) return true;
      return done();
    };
    return Promise.all(
      tabs.map(async ({ targetId, url }): Promise<ClearedTab> => {
        await this.#callUpstream("Target.closeTarget", { targetId }, undefined, 3_000).catch(() => undefined);
        // Chrome's word that it is gone, not its answer to the request.
        if (await happens(() => !this.registry.target(targetId))) return { url, outcome: "closed" };
        const session = this.registry.sessionsOf(targetId)[0];
        if (session) {
          await this.#callUpstream("Page.navigate", { url: "about:blank" }, session, 3_000).catch(() => undefined);
          if (await happens(() => this.registry.target(targetId)?.url === "about:blank")) return { url, outcome: "blanked" };
        }
        return { url, outcome: "left" };
      }),
    );
  }

  /** The website to sign in to, or an error naming what is missing. */
  #loginAccount(persona: string, origin?: string) {
    const manifest = loadManifest(this.#personasDir, persona);
    const account = origin && manifest ? findAccount(manifest, origin) : manifest?.accounts?.[0];
    if (!account?.origin) {
      throw new Error(
        origin
          ? `Persona "${persona}" has no website at ${origin}.`
          : `Persona "${persona}" has no website to log in to.`,
      );
    }
    return { manifest, account };
  }

  async #openLogin(persona: string, origin: string | undefined, plain: boolean, startUrl?: string): Promise<LoginState> {
    await this.#logins.get(persona)?.close().catch(() => undefined);
    // A finished login still being loaded comes first, or finishing this one would be answered
    // with that one's result.
    await this.#saving.get(persona)?.run.catch(() => undefined);
    const { manifest, account } = this.#loginAccount(persona, origin);
    const password = readSecret(this.#personasDir, persona, vaultKey(this.#configDir));
    // A site that signs in through Google gets the plain window from the start; the watched
    // one would only be refused.
    const usePlain = plain || signsInThroughGoogle(manifest, account.origin);
    const session = await LoginSession.start({
      personasDir: this.#personasDir,
      configDir: this.#configDir,
      persona,
      url: startUrl && normalizeOrigin(startUrl) === normalizeOrigin(account.origin) ? startUrl : account.origin,
      probe: account.probe,
      ...(usePlain ? { plain: true } : {}),
      ...(password && account.username
        ? { autofill: { email: account.username, password } }
        : {}),
    });
    this.#logins.set(persona, session);
    this.#watchLogins();
    return session.state();
  }

  async loginStates(): Promise<LoginState[]> {
    return Promise.all([...this.#logins.values()].map((s) => s.state()));
  }

  /**
   * Watch every login in progress and save it as soon as it settles.
   *
   * Run by the daemon rather than by the console, so a sign-in started from the terminal
   * finishes by itself too — and so closing the console tab mid-login does not strand a
   * browser waiting for a click nobody is going to make.
   */
  #watchLogins(): void {
    if (this.#loginWatch) return;
    this.#loginWatch = setInterval(() => {
      void (async () => {
        if (this.#logins.size === 0) {
          if (this.#loginWatch) clearInterval(this.#loginWatch);
          this.#loginWatch = null;
          return;
        }
        for (const [persona, session] of [...this.#logins]) {
          const state = await session.state().catch(() => undefined);
          if (state?.needsPlain) {
            // The watched window reached Google, which will refuse it. Swap it for a plain one.
            this.options.log?.(`login for ${persona} goes through Google; reopening it as a plain window`);
            await this.cancelLogin(persona);
            await this.startLogin(persona, normalizeOrigin(session.url), true, session.url).catch((err: unknown) =>
              this.options.log?.(`plain login for ${persona} failed: ${err instanceof Error ? err.message : String(err)}`),
            );
            continue;
          }
          if (session.settled) await this.finishLogin(persona).catch(() => undefined);
        }
      })();
    }, 1_500);
    this.#loginWatch.unref?.();
  }

  /**
   * "Is this persona still signed in?" answered by the application, from inside the
   * persona's own browser context — the only place its cookies exist.
   *
   * A sign-in the person has just finished is saved a few seconds after their window
   * closes. A check in that gap read the old session and said "not signed in" about a
   * persona that was (agent-gmail, 12/23: checked at 15:29:41, saved at 15:29:46), so a
   * login being saved is waited for, and one that finishes during the check is checked again.
   */
  async verifyPersona(persona: string): Promise<VerifyResult> {
    const manifest = loadManifest(this.#personasDir, persona);
    const account = (manifest?.accounts ?? []).find((a) => a.probe);
    if (!account?.probe) {
      return { status: null, url: null, landedAt: null, signedIn: false, reason: "no probe path", inconclusive: true, loginOpen: false };
    }
    const url = new URL(account.probe, account.origin).toString();
    await this.#loginSaved(persona);
    const pending = this.#logins.get(persona);
    let result = await this.#check(persona, account.origin, url);
    if (!result.signedIn && pending && (pending.settled || this.#logins.get(persona) !== pending)) {
      await this.#loginSaved(persona);
      result = await this.#check(persona, account.origin, url);
    }
    const loginOpen = this.#logins.has(persona) || this.#opening.has(persona);
    if (loginOpen && !result.signedIn) {
      // In the reason itself, so an agent whose registry predates `loginOpen` reads it too.
      result.reason =
        `its sign-in window is still open on this machine, and the session is saved only once that closes ` +
        `(this check: ${result.reason ?? "unknown"}). Wait for the person to finish. Do not call request_login ` +
        `again; it would replace the window they are using`;
    }
    return { ...result, loginOpen };
  }

  /** Wait for a login the person has finished to be saved and loaded. One still open is not waited for. */
  async #loginSaved(persona: string): Promise<void> {
    if (!this.#saving.has(persona) && !this.#logins.get(persona)?.settled) return;
    await within(15_000, this.finishLogin(persona)).catch(() => undefined);
  }

  /** One look: open a tab on the probe URL, read where it landed and what it returned, close it. */
  async #check(persona: string, accountOrigin: string, url: string): Promise<Omit<VerifyResult, "loginOpen">> {
    const origin = normalizeOrigin(accountOrigin);
    const unknown = (reason: string, landedAt: string | null = null) => ({
      status: null,
      url,
      landedAt,
      signedIn: false,
      reason,
      inconclusive: true,
    });
    // The proxy's own tab, never an agent's: a synthetic owner keeps it out of every
    // client's list_pages. One owner per check, because an owner carries a persona: shared,
    // the last check to start put its persona's fence on the others' tabs, and the first to
    // finish took their ownership away.
    const owner = `__verify:${randomUUID()}`;
    this.#checkOwners.add(owner);
    let targetId: string | null = null;
    try {
      const ctx = await this.#personas.ensure(persona).catch(() => undefined);
      this.registry.connectOwner(owner, persona, this.#now());
      // The tab opens ON the probe URL, not on about:blank. A fetch from a blank page to the
      // app is cross-origin and CORS refuses it — which reads as "the probe failed" when the
      // truth was "we asked from the wrong place". From the app's own origin the fetch is
      // same-origin and carries the persona's cookies. In the background, because the shared
      // Chrome may be on a person's screen.
      targetId = await this.#createCheckTab(owner, {
        url,
        background: true,
        ...(ctx?.browserContextId ? { browserContextId: ctx.browserContextId } : {}),
      });
      if (!targetId) return unknown("could not open a tab");
      const attached = await this.#callUpstream("Target.attachToTarget", { targetId, flatten: true });
      const sessionId = typeof attached["sessionId"] === "string" ? (attached["sessionId"] as string) : null;
      if (!sessionId) return unknown("could not attach to the tab");

      // Where the tab ended up decides first: on another origin — the identity provider —
      // the persona is signed out, whatever that page returns. On the app's own origin the
      // probe is fetched again from there, same-origin, and the app's answer is the verdict.
      const read = async () => {
        const result = await this.#callUpstream(
          "Runtime.evaluate",
          {
            expression: `(async () => {
              const landedAt = location.href;
              if (location.origin !== ${JSON.stringify(origin)}) return { landedAt, status: null };
              if (location.pathname.startsWith("/login")) return { landedAt, status: 401 };
              try {
                const r = await fetch(${JSON.stringify(url)}, { credentials: "include", redirect: "follow" });
                const bounced = new URL(r.url).origin !== location.origin || new URL(r.url).pathname.startsWith("/login");
                return { landedAt, status: bounced ? 401 : r.status };
              } catch (e) { return { landedAt, status: null, error: String(e) }; }
            })()`,
            awaitPromise: true,
            returnByValue: true,
          },
          sessionId,
        );
        return (result["result"] as { value?: { landedAt?: string; status?: number | null; error?: string } } | undefined)?.value;
      };
      if (!(await this.#pageSettled(sessionId, 15_000))) return unknown("the page did not start loading within 15s");
      // A page that moves on while it is being read takes the answer with it; read the next one.
      const value = await read().catch(async () => {
        await this.#pageSettled(sessionId, 5_000);
        return read();
      });

      const landedAt = typeof value?.landedAt === "string" ? value.landedAt : null;
      const status = typeof value?.status === "number" ? value.status : null;
      if (status !== null) {
        const signedIn = status >= 200 && status < 300;
        return { status, url, landedAt, signedIn, reason: signedIn ? null : `the app answered ${status}`, inconclusive: false };
      }
      if (!landedAt || !/^https?:/.test(landedAt)) return unknown("the page did not load", landedAt);
      if (normalizeOrigin(landedAt) !== origin) {
        return { status, url, landedAt, signedIn: false, reason: `the tab was sent to ${normalizeOrigin(landedAt)}`, inconclusive: false };
      }
      return unknown(value?.error ?? "the probe could not be read", landedAt);
    } catch (err) {
      return unknown(err instanceof Error ? err.message : String(err));
    } finally {
      if (targetId) {
        await this.#callUpstream("Target.closeTarget", { targetId }).catch(() => undefined);
        this.registry.removeTarget(targetId);
      }
      this.registry.forgetOwner(owner);
      this.#checkOwners.delete(owner);
    }
  }

  /** Create a check's tab in its own turn, so no agent creating one at that moment is given it. */
  async #createCheckTab(owner: OwnerId, params: Record<string, unknown>): Promise<string | null> {
    let gaveUp = false;
    const created = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#startCreate(owner, () => {
        if (gaveUp) return this.#endCreate();
        // Shorter than the create window's own limit, so it is this turn that is ended here.
        this.#callUpstream("Target.createTarget", params, undefined, 9_000)
          .then(resolve, reject)
          .finally(() => this.#endCreate());
      });
    });
    const result = await within(20_000, created).catch((err: unknown) => {
      gaveUp = true;
      // Chrome may still answer; nobody else would ever close that tab.
      void created
        .then((late) => this.#callUpstream("Target.closeTarget", { targetId: late["targetId"] }))
        .catch(() => undefined);
      throw err;
    });
    const targetId = typeof result["targetId"] === "string" ? (result["targetId"] as string) : null;
    if (targetId) {
      this.registry.claim(targetId, owner, this.#now());
      for (const held of this.registry.releaseHeld(targetId)) this.#deliver(owner, held);
    }
    return targetId;
  }

  /**
   * Wait until a tab has left the blank page it starts from, loaded, and stayed put.
   *
   * A new tab is a finished about:blank until the site's first byte arrives. Waiting for
   * "the document is complete" was therefore over at once, and any site slower than the
   * pause after it was read as about:blank and called signed out. A signed-out app often
   * leaves for its identity provider by script, so an address counts once it has held for a
   * moment. False when nothing loaded in time.
   */
  async #pageSettled(sessionId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let held: string | null = null;
    let started = false;
    while (Date.now() < deadline) {
      const result = await this.#callUpstream(
        "Runtime.evaluate",
        { expression: "({ href: location.href, ready: document.readyState })", returnByValue: true },
        sessionId,
        5_000,
      ).catch(() => null);
      const at = (result?.["result"] as { value?: { href: string; ready: string } } | undefined)?.value;
      if (at && !at.href.startsWith("about:")) started = true;
      const loaded = at && at.ready === "complete" && !at.href.startsWith("about:") ? at.href : null;
      if (loaded && loaded === held) return true;
      held = loaded;
      await sleep(loaded ? 750 : 100);
    }
    return started;
  }

  /**
   * Switch an owner to another persona, mid-session.
   *
   * One chrome-devtools-mcp per persona meant a Node process and 29 more tools per
   * identity in every session — the multiplication this project exists to remove — and it
   * made the agent choose an identity by server name before it knew anything. Now the
   * agent chooses at runtime. Tabs opened from here on land in the new persona's browser
   * context; tabs already open stay where they are, so nothing moves under the agent.
   */
  async usePersona(
    ownerId: OwnerId,
    persona: string,
  ): Promise<{ ok: true; persona: string; previous: string; sharedWith: string[] } | { ok: false; reason: string }> {
    if (persona !== DEFAULT_PERSONA && !loadManifest(this.#personasDir, persona)) {
      const names = this.#personas.names();
      return {
        ok: false,
        reason: `No persona named "${persona}". Available: ${names.length ? names.join(", ") : "none yet"}.`,
      };
    }
    const owner = this.registry.owner(ownerId);
    const previous = owner?.persona ?? this.#chosenPersona.get(ownerId) ?? DEFAULT_PERSONA;
    if (previous !== persona) {
      const lease = this.#personas.claimLease(persona, ownerId);
      if (!lease.ok) {
        return { ok: false, reason: `"${persona}" is exclusive and held by ${lease.heldBy}. Pick another or wait.` };
      }
      this.#personas.releaseLease(previous, ownerId);
    }
    await this.#personas.ensure(persona).catch(() => undefined);
    this.#chosenPersona.set(ownerId, persona);
    if (owner) owner.persona = persona;
    const sharedWith = this.registry
      .holdersOf(persona)
      .map((o) => o.id)
      .filter((id) => id !== ownerId && !this.#isCheckOwner(id));
    return { ok: true, persona, previous, sharedWith };
  }

  /** Let the human keep the window open and save by hand. */
  holdLogin(persona: string): boolean {
    const session = this.#logins.get(persona);
    if (!session) return false;
    session.holdOpen();
    return true;
  }

  async autofillLogin(persona: string): Promise<boolean> {
    return (await this.#logins.get(persona)?.autofill()) ?? false;
  }

  /** Save a login and load it. A second caller while that runs waits for the same one. */
  finishLogin(persona: string): Promise<LoginState> {
    const session = this.#logins.get(persona);
    const saving = this.#saving.get(persona);
    // Only the same login's save: a newer window for this persona has its own to do.
    if (saving && (!session || saving.session === session)) return saving.run;
    const run = this.#finishLogin(persona).finally(() => {
      if (this.#saving.get(persona)?.run === run) this.#saving.delete(persona);
    });
    this.#saving.set(persona, { session, run });
    return run;
  }

  async #finishLogin(persona: string): Promise<LoginState> {
    const session = this.#logins.get(persona);
    if (!session) throw new Error(`No login in progress for "${persona}".`);
    await session.finish();
    const state = await session.state();
    if (this.#logins.get(persona) === session) this.#logins.delete(persona);
    // The daemon's own context picks up the new jar without a restart.
    await this.#personas.ensure(persona).catch(() => undefined);
    await this.#personas.restore(persona).catch(() => undefined);
    return state;
  }

  async cancelLogin(persona: string): Promise<void> {
    const session = this.#logins.get(persona);
    if (!session) return;
    this.#logins.delete(persona);
    await session.close().catch(() => undefined);
  }

  get port(): number {
    const addr = this.#http.address();
    return typeof addr === "object" && addr ? addr.port : this.options.port;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#headless = this.options.headless !== false;
    await this.#launchBrowser();

    await new Promise<void>((resolve) => {
      this.#http.listen(this.options.port, this.options.host, resolve);
    });

    const interval = this.options.sweepIntervalMs ?? 5_000;
    if (interval > 0) {
      this.#sweep = setInterval(() => this.sweep(), interval);
      this.#sweep.unref();
    }
    const saveEvery = this.options.saveIntervalMs ?? 60_000;
    if (saveEvery > 0) {
      let saving = false;
      this.#save = setInterval(() => {
        if (saving || !this.#chrome) return;
        saving = true;
        void this.#personas
          .persistAll()
          .catch(() => undefined)
          .finally(() => {
            saving = false;
          });
      }, saveEvery);
      this.#save.unref();
    }
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#sweep) clearInterval(this.#sweep);
    if (this.#save) clearInterval(this.#save);
    // Bounded, step by step. Saving the jars matters most, so it goes first, but nothing
    // here may hold the process hostage: a client that never answers a close frame, a
    // browser that never answers a CDP call, a console tab keeping a connection alive.
    const within = <T>(ms: number, work: Promise<T>): Promise<T | undefined> =>
      Promise.race([work, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms).unref?.())]);

    if (this.#loginWatch) clearInterval(this.#loginWatch);
    this.#loginWatch = null;
    for (const session of this.#logins.values()) await within(5_000, session.close().catch(() => undefined));
    this.#logins.clear();
    await within(20_000, this.#personas.persistAll().catch(() => undefined));

    for (const client of this.#clients.values()) client.ws.close(1001, "daemon stopping");
    await within(1_000, Promise.resolve());
    for (const client of this.#clients.values()) client.ws.terminate();
    this.#clients.clear();
    await within(2_000, new Promise<void>((resolve) => this.#wss.close(() => resolve())));
    this.#http.closeAllConnections?.();
    await within(2_000, new Promise<void>((resolve) => this.#http.close(() => resolve())));
    this.#chrome?.kill();
    await within(5_000, this.#chrome?.exited() ?? Promise.resolve());
    this.#started = false;
    this.#stopping = false;
  }


  // ---- upstream -----------------------------------------------------------

  /**
   * A proxy-originated call. `sessionId` matters more than it looks: anything that has to
   * run INSIDE a page — reading or writing that page's web storage — is meaningless
   * without it, and dropping it silently sends the command to the browser instead, where
   * it succeeds and does nothing.
   */
  #callUpstream(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    // Every proxy-originated call has a deadline. Without one, a Chrome that stops
    // answering — a headed window mid-dialog, a crashed renderer — leaves the caller
    // waiting forever, and `stop` was one of those callers: the daemon could not exit.
    return new Promise((resolve, reject) => {
      const id = this.#nextUpstreamId++;
      const timer = setTimeout(() => {
        this.#internal.delete(id);
        reject(new Error(`${method} got no answer from Chrome within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      if (!this.#transport || this.#transport.closed) {
        clearTimeout(timer);
        reject(new Error(`${method}: Chrome is not running`));
        return;
      }
      this.#internal.set(id, {
        ok: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        fail: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      const frame: Record<string, unknown> = { id, method, params };
      if (sessionId) frame["sessionId"] = sessionId;
      this.#transport.send(frame);
    });
  }

  #sendUpstreamOnSession(method: string, sessionId: string, params: Record<string, unknown> = {}): void {
    const id = this.#nextUpstreamId++;
    this.#internal.set(id, { ok: () => {}, fail: () => {} });
    this.#transport?.send({ id, method, params, sessionId });
  }

  #onUpstream(msg: Record<string, unknown>): void {
    const now = this.#now();
    if (process.env["BP_TRACE"]) console.error("  chrome→", JSON.stringify(msg).slice(0, 220));
    this.#expireClaims(now);
    const id = typeof msg["id"] === "number" ? (msg["id"] as number) : null;

    if (id !== null) {
      const internal = this.#internal.get(id);
      if (internal) {
        this.#internal.delete(id);
        // An error is an error. Answering it as an empty success is how a restore whose
        // setCookies Chrome refused looked finished, leaving a cleared context to be saved.
        const error = msg["error"] as { message?: string } | undefined;
        if (error) internal.fail(new Error(error.message ?? "CDP error"));
        else internal.ok((msg["result"] as Record<string, unknown>) ?? {});
        return;
      }
      const pending = this.#inflight.get(id);
      if (!pending) return;
      this.#inflight.delete(id);
      this.#completeResponse(pending, msg, now);
      return;
    }

    this.#routeEvent(msg, now);
  }

  #completeResponse(pending: Inflight, msg: Record<string, unknown>, now: number): void {
    const client = this.#clients.get(pending.connId);
    const result = (msg["result"] as Record<string, unknown>) ?? null;

    if (pending.method === "Target.createTarget") {
      const targetId = result?.["targetId"];
      if (typeof targetId === "string") {
        this.registry.claim(targetId, pending.ownerId, now);
        // Chrome announced this tab before it told the creator its id. Those held frames
        // are the creator's alone; release them now, ahead of the response, which is the
        // order a client talking straight to Chrome would have seen.
        for (const held of this.registry.releaseHeld(targetId)) {
          this.#deliver(pending.ownerId, held);
        }
      }
      this.#endCreate();
    }

    if (result && pending.method === "Target.getTargets" && Array.isArray(result["targetInfos"])) {
      result["targetInfos"] = filterTargetInfos(
        this.registry,
        pending.ownerId,
        result["targetInfos"] as unknown[],
      );
    }

    if (result && pending.method === "Target.attachToTarget") {
      const sessionId = result["sessionId"];
      const targetId = pending.params["targetId"];
      if (typeof sessionId === "string" && typeof targetId === "string") {
        this.registry.bindSession(pending.ownerId, sessionId, targetId);
      }
    }

    if (!client) return;
    const out: Record<string, unknown> = { id: pending.clientId };
    if (msg["error"] !== undefined) out["error"] = msg["error"];
    else out["result"] = result ?? {};
    if (msg["sessionId"] !== undefined) out["sessionId"] = msg["sessionId"];
    this.#sendTo(client, out);
  }

  /**
   * Held frames whose claim window closed belonged to a human. Drop them — but first
   * release any renderer they left paused, or that tab is frozen for the browser's life.
   */
  #expireClaims(now: number): void {
    for (const targetId of this.registry.expireClaims(now)) {
      for (const held of this.registry.releaseHeld(targetId)) {
        const params = (held["params"] as Record<string, unknown>) ?? {};
        if (held["method"] === "Target.attachedToTarget" && params["waitingForDebugger"] === true) {
          const sessionId = params["sessionId"];
          if (typeof sessionId === "string") {
            this.#sendUpstreamOnSession("Runtime.runIfWaitingForDebugger", sessionId);
          }
        }
      }
    }
  }

  /** Per-persona chain of jar reloads, so creates keep their order across the await. */
  #jarSync = new Map<string, Promise<void>>();

  #startCreate(ownerId: OwnerId, send: () => void): void {
    const begin = (): void => {
      this.#creatingOwner = ownerId;
      if (this.#createTimer) clearTimeout(this.#createTimer);
      // A create that never answers must not wedge every other agent's tabs.
      this.#createTimer = setTimeout(() => this.#endCreate(), 10_000);
      this.#createTimer.unref?.();
      send();
    };
    if (this.#creatingOwner === null) begin();
    else this.#createQueue.push(begin);
  }

  #endCreate(): void {
    if (this.#createTimer) {
      clearTimeout(this.#createTimer);
      this.#createTimer = null;
    }
    this.#creatingOwner = null;
    const next = this.#createQueue.shift();
    if (next) next();
  }

  #personaOf(ownerId: OwnerId): string | null {
    return this.registry.owner(ownerId)?.persona ?? null;
  }

  /**
   * Take over requests on one page session.
   *
   * `Fetch` is paused at the Request stage so the method, URL and body are all visible
   * before anything leaves Chrome, and service workers are bypassed because requests they
   * issue never surface as `Fetch.requestPaused` and would otherwise walk straight past
   * the policy.
   */
  #beginInterception(sessionId: string): void {
    if (this.#intercepted.has(sessionId)) return;
    this.#intercepted.add(sessionId);
    this.#sendUpstreamOnSession("Network.setBypassServiceWorker", sessionId, { bypass: true });
    this.#sendUpstreamOnSession("Fetch.enable", sessionId, {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
  }

  #handleInterceptedRequest(sessionId: string, params: Record<string, unknown>): void {
    const requestId = params["requestId"];
    const request = (params["request"] as Record<string, unknown>) ?? {};
    if (typeof requestId !== "string") return;

    const url = String(request["url"] ?? "");
    const httpMethod = String(request["method"] ?? "GET");
    const body = typeof request["postData"] === "string" ? (request["postData"] as string) : undefined;
    const isNavigation = String(params["resourceType"] ?? "") === "Document";

    const ownerId = this.registry.ownerOfSession(sessionId);
    const persona = ownerId ? this.#personaOf(ownerId) : null;
    const manifest = persona ? this.#personas.manifest(persona) : null;

    const verdict = checkRequest(manifest, {
      method: httpMethod,
      url,
      body,
      isNavigation,
      headers: (request["headers"] as Record<string, string>) ?? {},
    });
    // Google would refuse this sign-in in this browser: its own sign-in pages, or any of
    // its accounts pages when the persona's fence does not reach Google, since then the
    // sign-in cannot even start here. Answer the tab with what to do instead, and open a
    // window Google will accept for the person at the keyboard; that window is unfenced,
    // and the Google origin it passes through is learned for next time.
    // Never for a check: nobody asked for a window, and landing on Google is its answer.
    if (isNavigation && persona && !this.#isCheckOwner(ownerId) && (isGoogleSignInPage(url) || (!verdict.allowed && isGoogleAccountsUrl(url)))) {
      const targetId = this.registry.targetOfSession(sessionId);
      if (targetId) this.#handedOff.set(targetId, url);
      void this.#handOffGoogle(persona, targetId).then((handOff) => {
        const html = googleSignInPage(persona, handOff, targetId ? (this.#lastAppUrl.get(targetId) ?? null) : null);
        this.#sendUpstreamOnSession("Fetch.fulfillRequest", sessionId, {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "content-type", value: "text/html; charset=utf-8" },
            { name: "x-blocked-by", value: "browser-personas" },
          ],
          body: Buffer.from(html, "utf8").toString("base64"),
        });
      });
      return;
    }

    if (verdict.allowed) {
      const extra = policyHeaders(manifest);
      const headers = Object.entries({
        ...Object.fromEntries(
          Object.entries((request["headers"] as Record<string, string>) ?? {}).map(([k, v]) => [k, String(v)]),
        ),
        ...extra,
      }).map(([name, value]) => ({ name, value }));
      this.#sendUpstreamOnSession("Fetch.continueRequest", sessionId, {
        requestId,
        ...(Object.keys(extra).length > 0 ? { headers } : {}),
      });
      return;
    }

    // Answered, not failed. A network error reads to an agent as a flaky site; a 403 whose
    // body names the policy tells it exactly why, and it stops retrying.
    const payload = blockedBody(verdict.reason ?? "refused by policy");
    this.#sendUpstreamOnSession("Fetch.fulfillRequest", sessionId, {
      requestId,
      responseCode: 403,
      responseHeaders: [
        { name: "content-type", value: "application/json" },
        { name: "x-blocked-by", value: "browser-personas" },
      ],
      body: Buffer.from(payload, "utf8").toString("base64"),
    });
  }

  /**
   * Open a plain sign-in window for a persona whose agent just met Google's sign-in, unless
   * one is already open. Picks the website the tab came from, so the window starts where
   * the agent was rather than on the persona's first site.
   */
  async #handOffGoogle(persona: string, targetId: string | null): Promise<HandOff> {
    if (this.#logins.has(persona) || this.#opening.has(persona)) return { kind: "running" };
    const manifest = this.#personas.manifest(persona);
    const from = targetId ? this.#lastAppUrl.get(targetId) : undefined;
    const account =
      (from ? manifest?.accounts?.find((a) => normalizeOrigin(a.origin) === normalizeOrigin(from)) : undefined) ??
      manifest?.accounts?.[0];
    try {
      await this.startLogin(persona, account?.origin, true, from);
      this.options.log?.(`${persona} met Google's sign-in; opened a plain sign-in window`);
      return { kind: "opened" };
    } catch (err) {
      return { kind: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Track where each agent page is. Google's sign-in is a single-page app, so moving from
   * the account chooser to the password page never makes a request the interceptor sees;
   * the URL change is the only sign. Reloading the page then turns it into a navigation,
   * and the interceptor answers that one.
   */
  #noticePageUrl(targetId: string, url: string, ownerId: OwnerId | null): void {
    if (!/^https?:/.test(url) || this.#isCheckOwner(ownerId)) return;
    if (!isGoogleSignInPage(url)) {
      if (new URL(url).hostname !== "accounts.google.com") this.#lastAppUrl.set(targetId, url);
      this.#handedOff.delete(targetId);
      return;
    }
    if (!ownerId || this.#handedOff.get(targetId) === url) return;
    this.#handedOff.set(targetId, url);
    const session = [...this.#intercepted].find((s) => this.registry.targetOfSession(s) === targetId);
    if (session) {
      // A plain navigation to the same URL, so the interceptor answers it like any other.
      this.#sendUpstreamOnSession("Page.navigate", session, { url });
      return;
    }
    // A persona with no restrictions is not intercepted; still open the window for it.
    const persona = this.#personaOf(ownerId);
    if (persona) void this.#handOffGoogle(persona, targetId);
  }

  #routeEvent(msg: Record<string, unknown>, now: number): void {
    const method = String(msg["method"] ?? "");
    const params = (msg["params"] as Record<string, unknown>) ?? {};

    // Keep the registry's view current before deciding anything.
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      const info = params["targetInfo"] as Record<string, unknown> | undefined;
      if (info && typeof info["targetId"] === "string") {
        const targetId = info["targetId"] as string;
        const type = String(info["type"] ?? "other");
        const record = this.registry.noteTarget(
          {
            targetId,
            type,
            url: String(info["url"] ?? ""),
            browserContextId:
              typeof info["browserContextId"] === "string" ? (info["browserContextId"] as string) : undefined,
            openerId: typeof info["openerId"] === "string" ? (info["openerId"] as string) : undefined,
          },
          now,
        );
        if (type === "page") this.#noticePageUrl(targetId, String(info["url"] ?? ""), record.ownerId);
        // The tab wrapper Chrome makes for a page an agent asked for. It appears inside
        // that agent's create window and carries no link back to the page id, so the
        // window is what attributes it.
        if (
          method === "Target.targetCreated" &&
          record.ownerId === null &&
          this.#creatingOwner !== null &&
          // A check knows its page by the id Chrome answers with, so it takes only the wrapper:
          // a page a person opens at that moment must not get the check's fence.
          (type === "tab" || (type === "page" && !this.#isCheckOwner(this.#creatingOwner)))
        ) {
          this.registry.claim(targetId, this.#creatingOwner, now);
          for (const held of this.registry.releaseHeld(targetId)) {
            this.#deliver(this.#creatingOwner, held);
          }
        }
      }
    }

    const parentSession = typeof msg["sessionId"] === "string" ? (msg["sessionId"] as string) : undefined;

    // Sessions are wired up BEFORE the routing decision, because the decision reads them.
    // Chrome attaches to a new tab before the creating client's response claims it, so a
    // session bound only at delivery time would never be bound at all, and every later
    // frame on that session would be dropped as an orphan.
    if (method === "Target.attachedToTarget") {
      const info = params["targetInfo"] as Record<string, unknown> | undefined;
      const newSession = params["sessionId"];
      const targetId = info && typeof info["targetId"] === "string" ? (info["targetId"] as string) : null;
      if (targetId && typeof newSession === "string") {
        this.registry.noteSession(newSession, targetId);
        // A nested attach (an out-of-process iframe, a worker) arrives on the page's own
        // session. Those targets belong to whoever owns the page — without this they stay
        // unowned and the page's own frames get dropped.
        if (parentSession) {
          const parentOwner = this.registry.ownerOfSession(parentSession);
          if (parentOwner && this.registry.target(targetId)?.ownerId == null) {
            this.registry.claim(targetId, parentOwner, now);
          }
        }
      }
    }

    const decision = decideOutbound(this.registry, {
      method,
      params,
      sessionId: parentSession,
    });

    if (method === "Target.attachedToTarget") {
      const newSession = params["sessionId"];
      // A renderer paused on `waitForDebuggerOnStart` that nobody is listening for would
      // hang forever, so the proxy releases it itself when the event reaches no owner.
      if (params["waitingForDebugger"] === true && decision.kind === "drop" && typeof newSession === "string") {
        this.#sendUpstreamOnSession("Runtime.runIfWaitingForDebugger", newSession);
      }
    }

    if (method === "Target.detachedFromTarget") {
      const sessionId = params["sessionId"];
      if (typeof sessionId === "string") {
        const owner = this.registry.ownerOfSession(sessionId);
        if (owner) this.registry.unbindSession(owner, sessionId);
      }
    }

    // Request interception for a restricted persona is the proxy's own business: the
    // client never asked for Fetch, so these frames must not reach it.
    if (method === "Fetch.requestPaused" && parentSession && this.#intercepted.has(parentSession)) {
      this.#handleInterceptedRequest(parentSession, params);
      return;
    }

    switch (decision.kind) {
      case "deliver":
        this.#deliver(decision.to, msg);
        break;
      case "broadcast":
        for (const client of this.#clients.values()) this.#sendTo(client, msg);
        break;
      case "hold":
        this.registry.hold(decision.targetId, msg, now);
        break;
      case "drop":
        break;
    }

    if (method === "Target.targetDestroyed" && typeof params["targetId"] === "string") {
      this.registry.removeTarget(params["targetId"] as string);
    }
  }

  #deliver(ownerId: OwnerId, msg: Record<string, unknown>): void {
    // Arming happens here rather than at the routing decision because a page's attach
    // event often arrives while its tab is still unclaimed: it is held, then released
    // straight to the owner once the claim lands. Delivery is the one point every path
    // to an owner passes through.
    if (msg["method"] === "Target.attachedToTarget") {
      const params = (msg["params"] as Record<string, unknown>) ?? {};
      const info = (params["targetInfo"] as Record<string, unknown>) ?? {};
      const type = String(info["type"] ?? "");
      const sessionId = params["sessionId"];
      const persona = this.#personaOf(ownerId);
      if (
        typeof sessionId === "string" &&
        (type === "page" || type === "iframe") &&
        persona !== null &&
        this.#personas.needsInterception(persona)
      ) {
        this.#beginInterception(sessionId);
      }
      // An agent's client resumes a tab that starts paused. A check has no client, and its
      // tab would stay on about:blank.
      if (this.#isCheckOwner(ownerId) && params["waitingForDebugger"] === true && typeof sessionId === "string") {
        this.#sendUpstreamOnSession("Runtime.runIfWaitingForDebugger", sessionId);
      }
    }
    for (const client of this.#clients.values()) {
      if (client.ownerId === ownerId) this.#sendTo(client, msg);
    }
  }

  #sendTo(client: ClientConn, msg: Record<string, unknown>): void {
    if (process.env["BP_TRACE"]) console.error(`  →${client.ownerId}`, JSON.stringify(msg).slice(0, 220));
    if (client.ws.readyState === client.ws.OPEN) client.ws.send(JSON.stringify(msg));
  }

  // ---- downstream ---------------------------------------------------------

  #onClient(ws: WebSocket, req: IncomingMessage): void {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const ownerId =
      url.searchParams.get("owner") ?? parsePathOwner(url.pathname) ?? `conn-${randomUUID().slice(0, 8)}`;
    const persona =
      this.#chosenPersona.get(ownerId) ??
      url.searchParams.get("persona") ??
      parsePathPersona(url.pathname) ??
      DEFAULT_PERSONA;
    const connId = randomUUID();
    const now = this.#now();

    // An exclusive persona is handed to one agent at a time. Refusing at connect time,
    // by name, is far kinder than letting two agents share a server-side session and
    // discover it when one of them is silently logged out.
    const lease = this.#personas.claimLease(persona, ownerId);
    if (!lease.ok) {
      ws.close(
        1008,
        `persona "${persona}" is held by ${lease.heldBy}. Pick another persona or wait for it to disconnect.`,
      );
      return;
    }

    this.registry.connectOwner(ownerId, persona, now);
    const client: ClientConn = {
      id: connId,
      ownerId,
      persona,
      ws,
      waitsForDebugger: false,
      pending: [],
      contextReady: false,
    };
    this.#clients.set(connId, client);

    // Creating a persona's browser context is a round trip to Chrome. Commands that
    // arrive first are buffered rather than answered against the wrong context — a tab
    // opened in the default context would carry the wrong login, which is the exact
    // failure this project exists to prevent.
    void this.#personas
      .ensure(persona)
      .catch(() => undefined)
      .then(() => {
        client.contextReady = true;
        const queued = client.pending.splice(0);
        for (const raw of queued) this.#onClientMessage(client, raw);
      });

    ws.on("message", (data) => {
      const raw = data.toString();
      if (!client.contextReady) client.pending.push(raw);
      else this.#onClientMessage(client, raw);
    });
    ws.on("close", () => {
      this.#clients.delete(connId);
      const stillConnected = [...this.#clients.values()].some((c) => c.ownerId === ownerId);
      if (!stillConnected) {
        this.registry.disconnectOwner(ownerId, this.#now());
        this.#personas.releaseLease(this.registry.owner(ownerId)?.persona ?? persona, ownerId);
        void this.#personas.persistAll().catch(() => undefined);
      }
    });
    ws.on("error", () => {});
  }

  #onClientMessage(client: ClientConn, raw: string): void {
    const now = this.#now();
    let command: CdpCommand;
    try {
      command = JSON.parse(raw) as CdpCommand;
    } catch {
      return;
    }
    if (typeof command.id !== "number" || typeof command.method !== "string") return;

    if (command.method === "Target.setAutoAttach" && command.params?.["waitForDebuggerOnStart"] === true) {
      client.waitsForDebugger = true;
    }

    if (process.env["BP_TRACE"]) console.error(`${client.ownerId} →chrome`, JSON.stringify(command).slice(0, 220));
    if (
      command.method === "Fetch.disable" &&
      command.sessionId &&
      this.#intercepted.has(command.sessionId)
    ) {
      // Answered as a success the client can proceed on, but never forwarded: puppeteer
      // disables Fetch on every page session during setup, and letting that through would
      // turn a persona's read-only policy off without anyone asking for it.
      this.#sendTo(client, { id: command.id, sessionId: command.sessionId, result: {} });
      return;
    }

    if (
      command.method === "Fetch.enable" &&
      command.sessionId &&
      this.#intercepted.has(command.sessionId)
    ) {
      this.#sendTo(client, {
        id: command.id,
        sessionId: command.sessionId,
        error: {
          code: CDP_SERVER_ERROR,
          message:
            `Fetch is held by browser-personas on this page: persona "${this.#personaOf(client.ownerId) ?? client.persona}" restricts ` +
            `where it may go. Use a persona without an origin allowlist or read_only setting.`,
        },
      });
      return;
    }

    const manifest = this.#personas.manifest(this.#personaOf(client.ownerId) ?? client.persona);
    const decision = decideInbound(this.registry, client.ownerId, command, now, {
      check: (url) => checkRequest(manifest, { method: "GET", url }),
    });

    // A reply to a command sent on a session MUST carry that session id back. Puppeteer
    // routes responses by session before it looks at the id, so a refusal answered at
    // browser level lands in the wrong callback map and the caller's promise never
    // settles — a refusal that reads to the agent as a hang rather than as a "no".
    const echo = (body: Record<string, unknown>): void => {
      const reply: Record<string, unknown> = { id: command.id, ...body };
      if (command.sessionId) reply["sessionId"] = command.sessionId;
      this.#sendTo(client, reply);
    };

    if (decision.kind === "refuse") {
      echo({ error: { code: decision.code, message: decision.message } });
      return;
    }
    if (decision.kind === "respond") {
      echo({ result: decision.result });
      return;
    }

    const upstreamId = this.#nextUpstreamId++;
    this.#inflight.set(upstreamId, {
      ownerId: client.ownerId,
      connId: client.id,
      clientId: command.id,
      method: command.method,
      params: decision.message.params ?? {},
    });
    const out: Record<string, unknown> = {
      id: upstreamId,
      method: decision.message.method,
      params: decision.message.params ?? {},
    };
    if (decision.message.sessionId) out["sessionId"] = decision.message.sessionId;

    if (command.method === "Target.createTarget") {
      // Every tab an agent opens lands in its persona's context, so the cookies it sees
      // are that persona's and nobody else's.
      // The owner's CURRENT persona: `use_persona` may have changed it since connect.
      const personaName = this.#personaOf(client.ownerId) ?? client.persona;
      const contextId = this.#personas.context(personaName)?.browserContextId;
      if (contextId) {
        out["params"] = { ...(out["params"] as Record<string, unknown>), browserContextId: contextId };
      }
      // A login saved since this context last looked goes in before the tab opens, so the
      // agent's very next page carries it — no restart, no reconnect. It runs BEFORE the
      // create is claimed, not inside it: replaying storage opens throwaway tabs, and inside
      // the claim window those would be credited to this agent. Chained per persona so two
      // quick creates still reach Chrome in the order they were sent.
      const synced = (this.#jarSync.get(personaName) ?? Promise.resolve())
        .then(() => this.#personas.syncJar(personaName))
        .catch(() => false)
        .then(() => undefined);
      this.#jarSync.set(personaName, synced);
      void synced.then(() => this.#startCreate(client.ownerId, () => this.#transport?.send(out)));
      return;
    }
    this.#transport?.send(out);
  }

  // ---- http ---------------------------------------------------------------

  async #onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const persona = parsePathPersona(url.pathname) ?? DEFAULT_PERSONA;
    const owner = parsePathOwner(url.pathname);
    const endpoint = stripPrefixes(url.pathname);

    const json = (body: unknown, status = 200): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json; charset=UTF-8" });
      res.end(payload);
    };

    if (endpoint === "/json/version" || endpoint === "/json/version/") {
      const version = await this.#callUpstream("Browser.getVersion");
      const query = new URLSearchParams({ persona });
      if (owner) query.set("owner", owner);
      json({
        Browser: version["product"] ?? "Chrome",
        "Protocol-Version": version["protocolVersion"] ?? "1.3",
        "User-Agent": version["userAgent"] ?? "",
        "V8-Version": version["jsVersion"] ?? "",
        "WebKit-Version": version["revision"] ?? "",
        webSocketDebuggerUrl: `ws://${this.options.host}:${this.port}/devtools/browser/${randomUUID()}?${query}`,
      });
      return;
    }

    if (endpoint === "/json" || endpoint === "/json/list") {
      // HTTP carries no connection identity, so it is scoped by persona, not by owner —
      // a weaker boundary than the WebSocket path, and documented as such.
      const rows = this.registry
        .targets()
        .filter((t) => t.type === "page" && t.ownerId !== null)
        .filter((t) => this.registry.owner(t.ownerId!)?.persona === persona)
        .map((t) => ({
          id: t.targetId,
          type: t.type,
          url: t.url,
          title: t.url,
          webSocketDebuggerUrl: `ws://${this.options.host}:${this.port}/devtools/page/${t.targetId}`,
        }));
      json(rows);
      return;
    }

    if (endpoint === "/health") {
      json({ ok: true, chrome: this.#chrome?.process.exitCode === null, port: this.port });
      return;
    }

    if (endpoint === "/status" || endpoint === "/" || endpoint === "/dashboard" || endpoint.startsWith("/api/")) {
      const guard = checkConsoleRequest(this.#consoleToken, this.port, {
        method: req.method ?? "GET",
        host: req.headers.host,
        origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
        contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
        hasBody:
          req.headers["transfer-encoding"] !== undefined ||
          Number(req.headers["content-length"] ?? 0) > 0,
        token:
          url.searchParams.get("t") ??
          (typeof req.headers["x-console-token"] === "string" ? req.headers["x-console-token"] : null),
      });
      if (!guard.ok) {
        json({ error: guard.reason }, guard.status);
        return;
      }

      if (endpoint === "/status") {
        json(this.status());
        return;
      }

      if (endpoint.startsWith("/api/")) {
        const raw = await readBody(req);
        let parsed: Record<string, unknown> = {};
        if (raw) {
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            json({ error: "Body must be JSON." }, 400);
            return;
          }
        }
        try {
          const result = await handleApi(this.#apiDeps(), req.method ?? "GET", endpoint, parsed);
          json(result.body, result.status);
        } catch (err) {
          json({ error: err instanceof Error ? err.message : String(err) }, 500);
        }
        return;
      }

      res.writeHead(200, { "content-type": "text/html; charset=UTF-8" });
      res.end(renderConsole(this.status(), this.options.host, this.port, this.#consoleToken));
      return;
    }

    json({ error: `unknown endpoint ${endpoint}` }, 404);
  }

  #apiDeps() {
    return {
      personasDir: this.#personasDir,
      vaultKey: () => vaultKey(this.#configDir),
      status: () => this.status(),
      loginStates: () => this.loginStates(),
      requestLogin: (persona: string, request: { origin?: string; plain?: boolean; owner?: string }) =>
        this.requestLogin(persona, request),
      finishLogin: (persona: string) => this.finishLogin(persona),
      cancelLogin: (persona: string) => this.cancelLogin(persona),
      autofillLogin: (persona: string) => this.autofillLogin(persona),
      holdLogin: (persona: string) => this.holdLogin(persona),
      verifyPersona: (persona: string) => this.verifyPersona(persona),
      usePersona: (owner: string, persona: string) => this.usePersona(owner, persona),
      configDir: this.#configDir,
      runningHeadless: () => this.#headless,
      restartBrowser: (headless: boolean) => this.restartBrowser(headless),
      reloadPersona: (persona: string) => {
        this.#personas.refresh(persona);
        void this.#personas.ensure(persona).catch(() => undefined);
      },
    };
  }

  /** Everything the console and the registry MCP read. One shape, one source. */
  status(): DaemonStatus {
    const personaNames = new Set<string>([
      ...this.#personas.names(),
      ...this.registry.owners().map((o) => o.persona),
    ]);
    const visibleOwners = this.registry.owners().filter((o) => !this.#isCheckOwner(o.id));
    return {
      port: this.port,
      headless: this.#headless,
      chromeAlive: this.#chrome?.process.exitCode === null,
      personas: [...personaNames].sort().map((name) => {
        const manifest = this.#personas.manifest(name);
        return {
          name,
          description: manifest?.description,
          env: manifest?.env,
          exclusive: Boolean(manifest?.exclusive),
          readOnly: manifest?.read_only ?? false,
          origins: this.#personas.origins(name),
          authOrigins: manifest?.auth_origins ?? [],
          accounts: (manifest?.accounts ?? []).map((a) => ({
            origin: a.origin,
            username: a.username,
            role: a.role,
            probe: a.probe,
          })),
          leaseHolder: this.#personas.leaseHolder(name),
          holders: this.registry.holdersOf(name).filter((o) => !this.#isCheckOwner(o.id)).map((o) => ({
            owner: o.id,
            tabs: this.registry.pageCount(o.id),
            since: new Date(o.connectedAt).toISOString(),
          })),
        };
      }),
      owners: visibleOwners.map((o) => ({
        id: o.id,
        persona: o.persona,
        connected: o.connected,
        tabs: this.registry
          .targetsOf(o.id)
          .filter((t) => t.type === "page")
          .map((t) => ({ id: t.targetId, url: t.url })),
      })),
    };
  }

  // ---- housekeeping -------------------------------------------------------

  /** One pass of the claim window, grace window and idle reaping. Called on a timer. */
  sweep(): void {
    const now = this.#now();

    for (const targetId of this.registry.expireClaims(now)) {
      // Held frames for a tab nobody claimed belong to a human. Drop them, and make sure
      // a paused renderer is not left waiting on an agent that will never speak.
      this.registry.releaseHeld(targetId);
    }

    for (const { ownerId, targetIds } of this.registry.expiredGraceTargets(now)) {
      for (const targetId of targetIds) {
        // Some targets cannot be closed ("Specified target doesn't support closing"), and an
        // uncaught refusal here took the whole daemon down on 11/2.
        void this.#callUpstream("Target.closeTarget", { targetId }).catch(() => undefined);
        this.registry.removeTarget(targetId);
      }
      this.registry.forgetOwner(ownerId);
    }

    for (const targetId of this.registry.idleTargets(now)) {
      void this.#callUpstream("Target.closeTarget", { targetId }).catch(() => undefined);
      this.registry.removeTarget(targetId);
    }

    for (const ownerId of this.registry.forgettableOwners(now)) {
      const owner = this.registry.owner(ownerId);
      if (owner?.connected && [...this.#clients.values()].some((c) => c.ownerId === ownerId)) continue;
      this.registry.forgetOwner(ownerId);
    }
  }

  #onChromeGone(): void {
    for (const client of this.#clients.values()) {
      this.#sendTo(client, {
        method: "Inspector.detached",
        params: { reason: "browser_closed" },
      });
      client.ws.close(1011, "chrome exited");
    }
    this.#clients.clear();
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      // A console request has no business being large; refuse to buffer more than 64 KB.
      if (body.length < 65_536) body += chunk.toString("utf8");
    });
    req.on("end", () => resolve(body));
    req.on("error", () => resolve(""));
  });
}

// ---- path parsing ---------------------------------------------------------

/** `/p/<persona>/...` picks the persona; anything else uses the shared default. */
export function parsePathPersona(pathname: string): string | null {
  const match = /^\/p\/([^/]+)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

/** `/o/<owner>/...` pins a stable owner id so a reconnect reclaims its tabs. */
export function parsePathOwner(pathname: string): string | null {
  const match = /(?:^|\/)o\/([^/]+)/.exec(pathname);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function stripPrefixes(pathname: string): string {
  return pathname.replace(/^\/p\/[^/]+/, "").replace(/^\/o\/[^/]+/, "") || "/";
}

export function createDaemon(options: DaemonOptions): BrowserPersonasDaemon {
  return new BrowserPersonasDaemon(options);
}

export { CDP_SERVER_ERROR };
export type { DaemonStatus } from "./status.js";
