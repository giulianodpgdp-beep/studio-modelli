// Studio modelli: unico punto di accesso a dati, file e servizi esterni.
// Le chiavi stanno nei "Secrets" di Supabase, mai nell'app.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { Buffer } from "node:buffer";
import { shopify } from "./shopify.ts";

const env = (k: string) => (Deno.env.get(k) || "").trim();
const HF = env("HF_BASE") || "https://api.higgsfield.ai";
const EL = env("EL_BASE") || "https://api.elevenlabs.io";
const AN = env("AN_BASE") || "https://api.anthropic.com";
const OA = env("OA_BASE") || "https://api.openai.com";
const GG = env("GG_BASE") || "https://generativelanguage.googleapis.com";
const NANO = "gemini-nano-banana-3";
const ggKey = () => env("GEMINI_API_KEY") || env("GOOGLE_API_KEY");
const BUCKET = "studio";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-studio-code, apikey, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
class Fail extends Error {
  constructor(public code: string, msg: string, public status = 400) { super(msg); }
}

// Modelli possibili. "sure" = percorso e campi presenti nella documentazione Higgsfield;
// gli altri vengono verificati con /estimate (gratuito) prima di poter essere usati.
type Model = { id: string; name: string; type: "image" | "video"; tier?: "bozza" | "finale"; sure?: boolean; fallback: number };
const MODELS: Model[] = [
  { id: "bytedance/seedream/v5.0/pro", name: "Seedream 5.0 Pro", type: "image", sure: true, fallback: 0.054 },
  { id: "xai/grok-imagine-image-2.0", name: "Grok Image 2.0", type: "image", sure: true, fallback: 0.05 },
  { id: "bytedance/seedance-2.6/flash/reference-to-video", name: "Seedance 2.6 Flash", type: "video", tier: "bozza", sure: true, fallback: 0.12 },
  { id: "bytedance/seedance-2.6/reference-to-video", name: "Seedance 2.6", type: "video", tier: "finale", sure: true, fallback: 0.27 },
  { id: "bytedance/seedance-2.5/reference-to-video", name: "Seedance 2.5", type: "video", sure: true, fallback: 0.46 },
];
// Seedream ha due indirizzi: da zero e con immagini di riferimento
const pathOf = (j: { model: string; refs: string[] }) => j.model === "bytedance/seedream/v5.0/pro" ? j.model + (j.refs.length ? "/edit" : "/text-to-image") : j.model;
const PATH_OK = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){0,5}$/i;
const FILE_OK = /^(character|item|content|scene)\/[a-z0-9-]{1,40}\/[a-z0-9-]{1,60}\.(jpg|png|webp|mp4|wav)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Higgsfield consegna una chiave unica "id:segreto"; si accettano anche i due valori separati.
const hfKey = () => env("HF_API_KEY").replace(/^Key\s+/i, "") || (env("HF_API_KEY_ID") && env("HF_API_KEY_SECRET") ? `${env("HF_API_KEY_ID")}:${env("HF_API_KEY_SECRET")}` : "");
const needHF = () => { if (!hfKey()) throw new Fail("missing_key", "Manca la chiave di Higgsfield. Aggiungila nei Secrets di Supabase.", 409); };
const hfHeaders = () => ({ Authorization: "Key " + hfKey(), "Content-Type": "application/json" });
const need = (name: string, ...keys: string[]) => {
  if (keys.some((k) => !env(k))) throw new Fail("missing_key", `Manca la chiave di ${name}. Aggiungila nei Secrets di Supabase.`, 409);
};

async function hf(path: string, init: RequestInit = {}) {
  needHF();
  const r = await fetch(HF + path, { ...init, headers: { ...hfHeaders(), ...(init.headers || {}) } });
  const t = await r.text();
  let b: any = {};
  try { b = JSON.parse(t); } catch { b = { detail: t.slice(0, 300) }; }
  if (!r.ok) {
    const d = typeof b.detail === "string" ? b.detail : JSON.stringify(b.detail || b).slice(0, 400);
    if (r.status === 401) throw new Fail("bad_key", "Higgsfield non riconosce la chiave. Copiala di nuovo per intero.", 409);
    if (r.status === 403) throw new Fail("no_credit", "Higgsfield ha rifiutato: di solito vuol dire saldo esaurito. " + d, 409);
    if (r.status === 429) throw new Fail("busy", "Higgsfield è occupato: riprova tra poco.", 429);
    throw new Fail("hf_" + r.status, "Higgsfield: " + d, 422);
  }
  return b;
}

