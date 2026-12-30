/*
 * Actualización segura de la app instalada (PWA).
 *
 * Se carga antes que app.js y con un nombre de archivo que las versiones
 * anteriores nunca guardaron en caché, así que siempre llega fresco. Si el
 * dispositivo conserva cachés de otra versión (JS/CSS viejos junto a una
 * página nueva: botones que no responden, impresión con reglas antiguas),
 * las borra, actualiza el Service Worker y recarga una sola vez.
 */
(function () {
  var build = document.documentElement.getAttribute('data-build') || '';
  if (!build || !('caches' in window)) return;
  var key = 'dross.build';
  try {
    if (window.sessionStorage.getItem(key) === build) return;
    window.sessionStorage.setItem(key, build);
  } catch (e) {
    return; // sin sessionStorage no hay forma segura de evitar recargas repetidas
  }
  var current = 'dross-v' + build + '-';
  caches
    .keys()
    .then(function (keys) {
      var stale = keys.filter(function (k) {
        return k.indexOf('dross-') === 0 && k.indexOf(current) !== 0;
      });
      if (!stale.length) return false;
      return Promise.all(stale.map(function (k) { return caches.delete(k); })).then(function () {
        return true;
      });
    })
    .then(function (hadStale) {
      if (!hadStale) return;
      var reg = navigator.serviceWorker && navigator.serviceWorker.getRegistration ? navigator.serviceWorker.getRegistration() : Promise.resolve(null);
      return reg
        .then(function (r) {
          return r ? r.update().catch(function () {}) : null;
        })
        .then(function () {
          window.location.reload();
        });
    })
    .catch(function () {});
})();
