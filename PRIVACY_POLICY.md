# Política de Privacidade — Enxame (SelfStream Hub)

O **Enxame** é um software open source auto-hospedado (licença GNU AGPL-3.0-or-later) desenvolvido por Diego Barreto como parte do **SelfStream Hub**.

## Coleta de Dados
- **Zero telemetria**: o Enxame não envia analytics, relatórios de falha, histórico de downloads, endereços IP nem identificadores de aparelho a servidores de terceiros.
- **Armazenamento 100% local**: fila de jobs, regras de destino, nós pareados e credenciais ficam exclusivamente no servidor controlado pelo usuário (`enxame.sqlite`, `devices.json` e `controller.json` com permissão `0600`).
- **Tokens seguros**: segredos de pareamento são efêmeros e de uso único; tokens de aparelhos e do controlador são persistidos apenas como hash SHA-256 e podem ser revogados individualmente a qualquer momento.

## Rede & Tráfego
- O controlador (`enxame-server`) e os agentes (`enxame-node`) escutam apenas em `127.0.0.1` e são acessados somente dentro da rede mesh privada configurada pelo usuário (Tailscale ou Headscale + Caddy).
- O usuário é o único responsável pelas URLs, arquivos `.torrent` e links magnet fornecidos ao aplicativo. O Enxame não possui integração com indexadores, catálogos ou trackers de terceiros.
