// Collegamento con il negozio Shopify: solo prodotti e file. Ordini e clienti non vengono mai toccati; i prezzi cambiano solo se li scrive l'utente nella scheda.
// Servono i Secrets SHOPIFY_CLIENT_ID e SHOPIFY_CLIENT_SECRET (app privata del negozio); SHOPIFY_SHOP è facoltativo.
type Deps = {
  env: (k: string) => string;
  fail: (code: string, msg: string, status?: number) => Error;
  file: (path: string) => Promise<Blob>;
  mime: (path: string) => string;
  job: (id: string) => Promise<any>;
  patch: (id: string, p: Record<string, unknown>) => Promise<unknown>;
  wait?: (ms: number) => Promise<void>;
  signed: (paths: string[]) => Promise<Record<string, string>>;
  claude: (b: any, kind: string, schema: any, system: string, messages: any[], valid: (o: any) => boolean, what: string, effort?: string) => Promise<{ out: any; usd: number }>;
};
const VERSION = "2026-10";
const GID = /^gid:\/\/shopify\/Product\/\d+$/;

// La descrizione si scrive come testo semplice: paragrafi, a capo ed elenchi con il trattino
export function toText(html: string) {
  const t = String(html || "").replace(/\r?\n/g, " ").replace(/<li[^>]*>\s*/gi, "\n- ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|h\d|ul|ol)>/gi, "\n\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'").replace(/&amp;/g, "&");
  return t.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function toHtml(text: string) {
  const e = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"), out: string[] = [];
  for (const block of String(text || "").replace(/\r/g, "").split(/\n\s*\n/)) {
    let par: string[] = [], li: string[] = [];
    const flush = () => { if (par.length) out.push(`<p>${par.join("<br>")}</p>`); if (li.length) out.push(`<ul>${li.map((x) => `<li>${x}</li>`).join("")}</ul>`); par = []; li = []; };
    for (const line of block.split("\n").map((x) => x.trim()).filter(Boolean)) { const m = line.match(/^[-•]\s+(.+)/); if (m ? par.length : li.length) flush(); m ? li.push(e(m[1])) : par.push(e(line)); }
    flush();
  }
  return out.join("");
}
const WRITE = {
  type: "object", required: ["descrizione", "categoria", "titolo_google", "descrizione_google", "mancano"],
  properties: {
    descrizione: { type: "string", description: "Testo semplice, senza HTML. Uno o due paragrafi brevi, poi un elenco di 3-5 righe che iniziano con '- '" },
    categoria: { type: "string", description: "Una o due parole al plurale, per esempio Cappotti, Scarpe, Borse" },
    titolo_google: { type: "string", description: "Massimo 60 caratteri, con il nome del prodotto e Ginger Club" },
    descrizione_google: { type: "string", description: "Tra 110 e 155 caratteri" },
    mancano: { type: "array", items: { type: "string", description: "Poche parole" }, description: "Informazioni utili a chi compra che non sono state fornite, le più importanti prima, massimo 4" },
  },
};
const SIZE = /^[\p{L}\p{N}][\p{L}\p{N} .,\/+-]{0,19}$/u;

export function shopify({ env, fail, file, mime, job, patch, signed, claude, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }: Deps) {
  const shop = () => (env("SHOPIFY_SHOP") || "vbpu-0kq9aw-cn").replace(/^https?:\/\//, "").replace(/\.myshopify\.com.*$/, "");
  const base = () => env("SHOPIFY_BASE") || `https://${shop()}.myshopify.com`;
  const ready = () => !!(env("SHOPIFY_CLIENT_ID") && env("SHOPIFY_CLIENT_SECRET"));
  const admin = (path: string) => `https://admin.shopify.com/store/${shop()}${path}`;
  let token = "", until = 0;

  async function access(fresh = false): Promise<string> {
    if (!ready()) throw fail("missing_key", "Shopify non è ancora collegato: mancano i due codici. Trovi i passaggi in Conti.", 409);
    if (!fresh && token && Date.now() < until) return token;
    const r = await fetch(base() + "/admin/oauth/access_token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: env("SHOPIFY_CLIENT_ID"), client_secret: env("SHOPIFY_CLIENT_SECRET") }),
    });
    const t = await r.text();
    let b: any = {}; try { b = JSON.parse(t); } catch { /* pagina di errore */ }
    if (!r.ok || !b.access_token) {
      if (/shop_not_permitted/.test(t)) throw fail("shop", "Shopify dice che l'app e il negozio sono di due organizzazioni diverse: crea l'app con lo stesso account del negozio.", 409);
      if (/not_installed|not installed/i.test(t)) throw fail("shop", "L'app esiste ma non è ancora installata sul negozio: installala dal pannello sviluppatori.", 409);
      if (r.status === 429 || r.status >= 500) throw fail("shop", "Shopify non risponde: riprova tra un minuto.", 502);
      throw fail("shop", "Shopify non riconosce i due codici: controlla di averli copiati per intero e che l'app sia installata sul negozio.", 409);
    }
    token = b.access_token; until = Date.now() + (Number(b.expires_in || 86399) - 600) * 1000;
    return token;
  }

  async function gql(query: string, variables: Record<string, unknown> = {}, again = true): Promise<any> {
    const r = await fetch(`${base()}/admin/api/${VERSION}/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await access() }, body: JSON.stringify({ query, variables }),
    });
    if (r.status === 401 && again) { await access(true); return gql(query, variables, false); }
    const b: any = await r.json().catch(() => ({}));
    const e = Array.isArray(b.errors) ? b.errors : b.errors ? [{ message: String(b.errors) }] : [];
    if (e.some((x: any) => x.extensions?.code === "ACCESS_DENIED")) throw fail("shop", "All'app di Shopify manca un permesso: servono read_products, write_products, read_files e write_files.", 409);
    if (e.some((x: any) => x.extensions?.code === "THROTTLED")) throw fail("shop", "Shopify è occupato: riprova tra un minuto.", 429);
    if (!r.ok || e.length || !b.data) throw fail("shop", "Shopify: " + String(e[0]?.message || "errore " + r.status).slice(0, 300), 422);
    return b.data;
  }
  const check = (l: any[] | undefined) => { if (l?.length) throw fail("shop", "Shopify: " + l.map((x) => x.message).join(" ").slice(0, 300), 422); };

  // Shopify riceve prima il file in un'area di passaggio, poi lo si aggancia al prodotto o ai File
  async function stage(paths: string[], name: string) {
    const list = await Promise.all(paths.map(async (p, i) => {
      const blob = await file(p), video = p.endsWith(".mp4");
      return { blob, video, mime: mime(p), filename: `${name}${paths.length > 1 ? "-" + (i + 1) : ""}.${p.split(".").pop()}` };
    }));
    const d = await gql(`mutation($input:[StagedUploadInput!]!){stagedUploadsCreate(input:$input){stagedTargets{url resourceUrl parameters{name value}} userErrors{message}}}`,
      { input: list.map((x) => ({ filename: x.filename, mimeType: x.mime, resource: x.video ? "VIDEO" : "IMAGE", httpMethod: "POST", fileSize: String(x.blob.size) })) });
    check(d.stagedUploadsCreate.userErrors);
    return await Promise.all(list.map(async (x, i) => {
      const t = d.stagedUploadsCreate.stagedTargets[i], f = new FormData();
      for (const p of t.parameters) f.append(p.name, p.value);
      f.append("file", new Blob([await x.blob.arrayBuffer()], { type: x.mime }), x.filename);
      const r = await fetch(t.url, { method: "POST", body: f });
      if (!r.ok) throw fail("shop", "Il file non è arrivato a Shopify: riprova.", 502);
      return { source: t.resourceUrl as string, video: x.video, filename: x.filename };
    }));
  }

  // Shopify lavora i file dopo averli ricevuti: si aspetta poco, poi si dice com'è andata
  async function outcome(ids: string[]) {
    let files: any[] = [];
    for (let n = 0; n < 6; n++) {
      await wait(2000);
      const d = await gql(`query($ids:[ID!]!){nodes(ids:$ids){id ... on File{fileStatus fileErrors{message}}}}`, { ids }).catch(() => null);
      files = (d?.nodes || []).filter(Boolean);
      if (files.length === ids.length && files.every((x) => ["READY", "FAILED"].includes(x.fileStatus))) break;
    }
    return { failed: files.filter((x) => x.fileStatus === "FAILED").length, reason: files.flatMap((x) => x.fileErrors || [])[0]?.message || "", waiting: ids.length - files.filter((x) => ["READY", "FAILED"].includes(x.fileStatus)).length };
  }

  const CARD = "id title status descriptionHtml productType tags seo{title description} options{id name optionValues{id name}} variants(first:100){nodes{id price selectedOptions{name value} inventoryItem{tracked}}} media(first:4){nodes{preview{image{url}}}}";
  async function card(id: string) {
    if (!GID.test(id || "")) throw fail("bad", "Scegli il prodotto.");
    const p = (await gql(`query($id:ID!){product(id:$id){${CARD}}}`, { id })).product;
    if (!p) throw fail("shop", "Questo prodotto non c'è più su Shopify.", 404);
    const v = p.variants.nodes, bare = v.length === 1 && p.options[0]?.name === "Title", one = p.options.length === 1 && v.length < 100, prices = [...new Set(v.map((x: any) => Number(x.price)))];
    return { p, view: {
      id: p.id, title: p.title, status: p.status, url: admin("/products/" + p.id.split("/").pop()), images: p.media.nodes.map((m: any) => m.preview?.image?.url).filter(Boolean),
      text: toText(p.descriptionHtml), rich: /<(?!\/?(p|br|ul|li|div|span|strong|b|em)\b)[a-z]/i.test(p.descriptionHtml || ""),
      type: p.productType || "", seoTitle: p.seo?.title || "", seoDesc: p.seo?.description || "",
      version: p.tags.includes("night") === p.tags.includes("standard") ? "" : p.tags.includes("night") ? "night" : "standard",
      simple: one, bare, option: bare ? "Taglia" : p.options[0]?.name, sizes: bare || !one ? [] : p.options[0].optionValues.map((x: any) => x.name), price: prices.length === 1 && prices[0] ? prices[0] : null, mixed: prices.length > 1,
    } };
  }

  return {
    ready,
    async card(b: any) { return { card: (await card(b.product)).view }; },
    // Si mandano a Shopify solo i campi cambiati, ricalcolati sulla scheda com'è in quel momento
    async card_save(b: any) {
      const c = b.changes || {}, { p, view } = await card(b.product), has = (k: string) => Object.hasOwn(c, k), str = (k: string, n: number) => String(c[k] ?? "").trim().slice(0, n), input: any = {};
      if (has("title")) { if (!str("title", 200)) throw fail("bad", "Il nome non può essere vuoto."); input.title = str("title", 200); }
      if (has("text")) input.descriptionHtml = toHtml(str("text", 8000));
      if (has("type")) input.productType = str("type", 80);
      if (has("seoTitle") || has("seoDesc")) input.seo = { title: has("seoTitle") ? str("seoTitle", 70) : view.seoTitle, description: has("seoDesc") ? str("seoDesc", 320) : view.seoDesc };
      if (has("version")) input.tags = [...p.tags.filter((t: string) => !["night", "standard"].includes(t)), ...(["night", "standard"].includes(c.version) ? [c.version] : [])];
      if (has("price") || has("sizes")) {
        if (!view.simple) throw fail("bad", "Questo prodotto ha più opzioni, per esempio colore e taglia: prezzo e taglie si cambiano su Shopify.");
        const price = has("price") ? Number(c.price) : null;
        if (price !== null && !(price > 0 && price < 100000)) throw fail("bad", "Scrivi un prezzo maggiore di zero, per esempio 189,00.");
        const sizes: string[] = has("sizes") ? (Array.isArray(c.sizes) ? c.sizes : []).map((x: any) => String(x).trim()) : view.sizes;
        if (sizes.length > 60 || sizes.some((x) => !SIZE.test(x)) || new Set(sizes.map((x) => x.toLowerCase())).size !== sizes.length) throw fail("bad", "Controlla le taglie: vanno separate da una virgola, senza doppioni.");
        const now = p.variants.nodes, base = price ?? Math.max(...now.map((x: any) => Number(x.price))), option = sizes.length ? view.option : "Title", names = sizes.length ? sizes : ["Default Title"];
        input.productOptions = [{ name: option, values: names.map((name) => ({ name })) }];
        input.variants = names.map((name) => {
          const old = now.find((x: any) => x.selectedOptions[0]?.name === option && x.selectedOptions[0].value.toLowerCase() === name.toLowerCase());
          // le taglie nuove seguono le altre: senza questo Shopify le crea con magazzino a zero, cioè esaurite
          return { ...(old ? { id: old.id } : { inventoryItem: { tracked: now.length > 0 && now.every((x: any) => x.inventoryItem?.tracked) } }), optionValues: [{ optionName: option, name }], price: (price ?? (old ? Number(old.price) : base)).toFixed(2) };
        });
      }
      if (!Object.keys(input).length) throw fail("bad", "Non c'è niente da salvare.");
      const d = await gql("mutation($id:ID!,$input:ProductSetInput!){productSet(identifier:{id:$id},input:$input,synchronous:true){product{id} userErrors{message}}}", { id: p.id, input });
      check(d.productSet.userErrors);
      return { card: (await card(p.id)).view };
    },
    async card_write(b: any) {
      const { view } = await card(b.product), refs = (Array.isArray(b.refs) ? b.refs : []).slice(0, 4), urls = await signed(refs);
      const pics = [...refs.map((x: string) => urls[x]).filter(Boolean), ...view.images.slice(0, refs.length ? 2 : 4).map((u: string) => u + (u.includes("?") ? "&" : "?") + "width=1000")];
      const say = [`Prodotto: ${String(b.title || view.title).slice(0, 200)}`, `Categoria attuale: ${view.type || String(b.cat || "").slice(0, 60) || "non indicata"}`, `Informazioni date dal negozio: ${String(b.notes || "").trim().slice(0, 2000) || "nessuna"}`, refs.length ? "Le prime immagini sono foto del prodotto vero; le altre lo mostrano indossato." : "Le immagini sono quelle della scheda.", `Descrizione attuale: ${String(b.text || view.text || "").slice(0, 3000) || "vuota"}`].join("\n");
      const { out, usd } = await claude(b, "item", WRITE, "Scrivi le schede prodotto di Ginger Club, marchio italiano di moda donna venduto online. Tono elegante, sobrio e concreto, dando del tu a chi legge quando serve. Descrivi solo quello che si vede chiaramente nelle foto (forma, collo, chiusura, tasche, lunghezza, colore) o che è scritto nelle informazioni del negozio. Non inventare e non far intuire materiale, composizione, fodera, paese di produzione, misure, vestibilità, lavaggio, prezzo, disponibilità o spedizione: se servono e non li hai, mettili in 'mancano'. Per l'abbigliamento la composizione del tessuto è obbligatoria: se non c'è, mettila per prima. Il cappotto o il capo è il protagonista: non parlare della modella, dello sfondo o degli altri vestiti che indossa. Niente superlativi vuoti, punti esclamativi, emoji o sconti. Se c'è già una descrizione, tieni i fatti che contiene.",
        [{ role: "user", content: [...pics.map((url) => ({ type: "image", source: { type: "url", url } })), { type: "text", text: say }] }], (o) => !!o?.descrizione && typeof o.descrizione === "string", "scheda");
      return { text: String(out.descrizione).trim(), type: String(out.categoria || "").slice(0, 80), seoTitle: String(out.titolo_google || "").slice(0, 70), seoDesc: String(out.descrizione_google || "").slice(0, 320), missing: (Array.isArray(out.mancano) ? out.mancano : []).map(String).slice(0, 4), usd };
    },
    async products(b: any) {
      const q = String(b.q || "").replace(/[^\p{L}\p{N} -]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
      const query = ["status:active,draft,unlisted", ...q.split(/[ -]+/).filter(Boolean).map((w) => `title:*${w}*`)].join(" AND ");
      const d = await gql(`query($query:String){products(first:30,query:$query,sortKey:TITLE){nodes{id title status mediaCount{count} featuredMedia{preview{image{url}}}}}}`, { query });
      return { list: d.products.nodes.map((p: any) => ({ id: p.id, title: p.title, status: p.status, media: p.mediaCount?.count ?? 0, image: p.featuredMedia?.preview?.image?.url || null })) };
    },
    async send(b: any) {
      const items = (Array.isArray(b.items) ? b.items : []).slice(0, 8), mode = b.mode;
      if (!items.length || !["existing", "new", "file"].includes(mode)) throw fail("bad", "Scegli almeno un contenuto e dove mandarlo.");
      if (mode === "existing" && !GID.test(b.product || "")) throw fail("bad", "Scegli il prodotto.");
      const title = String(b.title || "").trim().slice(0, 200), alt = String(b.alt || "").trim().slice(0, 400);
      if (mode === "new" && !title) throw fail("bad", "Scrivi il nome del nuovo prodotto.");
      await access();
      const jobs = new Map<string, any>();
      for (const x of items) {
        const j = jobs.get(x.job) || await job(String(x.job || ""));
        if (!j || j.target_kind !== "content" || !(j.results || []).includes(x.path)) throw fail("bad", "Uno dei contenuti scelti non c'è più: ricarica la pagina.");
        jobs.set(x.job, j);
      }
      const name = (alt || title || "ginger-club").normalize("NFD").replace(/[^\w\s-]/g, "").trim().toLowerCase().replace(/[\s_-]+/g, "-").slice(0, 60) || "ginger-club";
      const up = await stage(items.map((x: any) => x.path), name);
      let ids: string[], to: any;
      if (mode === "file") {
        const d = await gql(`mutation($files:[FileCreateInput!]!){fileCreate(files:$files){files{id} userErrors{message}}}`,
          { files: up.map((x) => ({ originalSource: x.source, contentType: x.video ? "VIDEO" : "IMAGE", alt, filename: x.filename })) });
        check(d.fileCreate.userErrors);
        ids = d.fileCreate.files.map((x: any) => x.id); to = { title: "File del negozio", url: admin("/content/files") };
      } else {
        const media = up.map((x) => ({ originalSource: x.source, mediaContentType: x.video ? "VIDEO" : "IMAGE", alt })), last = media.length;
        const field = mode === "new" ? "productCreate" : "productUpdate";
        const d = mode === "new"
          ? await gql(`mutation($product:ProductCreateInput!,$media:[CreateMediaInput!],$last:Int!){productCreate(product:$product,media:$media){product{id title status media(first:$last,sortKey:ID,reverse:true){nodes{id}}} userErrors{message}}}`,
            { product: { title, status: "DRAFT", tags: ["standard", "night"].includes(b.version) ? [b.version] : [] }, media, last })
          : await gql(`mutation($product:ProductUpdateInput!,$media:[CreateMediaInput!],$last:Int!){productUpdate(product:$product,media:$media){product{id title status media(first:$last,sortKey:ID,reverse:true){nodes{id}}} userErrors{message}}}`,
            { product: { id: b.product }, media, last });
        check(d[field].userErrors);
        const p = d[field].product;
        ids = p.media.nodes.map((x: any) => x.id); to = { id: p.id, title: p.title, status: p.status, url: admin("/products/" + p.id.split("/").pop()) };
      }
      // da qui il contenuto è già su Shopify: un problema nel controllo o nel registro non deve sembrare un invio fallito
      const res = await outcome(ids).catch(() => ({ failed: 0, reason: "", waiting: ids.length })), at = new Date().toISOString(), sent: Record<string, any[]> = {};
      for (const [id, j] of jobs) {
        if (res.failed === ids.length) break;
        const list = [...(j.params?.shopify || []), ...items.filter((x: any) => x.job === id).map((x: any) => ({ at, mode, path: x.path, id: to.id || null, title: to.title, url: to.url }))].slice(-20);
        try { await patch(id, { params: { ...j.params, shopify: list } }); sent[id] = list; } catch { /* resta solo senza segno "inviato" */ }
      }
      return { to, mode, count: ids.length, ...res, sent };
    },
  };
}
