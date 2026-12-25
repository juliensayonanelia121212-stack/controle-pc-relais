// Relais de Contrôle PC : garde les commandes du téléphone et les réponses du PC, 84 heures au plus.
// Il garde aussi le dernier signe de vie du PC, un seul par canal.
// Il ne connaît ni le code secret ni la clé. C'est le PC qui vérifie la signature de chaque commande.
import { DurableObject } from "cloudflare:workers";

const GARDE = 84 * 3600;     // secondes
const MAX_MESSAGES = 300;    // par canal ; les plus anciens sont effacés
const MAX_OCTETS = 1000;     // par message

export default {
  async fetch(requete, env) {
    const m = /^\/([A-Za-z0-9_-]{8,40})(\/json|\/presence)?$/.exec(new URL(requete.url).pathname);
    if (!m) return erreur(404, "adresse inconnue");
    const canal = env.CANAUX.get(env.CANAUX.idFromName(m[1]));

    if (requete.method === "POST" && m[2] !== "/json") {
      if (Number(requete.headers.get("content-length")) > MAX_OCTETS) return erreur(413, "message trop long");
      const texte = await requete.text();
      if (!texte || new TextEncoder().encode(texte).length > MAX_OCTETS) return erreur(413, "message vide ou trop long");
      return reponse(JSON.stringify(m[2] ? await canal.signaler(texte) : await canal.ajouter(texte)) + "\n");
    }
    if (requete.method === "GET" && m[2] === "/presence") return reponse(JSON.stringify(await canal.presence()) + "\n");
    if (requete.method === "GET" && m[2]) {
      const depuis = Number(new URL(requete.url).searchParams.get("since")) || 0;
      return reponse((await canal.lire(depuis)).map(x => JSON.stringify(x) + "\n").join(""));
    }
    return erreur(405, "méthode refusée");
  }
};

const reponse = (corps, status = 200) =>
  new Response(corps, { status, headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-heure": String(Math.floor(Date.now() / 1000)) } });
const erreur = (status, error) => reponse(JSON.stringify({ http: status, error }) + "\n", status);

/// Un canal par PC.
export class Canal extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS messages (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, heure INTEGER NOT NULL, texte TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS par_heure ON messages (heure, n)");   // le PC interroge le relais toutes les 5 secondes
    this.sql.exec("CREATE TABLE IF NOT EXISTS presence (n INTEGER PRIMARY KEY CHECK (n = 1), heure INTEGER NOT NULL, texte TEXT NOT NULL)");
  }

  async ajouter(texte) {
    const heure = Math.floor(Date.now() / 1000), id = crypto.randomUUID();
    this.sql.exec("INSERT INTO messages (id, heure, texte) VALUES (?, ?, ?)", id, heure, texte);
    this.sql.exec("DELETE FROM messages WHERE heure < ? OR n <= (SELECT MAX(n) FROM messages) - ?", heure - GARDE, MAX_MESSAGES);
    await this.ctx.storage.setAlarm(Date.now() + GARDE * 1000);   // efface tout si le canal ne sert plus
    return { id, time: heure, event: "message", message: texte };
  }

  signaler(texte) {
    const time = Math.floor(Date.now() / 1000);
    this.sql.exec("INSERT INTO presence (n, heure, texte) VALUES (1, ?, ?) ON CONFLICT (n) DO UPDATE SET heure = excluded.heure, texte = excluded.texte", time, texte);
    return { time };
  }

  // `now` évite de dépendre de l'horloge du téléphone.
  presence() {
    const now = Math.floor(Date.now() / 1000), l = this.sql.exec("SELECT heure, texte FROM presence").toArray()[0];
    return l ? { now, time: l.heure, message: l.texte } : { now };
  }

  lire(depuis) {
    const debut = Math.max(depuis, Math.floor(Date.now() / 1000) - GARDE);
    return this.sql.exec("SELECT id, heure, texte FROM messages WHERE heure >= ? ORDER BY heure, n", debut).toArray()
      .map(l => ({ id: l.id, time: l.heure, event: "message", message: l.texte }));
  }

  async alarm() { this.sql.exec("DELETE FROM messages WHERE heure < ?", Math.floor(Date.now() / 1000) - GARDE + 60); }
}
