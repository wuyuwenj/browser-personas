import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, launchPlainChrome, type LaunchedChrome, type PlainChrome } from "../chrome/launch.js";
import { CdpClient } from "../cdp/client.js";
import {
  findAccount,
  jarPath,
  loadManifest,
  normalizeOrigin,
  saveManifest,
  upsertAccount,
  type PersonaManifest,
} from "./manifest.js";
import { readJar, vaultKey, writeJar, type Jar, type StoredCookie } from "./vault.js";
import { mergeCookies } from "./cookies.js";
import { captureStorage, restoreStorage } from "./storage.js";
import { isGoogleSignInPage } from "./google.js";
import { plainLanding, recentVisits } from "./plainHistory.js";
import { bestIdentifier, emailFromTokens, IDENTIFIER_SELECTORS, identityForOrigin, sessionValues } from "./identity.js";

/**
 * One interactive login, driven by polling rather than by a keypress.
 *
 * The terminal flow asked the human to press Enter when they were done, which means the
 * tool has to trust a claim it cannot check — and gives a page no way to show progress.
 * Here the session answers "are you signed in yet?" by asking the application, through the
 * very cookies the login is producing, so the answer is the app's rather than the user's.
 */
export type LoginState = {
  persona: string;
  url: string;
  /** The page the human is looking at right now. */
  currentUrl: string;
  signedIn: boolean;
  /** Who this looks like, learned rather than typed twice. */
  identity: string | null;
  /** Consecutive checks that have seen a real session. Two means it is settled. */
  stableChecks: number;
  /** False once the human asks to keep the window open and save by hand. */
  autoFinish: boolean;
  /** What the probe returned, when there is one. */
  probeStatus: number | null;
  probeUrl: string | null;
  startedAt: number;
  finished: boolean;
  cookiesSaved: number | null;
  error: string | null;
  /**
   * A plain window: nothing attached, so nothing can be watched. `signedIn` means the
   * person has quit it, and the session is read from its profile on finish.
   */
  plain: boolean;
  /**
   * The watched window has reached a Google sign-in page, which Google will refuse in it.
   * Whoever drives the session closes it and opens a plain one instead.
   */
  needsPlain: boolean;
  /**
   * The probe answers 2xx for any path, signed in or not — a single-page app's server does
   * that — so it cannot tell when the person is in. The session then waits for the person:
   * closing the tab, or Finish.
   */
  probeBlind: boolean;
};

export type LoginSessionOptions = {
  personasDir: string;
  configDir: string;
  persona: string;
  url: string;
  /** Path that answers 2xx only for a signed-in user. */
  probe?: string;
  /** Typed into the form when the persona has a stored password. */
  autofill?: { email?: string; password?: string };
  /**
   * Test seam. Supplying a client skips launching a browser, so the parts that decide
   * WHAT to send can be asserted without a window opening.
   */
  client?: { cdp: CdpClient; kill: () => void; exited: () => Promise<void> };
  /**
   * Sign in in a Chrome with no debugger attached, and read the session out of its
   * profile once the person has quit it. The only way through Google's sign-in, which
   * refuses any window it can tell is automated.
   */
  plain?: boolean;
  /** Test seam for plain mode: a browser the test launched itself, on this profile. */
  plainChrome?: { chrome: PlainChrome; profileDir: string };
};

export type AppLoad = {
  /** The document itself has finished loading. */
  ready: boolean;
  /** Same-origin API calls that answered 2xx. */
  ok: number;
  /** Same-origin API calls that answered 401/403: the app is rejecting this session. */
  denied: number;
  /** Time since the last network response of any kind. */
  quietMs: number;
};

/** How long the network must be silent before the app counts as done loading. */
export const QUIET_MS = 1_500;

/**
 * Loaded into the site: the document is complete, the network has gone quiet, and the app
 * has not rejected the session. A rejected call means the app is about to send the human
 * back to sign in, which is exactly what a URL check alone cannot see.
 */
export function appLoaded(load: AppLoad): boolean {
  return load.ready && load.denied === 0 && load.quietMs >= QUIET_MS;
}

function safePath(url: string): string | undefined {
  try {
    const path = new URL(url).pathname;
    return path && path !== "/" ? path : undefined;
  } catch {
    return undefined;
  }
}

