import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  addPersona,
  clonePersona,
  listPersonas,
  manifestFromArgs,
  notePersona,
  removePersona,
  requestLogin,
  text,
  updatePersona,
  verifyPersona,
  type RegistryDeps,
} from "./registryTools.js";
import type { LoginRequestResult, VerifyResult } from "../proxy/server.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonStatus } from "../proxy/status.js";

const REGISTRY_TOOLS = [
  {
    name: "list_personas",
    description:
      "List the browser identities available to you: who each one is, what it may reach, " +
      "whether another agent is already using it (a shared login means your actions are " +
      "attributed to the same user), and any notes agents have left. Call this before " +
      "browsing when the task needs a particular signed-in user.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "use_persona",
    description:
      "Browse as a persona from now on. Every page you open after this call is signed in as " +
      "that identity; pages already open stay as they were. Call list_personas first to see " +
      "who is available. Use \"default\" to go back to the shared, anonymous browser.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Persona name, or \"default\"" } },
      required: ["name"],
    },
  },
  {
    name: "verify_persona",
    description:
      "Check whether a persona is still signed in: the daemon opens its probe page in the " +
      "persona's own browser context and reports where the tab landed and what the app " +
      "answered. Use it when a page unexpectedly shows a login screen, or after a login. It never " +
      "opens a sign-in window. If you looked in a tab of your own instead, close that tab before asking " +
      "a person to sign in: the request_login window is the only one that saves the login.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Persona name" } },
      required: ["name"],
    },
  },
  {
    name: "note_persona",
    description:
      "Leave a note on a persona for whoever uses it next. Give ttl_hours for anything about " +
      "DATA state (a fixture you consumed, a record mid-flow); leave it off for facts about " +
      "who the persona is.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        note: { type: "string" },
        ttl_hours: { type: "number", description: "Expire the note after this many hours" },
      },
      required: ["name", "note"],
    },
  },
  {
    name: "add_persona",
    description:
      "Register a new persona. It is usable at once, no restart needed, but has no login " +
      "until a human signs it in (request_login) or an existing identity is copied onto it " +
      "(clone_persona).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        origin: { type: "string", description: "The app this persona signs in to" },
        username: { type: "string" },
        probe: { type: "string", description: "Path that returns 200 only when signed in" },
        env: { type: "string" },
        exclusive: { type: "boolean" },
        read_only: { type: "string", enum: ["strict", "inspect", "cooperative"] },
      },
      required: ["name", "origin"],
    },
  },
  {
    name: "remove_persona",
    description: "Delete a persona and shred its cookie jar. Refused while an agent is using it.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  },
  {
    name: "update_persona",
    description:
      "Change a persona in place; every change is live for the next tab, no restart. Widen or " +
      "narrow what it may reach (add_origin / remove_origin — `http://localhost:*` means any " +
      "port on localhost), or set the probe path or username of one of its websites.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        add_origin: { type: "string", description: "An origin to allow, e.g. http://localhost:3010 or http://localhost:*" },
        remove_origin: { type: "string" },
        origin: { type: "string", description: "Which of its websites probe/username apply to (default: the first)" },
        probe: { type: "string", description: "Path that answers 200 only when signed in, e.g. /admin; empty string clears it" },
        username: { type: "string", description: "Who the account is; empty string clears it" },
        description: { type: "string" },
        env: { type: "string" },
      },
      required: ["name"],
    },
  },
  {
    name: "clone_persona",
    description:
      "Make a new persona that is the SAME signed-in identity under a new name and origin, " +
      "copying the saved login so no one has to sign in again. For the same app on another " +
      "port or host (a worktree's dev server), prefer this over add_persona.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Persona to copy" },
        name: { type: "string", description: "Name of the copy" },
        origin: { type: "string", description: "The origin the copy may reach, e.g. http://localhost:3006" },
        description: { type: "string" },
        env: { type: "string" },
      },
      required: ["from", "name", "origin"],
    },
  },
  {
    name: "request_login",
    description:
      "Close your own check tab before asking a person to sign in: the window this opens is the only one " +
      "that saves the login, and a sign-in typed into your tab is lost. Your own tabs on the persona's " +
      "websites or on a sign-in page are closed for you, and the reply names them; other agents' tabs are " +
      "left alone. " +
      "Asks the person at this machine to sign a persona in: a visible Chrome window opens on the " +
      "persona's website, the session is saved as soon as the app accepts it, and the reply " +
      "carries the console link for them to watch or finish by hand. Call verify_persona afterwards. " +
      "Google sign-ins are handled for you: Google refuses any automated window, so a site that signs in " +
      "through Google gets a plain window, and a tab of yours that reaches Google's sign-in page is " +
      "answered with a note and opens one by itself. Never retry Google's sign-in in your own tab.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        origin: { type: "string", description: "Which of its websites to sign in to (default: the first)" },
        plain: {
          type: "boolean",
          description:
            "Force a Chrome with no debugger attached. Nothing can watch it, so the person quits it (⌘Q) " +
            "when done and the session is read from its profile as it exits. Chosen automatically for Google.",
        },
      },
      required: ["name"],
    },
  },
] as const;

export type RegistryOptions = {
  personasDir: string;
  configDir: string;
  owner: string;
  daemonUrl: string;
};

/**
 * The daemon's state endpoint is token-gated, because the console writes credentials
 * through the same surface. This server runs as the same user on the same machine, so it
 * reads the token from the config directory rather than being handed one.
 */
function consoleToken(configDir: string): string | null {
  try {
    return readFileSync(join(configDir, "run", "console.token"), "utf8").trim();
  } catch {
    return null;
  }
}

