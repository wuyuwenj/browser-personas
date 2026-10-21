import { describe, expect, it } from "vitest";
import { plainChromeArgs } from "../../src/chrome/launch.js";

describe("the plain Chrome a person signs in with", () => {
  it("has no debugger, no headless mode and no automation flag, and starts on the site", () => {
    const args = plainChromeArgs({ userDataDir: "/tmp/p", startUrl: "https://mail.google.com/" });
    expect(args.some((a) => a.startsWith("--remote-debugging"))).toBe(false);
    expect(args.some((a) => a.startsWith("--headless"))).toBe(false);
    expect(args).not.toContain("--enable-automation");
    expect(args).toContain("--user-data-dir=/tmp/p");
    expect(args[args.length - 1]).toBe("https://mail.google.com/");
  });

  it("otherwise matches the daemon's Chrome, so a relaunch of the profile reads what it wrote", () => {
    // The mock keychain in particular: cookies are encrypted with it, and a relaunch that
    // used the real one could not open them.
    const args = plainChromeArgs({ userDataDir: "/tmp/p" });
    expect(args).toContain("--use-mock-keychain");
    expect(args).toContain("--password-store=basic");
  });
});