export class LoginSession {
  readonly persona: string;
  readonly url: string;
  readonly startedAt = Date.now();
  #options: LoginSessionOptions;
  /** Null in plain mode until the profile is relaunched to read it. */
  #chrome: LaunchedChrome | null;
  #cdp: CdpClient | null;
  #plain: { chrome: PlainChrome; profileDir: string } | null = null;
  #plainExited = false;
  /** When the plain window was first seen on a signed-in page. */
  #plainLandedSince: number | null = null;
  #plainQuitAsked = false;
  #plainAt: string | null = null;
  #plainOpenedAt = 0;
  #pageSession: string | null = null;
  #targetId: string | null = null;
  #finished = false;
  #cookiesSaved: number | null = null;
  #error: string | null = null;
  /**
   * Every origin the human passed through. A login through Google or GitHub is a tour of
   * two or three origins, and those are exactly the ones the app will redirect to again
   * when the session expires — so they are learned here rather than guessed later.
   */
  #visited = new Set<string>();
  /** Origins the persona already had storage for, so a re-login keeps them. */
  #knownOrigins = new Set<string>();
  #landedAt: string | null = null;
  /**
   * Identifiers seen in a sign-in field at any point in the journey. Google and Okta host
   * that field on their own page, so watching the whole journey is what makes this work
   * for SSO rather than only for a local password form.
   */
  #identifiers: string[] = [];
  /**
   * How many checks in a row have seen a signed-in session.
   *
   * One is not enough. A multi-step sign-in passes through pages that are not the login
   * page — a consent screen, an account chooser, an interstitial — and a probe can answer
   * before a second factor is done. Requiring the answer to hold still is what separates
   * "signed in" from "part way through signing in".
   */
  #stable = 0;
  #confirmedByApp = false;
  #autoFinish = true;
  /** Null until the probe first answers 2xx and is checked against a path that cannot exist. */
  #probeBlind: boolean | null = null;
  /** The person closed the sign-in tab, which is how they say "done" once auto-finish is off. */
  #tabClosed = false;
  #finishing: Promise<number> | null = null;

  private constructor(options: LoginSessionOptions, chrome: LaunchedChrome | null, cdp: CdpClient | null) {
    this.#options = options;
    this.#chrome = chrome;
    this.#cdp = cdp;
    this.persona = options.persona;
    this.url = options.url;
  }

  static async start(options: LoginSessionOptions): Promise<LoginSession> {
    if (options.plain || options.plainChrome) return LoginSession.#startPlain(options);
    const profile = options.client ? null : mkdtempSync(join(tmpdir(), `bp-login-${options.persona}-`));
    // Headed, always: the daemon may be headless, Chrome cannot switch modes while
    // running, and a captcha needs a human looking at it.
    const chrome =
      options.client ??
      (launchChrome({ headless: false, userDataDir: profile! }) as unknown as {
        cdp: CdpClient;
        kill: () => void;
        exited: () => Promise<void>;
      });
    const cdp = options.client?.cdp ?? new CdpClient((chrome as unknown as LaunchedChrome).transport);
    const session = new LoginSession(options, chrome as unknown as LaunchedChrome, cdp);
    if (profile) (session as { profileDir?: string }).profileDir = profile;

    // A persona holds several websites and ONE session. Signing in to the second must not
    // cost the first: the existing jar goes into this browser before the human starts, so
    // the capture at the end is the union rather than a replacement. It also means they
    // arrive already signed in to everything else, which is usually what they expect.
    const existingJar = readJar(jarPath(options.personasDir, options.persona), vaultKey(options.configDir));
    if (existingJar.cookies.length > 0) {
      await cdp.send("Storage.setCookies", { cookies: existingJar.cookies }).catch(() => undefined);
    }
    if (Object.keys(existingJar.storage).length > 0) {
      await restoreStorage(cdp, existingJar.storage).catch(() => 0);
    }
    session.#knownOrigins = new Set(Object.keys(existingJar.storage));

    const created = await cdp.send("Target.createTarget", { url: options.url });
    session.#targetId = typeof created["targetId"] === "string" ? (created["targetId"] as string) : null;
    if (session.#targetId) {
      const attached = await cdp.send("Target.attachToTarget", {
        targetId: session.#targetId,
        flatten: true,
      });
      session.#pageSession =
        typeof attached["sessionId"] === "string" ? (attached["sessionId"] as string) : null;
    }
    return session;
  }

