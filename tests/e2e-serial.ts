// Serial console E2E: fake `virsh console` (= cat) + real ticket + WS client.
// Usage: API=... KEY=... PATH=/tmp/opencode/fakebin-serial:$PATH bun /tmp/opencode/e2e-serial.ts
// (the Bun server must run with the fake virsh at the head of PATH)
const API = process.env.API ?? "http://127.0.0.1:13508";
const KEY = process.env.KEY ?? "";
let fails = 0;
const ok = (c: boolean, label: string) => {
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

const r = await fetch(API + "/api/vms/testvm/serial-ticket", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY },
});
const j: any = await r.json();
ok(j.ok === true && typeof j.path === "string" && j.path.startsWith("/ws/serial"), "POST /serial-ticket → path");
const wsUrl = API.replace(/^http/, "ws") + j.path;

await new Promise<void>((resolve) => {
  const ws = new WebSocket(wsUrl);
  let got = "";
  const done = (label: string, c: boolean) => { ok(c, label); try { ws.close(); } catch {} resolve(); };
  const to = setTimeout(() => done("serial exchange < 5s", false), 5000);
  ws.onopen = () => ws.send("hello-serial\n");
  ws.onmessage = (e) => {
    got += typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString();
    if (got.includes("hello-serial")) {
      clearTimeout(to);
      done("bidirectional WS↔virsh console bridge", true);
    }
  };
  ws.onerror = () => { clearTimeout(to); done("no WS error", false); };
});

if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e serial OK");
