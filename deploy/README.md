# Deploying the arcade

The live deployment runs on a single VPS (Ubuntu 24.04): nginx in front,
the arcade behind it, the repo tree at `/opt/cartridge` serving as both the
build workspace and the web root. These are the live config files, pulled
from the server.

| file | goes to |
|---|---|
| `nginx-cartridge.conf` | `/etc/nginx/sites-available/cartridge` — gallery at `/`, whole repo served by path, `/seq` websocket-proxies to the arcade |
| `nginx-pilldriver.conf` | `/etc/nginx/sites-available/pilldriver` — PILLDRIVER at the root of `pilldriver.<ip>.nip.io` (`/js/` aliases the shared console libs, `/common/` aliases `cartridges/common/` — the shared three vendor + character crowd; note the `^~`, which keeps the `.js` no-cache regex location from shadowing the aliases) |
| `nginx-shieldwall.conf` | `/etc/nginx/sites-available/shieldwall` — SHIELDWALL at the root of `shieldwall.<ip>.nip.io`, same alias pattern (`/js/`, `/common/`) |
| `cartridge-arcade.service` | `/etc/systemd/system/` — runs `target/release/arcade` from `/opt/cartridge` |
| `shieldwall-bots.service` | `/etc/systemd/system/` — the SHIELDWALL standing army: 1999 war bots in room `thefield` |
| `pilldriver-bots.service` | `/etc/systemd/system/` — 2 wandering bots in PILLDRIVER room `botmatch` (the examples browser links there) |
| `orbs-bots.service` | `/etc/systemd/system/` — 6 bots in the default ORBS room `orbs` |

The examples browser at `/` (`web/index.html`) is a static page: sidebar of
demos with thumbnails (`web/thumbs/`), iframe viewer, hash routing. The
demos it marks "bots live" point at the rooms the bot services keep
populated, so keep the room names in the page and the services in sync.

## Deploy procedure

The repo is private, so the server can't pull — push from the dev machine:

```sh
rsync -az --delete --exclude target --exclude vendor --exclude .git \
  ./ root@<vps>:/opt/cartridge/

ssh root@<vps> 'cd /opt/cartridge && source ~/.cargo/env && \
  cargo build --release -p cartridge-arcade && \
  systemctl restart cartridge-arcade'
```

Site-only changes (html/js/wasm under `cartridges/*/site/`) need no rebuild
and no restart — rsync alone is live immediately (nginx serves `.html`,
`.js`, `.webmanifest`, and `.wasm` with `Cache-Control: no-cache`).

Sim (`.wasm`) changes DO need an arcade restart: the arcade caches modules
by spec URL for the process lifetime, so a rebuilt module at the same URL
stays stale until restart (backlog: key the cache by content hash).

## nip.io

`pilldriver.153.92.221.49.nip.io` needs no DNS setup — nip.io resolves any
`<name>.<ip>.nip.io` to `<ip>`. A real domain later is the same vhost with
a new `server_name`, plus certbot — at which point the game pages' `ws://`
bases need `wss://` variants.
