# Deployment

[English](DEPLOYMENT.md) · [简体中文](DEPLOYMENT.zh-CN.md) · [Documentation](README.md)

Use a dedicated host. Run `python3 deploy/diagnostic-auth.py --init` from the project root. The initializer creates missing files with private permissions and preserves existing settings and secrets on subsequent runs. Keep `.env`, `.secrets` and Caddy volumes outside version control. Use a password manager to generate and store a unique random inbox passphrase of up to 128 Unicode code points.

## Before startup

When upgrading from `frontend` and `backend` to `web` and `api`, first check for active rooms and stop the old services with the previous Compose configuration. This avoids port conflicts. Keep certificate volumes and update custom proxy targets, monitors and deployment commands. Legacy `MINICALL_FRONTEND_IMAGE` and `MINICALL_BACKEND_IMAGE` settings are still accepted. Rebuild the images so the embedded proxy uses the new API hostname.

The API and coturn run as UID/GID `65532:65532`. Compose mounts the secret files by path. Keep their parent directory private. On Linux with standard rootful Docker, run these commands **after initialization and before the first start**. For rootless Docker, substitute the mapped host IDs. OrbStack may handle ownership differently.

```sh
sudo chown 65532:65532 .secrets/turn_secret .secrets/diagnostic_auth
sudo chmod 400 .secrets/turn_secret .secrets/diagnostic_auth
```

The frontend runs as 10001. The default bridge ranges `172.31.0.0/29` and `172.30.0.0/29` must not overlap other networks. When changing them, update static addresses, `TRUSTED_PROXY_IP` and coturn's external mapping together.

## Public host

Point a DNS A record at the public IPv4 address. Publish an AAAA record only if the entire path works over IPv6. Edit `.env` with your own domain, email and public IPv4. The values below are documentation examples.

```dotenv
SITE_ADDRESS=https://voice.example.com
DEFAULT_SNI=voice.example.com
HTTP_PORT=80
HTTPS_PORT=443
CADDY_TLS=ops@example.com
HSTS_MAX_AGE=0
TURN_HOST=voice.example.com
TURN_EXTERNAL_IP=203.0.113.10
TURN_TLS=0
```

| Port | Purpose |
| --- | --- |
| TCP 80, 443 | HTTP validation and redirects, HTTPS and WSS. Local defaults are 9080 and 9443. |
| TCP and UDP 3478 | STUN and TURN clients |
| UDP 49160–49223 | Relay media. Preserve port numbers through NAT. |
| TCP 8080 | Internal backend only. Never publish it. |

Allow the public ports at the provider and host. Use DNS-only resolution for TURN. Docker port publishing can bypass host firewall defaults. Check exposure from the intended network. On a LAN, use the LAN address for the site, SNI, TURN host and advertised IP, retain the HTTPS port and trust the local CA.

### Caddy owns 443

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

Caddy manages certificates. Enable HSTS only after verifying HTTPS and renewal, since the policy includes subdomains. Preserve the data and config volumes. Existing deployments may set `CADDY_VOLUME_PREFIX` and `CADDY_VOLUMES_EXTERNAL` to reuse existing volumes.

### Existing Nginx or Caddy owns 443

The [proxy override](../docker-compose.proxy.yml) publishes frontend HTTP only on `127.0.0.1:10080`. Terminate TLS at the outer proxy. Set `DEFAULT_SNI` to the public hostname. Preserve Host and WebSocket upgrades, overwrite `X-Forwarded-For` and `X-Forwarded-Proto` at the edge and prevent direct access to this upstream.

Use the [Nginx example](../deploy/nginx.conf.example) with a current Nginx supporting `http2 on`. Replace the example hostname and paths. Set up HTTP validation and obtain a certificate before enabling the TLS block. Configure renewal and reload Nginx after a successful `nginx -t`. For Caddy on the host, use `reverse_proxy 127.0.0.1:10080`. For a containerized proxy, set `PROXY_BIND` to its reachable host bridge address, such as `172.18.0.1` on the previous setup. Restrict access to that proxy. Avoid wildcard bindings.

```sh
docker compose -f docker-compose.yml -f docker-compose.proxy.yml up -d --build
```

### Local prebuilt images

Image selection works with either proxy mode. After loading the three local images, add these settings to `.env`. Match the frontend image to the deployment. Use the default build for direct HTTPS and build with `CADDYFILE=Caddyfile.proxy` behind a proxy.

```dotenv
MINICALL_API_IMAGE=minicall-api:prod
MINICALL_WEB_IMAGE=minicall-web:prod
MINICALL_COTURN_IMAGE=minicall-coturn:prod
MINICALL_PULL_POLICY=never
```

Keep the same Compose files and replace `up -d --build` with `up -d --no-build` to fail if images are missing. When upgrading, replace the old Nginx or Caddy override with `docker-compose.proxy.yml` and drop the prebuilt file argument. Reuse the selected files for subsequent commands.

### Relay and operations

`TURN_TLS=1` advertises a TLS endpoint. It requires a separate coturn certificate, key, TLS listener and TCP 5349 mapping. Leave it off until configured. TURN credentials default to 600 seconds. The server renews them in active rooms. Avoid changing expiry without retesting long calls. Keep logs private.

```sh
docker compose exec -T web wget -qO- http://api:8080/healthz
docker compose exec -T web wget -qO- http://api:8080/metrics
```

Expect `ok`, then aggregate counters such as `mimiim_active_rooms` and `mimiim_auth_failures_total`. Check the landing page, `/debug`, `/ws` upgrade and a call between distinct networks. For a 502, check the upstream host, selected Compose override, headers and backend availability. For connected calls without audio use [diagnostics](DIAGNOSTICS.md).

Wait for zero active rooms before replacing a backend. For rollback, redeploy the previously verified frontend and backend together with compatible settings. No in-memory state survives replacement. For rotation provision fresh secret files privately, then recreate each consuming container together during a maintenance window. Avoid `down -v` unless discarding certificates intentionally.
