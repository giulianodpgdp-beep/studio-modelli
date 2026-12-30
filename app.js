'use strict';
const API = window.STUDIO_API || 'https://rjvuhvrjibeutjmfccnz.supabase.co/functions/v1/studio';
const $ = s => document.querySelector(s), view = $('#view'), sheet = $('#sheet');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID();
const usd = n => (n < 0.1 && n > 0 ? n.toFixed(3) : (+n).toFixed(2)).replace('.', ',') + ' $';
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem('studio.' + k)) ?? d; } catch { return d; } }, set(k, v) { try { v == null ? localStorage.removeItem('studio.' + k) : localStorage.setItem('studio.' + k, JSON.stringify(v)); } catch { /* spazio pieno o bloccato */ } } };

/* ---------- dati ---------- */
const S = { docs: { character: {}, item: {}, content: {}, scene: {}, settings: {} }, jobs: {}, urls: {}, keys: {}, models: [], spent: 0, voices: null, previews: {} };
const D = (k, id) => S.docs[k][id]?.data;
const set = () => D('settings', 'main') || {};

async function api(action, body = {}) {
  let r;
  try { r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-code': encodeURI(store.get('code', '')) }, body: JSON.stringify({ action, ...body }) }); }
  catch { throw Object.assign(new Error('Connessione assente: quello che hai scritto resta salvato qui.'), { code: 'offline' }); }
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b.error || 'Qualcosa non ha funzionato: riprova.'), { code: b.code });
  return b;
}
let toastT;
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 4500); }

/* Salvataggio automatico: ogni modifica resta sul telefono finché il server non conferma. */
const pending = store.get('pending', {}), timers = {}, busy = {};
function save(kind, id, now) {
  const key = kind + '/' + id;
  pending[key] = S.docs[kind][id].data; store.set('pending', pending);
  clearTimeout(timers[key]); timers[key] = setTimeout(() => flush(key), now ? 0 : 600);
}
async function flush(key) {
  if (busy[key] || !(key in pending)) return;
  const [kind, id] = key.split('/'), snap = JSON.stringify(pending[key]);
  busy[key] = true;
  try {
    await api('save', { kind, id, data: JSON.parse(snap) });
    if (JSON.stringify(pending[key]) === snap) delete pending[key];
    store.set('pending', pending);
  } catch (e) { if (e.code !== 'offline') toast(e.message); timers[key] = setTimeout(() => flush(key), 8000); busy[key] = false; return; }
  busy[key] = false;
  if (key in pending) flush(key);
}
addEventListener('online', () => Object.keys(pending).forEach(flush));
function create(kind, data) { const id = uid(); S.docs[kind][id] = { id, kind, data, created_at: new Date().toISOString() }; save(kind, id, true); return id; }

