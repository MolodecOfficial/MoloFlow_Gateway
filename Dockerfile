FROM node:20-slim

# Нативный Python 3 + venv + сертификаты для работы любых библиотек в отдельных OS-процессах
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-venv \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Предварительная установка базовых Python-пакетов в изолированный venv ОДИН раз при сборке образа
COPY requirements.base.txt ./
RUN python3 -m venv /opt/moloflow-py \
    && /opt/moloflow-py/bin/pip install --no-cache-dir --disable-pip-version-check --prefer-binary -r requirements.base.txt

# Предварительная установка популярных JS-пакетов для ботов (grammy) в общий кэш-слой образа
RUN mkdir -p /opt/moloflow-npm \
    && npm --prefix /opt/moloflow-npm install --no-audit --no-fund --omit=dev grammy

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN npm run build && npm prune --omit=dev \
    && chown -R node:node /app /opt/moloflow-py /opt/moloflow-npm

USER node

ENV HOME=/home/node
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=7860
ENV PYTHON_BIN=/opt/moloflow-py/bin/python
ENV GATEWAY_PYTHON_ENGINE=auto
ENV GATEWAY_PYTHON_SHARED_HOST=true
ENV GATEWAY_CLUSTER_MODE=false
ENV GATEWAY_PREBAKED_NPM_DIR=/opt/moloflow-npm
ENV NODE_OPTIONS="--expose-gc --max-old-space-size=256"
ENV PIP_DISABLE_PIP_VERSION_CHECK=1
ENV PIP_NO_CACHE_DIR=1

EXPOSE 7860

CMD ["node", "--expose-gc", "--max-old-space-size=256", "dist/server.js"]
