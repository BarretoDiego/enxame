import type { Ionicons } from "@expo/vector-icons";
import type { JobRecord, NodeRecord } from "./api";
import { formatBytes } from "./format";
import { isTerminal, isTorrent } from "./jobs";

export type RecoveryKind = "retry" | "cleanup-retry" | "nodes" | "readd" | "rules" | "remove";

export interface Recovery {
  kind: RecoveryKind;
  label: string;
}

export interface Diagnosis {
  tone: "danger" | "warning";
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  detail: string;
  primary: Recovery;
  secondary?: Recovery;
}

const RETRY: Recovery = { kind: "retry", label: "Tentar de novo" };

interface Pattern {
  test: RegExp;
  build: (job: JobRecord, node?: NodeRecord) => Omit<Diagnosis, "tone">;
}

const PATTERNS: Pattern[] = [
  {
    test: /executable file not found|(yt-dlp|aria2c?|ffmpeg)[^\n]*not found|command not found/i,
    build: () => ({
      icon: "construct-outline",
      title: "Motor de download ausente no nó",
      detail:
        "O nó escolhido não tem o programa necessário (aria2, yt-dlp ou ffmpeg) instalado ou no PATH. Instale-o no nó ou deixe o Enxame escolher outro nó ao tentar de novo.",
      primary: { kind: "nodes", label: "Ver nós" },
      secondary: RETRY,
    }),
  },
  {
    test: /no space|disk full|enospc|insufficient (disk |storage )?space|not enough (disk )?space|quota exceeded|espa[çc]o insuficiente|disco cheio/i,
    build: (job, node) => ({
      icon: "server-outline",
      title: "Disco cheio no nó",
      detail: `${node ? `${node.name} tem ${formatBytes(node.freeBytes)} livres` : "O nó não tem espaço livre"}${
        job.totalBytes > 0 ? ` e este download precisa de ${formatBytes(job.totalBytes)}` : ""
      }. Limpe os temporários dos nós ou libere espaço no destino e tente de novo.`,
      primary: { kind: "cleanup-retry", label: "Limpar temporários e tentar" },
      secondary: { kind: "nodes", label: "Ver nós" },
    }),
  },
  {
    test: /node[^\n]*(offline|unreachable|down)|agent[^\n]*unreachable|n[óo] (offline|indispon[ií]vel)|no (healthy|online|available) nodes?/i,
    build: () => ({
      icon: "cloud-offline-outline",
      title: "Nó da malha fora do ar",
      detail:
        "O controlador não conseguiu falar com o nó que baixava este arquivo. Ao tentar de novo, o Enxame escolhe outro nó online se este continuar indisponível.",
      primary: RETRY,
      secondary: { kind: "nodes", label: "Ver nós" },
    }),
  },
  {
    test: /no such host|connection refused|connection reset|no route to host|network is unreachable|host is down|dial tcp|\btls\b|certificate|x509/i,
    build: (job) => ({
      icon: "globe-outline",
      title: "Não foi possível conectar à origem",
      detail: isTorrent(job)
        ? "O nó não conseguiu abrir conexão com rastreadores ou pares. Verifique a internet do nó e tente de novo."
        : "O nó não alcançou o site de origem (endereço inexistente, recusado ou com certificado inválido). Confira o link e a internet do nó.",
      primary: RETRY,
      secondary: { kind: "readd", label: "Corrigir link" },
    }),
  },
  {
    test: /no peers|no seeds?|0 peers|tracker|announce|dht|metadata|stalled|sem pares/i,
    build: () => ({
      icon: "people-outline",
      title: "Nenhum par encontrado",
      detail:
        "Ninguém está compartilhando este torrent agora ou os rastreadores não responderam. Torrents antigos podem levar horas para achar pares; tente de novo mais tarde ou use outro magnet.",
      primary: RETRY,
      secondary: { kind: "readd", label: "Usar outro link" },
    }),
  },
  {
    test: /\b403\b|forbidden|access denied|unauthori[sz]ed|\b401\b/i,
    build: () => ({
      icon: "lock-closed-outline",
      title: "O site recusou o acesso (403)",
      detail:
        "O link exige login, cookies ou foi gerado para outra sessão. Gere um link novo no site de origem e adicione novamente.",
      primary: { kind: "readd", label: "Adicionar link novo" },
      secondary: RETRY,
    }),
  },
  {
    test: /\b404\b/,
    build: () => ({
      icon: "help-circle-outline",
      title: "Arquivo não encontrado (404)",
      detail: "O endereço não existe mais no servidor de origem. Confira o link ou procure uma cópia atual do arquivo.",
      primary: { kind: "readd", label: "Corrigir link" },
      secondary: { kind: "remove", label: "Remover" },
    }),
  },
  {
    test: /\b410\b|\bgone\b|link expired|url expired|expirad/i,
    build: () => ({
      icon: "hourglass-outline",
      title: "Link expirado (410)",
      detail: "Links temporários de sites de arquivos expiram depois de algumas horas. Gere um link novo e adicione novamente.",
      primary: { kind: "readd", label: "Adicionar link novo" },
      secondary: { kind: "remove", label: "Remover" },
    }),
  },
  {
    test: /\b416\b|range not satisfiable|invalid range|requested range/i,
    build: () => ({
      icon: "git-compare-outline",
      title: "O servidor não aceitou retomar (416)",
      detail:
        "A parte já baixada não corresponde mais ao arquivo no servidor. Ao tentar de novo, o Enxame descarta o arquivo parcial e recomeça do início.",
      primary: { kind: "retry", label: "Recomeçar do zero" },
    }),
  },
  {
    test: /permission denied|eacces|eperm|operation not permitted|read-only file system|access is denied|sem permiss/i,
    build: () => ({
      icon: "folder-open-outline",
      title: "Sem permissão para gravar no destino",
      detail:
        "O nó não consegue escrever na pasta de destino. Verifique o dono e as permissões da pasta do app da Suite ou ajuste a regra de destino.",
      primary: { kind: "rules", label: "Ver regras" },
      secondary: RETRY,
    }),
  },
  {
    test: /checksum|sha-?256|hash mismatch|digest|corrupt|verification failed|piece.*fail/i,
    build: () => ({
      icon: "shield-outline",
      title: "Arquivo corrompido na verificação",
      detail:
        "O conteúdo baixado não bate com a assinatura esperada. Isso costuma vir de uma conexão instável ou de uma origem alterada; tente de novo para baixar outra vez.",
      primary: RETRY,
      secondary: { kind: "readd", label: "Usar outro link" },
    }),
  },
  {
    test: /timeout|timed out|deadline exceeded|i\/o timeout|tempo esgotado/i,
    build: (job) => ({
      icon: "timer-outline",
      title: "A origem demorou para responder",
      detail: isTorrent(job)
        ? "Os pares e rastreadores não responderam a tempo. Tente de novo; se persistir, o torrent pode estar sem fontes."
        : "O servidor de origem não respondeu a tempo. Pode ser instabilidade momentânea; tente de novo em alguns minutos.",
      primary: RETRY,
    }),
  },
  {
    test: /\b5\d\d\b|bad gateway|service unavailable|internal server error/i,
    build: () => ({
      icon: "cloud-outline",
      title: "Servidor de origem com problema",
      detail: "O site de origem respondeu com erro interno. Normalmente é temporário; tente de novo em alguns minutos.",
      primary: RETRY,
    }),
  },
];