type Job = {
  type: "image" | "video"; provider: "higgsfield" | "openai" | "google"; model: string; prompt: string; refs: string[];
  aspect: string; duration?: number; resolution?: string; audio?: string | null; sound?: boolean;
};
function cleanJob(j: any): Job {
  if (!j || !["image", "video"].includes(j.type)) throw new Fail("bad", "Tipo di contenuto non valido.");
  const provider = ["openai", "google"].includes(j.provider) ? j.provider : "higgsfield";
  if (provider !== "higgsfield" && j.type === "video") throw new Fail("bad", "Questo motore è usato solo per le immagini.");
  if (provider === "higgsfield" && !PATH_OK.test(j.model || "")) throw new Fail("bad", "Modello non valido.");
  const prompt = String(j.prompt || "").trim();
  if (!prompt) throw new Fail("bad", "Scrivi il prompt.");
  if (prompt.length > 8000) throw new Fail("bad", "Il prompt è troppo lungo.");
  const refs = (Array.isArray(j.refs) ? j.refs : []).slice(0, 10);
  if (refs.some((p: string) => !FILE_OK.test(p))) throw new Fail("bad", "Immagine di riferimento non valida.");
  if (j.audio && !FILE_OK.test(j.audio)) throw new Fail("bad", "Audio non valido.");
  if (j.type === "video" && !refs.length) throw new Fail("bad", "Per il video serve almeno un'immagine del personaggio.");
  return {
    type: j.type, provider, model: provider === "openai" ? "gpt-image-2.6-flare" : provider === "google" ? NANO : j.model, prompt, refs,
    aspect: ["9:16", "3:4", "1:1", "4:3", "16:9"].includes(j.aspect) ? j.aspect : "3:4",
    duration: Math.min(30, Math.max(4, Math.round(+j.duration || 5))),
    resolution: j.type === "video" ? (["720p", "1080p"].includes(j.resolution) ? j.resolution : "720p") : "1k",
    audio: j.audio || null, sound: !!j.sound,
  };
}
function hfBody(j: Job, imgs: string[], audio?: string) {
  const b: Record<string, unknown> = { prompt: j.prompt, aspect_ratio: j.aspect };
  if (imgs.length) b.image_urls = imgs;
  if (j.type === "video") {
    b.duration = j.duration; b.resolution = j.resolution; b.generate_audio = !!(audio || j.sound); b.bitrate_mode = "standard";
    if (audio) b.audio_urls = [audio];
  } else { b.resolution = j.model.includes("seedream") ? "1.5k" : "1k"; if (j.model.startsWith("xai/")) b.quality = "medium"; }
  return b;
}
export function perSecond(text: string, res: string) {
  const m = text.match(new RegExp(res + "\\s*:?\\s*\\$\\s*(\\d+(?:\\.\\d+)?)", "i"));
  const n = m ? parseFloat(m[1]) : 0;
  return n > 0 && n < 20 ? n : 0;
}
async function price(j: Job): Promise<{ usd: number; exact: boolean; list?: boolean; error?: string }> {
  if (j.provider === "openai") return { usd: 0.065 + 0.008 * j.refs.length, exact: false };
  // listino Google: 0,0504 $ a immagine 2K, più le foto di riferimento e il ragionamento (poco)
  if (j.provider === "google") return { usd: 0.056 + 0.002 * j.refs.length, exact: false };
  const m = MODELS.find((x) => x.id === j.model);
  const guess = (m?.fallback ?? (j.type === "video" ? 0.3 : 0.08)) * (j.type === "video" ? j.duration! * (j.resolution === "1080p" ? 2.5 : 1) : 1);
  const body = hfBody(j, j.refs.map((_, i) => `https://example.com/input-${i + 1}.jpg`), j.audio ? "https://example.com/voice.wav" : undefined);
  try {
    const r = await hf("/estimate/" + pathOf(j), { method: "POST", body: JSON.stringify(body) });
    const usd = parseFloat(r.usd);
    if (isFinite(usd)) return { usd, exact: true };
    // Per i video arriva un listino a parole: si usa la prima tariffa (senza video di riferimento), prima degli sconti
    const rate = j.type === "video" ? perSecond(String(r.pricing_description || ""), j.resolution!) : 0;
    if (rate) return { usd: rate * j.duration!, exact: true, list: true };
    return { usd: guess, exact: false, error: "prezzo non leggibile: " + JSON.stringify(r).slice(0, 400) };
  } catch (e) {
    if (e instanceof Fail && ["missing_key", "bad_key"].includes(e.code)) throw e;
    return { usd: guess, exact: false, error: (e as Error).message };
  }
  return { usd: guess, exact: false };
}

async function getFile(path: string): Promise<Blob> {
  const { data, error } = await db.storage.from(BUCKET).download(path);
  if (error || !data) throw new Fail("file", "Non trovo uno dei file salvati.");
  return data;
}
const mimeOf = (p: string) => ({ jpg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", wav: "audio/wav" } as any)[p.split(".").pop()!];
async function toHF(path: string): Promise<string> {
  const [file, u] = await Promise.all([
    getFile(path),
    hf("/files/generate-upload-url", { method: "POST", body: JSON.stringify({ content_type: mimeOf(path) }) }),
  ]);
  const r = await fetch(u.upload_url, { method: "PUT", headers: u.upload_headers || { "Content-Type": mimeOf(path) }, body: await file.arrayBuffer() });
  await r.body?.cancel();
  if (!r.ok) throw new Fail("upload", "Invio dell'immagine a Higgsfield non riuscito.");
  return u.public_url;
}
async function put(path: string, body: ArrayBuffer | Uint8Array, type: string) {
  const { error } = await db.storage.from(BUCKET).upload(path, body, { contentType: type, upsert: true });
  if (error) throw new Fail("storage", "Archivio: " + error.message);
}
const setJob = async (id: string, v: Record<string, unknown>) => {
  const { data, error } = await db.from("studio_jobs").update(v).eq("id", id).select().single();
  if (error) throw new Fail("db", error.message, 500);
  return data;
};

async function monthSpend() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  const { data, error } = await db.from("studio_jobs").select("cost_usd,status").gte("created_at", `${p.year}-${p.month}-01T00:00:00+01:00`).neq("status", "failed").limit(5000);
  if (error) throw new Fail("db", error.message, 500);
  return (data || []).reduce((s, r) => s + Number(r.cost_usd), 0);
}
async function settings() {
  const { data } = await db.from("studio_docs").select("data").eq("kind", "settings").eq("id", "main").maybeSingle();
  return (data?.data || {}) as any;
}

async function runOpenAI(id: string, j: Job, kind: string, tid: string) {
  try {
    const size = ({ "9:16": "864x1536", "3:4": "1024x1360", "1:1": "1024x1024", "4:3": "1360x1024", "16:9": "1536x864" } as any)[j.aspect];
    let r: Response;
    const auth = { Authorization: "Bearer " + env("OPENAI_API_KEY") };
    if (j.refs.length) {
      const f = new FormData();
      f.set("model", j.model); f.set("prompt", j.prompt); f.set("size", size); f.set("quality", "medium");
      const files = await Promise.all(j.refs.map(getFile));
      files.forEach((b, i) => f.append("image[]", new File([b], `ref-${i + 1}.${j.refs[i].split(".").pop()}`, { type: mimeOf(j.refs[i]) })));
      r = await fetch(OA + "/v1/images/edits", { method: "POST", headers: auth, body: f });
    } else {
      r = await fetch(OA + "/v1/images/generations", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ model: j.model, prompt: j.prompt, size, quality: "medium" }) });
    }
    const b = await r.json();
    if (!r.ok) throw new Error(b?.error?.message || "OpenAI " + r.status);
    const bytes = Uint8Array.from(atob(b.data[0].b64_json), (c) => c.charCodeAt(0));
    const path = `${kind}/${tid}/${id}-1.png`;
    await put(path, bytes, "image/png");
    await setJob(id, { status: "done", results: [path], finished_at: new Date().toISOString() });
  } catch (e) {
    await setJob(id, { status: "failed", error: String((e as Error).message).slice(0, 500), finished_at: new Date().toISOString() });
  }
}

