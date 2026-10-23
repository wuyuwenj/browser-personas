import { describe, expect, it } from "vitest";
import { plainLanding } from "../../src/personas/plainHistory.js";

const APP = "https://stage-next.doorvest.com";

describe("deciding from a plain window's history that the sign-in is done", () => {
  it("with a probe: only once the newest visit is the probe's page", () => {
    expect(plainLanding([`${APP}/wallet`, `${APP}/login`, "https://vercel.com/login"], APP, "/wallet")).toBe(`${APP}/wallet`);
    expect(plainLanding([`${APP}/wallet/bills?x=1`, `${APP}/login`], APP, "/wallet")).toBe(`${APP}/wallet/bills?x=1`);
    // Bounced: /wallet redirected to /login, which is newer.
    expect(plainLanding([`${APP}/login`, `${APP}/wallet`], APP, "/wallet")).toBeNull();
    // Past Vercel, on the app's home page, not yet signed in to the app.
    expect(plainLanding([`${APP}/`, "https://vercel.com/login"], APP, "/wallet")).toBeNull();
    expect(plainLanding([`${APP}/walletish`], APP, "/wallet")).toBeNull();
    // On the probe's page without any sign-in on the way: a site that shows it signed out.
    const INTUIT = "https://developer.intuit.com";
    expect(plainLanding([`${INTUIT}/app/developer/homepage`, `${INTUIT}/`], INTUIT, "/app/developer/homepage")).toBeNull();
    expect(
      plainLanding([`${INTUIT}/app/developer/homepage`, "https://accounts.intuit.com/app/sign-in", `${INTUIT}/`], INTUIT, "/app/developer/homepage"),
    ).toBe(`${INTUIT}/app/developer/homepage`);
  });

  it("without a probe: back on the app, off any sign-in page, after leaving it", () => {
    const GMAIL = "https://mail.google.com";
    expect(
      plainLanding([`${GMAIL}/mail/u/0/#inbox`, "https://accounts.google.com/v3/signin/identifier", "https://workspace.google.com/gmail/"], GMAIL),
    ).toBe(`${GMAIL}/mail/u/0/#inbox`);
    expect(plainLanding([`${GMAIL}/mail/u/0/`], GMAIL)).toBeNull();
    expect(plainLanding([`${GMAIL}/signin/callback`, "https://accounts.google.com/x"], GMAIL)).toBeNull();
    expect(plainLanding(["https://accounts.google.com/v3/signin/identifier"], GMAIL)).toBeNull();
    expect(plainLanding([], GMAIL)).toBeNull();
  });
});
