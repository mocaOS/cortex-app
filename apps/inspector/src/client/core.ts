/**
 * Client runtime, part 1: configuration, DOM helpers, HTTP access, scope
 * handling, tab routing and the signed-action confirm dialog.
 *
 * Concatenated with the other client modules into one inline script. No
 * template literals or import syntax so the bundle stays build-free.
 */

export const CLIENT_CORE = `
(function () {
  'use strict';

  var cfg = readConfig();
  var state = { scope: cfg.defaultScope || 'scope:private', view: 'graph', graph: null, recall: null, pending: null, selected: null, busy: false, clusterMode: false, modelTier: null, auditProof: null, graphAsOf: null };
  var els = {};
  var tabs = [];
  var views = [];
  var quotes = {};
  var pendingConfirm = null;
  var toastTimer = 0;
  var graphView = { scale: 1, x: 0, y: 0 };
  var raf = 0;
  var pointer = { mode: null, node: null, x: 0, y: 0, moved: false };

  function readConfig() {
    var node = document.getElementById('cortex-inspector-config');
    if (!node) return {};
    try { return JSON.parse(node.textContent || '{}') || {}; } catch (err) { return {}; }
  }

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function mono(text, cls) {
    return el('span', 'mono' + (cls ? ' ' + cls : ''), text);
  }

  function shortId(id) {
    var value = String(id === undefined || id === null ? '' : id);
    return value.length > 20 ? value.slice(0, 10) + '…' + value.slice(-6) : value;
  }

  function enc(value) { return encodeURIComponent(String(value)); }

  function apiBase() { return String(cfg.apiBase || '').replace(/\\/+$/, ''); }

  function scopeValue() {
    var input = $('scope-input');
    var value = input && input.value ? input.value.trim() : '';
    return value || cfg.defaultScope || 'scope:private';
  }

  function curatorToken() {
    var input = $('curator-token');
    return input ? String(input.value || '').trim() : '';
  }

  function formatTime(ms) {
    if (ms === undefined || ms === null || ms === '') return '—';
    var date = new Date(Number(ms));
    if (isNaN(date.getTime())) return '—';
    return date.toISOString().replace('T', ' ').replace(/\\.\\d{3}Z$/, 'Z');
  }

  function formatUptime(ms) {
    var value = Number(ms);
    if (!isFinite(value) || value < 0) return '—';
    var seconds = Math.floor(value / 1000);
    if (seconds < 60) return seconds + 's';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm ' + (seconds % 60) + 's';
    var hours = Math.floor(minutes / 60);
    return hours + 'h ' + (minutes % 60) + 'm';
  }

  function setStatus(kind, text) {
    var box = $('connection-status');
    var label = $('connection-text');
    if (box) box.setAttribute('data-state', kind);
    if (label) label.textContent = text;
  }

  function sanitizeModelId(value) {
    if (value === undefined || value === null) return '—';
    var text = String(value).trim();
    if (!text) return '—';
    text = text.replace(/^[a-z][a-z0-9+.-]*:\\/\\//i, '');
    text = text.replace(/[?#].*$/, '');
    text = text.replace(/\\b(?:sk|pk|key|token)[-_][A-Za-z0-9_-]{8,}\\b/gi, 'redacted');
    text = text.replace(/\\b[A-Za-z0-9_-]{32,}\\b/g, 'redacted');
    var segments = text.split(/[\\/\\\\]/).filter(Boolean);
    var tail = segments.length ? segments[segments.length - 1] : text;
    var colon = tail.lastIndexOf(':');
    var cleaned = (colon >= 0 ? tail.slice(colon + 1) : tail) || tail;
    if (cleaned.charAt(0) === '@') cleaned = cleaned.slice(1);
    if (!cleaned) return '—';
    return cleaned.length <= 32 ? cleaned : cleaned.slice(0, 31) + '…';
  }

  function modelTierSummary(models) {
    var source = models || {};
    var slots = [
      { key: 'embedder', label: 'EMBEDDER' },
      { key: 'reranker', label: 'RERANKER' },
      { key: 'decisionModel', label: 'DECISION' }
    ].map(function (slot) {
      var raw = source[slot.key];
      var configured = typeof raw === 'string' && raw.trim().length > 0;
      var id = configured ? sanitizeModelId(raw) : 'off';
      var local = !configured || /^(cortex[-_:]|local[-_:]?|deterministic|hash[-_:])/i.test(String(raw || ''));
      return { key: slot.key, label: slot.label, id: id, configured: configured, local: local };
    });
    var configured = slots.filter(function (slot) { return slot.configured; }).length;
    var remote = slots.filter(function (slot) { return slot.configured && !slot.local; }).length;
    var label = remote === 0 ? 'Tier 0 Local' : remote === 1 ? 'Tier 1 Hybrid' : remote === 2 ? 'Tier 2 Stack' : '4-Model Stack';
    return {
      tier: remote,
      label: label,
      local: remote === 0,
      configured: configured,
      remote: remote,
      slots: slots,
      detail: slots.map(function (slot) { return slot.label + ' ' + slot.id; }).join(' · ')
    };
  }

  function renderModelTier(models) {
    var summary = modelTierSummary(models);
    state.modelTier = summary;
    var box = $('model-tier');
    var label = $('model-tier-label');
    if (!box || !label) return;
    box.setAttribute('data-tier', summary.local ? 'local' : summary.remote === 1 ? 'hybrid' : 'stack');
    label.textContent = 'MODELS · ' + summary.label.toUpperCase();
    box.title = summary.detail;
  }

  function notify(kind, message) {
    var box = $('toast');
    if (!box) return;
    box.setAttribute('data-kind', kind || 'info');
    box.textContent = message;
    box.classList.add('is-visible');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () { box.classList.remove('is-visible'); }, 5200);
  }

  function loading(label) {
    var wrap = el('div', 'loading');
    wrap.appendChild(el('span', 'spinner'));
    wrap.appendChild(el('span', null, label || 'LOADING'));
    return wrap;
  }

  function errorPanel(prefix, err) {
    var box = el('div', 'empty');
    var message = err && err.message ? err.message : String(err || 'unknown error');
    box.textContent = prefix + ' — ' + message;
    return box;
  }

  function request(path, options) {
    options = options || {};
    var headers = { accept: 'application/json' };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    var token = curatorToken();
    if (options.curator && token) headers['x-curator-token'] = token;
    var init = { method: options.method || (options.body !== undefined ? 'POST' : 'GET'), headers: headers };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    return fetch(apiBase() + path, init).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (err) { data = { raw: text }; }
        }
        if (!response.ok) {
          var message = data && (data.error || data.message) ? (data.error || data.message) : 'HTTP ' + response.status;
          var error = new Error(String(message));
          error.status = response.status;
          error.data = data;
          throw error;
        }
        setStatus('online', 'CONNECTED');
        return data;
      });
    }, function (networkError) {
      setStatus('offline', 'OFFLINE');
      throw networkError;
    });
  }

  function settle(path, options) {
    return request(path, options).then(
      function (data) { return { ok: true, data: data }; },
      function (error) { return { ok: false, error: error }; }
    );
  }

  function badge(standing, fallback) {
    var name = String(standing || fallback || 'unknown').toLowerCase();
    var node = el('span', 'badge', name.toUpperCase());
    node.setAttribute('data-standing', name);
    return node;
  }

  function typeBadge(type) {
    var node = el('span', 'badge badge--type', String(type || 'node').toUpperCase());
    return node;
  }

  function kv(entries) {
    var list = el('dl', 'kv');
    entries.forEach(function (entry) {
      if (!entry) return;
      list.appendChild(el('dt', null, entry[0]));
      var dd = el('dd');
      if (entry[2]) dd.appendChild(entry[2]); else dd.textContent = entry[1] === undefined || entry[1] === null || entry[1] === '' ? '—' : String(entry[1]);
      list.appendChild(dd);
    });
    return list;
  }

  function button(label, cls, handler) {
    var node = el('button', 'btn' + (cls ? ' ' + cls : ''), label);
    node.type = 'button';
    if (handler) node.addEventListener('click', handler);
    return node;
  }

  function panel(title, right) {
    var box = el('section', 'panel');
    var head = el('div', 'panel__head');
    head.appendChild(el('h2', 'panel__title', title));
    if (right) head.appendChild(right);
    box.appendChild(head);
    var body = el('div', 'panel__body');
    box.appendChild(body);
    box.body = body;
    return box;
  }

  function dependentNodes(node) {
    if (!state.graph || !node) return [];
    var out = [];
    state.graph.links.forEach(function (link) {
      if (link.target === node && link.kind === 'derivation') out.push(link.source);
    });
    return out;
  }

  function citingNodes(node) {
    if (!state.graph || !node) return [];
    var out = [];
    state.graph.links.forEach(function (link) {
      if (link.target === node && link.kind === 'citation') out.push(link.source);
    });
    return out;
  }

  function openConfirm(options) {
    var dialog = $('confirm-dialog');
    pendingConfirm = options;
    $('confirm-title').textContent = options.title || 'Confirm';
    $('confirm-eyebrow').textContent = options.eyebrow || 'SIGNED ACTION';
    $('confirm-accept').textContent = options.confirmLabel || 'Confirm';
    $('confirm-accept').className = 'btn ' + (options.danger === false ? 'btn--accent' : 'btn--danger');
    var body = $('confirm-body');
    clear(body);
    (options.lines || []).forEach(function (line) { body.appendChild(el('p', null, line)); });
    if (options.dependents && options.dependents.length) {
      var list = el('ul', 'mono small');
      options.dependents.slice(0, 12).forEach(function (item) { list.appendChild(el('li', null, item.label + ' · ' + shortId(item.id))); });
      body.appendChild(el('p', null, 'Dependent artifacts that will be retracted with this target:'));
      body.appendChild(list);
    }
    var reasonWrap = $('confirm-reason-wrap');
    reasonWrap.hidden = !options.requireReason;
    $('confirm-reason').value = '';
    if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', 'open');
  }

  function bindDialog() {
    var dialog = $('confirm-dialog');
    if (!dialog) return;
    $('confirm-cancel').addEventListener('click', function () {
      if (dialog.close) dialog.close('cancel'); else dialog.removeAttribute('open');
    });
    $('confirm-accept').addEventListener('click', function () {
      var options = pendingConfirm;
      var reason = $('confirm-reason').value.trim();
      if (options && options.requireReason && reason.length < 3) {
        $('confirm-reason').focus();
        notify('error', 'A reason of at least 3 characters is required.');
        return;
      }
      if (dialog.close) dialog.close('confirm'); else dialog.removeAttribute('open');
      pendingConfirm = null;
      if (options && typeof options.onConfirm === 'function') options.onConfirm(reason);
    });
    dialog.addEventListener('close', function () {
      if (dialog.returnValue === 'cancel') pendingConfirm = null;
    });
  }

  function bindTabs() {
    tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"]'));
    views = Array.prototype.slice.call(document.querySelectorAll('[role="tabpanel"]'));
    tabs.forEach(function (tab, index) {
      tab.addEventListener('click', function () { activateView(tab.getAttribute('data-view')); });
      tab.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        var next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        if (next) { next.focus(); activateView(next.getAttribute('data-view')); }
      });
    });
  }

  function activateView(view) {
    if (!view) return;
    state.view = view;
    tabs.forEach(function (tab) {
      var active = tab.getAttribute('data-view') === view;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
    });
    views.forEach(function (panelNode) {
      var active = panelNode.id === 'view-' + view;
      panelNode.classList.toggle('is-active', active);
      if (active) panelNode.removeAttribute('hidden'); else panelNode.setAttribute('hidden', 'hidden');
    });
    if (view === 'graph') { if (!state.graph) loadGraph(); else startLoop(); }
    if (view === 'curator') loadCurator();
    if (view === 'recall' && !state.recall) runRecall();
    if (view === 'audit' && !state.auditRan) runAudit();
    if (view === 'ingest') loadIngestJobs();
  }

  function bindScope() {
    var input = $('scope-input');
    if (!input) return;
    input.value = cfg.defaultScope || 'scope:private';
    input.addEventListener('change', function () {
      state.scope = scopeValue();
      state.graph = null;
      state.pending = null;
      state.recall = null;
      state.auditRan = false;
      loadScopes();
      activateView(state.view);
    });
  }

  function loadScopes() {
    request('/v1/scopes').then(function (data) {
      var list = $('scope-list');
      if (!list) return;
      clear(list);
      var scopes = (data && data.scopes) || [];
      scopes.forEach(function (scope) {
        var option = document.createElement('option');
        option.value = scope.id;
        option.label = scope.name + ' · ' + scope.kind;
        list.appendChild(option);
      });
    }).catch(function () {});
  }

  function bindCuratorToken() {
    var input = $('curator-token');
    if (!input) return;
    var saved = '';
    try { saved = window.sessionStorage.getItem('cortex.curatorToken') || ''; } catch (err) { saved = ''; }
    if (saved) input.value = saved;
    else if (cfg.curatorToken) input.value = cfg.curatorToken;
    input.addEventListener('change', function () {
      try { window.sessionStorage.setItem('cortex.curatorToken', input.value.trim()); } catch (err) {}
    });
  }

  function pingHealth() {
    request('/health').then(function (data) {
      setStatus('online', 'CONNECTED · ' + (data.version || 'cortex') + ' · ' + (data.driver || 'sqlite'));
      renderModelTier(data && data.models);
    }).catch(function (error) {
      setStatus('offline', error && error.status ? 'HTTP ' + error.status : 'OFFLINE');
    });
  }
`;
