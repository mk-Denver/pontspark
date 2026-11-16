import { useNavigation } from "@react-navigation/native";
import React, { useState } from "react";
import { View } from "react-native";

import {
  clearPayheroCredentials,
  payheroHealthy,
  savePayheroCredentials,
} from "../services/payhero";
import { bridgeBase } from "../services/bridge";
import { useAutomation } from "../store/automation";
import { Badge, Button, Card, Divider, Field, Notice, Row, Screen, Section, Text, Toggle, success } from "../ui/components";
import { confirm, toast } from "../ui/extras";
import { space } from "../ui/theme";

/**
 * User-controlled automation for the fiat leg of swaps. Everything here starts
 * off and only ever acts for swaps this device agreed to; each toggle can be
 * switched back off at any time, and a payment already in flight is always
 * tracked to its reference.
 */
export function AutomationScreen() {
  const nav = useNavigation<any>();
  const automation = useAutomation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [channel, setChannel] = useState(automation.payheroChannel);
  const [bridge, setBridge] = useState(automation.bridgeUrl);
  const [payerPhone, setPayerPhone] = useState(automation.payerPhone);
  const [busy, setBusy] = useState(false);

  const savePayhero = async () => {
    if (!username.trim() || !password.trim() || !channel.trim()) {
      toast("Fill in your Payhero username, password and channel id", "error");
      return;
    }
    setBusy(true);
    try {
      await savePayheroCredentials(username, password);
      automation.setPayheroChannel(channel);
      automation.setPayheroConfigured(true);
      success();
      const healthy = await payheroHealthy().catch(() => false);
      toast(healthy ? "Payhero connected" : "Saved, but Payhero didn't answer — check your credentials", healthy ? "success" : "error");
      setPassword("");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const removePayhero = async () => {
    const ok = await confirm({
      title: "Remove Payhero credentials?",
      message: "Payment verification and M-Pesa prompts stop until you add them again.",
      confirmLabel: "Remove",
      cancelLabel: "Keep",
      tone: "danger",
      icon: "trash-2",
    });
    if (!ok) return;
    await clearPayheroCredentials();
    automation.setPayheroConfigured(false);
    setUsername("");
    setPassword("");
    toast("Payhero credentials removed", "success");
  };

  return (
    <Screen back title="Automated payments">
      <Notice tone="info">
        Every feature here starts off and only ever acts on swaps you agreed to. Switch any of them off at any time —
        a payment already on its way is still tracked to its receipt.
      </Notice>

      <Section title="Buy bitcoin: pay customers over M-Pesa">
        <Text muted>
          When a swap needs you to pay KES, Pontspark requests an invoice on the bitcoin.co.ke bridge for the
          customer's number and pays it from your own wallet. The M-Pesa receipt becomes the swap's payment reference.
          A number that collects bitcoin directly is never paid automatically.
        </Text>
        <Card style={{ paddingVertical: space.sm, gap: 0 }}>
          <Toggle
            icon="zap"
            label="Pay customers automatically"
            subtitle="Once the bitcoin is locked, send their KES over the bridge"
            value={automation.autoPayout}
            onChange={automation.setAutoPayout}
          />
          <Divider />
          <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
            <Field
              label="Bridge"
              value={bridge}
              onChangeText={setBridge}
              placeholder="https://bitcoin.co.ke"
              hint={`In use now: ${bridgeBase()}`}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Button small kind="secondary" title="Save bridge" onPress={() => { automation.setBridgeUrl(bridge); toast("Bridge saved", "success"); }} />
          </View>
        </Card>
      </Section>

      <Section title="Sell bitcoin: verify payments with Payhero">
        <Text muted>
          When a customer says they've paid, Pontspark asks Payhero whether the money really arrived — the exact
          amount, after the swap was locked — and releases the bitcoin only on a clear match. You can also push the
          payment prompt straight to the customer's phone.
        </Text>
        <Card style={{ paddingVertical: space.sm, gap: 0 }}>
          {automation.payheroConfigured ? (
            <>
              <Row icon="check-circle" title="Payhero connected" subtitle={`Channel ${automation.payheroChannel}`} right={<Badge label="On" tone="success" />} />
              <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
                <Field
                  label="Payhero channel id"
                  value={channel}
                  onChangeText={setChannel}
                  placeholder="e.g. 234"
                  hint="From your Payhero dashboard — where prompted payments land"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <Button small kind="secondary" title="Save channel" onPress={() => { automation.setPayheroChannel(channel); toast("Channel saved", "success"); }} />
              </View>
              <Divider />
              <Row
                icon="trash-2"
                title="Remove credentials"
                subtitle="Stops verification and prompts"
                chevron
                onPress={() => void removePayhero()}
              />
            </>
          ) : (
            <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm }}>
              <Field label="API username" value={username} onChangeText={setUsername} placeholder="From your Payhero dashboard" autoCapitalize="none" autoCorrect={false} />
              <Field label="API password" value={password} onChangeText={setPassword} placeholder="From your Payhero dashboard" secureTextEntry autoCapitalize="none" autoCorrect={false} />
              <Field label="Channel id" value={channel} onChangeText={setChannel} placeholder="e.g. 234" hint="Where prompted payments land" autoCapitalize="none" autoCorrect={false} />
              <Button title="Connect Payhero" loading={busy} onPress={() => void savePayhero()} />
            </View>
          )}
          <Divider />
          <Toggle
            icon="shield"
            label="Verify and release automatically"
            subtitle="Release the bitcoin once Payhero confirms the exact amount"
            value={automation.autoRelease}
            onChange={automation.setAutoRelease}
          />
          <Divider />
          <Toggle
            icon="smartphone"
            label="Push M-Pesa prompts to customers"
            subtitle="After the swap is locked, if the customer shared their number"
            value={automation.autoPrompt}
            onChange={automation.setAutoPrompt}
          />
        </Card>
      </Section>

      <Section title="Buy bitcoin: pay from your own number">
        <Text muted>
          Share the M-Pesa number you pay from so an agent can push the payment prompt straight to your phone. It
          travels privately, only inside a swap you start.
        </Text>
        <Card style={{ paddingVertical: space.sm }}>
          <Field
            label="Your M-Pesa number"
            value={payerPhone}
            onChangeText={setPayerPhone}
            placeholder="0712 345 678"
            hint="Left out of swaps until you save it here"
          />
          <Button small kind="secondary" title="Save number" onPress={() => { automation.setPayerPhone(payerPhone); toast("Number saved", "success"); }} />
        </Card>
      </Section>

      <Button kind="secondary" title="Done" onPress={() => nav.goBack()} />
    </Screen>
  );
}
