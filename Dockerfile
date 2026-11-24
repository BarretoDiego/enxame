# syntax=docker/dockerfile:1

FROM node:22-alpine AS web-builder
WORKDIR /src/apps/enxame/web
COPY apps/enxame/internal/brand/brand.json ../internal/brand/brand.json
COPY apps/enxame/web/package.json apps/enxame/web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/enxame/web/ ./
RUN npm run build

FROM golang:1.24-alpine AS go-builder
WORKDIR /src
COPY packages/kit-go ./packages/kit-go
COPY apps/enxame/go.mod apps/enxame/go.sum ./apps/enxame/
WORKDIR /src/apps/enxame
RUN go mod download
COPY apps/enxame/ ./
COPY --from=web-builder /src/apps/enxame/internal/webui/dist ./internal/webui/dist
ARG TARGETOS=linux
ARG TARGETARCH=amd64
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/enxame-server ./cmd/enxame-server && \
    CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
    go build -trimpath -ldflags="-s -w" -o /out/enxame-node ./cmd/enxame-node

# Target 1: Enxame Controller (enxame-server)
FROM gcr.io/distroless/static-debian12:nonroot AS server
COPY --from=go-builder /out/enxame-server /usr/local/bin/enxame-server
ENV ENXAME_LISTEN_ADDR=127.0.0.1:4640 \
    ENXAME_DATA_DIR=/var/lib/enxame
VOLUME ["/var/lib/enxame"]
EXPOSE 4640
ENTRYPOINT ["/usr/local/bin/enxame-server"]

# Target 2: Enxame Node Agent (enxame-node)
FROM gcr.io/distroless/static-debian12:nonroot AS node
COPY --from=go-builder /out/enxame-node /usr/local/bin/enxame-node
ENV ENXAME_NODE_LISTEN_ADDR=127.0.0.1:4641 \
    ENXAME_NODE_DATA_DIR=/var/lib/enxame-node \
    ENXAME_NODE_DOWNLOAD_DIR=/data/downloads \
    ENXAME_NODE_TEMP_DIR=/data/tmp
VOLUME ["/var/lib/enxame-node", "/data"]
EXPOSE 4641
ENTRYPOINT ["/usr/local/bin/enxame-node"]
