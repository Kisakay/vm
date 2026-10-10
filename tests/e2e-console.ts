// Console E2E: fake VNC server + real token via the API + WS client that replays
// exactly what noVNC sends (handshake on /websockify?token=…).
// Usage: API=... KEY=... bun /tmp/opencode/e2e-console.ts
const API = process.env.API ?? "http://127.0.0.1:13508";
const KEY = process.env.KEY ?? "";
let fails = 0;
const ok = (c: boolean, label: string) => {
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

// 1. minimal fake VNC server (RFB banner + echo)
let srvGot = "";
const vnc = Bun.listen({
  hostname: "127.0.0.1",
  port: 15900,
  socket: {
    open(s) { s.write("RFB 003.008\n"); },
    data(s, buf) { srvGot += Buffer.from(buf).toString(); s.write("SRV-ECHO:" + Buffer.from(buf).toString()); },
  },
});

// 2. token via the real endpoint (Bearer auth)
const r = await fetch(API + "/api/vms/testvm/console", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY },
});
const j: any = await r.json();
ok(j.ok === true && typeof j.url === "string", "POST /console → url (client=" + j.client + ")");
// Replays noVNC identically: path= passed as is in new URL("./"+path, base).
// The token travels IN path (noVNC does not forward the page's query).
const page = new URL(j.url);
const pathParam = page.searchParams.get("path") ?? "";
const wsBase = page.protocol.replace(/^http/, "ws") + "//" + page.host;
const wsUrl = new URL("./" + pathParam, wsBase + "/").href;
const token = new URL(wsUrl).searchParams.get("token") ?? "";
ok(token.length >= 32, "token present in the WS handshake (" + wsUrl.split("?")[0] + ")");

// 3. handshake + bidirectional exchange
await new Promise<void>((resolve) => {
  const ws = new WebSocket(wsUrl, ["binary"]);
  let got = "";
  const done = (label: string, c: boolean) => { ok(c, label); try { ws.close(); } catch {} resolve(); };
  const to = setTimeout(() => done("full exchange < 5s", false), 5000);
  ws.onopen = () => ws.send("RFB 003.008\n");
  ws.onmessage = (e) => {
    got += typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString();
    if (got.includes("RFB 003.008") && got.includes("SRV-ECHO:RFB")) {
      clearTimeout(to);
      done("bidirectional WS↔TCP bridge", srvGot.includes("RFB 003.008"));
    }
  };
  ws.onerror = () => { clearTimeout(to); done("no WS error", false); };
});

vnc.stop();
if (fails) { console.log(fails + " failure(s)"); process.exit(1); }
console.log("e2e console OK");
