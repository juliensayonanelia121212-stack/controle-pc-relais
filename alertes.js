// Notifications du navigateur (Web Push) : RFC 8291 pour le chiffrement, RFC 8292 pour l'identification du relais.
const octets = t => new TextEncoder().encode(t);
export const b64 = o => btoa(String.fromCharCode(...new Uint8Array(o))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const deB64 = t => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const coller = (...l) => { const r = new Uint8Array(l.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of l) { r.set(x, i); i += x.length; } return r; };

// Seuls les services de notification des navigateurs sont appelés : le relais ne doit pas servir à joindre un autre site.
const SERVICES = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com|web\.push\.apple\.com)$/;

export function abonnementValide(a) {
  try {
    const u = new URL(a.endpoint);
    return u.protocol === "https:" && !u.port && SERVICES.test(u.hostname) && deB64(a.keys.p256dh).length === 65 && deB64(a.keys.auth).length === 16;
  } catch { return false; }
}

export async function creerCles() {
  const p = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return { publique: b64(await crypto.subtle.exportKey("raw", p.publicKey)), privee: await crypto.subtle.exportKey("jwk", p.privateKey) };
}

async function hkdf(sel, cle, info, n) {
  const k = await crypto.subtle.importKey("raw", cle, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: sel, info }, k, n * 8));
}

// `sel` et `paire` ne sont fournis que par les tests.
export async function chiffrer(texte, p256dh, auth, sel = crypto.getRandomValues(new Uint8Array(16)), paire = null) {
  paire ??= await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const lui = deB64(p256dh), moi = new Uint8Array(await crypto.subtle.exportKey("raw", paire.publicKey));
  const sienne = await crypto.subtle.importKey("raw", lui, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const commun = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: sienne }, paire.privateKey, 256));
  const ikm = await hkdf(deB64(auth), commun, coller(octets("WebPush: info\0"), lui, moi), 32);
  const cek = await hkdf(sel, ikm, octets("Content-Encoding: aes128gcm\0"), 16), nonce = await hkdf(sel, ikm, octets("Content-Encoding: nonce\0"), 12);
  const k = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const corps = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, k, coller(octets(texte), new Uint8Array([2]))));
  return coller(sel, new Uint8Array([0, 0, 16, 0, 65]), moi, corps);
}

export async function jeton(cles, origine, contact) {
  const debut = [{ typ: "JWT", alg: "ES256" }, { aud: origine, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact }].map(x => b64(octets(JSON.stringify(x)))).join(".");
  const k = await crypto.subtle.importKey("jwk", cles.privee, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return debut + "." + b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k, octets(debut)));
}

/// Envoie une notification. Renvoie le code du service : 201 = acceptée, 404 ou 410 = abonnement terminé, 0 = injoignable.
export async function envoyer(abonnement, message, cles, contact) {
  try {
    const r = await fetch(abonnement.endpoint, {
      method: "POST",
      headers: {
        authorization: "vapid t=" + await jeton(cles, new URL(abonnement.endpoint).origin, contact) + ", k=" + cles.publique,
        "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "86400", urgency: "high"
      },
      body: await chiffrer(JSON.stringify(message), abonnement.keys.p256dh, abonnement.keys.auth),
      signal: AbortSignal.timeout(8000)
    });
    return r.status;
  } catch { return 0; }
}
