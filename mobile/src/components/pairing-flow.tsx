import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { CameraView, useCameraPermissions } from "expo-camera";
import type { SessionConfig } from "../api";
import { computeVerificationCode, formatCode, generateNonceHex, parsePairingURI } from "../pairing";
import { useTheme } from "../theme";

export function PairingFlow({
  initialUri,
  onConnected,
}: {
  initialUri: string;
  onConnected: (s: SessionConfig) => Promise<void>;
}) {
  const { c, s, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const [uri, setUri] = useState(initialUri);
  const [deviceName, setDeviceName] = useState(Platform.OS === "android" ? "Android (Enxame)" : "iOS (Enxame)");
  const [scanning, setScanning] = useState(false);
  const scanHandled = useRef(false);
  const [permission, requestPermission] = useCameraPermissions();
  const [code, setCode] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // Avançado (collapsed by default per SelfStream UX rules)
  const [showAdv, setShowAdv] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [manualToken, setManualToken] = useState("");

  useEffect(() => {
    if (initialUri) setUri(initialUri);
  }, [initialUri]);

  async function startPairing(targetUri: string) {
    setError("");
    setBusy(true);
    setCode("");
    try {
      const parsed = parsePairingURI(targetUri);
      const baseUrl = parsed.urls[0];
      const nonce = generateNonceHex();
      const expectedCode = computeVerificationCode(parsed.pair, nonce);

      const claimRes = await fetch(`${baseUrl}/v1/pair/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: parsed.pair,
          device: deviceName.trim() || "Enxame Mobile",
          platform: Platform.OS,
          nonce,
        }),
      });
      const claim = await claimRes.json();
      if (!claimRes.ok) throw new Error(claim.message || claim.error || `HTTP ${claimRes.status}`);
      if (claim.code !== expectedCode) {
        throw new Error("Código HMAC-SHA256 divergente! Conexão abortada.");
      }
      setCode(claim.code);
      setStatus(`Aguardando aprovação em "${parsed.name}"…`);

      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const pollRes = await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}`, {
          headers: { "X-Pair-Secret": parsed.pair },
        });
        const poll = await pollRes.json();
        if (poll.status === "approved" && poll.token) {
          await fetch(`${baseUrl}/v1/pair/claim/${claim.requestId}/ack`, {
            method: "POST",
            headers: { "X-Pair-Secret": parsed.pair },
          });
          await onConnected({ baseUrl, token: poll.token, mode: "paired" });
          return;
        }
        if (poll.status === "denied" || poll.status === "expired") {
          throw new Error(`Pareamento ${poll.status === "denied" ? "recusado" : "expirado"}.`);
        }
      }
      throw new Error("Tempo esgotado aguardando aprovação.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={s.screen}>
      <StatusBar style={dark ? "light" : "dark"} translucent />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 20,
          paddingTop: Math.max(insets.top, 20) + 16,
          paddingBottom: Math.max(insets.bottom, 20) + 24,
          gap: 14,
        }}
      >
        <View style={{ width: 56, height: 56, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: c.accentSoft }}>
          <Ionicons name="cloud-download" size={28} color={c.accent} />
        </View>
        <Text accessibilityRole="header" style={[s.brand, { fontSize: 26 }]}>Enxame</Text>
        <Text style={s.muted}>Gerenciador de downloads e torrents distribuído na malha Tailscale/Headscale.</Text>

        {scanning ? (
          <View style={{ height: 300, borderRadius: 16, overflow: "hidden", gap: 8 }}>
            <CameraView
              style={{ flex: 1 }}
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={({ data }) => {
                if (scanHandled.current) return;
                scanHandled.current = true;
                setScanning(false);
                setUri(data);
                void startPairing(data);
              }}
            />
            <Pressable accessibilityRole="button" style={s.secondaryBtn} onPress={() => setScanning(false)}>
              <Text style={s.secondaryBtnText}>Cancelar câmera</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            style={s.primaryBtn}
            onPress={async () => {
              if (!permission?.granted) {
                const res = await requestPermission();
                if (!res.granted) {
                  setError("Permita o uso da câmera nos ajustes do sistema para ler o QR Code.");
                  return;
                }
              }
              scanHandled.current = false;
              setScanning(true);
            }}
          >
            <Ionicons name="qr-code-outline" size={20} color={c.onAccent} />
            <Text style={s.primaryBtnText}>Parear com QR Code</Text>
          </Pressable>
        )}

        <Text style={s.label}>Ou cole o link enxame://pair?v=2…</Text>
        <TextInput
          accessibilityLabel="Link de pareamento"
          style={s.input}
          placeholder="enxame://pair?v=2&name=HomeLab&pair=..."
          placeholderTextColor={c.subtle}
          value={uri}
          onChangeText={setUri}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <TextInput
          accessibilityLabel="Nome deste aparelho"
          style={s.input}
          placeholder="Nome deste aparelho"
          placeholderTextColor={c.subtle}
          value={deviceName}
          onChangeText={setDeviceName}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy || !uri.trim(), busy }}
          style={[s.secondaryBtn, { opacity: busy || !uri.trim() ? 0.55 : 1 }]}
          disabled={busy || !uri.trim()}
          onPress={() => void startPairing(uri)}
        >
          {busy ? <ActivityIndicator color={c.accent} /> : null}
          <Text style={s.secondaryBtnText}>{busy ? "Pareando…" : "Iniciar pareamento"}</Text>
        </Pressable>

        {code ? (
          <View style={[s.card, { borderColor: c.accent, alignItems: "center" }]}>
            <Text style={s.muted}>Confirme este código no servidor:</Text>
            <Text selectable style={[s.num, { color: c.accent, fontSize: 30, fontWeight: "800", letterSpacing: 4 }]}>
              {formatCode(code)}
            </Text>
            <Text accessibilityLiveRegion="polite" style={s.muted}>{status}</Text>
          </View>
        ) : null}

        {error ? <Text accessibilityLiveRegion="assertive" selectable style={s.errorText}>{error}</Text> : null}

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showAdv }}
          style={{ minHeight: 44, justifyContent: "center" }}
          onPress={() => setShowAdv((v) => !v)}
        >
          <View style={s.rowNoWrap}>
            <Ionicons name={showAdv ? "chevron-down" : "chevron-forward"} size={16} color={c.muted} />
            <Text style={[s.label, { fontSize: 13.5 }]}>Avançado (URL manual / token)</Text>
          </View>
        </Pressable>

        {showAdv ? (
          <View style={{ gap: 8 }}>
            <TextInput
              accessibilityLabel="URL do servidor"
              style={s.input}
              placeholder="https://servidor.exemplo:8640"
              placeholderTextColor={c.subtle}
              value={manualUrl}
              onChangeText={setManualUrl}
              autoCapitalize="none"
              keyboardType="url"
            />
            <TextInput
              accessibilityLabel="Token do aparelho"
              style={s.input}
              placeholder="Bearer Token do aparelho"
              placeholderTextColor={c.subtle}
              secureTextEntry
              value={manualToken}
              onChangeText={setManualToken}
              autoCapitalize="none"
            />
            <Pressable
              accessibilityRole="button"
              disabled={!manualUrl.trim()}
              style={[s.secondaryBtn, { opacity: manualUrl.trim() ? 1 : 0.55 }]}
              onPress={() => {
                if (!manualUrl.trim()) return;
                void onConnected({
                  baseUrl: manualUrl.trim().replace(/\/$/, ""),
                  token: manualToken.trim(),
                  mode: manualToken.trim() ? "paired" : "loopback",
                });
              }}
            >
              <Text style={s.secondaryBtnText}>Conectar manualmente</Text>
            </Pressable>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
