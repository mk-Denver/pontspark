/**
 * The bitcoin.co.ke LNURL bridge: every Kenyan M-Pesa phone number has a
 * Lightning address on the bridge, and paying an invoice for it delivers KES
 * to that number over M-Pesa.
 *
 * A swap agent uses the bridge to fulfill the fiat side of a swap it accepted:
 * it checks the customer's number, requests a KES-denominated invoice, and pays
 * it from its own wallet. The payout stays inside the agent-coordinated swap —
 * the receipt that comes back becomes the swap's payment reference.
 *
 * Numbers a person has claimed for themselves bypass M-Pesa entirely (they are
 * paid in bitcoin, p2p), so an automated payout only proceeds when the invoice
 * carries the bridge's M-Pesa receipt success action; anything else fails
 * closed to the manual flow.
 */
import { config } from "./config";
import { useAutomation } from "../store/automation";
import { validateDetails } from "../lib/channels";

const DEFAULT_BRIDGE = "https://bitcoin.co.ke";
const TIMEOUT_MS = 15_000;
const HEX64 = /^[0-9a-f]{64}$/;

/** The registry channel the bridge serves: Kenyan M-Pesa phone numbers. */
export const BRIDGE_CHANNEL = "mpesa_phone_ke_kes";

export function bridgeBase(): string {
  const custom = useAutomation.getState().bridgeUrl.trim();
  const base = custom || config.mpesaBridge || DEFAULT_BRIDGE;
  return base.replace(/\/+$/, "");
}

/** Whole KES from a terms amount string, or null when it isn't a whole number. */
export function wholeKes(amount: string): number | null {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return null;
  return n;
}

/**
 * The M-Pesa phone a payout should go to, normalized the way the registry does
 * (`+2547…`), stripped for the bridge URL (`2547…`). Null when the channel
 * isn't the M-Pesa phone channel or the details don't validate.
 */
export function mpesaPhone(channelId: string, details: Record<string, string> | undefined): string | null {
  if (channelId.replace(/@\d+$/, "") !== BRIDGE_CHANNEL) return null;
  const { valid, data } = validateDetails(channelId, details);
  if (!valid) return null;
  const phone = data["phoneNumber"];
  return phone ? phone.replace(/^\+/, "") : null;
}

// -- pay request -------------------------------------------------------------

export interface PayRequest {
  /** Smallest and largest invoice the bridge accepts, in millisats. */
  minMsat: number;
  maxMsat: number;
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`The bridge responded with ${res.status}`);
    return await res.json();
  } catch (e) {
    if ((e as Error).name === "AbortError") throw new Error("The bridge took too long to respond");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** What the bridge says it accepts for this number; throws when it doesn't. */
export async function getPayRequest(phone: string): Promise<PayRequest> {
  const v = await fetchJson(`${bridgeBase()}/.well-known/lnurlp/${phone}`);
  if (!v || typeof v !== "object" || (v as { tag?: unknown }).tag !== "payRequest") {
    throw new Error("That number has no M-Pesa bridge account");
  }
  const minMsat = (v as { minSendable?: unknown }).minSendable;
  const maxMsat = (v as { maxSendable?: unknown }).maxSendable;
  if (typeof minMsat !== "number" || typeof maxMsat !== "number" || !(minMsat > 0) || !(maxMsat >= minMsat)) {
    throw new Error("The bridge returned an unusable amount range");
  }
  return { minMsat, maxMsat };
}

// -- invoice -----------------------------------------------------------------

export interface BridgeInvoice {
  bolt11: string;
  /** KES the bridge will deliver; the engine checks it matches the swap terms. */
  convertedKes: number;
  /** The receipt URL the bridge will surface after payment; proof of payout. */
  receiptUrl: string | null;
  /** Payment hash of the invoice, from the receipt URL. */
  paymentHash: string | null;
}

function receiptOf(v: Record<string, unknown>): { url: string; hash: string } | null {
  const action = v.successAction;
  if (!action || typeof action !== "object") return null;
  const url = (action as { url?: unknown }).url;
  if (typeof url !== "string") return null;
  const base = bridgeBase();
  if (!url.startsWith(`${base}/receipt/`)) return null;
  const hash = url.slice(`${base}/receipt/`.length);
  if (!HEX64.test(hash)) return null;
  return { url, hash };
}

/**
 * A KES-denominated invoice that pays this number over M-Pesa. `receiptUrl`
 * is null for a claimed number — one that collects bitcoin directly instead
 * of KES — and the caller must never pay such an invoice as a fiat payout.
 */
export async function getInvoice(phone: string, kes: number): Promise<BridgeInvoice> {
  const v = await fetchJson(`${bridgeBase()}/.well-known/lnurlp/${phone}?amount=${kes}&currency=KES`);
  if (!v || typeof v !== "object") throw new Error("The bridge returned no invoice");
  const { pr, converted } = v as { pr?: unknown; converted?: unknown };
  if (typeof pr !== "string" || !/^lnbc/i.test(pr)) throw new Error("The bridge returned no invoice");
  if (typeof converted !== "number" || !(converted > 0)) throw new Error("The bridge didn't quote a KES amount");
  const receipt = receiptOf(v as Record<string, unknown>);
  return { bolt11: pr, convertedKes: converted, receiptUrl: receipt?.url ?? null, paymentHash: receipt?.hash ?? null };
}

/** A number the bridge serves with M-Pesa, or a reason it can't be automated. */
export async function checkBridgeNumber(phone: string): Promise<PayRequest | { error: string }> {
  try {
    return await getPayRequest(phone);
  } catch (e) {
    return { error: (e as Error).message };
  }
}
