import { describe, expect, it } from "vitest";
import { parseRecording, recordingCodegenSection, RECORDING_MAX_BYTES } from "../../src/case/recording.js";

const step = (action: string, extra: Record<string, unknown> = {}) => ({ action, ...extra });
const rec = (steps: unknown[]) => JSON.stringify({ schemaVersion: 1, steps });

describe("recording context", () => {
  const good = rec([
    step("Open the order", { page: { route: "/orders/:id", pageTag: "orders-v2" } }),
    step("Click the button “Pay”", {
      page: { route: "/orders/:id" },
      componentTag: "cart-summary",
      locator: { role: "button", name: "Pay", testId: { attr: "data-testid", value: "pay" }, framePath: "shop-cart >>> " },
    }),
  ]);

  it("reads a recording of the agreed shape", () => {
    const r = parseRecording(good);
    expect(r.ok).toBe(true);
  });

  it("leaves out a recording that carries what it must not, or too much", () => {
    expect(parseRecording(rec([step("Click", { locator: { role: "button" }, rect: { x: 1 } })]))).toMatchObject({ ok: false });
    expect(parseRecording(rec([step("Click", { locator: { xpath: "/html" } })]))).toMatchObject({ ok: false });
    expect(parseRecording(rec(Array.from({ length: 21 }, (_, i) => step(`Step ${i}`))))).toMatchObject({ ok: false });
    expect(parseRecording(rec([step("Click", { componentTag: "Cart Summary" })]))).toMatchObject({ ok: false });
    expect(parseRecording(rec([step("Click\u0007")]))).toMatchObject({ ok: false });
    expect(parseRecording(rec([step("Open", { page: { route: "https://shop.example.com/cart" } })]))).toMatchObject({ ok: false });
    const big = rec(Array.from({ length: 20 }, () => step("x".repeat(400), { expected: "y".repeat(2000) })));
    expect(Buffer.byteLength(big)).toBeGreaterThan(RECORDING_MAX_BYTES);
    expect(parseRecording(big)).toMatchObject({ ok: false });
    expect(parseRecording("{not json")).toEqual({ ok: false, reason: "not JSON" });
  });

  it("tells the codegen each step's page, component and recorded element, test id first", () => {
    const r = parseRecording(good);
    if (!r.ok) throw new Error(r.reason);
    const section = recordingCodegenSection(r.recording);
    expect(section).toContain("1. Open the order — page /orders/:id (variant orders-v2)");
    expect(section).toContain('2. Click the button “Pay” — page /orders/:id · component cart-summary · element: test id data-testid="pay"; role button named "Pay"; inside shadow host(s) shop-cart');
    expect(section).toContain("One Page Object per page route");
  });

  it("gives no context to a step the case does not have", () => {
    const r = parseRecording(good);
    if (!r.ok) throw new Error(r.reason);
    const section = recordingCodegenSection(r.recording, 1);
    expect(section).toContain("1. Open the order");
    expect(section).not.toContain("Pay");
  });
});
