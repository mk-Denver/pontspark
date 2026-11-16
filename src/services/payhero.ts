/**
 * Payhero: a Kenyan payments aggregator (https://payhero.co.ke). The agent
 * uses it for the receiving side of a swap — pushing an M-Pesa prompt to the
 * customer's phone, and checking that money for a swap actually arrived before
 * the agent releases the bitcoin. Credentials live only in SecureStore and
 * travel nowhere but Payhero's own API. Pontspark has no server, so results
 * are polled, never received by webhook.
 */
import { utf8ToBytes } from "@noble/hashes/utils.js";

import { deleteSecret, getSecret, setSecret } from "./secure";

const BASE = "https://backend.payhero.co.ke/api/v2";
const TIMEOUT_MS = 15_000;
const KEYS = { username: "payhero.username", password: "payhero.password" } as const;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 over bytes, for the Basic auth header. */
export function base64Of(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += ALPHABET[b0 >> 2];
    out += ALPHABET[((b0 & 3) << 4) | (b1 === undefined ? 0 : b1 >> 4)];
    out += b1 === undefined ? "=" : ALPHABET[((b1 & 15) << 2) | (b2 === undefined ? 0 : b2 >> 6)];
    out += b2 === undefined ? "=" : ALPHABET[b2 & 63];
  }
  return out;
}

export interface PayheroCredentials {
  username: string;
  password: string;
}

export async function payheroCredentials(): Promise<PayheroCredentials | null> {
  const [username, password] = await Promise.all([getSecret(KEYS.username), getSecret(KEYS.password)]);
  return username && password ? { username, password } : null;
}

export async function savePayheroCredentials(username: string, password: string): Promise<void> {
  await Promise.all([setSecret(KEYS.username, username.trim()), setSecret(KEYS.password, password.trim())]);
}

export async function clearPayheroCredentials(): Promise<void> {
  await Promise.all([deleteSecret(KEYS.username), deleteSecret(KEYS.password)]);
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const creds = await payheroCredentials();
  if (!creds) throw new Error("Add your Payhero credentials in settings first");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Basic ${base64Of(utf8ToBytes(`${creds.username}:${creds.password}`))}`,
        "Content-Type": "application/json",
        ...init?.headers,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Payhero responded with ${res.status}${body ? `: ${body.slice(0, 160)}` : ""}`);
    }
    return await res.json();
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error("Payhero took too long to respond");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// -- transactions ------------------------------------------------------------

export interface PayheroTx {
  id: string;
  /** Which transaction a status read is about. */
  status?: string;
  /** Absolute KES the payment moved; fees are negative and never match. */
  kes: number;
  /** Payhero's own reference; an M-Pesa receipt code for collected payments. */
  reference?: string;
  /** The phone the money came from, when the record names one. */
  payer?: string;
  createdAt?: number;
}

/**
 * Only completed payments are money that arrived. Statuses seen in the wild:
 * QUEUED, PENDING, PROCESSING, COMPLETE, FAILED, INVALID_REQUEST — and some
 * listing rows carry no status at all, in which case the row itself is the
 * evidence and the caller decides.
 */
export const txComplete = (tx: PayheroTx): boolean =>
  !!tx.status && ["COMPLETE", "COMPLETED", "SUCCESS", "SUCCESSFUL"].includes(tx.status.toUpperCase());

const unixOf = (iso: unknown): number | undefined => {
  if (typeof iso !== "string") return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : undefined;
};

function normalizeTx(v: Record<string, unknown>): PayheroTx | null {
  const id = [v.transaction_reference, v.reference, v.provider_reference, v.id].find(
    (x) => typeof x === "string" || typeof x === "number",
  );
  const amount = typeof v.amount === "number" ? Math.abs(v.amount) : NaN;
  if (id === undefined || !Number.isFinite(amount) || amount <= 0) return null;
  const phoneish = [v.payer, v.phone_number, v.sender_phone].find((x) => typeof x === "string" && /\d{9}/.test(x));
  return {
    id: String(id),
    status: typeof v.status === "string" ? v.status : undefined,
    kes: amount,
    reference: typeof v.transaction_reference === "string" ? v.transaction_reference : undefined,
    payer: typeof phoneish === "string" ? phoneish : undefined,
    createdAt: unixOf(v.created_at),
  };
}

