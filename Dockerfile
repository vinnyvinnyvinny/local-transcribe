# Base images name the Debian release so every stage matches: the Python packages are built against
# one image and run in another.

# Stage 1: Python packages for speaker diarisation
FROM python:3.11-slim-bookworm AS python-deps
# CPU-only wheels: ~2 GB smaller than the default CUDA builds.
RUN pip install --no-cache-dir \
    --index-url https://download.pytorch.org/whl/cpu \
    "torch==2.3.1" \
    "torchaudio==2.3.1"
# Pyannote for speaker diarisation, plus the FastAPI runtime. Everything is pinned: newer releases
# of torchaudio, huggingface_hub and pyannote.audio each break this combination.
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Stage 2: Node build
FROM node:24-bookworm-slim AS node-build
WORKDIR /app
COPY package*.json ./
# Everything runs on the CPU, so don't download the graphics card files.
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci
COPY . .
# Keep only what runs: no development packages, no browser engine, and no engine files for other
# platforms or graphics cards.
RUN npm run build && ONNXRUNTIME_NODE_INSTALL=skip npm prune --omit=dev \
  && find node_modules -type d -name onnxruntime-web -prune -exec rm -rf {} + \
  && find node_modules/onnxruntime-node/bin/napi-v* -mindepth 2 -maxdepth 2 \
       ! -path "*/linux/$(node -p process.arch)" -exec rm -rf {} + \
  && find node_modules/onnxruntime-node/bin -name '*providers_*' ! -name '*providers_shared*' -delete

# Stage 3: Final image
FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source=https://github.com/vinnyvinnyvinny/local-transcribe \
      org.opencontainers.image.licenses=MIT
WORKDIR /app
# System deps — ffmpeg for audio format support, python3 for the sidecar
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip ffmpeg \
    && rm -rf /var/lib/apt/lists/*
# Copy Python packages from stage 1
COPY --from=python-deps /usr/local/lib/python3.11/site-packages /usr/local/lib/python3.11/site-packages
# Copy built app
COPY LICENSE ./
COPY --from=node-build /app/dist ./dist
COPY --from=node-build /app/node_modules ./node_modules
COPY --from=node-build /app/package.json ./
# Make packages installed from the python image discoverable by the Debian system Python.
# Debian's python3 searches dist-packages, not site-packages; PYTHONPATH bridges the gap.
ENV PYTHONPATH=/usr/local/lib/python3.11/site-packages
ENV WHISPER_CACHE_DIR=/data/whisper-models
ENV PYANNOTE_CACHE_DIR=/data/pyannote-models
# The variable the pyannote library itself reads. Without it, its models are saved outside /data
# and lost whenever the container is replaced.
ENV PYANNOTE_CACHE=/data/pyannote-models
ENV DOCKER_ENV=1
ENV PORT=8080

# Run as the unprivileged "node" user (uid 1000).
RUN mkdir -p /data/whisper-models /data/pyannote-models && chown -R node:node /data
USER node

VOLUME ["/data"]
EXPOSE 8080

# Whisper runs in its own process, so /health answers during long jobs. The timeout allows for a busy CPU.
HEALTHCHECK --interval=30s --timeout=20s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "dist/index.js"]
