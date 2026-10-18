# API & CLI

> Interactive reference: open **`/docs`** in the panel (try-it-out console included),
> raw schema at **`GET /api/openapi.json`** (OpenAPI 3.1).

`Authorization: Bearer <key>` header required (`X-TOTP` when TOTP is active). `?hv=<name>` on bound routes (400 if unknown). Except: `/api/auth/*`, `/api/hypervisors`, `/api/audit`, `/api/jobs/*`, `/api/users*` (global).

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
| POST | `/api/vms` | `{name, iso, diskSize:"40G", memory:"4G", cpu:2, owner?, backupQuota?}` |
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
| DELETE | `/api/vms/:name?deleteStorage=true` | destroy + undefine + disk |

Accounts (admin): `PUT /api/users/:id/vms {vms:[{vm, quota?}]}` (desired state), `POST /api/users/:id/enable`, `DELETE` = disable + revoke sessions.

</details>

## CLI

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
