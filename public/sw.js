// Affiche les alertes de Contrôle PC, même quand la page est fermée.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", ev => ev.waitUntil(self.clients.claim()));
self.addEventListener("push", ev => {
  let m = {}; try { m = ev.data.json(); } catch { }
  ev.waitUntil(self.registration.showNotification(m.titre || "Contrôle PC", { body: m.texte || "Ouvrez la page pour voir l'alerte.", lang: "fr", vibrate: [200, 100, 200] }));
});
self.addEventListener("notificationclick", ev => {
  ev.notification.close();
  ev.waitUntil(self.clients.matchAll({ type: "window" }).then(l => l.length ? l[0].focus() : self.clients.openWindow("/")));
});