// I link delle foto durano 24 ore: se la pagina resta aperta a lungo si rinnovano da soli
const URL_LIFE = 20 * 36e5;
async function loadUrls(paths, force) {
  S.urlAt ||= {};
  const old = p => !S.urls[p] || Date.now() - (S.urlAt[p] || 0) > URL_LIFE, miss = [...new Set(paths.filter(p => p && (force || old(p))))];
  if (!miss.length) return;
  const r = await api('urls', { paths: miss }); Object.assign(S.urls, r.urls); for (const p in r.urls) S.urlAt[p] = Date.now();
}
async function fileOf(p) {
  await loadUrls([p]); let r = await fetch(S.urls[p]);
  if (!r.ok) { await loadUrls([p], true); r = await fetch(S.urls[p]); }
  if (!r.ok) throw new Error('Non riesco ad aprire una foto di riferimento. Ricarica la pagina e riprova.');
  return r;
}
let renewing = false;
async function renewUrls() {
  if (document.hidden || renewing || !S.urls) return;
  const was = { ...S.urls }, due = Object.keys(was).filter(p => Date.now() - (S.urlAt?.[p] || 0) > URL_LIFE); if (!due.length) return;
  renewing = true;
  try { await loadUrls(due); const now = new Map(due.map(p => [was[p], S.urls[p]])); document.querySelectorAll('img[src],video[src],audio[src],source[src]').forEach(e => { const u = now.get(e.getAttribute('src')); if (u) e.setAttribute('src', u); }); } catch { /* riprova al prossimo ritorno */ }
  renewing = false;
}
document.addEventListener('visibilitychange', renewUrls); addEventListener('focus', renewUrls); setInterval(renewUrls, 6e5);
const pathsIn = o => (JSON.stringify(o).match(/(?:character|item|content|scene)\/[a-z0-9-]+\/[a-z0-9-]+\.(?:jpg|png|webp|mp4|wav)/g) || []);
async function boot() {
  const r = await api('init');
  for (const k in S.docs) S.docs[k] = {};
  r.docs.forEach(d => S.docs[d.kind][d.id] = d);
  for (const key in pending) { const [k, id] = key.split('/'); (S.docs[k][id] ||= { id, kind: k, created_at: new Date().toISOString() }).data = pending[key]; flush(key); }
  if (!S.docs.settings.main) S.docs.settings.main = { id: 'main', kind: 'settings', data: { cap: 60 } };
  S.jobs = Object.fromEntries(r.jobs.map(j => [j.id, j]));
  Object.assign(S, { keys: r.keys, models: r.models, spent: r.spent });
  await loadUrls(pathsIn(r.docs).concat(r.jobs.flatMap(j => j.results)));
  $('#tabs').hidden = false; route(); poll();
  if (S.keys.higgsfield && !set().engines) checkEngines().then(route).catch(() => {});
}
const jobsOf = (kind, id, slot) => Object.values(S.jobs).filter(j => j.target_kind === kind && j.target_id === id && j.slot !== 'eliminato' && (slot == null || j.slot === slot)).sort((a, b) => b.created_at.localeCompare(a.created_at));
const running = j => j.status === 'queued' || j.status === 'running';
let pollT;
async function poll() {
  clearTimeout(pollT);
  const ids = Object.values(S.jobs).filter(running).map(j => j.id).slice(0, 12);
  if (!ids.length || document.hidden) return;
  try {
    const r = await api('poll', { ids }); S.spent = r.spent;
    const ended = r.jobs.filter(j => !running(j)); r.jobs.forEach(j => S.jobs[j.id] = j);
    if (ended.length) {
      await loadUrls(ended.flatMap(j => j.results));
      const bad = ended.find(j => j.status === 'failed'); toast(bad ? bad.error : ended[0].type === 'video' ? 'Il video è pronto.' : 'Immagine pronta.');
      refresh();
    }
  } catch { /* riprova al giro dopo */ }
  pollT = setTimeout(poll, 5000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

/* ---------- motori ---------- */
const nameOf = id => id === 'upload' ? 'Foto caricata da te' : id === 'chatgpt' ? 'ChatGPT, dal tuo abbonamento' : id === 'openai' ? 'GPT Image (OpenAI)' : id === 'gemini-nano-banana-3' ? 'Nano Banana 3' : (S.models.find(m => m.id === id)?.name || (set().extra || []).find(m => m.id === id)?.name || id);
function engine(type, tier) {
  const s = set(), chosen = type === 'image' ? s.imageEngine : tier === 'bozza' ? s.draftEngine : s.finalEngine;
  if (chosen) return chosen;
  const ok = (s.engines || []).filter(e => e.ok && e.type === type), sure = S.models.find(m => m.type === type && m.sure)?.id;
  if (type === 'image') return ok[0]?.id || (S.keys.openai && !S.keys.higgsfield ? 'openai' : sure);
  return ok.find(e => e.tier === tier)?.id || S.models.find(m => m.type === type && m.tier === tier)?.id || sure;
}
async function checkEngines() {
  const r = await api('engines', { extra: set().extra || [] });
  set().engines = r.list; set().enginesAt = new Date().toISOString(); save('settings', 'main', true);
}

/* ---------- pezzi di interfaccia ---------- */
const nano = (act, arg = '', on = true, verb = 'Crea', cls = '') => `<button class="alt ${cls}" data-act="nano" data-arg="${esc(act + '|' + arg)}" ${on ? '' : 'disabled'}>${verb} con Nano Banana</button>`;
const MARK = '<svg class="mark" viewBox="0 0 100 133" preserveAspectRatio="none" aria-hidden="true"><path d="M22 9C58-1 95 12 96 52c1 42-12 76-50 77C14 130 3 98 5 58 6 26 24 7 63 6"/></svg>';
const media = p => !S.urls[p] ? '<span class="fill">Carico…</span>' : /mp4$/.test(p) ? `<video src="${esc(S.urls[p])}#t=0.1" muted playsinline preload="metadata"></video><span class="play">video</span>` : `<img src="${esc(S.urls[p])}" alt="" loading="lazy">`;
const shot = (act, arg, inner, cap = '', sub = '', marked, cls = '') => `<button class="shot ${cls}" data-act="${act}" data-arg="${esc(arg)}"><span class="ph">${inner}${marked ? MARK : ''}</span>${cap ? `<b>${esc(cap)}</b>` : ''}${sub ? `<small>${esc(sub)}</small>` : ''}</button>`;
const jobShot = (j, marked, act = 'open') => running(j) ? `<div class="shot"><span class="ph dev"><span class="fill">Sviluppo in corso</span></span><small>${j.type === 'video' ? 'Può volerci qualche minuto' : 'Di solito meno di un minuto'}</small></div>`
  : j.status === 'failed' ? shot('failed', j.id, `<span class="fill">Non riuscita. Tocca per sapere perché</span>`)
    : j.results.map(p => shot(act, j.id + '|' + p, media(p), '', stdName(j.slot) || '', marked === p)).join('');
const seg = (field, opts, val) => `<div class="seg">${opts.map(([v, t]) => `<button type="button" data-act="seg" data-arg="${field}|${v}" aria-pressed="${v === val}">${t}</button>`).join('')}</div>`;
const opt = (list, val) => list.map(o => { const [v, t] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}"${v === (val ?? '') ? ' selected' : ''}>${esc(t)}</option>`; }).join('');

/* Il set: fondale di carta che scende a terra, softbox, sedia con la giacca pronta da indossare */
const SCENE = `<svg viewBox="0 0 900 560" preserveAspectRatio="xMaxYMid slice" aria-hidden="true"><defs><linearGradient id="pa" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f7d3d9"/><stop offset=".68" stop-color="#efb6c2"/><stop offset="1" stop-color="#f6ccd4"/></linearGradient><linearGradient id="be" x1="0" y1="0" x2="1" y2=".5"><stop offset="0" stop-color="#fff" stop-opacity=".34"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs>
<rect width="900" height="560" fill="#2c1130"/><rect y="455" width="900" height="105" fill="#210b25"/>
<path d="M448 62V500M858 62V500" stroke="#12050f" stroke-width="7"/><path d="M448 440l-26 66M448 440l26 66M858 440l-26 66M858 440l26 66" stroke="#12050f" stroke-width="5"/>
<path d="M472 66H836V396c0 62 30 104 64 164H400c44-60 72-102 72-164z" fill="url(#pa)"/><path d="M472 396c0 62-28 104-72 164h70c30-62 44-110 44-170V66h-42z" fill="#d998a8" opacity=".5"/>
<rect x="440" y="48" width="428" height="26" rx="13" fill="#f9dfe3"/><rect x="440" y="62" width="428" height="12" rx="6" fill="#cf8fa0"/>
<path d="M352 116L900 150V500L352 250z" fill="url(#be)"/>
<path d="M300 210V508M300 430l-34 78M300 430l34 78" stroke="#12050f" stroke-width="6"/><path d="M262 118l92-26v176l-92-34z" fill="#170819"/><path d="M354 92l17-5v188l-17-7z" fill="#fff6ee"/>
<ellipse cx="672" cy="497" rx="112" ry="13" fill="#a8586f" opacity=".45"/>
<path d="M612 392L596 496M718 392l18 104M632 398l-4 84M702 398l6 84" stroke="#4a2017" stroke-width="8" stroke-linecap="round"/><path d="M600 378h130l8 18H594z" fill="#7a3524"/><path d="M600 378h130l2 6H598z" fill="#a24d35"/><path d="M614 380L606 236M716 380l8-144" stroke="#5d281c" stroke-width="9" stroke-linecap="round"/>
<path d="M598 232c18-14 40-18 66-18s50 4 68 18c12 40 18 92 18 142-10 6-24 8-36 6l-6-54-8 58c-26 5-52 5-76 0l-6-58-8 54c-12 2-24 0-34-6 0-52 8-102 22-142z" fill="#f2452a"/><path d="M700 220c14 3 24 6 32 12 12 40 18 92 18 142-10 6-24 8-36 6l-6-54-8 58-22 3c16-52 24-112 22-167z" fill="#c22f18"/><path d="M640 217l24 62 26-62-8-3h-34z" fill="#8f1f0e"/><path d="M640 217l-14 34 38 50 40-50-14-34-26 58z" fill="#ff6b50"/><circle cx="664" cy="322" r="4.500" fill="#2c1130"/><circle cx="664" cy="350" r="4.500" fill="#2c1130"/>
<path d="M508 512l30 16M538 511l-29 18" stroke="#f2452a" stroke-width="7"/></svg>`;
/* ---------- personaggio ---------- */
const ASK = [
  ['genere', 'Persona', ['donna', 'uomo', 'persona androgina']], ['eta', 'Età', ['20-25 anni', '25-30 anni', '30-40 anni', '40-50 anni', '50-60 anni', 'oltre 60 anni']],
  ['pelle', 'Carnagione', ['chiara', 'olivastra', 'ambrata', 'scura', 'molto scura']], ['viso', 'Forma del viso', ['ovale', 'squadrato', 'rotondo', 'allungato', 'a cuore', 'zigomi marcati']],
  ['occhi', 'Occhi', ['castani', 'neri', 'verdi', 'azzurri', 'grigi', 'nocciola']], ['capelli', 'Capelli', ['neri', 'castano scuro', 'castano chiaro', 'biondi', 'rossi', 'grigi', 'rasati']],
  ['taglio', 'Taglio', ['lunghi lisci', 'lunghi mossi', 'ricci', 'caschetto', 'corti', 'raccolti']], ['corpo', 'Corporatura', ['snella', 'atletica', 'media', 'morbida', 'curvy', 'robusta']],
  ['altezza', 'Altezza', ['bassa', 'media', 'alta']], ['aria', 'Espressione', ['naturale e serena', 'sorridente', 'elegante e distaccata', 'decisa', 'solare']]];
/* Poche immagini, ognuna con un compito: volto neutro come base, il resto solo quando la scena lo richiede.
   [chiave, nome, inquadratura, quando si usa, ruolo nel prompt] */
const VIEWS = [
  ['primo_piano', 'Volto neutro', 'primo piano del viso, frontale, espressione neutra e rilassata, bocca chiusa, sguardo in camera', 'Sempre: è la base', 'definitive face reference: features, skin, hairline'],
  ['trequarti', 'Tre quarti', 'primo piano di viso e spalle, testa girata di 45 gradi, espressione neutra, bocca chiusa', 'Sempre', 'the same face turned 45 degrees'],
  ['fronte', 'Figura intera', 'figura intera di fronte, in piedi, dalla testa alle scarpe, braccia rilassate, espressione neutra, bocca chiusa, corporatura identica alla foto a mezzo busto: stesso volume di braccia, busto e fianchi', 'Sempre', 'body proportions, height and hair length; its plain clothes are only a neutral base'],
  ['sorriso', 'Sorriso', 'primo piano del viso, frontale, sorriso naturale con i denti visibili, sguardo in camera', 'Se sorride o parla', 'how this person smiles: teeth and cheeks; use only for smiling or speaking moments'],
  ['profilo', 'Profilo', 'viso e spalle di profilo a 90 gradi, espressione neutra, bocca chiusa', 'Se si gira', 'the same face in profile'],
  ['retro', 'Di spalle', 'figura intera di spalle, dalla testa alle scarpe, braccia rilassate', 'Se si vede da dietro', 'the same person from behind: hair and body']];
const LOOK = 'Fotografia realistica da studio, fondale neutro grigio chiaro, luce morbida e naturale, pelle vera con pori e piccole imperfezioni, nessun ritocco, obiettivo 85mm. Abiti base semplici: maglietta bianca aderente e jeans, senza loghi. Una sola persona, adulta.';
function guided(a = {}) {
  const v = k => a[k];
  return [`${v('genere') || 'Donna'} adulta${v('genere') === 'uomo' ? ' (uomo adulto)' : ''}`, v('eta'), v('pelle') && 'carnagione ' + v('pelle'), v('viso') && 'viso ' + v('viso'), v('occhi') && 'occhi ' + v('occhi'), v('capelli') && 'capelli ' + v('capelli') + (v('taglio') ? ' ' + v('taglio') : ''), v('corpo') && 'corporatura ' + v('corpo'), v('altezza') && 'altezza ' + v('altezza'), v('aria') && 'espressione ' + v('aria')].filter(Boolean).join(', ').replace('uomo adulta (uomo adulto)', 'uomo adulto') + '.' + (a.segni ? ' Segni particolari: ' + a.segni + '.' : '');
}
/* Quali immagini del personaggio mandare: quelle scelte a mano, altrimenti in base alla scena */
function refKeys(c, ch, max = 4) {
  const v = ch?.views || {}, has = k => k === 'primo_piano' ? v[k] || ch?.face : v[k];
  if (c.refs?.some(has)) return c.refs.filter(has).slice(0, 6);
  const t = [c.desc, c.final].join(' ').toLowerCase(), more = [];
  if (c.type === 'video' && (c.speech || c.audio) || /sorri[ds]|\brid[eo]|risata|smil|laugh/.test(t)) more.push('sorriso');
  if (/di spalle|da dietro|schiena|giravolta|\bretro\b|from behind|back view|her back|his back|turns? around|\bspin/.test(t)) more.push('retro');
  if (/profilo|si (gira|volta)|girando|girarsi|cammin|specchio|\bturn|profile|walk|mirror/.test(t)) more.push('profilo');
  const m = more.filter(has), base = ['primo_piano', 'fronte'].filter(has);
  return [...base, ...m.slice(0, 2), ...(m.length < 2 && has('trequarti') ? ['trequarti'] : [])].slice(0, max).sort((a, b) => VIEWS.findIndex(x => x[0] === a) - VIEWS.findIndex(x => x[0] === b));
}
const refPath = (ch, k) => ch.views?.[k] || ch.face;

function vCharacters() {
  const all = Object.values(S.docs.character).sort((a, b) => b.created_at.localeCompare(a.created_at));
  view.innerHTML = `<div class="set">${SCENE}<span class="brand">Model Studio</span><div class="say"><h1>${all.length ? 'I tuoi personaggi' : 'Il set è pronto'}</h1><p>${all.length ? 'Scegline uno da perfezionare, oppure portane un altro sul set.' : 'Crea il primo personaggio: lo vestirai con i tuoi prodotti ogni volta che vuoi.'}</p><button class="go" data-act="newChar">Crea un personaggio</button></div></div>${keyNote('higgsfield')}
  ${all.length ? `<div class="film">${all.map(d => shot('go', '#personaggio-' + d.id, d.data.face ? media(d.data.face) : '<span class="fill">Volto da scegliere</span>', d.data.name || 'Senza nome', d.data.ok ? 'Pronto' : 'In costruzione', d.data.ok)).join('')}</div>` : ''}`;
}
const helpRow = c => `<div class="row" style="margin-top:12px"><button class="alt" data-act="help" ${S.keys.claude ? '' : 'disabled'}>Scrivilo con Claude</button>${c.before ? '<button class="text" data-act="undoPrompt">Rimetti il testo di prima</button>' : ''}</div>`;
const keyNote = k => S.keys[k] ? '' : `<p class="note">${{ higgsfield: 'Per generare immagini e video manca la chiave di Higgsfield.', elevenlabs: 'Per le voci manca la chiave di ElevenLabs.', claude: 'Per scrivere e rivedere i prompt manca la chiave di Claude.' }[k]} Trovi i passaggi in <a href="#impostazioni">Conti</a>.</p>`;

// ancora da fare; finché il volto neutro non è approvato c'è solo quello
const todo = id => { const c = D('character', id), l = VIEWS.filter(([k]) => !c.views?.[k] && !jobsOf('character', id, k).some(j => running(j) || j.results.length)); return c.views?.primo_piano ? l : l.filter(v => v[0] === 'primo_piano'); };
// le immagini approvate e, se non ce n'è una approvata, l'ultima arrivata
const VMODELS = [['eleven_multilingual_v2', 'Multilingual v2, più regolare'], ['eleven_v4', 'Eleven v4, più espressivo'], ['eleven_v3', 'Eleven v3, più recitato']];
// le voci create con il vecchio strumento di ElevenLabs suonano come l'anteprima solo con Multilingual v2
const vset = v => v.settings && v.settings.model === vmodel(v) ? v.settings : undefined;
const vmodel = v => v.model || 'eleven_multilingual_v2';
const checkList = id => { const c = D('character', id); return VIEWS.map(([key, name, want]) => ({ key, name, want, path: c.views?.[key] || jobsOf('character', id, key).find(j => j.results.length)?.results[0] })).filter(x => x.path); };
function vCharacter(id) {
  const c = D('character', id); if (!c) return go('#personaggi');
  const prop = jobsOf('character', id, 'proposta'), mode = c.mode || 'guidato', views = c.views || {}, done = VIEWS.filter(v => views[v[0]]).length;
  view.innerHTML = `<a href="#personaggi" class="back">Tutti i personaggi</a>
  <h1>${esc(c.name || 'Nuovo personaggio')}</h1><p class="soft">${c.ok ? 'Pronto da usare.' : 'Ogni modifica si salva da sola.'}</p>
  <div class="steps">${[['s-desc', 'Descrizione', prop.length || c.face], ['s-volto', 'Volto', c.face], ['s-viste', 'Riferimenti', views.primo_piano && views.fronte], ['s-voce', 'Voce', c.voice], ['s-nome', 'Nome', c.ok]].map(([a, t, ok]) => `<a href="#" data-act="jump" data-arg="${a}" class="${ok ? 'ok' : ''}">${t}</a>`).join('')}</div>
  <div class="cols"><div><section id="s-desc"><header><h2>Descrivilo</h2></header>
    ${seg('mode', [['guidato', 'Con le domande'], ['libero', 'Scrivo io']], mode)}
    ${mode === 'guidato' ? `<div class="two">${ASK.map(([k, t, o]) => `<div><label for="a-${k}">${t}</label><select id="a-${k}" data-f="answers.${k}">${opt([['', 'Scegli'], ...o], c.answers?.[k])}</select></div>`).join('')}</div>
      <label for="a-segni">Segni particolari</label><input id="a-segni" data-f="answers.segni" value="${esc(c.answers?.segni)}" placeholder="Lentiggini, neo sulla guancia, barba curata">
      <div class="row" style="margin-top:12px"><button class="text" data-act="toFree">Trasforma in testo e modificalo</button></div>`
      : `<label for="prompt">Prompt del personaggio</label><textarea id="prompt" data-f="prompt" placeholder="Donna di 28 anni, viso ovale, capelli castani mossi…">${esc(c.prompt)}</textarea>`}
    ${helpRow(c)}
  </section>
  <section id="s-volto"><header><h2>Scegli il volto</h2></header>
    <p class="soft small">Genera qualche proposta e cerchia quella giusta: diventa la base di tutte le altre immagini.</p>
    <div class="film">${prop.map(j => jobShot(j, c.face, 'face')).join('') || '<div class="shot"><span class="ph"><span class="fill">Qui arrivano le proposte</span></span></div>'}</div>
    <div class="row"><button class="go" data-act="proposals" ${S.keys.higgsfield || S.keys.openai ? '' : 'disabled'}>${prop.length ? 'Altre 3 proposte' : 'Genera 3 proposte'}</button> ${nano('proposals')} <button class="alt" data-act="gpt" data-arg="proposta">Crea con ChatGPT</button></div>
  </section>
  <section id="s-viste" class="${c.face ? '' : 'off'}"><header><h2>Immagini di riferimento</h2><span class="soft small">${done} di ${VIEWS.length} approvate</span></header>
    <p class="soft small">Si parte dal volto neutro: approvalo e le altre nascono da lì. Poi l'app manda ai motori solo quelle che servono alla scena.</p>
    <div class="film">${VIEWS.map(([k, t, , when]) => { const l = jobsOf('character', id, k), last = l[0]; return views[k] ? shot('view', k, media(views[k]), t, 'Approvata', true) : last ? (running(last) ? jobShot(last) : shot('view', k, last.status === 'failed' ? '<span class="fill">Non riuscita</span>' : media(last.results[0]), t, 'Da approvare')) : shot('view', k, '<span class="fill">Da creare</span>', t, when, false, 'new'); }).join('')}</div>
    <div class="row">${!views.primo_piano && jobsOf('character', id, 'primo_piano').some(j => j.results.length) ? '<button data-act="view" data-arg="primo_piano">Guarda e approva il volto neutro</button>'
      : `<button data-act="allViews" ${c.face && todo(id).length ? '' : 'disabled'}>${views.primo_piano ? 'Crea quelle mancanti' : 'Crea il volto neutro'}</button>${nano('allViews', '', c.face && todo(id).length)}${todo(id)[0] ? `<button class="alt" data-act="gpt" data-arg="${todo(id)[0][0]}" ${c.face ? '' : 'disabled'}>Con ChatGPT: ${todo(id)[0][1].toLowerCase()}</button>` : ''}`}</div>
    <p class="soft small" style="margin-top:12px">Con ChatGPT le fai una alla volta: riportata la prima, il pulsante passa alla successiva. Per farne una precisa o rifarla, toccala.</p>
    <div class="note"><b>Sono la stessa persona?</b><p class="small" style="margin:4px 0 12px">Claude confronta tutte le immagini con il volto scelto, tratto per tratto, e ti dice cosa rifare. Costa pochi centesimi.</p><div class="row"><button class="alt" data-act="check" ${S.keys.claude && c.face && checkList(id).length ? '' : 'disabled'}>Controlla con Claude</button>${c.check ? '<button class="text" data-act="showCheck">Rivedi l\'ultimo controllo</button>' : ''}</div></div>
  </section>
  <section id="s-voce"><header><h2>Voce</h2></header>${keyNote('elevenlabs')}
    <p>${c.voice ? `Voce abbinata: <b>${esc(c.voice.name)}</b>` : 'Nessuna voce abbinata.'}</p>
    <div class="row"><button class="alt" data-act="voices" ${S.keys.elevenlabs ? '' : 'disabled'}>${c.voice ? 'Cambia voce' : 'Scegli una voce'}</button><button class="alt" data-act="designVoice" ${S.keys.elevenlabs ? '' : 'disabled'}>Creane una nuova</button></div>
    ${c.voice && S.keys.elevenlabs ? `<label for="vmod">Motore della voce</label><select id="vmod" data-f="voice.model">${opt(VMODELS, vmodel(c.voice))}</select>${c.voice.preview ? `<label>Anteprima di ElevenLabs, solo per confronto</label><audio controls preload="none" src="${esc(c.voice.preview)}"></audio>` : ''}
      <label for="try">Prova una frase</label><textarea id="try" data-f="tryText" style="min-height:70px">${esc(c.tryText || 'Ciao! Oggi ti faccio vedere un capo che mi piace davvero tanto.')}</textarea><button class="alt" data-act="tryVoice" style="margin-top:8px">Ascolta</button> ${c.tryAudio ? '<button class="alt" data-act="otherTake" style="margin-top:8px">Altra interpretazione</button> ' : ''}<button class="alt" data-act="matchVoice" style="margin-top:8px">Avvicinala all'originale</button>${c.tryAudio ? `<label>La voce che userà ${esc(c.name || 'il personaggio')}</label><audio controls src="${esc(S.urls[c.tryAudio])}"></audio><p class="small soft">Questa interpretazione è fissata: la stessa frase suona sempre uguale, e i video usano queste impostazioni.</p>` : ''}` : ''}
  </section>
  <section id="s-nome"><header><h2>Salva con un nome</h2></header>
    <label for="name">Nome del personaggio</label><input id="name" data-f="name" value="${esc(c.name)}" maxlength="40" placeholder="Sofia">
    <div class="row" style="margin-top:14px"><button data-act="confirmChar">${c.ok ? 'Riapri la costruzione' : 'Conferma personaggio'}</button><button class="alt" data-act="dupChar">Duplica</button><button class="text danger" data-act="delete" data-arg="character">Elimina</button></div>
  </section></div><div class="portrait shot"><span class="ph">${c.face ? media(c.views?.primo_piano || c.face) : '<span class="fill">Qui apparirà il volto scelto</span>'}</span><b>${esc(c.name || 'Senza nome')}</b><small>${c.voice ? 'Voce: ' + esc(c.voice.name) : 'Ancora senza voce'}</small></div></div>`;
}

/* ---------- merce ---------- */
const CATS = ['Giacca o cappotto', 'Maglia o camicia', 'Abito', 'Pantaloni o gonna', 'Scarpe', 'Borsa', 'Accessorio', 'Altro'];
/* Le foto da allegare per ogni categoria, in ordine di importanza: [chiave, nome, come scattarla, serve?, ruolo nel prompt] */
const WORN = ['indossato', 'Indossato', 'Addosso a una persona o a un manichino, dal collo in giù e senza viso: mostra come cade e quanto è lungo.', 0, 'how it fits and drapes when worn: length, volume, proportions; ignore whoever is wearing it'];
const FABRIC = ['tessuto', 'Tessuto da vicino', 'A circa 20 cm, a fuoco: si devono vedere trama e colore vero.', 0, 'close-up of the fabric: weave, texture and true color'];
const DRESS = (front, detail) => [
  ['fronte', 'Fronte intero', front, 1, 'full front view: shape, cut and proportions'],
  ['retro', 'Retro intero', 'Stessa posizione e stessa luce del fronte, girato di spalle.', 1, 'full back view'],
  ['dettaglio', 'Dettaglio che lo distingue', detail, 1, 'the distinctive detail: closure, logo, seams, trims'],
  FABRIC, WORN, ['lato', 'Di lato', 'Fianco intero: manica, spacco o taglio laterale.', 0, 'side view']];
const PHOTOS = {
  'Giacca o cappotto': [...DRESS('Chiusa, su gruccia o manichino, tutta dentro la foto, maniche distese.', 'Collo, bottoni, zip, tasche o logo, da vicino.'), ['aperto', 'Aperta', 'Aperta sul davanti, con la fodera visibile. Serve se nella scena la infila o la apre.', 0, 'worn open: lining and inside']],
  'Maglia o camicia': DRESS('Su gruccia, manichino o ben stesa, tutta dentro la foto, maniche distese.', 'Collo, polsini, bottoni, stampa o logo, da vicino.'),
  'Abito': DRESS('Su manichino o gruccia, dallo scollo all\'orlo, tutto dentro la foto.', 'Scollo, cintura, chiusura o ricamo, da vicino.'),
  'Pantaloni o gonna': DRESS('Steso o su manichino, dalla vita all\'orlo, tutto dentro la foto.', 'Vita, chiusura, tasche o orlo, da vicino.'),
  'Scarpe': [['fronte', 'Lato esterno', 'Una scarpa sola, di profilo, all\'altezza del pavimento.', 1, 'outer side view: silhouette, heel and sole height'], ['trequarti', 'Paio di tre quarti', 'Tutte e due, girate di 45 gradi, viste un po\' dall\'alto.', 1, 'the pair at three quarters'], ['dettaglio', 'Dettaglio che la distingue', 'Fibbia, cucitura, punta, logo o materiale, da vicino.', 1, 'the distinctive detail and material'], ['retro', 'Tallone', 'Da dietro, con il tacco intero.', 0, 'back view: heel'], ['sopra', 'Dall\'alto', 'Punta, lacci e collo del piede.', 0, 'top view'], ['suola', 'Suola', 'Utile se cammina o accavalla le gambe.', 0, 'sole'], WORN],
  'Borsa': [['fronte', 'Fronte', 'In piedi, manici alzati, tutta dentro la foto.', 1, 'front view: shape and proportions'], ['trequarti', 'Tre quarti', 'Girata di 45 gradi: si deve capire quanto è profonda.', 1, 'three-quarter view: depth'], ['dettaglio', 'Dettaglio che la distingue', 'Chiusura, logo, metalli o cuciture, da vicino.', 1, 'the distinctive detail: closure, logo, hardware'], ['indossato', 'Al braccio o in spalla', 'Addosso a una persona, senza viso: fa capire quanto è grande.', 0, 'worn: real size and strap length; ignore whoever is carrying it'], ['retro', 'Retro', 'Girata di spalle.', 0, 'back view'], ['aperto', 'Aperta', 'Serve solo se nella scena la apre.', 0, 'open: inside']],
};
PHOTOS.Accessorio = PHOTOS.Altro = [['fronte', 'Fronte', 'Tutto dentro la foto, sfondo pulito.', 1, 'front view'], ['dettaglio', 'Dettaglio che lo distingue', 'Chiusura, logo, incisione o materiale, da vicino.', 1, 'the distinctive detail and material'], ['indossato', 'Indossato', 'Addosso, senza viso: fa capire quanto è grande.', 1, 'worn: real size and position; ignore whoever is wearing it'], ['retro', 'Retro', 'Girato dall\'altra parte.', 0, 'back view'], ['lato', 'Di lato', 'Fa vedere lo spessore.', 0, 'side view']];
const slotsOf = it => PHOTOS[it.cat] || [];
/* Le foto con il loro ruolo, nell'ordine di importanza; quelle senza ruolo in fondo */
/* Ogni foto allegata può avere la sua versione ottimizzata: l'originale resta sempre */
const optSlot = p => 'o-' + p.split('/').pop().split('.')[0];
const optsOf = (id, p) => jobsOf('item', id, optSlot(p));
const optNew = (id, p) => D('item', id).opt?.[p] ? null : optsOf(id, p).find(j => j.results.length)?.results[0];
const optTodo = id => (D('item', id).photos || []).filter(p => !D('item', id).opt?.[p] && !optsOf(id, p).some(j => running(j) || j.results.length));
const optWait = id => (D('item', id).photos || []).filter(p => optNew(id, p));
const RATIOS = { '9:16': 9 / 16, '3:4': 3 / 4, '1:1': 1, '4:3': 4 / 3, '16:9': 16 / 9 };
async function optJob(it, p, extra) {
  await loadUrls([p]); const i = await createImageBitmap(await (await fileOf(p)).blob()), ar = i.width / i.height, x = slotsOf(it).find(v => v[0] === it.tags?.[p]), near = ['dettaglio', 'tessuto', 'suola'].includes(x?.[0]), worn = x?.[0] === 'indossato';
  return { ...jobBase('image'), refs: [p], aspect: Object.keys(RATIOS).sort((a, b) => Math.abs(Math.log(ar / RATIOS[a])) - Math.abs(Math.log(ar / RATIOS[b])))[0], prompt: `Ritocca questa fotografia di un prodotto vero in vendita${it.name ? ` ("${it.name.trim()}"${it.cat ? ', ' + it.cat.toLowerCase() : ''})` : ''}. Il prodotto deve restare identico: stessa forma, taglio, lunghezza e proporzioni, stesso colore, stesso tessuto e trama, stesse cuciture, bottoni, zip, tasche, etichette, stampe, loghi e scritte, tutti nella stessa posizione. Non aggiungere, non togliere e non inventare niente; se un dettaglio non si vede, lascialo com'è. Mantieni lo stesso lato e la stessa inquadratura${x ? ` (${x[1].toLowerCase()})` : ''}. Migliora solo la fotografia: sfondo uniforme grigio chiarissimo, luce da studio morbida e uniforme, colore fedele senza dominanti, nitidezza, linee dritte${near ? ', dettaglio a fuoco che riempie la foto come nell\'originale' : ', prodotto centrato e intero con un po\' di margine, ombra leggera a terra'}. Togli pieghe da imballo, pelucchi, polvere, riflessi e oggetti intorno${worn ? '. Chi lo indossa resta com\'è, dal collo in giù, senza viso' : ', compresi gruccia e mani se si vedono'}.${it.note ? ' Dettagli da rispettare: ' + it.note + '.' : ''} Risultato: una sola fotografia realistica da catalogo, senza testo.${extra ? ' ' + extra : ''}` };
}
function itPhotos(it) { const o = slotsOf(it).map(x => x[0]), at = p => { const i = o.indexOf(it.tags?.[p]); return i < 0 ? 99 : i; }; return [...(it.photos || [])].sort((a, b) => at(a) - at(b)).map(p => ({ path: it.opt?.[p] || p, orig: p, slot: slotsOf(it).find(x => x[0] === it.tags?.[p]) })); }
const itMain = it => itPhotos(it)[0]?.path;
const itMissing = it => slotsOf(it).filter(x => x[3] && !(it.photos || []).some(p => it.tags?.[p] === x[0]));
/* Quali foto del capo mandare: il retro e il capo aperto solo se la scena li mostra */
function itSend(it, c, n) {
  const t = [c.desc, c.final].join(' ').toLowerCase(), back = /di spalle|da dietro|schiena|giravolta|si (gira|volta)|\bretro\b|from behind|back view|her back|his back|\bturn|\bspin/.test(t), opens = /apr[eiao]|infil|indossa (la|il|lo)|toglie|sfila|sbotton|open|put(s|ting)? (it )?on|slip|unbutton/.test(t);
  const rank = x => { const k = x.slot?.[0]; return k === 'retro' ? (back ? 0.5 : 50) : k === 'aperto' ? (opens ? 0.6 : 60) : k ? slotsOf(it).findIndex(s => s[0] === k) : 99; };
  return itPhotos(it).sort((a, b) => rank(a) - rank(b)).slice(0, n);
}
function vItems() {
  const all = Object.values(S.docs.item).sort((a, b) => b.created_at.localeCompare(a.created_at));
  view.innerHTML = `<h1>Prodotti</h1><p class="soft">I capi veri che il personaggio indosserà. Per ognuno ti dico quali foto allegare, poi le ottimizzi.</p>${S.keys.shopify ? '<div class="row"><button class="alt" data-act="shopCards">Schede del negozio Shopify</button></div>' : ''}
  <div class="film">${shot('newItem', '', '<span class="fill">Aggiungi un prodotto</span>', 'Nuovo', '', false, 'new')}${all.map(d => shot('go', '#articolo-' + d.id, itMain(d.data) ? media(itMain(d.data)) : '<span class="fill">Senza foto</span>', d.data.name || 'Senza nome', !d.data.photos?.length ? 'Foto da allegare' : itMissing(d.data).length ? (itMissing(d.data).length === 1 ? 'Manca 1 foto' : `Mancano ${itMissing(d.data).length} foto`) : d.data.cat || '')).join('')}</div>`;
}
function vItem(id) {
  const c = D('item', id); if (!c) return go('#merce');
  const sl = slotsOf(c), ph = itPhotos(c), miss = itMissing(c), extra = ph.filter(x => !x.slot), todoO = optTodo(id), waitO = optWait(id), state = p => c.opt?.[p] ? 'Ottimizzata. Tocca per confrontarla.' : optNew(id, p) ? '<b class="need">Da approvare:</b> tocca per confrontarla.' : optsOf(id, p).some(running) ? 'Ottimizzo la foto…' : optsOf(id, p)[0]?.status === 'failed' ? 'Ottimizzazione non riuscita: tocca per riprovare.' : 'Allegata, da ottimizzare.', row = ([k, t, how, need]) => { const f = ph.find(x => x.slot?.[0] === k), p = f?.orig; return `<button class="pick" data-act="${p ? 'photo' : 'addPhoto'}" data-arg="${p ? esc(p) : k}">${p ? `<img src="${esc(S.urls[f.path] || '')}" alt="">` : '<i class="plus" aria-hidden="true"></i>'}<span><b>${t}${p ? '' : need ? ' <em class="need">Serve</em>' : ' <em class="soft">Utile</em>'}</b>${p ? state(p) : how}</span></button>`; };
  view.innerHTML = `<a href="#merce" class="back">Tutti i prodotti</a><h1>${esc(c.name || 'Nuovo prodotto')}</h1>
  <label for="iname">Nome</label><input id="iname" data-f="name" value="${esc(c.name)}" maxlength="60" placeholder="Giacca in lana nera">
  <label for="icat">Categoria</label><select id="icat" data-f="cat">${opt([['', 'Scegli'], ...CATS], c.cat)}</select>
  <section style="margin-top:28px"><header><h2>Foto da allegare</h2>${sl.length ? `<span class="soft small">${miss.length ? (miss.length === 1 ? 'Ne manca 1' : `Ne mancano ${miss.length}`) : 'Complete'}</span>` : ''}</header>
    ${sl.length ? `<p class="soft small">Le foto con “Serve” sono indispensabili: quello che il motore non vede, se lo inventa.</p><div class="list">${sl.map(row).join('')}</div>` : '<p>Scegli la categoria: ti dico quali foto servono e come scattarle.</p>'}
    ${extra.length ? `<h3>Altre foto</h3><div class="film">${extra.map(x => shot('photo', x.orig, media(x.path), 'Da assegnare', c.opt?.[x.orig] ? 'Ottimizzata' : optNew(id, x.orig) ? 'Da approvare' : '')).join('')}</div>` : ''}
    <div class="row"><button class="go" data-act="addPhoto">Allega più foto insieme</button></div><input type="file" id="file" accept="image/*" multiple hidden>
    <details><summary>Come scattarle bene</summary><ul class="tips"><li>Luce del giorno uniforme, senza flash e senza ombre nette.</li><li>Sfondo chiaro e vuoto, un solo capo per foto.</li><li>Capo stirato, dritto e tutto dentro l'inquadratura.</li><li>Telefono all'altezza del capo, non dall'alto in basso.</li><li>Stessa luce per tutte, così il colore non cambia.</li><li>Niente filtri: il colore deve essere quello vero.</li></ul></details></section>
  <section><header><h2>Quello che le foto non dicono</h2></header>
    <label for="ifit">Taglia e vestibilità</label><input id="ifit" data-f="fit" value="${esc(c.fit)}" maxlength="200" placeholder="Taglia M, morbida, lunga fino ai fianchi">
    <label for="inote">Dettagli da rispettare</label><textarea id="inote" data-f="note" style="min-height:70px" placeholder="Bottoni dorati, logo piccolo sul petto a sinistra">${esc(c.note)}</textarea></section>
  ${shopSection(id, c)}
  <section><header><h2>Ottimizza le immagini</h2>${c.photos?.length ? `<span class="soft small">${Object.keys(c.opt || {}).filter(p => c.photos.includes(p)).length} di ${c.photos.length}</span>` : ''}</header>
    <p class="soft small">Rifaccio ogni foto allegata uguale ma perfezionata: sfondo pulito, luce da studio, niente pieghe o oggetti intorno. L'originale resta sempre.</p>
    <div class="row">${waitO.length ? `<button class="go" data-act="compare" data-arg="${esc(waitO[0])}">${waitO.length === 1 ? 'Confronta la nuova' : `Confronta le ${waitO.length} nuove`}</button>` : ''}<button class="${waitO.length ? 'alt' : 'go'}" data-act="optimize" ${todoO.length ? '' : 'disabled'}>Ottimizza immagini</button>${c.from && D('content', c.from) ? `<button class="alt" data-act="useItem" ${c.photos?.length ? '' : 'disabled'}>Torna al contenuto</button>` : ''}<button class="text danger" data-act="delete" data-arg="item">Elimina prodotto</button></div>${c.photos?.length && miss.length ? `<p class="small soft" style="margin-top:12px">Mancano ancora: ${miss.map(x => x[1].toLowerCase()).join(', ')}.</p>` : ''}</section>`;
}

/* ---------- studio: gli scenari ---------- */
function vScenes() {
  const all = Object.values(S.docs.scene).sort((a, b) => b.created_at.localeCompare(a.created_at));
  view.innerHTML = `<h1>Scenari</h1><p class="soft">I tuoi scenari fissi: li scegli quando crei una foto o un video, così lo sfondo resta sempre lo stesso.</p>
  <div class="film">${shot('newScene', '', '<span class="fill">Crea uno scenario</span>', 'Nuovo', '', false, 'new')}${all.map(d => shot('go', '#scenario-' + d.id, d.data.image ? media(d.data.image) : '<span class="fill">Da creare</span>', d.data.name || 'Senza nome', d.data.ok ? 'Pronto' : 'In costruzione', d.data.ok)).join('')}</div>`;
}
/* Le foto del posto, in ordine: la prima è quella di riferimento. (Gli scenari vecchi avevano le foto divise per parete.) */
const picsOf = c => c.pics || [...new Set([c.image, ...Object.values(c.views || {}), ...(c.extra || []), ...(c.more || [])].filter(Boolean))];
function setPics(id, l) { const c = D('scene', id); c.pics = [...new Set(l)]; c.image = c.pics[0] || null; for (const k of ['views', 'extra', 'more']) delete c[k]; if (!c.image) c.ok = false; save('scene', id); }
/* Si manda un solo lato: con due angoli diversi il motore li fonde in una stanza che non esiste */
const placeOf = (p, c) => { const l = picsOf(p); return [c.place, ...(c.places || [])].find(x => l.includes(x)) || l[0]; };
function vScene(id) {
  const c = D('scene', id); if (!c) return go('#studio');
  const pics = picsOf(c), jobs = jobsOf('scene', id), wide = c.aspect === '16:9', fresh = jobs.filter(j => running(j) || j.status === 'failed' || j.results.some(p => !pics.includes(p)));
  view.innerHTML = `<a href="#studio" class="back">Tutti gli scenari</a><h1>${esc(c.name || 'Nuovo scenario')}</h1><p class="soft">${c.ok ? 'Pronto da usare.' : 'Ogni modifica si salva da sola.'}</p>
  <div class="steps">${[['c-desc', 'Descrizione', c.desc], ['c-pics', 'Foto', pics.length], ['c-name', 'Nome', c.ok]].map(([a, t, ok]) => `<a href="#" data-act="jump" data-arg="${a}" class="${ok ? 'ok' : ''}">${t}</a>`).join('')}</div>
  <section id="c-desc"><header><h2>Descrivilo</h2></header><label for="sdesc">Com'è fatto</label><textarea id="sdesc" data-f="desc" placeholder="Studio con parete color sabbia, pavimento in cemento chiaro, una sedia di legno a sinistra, luce morbida da una grande finestra">${esc(c.desc)}</textarea>${helpRow(c)}
    <label>Formato</label>${seg('aspect', [['9:16', 'Verticale'], ['16:9', 'Orizzontale']], c.aspect || '9:16')}</section>
  <section id="c-pics"><header><h2>Foto dello scenario</h2>${pics.length ? `<span class="soft small">${pics.length}</span>` : ''}</header><p class="soft small">Aggiungi quante foto vuoi dello stesso posto, da più lati: più ne vede il motore, meno si inventa. Puoi allegarle o farle creare.</p>
    ${pics.length || fresh.length ? `<div class="film ${wide ? 'wideph' : ''}">${pics.map((p, i) => shot('pic', p, media(p), '', i ? '' : 'Principale', true)).join('')}${fresh.map(j => running(j) || j.status === 'failed' ? jobShot(j) : j.results.filter(p => !pics.includes(p)).map(p => shot('pic', p, media(p), '', 'Nuova: tocca per usarla')).join('')).join('')}</div>` : ''}
    <div class="row"><button class="${pics.length ? 'alt' : 'go'}" data-act="addPics">Aggiungi foto</button></div><input type="file" id="gfile" accept="image/*" multiple hidden>
    <h3>${pics.length ? 'Crea un\'altra foto dello stesso posto' : 'Oppure falla creare'}</h3>
    ${pics.length ? `<label for="shotText">Cosa si deve vedere</label><textarea id="shotText" data-f="shotText" style="min-height:80px" placeholder="L'angolo opposto, con una scrivania e due microfoni. Stessa finestra e stesso pavimento.">${esc(c.shotText)}</textarea><div class="row" style="margin:12px 0"><button class="alt" data-act="helpShot" ${S.keys.claude ? '' : 'disabled'}>Scrivilo con Claude</button></div>` : '<p class="soft small">Parte dalla descrizione qui sopra.</p>'}
    <div class="row"><button class="go" data-act="makePic" ${S.keys.higgsfield || S.keys.openai ? '' : 'disabled'}>Crea con Higgsfield</button>${nano('makePic')}<button class="alt" data-act="gpt" data-arg="proposta">Crea con ChatGPT</button></div></section>
  <section id="c-name"><header><h2>Salva con un nome</h2></header><label for="sname">Nome dello scenario</label><input id="sname" data-f="name" value="${esc(c.name)}" maxlength="40" placeholder="Atelier chiaro">
    <div class="row" style="margin-top:14px"><button data-act="confirmScene">${c.ok ? 'Riapri la costruzione' : 'Conferma scenario'}</button><button class="text danger" data-act="delete" data-arg="scene">Elimina</button></div></section>`;
}
const EMPTY = "Ambiente vuoto: nessuna persona, nessun manichino, nessun capo d'abbigliamento. Fotografia realistica ad altezza degli occhi, inquadratura ampia con il pavimento visibile, spazio libero al centro per una persona in piedi a figura intera. Materiali veri, luce credibile.";
/* Senza foto si parte dalla descrizione; se ci sono già foto, si crea un'altra vista dello stesso posto */
function sceneJob(c) {
  const t = (c.desc || '').trim(), refs = picsOf(c).slice(0, 4), want = (c.shotText || '').trim();
  if (!refs.length) { if (!t) { toast('Descrivi prima lo scenario.'); return null; } return { ...jobBase('image'), refs: [], aspect: c.aspect || '9:16', prompt: `${t} ${EMPTY}` }; }
  if (!want) { toast('Scrivi cosa si deve vedere nella nuova foto.'); $('#shotText')?.focus(); return null; }
  return { ...jobBase('image'), refs, aspect: c.aspect || '9:16', prompt: `Una nuova foto dello stesso identico posto mostrato nelle immagini di riferimento, come se fosse scattata nello stesso momento: stesso pavimento, stesse pareti, stesso soffitto, stesse finestre e tende, stessi materiali e colori, stessa luce. Cosa si deve vedere: ${want} Non copiare l'inquadratura di riferimento e non ripetere insegne o arredi che da questo punto non si vedono.${t ? ` Descrizione generale del posto: ${t}` : ''} ${EMPTY}` };
}

/* ---------- crea ---------- */
function vCreateList() {
  const all = Object.values(S.docs.content).sort((a, b) => b.created_at.localeCompare(a.created_at));
  view.innerHTML = `<h1>Crea contenuto</h1><p class="soft">Scegli personaggio, scenario e prodotti, poi descrivi la scena.</p><button class="go" data-act="newContent">Nuovo contenuto</button>
  <div class="film">${all.map(d => { const j = jobsOf('content', d.id).find(x => x.results.length), n = (d.data.items || []).map(i => D('item', i)?.name).filter(Boolean).join(', '); return shot('go', '#contenuto-' + d.id, j ? media(j.results[0]) : '<span class="fill">Bozza</span>', n || d.data.desc || 'Bozza', D('character', d.data.character)?.name || ''); }).join('') || '<p>Ancora nessun contenuto.</p>'}</div>`;
}
function vContent(id) {
  const c = D('content', id); if (!c) return go('#crea');
  const chars = Object.values(S.docs.character).filter(d => d.data.face).sort((a, b) => !!b.data.ok - !!a.data.ok), items = Object.values(S.docs.item).filter(d => d.data.photos?.length), video = c.type === 'video', ch = D('character', c.character), sc = c.scene && D('scene', c.scene)?.image, used = ch ? refKeys(c, ch) : [], jobs = jobsOf('content', id).filter(j => j.type === c.type), std = stdOf(c), ready = c.character && c.items?.length && (std.length || (c.desc || '').trim());
  view.innerHTML = `<a href="#crea" class="back">Tutti i contenuti</a><h1>Nuovo contenuto</h1>
  <section><header><h2>Chi</h2></header><div class="list">${chars.map(d => `<button class="pick" data-act="pickChar" data-arg="${d.id}" aria-pressed="${c.character === d.id}"><img src="${esc(S.urls[d.data.face])}" alt=""><span><b>${esc(d.data.name || 'Senza nome')}</b>${d.data.ok ? 'Pronto' : 'In costruzione'}${d.data.voice ? ', con voce' : ''}</span></button>`).join('') || '<p>Serve prima un personaggio con un volto scelto.</p><a class="button alt" href="#personaggi">Vai ai personaggi</a>'}</div></section>
  <section><header><h2>Dove</h2></header><div class="list"><button class="pick" data-act="pickScene" data-arg="" aria-pressed="${!sc}"><span><b>Sfondo creato dall'AI</b>Ogni volta diverso, segue la tua descrizione della scena</span></button>${Object.values(S.docs.scene).filter(d => d.data.image).map(d => `<button class="pick" data-act="pickScene" data-arg="${d.id}" aria-pressed="${c.scene === d.id}"><img src="${esc(S.urls[d.data.image])}" alt=""><span><b>${esc(d.data.name || 'Senza nome')}</b>${d.data.ok ? 'Pronto' : 'In costruzione'}, sempre lo stesso sfondo</span></button>`).join('')}</div>${sc && picsOf(D('scene', c.scene)).length > 1 ? `<label>Cosa si vede alle spalle</label><p class="soft small">Scegli il lato della stanza inquadrato: il motore riproduce solo quello, senza mescolare gli altri.</p><div class="film sides">${picsOf(D('scene', c.scene)).map(p => shot('pickPlace', p, media(p), '', '', p === placeOf(D('scene', c.scene), c))).join('')}</div>` : ''}<button class="alt" data-act="newScene">Crea uno scenario</button></section>
  <section><header><h2>Con cosa</h2></header><div class="list">${items.map(d => `<button class="pick" data-act="pickItem" data-arg="${d.id}" aria-pressed="${!!c.items?.includes(d.id)}"><img src="${esc(S.urls[itMain(d.data)])}" alt=""><span><b>${esc(d.data.name || 'Senza nome')}</b>${itMissing(d.data).length ? 'Mancano: ' + itMissing(d.data).map(x => x[1].toLowerCase()).join(', ') : esc(d.data.cat || '')}</span></button>`).join('')}</div><button class="alt" data-act="newItem">Aggiungi un prodotto</button></section>
  <section><header><h2>Che contenuto</h2></header>
    ${seg('type', [['image', 'Foto'], ['video', 'Video']], c.type)}
    <div class="two"><div><label for="asp">Formato</label><select id="asp" data-f="aspect">${opt([['9:16', 'Verticale (Reel)'], ['3:4', 'Ritratto'], ['1:1', 'Quadrato'], ['16:9', 'Orizzontale']], c.aspect)}</select></div>
    ${video ? `<div><label for="dur">Durata</label><select id="dur" data-f="duration" data-num>${opt([4, 5, 6, 8, 10, 12, 15, 20, 30].map(n => [String(n), n + ' secondi']), String(c.duration || 5))}</select></div>` : ''}</div>
    ${video ? `<label>Qualità</label>${seg('tier', [['bozza', 'Bozza'], ['finale', '720p'], ['full', '1080p']], c.tier || 'bozza')}` : ''}
    <label for="desc">Descrivi la scena</label><textarea id="desc" data-f="desc" placeholder="${video ? 'Prende la giacca dalla sedia, la porta sulle spalle e si gira verso lo specchio' : 'In piedi vicino alla finestra, luce del mattino, mano in tasca'}">${esc(c.desc)}</textarea>
    ${helpRow(c)}
    ${video ? '' : `<label>Foto standard dell'indossato</label><p class="soft small">Per ecommerce e social: scegline una o più, ognuna diventa una foto.${std.length ? ' La descrizione qui sopra ora è facoltativa e vale per tutte: per esempio, con cosa abbinare il prodotto.' : ''}</p><div class="list">${STD.map(([k, t, how]) => `<button class="pick" data-act="pickStd" data-arg="${k}" aria-pressed="${std.some(x => x[0] === k)}"><span><b>${t}</b>${how}</span></button>`).join('')}</div>`}
    ${video ? `<label for="speech">Cosa dice (facoltativo)</label><textarea id="speech" data-f="speech" maxlength="600" style="min-height:70px" placeholder="Guarda come cade bene questa giacca.">${esc(c.speech)}</textarea>
      ${!ch ? '' : ch.voice ? `<p class="small soft">Parla con la voce scelta per ${esc(ch.name || 'il personaggio')}. La ascolti prima di confermare il video.</p>` : `<p class="small soft">${esc(ch.name || 'Questo personaggio')} non ha ancora una voce: <a href="#personaggio-${c.character}">sceglila in Personaggio</a>.</p>`}` : ''}
  </section>
  ${std.length ? '' : `<section class="${ready ? '' : 'off'}"><header><h2>Revisione</h2></header>${keyNote('claude')}
    <p class="soft small">Prima di spendere, controlliamo il prompt e scegli tra tre varianti.</p>
    <button data-act="review" ${ready && S.keys.claude ? '' : 'disabled'}>${c.review ? 'Rifai la revisione' : 'Rivedi il prompt'}</button>
    ${c.review ? `<div class="note"><b>${esc(c.review.sintesi)}</b>${c.review.problemi?.length ? `<ul>${c.review.problemi.map(p => `<li>${esc(p.testo)} <span class="soft">${esc(p.rimedio)}</span></li>`).join('')}</ul>` : ''}</div>
      <div class="list">${c.review.varianti.map((v, i) => `<button class="pick" data-act="variant" data-arg="${i}" aria-pressed="${c.variant === i}"><span><b>${esc(v.nome)}</b>${esc(v.differenza)}</span></button>`).join('')}</div>` : ''}
    <label for="final">Prompt che verrà usato</label><textarea id="final" data-f="final" placeholder="Scegli una variante, oppure scrivi qui">${esc(c.final)}</textarea>
    <button class="text" data-act="useMine">Usa la mia descrizione così com'è</button>
  </section>`}
  <section class="${ready ? '' : 'off'}"><header><h2>Genera</h2></header>${std.length ? `<p class="soft small">${std.length === 1 ? 'Una foto' : std.length + ' foto'}: ${std.map(x => x[1].toLowerCase()).join(', ')}. Per ognuna invio le immagini adatte di personaggio e prodotti.</p>` : ch && !video ? `<p class="soft small">Immagini del personaggio che verranno inviate${c.refs ? ', scelte da te' : ', scelte in base alla scena'}. Tocca per cambiarle: di solito ne bastano 3 o 4.</p>
    <div class="chips">${VIEWS.filter(([k]) => ch.views?.[k] || k === 'primo_piano').map(([k, t]) => `<button class="alt" data-act="pickRef" data-arg="${k}" aria-pressed="${used.includes(k)}">${t}</button>`).join('')}</div><div class="row" style="margin-bottom:14px">${c.refs ? '<button class="text" data-act="autoRefs">Torna alla scelta automatica</button>' : ''}</div>` : ''}<button class="wide go" data-act="launch" ${ready && (S.keys.higgsfield || (S.keys.openai && !video)) ? '' : 'disabled'}>Crea con Higgsfield</button>
    ${video ? '' : `<div style="margin-top:10px">${nano('launch', '', ready, 'Crea', 'wide')}</div><button class="alt wide" style="margin-top:10px" data-act="gpt" data-arg="${std.length ? 'std-' + std[0][0] : 'risultato'}" ${ready ? '' : 'disabled'}>Crea con ChatGPT</button>`}
    ${jobs.length ? `<div class="film">${jobs.map(j => jobShot(j)).join('')}</div>` : ''}
    <div class="row" style="margin-top:12px"><button class="alt" data-act="dupContent">Duplica per cambiare qualcosa</button><button class="text danger" data-act="delete" data-arg="content">Elimina</button></div></section>`;
}
function vGallery() {
  const j = Object.values(S.jobs).filter(x => x.target_kind === 'content' && x.slot !== 'eliminato' && (x.results.length || running(x))).sort((a, b) => b.created_at.localeCompare(a.created_at));
  view.innerHTML = `<h1>Galleria</h1><p class="soft">Lo spazio è limitato: scarica i video che ti servono ed elimina quelli vecchi.</p><div class="film">${j.map(x => jobShot(x)).join('') || '<p>Qui trovi le foto e i video generati.</p>'}</div>`;
}

/* ---------- conti ---------- */
const monthOf = d => new Date(d).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }).slice(0, 7);
const monthName = m => { const t = new Date(m + '-15').toLocaleDateString('it-IT', { month: 'long', year: 'numeric' }); return t[0].toUpperCase() + t.slice(1); };
const money = n => (n && n < .1 ? n.toFixed(3) : n.toFixed(2)).replace('.', ',') + ' $';
/* A cosa è servita ogni spesa */
function costInfo(x) {
  const t = x.target_kind, name = D(t, x.target_id)?.name, view = VIEWS.find(v => v[0] === x.slot)?.[1];
  if (x.type === 'review') return { group: 'Testi e controlli con Claude', what: { controllo: 'Controllo delle immagini', revisione: 'Revisione del prompt', 'aiuto voce': 'Descrizione della voce', scheda: 'Scheda prodotto', etichetta: 'Lettura dell\'etichetta', aiuto: 'Descrizione scritta insieme' }[x.slot] || (t === 'content' ? 'Testo o revisione del contenuto' : 'Testo o controllo'), name };
  if (t === 'character') return { group: 'Personaggi', what: x.slot === 'proposta' ? 'Proposta di volto' : view || 'Immagine del personaggio', name };
  if (t === 'scene') return { group: 'Scenari', what: 'Foto dello scenario', name };
  if (t === 'item') return { group: 'Foto dei prodotti', what: 'Foto ottimizzata', name };
  const its = (D('content', x.target_id)?.items || []).map(i => D('item', i)?.name).filter(Boolean).join(', ');
  return x.type === 'video' ? { group: 'Video', what: `Video di ${x.duration || '?'} secondi${x.resolution ? ', ' + x.resolution : ''}`, name: its } : { group: 'Foto con i prodotti', what: 'Foto', name: its };
}
const SERVICE = { higgsfield: 'Higgsfield', claude: 'Claude', openai: 'OpenAI', google: 'Google Gemini', elevenlabs: 'ElevenLabs' };
/* Canone ElevenLabs del mese: 1 $ il primo mese, poi 6 $; si può correggere */
const EL_START = '2026-12', elFee = m => set().elFees?.[m] ?? (m < EL_START ? 0 : m === EL_START ? 1 : 6);
/* Higgsfield e Claude non fanno leggere il saldo: si parte da quello letto sul sito e si tolgono le spese fatte dopo */
const balanceOf = k => set().balances?.[k] || (k === 'higgsfield' ? { usd: 5, at: '2026-12-27T10:30:00Z' } : null);
function leftOf(k) { const b = balanceOf(k); return b ? { ...b, left: b.usd - S.costs.rows.filter(x => x.provider === k && x.created_at > b.at).reduce((t, x) => t + x.cost_usd, 0) } : null; }
let costMonth = null, costAll = false;
function vCosts() {
  const C = S.costs; if (!C) return '<p class="soft">Leggo le spese…</p>'; if (C.error) return `<p class="err">${esc(C.error)}</p>`;
  const paid = C.rows.filter(x => x.cost_usd > 0), now = monthOf(new Date()), months = [...new Set([now, ...paid.map(x => monthOf(x.created_at))])], m = months.includes(costMonth) ? costMonth : now, gen = paid.filter(x => monthOf(x.created_at) === m).map(x => ({ ...x, ...costInfo(x) })), fee = elFee(m), rows = fee ? [...gen, { provider: 'elevenlabs', model: 'Abbonamento', cost_usd: fee, group: 'Voce', what: 'Abbonamento ElevenLabs', fee: true }] : gen, tot = rows.reduce((t, x) => t + x.cost_usd, 0), used = gen.reduce((t, x) => t + x.cost_usd, 0), cap = set().cap ?? 60;
  const sum = f => Object.entries(rows.reduce((o, x) => { const g = o[f(x)] ||= { n: 0, usd: 0 }; g.n++; g.usd += x.cost_usd; return o; }, {})).sort((a, b) => b[1].usd - a[1].usd);
  const bars = l => l.map(([k, g]) => `<div class="cost"><div><b>${esc(k)}</b><span>${money(g.usd)}</span></div><div class="meter"><i style="width:${tot ? Math.max(2, g.usd / tot * 100) : 0}%"></i></div><small class="soft">${g.n} ${g.n === 1 ? 'volta' : 'volte'}, ${tot ? Math.round(g.usd / tot * 100) : 0}% del totale</small></div>`).join('');
  const show = costAll ? gen : gen.slice(0, 15), days = {}; show.forEach(x => (days[new Date(x.created_at).toLocaleDateString('it-IT', { timeZone: 'Europe/Rome', weekday: 'long', day: 'numeric', month: 'long' })] ||= []).push(x));
  const by = k => rows.filter(x => x.provider === k).reduce((t, x) => t + x.cost_usd, 0), v = C.voice, day = d => new Date(d).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' });
  const card = (k, site) => { const l = leftOf(k); return `<div class="note plan"><div><b>${SERVICE[k]}</b><span>speso ${money(by(k))}</span></div><div class="left ${l && l.left < 1 ? 'err' : ''}">${l ? money(Math.max(0, l.left)) : 'Da impostare'}</div><small class="soft">${l ? `rimasti, calcolati dal saldo di ${money(l.usd)} del ${day(l.at)}` : 'Scrivi il saldo che leggi sul sito: da lì l\'app toglie ogni spesa.'}</small>
    <details${l ? '' : ' open'}><summary>Aggiorna il saldo</summary><label for="bal-${k}">Saldo letto sul sito, in dollari</label><input id="bal-${k}" data-bal="${k}" inputmode="decimal" placeholder="5,00"><p class="small" style="margin:8px 0 0"><a href="${site}" target="_blank" rel="noopener">Apri la pagina del saldo</a></p></details></div>`; };
  return `${months.length > 1 ? `<label for="cmonth">Mese</label><select id="cmonth">${opt(months.map(x => [x, monthName(x)]), m)}</select>` : ''}
    <section><header><h2>Totale di ${monthName(m).toLowerCase()}</h2></header><div class="big">${tot.toFixed(2).replace('.', ',')} $</div><p class="small soft" style="margin-top:10px">Comprende immagini, video, testi di Claude e abbonamento ElevenLabs. IVA esclusa.</p></section>
    <section><header><h2>Quanto ti resta</h2></header><div class="list">${card('higgsfield', 'https://open.higgsfield.ai/billing')}${card('claude', 'https://platform.claude.com/settings/billing')}${S.keys.google ? card('google', 'https://aistudio.google.com/billing') : ''}
      <div class="note plan"><div><b>ElevenLabs${v?.tier ? ', ' + esc(v.tier[0].toUpperCase() + v.tier.slice(1)) : ''}</b><span>speso ${money(fee)}</span></div>${v ? `<div class="left ${v.limit - v.used < 1500 ? 'err' : ''}">${(v.limit - v.used).toLocaleString('it-IT', { useGrouping: 'always' })} crediti</div><small class="soft">rimasti su ${v.limit.toLocaleString('it-IT', { useGrouping: 'always' })}${v.reset ? `, si rinnovano il ${day(v.reset * 1000)}` : ''}${v.next != null ? `. Prossimo addebito ${v.next.toFixed(2).replace('.', ',')} ${v.currency === 'usd' ? '$' : esc(v.currency.toUpperCase())}` : ''}</small>` : '<div class="left">Da collegare</div><small class="soft">Per leggere i crediti rimasti attiva sulla chiave di ElevenLabs il permesso di lettura dell\'utente (User).</small>'}
      <details><summary>Correggi il canone del mese</summary><label for="elfee">Pagato in ${monthName(m).toLowerCase()}, in dollari</label><input id="elfee" data-fee="${m}" inputmode="decimal" value="${String(fee).replace('.', ',')}"></details></div></div>
      ${m === now ? `<p class="small soft">Tetto che ti sei dato per generazioni e testi: ${money(used)} su ${money(cap)}, restano ${money(Math.max(0, cap - used))}.</p>` : ''}</section>
    <section><header><h2>Come li hai spesi</h2></header>${rows.length ? `${bars(sum(x => x.group))}<h3>Ogni spesa</h3>${fee ? `<div class="line"><span><b>Abbonamento ElevenLabs</b><small class="soft">Canone di ${monthName(m).toLowerCase()}</small></span><span>${money(fee)}</span></div>` : ''}${Object.entries(days).map(([d, l]) => `<p class="day">${d}<span>${money(l.reduce((t, x) => t + x.cost_usd, 0))}</span></p>${l.map(x => `<div class="line"><span><b>${esc(x.what)}</b>${x.name ? ' ' + esc(x.name) : ''}<small class="soft">${new Date(x.created_at).toLocaleTimeString('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit' })}, ${esc(x.provider === 'claude' ? 'Claude' : nameOf(x.provider === 'openai' ? 'openai' : x.model))}${x.cost_exact === false ? ', stima' : ''}</small></span><span>${money(x.cost_usd)}</span></div>`).join('')}`).join('')}
    ${gen.length > 15 ? `<button class="alt" data-act="moreCosts" style="margin-top:14px">${costAll ? 'Mostra solo le ultime' : `Mostra tutte (${gen.length})`}</button>` : ''}` : '<p class="soft">Nessuna spesa in questo mese.</p>'}</section>`;
}
async function loadCosts() { try { S.costs = await api('costs'); } catch (e) { S.costs = { error: e.message }; } if (cur.kind === 'settings') { const b = $('#costs'); if (b) b.innerHTML = vCosts(); } }
function vSettings() {
  const s = set(), cap = s.cap ?? 60, list = s.engines || [], ok = t => list.filter(e => e.type === t && e.ok).map(e => [e.id, `${e.name}${e.usd ? ` (${usd(t === 'video' ? e.usd / 5 : e.usd)}${t === 'video' ? ' al secondo' : ''})` : ''}`]);
  const sel = (f, label, t, tier) => { const cur = engine(t, tier), o = ok(t); if (t === 'image' && S.keys.openai) o.push(['openai', 'GPT Image, chiave OpenAI']); if (cur && !o.some(x => x[0] === cur)) o.push([cur, nameOf(cur) + ' (da verificare)']); return `<label for="${f}">${label}</label><select id="${f}" data-f="${f}">${opt(o, cur)}</select>`; };
  const K = [['higgsfield', 'Higgsfield', 'immagini e video', 'HF_API_KEY', 'https://open.higgsfield.ai/api-keys'], ['elevenlabs', 'ElevenLabs', 'voce', 'ELEVENLABS_API_KEY', 'https://elevenlabs.io/app/settings/api-keys'], ['claude', 'Claude', 'aiuto e revisione dei prompt', 'ANTHROPIC_API_KEY', 'https://platform.claude.com/settings/keys'], ['google', 'Google Gemini', 'immagini con Nano Banana', 'GEMINI_API_KEY', 'https://aistudio.google.com/api-keys'], ['shopify', 'Shopify', 'invio di foto e video al negozio'], ['openai', 'OpenAI', 'facoltativo, immagini a consumo (per il tuo abbonamento basta il pulsante Crea con ChatGPT)', 'OPENAI_API_KEY', 'https://platform.openai.com/api-keys']];
  view.innerHTML = `<h1>Conti</h1>
  <div id="costs">${vCosts()}</div>
  <section><header><h2>Tetto mensile</h2></header><p class="small soft">Prima di superarlo l'app ti avvisa. Vale per immagini, video e testi, non per l'abbonamento della voce.</p><label for="cap">Tetto in dollari</label><input id="cap" type="number" inputmode="decimal" min="0" max="5000" data-f="cap" data-num value="${esc(cap)}"></section>
  <section><header><h2>Collegamenti</h2></header><div class="list">${K.map(([k, n, w, v, u]) => `<div class="note"><b>${n}</b>, ${w}: ${S.keys[k] ? 'collegato' : k === 'openai' || k === 'shopify' ? 'non collegato' : '<b class="err">manca</b>'}${S.keys[k] ? '' : k === 'shopify' ? '<br><button class="alt" style="margin-top:10px" data-act="shopHow">Come si collega</button>' : `<br><span class="small">Crea la chiave su <a href="${u}" rel="noopener" target="_blank">${u.split('/')[2]}</a> e salvala in Supabase con il nome <code>${v}</code></span>`}</div>`).join('')}</div>
    <a class="button alt" href="https://supabase.com/dashboard/project/rjvuhvrjibeutjmfccnz/functions/secrets" target="_blank" rel="noopener">Apri i Secrets di Supabase</a></section>
  <section><header><h2>Motori</h2></header><p class="soft small">La verifica chiede a Higgsfield quali modelli puoi usare e a che prezzo. È gratuita.</p>
    <button class="alt" data-act="engines" ${S.keys.higgsfield ? '' : 'disabled'}>Verifica motori</button>
    ${sel('imageEngine', 'Immagini', 'image')}${sel('draftEngine', 'Video in bozza', 'video', 'bozza')}${sel('finalEngine', 'Video finale', 'video', 'finale')}
    <details><summary>Aggiungi un modello</summary><p class="small soft">Copia l'ID dalla pagina del modello su open.higgsfield.ai: deve accettare immagini di riferimento.</p><label for="xid">ID del modello</label><input id="xid" placeholder="azienda/modello" autocapitalize="off" autocomplete="off"><div class="row" style="margin-top:10px"><button class="alt" data-act="addModel" data-arg="image">Per immagini</button><button class="alt" data-act="addModel" data-arg="video">Per video</button></div></details></section>
  <section><button class="text" data-act="logout">Esci da questo telefono</button></section>`;
}
function vLock(msg) {
  $('#tabs').hidden = true;
  view.innerHTML = `<div class="set lock">${SCENE}<span class="brand">Model Studio</span><form id="lock"><label for="code">Codice di accesso</label><input id="code" type="password" autocomplete="current-password" required><p class="err small" role="alert">${esc(msg || '')}</p><button class="wide go">Entra</button></form></div>`;
}

/* ---------- invio al negozio Shopify ---------- */
let P = null, shopT;
const SHOP_MODES = [['existing', 'Prodotto esistente'], ['new', 'Prodotto nuovo'], ['file', 'Solo tra i file']];
const shopItems = id => jobsOf('content', id).flatMap(j => j.results.map(p => [j, p]));
const shopKinds = () => { const v = P.pick.filter(x => /mp4$/.test(x)).length, f = P.pick.length - v; return [f && (f === 1 ? '1 foto' : f + ' foto'), v && (v === 1 ? '1 video' : v + ' video')].filter(Boolean).join(' e '); };
function shopSheet() {
  const all = shopItems(P.content), chip = (act, list, val) => `<div class="chips">${list.map(([v, t]) => `<button class="alt" data-act="${act}" data-arg="${v}" aria-pressed="${v === val}">${t}</button>`).join('')}</div>`;
  open(`<h2>Manda su Shopify</h2>${all.length > 1 ? '<label>Cosa mandare</label>' : ''}<div class="film thumbs">${all.map(([j, p]) => shot('shopPick', j.id + '|' + p, media(p), '', (j.params.shopify || []).some(x => x.path === p) ? 'già mandato' : '', P.pick.includes(j.id + '|' + p))).join('')}</div>
    <label>Dove</label>${chip('shopMode', SHOP_MODES, P.mode)}
    ${P.mode === 'existing' ? `<label for="shopq">Cerca il prodotto</label><input id="shopq" type="search" autocomplete="off" placeholder="Nome del prodotto" value="${esc(P.q)}"><div class="list" id="shoplist" style="margin-top:12px">${shopList()}</div>`
      : P.mode === 'new' ? `<label for="shoptitle">Nome del prodotto</label><input id="shoptitle" maxlength="200" value="${esc(P.title)}"><label>In quale versione del sito</label>${chip('shopVersion', [['', 'Tutte e due'], ['standard', 'Standard'], ['night', 'Night']], P.version)}<p class="small soft">Nasce come bozza: Claude compila subito la scheda; quello che manca lo completi qui.</p>`
        : '<p class="small soft">Lo ritrovi su Shopify in Contenuti, File: serve per banner, pagine e home.</p>'}
    <label for="shopalt">Descrizione dell'immagine</label><input id="shopalt" maxlength="400" value="${esc(P.alt)}"><p class="small soft">La leggono Google e chi non vede le immagini.</p>
    <div class="row" style="margin-top:16px"><button class="go" data-act="shopSend">Vedi il riepilogo</button><button class="alt" data-act="close">Chiudi</button></div>`);
}
const SHOP_STATUS = { ACTIVE: 'online', DRAFT: 'bozza', UNLISTED: 'non in elenco' };
const shopList = () => P.error ? `<p class="err">${esc(P.error)}</p>` : !P.list ? '<p class="soft">Cerco nel negozio…</p>' : P.list.map(p => `<button class="pick" data-act="${P.card ? 'shopCard' : 'shopProduct'}" data-arg="${esc(p.id)}" aria-pressed="${P.product?.id === p.id}">${p.image ? `<img src="${esc(p.image + (p.image.includes('?') ? '&' : '?') + 'width=160')}" alt="">` : ''}<span><b>${esc(p.title)}</b>${SHOP_STATUS[p.status] || ''}${P.card ? (p.missing.length ? '. <em class="need" style="margin:0">Manca: ' + p.missing.join(', ') + '</em>' : ', completo') : `, ${p.media} tra foto e video`}</span></button>`).join('') || '<p class="soft">Nessun prodotto con questo nome.</p>';
async function shopSearch() {
  const me = P, q = P.q; P.error = null;
  try { const r = await api('shopify_products', { q }); if (P !== me || me.q !== q) return; me.list = r.list; } catch (e) { if (P !== me || me.q !== q) return; me.error = e.message; }
  const b = $('#shoplist'); if (b) b.innerHTML = shopList();
}
sheet.addEventListener('input', e => {
  if (!P) return; const v = e.target.value;
  if (e.target.id === 'shopq') { P.q = v; clearTimeout(shopT); shopT = setTimeout(shopSearch, 350); }
  if (e.target.id === 'shoptitle') P.title = v;
  if (e.target.id === 'shopalt') P.alt = v;
});

/* La scheda del prodotto su Shopify: si legge da lì, si salvano solo i campi cambiati. Le modifiche non salvate restano su questo dispositivo. */
let F = null;
const CARD_F = ['title', 'text', 'comp', 'fit', 'care', 'made', 'type', 'category', 'price', 'sizes', 'qty', 'sku', 'cost', 'weight', 'hs', 'version', 'alts', 'seoTitle', 'seoDesc'];
const CARD_NAMES = { title: 'nome', text: 'descrizione', comp: 'composizione', fit: 'vestibilità', care: 'lavaggio', made: 'paese', type: 'tipo', category: 'categoria', price: 'prezzo', sizes: 'taglie', qty: 'quantità', sku: 'codice', cost: 'costo', weight: 'peso', hs: 'codice doganale', version: 'versione del sito', alts: 'testi delle foto', seoTitle: 'titolo Google', seoDesc: 'descrizione Google' };
const SIZE_SETS = ['XS, S, M, L, XL', '38, 40, 42, 44, 46, 48', '35, 36, 37, 38, 39, 40, 41'];
const COUNTRIES = (() => { const n = new Intl.DisplayNames(['it'], { type: 'region' }); return ['IT', ...['AL', 'BA', 'BD', 'BG', 'BR', 'CN', 'DE', 'EG', 'ES', 'ET', 'FR', 'GB', 'GR', 'HR', 'HU', 'ID', 'IN', 'JP', 'KH', 'KR', 'LK', 'LT', 'MA', 'MD', 'MG', 'MK', 'MM', 'MU', 'PE', 'PK', 'PL', 'PT', 'RO', 'RS', 'SI', 'SK', 'TH', 'TN', 'TR', 'TW', 'UA', 'US', 'VN'].sort((a, b) => n.of(a).localeCompare(n.of(b)))].map(c => [c, n.of(c)]); })();
const countryOpt = v => opt([['', 'Non indicato'], ...COUNTRIES, ...(v && !COUNTRIES.some(x => x[0] === v) ? [[v, v]] : [])], v);
const splitSizes = t => (t || '').split(/[,;\n]+/).map(x => x.trim()).filter(Boolean);
const priceText = n => n ? n.toFixed(2).replace('.', ',') : '';
const readPrice = t => { const x = String(t || '').replace(/[€\s]/g, ''); return /^\d{1,5}([.,]\d{1,2})?$/.test(x) ? +x.replace(',', '.') : NaN; };
const cardForm = c => ({ title: c.title, text: c.text, comp: c.comp, fit: c.fit, care: c.care, made: c.made, type: c.type, category: c.category, price: priceText(c.price), sizes: c.sizes.join(', '), qty: Object.fromEntries(Object.entries(c.qty).map(([k, q]) => [k, String(q)])), sku: c.sku, cost: priceText(c.cost), weight: c.weight ? String(c.weight) : '', hs: c.hs, version: c.version, alts: Object.fromEntries(c.media.map(m => [m.id, m.alt])), seoTitle: c.seoTitle, seoDesc: c.seoDesc });
const qtyKeys = () => { const l = splitSizes(F.v.sizes); return l.length ? l : ['']; };
const cardDiff = () => {
  const was = cardForm(F.card), v = F.v, goods = ['price', 'sizes', 'qty', 'sku', 'cost', 'weight', 'hs'], num = k => (v[k] || '').trim() === '' ? null : readPrice(v[k]);
  return CARD_F.filter(k => goods.includes(k) && !F.card.simple ? false
    : k === 'sizes' ? splitSizes(v.sizes).join('|') !== F.card.sizes.join('|')
      : k === 'price' ? num(k) !== null && num(k) !== F.card.price : k === 'cost' || k === 'weight' ? num(k) !== F.card[k]
        : k === 'qty' ? F.card.can.stock && qtyKeys().some(x => (v.qty[x] ?? '') !== (was.qty[x] ?? '')) : k === 'alts' ? Object.keys(was.alts).some(x => (v.alts[x] || '').trim() !== was.alts[x])
          : k === 'category' ? !!v.category && v.category.id !== was.category?.id : (v[k] || '').trim() !== (was[k] || '').trim());
};
const cardKeep = () => { const d = cardDiff(); store.set('card.' + F.card.id, d.length || F.notesTyped ? { v: Object.fromEntries(d.map(k => [k, F.v[k]])), notes: F.notesTyped ? F.notes : undefined, missing: F.missing, guess: F.guess } : null); };
/* Quello che l'articolo sa già (etichetta, prezzo, taglie) riempie i campi ancora vuoti */
const ITEM_F = ['comp', 'fit', 'care', 'made', 'price', 'cost', 'sizes', 'sku'];
const itemFill = () => { const it = F.item && D('item', F.item); if (!it) return; ITEM_F.forEach(k => { if (!(F.v[k] || '').trim() && (it[k] || '').trim() && !(k === 'price' && F.card.mixed)) F.v[k] = it[k].trim(); }); };
const itemBack = () => { const it = F.item && D('item', F.item); if (!it) return; ITEM_F.forEach(k => { if ((F.v[k] || '').trim()) it[k] = F.v[k].trim(); }); save('item', F.item); };
/* Prodotti del negozio in cui sono finite le foto di questo articolo */
function shopLinks(item) {
  const m = new Map();
  Object.values(S.docs.content).filter(d => d.data.items?.includes(item)).forEach(d => jobsOf('content', d.id).forEach(j => (j.params.shopify || []).forEach(x => { if (x.id && (!m.has(x.id) || m.get(x.id).at < x.at)) m.set(x.id, x); })));
  return [...m.values()].sort((a, b) => b.at.localeCompare(a.at));
}
const itemOf = product => Object.keys(S.docs.item).find(i => shopLinks(i).some(x => x.id === product));
const brandNote = it => it?.label?.brand && !/ginger/i.test(it.label.brand) ? `<p class="note small"><b class="err">Sull'etichetta c'è scritto ${esc(it.label.brand)}.</b> Non metterlo in vendita come Ginger Club finché non hai chiarito il marchio.</p>` : '';
function cardSheet(wait) {
  const c = F.card, v = F.v, it = F.item && D('item', F.item), g = k => F.guess?.includes(k) ? ' <em class="need">stima di Claude</em>' : '';
  const area = (id, k, label, max, h, ph = '') => `<label for="${id}">${label}</label><textarea id="${id}" data-card="${k}" maxlength="${max}" style="min-height:${h}px" placeholder="${ph}">${esc(v[k])}</textarea>`, inp = (id, k, label, max, ph = '', more = '') => `<label for="${id}">${label}</label><input id="${id}" data-card="${k}" maxlength="${max}" value="${esc(v[k])}" placeholder="${ph}" autocomplete="off" ${more}>`;
  const lack = [!c.media.length && 'foto', !v.text?.trim() && 'descrizione', !v.price?.trim() && !c.mixed && 'prezzo', !v.comp?.trim() && 'composizione'].filter(Boolean), advise = [!v.made && 'paese di produzione', !v.care?.trim() && 'lavaggio', c.simple && !splitSizes(v.sizes).length && 'taglie (se non è taglia unica)'].filter(Boolean);
  open(`<h2>Scheda prodotto</h2><p class="small soft" style="margin-top:6px">${c.status === 'ACTIVE' ? 'Prodotto online: quello che salvi si vede subito sul sito.' : 'Prodotto in bozza: sul sito non si vede ancora.'}</p>
    ${F.found ? '<div class="note"><p class="small" style="margin:0 0 10px">Ho ritrovato le modifiche che non avevi salvato.</p><button class="text" data-act="cardReset">Torna alla scheda di Shopify</button></div>' : ''}
    ${brandNote(it)}
    <div class="note"><b>${lack.length ? 'Manca: ' + lack.join(', ') : 'C\'è tutto l\'indispensabile'}</b>${advise.length ? `<p class="small" style="margin:4px 0 0">Utile anche: ${advise.join(', ')}.</p>` : ''}
      <div class="row" style="margin-top:12px"><button class="${v.text ? 'alt' : 'go'}" data-act="cardWrite" ${S.keys.claude && !wait ? '' : 'disabled'}>${wait ? 'Claude sta compilando…' : v.text ? 'Ricompila con Claude' : 'Compila con Claude'}</button>${F.before ? '<button class="text" data-act="cardUndo">Rimetti com\'era</button>' : ''}</div>
      <p class="small soft" style="margin:8px 0 0">Scrive descrizione, categoria, testi per Google e per le foto, codice, peso e codice doganale. Circa 5 centesimi.</p></div>
    ${F.missing?.length ? `<p class="note small"><b>Chi compra vorrebbe sapere anche:</b> ${esc(F.missing.join(', '))}.</p>` : ''}
    ${inp('cname', 'title', 'Nome', 200)}
    <label for="cnotes">Altro che Claude deve sapere</label><textarea id="cnotes" style="min-height:60px" maxlength="2000" placeholder="Occasione d'uso, dettagli che non si vedono in foto">${esc(F.notes)}</textarea>
    ${area('ctext', 'text', 'Descrizione', 8000, 190)}${c.rich ? '<p class="small soft">Su Shopify questa descrizione ha titoli, link o immagini: se la cambi qui, diventa testo semplice.</p>' : ''}
    <h3>Dati del capo</h3><p class="small soft">Compaiono da soli sotto la descrizione.</p>
    ${area('ccomp', 'comp', 'Composizione', 600, 60, 'Esterno: 70% lana, 30% poliestere. Fodera: 100% viscosa')}
    ${inp('cfit', 'fit', 'Vestibilità', 600, 'Morbida, veste regolare')}
    ${inp('ccare', 'care', 'Lavaggio', 600, 'Solo lavaggio a secco')}
    <label for="cmade">Prodotto in</label><select id="cmade" data-card="made">${countryOpt(v.made)}</select>
    <h3>Vendita</h3>
    ${c.simple ? `<div class="two"><div>${inp('cprice', 'price', 'Prezzo in euro', 10, c.mixed ? 'Diversi per taglia' : '189,00', 'inputmode="decimal"')}</div><div>${inp('ccost', 'cost', 'Quanto costa a te', 10, 'Non si vede sul sito', 'inputmode="decimal"')}</div></div><p class="small soft" id="cmargin">${marginText()}</p>
    ${inp('csizes', 'sizes', c.option === 'Taglia' ? 'Taglie, separate da una virgola' : esc(c.option) + ', separati da una virgola', 600, 'Vuoto se è taglia unica')}
    ${c.option === 'Taglia' ? `<div class="chips" style="margin-top:10px">${SIZE_SETS.map(t => `<button class="alt" data-act="cardSizes" data-arg="${t}">${t.split(', ')[0]} - ${t.split(', ').at(-1)}</button>`).join('')}</div>` : ''}
    <div id="cqty">${qtyHtml()}</div>
    ${inp('csku', 'sku', 'Codice del prodotto', 60, 'GC-CAPPOTTO-TILLY', 'autocapitalize="characters"')}<p class="small soft">A ogni taglia si aggiunge la sua, per esempio GC-TILLY-M.</p>` : '<p class="note small">Questo prodotto ha più opzioni, per esempio colore e taglia: prezzo, taglie e quantità si cambiano su Shopify.</p>'}
    <label>Versione del sito</label><div class="chips">${[['', 'Tutte e due'], ['standard', 'Standard'], ['night', 'Night']].map(([k, t]) => `<button class="alt" data-act="cardVersion" data-arg="${k}" aria-pressed="${v.version === k}">${t}</button>`).join('')}</div>
    ${inp('ctype', 'type', 'Tipo', 80, 'Cappotti')}
    <label>Categoria ufficiale di Shopify</label><p>${v.category ? esc(v.category.name) : '<span class="soft">La sceglie Claude. Serve per Google e per le tasse.</span>'}</p>
    ${c.simple ? `<details><summary>Spedizione e dogana</summary><div class="two"><div>${inp('cweight', 'weight', 'Peso in grammi' + g('weight'), 6, '1500', 'inputmode="numeric"')}</div><div>${inp('chs', 'hs', 'Codice doganale' + g('hs'), 13, '620220', 'inputmode="numeric"')}</div></div><p class="small soft">Il codice doganale serve solo per spedire fuori dall'Unione europea: fallo confermare a chi ti segue le spedizioni.</p></details>` : ''}
    <details><summary>Come appare su Google</summary>${inp('cseot', 'seoTitle', 'Titolo', 70)}${area('cseod', 'seoDesc', 'Descrizione', 320, 80)}</details>
    ${c.media.length ? `<details><summary>Testi delle foto</summary><p class="small soft">Li leggono Google e chi non vede le immagini.</p>${c.media.map((m, n) => `<div class="pick" style="margin-top:10px"><img src="${esc(m.url + (m.url.includes('?') ? '&' : '?') + 'width=160')}" alt=""><span><input data-alt="${esc(m.id)}" maxlength="400" value="${esc(v.alts[m.id])}" aria-label="Testo della foto ${n + 1}"></span></div>`).join('')}</details>` : ''}
    <div class="row" style="margin-top:18px"><button class="go" data-act="cardSave" ${wait ? 'disabled' : ''}>Salva su Shopify</button>${c.status !== 'ACTIVE' && c.can.publish ? `<button class="alt" data-act="cardPublish" ${wait ? 'disabled' : ''}>Metti online</button>` : ''}<a class="button alt" href="${esc(c.url)}" target="_blank" rel="noopener">Apri su Shopify</a><button class="alt" data-act="close">Chiudi</button></div>`);
}
const marginText = () => { const p = readPrice(F.v.price), k = readPrice(F.v.cost); return p > 0 && k > 0 ? `Senza IVA incassi ${priceText(p / 1.22)} €: ti restano ${(p / 1.22 - k).toFixed(2).replace('.', ',')} € prima di spedizione e altre spese.` : 'Se scrivi anche il costo ti dico quanto ti resta, tolta l\'IVA al 22%.'; };
const qtyHtml = () => !F.card.can.stock ? '<p class="small soft" style="margin-top:12px">Quantità: per gestirle da qui serve un permesso in più all\'app di Shopify. Finché non ci sono, il prodotto risulta sempre disponibile.</p>'
  : `<label>Pezzi disponibili</label><div class="chips">${qtyKeys().map(k => `<span style="width:86px"><input data-qty="${esc(k)}" inputmode="numeric" maxlength="5" value="${esc(F.v.qty[k] ?? '')}" placeholder="-" aria-label="Pezzi ${esc(k || 'disponibili')}"><small class="soft">${esc(k || 'taglia unica')}</small></span>`).join('')}</div><p class="small soft">Lascia vuoto per non contare i pezzi: il prodotto resta sempre disponibile.</p>`;
const cardTyped = e => {
  if (!F) return; const t = e.target;
  if (t.id === 'cnotes') { F.notes = t.value; F.notesTyped = true; } else if (t.dataset.card) { F.v[t.dataset.card] = t.value; F.guess = F.guess?.filter(k => k !== t.dataset.card); } else if ('qty' in t.dataset) F.v.qty = { ...F.v.qty, [t.dataset.qty]: t.value.replace(/\D/g, '') }; else if (t.dataset.alt) F.v.alts = { ...F.v.alts, [t.dataset.alt]: t.value }; else return;
  if (['cprice', 'ccost'].includes(t.id)) $('#cmargin').textContent = marginText();
  if (t.id === 'csizes') $('#cqty').innerHTML = qtyHtml();
  cardKeep();
};
sheet.addEventListener('input', cardTyped);
/* Legge la scheda, la completa con quello che si sa già e con Claude */
async function cardOpen(id) {
  const { card } = await api('shopify_card', { product: id }), kept = store.get('card.' + id), item = itemOf(id), it = item && D('item', item), base = cardForm(card);
  F = { card, item, v: { ...base, ...(kept?.v || {}), alts: { ...base.alts, ...(kept?.v?.alts || {}) } }, notes: kept?.notes ?? (it?.note || ''), notesTyped: kept?.notes != null, missing: kept?.missing, guess: kept?.guess, found: !!Object.keys(kept?.v || {}).length };
  itemFill();
}
async function cardCompile() {
  const me = F, it = me.item && D('item', me.item), v = me.v, facts = Object.fromEntries(['comp', 'fit', 'care', 'made'].map(k => [k, v[k]]));
  const r = await api('shopify_card_write', { id: uid(), target_id: me.item || 'negozio', product: me.card.id, title: v.title, text: v.text, notes: me.notes, facts, cat: it?.cat, refs: it ? itPhotos(it).map(x => x.orig).slice(0, 3) : [] });
  S.spent += r.usd; me.before = structuredClone(v); me.missing = r.missing; me.guess = [];
  Object.assign(v, { text: r.text, type: v.type.trim() || r.type, category: v.category || r.category, seoTitle: r.seoTitle, seoDesc: r.seoDesc, alts: { ...v.alts, ...r.alts } });
  if (me.card.simple) { for (const k of ['weight', 'hs']) if (!v[k] && r[k]) { v[k] = String(r[k]); me.guess.push(k); } if (!v.sku) v.sku = 'GC-' + v.title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); }
}
function cardChanges(d = cardDiff()) {
  const v = F.v, was = cardForm(F.card), n = k => (v[k] || '').trim() === '' ? null : readPrice(v[k]);
  const c = Object.fromEntries(d.map(k => [k, ['price', 'cost', 'weight'].includes(k) ? n(k) : k === 'sizes' ? splitSizes(v.sizes) : k === 'category' ? { id: v.category.id } : k === 'qty' ? Object.fromEntries(qtyKeys().map(x => [x, (v.qty[x] ?? '') === '' ? null : +v.qty[x]])) : k === 'alts' ? Object.fromEntries(Object.keys(was.alts).filter(x => (v.alts[x] || '').trim() !== was.alts[x]).map(x => [x, v.alts[x].trim()])) : v[k].trim()]));
  if ('price' in c && !(c.price > 0)) throw new Error('Scrivi il prezzo così: 189,00');
  if (c.cost !== undefined && c.cost !== null && !(c.cost > 0)) throw new Error('Scrivi il costo così: 45,00');
  if (c.weight !== undefined && c.weight !== null && !(c.weight > 0)) throw new Error('Scrivi il peso in grammi, per esempio 1500.');
  return c;
}
const cardStored = card => { itemBack(); F.card = card; F.v = cardForm(card); F.before = null; F.found = false; F.guess = null; store.set('card.' + card.id, null); };
const goLive = c => c.status !== 'DRAFT' ? '' : c.missing.length ? '<p class="small soft">Quando è completo lo metti online.</p>' : c.can.publish ? '' : '<p class="small soft">Per metterlo online apri il prodotto su Shopify, scegli lo stato <b>Attivo</b>, controlla che tra i canali ci sia <b>Negozio online</b> e salva.</p>';
const cardEnd = (title, text) => { const c = F.card; open(`<h2>${title}</h2><p style="margin-top:8px">${esc(text)}${c.missing.length ? ` <b>Manca ancora: ${c.missing.join(', ')}.</b>` : ''}</p>${brandNote(F.item && D('item', F.item))}${goLive(c)}<div class="row"><button class="${c.missing.length ? 'go' : 'alt'}" data-act="shopCard" data-arg="${esc(c.id)}">${c.missing.length ? 'Completa la scheda' : 'Rivedi la scheda'}</button>${c.status !== 'ACTIVE' && !c.missing.length && c.can.publish ? '<button class="go" data-act="cardPublish">Metti online</button>' : ''}<a class="button alt" href="${esc(c.url)}" target="_blank" rel="noopener">Apri su Shopify</a><button class="alt" data-act="close">Chiudi</button></div>`); };

/* L'etichetta cucita: si fotografa una volta e Claude ne ricava composizione, lavaggio e paese */
async function readLabel(id) {
  const c = D('item', id); if (!c.labels?.length || !S.keys.claude) return;
  toast('Claude legge l\'etichetta…');
  const r = await api('shopify_label', { id: uid(), target_id: id, refs: c.labels, title: c.name, cat: c.cat }); S.spent += r.usd;
  c.label = { brand: r.brand, size: r.size, doubt: r.doubt, comp: r.comp, care: r.care, made: r.made };
  for (const k of ['comp', 'care', 'made']) if (r[k]) c[k] = r[k];
  save('item', id, true); if (cur.id === id) route(); toast(r.comp ? 'Etichetta letta: controlla i dati.' : 'La composizione non si legge: prova con una foto più da vicino.');
}
async function addLabels(files) {
  const id = cur.id, c = D('item', id); let n = 0; if (!c) return;
  for (const f of files.slice(0, 4 - (c.labels?.length || 0))) {
    toast('Allego l\'etichetta…'); const blob = await shrink(f), u = await api('upload', { kind: 'item', id, ext: 'jpg' }), r = await fetch(u.url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
    if (!r.ok) throw new Error('Caricamento non riuscito: riprova.');
    (c.labels ||= []).push(u.path); n++; save('item', id, true); await loadUrls([u.path]);
  }
  if (cur.id === id) route(); if (n) await readLabel(id);
}
const shopSection = (id, c) => `<section><header><h2>Dati per il negozio</h2></header>
    <p class="soft small">Fotografa l'etichetta cucita: Claude legge composizione, lavaggio e paese. Con questi dati la scheda su Shopify si compila da sola.</p>
    ${c.labels?.length ? `<div class="film thumbs">${c.labels.map(p => shot('labelOff', p, media(p), '', 'Togli')).join('')}</div>` : ''}
    <div class="row"><button class="${c.labels?.length ? 'alt' : 'go'}" data-act="addLabel" ${(c.labels?.length || 0) > 3 ? 'disabled' : ''}>${c.labels?.length ? 'Aggiungi un\'altra foto' : 'Foto dell\'etichetta'}</button>${c.labels?.length ? `<button class="alt" data-act="labelAgain" ${S.keys.claude ? '' : 'disabled'}>Rileggi</button>` : ''}</div><input type="file" id="lfile" accept="image/*" multiple hidden>
    ${brandNote(c)}${c.label?.doubt ? `<p class="note small"><b>Da controllare:</b> ${esc(c.label.doubt)}</p>` : ''}
    <label for="icomp">Composizione</label><textarea id="icomp" data-f="comp" maxlength="600" style="min-height:60px" placeholder="Esterno: 70% lana, 30% poliestere. Fodera: 100% viscosa">${esc(c.comp)}</textarea><p class="small soft">Per vendere abbigliamento è obbligatoria, sull'etichetta e sul sito.</p>
    <label for="icare">Lavaggio</label><input id="icare" data-f="care" maxlength="600" value="${esc(c.care)}" placeholder="Solo lavaggio a secco">
    <label for="imade">Prodotto in</label><select id="imade" data-f="made">${countryOpt(c.made)}</select>
    <div class="two"><div><label for="iprice">Prezzo in euro</label><input id="iprice" data-f="price" inputmode="decimal" maxlength="10" value="${esc(c.price)}" placeholder="189,00"></div><div><label for="icost">Quanto costa a te</label><input id="icost" data-f="cost" inputmode="decimal" maxlength="10" value="${esc(c.cost)}" placeholder="Non si vede sul sito"></div></div>
    <label for="isizes">Taglie in vendita</label><input id="isizes" data-f="sizes" maxlength="600" value="${esc(c.sizes)}" placeholder="XS, S, M, L, XL">
    ${S.keys.shopify ? `<div class="row" style="margin-top:16px">${shopLinks(id).slice(0, 3).map(x => `<button class="go" data-act="shopCard" data-arg="${esc(x.id)}">Scheda di ${esc(x.title)}</button>`).join('') || '<button class="alt" data-act="shopCards">Schede del negozio</button>'}</div>${shopLinks(id).length ? '' : '<p class="small soft">Non è ancora su Shopify: crea una foto con questo prodotto, poi in Galleria premi Manda su Shopify.</p>'}` : ''}</section>`;

/* ---------- navigazione ---------- */
let cur = {};
function go(h) { if (location.hash === h) route(); else location.hash = h; }
function route() {
  const h = location.hash.slice(1) || 'personaggi', m = h.match(/^(personaggio|articolo|contenuto|scenario)-([0-9a-f-]{36})$/), same = cur.h === h;
  cur = { h, id: m?.[2], kind: m ? { personaggio: 'character', articolo: 'item', contenuto: 'content', scenario: 'scene' }[m[1]] : h === 'impostazioni' ? 'settings' : null };
  if (cur.kind === 'settings') { cur.id = 'main'; if (!same) loadCosts(); }
  ({ personaggi: vCharacters, merce: vItems, studio: vScenes, crea: vCreateList, galleria: vGallery, impostazioni: vSettings }[h] || (m && { personaggio: vCharacter, articolo: vItem, contenuto: vContent, scenario: vScene }[m[1]]) || vCharacters)(cur.id);
  const tab = m ? { personaggio: 'personaggi', articolo: 'merce', contenuto: 'crea', scenario: 'studio' }[m[1]] : h;
  document.querySelectorAll('#tabs a').forEach(a => a.hash === '#' + tab ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  if (!same) scrollTo(0, 0);
}
/* Ridisegna senza far perdere il punto in cui si sta scrivendo */
function refresh() {
  const a = document.activeElement, id = a?.id, typing = view.contains(a) && /INPUT|TEXTAREA/.test(a.tagName);
  if (typing) { a.addEventListener('blur', () => setTimeout(route, 200), { once: true }); return; }
  route(); if (id) document.getElementById(id)?.focus({ preventScroll: true });
}
addEventListener('hashchange', route);

/* ---------- finestre ---------- */
function open(html) { sheet.innerHTML = html; if (!sheet.open) sheet.showModal(); sheet.scrollTop = 0; }
const close = () => sheet.open && sheet.close();
sheet.addEventListener('click', e => { if (e.target === sheet) close(); });
let answer;
sheet.addEventListener('close', () => { if (sheet.open) return; sheet.innerHTML = ''; answer?.(false); });
function ask(title, text, yes, more = '') {
  return new Promise(ok => { answer = v => { answer = null; close(); ok(v); }; open(`<h2>${esc(title)}</h2><p style="margin-top:8px">${esc(text)}</p>${more}<div class="row"><button data-act="yes">${esc(yes)}</button><button class="alt" data-act="no">Annulla</button></div>`); });
}

/* La battuta detta con la voce del personaggio: si crea da sola e si rifà solo se cambiano testo o voce */
async function speak(id) {
  const c = D('content', id), text = (c.speech || '').trim(), ch = D('character', c.character), v = ch?.voice;
  if (!text) { delete c.audio; delete c.audioSec; delete c.audioKey; return true; }
  if (!v) { toast((ch?.name || 'Il personaggio') + ' non ha una voce: sceglila in Personaggio, oppure togli la battuta.'); return false; }
  if (!S.keys.elevenlabs) { toast('Per far parlare il personaggio manca la chiave di ElevenLabs.'); return false; }
  const key = JSON.stringify([v.id, vmodel(v), vset(v) || null, v.seed ?? 7, text]);
  if (!c.audio || c.audioKey !== key) {
    open('<h2>Genera il video</h2><p style="margin-top:8px">Preparo la voce…</p>');
    const r = await api('tts', { kind: 'content', id, voice: v.id, model: vmodel(v), settings: vset(v), seed: v.seed ?? 7, text });
    await loadUrls([r.path]); Object.assign(c, { audio: r.path, audioSec: r.seconds, audioKey: key });
  }
  const need = Math.ceil(c.audioSec + 1); if ((c.duration || 5) < need) { c.duration = [4, 5, 6, 8, 10, 12, 15, 20, 30].find(n => n >= need) || 30; toast(`Ho portato il video a ${c.duration} secondi per farci stare la voce.`); }
  save('content', id); route(); return true;
}
/* Preventivo, conferma e lancio: nulla parte senza questo passaggio */
async function launch(list, kind, id, title, more) {
  via = null;
  open(`<h2>${esc(title)}</h2><p style="margin-top:8px">Calcolo il costo…</p>`);
  const q = await api('quote', { job: list[0].job }), tot = q.usd * list.length, over = q.spent + tot > q.cap;
  const e = list[0].job;
  const text = `${list.length > 1 ? list.length + ' immagini con ' : 'Motore: '}${nameOf(e.provider === 'openai' ? 'openai' : e.model)}. ${q.list ? 'Costo di listino, prima dello sconto' : q.exact ? 'Costo' : 'Costo indicativo'}: ${usd(tot)}. Speso questo mese: ${usd(q.spent)} su ${usd(q.cap)}.${over ? ' Attenzione: superi il tetto mensile.' : ''}${q.error ? ' Il motore non ha confermato il prezzo: ' + q.error : ''}`;
  if (!await ask(title, text, over ? 'Supera il tetto e genera' : 'Genera', more)) return;
  toast('Mando la richiesta…');
  let err;
  for (const x of list) {
    try { const j = await api('run', { id: x.id || (x.id = uid()), job: x.job, slot: x.slot, target_kind: kind, target_id: id, over }); S.jobs[j.id] = j; if (j.status === 'failed') err = j.error; }
    catch (e2) { err = e2.message; break; }
  }
  route(); poll(); if (err) toast(err);
}
let via = null; // motore scelto dal pulsante appena premuto
const jobBase = (type, tier) => { if (via && type === 'image') return { type, provider: via, model: 'gemini-nano-banana-3' }; const m = engine(type, tier); return m === 'openai' ? { type, provider: 'openai' } : { type, provider: 'higgsfield', model: m }; };
function faceJob(c) {
  const free = c.mode === 'libero', text = (free ? c.prompt : guided(c.answers) || '')?.trim();
  if (!text || (!free && !c.answers?.genere)) { toast(free ? 'Scrivi prima il prompt.' : 'Scegli almeno la persona e, se vuoi, il resto.'); return null; }
  return { ...jobBase('image'), refs: [], aspect: '3:4', prompt: `${text} Ritratto a mezzo busto, frontale, sguardo in camera. ${LOOK}` };
}
function viewJob(c, k, extra) {
  const v = c.views || {}, base = v.primo_piano, refs = { primo_piano: [c.face], profilo: [base, v.trequarti || c.face], retro: [v.fronte, base] }[k] || [base, c.face];
  return { slot: k, job: { ...jobBase('image'), refs: [...new Set(refs.filter(Boolean))], aspect: k === 'fronte' || k === 'retro' ? '9:16' : '3:4', prompt: `La stessa identica persona delle immagini di riferimento: stessi tratti del viso, stessi nei, stessi capelli, stessa corporatura, stessa carnagione. Cambiano solo inquadratura ed espressione: ${VIEWS.find(x => x[0] === k)[2]}. ${LOOK}${extra ? ' ' + extra : ''}` } };
}

/* Le quattro foto standard dell'indossato: nome, spiegazione, scena, sfondo se non c'è uno scenario */
const STUDIO_BG = 'Sfondo da studio continuo e uniforme, grigio chiarissimo, senza oggetti; luce morbida e uniforme, ombra leggera a terra.';
const STD = [
  ['fronte', 'Figura intera davanti', 'Ecommerce: in piedi, posa naturale, prodotto tutto visibile', 'Foto da catalogo ecommerce. Figura intera dalla testa alle scarpe, frontale, in piedi, peso su una gamba, braccia rilassate che non coprono il prodotto, sguardo in camera, espressione neutra e sicura. Persona centrata, con poco margine sopra la testa e sotto le scarpe. Camera ad altezza della vita, obiettivo 70mm, tutto a fuoco.', STUDIO_BG],
  ['retro', 'Figura intera di spalle', 'Ecommerce: come cade dietro, taglio e lunghezza', 'Foto da catalogo ecommerce. Figura intera di spalle, dalla testa alle scarpe, in piedi, schiena dritta, braccia rilassate, capelli che non coprono il prodotto, viso non visibile. Si vedono bene linea, lunghezza e finiture sul retro del prodotto. Persona centrata, camera ad altezza della vita, obiettivo 70mm, tutto a fuoco.', STUDIO_BG],
  ['dettaglio', 'Dettaglio da vicino', 'Ecommerce e social: tessuto, cuciture e finiture addosso', 'Foto di dettaglio. Inquadratura ravvicinata sul prodotto indossato, che riempie quasi tutta la foto; il viso può restare fuori o vedersi solo in parte. Leggero tre quarti, una mano sfiora il prodotto senza coprirlo. Trama del materiale, cuciture e chiusure nitide e vere, obiettivo 85mm, sfondo appena sfocato.', STUDIO_BG],
  ['social', 'In movimento', 'Social: passo naturale, sguardo spontaneo, più atmosfera', 'Foto da social, spontanea e curata come uno scatto editoriale. La persona cammina verso la camera con un passo naturale, leggero tre quarti, sguardo appena fuori camera, accenno di sorriso. Figura quasi intera, prodotto ben visibile e a fuoco, tessuto e capelli con un movimento credibile. Obiettivo 50mm, profondità di campo ridotta.', 'Ambiente vero, semplice ed elegante, con luce naturale calda e sfondo leggermente sfocato.']];
const stdOf = c => c.type === 'image' ? STD.filter(x => c.std?.includes(x[0])) : [];
const stdName = slot => STD.find(x => 'std-' + x[0] === slot)?.[1];
/* La descrizione scritta a mano vale come indicazione comune a tutte le foto standard scelte */
function stdJob(c, slot, faces) {
  const x = STD.find(v => 'std-' + v[0] === slot), sc = c.scene && D('scene', c.scene)?.image, t = (c.desc || '').trim();
  return contentJob({ ...c, refs: null, final: '', desc: `${x[3]} ${sc ? 'La foto è scattata nel posto mostrato dalle immagini di riferimento.' : x[4]}${t ? ` Indicazioni dell'utente, da seguire senza cambiare inquadratura e posa: ${t}` : ''} Il resto dell'abbigliamento è semplice, in tinta unita e senza loghi, così l'attenzione resta sul prodotto. Una sola persona, una sola foto, nessun testo.` }, faces).job;
}
function contentJob(c, faces = 4) {
  if (c.type === 'video') c = { ...c, refs: null }; // nei video le immagini si scelgono da sole
  const ch = D('character', c.character), keys = refKeys(c, ch, c.scene && c.type === 'video' && !c.refs ? Math.min(3, faces) : faces), who = keys.map(k => refPath(ch, k)), its = c.items.map(i => D('item', i)).filter(Boolean), video = c.type === 'video';
  const pl = c.scene && D('scene', c.scene), place = pl?.image ? [placeOf(pl, c)] : [], max = 10 - place.length;
  const refs = [...who], lines = [`Reference images 1${who.length > 1 ? '-' + who.length : ''}: the same adult person. ${keys.map((k, i) => `Image ${i + 1}: ${VIEWS.find(v => v[0] === k)[4]}.`).join(' ')} Keep face, hair, skin and body identical to these images; do not blend their expressions.`];
  its.forEach(it => {
    const ph = itSend(it, c, Math.min(4, Math.max(1, Math.floor((max - who.length) / its.length)), max - refs.length)); if (!ph.length) return;
    const a = refs.length + 1; refs.push(...ph.map(x => x.path));
    lines.push(`Reference image${ph.length > 1 ? 's' : ''} ${a}${ph.length > 1 ? '-' + refs.length : ''}: photos of the real product for sale, "${it.name || it.cat || 'item'}"${it.cat ? ` (${it.cat})` : ''}. ${ph.map((x, i) => x.slot ? `Image ${a + i}: ${x.slot[4]}.` : '').filter(Boolean).join(' ')} The person ${it.cat === 'Borsa' ? 'carries' : 'wears'} exactly this product and it must stay clearly visible. Reproduce it identically: cut, length, color, fabric, seams, closures, logo position. Do not redesign, simplify or add anything.${it.fit ? ' Fit: ' + it.fit + '.' : ''}${it.note ? ' Details: ' + it.note + '.' : ''}`);
  });
  if (place.length) { refs.push(...place); lines.push(`Reference image ${refs.length}: the location. This photo is the exact background behind the person, seen from the camera. Keep every element on the same side and wall as in this photo: windows, signs, furniture, floor pattern, colors, light direction. Do not mirror it, do not move or merge elements, do not invent other walls or furniture; if the framing is narrower, just crop it. Any lettering stays identical and readable. The camera stays on this side of the room for the whole ${video ? 'video' : 'photo'}. Use it only for the place, and light the person coherently with it.`); }
  let p = lines.join('\n') + '\n\n' + (c.final || c.desc).trim() + '\n\nPhotorealistic, natural skin texture, real fabric behaviour, natural light.';
  if (video) p += c.audio ? ' The person speaks to camera using exactly the voice and words of the reference audio, in Italian, with accurate lip sync.' : ' Nobody speaks.';
  return { refs, job: { ...jobBase(c.type, (c.tier || 'bozza') === 'bozza' ? 'bozza' : 'finale'), prompt: p, refs, aspect: c.aspect, duration: c.duration || 5, resolution: c.tier === 'full' ? '1080p' : '720p', audio: video ? c.audio : null } };
}
async function shrink(file) {
  const img = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => { throw new Error('Questa foto non si apre: prova con un JPG o un PNG.'); });
  const k = Math.min(1, 2048 / Math.max(img.width, img.height)), cv = document.createElement('canvas');
  cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
  const x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height); x.drawImage(img, 0, 0, cv.width, cv.height);
  return new Promise(r => cv.toBlob(r, 'image/jpeg', .9));
}

/* ---------- scrivere il prompt con Claude ---------- */
let about = 'prompt'; // di cosa si sta parlando con Claude: descrizione o voce
const hk = () => ({ voce: ['helpVoice', 'helpVoiceDraft'], scatto: ['helpShot', 'helpShotDraft'] })[about] || ['help', 'helpDraft'];
function helpSheet(wait) {
  const c = D(cur.kind, cur.id), [hist, draft] = hk(), voce = about === 'voce', h = c[hist] || [], last = h[h.length - 1], r = last?.reply;
  open(`<h2>Scriviamolo insieme</h2>${r ? `<p class="small soft" style="margin-top:10px">Hai chiesto: ${esc(last.me)}</p><p>${esc(r.messaggio)}</p>
    <div class="list">${r.proposte.map((p, i) => `<div class="note"><b>${esc(p.nome)}</b><p style="margin:6px 0 12px">${esc(p.prompt)}</p>${p.battuta && c.type === 'video' ? `<p class="small soft">Battuta: ${esc(p.battuta)}</p>` : ''}<button class="alt" data-act="useHelp" data-arg="${i}">Usa questo</button></div>`).join('')}</div>
    ${r.domande.map((q, i) => `<label>${esc(q.domanda)}</label><div class="chips">${q.opzioni.map((o, k) => `<button class="alt" data-act="helpPick" data-arg="${i}|${k}">${esc(o)}</button>`).join('')}</div>`).join('')}`
    : `<p style="margin-top:8px">${voce ? 'Racconta che voce immagini, anche in due parole: Claude la descrive per ElevenLabs, tenendo conto del personaggio.' : about === 'scatto' ? 'Di\' cosa vuoi vedere nella nuova foto: Claude guarda quelle che hai già e la descrive tenendo la stanza coerente.' : cur.kind === 'character' ? 'Racconta chi hai in mente, anche in due parole: Claude scrive la descrizione completa.' : cur.kind === 'scene' ? 'Racconta il posto che immagini, anche in due parole: Claude lo descrive per intero, parete per parete.' : 'Racconta la scena che vuoi, anche in due parole: Claude guarda personaggio e prodotti e scrive la descrizione completa.'}</p>`}
    <label for="idea">${r ? 'Rispondi o chiedi una modifica' : 'La tua idea'}</label><textarea id="idea" data-f="${draft}" style="min-height:80px" placeholder="${r ? voce ? 'La prima, ma più lenta e profonda' : 'La prima, ma con capelli più corti' : voce ? 'Calda e naturale, come un\'amica che dà un consiglio' : about === 'scatto' ? 'L\'altro angolo della stanza, con scrivania per i podcast e armadio a muro' : cur.kind === 'character' ? 'Ragazza mediterranea, aria sicura, adatta a capi eleganti' : cur.kind === 'scene' ? 'Atelier napoletano luminoso, elegante ma semplice, con una sedia' : 'Mattina a Napoli, si infila la giacca prima di uscire'}">${esc(c[draft])}</textarea>
    <div class="row" style="margin-top:12px"><button class="go" data-act="askClaude" ${wait ? 'disabled' : ''}>${wait ? 'Claude sta scrivendo…' : 'Chiedi a Claude'}</button><button class="alt" data-act="close">Chiudi</button>${r ? '<button class="text" data-act="helpReset">Ricomincia da capo</button>' : ''}</div>`);
}
function helpContext(kind, c) {
  if (about === 'voce') return { refs: [], text: `Personaggio "${c.name || 'senza nome'}": ${c.mode === 'libero' ? c.prompt || '' : guided(c.answers)}\nDescrizione attuale della voce: ${c.voiceDesc || 'ancora vuota'}` };
  if (kind === 'character') return { refs: [], text: `Personaggio "${c.name || 'senza nome'}". Descrizione attuale: ${(c.mode === 'libero' ? c.prompt : Object.values(c.answers || {}).some(Boolean) ? guided(c.answers) : '') || 'ancora vuota'}` };
  if (about === 'scatto') return { refs: picsOf(c).slice(0, 4), text: `Scenario "${c.name || 'senza nome'}", formato ${c.aspect || '9:16'}. Descrizione del posto: ${c.desc || 'non scritta'}\nLe immagini allegate sono le foto che ci sono già; la prima è la principale.\nTesto attuale per la nuova foto: ${c.shotText || 'ancora vuoto'}` };
  if (kind === 'scene') return { refs: picsOf(c).slice(0, 3), text: `Scenario "${c.name || 'senza nome'}", formato ${c.aspect || '9:16'}. Descrizione attuale: ${c.desc || 'ancora vuota'}` };
  const ch = D('character', c.character), its = (c.items || []).map(i => D('item', i)).filter(Boolean), sc = c.scene && D('scene', c.scene);
  return {
    refs: [ch && (ch.views?.fronte || ch.face), ...its.map(itMain).slice(0, 3), sc?.image && placeOf(sc, c)].filter(Boolean),
    text: [`Contenuto: ${c.type === 'video' ? 'video di ' + (c.duration || 5) + ' secondi' : 'foto'}, formato ${c.aspect}.`, ch ? `Personaggio "${ch.name || ''}": ${ch.mode === 'libero' ? ch.prompt || '' : guided(ch.answers)}` : 'Personaggio non ancora scelto.', ...its.map(i => `Articolo: ${i.name || ''} (${i.cat || ''}). ${i.fit || ''} ${i.note || ''}`), 'Le immagini allegate, se ci sono, mostrano prima il personaggio e poi gli articoli.', sc?.image ? `L'ultima immagine è lo sfondo esatto che si vede alle spalle: conta più della descrizione dello scenario; non spostare e non aggiungere arredi. Scenario fisso già scelto (non proporre altri luoghi): ${sc.name || ''}. ${sc.desc || ''}` : 'Sfondo libero: descrivilo tu.', c.speech ? `Battuta attuale: "${c.speech}"` : '', `Descrizione attuale: ${c.desc || 'ancora vuota'}`].filter(Boolean).join('\n'),
  };
}

/* ---------- immagini con l'abbonamento ChatGPT: si aprono là e si riportano qui ---------- */
let G = null;
const phone = matchMedia('(pointer:coarse)').matches;
/* Le foto di riferimento in un'immagine sola, a riquadri numerati: così basta incollarla una volta */
async function refSheet(paths) {
  const im = await Promise.all(paths.map(async p => createImageBitmap(await (await fileOf(p)).blob()))), n = im.length, cv = document.createElement('canvas'), x = cv.getContext('2d');
  if (n === 1) { cv.width = im[0].width; cv.height = im[0].height; x.drawImage(im[0], 0, 0); return cv; }
  const cols = n < 4 ? n : Math.ceil(n / 2), h = n < 4 ? 1280 : 1000, gap = 16, rows = []; for (let i = 0; i < n; i += cols) rows.push(im.slice(i, i + cols));
  const w = i => Math.round(i.width * h / i.height), wide = l => l.reduce((t, i) => t + w(i) + gap, gap);
  cv.width = Math.max(...rows.map(wide)); cv.height = rows.length * (h + gap) + gap; x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height);
  let k = 0; rows.forEach((l, r) => { let px = gap; const py = gap + r * (h + gap); l.forEach(i => { x.drawImage(i, px, py, w(i), h); x.fillStyle = '#fff'; x.fillRect(px, py, 58, 58); x.fillStyle = '#111'; x.font = '600 40px Arial'; x.textAlign = 'center'; x.fillText(++k, px + 29, py + 43); px += w(i) + gap; }); });
  return cv;
}
async function imgPrint(b) { const i = await createImageBitmap(b), c = document.createElement('canvas'); c.width = c.height = 16; const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(i, 0, 0, 16, 16); return [i.width / i.height, x.getImageData(0, 0, 16, 16).data]; }
const samePic = (a, b, max = 2) => Math.abs(a[0] - b[0]) < .02 && a[1].reduce((t, v, i) => t + Math.abs(v - b[1][i]), 0) / a[1].length < max;
async function importImages(files) {
  const g = G; if (!g || g.busy) return;
  const list = [...files].filter(f => !f.type || f.type.startsWith('image/')).slice(0, g.kind === 'scene' ? 12 : 6); if (!list.length) return toast('Non ho trovato un\'immagine da incollare.');
  g.busy = true; let last; const paths = [];
  try {
    for (const f of list) {
      toast('Porto l\'immagine nell\'app…');
      const blob = await shrink(f), u = await api('upload', { kind: g.kind, id: g.id, ext: 'jpg' });
      const r = await fetch(u.url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob }); if (!r.ok) throw new Error('Caricamento non riuscito: riprova.');
      const j = await api('import', { id: uid(), target_kind: g.kind, target_id: g.id, slot: g.slot, path: u.path, prompt: g.prompt, from: g.from });
      S.jobs[j.id] = j; last = u.path; paths.push(last); await loadUrls([u.path]);
    }
  } finally { g.busy = false; if (last) route(); }
  if (cur.id !== g.id) return toast('Immagine salvata.');
  if (g.src) { A.compare(g.src, last); return toast('Confrontala con l\'originale.'); }
  if (g.kind === 'scene') {
    setPics(g.id, [...picsOf(D('scene', g.id)), ...paths]); close(); route(); toast(paths.length === 1 ? 'Foto aggiunta allo scenario.' : paths.length + ' foto aggiunte allo scenario.');
  } else if (g.kind === 'content') {
    const l = stdOf(D('content', g.id)).map(x => 'std-' + x[0]), next = l[l.indexOf(g.slot) + 1]; close();
    if (stdName(g.slot) && next) { A.gpt(next); return toast('Salvata. Ora: ' + stdName(next).toLowerCase() + '.'); }
    toast('Immagine salvata nel contenuto.'); }
  else if (g.slot === 'proposta') { close(); toast('Immagine salvata: toccala per usarla come volto.'); }
  else A.view(g.slot, last);
}

