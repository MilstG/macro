FROM node:22-bookworm-slim

# poppler-utils provides pdftotext / pdftoppm for PDF inspection & diagnostics;
# ca-certificates keeps outbound TLS current for SEC EDGAR, House Clerk & Senate eFD.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    poppler-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY scripts ./scripts

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    INGEST_ENABLED=0 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_MMAP_THRESHOLD_=16384

RUN mkdir -p /data

EXPOSE 8080

CMD ["node", "--max-old-space-size=1536", "--experimental-sqlite", "src/server.js"]
