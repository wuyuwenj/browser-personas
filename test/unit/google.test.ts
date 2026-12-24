import { describe, expect, it } from "vitest";
import { googleSignInPage, isGoogleSignInPage, isSignInPage, signsInThroughGoogle } from "../../src/personas/google.js";

describe("spotting a Google sign-in that an automated browser cannot finish", () => {
  it("catches the address, password, second-factor and refusal pages", () => {
    for (const url of [
      "https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fvercel.com&flowName=GlifWebSignIn",
      "https://accounts.google.com/signin/v2/identifier?service=mail",
      "https://accounts.google.com/v3/signin/challenge/pwd?TL=abc",
      "https://accounts.google.com/signin/v2/challenge/totp",
      "https://accounts.google.com/v3/signin/rejected?TL=abc",
      "https://accounts.google.com/signin/rejected",
    ]) {
      expect(isGoogleSignInPage(url), url).toBe(true);
    }
  });

  it("lets a persona that is already signed in to Google pass through the chooser and consent", () => {
    for (const url of [
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&redirect_uri=y",
      "https://accounts.google.com/v3/signin/accountchooser?continue=x",
      "https://accounts.google.com/signin/oauth/consent?authuser=0",
      "https://accounts.google.com/RotateCookies",
      "https://mail.google.com/mail/u/0/",
      "https://evil.example/v3/signin/identifier",
      "not a url",
    ]) {
      expect(isGoogleSignInPage(url), url).toBe(false);
    }
  });
});

describe("spotting any sign-in page by its address", () => {
  it("knows the usual ones, and leaves ordinary pages alone", () => {
    for (const url of ["https://vercel.com/login?next=x", "https://a.test/auth/sign-in", "https://b.test/oauth2/v1/authorize", "https://accounts.google.com/v3/signin/confirmidentifier"]) {
      expect(isSignInPage(url), url).toBe(true);
    }
    for (const url of ["https://a.test/", "https://a.test/blog/login-tips", "https://docs.test/oauth/guide", "about:blank", "data:text/html,/login"]) {
      expect(isSignInPage(url), url).toBe(false);
    }
  });
});

describe("choosing a plain login from the start", () => {
  it("for Google's own sites, and for any persona that has signed in through Google before", () => {
    expect(signsInThroughGoogle({ name: "g" }, "https://mail.google.com")).toBe(true);
    expect(signsInThroughGoogle({ name: "v", auth_origins: ["https://accounts.google.com"] }, "https://vercel.com")).toBe(true);
  });

  it("not for a site with its own sign-in", () => {
    expect(signsInThroughGoogle({ name: "d", auth_origins: ["https://account.rentvine.com"] }, "https://demopm6.rentvine.com")).toBe(false);
    expect(signsInThroughGoogle(null, "https://notgoogle.com")).toBe(false);
  });
});

describe("the page an agent's tab shows instead", () => {
  it("says what happened and where to go back to, escaped", () => {
    const html = googleSignInPage("kobe<stage>", { kind: "opened" }, "https://stage-next.doorvest.com/?a=1&b=2");
    expect(html).toContain("kobe&lt;stage&gt;");
    expect(html).toContain("https://stage-next.doorvest.com/?a=1&amp;b=2");
    expect(html).toContain("has opened");
    expect(googleSignInPage("x", { kind: "running" }, null)).toContain("already open");
    expect(googleSignInPage("x", { kind: "failed", reason: "no <site>" }, null)).toContain("no &lt;site&gt;");
  });
});
