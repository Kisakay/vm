# API & CLI

> Interactive reference: open **`/docs`** in the panel (try-it-out console included),
> raw schema at **`GET /api/openapi.json`** (OpenAPI 3.1).

`Authorization: Bearer <key>` header required (`X-TOTP` when TOTP is active). `?hv=<name>` on bound routes (400 if unknown). Except: `/api/auth/*`, `/api/hypervisors`, `/api/audit`, `/api/jobs/*`, `/api/users*`, `/api/edges*`, `/api/public-ips*` (global).

The bearer is one of: an account **session** (sign-in), the server **API key** (`vm_…`, plus `X-TOTP` when enforced) or a **personal access token** (`kvm_pat_…`, see [below](#personal-api-tokens)).

<details>
<summary>Route reference</summary>

| Method | Route | Usage |
|---|---|---|
| GET | `/api/hypervisors` | `[{name, host, remote, pool}]` |
| POST | `/api/hypervisors` | admin: add a node `{name, uri, ssh, pool}`, created inactive; a remote node gets its own SSH key (`<ssh dir>/hv-<id>`, comment `kisavm-<name>`) |
| GET | `/api/hypervisors/:id` | admin: `{hypervisor, publicKey}`, `publicKey` = the line the node must accept in the SSH user's `authorized_keys` (`null` for a local node) |
| POST | `/api/hypervisors/:id/test` | admin: probe `{test: {sshOk, virshOk, fingerprint, trusted, error}, publicKey}` |
| POST | `/api/hypervisors/:id/trust` | admin: `{fingerprint}` pins the host key and activates the node |
| GET | `/api/vms` | list + state, CPU, RAM, OS, graphics (+ `owner`/`quota` as admin) |
| GET | `/api/isos` | ISOs `{path, size}` on the hypervisor |
| POST | `/api/isos/upload` | octet-stream + `X-Filename` (streamed, 409 if exists) |
| POST | `/api/isos/fetch` | `{url, filename?}` (allowlist) |
| GET | `/api/isos/downloads` | in-progress downloads |
| GET | `/api/auth/verify` | test your key → `{role}` |
| POST | `/api/auth/login` | `{totp?}` → session (expires after 7 days of inactivity) |
| DELETE | `/api/auth/session` | revoke current session |
| GET | `/api/host/stats` | hypervisor CPU/RAM/pool/network/uptime |
| GET | `/api/networks` | networks (+ POST create, POST `:net/:action`) |
| GET | `/api/audit?limit=` | server log (admin) |
| GET | `/api/jobs/:id` | backup/migration tracking |
| POST | `/api/vms` | `{name, iso, diskSize:"40G", memory:"4G", cpu:2, owner?, backupQuota?, network?}` (`network`: admin, an existing libvirt network of the node, default `default`) |
| POST | `/api/vms/define` | `{xml}` - adopt existing XML |
| POST | `/api/vms/:name/action` | `{action: start\|shutdown\|reboot\|destroy\|suspend\|resume\|autostart\|noautostart}` |
| POST | `/api/vms/:name/config` | `{cpu?, memory?}` (next boot) |
| GET | `/api/vms/:name/stats` | instant counters |
| GET | `/api/vms/:name/history?range=` | `live\|1h\|24h\|7d` (sqlite) |
| POST | `/api/vms/:name/stats-ticket` | ticket for `/ws/stats` |
| POST | `/api/vms/:name/console` | `{viewOnly?}` → noVNC/SPICE URL + token |
| GET/POST | `/api/vms/:name/snapshots` | list / create `{name, diskOnly?}` |
| POST | `/api/vms/:name/snapshots/:s/revert` | restore |
| DELETE | `/api/vms/:name/snapshots/:s` | delete |
| GET/POST | `/api/vms/:name/backups` | list / run (stopped VM, rotation) |
| POST | `/api/vms/:name/backups/:f/restore` | restore (stopped VM) |
| DELETE | `/api/vms/:name/backups/:f` | delete |
| PUT | `/api/vms/:name/quota` | backup quota (admin) |
| PUT | `/api/vms/:name/rename` | rename display name (admin) |
| PUT | `/api/vms/:name/meta` | edit description (admin) |
| PUT | `/api/vms/:name/ssh-user` | `{sshUser}` guest account shown in the SSH command (owner or admin, `""` clears); cloud images fill it at creation |
| PUT | `/api/vms/:name/owner` | reassign owner, null = unassign (admin) |
| GET | `/api/vms/:name/disks` | file disks + sizes (admin) |
| POST | `/api/vms/:name/disks/resize` | grow disk, shutoff VM only (admin) |
| POST | `/api/vms/:name/reinstall` | destroy + reserve identical setup for owner (admin/user-owner) |
| GET | `/api/vms/pending` | reservations waiting for their software (a user sees its own) |
| GET | `/api/vms/pending/:id/images` | what the reservation can be installed from on this node, for its owner or an admin: `{isos: [{path, size, distro}], cloudImages: [{id, label, present}]}` (cloud base looked up where the creation looks; no URL, pool or download) |
| POST | `/api/vms/pending/:id/setup` | `{method: "iso", iso}` or `{method: "cloud", cloud: {distro, hostname, username, sshKeys, password?, sudo}}` - hardware, owner and network come from the reservation; a user picks an ISO of the library |
| DELETE | `/api/vms/pending/:id` | cancel the reservation (owner or admin; a cancelled reinstall releases its public IP) |
| GET/PUT | `/api/vms/:name/schedule` | HH:MM + days scheduling |
| POST | `/api/vms/:name/migrate` | `{dest?}` → live job |
| GET | `/api/vms/:name/xml` | raw dumpxml |
| DELETE | `/api/vms/:name?deleteStorage=true` | destroy + undefine + disk (releases its public IP) |
| GET | `/api/vms/:name/public-ip` | `{publicIp: {address, internal} \| null}` (full row for admins); also `publicIp` on each `/api/vms` row |
| POST | `/api/vms/:name/public-ip` | `{address, dedicated?, internal?}` - assign (admin) |
| DELETE | `/api/vms/:name/public-ip?force=1` | release (admin) |
| * | `/api/containers*` | LXC containers through Incus (503 on a node without Incus) |

Public IPs (admin, see [public-ips.md](public-ips.md)):

| Method | Route | Usage |
|---|---|---|
| GET | `/api/edges/helper` | the `kisavm-edge` script shipped with this version (`helperSha256` in the list) |
| GET / POST | `/api/edges` | list / add `{name, ssh:"kisavm@relay", node, subnet:"10.99.1.0/24", network:"pub-m", outIface?:"ens3", wgIface?:"wg0"}` (node network checked, SSH key generated, inactive) |
| GET / PUT / DELETE | `/api/edges/:id` | detail / update (or `{active}` alone) / delete (refused while it carries addresses) |
| POST | `/api/edges/:id/test` | host key fingerprint, then `kisavm-edge check` findings once trusted |
| POST | `/api/edges/:id/trust` | `{fingerprint}` - pin the host key, activate |
| POST | `/api/edges/:id/sync` | push the desired state again |
| GET | `/api/edges/:id/status` | `kisavm-edge status` |
| GET / POST | `/api/public-ips` | list / register `{address, edgeId, label?, notes?}` (public IPv4 only) |
| GET / PUT / DELETE | `/api/public-ips/:addr` | detail / `{label?, notes?, edgeId?}` / delete (free only) |
| POST | `/api/public-ips/:addr/assign` | `{vm, dedicated?, internal?}` |
| POST | `/api/public-ips/:addr/release` | `{force?}` - edge first; refused (502) if unreachable unless `force` |

Accounts (admin): `PUT /api/users/:id/vms {vms:[{vm, quota?}]}` (desired state), `POST /api/users/:id/enable`, `DELETE` = disable + revoke sessions.

</details>

### Errors

Every failure is `{"ok": false, "error": "…"}` with a meaningful status: `400` validation / malformed JSON, `401` missing or wrong credentials, `403` role or ownership, `404` unknown VM/route, `409` conflict (name taken, a disk job already running on the VM), `413` JSON body over 1 MiB, `429` IP banned (10 failures/min → 5 min), `502` upstream failure (SMTP), `500` virsh/ssh failure (message passed through).

### WebSockets

Browsers cannot send `Authorization` on a WebSocket, so each channel starts with an authenticated POST that returns a short-lived ticket:

| Ticket | Socket | Payload |
|---|---|---|
| `POST /api/vms/:name/console` → `url` with `token` (90 s, view-only links 10 min; reconnects allowed) | `/websockify?token=` | raw VNC/SPICE bytes (subprotocol `binary`) |
| `POST /api/vms/:name/serial-ticket` → `path` (60 s, single use) | `/ws/serial?name=&ticket=` | serial console, text frames; `Ctrl+]` detaches |
| `POST /api/containers/:name/shell-ticket` → `path` (60 s, single use) | `/ws/ct-shell?name=&ticket=` | container shell (`incus exec`), text frames; closing the socket ends it |
| `POST /api/vms/:name/stats-ticket` (60 s, single use) | `/ws/stats?name=&ticket=` | VM counters every 2 s |
| `POST /api/live-ticket` (60 s, single use) | `/ws/live?ticket=` | inventory every 10 s, host stats every 5 s (admins), filtered by role |

SSH proxy (when `SERIAL_SSH_PORT` is set), authenticated by a public key registered on an account that owns the VM; the SSH user name is the VM uuid:

- **Real SSH to the guest** - the proxy as jump host: `ssh -J <vm-uuid>@panel-host:2222 root@<vm-uuid>`. The client talks SSH end to end with the VM's own sshd (guest user, guest keys or password, guest host key, pty, exec, `scp`/`sftp`, agent and port forwarding). The proxy only opens `direct-tcpip` channels to *that* VM - target host = its uuid or its DHCP-leased IPv4, any port - through the node (`ssh -W <ip>:<port>`, or a direct connect with a local libvirtd). The guest address comes from `virsh domifaddr --source lease` only (never the guest agent or ARP, which the guest controls), so the VM must be on a libvirt network with DHCP. `~/.ssh/config`:
  ```
  Host myvm
    HostName <vm-uuid>
    User root
    ProxyJump <vm-uuid>@panel-host:2222
  ```
- **Serial console** (rescue, when the guest network or sshd is down): `ssh -p 2222 <vm-uuid>@panel-host` - a `shell` request bridged to `virsh console --force`.

Each tunnel is audited (`ssh-tunnel`: target, bytes, close reason) and closed when access is revoked (checked every 30 s, like the console).

## Personal API tokens

Scoped tokens that belong to an account, for scripts, CI or home automation - without the account password and without a TOTP code.

**Create** one in the panel: *Settings → API tokens → New token* (name, expiry: 30 / 90 / 365 days, a date or never, permissions). The token (`kvm_pat_<id>_<secret>`, 256 random bits) is shown **once**; only its sha256 is stored. An account holds at most 20 active tokens. Creating and revoking tokens needs a signed-in session: a token can never mint or revoke tokens. Admins see and revoke any account's tokens in *Accounts → ⋯ → API tokens*.

```bash
TOKEN=kvm_pat_0123abcd_…                       # copied from the panel
curl -H "Authorization: Bearer $TOKEN" https://vm.example/api/auth/verify   # role + effective scopes
curl -H "Authorization: Bearer $TOKEN" https://vm.example/api/vms           # vms:read
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
     -d '{"action":"start"}' https://vm.example/api/vms/web-prod/action     # vms:power
```

### How a request is authorised

1. **Role** - the owner's *current* role (`admin` or `user`), read on every request. A disabled or deleted account's tokens stop working at once.
2. **Allowed scopes** - `user` accounts may hold the user scopes below; admins may also hold the `admin:*` scopes. There is no wildcard.
3. **Effective scopes** = token scopes ∩ allowed scopes. An admin token whose owner is demoted loses its `admin:*` scopes on the next request (and gets them back if the account is promoted again).
4. **Operation** - every API operation maps to one required scope in a single table (`server/src/scopes.rs`), also published per operation in the OpenAPI document (`x-kisavm-scopes`, `x-kisavm-roles`, `patAuth` requirement). Operations without a scope - sign-in, password, TOTP, email, SSH-key changes, sessions, avatar, token creation/revocation - are session-only; anything not in the table is refused (fail closed).
5. **Ownership** - unchanged: a `user` token only reaches the machines assigned to its account.

A missing scope returns `403 {"error":"token scope required: <scope>"}`. Tokens share the IP rate limit and ban of other credentials (wrong tokens count as failed attempts). Revoked, expired or unknown tokens get `401`.

### Scopes

| Scope | Level | Grants |
|---|---|---|
| `account:read` | user | `GET /api/auth/verify`, own SSH keys, own avatar, node list, own tokens, scope catalogue |
| `vms:read` | user | VM inventory and reservations, stats, history, XML, public IP of a VM, stats ticket, live channel, job status |
| `vms:power` | user | start, shut down, reboot, suspend, resume (`POST /api/vms/:name/action`) |
| `vms:install` | user | list what a reservation can be installed from, finish / cancel it, reinstall a VM (wipes its disk) |
| `vms:console` | user | graphical console and serial-console tickets |
| `vms:backups` | user | list, run, restore, delete backups |
| `containers:read` | user | container inventory and configuration |
| `containers:power` | user | start, stop, restart, freeze, unfreeze |
| `containers:shell` | user | container shell ticket |
| `containers:snapshots` | user | list, take, restore, delete container snapshots |
| `admin:vms` | admin | create, adopt (define), config, owner, quota, rename, meta, disks, migrate, delete; VM snapshots and schedules |
| `admin:containers` | admin | create, limits, owner, meta, delete; image catalogue |
| `admin:users` | admin | accounts, their machines and SSH keys; list their tokens |
| `admin:nodes` | admin | add, probe, trust, edit, reload, remove hypervisors |
| `admin:isos` | admin | ISO library, uploads, downloads, cloud images |
| `admin:networks` | admin | virtual networks, storage pools |
| `admin:public-ips` | admin | edges (relay VPSes), public IPs, assigning / releasing them on VMs ([public-ips.md](public-ips.md)) |
| `admin:audit` | admin | audit log |
| `admin:host` | admin | host stats, network history, test status |
| `admin:settings` | admin | SMTP test |

This table is checked against the catalogue by `cargo test` (`scopes::tests::api_doc_lists_every_scope`). The authoritative per-route mapping is `GET /api/openapi.json` (`/docs` shows it next to each operation).

### Routes

| Method | Route | Auth | Usage |
|---|---|---|---|
| GET | `/api/auth/scopes` | any (`account:read` for a token) | scopes the caller's role may grant, with labels |
| GET | `/api/auth/tokens` | account (`account:read`) | own tokens: `id, name, prefix, scopes, created_at, last_used_at, last_used_ip, expires_at, expired` - never the secret |
| POST | `/api/auth/tokens` | account session | `{name, scopes:[…], expiresInDays? \| expiresAt?(ms)}` → `{token, item}` (409 at 20 active tokens) |
| DELETE | `/api/auth/tokens/:id` | account session | revoke own token |
| GET | `/api/users/:id/tokens` | admin (`admin:users`) | an account's tokens |
| DELETE | `/api/users/:id/tokens/:tokenId` | admin session | revoke an account's token |

### Security notes

- Treat a token like a password: keep it in a secret manager, give it the fewest scopes and an expiry. `last_used_at` / `last_used_ip` (updated at most once a minute) help spot a leaked one.
- All tokens of an account are revoked when it is disabled, deleted or its password is reset (by an admin or through a reset link). A role change keeps them but re-applies the role on each request. Changing your own password keeps them (revoke them in the same screen if needed).
- Audit log: `token-create`, `token-revoke` and `token-denied` (a refused scope; at most one line per token and reason every 10 minutes).

## CLI

Server binary:

```bash
kisavm serve                      # default when no subcommand is given
kisavm genkey ./data/api.key      # new vm_… API key, chmod 600, never overwrites
kisavm totp-secret ./data/totp.key  # base32 secret + otpauth:// URL for TOTP_FILE
echo body | kisavm send-mail admin@example.com 'subject'   # test the SMTP_* settings
kisavm version
```

`vm` shell helper (installed system-wide by the NixOS module):

```bash
./bin/vm list
./bin/vm win10 start | ./bin/vm win10 shutdown | ./bin/vm win10 reboot
./bin/vm win10 set cpu 2
./bin/vm win10 set mem 4G
./bin/vm create win10 /var/lib/libvirt/isos/win10.iso 140G 4G 2
./bin/vm delete win10
./bin/vm login <key>                          # for `vm api …`
./bin/vm api GET /vms
./bin/vm api POST /vms/win10/action '{"action":"start"}'
```

In remote mode, use the frontend or `vm api …` (direct virsh only sees the local daemon).
