import { copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import {
  allowedOrigins,
  findAccount,
  jarPath,
  loadManifest,
  manifestPath,
  saveManifest,
  upsertAccount,
  type PersonaManifest,
} from "../personas/manifest.js";
import { identityForOrigin } from "../personas/identity.js";
import { mergeCookies } from "../personas/cookies.js";
import { hasPolicy } from "../personas/policy.js";
import { readJar, vaultKey, writeJar, type Jar, type StoredCookie } from "../personas/vault.js";
import { captureStorageFromTabs, restoreStorage, type OpenTab } from "../personas/storage.js";
import type { OwnerId } from "./ownership.js";

export const DEFAULT_PERSONA = "default";

function manifestMtime(personasDir: string, name: string): number | undefined {
  try {
    return statSync(manifestPath(personasDir, name)).mtimeMs;
  } catch {
    return undefined;
  }
}

function jarMtime(personasDir: string, name: string): number | undefined {
  try {
    return statSync(jarPath(personasDir, name)).mtimeMs;
  } catch {
    return undefined;
  }
}

export type PersonaContext = {
  name: string;
  manifest: PersonaManifest | null;
  /** Undefined for the shared default persona, which uses Chrome's own default context. */
  browserContextId?: string;
  /** Set when a response was seen writing a cookie, so the jar is only saved when it changed. */
  dirty: boolean;
  /** mtime of manifest.yaml when `manifest` was read; a different value means re-read. */
  manifestMtime?: number;
  /**
   * mtime of the jar this context last loaded or wrote. A different value on disk means
   * a login was saved by someone else — the CLI, another daemon build — since then.
   */
  jarMtime?: number;
  /**
   * False until the jar has been put back into this context. A context that is still empty
   * because its restore has not finished must never be saved: that is how a Chrome restart
   * used to write a near-empty jar over a good login.
   */
  restored: boolean;
  /** The restore in progress, so two callers wait on one instead of interleaving theirs. */
  restoring?: Promise<number>;
};

type Upstream = {
  call: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  /** The pages agents have open in a browser context, each with a session attached to it. */
  openTabs?: (browserContextId: string | undefined) => OpenTab[];
};

/**
 * Named identities inside one browser.
 *
 * A persona is a Chrome browser context plus a cookie jar on disk. The context gives it a
 * cookie store separate from every other persona in the same process; the jar is what
 * makes the login survive a restart, which is the whole reason not to use `--isolated`.
 */
export class PersonaManager {
  #personasDir: string;
  #configDir: string;
  #upstream: Upstream;
  #contexts = new Map<string, PersonaContext>();
  /** Contexts being made, so two callers at once share one instead of making two. */
  #creating = new Map<string, Promise<PersonaContext>>();
  #leases = new Map<string, OwnerId>();
  #key: Buffer | null = null;

  constructor(personasDir: string, configDir: string, upstream: Upstream) {
    this.#personasDir = personasDir;
    this.#configDir = configDir;
    this.#upstream = upstream;
  }

  #vaultKey(): Buffer {
    this.#key ??= vaultKey(this.#configDir);
    return this.#key;
  }

  /**
   * Drop every live browser context: they belonged to a Chrome that is gone. Leases stay,
   * because the agents holding them are the same agents; the next `ensure` recreates each
   * context and replays its jar.
   */
  resetContexts(): string[] {
    const names = [...this.#contexts.keys()];
    this.#contexts.clear();
    this.#creating.clear();
    return names;
  }

  names(): string[] {
    if (!existsSync(this.#personasDir)) return [];
    return readdirSync(this.#personasDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  }

  /** Re-read a persona's manifest into its live context, so an edit takes effect at once. */
  refresh(name: string): void {
    const ctx = this.#contexts.get(name);
    if (!ctx) return;
    ctx.manifest = loadManifest(this.#personasDir, name);
    ctx.manifestMtime = manifestMtime(this.#personasDir, name);
  }

  /**
   * The persona's manifest, re-read whenever the file on disk changes.
   *
   * The console refreshes its cache explicitly, but a hand edit of manifest.yaml has no
   * such hook — and a cached copy that silently outlives the file is the same stale-cache
   * bug the console had in v0.4, entered through the other door. One stat per lookup is
   * cheaper than being wrong about a persona's fence.
   */
  manifest(name: string): PersonaManifest | null {
    const ctx = this.#contexts.get(name);
    const mtime = manifestMtime(this.#personasDir, name);
    if (ctx) {
      if (ctx.manifestMtime !== mtime) {
        ctx.manifest = loadManifest(this.#personasDir, name);
        ctx.manifestMtime = mtime;
      }
      return ctx.manifest;
    }
    return loadManifest(this.#personasDir, name);
  }

  context(name: string): PersonaContext | undefined {
    return this.#contexts.get(name);
  }

  /** Which persona a tab's browser context belongs to. Chrome's own context is the default's. */
  personaOfContext(browserContextId: string | undefined): string {
    for (const ctx of this.#contexts.values()) {
      if (ctx.browserContextId && ctx.browserContextId === browserContextId) return ctx.name;
    }
    return DEFAULT_PERSONA;
  }

  /** True when this persona restricts anything, and therefore needs request interception. */
  needsInterception(name: string): boolean {
    return hasPolicy(this.manifest(name));
  }

  /**
   * A persona marked `exclusive` is handed to one owner at a time. This is the profile
   * lease from the shell era, moved to where the conflict actually is: two agents on one
   * server-side session, not two processes on one directory.
   */
  claimLease(name: string, ownerId: OwnerId): { ok: true } | { ok: false; heldBy: OwnerId } {
    const manifest = this.manifest(name);
    if (!manifest?.exclusive) return { ok: true };
    const holder = this.#leases.get(name);
    if (holder && holder !== ownerId) return { ok: false, heldBy: holder };
    this.#leases.set(name, ownerId);
    return { ok: true };
  }

  releaseLease(name: string, ownerId: OwnerId): void {
    if (this.#leases.get(name) === ownerId) this.#leases.delete(name);
  }

  leaseHolder(name: string): OwnerId | null {
    return this.#leases.get(name) ?? null;
  }

  /**
   * Make sure a persona has a live browser context, restoring its cookies the first time.
   * The default persona deliberately maps to Chrome's own default context, so a setup with
   * no personas at all pays nothing for this machinery.
   */
  async ensure(name: string): Promise<PersonaContext> {
    const existing = this.#contexts.get(name);
    if (existing) {
      if (existing.restoring) await existing.restoring.catch(() => 0);
      await this.syncJar(name).catch(() => false);
      return existing;
    }
    const creating = this.#creating.get(name);
    if (creating) return creating;
    const run = this.#create(name).finally(() => {
      if (this.#creating.get(name) === run) this.#creating.delete(name);
    });
    this.#creating.set(name, run);
    return run;
  }

  async #create(name: string): Promise<PersonaContext> {
    const manifest = loadManifest(this.#personasDir, name);

    if (name === DEFAULT_PERSONA) {
      const ctx: PersonaContext = { name, manifest, dirty: false, restored: false };
      this.#contexts.set(name, ctx);
      await this.restore(name).catch(() => 0);
      return ctx;
    }

    const created = await this.#upstream.call("Target.createBrowserContext", {});
    const browserContextId =
      typeof created["browserContextId"] === "string" ? (created["browserContextId"] as string) : undefined;
    const ctx: PersonaContext = { name, manifest, browserContextId, dirty: false, restored: false };
    this.#contexts.set(name, ctx);

    await this.restore(name);
    return ctx;
  }

  /**
   * Put a persona's saved session back into its live context: cookies first, then any web
   * storage. Storage replay needs a document on each origin, so it costs a throwaway tab
   * per origin and only runs for personas that actually captured some.
   *
   * One restore at a time per persona; a second caller waits for the running one.
   */
  restore(name: string): Promise<number> {
    const ctx = this.#contexts.get(name);
    if (!ctx) return Promise.resolve(0);
    const previous = ctx.restoring ?? Promise.resolve(0);
    const run = previous
      .catch(() => 0)
      .then(() => this.#restore(ctx))
      .finally(() => {
        if (ctx.restoring === run) ctx.restoring = undefined;
      });
    ctx.restoring = run;
    return run;
  }

  async #restore(ctx: PersonaContext): Promise<number> {
    const name = ctx.name;
    // Stat before reading: a write landing in between then looks new next time, rather
    // than being marked as already loaded.
    ctx.jarMtime = jarMtime(this.#personasDir, name);
    const jar = readJar(jarPath(this.#personasDir, name), this.#vaultKey());
    this.fillIdentities(name, jar);
    if (jar.cookies.length > 0) {
      const scope: Record<string, unknown> = {};
      if (ctx.browserContextId) scope["browserContextId"] = ctx.browserContextId;
      // Replace, site by site, rather than add: a stale same-name cookie left in the
      // context would otherwise be sent beside the jar's and could win (see cookies.ts).
      const current = await this.#upstream.call("Storage.getCookies", scope);
      const live = Array.isArray(current["cookies"]) ? (current["cookies"] as StoredCookie[]) : [];
      const merged = mergeCookies(live, jar.cookies);
      await this.#upstream.call("Storage.clearCookies", scope);
      await this.#upstream.call("Storage.setCookies", { ...scope, cookies: merged }).catch(async () => {
        // Chrome refuses the whole batch over one cookie it will not take. The context is
        // already cleared, so put back every cookie it does take rather than none.
        for (const cookie of merged) {
          await this.#upstream.call("Storage.setCookies", { ...scope, cookies: [cookie] }).catch(() => undefined);
        }
      });
    }
    if (Object.keys(jar.storage).length > 0) {
      await restoreStorage(
        { send: (method, params, sessionId) => this.#upstream.call(method, params ?? {}, sessionId) },
        jar.storage,
        ctx.browserContextId,
      ).catch(() => 0);
    }
    ctx.restored = true;
    return jar.cookies.length;
  }

  /**
   * Load the jar again if it changed on disk since this context last saw it.
   *
   * A login saved outside the daemon — `browser-personas login` runs its own browser and
   * writes the jar directly — was otherwise invisible until a restart: the context outlives
   * every reconnect, and restore only ran when the context was first made. One stat per
   * call, so it is cheap enough to run before every new tab.
   */
  async syncJar(name: string): Promise<boolean> {
    const ctx = this.#contexts.get(name);
    if (!ctx) return false;
    const onDisk = jarMtime(this.#personasDir, name);
    if (onDisk === undefined || onDisk === ctx.jarMtime) return false;
    await this.restore(name);
    return true;
  }

  /**
   * Write a persona's current session back to disk. Values never pass through a log.
   *
   * What is written is the live session merged, site by site, over what was saved: a site
   * the context holds cookies for replaces the saved ones, and a site it holds none for
   * keeps them. A context that lost its cookies — a restore that failed, a browser that
   * came back empty — therefore cannot erase a login. Storage is read only from tabs
   * agents already have open. The jar is rewritten only when something changed, and the
   * version it replaces is kept beside it as `cookies.enc.prev`.
   */
  async persist(name: string): Promise<number> {
    const ctx = this.#contexts.get(name);
    if (!ctx || !ctx.restored || ctx.restoring) return 0;
    // A jar newer than anything this context has seen is a fresh login saved elsewhere.
    // Writing the live cookies now would replace it with the session it was meant to
    // fix — so load it instead, and let the next persist save the merged result.
    if (await this.syncJar(name)) return 0;
    const params: Record<string, unknown> = {};
    if (ctx.browserContextId) params["browserContextId"] = ctx.browserContextId;
    const result = await this.#upstream.call("Storage.getCookies", params);
    const live = Array.isArray(result["cookies"]) ? (result["cookies"] as StoredCookie[]) : [];

    const path = jarPath(this.#personasDir, name);
    const previous = readJar(path, this.#vaultKey());
    const cookies = mergeCookies(previous.cookies, live) as StoredCookie[];

    const origins = new Set([...Object.keys(previous.storage), ...this.#accountOrigins(name)]);
    const fresh = await captureStorageFromTabs(
      { send: (method, p, sessionId, timeoutMs) => this.#upstream.call(method, p ?? {}, sessionId, timeoutMs) },
      this.#upstream.openTabs?.(ctx.browserContextId) ?? [],
      origins,
    ).catch(() => ({}));
    const storage = { ...previous.storage, ...fresh };

    if (cookies.length === 0 && Object.keys(storage).length === 0) return 0;
    const next = { version: 2 as const, cookies, storage };
    if (sameJar(previous, next)) {
      ctx.dirty = false;
      return cookies.length;
    }
    if (existsSync(path)) copyFileSync(path, `${path}.prev`);
    writeJar(path, this.#vaultKey(), next);
    ctx.jarMtime = jarMtime(this.#personasDir, name);
    this.fillIdentities(name, next);
    ctx.dirty = false;
    return cookies.length;
  }

  #accountOrigins(name: string): string[] {
    const out: string[] = [];
    for (const account of this.manifest(name)?.accounts ?? []) {
      try {
        out.push(new URL(account.origin).origin);
      } catch {
        /* a malformed origin in a hand-edited manifest */
      }
    }
    return out;
  }

  /**
   * Name the account on every website the jar holds a session for, when nobody has yet.
   *
   * The login flow learns who signed in, but a login is not the only way a session gets
   * into a jar: an agent signs in inside its own tab, a jar is copied from a sibling
   * persona, a hand edit drops the field. Those all left the console showing an origin
   * with no name under it. The token in the jar names the user regardless of how it got
   * there, so this runs whenever a jar is read or written. A name someone typed is never
   * replaced; only an empty one is filled.
   */
  fillIdentities(name: string, jar: Jar): void {
    const manifest = loadManifest(this.#personasDir, name);
    if (!manifest?.accounts?.length) return;
    let next = manifest;
    for (const account of manifest.accounts) {
      if (account.username) continue;
      const identity = identityForOrigin(account.origin, jar);
      if (!identity) continue;
      const current = findAccount(next, account.origin);
      next = upsertAccount(next, { ...(current ?? { origin: account.origin }), username: identity });
    }
    if (next === manifest) return;
    saveManifest(this.#personasDir, next);
    this.refresh(name);
  }

  /**
   * Persist every named persona. Deliberately unconditional rather than gated on a
   * "cookies changed" signal: detecting that needs the Network domain enabled, which
   * depends on what the client happened to ask for, and a missed save means a persona
   * silently logged out on the next restart. One getCookies per persona is cheap.
   */
  async persistAll(): Promise<void> {
    for (const name of [...this.#contexts.keys()]) {
      if (name !== DEFAULT_PERSONA) await this.persist(name).catch(() => 0);
    }
  }

  markDirty(name: string): void {
    const ctx = this.#contexts.get(name);
    if (ctx) ctx.dirty = true;
  }

  origins(name: string): string[] {
    const manifest = this.manifest(name);
    return manifest ? allowedOrigins(manifest) : [];
  }
}

/** Whether two jars hold the same session, ignoring the order cookies were listed in. */
function sameJar(a: Jar, b: Jar): boolean {
  const key = (c: StoredCookie) => `${c.name}\u0000${c.domain}\u0000${c.path ?? "/"}`;
  const cookies = (j: Jar) =>
    JSON.stringify(
      [...j.cookies]
        .map((c) => [key(c), c.value, c.expires] as const)
        .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
    );
  return cookies(a) === cookies(b) && JSON.stringify(a.storage) === JSON.stringify(b.storage);
}
