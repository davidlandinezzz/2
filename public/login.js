(function () {
  'use strict';

  var form = document.getElementById('loginForm');
  var input = document.getElementById('password');
  var btn = document.getElementById('loginBtn');
  var msg = document.getElementById('loginMsg');
  var toggle = document.getElementById('pwToggle');

  function show(text) {
    msg.hidden = !text;
    msg.textContent = text || '';
  }

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
    });
  }

  // Si ya hay sesión válida, ir directo a la app.
  fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' })
    .then(function (r) {
      return r.json();
    })
    .then(function (d) {
      if (d && d.authenticated) location.replace('/');
    })
    .catch(function () {});

  toggle.addEventListener('click', function () {
    var showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    toggle.textContent = showing ? 'Mostrar' : 'Ocultar';
    toggle.setAttribute('aria-pressed', String(!showing));
    input.focus();
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var password = input.value;
    if (!password) {
      show('Escribe la contraseña.');
      input.focus();
      return;
    }
    show('');
    btn.disabled = true;
    btn.classList.add('is-busy');
    fetch('/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password }),
    })
      .then(function (res) {
        if (res.status === 204) {
          location.replace('/');
          return null;
        }
        return res
          .json()
          .catch(function () {
            return null;
          })
          .then(function (data) {
            show((data && data.message) || 'No se pudo iniciar sesión (' + res.status + ').');
            input.select();
          });
      })
      .catch(function () {
        show(navigator.onLine === false ? 'Sin conexión a internet.' : 'No se pudo contactar al servidor.');
      })
      .finally(function () {
        btn.disabled = false;
        btn.classList.remove('is-busy');
      });
  });

  input.focus();
})();
