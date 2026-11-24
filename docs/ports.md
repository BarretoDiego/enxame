# Registro de Portas — Enxame (`apps/enxame`)

Seguindo `docs/ports-and-routes.md` do **SelfStream Hub**, a faixa `8560–8630` fica reservada para outros apps planejados do roadmap. O **Enxame** utiliza a faixa contígua **`8640–8649`** (em uso: `8640–8642`) no Tailscale Serve / Headscale+Caddy, escutando exclusivamente em **`127.0.0.1`** no host.

| Porta HTTPS (Tailnet / Headscale) | Porta Local (`127.0.0.1`) | Binário / Serviço | Acesso Amigos? |
|---:|---:|---|---|
| `8640` | `4640` | **Enxame Controller** (`enxame-server`: API HTTP, SSE, Web PWA embutida, Pareamento v2, `/.well-known/suite-service.json`, `/healthz`) | Opcional (somente com convite/token próprio) |
| `8641` | `4641` | **Enxame Node Agent** (`enxame-node`: executor local de downloads, telemetria de capacidade e transferência autenticada entre nós) | **Não** (somente controlador pareado) |
| `8642` | `4642` | *Reservado* (relay/métricas internas futuras) | **Não** |

## Exposição recomendada na rede mesh

### Modo Easy (Tailscale Serve)

```bash
# No nó do Controlador (ex.: homelab)
tailscale serve --bg --https=8640 http://127.0.0.1:4640

# Em cada nó com Agente (homelab, Raspberry Pi, Mac)
tailscale serve --bg --https=8641 http://127.0.0.1:4641
```

### Modo Full Self-Hosted (Headscale + Caddy)

Veja [`deploy/Caddyfile.headscale.example`](../deploy/Caddyfile.headscale.example) para terminar TLS com Let's Encrypt (DNS-01) usando o `MagicDNSSuffix` dinâmico do Headscale.

## Portas BitTorrent (opcional)

- O cliente BitTorrent embutido (`native`) usa portas efêmeras apenas para saída (outbound). O semeador pós-download (`MaxSeedRatio > 0`) escuta por padrão em `127.0.0.1:0` (loopback); não há porta de entrada exposta na LAN/Internet.
- O painel HTTP e a API de controle **nunca** escutam em `0.0.0.0`; apenas `127.0.0.1`. Isso é imposto em código: `--listen` / `ENXAME_LISTEN_ADDR` com IP não-loopback faz `enxame-server` e `enxame-node` abortarem na inicialização (`internal/loopback`).
