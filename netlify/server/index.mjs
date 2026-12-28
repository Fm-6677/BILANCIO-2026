import { getDatabase } from "@netlify/database";

const db = getDatabase();
const MAX_BATCH = 5000;
const MAX_REPORT = 100;

function reportValido(r) {
  return r && typeof r === "object" && !Array.isArray(r) && idValido(r.id) &&
    typeof r.fonte === "string" && r.fonte.length <= 40 &&
    typeof r.tipo === "string" && r.tipo.length <= 40 &&
    (r.titolo === undefined || (typeof r.titolo === "string" && r.titolo.length <= 120)) &&
    (r.mese === undefined || (typeof r.mese === "string" && r.mese.length <= 2));
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const idValido = (id) => (typeof id === "string" || typeof id === "number") && String(id).length > 0 && String(id).length <= 64;

function movimentoValido(m) {
  return m && typeof m === "object" && idValido(m.id) &&
    typeof m.tipo === "string" && typeof m.data === "string" &&
    typeof m.importo === "number" && isFinite(m.importo);
}

// ----- Accesso: solo il titolare (OWNER_EMAIL), con email confermata, può leggere e scrivere i dati -----
const CACHE_ACCESSO_MS = 60_000;
const accessi = new Map(); // token -> { utente, scade }

function leggiToken(req) {
  const c = (req.headers.get("cookie") || "").split(/;\s*/).find((x) => x.startsWith("nf_jwt="));
  if (!c) return null;
  try { return decodeURIComponent(c.slice(7)); } catch { return null; }
}

// Sul server process.env.URL non è disponibile: l'indirizzo del sito arriva dal contesto della richiesta.
// Sempre https, perché un redirect da http farebbe perdere l'intestazione di autorizzazione.
function indirizzoIdentity(context) {
  const u = new URL("/.netlify/identity/user", context?.site?.url || context?.url);
  u.protocol = "https:";
  return u;
}

// Restituisce null se il token non è valido; lancia un errore se Identity non risponde,
// così un guasto temporaneo non viene scambiato per una sessione scaduta.
async function utenteDaToken(token, context) {
  const noto = accessi.get(token);
  if (noto && noto.scade > Date.now()) return noto.utente;
  accessi.delete(token);
  const r = await fetch(indirizzoIdentity(context), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
  if (r.status === 401 || r.status === 403 || r.status === 404) return null;
  if (!r.ok) throw new Error(`Identity ha risposto ${r.status}`);
  const utente = await r.json();
  if (accessi.size > 200) accessi.clear();
  accessi.set(token, { utente, scade: Date.now() + CACHE_ACCESSO_MS });
  return utente;
}

// Restituisce la risposta di rifiuto, oppure null se l'accesso è consentito
async function negaAccesso(req, context) {
  const titolare = (process.env.OWNER_EMAIL || "").trim().toLowerCase();
  if (!titolare) return json({ errore: "Accesso non configurato" }, 503);
  const token = leggiToken(req);
  if (!token) return json({ errore: "Accesso richiesto" }, 401);
  let utente;
  try { utente = await utenteDaToken(token, context); } catch (e) {
    console.error(e);
    return json({ errore: "Verifica dell'accesso non disponibile" }, 503);
  }
  if (!utente) return json({ errore: "Accesso richiesto" }, 401);
  if (!utente.confirmed_at || String(utente.email || "").toLowerCase() !== titolare) {
    return json({ errore: "Account non autorizzato" }, 403);
  }
  return null;
}

async function versione() {
  const [r] = await db.sql`
    SELECT
      (SELECT count(*) FROM movimenti)::text || '-' ||
      coalesce((SELECT extract(epoch FROM max(updated_at)) FROM movimenti)::text, '0') || '-' ||
      coalesce((SELECT extract(epoch FROM max(updated_at)) FROM impostazioni)::text, '0') AS v`;
  return r.v;
}

async function statoCompleto() {
  const righe = await db.sql`SELECT dati FROM movimenti ORDER BY CASE WHEN id ~ '^[0-9]+([.][0-9]+)?$' THEN id::numeric END, id`;
  const imp = await db.sql`SELECT chiave, valore FROM impostazioni WHERE chiave IN ('categorie', 'report', 'saldi_iniziali')`;
  const val = (k) => { const r = imp.find((x) => x.chiave === k); return r ? r.valore : null; };
  return {
    versione: await versione(),
    movimenti: righe.map((r) => r.dati),
    categorie: val("categorie"),
    report: val("report"),
    saldiIniziali: val("saldi_iniziali"),
  };
}

async function sync(req) {
  let body;
  try { body = await req.json(); } catch { return json({ errore: "JSON non valido" }, 400); }
  const upsert = Array.isArray(body?.upsert) ? body.upsert : [];
  const elimina = Array.isArray(body?.elimina) ? body.elimina : [];
  if (upsert.length > MAX_BATCH || elimina.length > MAX_BATCH) return json({ errore: "Troppi elementi" }, 413);
  if (!upsert.every(movimentoValido) || !elimina.every(idValido)) return json({ errore: "Dati non validi" }, 400);
  const report = Array.isArray(body?.report) ? body.report : null;
  if (report && (report.length > MAX_REPORT || !report.every(reportValido))) return json({ errore: "Report non validi" }, 400);
  const si = body?.saldiIniziali;
  const importoValido = (v) => typeof v === "number" && isFinite(v) && Math.abs(v) < 1e12;
  if (si != null && (typeof si !== "object" || Array.isArray(si) || !importoValido(si.cassa) || !importoValido(si.banca) ||
      (si.salvadanaio !== undefined && !importoValido(si.salvadanaio)))) {
    return json({ errore: "Saldi iniziali non validi" }, 400);
  }
  const saldiIniziali = si ? { cassa: si.cassa, banca: si.banca, salvadanaio: si.salvadanaio || 0 } : null;
  const categorie = body?.categorie && typeof body.categorie === "object" && !Array.isArray(body.categorie) ? body.categorie : null;

  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    for (const m of upsert) {
      await client.query(
        `INSERT INTO movimenti (id, dati, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET dati = EXCLUDED.dati, updated_at = now()`,
        [String(m.id), JSON.stringify(m)]
      );
    }
    if (elimina.length) {
      await client.query("DELETE FROM movimenti WHERE id = ANY($1::text[])", [elimina.map(String)]);
    }
    if (categorie) {
      await client.query(
        `INSERT INTO impostazioni (chiave, valore, updated_at) VALUES ('categorie', $1::jsonb, now())
         ON CONFLICT (chiave) DO UPDATE SET valore = EXCLUDED.valore, updated_at = now()`,
        [JSON.stringify(categorie)]
      );
    }
    if (report) {
      await client.query(
        `INSERT INTO impostazioni (chiave, valore, updated_at) VALUES ('report', $1::jsonb, now())
         ON CONFLICT (chiave) DO UPDATE SET valore = EXCLUDED.valore, updated_at = now()`,
        [JSON.stringify(report)]
      );
    }
    if (saldiIniziali) {
      await client.query(
        `INSERT INTO impostazioni (chiave, valore, updated_at) VALUES ('saldi_iniziali', $1::jsonb, now())
         ON CONFLICT (chiave) DO UPDATE SET valore = EXCLUDED.valore, updated_at = now()`,
        [JSON.stringify(saldiIniziali)]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return json(await statoCompleto());
}

export default async (req, context) => {
  const url = new URL(req.url);
  try {
    const rifiuto = await negaAccesso(req, context);
    if (rifiuto) return rifiuto;
    if (url.pathname === "/api/accesso" && req.method === "GET") return json({ ok: true });
    if (url.pathname === "/api/dati" && req.method === "GET") {
      const v = await versione();
      if (url.searchParams.get("versione") === v) return json({ versione: v, invariato: true });
      return json(await statoCompleto());
    }
    if (url.pathname === "/api/sync" && req.method === "POST") return await sync(req);
    return json({ errore: "Non trovato" }, 404);
  } catch (e) {
    console.error(e);
    return json({ errore: "Errore del server" }, 500);
  }
};

export const config = { path: "/api/*" };
