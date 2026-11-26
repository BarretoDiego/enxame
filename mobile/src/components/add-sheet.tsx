import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import { suiteAppLabel, type EnxameApi, type JobInspection } from "../api";
import { pluralize } from "../format";
import { CATEGORY_CHIPS, PRIORITIES, destinationLabel } from "../jobs";
import {
  LINK_ISSUE_LABELS,
  LINK_KIND_ICONS,
  LINK_KIND_LABELS,
  appendLinks,
  extractLinks,
  parseLinks,
  removeLine,
  type ParsedLink,
} from "../links";
import { useTheme } from "../theme";
import { Segmented } from "./segmented";
import { Sheet } from "./sheet";

export interface AddDraft {
  text: string;
  category: string;
  priority: number;
  name: string;
  subpath: string;
  advanced: boolean;
}

export const EMPTY_DRAFT: AddDraft = { text: "", category: "", priority: 0, name: "", subpath: "", advanced: false };

interface Props {
  visible: boolean;
  api: EnxameApi;
  draft: AddDraft;
  setDraft: React.Dispatch<React.SetStateAction<AddDraft>>;
  queuedIdentities: ReadonlySet<string>;
  showPriority: boolean;
  overlay?: React.ReactNode;
  onClose: () => void;
  onSubmitted: (added: number, finished: boolean) => void;
}

const MAX_INSPECT = 25;

