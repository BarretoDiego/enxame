import React, { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import type { ControllerSettings, EnxameApi, PairedDevice, PendingClaim, SessionConfig } from "../api";
import { formatCode } from "../pairing";
import { useTheme } from "../theme";

interface Props {
  api: EnxameApi;
  session: SessionConfig;
  pendingClaims: PendingClaim[];
  devices: PairedDevice[];
  onRefresh: () => Promise<void>;
  onNotify: (text: string, tone?: "info" | "error" | "success") => void;
  onDisconnect: () => void;
}

const MAX_ACTIVE = 20;

export function SettingsTab({ api, session, pendingClaims, devices, onRefresh, onNotify, onDisconnect }: Props) {
  const { c, s } = useTheme();
  const [settings, setSettings] = useState<ControllerSettings | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [limit, setLimit] = useState(0);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [pairUri, setPairUri] = useState("");

  const loadSettings = useCallback(async () => {
    setSettingsError("");
    try {
      const value = await api.getSettings();
      setSettings(value);
      setLimit(typeof value.maxActiveJobs === "number" ? value.maxActiveJobs : 0);
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : String(error));
    }
  }, [api]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const supportsLimit = typeof settings?.maxActiveJobs === "number";
  const dirty = supportsLimit && limit !== settings?.maxActiveJobs;

  async function saveLimit() {
    if (!settings || saving) return;
    setSaving(true);
    try {
      const saved = await api.updateSettings({ ...settings, maxActiveJobs: limit });
      setSettings(saved);
      setLimit(typeof saved.maxActiveJobs === "number" ? saved.maxActiveJobs : limit);
      onNotify(limit === 0 ? "Downloads simultâneos sem limite." : `Até ${limit} downloads ao mesmo tempo.`, "success");
      await onRefresh();
    } catch (error) {
      onNotify(`Não foi possível salvar: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function run(key: string, task: () => Promise<void>) {
    setBusy(key);
    try {
      await task();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(null);
    }
  }

  const stepButton = (delta: number, icon: "remove" | "add", label: string) => {
    const next = Math.max(0, Math.min(MAX_ACTIVE, limit + delta));
    const disabled = !supportsLimit || saving || next === limit;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={disabled}
        onPress={() => setLimit(next)}
        style={({ pressed }) => [
          s.iconBtn,
          { backgroundColor: pressed ? c.surfaceStrong : c.surface, borderColor: c.border, borderWidth: 1, opacity: disabled ? 0.4 : 1 },
        ]}
      >
        <Ionicons name={icon} size={22} color={c.text} />
      </Pressable>
    );
  };

  return (
    <>
      <Text accessibilityRole="header" style={s.title}>Ajustes</Text>

      <View style={s.card}>
        <Text style={s.sectionTitle}>Downloads simultâneos</Text>
        <Text style={s.meta}>
          Quantos downloads a malha baixa ao mesmo tempo. Os demais ficam “Na fila” e começam por ordem de prioridade.
        </Text>
        {settingsError ? (
          <Pressable accessibilityRole="button" onPress={() => void loadSettings()} style={{ minHeight: 44, justifyContent: "center" }}>
            <Text selectable style={s.errorText}>{settingsError} Toque para tentar de novo.</Text>
          </Pressable>
        ) : !settings ? (
          <ActivityIndicator accessibilityLabel="Carregando ajustes" color={c.accent} />
        ) : !supportsLimit ? (
          <Text style={s.muted}>Este controlador ainda não limita downloads simultâneos. Atualize o Enxame no servidor.</Text>
        ) : (
          <>
            <View
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel="Downloads simultâneos"
              accessibilityValue={{ text: limit === 0 ? "Sem limite" : String(limit) }}
              accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
              onAccessibilityAction={(event) => {
                if (event.nativeEvent.actionName === "increment") setLimit((v) => Math.min(MAX_ACTIVE, v + 1));
                if (event.nativeEvent.actionName === "decrement") setLimit((v) => Math.max(0, v - 1));
              }}
              style={[s.rowBetween, { paddingVertical: 4 }]}
            >
              {stepButton(-1, "remove", "Diminuir limite")}
              <View style={{ alignItems: "center", flex: 1 }}>
                <Text style={[s.num, { color: c.text, fontSize: 28, fontWeight: "800" }]}>{limit === 0 ? "∞" : limit}</Text>
                <Text style={s.meta}>{limit === 0 ? "Sem limite" : limit === 1 ? "1 por vez" : `${limit} por vez`}</Text>
              </View>
              {stepButton(1, "add", "Aumentar limite")}
            </View>
            {dirty ? (
              <View style={[s.rowNoWrap, { gap: 8 }]}>
                <Pressable
                  accessibilityRole="button"
                  disabled={saving}
                  style={[s.secondaryBtn, { flex: 1 }]}
                  onPress={() => setLimit(settings.maxActiveJobs ?? 0)}
                >
                  <Text style={s.secondaryBtnText}>Descartar</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={saving}
                  style={[s.primaryBtn, { flex: 1, opacity: saving ? 0.6 : 1 }]}
                  onPress={() => void saveLimit()}
                >
                  {saving ? <ActivityIndicator color={c.onAccent} /> : null}
                  <Text style={s.primaryBtnText}>{saving ? "Salvando…" : "Salvar"}</Text>
                </Pressable>
              </View>
            ) : null}
          </>
        )}
      </View>

      <View style={s.card}>
        <Text style={s.sectionTitle}>Conexão</Text>
        <Text selectable style={s.mono}>{session.baseUrl}</Text>
        <Text style={s.meta}>{session.mode === "paired" ? "Aparelho pareado com token individual." : "Acesso local sem token."}</Text>
        <View style={s.row}>
          <Pressable
            accessibilityRole="button"
            disabled={busy !== null}
            style={s.secondaryBtn}
            onPress={() =>
              void run("cleanup", async () => {
                const result = await api.triggerCleanup();
                onNotify(`Limpeza enviada para ${result.nodesNotified} ${result.nodesNotified === 1 ? "nó" : "nós"}.`, "success");
              })
            }
          >
            {busy === "cleanup" ? <ActivityIndicator color={c.accent} /> : <Ionicons name="sparkles-outline" size={18} color={c.text} />}
            <Text style={s.secondaryBtnText}>Limpar temporários</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={s.secondaryBtn}
            onPress={() =>
              Alert.alert("Desconectar", "Este aparelho esquece o servidor e precisará parear de novo.", [
                { text: "Voltar", style: "cancel" },
                { text: "Desconectar", style: "destructive", onPress: onDisconnect },
              ])
            }
          >
            <Ionicons name="log-out-outline" size={18} color={c.danger} />
            <Text style={s.dangerBtnText}>Desconectar</Text>
          </Pressable>
        </View>
      </View>

      <View style={s.card}>
        <View style={s.rowBetween}>
          <Text style={[s.sectionTitle, { flex: 1 }]}>Pareamento de aparelhos</Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy !== null}
            style={s.secondaryBtn}
            onPress={() =>
              void run("invite", async () => {
                const res = await api.createPairSecret();
                setPairUri(res.uri || res.secret);
              })
            }
          >
            {busy === "invite" ? <ActivityIndicator color={c.accent} /> : <Ionicons name="qr-code-outline" size={18} color={c.text} />}
            <Text style={s.secondaryBtnText}>Gerar convite</Text>
          </Pressable>
        </View>
        {pairUri ? <Text style={s.mono} selectable>{pairUri}</Text> : null}
        {pendingClaims.length ? <Text style={s.label}>Aguardando aprovação</Text> : null}
        {pendingClaims.map((claim) => (
          <View key={claim.requestId} style={{ gap: 8 }}>
            <Text style={s.text}>
              {claim.device} · código <Text style={[s.num, { fontWeight: "800", color: c.accentText }]}>{formatCode(claim.code)}</Text>
            </Text>
            <View style={[s.rowNoWrap, { gap: 8 }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Recusar ${claim.device}`}
                disabled={busy !== null}
                style={[s.secondaryBtn, { flex: 1 }]}
                onPress={() => void run(`deny-${claim.requestId}`, async () => { await api.denyClaim(claim.requestId); await onRefresh(); })}
              >
                <Text style={s.dangerBtnText}>Recusar</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Aprovar ${claim.device}`}
                disabled={busy !== null}
                style={[s.primaryBtn, { flex: 1 }]}
                onPress={() =>
                  void run(`approve-${claim.requestId}`, async () => {
                    await api.approveClaim(claim.requestId);
                    await onRefresh();
                    onNotify(`${claim.device} aprovado.`, "success");
                  })
                }
              >
                <Text style={s.primaryBtnText}>Aprovar</Text>
              </Pressable>
            </View>
          </View>
        ))}
        {devices.length ? <Text style={s.label}>Aparelhos pareados</Text> : null}
        {devices.map((device) => (
          <View key={device.id} style={s.rowNoWrap}>
            <Ionicons name="phone-portrait-outline" size={16} color={c.muted} />
            <Text style={s.meta}>{device.name} · {device.role === "owner" ? "dono" : device.role}</Text>
          </View>
        ))}
      </View>
    </>
  );
}
