/**
 * Client runtime: scoped API keys & agent access.
 *
 * Create least-privilege keys, reveal the one-time secret, and keep copyable
 * MCP / curl / SDK snippets in sync with the current origin, scope and key.
 */

export const CLIENT_KEYS = `
  var KEYS_BOUND = false;
  var keySnippetKind = 'mcp';
  var keyMintedSecret = '';
  var keyListBusy = false;
  var keyListSeq = 0;

  function keysResetClientState() {
    keyListSeq += 1;
    keyListBusy = false;
  }

  function keySetText(node, text) {
    if (!node) return;
    var value = text === undefined || text === null ? '' : String(text);
    var tag = String(node.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') node.value = value;
    else node.textContent = value;
  }

  function keyReadText(node) {
    if (!node) return '';
    var tag = String(node.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') return String(node.value || '');
    return String(node.textContent || '');
  }

  function keyFirst(source, names) {
    if (!source) return undefined;
    for (var i = 0; i < names.length; i += 1) {
      var value = source[names[i]];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  }

  function keyOrigin() {
    var origin = '';
    try { origin = String(window.location.origin || ''); } catch (err) { origin = ''; }
    if (!origin || origin === 'null') origin = String(apiBase() || '');
    return origin.replace(/\\/+$/, '');
  }

  function keyScope() {
    return String(writeScopeValue() || 'scope:private');
  }

  function keySecretOrPlaceholder() {
    return keyMintedSecret || '<YOUR_API_KEY>';
  }

  function keyScopesForCreate() {
    var mode = $('key-scope-mode');
    var value = mode && mode.value ? String(mode.value) : 'all';
    if (value === 'current') return [keyScope()];
    return ['*'];
  }

  function keyRoleForCreate() {
    var input = $('key-role');
    var role = input && input.value ? String(input.value) : 'read';
    if (role !== 'read' && role !== 'ingest' && role !== 'write' && role !== 'admin') role = 'read';
    return role;
  }

  function keySnippetText(kind) {
    var origin = keyOrigin();
    var scope = keyScope();
    var key = keySecretOrPlaceholder();
    if (kind === 'curl') {
      var payload = JSON.stringify({ scope: scope, query: 'What do we know so far?', k: 8 });
      var bs = String.fromCharCode(92);
      return [
        'curl -sS ' + origin + '/v1/recall' + bs,
        '  -H "Content-Type: application/json"' + bs,
        '  -H "X-API-Key: ' + key + '"' + bs,
        "  -d '" + payload + "'"
      ].join('\\n');
    }
    if (kind === 'sdk') {
      return [
        'import { createCortexExtension } from "@cortex/sdk";',
        '',
        'const CORTEX_URL = "' + origin + '";',
        'const CORTEX_KEY = "' + key + '";',
        'const CORTEX_SCOPE = "' + scope + '";',
        '',
        'const cortex = createCortexExtension({',
        '  url: CORTEX_URL,',
        '  apiKey: CORTEX_KEY,',
        '  scope: CORTEX_SCOPE',
        '});',
        '',
        'const res = await fetch(CORTEX_URL + "/v1/recall", {',
        '  method: "POST",',
        '  headers: { "Content-Type": "application/json", "X-API-Key": CORTEX_KEY },',
        '  body: JSON.stringify({ scope: CORTEX_SCOPE, query: "What do we know so far?", k: 8 })',
        '});',
        'const data = await res.json();',
        'console.log(data.items);'
      ].join('\\n');
    }
    var config = {
      mcpServers: {
        cortex: {
          type: 'http',
          url: origin + '/mcp',
          headers: { 'X-API-Key': key }
        }
      }
    };
    return JSON.stringify(config, null, 2);
  }

  function renderSnippet() {
    keySetText($('snippet-code'), keySnippetText(keySnippetKind));
  }

  function keySnippetKindFor(node) {
    if (!node) return '';
    var attr = node.getAttribute('data-snippet') || node.getAttribute('data-snippet-kind') || node.getAttribute('data-tab') || node.getAttribute('data-view') || node.getAttribute('data-kind') || '';
    var label = (node.getAttribute('data-label') || node.textContent || '').toLowerCase();
    var probe = (String(attr) + ' ' + label).toLowerCase();
    if (probe.indexOf('mcp') >= 0 || probe.indexOf('json') >= 0) return 'mcp';
    if (probe.indexOf('curl') >= 0) return 'curl';
    if (probe.indexOf('sdk') >= 0 || probe.indexOf('pi') >= 0) return 'sdk';
    return '';
  }

  function keyApplySnippetTabs() {
    var host = $('snippet-tabs');
    if (!host) return;
    var tabs = Array.prototype.slice.call(host.querySelectorAll('button, [role="tab"]'));
    tabs.forEach(function (tab) {
      var active = keySnippetKindFor(tab) === keySnippetKind;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
      tab.classList.toggle('is-active', active);
      tab.classList.toggle('active', active);
    });
  }

  function keyEnsureSnippetTabs(host) {
    var kinds = [['mcp', 'MCP'], ['curl', 'curl'], ['sdk', 'SDK']];
    var present = {};
    Array.prototype.slice.call(host.querySelectorAll('button, [role="tab"]')).forEach(function (tab) {
      var kind = keySnippetKindFor(tab);
      if (kind) present[kind] = true;
    });
    kinds.forEach(function (entry) {
      if (present[entry[0]]) return;
      var tab = el('button', 'snippet__tab', entry[1]);
      tab.type = 'button';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('data-snippet', entry[0]);
      host.appendChild(tab);
    });
  }

  function bindSnippetTabs() {
    var host = $('snippet-tabs');
    if (!host) return;
    keyEnsureSnippetTabs(host);
    var tabs = Array.prototype.slice.call(host.querySelectorAll('button, [role="tab"]'));
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        var kind = keySnippetKindFor(tab);
        if (!kind) return;
        keySnippetKind = kind;
        keyApplySnippetTabs();
        renderSnippet();
      });
    });
    keyApplySnippetTabs();
  }

  function keyCopyText(text) {
    var value = String(text || '');
    if (!value) {
      notify('error', 'Nothing to copy yet.');
      return Promise.resolve(false);
    }
    var clipboard = null;
    try { clipboard = navigator.clipboard; } catch (err) { clipboard = null; }
    if (clipboard && typeof clipboard.writeText === 'function') {
      return clipboard.writeText(value).then(
        function () { return true; },
        function () { return keyCopyFallback(value); }
      );
    }
    return Promise.resolve(keyCopyFallback(value));
  }

  function keyCopyFallback(value) {
    try {
      var area = document.createElement('textarea');
      area.value = value;
      area.setAttribute('readonly', 'readonly');
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      document.body.removeChild(area);
      return ok;
    } catch (err) {
      return false;
    }
  }

  function keyNotifyCopied(label, ok) {
    if (ok) notify('ok', label);
    else notify('error', 'Copy failed — select the text and copy it manually.');
  }

  function keyReveal(secret) {
    keyMintedSecret = String(secret || '');
    var banner = $('key-reveal');
    if (banner) {
      banner.hidden = false;
      banner.removeAttribute('hidden');
    }
    keySetText($('key-reveal-value'), keyMintedSecret);
    renderSnippet();
  }

  function keyDismissReveal(quiet) {
    keyMintedSecret = '';
    var banner = $('key-reveal');
    if (banner) {
      banner.hidden = true;
      banner.setAttribute('hidden', 'hidden');
    }
    keySetText($('key-reveal-value'), '');
    renderSnippet();
    if (!quiet) notify('info', 'API key hidden — it cannot be shown again.');
  }

  function keyFromCreate(data) {
    if (!data) return '';
    if (typeof data === 'string') return data;
    if (data.key && typeof data.key === 'object') {
      var nested = keyFirst(data.key, ['raw', 'rawKey', 'secret', 'value', 'key']);
      if (typeof nested === 'string' && nested) return nested;
    }
    if (data.key && typeof data.key === 'string') return data.key;
    var direct = keyFirst(data, ['rawKey', 'apiKey', 'secret', 'token', 'raw', 'value']);
    if (typeof direct === 'string' && direct) return direct;
    if (data.data) return keyFromCreate(data.data);
    return '';
  }

  function keyListFrom(data) {
    if (!data) return [];
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.keys)) return data.keys;
    if (Array.isArray(data.apiKeys)) return data.apiKeys;
    if (Array.isArray(data.items)) return data.items;
    if (data.data) return keyListFrom(data.data);
    return [];
  }

  function keyTime(value) {
    if (value === undefined || value === null || value === '') return '—';
    if (typeof value === 'number' || /^\\d+$/.test(String(value))) return formatTime(Number(value));
    var date = new Date(String(value));
    if (isNaN(date.getTime())) return '—';
    return date.toISOString().replace('T', ' ').replace(/\\.\\d{3}Z$/, 'Z');
  }

  function keyScopesLabel(scopes) {
    var list = scopes;
    if (typeof list === 'string') {
      try { list = JSON.parse(list); } catch (err) { list = [scopes]; }
    }
    if (!Array.isArray(list) || list.length === 0) return 'all scopes';
    var names = list.map(function (entry) {
      return entry && entry.id ? String(entry.id) : String(entry);
    });
    if (names.indexOf('*') >= 0) return 'all scopes';
    return names.join(', ');
  }

  function keyStatusLabel(key) {
    if (key.revokedAt || key.revoked_at) return 'Revoked';
    var active = key.isActive;
    if (active === undefined) active = key.is_active;
    return active === false ? 'Disabled' : 'Active';
  }

  function keyIsActive(key) {
    var active = key.isActive;
    if (active === undefined) active = key.is_active;
    return active !== false;
  }

  function keyToggle(key) {
    var id = key && key.id ? String(key.id) : '';
    if (!id) return;
    var body = { isActive: !keyIsActive(key) };
    settle('/v1/keys/' + enc(id), { method: 'PATCH', body: body }).then(function (result) {
      if (!result.ok) {
        notify('error', 'Key update failed — ' + (result.error && result.error.message ? result.error.message : 'unknown error'));
        return;
      }
      notify('ok', body.isActive ? 'API key enabled' : 'API key disabled');
      loadKeys();
    });
  }

  function keysConfirm(title, lines, okLabel) {
    if (typeof confirmAction === 'function') {
      return Promise.resolve(confirmAction(title, lines, okLabel));
    }
    if (typeof openConfirm === 'function') {
      return new Promise(function (resolve) {
        openConfirm({
          title: title,
          lines: lines,
          confirmLabel: okLabel,
          danger: true,
          requireReason: false,
          onConfirm: function () { resolve(true); }
        });
      });
    }
    var flat = lines.join(' ');
    var ok = false;
    try { ok = window.confirm(title + '\\n\\n' + flat); } catch (err) { ok = false; }
    return Promise.resolve(ok);
  }

  function keyRevoke(key) {
    var id = key && key.id ? String(key.id) : '';
    if (!id) return;
    var name = key.name ? String(key.name) : shortId(id);
    var role = key.role ? String(key.role) : 'read';
    keysConfirm(
      'Revoke API key',
      ['Agents and apps using "' + name + '" (' + role + ') will immediately lose access.', 'This cannot be undone.'],
      'Revoke key'
    ).then(function (confirmed) {
      if (confirmed === false) return;
      settle('/v1/keys/' + enc(id), { method: 'DELETE' }).then(function (result) {
        if (!result.ok) {
          notify('error', 'Revoke failed — ' + (result.error && result.error.message ? result.error.message : 'unknown error'));
          return;
        }
        notify('ok', 'API key revoked');
        loadKeys();
      });
    });
  }

  function renderKeys(keys) {
    var host = $('keys-list');
    if (!host) return;
    clear(host);
    if (!keys.length) {
      host.appendChild(el('div', 'empty', 'No API keys created yet — local access is currently open. Create a read-only or read/write key above to connect agents and apps.'));
      return;
    }
    var wrap = el('div', 'table-wrap');
    var table = el('table', 'data-table');
    var head = el('thead');
    var headRow = el('tr');
    ['Name', 'Prefix', 'Role', 'Scopes', 'Requests', 'Last used', 'Status', 'Actions'].forEach(function (label) {
      var th = el('th', null, label);
      th.setAttribute('scope', 'col');
      headRow.appendChild(th);
    });
    head.appendChild(headRow);
    table.appendChild(head);

    var body = el('tbody');
    keys.forEach(function (key) {
      if (!key) return;
      var row = el('tr');
      var role = key.role ? String(key.role) : 'read';
      var name = key.name ? String(key.name) : '—';
      var prefix = keyFirst(key, ['keyPrefix', 'key_prefix', 'prefix']);
      var requests = keyFirst(key, ['requestCount', 'request_count']);
      var lastUsed = keyFirst(key, ['lastUsedAt', 'last_used_at']);
      var scopes = keyFirst(key, ['scopes', 'scopesJson', 'scopes_json']);

      row.appendChild(el('td', null, name));
      var prefixCell = el('td');
      prefixCell.appendChild(mono(prefix ? String(prefix) + '…' : '—'));
      row.appendChild(prefixCell);
      var roleCell = el('td');
      roleCell.appendChild(el('span', 'badge badge--type', role.toUpperCase()));
      row.appendChild(roleCell);
      var scopeCell = el('td');
      scopeCell.appendChild(mono(keyScopesLabel(scopes)));
      row.appendChild(scopeCell);
      row.appendChild(el('td', null, requests === undefined ? '0' : String(requests)));
      row.appendChild(el('td', null, keyTime(lastUsed)));
      row.appendChild(el('td', null, keyStatusLabel(key)));

      var actions = el('td');
      var toggleLabel = keyIsActive(key) ? 'Disable' : 'Enable';
      actions.appendChild(gateWriteControl(button(toggleLabel, 'btn--small', function () { keyToggle(key); })));
      var spacer = el('span', null, ' ');
      spacer.setAttribute('aria-hidden', 'true');
      actions.appendChild(spacer);
      actions.appendChild(gateWriteControl(button('Revoke', 'btn--small btn--danger', function () { keyRevoke(key); })));
      row.appendChild(actions);

      body.appendChild(row);
    });
    table.appendChild(body);
    wrap.appendChild(table);
    host.appendChild(wrap);
  }

  function loadKeys() {
    var host = $('keys-list');
    if (!host) return Promise.resolve();
    if (keyListBusy) return Promise.resolve();
    keyListBusy = true;
    var seq = ++keyListSeq;
    var gen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    clear(host);
    host.appendChild(loading('LOADING KEYS'));
    return settle('/v1/keys').then(function (result) {
      if (seq !== keyListSeq || gen !== (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) return;
      keyListBusy = false;
      if (!result.ok) {
        clear(host);
        host.appendChild(errorPanel('KEYS UNAVAILABLE', result.error));
        return;
      }
      renderKeys(keyListFrom(result.data));
    }, function (error) {
      if (seq !== keyListSeq || gen !== (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) return;
      keyListBusy = false;
      clear(host);
      host.appendChild(errorPanel('KEYS UNAVAILABLE', error));
    });
  }

  function keyCreate() {
    if (typeof hasWriteCapability === 'function' && !hasWriteCapability()) {
      notify('error', 'A write or admin key is required to mint API keys.');
      return;
    }
    var nameInput = $('key-name');
    var name = nameInput ? String(nameInput.value || '').trim() : '';
    if (!name) {
      notify('error', 'Give the key a name so operators know what it is for.');
      if (nameInput) nameInput.focus();
      return;
    }
    var role = keyRoleForCreate();
    var scopes = keyScopesForCreate();
    var btn = $('key-create-btn');
    if (btn) { btn.disabled = true; btn.setAttribute('data-busy', 'true'); }
    settle('/v1/keys', { method: 'POST', body: { name: name, role: role, scopes: scopes } }).then(function (result) {
      if (btn) { btn.disabled = false; btn.removeAttribute('data-busy'); }
      if (!result.ok) {
        notify('error', 'Key creation failed — ' + (result.error && result.error.message ? result.error.message : 'unknown error'));
        return;
      }
      var secret = keyFromCreate(result.data);
      if (secret) {
        keyReveal(secret);
        notify('ok', 'API key created — copy it now');
      } else {
        // The server may enforce its own reveal payload shape; still refresh.
        keyDismissReveal(true);
        notify('ok', 'API key created');
      }
      if (nameInput) nameInput.value = '';
      loadKeys();
    });
  }

  function bindKeys() {
    if (KEYS_BOUND) return;
    KEYS_BOUND = true;

    var createBtn = $('key-create-btn');
    if (createBtn) createBtn.addEventListener('click', function (event) {
      if (event) event.preventDefault();
      keyCreate();
    });

    var revealCopy = $('key-reveal-copy');
    if (revealCopy) revealCopy.addEventListener('click', function () {
      keyCopyText(keyMintedSecret || keyReadText($('key-reveal-value'))).then(function (ok) {
        keyNotifyCopied('API key copied', ok);
      });
    });

    var revealDismiss = $('key-reveal-dismiss');
    if (revealDismiss) revealDismiss.addEventListener('click', function () {
      keyDismissReveal();
    });

    var snippetCopy = $('snippet-copy');
    if (snippetCopy) snippetCopy.addEventListener('click', function () {
      var text = keyReadText($('snippet-code')) || keySnippetText(keySnippetKind);
      keyCopyText(text).then(function (ok) {
        keyNotifyCopied('Snippet copied', ok);
      });
    });

    var refresh = $('keys-refresh');
    if (refresh) refresh.addEventListener('click', function () { loadKeys(); });

    var scopeInput = $('scope-input');
    if (scopeInput) scopeInput.addEventListener('change', function () { renderSnippet(); });

    bindSnippetTabs();
    renderSnippet();
  }
`;
