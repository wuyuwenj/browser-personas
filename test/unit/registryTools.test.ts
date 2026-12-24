import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addPersona, clonePersona, requestLogin, updatePersona, verifyPersona, type RegistryDeps } from "../../src/mcp/registryTools.js";
import type { VerifyResult } from "../../src/proxy/server.js";
import { allowedOrigins, jarPath, loadManifest, saveManifest } from "../../src/personas/manifest.js";
import { checkOrigin } from "../../src/personas/policy.js";

/**
 * The tools that edit the registry, without a daemon: everything they do is a file the
 * daemon re-reads on its own, which is the whole reason none of them needs a restart.
 */
describe("editing personas through the registry tools", () => {
  let dir: string;
  let deps: RegistryDeps;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bp-registry-"));
    deps = { personasDir: dir, owner: "agent-1", status: async () => null, consoleUrl: () => "http://127.0.0.1:9223/?t=abc" };
    saveManifest(dir, {
      name: "jlo",
      env: "staging",
      read_only: "cooperative",
      auth_origins: ["https://accounts.google.com"],
      accounts: [{ origin: "http://localhost:3009", username: "jlo@example.com", probe: "/admin" }],
    });
    writeFileSync(jarPath(dir, "jlo"), "sealed-jar-bytes");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("add_persona no longer asks for a daemon restart, and points at request_login and the console", () => {
    const reply = addPersona(deps, { name: "fresh", accounts: [{ origin: "https://app.example" }] }).content[0]!.text;
    expect(reply).not.toMatch(/restart/i);
    expect(reply).toContain('request_login("fresh")');
    expect(reply).toContain("http://127.0.0.1:9223/?t=abc");
  });

  it("update_persona widens the scope with a port wildcard the origin guard honours", () => {
    const reply = updatePersona(deps, { name: "jlo", add_origin: "http://localhost:*" }).content[0]!.text;
    expect(reply).toContain("reaches http://localhost:*");
    const manifest = loadManifest(dir, "jlo")!;
    expect(allowedOrigins(manifest)).toContain("http://localhost:*");
    expect(checkOrigin(manifest, "http://localhost:3010/admin").allowed).toBe(true);
    expect(checkOrigin(manifest, "http://localhost:3009/").allowed).toBe(true);
    expect(checkOrigin(manifest, "https://accounts.google.com/x").allowed).toBe(true);
    expect(checkOrigin(manifest, "http://doorvest.com/").allowed).toBe(false);
  });

  it("update_persona adds and removes a real origin, but never the last website", () => {
    expect(updatePersona(deps, { name: "jlo", add_origin: "http://localhost:3010" }).isError).toBeUndefined();
    expect(loadManifest(dir, "jlo")!.accounts!.map((a) => a.origin).sort()).toEqual(["http://localhost:3009", "http://localhost:3010"]);
    expect(updatePersona(deps, { name: "jlo", remove_origin: "http://localhost:3010" }).isError).toBeUndefined();
    const refused = updatePersona(deps, { name: "jlo", remove_origin: "http://localhost:3009" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("only website");
  });

  it("update_persona sets a probe and a username on one website and clears them with an empty string", () => {
    updatePersona(deps, { name: "jlo", probe: "/api/manager/init", username: "ops@example.com" });
    let account = loadManifest(dir, "jlo")!.accounts![0]!;
    expect(account.probe).toBe("/api/manager/init");
    expect(account.username).toBe("ops@example.com");
    updatePersona(deps, { name: "jlo", username: "" });
    account = loadManifest(dir, "jlo")!.accounts![0]!;
    expect(account.username).toBeUndefined();
    expect(updatePersona(deps, { name: "jlo", probe: "admin" }).isError).toBe(true);
  });

  it("update_persona refuses a bad origin, an unknown persona, and an empty change", () => {
    expect(updatePersona(deps, { name: "jlo", add_origin: "not an origin" }).isError).toBe(true);
    expect(updatePersona(deps, { name: "nobody", env: "x" }).isError).toBe(true);
    expect(updatePersona(deps, { name: "jlo" }).isError).toBe(true);
  });

  it("clone_persona copies the jar, the username, the probe, the fence and the auth origins", () => {
    const reply = clonePersona(deps, { from: "jlo", name: "admin3006", origin: "http://localhost:3006" }).content[0]!.text;
    expect(reply).toContain("with its saved login");
    const clone = loadManifest(dir, "admin3006")!;
    expect(clone.accounts).toEqual([{ origin: "http://localhost:3006", username: "jlo@example.com", probe: "/admin" }]);
    expect(clone.read_only).toBe("cooperative");
    expect(clone.env).toBe("staging");
    expect(clone.auth_origins).toEqual(["https://accounts.google.com"]);
    expect(clone.seeded_by).toBe("agent-1");
    expect(readFileSync(jarPath(dir, "admin3006"), "utf8")).toBe("sealed-jar-bytes");
    expect(checkOrigin(clone, "http://localhost:3009/").allowed).toBe(false);
  });

  it("clone_persona says so when the source has no login, and refuses a name that exists", () => {
    rmSync(jarPath(dir, "jlo"));
    const reply = clonePersona(deps, { from: "jlo", name: "copy", origin: "http://localhost:3006" }).content[0]!.text;
    expect(reply).toContain("no saved login");
    expect(existsSync(jarPath(dir, "copy"))).toBe(false);
    expect(clonePersona(deps, { from: "jlo", name: "jlo", origin: "http://localhost:3006" }).isError).toBe(true);
    expect(clonePersona(deps, { from: "ghost", name: "x", origin: "http://localhost:3006" }).isError).toBe(true);
  });

  it("verify_persona reports where the tab went, and how to sign in, when the daemon says no", async () => {
    const result = await verifyPersona(
      {
        ...deps,
        verify: async () => ({
          status: null,
          url: "http://localhost:3009/admin",
          landedAt: "https://accounts.google.com/signin",
          signedIn: false,
          reason: "the tab was sent to https://accounts.google.com",
          inconclusive: false,
          loginOpen: false,
        }),
      },
      "jlo",
    );
    expect(result.content[0]!.text).toContain("is NOT signed in");
    expect(result.content[0]!.text).toContain("sent to https://accounts.google.com");
    expect(result.content[0]!.text).toContain('request_login("jlo")');
  });

  it("verify_persona sends nobody to a sign-in window when one is open, or when it could not tell", async () => {
    const answer = async (over: Partial<VerifyResult>) =>
      (
        await verifyPersona(
          {
            ...deps,
            verify: async () => ({
              status: null, url: "http://localhost:3009/admin", landedAt: null, signedIn: false,
              reason: "the page did not load", inconclusive: false, loginOpen: false, ...over,
            }),
          },
          "jlo",
        )
      ).content[0]!.text;
    const open = await answer({ loginOpen: true, reason: "its sign-in window is still open" });
    expect(open).toContain("not signed in yet: its sign-in window is still open");
    expect(open).not.toContain("request_login");
    const unsure = await answer({ inconclusive: true });
    expect(unsure).toContain("Could not tell");
    expect(unsure).not.toContain("NOT signed in");
    expect(unsure).not.toContain("request_login");
  });

  it("request_login says what became of the caller's own tabs, without their query strings", async () => {
    const reply = await requestLogin(
      {
        ...deps,
        startLogin: async () =>
          ({
            persona: "jlo",
            clearedTabs: [
              { url: "http://localhost:3009/login?code=s3cret", outcome: "closed" },
              { url: "http://localhost:3009/a", outcome: "blanked" },
              { url: "http://localhost:3009/b", outcome: "left" },
            ],
          }) as never,
      },
      "jlo",
    );
    const body = reply.content[0]!.text;
    expect(body).toContain("Closed your own tab first, so the person sees one sign-in window: http://localhost:3009/login.");
    expect(body).not.toContain("s3cret");
    expect(body).toMatch(/would not close http:\/\/localhost:3009\/a,.*about:blank/);
    expect(body).toMatch(/CLOSE THIS YOURSELF NOW: your tab on http:\/\/localhost:3009\/b/);
  });

  it("request_login opens the persona's first website unless told which, and hands back the console link", async () => {
    const asked: string[] = [];
    const reply = await requestLogin(
      {
        ...deps,
        startLogin: async (persona, origin) => {
          asked.push(`${persona} ${origin}`);
          return null as never;
        },
      },
      "jlo",
    );
    expect(asked).toEqual(["jlo http://localhost:3009"]);
    // A null state means the daemon is down; the tool must say so rather than claim a window.
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toMatch(/daemon is not running/);
  });

  it("request_login describes the window and the console once the daemon has opened it", async () => {
    const reply = await requestLogin(
      {
        ...deps,
        startLogin: async () =>
          ({ persona: "jlo", url: "http://localhost:3009", currentUrl: "http://localhost:3009", signedIn: false }) as never,
      },
      "jlo",
    );
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0]!.text).toContain("sign-in window");
    expect(reply.content[0]!.text).toContain("/admin answers 2xx");
    expect(reply.content[0]!.text).toContain("http://127.0.0.1:9223/?t=abc");
    expect(reply.content[0]!.text).toContain("Google");
  });
});
