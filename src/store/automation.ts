/**
 * User-controlled automation for the fiat leg of a swap: paying out over the
 * bitcoin.co.ke bridge when the agent buys bitcoin, and verifying a customer's
 * M-Pesa payment with Payhero when the agent sells. Every feature is opt-in
 * and off by default, and a toggle governs starting new automated actions only
 * — a payment already in flight is always tracked to completion. Payhero
 * credentials are secrets: only their presence is stored here, the values
 * themselves live in SecureStore.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

interface AutomationState {
  /** Override for the bridge origin; empty means the build's default. */
  bridgeUrl: string;
  /** Initiate a bridge payout when the agent owes fiat (agent buys bitcoin). */
  autoPayout: boolean;
  /** Verify the customer's M-Pesa payment with Payhero and release (agent sells). */
  autoRelease: boolean;
  /** Push a Payhero STK prompt to the customer's phone after the lock is secured. */
  autoPrompt: boolean;
  /** Whether Payhero credentials exist in SecureStore. */
  payheroConfigured: boolean;
  /** The collection channel STK prompts are pushed through (Payhero dashboard). */
  payheroChannel: string;
  /** The customer's own M-Pesa number, shared privately so an agent can push a prompt. */
  payerPhone: string;

  setBridgeUrl(url: string): void;
  setAutoPayout(v: boolean): void;
  setAutoRelease(v: boolean): void;
  setAutoPrompt(v: boolean): void;
  setPayheroConfigured(v: boolean): void;
  setPayheroChannel(id: string): void;
  setPayerPhone(phone: string): void;
  reset(): void;
}

export const useAutomation = create<AutomationState>()(
  persist(
    (set) => ({
      bridgeUrl: "",
      autoPayout: false,
      autoRelease: false,
      autoPrompt: false,
      payheroConfigured: false,
      payheroChannel: "",
      payerPhone: "",

      setBridgeUrl: (bridgeUrl) => set({ bridgeUrl: bridgeUrl.trim() }),
      setAutoPayout: (autoPayout) => set({ autoPayout }),
      setAutoRelease: (autoRelease) => set({ autoRelease }),
      setAutoPrompt: (autoPrompt) => set({ autoPrompt }),
      setPayheroConfigured: (payheroConfigured) => set({ payheroConfigured }),
      setPayheroChannel: (payheroChannel) => set({ payheroChannel: payheroChannel.trim() }),
      setPayerPhone: (payerPhone) => set({ payerPhone: payerPhone.trim() }),
      reset: () =>
        set({ bridgeUrl: "", autoPayout: false, autoRelease: false, autoPrompt: false, payheroConfigured: false, payheroChannel: "", payerPhone: "" }),
    }),
    {
      name: "pontmore.automation",
      storage: createJSONStorage(() => AsyncStorage),
      partialize: (s) => ({
        bridgeUrl: s.bridgeUrl,
        autoPayout: s.autoPayout,
        autoRelease: s.autoRelease,
        autoPrompt: s.autoPrompt,
        payheroConfigured: s.payheroConfigured,
        payheroChannel: s.payheroChannel,
        payerPhone: s.payerPhone,
      }),
    },
  ),
);