// Nano Banana 3, direttamente da Google: risponde con l'immagine nella stessa richiesta
async function runGoogle(id: string, j: Job, kind: string, tid: string) {
  try {
    const pics = await Promise.all(j.refs.map(async (p) => ({ type: "image", mime_type: mimeOf(p), data: Buffer.from(await (await getFile(p)).arrayBuffer()).toString("base64") })));
    const r = await fetch(GG + "/v1beta/interactions", {
      method: "POST", signal: AbortSignal.timeout(140e3), headers: { "x-goog-api-key": ggKey(), "Content-Type": "application/json" },
      body: JSON.stringify({ model: j.model, store: false, input: [{ type: "text", text: j.prompt }, ...pics], response_format: { type: "image", mime_type: "image/jpeg", aspect_ratio: j.aspect, image_size: "2K" } }),
    });
    const b: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const m = String(b?.error?.message || r.status);
      throw new Error(r.status === 401 || r.status === 403 || /api key/i.test(m) ? "Google non accetta la chiave: controlla GEMINI_API_KEY e che il progetto abbia la fatturazione attiva. " + m : r.status === 429 ? "Google ha rifiutato per limite o credito esaurito. " + m : "Google: " + m);
    }
    const parts = (b.steps || []).filter((x: any) => x?.type === "model_output").flatMap((x: any) => Array.isArray(x.content) ? x.content : []);
    const img = parts.filter((x: any) => x?.type === "image" && x.data).pop() || (b.output_image?.data ? b.output_image : null);
    if (!img) throw new Error("Nano Banana non ha creato l'immagine: " + (parts.map((x: any) => x?.text).filter(Boolean).join(" ").slice(0, 300) || "di solito è il filtro contenuti. Cambia il prompt o le foto."));
    const type = img.mime_type || "image/jpeg", ext = type.includes("png") ? "png" : type.includes("webp") ? "webp" : "jpg", path = `${kind}/${tid}/${id}-1.${ext}`;
    await put(path, new Uint8Array(Buffer.from(img.data, "base64")), mimeOf(path));
    const u = b.usage || {}, usd = 0.0504 + (Number(u.total_input_tokens) || 1120 * j.refs.length) * 1.5e-6 + (Number(u.total_thought_tokens) || 0) * 7.5e-6;
    await setJob(id, { status: "done", results: [path], cost_usd: +usd.toFixed(4), finished_at: new Date().toISOString() });
  } catch (e) {
    const slow = (e as Error).name === "TimeoutError";
    await setJob(id, { status: "failed", error: (slow ? "Google ci ha messo troppo: riprova." : String((e as Error).message)).slice(0, 500), finished_at: new Date().toISOString() });
  }
}

async function run(b: any) {
  const j = cleanJob(b.job);
  const { id, target_kind: kind, target_id: tid } = b;
  if (!UUID.test(id || "") || !["character", "content", "scene", "item"].includes(kind) || !/^[a-z0-9-]{1,40}$/.test(tid || "")) throw new Fail("bad", "Richiesta non valida.");
  if (j.provider === "openai") need("OpenAI", "OPENAI_API_KEY");
  else if (j.provider === "google") { if (!ggKey()) throw new Fail("missing_key", "Manca la chiave di Gemini. Aggiungila nei Secrets di Supabase con il nome GEMINI_API_KEY.", 409); }
  else needHF();
  const old = await db.from("studio_jobs").select().eq("id", id).maybeSingle();
  if (old.data) return old.data;
  const [p, spent, s] = await Promise.all([price(j), monthSpend(), settings()]);
  if (p.error && !MODELS.find((m) => m.id === j.model)?.sure) throw new Fail("model", "Questo motore non accetta la richiesta: " + p.error + " Apri Impostazioni e premi Verifica motori.", 422);
  const cap = Number(s.cap ?? 60);
  if (spent + p.usd > cap && !b.over) throw new Fail("cap", `Con questa generazione superi il tetto mensile di ${cap} $ (speso finora ${spent.toFixed(2)} $).`, 402);
  const ins = await db.from("studio_jobs").insert({
    id, type: j.type, provider: j.provider, model: j.model, target_kind: kind, target_id: tid, slot: String(b.slot || "").slice(0, 40) || null,
    params: { prompt: j.prompt, refs: j.refs, aspect: j.aspect, duration: j.type === "video" ? j.duration : undefined, resolution: j.resolution, audio: j.audio || undefined },
    cost_usd: p.usd, cost_exact: p.exact,
  }).select().single();
  if (ins.error) throw new Fail("db", ins.error.message, 500);
  if (j.provider !== "higgsfield") {
    const job = await setJob(id, { status: "running" }), work = (j.provider === "google" ? runGoogle : runOpenAI)(id, j, kind, tid);
    (globalThis as any).EdgeRuntime?.waitUntil?.(work);
    return job;
  }
  try {
    const imgs = await Promise.all(j.refs.map(toHF));
    const audio = j.audio ? await toHF(j.audio) : undefined;
    const r = await hf("/" + pathOf(j), { method: "POST", headers: { "Idempotency-Key": id }, body: JSON.stringify(hfBody(j, imgs, audio)) });
    if (!UUID.test(r.request_id || "") && !/^[\w-]{6,80}$/.test(r.request_id || "")) throw new Fail("hf", "Risposta inattesa da Higgsfield.");
    return await setJob(id, { status: "running", request_id: r.request_id });
  } catch (e) {
    return await setJob(id, { status: "failed", error: String((e as Error).message).slice(0, 500), finished_at: new Date().toISOString() });
  }
}

