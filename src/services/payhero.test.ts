/**
 * Unit tests for the Payhero client: credential storage, the Basic auth
 * header, status mapping, and the collection scan that decides whether money
 * for a swap really arrived.
 */
jest.mock("./secure", () => {
  const disk: Record<string, string> = {};
  return {
    getSecret: jest.fn(async (k: string) => disk[k] ?? null),
    setSecret: jest.fn(async (k: string, v: string) => { disk[k] = v; }),
    deleteSecret: jest.fn(async (k: string) => { delete disk[k]; }),
  };
});
jest.mock("expo-constants", () => ({}));

import { utf8ToBytes } from "@noble/hashes/utils.js";

import * as secure from "./secure";
import {
  base64Of,
  clearPayheroCredentials,
  findCollection,
  initiatePrompt,
  payheroCredentials,
  payheroHealthy,
  phoneTail,
  promptStatus,
  savePayheroCredentials,
  txComplete,
} from "./payhero";

function serve(status: number, body: unknown) {
  (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => ({ ok: status >= 200 && status < 300, json: async () => body, text: async () => "" })) as unknown as typeof fetch;
}

beforeEach(async () => {
  jest.mocked(secure.getSecret).mockClear();
  await savePayheroCredentials("agent", "secret");
});

afterEach(() => {
  jest.restoreAllMocks();
  delete (globalThis as { fetch?: unknown }).fetch;
  void clearPayheroCredentials();
});

describe("base64Of", () => {
  it("encodes bytes like every other base64 encoder", () => {
    expect(base64Of(utf8ToBytes("Aladdin:open sesame"))).toBe("QWxhZGRpbjpvcGVuIHNlc2FtZQ==");
    expect(base64Of(utf8ToBytes("ab"))).toBe("YWI=");
    expect(base64Of(utf8ToBytes("a"))).toBe("YQ==");
    expect(base64Of(new Uint8Array(0))).toBe("");
  });
});

describe("credentials", () => {
  it("are stored in SecureStore and read back trimmed", async () => {
    await expect(payheroCredentials()).resolves.toEqual({ username: "agent", password: "secret" });
  });

  it("disappear on clear", async () => {
    await clearPayheroCredentials();
    await expect(payheroCredentials()).resolves.toBeNull();
  });

  it("are required before any request", async () => {
    await clearPayheroCredentials();
    await expect(payheroHealthy()).rejects.toThrow("Add your Payhero credentials");
  });

  it("travel only as a Basic auth header", async () => {
    serve(200, { transactions: [] });
    await payheroHealthy();
    const call = jest.mocked(globalThis.fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe("https://backend.payhero.co.ke/api/v2/transactions?page=1&per=1");
    expect((call[1].headers as Record<string, string>).Authorization).toBe("Basic YWdlbnQ6c2VjcmV0");
  });
});

describe("txComplete", () => {
  it.each([
    ["COMPLETE", true],
    ["COMPLETED", true],
    ["SUCCESS", true],
    ["PENDING", false],
    ["PROCESSING", false],
    ["FAILED", false],
    [undefined, false],
  ])("maps %s", (status, expected) => {
    expect(txComplete({ id: "t", kes: 100, status })).toBe(expected);
  });
});

describe("promptStatus", () => {
  it("reads a completed prompt and its M-Pesa receipt", async () => {
    serve(200, { status: "SUCCESS", success: true, provider_reference: "SKQ96C7K7H" });
    await expect(promptStatus("r1")).resolves.toEqual({ status: "complete", receipt: "SKQ96C7K7H" });
    const call = jest.mocked(globalThis.fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe("https://backend.payhero.co.ke/api/v2/transaction-status?reference=r1");
  });

  it("reads a still-running prompt", async () => {
    serve(200, { status: "QUEUED", success: false });
    await expect(promptStatus("r1")).resolves.toMatchObject({ status: "pending" });
  });

  it("reads a failed prompt", async () => {
    serve(200, { status: "FAILED", success: false });
    await expect(promptStatus("r1")).resolves.toMatchObject({ status: "failed" });
  });

  it("treats a response without a status as still running", async () => {
    serve(200, { success: false });
    await expect(promptStatus("r1")).resolves.toMatchObject({ status: "pending" });
  });
});

describe("initiatePrompt", () => {
  it("pushes an M-Pesa payment and keeps its reference", async () => {
    serve(200, { success: true, transaction_reference: "pay-123" });
    await expect(initiatePrompt({ kes: 100, phone: "254712345678", channelId: "234", externalReference: "abcdefgh-xyz" })).resolves.toBe("pay-123");
    const [, init] = jest.mocked(globalThis.fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      amount: 100, phone_number: "254712345678", channel_id: 234, provider: "m-pesa", external_reference: "abcdefgh-xyz",
    });
  });

  it("caps the external reference at Payhero's limit, keeping the swap id intact", async () => {
    serve(200, { success: true, reference: "pay-123" });
    const id = "a".repeat(64);
    await initiatePrompt({ kes: 100, phone: "254712345678", channelId: "234", externalReference: id });
    const [, init] = jest.mocked(globalThis.fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).external_reference).toBe("a".repeat(50));
  });

  it("still works when Payhero names no reference", async () => {
    serve(200, { success: true });
    await expect(initiatePrompt({ kes: 100, phone: "254712345678", channelId: "234", externalReference: "x" })).resolves.toBeNull();
  });

  it("surfaces HTTP errors with the body", async () => {
    (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => "bad credentials" })) as unknown as typeof fetch;
    await expect(initiatePrompt({ kes: 100, phone: "254712345678", channelId: "234", externalReference: "x" })).rejects.toThrow("401: bad credentials");
  });
});

