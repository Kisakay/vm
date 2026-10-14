// respond.ts - HTTP error responses.

export function bad(msg: string, status = 400) {
  return Response.json({ ok: false, error: msg }, { status });
}

// All virsh calls go through the (local or qemu+ssh://…) URI of the current
// (request) or explicit hypervisor. The effective URI adds key + known_hosts,
// otherwise virsh's internal ssh would use neither.