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
  type: "object", required: ["descrizione", "tipo", "categoria_id", "titolo_google", "descrizione_google", "testi_foto", "peso_grammi", "codice_doganale", "mancano"],
  properties: {
    descrizione: { type: "string", description: "Testo semplice, senza HTML. Uno o due paragrafi brevi, poi un elenco di 3-5 righe che iniziano con '- '. Senza composizione, lavaggio, vestibilità e paese: l'app li aggiunge da sola sotto il testo" },
    tipo: { type: "string", description: "Una o due parole al plurale, per esempio Cappotti, Scarpe, Borse" },
    categoria_id: { type: "string", description: "Il codice della categoria più precisa tra quelle elencate, vuoto se nessuna va bene" },
    titolo_google: { type: "string", description: "Massimo 60 caratteri, con il nome del prodotto e Ginger Club" },
    descrizione_google: { type: "string", description: "Tra 110 e 155 caratteri" },
    testi_foto: { type: "array", items: { type: "string", description: "Cosa si vede, massimo 120 caratteri, senza 'foto di'" }, description: "Uno per ogni foto della scheda, nello stesso ordine" },
    peso_grammi: { type: "integer", description: "Stima del peso di spedizione in grammi, con la confezione" },
    codice_doganale: { type: "string", description: "Codice HS a 6 cifre più probabile in base a tipo, donna, materiale; vuoto se il materiale non è noto e cambierebbe il codice" },
    mancano: { type: "array", items: { type: "string", description: "Poche parole" }, description: "Informazioni utili a chi compra che non sono state fornite, le più importanti prima, massimo 4. Non elencare prezzo, taglie disponibili o spedizione" },
  },
};
const LABEL = {
  type: "object", required: ["composizione", "lavaggio", "paese", "marchio", "taglia", "dubbi"],
  properties: {
    composizione: { type: "string", description: "In italiano, come sull'etichetta: fibre in ordine decrescente con le percentuali, parti separate (Esterno: ... Fodera: ...). Per le scarpe: Tomaia: ... Fodera: ... Suola: ... Vuoto se non si legge" },
    lavaggio: { type: "string", description: "I simboli o le istruzioni di lavaggio scritti in parole semplici, in una riga. Vuoto se non si leggono" },
    paese: { type: "string", description: "Codice ISO a due lettere del paese scritto dopo Made in o Fabbricato in. Vuoto se non c'è" },
    marchio: { type: "string", description: "Il marchio scritto sull'etichetta, vuoto se non c'è o non si legge" },
    taglia: { type: "string", description: "La taglia scritta, vuoto se non c'è" },
    dubbi: { type: "string", description: "Una frase breve se qualcosa non si legge bene e va controllato, altrimenti vuoto" },
  },
};
/* Rami delle categorie ufficiali di Shopify in cui cercare, per ogni categoria dell'app */
const BRANCH: Record<string, string[]> = {
  "Giacca o cappotto": ["aa-1-10-2"], "Maglia o camicia": ["aa-1-13"], "Abito": ["aa-1-4", "aa-1-9", "aa-1-22"], "Pantaloni o gonna": ["aa-1-12", "aa-1-14", "aa-1-15", "aa-1-16"], "Scarpe": ["aa-8"], "Borsa": ["aa-5"], "Accessorio": ["aa-2", "aa-6"],
};
const TAX = "gid://shopify/TaxonomyCategory/";
const FACTS = ["comp", "fit", "care"] as const; // dati salvati come metafield "custom" e mostrati sotto la descrizione
const KEYS: Record<string, string> = { comp: "composizione", fit: "vestibilita", care: "lavaggio" };
const BLOCK = /<div class="gc-dati">[\s\S]*?<\/div>/g;
const country = (c: string) => { try { return new Intl.DisplayNames(["it"], { type: "region" }).of(c) || c; } catch { return c; } };
export function factsHtml(f: { comp?: string; fit?: string; care?: string; made?: string }) {
  const e = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\s*\n\s*/g, "<br>");
  const l = [["Composizione", f.comp], ["Vestibilità", f.fit], ["Lavaggio", f.care], ["Prodotto in", f.made ? country(f.made) : ""]].filter((x) => x[1]);
  return l.length ? `<div class="gc-dati">${l.map(([k, v]) => `<p><strong>${k}:</strong> ${e(String(v))}</p>`).join("")}</div>` : "";
}
const tail = (size: string) => size.toUpperCase().replace(/[^A-Z0-9]+/g, "");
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
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await access(), "Accept-Language": "it" }, body: JSON.stringify({ query, variables }),
    });
    if (r.status === 401 && again) { await access(true); return gql(query, variables, false); }
    const b: any = await r.json().catch(() => ({}));
    const e = Array.isArray(b.errors) ? b.errors : b.errors ? [{ message: String(b.errors) }] : [];
    if (again && e.some((x: any) => x.extensions?.code === "ACCESS_DENIED")) { await access(true); return gql(query, variables, false); }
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

  const CARD = `id title status descriptionHtml productType tags category{id name fullName} seo{title description} options{id name optionValues{id name}}
    comp:metafield(namespace:"custom",key:"composizione"){value} fit:metafield(namespace:"custom",key:"vestibilita"){value} care:metafield(namespace:"custom",key:"lavaggio"){value}
    variants(first:100){nodes{id price sku inventoryQuantity selectedOptions{name value} inventoryItem{id tracked countryCodeOfOrigin harmonizedSystemCode unitCost{amount} measurement{weight{unit value}}}}} media(first:8){nodes{id alt mediaContentType preview{image{url}}}}`;
  const GRAMS: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.3495, POUNDS: 453.592 };
  // Quantità e pubblicazione hanno bisogno di permessi in più: senza, il resto funziona lo stesso
  let scopes: Set<string> | null = null, scopesAt = 0;
  async function can() {
    if (!scopes || Date.now() - scopesAt > 60000) { scopes = new Set((await gql("{currentAppInstallation{accessScopes{handle}}}")).currentAppInstallation.accessScopes.map((x: any) => x.handle)); scopesAt = Date.now(); }
    return { stock: scopes.has("write_inventory") && scopes.has("read_locations"), publish: scopes.has("write_publications") };
  }
  async function card(id: string) {
    if (!GID.test(id || "")) throw fail("bad", "Scegli il prodotto.");
    const [d, may] = await Promise.all([gql(`query($id:ID!){product(id:$id){${CARD}}}`, { id }), can()]), p = d.product;
    if (!p) throw fail("shop", "Questo prodotto non c'è più su Shopify.", 404);
    const v = p.variants.nodes, bare = v.length === 1 && p.options[0]?.name === "Title", one = p.options.length === 1 && v.length < 100, prices = [...new Set(v.map((x: any) => Number(x.price)))];
    const same = (f: (x: any) => any) => { const l = [...new Set(v.map(f))]; return l.length === 1 ? l[0] : null; }, main = String(p.descriptionHtml || "").replace(BLOCK, "");
    const w = same((x) => Math.round((x.inventoryItem?.measurement?.weight?.value || 0) * (GRAMS[x.inventoryItem?.measurement?.weight?.unit] || 1)));
    const base = same((x) => { const t = bare ? "" : "-" + tail(x.selectedOptions[0]?.value || ""); return x.sku && x.sku.endsWith(t) ? x.sku.slice(0, x.sku.length - t.length) : x.sku || ""; });
    const view: any = {
      id: p.id, title: p.title, status: p.status, url: admin("/products/" + p.id.split("/").pop()),
      media: p.media.nodes.filter((m: any) => m.preview?.image?.url).map((m: any) => ({ id: m.id, alt: m.alt || "", url: m.preview.image.url, image: m.mediaContentType === "IMAGE" })),
      text: toText(main), rich: /<(?!\/?(p|br|ul|li|div|span|strong|b|em)\b)[a-z]/i.test(main),
      type: p.productType || "", category: p.category ? { id: p.category.id, name: p.category.fullName } : null, seoTitle: p.seo?.title || "", seoDesc: p.seo?.description || "",
      version: p.tags.includes("night") === p.tags.includes("standard") ? "" : p.tags.includes("night") ? "night" : "standard",
      simple: one, bare, option: bare ? "Taglia" : p.options[0]?.name, sizes: bare || !one ? [] : p.options[0].optionValues.map((x: any) => x.name), price: prices.length === 1 && prices[0] ? prices[0] : null, mixed: prices.length > 1,
      qty: Object.fromEntries(v.filter((x: any) => x.inventoryItem?.tracked).map((x: any) => [bare ? "" : x.selectedOptions[0]?.value, x.inventoryQuantity])),
      sku: base || "", cost: Number(same((x) => x.inventoryItem?.unitCost?.amount || 0)) || null, weight: w || null, hs: same((x) => x.inventoryItem?.harmonizedSystemCode || "") || "", made: same((x) => x.inventoryItem?.countryCodeOfOrigin || "") || "",
      comp: p.comp?.value || "", fit: p.fit?.value || "", care: p.care?.value || "", can: may,
    };
    view.missing = missing(view);
    return { p, view };
  }
  const missing = (c: any) => [!c.media.length && "foto", !c.text && "descrizione", !c.price && !c.mixed && "prezzo", !c.comp && "composizione"].filter(Boolean);

  return {
    ready,
    async card(b: any) { return { card: (await card(b.product)).view }; },
    // Si mandano a Shopify solo i campi cambiati, ricalcolati sulla scheda com'è in quel momento
    async card_save(b: any) {
      const c = b.changes || {}, { p, view } = await card(b.product), has = (k: string) => Object.hasOwn(c, k), str = (k: string, n: number) => String(c[k] ?? "").trim().slice(0, n), input: any = {};
      const next = { ...view }; for (const k of FACTS) if (has(k)) next[k] = str(k, 600);
      if (has("made")) { next.made = str("made", 2).toUpperCase(); if (next.made && !/^[A-Z]{2}$/.test(next.made)) throw fail("bad", "Scegli il paese dall'elenco."); }
      if (has("title")) { if (!str("title", 200)) throw fail("bad", "Il nome non può essere vuoto."); input.title = str("title", 200); }
      if (has("text") || has("made") || FACTS.some(has)) input.descriptionHtml = (has("text") ? toHtml(str("text", 8000)) : String(p.descriptionHtml || "").replace(BLOCK, "").trim()) + factsHtml(next);
      if (has("type")) input.productType = str("type", 80);
      if (has("category")) { if (!/^gid:\/\/shopify\/TaxonomyCategory\/[a-z0-9-]+$/.test(c.category?.id || "")) throw fail("bad", "Categoria non valida."); input.category = c.category.id; }
      if (has("seoTitle") || has("seoDesc")) input.seo = { title: has("seoTitle") ? str("seoTitle", 70) : view.seoTitle, description: has("seoDesc") ? str("seoDesc", 320) : view.seoDesc };
      if (has("version")) input.tags = [...p.tags.filter((t: string) => !["night", "standard"].includes(t)), ...(["night", "standard"].includes(c.version) ? [c.version] : [])];
      const stock = has("qty") && c.qty && typeof c.qty === "object" ? c.qty : null, goods = ["price", "sizes", "sku", "cost", "weight", "hs", "made"].some(has) || stock;
      if (goods && !view.simple) { if (has("price") || has("sizes") || stock) throw fail("bad", "Questo prodotto ha più opzioni, per esempio colore e taglia: prezzo, taglie e quantità si cambiano su Shopify."); }
      else if (goods) {
        const num = (k: string, max: number, what: string) => { const n = Number(c[k]); if (!(n > 0 && n < max)) throw fail("bad", what); return n; };
        const price = has("price") ? num("price", 100000, "Scrivi un prezzo maggiore di zero, per esempio 189,00.") : null, cost = has("cost") ? (c.cost === null ? 0 : num("cost", 100000, "Controlla il costo.")) : undefined, weight = has("weight") ? (c.weight === null ? 0 : num("weight", 100000, "Controlla il peso, in grammi.")) : undefined;
        const hs = has("hs") ? str("hs", 13).replace(/[^0-9]/g, "") : undefined; if (hs && (hs.length < 6 || hs.length > 13)) throw fail("bad", "Il codice doganale ha almeno 6 cifre.");
        const sku = has("sku") ? str("sku", 60).toUpperCase().replace(/[^A-Z0-9-]+/g, "-").replace(/^-+|-+$/g, "") : view.sku;
        const sizes: string[] = has("sizes") ? (Array.isArray(c.sizes) ? c.sizes : []).map((x: any) => String(x).trim()) : view.sizes;
        if (sizes.length > 60 || sizes.some((x) => !SIZE.test(x)) || new Set(sizes.map((x) => x.toLowerCase())).size !== sizes.length) throw fail("bad", "Controlla le taglie: vanno separate da una virgola, senza doppioni.");
        const now = p.variants.nodes, base = price ?? Math.max(...now.map((x: any) => Number(x.price))), option = sizes.length ? view.option : "Title", names = sizes.length ? sizes : ["Default Title"];
        const first = now[0]?.inventoryItem, all = now.length > 0 && now.every((x: any) => x.inventoryItem?.tracked);
        input.productOptions = [{ name: option, values: names.map((name) => ({ name })) }];
        input.variants = names.map((name) => {
          const old = now.find((x: any) => x.selectedOptions[0]?.name === option && x.selectedOptions[0].value.toLowerCase() === name.toLowerCase()), q = stock?.[sizes.length ? name : ""];
          const unit = first?.measurement?.weight, item: any = {
            // le taglie nuove seguono le altre: senza questo Shopify le crea con magazzino a zero, cioè esaurite
            ...(Number.isInteger(q) ? { tracked: true } : stock && q === null ? { tracked: false } : old ? {} : { tracked: all }),
            ...(cost !== undefined ? { cost: cost ? cost.toFixed(2) : null } : !old && view.cost ? { cost: view.cost.toFixed(2) } : {}),
            ...(weight !== undefined ? { measurement: { weight: { unit: "GRAMS", value: weight } } } : !old && unit?.value ? { measurement: { weight: { unit: unit.unit, value: unit.value } } } : {}),
            ...(hs !== undefined ? { harmonizedSystemCode: hs || null } : !old && view.hs ? { harmonizedSystemCode: view.hs } : {}),
            ...(has("made") ? { countryCodeOfOrigin: next.made || null } : !old && view.made ? { countryCodeOfOrigin: view.made } : {}),
          };
          return { ...(old ? { id: old.id } : {}), optionValues: [{ optionName: option, name }], price: (price ?? (old ? Number(old.price) : base)).toFixed(2), ...(sku && (has("sku") || !old || !old.sku) ? { sku: sku + (sizes.length ? "-" + tail(name) : "") } : {}), ...(Object.keys(item).length ? { inventoryItem: item } : {}) };
        });
      }
      const alts = has("alts") && c.alts && typeof c.alts === "object" ? Object.entries(c.alts).filter(([k]) => view.media.some((m: any) => m.id === k)).map(([id, alt]) => ({ id, alt: String(alt).trim().slice(0, 400) })) : [];
      if (!Object.keys(input).length && !alts.length) throw fail("bad", "Non c'è niente da salvare.");
      if (stock && Object.values(stock).some((q) => q !== null) && !(await can()).stock) throw fail("shop", "Per le quantità l'app di Shopify ha bisogno di un permesso in più.", 409);
      if (Object.keys(input).length) {
        const d = await gql("mutation($id:ID!,$input:ProductSetInput!){productSet(identifier:{id:$id},input:$input,synchronous:true){product{id} userErrors{message}}}", { id: p.id, input });
        check(d.productSet.userErrors);
      }
      const put = FACTS.filter((k) => has(k) && next[k]), del = FACTS.filter((k) => has(k) && !next[k] && view[k]);
      if (put.length) check((await gql("mutation($m:[MetafieldsSetInput!]!){metafieldsSet(metafields:$m){userErrors{message}}}", { m: put.map((k) => ({ ownerId: p.id, namespace: "custom", key: KEYS[k], type: "multi_line_text_field", value: next[k] })) })).metafieldsSet.userErrors);
      if (del.length) check((await gql("mutation($m:[MetafieldIdentifierInput!]!){metafieldsDelete(metafields:$m){userErrors{message}}}", { m: del.map((k) => ({ ownerId: p.id, namespace: "custom", key: KEYS[k] })) })).metafieldsDelete.userErrors);
      if (alts.length) check((await gql("mutation($f:[FileUpdateInput!]!){fileUpdate(files:$f){userErrors{message}}}", { f: alts })).fileUpdate.userErrors);
      if (stock && Object.values(stock).some((q) => Number.isInteger(q))) {
        const fresh = await gql(`query($id:ID!){product(id:$id){${CARD}} locations(first:1){nodes{id}}}`, { id: p.id }), place = fresh.locations.nodes[0]?.id;
        const quantities = fresh.product.variants.nodes.map((x: any) => ({ inventoryItemId: x.inventoryItem.id, locationId: place, quantity: stock[x.selectedOptions[0]?.name === "Title" ? "" : x.selectedOptions[0].value], changeFromQuantity: x.inventoryQuantity })).filter((x: any) => Number.isInteger(x.quantity) && x.quantity >= 0 && x.quantity < 100000 && x.quantity !== x.changeFromQuantity);
        if (quantities.length) check((await gql("mutation($input:InventorySetQuantitiesInput!,$key:String!){inventorySetQuantities(input:$input) @idempotent(key:$key){userErrors{message}}}", { input: { name: "available", reason: "correction", quantities }, key: crypto.randomUUID() })).inventorySetQuantities.userErrors);
      }
      return { card: (await card(p.id)).view };
    },
    // Mette online: stato attivo e canale "Negozio online"; si ferma se manca qualcosa di indispensabile
    async card_publish(b: any) {
      const { p, view } = await card(b.product);
      if (view.missing.length) throw fail("bad", "Prima di metterlo online manca: " + view.missing.join(", ") + ".");
      if (!view.can.publish) throw fail("shop", "Per mettere online da qui l'app di Shopify ha bisogno di un permesso in più.", 409);
      const l = (await gql("{publications(first:20){nodes{id catalog{title}}}}")).publications.nodes, shopfront = l.find((x: any) => /online store|negozio online/i.test(x.catalog?.title || ""));
      if (!shopfront) throw fail("shop", "Non trovo il canale Negozio online su Shopify.");
      check((await gql("mutation($p:ProductUpdateInput!){productUpdate(product:$p){userErrors{message}}}", { p: { id: p.id, status: "ACTIVE" } })).productUpdate.userErrors);
      check((await gql("mutation($id:ID!,$i:[PublicationInput!]!){publishablePublish(id:$id,input:$i){userErrors{message}}}", { id: p.id, i: [{ publicationId: shopfront.id }] })).publishablePublish.userErrors);
      return { card: (await card(p.id)).view };
    },
    async label(b: any) {
      const refs = (Array.isArray(b.refs) ? b.refs : []).slice(0, 4), urls = await signed(refs), pics = refs.map((x: string) => urls[x]).filter(Boolean);
      if (!pics.length) throw fail("bad", "Aggiungi prima la foto dell'etichetta.");
      const { out, usd } = await claude(b, "item", LABEL, "Leggi le etichette cucite nei capi e nelle scarpe e ne riporti i dati, alla lettera. Scrivi solo quello che si legge davvero nella foto: niente ipotesi, niente completamenti. Se un numero o una parola non è leggibile lascia vuoto il campo e dillo in 'dubbi'. Se le percentuali di una parte non fanno 100, segnalalo in 'dubbi'.",
        [{ role: "user", content: [...pics.map((url: string) => ({ type: "image", source: { type: "url", url } })), { type: "text", text: `Etichetta di: ${String(b.title || "prodotto").slice(0, 200)} (${String(b.cat || "categoria non indicata").slice(0, 60)}).` }] }], (o) => typeof o?.composizione === "string", "etichetta");
      const t = (k: string, n: number) => String(out[k] || "").trim().slice(0, n);
      return { comp: t("composizione", 600), care: t("lavaggio", 600), made: /^[A-Z]{2}$/.test(t("paese", 2).toUpperCase()) ? t("paese", 2).toUpperCase() : "", brand: t("marchio", 60), size: t("taglia", 20), doubt: t("dubbi", 300), usd };
    },
    async card_write(b: any) {
      const { view } = await card(b.product), refs = (Array.isArray(b.refs) ? b.refs : []).slice(0, 3), urls = await signed(refs), photos = view.media.slice(0, 6);
      const own = refs.map((x: string) => urls[x]).filter(Boolean), pics = [...own, ...photos.map((m: any) => m.url + (m.url.includes("?") ? "&" : "?") + "width=800")];
      const roots = BRANCH[b.cat] || Object.values(BRANCH).flat(), tax = await gql(`{taxonomy{${roots.map((x, i) => `r${i}:categories(first:100,descendantsOf:"${TAX}${x}"){nodes{id name}}`).join(" ")}}}`).catch(() => null);
      const cats: any[] = tax ? roots.flatMap((_, i) => tax.taxonomy["r" + i].nodes).filter((x: any) => !/neonat|bambin|baby|toddler|infant|kids|children/i.test(x.name)) : [], names: Record<string, string> = { "aa-1-10-2": "Cappotti e giacche", "aa-1-4": "Abiti", "aa-1-9": "Monopezzi", "aa-1-15": "Gonne", "aa-1-16": "Gonne pantalone", "aa-1-12": "Pantaloni", "aa-1-14": "Pantaloncini", "aa-1-13": "Indumenti superiori", "aa-8": "Scarpe", "aa-5": "Borsette, portafogli e custodie" };
      for (const x of roots) if (names[x]) cats.unshift({ id: TAX + x, name: names[x] });
      const f = b.facts || {}, fact = (k: string, l: string) => String(f[k] || "").trim() ? `${l}: ${String(f[k]).trim().slice(0, 600)}` : "";
      const say = [`Prodotto: ${String(b.title || view.title).slice(0, 200)}`, `Categoria nell'app: ${String(b.cat || view.type || "non indicata").slice(0, 60)}`, fact("comp", "Composizione"), fact("fit", "Vestibilità"), fact("care", "Lavaggio"), f.made ? `Prodotto in: ${country(String(f.made).slice(0, 2))}` : "", `Altre informazioni date dal negozio: ${String(b.notes || "").trim().slice(0, 2000) || "nessuna"}`,
        `Immagini: ${own.length ? `le prime ${own.length} sono foto del prodotto vero, solo per capirlo; ` : ""}${photos.length ? `le ${own.length ? "successive" : "allegate"} ${photos.length} sono quelle della scheda, per cui servono i testi_foto` : "nessuna foto nella scheda: testi_foto vuoto"}.`,
        `Descrizione attuale: ${String(b.text || view.text || "").slice(0, 3000) || "vuota"}`, `Categorie disponibili (codice = nome): ${cats.slice(0, 260).map((x) => x.id.replace(TAX, "") + " = " + x.name).join("; ")}`].filter(Boolean).join("\n");
      const { out, usd } = await claude(b, "item", WRITE, "Scrivi le schede prodotto di Ginger Club, marchio italiano di moda donna venduto online. Tono elegante, sobrio e concreto, dando del tu a chi legge quando serve. Descrivi solo quello che si vede chiaramente nelle foto (forma, collo, chiusura, tasche, lunghezza, colore) o che è scritto nelle informazioni date. Non inventare e non far intuire materiale, fodera, paese di produzione, misure, vestibilità, lavaggio, prezzo, disponibilità o spedizione: se servono e non li hai, mettili in 'mancano'. Il prodotto è il protagonista: nella descrizione non parlare della modella, dello sfondo o degli altri vestiti indossati. Niente superlativi vuoti, punti esclamativi, emoji o sconti. Se c'è già una descrizione, tieni i fatti che contiene.",
        [{ role: "user", content: [...pics.map((url) => ({ type: "image", source: { type: "url", url } })), { type: "text", text: say }] }], (o) => !!o?.descrizione && typeof o.descrizione === "string", "scheda");
      const chosen = cats.find((x) => x.id === TAX + String(out.categoria_id || "").replace(TAX, "")), hs = String(out.codice_doganale || "").replace(/[^0-9]/g, ""), grams = Math.round(Number(out.peso_grammi)), texts = Array.isArray(out.testi_foto) ? out.testi_foto.map(String) : [];
      return { text: String(out.descrizione).trim(), type: String(out.tipo || "").slice(0, 80), category: chosen ? { id: chosen.id, name: chosen.name } : null, seoTitle: String(out.titolo_google || "").slice(0, 70), seoDesc: String(out.descrizione_google || "").slice(0, 320),
        alts: texts.length === photos.length ? Object.fromEntries(photos.map((m: any, i: number) => [m.id, texts[i].slice(0, 200)])) : {}, weight: grams > 0 && grams < 20000 ? grams : null, hs: hs.length === 6 ? hs : "", missing: (Array.isArray(out.mancano) ? out.mancano : []).map(String).slice(0, 4), usd };
    },
    async products(b: any) {
      const q = String(b.q || "").replace(/[^\p{L}\p{N} -]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
      const query = ["status:active,draft,unlisted", ...q.split(/[ -]+/).filter(Boolean).map((w) => `title:*${w}*`)].join(" AND ");
      const d = await gql(`query($query:String){products(first:30,query:$query,sortKey:TITLE){nodes{id title status mediaCount{count} featuredMedia{preview{image{url}}} description(truncateAt:5) priceRangeV2{maxVariantPrice{amount}} comp:metafield(namespace:"custom",key:"composizione"){value}}}}`, { query });
      return { list: d.products.nodes.map((p: any) => ({ id: p.id, title: p.title, status: p.status, media: p.mediaCount?.count ?? 0, image: p.featuredMedia?.preview?.image?.url || null, missing: [!p.mediaCount?.count && "foto", !p.description && "descrizione", !Number(p.priceRangeV2?.maxVariantPrice?.amount) && "prezzo", !p.comp?.value && "composizione"].filter(Boolean) })) };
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