/** Last 9 digits of whatever a string carries — how Kenyan numbers line up. */
export function phoneTail(s: string): string {
  return (s.replace(/\D/g, "").match(/\d{9}$/) ?? [""])[0];
}

/** Settings check: credentials are present and Payhero answers them. */
export async function payheroHealthy(): Promise<boolean> {
  const v = await request("/transactions?page=1&per=1");
  return !!v && typeof v === "object" && Array.isArray((v as { transactions?: unknown }).transactions);
}

/** A payment's description names the payer; this is where their phone shows up. */
function payerMatches(tx: PayheroTx, payerTail?: string): boolean {
  if (!payerTail) return true;
  const haystack = [tx.payer ?? "", tx.reference ?? ""].join(" ").replace(/\D/g, "");
  return haystack.includes(payerTail);
}

/**
 * Push a payment prompt to a customer's M-Pesa phone. The money settles into
 * the agent's registered till, paybill or bank account; the returned reference
 * is what later status reads are keyed on. Returns null when Payhero accepted
 * the request but named no reference — the push may still reach the phone, so
 * verification falls back to scanning the account's transactions.
 */
export async function initiatePrompt(params: {
  kes: number;
  phone: string;
  channelId: string;
  externalReference: string;
}): Promise<string | null> {
  const v = await request("/payments", {
    method: "POST",
    body: JSON.stringify({
      amount: params.kes,
      phone_number: params.phone,
      channel_id: Number(params.channelId),
      provider: "m-pesa",
      external_reference: params.externalReference.slice(0, 50),
      callback_url: "#", // Pontspark has no server; results are polled.
    }),
  });
  const obj = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const ref = [obj.transaction_reference, obj.reference, obj.order_tracking_id, obj.id].find(
    (x) => typeof x === "string" && x || typeof x === "number",
  );
  return ref === undefined ? null : String(ref);
}

export interface PromptStatus {
  status: "complete" | "pending" | "failed";
  /** The M-Pesa receipt Payhero saw for this prompt, when it has one. */
  receipt?: string;
}

/**
 * One status read for a prompt Payhero accepted, keyed by the reference the
 * push returned. Payhero's status endpoint reports the M-Pesa receipt as
 * `provider_reference` and does not repeat the amount, so nothing here may
 * require one. Anything that isn't SUCCESS or FAILED is still queued.
 */
export async function promptStatus(reference: string): Promise<PromptStatus> {
  const v = await request(`/transaction-status?reference=${encodeURIComponent(reference)}`);
  const obj = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const status = typeof obj.status === "string" ? obj.status.toUpperCase() : "";
  const receipt = [obj.provider_reference, obj.third_party_reference].find(
    (x): x is string => typeof x === "string" && x.length > 0,
  );
  if (status === "SUCCESS") return { status: "complete", receipt };
  if (status === "FAILED") return { status: "failed", receipt };
  return { status: "pending", receipt };
}

/**
 * Scan the account's recent transactions for the customer's payment: the
 * exact amount, from the payer's phone, after the swap was secured, and —
 * strongest signal — matching the receipt code the customer committed.
 * Returns null when nothing matches well enough to release bitcoin for.
 */
export async function findCollection(params: {
  kes: number;
  payerTail?: string;
  since: number;
  reference?: string;
}): Promise<PayheroTx | null> {
  const withRef: PayheroTx[] = [];
  const withoutRef: PayheroTx[] = [];
  for (let page = 1; page <= 3; page++) {
    const v = await request(`/transactions?page=${page}&per=20`);
    const rows = v && typeof v === "object" ? (v as { transactions?: unknown }).transactions : null;
    if (!Array.isArray(rows)) break;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const tx = normalizeTx(row as Record<string, unknown>);
      if (!tx || tx.kes !== params.kes) continue;
      if (tx.createdAt !== undefined && tx.createdAt < params.since) continue;
      if (tx.status !== undefined && !txComplete(tx)) continue;
      const ref = params.reference?.trim().toUpperCase();
      if (ref && [tx.reference, tx.id].some((r) => r?.toUpperCase() === ref)) withRef.push(tx);
      else if (!ref && payerMatches(tx, params.payerTail)) withoutRef.push(tx);
    }
    const pagination = (v as { pagination?: { next_page?: number | null } }).pagination;
    if (!pagination?.next_page) break;
  }
  return withRef[0] ?? withoutRef[0] ?? null;
}
