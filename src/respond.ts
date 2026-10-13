// respond.ts: HTTP error responses.

export function bad(msg: string, status = 400) {
  return Response.json({ ok: false, error: msg }, { status });
}

// All virsh calls go through the URI (local or qemu+ssh://...) of the current
// hypervisor (request) or an explicit one. The effective URI adds key + known_hosts,
// otherwise virsh's internal ssh would use neither.