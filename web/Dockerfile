FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY LICENSE /app/LICENSE
COPY web/app.html web/vite.config.js ./
COPY web/src ./src
COPY web/public ./public
ARG VITE_ENABLE_TEST_HOOKS=0
ENV VITE_ENABLE_TEST_HOOKS=$VITE_ENABLE_TEST_HOOKS
RUN npm run build
RUN node -e '\
    const fs = require("node:fs"), zlib = require("node:zlib"); \
    for (const file of ["dist/app.html", ...fs.globSync("dist/assets/*.{js,css}")]) { \
        const data = fs.readFileSync(file); \
        fs.writeFileSync(file + ".br", zlib.brotliCompressSync(data)); \
        fs.writeFileSync(file + ".gz", zlib.gzipSync(data, { level: 9 })); \
    }'

FROM caddy:2-alpine@sha256:1a81ac3d1a49b2b385a5bfafb8bd39fb40fa1d717461d825ee0d65df91a6e97b
ARG CADDYFILE=Caddyfile
RUN addgroup -S -g 10001 caddy \
    && adduser -S -D -H -u 10001 -G caddy caddy \
    && setcap -r /usr/bin/caddy \
    && mkdir -p /data/caddy /config/caddy \
    && chown -R 10001:10001 /data /config
COPY web/common.caddy /etc/caddy/
COPY web/${CADDYFILE} /etc/caddy/Caddyfile
COPY --from=build /app/web/dist /srv
EXPOSE 80 443 9443
USER 10001:10001