/** Turns a raw engine/controller error into a pt-BR explanation with a recovery path. */
export function diagnose(job: JobRecord, node?: NodeRecord): Diagnosis | null {
  const message = job.errorMsg?.trim();
  if (message) {
    const match = PATTERNS.find((p) => p.test.test(message));
    if (match) return { tone: "danger", ...match.build(job, node) };
    if (job.state === "failed") {
      return {
        tone: "danger",
        icon: "alert-circle-outline",
        title: "O download falhou",
        detail: "O nó relatou um erro que o Enxame não reconheceu. A mensagem original está abaixo; tentar de novo costuma resolver falhas momentâneas.",
        primary: RETRY,
        secondary: { kind: "remove", label: "Remover" },
      };
    }
  }
  if (node && node.status !== "online" && !isTerminal(job) && job.state !== "paused" && job.state !== "queued") {
    return {
      tone: "warning",
      icon: "cloud-offline-outline",
      title: `${node.name} está ${node.status === "drained" ? "drenado" : "offline"}`,
      detail: "Este download está parado até o nó voltar. Pause e retome para que o Enxame escolha outro nó online.",
      primary: { kind: "nodes", label: "Ver nós" },
    };
  }
  if (job.state === "failed") {
    return {
      tone: "danger",
      icon: "alert-circle-outline",
      title: "O download falhou",
      detail: "O nó não informou o motivo. Tente de novo; se repetir, confira o nó na aba Nós.",
      primary: RETRY,
      secondary: { kind: "nodes", label: "Ver nós" },
    };
  }
  return null;
}
