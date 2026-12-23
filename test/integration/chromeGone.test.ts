import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { BrowserPersonasDaemon } from "../../src/proxy/server.js";

/**
 * Chrome closing on its own used to leave a daemon that kept its port and answered
 * nothing: every agent call waited out its deadline, and the first `/json/version`
 * crashed the process on an unhandled rejection. The daemon now relaunches the browser,
 * answers an error while it is gone, and reports when it cannot get one back.
 */
describe("the daemon's Chrome goes away", () => {
  let profile: string;
  let daemon: BrowserPersonasDaemon;
  const lost: Error[] = [];

  async function start(relaunchDelaysMs: number[]): Promise<void> {
    profile = mkdtempSync(join(tmpdir(), "bp-gone-"));
    daemon = new BrowserPersonasDaemon({
      port: 0,
      host: "127.0.0.1",
      userDataDir: profile,
      headless: true,
      sweepIntervalMs: 0,
      relaunchDelaysMs,
      onChromeLost: (error) => lost.push(error),
    });
    await daemon.start();
  }

  afterEach(async () => {
    await daemon.stop();
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    lost.length = 0;
  });

  const until = async (check: () => boolean, ms: number): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("condition not met in time");
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  const connect = (owner: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/devtools/browser/bp?owner=${owner}`);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });

  it("answers HTTP with an error while the browser is gone, then relaunches it", async () => {
    await start([1_000]);
    const before = daemon.chromePid;
    expect(before).not.toBeNull();

    const agent = await connect("a");
    const closed = new Promise<number>((resolve) => agent.once("close", (code) => resolve(code)));

    process.kill(before!, "SIGKILL");
    await until(() => daemon.chromePid === null, 5_000);

    // The gap: nothing to ask, so the answer is an error, not silence and not a crash.
    const gap = await fetch(`http://127.0.0.1:${daemon.port}/json/version`);
    expect(gap.status).toBe(502);
    expect(await agent.readyState).not.toBe(WebSocket.OPEN);
    expect(await closed).toBe(1011);

    await until(() => daemon.status().chromeAlive && daemon.chromePid !== before, 15_000);
    const after = await fetch(`http://127.0.0.1:${daemon.port}/json/version`);
    expect(after.status).toBe(200);

    // The new browser is a working one: a fresh agent can talk to it.
    const next = await connect("b");
    const reply = new Promise<Record<string, unknown>>((resolve) => {
      next.once("message", (data) => resolve(JSON.parse(String(data)) as Record<string, unknown>));
    });
    next.send(JSON.stringify({ id: 1, method: "Target.getTargets", params: {} }));
    const msg = await reply;
    expect(msg["id"]).toBe(1);
    expect(msg["result"]).toBeDefined();
    next.terminate();
    expect(lost).toHaveLength(0);
  }, 60_000);

  it("reports when no relaunch succeeds", async () => {
    await start([0, 0]);
    const pid = daemon.chromePid!;
    // Make the relaunch impossible: the Chrome it would start is not there.
    daemon.options.chromePath = join(profile, "no-such-chrome");
    process.kill(pid, "SIGKILL");
    await until(() => lost.length > 0, 15_000);
    expect(lost[0]!.message).toContain("Chrome not found");
    expect(daemon.status().chromeAlive).toBe(false);
  }, 60_000);
});
