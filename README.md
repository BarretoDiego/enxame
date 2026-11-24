# Enxame

Cliente de torrent e gerenciador de downloads distribuído do **SelfStream Hub**: um controlador (`enxame-server`) delega downloads a agentes (`enxame-node`) espalhados pela malha Tailscale/Headscale (homelab, Raspberry Pi, Mac), com regras de destino (inbox de outros apps da suite, mount, rclone, outro nó), verificação SHA-256 e progresso por SSE.

- Licença: **AGPL-3.0-or-later** · Bundle `org.selfstream.enxame` · Esquema `enxame://`
- Portas: controlador `4640` local / `8640` Serve, agente `4641` / `8641` (faixa reservada `8640–8649`, ver [docs/ports.md](docs/ports.md))
- Nome, slug, esquema e portas ficam num único arquivo: [`internal/brand/brand.json`](internal/brand/brand.json)
- Privacidade: [PRIVACY_POLICY.md](PRIVACY_POLICY.md). **Não há busca em indexadores/trackers públicos**: você fornece URL, `.torrent` ou magnet.

## Motor de download

| Motor | Padrão | O que cobre |
|---|---|---|
| `native` (Go, só stdlib) | sim | HTTP/HTTPS com retomada por `Range`, BitTorrent BEP 3 (tracker HTTP + peer wire), WebSeed BEP 19, parse de magnet BEP 9, limites de banda, SHA-256 |
| `aria2` (JSON-RPC opcional) | `--engine=aria2` | DHT/PEX/uTP, FTP, Metalink — para quem quer swarm completo |
| `yt-dlp` (opcional) | por tipo de fonte | vídeos |

O motor `native` **não implementa DHT**: magnets sem tracker precisam do `aria2`.

## Rodando

```bash
go build -trimpath -ldflags "-s -w" -o bin/enxame-server ./cmd/enxame-server
go build -trimpath -ldflags "-s -w" -o bin/enxame-node   ./cmd/enxame-node

./bin/enxame-server --demo --data-dir ./data          # http://127.0.0.1:4640 (DEMO_MODE=1 equivale a --demo)
./bin/enxame-node --name homelab --controller-token <token>   # http://127.0.0.1:4641
```

Ambos **recusam iniciar** com `--listen` que não seja IP de loopback (`internal/loopback`). Para expor na malha use `tailscale serve` ou Caddy ([deploy/](deploy/)). Variáveis: [.env.example](.env.example).

## Testes

```bash
go vet ./... && go test -race ./... -cover
node ../../packages/suite-kit/bin/suite-conformance.mjs --url http://127.0.0.1:4640 --demo
```

`internal/controller/e2e_test.go` sobe controlador + 2 agentes em portas distintas: download HTTP (servido por `httptest`) com transferência verificada entre nós, e torrent local (tracker BEP 3 local + seeder TCP) em fan-out nos dois agentes.

## Footprint (medido em macOS arm64, Go 1.27, `-trimpath -ldflags "-s -w"`)

| Item | Valor |
|---|---|
| Binário `enxame-server` | 11,5 MB |
| Binário `enxame-node` | 7,4 MB |
| RSS ocioso `enxame-server` (`--demo`) | ≈ 21 MB |
| RSS ocioso `enxame-node` | ≈ 11,7 MB |
| RSS `enxame-node` após download HTTP de 300 MB (loopback, streaming em disco) | ≈ 13,4 MB |

O download é gravado em streaming, então o RSS não cresce com o tamanho do arquivo. Já o caminho torrent do `native` mantém o payload em memória (ver `torrentdl.go`); para torrents grandes prefira `--engine=aria2`. Valores variam por plataforma; reexecute para medir no seu hardware.
