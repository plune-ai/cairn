import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mailboxDoctorReport } from "../../src/mailbox/doctor.js";
import { FakeMailsac } from "./helpers.js";

const srv = new FakeMailsac("mk-doctor-NOT-REAL-77");
beforeAll(() => srv.start());
afterAll(() => srv.stop());
beforeEach(() => {
  srv.requests.length = 0;
  srv.failNext = [];
});
const report = async (env: Record<string, string>) => (await mailboxDoctorReport(env, { baseUrl: srv.baseUrl + "/api" })).join("\n");

describe("cairn doctor — test mailbox section (ADR-0023)", () => {
  it("absent: says the key is not set and calls nothing", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const text = (await mailboxDoctorReport({}, { fetch: fetchFn })).join("\n");
    expect(text).toMatch(/MAILSAC_API_KEY is not set/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("present on a private domain: the service answers, the key is never printed", async () => {
    const text = await report({ MAILSAC_API_KEY: srv.apiKey, MAILSAC_DOMAIN: "qa.example.org" });
    expect(text).toContain("✓ MAILSAC_API_KEY is set");
    expect(text).toContain("Domain: qa.example.org");
    expect(text).not.toContain("public");
    expect(text).toMatch(/✓ Mailsac answered for qa\.example\.org: key accepted \(\d+ ms\)/);
    expect(text).not.toContain(srv.apiKey);
    expect(srv.requests).toHaveLength(1);
    expect(srv.requests[0]!.path).toMatch(/^\/api\/addresses\/cairn-doctor-[0-9a-f]{12}@qa\.example\.org\/messages$/);
  });

  it("the default public domain is flagged", async () => {
    expect(await report({ MAILSAC_API_KEY: srv.apiKey })).toMatch(/⚠ Domain: mailsac\.com is public/);
    // the read goes to the same domain the report names (#355)
    expect(srv.requests.at(-1)!.path).toMatch(/^\/api\/addresses\/cairn-doctor-[0-9a-f]{12}@mailsac\.com\/messages$/);
    expect(await report({ MAILSAC_API_KEY: srv.apiKey, MAILSAC_ADDRESS: "box@team.example.org" })).toContain("Domain: team.example.org");
  });

  it("rejected: the service's reply, with neither the key nor the address", async () => {
    const wrong = "mk-WRONG-NOT-REAL-12";
    const text = await report({ MAILSAC_API_KEY: wrong, MAILSAC_ADDRESS: "private-box@team.example.org" });
    expect(text).toMatch(/✗ mailbox \(mailsac\): list messages rejected with HTTP 401 - check MAILSAC_API_KEY/);
    expect(text).not.toContain(wrong);
    expect(text).not.toContain("private-box");
  });

  it("an unreachable service is a finding, not a crash", async () => {
    srv.failNext = [503];
    expect(await report({ MAILSAC_API_KEY: srv.apiKey, MAILSAC_DOMAIN: "qa.example.org" })).toMatch(/✗ mailbox \(mailsac\): list messages failed after 1 attempts \(HTTP 503\)/);
  });
});

describe("cairn doctor — the --mailbox / MAILBOX state (#350)", () => {
  const fetchFn = vi.fn() as unknown as typeof fetch;
  const lines = async (env: Record<string, string>) => (await mailboxDoctorReport(env, { fetch: fetchFn })).join("\n");

  it("off by default: names the flag and the config key, next to the key check", async () => {
    const text = await lines({});
    expect(text).toContain("– Mailbox steps in explore/automate: off — turn on per run with --mailbox, or for every run with MAILBOX=mailsac");
    expect(text.indexOf("Mailbox steps")).toBeLessThan(text.indexOf("MAILSAC_API_KEY is not set"));
    expect(await lines({ MAILBOX: "off" })).toContain("Mailbox steps in explore/automate: off");
  });

  it("on through MAILBOX or CAIRN_MAILBOX; an unknown value is a finding, not a crash", async () => {
    expect(await lines({ MAILBOX: "mailsac" })).toContain("✓ Mailbox steps in explore/automate: on (MAILBOX=mailsac)");
    expect(await lines({ CAIRN_MAILBOX: "Mailsac" })).toContain("✓ Mailbox steps in explore/automate: on");
    expect(await lines({ MAILBOX: "imap" })).toContain("✗ Invalid MAILBOX='imap'. Allowed: off | mailsac.");
  });

  it("on with a key: the key is never printed", async () => {
    const text = await report({ MAILBOX: "mailsac", MAILSAC_API_KEY: srv.apiKey, MAILSAC_DOMAIN: "qa.example.org" });
    expect(text).toContain("✓ Mailbox steps in explore/automate: on");
    expect(text).toContain("✓ MAILSAC_API_KEY is set");
    expect(text).not.toContain(srv.apiKey);
  });
});
