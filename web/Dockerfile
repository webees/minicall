FROM node:22-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY app.html vite.config.js ./
COPY src ./src
COPY public ./public
ARG VITE_ENABLE_TEST_HOOKS=0
ENV VITE_ENABLE_TEST_HOOKS=$VITE_ENABLE_TEST_HOOKS
RUN npm run build

FROM caddy:2-alpine@sha256:1a81ac3d1a49b2b385a5bfafb8bd39fb40fa1d717461d825ee0d65df91a6e97b
ARG CADDYFILE=Caddyfile
RUN addgroup -S -g 10001 caddy \
    && adduser -S -D -H -u 10001 -G caddy caddy \
    && setcap -r /usr/bin/caddy \
    && mkdir -p /data/caddy /config/caddy \
    && chown -R 10001:10001 /data /config
COPY common.caddy /etc/caddy/
COPY ${CADDYFILE} /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
EXPOSE 80 443 9443
USER 10001:10001
