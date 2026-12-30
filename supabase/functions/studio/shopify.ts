// Collegamento con il negozio Shopify: solo prodotti e file. Prezzi, ordini e clienti non vengono mai toccati.
// Servono i Secrets SHOPIFY_CLIENT_ID e SHOPIFY_CLIENT_SECRET (app privata del negozio); SHOPIFY_SHOP è facoltativo.
type Deps = {
  env: (k: string) => string;
  fail: (code: string, msg: string, status?: number) => Error;
  file: (path: string) => Promise<Blob>;
  mime: (path: string) => string;
  job: (id: string) => Promise<any>;
  patch: (id: string, p: Record<string, unknown>) => Promise<unknown>;
  wait?: (ms: number) => Promise<void>;
};
const VERSION = "2026-10";
const GID = /^gid:\/\/shopify\/Product\/\d+$/;

export function shopify({ env, fail, file, mime, job, patch, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }: Deps) {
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

  return {
    ready,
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