/* ---------- confronto della voce: tono, timbro e tempi ---------- */
async function voiceFeat(buf, from = 0, to) {
  const R = 16000, a = await new OfflineAudioContext(1, R, R).decodeAudioData(buf), x = a.getChannelData(0).slice(Math.floor(from * R), to ? Math.floor(to * R) : undefined), N = 1024, H = 800, E = [], F = [], B = 24, L = new Float64Array(B);
  for (let i = 0; i + 2 * N < x.length; i += H) { let e = 0; for (let j = 0; j < N; j++) e += x[i + j] ** 2; E.push(e); }
  const thr = Math.max(...E) * .02, on = E.map(e => e > thr), first = Math.max(0, on.indexOf(true)), last = on.lastIndexOf(true); let n = 0;
  for (let k = first; k <= last; k++) {
    if (!on[k]) continue; const i = k * H; let best = 0, lag = 0;
    for (let l = 40; l < 230; l++) { let s = 0, r = 0; for (let j = 0; j < N; j += 2) { s += x[i + j] * x[i + j + l]; r += x[i + j + l] ** 2; } s /= Math.sqrt(E[k] / 2 * r) + 1e-9; if (s > best + .02) { best = s; lag = l; } }
    if (best > .6) F.push(R / lag);
    for (let b = 0; b < B; b++) { const q = 2 * Math.PI * 120 * Math.pow(54, b / (B - 1)) / R; let re = 0, im = 0; for (let j = 0; j < N; j++) { const h = (.5 - .5 * Math.cos(2 * Math.PI * j / N)) * x[i + j]; re += h * Math.cos(q * j); im += h * Math.sin(q * j); } L[b] += re * re + im * im; }
    n++;
  }
  F.sort((p, q) => p - q); const l = [...L].map(e => 10 * Math.log10(e / (n || 1) + 1e-9)), m = l.reduce((p, q) => p + q, 0) / B, at = q => F[Math.floor(F.length * q)] || 1;
  return { sec: (last - first + 1) * H / R || 1, f0: at(.5), lo: at(.1), hi: at(.9), spec: l.map(e => e - m), url: URL.createObjectURL(wavBlob(x, R)) };
}
function voiceDist(a, b) {
  const st = (p, q) => Math.abs(12 * Math.log2(p / q)), spec = Math.sqrt(a.spec.reduce((t, e, i) => t + (e - b.spec[i]) ** 2, 0) / a.spec.length);
  return { spec, tot: spec + st(a.f0, b.f0) + .3 * (st(a.lo, b.lo) + st(a.hi, b.hi)) + 8 * Math.abs(Math.log(a.sec / b.sec)) };
}
function wavBlob(x, R) { const d = new DataView(new ArrayBuffer(44 + x.length * 2)), s = (o, t) => [...t].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0))); s(0, 'RIFF'); d.setUint32(4, 36 + x.length * 2, true); s(8, 'WAVEfmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true); d.setUint32(24, R, true); d.setUint32(28, R * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); s(36, 'data'); d.setUint32(40, x.length * 2, true); x.forEach((e, i) => d.setInt16(44 + i * 2, Math.max(-1, Math.min(1, e)) * 32767, true)); return new Blob([d], { type: 'audio/wav' }); }

/* ---------- azioni ---------- */
const A = {
  jump: a => document.getElementById(a)?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth', block: 'start' }),
  go: h => go(h), yes: () => answer?.(true), no: () => answer?.(false), close,
  newChar: () => go('#personaggio-' + create('character', { mode: 'guidato', answers: {}, views: {} })),
  newScene: () => { const from = cur.kind === 'content' ? cur.id : null; go('#scenario-' + create('scene', { aspect: from ? (D('content', from).aspect === '16:9' ? '16:9' : '9:16') : '9:16', from })); },
  addPics() { G = { slot: 'proposta', kind: 'scene', id: cur.id, prompt: 'Foto allegata', refs: [], from: 'upload' }; view.querySelector('#gfile').click(); },
  pic(p) { const l = picsOf(D('scene', cur.id)), i = l.indexOf(p); open(`<img src="${esc(S.urls[p])}" alt=""><div class="row">${i < 0 ? `<button class="go" data-act="usePic" data-arg="${esc(p)}">Aggiungi allo scenario</button>` : `${i ? `<button data-act="firstPic" data-arg="${esc(p)}">Rendila principale</button>` : ''}<button class="alt" data-act="dropPic" data-arg="${esc(p)}">Togli dallo scenario</button>`}<button class="alt" data-act="close">Chiudi</button><button class="text danger" data-act="delShot" data-arg="${esc(p)}">Elimina</button></div>${i > 0 ? '<p class="small soft" style="margin-top:12px">La principale è il riferimento più forte per foto e video.</p>' : ''}`); },
  usePic(p) { setPics(cur.id, [...picsOf(D('scene', cur.id)), p]); close(); route(); },
  firstPic(p) { setPics(cur.id, [p, ...picsOf(D('scene', cur.id))]); close(); route(); },
  dropPic(p) { setPics(cur.id, picsOf(D('scene', cur.id)).filter(x => x !== p)); close(); route(); },
  makePic() { const c = D('scene', cur.id), job = sceneJob(c); if (!job) return; const n = job.refs.length ? 1 : 3; return launch(Array.from({ length: n }, () => ({ slot: 'proposta', job })), 'scene', cur.id, n === 1 ? 'Una nuova foto dello scenario' : 'Tre proposte di scenario'); },
  confirmScene() {
    const c = D('scene', cur.id), id = cur.id; if (c.ok) { c.ok = false; save('scene', id); return route(); }
    if (!picsOf(c).length) return toast('Aggiungi almeno una foto.'); if (!c.name?.trim()) { $('#sname').focus(); return toast('Dai un nome allo scenario.'); }
    c.ok = true; save('scene', id, true); const k = c.from && D('content', c.from); if (k) { k.scene = id; save('content', c.from); go('#contenuto-' + c.from); } else go('#studio'); toast(c.name + ' è pronto da usare.');
  },
  // elimina davvero la foto, dal personaggio o dallo scenario, e la toglie da dove era usata
  async delShot(p) {
    const { kind, id } = cur, c = D(kind, id), j = Object.values(S.jobs).find(x => x.results?.includes(p)), used = kind === 'scene' ? picsOf(c).includes(p) : Object.values(c.views || {}).includes(p); close();
    if (!await ask('Eliminare questa foto?', 'Viene cancellata e non si può recuperare.' + (used && kind === 'character' ? ' È tra quelle approvate: al suo posto ne servirà un\'altra.' : ''), 'Elimina')) return;
    if (j) { await api('remove_result', { id: j.id }); j.slot = 'eliminato'; j.results = []; }
    if (kind === 'scene') { setPics(id, picsOf(c).filter(x => x !== p)); route(); return toast('Foto eliminata.'); }
    for (const k in c.views || {}) if (c.views[k] === p) delete c.views[k];
    if (used && (!c.views.primo_piano || !c.views.fronte)) c.ok = false;
    save(kind, id); route(); toast('Foto eliminata.');
  },
  pickPlace(p) { const c = D('content', cur.id); delete c.places; c.place = p; save('content', cur.id); route(); },
  pickScene(id) { const c = D('content', cur.id); delete c.places; delete c.place; c.scene = id || null; save('content', cur.id); route(); },
  newItem: () => { const from = cur.kind === 'content' ? cur.id : null; go('#articolo-' + create('item', { photos: [], from })); },
  newContent: () => go('#contenuto-' + create('content', { type: 'image', aspect: '9:16', items: [], duration: 5, tier: 'bozza' })),
  useItem: () => { const it = D('item', cur.id), c = it.from && D('content', it.from); if (c) { if (!c.items.includes(cur.id)) c.items.push(cur.id); save('content', it.from); return go('#contenuto-' + it.from); } go('#contenuto-' + create('content', { type: 'image', aspect: '9:16', items: [cur.id], duration: 5, tier: 'bozza' })); },
  seg(arg) {
    const [f, v] = arg.split('|'), c = D(cur.kind, cur.id);
    // foto e video hanno ognuno la propria revisione
    if (cur.kind === 'content' && f === 'type' && c.type !== v) { const k = ['review', 'variant', 'final']; (c.byType ||= {})[c.type] = Object.fromEntries(k.map(x => [x, c[x] ?? null])); k.forEach(x => { c[x] = c.byType[v]?.[x] ?? null; }); }
    c[f] = v; save(cur.kind, cur.id); route(); },
  toFree() { const c = D('character', cur.id); c.prompt = guided(c.answers); c.mode = 'libero'; save('character', cur.id); route(); },
  // lo stesso pulsante di Higgsfield, ma con Nano Banana di Google
  async nano(a) {
    if (!S.keys.google) return toast('Manca la chiave di Gemini: trovi i passaggi in Conti.');
    const i = a.indexOf('|'); via = 'google'; try { await A[a.slice(0, i)](a.slice(i + 1)); } finally { via = null; }
  },
  help: () => { about = 'prompt'; helpSheet(); },
  helpShot: () => { about = 'scatto'; helpSheet(); },
  helpVoice: () => { about = 'voce'; helpSheet(); },
  helpReset() { const c = D(cur.kind, cur.id); c[hk()[0]] = []; save(cur.kind, cur.id); helpSheet(); },
  helpPick(arg) { const [i, k] = arg.split('|'), c = D(cur.kind, cur.id), q = c[hk()[0]].at(-1).reply.domande[i], t = $('#idea'); t.value = (t.value.trim() ? t.value.trim() + '\n' : '') + q.domanda + ' ' + q.opzioni[k]; c[hk()[1]] = t.value; save(cur.kind, cur.id); },
  async askClaude() {
    const { kind, id } = cur, c = D(kind, id), topic = about, [hist, draft] = hk(), idea = $('#idea').value.trim(); if (!idea) return toast('Scrivi prima la tua idea.');
    helpSheet(true); const x = helpContext(kind, c);
    const r = await api('help', { id: uid(), kind, topic, target_id: id, idea, context: x.text, refs: x.refs, history: c[hist] || [] });
    S.spent += r.usd; c[hist] = [...(c[hist] || []), { me: idea, reply: r.reply }].slice(-6); if ((c[draft] || '').trim() === idea) c[draft] = ''; save(kind, id);
    if (cur.id === id && about === topic && (!sheet.open || $('#idea'))) helpSheet(); else toast('Claude ha risposto.');
  },
  useHelp(i) {
    const c = D(cur.kind, cur.id), p = c[hk()[0]].at(-1).reply.proposte[i];
    if (about === 'scatto') { c.shotText = p.prompt; save('scene', cur.id); close(); route(); return toast('Testo inserito: puoi ancora modificarlo.'); }
    if (about === 'voce') { c.voiceBefore = c.voiceDesc || ''; c.voiceDesc = p.prompt.slice(0, 1000); save('character', cur.id); return A.designVoice(); }
    if (cur.kind === 'character') { c.before = { mode: c.mode || 'guidato', prompt: c.prompt || '' }; c.mode = 'libero'; c.prompt = p.prompt; }
    else if (cur.kind === 'scene') { c.before = { desc: c.desc || '' }; c.desc = p.prompt; }
    else { c.before = { desc: c.desc || '', speech: c.speech || '', audio: c.audio || null, audioSec: c.audioSec || null }; c.desc = p.prompt; if (c.type === 'video' && p.battuta && p.battuta !== c.speech) { c.speech = p.battuta; delete c.audio; delete c.audioSec; } }
    save(cur.kind, cur.id); close(); route(); toast('Testo inserito: puoi ancora modificarlo.');
  },
  undoPrompt() { const c = D(cur.kind, cur.id); Object.assign(c, c.before); if (!c.audio) { delete c.audio; delete c.audioSec; } delete c.before; save(cur.kind, cur.id); route(); },
  async gpt(slot) {
    const { kind, id } = cur, c = D(kind, id), extra = $('#fix')?.value.trim();
    if (kind === 'character' && slot !== 'proposta' && !c.face) return toast('Scegli prima il volto.');
    const src = kind === 'item' && c.photos.find(p => optSlot(p) === slot);
    const job = src ? await optJob(c, src, extra) : kind === 'content' ? (stdName(slot) ? stdJob(c, slot, 3) : contentJob(c, 3).job) : kind === 'scene' ? sceneJob(c) : slot === 'proposta' ? faceJob(c) : viewJob(c, slot, extra).job; if (!job) return;
    const refs = job.refs, n = refs.length, what = kind === 'character' && VIEWS.find(v => v[0] === slot), side = kind === 'scene' && n > 0;
    const prompt = !n ? `Crea un'immagine in formato ${job.aspect}.\n\n${job.prompt}` : [
      `Ti allego una foto${n > 1 ? ` con ${n} riquadri numerati` : ''}. Se in questo messaggio non vedi nessuna foto allegata, non creare niente e chiedimela.`,
      side || src ? '' : `Crea un'immagine in formato ${job.aspect} partendo dalla foto: la persona deve restare esattamente la stessa. Tieni identici forma del viso, occhi, naso, bocca, sopracciglia, nei, attaccatura e volume dei capelli, età, corporatura e carnagione. Non abbellirla, non ringiovanirla e non reinterpretarla.`,
      n > 1 ? 'I riquadri servono solo da riferimento: il risultato è una sola foto, senza riquadri e senza numeri.' : '',
      what ? `Cambia solo inquadratura ed espressione: ${what[2]}. ${LOOK}${extra ? ' ' + extra : ''}` : (side || src ? `Crea un'immagine in formato ${job.aspect}. ` : '') + job.prompt].filter(Boolean).join('\n\n');
    const g = G = { slot, kind, id, prompt, refs, src, url: 'https://chatgpt.com/?' + (n ? '' : 'hints=picture_v2&') + 'q=' + encodeURIComponent(prompt) };
    const step = (k, t, b) => `<div class="note"><b>${k}. ${t}</b>${b}</div>`, row = b => `<div class="row" style="margin-top:10px">${b}</div>`, copy = '<button class="alt" data-act="gptCopy">Copia il prompt</button>';
    open(`<h2>${src ? 'Ottimizza' : 'Crea'} con ChatGPT</h2>${what ? `<p style="margin-top:8px"><b>Immagine: ${what[1].toLowerCase()}</b></p>` : ''}<p style="margin-top:8px">Usa il tuo abbonamento, quindi qui non spendi nulla.</p>${kind === 'content' && stdOf(c).length > 1 ? `<p class="small soft">Una foto alla volta: riportata una, passo alla successiva.</p><div class="chips">${stdOf(c).map(x => `<button class="alt" data-act="gpt" data-arg="std-${x[0]}" aria-pressed="${slot === 'std-' + x[0]}">${x[1]}${jobsOf('content', id, 'std-' + x[0]).some(j => j.provider === 'chatgpt' && j.results.length) ? ' (fatta)' : ''}</button>`).join('')}</div>` : ''}<div class="list">
      ${!n ? step(1, 'Invia il prompt', row(`<button class="go" data-act="gptOpen">Apri ChatGPT</button>${copy}`))
        : step(1, 'Porta la foto in ChatGPT', `<div class="carry"><span id="gprev"></span><p>${phone ? 'Scegli ChatGPT dall\'elenco. Prima di inviare controlla che la foto ci sia; se manca il testo, incollalo: è già copiato.' : 'La foto viene copiata e il prompt è già scritto. In ChatGPT clicca nella casella, premi <b>Ctrl+V</b>, aspetta di vedere la foto e poi invia. Se il testo è partito da solo, ChatGPT ti chiede la foto: incollala nella risposta.'}</p></div><p class="small"><b>Senza la foto ChatGPT inventa ${src ? 'un altro prodotto' : side ? 'un altro posto' : 'un\'altra persona'}.</b></p>${row(`${phone ? '<button class="go" data-act="gptShare">Condividi con ChatGPT</button>' : '<button class="go" data-act="gptOpen">Copia la foto e apri ChatGPT</button>'}<button class="alt" data-act="gptSave">Scarica la foto</button>${copy}`)}`)}
      ${step(2, 'Riporta qui l\'immagine', row('<button data-act="gptPick">Scegli il file</button><button class="alt" data-act="gptPaste">Incolla</button>'))}</div>
      <input type="file" id="gfile" accept="image/*" multiple hidden><details><summary>Prompt per ChatGPT</summary><p class="small" style="white-space:pre-wrap">${esc(prompt)}</p></details><button class="alt" data-act="close">Chiudi</button>`);
    // la foto si prepara subito: copia e condivisione partono solo se è già pronta
    if (n) {
      await loadUrls(refs); const cv = await refSheet(refs);
      [g.png, g.jpg] = await Promise.all(['image/png', 'image/jpeg'].map(t => new Promise(ok => cv.toBlob(ok, t, .93))));
      g.print = await imgPrint(g.png); if (G === g && $('#gprev')) $('#gprev').innerHTML = `<img src="${cv.toDataURL('image/jpeg', .6)}" alt="Foto di riferimento">`;
    }
  },
  async gptShare() {
    if (!G.jpg) return toast('Preparo la foto: riprova tra un secondo.');
    const files = [new File([G.jpg], 'riferimento.jpg', { type: 'image/jpeg' })];
    if (!navigator.canShare?.({ files })) return A.gptOpen();
    navigator.clipboard?.writeText(G.prompt).catch(() => {});
    try { await navigator.share({ files, text: G.prompt }); } catch (e) { if (e.name !== 'AbortError') { A.gptSave(); await A.gptOpen(); } }
  },
  gptSave() { if (!G.jpg) return toast('Preparo la foto: riprova tra un secondo.'); const a = document.createElement('a'); a.href = URL.createObjectURL(G.jpg); a.download = 'riferimento.jpg'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); },
  gptCopy() { navigator.clipboard.writeText(G.prompt).then(() => toast('Prompt copiato.'), () => toast('Copia non riuscita: apri "Prompt per ChatGPT" e copialo da lì.')); },
  // prima si copia, poi si apre: aprendo subito l'altra scheda il browser blocca la copia
  async gptOpen() {
    let ok = true;
    if (G.refs.length) {
      if (!G.png) return toast('Preparo la foto: riprova tra un secondo.');
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': G.png })]); } catch { ok = false; A.gptSave(); }
    } else await navigator.clipboard?.writeText(G.prompt).catch(() => {});
    const a = document.createElement('a'); a.href = G.url; a.target = '_blank'; a.rel = 'noopener'; a.click();
    toast(!G.refs.length ? 'Se non trovi il prompt già scritto, incollalo: è copiato.' : ok ? 'Foto copiata: incollala in ChatGPT con Ctrl+V.' : 'Non sono riuscito a copiare la foto: l\'ho scaricata, allegala in ChatGPT.');
  },
  gptPick: () => $('#sheet #gfile').click(),
  async gptPaste() {
    let l; try { l = await navigator.clipboard.read(); } catch { return toast('Il browser non mi lascia leggere gli appunti: scegli il file.'); }
    const out = []; for (const i of l) { const t = i.types.find(x => x.startsWith('image/')); if (t) out.push(await i.getType(t)); }
    if (out[0] && G.print && samePic(G.print, await imgPrint(out[0]), G.src ? .4 : 2)) return toast('Negli appunti c\'è ancora la foto di riferimento: copia prima l\'immagine creata da ChatGPT.');
    await importImages(out);
  },
  async proposals() {
    const job = faceJob(D('character', cur.id)); if (!job) return;
    await launch([1, 2, 3].map(() => ({ slot: 'proposta', job })), 'character', cur.id, 'Tre proposte di volto');
  },
  async face(arg) {
    const id = cur.id, c = D('character', id), [jid, p] = arg.split('|');
    open(`<img src="${esc(S.urls[p])}" alt=""><div class="row"><button data-act="setFace" data-arg="${esc(p)}" ${c.face === p ? 'disabled' : ''}>${c.face === p ? 'È il volto scelto' : 'Usa questo volto'}</button><button class="alt" data-act="close">Chiudi</button>${c.face === p ? '' : `<button class="text danger" data-act="delJob" data-arg="${jid}">Elimina</button>`}</div>`);
  },
  async setFace(p) { const c = D('character', cur.id), had = Object.keys(c.views || {}).length; close(); if (had && !await ask('Cambi volto?', 'Le immagini approvate mostrano il volto di prima: verranno tolte e dovrai rifarle.', 'Cambia volto')) return; c.face = p; c.views = {}; c.ok = false; save('character', cur.id); route(); },
  view(k, show, fix = '') {
    const c = D('character', cur.id), l = jobsOf('character', cur.id, k), all = l.flatMap(j => j.results), p = show || c.views?.[k] || all[0], bad = l[0]?.status === 'failed' && l[0].error;
    if (!c.face) return toast('Scegli prima il volto.');
    if (!p) { if (k !== 'primo_piano' && !c.views?.primo_piano) return toast('Prima approva il volto neutro: le altre nascono da lì.'); }
    open(`<h2>${esc(VIEWS.find(v => v[0] === k)[1])}</h2>${p ? `<img src="${esc(S.urls[p])}" alt="" style="margin-top:10px">` : ''}${bad ? `<p class="err">${esc(bad)}</p>` : ''}
    ${p ? `<div class="row"><button data-act="okView" data-arg="${k}|${esc(p)}">${c.views?.[k] === p ? 'Togli l\'approvazione' : 'Approva'}</button><button class="text danger" data-act="delShot" data-arg="${esc(p)}">Elimina</button></div>` : ''}
    ${all.length > 1 ? `<div class="film">${all.map(x => shot('showView', k + '|' + x, media(x), '', x === p ? 'In vista' : '', c.views?.[k] === x)).join('')}</div>` : ''}
    <label for="fix">Cosa vuoi cambiare (facoltativo)</label><textarea id="fix" style="min-height:70px" placeholder="Capelli dietro le spalle, sguardo più rilassato">${esc(fix)}</textarea><div class="row" style="margin-top:10px"><button class="alt" data-act="redoView" data-arg="${k}">${p ? 'Rifai' : 'Crea'}</button>${nano('redoView', k)}<button class="alt" data-act="gpt" data-arg="${k}">Crea con ChatGPT</button><button class="alt" data-act="close">Chiudi</button></div>`);
  },
  showView(arg) { const [k, p] = arg.split('|'); A.view(k, p, $('#fix')?.value); },
  okView(arg) { const [k, p] = arg.split('|'), c = D('character', cur.id); (c.views ||= {})[k] === p ? delete c.views[k] : c.views[k] = p; save('character', cur.id); close(); route(); if (k === 'primo_piano' && c.views[k]) toast('Volto neutro approvato: ora puoi creare le altre.'); },
  async check() {
    const id = cur.id, c = D('character', id), list = [{ key: 'volto', name: 'Volto scelto', want: 'il riferimento: mezzo busto, viso e corporatura giusti', path: c.face }, ...checkList(id)];
    open('<h2>Controllo in corso</h2><p style="margin-top:8px">Claude confronta le immagini tratto per tratto. Ci vuole mezzo minuto.</p>');
    await loadUrls(list.map(x => x.path));
    // nelle inquadrature larghe il viso è piccolo: si manda anche un ingrandimento
    const area = { volto: [.2, 0, .6, .45], fronte: [.3, 0, .4, .25] };
    const images = await Promise.all(list.map(async x => {
      const a = area[x.key]; if (!a) return x;
      const i = await createImageBitmap(await (await fileOf(x.path)).blob()), cv = document.createElement('canvas'), k = 900 / (a[2] * i.width); cv.width = 900; cv.height = Math.round(a[3] * i.height * k);
      cv.getContext('2d').drawImage(i, a[0] * i.width, a[1] * i.height, a[2] * i.width, a[3] * i.height, 0, 0, cv.width, cv.height);
      return { ...x, zoom: cv.toDataURL('image/jpeg', .88).split(',')[1] };
    }));
    const r = await api('check', { id: uid(), target_id: id, images, description: c.mode === 'libero' ? c.prompt : guided(c.answers) });
    S.spent += r.usd; c.check = { ...r.result, at: new Date().toISOString(), paths: Object.fromEntries(list.map(x => [x.key, x.path])) }; save('character', id);
    if (cur.id !== id) return toast('Controllo pronto.'); route(); A.showCheck();
  },
  showCheck() {
    const c = D('character', cur.id), k = c.check, now = Object.fromEntries(checkList(cur.id).map(x => [x.key, x.path])), G4 = { ottima: 'Ottima', buona: 'Buona', accettabile: 'Accettabile', da_rifare: 'Da rifare' };
    const miss = VIEWS.filter(v => !now[v[0]]).map(v => v[1].toLowerCase()), moved = k.paths.volto !== c.face;
    open(`<h2>${{ si: 'Sì, è la stessa persona', quasi: 'Quasi: qualcosa cambia', no: 'No, non è la stessa persona' }[k.stessa] || 'Controllo'}</h2><p class="small soft" style="margin-top:6px">Controllo del ${new Date(k.at).toLocaleString('it-IT', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })}</p>${moved ? '<p class="err">Hai cambiato volto dopo questo controllo: rifallo.</p>' : ''}<p>${esc(k.sintesi)}</p>
    <div class="list">${VIEWS.flatMap(([key, name]) => { const x = k.immagini.find(i => i.chiave === key); if (!x) return []; const p = k.paths[key], same = now[key] === p; return `<div class="pick verdict"><img src="${esc(S.urls[p] || '')}" alt=""><span><b>${name}: <i class="v ${x.giudizio}">${G4[x.giudizio]}</i></b>${esc(x.motivo)}${same ? /accettabile|da_rifare/.test(x.giudizio) && x.correzione ? `<button class="alt" data-act="fixView" data-arg="${key}">Correggi e rifai</button>` : '' : '<em class="soft">Cambiata dopo il controllo.</em>'}</span></div>`; }).join('')}</div>
    <p><b>Da fare.</b> ${esc(k.priorita)}</p>${miss.length ? `<p class="small soft">Ancora da creare: ${miss.join(', ')}.</p>` : ''}<div class="row"><button class="alt" data-act="check">Controlla di nuovo</button><button class="alt" data-act="close">Chiudi</button></div>`);
  },
  fixView(k) { const x = D('character', cur.id).check.immagini.find(i => i.chiave === k); A.view(k, null, x.correzione); },
  redoView(k) { const t = $('#fix').value.trim(); return launch([viewJob(D('character', cur.id), k, t)], 'character', cur.id, VIEWS.find(v => v[0] === k)[1]); },
  allViews() { const c = D('character', cur.id), l = todo(cur.id).map(([k]) => viewJob(c, k)); return launch(l, 'character', cur.id, !c.views?.primo_piano ? 'Volto neutro' : l.length === 1 ? 'Una immagine' : l.length + ' immagini'); },
  async voices() {
    open('<h2>Voci</h2><p>Leggo le tue voci…</p>'); S.voices ||= (await api('voices')).voices;
    open(`<h2>Le tue voci</h2><p class="small soft" style="margin-top:6px">Per averne altre, aggiungile alle tue voci su ElevenLabs.</p><div class="list">${S.voices.map((v, i) => `<div class="note"><b>${esc(v.name)}</b> <span class="small soft">${esc(v.labels.join(', '))}</span>${/^https:\/\//.test(v.preview || '') ? `<audio controls preload="none" src="${esc(v.preview)}"></audio>` : ''}<button class="alt" data-act="useVoice" data-arg="${i}">Usa questa</button></div>`).join('') || '<p>Non ci sono voci nel tuo account.</p>'}</div>`);
  },
  useVoice(i) { const v = S.voices[i], c = D('character', cur.id); c.voice = { id: v.id, name: v.name, preview: /^https:/.test(v.preview || '') ? v.preview : null, model: v.category === 'generated' ? 'eleven_multilingual_v2' : 'eleven_v4' }; delete c.tryAudio; save('character', cur.id); close(); route(); },
  designVoice() { const c = D('character', cur.id); open(`<h2>Crea una voce</h2><label for="vd">Come deve essere</label><textarea id="vd" data-f="voiceDesc" maxlength="1000" placeholder="Donna italiana di circa 30 anni, voce calda e naturale, ritmo tranquillo, tono da amica">${esc(c.voiceDesc)}</textarea><div class="row" style="margin:12px 0"><button class="alt" data-act="helpVoice" ${S.keys.claude ? '' : 'disabled'}>Scrivilo con Claude</button>${c.voiceBefore ? '<button class="text" data-act="undoVoice">Rimetti il testo di prima</button>' : ''}</div><p class="small soft">Creare le proposte usa i crediti del tuo piano ElevenLabs.</p><button class="go" data-act="makeVoice">Crea le proposte</button><div id="vprev"></div>`); },
  otherTake() { const v = D('character', cur.id).voice; v.seed = (v.seed ?? 7) + 1; save('character', cur.id); return A.tryVoice(); },
  undoVoice() { const c = D('character', cur.id); c.voiceDesc = c.voiceBefore; delete c.voiceBefore; save('character', cur.id); A.designVoice(); },
  async makeVoice() { const d = $('#vd').value.trim(), c = D('character', cur.id); c.voiceDesc = d; save('character', cur.id); $('#vprev').textContent = 'Creo le voci…'; const r = await api('voice_design', { description: d }); S.previews = r.previews; $('#vprev').innerHTML = r.previews.map((p, i) => `<div class="note"><audio controls src="data:${esc(p.type || 'audio/mpeg')};base64,${esc(p.audio)}"></audio><button class="alt" data-act="keepVoice" data-arg="${i}">Salva questa</button></div>`).join(''); },
  async keepVoice(i) { const c = D('character', cur.id), r = await api('voice_save', { generated_id: S.previews[i].id, description: c.voiceDesc, name: 'Voce di ' + (c.name || 'personaggio') }); c.voice = { id: r.id, name: r.name || 'Voce di ' + (c.name || 'personaggio'), model: 'eleven_v4' }; S.voices = null; save('character', cur.id); close(); route(); toast('Voce salvata.'); },
  async tryVoice() { const id = cur.id, c = D('character', id); if (c.voice.preview === undefined) { S.voices ||= (await api('voices')).voices; c.voice.preview = S.voices.find(v => v.id === c.voice.id)?.preview || null; } const r = await api('tts', { kind: 'character', id, voice: c.voice.id, model: vmodel(c.voice), settings: vset(c.voice), seed: c.voice.seed ?? 7, text: $('#try').value }); await loadUrls([r.path]); c.tryAudio = r.path; save('character', id); route(); },
  // Rifà la stessa frase dell'anteprima con più impostazioni, misura quale suona più simile e la propone
  async matchVoice() {
    const id = cur.id, c = D('character', id), v = c.voice, say = t => open(`<h2>Confronto la voce</h2><p style="margin-top:8px">${esc(t)}</p>`);
    say('Ascolto l\'originale e trascrivo la frase…');
    const s = await api('voice_sample', { voice: v.id }), w = s.words; if (!w.length) throw new Error('Non sono riuscito a capire la frase dell\'anteprima.');
    let n = 0, len = 0; while (n < w.length) { len += w[n][0].length + 1; n++; if ((len >= 60 && /[.!?…]$/.test(w[n - 1][0])) || len >= 170) break; }
    const text = w.slice(0, n).map(x => x[0]).join(' '), to = w[n] ? (w[n - 1][2] + w[n][1]) / 2 : w[n - 1][2] + .15;
    const ref = await voiceFeat(await (await fetch(s.preview)).arrayBuffer(), Math.max(0, w[0][1] - .05), to), M = 'eleven_multilingual_v2', st = s.settings || {};
    const own = { model: M, stability: st.stability ?? .5, similarity_boost: st.similarity_boost ?? .75, style: st.style ?? 0, speed: st.speed ?? 1 }, tries = [own, { ...own, stability: Math.min(1, own.stability + .25) }, { ...own, similarity_boost: 1 }, { model: 'eleven_v4', stability: .5, similarity_boost: .9 }], out = [];
    const make = async x => { const r = await api('tts', { kind: 'character', id, voice: v.id, model: x.model, settings: x, seed: v.seed ?? 7, text }); await loadUrls([r.path]); const f = await voiceFeat(await (await fileOf(r.path)).arrayBuffer()); out.push({ ...x, path: r.path, f, d: voiceDist(ref, f) }); };
    for (const [i, x] of tries.entries()) { say(`Rifaccio la stessa frase: prova ${i + 1} di ${tries.length + 1}…`); try { await make(x); } catch (e) { if (!out.length && i === tries.length - 1) throw e; } }
    out.sort((a, b) => a.d.tot - b.d.tot);
    const best = out[0], sp = Math.min(1.2, Math.max(.7, (best.speed || 1) * best.f.sec / ref.sec)); // i tempi si correggono con la velocità
    if (best.model === M && Math.abs(sp - best.speed) > .03) { say('Sistemo i tempi…'); try { await make({ ...best, speed: +sp.toFixed(2) }); } catch { /* resta la migliore */ } }
    out.sort((a, b) => a.d.tot - b.d.tot); S.match = out;
    if (cur.id !== id) return toast('Confronto della voce pronto.');
    const pc = (a, b) => { const k = Math.round((a / b - 1) * 100); return k ? (k > 0 ? '+' : '') + k + '%' : 'uguale'; };
    open(`<h2>Stessa frase, a confronto</h2><p class="small soft" style="margin-top:8px">“${esc(text)}”</p>${s.language && !/^it/.test(s.language) ? '<p><b>L\'anteprima di questa voce non è in italiano.</b> Il confronto usa la sua lingua; in italiano la stessa voce cambia accento e melodia. Per avere un\'anteprima uguale al risultato, crea la voce qui con “Creane una nuova”.</p>' : ''}<div class="note"><b>Originale</b><audio controls src="${ref.url}"></audio></div><div class="list">${out.slice(0, 3).map((x, i) => `<div class="note"><b>${i ? 'Alternativa' : 'La più vicina'}</b><audio controls src="${esc(S.urls[x.path])}"></audio><p class="small soft">Tono ${pc(x.f.f0, ref.f0)}, tempi ${pc(x.f.sec, ref.sec)}, differenza di timbro ${x.d.spec.toFixed(1).replace('.', ',')}. ${VMODELS.find(m => m[0] === x.model)[1].split(',')[0]}.</p><button class="${i ? 'alt' : 'go'}" data-act="useMatch" data-arg="${i}">Usa questa</button></div>`).join('')}</div><button class="alt" data-act="close" style="margin-top:12px">Chiudi</button>`);
  },
  useMatch(i) { const x = S.match[i], c = D('character', cur.id), { model, stability, similarity_boost, style, speed } = x; Object.assign(c.voice, { model, settings: { model, stability, similarity_boost, style, speed } }); delete c.tryAudio; save('character', cur.id); close(); route(); toast('Impostazioni della voce salvate: valgono anche nei video.'); },
  confirmChar() { const c = D('character', cur.id); if (c.ok) { c.ok = false; save('character', cur.id); return route(); } if (!c.name?.trim()) { $('#name').focus(); return toast('Dai un nome al personaggio.'); } if (!c.face) return toast('Scegli prima il volto.'); if (!c.views?.primo_piano || !c.views?.fronte) return toast('Approva almeno volto neutro e figura intera.'); c.ok = true; save('character', cur.id, true); go('#personaggi'); toast(c.name + ' è pronto da usare.'); },
  async dupChar() { const c = structuredClone(D('character', cur.id)), to = uid(); const r = await api('copy', { to, paths: pathsIn(c) }); let t = JSON.stringify(c); for (const p of pathsIn(c)) if (r.map[p]) t = t.replaceAll(p, r.map[p]); const n = JSON.parse(t); n.name = (c.name || 'Personaggio') + ' copia'; n.ok = false; S.docs.character[to] = { id: to, kind: 'character', data: n, created_at: new Date().toISOString() }; await loadUrls(Object.values(r.map)); save('character', to, true); go('#personaggio-' + to); toast('Copia creata: cambia quello che vuoi.'); },
  dupContent() { const c = structuredClone(D('content', cur.id)); delete c.audio; delete c.audioSec; go('#contenuto-' + create('content', c)); toast('Copia creata.'); },
  async delete(kind) {
    const id = cur.id, used = kind !== 'content' && Object.values(S.docs.content).some(d => d.data.character === id || d.data.scene === id || d.data.items?.includes(id));
    if (!await ask('Eliminare?', 'Vengono cancellati anche tutti i file collegati e non si possono recuperare.' + (used ? ' È usato in alcuni contenuti: le foto e i video già fatti restano.' : ''), 'Elimina')) return;
    clearTimeout(timers[kind + '/' + id]); delete pending[kind + '/' + id]; store.set('pending', pending);
    await api('remove', { kind, id }); delete S.docs[kind][id]; Object.values(S.jobs).forEach(j => { if (j.target_kind === kind && j.target_id === id) { j.slot = 'eliminato'; j.results = []; } });
    if (kind !== 'content') Object.values(S.docs.content).forEach(d => { const c = d.data; if (c.scene === id) { c.scene = null; save('content', d.id); } if (c.character === id || c.items?.includes(id)) { if (c.character === id) c.character = null; c.items = (c.items || []).filter(x => x !== id); save('content', d.id); } });
    go({ character: '#personaggi', item: '#merce', content: '#crea', scene: '#studio' }[kind]);
  },
  addPhoto(k) { slotNow = k || null; const f = $('#file'); f.multiple = !k; f.click(); },
  photo(p) { A.compare(p); },
  compare(p, show) {
    const id = cur.id, c = D('item', id), k = c.tags?.[p] || '', all = optsOf(id, p).flatMap(j => j.results), o = show || c.opt?.[p] || all[0], bad = !o && optsOf(id, p)[0]?.status === 'failed' && optsOf(id, p)[0].error, name = slotsOf(c).find(x => x[0] === k)?.[1] || 'Foto', next = optWait(id).find(x => x !== p);
    open(`<h2>${name}</h2>${o ? `<div class="ba"><figure><img src="${esc(S.urls[p])}" alt=""><figcaption>Originale</figcaption></figure><figure><img src="${esc(S.urls[o])}" alt=""><figcaption>Ottimizzata</figcaption></figure></div><p class="small">Controlla che sia lo stesso prodotto: colore, forma, bottoni, cuciture, scritte e logo.</p>
      <div class="row">${c.opt?.[p] === o ? `<button class="alt" data-act="useOrig" data-arg="${esc(p)}">Usa l'originale</button>` : `<button class="go" data-act="useOpt" data-arg="${esc(p)}|${esc(o)}">Usa la ottimizzata</button>`}<button class="text danger" data-act="delOpt" data-arg="${esc(p)}|${esc(o)}">Elimina la ottimizzata</button></div>
      ${all.length > 1 ? `<div class="film">${all.map(x => shot('showOpt', p + '|' + x, media(x), '', x === o ? 'In vista' : '', c.opt?.[p] === x)).join('')}</div>` : ''}` : `<img src="${esc(S.urls[p])}" alt="" style="margin-top:10px">${bad ? `<p class="err">${esc(bad)}</p>` : ''}`}
      <label for="fix">${o ? 'Rifalla: cosa correggere (facoltativo)' : 'Ottimizzala: indicazioni (facoltativo)'}</label><textarea id="fix" style="min-height:60px" placeholder="Il colore vero è più scuro, il logo deve restare a sinistra"></textarea>
      <div class="row" style="margin-top:10px"><button class="alt" data-act="optOne" data-arg="${esc(p)}">${o ? 'Rifai' : 'Ottimizza'} con Higgsfield</button>${nano('optOne', p, true, o ? 'Rifai' : 'Ottimizza')}<button class="alt" data-act="gpt" data-arg="${optSlot(p)}">${o ? 'Rifai' : 'Ottimizza'} con ChatGPT</button></div>
      <label for="pslot">Cosa mostra</label><select id="pslot" data-photo="${esc(p)}">${opt([['', 'Da assegnare'], ...slotsOf(c).map(x => [x[0], x[1]])], k)}</select>
      <div class="row" style="margin-top:14px">${next ? `<button class="alt" data-act="compare" data-arg="${esc(next)}">Prossima da confrontare</button>` : ''}<button class="alt" data-act="close">Chiudi</button>${k ? `<button class="alt" data-act="swapPhoto" data-arg="${k}">Sostituisci l'originale</button>` : ''}<button class="text danger" data-act="delPhoto" data-arg="${esc(p)}">Elimina la foto</button></div>`);
  },
  showOpt(a) { const [p, o] = a.split('|'); A.compare(p, o); },
  useOpt(a) { const [p, o] = a.split('|'), c = D('item', cur.id); (c.opt ||= {})[p] = o; save('item', cur.id); route(); const n = optWait(cur.id)[0]; if (n) { A.compare(n); return toast('Scelta. Ecco la prossima.'); } close(); toast(optTodo(cur.id).length ? 'Scelta.' : 'Le foto del prodotto sono pronte.'); },
  useOrig(p) { const c = D('item', cur.id); delete c.opt[p]; save('item', cur.id); close(); route(); },
  async delOpt(a) {
    const [p, o] = a.split('|'), id = cur.id, c = D('item', id), j = Object.values(S.jobs).find(x => x.results?.includes(o)); close();
    if (!await ask('Eliminare la versione ottimizzata?', 'L\'originale resta.', 'Elimina')) return;
    if (j) { await api('remove_result', { id: j.id }); j.slot = 'eliminato'; j.results = []; }
    if (c.opt?.[p] === o) delete c.opt[p]; save('item', id); route();
  },
  optimize() {
    const l = optTodo(cur.id), n = l.length, m = S.models.find(x => x.id === engine('image')), one = (set().engines || []).find(e => e.id === engine('image'))?.usd;
    open(`<h2>${n === 1 ? 'Ottimizza la foto' : `Ottimizza ${n} foto`}</h2><p style="margin-top:8px">Il prodotto deve restare identico: alla fine confronti ogni foto con l'originale e scegli.</p><div class="list">
      <div class="note"><b>Con Higgsfield</b><p class="small" style="margin:4px 0 12px">${n === 1 ? 'Parte subito' : 'Tutte insieme, in circa un minuto'}${one ? `. Circa ${usd(one * n)}` : ''}${m ? `, con ${esc(m.name)}` : ''}.</p><button class="go" data-act="optAll" ${S.keys.higgsfield || S.keys.openai ? '' : 'disabled'}>Ottimizza con Higgsfield</button></div>
      <div class="note"><b>Con Nano Banana</b><p class="small" style="margin:4px 0 12px">${n === 1 ? 'Parte subito' : 'Tutte insieme'}. Circa ${usd(.058 * n)}, dal tuo credito Google.</p>${nano('optAll', '', true, 'Ottimizza')}</div>
      <div class="note"><b>Con ChatGPT</b><p class="small" style="margin:4px 0 12px">${n === 1 ? 'Compresa' : 'Una alla volta, comprese'} nel tuo abbonamento.</p><button class="alt" data-act="gpt" data-arg="${optSlot(l[0])}">${n === 1 ? 'Apri con ChatGPT' : 'Comincia dalla prima'}</button></div></div><button class="alt" data-act="close">Annulla</button>`);
  },
  async optAll() { const id = cur.id, c = D('item', id), l = await Promise.all(optTodo(id).map(async p => ({ slot: optSlot(p), job: await optJob(c, p) }))); return launch(l, 'item', id, l.length === 1 ? 'Ottimizza la foto' : `Ottimizza ${l.length} foto`); },
  async optOne(p) { const id = cur.id, t = $('#fix').value.trim(); return launch([{ slot: optSlot(p), job: await optJob(D('item', id), p, t) }], 'item', id, 'Ottimizza la foto'); },
  swapPhoto(k) { close(); A.addPhoto(k); },
  async delPhoto(p) { const id = cur.id, c = D('item', id); close(); if (!await ask('Eliminare questa foto?', 'Viene tolta dal prodotto' + (c.opt?.[p] || optNew(id, p) ? ' insieme alla versione ottimizzata' : '') + '.', 'Elimina')) return; c.photos = c.photos.filter(x => x !== p); if (c.tags) delete c.tags[p]; if (c.opt) delete c.opt[p]; save('item', id); route(); },
  pickChar(id) { const c = D('content', cur.id); if (c.character !== id) { c.character = id; delete c.audio; delete c.refs; } save('content', cur.id); route(); },
  pickRef(k) { const c = D('content', cur.id), l = refKeys(c, D('character', c.character)), n = l.includes(k) ? l.filter(x => x !== k) : [...l, k]; if (!n.length) return toast('Serve almeno un\'immagine del personaggio.'); c.refs = VIEWS.map(v => v[0]).filter(x => n.includes(x)); save('content', cur.id); route(); },
  autoRefs() { const c = D('content', cur.id); delete c.refs; save('content', cur.id); route(); },
  pickItem(id) { const c = D('content', cur.id), i = (c.items ||= []).indexOf(id); if (i < 0 && c.items.length >= 5) return toast('Massimo 5 prodotti per contenuto.'); i < 0 ? c.items.push(id) : c.items.splice(i, 1); save('content', cur.id); route(); },
  async review() {
    const id = cur.id, c = D('content', id), ch = D('character', c.character), its = c.items.map(i => D('item', i)).filter(Boolean);
    const sc = c.scene && D('scene', c.scene)?.image ? D('scene', c.scene) : null; toast('Leggo prompt e foto…');
    const text = [`Contenuto: ${c.type === 'video' ? 'video di ' + (c.duration || 5) + ' secondi' : 'foto'}, formato ${c.aspect}.`, `Personaggio "${ch.name || ''}": ${ch.mode === 'libero' ? ch.prompt || '' : guided(ch.answers)}`, ...its.map(i => `Articolo: ${i.name || ''} (${i.cat || ''}). ${i.fit || ''} ${i.note || ''}`), c.type === 'video' && c.speech ? `Battuta detta in camera${c.audio ? `, audio di ${(+c.audioSec).toFixed(1)} secondi` : ''}: "${c.speech}"` : '', sc ? `Scenario fisso scelto, da non cambiare: ${sc.name || ''}. ${sc.desc || ''}` : '', `Le immagini allegate sono, in ordine: il personaggio, poi gli articoli${sc ? ', infine lo sfondo esatto che si vede alle spalle: conta più della descrizione dello scenario, non aggiungere arredi che non mostra' : ''}.`, `Richiesta dell'utente: ${c.desc}`].filter(Boolean).join('\n');
    const r = await api('review', { id: uid(), target_id: id, text, refs: [refPath(ch, 'primo_piano'), ch.views?.fronte, ...its.map(itMain).slice(0, 3), sc && placeOf(sc, c)].filter(Boolean) });
    c.review = r; c.variant = null; save('content', id); refresh(); toast('Revisione pronta.');
  },
  variant(i) { const c = D('content', cur.id); c.variant = +i; c.final = c.review.varianti[i].prompt; save('content', cur.id); route(); },
  useMine() { const c = D('content', cur.id); c.final = c.desc; c.variant = null; save('content', cur.id); route(); },
  pickStd(k) { const c = D('content', cur.id), l = c.std || []; c.std = l.includes(k) ? l.filter(x => x !== k) : [...l, k]; save('content', cur.id); route(); },
  async launch() { const id = cur.id, c = D('content', id), std = stdOf(c); if (std.length) return launch(std.map(x => ({ slot: 'std-' + x[0], job: stdJob(c, 'std-' + x[0]) })), 'content', cur.id, std.length === 1 ? 'Genera la foto' : `Genera ${std.length} foto`); if (!(c.final || '').trim()) return toast('Scegli una variante, oppure usa la tua descrizione.'); const video = c.type === 'video'; if (video && !await speak(id)) return;
    return launch([{ slot: 'risultato', job: contentJob(c).job }], 'content', id, video ? 'Genera il video' : 'Genera la foto', video && c.audio ? `<label>La voce che entra nel video</label><audio controls src="${esc(S.urls[c.audio])}"></audio>` : ''); },
  open(arg) { const [jid, p] = arg.split('|'), j = S.jobs[jid], u = S.urls[p]; open(`${/mp4$/.test(p) ? `<video src="${esc(u)}" controls autoplay playsinline loop></video>` : `<img src="${esc(u)}" alt="">`}<div class="row"><button data-act="download" data-arg="${esc(p)}">Scarica</button>${j.target_kind === 'content' ? `<button class="alt" data-act="shop" data-arg="${esc(arg)}">Manda su Shopify</button>` : ''}${cur.kind === 'content' ? '' : `<button class="alt" data-act="toContent" data-arg="${j.target_id}">Apri il contenuto</button>`}<button class="alt" data-act="close">Chiudi</button><button class="text danger" data-act="delJob" data-arg="${jid}">Elimina</button></div><p class="small soft" style="margin-top:10px">${esc(nameOf(j.provider === 'openai' ? 'openai' : j.model))}, ${usd(j.cost_usd)}. Se lo pubblichi, segnala che è fatto con l'AI.</p>${(j.params.shopify || []).filter(x => x.path === p).map(x => `<p class="small soft">Mandato su Shopify il ${new Date(x.at).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' })}: <a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a>${x.id ? ` <button class="text" data-act="shopCard" data-arg="${esc(x.id)}">Scheda prodotto</button>` : ''}</p>`).join('')}<details><summary>Prompt usato</summary><p class="small" style="white-space:pre-wrap">${esc(j.params.prompt)}</p></details>`); },
  shop(arg) {
    if (!S.keys.shopify) return A.shopHow();
    const j = S.jobs[arg.split('|')[0]], c = D('content', j.target_id), it = (c?.items || []).map(i => D('item', i)?.name).filter(Boolean).join(' e ');
    P = { content: j.target_id, pick: [arg], mode: 'existing', q: '', list: null, product: null, title: it, alt: it, version: '' };
    shopSheet(); shopSearch();
  },
  shopPick(a) { if (P.pick.includes(a)) { if (P.pick.length === 1) return toast('Serve almeno un contenuto.'); P.pick = P.pick.filter(x => x !== a); } else if (P.pick.length > 7) return toast('Al massimo 8 alla volta.'); else P.pick.push(a); shopSheet(); },
  shopMode(m) { P.mode = m; shopSheet(); if (m === 'existing' && !P.list) shopSearch(); },
  shopVersion(v) { P.version = v; shopSheet(); },
  shopProduct(id) { P.product = P.list.find(p => p.id === id); $('#shoplist').innerHTML = shopList(); },
  async shopSend() {
    const me = P, what = shopKinds();
    if (P.mode === 'existing' && !P.product) return toast('Scegli il prodotto.');
    if (P.mode === 'new' && !P.title.trim()) return toast('Scrivi il nome del prodotto.');
    const again = P.pick.some(a => { const [j, p] = a.split('|'); return (S.jobs[j].params.shopify || []).some(x => x.path === p && x.mode === P.mode && (P.mode !== 'existing' || x.id === P.product.id)); });
    const text = P.mode === 'existing' ? `${what} in fondo alla galleria di "${P.product.title}". ${P.product.status === 'ACTIVE' ? 'Il prodotto è online: si vedrà subito sul sito.' : 'Il prodotto non è visibile sul sito.'}`
      : P.mode === 'new' ? `Nuovo prodotto in bozza "${P.title.trim()}" con ${what}, ${P.version ? 'versione ' + (P.version === 'night' ? 'Night' : 'Standard') : 'per tutte e due le versioni del sito'}. Sul sito non si vede finché non lo metti online tu.${S.keys.claude ? ' Claude compila subito la scheda, per circa 5 centesimi.' : ''}` : `${what} tra i file del negozio. Sul sito non cambia niente.`;
    if (!await ask('Mando su Shopify?', text, 'Manda', again ? '<p class="note">Lo hai già mandato qui: diventerebbe un doppione.</p>' : '')) { P = me; return shopSheet(); }
    open('<h2>Invio a Shopify</h2><p style="margin-top:8px" role="status">Ci vuole meno di un minuto. Tieni aperta questa pagina.</p>');
    let r; try { r = await api('shopify_send', { items: me.pick.map(a => { const [job, path] = a.split('|'); return { job, path }; }), mode: me.mode, product: me.product?.id, title: me.title, alt: me.alt, version: me.version }); }
    catch (e) { if (e.code === 'locked') throw e; P = me; shopSheet(); return toast(e.code === 'offline' ? 'Connessione persa: prima di riprovare guarda su Shopify se è arrivato.' : e.message); }
    for (const id in r.sent) if (S.jobs[id]) S.jobs[id].params.shopify = r.sent[id];
    P = null;
    if (me.mode === 'new' && r.to.id && r.failed < r.count && S.keys.claude) {
      open('<h2>Mandato su Shopify</h2><p style="margin-top:8px" role="status">Ora Claude compila la scheda: descrizione, categoria, codice e testi per Google. Ci vuole circa mezzo minuto.</p>');
      try {
        await cardOpen(r.to.id); await cardCompile(); cardKeep(); const guess = F.guess, missing = F.missing, card = (await api('shopify_card_save', { product: r.to.id, changes: cardChanges() })).card;
        cardStored(card); Object.assign(F, { guess, missing }); return cardEnd('Prodotto creato', `${card.title} è su Shopify, in bozza, con la scheda compilata da Claude.${guess.length ? ' Peso e codice doganale sono stime: controllali.' : ''}`);
      } catch (e) { if (e.code === 'locked') throw e; toast('Prodotto creato, ma la scheda è da completare: ' + e.message); }
    }
    open(`<h2>${r.failed === r.count ? 'Shopify non ha accettato il file' : 'Mandato su Shopify'}</h2><p style="margin-top:8px">${r.failed ? `${r.failed === 1 ? 'Un file non è stato accettato' : r.failed + ' file non sono stati accettati'}${r.reason ? ': ' + esc(r.reason) : ''}. ` : ''}${r.failed < r.count ? `Lo trovi in "${esc(r.to.title)}".${r.mode === 'new' ? ' La scheda è ancora da completare.' : ''}${r.waiting ? ' Shopify lo sta ancora preparando: può volerci qualche minuto.' : ''}` : ''}</p><div class="row">${r.to.id && r.failed < r.count ? `<button class="go" data-act="shopCard" data-arg="${esc(r.to.id)}">${r.mode === 'new' ? 'Completa la scheda' : 'Scheda prodotto'}</button>` : ''}<a class="button ${r.to.id && r.failed < r.count ? 'alt' : 'go'}" href="${esc(r.to.url)}" target="_blank" rel="noopener">Apri su Shopify</a><button class="alt" data-act="close">Chiudi</button></div>`);
  },
  shopCards() {
    if (!S.keys.shopify) return A.shopHow();
    P = { card: true, q: '', list: null };
    open('<h2>Prodotti nel negozio</h2><p class="small soft" style="margin-top:6px">Tocca un prodotto per completare o correggere la sua scheda.</p><label for="shopq">Cerca il prodotto</label><input id="shopq" type="search" autocomplete="off" placeholder="Nome del prodotto"><div class="list" id="shoplist" style="margin:12px 0"></div><button class="alt" data-act="close">Chiudi</button>');
    $('#shoplist').innerHTML = shopList(); return shopSearch();
  },
  async shopCard(id) {
    if (!S.keys.shopify) return A.shopHow();
    P = null; open('<h2>Scheda prodotto</h2><p style="margin-top:8px" role="status">Leggo la scheda da Shopify…</p>');
    await cardOpen(id); cardSheet();
  },
  cardReset() { store.set('card.' + F.card.id, null); Object.assign(F, { v: cardForm(F.card), found: false, before: null, missing: null, guess: null }); cardSheet(); },
  cardVersion(k) { F.v.version = k; cardKeep(); const y = sheet.scrollTop; cardSheet(); sheet.scrollTop = y; },
  cardSizes(t) { F.v.sizes = t; $('#csizes').value = t; $('#cqty').innerHTML = qtyHtml(); cardKeep(); },
  cardUndo() { F.v = F.before; F.before = null; F.missing = null; F.guess = null; cardKeep(); cardSheet(); },
  async cardWrite() {
    const me = F, y = sheet.scrollTop; cardSheet(true); sheet.scrollTop = y;
    try { await cardCompile(); } finally { if (F === me) { cardKeep(); if (sheet.open && $('#cnotes')) { cardSheet(); sheet.scrollTop = y; } } }
  },
  async cardSave() {
    const me = F, d = cardDiff(); if (!d.length) return toast('È già tutto salvato.');
    let changes; try { changes = cardChanges(d); } catch (e) { return toast(e.message); }
    const gone = changes.sizes ? me.card.sizes.filter(x => !changes.sizes.some(y => y.toLowerCase() === x.toLowerCase())) : [], live = me.card.status === 'ACTIVE';
    if (live || gone.length) {
      if (!await ask('Salvo su Shopify?', `Cambia: ${d.map(k => CARD_NAMES[k] + (k === 'price' ? ' ' + priceText(changes.price) + ' €' : '')).join(', ')}.${gone.length ? ` Vengono tolte le taglie ${gone.join(', ')}.` : ''}${live ? ' Il prodotto è online: si vede subito sul sito.' : ''}`, 'Salva')) { F = me; return cardSheet(); }
    }
    open('<h2>Scheda prodotto</h2><p style="margin-top:8px" role="status">Salvo su Shopify…</p>');
    let card; try { card = (await api('shopify_card_save', { product: me.card.id, changes })).card; }
    catch (e) { if (e.code === 'locked') throw e; F = me; cardSheet(); return toast(e.message); }
    F = me; cardStored(card); cardEnd('Scheda salvata', card.title + ' è aggiornato su Shopify.');
  },
  async cardPublish() {
    const me = F, it = me.item && D('item', me.item), other = it?.label?.brand && !/ginger/i.test(it.label.brand);
    if (cardDiff().length) return toast('Prima salva le modifiche, poi mettilo online.');
    if (me.card.missing.length) return toast('Prima manca: ' + me.card.missing.join(', ') + '.');
    if (!await ask('Lo metto online?', `${me.card.title}, ${me.card.mixed ? 'prezzi diversi per taglia' : priceText(me.card.price) + ' €'}${me.card.sizes.length ? ', taglie ' + me.card.sizes.join(', ') : ''}. Da subito si vede e si può comprare sul sito.`, 'Metti online', other ? brandNote(it) : '')) { F = me; return cardSheet(); }
    open('<h2>Scheda prodotto</h2><p style="margin-top:8px" role="status">Lo metto online…</p>');
    try { me.card = (await api('shopify_card_publish', { product: me.card.id })).card; } catch (e) { if (e.code === 'locked') throw e; F = me; cardSheet(); return toast(e.message); }
    F = me; me.v = cardForm(me.card); cardEnd('È online', me.card.title + ' è in vendita sul sito.');
  },
  addLabel() { $('#lfile').click(); },
  labelAgain() { return readLabel(cur.id); },
  async labelOff(p) { if (!await ask('Togliere questa foto?', 'I dati già letti restano.', 'Togli')) return; const c = D('item', cur.id); c.labels = c.labels.filter(x => x !== p); if (!c.labels.length) c.label = null; save('item', cur.id); route(); },
  shopScopes() { navigator.clipboard.writeText('read_products,write_products,read_files,write_files').then(() => toast('Permessi copiati.'), () => toast('Copia non riuscita: selezionali a mano.')); },
  shopHow() {
    const l = (u, t) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`;
    open(`<h2>Collega Shopify</h2><p style="margin-top:8px">Si fa una volta sola, meglio dal computer. I due codici vanno incollati soltanto in Supabase.</p><div class="list">
      <div class="note"><b>1. Crea l'app</b><p class="small">Dal negozio Ginger Club apri ${l('https://admin.shopify.com/store/vbpu-0kq9aw-cn/settings/apps', 'Impostazioni, App')}, poi <b>Sviluppa app</b> e <b>Build apps in Dev Dashboard</b>. Premi <b>Create app</b> e, sotto "Start from Dev Dashboard", scrivi <b>Model Studio</b> e premi <b>Create</b>.</p></div>
      <div class="note"><b>2. Dai i permessi</b><p class="small">Nella versione, alla voce <b>Access</b>, incolla questi permessi e nient'altro. Il resto lascialo com'è e premi <b>Release</b>.</p><p class="small"><code style="overflow-wrap:anywhere">read_products,write_products,read_files,write_files</code></p><button class="alt" data-act="shopScopes">Copia i permessi</button></div>
      <div class="note"><b>3. Installala</b><p class="small">Premi <b>Install app</b>, scegli il negozio Ginger Club e conferma.</p></div>
      <div class="note"><b>4. Salva i due codici</b><p class="small">In <b>Settings</b> dell'app trovi Client ID e Client secret. Salvali nei ${l('https://supabase.com/dashboard/project/rjvuhvrjibeutjmfccnz/functions/secrets', 'Secrets di Supabase')} con questi nomi:</p><p class="small"><code>SHOPIFY_CLIENT_ID</code><br><code>SHOPIFY_CLIENT_SECRET</code></p></div>
      <div class="note"><b>5. Ricarica Model Studio</b><p class="small">In Conti, accanto a Shopify, leggerai "collegato".</p></div></div><button class="alt" data-act="close">Chiudi</button>`);
  },
  toContent(id) { close(); D('content', id) ? go('#contenuto-' + id) : toast('Il contenuto è stato eliminato.'); },
  async download(p) { const b = await (await fileOf(p)).blob(), a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'model-studio-' + p.split('/').pop(); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); },
  failed(id) { open(`<h2>Non riuscita</h2><p style="margin-top:8px">${esc(S.jobs[id].error)}</p><div class="row"><button class="alt" data-act="close">Chiudi</button><button class="text danger" data-act="delJob" data-arg="${id}">Togli</button></div>`); },
  async delJob(id) { const j = S.jobs[id]; if (j.results.length && !await ask('Eliminare questo risultato?', 'Il file viene cancellato e non si può recuperare.', 'Elimina')) return; await api('remove_result', { id }); j.slot = 'eliminato'; j.results = []; close(); route(); },
  moreCosts() { costAll = !costAll; $('#costs').innerHTML = vCosts(); },
  async engines() { toast('Chiedo a Higgsfield…'); await checkEngines(); route(); const n = set().engines.filter(e => e.ok).length; toast(n ? n + ' motori disponibili.' : 'Nessun motore ha risposto: controlla chiave e saldo.'); },
  async addModel(type) { const id = $('#xid').value.trim().replace(/^https?:\/\/[^/]+\/(models\/)?/, '').replace(/\/(playground|api-reference)$/, ''); if (!id) return; (set().extra ||= []).push({ id, name: id, type }); await A.engines(); },
  async logout() { if (Object.keys(pending).length && !await ask('Ci sono modifiche non ancora salvate', 'Se esci adesso le perdi.', 'Esci lo stesso')) return; store.set('code', null); store.set('pending', null); location.hash = ''; location.reload(); },
};
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
  const f = A[b.dataset.act]; if (!f) return; if (b.tagName === 'A' && !b.target) e.preventDefault();
  const slow = f.constructor.name === 'AsyncFunction' && !['yes', 'no'].includes(b.dataset.act); if (slow) b.disabled = true;
  try { await f(b.dataset.arg); } catch (err) { if (sheet.open) close(); toast(err.message); if (err.code === 'locked') vLock(err.message); } finally { if (slow && b.isConnected) b.disabled = false; }
});
document.addEventListener('input', e => {
  const f = e.target.dataset?.f; if (!f || !cur.kind) return;
  const d = D(cur.kind, cur.id), v = 'num' in e.target.dataset ? (e.target.value === '' ? null : +e.target.value) : e.target.value, [a, b] = f.split('.');
  b ? (d[a] ||= {})[b] = v : d[a] = v;
  if (f === 'speech') delete d.audio;
  if (f === 'voice.model') delete d.tryAudio;
  if (f === 'desc' && cur.kind === 'content') { // i pulsanti sotto si accendono mentre si scrive
    const ok = !!(d.character && d.items?.length && d.desc.trim());
    for (const [n, on] of [['review', S.keys.claude], ['launch', S.keys.higgsfield || (S.keys.openai && d.type !== 'video')], ['nano', true], ['gpt', true]]) { const x = view.querySelector(`[data-act="${n}"]`); if (x) { x.disabled = !(ok && on); x.closest('section').classList.toggle('off', !ok); } }
  }
  save(cur.kind, cur.id);
});
/* Foto dei capi: si allegano toccando il riquadro, tutte insieme, incollandole o trascinandole */
let slotNow = null;
function tagPhoto(c, p, k) { c.tags ||= {}; if (k) for (const x in c.tags) if (c.tags[x] === k && x !== p) delete c.tags[x]; k ? c.tags[p] = k : delete c.tags[p]; }
async function addPhotos(files, slot) {
  const id = cur.id, c = D('item', id); if (!c) return; let n = 0;
  files = files.filter(f => !f.type || f.type.startsWith('image/'));
  for (const f of files.slice(0, slot ? 1 : 12 - c.photos.length)) {
    try {
      toast(files.length > 1 ? `Allego la foto ${n + 1} di ${files.length}…` : 'Allego la foto…'); const blob = await shrink(f), u = await api('upload', { kind: 'item', id, ext: 'jpg' });
      const r = await fetch(u.url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob }); if (!r.ok) throw new Error('Caricamento non riuscito: riprova.');
      const old = slot && c.photos.find(p => c.tags?.[p] === slot); if (old) { c.photos = c.photos.filter(p => p !== old); delete c.tags[old]; if (c.opt) delete c.opt[old]; }
      c.photos.push(u.path); if (slot) tagPhoto(c, u.path, slot); n++; save('item', id, true); await loadUrls([u.path]); if (cur.id === id) route();
    } catch (err) { toast(err.message); }
  }
  if (n && !slot) toast(n === 1 ? 'Foto allegata: toccala e di\' cosa mostra.' : n + ' foto allegate: toccale e di\' cosa mostra ognuna.'); else if (n) toast('Foto allegata.');
}
document.addEventListener('dragover', e => { if (cur.kind === 'item') e.preventDefault(); });
document.addEventListener('drop', e => { if (cur.kind !== 'item' || !e.dataTransfer?.files.length) return; e.preventDefault(); const t = e.target.closest?.('[data-act=addPhoto][data-arg]'); addPhotos([...e.dataTransfer.files], t?.dataset.arg || null); });
/* I pulsanti che dipendono dai campi si aggiornano uscendo dal campo */
document.addEventListener('paste', e => {
  const f = [...(e.clipboardData?.files || [])]; if (cur.kind === 'item' && !sheet.open && f.length) { e.preventDefault(); return void addPhotos(f, null); }
  if (!$('#sheet #gfile') || !f.length) return;
  e.preventDefault(); importImages(f).catch(err => toast(err.message));
});
document.addEventListener('change', async e => {
  if (e.target.id === 'gfile') { const f = [...e.target.files]; e.target.value = ''; return importImages(f).catch(err => toast(err.message)); }
  if (e.target.dataset?.bal || e.target.dataset?.fee) {
    const n = parseFloat(e.target.value.replace(',', '.')), { bal, fee } = e.target.dataset; if (!(n >= 0 && n < 10000)) return toast('Scrivi un importo, per esempio 5,00.');
    if (bal) (set().balances ||= {})[bal] = { usd: n, at: new Date().toISOString() }; else (set().elFees ||= {})[fee] = n;
    save('settings', 'main', true); $('#costs').innerHTML = vCosts(); return toast('Salvato.');
  }
  if (e.target.id === 'cmonth') { costMonth = e.target.value; costAll = false; $('#costs').innerHTML = vCosts(); return; }
  if (e.target.id === 'pslot') { const c = D('item', cur.id), p = e.target.dataset.photo; tagPhoto(c, p, e.target.value); save('item', cur.id); close(); return route(); }
  if (e.target.id === 'cmade') return cardTyped(e);
  if (e.target.id === 'lfile') { const f = [...e.target.files]; e.target.value = ''; return addLabels(f).catch(err => toast(err.message)); }
  if (e.target.id === 'file') {
    const files = [...e.target.files]; e.target.value = ''; const k = slotNow; slotNow = null; await addPhotos(files, k);
    return;
  }
  if (e.target.dataset?.f && ['content', 'item', 'settings', 'character', 'scene'].includes(cur.kind)) { const next = e.target.tagName === 'SELECT'; if (next || cur.kind !== 'character' || ['name', 'sname'].includes(e.target.id)) setTimeout(next ? route : refresh, 0); }
});
document.addEventListener('submit', async e => {
  if (e.target.id !== 'lock') return; e.preventDefault();
  store.set('code', $('#code').value.trim()); view.innerHTML = '<p class="wait">Apro lo studio…</p>'; start();
});
async function start() {
  if (!store.get('code')) return vLock();
  try { await boot(); } catch (e) {
    if (e.code === 'locked' || e.code === 'setup') { if (e.code === 'locked') store.set('code', null); return vLock(e.message); }
    view.innerHTML = `<h1>Model Studio</h1><p>${esc(e.message)}</p><button onclick="location.reload()">Riprova</button>`;
  }
}
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
start();
