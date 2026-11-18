# API & CLI

> Interactive reference: open **`/docs`** in the panel (try-it-out console included),
> raw schema at **`GET /api/openapi.json`** (OpenAPI 3.1).

`Authorization: Bearer <key>` header required (`X-TOTP` when TOTP is active). `?hv=<name>` on bound routes (400 if unknown). Except: `/api/auth/*`, `/api/hypervisors`, `/api/audit`, `/api/jobs/*`, `/api/users*`, `/api/edges*`, `/api/public-ips*` (global).

<details>
<summary>Route reference</summary>

| Method | Route | Usage |
|---|---|---|
| GET | `/api/hypervisors` | `[{name, host, remote, pool}]` |
| GET | `/api/vms` | list + state, CPU, RAM, OS, graphics (+ `owner`/`quota` as admin) |
| GET | `/api/isos` | ISOs `{path, size}` on the hypervisor |
| POST | `/api/isos/upload` | octet-stream + `X-Filename` (streamed, 409 if exists) |
| POST | `/api/isos/fetch` | `{url, filename?}` (allowlist) |
| GET | `/api/isos/downloads` | in-progress downloads |
| GET | `/api/auth/verify` | test your key → `{role}` |
| POST | `/api/auth/login` | `{totp?}` → 12 h session |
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
| PUT | `/api/vms/:name/owner` | reassign owner, null = unassign (admin) |
| GET | `/api/vms/:name/disks` | file disks + sizes (admin) |
| POST | `/api/vms/:name/disks/resize` | grow disk, shutoff VM only (admin) |
| POST | `/api/vms/:name/reinstall` | destroy + reserve identical setup for owner (admin/user-owner) |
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

Serial console over SSH (when `SERIAL_SSH_PORT` is set): `ssh -p 2222 <vm-uuid>@panel-host`, authenticated by a public key registered on an account that owns the VM.

## CLI

Server binary:

```bash
kisavm serve                      # default when no subcommand is given
kisavm genkey ./data/api.key      # new vm_… API key, chmod 600, never overwrites
kisavm totp-secret ./data/totp.key  # base32 secret + otpauth:// URL for TOTP_FILE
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
