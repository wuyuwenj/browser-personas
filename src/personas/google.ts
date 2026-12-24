import type { PersonaManifest } from "./manifest.js";

/**
 * Google refuses an interactive sign-in from any browser it can tell is automated, and
 * every browser this project drives is one. These decide when to stop trying there and
 * hand the sign-in to a plain window instead.
 */

const GOOGLE_ACCOUNTS = "accounts.google.com";

/**
 * A Google page that asks a person for something: an address, a password, a second
 * factor — or the refusal that follows any of them in an automated browser.
 *
 * Deliberately not the account chooser or the OAuth consent screen. A persona that already
 * holds a Google session passes through those without typing anything, and that path works
 * in the daemon's browser; catching it would break the case this exists to enable.
 */
export function isGoogleSignInPage(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.hostname !== GOOGLE_ACCOUNTS) return false;
  return /^\/(?:v3\/)?signin\/(?:v2\/)?(?:identifier|challenge|rejected)(?:\/|$)/.test(parsed.pathname);
}

/** Any page on Google's accounts site, the start of every "Sign in with Google". */
export function isGoogleAccountsUrl(url: string): boolean {
  try {
    return new URL(url).hostname === GOOGLE_ACCOUNTS;
  } catch {
    return false;
  }
}

/** A page, on any site, whose address says it is there to sign someone in. */
export function isSignInPage(url: string): boolean {
  if (isGoogleAccountsUrl(url)) return true;
  try {
    const { protocol, pathname } = new URL(url);
    return /^https?:$/.test(protocol) && /\/(log-?in|sign-?in|sso|authorize)(\/|$)/i.test(pathname);
  } catch {
    return false;
  }
}

/**
 * True when a persona's sign-in for `origin` goes through Google, so the watched login
 * window would be refused and a plain one should open from the start: the site is Google's
 * own, or an earlier sign-in already took this persona through Google's accounts page.
 */
export function signsInThroughGoogle(manifest: PersonaManifest | null, origin: string): boolean {
  let host = "";
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  if (host === "google.com" || host.endsWith(".google.com")) return true;
  return (manifest?.auth_origins ?? []).some((o) => {
    try {
      return new URL(o).hostname === GOOGLE_ACCOUNTS;
    } catch {
      return false;
    }
  });
}

/**
 * What an agent's tab shows instead of Google's sign-in form. Written for the agent
 * reading it: what happened, what was done about it, and what to do next.
 */
export type HandOff = { kind: "opened" } | { kind: "running" } | { kind: "failed"; reason: string };

export function googleSignInPage(persona: string, handOff: HandOff, returnTo: string | null): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  if (handOff.kind === "failed") {
    return `<!doctype html><meta charset="utf-8"><title>Google sign-in needs a person</title>
<body style="font:15px/1.5 system-ui;max-width:640px;margin:48px auto;padding:0 16px">
<h1 style="font-size:20px">Google sign-in needs a person</h1>
<p>Google refuses to sign in to an automated browser ("This browser or app may not be secure"), so browser-personas did not let this tab try.</p>
<p>It could not open a sign-in window for persona <b>${esc(persona)}</b>: ${esc(handOff.reason)}</p>
<p>Ask the person at this machine to run <code>browser-personas login ${esc(persona)} --url &lt;site&gt; --plain</code>, then open the page again in a new tab.</p>
</body>`;
  }
  const window = handOff.kind === "opened"
    ? `A plain sign-in window has opened on this machine for the person at the keyboard. They sign in there; the window closes by itself once they are in, and the session is loaded into persona <b>${esc(persona)}</b>.`
    : `A sign-in window for persona <b>${esc(persona)}</b> is already open on this machine, waiting for the person at the keyboard to sign in.`;
  const next = returnTo
    ? `Ask them to do that, wait, then open <a href="${esc(returnTo)}">${esc(returnTo)}</a> again in a new tab.`
    : "Ask them to do that, wait, then open the page you were on again in a new tab.";
  return `<!doctype html><meta charset="utf-8"><title>Google sign-in handed to a person</title>
<body style="font:15px/1.5 system-ui;max-width:640px;margin:48px auto;padding:0 16px">
<h1 style="font-size:20px">Google sign-in handed to a person</h1>
<p>Google refuses to sign in to an automated browser ("This browser or app may not be secure"), so browser-personas did not let this tab try.</p>
<p>${window}</p>
<p>${next} Do not retry the Google sign-in in this browser; it will be refused.</p>
<p style="color:#666">browser-personas</p>
</body>`;
}
