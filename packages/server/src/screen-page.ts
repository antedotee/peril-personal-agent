/**
 * The page Kartik opens from the handover link: Peril's live browser, sized for his phone.
 * A tap is a click, a drag scrolls, and the box at the bottom types into whatever field he
 * tapped. The page loads nothing from outside and talks only to its own WebSocket.
 */
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function endedPage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Peril</title></head>
<body style="font:17px -apple-system,system-ui,sans-serif;background:#111;color:#eee;padding:24px">This link has ended. Text Peril if you still need the screen.</body></html>`;
}

export function screenPage(opts: { nonce: string; reason: string; minutesLeft: number }): string {
  const { nonce } = opts;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Peril's screen</title>
<style nonce="${nonce}">
html,body{margin:0;height:100%;background:#000;color:#eee;font:15px -apple-system,system-ui,sans-serif;overscroll-behavior:none}
body{display:flex;flex-direction:column}
header{display:flex;gap:8px;align-items:center;padding:8px 10px;padding-top:max(8px,env(safe-area-inset-top));background:#1c1c1e}
#info{flex:1;min-width:0}
#reason{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#where{font:12px ui-monospace,Menlo,monospace;color:#8f8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#where.warn{color:#fc6}
#state{font-size:12px;color:#999}
main{flex:1;min-height:0;overflow:hidden;display:flex;justify-content:center;align-items:flex-start}
canvas{width:100%;height:auto;touch-action:none;background:#fff}
footer{display:flex;gap:6px;padding:8px;padding-bottom:max(8px,env(safe-area-inset-bottom));background:#1c1c1e}
input{flex:1;min-width:0;font-size:16px;padding:8px 10px;border-radius:8px;border:0;background:#2c2c2e;color:#fff}
button{font-size:15px;padding:8px 11px;border-radius:8px;border:0;background:#3a3a3c;color:#fff}
#done{background:#30d158;color:#000;font-weight:600}
#ended{display:none;position:fixed;inset:0;background:#111;padding:32px 24px;font-size:17px;line-height:1.4}
</style>
</head>
<body>
<header>
  <div id="info">
    <div id="reason">${escapeHtml(opts.reason)}</div>
    <div id="where">connecting…</div>
    <div id="state">link works for ${opts.minutesLeft} more min</div>
  </div>
  <button id="fail" type="button">Can't</button>
  <button id="done" type="button">Done</button>
</header>
<main id="m"><canvas id="c" width="1" height="1"></canvas></main>
<footer>
  <input id="k" type="password" placeholder="Tap a field above, then type here" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go">
  <button id="eye" type="button" aria-label="Show what I type">abc</button>
  <button id="bs" type="button" aria-label="Backspace">⌫</button>
  <button id="ent" type="button" aria-label="Enter">↵</button>
</footer>
<div id="ended"></div>
<script nonce="${nonce}">
(() => {
  const $ = (id) => document.getElementById(id);
  const canvas = $("c"), g = canvas.getContext("2d"), k = $("k"), where = $("where"), state = $("state");
  const base = location.pathname.replace(/\\/$/, "");
  let ws, meta, ended = false, failures = 0;
  const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  function end(text) {
    ended = true;
    if (ws) ws.close();
    $("ended").textContent = text;
    $("ended").style.display = "block";
  }

  function connect() {
    ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + base + "/ws");
    ws.onopen = () => {
      failures = 0;
      state.textContent = "live";
      send({ type: "viewport", width: $("m").clientWidth, height: $("m").clientHeight });
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === "frame") {
        meta = m.metadata;
        canvas.dataset.page = meta.deviceWidth + "x" + meta.deviceHeight;
        const img = new Image();
        const ack = () => send({ type: "ack", seq: m.seq });
        img.onload = () => {
          if (canvas.width !== img.width || canvas.height !== img.height) { canvas.width = img.width; canvas.height = img.height; }
          g.drawImage(img, 0, 0);
          ack();
        };
        img.onerror = ack;
        img.src = "data:image/jpeg;base64," + m.data;
      } else if (m.type === "url") {
        try {
          const u = new URL(m.url);
          const secure = u.protocol === "https:";
          where.textContent = (secure ? "" : "not secure: ") + u.host + u.pathname;
          where.className = secure ? "" : "warn";
        } catch { where.textContent = m.url; }
      } else if (m.type === "ended") {
        end(m.text);
      }
    };
    ws.onclose = () => {
      if (ended) return;
      failures += 1;
      if (failures > 4) return end("Lost the connection to Peril. Text Peril if you still need the screen.");
      state.textContent = "reconnecting…";
      setTimeout(connect, 1500);
    };
  }

  function point(e) {
    const r = canvas.getBoundingClientRect();
    const w = meta ? meta.deviceWidth : canvas.width, h = meta ? meta.deviceHeight : canvas.height;
    return { x: Math.round(((e.clientX - r.left) / r.width) * w), y: Math.round(((e.clientY - r.top) / r.height) * h) };
  }
  const pageScale = () => (meta ? meta.deviceHeight : canvas.height) / canvas.getBoundingClientRect().height;
  let down = null;
  canvas.addEventListener("pointerdown", (e) => {
    down = { x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!down) return;
    if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 10) down.moved = true;
    if (!down.moved) return;
    const p = point(e), s = pageScale();
    send({ type: "input_mouse", eventType: "mouseWheel", x: p.x, y: p.y, deltaX: (down.lx - e.clientX) * s, deltaY: (down.ly - e.clientY) * s });
    down.lx = e.clientX;
    down.ly = e.clientY;
  });
  canvas.addEventListener("pointerup", (e) => {
    if (down && !down.moved) {
      const p = point(e);
      send({ type: "input_mouse", eventType: "mousePressed", x: p.x, y: p.y, button: "left", clickCount: 1 });
      send({ type: "input_mouse", eventType: "mouseReleased", x: p.x, y: p.y, button: "left", clickCount: 1 });
    }
    down = null;
  });
  canvas.addEventListener("pointercancel", () => { down = null; });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const p = point(e);
    send({ type: "input_mouse", eventType: "mouseWheel", x: p.x, y: p.y, deltaX: e.deltaX, deltaY: e.deltaY });
  }, { passive: false });

  const key = (name, text) => {
    send({ type: "input_keyboard", eventType: "keyDown", key: name, code: name, ...(text ? { text } : {}) });
    send({ type: "input_keyboard", eventType: "keyUp", key: name, code: name });
  };
  k.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter") { e.preventDefault(); key("Enter", "\\r"); }
    else if (e.key === "Backspace" && !k.value) { e.preventDefault(); key("Backspace"); }
    else if (e.key === "Tab") { e.preventDefault(); key("Tab"); }
  });
  k.addEventListener("input", (e) => {
    if (e.isComposing) return;
    const typed = k.value;
    k.value = "";
    for (const ch of typed) send({ type: "input_keyboard", eventType: "char", text: ch });
  });
  k.addEventListener("compositionend", () => {
    const typed = k.value;
    k.value = "";
    for (const ch of typed) send({ type: "input_keyboard", eventType: "char", text: ch });
  });
  // Keep the phone keyboard up when a key button is tapped.
  for (const id of ["eye", "bs", "ent"]) $(id).addEventListener("pointerdown", (e) => e.preventDefault());
  $("bs").addEventListener("click", () => key("Backspace"));
  $("ent").addEventListener("click", () => key("Enter", "\\r"));
  $("eye").addEventListener("click", () => {
    k.type = k.type === "password" ? "text" : "password";
    $("eye").textContent = k.type === "password" ? "abc" : "•••";
  });

  async function finish(outcome) {
    state.textContent = "handing back…";
    try {
      const res = await fetch(base + "/done", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ outcome }) });
      if (!res.ok && res.status !== 410) throw new Error(String(res.status));
      end(outcome === "done" ? "Back with Peril. You can close this tab." : "Told Peril you couldn't finish. You can close this tab.");
    } catch {
      state.textContent = "couldn't reach Peril, try again";
    }
  }
  $("done").addEventListener("click", () => finish("done"));
  $("fail").addEventListener("click", () => finish("failed"));
  connect();
})();
</script>
</body>
</html>`;
}
