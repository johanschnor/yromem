// Oversigtssiden: en lokal webside, hvor brugeren selv kan se, søge i og rette sin hukommelse.
// Kun 127.0.0.1 med et hemmeligt token i adressen; intet hentes udefra (ingen CDN, skrifttyper eller billeder).
import http from 'node:http';
import crypto from 'node:crypto';
import { KINDS, weekRange } from './store.js';
import { parseList, importInto } from './importer.js';
import os from 'node:os';

const PAGE_ORIGIN = { app: 'the overview page', device: os.hostname().replace(/\.(local|lan|home)$/i, '') };

const IDLE_MS = 2 * 3600e3;
const MAX_BODY = 64 * 1024;

/**
 * stores(): [{ scope: 'personal'|'team', store }] (kaldes ved hver forespørgsel, fordi butikken kan skifte efter parring).
 * embed(query): vektor til betydningssøgning eller null. onWrite(scope): synkroniser m.m. efter en ændring.
 */
export function startViewer({ stores, embed = async () => null, onWrite = () => {}, member = null, idleMs = IDLE_MS, keepAlive = false }) {
  const token = crypto.randomBytes(16).toString('hex');
  const pick = (scope) => {
    const s = stores().find((x) => x.scope === scope);
    if (!s) throw httpError(400, scope === 'team' ? 'Team memory is not on' : 'Unknown scope');
    return s.store;
  };
  const scopeOf = (id) => (String(id).startsWith('t_') ? 'team' : 'personal');
  const tag = (scope, m) => ({ ...m, scope });

  const api = {
    'GET /api/info': () => {
      const all = stores();
      return {
        member, scopes: all.map((x) => x.scope),
        counts: Object.fromEntries(all.map((x) => { const st = x.store.stats(); return [x.scope, { total: st.n, active: st.active ?? 0 }]; })),
      };
    },
    'GET /api/list': async (q) => {
      const scopes = q.scope && q.scope !== 'both' ? [q.scope] : stores().map((x) => x.scope);
      const kinds = q.kind && KINDS.includes(q.kind) ? [q.kind] : undefined;
      const limit = Math.min(200, +q.limit || 50);
      if (q.q?.trim()) {
        const qv = await embed(q.q);
        const hits = scopes.flatMap((sc) => pick(sc).recall({
          query: q.q, include_history: q.history === '1', kinds, limit, count_hits: false,
          ...(qv ? { qvec: qv.vec, model: qv.model } : {}),
        }).hits.map((m) => tag(sc, m)));
        hits.sort((a, b) => b.score - a.score);
        return { items: hits.slice(0, limit), total: hits.length, search: true, meaning: !!qv };
      }
      const offset = +q.offset || 0;
      // Fletter de to hukommelser efter dato: hent offset+limit fra hver og skær til.
      const parts = scopes.map((sc) => { const r = pick(sc).list({ history: q.history === '1', kinds, limit: offset + limit }); return { sc, ...r }; });
      const items = parts.flatMap((p) => p.items.map((m) => tag(p.sc, m)))
        .sort((a, b) => b.valid_from - a.valid_from || b.recorded_at - a.recorded_at).slice(offset, offset + limit);
      return { items, total: parts.reduce((n, p) => n + p.total, 0) };
    },
    'GET /api/timeline': (q) => {
      const scopes = q.scope && q.scope !== 'both' ? [q.scope] : stores().map((x) => x.scope);
      const entries = scopes.flatMap((sc) => pick(sc).timeline({ from: q.from || '-3m', to: q.to || undefined, limit: 400 })
        .entries.map((e) => ({ at: e.at, type: e.type, m: tag(sc, e.m) })));
      entries.sort((a, b) => b.at - a.at);
      return { entries: entries.slice(0, 400) };
    },
    'GET /api/origin': (q) => {
      const sc = scopeOf(q.id);
      const o = pick(sc).origin(String(q.id));
      const t = (m) => tag(sc, m);
      return { ...o, m: t(o.m), older: o.older.map(t),
        conversation: o.conversation && { episode: o.conversation.episode && t(o.conversation.episode), others: o.conversation.others.map(t) } };
    },
    'GET /api/recap': (q) => {
      const off = Math.max(-52, Math.min(0, Math.round(+q.offset || 0)));
      const w = weekRange(Date.now(), off);
      const scopes = q.scope && q.scope !== 'both' ? [q.scope] : stores().map((x) => x.scope);
      const parts = scopes.map((sc) => ({ sc, r: pick(sc).recap({ from: w.from, to: w.to }) }));
      const out = { week: w.week, year: w.year, from: w.from, to: w.to };
      for (const k of ['new', 'tasks', 'done', 'ended', 'happened', 'conversations']) out[k] = parts.flatMap(({ sc, r }) => r[k].map((m) => tag(sc, m)));
      out.changed = parts.flatMap(({ sc, r }) => r.changed.map(({ m, was }) => ({ m: tag(sc, m), was: tag(sc, was) })));
      out.coming = parts.flatMap(({ sc, r }) => r.coming.map(({ m, at }) => ({ m: tag(sc, m), at }))).sort((a, b) => a.at - b.at);
      return out;
    },
    'GET /api/versions': (q) => ({ items: pick(scopeOf(q.id)).versions(q.id).map((m) => tag(scopeOf(q.id), m)) }),
    'POST /api/edit': (b) => {
      const sc = scopeOf(b.id);
      const content = typeof b.content === 'string' ? b.content.trim() : undefined;
      if (content === '') throw httpError(400, 'The text cannot be empty');
      const importance = b.importance === undefined ? undefined : Math.min(5, Math.max(1, Math.round(+b.importance)));
      let due;
      if (b.due !== undefined) {
        if (b.due === '' || b.due === null) due = '';
        else if (/^\d{4}-\d{2}-\d{2}$/.test(b.due)) due = b.due;
        else throw httpError(400, 'The date must look like 2026-12-14');
      }
      const recurs = b.recurs === undefined ? undefined : b.recurs === 'yearly' ? 'yearly' : '';
      const r = pick(sc).edit({ id: b.id, content, importance, due, recurs, origin: PAGE_ORIGIN });
      onWrite(sc);
      return { id: r.id };
    },
    'POST /api/end': (b) => {
      const sc = scopeOf(b.id);
      pick(sc).invalidate({ id: b.id, mode: b.mode === 'retracted' ? 'retracted' : 'ended', reason: 'by the user on the overview page' });
      onWrite(sc);
      return { ok: true };
    },
    'GET /api/tidy': async () => {
      const qv = await embed('memory'); // giver modellen (og opdaterer vektorer), så næsten-dubletter også findes
      const parts = stores().map((x) => ({ sc: x.scope, p: x.store.tidyPlan({ model: qv?.model ?? null, limit: 200 }) }));
      return {
        items: parts.flatMap(({ sc, p }) => p.items.map((c) => ({ m: tag(sc, c.m), reason: c.reason, why: c.why, into: c.into ?? null }))),
        total: parts.reduce((n, x) => n + x.p.total, 0),
      };
    },
    'POST /api/tidy': (b) => {
      const ds = (Array.isArray(b.decisions) ? b.decisions : []).slice(0, 200).map((d) => ({
        id: String(d?.id ?? ''), action: ['end', 'merge', 'keep'].includes(d?.action) ? d.action : 'none',
        ...(d?.into ? { into: String(d.into) } : {}), reason: 'tidied by the user on the overview page',
      }));
      if (!ds.length) throw httpError(400, 'Nothing chosen');
      const r = { ended: 0, merged: 0, kept: 0, errors: [] };
      for (const sc of ['personal', 'team']) {
        const mine = ds.filter((d) => scopeOf(d.id) === sc && (sc !== 'team' || !d.into || scopeOf(d.into) === 'team'));
        if (!mine.length) continue;
        const x = pick(sc).tidyApply(mine);
        r.ended += x.ended; r.merged += x.merged; r.kept += x.kept; r.errors.push(...x.errors);
        onWrite(sc);
      }
      return r;
    },
    'POST /api/import/preview': (b) => ({ items: parseList(String(b.text ?? '')).slice(0, 500) }),
    'POST /api/import': (b) => {
      const sc = b.scope === 'team' ? 'team' : 'personal';
      const items = (Array.isArray(b.items) ? b.items : []).map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 500)
        .map((content) => ({ content, kind: 'fact' }));
      if (!items.length) throw httpError(400, 'Nothing selected to import');
      const source = ['ChatGPT memory', 'Claude memory', 'Gemini memory', 'list'].includes(b.source) ? b.source : 'list';
      const r = importInto(pick(sc), items, { source, origin: PAGE_ORIGIN });
      onWrite(sc);
      return r;
    },
    'POST /api/import/undo': (b) => {
      const sc = b.scope === 'team' ? 'team' : 'personal';
      if (!/^imp_[a-z0-9]+$/.test(String(b.batch))) throw httpError(400, 'Unknown import');
      const r = pick(sc).undoImport(b.batch);
      onWrite(sc);
      return r;
    },
    'POST /api/purge': (b) => {
      if (b.confirm !== true) throw httpError(400, 'confirm is required');
      const sc = scopeOf(b.id);
      pick(sc).purge({ id: b.id });
      onWrite(sc);
      return { ok: true };
    },
  };

  let timer = null;
  const srv = http.createServer(async (req, res) => {
    const port = srv.address().port;
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, {
        'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff', ...extra,
      });
      res.end(body);
    };
    // Mod DNS-rebinding og andre sider: kun 127.0.0.1 med det rigtige token.
    if (req.headers.host !== `127.0.0.1:${port}` || !req.url.startsWith(`/${token}/`)) return send(404, 'text/plain', 'Not found');
    const url = new URL(req.url.slice(token.length + 1), `http://127.0.0.1:${port}`);
    touch();
    if (req.method === 'GET' && url.pathname === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      return send(200, 'text/html; charset=utf-8', PAGE.replace('__NONCE__', nonce), {
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
    }
    const route = api[`${req.method} ${url.pathname}`];
    if (!route) return send(404, 'application/json', JSON.stringify({ error: 'Not found' }));
    if (req.method === 'POST') {
      // Kun fra selve siden: JSON og samme oprindelse.
      if (!/^application\/json/.test(req.headers['content-type'] ?? '') || (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}`)
        || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        return send(403, 'application/json', JSON.stringify({ error: 'Forbidden' }));
      }
    }
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { data += c; if (data.length > MAX_BODY) req.destroy(); });
    req.on('end', async () => {
      try {
        const arg = req.method === 'POST' ? JSON.parse(data || '{}') : Object.fromEntries(url.searchParams);
        send(200, 'application/json', JSON.stringify(await route(arg)));
      } catch (e) {
        send(e.status ?? 400, 'application/json', JSON.stringify({ error: e.message }));
      }
    });
  });
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(() => srv.close(), idleMs);
    if (!keepAlive) timer.unref();
  }
  return new Promise((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      if (!keepAlive) srv.unref();
      touch();
      resolve({ url: `http://127.0.0.1:${srv.address().port}/${token}/`, close: () => { clearTimeout(timer); srv.close(); }, server: srv });
    });
  });
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>yromem · your memory</title>
<style>
:root{--bg:#fff;--fg:#1b1b1f;--mut:#6b6b76;--line:#e6e6ea;--card:#fafafb;--acc:#3b5bdb;--warn:#b42318;--chip:#eef0f6;--ok:#127a2e}
@media (prefers-color-scheme:dark){:root{--bg:#141417;--fg:#ececf1;--mut:#9a9aa6;--line:#2a2a31;--card:#1b1b20;--acc:#8ea4ff;--warn:#ff8a80;--chip:#262631;--ok:#6fd08c}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,system-ui,"Segoe UI",sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);z-index:2}
.wrap{max-width:860px;margin:0 auto;padding:0 20px}
.top{display:flex;align-items:baseline;gap:12px;padding:16px 0 8px}.top h1{font-size:20px;margin:0}.top .count{color:var(--mut);font-size:13px}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:0 0 12px}
input[type=search]{flex:1 1 260px;font:inherit;padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg)}
select,button{font:inherit;font-size:14px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);cursor:pointer}
button:hover{border-color:var(--mut)}button.primary{background:var(--acc);border-color:var(--acc);color:#fff}button.danger{color:var(--warn)}
button:disabled{opacity:.5;cursor:default}label.chk{font-size:14px;color:var(--mut);display:flex;gap:6px;align-items:center}
.tabs{display:flex;gap:4px}.tabs button{border:none;background:none;color:var(--mut);border-bottom:2px solid transparent;border-radius:0;padding:6px 10px}
.tabs button.on{color:var(--fg);border-bottom-color:var(--acc)}
main{padding:16px 0 80px}.note{color:var(--mut);font-size:13px;margin:0 0 12px}
.card{border:1px solid var(--line);background:var(--card);border-radius:10px;padding:12px 14px;margin:0 0 10px}
.card.closed{opacity:.72}.card .txt{white-space:pre-wrap;word-wrap:break-word;margin:6px 0}
.meta{font-size:12.5px;color:var(--mut);display:flex;flex-wrap:wrap;gap:4px 12px}
.chip{display:inline-block;font-size:12px;padding:1px 8px;border-radius:99px;background:var(--chip);color:var(--fg)}
.chip.team{background:var(--acc);color:#fff}.chip.late{background:var(--warn);color:#fff}.chip.soon{background:#c9a227;color:#1b1b1f}
input[type=date]{font:inherit;font-size:14px;padding:4px 8px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg)}.chip.st{background:none;border:1px solid var(--line);color:var(--mut)}
.head{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.stars{color:#c9a227;font-size:12px;letter-spacing:1px}
.acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}.acts button{font-size:13px;padding:3px 9px}
textarea{width:100%;min-height:80px;font:inherit;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
.versions{border-left:2px solid var(--line);margin:8px 0 0 4px;padding-left:12px}
.tl-month{font-weight:600;margin:18px 0 8px}.tl{display:flex;gap:10px;padding:6px 0;border-bottom:1px solid var(--line)}
.tl .d{flex:0 0 92px;color:var(--mut);font-size:13px}.tl .sym{flex:0 0 16px;text-align:center}
.empty{color:var(--mut);text-align:center;padding:40px 0}.err{color:var(--warn)}.ok{color:var(--ok);font-weight:600}.quote{margin:6px 0;padding:6px 10px;border-left:3px solid var(--acc);font-style:italic}
#toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:8px 14px;border-radius:8px;font-size:14px;display:none}
</style></head><body>
<header><div class="wrap">
<div class="top"><h1>Your yromem memory</h1><span class="count" id="count"></span></div>
<div class="bar">
<input type="search" id="q" placeholder="Search by meaning or words, e.g. &quot;which pets do I have&quot;" autocomplete="off">
<select id="scope" hidden><option value="both">Personal + team</option><option value="personal">Personal</option><option value="team">Team</option></select>
<select id="kind"><option value="">All kinds</option><option value="fact">Facts</option><option value="preference">Preferences</option><option value="task">Tasks</option><option value="event">Events</option><option value="episode">Conversations</option><option value="digest">Summaries</option></select>
<label class="chk"><input type="checkbox" id="hist"> Show old versions</label>
</div>
<div class="tabs"><button id="t-list" class="on">Memories</button><button id="t-tl">Timeline</button><button id="t-tidy">Tidy up</button><button id="t-imp">Import</button></div>
</div></header>
<main><div class="wrap" id="out"></div></main><div id="toast"></div>
<script nonce="__NONCE__">
const $=(s)=>document.querySelector(s);
const KIND={fact:'fact',preference:'preference',task:'task',event:'event',episode:'conversation',digest:'summary'};
const STATUS={superseded:'replaced',ended:'no longer true',retracted:'was wrong',archived:'in a summary'};
let tab='list',info=null,offset=0,seq=0;
function el(tag,attrs={},...kids){const e=document.createElement(tag);for(const[k,v]of Object.entries(attrs)){if(k==='class')e.className=v;else if(k.startsWith('on'))e.addEventListener(k.slice(2),v);else if(v!==undefined&&v!==null&&v!==false)e.setAttribute(k,v===true?'':v)}
for(const c of kids.flat()){if(c===null||c===undefined||c===false)continue;e.append(c instanceof Node?c:document.createTextNode(String(c)))}return e}
const pad=(n)=>String(n).padStart(2,'0');
function day(ms){if(ms===null||ms===undefined)return'now';const d=new Date(ms);return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())}
function when(ms){const d=new Date(ms);return day(ms)+(d.getHours()||d.getMinutes()?' '+pad(d.getHours())+':'+pad(d.getMinutes()):'')}
function toast(t){const e=$('#toast');e.textContent=t;e.style.display='block';clearTimeout(toast.t);toast.t=setTimeout(()=>e.style.display='none',2600)}
async function api(path,body){const r=await fetch(path,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
const j=await r.json().catch(()=>({error:'The page lost contact with yromem. Ask your AI to open the overview again.'}));if(!r.ok||j.error)throw new Error(j.error||r.statusText);return j}
function params(extra={}){const p=new URLSearchParams({scope:$('#scope').value,kind:$('#kind').value,history:$('#hist').checked?'1':'0',...extra});return p.toString()}
async function loadInfo(){info=await api('api/info');const c=info.counts;$('#scope').hidden=!info.scopes.includes('team');
$('#count').textContent=(c.personal?c.personal.active+' current memories':'')+(c.team?' · team '+c.team.active:'')}
function card(m){
const closed=m.status!=='active';
const box=el('div',{class:'card'+(closed?' closed':'')});
const range=['fact','preference','task'].includes(m.kind)?'true '+day(m.valid_from)+' → '+(m.valid_to===null?'now':day(m.valid_to)):when(m.valid_from);
box.append(el('div',{class:'head'},el('span',{class:'chip'},KIND[m.kind]||m.kind),m.scope==='team'?el('span',{class:'chip team'},'team'):null,
closed?el('span',{class:'chip st'},STATUS[m.status]||m.status):null,el('span',{class:'stars',title:'importance '+m.importance+' of 5'},'★'.repeat(m.importance)),
m.via==='meaning'?el('span',{class:'chip st',title:'Found by meaning, without the same words'},'by meaning'):null,dueChip(m)));
const txt=el('div',{class:'txt'},m.content);box.append(txt);
box.append(el('div',{class:'meta'},el('span',{},range),m.author?el('span',{},'by '+m.author):null,m.project_name?el('span',{},'project '+m.project_name):null,
m.subject?el('span',{},'about '+m.subject):null,m.tags&&m.tags.length?el('span',{},'#'+m.tags.join(' #')):null,m.entities&&m.entities.length?el('span',{},m.entities.join(', ')):null,
m.source?el('span',{},'source: '+m.source):null,m.app||m.device?el('span',{},'via '+(m.app||'an app')+(m.device?' on '+m.device:'')):null,el('span',{title:'recorded '+when(m.recorded_at)},m.id)));
const acts=el('div',{class:'acts'});
if(m.status==='active'&&m.kind!=='digest'){
acts.append(el('button',{onclick:()=>editMode(box,m)},'Edit'),
el('button',{title:'It was true, but is not any more. Stays in the timeline.',onclick:()=>act('end',{id:m.id,mode:'ended'},'Marked as no longer true')},'No longer true'),
el('button',{title:'It was never true. Hidden from the AI; kept in the history.',onclick:()=>act('end',{id:m.id,mode:'retracted'},'Marked as wrong')},'Was wrong'));}
if(m.status==='superseded'||m.superseded_by||m.status==='active')acts.append(el('button',{onclick:(e)=>versions(box,m,e.target)},'Versions'));
if(m.content!=='[purged]')acts.append(el('button',{title:'Which app and conversation it came from, and your own words',onclick:(e)=>whereFrom(box,m,e.target)},'Where from?'));
if(m.content!=='[purged]')acts.append(el('button',{class:'danger',onclick:()=>erase(m)},'Erase'));
box.append(acts);return box}
function nextYearly(due){const o=new Date(due),t=new Date();t.setHours(0,0,0,0);const on=(y)=>new Date(y,o.getMonth(),Math.min(o.getDate(),new Date(y,o.getMonth()+1,0).getDate()));let y=t.getFullYear();if(on(y)<t)y++;return on(y)}
function dueChip(m){if(m.due===undefined||m.due===null)return null;
const at=m.recurs==='yearly'?nextYearly(m.due):new Date(m.due);const t=new Date();t.setHours(0,0,0,0);const a=new Date(at);a.setHours(0,0,0,0);
const d=Math.round((a-t)/86400000);const rel=d<0?'overdue by '+(-d)+' day'+(d===-1?'':'s'):d===0?'today':d===1?'tomorrow':'in '+d+' days';
const label=(m.recurs==='yearly'?'every year · next ':'due ')+day(at.getTime?at.getTime():at)+' · '+rel;
return el('span',{class:'chip'+(m.status==='active'&&d<0&&m.kind==='task'?' late':m.status==='active'&&d<=3&&d>=0?' soon':''),title:m.recurs==='yearly'?'Repeats every year':'Due date'},label)}
function editMode(box,m){
const ta=el('textarea',{},m.content);
const due=el('input',{type:'date',value:m.due!==undefined&&m.due!==null?day(m.due):''});
const yearly=el('input',{type:'checkbox',checked:m.recurs==='yearly'});const imp=el('select',{},...[1,2,3,4,5].map((i)=>el('option',{value:i,selected:i===m.importance},'importance '+i)));
const msg=el('span',{class:'note'},'Saving keeps the old text in the history.');
const save=el('button',{class:'primary',onclick:async()=>{save.disabled=true;try{await api('api/edit',{id:m.id,content:ta.value,importance:+imp.value,due:due.value,recurs:yearly.checked&&due.value?'yearly':''});toast('Saved as a new version');refresh()}catch(e){msg.className='err';msg.textContent=e.message;save.disabled=false}}},'Save');
const ed=el('div',{},ta,el('div',{class:'acts'},el('label',{class:'chk'},'Date ',due),el('label',{class:'chk'},yearly,' every year')),el('div',{class:'acts'},save,imp,el('button',{onclick:()=>box.replaceWith(card(m))},'Cancel'),msg));
box.replaceChildren(ed);ta.focus()}
async function versions(box,m,btn){
const open=box.querySelector('.versions');if(open){open.remove();return}btn.disabled=true;
try{const r=await api('api/versions?id='+encodeURIComponent(m.id));const v=el('div',{class:'versions'});
if(r.items.length<2)v.append(el('div',{class:'note'},'Only this version.'));
for(const x of r.items)v.append(el('div',{class:'note'},el('strong',{},x.id===m.id?'This · ':''),when(x.recorded_at)+' · '+(x.status==='active'?'current':STATUS[x.status]||x.status)+(x.author?' · by '+x.author:'')+': ',x.content));
box.append(v)}catch(e){toast(e.message)}btn.disabled=false}
const OP={superseded:'replaced',ended:'ended',retracted:'marked as wrong',archived:'summarised',purge:'erased'};
async function whereFrom(box,m,btn){
const open=box.querySelector('.origin');if(open){open.remove();return}btn.disabled=true;
try{const o=await api('api/origin?id='+encodeURIComponent(m.id));const x=o.m;const p=el('div',{class:'versions origin'});
const via=x.app||x.device?' via '+(x.app||'an app')+(x.device?' on '+x.device:''):'';
p.append(el('div',{class:'note'},el('strong',{},'Recorded '),when(x.recorded_at)+via+(x.author?' by '+x.author:'')+(o.created_elsewhere?' · came here by sync from another computer':'')));
if(x.source)p.append(el('div',{class:'note'},el('strong',{},'Source: '),x.source));
if(x.quote)p.append(el('blockquote',{class:'quote'},'“'+x.quote+'”'));
if(!via&&!x.source&&!x.quote)p.append(el('div',{class:'note'},'Stored before yromem 1.10, so the app and conversation are not known.'));
for(const v of o.older)p.append(el('div',{class:'note'},el('strong',{},'Earlier version · '),when(v.recorded_at)+': ',v.content));
const c=o.conversation;
if(c&&c.episode)p.append(el('div',{class:'note'},el('strong',{},'In the conversation: '),c.episode.content));
if(c&&c.others.length){p.append(el('div',{class:'note'},el('strong',{},'Also stored in that conversation:')));
for(const y of c.others.slice(0,8))p.append(el('div',{class:'note'},'· '+(y.content.length>140?y.content.slice(0,139)+'…':y.content)+(y.status!=='active'?' ('+(STATUS[y.status]||y.status)+')':'')));
if(c.others.length>8)p.append(el('div',{class:'note'},'+'+(c.others.length-8)+' more'))}
for(const e of o.events.filter((e)=>e.op!=='create'))p.append(el('div',{class:'note'},el('strong',{},'Later · '),when(e.at)+': '+(OP[e.op]||e.op)+(e.reason&&e.reason!=='superseded'?' ('+e.reason+')':'')+(e.synced?' on another computer':'')));
box.append(p)}catch(e){toast(e.message)}btn.disabled=false}
async function act(path,body,done){try{await api('api/'+path,body);toast(done);refresh()}catch(e){toast(e.message)}}
async function erase(m){
if(!confirm('Erase this memory for good?\\n\\n"'+m.content.slice(0,200)+'"\\n\\nThe text is deleted and cannot be brought back.'+(m.scope==='team'?' It is erased for the whole team.':'')+' If it just stopped being true, use "No longer true" instead.'))return;
act('purge',{id:m.id,confirm:true},'Erased')}
async function showList(more){
const my=++seq;const out=$('#out');const q=$('#q').value.trim();
if(!more){offset=0;out.replaceChildren(el('p',{class:'note'},'Loading…'))}
try{const r=await api('api/list?'+params({q,offset:String(offset),limit:'50'}));if(my!==seq)return;
if(!more){out.replaceChildren(el('p',{class:'note'},q?(r.items.length+' result(s) for "'+q+'"'+(r.meaning?' · searched by meaning and words':' · searched by words')):(r.total+' memories, newest first')))}
else out.querySelector('.more')?.remove();
if(!r.items.length&&!more)out.append(el('div',{class:'empty'},q?'Nothing found. Try other words, or tick "Show old versions".':'Nothing stored yet. Talk to your AI and it will remember.'));
r.items.forEach((m)=>out.append(card(m)));offset+=r.items.length;
if(!q&&offset<r.total)out.append(el('div',{class:'more'},el('button',{onclick:()=>showList(true)},'Show more')))}
catch(e){out.replaceChildren(el('p',{class:'err'},e.message))}}
const RECAP=[['new','New'],['changed','Changed'],['done','Tasks done'],['tasks','New tasks'],['ended','No longer true'],['happened','Happened'],['conversations','Conversations'],['coming','Coming up the week after']];
function periods(from){return [['w0','This week: recap'],['w-1','Last week: recap'],['-1m','Last month'],['-3m','Last 3 months'],['-1y','Last year'],['1970','Everything']].map(([v,t])=>el('option',{value:v,selected:v===from},t))}
async function showRecap(sel,off){
const my=++seq;const out=$('#out');
try{const r=await api('api/recap?'+params({offset:String(off)}));if(my!==seq)return;
const d=(ms)=>new Date(ms).toLocaleDateString(undefined,{weekday:'short',day:'numeric',month:'short'});
out.replaceChildren(el('div',{class:'bar'},sel,el('span',{class:'note'},'Week '+r.week+' · '+d(r.from)+' – '+d(r.to-1)+(off===0?' · so far':''))));
let any=false;
for(const [k,t] of RECAP){const items=r[k];if(!items.length)continue;any=true;
out.append(el('div',{class:'tl-month'},t+' ('+items.length+')'));
for(const x of items){const m=x.m||x;const txt=m.content.length>240?m.content.slice(0,239)+'…':m.content;
const dated=k==='coming'||k==='happened'||k==='conversations';
out.append(el('div',{class:'tl'},dated?el('span',{class:'d'},d(k==='coming'?x.at:m.valid_from)):null,el('span',{class:'sym'},k==='done'?'✓':k==='ended'?'−':k==='coming'?'→':'•'),
el('span',{},txt,k==='changed'?el('span',{class:'note'},' (was: '+x.was.content.slice(0,120)+')'):null,m.scope==='team'?el('span',{class:'note'},' · team'+(m.author?' · '+m.author:'')):null)))}}
if(!any)out.append(el('div',{class:'empty'},'Nothing was stored this week.'))}
catch(e){out.replaceChildren(el('p',{class:'err'},e.message))}}
async function showTimeline(){
const from=$('#from')?.value||'-3m';
if(from.startsWith('w')){const sel=el('select',{id:'from',onchange:showTimeline},...periods(from));return showRecap(sel,+from.slice(1))}
const my=++seq;const out=$('#out');out.replaceChildren(el('p',{class:'note'},'Loading…'));
try{const r=await api('api/timeline?'+params({from}));if(my!==seq)return;
const sel=el('select',{id:'from',onchange:showTimeline},...periods(from));
out.replaceChildren(el('div',{class:'bar'},sel,el('span',{class:'note'},'Newest first. + started · − ended or replaced · • happened')));
if(!r.entries.length)out.append(el('div',{class:'empty'},'Nothing in this period.'));
let month='';
for(const e of r.entries){const d=new Date(e.at);const mo=d.toLocaleString(undefined,{month:'long',year:'numeric'});
if(mo!==month){month=mo;out.append(el('div',{class:'tl-month'},mo))}
const sym=e.type==='start'?(['fact','preference','task'].includes(e.m.kind)?'+':'•'):'−';
const verb=e.type==='start'?'':e.type==='superseded'?'replaced: ':e.type==='ended'?'ended: ':e.type+': ';
out.append(el('div',{class:'tl'},el('span',{class:'d'},when(e.at)),el('span',{class:'sym'},sym),
el('span',{},verb,e.m.content.length>240?e.m.content.slice(0,239)+'…':e.m.content,' ',el('span',{class:'note'},[e.m.author?'by '+e.m.author:'',e.m.project_name?'project '+e.m.project_name:'',e.m.scope==='team'?'team':''].filter(Boolean).join(' · ')))))}}
catch(e){out.replaceChildren(el('p',{class:'err'},e.message))}}
const HOWTO={'ChatGPT memory':'In ChatGPT: Settings → Personalization → Memory → Manage. Select all the memories, copy, and paste them here. Or ask ChatGPT: "List everything you remember about me, one item per line."',
'Claude memory':'In Claude: ask "List everything you remember about me, one item per line", then copy the answer here.',
'Gemini memory':'In Gemini: ask "List everything you remember about me, one item per line", then copy the answer here.',
'list':'Paste any list, one memory per line. Bullets and numbers are removed.'};
function showImport(){
const my=++seq;const out=$('#out');
const src=el('select',{},...Object.keys(HOWTO).map((k)=>el('option',{value:k},k==='list'?'Another list':k)));
const how=el('p',{class:'note'},HOWTO[src.value]);src.onchange=()=>{how.textContent=HOWTO[src.value]};
const sc=el('select',{hidden:!info?.scopes.includes('team')},el('option',{value:'personal'},'Into my memory'),el('option',{value:'team'},'Into team memory'));
const ta=el('textarea',{placeholder:'Paste here…',style:'min-height:180px'});
const res=el('div',{});
const prev=el('button',{class:'primary',onclick:async()=>{prev.disabled=true;try{const r=await api('api/import/preview',{text:ta.value});preview(r.items)}catch(e){res.replaceChildren(el('p',{class:'err'},e.message))}prev.disabled=false}},'Preview');
function preview(items){
if(!items.length){res.replaceChildren(el('p',{class:'note'},'Found nothing to import. Put one memory on each line.'));return}
const boxes=items.map((it)=>({it,cb:el('input',{type:'checkbox',checked:true})}));
const go=el('button',{class:'primary',onclick:async()=>{const sel=boxes.filter((b)=>b.cb.checked).map((b)=>b.it.content);go.disabled=true;
try{const r=await api('api/import',{items:sel,source:src.value,scope:sc.value});ta.value='';
const undo=el('button',{onclick:async()=>{undo.disabled=true;try{const u=await api('api/import/undo',{batch:r.batch,scope:sc.value});res.replaceChildren(el('p',{class:'note'},'Import taken back: '+u.undone+' memories marked as wrong. They stay in the history.'));loadInfo()}catch(e){toast(e.message);undo.disabled=false}}},'Undo this import');
res.replaceChildren(el('p',{class:'ok'},'Imported '+r.stored+' memories'+(r.known?' ('+r.known+' were already there)':'')+'.'+(r.secrets?' '+r.secrets+' were skipped because they looked like passwords, keys, card or CPR numbers.':'')),el('p',{class:'note'},'They are tagged "imported". Your AI can tidy them up later, for example by adding dates or merging duplicates.'),el('div',{class:'acts'},undo));loadInfo()}
catch(e){toast(e.message);go.disabled=false}}},'Import '+items.length+' memories');
const upd=()=>{const n=boxes.filter((b)=>b.cb.checked).length;go.textContent='Import '+n+' memor'+(n===1?'y':'ies');go.disabled=!n};
boxes.forEach((b)=>b.cb.addEventListener('change',upd));
res.replaceChildren(el('p',{class:'note'},items.length+' found. Untick any you do not want.'),...boxes.map((b)=>el('label',{class:'card',style:'display:flex;gap:10px;align-items:flex-start;cursor:pointer'},b.cb,el('span',{},b.it.heading?el('span',{class:'note'},b.it.heading+' · '):null,b.it.content))),el('div',{class:'acts'},go))}
out.replaceChildren(el('h2',{style:'font-size:17px;margin:0 0 8px'},'Bring in what another AI remembers'),
el('div',{class:'bar'},src,sc),how,ta,el('div',{class:'acts'},prev),res,
el('p',{class:'note',style:'margin-top:24px'},'Have a full export (ChatGPT or Claude chat history as a .zip, or a Notion export)? Ask your AI: "Import my ChatGPT export from Downloads into yromem". It reads the file on this computer and picks out what is worth remembering.'))}
const REASON={duplicate:'Duplicate',date_passed:'Date passed',overdue_task:'Long overdue',time_bound:'Time-bound',old_task:'Old task',unused:'Never used'};
async function showTidy(){
const my=++seq;const out=$('#out');out.replaceChildren(el('p',{class:'note'},'Looking for outdated memories…'));
try{const r=await api('api/tidy');if(my!==seq)return;
if(!r.items.length){out.replaceChildren(el('div',{class:'empty'},'Nothing looks outdated. Your memory is tidy.'));return}
const head=el('p',{class:'note'},r.total+' memor'+(r.total===1?'y looks':'ies look')+' outdated or no longer relevant. Nothing is deleted: what you mark as outdated stays in the timeline.');
const rows=r.items.map((c)=>{const box=card(c.m);box.querySelector('.acts')?.remove();
box.querySelector('.head').append(el('span',{class:'chip soon'},REASON[c.reason]||c.reason));
box.append(el('div',{class:'note'},'Why: '+c.why));
const decide=async(action,done)=>{try{const x=await api('api/tidy',{decisions:[{id:c.m.id,action,into:c.into}]});if(x.errors.length)throw new Error(x.errors[0]);box.replaceWith(el('div',{class:'card closed'},el('span',{class:'note'},done+': '+(c.m.content.length>90?c.m.content.slice(0,89)+'…':c.m.content))));loadInfo()}catch(e){toast(e.message)}};
box.append(el('div',{class:'acts'},
c.into?el('button',{class:'primary',title:'Keep the newer one; this one is closed as replaced',onclick:()=>decide('merge','Merged')},'Merge into the newer one'):
el('button',{class:'primary',title:'It is no longer true or relevant. Stays in the timeline.',onclick:()=>decide('end','Marked as outdated')},'Outdated'),
el('button',{title:'Still relevant. Not suggested again for 6 months.',onclick:()=>decide('keep','Kept')},'Still relevant'),
el('button',{onclick:()=>editMode(box,c.m)},'Edit')));
return box});
out.replaceChildren(head,...rows)}
catch(e){out.replaceChildren(el('p',{class:'err'},e.message))}}
function refresh(){loadInfo().catch(()=>{});tab==='list'?showList():tab==='tl'?showTimeline():tab==='tidy'?showTidy():showImport()}
function setTab(t){tab=t;$('#t-list').className=t==='list'?'on':'';$('#t-tl').className=t==='tl'?'on':'';$('#t-imp').className=t==='imp'?'on':'';$('#t-tidy').className=t==='tidy'?'on':'';$('#q').disabled=t!=='list';refresh()}
let deb;$('#q').addEventListener('input',()=>{clearTimeout(deb);deb=setTimeout(()=>showList(),300)});
for(const id of['#scope','#kind','#hist'])$(id).addEventListener('change',refresh);
$('#t-list').onclick=()=>setTab('list');$('#t-tl').onclick=()=>setTab('tl');$('#t-imp').onclick=()=>setTab('imp');$('#t-tidy').onclick=()=>setTab('tidy');
refresh();
</script></body></html>`;
