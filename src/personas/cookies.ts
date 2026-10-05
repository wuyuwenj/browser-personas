/**
 * Putting a jar back into a live browser context without leaving the old session behind.
 *
 * `Storage.setCookies` only adds. A context that already holds a cookie with the same
 * name but a different domain spelling — host-only `app.example` beside the jar's
 * `.app.example` — keeps both, the browser sends both, and the server reads whichever
 * comes first. demopm6, 10/5: a freshly saved login was refused by the daemon's existing
 * context and accepted the moment the browser was relaunched with no context to inherit.
 * So a restore REPLACES, site by site: every cookie for a site the jar knows is dropped
 * and the jar's own put in its place; sites the jar never saw are kept as they are, so a
 * login saved for one website cannot sign the persona out of another.
 */

export type CookieLike = Record<string, unknown>;

/**
 * The site a cookie belongs to, as the browser groups them: the registrable domain
 * (`demopm6.rentvine.com` and `.rentvine.com` are both `rentvine.com`), or the bare host
 * for localhost and IP addresses, which have no parent to share with.
 */
export function cookieSite(cookie: CookieLike): string | null {
  const raw = typeof cookie["domain"] === "string" ? cookie["domain"] : "";
  const host = raw.replace(/^\./, "").toLowerCase();
  if (!host) return null;
  if (host === "localhost" || /^[\d.]+$/.test(host) || host.includes(":")) return host;
  const labels = host.split(".");
  return labels.length <= 2 ? host : labels.slice(-2).join(".");
}

/** Same cookie as the browser sees it: name, exact domain spelling, path. */
function cookieKey(cookie: CookieLike): string {
  return [cookie["name"], cookie["domain"], cookie["path"] ?? "/"].map(String).join("\u0000");
}

/**
 * The cookies a context should hold after loading `jar`: the jar's own, plus whatever
 * the context already had for sites the jar does not cover.
 *
 * Within the jar, a later cookie with the same name, domain and path wins — a capture
 * can only hold one of them, and the last one written is the one the login left.
 */
export function mergeCookies(live: CookieLike[], jar: CookieLike[]): CookieLike[] {
  const covered = new Set<string>();
  const byKey = new Map<string, CookieLike>();
  for (const cookie of jar) {
    const site = cookieSite(cookie);
    if (site) covered.add(site);
    byKey.set(cookieKey(cookie), cookie);
  }
  const kept = live.filter((cookie) => {
    const site = cookieSite(cookie);
    return site !== null && !covered.has(site);
  });
  return [...kept, ...byKey.values()];
}
