// Små lokale websider til parring (kun 127.0.0.1, med engangs-token i adressen).
// Koden vises og indtastes i browseren, så den aldrig passerer Claude.
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { qrSvg, PAIR_TTL_MS } from './pair.js';

const STYLE = `body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;color:#1a1a1a}
h1{font-size:24px}.code{font:600 28px ui-monospace,Menlo,monospace;letter-spacing:2px;margin:12px 0}
.qr{width:260px;height:260px}.muted{color:#666;font-size:14px}.ok{color:#127a2e;font-weight:600}.err{color:#b00020}
input{font:600 22px ui-monospace,Menlo,monospace;letter-spacing:2px;width:100%;padding:10px;box-sizing:border-box;text-transform:uppercase}
button{font-size:16px;padding:10px 18px;margin:12px 8px 0 0;cursor:pointer}video{width:100%;max-width:400px;margin-top:12px;border-radius:8px}`;

const page = (title, body, script = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>${STYLE}</style></head>
<body>${body}<script>${script}</script></body></html>`;

export function openBrowser(url) {
  if (process.env.YROMEM_NO_BROWSER) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  execFile(cmd, args, () => {});
}

/** Starter en lokal server; routes får (req, body) og svarer {status, type, body}. */
function serve(routes, ttl = PAIR_TTL_MS) {
  return new Promise((resolve, reject) => {
    const token = crypto.randomBytes(16).toString('hex');
    const srv = http.createServer((req, res) => {
      const host = req.headers.host ?? '';
      // Mod DNS-rebinding: kun direkte kald til 127.0.0.1 med det rigtige token.
      if (host !== `127.0.0.1:${srv.address().port}` || !req.url.startsWith(`/${token}/`)) { res.writeHead(404).end(); return; }
      const route = routes[`${req.method} ${req.url.slice(token.length + 1)}`];
      if (!route) { res.writeHead(404).end(); return; }
      let data = '';
      req.on('data', (c) => { data += c; if (data.length > 4096) req.destroy(); });
      req.on('end', async () => {
        try {
          const r = await route(data);
          res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'text/html; charset=utf-8', 'cache-control': 'no-store',
            'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
          res.end(r.body);
        } catch (e) { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message })); }
      });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const t = setTimeout(() => srv.close(), ttl + 60e3); t.unref();
      srv.unref();
      resolve({ url: `http://127.0.0.1:${srv.address().port}/${token}/`, close: () => srv.close() });
    });
  });
}

/** Computer 1: viser QR-kode og kode, og meddeler når den anden computer har brugt den. */
export function showPairingPage({ code, expires_at, isPaired }) {
  const body = `<h1>Connect another computer to yromem</h1>
<p>On the other computer, install yromem, choose the <strong>same Sync folder</strong>, and ask your AI (Claude, Codex or Cursor):
<em>"Join my yromem memory"</em>. A page opens there. Scan this QR code with its camera, or type the code.</p>
<div class="qr">${qrSvg(code)}</div>
<div class="code">${code}</div>
<p class="muted" id="state">Valid for <span id="left"></span>. Do not send this code to anyone, and do not paste it into a chat.</p>`;
  const script = `const exp=${expires_at};const s=document.getElementById('state');
function tick(){const ms=exp-Date.now();if(ms<=0){s.innerHTML='<span class="err">Expired. Ask your AI to pair again.</span>';return}
const l=document.getElementById('left');if(l)l.textContent=Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')}
setInterval(tick,1000);tick();
const poll=setInterval(async()=>{try{const r=await (await fetch('status')).json();if(r.paired){clearInterval(poll);
document.querySelector('.qr').remove();document.querySelector('.code').remove();
s.innerHTML='<span class="ok">The other computer is connected. You can close this page.</span>'}}catch{}},2000);`;
  return serve({
    'GET /': () => ({ body: page('yromem – pair', body, script) }),
    'GET /status': () => ({ type: 'application/json', body: JSON.stringify({ paired: isPaired() }) }),
  });
}

/** Computer 2: tager imod koden (kamera eller tastatur) og kalder onCode. */
export function joinPage({ onCode }) {
  let attempts = 0;
  const body = `<h1>Join your yromem memory</h1>
<p>On your first computer, ask your AI (Claude, Codex or Cursor) to <em>"pair a new computer"</em> with yromem. Then scan its QR code or type the code here.</p>
<form id="f"><input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX-XXXX" autofocus>
<button type="submit">Connect</button><button type="button" id="scan" hidden>Scan with camera</button></form>
<video id="v" hidden playsinline></video>
<p id="msg" class="muted">Tip: if this browser has no camera scanning, scan the QR code with your phone and type the code.</p>`;
  const script = `const f=document.getElementById('f'),i=document.getElementById('code'),m=document.getElementById('msg'),b=document.getElementById('scan'),v=document.getElementById('v');
async function send(code){m.className='muted';m.textContent='Connecting…';
const r=await (await fetch('join',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code})})).json();
if(r.ok){f.remove();v.remove();m.className='ok';m.textContent=r.message}else{m.className='err';m.textContent=r.error.charAt(0).toUpperCase()+r.error.slice(1)}}
f.onsubmit=(e)=>{e.preventDefault();send(i.value)};
if('BarcodeDetector' in window){b.hidden=false;b.onclick=async()=>{const d=new BarcodeDetector({formats:['qr_code']});
const st=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});v.srcObject=st;v.hidden=false;await v.play();
const loop=async()=>{const c=await d.detect(v).catch(()=>[]);if(c[0]){st.getTracks().forEach(t=>t.stop());v.hidden=true;i.value=c[0].rawValue;send(c[0].rawValue)}else requestAnimationFrame(loop)};loop()}}`;
  return serve({
    'GET /': () => ({ body: page('yromem – join', body, script) }),
    'POST /join': async (data) => {
      if (++attempts > 20) return { type: 'application/json', body: JSON.stringify({ ok: false, error: 'Too many attempts. Ask your AI to join again.' }) };
      let code = '';
      try { code = JSON.parse(data).code; } catch { /* empty */ }
      try { return { type: 'application/json', body: JSON.stringify({ ok: true, message: await onCode(code) }) }; }
      catch (e) { return { type: 'application/json', body: JSON.stringify({ ok: false, error: e.message }) }; }
    },
  });
}
