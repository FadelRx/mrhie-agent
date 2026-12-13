'use strict';

// Shared with Hub and Agent via scripts/build-ui.cjs in mrhie-web. Assets are always same-origin.
const fs = require('node:fs');
const path = require('node:path');
const icons = require('./icons.json');
const css = fs.readFileSync(path.join(__dirname, 'ui.css'), 'utf8');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="37" height="37" aria-hidden="true" viewBox="0 0 40 40">
  <rect width="40" height="40" rx="12" fill="#118451"/>
  <path d="M16 7h8v9h9v8h-9v9h-8v-9H7v-8h9z" fill="white"/>
  <path d="M7 20h8l3-5 4 10 3-5h8" fill="none" stroke="#118451" stroke-width="2.3" stroke-linejoin="round"/>
</svg>`;

function icon(name, size = 19) {
  if (!Object.hasOwn(icons, name)) throw new TypeError('Unknown UI icon ' + name);
  return `<svg aria-hidden="true" width="${Number(size)}" height="${Number(size)}" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
}

const head = `<meta name="theme-color" content="#ffffff">
  <link rel="icon" href="data:image/svg+xml,${encodeURIComponent(logo)}">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/ui/thai.woff2">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/ui/inter.woff2">
  <script defer src="/ui/controls.js"></script>`;

// Only header and body are pre-rendered HTML. A native form works before scripts load.
function auth({ app, title, subtitle, body, error, header }) {
  return `${header || `<header class="app-header auth-header">
    <div class="logo">${logo}MedReconcile</div><span class="venue">${esc(app)}</span>
  </header>`}
  <main class="auth-layout">
    <div class="auth-panel"><div class="auth-content">
      <h1>${esc(title)}</h1><p class="auth-sub">${esc(subtitle)}</p>
      ${error ? `<div class="alert error" role="alert">${icon('circle-alert')}${esc(error)}</div>` : ''}
      ${body}
    </div></div>
    <div class="campus" aria-hidden="true"><canvas></canvas></div>
  </main><script defer src="/ui/campus.js"></script>`;
}

// Indicate work only after validation. Keep the native submitter and its value intact.
const script = `(function(){
  document.querySelectorAll('.auth-form').forEach(function(form) {
    form.addEventListener('submit', function(event) {
      if (event.defaultPrevented) return;
      form.setAttribute('aria-busy', 'true');
      var status = form.querySelector('[role=status]');
      if (status) status.textContent = form.dataset.pending || '';
    });
  });
  window.addEventListener('pageshow', function(){
    document.querySelectorAll('.auth-form[aria-busy]').forEach(function(form){
      form.removeAttribute('aria-busy');
      var status = form.querySelector('[role=status]');
      if (status) status.textContent = '';
    });
  });
})();`;

module.exports = { css, logo, icon, head, auth, script };
