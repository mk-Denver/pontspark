/**
 * Unit tests for the bitcoin.co.ke bridge client: whole-KES amounts, M-Pesa
 * number extraction, the pay-request range read, and — most importantly —
 * refusing to treat a claimed number's invoice as a fiat payout.
 */
jest.mock("expo-constants", () => ({}));
jest.mock("../store/automation", () => {
  let state = { bridgeUrl: "" };
  return { useAutomation: { getState: () => state, setState: (patch: Partial<typeof state>) => void (state = { ...state, ...patch }) } };
});

import { BRIDGE_CHANNEL, bridgeBase, checkBridgeNumber, getInvoice, getPayRequest, mpesaPhone, wholeKes } from "./bridge";

const HEX64 = "ab".repeat(32);

function serve(responses: Record<string, unknown>) {
  (globalThis as { fetch?: unknown }).fetch = jest.fn(async (url: unknown) => {
    const u = String(url);
    const key = u.includes("?amount=") ? "invoice" : u.includes("/.well-known/lnurlp/") ? "payRequest" : u;
    if (!(key in responses)) return { ok: false, status: 404, json: async () => ({}) };
    const body = responses[key];
    return body instanceof Error ? Promise.reject(body) : { ok: true, json: async () => body };
  }) as unknown as typeof fetch;
}

afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  (require("../store/automation").useAutomation as { setState: (p: unknown) => void }).setState({ bridgeUrl: "" });
});

describe("wholeKes", () => {
  it.each([
    ["100", 100],
    ["1500", 1500],
    ["1000.0", 1000],
  ])("accepts whole amounts like %s", (input, expected) => {
    expect(wholeKes(input)).toBe(expected);
  });

  it.each([["99.5"], ["99.999"], ["0"], ["-5"], ["abc"], [""]])("rejects %s", (input) => {
    expect(wholeKes(input)).toBeNull();
  });
});

describe("mpesaPhone", () => {
  it("normalizes the customer's M-Pesa number for the bridge URL", () => {
    expect(mpesaPhone("mpesa_phone_ke_kes@2", { phoneNumber: "+254712345678" })).toBe("254712345678");
    expect(mpesaPhone("mpesa_phone_ke_kes@2", { phoneNumber: "0712 345 678" })).toBe("254712345678");
  });

  it("returns null for anything that isn't the M-Pesa phone channel", () => {
    expect(mpesaPhone("cash_ke_kes@2", { phoneNumber: "+254712345678" })).toBeNull();
    expect(mpesaPhone(BRIDGE_CHANNEL, { phoneNumber: "12345" })).toBeNull();
    expect(mpesaPhone(BRIDGE_CHANNEL, undefined)).toBeNull();
  });
});

describe("bridgeBase", () => {
  it("falls back to the build default", () => {
    expect(bridgeBase()).toBe("https://bitcoin.co.ke");
  });

  it("uses the user's override and strips trailing slashes", () => {
    (require("../store/automation").useAutomation as { setState: (p: unknown) => void }).setState({ bridgeUrl: "https://my.bridge.example///" });
    expect(bridgeBase()).toBe("https://my.bridge.example");
  });
});

describe("getPayRequest", () => {
  it("reads the amount range the bridge accepts", async () => {
    serve({ payRequest: { tag: "payRequest", minSendable: 1000, maxSendable: 100000000000 } });
    expect(await getPayRequest("254712345678")).toEqual({ minMsat: 1000, maxMsat: 100000000000 });
  });

  it("rejects a number without a bridge account", async () => {
    serve({ payRequest: { tag: "lnurlp" } });
    await expect(getPayRequest("254712345678")).rejects.toThrow("no M-Pesa bridge account");
  });

  it("rejects an unusable range", async () => {
    serve({ payRequest: { tag: "payRequest", minSendable: 0, maxSendable: 1000 } });
    await expect(getPayRequest("254712345678")).rejects.toThrow("unusable amount range");
  });

  it("surfaces the HTTP status", async () => {
    serve({});
    await expect(getPayRequest("254712345678")).rejects.toThrow("404");
  });
});

describe("getInvoice", () => {
  it("parses the receipt success action into the payment hash", async () => {
    serve({ invoice: {
      pr: "lnbc1500n1bridge", routes: [], converted: 1500,
      successAction: { tag: "url", description: "View your M-Pesa receipt", url: `https://bitcoin.co.ke/receipt/${HEX64}` },
    } });
    const invoice = await getInvoice("254712345678", 1500);
    expect(invoice).toEqual({ bolt11: "lnbc1500n1bridge", convertedKes: 1500, receiptUrl: `https://bitcoin.co.ke/receipt/${HEX64}`, paymentHash: HEX64 });
  });

  it("returns a receiptless invoice for a claimed number", async () => {
    serve({ invoice: { pr: "lnbc1500n1bridge", routes: [], converted: 1500 } });
    const invoice = await getInvoice("claimed@bitcoin.co.ke", 1500);
    expect(invoice.receiptUrl).toBeNull();
    expect(invoice.paymentHash).toBeNull();
  });

  it("refuses a receipt URL from somewhere else", async () => {
    serve({ invoice: {
      pr: "lnbc1500n1bridge", routes: [], converted: 1500,
      successAction: { tag: "url", url: `https://evil.example/receipt/${HEX64}` },
    } });
    expect((await getInvoice("254712345678", 1500)).receiptUrl).toBeNull();
  });

  it("refuses an invoice without a KES quote", async () => {
    serve({ invoice: { pr: "lnbc1500n1bridge", routes: [] } });
    await expect(getInvoice("254712345678", 1500)).rejects.toThrow("didn't quote a KES amount");
  });

  it("refuses an invoice whose amount isn't KES-denominated", async () => {
    serve({ invoice: { routes: [], converted: 1500 } });
    await expect(getInvoice("254712345678", 1500)).rejects.toThrow("no invoice");
  });
});

describe("checkBridgeNumber", () => {
  it("reports an M-Pesa number as automatable", async () => {
    serve({ payRequest: { tag: "payRequest", minSendable: 1000, maxSendable: 100000000000 } });
    expect(await checkBridgeNumber("254712345678")).toEqual({ minMsat: 1000, maxMsat: 100000000000 });
  });

  it("reports why a number can't be automated", async () => {
    serve({});
    expect(await checkBridgeNumber("254712345678")).toEqual({ error: "The bridge responded with 404" });
  });
});
