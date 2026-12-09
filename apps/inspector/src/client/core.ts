/**
 * Client runtime, part 1: configuration, DOM helpers, HTTP access, scope and
 * auth handling, tab routing and the signed-action confirm dialog.
 *
 * Concatenated with the other client modules into one inline script. No
 * template literals or import syntax so the bundle stays build-free.
 *
 * The 4 top-level views are `documents` (default), `graph`, `keys` and
 * `advanced`; the advanced view hosts the recall/curator/audit sub-views.
 */

export const CLIENT_CORE = `
(function () {
  'use strict';

  var cfg = readConfig();
  var state = {
    scope: cfg.defaultScope || 'scope:private',
    view: 'documents',
    subview: 'recall',
    graph: null,
    coreGraph: null,
    scopes: [],
    recall: null,
    pending: null,
    selected: null,
    busy: false,
    modelTier: null,
    auditProof: null,
    auditRan: false,
    graphAsOf: null,
    clusterMode: false
  };
  var tabs = [];
  var views = [];
  var subTabs = [];
  var subViews = [];
  var quotes = {};
  var pendingConfirm = null;
  var confirmResolver = null;
  var toastTimer = 0;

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

  function enc(value) { return encodeURIComponent(String(value || '')); }

  function apiBase() { return String(cfg.apiBase || '').replace(/\\/+$/, ''); }

  function storageGet(key) {
    try { return String(window.sessionStorage.getItem(key) || ''); } catch (err) { return ''; }
  }

  function storageSet(key, value) {
    try { window.sessionStorage.setItem(key, String(value || '')); } catch (err) {}
  }

  function scopeValue() {
    var input = $('scope-input');
    var value = input && input.value ? input.value.trim() : '';
    return value || cfg.defaultScope || 'scope:private';
  }

  function curatorToken() {
    var input = $('curator-token-input') || $('curator-token');
    var value = input && input.value ? String(input.value).trim() : '';
    return value || storageGet('cortex.curatorToken');
  }

  function apiKeyValue() {
    var input = $('api-key-input');
    var value = input && input.value ? String(input.value).trim() : '';
    return value || storageGet('cortex.apiKey');
  }

  function pad2(value) { return value < 10 ? '0' + value : String(value); }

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
    if (minutes < 60) return minutes + 'm ' + pad2(seconds % 60) + 's';
    var hours = Math.floor(minutes / 60);
    return hours + 'h ' + pad2(minutes % 60) + 'm';
  }

  function formatBytes(bytes) {
    var value = Number(bytes) || 0;
    if (value >= 1073741824) return (value / 1073741824).toFixed(1) + ' GB';
    if (value >= 1048576) return (value / 1048576).toFixed(1) + ' MB';
    if (value >= 1024) return (value / 1024).toFixed(1) + ' KB';
    return value + ' B';
  }

  function setStatus(kind, text) {
    var pill = $('status-pill');
    var label = $('status-label');
    if (pill) pill.setAttribute('data-state', kind || 'idle');
    if (label) label.textContent = text || '—';
    var box = $('connection-status');
    var legacy = $('connection-text');
    if (box) box.setAttribute('data-state', kind || 'idle');
    if (legacy) legacy.textContent = text || '—';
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
    var tier = summary.local ? 'local' : summary.remote === 1 ? 'hybrid' : 'stack';
    var text = 'MODELS · ' + summary.label.toUpperCase();
    var badgeBox = $('tier-badge');
    var badgeLabel = $('tier-badge-label');
    if (badgeBox) {
      badgeBox.setAttribute('data-tier', tier);
      badgeBox.title = summary.detail;
    }
    if (badgeLabel) badgeLabel.textContent = text;
    var box = $('model-tier');
    var label = $('model-tier-label');
    if (box) {
      box.setAttribute('data-tier', tier);
      box.title = summary.detail;
    }
    if (label) label.textContent = text;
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
    var key = apiKeyValue();
    if (key) headers['x-api-key'] = key;
    if (options.curator) {
      var token = curatorToken();
      if (token) headers['x-curator-token'] = token;
    }
    var init = {
      method: options.method || (options.body !== undefined ? 'POST' : 'GET'),
      headers: headers
    };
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
    (entries || []).forEach(function (entry) {
      if (!entry) return;
      list.appendChild(el('dt', null, entry[0]));
      var dd = el('dd');
      if (entry[2]) dd.appendChild(entry[2]);
      else dd.textContent = entry[1] === undefined || entry[1] === null || entry[1] === '' ? '—' : String(entry[1]);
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

  // ---- graph dependency helpers (legacy provenance inspector) -----------

  function linkEndpointId(value) {
    if (value && typeof value === 'object') {
      return value.id !== undefined && value.id !== null ? String(value.id) : '';
    }
    return value === undefined || value === null ? '' : String(value);
  }

  function linkedNodes(node, matchKind) {
    if (!state.graph || !node || !Array.isArray(state.graph.links)) return [];
    var id = linkEndpointId(node);
    var out = [];
    state.graph.links.forEach(function (link) {
      if (!link) return;
      if (linkEndpointId(link.target) !== id) return;
      var kind = String(link.kind || link.predicate || '').toLowerCase();
      if (!matchKind(kind)) return;
      var source = linkEndpointId(link.source);
      if (source) out.push(source);
    });
    return out;
  }

  function dependentNodes(node) {
    return linkedNodes(node, function (kind) { return kind.indexOf('deriv') === 0; });
  }

  function citingNodes(node) {
    return linkedNodes(node, function (kind) { return kind.indexOf('citat') === 0; });
  }

  // ---- confirm dialog ----------------------------------------------------

  function confirmOkButton() { return $('confirm-ok') || $('confirm-accept'); }

  function resolveConfirm(value) {
    var resolver = confirmResolver;
    confirmResolver = null;
    if (resolver) resolver(Boolean(value));
  }

  function openConfirm(options) {
    options = options || {};
    pendingConfirm = options;
    confirmResolver = null;
    var dialog = $('confirm-dialog');
    var titleNode = $('confirm-title');
    var eyebrowNode = $('confirm-eyebrow');
    var okNode = confirmOkButton();
    if (titleNode) titleNode.textContent = options.title || 'Confirm';
    if (eyebrowNode) eyebrowNode.textContent = options.eyebrow || 'SIGNED ACTION';
    if (okNode) {
      okNode.textContent = options.confirmLabel || 'Confirm';
      okNode.className = 'btn ' + (options.danger === false ? 'btn--accent' : 'btn--danger');
    }
    var body = $('confirm-body');
    if (body) {
      clear(body);
      var lines = options.lines || [];
      if (typeof lines === 'string') lines = [lines];
      lines.forEach(function (line) { body.appendChild(el('p', null, line)); });
      if (options.dependents && options.dependents.length) {
        var list = el('ul', 'mono small');
        options.dependents.slice(0, 12).forEach(function (item) {
          var label = item && typeof item === 'object' ? item.label || item.name || item.id : item;
          var id = item && typeof item === 'object' ? item.id : item;
          list.appendChild(el('li', null, String(label || 'item') + ' · ' + shortId(id)));
        });
        body.appendChild(el('p', null, 'Dependent artifacts that will be retracted with this target:'));
        body.appendChild(list);
      }
    }
    var reasonWrap = $('confirm-reason-wrap');
    if (reasonWrap) reasonWrap.hidden = !options.requireReason;
    var reason = $('confirm-reason');
    if (reason) reason.value = '';
    if (!dialog) {
      if (typeof options.onConfirm === 'function') options.onConfirm('');
      return;
    }
    if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', 'open');
  }

  function confirmAction(title, paragraphs, okLabel) {
    return new Promise(function (resolve) {
      var lines = paragraphs || [];
      if (typeof lines === 'string') lines = [lines];
      openConfirm({
        eyebrow: 'CONFIRM',
        title: title || 'Confirm',
        lines: lines,
        danger: false,
        requireReason: false,
        confirmLabel: okLabel || 'Confirm',
        onConfirm: function () { resolve(true); }
      });
      confirmResolver = resolve;
    });
  }

  function bindDialog() {
    var dialog = $('confirm-dialog');
    if (!dialog) return;
    var cancel = $('confirm-cancel');
    if (cancel) cancel.addEventListener('click', function () {
      pendingConfirm = null;
      if (dialog.close) dialog.close('cancel'); else dialog.removeAttribute('open');
      resolveConfirm(false);
    });
    var okNode = confirmOkButton();
    if (okNode) okNode.addEventListener('click', function () {
      var options = pendingConfirm;
      var reasonInput = $('confirm-reason');
      var reason = reasonInput ? reasonInput.value.trim() : '';
      if (options && options.requireReason && reason.length < 3) {
        if (reasonInput) reasonInput.focus();
        notify('error', 'A reason of at least 3 characters is required.');
        return;
      }
      if (dialog.close) dialog.close('confirm'); else dialog.removeAttribute('open');
      pendingConfirm = null;
      confirmResolver = null;
      if (options && typeof options.onConfirm === 'function') options.onConfirm(reason);
    });
    dialog.addEventListener('close', function () {
      if (dialog.returnValue === 'cancel') {
        pendingConfirm = null;
        resolveConfirm(false);
      }
    });
  }

  // ---- view + subview routing -------------------------------------------

  function bindTabs() {
    tabs = Array.prototype.slice.call(document.querySelectorAll('[data-view]'));
    views = Array.prototype.slice.call(document.querySelectorAll('section.view'));
    subTabs = Array.prototype.slice.call(document.querySelectorAll('[data-subview]'));
    subViews = Array.prototype.slice.call(document.querySelectorAll('.subview'));
    tabs.forEach(function (tab, index) {
      tab.addEventListener('click', function () { activateView(tab.getAttribute('data-view')); });
      tab.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        var next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        if (next) { next.focus(); activateView(next.getAttribute('data-view')); }
      });
    });
    subTabs.forEach(function (tab) {
      tab.addEventListener('click', function () { activateSubView(tab.getAttribute('data-subview')); });
    });
  }

  function activateView(name) {
    if (!name) return;
    state.view = name;
    tabs.forEach(function (tab) {
      var active = tab.getAttribute('data-view') === name;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
      tab.classList.toggle('is-active', active);
    });
    views.forEach(function (panelNode) {
      var active = panelNode.id === 'view-' + name;
      panelNode.classList.toggle('is-active', active);
      if (active) panelNode.removeAttribute('hidden'); else panelNode.setAttribute('hidden', 'hidden');
    });
    if (name === 'documents') {
      if (typeof loadDocuments === 'function') loadDocuments(0);
      if (typeof loadGithubConnections === 'function') loadGithubConnections();
    } else if (name === 'graph') {
      if (typeof loadGraph !== 'function') return;
      if (state.graph) { if (typeof refreshGraphView === 'function') refreshGraphView(); else loadGraph(); }
      else loadGraph();
    } else if (name === 'keys') {
      if (typeof loadKeys === 'function') loadKeys();
    } else if (name === 'advanced') {
      activateSubView(state.subview || 'recall');
    }
  }

  function activateSubView(name) {
    var target = name || 'recall';
    state.subview = target;
    subTabs.forEach(function (tab) {
      var active = tab.getAttribute('data-subview') === target;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
      tab.classList.toggle('is-active', active);
    });
    subViews.forEach(function (panelNode) {
      var active = panelNode.id === 'subview-' + target;
      panelNode.classList.toggle('is-active', active);
      if (active) panelNode.removeAttribute('hidden'); else panelNode.setAttribute('hidden', 'hidden');
    });
    if (target === 'recall') {
      if (!state.recall && typeof runRecall === 'function') runRecall();
    } else if (target === 'curator') {
      if (typeof loadCurator === 'function') loadCurator();
    } else if (target === 'audit') {
      if (!state.auditRan && typeof runAudit === 'function') runAudit();
    }
  }

  function resetScopeCaches() {
    state.coreGraph = null;
    state.graph = null;
    state.selected = null;
    state.recall = null;
    state.pending = null;
    state.auditRan = false;
  }

  function refreshIngestedGraph() {
    state.coreGraph = null;
    state.graph = null;
    activateView('graph');
  }

  // ---- scope + auth inputs ----------------------------------------------

  function bindScope() {
    var input = $('scope-input');
    if (input) {
      var initial = input.value || cfg.defaultScope || 'scope:private';
      input.value = initial;
      state.scope = scopeValue();
      input.addEventListener('change', function () {
        state.scope = scopeValue();
        resetScopeCaches();
        loadScopes();
        activateView(state.view);
      });
    }
    var createBtn = document.querySelector('[id="scope-create-btn"]');
    if (createBtn) createBtn.addEventListener('click', createScope);
  }

  function createScope() {
    var nameInput = document.querySelector('[id="scope-name-input"]');
    var raw = nameInput ? String(nameInput.value || '').trim() : '';
    var name = raw || String(state.scope || 'scope:private').replace(/^scope:/, '') + ' copy';
    var id = name.indexOf('scope:') === 0 ? name : 'scope:' + name;
    settle('/v1/scopes', { method: 'POST', body: { id: id, name: name, kind: 'private' } }).then(function (result) {
      if (!result.ok) {
        notify('error', 'SCOPE CREATE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
        return;
      }
      notify('ok', 'SCOPE CREATED · ' + id);
      var input = $('scope-input');
      if (input) input.value = id;
      state.scope = scopeValue();
      resetScopeCaches();
      loadScopes();
    });
  }

  function loadScopes() {
    var input = $('scope-input');
    if (!input) return;
    var current = input.value || scopeValue();
    request('/v1/scopes').then(function (data) {
      var scopes = (data && data.scopes) || [];
      if (!Array.isArray(scopes)) scopes = [];
      state.scopes = scopes;
      var ids = [];
      if (current) ids.push(current);
      var fallback = cfg.defaultScope || 'scope:private';
      if (ids.indexOf(fallback) === -1) ids.push(fallback);
      scopes.forEach(function (scope) {
        if (!scope) return;
        var id = scope.id || scope.name ? String(scope.id || scope.name) : '';
        if (id && ids.indexOf(id) === -1) ids.push(id);
      });
      clear(input);
      ids.forEach(function (id) {
        var option = el('option', null, id);
        option.value = id;
        input.appendChild(option);
      });
      input.value = current && ids.indexOf(current) !== -1 ? current : ids[0];
      state.scope = scopeValue();
    }).catch(function () {});
  }

  function bindAuthInputs() {
    var apiKey = $('api-key-input');
    if (apiKey) {
      var savedKey = storageGet('cortex.apiKey');
      if (savedKey) apiKey.value = savedKey;
      var persistKey = function () { storageSet('cortex.apiKey', apiKey.value.trim()); };
      apiKey.addEventListener('change', persistKey);
      apiKey.addEventListener('input', persistKey);
    }
    var curator = $('curator-token-input');
    if (curator) {
      var savedToken = storageGet('cortex.curatorToken') || cfg.curatorToken || '';
      if (savedToken) curator.value = savedToken;
      var persistToken = function () {
        storageSet('cortex.curatorToken', curator.value.trim());
        var legacy = $('curator-token');
        if (legacy) legacy.value = curator.value.trim();
      };
      curator.addEventListener('change', persistToken);
      curator.addEventListener('input', persistToken);
    }
    var legacyToken = $('curator-token');
    if (legacyToken && !legacyToken.value) {
      var seed = storageGet('cortex.curatorToken') || cfg.curatorToken || '';
      if (seed) legacyToken.value = seed;
    }
  }

  // Kept for legacy bootstrap callers.
  function bindCuratorToken() { bindAuthInputs(); }

  function pingHealth() {
    request('/health').then(function (data) {
      setStatus('online', 'CONNECTED · ' + (data.version || 'cortex') + ' · ' + (data.driver || 'sqlite'));
      renderModelTier(data && data.models);
    }).catch(function (error) {
      setStatus('offline', error && error.status ? 'HTTP ' + error.status : 'OFFLINE');
    });
  }
`;
