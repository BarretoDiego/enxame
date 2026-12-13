# Enxame

Cliente de torrent e gerenciador de downloads distribuído do **SelfStream Hub**: um controlador (`enxame-server`) delega downloads a agentes (`enxame-node`) espalhados pela malha Tailscale/Headscale (homelab, Raspberry Pi, Mac), com auto-preenchimento inteligente, regras de destino (inbox de outros apps da suite, mount, rclone, outro nó), verificação SHA-256, progresso por SSE, **MCP em Rust** e clientes nativos para **macOS, Linux e Android/iOS (Expo)**.

- Licença: **AGPL-3.0-or-later** · Bundle `org.selfstream.enxame` · Esquema `enxame://`
- Portas: controlador `4640` local / `8640` Serve, agente `4641` / `8641` (faixa reservada `8640–8649`, ver [docs/ports.md](docs/ports.md))
- Nome, slug, esquema e portas ficam num único arquivo: [`internal/brand/brand.json`](internal/brand/brand.json)
- Privacidade: [PRIVACY_POLICY.md](PRIVACY_POLICY.md). **Não há busca em indexadores/trackers públicos**: você fornece URL, `.torrent` ou magnet.

## Auto-preenchimento inteligente (`POST /v1/jobs/inspect`)

Ao colar um magnet, link HTTP/HTTPS, vídeo (YouTube/Vimeo/Bandcamp/SoundCloud/etc.) ou soltar um `.torrent`, o Enxame detecta e preenche automaticamente:
- **Tipo de origem** (`magnet`, `torrent`, `http`, `ytdlp`)
- **Nome** (decodificado de `dn=`, `info.name` do `.torrent`, ou nome do arquivo da URL)
- **Categoria** (`filmes`, `series`, `musica`, `livros`, `arquivos`)
- **Regra de destino & Suite Inbox** (ex.: Matinê, Vitrola, Lume Books, Baú Drive) e **nó mais livre**

Na Web UI, no Desktop e no Mobile, basta colar o link e apertar Enter; opções manuais (escolha de nó, fan-out, mount, rclone, subpasta) ficam recolhidas em **Avançado**.

## Clientes & Servidor MCP (Rust + Expo)

| Componente | Pasta | Stack | Função |
|---|---|---|---|
| **Controlador + PWA** | `cmd/enxame-server`, `web/` | Go + React/Vite | Fila, regras, SSE, Pareamento v2, Web PWA embutida |
| **Agente de Nó** | `cmd/enxame-node` | Go + `aria2` / `yt-dlp` | Execução nos nós da malha (homelab, RPi, Mac) |
| **SDK + MCP Server** | `rust/crates/enxame-mcp` | **Rust** (`enxame-core`) | Servidor MCP stdio JSON-RPC 2.0 com **26 tools** e **5 resources** cobrindo 100% do Enxame |
| **CLI** | `rust/crates/enxame-cli` | **Rust** (`enxame-core`) | CLI ultrarrápida para macOS e Linux (`enxame add`, `enxame ls`, `enxame pair`, etc.) |
| **Desktop (macOS & Linux)** | `desktop/` | **Rust (Tauri v2)** + `enxame-core` | App nativo com tray, IPC Rust sem CORS, handler `magnet:`/`enxame://` e `.desktop` Linux |
| **Mobile (Android & iOS)** | `mobile/` | **Expo (React Native)** | Scanner QR Pareamento v2, intent filter `magnet:`/`enxame://`, auto-fill e controle da fila |

### Usando o Servidor MCP em Rust (`enxame-mcp`)

```bash
cd rust && cargo build --release --workspace
# Parear uma vez (salva em ~/.config/enxame/session.json, compartilhado com CLI e Desktop):
./target/release/enxame-mcp --pair "enxame://pair?v=2&..."
# Gerar snippet JSON pronto para Claude Desktop / T3 Code / Cursor / Codex:
./target/release/enxame-mcp --print-mcp-config
```

Variáveis suportadas: `ENXAME_URL`, `ENXAME_TOKEN`, `ENXAME_SESSION_FILE`.

### Desktop macOS & Linux (Rust / Tauri v2)

```bash
cd desktop
npm install
npm run dev      # desenvolvimento
npm run build    # gera .app/.dmg no macOS e .deb/.AppImage no Linux
```

### Mobile Android & iOS (Expo)

```bash
cd mobile
npm install
npm run android  # ou npm run ios / eas build --profile preview
```

## Motor de download

| Motor | Padrão | O que cobre |
|---|---|---|
| `native` (Go, só stdlib) | sim | HTTP/HTTPS com retomada por `Range`, BitTorrent BEP 3 (tracker HTTP + peer wire), WebSeed BEP 19, parse de magnet BEP 9, limites de banda, SHA-256 |
| `aria2` (JSON-RPC opcional) | `--engine=aria2` | DHT/PEX/uTP, FTP, Metalink — para quem quer swarm completo |
| `yt-dlp` (opcional) | por tipo de fonte | vídeos |

## Capturas de tela da documentação

`scripts/capture-docs.mjs` sobe o controlador real com dados fictícios (`scripts/docs-demo`, diretório temporário e porta livre) e salva os PNGs em `docs/screenshots/`.
Rode com `PLAYWRIGHT_CORE=<node_modules/playwright-core> CHROMIUM_PATH=<Chromium> node scripts/capture-docs.mjs [nome ...]` (precisa de Go e Node).

## Testes

```bash
go vet ./... && go test -race ./... -cover
cd rust && cargo test --workspace
cd desktop/src-tauri && cargo check
cd mobile && npm run typecheck
node ../../packages/suite-kit/bin/suite-conformance.mjs --url http://127.0.0.1:4640 --demo
```