describe("findCollection", () => {
  const since = 1000;
  const rows: Record<string, unknown>[] = [
    { transaction_reference: "R1", status: "COMPLETE", amount: 100, created_at: "1970-01-01T00:16:40.000Z", payer: "+254712345678" },
    { transaction_reference: "R2", status: "COMPLETE", amount: 100, created_at: "1970-01-01T00:16:40.000Z", payer: "+254799999999" },
    { transaction_reference: "R3", status: "PENDING", amount: 100, created_at: "1970-01-01T00:16:40.000Z" },
    { transaction_reference: "R4", status: "COMPLETE", amount: 90, created_at: "1970-01-01T00:16:40.000Z" },
    { transaction_reference: "R5", status: "COMPLETE", amount: 100, created_at: "1970-01-01T00:15:00.000Z" },
  ];
  const page = { transactions: rows, pagination: null };

  beforeEach(() => serve(200, page));

  it("finds the exact amount received after the swap was locked", async () => {
    await expect(findCollection({ kes: 100, since })).resolves.toMatchObject({ id: "R1" });
  });

  it("prefers the receipt code the customer committed", async () => {
    await expect(findCollection({ kes: 100, since, reference: "r2" })).resolves.toMatchObject({ id: "R2" });
  });

  it("returns nothing when the committed code isn't there", async () => {
    await expect(findCollection({ kes: 100, since, reference: "nope" })).resolves.toBeNull();
  });

  it("matches the payer's phone without a committed code", async () => {
    await expect(findCollection({ kes: 100, since, payerTail: "799999999" })).resolves.toMatchObject({ id: "R2" });
  });

  it("returns nothing when the payer's phone doesn't match", async () => {
    await expect(findCollection({ kes: 100, since, payerTail: "711111111" })).resolves.toBeNull();
  });

  it("ignores unfinished, wrong-amount and too-old payments", async () => {
    await expect(findCollection({ kes: 90, since: 1200 })).resolves.toBeNull();
  });
});

describe("phoneTail", () => {
  it("keeps the last 9 digits of any Kenyan number spelling", () => {
    expect(phoneTail("+254 712 345 678")).toBe("712345678");
    expect(phoneTail("0712345678")).toBe("712345678");
    expect(phoneTail("no number")).toBe("");
  });
});
