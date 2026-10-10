const API = "http://127.0.0.1:13509";
const KEY = "vmiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii";
const r = await fetch(API + "/api/vms/testvm/serial-ticket", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + KEY } });
const j: any = await r.json();
const ws = new WebSocket(API.replace(/^http/, "ws") + j.path);
let got = "";
await new Promise<void>((resolve) => {
  const to = setTimeout(() => { console.log("TIMEOUT, received: " + JSON.stringify(got)); resolve(); }, 5000);
  ws.onmessage = (e) => { got += String(e.data); if (got.includes("virsh console:")) { clearTimeout(to); resolve(); } };
  ws.onerror = () => { clearTimeout(to); resolve(); };
});
console.log("client received: " + JSON.stringify(got.slice(0, 160)));
console.log(got.includes("virsh console:") ? "ok  - virsh error relayed to the client" : "FAIL- no error message");
