import type { Ionicons } from "@expo/vector-icons";

export type LinkKind = "magnet" | "torrent" | "video" | "http" | "invalid";
export type LinkIssue = "invalid" | "repeated" | "queued" | null;

export interface ParsedLink {
  /** Stable key for list rendering (line index + raw text). */
  key: string;
  raw: string;
  kind: LinkKind;
  /** Name inferred locally (magnet dn, URL filename, video host). */
  name: string;
  host: string;
  /** Normalized identity used for duplicate detection (btih hash or URL). */
  identity: string;
  issue: LinkIssue;
}

const VIDEO_HOSTS = [
  "youtube.com",
  "youtu.be",
  "vimeo.com",
  "dailymotion.com",
  "twitch.tv",
  "soundcloud.com",
  "bandcamp.com",
  "instagram.com",
  "tiktok.com",
  "x.com",
  "twitter.com",
  "facebook.com",
  "reddit.com",
];

export const LINK_KIND_LABELS: Record<LinkKind, string> = {
  magnet: "Magnet",
  torrent: "Arquivo .torrent",
  video: "Vídeo",
  http: "HTTP",
  invalid: "Link inválido",
};

export const LINK_KIND_ICONS: Record<LinkKind, keyof typeof Ionicons.glyphMap> = {
  magnet: "magnet-outline",
  torrent: "magnet-outline",
  video: "videocam-outline",
  http: "document-outline",
  invalid: "alert-circle-outline",
};

export const LINK_ISSUE_LABELS: Record<Exclude<LinkIssue, null>, string> = {
  invalid: "Não é um link magnet ou HTTP(S)",
  repeated: "Repetido neste lote",
  queued: "Já está na fila",
};

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function hostLabel(hostname: string) {
  return hostname.replace(/^www\./, "");
}

function isVideoHost(hostname: string) {
  const host = hostLabel(hostname).toLowerCase();
  return VIDEO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Canonical identity of a source, so the same torrent with other trackers counts as a duplicate. */
export function sourceIdentity(raw: string): string {
  const trimmed = raw.trim();
  if (/^magnet:/i.test(trimmed)) {
    const match = /xt=urn:btih:([a-z0-9]+)/i.exec(trimmed);
    if (match) return `btih:${match[1].toLowerCase()}`;
    return trimmed.toLowerCase();
  }
  try {
    const url = new URL(trimmed);
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return trimmed;
  }
}

function classify(raw: string): Pick<ParsedLink, "kind" | "name" | "host"> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: "invalid", name: raw, host: "" };
  }
  if (url.protocol === "magnet:") {
    const xt = /xt=urn:btih:([a-z0-9]+)/i.exec(raw);
    if (!xt) return { kind: "invalid", name: raw, host: "" };
    const dn = /[?&]dn=([^&]+)/i.exec(raw);
    const name = dn ? safeDecode(dn[1]) : `Torrent ${xt[1].slice(0, 8).toUpperCase()}…`;
    return { kind: "magnet", name, host: "" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
    return { kind: "invalid", name: raw, host: "" };
  }
  const host = hostLabel(url.hostname);
  const segments = url.pathname.split("/").filter(Boolean);
  const last = segments.length ? safeDecode(segments[segments.length - 1]) : "";
  if (/\.torrent$/i.test(url.pathname)) {
    return { kind: "torrent", name: last.replace(/\.torrent$/i, "") || host, host };
  }
  if (isVideoHost(url.hostname)) {
    return { kind: "video", name: `Vídeo de ${host}`, host };
  }
  return { kind: "http", name: last || host, host };
}

/** Pulls every magnet/HTTP(S) link out of free text (chat messages, web pages, lists). */
export function extractLinks(text: string): string[] {
  const found = text.match(/magnet:\?[^\s"'<>]+|https?:\/\/[^\s"'<>]+/gi) ?? [];
  return found.map((link) => link.replace(/[).,;\]]+$/, ""));
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function parseLinks(text: string, queuedIdentities: ReadonlySet<string>): ParsedLink[] {
  const seen = new Set<string>();
  return splitLines(text).map((raw, index) => {
    const info = classify(raw);
    const identity = info.kind === "invalid" ? `invalid:${raw}` : sourceIdentity(raw);
    let issue: LinkIssue = null;
    if (info.kind === "invalid") issue = "invalid";
    else if (seen.has(identity)) issue = "repeated";
    else if (queuedIdentities.has(identity)) issue = "queued";
    seen.add(identity);
    return { key: `${index}:${raw}`, raw, identity, issue, ...info };
  });
}

/** Removes one line (by index) from the multi-line draft. */
export function removeLine(text: string, index: number): string {
  return splitLines(text).filter((_, i) => i !== index).join("\n");
}

export function appendLinks(text: string, links: string[]): string {
  const current = splitLines(text);
  const known = new Set(current);
  const next = [...current];
  for (const link of links) {
    if (!known.has(link)) {
      known.add(link);
      next.push(link);
    }
  }
  return next.join("\n");
}
