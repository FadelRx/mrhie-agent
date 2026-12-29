FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Runtime has no package manager for Node or build tools.
FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
RUN apk upgrade --no-cache && apk add --no-cache libstdc++ ca-certificates tzdata \
    && addgroup -g 1000 app && adduser -D -u 1000 -G app app \
    && mkdir /data && chown app:app /data
WORKDIR /app
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY config.example.json run.js ./
ENV AGENT_LOCK=/data/.agent.lock
ENV NODE_ENV=production NODE_OPTIONS=--tls-min-v1.3
USER app
CMD ["node", "src/index.js"]
