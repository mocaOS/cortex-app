/**
 * Client runtime, part 1: configuration, DOM helpers, HTTP access, scope and
 * auth handling, tab routing and the signed-action confirm dialog.
 *
 * Concatenated with the other client modules into one inline script. No
 * template literals or import syntax so the bundle stays build-free.
 *
 * The 4 top-level views are `graph` (the default), `documents`, `keys` and
 * `advanced`; the advanced view hosts the recall/curator/audit sub-views.
 */

export const CLIENT_CORE = `
(function () {
  'use strict';

  var cfg = readConfig();
  var state = {
    scope: cfg.defaultScope || 'scope:private',
    view: 'graph',
    subview: 'recall',
    graph: null,
    coreGraph: null,
    scopes: [],
    recall: null,
    pending: null,
    selected: null,
    busy: false,
    modelTier: null,
    capabilities: null,
    auditProof: null,
    auditScope: '',
    auditRan: false,
    graphAsOf: null,
    clusterMode: false,
    wave28: null,
    health: null,
    writeCapability: true,
    inspectorTab: 'overview',
    timelineNodeId: '',
    timelineLoaded: false,
    conflictReceipts: [],
    pruneReview: null,
    certTombstones: []
  };
  var tabs = [];
  var views = [];
  var subTabs = [];
  var subViews = [];
  var quotes = {};
  var pendingConfirm = null;
  var confirmResolver = null;
  var toastTimer = 0;
  var clientGeneration = 0;

  /** Monotonic session generation, advanced on scope, key and sign-out changes. */
  function currentClientGeneration() { return clientGeneration; }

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

  /**
   * True for the All scopes wildcard: an empty value and '*' both mean the
   * operator is browsing every scope the daemon will answer for.
   */
  function isAllScopes(scope) {
    var value = scope === undefined || scope === null ? '' : String(scope).trim();
    return value === '' || value === '*';
  }

  function scopeValue() {
    var input = $('scope-input');
    var value = input && input.value ? input.value.trim() : '';
    if (value) return value;
    if (state && state.scope) return String(state.scope);
    return cfg.defaultScope || 'scope:private';
  }

  /** Human label for a scope: the wildcard reads as "All scopes". */
  function scopeLabel(scope) {
    return isAllScopes(scope) ? 'All scopes' : String(scope);
  }

  /** A concrete scope string, or '' when the value is the wildcard. */
  function concreteScope(value) {
    var text = value === undefined || value === null ? '' : String(value).trim();
    return isAllScopes(text) ? '' : text;
  }

  /** The concrete target-scope pickers rendered in the Add source panel. */
  function scopeTargetInputIds() {
    return ['write-scope-input', 'git-target-scope', 'upload-target-scope'];
  }

  function scopeTargetInput() {
    var ids = scopeTargetInputIds();
    for (var i = 0; i < ids.length; i += 1) {
      var node = $(ids[i]);
      if (node) return node;
    }
    return null;
  }

  /**
   * The one scope every write may target: the active scope when it is
   * concrete, else the concrete target picker, else the configured default,
   * else the first concrete scope, else scope:private. NEVER '*'.
   */
  function writeScopeValue(preferred) {
    var explicit = concreteScope(preferred);
    if (explicit) return explicit;
    var active = concreteScope(scopeValue());
    if (active) return active;
    var target = scopeTargetInput();
    var picked = concreteScope(target && target.value);
    if (picked) return picked;
    var configured = concreteScope(cfg.defaultScope);
    if (configured) return configured;
    var scopes = state && Array.isArray(state.scopes) ? state.scopes : [];
    for (var i = 0; i < scopes.length; i += 1) {
      var id = scopes[i] && (scopes[i].id || scopes[i].name);
      var concrete = concreteScope(id);
      if (concrete) return concrete;
    }
    return 'scope:private';
  }

  /**
   * A write target for one specific picker (upload / Git). An explicitly
   * selected concrete value in that visible picker always wins; otherwise we
   * fall back to the shared write-scope resolution (active concrete scope,
   * then the shared picker, then the configured/first concrete scope).
   */
  function writeTargetScope(inputId) {
    var node = inputId ? $(inputId) : null;
    var picked = concreteScope(node && node.value);
    if (picked) return picked;
    return writeScopeValue();
  }

  /** Surface the subtle All scopes indicator in the top bar. */
  function refreshScopeIndicator() {
    var node = $('scope-indicator');
    if (!node) return;
    if (isAllScopes(scopeValue())) {
      node.textContent = 'All scopes';
      node.hidden = false;
      node.removeAttribute('hidden');
    } else {
      node.textContent = '';
      node.hidden = true;
      node.setAttribute('hidden', 'hidden');
    }
  }

  /** Keep every concrete target-scope picker filled with real scopes only. */
  function refreshTargetScopes() {
    var ids = [];
    function include(value) {
      var concrete = concreteScope(value);
      if (concrete && ids.indexOf(concrete) === -1) ids.push(concrete);
    }
    include(scopeValue());
    include(cfg.defaultScope);
    include('scope:private');
    (state && Array.isArray(state.scopes) ? state.scopes : []).forEach(function (scope) {
      if (!scope) return;
      include(scope.id || scope.name);
    });
    scopeTargetInputIds().forEach(function (inputId) {
      var node = $(inputId);
      if (!node) return;
      var previous = concreteScope(node.value);
      clear(node);
      ids.forEach(function (id) {
        var option = el('option', null, id);
        option.value = id;
        node.appendChild(option);
      });
      node.value = previous && ids.indexOf(previous) !== -1 ? previous : (ids[0] || 'scope:private');
    });
  }

  function bindScopeTargets() {
    scopeTargetInputIds().forEach(function (inputId) {
      var node = $(inputId);
      if (!node || !node.addEventListener) return;
      node.addEventListener('change', function () {
        var value = concreteScope(node.value);
        if (!value) return;
        scopeTargetInputIds().forEach(function (otherId) {
          if (otherId === inputId) return;
          var other = $(otherId);
          if (other) other.value = value;
        });
      });
    });
  }

  /** Point every target picker at one concrete scope (top-bar switch). */
  function setTargetScopes(scope) {
    var value = concreteScope(scope);
    if (!value) return;
    scopeTargetInputIds().forEach(function (inputId) {
      var node = $(inputId);
      if (node) node.value = value;
    });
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

  // ---- write capability --------------------------------------------------
  //
  // Governance writes (conflicts, prune, webhooks) are gated client-side
  // against the prefix the daemon mints keys with: cortex_ro_ is read-only,
  // cortex_in_ is ingest-only, cortex_rw_ / cortex_ad_ (and any custom
  // non-cortex_ro_/cortex_in_ key) may write. The gate is a courtesy, never
  // the enforcement: a 403 from the daemon still renders inline.

  /** Canonical role of an API key prefix, or '' when no key is set. */
  function apiKeyRole(key) {
    var value = String(key === undefined || key === null ? '' : key).trim();
    if (!value) return '';
    if (value.indexOf('cortex_ro_') === 0) return 'read';
    if (value.indexOf('cortex_in_') === 0) return 'ingest';
    if (value.indexOf('cortex_rw_') === 0) return 'write';
    if (value.indexOf('cortex_ad_') === 0) return 'admin';
    return 'custom';
  }

  /**
   * Role the daemon granted to this browser's /ui session cookie, or ''.
   *
   * When auth is enforced the workspace is served only to a signed-in
   * browser, so /health reports { session: { authenticated, role } }.
   * That role is the authority once no explicit key is typed — a signed-in
   * read/ingest operator sees exactly the surfaces their key allows.
   */
  function sessionRole() {
    var health = state.health;
    var session = health && health.session;
    if (!session || session.authenticated !== true) return '';
    var role = String(session.role || '').trim();
    if (role === 'read' || role === 'ingest' || role === 'write' || role === 'admin') return role;
    return '';
  }

  /**
   * True when the active key may perform governance writes.
   *
   * - no key + signed-in session: the session role decides;
   * - no key + no session: write in local mode, unless /health says the daemon
   *   requires one;
   * - cortex_ro_: never;
   * - cortex_in_: read-only for governance writes (it may still ingest);
   * - cortex_rw_ / cortex_ad_ / a custom key: yes.
   */
  function hasWriteCapability() {
    var role = apiKeyRole(apiKeyValue());
    if (!role) {
      var session = sessionRole();
      if (session) return session === 'admin' || session === 'write';
      return !(state.health && state.health.apiKeyRequired === true);
    }
    if (role === 'read' || role === 'ingest') return false;
    return true;
  }

  /** Plain-language reason the write controls are hidden, or '' when writable. */
  function writeCapabilityReason() {
    if (hasWriteCapability()) return '';
    var role = apiKeyRole(apiKeyValue());
    if (role === 'read') {
      return 'Read-only API key — governance writes (conflicts, prune, webhooks) are hidden. Enter a write or admin key to act.';
    }
    if (role === 'ingest') {
      return 'Ingest-only API key — governance writes (conflicts, prune, webhooks) are hidden. Enter a write or admin key to act.';
    }
    var session = sessionRole();
    if (session === 'read') {
      return 'Signed in read-only — governance writes (conflicts, prune, webhooks) are hidden. Sign in with a write or admin key to act.';
    }
    if (session === 'ingest') {
      return 'Signed in as ingest — governance writes (conflicts, prune, webhooks) are hidden. Sign in with a write or admin key to act.';
    }
    return 'This daemon requires an API key and none is set — governance writes are hidden until you enter a write or admin key.';
  }

  /**
   * True when the active key may administer daemon-level governance surfaces
   * (watch webhooks): the admin role only. cortex_ad_ and any custom
   * non-cortex_* operator key qualify; read/ingest/write keys do not.
   */
  function hasAdminCapability() {
    var role = apiKeyRole(apiKeyValue());
    if (!role) {
      var session = sessionRole();
      if (session) return session === 'admin';
      return !(state.health && state.health.apiKeyRequired === true);
    }
    return role === 'admin' || role === 'custom';
  }

  /** Plain-language reason the admin-only controls are hidden, or ''. */
  function adminCapabilityReason() {
    if (hasAdminCapability()) return '';
    if (!hasWriteCapability()) return '';
    if (sessionRole()) return 'Admin session required to manage webhooks.';
    return 'Admin key required to manage webhooks.';
  }

  /**
   * Mark one dynamically built control as a governance write. When the active
   * key cannot write it is hidden + disabled immediately (before it is even
   * attached), so no panel can leak a mutating button for a read-only key.
   */
  function gateWriteControl(node) {
    if (!node) return node;
    node.setAttribute('data-requires-write', 'true');
    if (!hasWriteCapability()) {
      node.disabled = true;
      node.hidden = true;
      node.setAttribute('hidden', 'hidden');
    }
    return node;
  }

  /** Mark one dynamically built control as admin-only (watch webhooks). */
  function gateAdminControl(node) {
    if (!node) return node;
    node.setAttribute('data-requires-admin', 'true');
    if (!hasAdminCapability()) {
      node.disabled = true;
      node.hidden = true;
      node.setAttribute('hidden', 'hidden');
    }
    return node;
  }

  /**
   * Apply the capability gate to one module-owned control whose *visibility*
   * and module-specific disabled state the panel decides (e.g. "Enrich gaps"
   * only while gaps exist and an LLM is configured).
   */
  function applyWriteGate(node, visible, moduleDisabled) {
    if (!node) return node;
    node.setAttribute('data-requires-write', 'self');
    var allow = hasWriteCapability();
    var show = Boolean(visible) && allow;
    var lockedByModule = arguments.length >= 3
      ? Boolean(moduleDisabled)
      : Boolean(node.getAttribute && node.getAttribute('data-module-disabled') === 'true');
    if (arguments.length >= 3 && node.setAttribute) {
      if (lockedByModule) node.setAttribute('data-module-disabled', 'true');
      else if (node.removeAttribute) node.removeAttribute('data-module-disabled');
    }
    node.disabled = !allow || lockedByModule;
    node.hidden = !show;
    if (show) node.removeAttribute('hidden');
    else node.setAttribute('hidden', 'hidden');
    return node;
  }

  /** Every mutating control the capability gate owns. */
  function writeCapabilityNodes() {
    if (!document || typeof document.querySelectorAll !== 'function') return [];
    return Array.prototype.slice.call(document.querySelectorAll('[data-requires-write]'));
  }

  /**
   * Hide + disable every mutating control a key without the write role owns,
   * and state the reason inline. Panels that gate themselves (the prune
   * execute button waits for a reviewed dry run) re-apply their own visibility
   * through applyGovernanceGates().
   */
  function applyWriteCapability() {
    var allow = hasWriteCapability();
    state.writeCapability = allow;
    var nodes = writeCapabilityNodes();
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node) continue;
      if (node.getAttribute && node.getAttribute('data-requires-write') === 'self') {
        var locked = node.getAttribute('data-module-disabled') === 'true';
        node.disabled = !allow || locked;
        if (!allow) {
          node.hidden = true;
          node.setAttribute('hidden', 'hidden');
        }
        continue;
      }
      node.disabled = !allow;
      if (allow) {
        node.hidden = false;
        if (node.removeAttribute) node.removeAttribute('hidden');
      } else {
        node.hidden = true;
        if (node.setAttribute) node.setAttribute('hidden', 'hidden');
      }
    }
    applyAdminCapability();
    var note = $('write-capability-note');
    if (note) {
      var reason = allow ? '' : writeCapabilityReason();
      if (reason) {
        note.textContent = reason;
        note.hidden = false;
        note.removeAttribute('hidden');
      } else {
        note.textContent = '';
        note.hidden = true;
        note.setAttribute('hidden', 'hidden');
      }
    }
    if (typeof applyGovernanceGates === 'function') applyGovernanceGates();
    if (typeof refreshScopeOwnedControls === 'function') refreshScopeOwnedControls();
    return allow;
  }

  /**
   * Modules that own a control's visibility ("Enrich gaps" only while gaps
   * exist, "Backfill embeddings" only while chunks lack vectors) re-apply their
   * gate whenever the capability changes.
   */
  function refreshScopeOwnedControls() {
    if (typeof docApplyActionGates === 'function') docApplyActionGates();
    if (typeof graphApplyActionGates === 'function') graphApplyActionGates();
  }

  /** The admin-only gate for daemon-level surfaces (watch webhooks). */
  function applyAdminCapability() {
    var allow = hasAdminCapability();
    var nodes = [];
    try {
      if (document && typeof document.querySelectorAll === 'function') {
        nodes = Array.prototype.slice.call(document.querySelectorAll('[data-requires-admin]'));
      }
    } catch (err) { nodes = []; }
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node) continue;
      node.disabled = !allow;
      if (node.getAttribute && node.getAttribute('data-requires-admin') === 'self') continue;
      if (allow) {
        node.hidden = false;
        if (node.removeAttribute) node.removeAttribute('hidden');
      } else {
        node.hidden = true;
        if (node.setAttribute) node.setAttribute('hidden', 'hidden');
      }
    }
    var note = $('webhooks-admin-note');
    if (note) {
      var reason = adminCapabilityReason();
      if (reason) {
        note.textContent = reason;
        note.hidden = false;
        note.removeAttribute('hidden');
      } else {
        note.textContent = '';
        note.hidden = true;
        note.setAttribute('hidden', 'hidden');
      }
    }
    return allow;
  }

  /**
   * Plain-language explanation of a failed action, plus the raw detail in an
   * expandable <details> block. A 403 never clears the key or logs the
   * operator out — the key is still theirs, the daemon simply refused.
   */
  function actionFailureText(error) {
    if (!error) return 'The daemon did not answer. Nothing changed.';
    var status = Number(error.status);
    if (status === 401) return 'The daemon rejected this API key (401). Your key is still set — nothing changed.';
    if (status === 403) return 'This API key is not allowed to perform this write (403). Your key is still set — nothing changed.';
    if (status === 404) return 'This daemon does not expose that route (404). Nothing changed.';
    if (status === 409) return 'The daemon refused this change as a conflict (409). Nothing changed.';
    if (status >= 500) return 'The daemon failed this request (HTTP ' + status + '). Nothing changed.';
    if (status === 400) return 'The daemon rejected this request as invalid (400). Nothing changed.';
    return 'The request failed' + (status ? ' (HTTP ' + status + ')' : '') + '. Nothing changed.';
  }

  function actionFailurePanel(title, error) {
    var box = el('div', 'action-error');
    box.setAttribute('data-state', 'error');
    box.appendChild(el('p', 'action-error__title', title));
    box.appendChild(el('p', 'action-error__text', actionFailureText(error)));
    var details = el('details', 'action-error__details');
    details.appendChild(el('summary', null, 'Raw detail'));
    var raw = 'status: ' + String(error && error.status !== undefined ? error.status : '—') +
      '\\nmessage: ' + String(error && error.message ? error.message : 'daemon did not answer');
    if (error && error.data !== undefined) {
      try { raw += '\\nbody: ' + JSON.stringify(error.data, null, 2); }
      catch (err) { raw += '\\nbody: [unserializable]'; }
    }
    details.appendChild(el('pre', 'action-error__raw', raw));
    box.appendChild(details);
    return box;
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

  // ---- Evidence-engineering telemetry ------------------------------------

  function telemetryFlag(value) {
    return value === true || value === 1 || value === '1' || value === 'on' || value === 'true';
  }

  function telemetryCount(value) {
    if (value === undefined || value === null || value === '') return null;
    var numeric = Number(value);
    if (!isFinite(numeric) || numeric < 0) return null;
    return Math.round(numeric);
  }

  function telemetryTau(value) {
    if (value === undefined || value === null || value === '') return null;
    var numeric = Number(value);
    if (!isFinite(numeric) || numeric < 0 || numeric > 1) return null;
    return Math.round(numeric * 1000) / 1000;
  }

  /**
   * Normalize the additive evidence-engineering fields of GET /health. Every counter is
   * optional: a daemon on an older database omits them, so an absent field
   * becomes null (rendered as an honest dash) instead of a fabricated zero.
   */
  function wave28Telemetry(payload) {
    var data = payload || {};
    var router = data.router && typeof data.router === 'object' ? data.router : {};
    return {
      router: {
        enabled: telemetryFlag(router.enabled !== undefined ? router.enabled : router.active),
        defaultTau: telemetryTau(router.defaultTau !== undefined ? router.defaultTau : router.tau)
      },
      gainEdges: telemetryCount(data.gainEdges !== undefined ? data.gainEdges : data.gain_edges),
      evidenceLinks: telemetryCount(
        data.evidenceLinks !== undefined ? data.evidenceLinks : data.evidence_links
      ),
      subjectMentions: telemetryCount(
        data.subjectMentions !== undefined ? data.subjectMentions : data.subject_mentions
      ),
      claimFacets: telemetryCount(
        data.claimFacets !== undefined ? data.claimFacets : data.claim_facets
      ),
      abstentions: telemetryCount(data.abstentions)
    };
  }

  function formatTelemetryCount(value) {
    if (value === undefined || value === null || !isFinite(Number(value))) return '—';
    return stackCount(value);
  }

  function formatTau(value) {
    if (value === undefined || value === null || !isFinite(Number(value))) return '0.55';
    return String(Math.round(Number(value) * 100) / 100);
  }

  /**
   * Compact router pill in the header/drawer. The dot stays grey when the
   * Confidence router is off and turns orange when escalation is armed.
   */
  function renderStackRouterBadge(payload) {
    var node = $('stack-router-badge');
    if (!node) return;
    var router = wave28Telemetry(payload).router;
    node.setAttribute('data-active', router.enabled ? 'true' : 'false');
    if (router.enabled) {
      node.textContent = 'Router: τ=' + formatTau(router.defaultTau);
      node.title = 'Confidence router enabled · default τ=' + formatTau(router.defaultTau);
    } else {
      node.textContent = 'Router: off';
      node.title = 'Confidence router disabled · configure the ingest model to arm escalation';
    }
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
    // The top bar carries no "connected" noise: a slim strip appears only when
    // the daemon is actually unreachable.
    setOfflineBanner(kind === 'offline', text);
  }

  /**
   * The offline alert strip. Hidden while the daemon answers; a single line
   * with a retry control otherwise. It never shows a green "connected" state.
   */
  function setOfflineBanner(down, detail) {
    var banner = $('offline-banner');
    if (!banner) return;
    if (!down) {
      banner.hidden = true;
      banner.setAttribute('hidden', 'hidden');
      return;
    }
    banner.hidden = false;
    banner.removeAttribute('hidden');
    var text = $('offline-banner-text');
    if (text) {
      text.textContent = 'Daemon unreachable — ' + (detail ? String(detail) : 'no answer from /health') +
        '. What you see may be stale.';
    }
  }

  function bindOfflineBanner() {
    var retry = $('offline-retry');
    if (retry) retry.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      pingHealth();
    });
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
    // requireReason blocks on >= 3 chars; optionalReason shows the same
    // input without ever blocking the action.
    if (reasonWrap) reasonWrap.hidden = !(options.requireReason || options.optionalReason);
    var reasonLabel = $('confirm-reason-label');
    if (reasonLabel) {
      reasonLabel.textContent = options.requireReason
        ? 'Reason (signed into the audit chain)'
        : 'Reason (optional)';
    }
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
    var graphView = name === 'graph';
    if (document.body && document.body.classList) {
      document.body.classList.toggle('is-graph-view', graphView);
    }
    if (document.documentElement && document.documentElement.classList) {
      document.documentElement.classList.toggle('is-graph-view', graphView);
    }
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
      if (typeof loadGitConnections === 'function') loadGitConnections();
      if (typeof loadConnectorPlugins === 'function') loadConnectorPlugins();
      if (typeof loadConnectorSources === 'function') loadConnectorSources();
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
    if (target !== 'questions' && typeof questionsStopPolling === 'function') questionsStopPolling();
    if (target === 'recall') {
      if (!state.recall && typeof runRecall === 'function') runRecall();
    } else if (target === 'curator') {
      if (typeof loadCurator === 'function') loadCurator();
    } else if (target === 'audit') {
      if (!state.auditRan && typeof runAudit === 'function') runAudit();
      if (typeof governanceLoadWebhooks === 'function' && $('webhooks-list')) governanceLoadWebhooks();
    } else if (target === 'questions') {
      if (typeof loadQuestionsView === 'function') loadQuestionsView();
    }
  }

  function resetScopeCaches() {
    state.coreGraph = null;
    state.graph = null;
    state.selected = null;
    state.recall = null;
    state.pending = null;
    state.auditRan = false;
    state.auditProof = null;
    state.auditScope = '';
  }

  /** Clear both graph caches after any mutation that can change graph contents. */
  function invalidateGraphCaches() {
    state.coreGraph = null;
    state.graph = null;
    state.selected = null;
    state.pending = null;
  }

  function stackStopAllPolling() {
    stackStopPolling('enrich');
    stackStopPolling('reembed');
    stackStopPolling('forget');
    stackJobs.enrich.id = '';
    stackJobs.reembed.id = '';
    stackJobs.forget.id = '';
  }

  function cancelAllActivePolls() {
    stackStopAllPolling();
    if (typeof docCancelAllPolling === 'function') docCancelAllPolling();
    if (typeof ingestCancelAllPolling === 'function') ingestCancelAllPolling();
    if (typeof graphCancelClientTimers === 'function') graphCancelClientTimers();
    if (governanceReloadTimer) {
      window.clearTimeout(governanceReloadTimer);
      governanceReloadTimer = 0;
    }
  }

  /**
   * Advance the session generation and drop every cache, in-flight read and
   * active poll so a late reply from the previous scope/auth session can never
   * paint into the new view.
   */
  function resetClientSessionState() {
    clientGeneration += 1;
    cancelAllActivePolls();
    resetScopeCaches();
    if (typeof docResetClientState === 'function') docResetClientState();
    if (typeof curatorResetClientState === 'function') curatorResetClientState();
    if (typeof graphResetClientState === 'function') graphResetClientState();
    if (typeof workshopResetClientState === 'function') workshopResetClientState();
    if (typeof keysResetClientState === 'function') keysResetClientState();
    if (typeof questionsResetClientState === 'function') questionsResetClientState();
    if (typeof governanceResetClientState === 'function') governanceResetClientState();
    if (typeof auditResetClientState === 'function') auditResetClientState();
  }

  function refreshIngestedGraph() {
    invalidateGraphCaches();
    activateView('graph');
  }

  // ---- scope + auth inputs ----------------------------------------------

  function applyScopeSelection(scope) {
    var input = $('scope-input');
    if (input && scope !== undefined && scope !== null) input.value = String(scope);
    state.scope = scopeValue();
    resetClientSessionState();
    loadScopes();
    refreshScopeIndicator();
    refreshTargetScopes();
    setTargetScopes(state.scope);
    if (typeof resetRecallScopeSubset === 'function') resetRecallScopeSubset();
    activateView(state.view);
    if (typeof refreshGraphStatsSummary === 'function') refreshGraphStatsSummary();
    if (typeof stackResumeEnrichment === 'function') stackResumeEnrichment();
  }

  function bindScope() {
    var input = $('scope-input');
    if (input) {
      // A pinned defaultScope must beat the browser's first-option ("*")
      // selection, so resolve the initial value before reading input.value.
      var initial = cfg.defaultScope || '*';
      input.value = initial;
      state.scope = scopeValue();
      refreshScopeIndicator();
      input.addEventListener('change', function () {
        applyScopeSelection(scopeValue());
      });
    }
    bindScopeTargets();
    var createBtn = document.querySelector('[id="scope-create-btn"]');
    if (createBtn) createBtn.addEventListener('click', createScope);
  }

  function createScope() {
    var nameInput = document.querySelector('[id="scope-name-input"]');
    var raw = nameInput ? String(nameInput.value || '').trim() : '';
    var currentScope = scopeValue();
    var fallbackName = isAllScopes(currentScope)
      ? 'new'
      : String(currentScope).replace(/^scope:/, '') + ' copy';
    var name = raw || fallbackName;
    var id = name.indexOf('scope:') === 0 ? name : 'scope:' + name;
    settle('/v1/scopes', { method: 'POST', body: { id: id, name: name, kind: 'private' } }).then(function (result) {
      if (!result.ok) {
        notify('error', 'SCOPE CREATE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
        return;
      }
      notify('ok', 'SCOPE CREATED · ' + id);
      applyScopeSelection(id);
    });
  }

  var scopesReqSeq = 0;

  function loadScopes() {
    var input = $('scope-input');
    if (!input) return;
    var reqGen = currentClientGeneration();
    var reqSeq = ++scopesReqSeq;
    var current = input.value || scopeValue();
    var promise = request('/v1/scopes').then(function (data) {
      if (reqGen !== currentClientGeneration() || reqSeq !== scopesReqSeq) return;
      var scopes = (data && data.scopes) || [];
      if (!Array.isArray(scopes)) scopes = [];
      state.scopes = scopes;
      var ids = [];
      var fallback = cfg.defaultScope || 'scope:private';
      var liveCurrent = input.value || current;
      if (liveCurrent && !isAllScopes(liveCurrent) && ids.indexOf(liveCurrent) === -1) ids.push(liveCurrent);
      if (fallback && !isAllScopes(fallback) && ids.indexOf(fallback) === -1) ids.push(fallback);
      scopes.forEach(function (scope) {
        if (!scope) return;
        var id = scope.id || scope.name ? String(scope.id || scope.name) : '';
        if (id && !isAllScopes(id) && ids.indexOf(id) === -1) ids.push(id);
      });
      clear(input);
      var all = el('option', null, 'All scopes');
      all.value = '*';
      input.appendChild(all);
      ids.forEach(function (id) {
        var option = el('option', null, id);
        option.value = id;
        input.appendChild(option);
      });
      input.value = liveCurrent === '*' ? '*' : (liveCurrent && ids.indexOf(liveCurrent) !== -1 ? liveCurrent : ids[0]);
      state.scope = scopeValue();
      refreshScopeIndicator();
      refreshTargetScopes();
      if (typeof renderRecallScopeChips === 'function') renderRecallScopeChips();
    }).catch(function () {});
    return promise;
  }

  function bindAuthInputs() {
    var apiKey = $('api-key-input');
    if (apiKey) {
      var savedKey = storageGet('cortex.apiKey');
      if (savedKey) apiKey.value = savedKey;
      var previousKey = apiKey.value.trim();
      var persistKey = function () {
        var nextKey = apiKey.value.trim();
        var changed = nextKey !== previousKey;
        previousKey = nextKey;
        storageSet('cortex.apiKey', nextKey);
        if (changed) resetClientSessionState();
        // The capability gate follows the key the operator actually holds.
        applyWriteCapability();
        // A key change invalidates every governance read: a boot-time 401/403
        // card must clear itself once a usable key is entered.
        scheduleGovernanceReload();
      };
      apiKey.addEventListener('change', persistKey);
      apiKey.addEventListener('input', persistKey);
    }
    var curator = $('curator-token-input');
    if (curator) {
      var savedToken = storageGet('cortex.curatorToken') || cfg.curatorToken || '';
      if (savedToken) curator.value = savedToken;
      var previousToken = curator.value.trim();
      var persistToken = function () {
        var nextToken = curator.value.trim();
        var changedToken = nextToken !== previousToken;
        previousToken = nextToken;
        storageSet('cortex.curatorToken', nextToken);
        if (changedToken) resetClientSessionState();
        var legacy = $('curator-token');
        if (legacy) legacy.value = nextToken;
      };
      curator.addEventListener('change', persistToken);
      curator.addEventListener('input', persistToken);
    }
    var legacyToken = $('curator-token');
    if (legacyToken && !legacyToken.value) {
      var seed = storageGet('cortex.curatorToken') || cfg.curatorToken || '';
      if (seed) legacyToken.value = seed;
    }
    applyWriteCapability();
  }

  // Kept for legacy bootstrap callers.
  function bindCuratorToken() { bindAuthInputs(); }

  // ---- governance reload after a key change ------------------------------

  var governanceReloadTimer = 0;

  /** Re-read every open governance list once the operator stops typing. */
  function scheduleGovernanceReload() {
    if (governanceReloadTimer) window.clearTimeout(governanceReloadTimer);
    governanceReloadTimer = window.setTimeout(function () {
      governanceReloadTimer = 0;
      refreshGovernanceLists();
    }, 350);
  }

  /**
   * Refresh the lists a wrong/absent key may have failed to load. Only panels
   * that are already rendered are touched, so a key edit never triggers a
   * hidden network round trip.
   */
  function refreshGovernanceLists() {
    if (typeof loadConflicts === 'function' && $('conflicts-list')) loadConflicts();
    if (typeof governanceLoadWebhooks === 'function' && $('webhooks-list')) governanceLoadWebhooks();
  }

  // ---- stack lights + enrichment controls -------------------------------

  var stackJobs = {
    reembed: { id: '', timer: 0 },
    enrich: { id: '', timer: 0 },
    forget: { id: '', timer: 0 }
  };
  var stackDrawerPinned = false;
  var stackHideTimer = 0;

  function stackOn(value) {
    return value === true || value === 1 || value === '1' || value === 'on' || value === 'true';
  }

  function stackNumber(value, fallback) {
    var numeric = Number(value);
    return isFinite(numeric) ? numeric : fallback;
  }

  function stackText(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }

  function stackCount(value) {
    var numeric = Math.max(0, Math.round(stackNumber(value, 0)));
    var text = String(numeric);
    var out = '';
    var seen = 0;
    for (var i = text.length - 1; i >= 0; i -= 1) {
      out = text.charAt(i) + out;
      seen += 1;
      if (seen % 3 === 0 && i > 0) out = ',' + out;
    }
    return out;
  }

  function localRerankModel(value) {
    return /^(?:cpu)(?:[-_:]|$)/i.test(value) || /^cortex[-_:]/i.test(value);
  }

  function denseEmbedderModel(value) {
    return Boolean(value) && !/^(?:cortex-ngram|cortex-hash|cortex[-_:]hash|hash[-_:])/i.test(value);
  }

  /**
   * Normalize /health into the three capability lights. The capabilities
   * object is the source of truth; models is only a graceful fallback for
   * daemons that predate the contract. A light is never inferred from a route
   * existing.
   */
  function capabilitySnapshot(payload) {
    var data = payload || {};
    var caps = data.capabilities || data.capability || null;
    var models = data.models || {};
    var rerankCaps = caps && (caps.rerank || caps.reranker) ? (caps.rerank || caps.reranker) : null;
    var embedCaps = caps && caps.embeddings ? caps.embeddings : null;
    var llmCaps = caps && (caps.llmGraph || caps.llmIngestion)
      ? (caps.llmGraph || caps.llmIngestion)
      : null;

    var rerankModel = stackText(rerankCaps && rerankCaps.model) || stackText(models.reranker);
    var rerankConfigured = Boolean(rerankModel) && rerankModel.toLowerCase() !== 'off';
    var rerankOn = rerankCaps
      ? (rerankCaps.on !== undefined ? stackOn(rerankCaps.on) : stackOn(rerankCaps.active))
      : rerankConfigured;
    var rerankActive = Boolean(rerankOn);
    var rerankMode = 'off';
    if (rerankActive) {
      var rerankKind = rerankCaps && rerankCaps.kind ? String(rerankCaps.kind).toLowerCase() : '';
      var rerankDeclared = rerankCaps && rerankCaps.mode ? String(rerankCaps.mode).toLowerCase() : '';
      if (rerankDeclared === 'gpu' || rerankKind === 'gpu' || rerankKind === 'remote' || rerankKind === 'http') rerankMode = 'gpu';
      else if (rerankDeclared === 'cpu' || rerankKind === 'cpu' || rerankKind === 'local') rerankMode = 'cpu';
      else rerankMode = localRerankModel(rerankModel) ? 'cpu' : 'gpu';
    }

    var embedderModel = stackText(models.embedder);
    var embeddingsActive = embedCaps
      ? (embedCaps.on !== undefined ? stackOn(embedCaps.on) : stackOn(embedCaps.active))
      : denseEmbedderModel(embedderModel);
    if (embedCaps && !embeddingsActive) embeddingsActive = false;
    var backfill = embedCaps && embedCaps.backfill ? embedCaps.backfill : null;

    var ingestModel = stackText(models.ingestModel) || stackText(models.ingest) || stackText(models.llm);
    var llmActive = llmCaps
      ? (llmCaps.on !== undefined ? stackOn(llmCaps.on) : stackOn(llmCaps.active))
      : Boolean(ingestModel);
    var concurrency = 0;
    if (llmCaps && llmCaps.concurrency !== undefined) {
      concurrency = Math.max(1, Math.round(stackNumber(llmCaps.concurrency, 0)));
    } else if (models.ingestConcurrency !== undefined) {
      concurrency = Math.max(1, Math.round(stackNumber(models.ingestConcurrency, 0)));
    }
    if (!llmActive) concurrency = 0;
    var enrich = llmCaps && llmCaps.enrich ? llmCaps.enrich : null;

    // Fourth light: multimodal captioning. Additive on purpose — a daemon that
    // predates the vision layer reports no 'capabilities.vision' at all, which
    // reads as off (vision_unconfigured), never as a guessed "active".
    var visionCaps = caps && caps.vision && typeof caps.vision === 'object' ? caps.vision : null;
    var visionActive = visionCaps
      ? (visionCaps.active !== undefined ? stackOn(visionCaps.active) : stackOn(visionCaps.on))
      : false;
    var visionMode = 'off';
    var visionModel = stackText(visionCaps && visionCaps.model);
    var visionReason = '';
    var visionConcurrency = 0;
    if (visionActive) {
      var visionDeclared = visionCaps && visionCaps.mode ? String(visionCaps.mode).toLowerCase() : '';
      visionMode = visionDeclared === 'fallback' ? 'fallback' : 'dedicated';
      visionConcurrency = visionCaps && visionCaps.concurrency !== undefined
        ? Math.max(1, Math.round(stackNumber(visionCaps.concurrency, 0)))
        : 0;
    } else {
      visionReason = stackText(visionCaps && visionCaps.reason) || 'vision_unconfigured';
    }

    return {
      tier: caps && caps.tier ? String(caps.tier).toUpperCase() : '',
      rerank: { active: rerankActive, mode: rerankMode, model: rerankModel },
      embeddings: {
        active: embeddingsActive,
        model: embedderModel || stackText(embedCaps && embedCaps.model),
        backfillRunning: Boolean(backfill && stackOn(backfill.running))
      },
      llm: { active: llmActive, model: stackText(llmCaps && llmCaps.model) || ingestModel, concurrency: concurrency, enrich: enrich },
      vision: {
        active: visionActive,
        mode: visionMode,
        model: visionModel,
        concurrency: visionConcurrency,
        reason: visionActive ? '' : visionReason
      }
    };
  }

  function stackTierName(snapshot) {
    var tier = String((snapshot && snapshot.tier) || '').toUpperCase();
    if (tier === 'A' || tier === 'BASIC') return 'Basic';
    if (tier === 'B' || tier === 'IMPROVED') return 'Improved';
    if (tier === 'C' || tier === 'EMBEDDINGS') return 'Embeddings';
    if (tier === 'D' || tier === 'FULL') return 'Full Stack';
    var rerank = Boolean(snapshot && snapshot.rerank && snapshot.rerank.active);
    var rerankGpu = Boolean(snapshot && snapshot.rerank && snapshot.rerank.mode === 'gpu');
    var embeddings = Boolean(snapshot && snapshot.embeddings && snapshot.embeddings.active);
    var llm = Boolean(snapshot && snapshot.llm && snapshot.llm.active);
    if (llm && embeddings && rerank) return 'Full Stack';
    if (embeddings && rerank) return 'Embeddings';
    if (llm) return 'LLM Graph';
    if (rerank && rerankGpu) return 'Improved';
    return 'Basic';
  }

  function stackCapabilitySummary(snapshot) {
    var source = snapshot || {};
    var parts = [];
    if (source.rerank && source.rerank.active) {
      parts.push((source.rerank.mode === 'gpu' ? 'GPU' : 'CPU') + ' Rerank');
    }
    if (source.embeddings && source.embeddings.active) parts.push('Neural Embeddings');
    if (source.llm && source.llm.active) {
      parts.push('LLM Graph' + (source.llm.concurrency > 0 ? ' (' + source.llm.concurrency + 'x)' : ''));
    }
    return parts.join(' + ');
  }

  function stackTierTitle(snapshot) {
    var name = stackTierName(snapshot);
    var summary = stackCapabilitySummary(snapshot);
    return summary ? name + ' · ' + summary : name + ' · no optional capability active';
  }

  function stackRerankTag(mode) {
    if (mode === 'gpu') return 'GPU';
    if (mode === 'cpu') return 'CPU';
    return 'Off';
  }

  function stackConcurrencyTag(value) {
    var numeric = Math.max(0, Math.round(stackNumber(value, 0)));
    return numeric > 0 ? numeric + 'x' : '';
  }

  /**
   * Compact caption for the Vision light: 'dedicated (model)', 'fallback
   * (model)' or 'off (vision_unavailable)'. The reason is the daemon's own
   * word, so an operator can tell "not configured" from "configured but down".
   */
  function stackVisionTag(vision) {
    var source = vision || {};
    if (!source.active) {
      var reason = stackText(source.reason) || 'vision_unconfigured';
      return 'off (' + reason + ')';
    }
    var mode = source.mode === 'fallback' ? 'fallback' : 'dedicated';
    var model = stackText(source.model);
    return mode + (model ? ' (' + model + ')' : '');
  }

  function stackSetTag(id, text) {
    var node = $(id);
    if (!node) return;
    if (text) {
      node.textContent = text;
      node.hidden = false;
      node.removeAttribute('hidden');
    } else {
      node.textContent = '';
      node.hidden = true;
      node.setAttribute('hidden', 'hidden');
    }
  }

  /**
   * Read-only model line for the stack drawer: the lights say *what* is on,
   * this row says *which* model answers, so opening the 3 lights is a
   * diagnostic read instead of a second copy of the Graph/Documents actions.
   */
  function stackModelsSummary(snapshot) {
    var source = snapshot || {};
    var rerank = source.rerank || {};
    var embeddings = source.embeddings || {};
    var llm = source.llm || {};
    function label(part) {
      var model = stackText(part.model);
      if (!part.active) return 'off';
      return model || 'on';
    }
    return 'Rerank: ' + label(rerank) +
      ' · Embeddings: ' + label(embeddings) +
      ' · LLM: ' + label(llm);
  }

  function renderStackLights(snapshot) {
    var caps = snapshot || capabilitySnapshot({});
    state.capabilities = caps;
    var rerankActive = Boolean(caps.rerank && caps.rerank.active);
    var rerankLight = $('light-rerank');
    if (rerankLight) rerankLight.setAttribute('data-active', rerankActive ? 'true' : 'false');
    stackSetTag('light-rerank-mode', stackRerankTag(caps.rerank ? caps.rerank.mode : 'off'));
    var embeddingsLight = $('light-embeddings');
    if (embeddingsLight) {
      embeddingsLight.setAttribute('data-active', caps.embeddings && caps.embeddings.active ? 'true' : 'false');
    }
    var llmLight = $('light-llm');
    var llmActive = Boolean(caps.llm && caps.llm.active);
    if (llmLight) llmLight.setAttribute('data-active', llmActive ? 'true' : 'false');
    stackSetTag('light-llm-mode', llmActive ? stackConcurrencyTag(caps.llm.concurrency) : '');

    // The fourth light never guesses: 'active:false' + the daemon's reason word
    // is the whole truth, and a missing capability object reads as
    // vision_unconfigured.
    var vision = caps.vision || { active: false, mode: 'off', model: '', reason: 'vision_unconfigured' };
    var visionActive = Boolean(vision.active);
    var visionTag = stackVisionTag(vision);
    stackSetTag('cap-vision-mode', visionTag);
    var visionLight = $('cap-vision');
    if (visionLight) {
      visionLight.setAttribute('data-active', visionActive ? 'true' : 'false');
      visionLight.setAttribute('data-mode', visionActive ? (vision.mode === 'fallback' ? 'fallback' : 'dedicated') : 'off');
      visionLight.setAttribute('title', 'Vision · ' + visionTag);
      visionLight.setAttribute('aria-label', 'Vision · ' + visionTag);
    }

    var title = $('stack-tier-title');
    if (title) title.textContent = stackTierTitle(caps);

    var concurrency = $('stack-enrich-concurrency');
    if (concurrency && document.activeElement !== concurrency) {
      var workers = caps.llm && caps.llm.concurrency > 0 ? caps.llm.concurrency : 2;
      concurrency.value = String(workers);
    }

    var models = $('stack-models-summary');
    if (models) models.textContent = stackModelsSummary(caps);
    return caps;
  }

  function stackEnrichConcurrency() {
    var input = $('stack-enrich-concurrency');
    var value = Math.floor(input ? stackNumber(input.value, 2) : 2);
    if (!isFinite(value) || value < 1) return 1;
    if (value > 64) return 64;
    return value;
  }

  function stackJobState(data) {
    if (!data) return '';
    var raw = data.state !== undefined ? data.state : data.status;
    return raw === undefined || raw === null ? '' : String(raw).toLowerCase();
  }

  function stackJobFinished(data) {
    var stateName = stackJobState(data);
    return stateName === 'done' || stateName === 'complete' || stateName === 'completed' ||
      stateName === 'success' || stateName === 'failed' || stateName === 'error' ||
      stateName === 'cancelled' || stateName === 'canceled' ||
      stateName === 'aborted' || stateName === 'interrupted';
  }

  function stackJobFailed(data) {
    var stateName = stackJobState(data);
    return stateName === 'failed' || stateName === 'error' || stateName === 'cancelled' || stateName === 'canceled';
  }

  function stackFirstNumber(source, keys, fallback) {
    if (!source) return fallback;
    for (var i = 0; i < keys.length; i += 1) {
      var value = source[keys[i]];
      if (value !== undefined && value !== null && String(value) !== '') return stackNumber(value, fallback);
    }
    return fallback;
  }

  function stackEnrichPhase(data) {
    var payload = data || {};
    var phase = payload.phase !== undefined ? payload.phase : payload.stage;
    var name = phase === undefined || phase === null ? '' : String(phase).toLowerCase();
    if (name.indexOf('extract') === 0 || name.indexOf('chunk') >= 0) return 'Extracting chunks';
    if (name.indexOf('consolidat') >= 0 || name.indexOf('alias') >= 0 || name.indexOf('merge') >= 0) return 'Resolving aliases';
    if (name.indexOf('communit') >= 0 || name.indexOf('summar') >= 0) return 'Summarising communities';
    if (name.indexOf('cancel') >= 0) return 'Enrichment cancelled';
    if (name.indexOf('complete') >= 0 || name.indexOf('done') >= 0) return 'Enrichment complete';
    return 'Enriching graph';
  }

  function stackProgressSource(data) {
    var payload = data || {};
    if (payload.progress && typeof payload.progress === 'object') return payload.progress;
    return payload;
  }

  function formatReembedProgress(data) {
    var payload = stackProgressSource(data);
    var done = stackFirstNumber(payload, ['embedded', 'done', 'processed'], 0);
    var total = stackFirstNumber(payload, ['total', 'evidence'], 0);
    var label = 'Embedding evidence · ' + stackCount(done) + '/' + stackCount(total);
    var skipped = stackFirstNumber(payload, ['skipped', 'skippedChunks'], 0);
    var errors = stackFirstNumber(payload, ['failed', 'errors', 'failedChunks'], 0);
    if (skipped > 0) label += ' · skipped ' + stackCount(skipped);
    if (errors > 0) label += ' · errors ' + stackCount(errors);
    return label;
  }

  /**
   * Why chunks were skipped, in operator words. The enricher skips two kinds
   * for good reasons — low-signal stubs (<80 chars or <30% letters) would burn
   * an LLM call for nothing, and already-enriched chunks are done — so "16,528
   * skipped" must read as a saving, never as a stuck crawl.
   */
  function enrichSkippedCopy(payload, skipped) {
    var lowSignal = stackFirstNumber(payload, ['skippedLowSignal', 'lowSignalChunks'], 0);
    var alreadyEnriched = stackFirstNumber(payload, ['skippedAlreadyEnriched', 'alreadyEnrichedChunks'], 0);
    var total = isFinite(skipped) ? skipped : lowSignal + alreadyEnriched;
    var parts = [];
    if (lowSignal > 0) parts.push(stackCount(lowSignal) + ' low-signal');
    if (alreadyEnriched > 0) parts.push(stackCount(alreadyEnriched) + ' already-enriched');
    if (parts.length > 0) {
      var remainder = total - lowSignal - alreadyEnriched;
      if (remainder > 0) parts.push(stackCount(remainder) + ' done');
      return parts.join(' + ') + ' skipped';
    }
    if (total > 0) return stackCount(total) + ' low-signal/done skipped';
    return '';
  }

  function formatEnrichProgress(data) {
    var payload = stackProgressSource(data);
    var label = stackEnrichPhase(payload);
    var done = stackFirstNumber(payload, ['processedChunks', 'done', 'chunksDone'], NaN);
    var total = stackFirstNumber(payload, ['totalChunks', 'total', 'chunksTotal'], NaN);
    if (isFinite(done) && isFinite(total) && total > 0) {
      label += ' · ' + stackCount(done) + '/' + stackCount(total);
    }
    var entities = stackFirstNumber(payload, ['entitiesUpserted', 'entities', 'entitiesExtracted'], 0);
    var relations = stackFirstNumber(payload, ['relationsUpserted', 'relations', 'relationsExtracted'], 0);
    var beliefs = stackFirstNumber(payload, ['beliefsAsserted', 'beliefs', 'beliefsExtracted'], 0);
    if (entities > 0) label += ' · +' + stackCount(entities) + ' entities';
    if (relations > 0) label += ' · +' + stackCount(relations) + ' relations';
    if (beliefs > 0) label += ' · +' + stackCount(beliefs) + ' beliefs';
    var skipped = stackFirstNumber(payload, ['skippedChunks', 'skipped'], 0);
    var skippedCopy = enrichSkippedCopy(payload, skipped);
    var errors = stackFirstNumber(payload, ['failedChunks', 'errors'], 0);
    if (skippedCopy) label += ' · ' + skippedCopy;
    if (errors > 0) label += ' · errors ' + stackCount(errors);
    return label;
  }

  /**
   * Enrichment progress measured against the *actionable* target. The daemon
   * skips chunks that are already enriched, so done / total lies once a run
   * reports 16,528 skipped of 68,863: done / (total − skipped) is the only
   * honest denominator, and it keeps the bar moving from the first chunk.
   */
  function enrichActionableProgress(data) {
    var payload = stackProgressSource(data);
    var done = stackFirstNumber(payload, ['processedChunks', 'done', 'chunksDone'], NaN);
    var total = stackFirstNumber(payload, ['totalChunks', 'total', 'chunksTotal'], NaN);
    var skipped = stackFirstNumber(payload, ['skippedChunks', 'skipped'], 0);
    var actionable = total;
    if (isFinite(total) && skipped > 0 && skipped < total) actionable = Math.max(1, total - skipped);
    var pct = isFinite(done) && isFinite(actionable) && actionable > 0
      ? Math.min(100, (done / actionable) * 100)
      : NaN;
    return { done: done, total: total, skipped: skipped, actionable: actionable, pct: pct };
  }

  /** 0.2% below one percent, a whole number above it — never a static "LIVE". */
  function formatLivePercent(pct) {
    if (!isFinite(pct)) return '';
    return pct > 0 && pct < 1 ? pct.toFixed(1) + '%' : Math.round(pct) + '%';
  }

  /** A live run never renders an invisible 0-width bar: floor it from chunk 1. */
  function liveBarWidth(pct, done) {
    var floor = isFinite(done) && done > 0 ? 1.5 : 2;
    return Math.round(Math.max(floor, isFinite(pct) ? pct : 0) * 10) / 10;
  }

  /**
   * Enrichment label that says out loud which chunks the LLM is skipping, so
   * 118/52,335 chunks (16,528 skipped) never reads as a stuck crawl.
   */
  function formatEnrichLiveLine(data) {
    var progress = enrichActionableProgress(data);
    if (!isFinite(progress.done) || !isFinite(progress.actionable) || progress.actionable <= 0) {
      return formatEnrichProgress(data);
    }
    var payload = stackProgressSource(data);
    var skippedCopy = enrichSkippedCopy(payload, progress.skipped);
    var parts = [
      stackEnrichPhase(payload).replace(/\\s+chunks$/, ''),
      stackCount(progress.done) + '/' + stackCount(progress.actionable) + ' chunks' +
        (skippedCopy ? ' (' + skippedCopy + ')' : '')
    ];
    var entities = stackFirstNumber(payload, ['entitiesUpserted', 'entities', 'entitiesExtracted'], 0);
    var relations = stackFirstNumber(payload, ['relationsUpserted', 'relations', 'relationsExtracted'], 0);
    var beliefs = stackFirstNumber(payload, ['beliefsAsserted', 'beliefs', 'beliefsExtracted'], 0);
    if (entities > 0) parts.push('+' + stackCount(entities) + ' entities');
    if (relations > 0) parts.push('+' + stackCount(relations) + ' relations');
    if (beliefs > 0) parts.push('+' + stackCount(beliefs) + ' beliefs');
    var errors = stackFirstNumber(payload, ['failedChunks', 'errors'], 0);
    if (errors > 0) parts.push('errors ' + stackCount(errors));
    return parts.join(' · ');
  }

  function stackSetJobStatus(text) {
    var node = $('stack-job-status');
    if (node) node.textContent = text || '';
  }

  /**
   * Fan progress out to the ONE global job bar plus the quiet secondary
   * surfaces (stack drawer text, the Tier D pill). The bar itself is the only
   * place a running percentage lives; the Documents banner shows strictly
   * static corpus coverage.
   */
  function publishEnrichmentProgress(data) {
    var label = formatEnrichProgress(data);
    stackSetJobStatus(label);
    setJobStopButtons(stackJobFinished(data) ? '' : 'enrich');
    renderGlobalJobBar('enrich', data, label);
    if (typeof renderDocsCoverageProgress === 'function') renderDocsCoverageProgress(data, label);
    if (typeof renderGraphEnrichProgress === 'function') renderGraphEnrichProgress(data, label);
    return label;
  }

  /**
   * Mirror publishEnrichmentProgress for the Tier C embedding backfill so the
   * same global bar reports it instead of a second progress wall.
   */
  function publishReembedProgress(data) {
    var label = formatReembedProgress(data);
    stackSetJobStatus(label);
    setJobStopButtons(stackJobFinished(data) ? '' : 'reembed');
    renderGlobalJobBar('reembed', data, label);
    if (typeof renderDocsReembedProgress === 'function') renderDocsReembedProgress(data, label);
    return label;
  }

  // ---- source-prefix forget jobs (durable bulk retractions) --------------

  /** The job block of a forget status answer, or the payload itself. */
  function forgetJobPayload(data) {
    if (data && data.job && typeof data.job === 'object') return data.job;
    return data || {};
  }

  /** One honest line for a running bulk forget: rows scanned and retracted. */
  function formatForgetProgress(data) {
    var job = forgetJobPayload(data);
    var label = 'Forgetting';
    var processed = stackFirstNumber(job, ['processed', 'done'], NaN);
    var matched = stackFirstNumber(job, ['matched', 'total'], NaN);
    if (isFinite(processed) && isFinite(matched) && matched > 0) {
      label += ' · ' + stackCount(processed) + '/' + stackCount(matched) + ' rows';
    }
    var retracted = stackFirstNumber(job, ['retracted'], 0);
    if (retracted > 0) label += ' · ' + stackCount(retracted) + ' retracted';
    var failed = stackFirstNumber(job, ['failed', 'errors'], 0);
    if (failed > 0) label += ' · failed ' + stackCount(failed);
    return label;
  }

  /** Publish a forget job to the one global bar, with its Stop control. */
  function publishForgetProgress(data) {
    var label = formatForgetProgress(data);
    var job = forgetJobPayload(data);
    stackSetJobStatus(label);
    setJobStopButtons(stackJobFinished(job) ? '' : 'forget');
    renderGlobalJobBar('forget', data, label);
    return label;
  }

  // ---- the one global job bar (docked under the top bar) -----------------

  var globalJobKind = '';
  var globalJobDetailsOpen = false;

  function globalJobText(id, text) {
    var node = $(id);
    if (node) node.textContent = text === undefined || text === null ? '' : String(text);
  }

  function globalJobVisible(show) {
    var bar = $('global-job-bar');
    if (!bar) return;
    bar.hidden = !show;
    if (show) bar.removeAttribute('hidden');
    else bar.setAttribute('hidden', 'hidden');
  }

  /** Show the docked bar in its collapsed, low-density form. */
  function showGlobalJobBar(options) {
    options = options || {};
    var bar = $('global-job-bar');
    if (!bar) return;
    var kind = String(options.kind || '');
    var indeterminate = options.mode === 'indeterminate';
    var percent = Number(options.percent);
    var hasPercent = !indeterminate && isFinite(percent);
    globalJobKind = kind;
    bar.setAttribute('data-kind', kind || 'job');
    bar.setAttribute('data-mode', indeterminate ? 'indeterminate' : 'determinate');
    if (indeterminate) bar.removeAttribute('data-state');
    else bar.setAttribute('data-state', 'running');
    globalJobText('global-job-label', options.label || 'Working');
    var percentNode = $('global-job-percent');
    if (percentNode) {
      percentNode.textContent = hasPercent
        ? (typeof formatLivePercent === 'function' ? formatLivePercent(Math.max(0, Math.min(100, percent))) : Math.round(percent) + '%')
        : 'LIVE';
    }
    var fill = $('global-job-fill');
    if (fill && fill.style) {
      fill.style.width = indeterminate
        ? '40%'
        : (typeof liveBarWidth === 'function'
            ? liveBarWidth(hasPercent ? percent : 0, options.done)
            : Math.max(2, hasPercent ? percent : 0)) + '%';
    }
    var track = $('global-job-track');
    if (track) {
      if (indeterminate) {
        track.removeAttribute('aria-valuenow');
        track.setAttribute('aria-valuetext', options.label || 'working');
      } else {
        track.setAttribute('aria-valuenow', String(Math.round((hasPercent ? percent : 0) * 10) / 10));
        track.setAttribute('aria-valuetext', options.label || String(Math.round(percent)) + '% complete');
      }
    }
    var stop = $('global-job-stop');
    if (stop) {
      var stoppable = (kind === 'enrich' || kind === 'reembed' || kind === 'forget') &&
        (typeof hasWriteCapability === 'function' ? hasWriteCapability() : true);
      stop.hidden = !stoppable;
      if (stoppable) {
        stop.removeAttribute('hidden');
        stop.setAttribute('data-job', kind);
      } else {
        stop.setAttribute('hidden', 'hidden');
        stop.removeAttribute('data-job');
      }
    }
    var toggle = $('global-job-details-toggle');
    if (toggle) toggle.hidden = false;
    globalJobVisible(true);
    globalJobSetDetails(options.details || []);
  }

  /** Hide the bar and forget the job; the details panel collapses with it. */
  function hideGlobalJobBar() {
    globalJobKind = '';
    globalJobVisible(false);
    var bar = $('global-job-bar');
    if (bar) {
      bar.removeAttribute('data-mode');
      bar.removeAttribute('data-state');
      bar.removeAttribute('data-kind');
    }
    var fill = $('global-job-fill');
    if (fill && fill.style) fill.style.width = '0%';
    globalJobText('global-job-label', '');
    globalJobText('global-job-percent', '');
    var track = $('global-job-track');
    if (track) track.removeAttribute('aria-valuenow');
    var stop = $('global-job-stop');
    if (stop) {
      stop.hidden = true;
      stop.setAttribute('hidden', 'hidden');
      stop.removeAttribute('data-job');
    }
    globalJobDetails(false);
  }

  /** Fill the unfolded detail rows; never part of the header line. */
  function globalJobSetDetails(rows) {
    var list = rows || [];
    var seen = {};
    for (var i = 0; i < list.length; i += 1) {
      var row = list[i];
      if (!row) continue;
      seen[row[0]] = true;
      globalJobText(row[0], row[1]);
      if (row[0] === 'global-job-detail-relations') {
        var relationNode = $(row[0]);
        if (relationNode && relationNode.setAttribute) {
          relationNode.title = 'Relations excluding co-occurrences (typed enrichment count)';
        }
      }
    }
    var ids = [
      'global-job-detail-chunks',
      'global-job-detail-entities',
      'global-job-detail-relations',
      'global-job-detail-beliefs',
      'global-job-detail-skipped',
      'global-job-detail-errors'
    ];
    for (var j = 0; j < ids.length; j += 1) {
      if (!seen[ids[j]]) globalJobText(ids[j], '—');
    }
  }

  /** Expand / collapse the low-density detail rows. */
  function globalJobDetails(open) {
    var panel = $('global-job-details');
    var toggle = $('global-job-details-toggle');
    var next = open === undefined ? !globalJobDetailsOpen : Boolean(open);
    globalJobDetailsOpen = next;
    if (panel) {
      panel.hidden = !next;
      if (next) panel.removeAttribute('hidden');
      else panel.setAttribute('hidden', 'hidden');
    }
    if (toggle) {
      toggle.setAttribute('aria-expanded', next ? 'true' : 'false');
      toggle.textContent = next ? 'Hide ▴' : 'Details ▾';
    }
    if (next && typeof loadJobsHistory === 'function') loadJobsHistory();
    return next;
  }

  function toggleGlobalJobDetails() {
    return globalJobDetails(!globalJobDetailsOpen);
  }

  /**
   * ONE renderer for every background job. Collapsed: a short label + % and a
   * Stop. Unfolded: chunk counts, entity/relation/belief totals, the
   * skipped_low_signal / already-enriched split and the error count.
   */
  function renderGlobalJobBar(kind, data, label) {
    var bar = $('global-job-bar');
    if (!bar) return;
    var finished = typeof stackJobFinished === 'function' ? stackJobFinished(data) : false;
    if (finished) {
      hideGlobalJobBar();
      return;
    }
    var payload = data && data.progress && typeof data.progress === 'object' ? data.progress : (data || {});
    var mode = 'determinate';
    var percent = NaN;
    var shortLabel = 'Working';
    var chunks = '';
    var entities = '';
    var relations = '';
    var beliefs = '';
    var skipped = '';
    var errors = 0;
    if (kind === 'build') {
      mode = 'indeterminate';
      shortLabel = 'Rebuilding graph…';
      chunks = 'recomputing degrees';
    } else if (kind === 'reembed') {
      var embedded = stackFirstNumber(payload, ['embedded', 'done', 'processed'], NaN);
      var total = stackFirstNumber(payload, ['total', 'evidence'], NaN);
      if (isFinite(embedded) && isFinite(total) && total > 0) percent = (embedded / total) * 100;
      shortLabel = 'Embedding';
      chunks = isFinite(embedded) && isFinite(total)
        ? stackCount(embedded) + ' / ' + stackCount(total) + ' chunks embedded'
        : (label || 'embedding…');
      var skippedReembed = stackFirstNumber(payload, ['skipped', 'skippedChunks'], 0);
      if (skippedReembed > 0) skipped = 'already-embedded skipped · ' + stackCount(skippedReembed);
      errors = stackFirstNumber(payload, ['failed', 'errors', 'failedChunks'], 0);
    } else if (kind === 'forget') {
      var forgetJob = forgetJobPayload(payload);
      var processedRows = stackFirstNumber(forgetJob, ['processed', 'done'], NaN);
      var matchedRows = stackFirstNumber(forgetJob, ['matched', 'total'], NaN);
      if (isFinite(processedRows) && isFinite(matchedRows) && matchedRows > 0) {
        percent = Math.min(100, (processedRows / matchedRows) * 100);
      }
      shortLabel = 'Forgetting';
      chunks = isFinite(processedRows) && isFinite(matchedRows)
        ? stackCount(processedRows) + ' / ' + stackCount(matchedRows) + ' rows scanned'
        : (label || 'retracting…');
      var retractedRows = stackFirstNumber(forgetJob, ['retracted'], 0);
      beliefs = stackCount(retractedRows) + ' retracted';
      var forgetPrefix = forgetJob && forgetJob.sourcePrefix ? String(forgetJob.sourcePrefix) : '';
      if (forgetPrefix) skipped = 'under ' + forgetPrefix;
      errors = stackFirstNumber(forgetJob, ['failed', 'errors'], 0);
    } else if (kind === 'busy') {
      mode = 'indeterminate';
      shortLabel = 'Background job';
      chunks = label || 'a durable job is running';
    } else {
      var progress = typeof enrichActionableProgress === 'function'
        ? enrichActionableProgress(payload)
        : { done: NaN, actionable: NaN, skipped: 0, pct: NaN };
      percent = progress.pct;
      shortLabel = 'Enriching';
      chunks = isFinite(progress.done) && isFinite(progress.actionable) && progress.actionable > 0
        ? stackCount(progress.done) + ' / ' + stackCount(progress.actionable) + ' actionable chunks'
        : (label || 'extracting…');
      entities = stackCount(stackFirstNumber(payload, ['entitiesUpserted', 'entities', 'entitiesExtracted'], 0)) + ' entities';
      relations = stackCount(stackFirstNumber(payload, ['relationsUpserted', 'relations', 'relationsExtracted'], 0)) + ' relations';
      beliefs = stackCount(stackFirstNumber(payload, ['beliefsAsserted', 'beliefs', 'beliefsExtracted'], 0)) + ' beliefs';
      var lowSignal = stackFirstNumber(payload, ['skippedLowSignal', 'lowSignalChunks', 'skipped_low_signal'], 0);
      var already = stackFirstNumber(payload, ['skippedAlreadyEnriched', 'alreadyEnrichedChunks'], 0);
      var skippedTotal = stackFirstNumber(payload, ['skippedChunks', 'skipped'], 0);
      var skipParts = [];
      if (lowSignal > 0) skipParts.push(stackCount(lowSignal) + ' skipped_low_signal');
      if (already > 0) skipParts.push(stackCount(already) + ' already-enriched');
      if (skipParts.length === 0 && skippedTotal > 0) {
        skipParts.push(stackCount(skippedTotal) + ' low-signal/already-enriched');
      }
      skipped = skipParts.join(' · ');
      errors = stackFirstNumber(payload, ['failedChunks', 'errors'], 0);
    }
    showGlobalJobBar({
      kind: kind,
      mode: mode,
      label: shortLabel,
      percent: percent,
      done: kind === 'enrich'
        ? (typeof enrichActionableProgress === 'function' ? enrichActionableProgress(payload).done : 0)
        : (kind === 'reembed' ? stackFirstNumber(payload, ['embedded', 'processed'], 0) : 0),
      details: [
        ['global-job-detail-chunks', chunks],
        ['global-job-detail-entities', entities || '—'],
        ['global-job-detail-relations', relations || '—'],
        ['global-job-detail-beliefs', beliefs || '—'],
        ['global-job-detail-skipped', skipped || 'none'],
        ['global-job-detail-errors', stackCount(errors)]
      ]
    });
    // The legacy inline strips stay in the document for id parity but never
    // paint a second progress wall.
    if (typeof graphActivityHideLegacy === 'function') graphActivityHideLegacy();
  }

  function bindGlobalJobBar() {
    var toggle = $('global-job-details-toggle');
    if (toggle) toggle.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      toggleGlobalJobDetails();
    });
  }

  /**
   * After an enrichment job settles, repaint every view that depends on it so
   * the operator never has to reload the page by hand.
   */
  function refreshAfterEnrichment() {
    state.coreGraph = null;
    state.graph = null;
    setJobStopButtons('');
    hideGlobalJobBar();
    if (typeof graphSetEnrichRunning === 'function') graphSetEnrichRunning(false);
    if (state.view === 'documents' && typeof loadDocsCoverage === 'function') loadDocsCoverage();
    if (state.view === 'graph' && typeof loadGraph === 'function') {
      loadGraph();
      return;
    }
    if (state.view === 'documents' && typeof loadDocuments === 'function') {
      loadDocuments(typeof docOffset === 'number' ? docOffset : 0);
    }
    if (typeof refreshGraphStatsSummary === 'function') refreshGraphStatsSummary();
  }

  // ---- inline job control ------------------------------------------------

  /** The single Stop control now lives in the global job bar. */
  function jobStopNodes() {
    return [$('global-job-stop')];
  }

  /**
   * Surface the inline Stop control while a background job runs — and only
   * then. "kind" is 'enrich' or 'reembed'; anything else (idle, finished, or
   * the synchronous graph Rebuild) hides both controls again.
   */
  function setJobStopButtons(kind) {
    var wanted = kind === 'enrich' || kind === 'reembed' || kind === 'forget' ? kind : '';
    var nodes = jobStopNodes();
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node) continue;
      if (wanted) {
        node.hidden = false;
        node.removeAttribute('hidden');
        node.setAttribute('data-job', wanted);
      } else {
        node.hidden = true;
        node.setAttribute('hidden', 'hidden');
        node.removeAttribute('data-job');
      }
    }
  }

  /** Which background job a Stop click should address, if any. */
  function activeJobKind(preferred) {
    if (preferred === 'enrich' || preferred === 'reembed' || preferred === 'forget') return preferred;
    if (stackJobs.enrich.id || stackJobs.enrich.timer) return 'enrich';
    if (stackJobs.reembed.id || stackJobs.reembed.timer) return 'reembed';
    if (stackJobs.forget.id || stackJobs.forget.timer) return 'forget';
    return '';
  }

  /**
   * Operator-initiated stop for the running background job. Graceful by
   * design: polling stops first so a late status response cannot repaint a
   * zombie bar, then the daemon is asked to cancel the job, then every view
   * that job was updating is refreshed from server truth.
   */
  function abortActiveJob(kind) {
    var which = activeJobKind(kind);
    if (!which) {
      setJobStopButtons('');
      notify('info', 'Nothing to stop — no enrichment, backfill or bulk forget job is running.');
      return Promise.resolve({ ok: false, reason: 'idle' });
    }
    if (typeof hasWriteCapability === 'function' && !hasWriteCapability()) {
      setJobStopButtons('');
      notify('info', 'Read-only key — stopping a background job needs a write or admin key.');
      return Promise.resolve({ ok: false, reason: 'read-only' });
    }
    var job = stackJobs[which];
    var jobId = job && job.id ? String(job.id) : '';
    var stoppedLabel = which === 'enrich'
      ? 'Enrichment stopped'
      : (which === 'reembed' ? 'Embedding backfill stopped' : 'Forget stopped');
    var finishedLabel = which === 'enrich'
      ? 'Enrichment already finished'
      : (which === 'reembed' ? 'Embedding backfill already finished' : 'Forget already finished');
    stackStopPolling(which);
    if (job) job.id = '';
    setJobStopButtons('');
    if (typeof graphActivityHide === 'function') graphActivityHide();
    if (which === 'enrich' && typeof graphSetEnrichRunning === 'function') graphSetEnrichRunning(false);
    stackSetJobStatus(
      'Stopping ' +
        (which === 'enrich' ? 'enrichment' : (which === 'reembed' ? 'embedding backfill' : 'the bulk forget')) +
        '…'
    );
    var body = { scopeId: writeScopeValue() };
    if (jobId) body.jobId = jobId;
    var path = which === 'enrich' ? '/v1/enrich/abort' : (which === 'reembed' ? '/v1/reembed/abort' : '/v1/forget/abort');
    return settle(path, { method: 'POST', body: body }).then(function (result) {
      if (!result.ok) {
        var message = result.error && result.error.message ? result.error.message : 'daemon did not answer';
        stackSetJobStatus(stoppedLabel + ' failed — ' + message);
        notify('error', (which === 'enrich' ? 'ENRICHMENT' : (which === 'reembed' ? 'BACKFILL' : 'FORGET')) + ' STOP FAILED');
        refreshAfterEnrichment();
        return { ok: false, reason: message };
      }
      var data = result.data || {};
      // The daemon answers {success:true, aborted:false} when nothing was in
      // flight — say so instead of claiming a stop that did not happen.
      var aborted = data.aborted === false ? false : true;
      stackSetJobStatus(aborted ? stoppedLabel : finishedLabel);
      notify(aborted ? 'ok' : 'info', aborted ? stoppedLabel : finishedLabel);
      refreshAfterEnrichment();
      stackScheduleHide();
      return { ok: true, aborted: aborted, jobId: jobId };
    });
  }

  function stackOpenDrawer(pin) {
    var drawer = $('stack-drawer');
    var toggle = $('stack-lights');
    if (drawer) {
      drawer.hidden = false;
      drawer.removeAttribute('hidden');
    }
    if (toggle) toggle.setAttribute('aria-expanded', 'true');
    if (pin) stackDrawerPinned = true;
    if (stackHideTimer) {
      window.clearTimeout(stackHideTimer);
      stackHideTimer = 0;
    }
  }

  function stackCloseDrawer() {
    var drawer = $('stack-drawer');
    var toggle = $('stack-lights');
    if (drawer) {
      drawer.hidden = true;
      drawer.setAttribute('hidden', 'hidden');
    }
    if (toggle) toggle.setAttribute('aria-expanded', 'false');
    stackDrawerPinned = false;
  }

  function stackToggleDrawer() {
    var drawer = $('stack-drawer');
    if (!drawer) return;
    if (drawer.hidden) stackOpenDrawer(true);
    else stackCloseDrawer();
  }

  function stackScheduleHide() {
    if (stackDrawerPinned) return;
    if (stackHideTimer) window.clearTimeout(stackHideTimer);
    stackHideTimer = window.setTimeout(function () {
      stackHideTimer = 0;
      stackCloseDrawer();
    }, 4200);
  }

  function stackStopPolling(kind) {
    var job = stackJobs[kind];
    if (!job) return;
    if (job.timer) window.clearTimeout(job.timer);
    job.timer = 0;
  }

  function stackSchedulePoll(kind) {
    var job = stackJobs[kind];
    if (!job) return;
    stackStopPolling(kind);
    var gen = currentClientGeneration();
    job.timer = window.setTimeout(function () {
      job.timer = 0;
      if (gen !== currentClientGeneration()) return;
      if (kind === 'reembed') stackPollReembed(job.id);
      else if (kind === 'forget') stackPollForget(job.id);
      else stackPollEnrich(job.id);
    }, 1500);
  }

  function stackPollReembed(jobId) {
    var gen = currentClientGeneration();
    var path = jobId
      ? '/v1/reembed/status?jobId=' + enc(jobId)
      : '/v1/reembed/status?scope=' + enc(writeScopeValue());
    request(path).then(function (data) {
      if (gen !== currentClientGeneration()) return;
      publishReembedProgress(data);
      if (stackJobFinished(data)) {
        stackStopPolling('reembed');
        stackJobs.reembed.id = '';
        var failed = stackJobFailed(data);
        stackSetJobStatus(formatReembedProgress(data) + (failed ? ' · failed' : ' · complete'));
        if (failed) {
          notify('error', 'EMBEDDING BACKFILL FAILED');
          if (typeof loadDocsCoverage === 'function') loadDocsCoverage();
        } else {
          notify('ok', 'EMBEDDING BACKFILL COMPLETE · coverage refreshed');
          refreshAfterEnrichment();
        }
        stackScheduleHide();
        return;
      }
      stackSchedulePoll('reembed');
    }).catch(function (error) {
      if (gen !== currentClientGeneration()) return;
      stackStopPolling('reembed');
      stackJobs.reembed.id = '';
      setJobStopButtons('');
      stackSetJobStatus('Backfill status failed — ' + (error && error.message ? error.message : 'daemon did not answer'));
      if (typeof graphActivityHide === 'function') graphActivityHide();
      notify('error', 'EMBEDDING BACKFILL STATUS FAILED');
    });
  }

  function stackPollEnrich(jobId) {
    var gen = currentClientGeneration();
    var path = '/v1/enrich/status?jobId=' + enc(jobId || '');
    request(path).then(function (data) {
      if (gen !== currentClientGeneration()) return;
      publishEnrichmentProgress(data);
      if (stackJobFinished(data)) {
        stackStopPolling('enrich');
        stackJobs.enrich.id = '';
        var failed = stackJobFailed(data);
        stackSetJobStatus(formatEnrichProgress(data) + (failed ? ' · failed' : ' · complete'));
        if (failed) {
          notify('error', 'GRAPH ENRICHMENT FAILED');
        } else {
          notify('ok', 'GRAPH ENRICHMENT COMPLETE · graph refreshed');
        }
        refreshAfterEnrichment();
        stackScheduleHide();
        return;
      }
      stackSchedulePoll('enrich');
    }).catch(function (error) {
      if (gen !== currentClientGeneration()) return;
      stackStopPolling('enrich');
      stackJobs.enrich.id = '';
      setJobStopButtons('');
      if (typeof graphSetEnrichRunning === 'function') graphSetEnrichRunning(false);
      if (typeof graphActivityHide === 'function') graphActivityHide();
      stackSetJobStatus('Enrichment status failed — ' + (error && error.message ? error.message : 'daemon did not answer'));
      notify('error', 'GRAPH ENRICHMENT STATUS FAILED');
    });
  }

  /**
   * Poll one durable source-prefix forget job. The label, the percent and the
   * Stop control all come from /v1/forget/status, so the bar reports the
   * daemon's real counters, not a guess.
   */
  function stackPollForget(jobId) {
    var gen = currentClientGeneration();
    var path = jobId
      ? '/v1/forget/status?jobId=' + enc(jobId)
      : '/v1/forget/status?scope=' + enc(writeScopeValue());
    request(path).then(function (data) {
      if (gen !== currentClientGeneration()) return;
      var job = forgetJobPayload(data);
      publishForgetProgress(data);
      if (stackJobFinished(job)) {
        stackStopPolling('forget');
        stackJobs.forget.id = '';
        var state = stackJobState(job);
        var failed = state === 'failed' || state === 'error';
        var aborted = state === 'aborted' || state === 'cancelled' || state === 'canceled';
        var interrupted = state === 'interrupted';
        var outcome = failed
          ? ' · failed'
          : (aborted ? ' · aborted' : (interrupted ? ' · interrupted' : ' · complete'));
        stackSetJobStatus(formatForgetProgress(data) + outcome);
        if (failed) {
          notify('error', 'BULK FORGET FAILED');
        } else if (aborted) {
          notify('info', 'BULK FORGET ABORTED · committed batches kept');
        } else if (interrupted) {
          notify('info', 'BULK FORGET INTERRUPTED · remaining rows stay unretracted — re-run forget to continue');
        } else {
          notify('ok', 'BULK FORGET COMPLETE · documents refreshed');
        }
        refreshAfterEnrichment();
        stackScheduleHide();
        return;
      }
      stackSchedulePoll('forget');
    }).catch(function (error) {
      if (gen !== currentClientGeneration()) return;
      stackStopPolling('forget');
      stackJobs.forget.id = '';
      setJobStopButtons('');
      stackSetJobStatus('Forget status failed — ' + (error && error.message ? error.message : 'daemon did not answer'));
      notify('error', 'BULK FORGET STATUS FAILED');
    });
  }

  /**
   * Count the jobs /health says are active.
   *
   * jobs.busy is a boolean by contract, jobs.running is an array of job
   * summaries and jobs.queued is a count, so the honest total is
   * running.length + queued, never Number(busy).
   */
  function jobsActiveCount(report) {
    if (!report || typeof report !== 'object') return 0;
    var runningRaw = report.running;
    var running = Array.isArray(runningRaw)
      ? runningRaw.length
      : Number(runningRaw);
    var queued = Number(report.queued);
    var total = (isFinite(running) ? Math.max(0, Math.trunc(running)) : 0) +
      (isFinite(queued) ? Math.max(0, Math.trunc(queued)) : 0);
    return total;
  }

  /** /health jobs.busy is a boolean, with the count derived from running + queued. */
  function jobsBusy(report) {
    if (!report || typeof report !== 'object') return false;
    if (report.busy === true) return true;
    return jobsActiveCount(report) > 0;
  }

  /**
   * Re-attach to a background job already running on the daemon.
   *
   * /health reports jobs.busy as a boolean plus a running array and a
   * queued count, never a job kind, so it is only a hint: the forget status
   * route is what says whether a bulk retraction is actually running. Only
   * running and queued are active — aborted and interrupted are
   * terminal and must never restart the poll loop. An anonymous busy report
   * still surfaces as an indeterminate bar (no Stop, because the daemon never
   * named the job).
   */
  function stackResumeForget(report) {
    var gen = currentClientGeneration();
    var busy = jobsBusy(report);
    var activeCount = jobsActiveCount(report);
    settle('/v1/forget/status?scope=' + enc(writeScopeValue())).then(function (result) {
      if (gen !== currentClientGeneration()) return;
      if (!result.ok) {
        if (busy && !globalJobKind) showAnonymousBusyJob(activeCount);
        return;
      }
      var data = result.data || {};
      var job = forgetJobPayload(data);
      var state = stackJobState(job);
      var running = state === 'running' || state === 'queued';
      if (!running) {
        if (globalJobKind === 'busy') hideGlobalJobBar();
        if (busy && !globalJobKind) showAnonymousBusyJob(activeCount);
        return;
      }
      stackJobs.forget = { id: String(job.jobId || job.id || ''), timer: 0 };
      publishForgetProgress(data);
      stackPollForget(stackJobs.forget.id);
    });
  }

  /** A busy report with no named job: honest, indeterminate, and not stoppable. */
  function showAnonymousBusyJob(activeCount) {
    var copy = activeCount > 0
      ? stackCount(activeCount) + ' job' + (activeCount === 1 ? '' : 's') + ' busy'
      : 'a durable job is busy';
    showGlobalJobBar({
      kind: 'busy',
      mode: 'indeterminate',
      label: 'Background job',
      details: [
        ['global-job-detail-chunks', copy],
        ['global-job-detail-entities', '—'],
        ['global-job-detail-relations', '—'],
        ['global-job-detail-beliefs', '—'],
        ['global-job-detail-skipped', '—'],
        ['global-job-detail-errors', '—']
      ]
    });
  }

  function stackStartReembed() {
    if (!state.capabilities || !state.capabilities.embeddings || !state.capabilities.embeddings.active) {
      notify('info', 'Embeddings are off — set CORTEX_EMBEDDING_MODEL or CORTEX_EMBEDDER first.');
      return;
    }
    stackSetJobStatus('Starting embedding backfill…');
    if (typeof renderGraphActivityProgress === 'function') {
      renderGraphActivityProgress('reembed', { phase: 'starting' }, 'starting embedding backfill…');
    }
    settle('/v1/reembed', { body: { scopeId: writeScopeValue() } }).then(function (result) {
      if (!result.ok) {
        var message = result.error && result.error.message ? result.error.message : 'daemon did not answer';
        stackSetJobStatus('Backfill failed to start — ' + message);
        setJobStopButtons('');
        if (typeof graphActivityHide === 'function') graphActivityHide();
        notify('error', 'EMBEDDING BACKFILL FAILED TO START');
        return;
      }
      var data = result.data || {};
      stackJobs.reembed = { id: String(data.jobId || data.id || data.job_id || ''), timer: 0 };
      publishReembedProgress(data);
      stackPollReembed(stackJobs.reembed.id);
    });
  }

  /**
   * Start POST /v1/enrich and drive live progress everywhere it is shown.
   * Without sourceUri the daemon incrementally closes every Tier D gap in the
   * scope (already-enriched chunks are skipped); with sourceUri it targets a
   * single document. There is one Tier D: the compact, scaffolding-retiring
   * pipeline, so no profile name is sent any more.
   */
  function startEnrichmentJob(options) {
    options = options || {};
    var llmOn = Boolean(state.capabilities && state.capabilities.llm && state.capabilities.llm.active);
    if (!llmOn) {
      notify('info', 'LLM graph is off — set CORTEX_INGEST_MODEL first.');
      return Promise.resolve({ ok: false, reason: 'llm-off' });
    }
    var concurrency = stackEnrichConcurrency();
    var sourceUri = options.sourceUri ? String(options.sourceUri) : '';
    // retireAutoScaffolding prunes the noisy co_occurs edges and orphaned
    // ent_auto_* placeholders once typed LLM entities land.
    var body = {
      scopeId: writeScopeValue(options.scopeId),
      concurrency: concurrency,
      retireAutoScaffolding: true
    };
    if (sourceUri) body.sourceUri = sourceUri;
    if (options.openDrawer) stackOpenDrawer(true);
    stackSetJobStatus(
      'Starting ' + (sourceUri ? 'Tier D enrichment for ' + sourceUri : 'Tier D gap enrichment') +
        ' with ' + concurrency + ' worker' + (concurrency === 1 ? '' : 's') + '…'
    );
    return settle('/v1/enrich', { body: body }).then(function (result) {
      if (!result.ok) {
        var message = result.error && result.error.message ? result.error.message : 'daemon did not answer';
        stackSetJobStatus('Enrichment failed to start — ' + message);
        setJobStopButtons('');
        notify('error', 'GRAPH ENRICHMENT FAILED TO START');
        return { ok: false, reason: message };
      }
      var data = result.data || {};
      stackJobs.enrich = { id: String(data.jobId || data.id || data.job_id || ''), timer: 0 };
      publishEnrichmentProgress(data);
      stackPollEnrich(stackJobs.enrich.id);
      return { ok: true, jobId: stackJobs.enrich.id };
    });
  }

  function jobIdField(job) {
    if (!job || typeof job !== 'object') return '';
    return String(job.id || job.jobId || job.job_id || '').trim();
  }

  function jobScopeField(job) {
    if (!job || typeof job !== 'object') return '';
    return String(job.scopeId || job.scope_id || job.scope || '').trim();
  }

  function jobKindField(job) {
    if (!job || typeof job !== 'object') return '';
    return String(job.kind || job.jobKind || job.job_type || '').trim().toLowerCase();
  }

  function jobPhaseField(job) {
    if (!job || typeof job !== 'object') return '';
    return String(job.phase || job.stage || '').trim().toLowerCase();
  }

  /** Resume polling one named enrichment job indicated by /health.jobs. */
  function stackResumeEnrichJob(jobId, scopeId) {
    var gen = currentClientGeneration();
    var path = jobId
      ? '/v1/enrich/status?jobId=' + enc(jobId)
      : '/v1/enrich/status?scope=' + enc(concreteScope(scopeId) || writeScopeValue());
    settle(path).then(function (result) {
      if (gen !== currentClientGeneration() || !result.ok) return;
      var data = result.data || {};
      var running = Boolean(data.state || data.phase || data.jobId || data.done !== undefined);
      if (!running || stackJobFinished(data)) return;
      stackJobs.enrich = { id: String(data.jobId || data.id || jobId || ''), timer: 0 };
      publishEnrichmentProgress(data);
      stackPollEnrich(stackJobs.enrich.id);
    });
  }

  /** Resume polling one named embedding-backfill job indicated by /health.jobs. */
  function stackResumeReembedJob(jobId, scopeId) {
    var gen = currentClientGeneration();
    var path = jobId
      ? '/v1/reembed/status?jobId=' + enc(jobId)
      : '/v1/reembed/status?scope=' + enc(concreteScope(scopeId) || writeScopeValue());
    settle(path).then(function (result) {
      if (gen !== currentClientGeneration() || !result.ok) return;
      var data = result.data || {};
      var running = Boolean(data.state || data.phase || data.jobId || data.done !== undefined || data.running === true);
      if (!running || stackJobFinished(data)) return;
      stackJobs.reembed = { id: String(data.jobId || data.id || jobId || ''), timer: 0 };
      publishReembedProgress(data);
      stackPollReembed(stackJobs.reembed.id);
    });
  }

  /**
   * Resume only the background jobs /health says are actually running.
   * An idle report (busy:false, no running entries) costs zero status reads;
   * an old daemon omitting jobs keeps the legacy scope-wide probes.
   */
  function resumeJobsFromHealth(jobs) {
    if (jobs === undefined || jobs === null) {
      stackResumeEnrichment();
      stackResumeForget(undefined);
      return;
    }
    var running = Array.isArray(jobs.running) ? jobs.running : [];
    var named = { enrich: null, vision: null, reembed: null, forget: null };
    var unnamed = 0;
    for (var i = 0; i < running.length; i += 1) {
      var job = running[i];
      if (!job || typeof job !== 'object') continue;
      var kind = jobKindField(job);
      var phase = jobPhaseField(job);
      if (!kind) { unnamed += 1; continue; }
      if (kind === 'vision' || (kind === 'enrich' && phase === 'vision')) {
        if (!named.vision) named.vision = job;
      } else if (kind === 'enrich') {
        if (!named.enrich) named.enrich = job;
      } else if (kind === 'reembed' || kind === 'embed' || kind === 'embedding' || kind === 'embeddings') {
        if (!named.reembed) named.reembed = job;
      } else if (kind === 'forget') {
        if (!named.forget) named.forget = job;
      } else {
        unnamed += 1;
      }
    }
    if (named.enrich) stackResumeEnrichJob(jobIdField(named.enrich), jobScopeField(named.enrich));
    if (named.reembed) stackResumeReembedJob(jobIdField(named.reembed), jobScopeField(named.reembed));
    if (named.vision) {
      if (typeof docResumeVisionJob === 'function') {
        docResumeVisionJob(jobIdField(named.vision), jobScopeField(named.vision));
      }
    }
    if (named.forget) stackResumeForget(jobs);
    if (unnamed > 0 && jobsBusy(jobs) && !named.enrich && !named.reembed && !named.vision && !named.forget) {
      stackResumeEnrichment();
      stackResumeForget(jobs);
    } else if (jobsBusy(jobs) && running.length === 0 && !named.enrich && !named.reembed && !named.vision && !named.forget) {
      showAnonymousBusyJob(jobsActiveCount(jobs));
    }
  }

  /** Re-attach to a background enrichment job already running on the server. */
  function stackResumeEnrichment() {
    var gen = currentClientGeneration();
    settle('/v1/enrich/status?scope=' + enc(writeScopeValue())).then(function (result) {
      if (gen !== currentClientGeneration() || !result.ok) return;
      var data = result.data || {};
      var running = Boolean(data.state || data.phase || data.jobId || data.done !== undefined);
      if (!running || stackJobFinished(data)) return;
      stackJobs.enrich = { id: String(data.jobId || data.id || ''), timer: 0 };
      publishEnrichmentProgress(data);
      stackPollEnrich(stackJobs.enrich.id);
    });
    // A reload during a Tier C backfill must re-attach too, not silently drop
    // the progress bar the operator was watching.
    settle('/v1/reembed/status?scope=' + enc(writeScopeValue())).then(function (result) {
      if (gen !== currentClientGeneration() || !result.ok) return;
      var data = result.data || {};
      var running = Boolean(data.state || data.phase || data.jobId || data.done !== undefined || data.running === true);
      if (!running || stackJobFinished(data)) return;
      stackJobs.reembed = { id: String(data.jobId || data.id || ''), timer: 0 };
      publishReembedProgress(data);
      stackPollReembed(stackJobs.reembed.id);
    });
  }

  /** Wire one inline Stop control to the job it currently names. */
  function bindJobStop(node) {
    if (!node || !node.addEventListener) return;
    node.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      if (event && event.stopPropagation) event.stopPropagation();
      var kind = node.getAttribute ? String(node.getAttribute('data-job') || '') : '';
      abortActiveJob(kind);
    });
  }

  function bindStackControls() {
    var toggle = $('stack-lights');
    if (toggle) toggle.addEventListener('click', function (event) {
      event.preventDefault();
      stackToggleDrawer();
    });
    bindJobStop($('global-job-stop'));
    bindOfflineBanner();
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape' || stackDrawerPinned) return;
      var drawer = $('stack-drawer');
      if (drawer && !drawer.hidden) stackCloseDrawer();
    });
  }

  /**
   * A key persisted by an older session can outlive its revocation and shadow
   * the fresh HttpOnly cookie (it is sent as X-API-Key, so /health would 401).
   * Signing out drops it from both web storages before the cookie is cleared.
   */
  function clearStaleKeys() {
    try {
      if (window.localStorage) window.localStorage.removeItem('cortex.apiKey');
    } catch (err) {}
    try {
      if (window.sessionStorage) window.sessionStorage.removeItem('cortex.apiKey');
    } catch (err) {}
  }

  function bindSignOut() {
    var button = $('ui-signout-btn');
    if (!button || !button.addEventListener) return;
    button.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      clearStaleKeys();
      resetClientSessionState();
      request('/ui/logout', { method: 'POST' }).then(function () {
        window.location.reload();
      }, function () {
        window.location.reload();
      });
    });
  }

  /**
   * Reveal the Sign out control only for a browser-authenticated session — a
   * daemon presenting a typed key has nothing to sign out of.
   */
  function refreshSignOut() {
    var button = $('ui-signout-btn');
    if (!button) return;
    var active = Boolean(sessionRole());
    if (active) {
      button.hidden = false;
      if (button.removeAttribute) button.removeAttribute('hidden');
    } else {
      button.hidden = true;
      if (button.setAttribute) button.setAttribute('hidden', 'hidden');
    }
    return active;
  }

  var healthReqSeq = 0;

  function pingHealth() {
    var healthGen = currentClientGeneration();
    var reqSeq = ++healthReqSeq;
    request('/health').then(function (data) {
      if (healthGen !== currentClientGeneration() || reqSeq !== healthReqSeq) return;
      state.health = data || null;
      setStatus('online', 'CONNECTED · ' + (data.version || 'cortex') + ' · ' + (data.driver || 'sqlite'));
      renderModelTier(data && data.models);
      var telemetry = wave28Telemetry(data || {});
      state.wave28 = telemetry;
      renderStackRouterBadge(data || {});
      if (typeof renderWave28Telemetry === 'function') renderWave28Telemetry(data || {});
      var caps = renderStackLights(capabilitySnapshot(data || {}));
      if (caps.embeddings && caps.embeddings.backfillRunning) {
        stackSetJobStatus('Embedding evidence · backfill running');
      }
      // The graph view derives readiness from /v1/graph/core; only an active
      // Documents view (with no coverage banner yet) joins a coverage read.
      if (state.view === 'documents' &&
          typeof loadDocsCoverage === 'function' &&
          (typeof docsCoverageKnown !== 'function' || !docsCoverageKnown())) {
        loadDocsCoverage();
      }
      if (typeof graphUpdateTierPill === 'function' && state.coreGraph && state.coreGraph.stats) {
        graphUpdateTierPill(state.coreGraph.stats);
      }
      // /health is the only place the daemon says whether a key is required;
      // the gate is re-applied before any governance panel is trusted.
      refreshSignOut();
      applyWriteCapability();
      var payload = data || {};
      var jobs = Object.prototype.hasOwnProperty.call(payload, 'jobs') ? payload.jobs : undefined;
      resumeJobsFromHealth(jobs);
    }).catch(function (error) {
      if (healthGen !== currentClientGeneration() || reqSeq !== healthReqSeq) return;
      setStatus('offline', error && error.status ? 'HTTP ' + error.status : 'OFFLINE');
      // A reconnect must clear the strip on its own.
      window.setTimeout(function () {
        if (healthGen !== currentClientGeneration() || reqSeq !== healthReqSeq) return;
        pingHealth();
      }, 15000);
    });
  }
`;
