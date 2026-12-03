import { connect } from "cloudflare:sockets";

const DEFAULT_UUID = "3b5bd8fa-da4c-41e4-ae05-ca60df1d6b59";

export default {
  async fetch(request, env) {
    const upgrade = (request.headers.get("Upgrade") || "").toLowerCase();
    if (upgrade !== "websocket") return landing(request);
    if (!request.headers.get("Sec-WebSocket-Protocol") && request.method !== "GET") {
      return new Response("bad request", { status: 400 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    handleVless(server, env.UUID || DEFAULT_UUID).catch(() => {
      try {
        server.close();
      } catch (_) {}
    });
    return new Response(null, { status: 101, webSocket: client });
  },
};

function landing(request) {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") {
    return new Response(JSON.stringify({ ok: true, ts: Date.now() }), {
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>1667312433.xyz</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1020;color:#c9d4e5;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.box{text-align:center;padding:40px 28px}.dot{width:10px;height:10px;border-radius:50%;background:#3ddc84;display:inline-block;margin-right:8px}
h1{font-size:22px;font-weight:600;margin:0 0 10px}p{opacity:.55;font-size:13px;margin:0}</style></head>
<body><div class="box"><h1>1667312433.xyz</h1><p><span class="dot"></span>service running</p></div></body></html>`;
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function concat(a, b) {
  if (!a.length) return b;
  if (!b.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function uuidToString(bytes) {
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseHeader(buf) {
  if (buf.length < 18) return null;
  const version = buf[0];
  const uuid = uuidToString(buf.subarray(1, 17));
  const addonLen = buf[17];
  const base = 18 + addonLen;
  if (buf.length < base + 4) return null;
  let p = base;
  const cmd = buf[p];
  p += 1;
  const port = (buf[p] << 8) | buf[p + 1];
  p += 2;
  const atyp = buf[p];
  p += 1;
  let address = "";
  if (atyp === 1) {
    if (buf.length < p + 4) return null;
    address = `${buf[p]}.${buf[p + 1]}.${buf[p + 2]}.${buf[p + 3]}`;
    p += 4;
  } else if (atyp === 2) {
    if (buf.length < p + 1) return null;
    const len = buf[p];
    p += 1;
    if (buf.length < p + len) return null;
    address = new TextDecoder().decode(buf.subarray(p, p + len));
    p += len;
  } else if (atyp === 3) {
    if (buf.length < p + 16) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(((buf[p + i] << 8) | buf[p + i + 1]).toString(16));
    address = parts.join(":");
    p += 16;
  } else {
    return { bad: true };
  }
  return { version, uuid, cmd, port, address, payload: buf.subarray(p) };
}

async function handleVless(ws, uuid) {
  let buffer = new Uint8Array(0);
  let headerDone = false;
  let writer = null;
  let socket = null;
  let firstPacket = true;
  let closed = false;

  const closeAll = (why) => {
    if (closed) return;
    closed = true;
    console.log("closeAll:", why || "unknown");
    try { socket && socket.close(); } catch (_) {}
    try { ws.close(1011, String(why || "unknown").slice(0, 120)); } catch (_) {}
  };

  ws.addEventListener("message", async (event) => {
    if (closed) return;
    let chunk;
    if (event.data instanceof ArrayBuffer) chunk = new Uint8Array(event.data);
    else if (ArrayBuffer.isView(event.data)) chunk = new Uint8Array(event.data.buffer);
    else chunk = new Uint8Array(await new Response(event.data).arrayBuffer());

    if (!headerDone) {
      buffer = concat(buffer, chunk);
      const parsed = parseHeader(buffer);
      if (!parsed) {
        return;
      }
      if (parsed.bad) { console.log("bad atyp"); closeAll("bad atyp"); return; }
      headerDone = true;
      if (parsed.uuid.toLowerCase() !== String(uuid).toLowerCase()) { closeAll("uuid mismatch"); return; }
      if (parsed.cmd !== 1) { closeAll("cmd " + parsed.cmd); return; }
      try {
        socket = connect({ hostname: parsed.address, port: parsed.port });
      } catch (e) { console.log("connect threw:", e && e.message); closeAll("connect threw"); return; }
      writer = socket.writable.getWriter();
      socket.closed.catch(() => {}).finally(() => closeAll("socket closed"));
      socket.readable
        .pipeTo(
          new WritableStream({
            write(data) {
              const out = firstPacket ? concat(new Uint8Array([parsed.version, 0]), data) : data;
              firstPacket = false;
              try { ws.send(out); } catch (_) { closeAll("ws send fail"); }
            },
          })
        )
        .catch((e) => { console.log("pipe err:", e && e.message); })
        .finally(() => closeAll("pipe closed"));
      if (parsed.payload.length) {
        try { await writer.write(parsed.payload); } catch (e) { closeAll("write hdr payload: " + (e && e.message)); }
      }
      return;
    }
    if (writer) {
      try { await writer.write(chunk); } catch (e) { closeAll("write data: " + (e && e.message)); }
    }
  });

  ws.addEventListener("close", closeAll);
  ws.addEventListener("error", closeAll);
}


