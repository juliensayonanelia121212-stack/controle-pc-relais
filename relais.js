// Relais de Contrôle PC : garde les commandes du téléphone et les réponses du PC, 84 heures au plus.
// Il garde aussi le dernier signe de vie du PC, un seul par canal.
// Il ne connaît ni le code secret ni la clé. C'est le PC qui vérifie la signature de chaque commande.
import { DurableObject } from "cloudflare:workers";
import { abonnementValide, creerCles, envoyer } from "./alertes.js";

const GARDE = 84 * 3600;     // secondes
const MAX_MESSAGES = 300;    // par canal ; les plus anciens sont effacés
const MAX_OCTETS = 1000;     // par message
const MAX_TELEPHONES = 10;   // abonnés aux alertes, par canal

export default {
  async fetch(requete, env) {
    const m = /^\/([A-Za-z0-9_-]{8,40})(\/json|\/presence|\/alerte|\/abonnement|\/desabonnement)?$/.exec(new URL(requete.url).pathname);
    if (!m) return erreur(404, "adresse inconnue");
    const canal = env.CANAUX.get(env.CANAUX.idFromName(m[1]));

    if (requete.method === "POST" && m[2] !== "/json") {
      if (Number(requete.headers.get("content-length")) > MAX_OCTETS) return erreur(413, "message trop long");
      const texte = await requete.text();
      if (!texte || new TextEncoder().encode(texte).length > MAX_OCTETS) return erreur(413, "message vide ou trop long");
      const contact = new URL(requete.url).origin;
      if (m[2] === "/abonnement" || m[2] === "/desabonnement") {
        let a; try { a = JSON.parse(texte); } catch { return erreur(400, "abonnement illisible"); }
        if (!abonnementValide(a)) return erreur(400, "abonnement refusé");
        return reponse(JSON.stringify(m[2] === "/abonnement" ? await canal.abonner(a, contact) : await canal.desabonner(a.endpoint)) + "\n");
      }
      if (m[2] === "/alerte") return reponse(JSON.stringify(await canal.alerter(texte, contact)) + "\n");
      return reponse(JSON.stringify(m[2] ? await canal.signaler(texte) : await canal.ajouter(texte)) + "\n");
    }
    if (requete.method === "GET" && m[2] === "/presence") return reponse(JSON.stringify(await canal.presence()) + "\n");
    if (requete.method === "GET" && m[2] === "/abonnement") return reponse(JSON.stringify({ cle: await canal.clePublique() }) + "\n");
    if (requete.method === "GET" && m[2] === "/json") {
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
    this.sql.exec("CREATE TABLE IF NOT EXISTS cles (n INTEGER PRIMARY KEY CHECK (n = 1), valeur TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS telephones (adresse TEXT PRIMARY KEY, valeur TEXT NOT NULL)");
  }

  /// Clés propres au canal, créées à la première demande.
  async cles() {
    const l = this.sql.exec("SELECT valeur FROM cles").toArray()[0];
    if (l) return JSON.parse(l.valeur);
    const c = await creerCles();
    this.sql.exec("INSERT OR IGNORE INTO cles (n, valeur) VALUES (1, ?)", JSON.stringify(c));
    return JSON.parse(this.sql.exec("SELECT valeur FROM cles").one().valeur);
  }

  async clePublique() { return (await this.cles()).publique; }

  /// Abonne un téléphone et lui envoie aussitôt une notification d'essai.
  async abonner(a, contact) {
    const n = this.sql.exec("SELECT COUNT(*) AS n FROM telephones WHERE adresse <> ?", a.endpoint).one().n;
    if (n >= MAX_TELEPHONES) return { code: 429 };
    const propre = { endpoint: a.endpoint, keys: { p256dh: a.keys.p256dh, auth: a.keys.auth } };
    const code = await envoyer(propre, { titre: "Contrôle PC", texte: "Les alertes sont activées sur ce téléphone." }, await this.cles(), contact);
    if (code >= 200 && code < 300) this.sql.exec("INSERT OR REPLACE INTO telephones (adresse, valeur) VALUES (?, ?)", a.endpoint, JSON.stringify(propre));
    return { code };
  }

  desabonner(adresse) { this.sql.exec("DELETE FROM telephones WHERE adresse = ?", adresse); return { code: 200 }; }

  /// Garde l'alerte signée dans l'historique, puis prévient les téléphones abonnés.
  async alerter(texte, contact) {
    const m = await this.ajouter(texte), lisible = texte.split("\n#")[0].replace(/^PC : /, "");
    const cles = await this.cles(), l = this.sql.exec("SELECT adresse, valeur FROM telephones").toArray();
    const codes = await Promise.all(l.map(async t => {
      const code = await envoyer(JSON.parse(t.valeur), { titre: "Contrôle PC : alerte", texte: lisible }, cles, contact);
      if (code === 404 || code === 410) this.desabonner(t.adresse);
      return code;
    }));
    return { time: m.time, codes };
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
