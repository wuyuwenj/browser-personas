import { describe, expect, it } from "vitest";
import { cookieSite, mergeCookies } from "../../src/personas/cookies.js";

describe("the site a cookie belongs to", () => {
  it("is the registrable domain, however the cookie spells it", () => {
    expect(cookieSite({ domain: "demopm6.rentvine.com" })).toBe("rentvine.com");
    expect(cookieSite({ domain: ".rentvine.com" })).toBe("rentvine.com");
    expect(cookieSite({ domain: ".demopm6.rentvine.com" })).toBe("rentvine.com");
    expect(cookieSite({ domain: "doorvest.com" })).toBe("doorvest.com");
  });

  it("is the bare host for localhost and addresses", () => {
    expect(cookieSite({ domain: "localhost" })).toBe("localhost");
    expect(cookieSite({ domain: "127.0.0.1" })).toBe("127.0.0.1");
  });

  it("is nothing for a cookie with no domain", () => {
    expect(cookieSite({ name: "x" })).toBeNull();
  });
});

describe("loading a jar into a context that already has cookies", () => {
  const live = [
    { name: "__rv_api__", value: "stale", domain: "demopm6.rentvine.com", path: "/" },
    { name: "__rv__acct__", value: "stale", domain: ".rentvine.com", path: "/" },
    { name: "idToken", value: "keep", domain: "doorvest.com", path: "/" },
  ];
  const jar = [
    { name: "__rv_api__", value: "fresh", domain: ".demopm6.rentvine.com", path: "/" },
    { name: "__rv__acct__", value: "fresh", domain: ".rentvine.com", path: "/" },
  ];

  it("drops every live cookie for a site the jar covers, even under another domain spelling", () => {
    const merged = mergeCookies(live, jar);
    const rentvine = merged.filter((c) => cookieSite(c) === "rentvine.com");
    expect(rentvine).toHaveLength(2);
    expect(rentvine.every((c) => c["value"] === "fresh")).toBe(true);
  });

  it("keeps the live cookies of sites the jar never saw", () => {
    const merged = mergeCookies(live, jar);
    expect(merged.find((c) => c["name"] === "idToken")?.["value"]).toBe("keep");
  });

  it("keeps the last of two jar cookies that the browser would treat as one", () => {
    const merged = mergeCookies([], [
      { name: "s", value: "first", domain: "app.example", path: "/" },
      { name: "s", value: "second", domain: "app.example", path: "/" },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.["value"]).toBe("second");
  });

  it("is just the jar when the context is empty", () => {
    expect(mergeCookies([], jar)).toEqual(jar);
  });
});