async function daemonFetch(
  options: RegistryOptions,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<Response | null> {
  const token = consoleToken(options.configDir);
  try {
    return await fetch(`${options.daemonUrl}${path}`, {
      method: init.method ?? "GET",
      signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
      headers: {
        ...(token ? { "x-console-token": token } : {}),
        ...(init.body !== undefined ? { "content-type": "application/json", origin: options.daemonUrl } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    return null;
  }
}

/**
 * The registry: nine tools and one prompt, nothing else.
 *
 * It used to re-export chrome-devtools-mcp's whole toolset as well, so one entry could
 * carry everything. That doubled the schema every agent loads on every session and tied
 * this project to each upstream tool change, for one feature — a notice that is now
 * carried by `list_personas` instead. Browsing stays with chrome-devtools-mcp, unchanged,
 * through the shim. This server is optional and small.
 */
export async function startRegistry(options: RegistryOptions): Promise<void> {
  const deps: RegistryDeps = {
    personasDir: options.personasDir,
    owner: options.owner,
    status: async () => {
      const res = await daemonFetch(options, "/status");
      if (!res?.ok) return null;
      return (await res.json()) as DaemonStatus;
    },
    // The daemon checks from inside the persona's own browser context, which is the only
    // place the persona's cookies exist. This server has no browser of its own.
    verify: async (persona) => {
      const res = await daemonFetch(options, `/api/personas/${encodeURIComponent(persona)}/verify`, {
        method: "POST",
        body: {},
        // It may wait for a login to be saved and for a slow page; giving up sooner reads
        // as "the daemon is not running".
        timeoutMs: 60_000,
      });
      if (!res?.ok) return null;
      return (await res.json()) as VerifyResult;
    },
    startLogin: async (persona, origin, plain) => {
      const res = await daemonFetch(options, `/api/personas/${encodeURIComponent(persona)}/login`, {
        method: "POST",
        // The owner is what lets the daemon tell this agent's tabs from everyone else's.
        body: { owner: options.owner, ...(origin ? { origin } : {}), ...(plain ? { plain: true } : {}) },
        // Closing tabs, filling the profile and starting Chrome all come before the reply, and
        // giving up early would call a daemon down that is about to open the window.
        timeoutMs: 60_000,
      });
      if (!res) return null;
      const json = (await res.json()) as LoginRequestResult & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Could not start a login (${res.status}).`);
      return json;
    },
    consoleUrl: () => {
      const token = consoleToken(options.configDir);
      return token ? `${options.daemonUrl.replace(/\/$/, "")}/?t=${token}` : null;
    },
  };

  const server = new Server(
    { name: "browser-personas", version: "0.11.0" },
    { capabilities: { tools: {}, prompts: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...REGISTRY_TOOLS] }));

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      { name: "personas", description: "Show the browser identities available to you and who is using them." },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async () => {
    const listing = await listPersonas(deps);
    return {
      messages: [{ role: "user" as const, content: { type: "text" as const, text: listing.content[0]?.text ?? "" } }],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    switch (request.params.name) {
      case "list_personas":
        return listPersonas(deps);
      case "use_persona": {
        const name = String(args["name"] ?? "");
        const res = await daemonFetch(options, `/api/owners/${encodeURIComponent(options.owner)}/persona`, {
          method: "POST",
          body: { persona: name },
        });
        if (!res) return text("The browser-personas daemon is not running. Start it with: browser-personas start", true);
        const json = (await res.json()) as {
          error?: string;
          persona?: string;
          previous?: string;
          sharedWith?: string[];
        };
        if (!res.ok) return text(json.error ?? "Could not switch persona.", true);
        const shared = json.sharedWith?.length
          ? ` Shared login: ${json.sharedWith.join(", ")} also hold "${json.persona}", so every action is ` +
            `attributed to the same signed-in user, and a sign-out by any of you signs out all of you.`
          : "";
        return text(
          `Now browsing as "${json.persona}" (was "${json.previous}"). New pages open signed in as ` +
            `this persona; pages already open are unchanged.${shared}`,
        );
      }
      case "verify_persona":
        return verifyPersona(deps, String(args["name"] ?? ""));
      case "note_persona":
        return notePersona(
          deps,
          String(args["name"] ?? ""),
          String(args["note"] ?? ""),
          typeof args["ttl_hours"] === "number" ? args["ttl_hours"] : undefined,
        );
      case "add_persona":
        return addPersona(deps, manifestFromArgs(args));
      case "remove_persona":
        return removePersona(deps, String(args["name"] ?? ""));
      case "update_persona": {
        const str = (key: string) => (typeof args[key] === "string" ? (args[key] as string) : undefined);
        return updatePersona(deps, {
          name: String(args["name"] ?? ""),
          origin: str("origin"),
          add_origin: str("add_origin"),
          remove_origin: str("remove_origin"),
          probe: str("probe"),
          username: str("username"),
          description: str("description"),
          env: str("env"),
        });
      }
      case "clone_persona":
        return clonePersona(deps, {
          from: String(args["from"] ?? ""),
          name: String(args["name"] ?? ""),
          origin: String(args["origin"] ?? ""),
          description: typeof args["description"] === "string" ? args["description"] : undefined,
          env: typeof args["env"] === "string" ? args["env"] : undefined,
        });
      case "request_login":
        return requestLogin(
          deps,
          String(args["name"] ?? ""),
          typeof args["origin"] === "string" ? args["origin"] : undefined,
          args["plain"] === true,
        );
      default:
        return text(`Unknown tool: ${request.params.name}`, true);
    }
  });

  await server.connect(new StdioServerTransport());
}

export { text };