async function pollOne(job: any) {
  if (job.provider !== "higgsfield" || !job.request_id) {
    if (Date.now() - Date.parse(job.created_at) > 6 * 60e3) return setJob(job.id, { status: "failed", error: "Tempo scaduto: riprova.", finished_at: new Date().toISOString() });
    return job;
  }
  const r = await hf(`/requests/${job.request_id}/status`);
  if (r.status === "failed" || r.status === "nsfw" || r.status === "canceled") {
    const why = r.status === "nsfw" ? "Bloccato dal filtro contenuti del motore. Cambia il prompt o le foto." : r.status === "canceled" ? "Annullato." : "Generazione non riuscita" + (typeof r.error === "string" ? ": " + r.error : ". Di solito non viene addebitata.");
    return setJob(job.id, { status: "failed", error: why.slice(0, 500), finished_at: new Date().toISOString() });
  }
  if (r.status !== "completed") return job;
  const urls: string[] = job.type === "video" ? [r.video?.url].filter(Boolean) : (r.images || []).map((x: any) => x.url).filter(Boolean);
  if (!urls.length) return setJob(job.id, { status: "failed", error: "Il motore ha finito senza restituire file.", finished_at: new Date().toISOString() });
  const paths: string[] = [];
  for (let i = 0; i < urls.length; i++) {
    if (!/^https:\/\//.test(urls[i]) && !env("HF_BASE")) continue;
    const f = await fetch(urls[i]);
    if (!f.ok) throw new Fail("download", "Scarico il risultato tra poco.", 503);
    const type = job.type === "video" ? "video/mp4" : (f.headers.get("content-type") || "image/png").split(";")[0];
    const ext = ({ "video/mp4": "mp4", "image/jpeg": "jpg", "image/webp": "webp" } as any)[type] || "png";
    const path = `${job.target_kind}/${job.target_id}/${job.id}-${i + 1}.${ext}`;
    await put(path, await f.arrayBuffer(), mimeOf(path));
    paths.push(path);
  }
  return setJob(job.id, { status: "done", results: paths, finished_at: new Date().toISOString() });
}

async function signed(paths: string[]) {
  const ok = [...new Set(paths)].filter((p) => FILE_OK.test(p));
  const out: Record<string, string> = {};
  for (let i = 0; i < ok.length; i += 200) {
    const { data } = await db.storage.from(BUCKET).createSignedUrls(ok.slice(i, i + 200), 86400);
    (data || []).forEach((d) => { if (d.signedUrl && d.path) out[d.path] = d.signedUrl; });
  }
  return out;
}

async function el(path: string, body?: unknown, raw = false) {
  need("ElevenLabs", "ELEVENLABS_API_KEY");
  const r = await fetch(EL + path, { method: body ? "POST" : "GET", headers: { "xi-api-key": env("ELEVENLABS_API_KEY"), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) {
    let m = ""; try { const e = await r.json(); m = e?.detail?.message || JSON.stringify(e.detail || e); } catch { /* niente dettagli */ }
    throw new Fail(r.status === 401 ? "bad_key" : "el", "ElevenLabs: " + (m || r.status).toString().slice(0, 300), 422);
  }
  return raw ? r.arrayBuffer() : r.json();
}
function wav(pcm: ArrayBuffer, rate: number) {
  const o = new Uint8Array(44 + pcm.byteLength), v = new DataView(o.buffer);
  const s = (i: number, t: string) => [...t].forEach((c, k) => (o[i + k] = c.charCodeAt(0)));
  s(0, "RIFF"); v.setUint32(4, 36 + pcm.byteLength, true); s(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, pcm.byteLength, true);
  o.set(new Uint8Array(pcm), 44);
  return o;
}

// Una richiesta a Claude con risposta in JSON. Dalla 5.6 lo schema non è garantito: si controlla e si riprova una volta.
const CLAUDE = "claude-sonnet-5-6";
const PRICE_IN = 2, PRICE_OUT = 10;
const closed = (x: any): any => Array.isArray(x) ? x.map(closed) : x && typeof x === "object" ? { ...Object.fromEntries(Object.entries(x).map(([k, v]) => [k, closed(v)])), ...(x.type === "object" ? { additionalProperties: false } : {}) } : x;
async function claude(b: any, kind: string, schema: any, system: string, messages: any[], valid: (o: any) => boolean, what: string, effort = "low") {
  need("Claude", "ANTHROPIC_API_KEY");
  let usd = 0, out: any = null, model = CLAUDE, stop = "";
  for (let n = 0; n < 2 && !out; n++) {
    const r = await fetch(AN + "/v1/messages", {
      method: "POST", headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: JSON.stringify({ model: CLAUDE, max_tokens: 12000, system, messages, output_config: { effort, format: { type: "json_schema", schema: closed(schema) } } }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (usd) break;
      const m = String(d?.error?.message || r.status);
      throw new Fail(r.status === 401 ? "bad_key" : "claude", /credit balance/i.test(m) ? "Claude: credito esaurito. Ricaricalo nella Claude Console, alla voce Billing." : "Claude: " + m, 422);
    }
    usd += ((d.usage?.input_tokens || 0) * PRICE_IN + (d.usage?.output_tokens || 0) * PRICE_OUT) / 1e6; model = d.model || model; stop = d.stop_reason || "";
    if (stop === "refusal") break;
    try { const o = JSON.parse((d.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("")); if (valid(o)) out = o; } catch { /* si riprova */ }
  }
  await db.from("studio_jobs").insert({ id: b.id, type: "review", status: "done", provider: "claude", model, target_kind: kind, target_id: b.target_id, slot: what, cost_usd: usd, finished_at: new Date().toISOString() });
  if (!out) throw new Fail("claude", stop === "refusal" ? "Claude non ha voluto rispondere a questa richiesta: prova a scriverla in un altro modo." : "La risposta di Claude è arrivata incompleta: riprova.", 502);
  return { out, usd };
}

const REVIEW_TOOL = {
  name: "revisione", description: "Consegna la revisione del prompt",
  input_schema: {
    type: "object", required: ["sintesi", "problemi", "varianti"],
    properties: {
      sintesi: { type: "string", description: "Una frase: il prompt va bene così o cosa manca" },
      problemi: { type: "array", items: { type: "object", required: ["testo", "rimedio"], properties: { testo: { type: "string" }, rimedio: { type: "string" } } } },
      varianti: { type: "array", items: { type: "object", required: ["nome", "differenza", "prompt"], properties: { nome: { type: "string" }, differenza: { type: "string", description: "In italiano, una frase" }, prompt: { type: "string", description: "Prompt completo in inglese" } } } },
    },
  },
};
async function review(b: any) {
  need("Claude", "ANTHROPIC_API_KEY");
  if (!UUID.test(b.id || "") || !/^[a-z0-9-]{1,40}$/.test(b.target_id || "")) throw new Fail("bad", "Richiesta non valida.");
  const text = String(b.text || "").slice(0, 6000);
  if (!text.trim()) throw new Fail("bad", "Descrivi prima cosa vuoi.");
  const urls = await signed((b.refs || []).slice(0, 6));
  const pics = (b.refs || []).filter((p: string) => urls[p]).map((p: string) => ({ type: "image", source: { type: "url", url: urls[p] } }));
  const { out, usd } = await claude(b, "content", REVIEW_TOOL.input_schema, "Sei il direttore della fotografia di uno studio di moda che produce foto e video con modelli generati da AI. Revisioni il prompt dell'utente prima della generazione. Parla in italiano semplice, breve e concreto; i prompt delle varianti scrivili in inglese. Regole: mantieni l'intenzione dell'utente; il capo deve restare identico alle foto (taglio, colore, tessuto, cuciture, logo) e non inventare dettagli che non vedi; la persona deve restare identica ai riferimenti ed è sempre adulta; niente contenuti sessuali. Specifica inquadratura, luce, ambiente, postura e, per i video, un'azione alla volta con tempi compatibili con la durata. Segnala i rischi reali: infilare un capo, mani e bottoni, scritte piccole, troppe azioni in pochi secondi, parlato troppo lungo. Per i gesti difficili proponi in almeno una variante uno stacco o un'azione più semplice. Dai sempre esattamente tre varianti e al massimo cinque problemi. Le tre varianti devono essere davvero diverse: fedele alla richiesta, più sicura, più creativa.", [{ role: "user", content: [...pics, { type: "text", text }] }], (o) => Array.isArray(o?.varianti) && o.varianti.length >= 1 && o.varianti.every((v: any) => v?.prompt && v?.nome), "revisione");
  return { ...out, varianti: out.varianti.slice(0, 3) };
}

const HELP_TOOL = {
  name: "risposta", description: "Risponde all'utente e consegna le proposte di prompt",
  input_schema: {
    type: "object", required: ["messaggio", "domande", "proposte"],
    properties: {
      messaggio: { type: "string", description: "Una o due frasi" },
      domande: { type: "array", description: "Solo se la risposta cambierebbe davvero il risultato, altrimenti vuoto", items: { type: "object", required: ["domanda", "opzioni"], properties: { domanda: { type: "string" }, opzioni: { type: "array", items: { type: "string", description: "Poche parole" } } } } },
      proposte: { type: "array", items: { type: "object", required: ["nome", "prompt"], properties: { nome: { type: "string", description: "Due o tre parole" }, prompt: { type: "string", description: "Testo completo in italiano, pronto da usare" }, battuta: { type: "string", description: "Solo per i video, se l'utente vuole che la persona parli" } } } },
    },
  },
};
// Claude aiuta a scrivere il prompt, a botta e risposta
async function help(b: any) {
  need("Claude", "ANTHROPIC_API_KEY");
  if (!UUID.test(b.id || "") || !["character", "content", "scene"].includes(b.kind) || !/^[a-z0-9-]{1,40}$/.test(b.target_id || "")) throw new Fail("bad", "Richiesta non valida.");
  const idea = String(b.idea || "").trim().slice(0, 3000);
  if (!idea) throw new Fail("bad", "Scrivi prima la tua idea.");
  const urls = await signed((b.refs || []).slice(0, 6));
  const pics = (b.refs || []).slice(0, 6).filter((p: string) => urls[p]).map((p: string) => ({ type: "image", source: { type: "url", url: urls[p] } }));
  const turns: any[] = [];
  for (const h of (Array.isArray(b.history) ? b.history : []).slice(-5)) {
    if (!h?.me || !h?.reply) continue;
    turns.push({ role: "user", content: String(h.me).slice(0, 3000) }, { role: "assistant", content: JSON.stringify(h.reply).slice(0, 8000) });
  }
  const role = b.topic === "voce"
    ? "Aiuti a descrivere la voce del personaggio, che ElevenLabs creerà da zero partendo dal testo. Ogni proposta descrive in modo concreto: sesso ed età, lingua italiana ed eventuale accento (leggero o marcato), timbro, altezza, ritmo, tono ed emozione, a chi sembra parlare, e chiude con la qualità audio (registrazione pulita da studio). Deve essere credibile per il personaggio descritto e adatta a presentare capi in brevi video. Lunghezza tra 150 e 600 caratteri. Non imitare persone reali o famose: se l'utente ne nomina una, proponi una voce originale e dillo. Non compilare il campo battuta."
    : b.topic === "scatto"
    ? "Aiuti a chiedere una nuova foto dello stesso posto, già mostrato nelle immagini allegate: un altro lato, un altro angolo o un dettaglio. Il prompt dice prima dove sta la camera e verso cosa guarda, rispetto alle foto allegate; poi cosa deve restare identico e si vede anche da qui (pavimento, finestre, pareti, soffitto, luce e sua direzione); poi cosa c'è a sinistra, al centro e a destra di questa inquadratura; infine cosa NON si deve vedere perché sta su un altro lato. Ragiona sulla geometria della stanza prima di scrivere. Niente persone, manichini, capi. Non compilare il campo battuta."
    : b.kind === "scene"
    ? "Aiuti a progettare uno scenario fisso: l'ambiente in cui verranno ambientati foto e video di moda, sempre uguale. Il prompt descrive solo il luogo vuoto: tipo di spazio, pareti, pavimento, arredi pochi e riconoscibili, materiali, colori, luce (direzione, morbidezza, ora del giorno), atmosfera. Descrivi il posto in modo che si possa riprendere da più lati: cosa c'è di fronte, a sinistra, a destra e alle spalle di chi riprende, più pavimento, soffitto e da dove entra la luce. Evita grandi specchi e superfici riflettenti nella zona dove sta la persona, perché i riflessi vengono sbagliati; se l'utente li vuole, mettili di lato e dillo nel messaggio. Deve restare spazio libero al centro per una persona in piedi a figura intera, e i colori non devono rubare attenzione ai capi. Niente persone, manichini, capi, loghi o scritte. Non compilare il campo battuta."
    : b.kind === "character"
    ? "Aiuti a creare il volto e il corpo di un modello o una modella che indosserà i capi in vendita. Il prompt descrive solo la persona: età, viso, pelle con le sue imperfezioni, occhi, capelli, corporatura, altezza, espressione, segni particolari. Non scrivere inquadratura, luce, sfondo o vestiti: li aggiunge l'app. Dettagli concreti e asimmetrie naturali rendono il volto credibile; evita aggettivi vuoti come bellissima o perfetta. Non copiare persone reali o famose: se l'utente ne nomina una, proponi un volto originale e dillo."
    : "Aiuti a descrivere una foto o un video in cui il personaggio indossa o mostra i capi in vendita. Il prompt descrive ambiente, luce, inquadratura, postura e azione. Non ridescrivere il volto e non inventare dettagli dei capi: li prendono dalle foto. Nei video un'azione alla volta, con tempi compatibili con la durata indicata; una battuta deve stare nella durata (circa due parole al secondo).";
  const { out, usd } = await claude(b, b.kind, HELP_TOOL.input_schema, "Lavori in uno studio di moda che produce foto e video iperrealistici con modelli generati da AI. " + role + " Parla in italiano semplice, breve e concreto. Dai sempre almeno una proposta usabile subito, e al massimo tre; fai al massimo tre domande, con 2-4 opzioni ciascuna. Se l'idea è aperta dai tre proposte davvero diverse; se l'utente chiede una modifica, dai una sola proposta: quella di prima con la modifica e il resto invariato. Le persone sono sempre adulte; niente contenuti sessuali.", [...turns, { role: "user", content: [...pics, { type: "text", text: "Situazione attuale nell'app:\n" + String(b.context || "").slice(0, 5000) + "\n\nRichiesta dell'utente: " + idea }] }], (o) => Array.isArray(o?.proposte) && o.proposte.some((p: any) => p?.prompt), b.topic === "voce" ? "aiuto voce" : "aiuto");
  return { reply: { messaggio: String(out.messaggio || ""), domande: (Array.isArray(out.domande) ? out.domande : []).filter((q: any) => q?.domanda && Array.isArray(q.opzioni)).slice(0, 3), proposte: out.proposte.filter((p: any) => p?.prompt).slice(0, 3) }, usd };
}

const CHECK_TOOL = {
  name: "controllo", description: "Consegna il controllo di coerenza delle immagini",
  input_schema: {
    type: "object", required: ["sintesi", "stessa_persona", "immagini", "priorita"],
    properties: {
      sintesi: { type: "string", description: "Una o due frasi: sono coerenti? cosa conta di più" },
      stessa_persona: { type: "string", enum: ["si", "quasi", "no"] },
      immagini: { type: "array", items: { type: "object", required: ["chiave", "giudizio", "motivo", "correzione"], properties: { chiave: { type: "string", description: "La chiave dell'immagine, esattamente come indicata" }, giudizio: { type: "string", enum: ["ottima", "buona", "accettabile", "da_rifare"] }, motivo: { type: "string", description: "Una o due frasi con ciò che si vede davvero" }, correzione: { type: "string", description: "Istruzione pronta da dare al generatore per rifarla meglio; vuota se ottima" } } } },
      priorita: { type: "string", description: "Cosa rifare per primo e perché, oppure che si può procedere" },
    },
  },
};
// Confronta le immagini di riferimento con il volto scelto
async function check(b: any) {
  need("Claude", "ANTHROPIC_API_KEY");
  if (!UUID.test(b.id || "") || !/^[a-z0-9-]{1,40}$/.test(b.target_id || "")) throw new Fail("bad", "Richiesta non valida.");
  const list = (Array.isArray(b.images) ? b.images : []).slice(0, 7).filter((x: any) => FILE_OK.test(x?.path || "") && x.path.startsWith(`character/${b.target_id}/`) && /^[a-z_]{2,20}$/.test(x.key || ""));
  if (list.length < 2) throw new Fail("bad", "Serve il volto scelto e almeno un'altra immagine.");
  const urls = await signed(list.map((x: any) => x.path));
  const content: any[] = [];
  for (const x of list) {
    if (!urls[x.path]) throw new Fail("file", "Non trovo uno dei file salvati.");
    content.push({ type: "text", text: `Immagine "${x.key}" (${String(x.name || "").slice(0, 40)}). Deve mostrare: ${String(x.want || "").slice(0, 300)}` }, { type: "image", source: { type: "url", url: urls[x.path] } });
    if (typeof x.zoom === "string" && x.zoom.length < 900000 && /^[A-Za-z0-9+/=]+$/.test(x.zoom)) content.push({ type: "text", text: `Ingrandimento del viso di "${x.key}":` }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: x.zoom } });
  }
  const keys = list.map((x: any) => x.key).filter((k: string) => k !== "volto");
  content.push({ type: "text", text: `Descrizione voluta del personaggio: ${String(b.description || "non indicata").slice(0, 2000)}\n\nConfronta ogni immagine con "volto". Non dare un giudizio a "volto": è il riferimento.` });
  const { out, usd } = await claude(b, "character", CHECK_TOOL.input_schema, "Controlli le immagini di riferimento di un personaggio inventato, generato con l'AI, che servirà a produrre foto e video di moda sempre con la stessa persona. Sei un controllore severo e onesto: non rassicurare, segnala ogni differenza che si ripeterebbe nei video. Procedi tratto per tratto: forma del viso e della mandibola, sopracciglia, forma e colore degli occhi, naso, labbra, denti, nei e lentiggini, attaccatura, lunghezza e volume dei capelli, carnagione, età apparente, corporatura (volume di braccia, busto e fianchi rispetto a \"volto\" e alla descrizione), vestiti base uguali. Controlla anche che inquadratura ed espressione siano quelle richieste (neutra vuol dire bocca chiusa, senza sorriso), e che non ci siano difetti: mani, dita, denti, asimmetrie innaturali, pelle di plastica. Una luce un po' diversa non è un difetto grave. \"da_rifare\" solo se persona, corporatura o espressione sono sbagliate in modo che rovinerebbe i video; \"accettabile\" se si può usare ma si può migliorare. Se un dettaglio non si vede, dillo invece di supporre. Scrivi in italiano semplice e breve. Nelle correzioni descrivi cosa ottenere, in modo concreto, senza citare i nomi delle immagini.", [{ role: "user", content }], (o) => Array.isArray(o?.immagini) && o.immagini.some((x: any) => keys.includes(x?.chiave)), "controllo", "medium");
  return { result: { sintesi: String(out.sintesi || ""), stessa: out.stessa_persona, priorita: String(out.priorita || ""), immagini: out.immagini.filter((x: any) => keys.includes(x?.chiave)) }, usd };
}

// Immagine fatta fuori dall'app (abbonamento ChatGPT) e riportata qui: vale come una generazione a costo zero
async function importImage(b: any) {
  const { id, target_kind: kind, target_id: tid, path } = b;
  if (!UUID.test(id || "") || !["character", "content", "scene", "item"].includes(kind) || !/^[a-z0-9-]{1,40}$/.test(tid || "") || !FILE_OK.test(path || "") || !path.startsWith(`${kind}/${tid}/`)) throw new Fail("bad", "Richiesta non valida.");
  await getFile(path);
  const { data, error } = await db.from("studio_jobs").insert({
    id, type: "image", status: "done", provider: b.from === "upload" ? "upload" : "chatgpt", model: b.from === "upload" ? "upload" : "chatgpt", target_kind: kind, target_id: tid, slot: String(b.slot || "").slice(0, 40) || null,
    params: { prompt: String(b.prompt || "").slice(0, 8000) }, cost_usd: 0, cost_exact: true, results: [path], finished_at: new Date().toISOString(),
  }).select().single();
  if (error) throw new Fail("db", error.message, 500);
  return data;
}

async function removeFolder(prefix: string) {
  for (let n = 0; n < 20; n++) {
    const { data } = await db.storage.from(BUCKET).list(prefix, { limit: 100 });
    if (!data?.length) return;
    const { error } = await db.storage.from(BUCKET).remove(data.map((f) => `${prefix}/${f.name}`));
    if (error) return;
  }
}
const okDoc = (k: string, id: string) => {
  if (!["character", "item", "content", "scene", "settings"].includes(k) || !/^[a-z0-9-]{1,40}$/.test(id || "")) throw new Fail("bad", "Richiesta non valida.");
};

const shop = shopify({
  env, file: getFile, mime: mimeOf, signed, claude,
  fail: (code, msg, status) => new Fail(code, msg, status),
  job: async (id) => UUID.test(id) ? (await db.from("studio_jobs").select().eq("id", id).maybeSingle()).data : null,
  patch: async (id, p) => { const { error } = await db.from("studio_jobs").update(p).eq("id", id); if (error) throw error; },
});

const ACTIONS: Record<string, (b: any) => Promise<unknown>> = {
  async init() {
    const [d, j, spent] = await Promise.all([
      db.from("studio_docs").select("kind,id,data,created_at,updated_at").order("created_at", { ascending: false }).limit(1000),
      db.from("studio_jobs").select().neq("type", "review").order("created_at", { ascending: false }).limit(1000),
      monthSpend(),
    ]);
    if (d.error || j.error) throw new Fail("db", (d.error || j.error)!.message, 500);
    return {
      docs: d.data, jobs: j.data, spent,
      keys: { higgsfield: !!hfKey(), elevenlabs: !!env("ELEVENLABS_API_KEY"), claude: !!env("ANTHROPIC_API_KEY"), openai: !!env("OPENAI_API_KEY"), google: !!ggKey(), shopify: shop.ready() },
      models: MODELS.map(({ id, name, type, tier, sure }) => ({ id, name, type, tier, sure: !!sure })),
    };
  },
  async save(b) {
    okDoc(b.kind, b.id);
    if (typeof b.data !== "object" || JSON.stringify(b.data).length > 200000) throw new Fail("bad", "Dati non validi.");
    const { error } = await db.from("studio_docs").upsert({ kind: b.kind, id: b.id, data: b.data, updated_at: new Date().toISOString() });
    if (error) throw new Fail("db", error.message, 500);
    return { ok: true };
  },
  async remove(b) {
    okDoc(b.kind, b.id);
    if (b.kind === "settings") throw new Fail("bad", "Richiesta non valida.");
    await removeFolder(`${b.kind}/${b.id}`);
    // le righe con un costo restano (senza file) per non falsare la spesa del mese
    await db.from("studio_jobs").update({ results: [], slot: "eliminato" }).eq("target_kind", b.kind).eq("target_id", b.id);
    const { error } = await db.from("studio_docs").delete().eq("kind", b.kind).eq("id", b.id);
    if (error) throw new Fail("db", error.message, 500);
    return { ok: true };
  },
  async remove_result(b) {
    if (!UUID.test(b.id || "")) throw new Fail("bad", "Richiesta non valida.");
    const { data } = await db.from("studio_jobs").select().eq("id", b.id).maybeSingle();
    if (data?.results?.length) await db.storage.from(BUCKET).remove(data.results);
    await setJob(b.id, { results: [], slot: "eliminato" });
    return { ok: true };
  },
  async copy(b) {
    okDoc("character", b.to);
    const map: Record<string, string> = {};
    for (const p of (b.paths || []).slice(0, 20)) {
      if (!FILE_OK.test(p)) continue;
      const n = `character/${b.to}/${p.split("/").pop()}`;
      const { error } = await db.storage.from(BUCKET).copy(p, n);
      if (!error) map[p] = n;
    }
    return { map };
  },
  async upload(b) {
    okDoc(b.kind, b.id);
    const ext = b.ext === "png" ? "png" : "jpg";
    const path = `${b.kind}/${b.id}/${crypto.randomUUID()}.${ext}`;
    if (!FILE_OK.test(path)) throw new Fail("bad", "Richiesta non valida.");
    const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
    if (error) throw new Fail("storage", error.message, 500);
    return { path, url: data.signedUrl };
  },
  async urls(b) { return { urls: await signed((b.paths || []).slice(0, 1500)) }; },
  async quote(b) { const p = await price(cleanJob(b.job)); return { ...p, spent: await monthSpend(), cap: Number((await settings()).cap ?? 60) }; },
  run,
  // Ogni spesa registrata, per il dettaglio in Conti; le generazioni non riuscite non contano
  async costs() {
    const { data, error } = await db.from("studio_jobs").select("id,type,provider,model,target_kind,target_id,slot,cost_usd,cost_exact,created_at,params").neq("status", "failed").order("created_at", { ascending: false }).limit(3000);
    if (error) throw new Fail("db", error.message, 500);
    const v: any = env("ELEVENLABS_API_KEY") ? await el("/v1/user/subscription").catch(() => null) : null;
    return {
      rows: (data || []).map(({ params, ...x }: any) => ({ ...x, cost_usd: Number(x.cost_usd), duration: params?.duration, resolution: x.type === "video" ? params?.resolution : undefined })),
      voice: v?.character_limit ? { used: v.character_count, limit: v.character_limit, reset: v.next_character_count_reset_unix, tier: String(v.tier || ""), next: v.next_invoice?.amount_due_cents != null ? v.next_invoice.amount_due_cents / 100 : null, currency: String(v.currency || "usd") } : null,
    };
  },
  async poll(b) {
    const ids = (b.ids || []).filter((x: string) => UUID.test(x)).slice(0, 12);
    const { data } = await db.from("studio_jobs").select().in("id", ids);
    const jobs = await Promise.all((data || []).map((j) => ["queued", "running"].includes(j.status) ? pollOne(j).catch(() => j) : j));
    return { jobs, spent: await monthSpend() };
  },
  async engines(b) {
    needHF();
    const extra = (b.extra || []).filter((m: any) => PATH_OK.test(m?.id || "") && ["image", "video"].includes(m.type)).slice(0, 4);
    const list = await Promise.all([...MODELS, ...extra].map(async (m: any) => {
      const p = await price(cleanJob({ type: m.type, model: m.id, prompt: "studio portrait", refs: ["character/x/a.jpg"], aspect: "9:16", duration: 5 }));
      return { id: m.id, name: m.name || m.id, type: m.type, tier: m.tier, ok: p.exact, usd: p.exact ? p.usd : null, error: p.error };
    }));
    return { list };
  },
  review,
  help,
  check,
  import: importImage,
  shopify_products: shop.products,
  shopify_send: shop.send,
  shopify_card: shop.card,
  shopify_card_save: shop.card_save,
  shopify_card_write: shop.card_write,
  shopify_card_publish: shop.card_publish,
  shopify_label: shop.label,
  async voices() {
    const r: any = await el("/v2/voices?page_size=100");
    return { voices: (r.voices || []).map((v: any) => ({ id: v.voice_id, name: v.name, category: v.category, labels: Object.values(v.labels || {}).slice(0, 4), preview: v.preview_url })) };
  },
  // Cosa dice l'anteprima della voce, parola per parola: serve a rifare la stessa frase e confrontarle
  async voice_sample(b) {
    if (!/^[A-Za-z0-9]{10,40}$/.test(b.voice || "")) throw new Fail("bad", "Scegli prima la voce del personaggio.");
    const v: any = await el(`/v1/voices/${b.voice}`);
    if (!v.preview_url) throw new Fail("el", "Questa voce non ha un'anteprima.");
    const a = await fetch(v.preview_url); if (!a.ok) throw new Fail("el", "Non riesco a leggere l'anteprima della voce.");
    const f = new FormData(); f.set("model_id", "scribe_v2"); f.set("tag_audio_events", "false"); f.set("file", new File([await a.arrayBuffer()], "voce.mp3", { type: "audio/mpeg" }));
    const r = await fetch(EL + "/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": env("ELEVENLABS_API_KEY") }, body: f }), d = await r.json().catch(() => ({}));
    if (!r.ok && /speech_to_text/.test(JSON.stringify(d))) throw new Fail("el", "Alla chiave di ElevenLabs manca il permesso Speech to Text: attivalo su ElevenLabs, nella pagina delle chiavi API, e riprova.", 409);
    if (!r.ok) throw new Fail("el", "ElevenLabs: " + String(d?.detail?.message || JSON.stringify(d.detail || r.status)).slice(0, 300), 422);
    return { preview: v.preview_url, text: d.text, language: String(d.language_code || "").slice(0, 3), words: (d.words || []).filter((x: any) => x.type === "word").map((x: any) => [x.text, x.start, x.end]), settings: v.settings || null, category: v.category, description: v.description || "", models: v.high_quality_base_model_ids || [] };
  },
  async voice_design(b) {
    const d = String(b.description || "").trim();
    if (d.length < 20) throw new Fail("bad", "Descrivi la voce con almeno 20 caratteri.");
    const t = String(b.text || "").trim();
    const r: any = await el("/v1/text-to-voice/design", { model_id: "eleven_ttv_v4", voice_description: d.slice(0, 1000), ...(t.length >= 100 ? { text: t.slice(0, 1000) } : { text: "Ciao, benvenuta nel mio studio. Oggi ti mostro un capo che secondo me ti piacerà: guarda come cade, senti che tessuto. Ti racconto come lo porto io." }) });
    return { previews: (r.previews || []).map((p: any) => ({ id: p.generated_voice_id, audio: p.audio_base_64, type: p.media_type })) };
  },
  async voice_save(b) {
    const r: any = await el("/v1/text-to-voice", { voice_name: String(b.name || "Voce").slice(0, 80), voice_description: String(b.description || "").slice(0, 1000), generated_voice_id: String(b.generated_id || "") });
    return { id: r.voice_id, name: r.name };
  },
  async tts(b) {
    okDoc(b.kind, b.id);
    const text = String(b.text || "").trim();
    if (!text || text.length > 600) throw new Fail("bad", "Il testo deve avere tra 1 e 600 caratteri.");
    if (!/^[A-Za-z0-9]{10,40}$/.test(b.voice || "")) throw new Fail("bad", "Scegli prima la voce del personaggio.");
    const model = ["eleven_v4", "eleven_v3", "eleven_multilingual_v2"].includes(b.model) ? b.model : "eleven_v4";
    const n = (v: unknown, d: number, lo = 0, hi = 1) => typeof v === "number" && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d, w = b.settings || {};
    // senza scelte nostre valgono le impostazioni proprie della voce; il seme fisso fa ripetere la stessa interpretazione
    const settings: Record<string, unknown> = { stability: n(w.stability, 0.5), similarity_boost: n(w.similarity_boost, 0.85) };
    if (model === "eleven_multilingual_v2") Object.assign(settings, { style: n(w.style, 0), speed: n(w.speed, 1, 0.7, 1.2), use_speaker_boost: w.use_speaker_boost !== false });
    const pcm = await el(`/v1/text-to-speech/${b.voice}?output_format=pcm_24000`, { text, model_id: model, ...(b.settings && model !== "eleven_v3" ? { voice_settings: settings } : {}), seed: Number.isInteger(b.seed) && b.seed >= 0 ? b.seed : 7 }, true) as ArrayBuffer;
    const path = `${b.kind}/${b.id}/${crypto.randomUUID()}.wav`;
    await put(path, wav(pcm, 24000), "audio/wav");
    return { path, seconds: pcm.byteLength / 48000 };
  },
};

async function same(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  return x.reduce((d, v, i) => d | (v ^ y[i]), 0) === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ code: "bad", error: "Metodo non valido" }, 405);
  const code = env("STUDIO_CODE");
  if (code.length < 12) return json({ code: "setup", error: "Manca il codice di accesso (STUDIO_CODE, almeno 12 caratteri) nei Secrets di Supabase." }, 503);
  if (!(await same(req.headers.get("x-studio-code") || "", encodeURI(code)))) {
    await new Promise((r) => setTimeout(r, 700));
    return json({ code: "locked", error: "Codice non corretto." }, 401);
  }
  try {
    const b = await req.json();
    if (!Object.hasOwn(ACTIONS, b.action)) return json({ code: "bad", error: "Azione sconosciuta" }, 400);
    return json(await ACTIONS[b.action](b));
  } catch (e) {
    if (e instanceof Fail) return json({ code: e.code, error: e.message }, e.status);
    console.error(e);
    return json({ code: "error", error: "Errore imprevisto: riprova." }, 500);
  }
});