  /**
   * A window this process cannot see into. The person quits it when they are done — ⌘Q,
   * not the red button, which on a Mac leaves Chrome running with no windows — and that
   * exit is the signal to read it.
   *
   * The existing jar goes into its profile first, by a short headless launch with the pipe
   * that has closed before the window opens. Without it, signing a persona in to one site
   * meant signing in again to every site on the way: kobe-stage's app sits behind Vercel,
   * and a jar holding a good Vercel login still opened on Vercel's sign-in page.
   */
  static async #startPlain(options: LoginSessionOptions): Promise<LoginSession> {
    const profileDir = options.plainChrome?.profileDir ?? mkdtempSync(join(tmpdir(), `bp-login-${options.persona}-`));
    if (!options.plainChrome) {
      const existingJar = readJar(jarPath(options.personasDir, options.persona), vaultKey(options.configDir));
      await seedProfile(profileDir, existingJar.cookies, existingJar.storage).catch(() => undefined);
    }
    const openedAt = Date.now();
    const chrome = options.plainChrome?.chrome ?? launchPlainChrome({ userDataDir: profileDir, startUrl: options.url });
    const session = new LoginSession(options, null, null);
    session.#plainOpenedAt = openedAt;
    session.#plain = { chrome, profileDir };
    (session as { profileDir?: string }).profileDir = profileDir;
    void chrome.exited().then(() => {
      session.#plainExited = true;
    });
    return session;
  }

  /**
   * Follow the plain window through its profile's history, and quit it once it has sat on
   * a signed-in page for a moment: the probe's page, or the app after a trip to the
   * identity provider. The pause lets the app's first calls set their cookies. Where it
   * cannot be quit from here, the person quits it, as before.
   */
  async #watchPlain(): Promise<void> {
    const plain = this.#plain;
    if (!plain || this.#plainQuitAsked) return;
    const visits = await recentVisits(plain.profileDir, 50, this.#plainOpenedAt);
    if (!visits) return;
    if (visits[0]) this.#plainAt = visits[0];
    const landed = plainLanding(visits, this.#options.url, this.#options.probe);
    if (!landed) {
      this.#plainLandedSince = null;
      return;
    }
    this.#landedAt = landed;
    this.#plainLandedSince ??= Date.now();
    if (Date.now() - this.#plainLandedSince < LoginSession.PLAIN_SETTLE_MS) return;
    this.#plainQuitAsked = true;
    if (!(await plain.chrome.quit())) this.#plainQuitAsked = false;
  }

  /** How long a plain window must stay on a signed-in page before it is quit for the person. */
  static PLAIN_SETTLE_MS = 3_000;

  get probeUrl(): string | null {
    if (!this.#options.probe) return null;
    try {
      return new URL(this.#options.probe, this.#options.url).toString();
    } catch {
      return null;
    }
  }

  async state(): Promise<LoginState> {
    let currentUrl = this.#options.url;
    let probeStatus: number | null = null;
    let signedIn = false;

    if (this.#plain && !this.#finished) {
      if (!this.#plainExited) await this.#watchPlain();
      return {
        persona: this.persona,
        url: this.url,
        currentUrl: this.#plainAt ?? currentUrl,
        signedIn: this.#plainExited,
        identity: null,
        stableChecks: this.#plainExited ? LoginSession.STABLE_CHECKS : 0,
        autoFinish: this.#autoFinish,
        probeStatus,
        probeUrl: this.probeUrl,
        startedAt: this.startedAt,
        finished: false,
        cookiesSaved: null,
        error: this.#error,
        plain: true,
        needsPlain: false,
        probeBlind: false,
      };
    }

    if (!this.#finished && this.#pageSession) {
      const resolved = await this.#resolvePage();
      if (resolved) {
        currentUrl = resolved;
        const origin = normalizeOrigin(currentUrl);
        if (/^https?:/.test(origin)) this.#visited.add(origin);
      } else if (!this.#autoFinish && (await this.#noPagesLeft())) {
        this.#tabClosed = true;
      }

      // Read before the probe, so a redirect away from the form does not lose it.
      const typed = await this.#readIdentifier();
      if (typed) this.#identifiers.push(typed);

      const probe = this.probeUrl;
      if (probe) {
        // Asked from inside the page, so the cookies the login just set ride along and the
        // application itself answers whether they are enough.
        probeStatus = await this.#evaluateStatus(probe);
        signedIn = probeStatus !== null && probeStatus >= 200 && probeStatus < 300;
        if (signedIn && this.#probeBlind === null) {
          // A page that cannot exist, asked the same way. If it is "fine" too, the server
          // answers everything with the app's shell and the probe says nothing (Finix,
          // 11/9: /payments answered 200 at once and the window closed before any sign-in).
          // Only the same kind of answer counts: a JSON API probe beside an HTML catch-all
          // still tells signed in from out.
          this.#probeBlind = await this.#probeAnswersAnything(probe);
          if (this.#probeBlind) this.#autoFinish = false;
        }
        if (this.#probeBlind) signedIn = false;
      } else {
        signedIn = this.#looksSignedInWithoutProbe(currentUrl);
      }
      // Even a signed-in URL is not a finished login until the app has actually loaded on
      // it. The last hop of a sign-in is often the app's own first API calls, and those are
      // what set the final session cookie — capture before them and the jar holds a token
      // the app rejects on the next visit.
      //
      // Only without a probe. A probe answering 2xx IS the app accepting this session, a
      // stronger signal than any page heuristic — and the probe's own fetch, sent from this
      // page a moment earlier, would keep the network from ever looking quiet (demopm6,
      // 9/25: dashboard loaded, API 200, window never closed).
      let load: AppLoad | null = null;
      if (signedIn && !probe) {
        load = await this.#readAppLoad();
        signedIn = load !== null && appLoaded(load);
      }
      // A page still asking for a password is a sign-in page, whatever its address says.
      if (signedIn && (await this.#showsPasswordField())) signedIn = false;
      if (signedIn) this.#landedAt = currentUrl;
      this.#stable = signedIn ? this.#stable + 1 : 0;
      // With no probe, a page whose own API has answered 2xx is strong evidence; a page
      // that has made no API call at all is only a quiet page, so it must hold for longer.
      this.#confirmedByApp = Boolean(probe) || (load?.ok ?? 0) > 0;
    }

    return {
      persona: this.persona,
      url: this.url,
      currentUrl,
      signedIn: this.#finished ? true : signedIn,
      identity: bestIdentifier(this.#identifiers),
      stableChecks: this.#stable,
      autoFinish: this.#autoFinish,
      probeStatus,
      probeUrl: this.probeUrl,
      startedAt: this.startedAt,
      finished: this.#finished,
      cookiesSaved: this.#cookiesSaved,
      error: this.#error,
      plain: this.#plain !== null,
      needsPlain: !this.#finished && this.#plain === null && isGoogleSignInPage(currentUrl),
      probeBlind: this.#probeBlind === true,
    };
  }

  /** Whether a path that cannot exist answers 2xx with the same kind of body as the probe. */
  async #probeAnswersAnything(probe: string): Promise<boolean> {
    if (!this.#pageSession || !this.#cdp) return false;
    const decoy = `/__browser-personas-${Date.now().toString(36)}`;
    try {
      const result = await this.#cdp.send(
        "Runtime.evaluate",
        {
          expression: `Promise.all([${JSON.stringify(probe)}, ${JSON.stringify(decoy)}].map((u) =>
              fetch(u, { credentials: "include", redirect: "follow" })
                .then((r) => ({ ok: r.ok, type: (r.headers.get("content-type") || "").split(";")[0].trim() }))))
            .then(([a, b]) => a.ok && b.ok && a.type === b.type)
            .catch(() => false)`,
          awaitPromise: true,
          returnByValue: true,
        },
        this.#pageSession,
        15_000,
      );
      return (result["result"] as { value?: unknown } | undefined)?.value === true;
    } catch {
      return false;
    }
  }

  /** True when the browser is up and holds no web page: the person closed the sign-in tab. */
  async #noPagesLeft(): Promise<boolean> {
    if (!this.#cdp) return false;
    try {
      const all = await this.#cdp.send("Target.getTargets", {});
      const pages = ((all["targetInfos"] as { type: string; url: string }[] | undefined) ?? []).filter(
        (t) => t.type === "page" && /^https?:/.test(t.url),
      );
      return pages.length === 0;
    } catch {
      return false;
    }
  }

  async #showsPasswordField(): Promise<boolean> {
    if (!this.#pageSession || !this.#cdp) return false;
    try {
      const result = await this.#cdp.send(
        "Runtime.evaluate",
        {
          expression: `[...document.querySelectorAll("input[type=password]")].some((e) => e.offsetParent !== null)`,
          returnByValue: true,
        },
        this.#pageSession,
        5_000,
      );
      return (result["result"] as { value?: unknown } | undefined)?.value === true;
    } catch {
      return false;
    }
  }

  /**
   * The page the human is on now, following the tab rather than one page target.
   *
   * Under Chrome's tab-target model a cross-origin round trip — out to an identity
   * provider and back — can replace the page target. The original id then answers nothing,
   * the URL falls back to the start page, the probe is bound to a dead session, and the
   * login never settles. So when the id we hold stops answering, find the live page and
   * re-attach to it.
   */
  async #resolvePage(): Promise<string | null> {
    const cdp = this.#cdp;
    if (!cdp) return null;
    if (this.#targetId) {
      try {
        const info = await cdp.send("Target.getTargetInfo", { targetId: this.#targetId });
        const url = (info["targetInfo"] as { url?: string } | undefined)?.url;
        if (url) return url;
      } catch {
        /* replaced or closed — look for the live one below */
      }
    }
    try {
      const all = await cdp.send("Target.getTargets", {});
      const pages = ((all["targetInfos"] as { targetId: string; type: string; url: string }[] | undefined) ?? [])
        .filter((t) => t.type === "page" && /^https?:/.test(t.url));
      // The throwaway browser holds only the human's own tabs; the newest is where they are.
      const live = pages[pages.length - 1];
      if (!live) return null;
      if (live.targetId !== this.#targetId) {
        const attached = await cdp.send("Target.attachToTarget", { targetId: live.targetId, flatten: true });
        this.#targetId = live.targetId;
        this.#pageSession =
          typeof attached["sessionId"] === "string" ? (attached["sessionId"] as string) : this.#pageSession;
      }
      return live.url;
    } catch {
      return null;
    }
  }

  /**
   * Signed in, judged without a probe. Weak by nature, so it is held to three conditions:
   *
   * - the page is on the APP's origin. A sign-in with Google puts the human on
   *   accounts.google.com, which is neither the start URL nor a /login path, and under
   *   the old rule that alone counted as signed in — so auto-save captured a logged-out
   *   session mid-flow;
   * - the path does not look like a sign-in page;
   * - the human actually did something: typed an identifier, or went out to another
   *   origin and came back. A start URL that redirects when logged out (/admin → /)
   *   otherwise "succeeds" before anyone has touched the page.
   *
   * With a probe none of this is needed; the console says so.
   */
  #looksSignedInWithoutProbe(currentUrl: string): boolean {
    const app = normalizeOrigin(this.#options.url);
    if (normalizeOrigin(currentUrl) !== app) return false;
    let path = "";
    try {
      path = new URL(currentUrl).pathname;
    } catch {
      return false;
    }
    if (/\/(log-?in|sign-?in|auth|oauth|sso|callback)\b/i.test(path)) return false;
    const leftAndCameBack = [...this.#visited].some((o) => o !== app);
    return this.#identifiers.length > 0 || leftAndCameBack;
  }

  /** Stop saving by itself, so the human can keep using the window first. */
  holdOpen(): void {
    this.#autoFinish = false;
  }

  get settled(): boolean {
    // Nothing to watch in a plain window; the person quitting it is the whole signal.
    if (this.#plain) return !this.#finished && this.#plainExited;
    if (!this.#finished && this.#tabClosed && this.#visited.size > 0) return true;
    const needed = this.#confirmedByApp ? LoginSession.STABLE_CHECKS : LoginSession.UNCONFIRMED_STABLE_CHECKS;
    return !this.#finished && this.#autoFinish && this.#stable >= needed;
  }

  /**
   * Two checks in a row, roughly three seconds apart.
   *
   * One is not enough: a multi-step sign-in passes through pages that are not the login
   * page — a consent screen, an account chooser — and a probe can answer before a second
   * factor is finished. Requiring the answer to hold still is what separates "signed in"
   * from "part way through signing in".
   */
  static readonly STABLE_CHECKS = 2;

  /** For a page that has loaded but whose own API has not yet answered 2xx. */
  static readonly UNCONFIRMED_STABLE_CHECKS = 4;

  /**
   * How far the app on the current page has got, read from the page's own resource
   * timing, so no request has to be sent and nothing has to have been listening from the
   * start. Same-origin entries only: responseStatus is reported for those alone, and they
   * are exactly the app's own calls.
   */
  async #readAppLoad(): Promise<AppLoad | null> {
    if (!this.#pageSession || !this.#cdp) return null;
    try {
      const result = await this.#cdp.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            // The app's own traffic only: analytics and chat widgets on other origins poll
            // forever, and a page that has to wait for them never counts as loaded.
            const own = performance.getEntriesByType("resource")
              .filter(e => new URL(e.name).origin === location.origin);
            const calls = own.filter(e => e.initiatorType === "fetch" || e.initiatorType === "xmlhttprequest");
            const ends = own.map(e => e.responseEnd);
            const last = ends.length ? Math.max(...ends) : 0;
            return {
              ready: document.readyState === "complete",
              ok: calls.filter(e => e.responseStatus >= 200 && e.responseStatus < 300).length,
              denied: calls.filter(e => e.responseStatus === 401 || e.responseStatus === 403).length,
              quietMs: Math.round(performance.now() - last),
            };
          })()`,
          returnByValue: true,
        },
        this.#pageSession,
        8_000,
      );
      const value = (result["result"] as { value?: unknown } | undefined)?.value as Partial<AppLoad> | undefined;
      if (!value || typeof value !== "object") return null;
      return {
        ready: value.ready === true,
        ok: Number(value.ok) || 0,
        denied: Number(value.denied) || 0,
        quietMs: Number(value.quietMs) || 0,
      };
    } catch {
      return null;
    }
  }

  /** The value sitting in whatever passes for a username field on this page. */
  async #readIdentifier(): Promise<string | null> {
    if (!this.#pageSession || !this.#cdp) return null;
    try {
      const result = await this.#cdp.send(
        "Runtime.evaluate",
        {
          // Password fields are never read: the selector list names identity inputs only.
          expression: `Array.from(document.querySelectorAll(${JSON.stringify(IDENTIFIER_SELECTORS)}))
            .map(el => el.value).filter(Boolean)[0] || null`,
          returnByValue: true,
        },
        this.#pageSession,
        8_000,
      );
      const value = (result["result"] as { value?: unknown } | undefined)?.value;
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  async #evaluateStatus(probe: string): Promise<number | null> {
    if (!this.#pageSession || !this.#cdp) return null;
    try {
      const result = await this.#cdp.send(
        "Runtime.evaluate",
        {
          expression: `fetch(${JSON.stringify(probe)}, { credentials: "include", redirect: "follow" })
            .then(r => (new URL(r.url).pathname.startsWith("/login") ? 401 : r.status))
            .catch(() => -1)`,
          awaitPromise: true,
          returnByValue: true,
        },
        this.#pageSession,
        15_000,
      );
      const value = (result["result"] as { value?: unknown } | undefined)?.value;
      return typeof value === "number" && value > 0 ? value : null;
    } catch {
      return null;
    }
  }

  /** Type the credentials in, when the persona has them stored. Best effort by design. */
  async autofill(): Promise<boolean> {
    if (!this.#pageSession || !this.#cdp || !this.#options.autofill) return false;
    const { email, password } = this.#options.autofill;
    if (!email || !password) return false;
    try {
      // Native setters plus input events: a React-controlled form ignores a plain
      // `value =` assignment and leaves its submit button disabled.
      const script = `(() => {
        const set = (el, v) => {
          const proto = Object.getPrototypeOf(el);
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          desc && desc.set ? desc.set.call(el, v) : (el.value = v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        };
        const e = document.querySelector('input[type=email], input[name=email], #email-input');
        const p = document.querySelector('input[type=password], #password-input');
        if (!e || !p) return false;
        set(e, ${JSON.stringify(email)});
        set(p, ${JSON.stringify(password)});
        return true;
      })()`;
      const result = await this.#cdp.send(
        "Runtime.evaluate",
        { expression: script, returnByValue: true },
        this.#pageSession,
      );
      return (result["result"] as { value?: unknown } | undefined)?.value === true;
    } catch {
      return false;
    }
  }

  /** Save the jar and close the browser. The jar is the artifact; the profile is discarded. */
  async finish(extra: Partial<PersonaManifest> = {}): Promise<number> {
    // The daemon's watcher and the Save button can arrive together; the second must not
    // capture a second time against a browser the first already closed.
    if (this.#finishing) return this.#finishing;
    // Refused up front rather than inside: a finish that fails closes the browser, and a
    // plain window the person is still signing in to must not be killed for a click.
    if (this.#plain && !this.#plainExited) {
      throw new Error("The sign-in window is still open. Quit that Chrome (⌘Q on a Mac); the session is read as it exits.");
    }
    this.#finishing = this.#doFinish(extra);
    return this.#finishing;
  }

  /**
   * The client to read the session with. A plain window has none until the person has
   * quit it; then the profile is launched again, headless and with a pipe this time, and
   * asked to restore its last session — which is what carries session cookies across
   * the restart. (A profile relaunched without that asks for only the persistent ones.)
   */
  async #harvestClient(): Promise<CdpClient> {
    if (this.#cdp) return this.#cdp;
    const plain = this.#plain;
    if (!plain) throw new Error("No browser to read the session from.");
    if (!this.#plainExited) {
      throw new Error("The sign-in window is still open. Quit that Chrome (⌘Q on a Mac); the session is read as it exits.");
    }
    const chrome = launchChrome({ headless: true, userDataDir: plain.profileDir, extraArgs: ["--restore-last-session"] });
    this.#chrome = chrome;
    const cdp = new CdpClient(chrome.transport);
    this.#cdp = cdp;
    await this.#learnJourney(cdp);
    return cdp;
  }

  /**
   * Where the person went, read from the restored tabs' own back-stacks. The identity
   * provider's origin is in there, and that is what makes it an auth origin later.
   */
  async #learnJourney(cdp: CdpClient): Promise<void> {
    const app = normalizeOrigin(this.#options.url);
    const deadline = Date.now() + 5_000;
    let pages: { targetId: string; url: string }[] = [];
    while (Date.now() < deadline) {
      const all = await cdp.send("Target.getTargets", {}).catch(() => ({}) as Record<string, unknown>);
      pages = ((all["targetInfos"] as { targetId: string; type: string; url: string }[] | undefined) ?? []).filter(
        (t) => t.type === "page" && /^https?:/.test(t.url),
      );
      if (pages.length) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    for (const page of pages) {
      this.#visited.add(normalizeOrigin(page.url));
      try {
        const attached = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
        const sessionId = typeof attached["sessionId"] === "string" ? (attached["sessionId"] as string) : undefined;
        const history = await cdp.send("Page.getNavigationHistory", {}, sessionId, 5_000);
        for (const entry of (history["entries"] as { url?: string }[] | undefined) ?? []) {
          if (entry.url && /^https?:/.test(entry.url)) this.#visited.add(normalizeOrigin(entry.url));
        }
      } catch {
        /* a tab that went away meanwhile */
      }
    }
    const last = pages[pages.length - 1];
    if (last && normalizeOrigin(last.url) === app) this.#landedAt = last.url;
  }

  async #doFinish(extra: Partial<PersonaManifest>): Promise<number> {
    try {
      const cdp = await this.#harvestClient();
      // Every cookie in the browser, not just the app's: an OAuth login leaves the
      // provider's session behind too, and that is what makes a silent re-auth work.
      const result = await cdp.send("Storage.getCookies", {});
      let cookies = Array.isArray(result["cookies"]) ? (result["cookies"] as StoredCookie[]) : [];

      const appOrigin = normalizeOrigin(this.#options.url);
      let storage = await captureStorage(cdp, [...new Set([appOrigin, ...this.#knownOrigins, ...this.#visited])]);

      // A plain window started empty, so its capture is this one sign-in. The persona's
      // other sites are in the jar on disk and stay there: the sites signed in to here win,
      // everything else is kept.
      if (this.#plain) {
        const previous = readJar(jarPath(this.#options.personasDir, this.persona), vaultKey(this.#options.configDir));
        cookies = mergeCookies(previous.cookies, cookies) as StoredCookie[];
        storage = { ...previous.storage, ...storage };
      }

      writeJar(jarPath(this.#options.personasDir, this.persona), vaultKey(this.#options.configDir), {
        version: 2,
        cookies,
        storage,
      });
      this.#cookiesSaved = cookies.length;

      const existing = loadManifest(this.#options.personasDir, this.persona);
      // Origins the identity provider used are remembered so the fence does not block a
      // re-authentication later. They are learned from a real login, never guessed.
      const authOrigins = [...new Set([...(existing?.auth_origins ?? []), ...this.#visited])].filter(
        (origin) => origin !== appOrigin,
      );
      // With no probe configured, where the login actually landed is the best one there is.
      // An OAuth login shows the app no password and no form — but it does leave an ID
      // token in the session it just created, and that token names the user.
      // The app's own session is asked first: a persona with several accounts holds a token
      // for each, and a whole-jar scan would name this site after another one's user.
      const identity =
        bestIdentifier(this.#identifiers) ??
        identityForOrigin(appOrigin, { cookies, storage }) ??
        emailFromTokens(sessionValues(cookies, storage));

      const current = existing ? findAccount(existing, appOrigin) : undefined;
      // Only a page on the app's own origin can be its probe, and only its path: a query
      // string on a post-login URL is often a one-time OAuth `state` that 400s next time.
      const inferredProbe =
        current?.probe ??
        (this.#landedAt && normalizeOrigin(this.#landedAt) === appOrigin ? safePath(this.#landedAt) : undefined);
      // Only the website that was signed in to is touched; the persona's other sites keep
      // whatever they were configured with.
      const withAccount = upsertAccount(existing ?? { name: this.persona }, {
        origin: appOrigin,
        ...(inferredProbe ? { probe: inferredProbe } : {}),
        // Never overwrite a name the user set by hand; only fill one in.
        ...(current?.username || !identity ? {} : { username: identity }),
      });

      saveManifest(this.#options.personasDir, {
        name: this.persona,
        ...existing,
        accounts: withAccount.accounts,
        ...(authOrigins.length ? { auth_origins: authOrigins } : {}),
        ...extra,
        seeded_by: existing?.seeded_by ?? process.env["USER"],
        seeded_at: existing?.seeded_at ?? new Date().toISOString().slice(0, 10),
      });
      this.#finished = true;
      return cookies.length;
    } catch (err) {
      this.#error = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    // Cancelling a plain window is the one time it is killed rather than quit: the
    // session was not wanted, so nothing is lost with it.
    this.#plain?.chrome.kill();
    await this.#plain?.chrome.exited();
    this.#chrome?.kill();
    await this.#chrome?.exited();
    const profile = (this as { profileDir?: string }).profileDir;
    // Retried: Chrome's helpers can still be writing for a moment after it exits, and a delete
    // that fails here made a login already saved look like one that was not.
    if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/**
 * Write a jar into a profile no browser is using, so the next Chrome on it starts signed in.
 *
 * A session cookie lives only as long as the browser that holds it, and this one closes
 * before the person's window opens; each is written with a day's expiry instead, which
 * outlives any sign-in and still ends.
 */
export async function seedProfile(
  profileDir: string,
  cookies: StoredCookie[],
  storage: Jar["storage"],
): Promise<void> {
  if (cookies.length === 0 && Object.keys(storage).length === 0) return;
  const chrome = launchChrome({ headless: true, userDataDir: profileDir });
  const cdp = new CdpClient(chrome.transport);
  try {
    const dayFromNow = Date.now() / 1000 + 86_400;
    const lasting = cookies.map((c) =>
      typeof c["expires"] === "number" && c["expires"] > 0 ? c : { ...c, session: false, expires: dayFromNow },
    );
    // Storage first: restoring it loads each site, and a site's page sets cookies of its
    // own, which must not land on top of the jar's.
    if (Object.keys(storage).length > 0) await restoreStorage(cdp, storage).catch(() => 0);
    if (lasting.length > 0) await cdp.send("Storage.setCookies", { cookies: lasting });
    // A normal close, which writes the cookie store out; a kill would lose it.
    await cdp.send("Browser.close", {}).catch(() => undefined);
    await Promise.race([chrome.exited(), new Promise((resolve) => setTimeout(resolve, 10_000))]);
  } finally {
    chrome.kill();
  }
}