export function AddSheet({ visible, api, draft, setDraft, queuedIdentities, showPriority, overlay, onClose, onSubmitted }: Props) {
  const { c, s } = useTheme();
  const [notice, setNotice] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [lineErrors, setLineErrors] = useState<Record<string, string>>({});
  const [inspections, setInspections] = useState<Record<string, JobInspection | null>>({});
  const inspectCache = useRef(new Map<string, JobInspection | null>());
  const [scanning, setScanning] = useState(false);
  const scanHandled = useRef(false);
  const [permission, requestPermission] = useCameraPermissions();
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const links = useMemo(() => parseLinks(draft.text, queuedIdentities), [draft.text, queuedIdentities]);
  const ready = links.filter((link) => !link.issue);
  const ignored = links.length - ready.length;
  const single = ready.length === 1 && links.length === 1;
  const issueCounts = {
    invalid: links.filter((l) => l.issue === "invalid").length,
    repeated: links.filter((l) => l.issue === "repeated").length,
    queued: links.filter((l) => l.issue === "queued").length,
  };

  // Smart auto-fill preview: ask the controller for the inferred name/category/destination per line.
  const inspectKey = ready.slice(0, MAX_INSPECT).map((l) => l.raw).join("\n");
  useEffect(() => {
    if (!visible || !inspectKey) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const raws = inspectKey.split("\n");
      for (const raw of raws) {
        if (cancelled) return;
        const key = `${raw}|${draft.category}|${single ? draft.name.trim() : ""}|${draft.subpath.trim()}`;
        if (inspectCache.current.has(key)) {
          const cached = inspectCache.current.get(key) ?? null;
          setInspections((current) => (current[raw] === cached ? current : { ...current, [raw]: cached }));
          continue;
        }
        const payload: Record<string, unknown> = { sourceUri: raw };
        if (draft.category) payload.category = draft.category;
        if (single && draft.name.trim()) payload.name = draft.name.trim();
        if (draft.subpath.trim()) payload.destSubpath = draft.subpath.trim();
        let result: JobInspection | null = null;
        try {
          result = await api.inspectJob(payload);
        } catch {
          result = null;
        }
        inspectCache.current.set(key, result);
        if (!cancelled) setInspections((current) => ({ ...current, [raw]: result }));
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, visible, inspectKey, draft.category, draft.name, draft.subpath, single]);

  useEffect(() => {
    if (!visible) {
      setScanning(false);
      setNotice(null);
    }
  }, [visible]);

  async function paste() {
    try {
      const text = await Clipboard.getStringAsync();
      const found = extractLinks(text);
      if (!found.length) {
        setNotice({ text: "A área de transferência não tem links magnet ou HTTP(S).", tone: "error" });
        return;
      }
      setDraft((current) => ({ ...current, text: appendLinks(current.text, found) }));
      setNotice({ text: `${pluralize(found.length, "link colado", "links colados")}.`, tone: "info" });
    } catch {
      setNotice({ text: "Não foi possível ler a área de transferência.", tone: "error" });
    }
  }

  async function startScan() {
    if (!permission?.granted) {
      const result = await requestPermission();
      if (!result.granted) {
        setNotice({ text: "Permita o uso da câmera nos ajustes do sistema para ler QR Codes.", tone: "error" });
        return;
      }
    }
    scanHandled.current = false;
    setScanning(true);
  }

  async function submit() {
    if (submitting || !ready.length) return;
    const batch = ready.map((link) => link.raw);
    setSubmitting(true);
    setNotice(null);
    setLineErrors({});
    setProgress({ done: 0, total: batch.length });
    const accepted = new Set<string>();
    const errors: Record<string, string> = {};
    for (const raw of batch) {
      const payload: Record<string, unknown> = { sourceUri: raw };
      if (draft.category) payload.category = draft.category;
      if (draft.priority !== 0) payload.priority = draft.priority;
      if (single && draft.name.trim()) payload.name = draft.name.trim();
      if (draft.subpath.trim()) payload.destSubpath = draft.subpath.trim();
      try {
        await api.createJob(payload);
        accepted.add(raw);
      } catch (error) {
        errors[raw] = error instanceof Error ? error.message : String(error);
      }
      setProgress((current) => ({ ...current, done: current.done + 1 }));
    }
    const keep = (text: string) =>
      text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !accepted.has(l)).join("\n");
    const remainingText = keep(draftRef.current.text);
    setDraft((current) => {
      const text = keep(current.text);
      return text ? { ...current, text } : EMPTY_DRAFT;
    });
    setLineErrors(errors);
    setSubmitting(false);
    const failed = Object.keys(errors).length;
    if (failed) {
      setNotice({
        text: accepted.size
          ? `${pluralize(accepted.size, "download adicionado", "downloads adicionados")}. ${pluralize(failed, "link falhou", "links falharam")} e ficou no campo.`
          : `Nenhum link foi aceito. ${Object.values(errors)[0]}`,
        tone: "error",
      });
    }
    onSubmitted(accepted.size, !remainingText);
  }

  const submitLabel = submitting
    ? `Adicionando ${Math.min(progress.done + 1, progress.total)} de ${progress.total}…`
    : ready.length > 1
      ? `Adicionar ${ready.length} downloads`
      : "Adicionar download";

  return (
    <Sheet
      visible={visible}
      title="Novo download"
      subtitle="Magnet, URL de arquivo ou vídeo · um por linha"
      onClose={onClose}
      locked={submitting}
      maxHeight={0.94}
      overlay={overlay}
      footer={
        <>
          {ignored > 0 && ready.length > 0 ? (
            <Text style={[s.meta, { textAlign: "center" }]}>
              {pluralize(ignored, "linha será ignorada", "linhas serão ignoradas")} (repetidas, já na fila ou inválidas).
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: submitting || !ready.length, busy: submitting }}
            style={[s.primaryBtn, { opacity: submitting || !ready.length ? 0.55 : 1 }]}
            disabled={submitting || !ready.length}
            onPress={() => void submit()}
          >
            {submitting ? <ActivityIndicator color={c.onAccent} /> : <Ionicons name="cloud-download" size={19} color={c.onAccent} />}
            <Text style={s.primaryBtnText}>{submitLabel}</Text>
          </Pressable>
        </>
      }
    >
      <View style={s.rowNoWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Colar da área de transferência"
          disabled={submitting}
          style={[s.secondaryBtn, { flex: 1 }]}
          onPress={() => void paste()}
        >
          <Ionicons name="clipboard-outline" size={18} color={c.text} />
          <Text style={s.secondaryBtnText}>Colar da área de transferência</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={scanning ? "Fechar leitor de QR Code" : "Ler QR Code com a câmera"}
          disabled={submitting}
          style={[s.secondaryBtn, { width: 52, paddingHorizontal: 0 }, scanning && { borderColor: c.accent }]}
          onPress={() => (scanning ? setScanning(false) : void startScan())}
        >
          <Ionicons name={scanning ? "close" : "qr-code-outline"} size={20} color={scanning ? c.accent : c.text} />
        </Pressable>
      </View>

      {scanning ? (
        <View style={{ height: 230, borderRadius: 16, borderCurve: "continuous", overflow: "hidden", backgroundColor: "#000" }}>
          <CameraView
            style={{ flex: 1 }}
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => {
              if (scanHandled.current) return;
              const found = extractLinks(data);
              if (!found.length) {
                setNotice({ text: "Esse QR Code não contém um link magnet ou HTTP(S).", tone: "error" });
                return;
              }
              scanHandled.current = true;
              setScanning(false);
              setDraft((current) => ({ ...current, text: appendLinks(current.text, found) }));
              setNotice({ text: `${pluralize(found.length, "link lido", "links lidos")} do QR Code.`, tone: "info" });
            }}
          />
          <Text style={{ position: "absolute", bottom: 10, left: 0, right: 0, textAlign: "center", color: "#fff", fontSize: 13 }}>
            Aponte para um QR Code com link magnet ou URL
          </Text>
        </View>
      ) : null}

      <TextInput
        accessibilityLabel="Links para baixar, um por linha"
        style={[s.input, { minHeight: 96, maxHeight: 168, textAlignVertical: "top", fontSize: 13.5 }]}
        multiline
        editable={!submitting}
        placeholder={"magnet:?xt=urn:btih:…\nhttps://exemplo.org/arquivo.iso"}
        placeholderTextColor={c.subtle}
        value={draft.text}
        onChangeText={(text) => {
          setDraft((current) => ({ ...current, text }));
          setNotice(null);
        }}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />

      {notice ? (
        <Text accessibilityLiveRegion="polite" style={notice.tone === "error" ? s.errorText : [s.meta, { color: c.success }]}>
          {notice.text}
        </Text>
      ) : null}

      {links.length ? (
        <View style={{ gap: 8 }}>
          <View style={s.rowBetween}>
            <Text style={s.label} accessibilityLiveRegion="polite">
              {pluralize(ready.length, "pronto", "prontos")}
              {issueCounts.queued ? ` · ${issueCounts.queued} já na fila` : ""}
              {issueCounts.repeated ? ` · ${pluralize(issueCounts.repeated, "repetido", "repetidos")}` : ""}
              {issueCounts.invalid ? ` · ${pluralize(issueCounts.invalid, "inválido", "inválidos")}` : ""}
            </Text>
            {ignored > 0 ? (
              <Pressable
                accessibilityRole="button"
                disabled={submitting}
                hitSlop={8}
                style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6 }}
                onPress={() =>
                  setDraft((current) => ({
                    ...current,
                    text: parseLinks(current.text, queuedIdentities).filter((l) => !l.issue).map((l) => l.raw).join("\n"),
                  }))
                }
              >
                <Text style={{ color: c.accentText, fontWeight: "700", fontSize: 13 }}>Limpar ignorados</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={{ borderRadius: 16, borderCurve: "continuous", overflow: "hidden", backgroundColor: c.surface }}>
            {links.map((link, index) => (
              <LinkRow
                key={link.key}
                link={link}
                first={index === 0}
                inspection={inspections[link.raw]}
                error={lineErrors[link.raw]}
                disabled={submitting}
                onRemove={() => setDraft((current) => ({ ...current, text: removeLine(current.text, index) }))}
              />
            ))}
          </View>
        </View>
      ) : null}

      {showPriority ? (
        <View style={{ gap: 8 }}>
          <Text style={s.label}>Prioridade</Text>
          <Segmented
            label="Prioridade dos novos downloads"
            value={draft.priority}
            disabled={submitting}
            onChange={(priority) => setDraft((current) => ({ ...current, priority }))}
            options={PRIORITIES.map((p) => ({ value: p.value, label: p.label, icon: p.icon }))}
          />
        </View>
      ) : null}

      <View style={{ gap: 8 }}>
        <Text style={s.label}>Categoria</Text>
        <View style={s.chipWrap}>
          {CATEGORY_CHIPS.map((chip) => {
            const active = draft.category === chip.id;
            return (
              <Pressable
                key={chip.id || "auto"}
                style={[s.chip, active && s.chipActive]}
                accessibilityRole="radio"
                accessibilityState={{ checked: active }}
                disabled={submitting}
                onPress={() => setDraft((current) => ({ ...current, category: chip.id }))}
              >
                <Text style={[s.chipText, active && s.chipTextActive]}>{chip.label}</Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={s.meta}>Auto usa as regras do controlador para escolher categoria e app de destino.</Text>
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: draft.advanced }}
        style={{ minHeight: 44, justifyContent: "center" }}
        onPress={() => setDraft((current) => ({ ...current, advanced: !current.advanced }))}
      >
        <View style={s.rowNoWrap}>
          <Ionicons name={draft.advanced ? "chevron-down" : "chevron-forward"} size={16} color={c.muted} />
          <Text style={[s.label, { fontSize: 13.5 }]}>Avançado</Text>
        </View>
      </Pressable>
      {draft.advanced ? (
        <View style={{ gap: 8 }}>
          {single ? (
            <TextInput
              accessibilityLabel="Nome personalizado"
              editable={!submitting}
              style={s.input}
              placeholder="Nome personalizado (opcional)"
              placeholderTextColor={c.subtle}
              value={draft.name}
              onChangeText={(name) => setDraft((current) => ({ ...current, name }))}
            />
          ) : (
            <Text style={s.meta}>Nome personalizado só vale para um link por vez.</Text>
          )}
          <TextInput
            accessibilityLabel="Subpasta de destino"
            editable={!submitting}
            style={s.input}
            placeholder="Subpasta de destino (opcional)"
            placeholderTextColor={c.subtle}
            value={draft.subpath}
            onChangeText={(subpath) => setDraft((current) => ({ ...current, subpath }))}
            autoCapitalize="none"
          />
        </View>
      ) : null}
    </Sheet>
  );
}

function LinkRow({
  link,
  first,
  inspection,
  error,
  disabled,
  onRemove,
}: {
  link: ParsedLink;
  first: boolean;
  inspection?: JobInspection | null;
  error?: string;
  disabled: boolean;
  onRemove: () => void;
}) {
  const { c, s } = useTheme();
  const name = inspection?.name || link.name;
  const issueColor = link.issue === "invalid" ? c.dangerText : c.warning;
  const destination = inspection
    ? inspection.destType === "suite_inbox"
      ? suiteAppLabel(inspection.suiteApp)
      : destinationLabel(inspection.destType)
    : "";
  const details = [
    LINK_KIND_LABELS[link.kind],
    link.host,
    inspection?.category,
    destination ? `→ ${destination}` : "",
    inspection?.assignedNodeName ? `nó ${inspection.assignedNodeName}` : "",
  ].filter(Boolean).join(" · ");

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingLeft: 12,
        borderTopWidth: first ? 0 : 1,
        borderTopColor: c.border,
        opacity: link.issue && link.issue !== "invalid" ? 0.75 : 1,
      }}
    >
      <Ionicons
        name={LINK_KIND_ICONS[link.kind]}
        size={19}
        color={link.issue === "invalid" ? c.danger : c.accentText}
      />
      <View style={{ flex: 1, paddingVertical: 10, gap: 2 }} accessible accessibilityLabel={`${name}. ${details}. ${link.issue ? LINK_ISSUE_LABELS[link.issue] : ""} ${error ?? ""}`}>
        <Text numberOfLines={2} style={[s.text, { fontSize: 13.5, fontWeight: "600" }]}>{name}</Text>
        <Text numberOfLines={2} style={s.meta}>{link.kind === "invalid" ? link.raw : details}</Text>
        {link.issue ? (
          <Text style={[s.meta, { color: issueColor, fontWeight: "700" }]}>{LINK_ISSUE_LABELS[link.issue]}</Text>
        ) : null}
        {error ? <Text selectable style={[s.meta, { color: c.dangerText }]}>{error}</Text> : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Remover ${name} do lote`}
        disabled={disabled}
        onPress={onRemove}
        style={({ pressed }) => [s.iconBtn, { backgroundColor: pressed ? c.surfaceStrong : "transparent" }]}
      >
        <Ionicons name="close" size={19} color={c.muted} />
      </Pressable>
    </View>
  );
}
