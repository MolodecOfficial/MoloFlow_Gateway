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

RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=4000
ENV PYTHON_BIN=/opt/moloflow-py/bin/python
ENV GATEWAY_PYTHON_ENGINE=auto
ENV GATEWAY_CLUSTER_MODE=false
ENV GATEWAY_PREBAKED_NPM_DIR=/opt/moloflow-npm
ENV NODE_OPTIONS="--expose-gc --max-old-space-size=160"
ENV PIP_DISABLE_PIP_VERSION_CHECK=1
ENV PIP_NO_CACHE_DIR=1

EXPOSE 4000

CMD ["node", "--expose-gc", "--max-old-space-size=160", "dist/server.js"]
