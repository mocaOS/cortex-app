/**
 * Client runtime, part 5: governance assurance surfaces — signed deletion
 * certificates (download + offline verify), watch webhooks and the TTL prune
 * sweep with a dry-run-first safety contract.
 *
 * Every mutating control here carries `data-requires-write`, so a read-only
 * (cortex_ro_*) or ingest-only (cortex_in_*) key sees no way to mutate and
 * reads the plain-language reason inline instead.
 */

export const CLIENT_GOVERNANCE = `
  var WEBHOOK_EVENTS = [
    ['watch.delta', 'webhook-event-watch-delta'],
    ['conflict.detected', 'webhook-event-conflict-detected'],
    ['sync.completed', 'webhook-event-sync-completed'],
    ['sync.failed', 'webhook-event-sync-failed']
  ];
  var GOVERNANCE_BOUND = false;
  var webhookRevealedSecret = '';

  function bindGovernance() {
    if (GOVERNANCE_BOUND) return;
    GOVERNANCE_BOUND = true;

    var certDownload = $('cert-download-btn');
    if (certDownload) certDownload.addEventListener('click', function () { governanceCertDownload(); });
    var certVerify = $('cert-verify-btn');
    if (certVerify) certVerify.addEventListener('click', function () { governanceCertVerify(); });
    var certFile = $('cert-verify-file');
    if (certFile) certFile.addEventListener('change', function (event) {
      var input = event && event.target ? event.target : certFile;
      var file = input && input.files && input.files.length ? input.files[0] : null;
      if (!file || typeof file.text !== 'function') return;
      file.text().then(function (text) {
        var area = $('cert-verify-input');
        if (area) area.value = String(text || '');
        notify('info', 'CERTIFICATE LOADED · press verify to check it offline');
      });
    });
    var certDismiss = $('webhook-secret-dismiss');
    if (certDismiss) certDismiss.addEventListener('click', function () { webhookDismissReveal(); });

    var webhookCreate = $('webhook-create-btn');
    if (webhookCreate) webhookCreate.addEventListener('click', function () { governanceCreateWebhook(); });
    var webhookRefresh = $('webhooks-refresh');
    if (webhookRefresh) webhookRefresh.addEventListener('click', function () { governanceLoadWebhooks(); });

    var dryRun = $('prune-dry-run-btn');
    if (dryRun) dryRun.addEventListener('click', function () { governancePruneDryRun(); });
    var execute = $('prune-execute-btn');
    if (execute) execute.addEventListener('click', function () { governancePruneExecute(); });

    ['prune-stale-days', 'prune-limit', 'prune-task-ttl-days', 'prune-hard-forget'].forEach(function (id) {
      var node = $(id);
      if (!node) return;
      node.addEventListener('input', function () { governanceResetPrune(); });
      node.addEventListener('change', function () { governanceResetPrune(); });
    });
    var scopeInput = $('scope-input');
    if (scopeInput) scopeInput.addEventListener('change', function () { governanceResetPrune(); });

    applyGovernanceGates();
    governanceRememberTombstones([]);
  }

  /**
   * Visibility of the two controls that own their own gating: the destructive
   * prune button needs BOTH the write capability and a reviewed dry-run
   * preview for the current scope/options.
   */
  function applyGovernanceGates() {
    var execute = $('prune-execute-btn');
    if (!execute) return;
    var allow = hasWriteCapability();
    var ready = governancePruneReviewReady();
    var hidden = !allow || !ready;
    execute.disabled = !allow || !ready;
    execute.hidden = hidden;
    if (hidden) execute.setAttribute('hidden', 'hidden');
    else execute.removeAttribute('hidden');
  }

  // ---- signed deletion certificates --------------------------------------

  function governanceTombstoneId() {
    var input = $('cert-tombstone-id');
    return input ? String(input.value || '').trim() : '';
  }

  function governanceCertificateRows(cert) {
    var source = cert || {};
    return [
      ['CERTIFICATE ID', source.certificateId],
      ['SCHEMA', source.schemaVersion],
      ['SCOPE', source.scopeId],
      ['TOMBSTONE ID', source.tombstoneId],
      ['TARGET ID', source.targetId],
      ['VALUE HASH', source.valueHash],
      ['REASON', source.reason],
      ['ISSUED BY', source.issuerPrincipalId],
      ['ISSUED AT', formatTime(source.issuedAt)],
      ['TOMBSTONE CREATED', formatTime(source.tombstoneCreatedAt)],
      ['CRYPTO SHREDDED', String(Boolean(source.cryptoShredded)).toUpperCase()],
      ['AUDIT CHAIN VERIFIED', String(Boolean(source.auditChainVerified)).toUpperCase()],
      ['AUDIT ENTRY SEQ', source.auditEntrySeq],
      ['PAYLOAD HASH', source.payloadHash]
    ];
  }

  function governanceCertJson(cert) {
    try { return JSON.stringify(cert, null, 2); }
    catch (err) { return '{}'; }
  }

  function governanceCertFilename(cert) {
    var id = cert && cert.certificateId ? String(cert.certificateId) : 'deletion-certificate';
    return id.replace(/[^A-Za-z0-9._-]/g, '-') + '.json';
  }

  /** Blob download with a data-URI fallback; never a server round trip. */
  function governanceDownloadJson(filename, text) {
    var href = '';
    try {
      var blob = new Blob([text], { type: 'application/json' });
      var factory = typeof window !== 'undefined' && window && window.URL ? window.URL : URL;
      if (factory && typeof factory.createObjectURL === 'function') href = String(factory.createObjectURL(blob));
    } catch (err) { href = ''; }
    if (!href) href = 'data:application/json;charset=utf-8,' + encodeURIComponent(text);
    var link = document.createElement('a');
    link.setAttribute('href', href);
    link.setAttribute('download', filename);
    link.setAttribute('rel', 'noopener');
    link.style.display = 'none';
    if (document.body && document.body.appendChild) document.body.appendChild(link);
    if (link.click) link.click();
    if (link.parentNode && link.parentNode.removeChild) link.parentNode.removeChild(link);
    return href;
  }

  function governanceCertDownload(tombstoneId) {
    var host = $('cert-download-result');
    if (!host) return Promise.resolve();
    var id = String(tombstoneId || governanceTombstoneId()).trim();
    clear(host);
    if (!id) {
      host.appendChild(el('div', 'empty', 'ENTER A TOMBSTONE ID FIRST — FORGET RESULTS LIST THEIRS'));
      notify('error', 'TOMBSTONE ID IS REQUIRED');
      return Promise.resolve();
    }
    var field = $('cert-tombstone-id');
    if (field) field.value = id;
    host.appendChild(loading('ISSUING SIGNED DELETION CERTIFICATE · ' + shortId(id)));
    var certGen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    return settle('/v1/audit/deletion-certificate/' + enc(id)).then(function (result) {
      if (certGen !== (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) return;
      clear(host);
      if (!result.ok) {
        host.appendChild(actionFailurePanel('CERTIFICATE UNAVAILABLE · ' + shortId(id), result.error));
        notify('error', 'DELETION CERTIFICATE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
        return;
      }
      var data = result.data || {};
      var cert = data.certificate || null;
      if (!cert) {
        host.appendChild(el('div', 'empty', 'THE DAEMON RETURNED NO CERTIFICATE OBJECT'));
        return;
      }
      var card = el('div', 'result-card result-card--cert');
      var top = el('div', 'result-card__top');
      top.appendChild(el('span', 'badge', 'SIGNED CERTIFICATE'));
      top.appendChild(mono(cert.certificateId || '—'));
      card.appendChild(top);
      card.appendChild(kv(governanceCertificateRows(cert)));
      var actions = el('div', 'actions');
      actions.appendChild(button('DOWNLOAD JSON', 'btn--accent btn--small', function () {
        governanceDownloadJson(governanceCertFilename(cert), governanceCertJson(cert));
        notify('ok', 'CERTIFICATE DOWNLOADED · ' + governanceCertFilename(cert));
      }));
      actions.appendChild(button('COPY CERTIFICATE JSON', 'btn--small', function () {
        copyLongText(governanceCertJson(cert), 'DELETION CERTIFICATE JSON COPIED');
      }));
      actions.appendChild(button('VERIFY THIS CERTIFICATE', 'btn--small', function () {
        var area = $('cert-verify-input');
        if (area) area.value = governanceCertJson(cert);
        governanceCertVerify();
      }));
      card.appendChild(actions);
      if (data.markdown) {
        var markdown = el('details', 'details');
        markdown.appendChild(el('summary', null, 'Certificate text (markdown)'));
        markdown.appendChild(el('pre', 'snippet__code', String(data.markdown)));
        card.appendChild(markdown);
      }
      card.appendChild(el('p', 'result-card__meta', 'THE CERTIFICATE CARRIES NO PLAINTEXT · VERIFY IT OFFLINE WITH THE ISSUER PUBLIC KEY'));
      host.appendChild(card);
      notify('ok', 'DELETION CERTIFICATE ISSUED · ' + shortId(cert.certificateId || id));
    });
  }

  /** Plain-language verification verdict plus the structured fields. */
  function governanceCertVerify() {
    var host = $('cert-verify-result');
    if (!host) return Promise.resolve();
    var area = $('cert-verify-input');
    var text = area ? String(area.value || '').trim() : '';
    clear(host);
    if (!text) {
      host.appendChild(el('div', 'empty', 'PASTE OR UPLOAD A CERTIFICATE JSON FIRST'));
      notify('error', 'NOTHING TO VERIFY');
      return Promise.resolve();
    }
    var certificate;
    try {
      certificate = JSON.parse(text);
    } catch (err) {
      host.appendChild(el('div', 'empty', 'CERTIFICATE IS NOT VALID JSON — NOTHING WAS VERIFIED'));
      notify('error', 'CERTIFICATE IS NOT VALID JSON');
      return Promise.resolve();
    }
    if (!certificate || typeof certificate !== 'object' || Array.isArray(certificate)) {
      host.appendChild(el('div', 'empty', 'CERTIFICATE MUST BE A JSON OBJECT — NOTHING WAS VERIFIED'));
      notify('error', 'CERTIFICATE MUST BE A JSON OBJECT');
      return Promise.resolve();
    }
    host.appendChild(loading('VERIFYING OFFLINE · NO MODEL, NO NETWORK'));
    var verifyGen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    return settle('/v1/audit/deletion-certificate/verify', { body: { certificate: certificate } }).then(function (result) {
      if (verifyGen !== (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) return;
      clear(host);
      if (!result.ok) {
        host.appendChild(actionFailurePanel('OFFLINE VERIFY UNAVAILABLE', result.error));
        return;
      }
      var data = result.data || {};
      var valid = data.valid === true;
      var issues = Array.isArray(data.issues) ? data.issues : [];
      var keyHandle = certificate.issuerPrincipalId || (certificate.issuerPublicKeyPem ? String(certificate.issuerPublicKeyPem).slice(0, 24) : '');
      var card = el('div', 'result-card result-card--verify');
      card.setAttribute('data-valid', valid ? 'true' : 'false');
      var top = el('div', 'result-card__top');
      var verdict = el('span', 'badge ' + (valid ? 'badge--pass' : 'badge--fail'), valid ? 'PASS' : 'FAIL');
      verdict.setAttribute('data-standing', valid ? 'accepted' : 'retracted');
      top.appendChild(verdict);
      top.appendChild(mono(valid ? 'SIGNATURE + PAYLOAD HASH VERIFIED' : 'CERTIFICATE REJECTED'));
      card.appendChild(top);
      card.appendChild(kv([
        ['VALID', valid ? 'TRUE' : 'FALSE'],
        ['TOMBSTONE ID', certificate.tombstoneId],
        ['SCOPE', certificate.scopeId],
        ['KEY HANDLE', keyHandle],
        ['CERTIFICATE ID', certificate.certificateId],
        ['AUDIT CHAIN VERIFIED AT ISSUE', String(Boolean(certificate.auditChainVerified)).toUpperCase()]
      ]));
      card.appendChild(el('p', 'small muted', valid
        ? 'Verified offline against the certificate payload hash and the issuer key. No server-side model was contacted.'
        : 'The certificate failed verification — the payload hash or the issuer signature does not match. Nothing was trusted.'));
      if (issues.length) {
        card.appendChild(el('h3', 'section-label', 'ISSUES · ' + issues.length));
        var list = el('div', 'claim-card__citations');
        issues.forEach(function (issue) { list.appendChild(el('div', 'quote', String(issue))); });
        card.appendChild(list);
      }
      host.appendChild(card);
      notify(valid ? 'ok' : 'error', valid ? 'CERTIFICATE VALID · OFFLINE VERIFY PASSED' : 'CERTIFICATE INVALID · SEE ISSUES');
    });
  }

  /**
   * Tombstones named by a forget/audit result get a one-click certificate
   * shortcut: it fills the tombstone field and fetches the signed receipt.
   */
  function governanceTombstoneEntry(entry) {
    if (entry && typeof entry === 'object') {
      return { id: String(entry.id || entry.tombstoneId || ''), scopeId: String(entry.scopeId || entry.scope || '') };
    }
    return { id: String(entry || ''), scopeId: '' };
  }

  function governanceRememberTombstones(ids, scopeId) {
    var list = Array.isArray(ids) ? ids.filter(Boolean).map(String) : [];
    var activeScope = String(scopeId || writeScopeValue() || '');
    if (list.length) {
      if (!Array.isArray(state.certTombstones)) state.certTombstones = [];
      list.forEach(function (id) {
        state.certTombstones = state.certTombstones.filter(function (entry) {
          var parsed = governanceTombstoneEntry(entry);
          return !(parsed.id === id && parsed.scopeId === activeScope);
        });
        state.certTombstones.unshift({ id: id, scopeId: activeScope });
      });
      state.certTombstones = state.certTombstones.slice(0, 6);
    }
    var host = $('cert-recent');
    if (!host) return;
    clear(host);
    var currentScope = writeScopeValue();
    var visible = (Array.isArray(state.certTombstones) ? state.certTombstones : []).map(governanceTombstoneEntry).filter(function (entry) {
      if (!entry.id) return false;
      if (isAllScopes(currentScope)) return true;
      return !entry.scopeId || entry.scopeId === currentScope;
    });
    if (!visible.length) {
      host.appendChild(el('p', 'small muted', 'Tombstones from forget results appear here with a one-click certificate.'));
      return;
    }
    host.appendChild(el('p', 'section-label', 'RECENT TOMBSTONES'));
    visible.forEach(function (entry) {
      var id = entry.id;
      var row = el('div', 'result-card');
      var top = el('div', 'result-card__top');
      top.appendChild(el('span', 'badge', 'TOMBSTONE'));
      top.appendChild(mono(shortId(id)));
      row.appendChild(top);
      if (entry.scopeId) row.appendChild(el('p', 'result-card__meta', 'SCOPE ' + entry.scopeId));
      var actions = el('div', 'actions');
      actions.appendChild(button('CERTIFICATE', 'btn--small', function () {
        var field = $('cert-tombstone-id');
        if (field) field.value = id;
        governanceCertDownload(id);
      }));
      row.appendChild(actions);
      host.appendChild(row);
    });
  }

  function parseForgottenTombstones(data) {
    var out = [];
    if (!data || typeof data !== 'object') return out;
    var raw = data.tombstoneIds || data.tombstone_ids || [];
    if (!Array.isArray(raw) && data.tombstone_id) raw = [data.tombstone_id];
    if (Array.isArray(raw)) raw.forEach(function (id) { if (id) out.push(String(id)); });
    if (!out.length && data.tombstone && typeof data.tombstone === 'object' && data.tombstone.tombstoneId) {
      out.push(String(data.tombstone.tombstoneId));
    }
    return out;
  }

  // ---- watch webhooks ----------------------------------------------------

  function webhookEventsSelected() {
    var events = [];
    WEBHOOK_EVENTS.forEach(function (entry) {
      var box = $(entry[1]);
      if (box && box.checked) events.push(entry[0]);
    });
    return events;
  }

  function webhookRevealSecret(secret, hook) {
    var banner = $('webhook-secret-reveal');
    var value = $('webhook-secret-reveal-value');
    webhookRevealedSecret = String(secret || '');
    if (value) {
      value.textContent = webhookRevealedSecret
        ? webhookRevealedSecret
        : 'No signing secret was set — this endpoint delivers unsigned (X-Cortex-Signature-256 absent).';
    }
    if (banner) {
      banner.hidden = false;
      banner.removeAttribute('hidden');
    }
    if (hook && hook.id) {
      notify('ok', 'WEBHOOK CREATED · ' + shortId(hook.id) + ' · ' + (webhookRevealedSecret ? 'copy the signing secret now' : 'no signing secret'));
    }
  }

  function webhookDismissReveal() {
    webhookRevealedSecret = '';
    var banner = $('webhook-secret-reveal');
    var value = $('webhook-secret-reveal-value');
    if (value) value.textContent = '';
    if (banner) {
      banner.hidden = true;
      banner.setAttribute('hidden', 'hidden');
    }
  }

  function webhookListFrom(data) {
    if (!data) return [];
    if (Array.isArray(data.webhooks)) return data.webhooks;
    if (Array.isArray(data.items)) return data.items;
    return [];
  }

  function governanceLoadWebhooks() {
    var host = $('webhooks-list');
    var note = $('webhooks-note');
    if (!host) return Promise.resolve();
    var gen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    clear(host);
    var label = scopeLabel(scopeValue());
    host.appendChild(loading('LOADING WATCH WEBHOOKS · ' + label));
    var path = '/v1/webhooks';
    if (!isAllScopes(scopeValue())) path += '?scope=' + enc(scopeValue());
    return settle(path).then(function (result) {
      if (gen !== (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) return;
      clear(host);
      if (!result.ok) {
        if (note) {
          note.textContent = 'Webhooks could not be read for ' + label + '.';
          note.hidden = false;
          note.removeAttribute('hidden');
        }
        host.appendChild(actionFailurePanel('WEBHOOKS UNAVAILABLE', result.error));
        return;
      }
      if (note) {
        note.textContent = '';
        note.hidden = true;
        note.setAttribute('hidden', 'hidden');
      }
      renderWebhooks(webhookListFrom(result.data));
    });
  }

  function renderWebhooks(hooks) {
    var host = $('webhooks-list');
    if (!host) return;
    clear(host);
    if (!hooks.length) {
      host.appendChild(el('div', 'empty', 'NO WATCH WEBHOOKS IN ' + scopeLabel(scopeValue()).toUpperCase() + ' YET'));
      return;
    }
    hooks.forEach(function (hook) {
      if (!hook) return;
      var card = el('div', 'result-card result-card--webhook');
      var top = el('div', 'result-card__top');
      var tags = el('div', 'actions');
      tags.appendChild(el('span', 'badge', hook.enabled === false ? 'DISABLED' : 'ACTIVE'));
      tags.appendChild(el('span', 'badge badge--type', 'WEBHOOK'));
      top.appendChild(tags);
      top.appendChild(mono(shortId(hook.id)));
      card.appendChild(top);
      card.appendChild(el('p', 'result-card__content', hook.name ? String(hook.name) : 'watch webhook'));
      card.appendChild(el('p', 'result-card__meta', String(hook.url || '—')));
      var events = Array.isArray(hook.events) ? hook.events : [];
      var eventRow = el('div', 'actions');
      events.forEach(function (name) { eventRow.appendChild(el('span', 'badge badge--type', String(name).toUpperCase())); });
      card.appendChild(eventRow);
      card.appendChild(kv([
        ['SCOPE', hook.scopeId],
        ['SIGNING SECRET', hook.hasSecret ? 'SET · MASKED' : 'NONE'],
        ['LAST DELIVERY', formatTime(hook.lastDeliveredAt)],
        ['LAST STATUS', hook.lastStatus ? String(hook.lastStatus).toUpperCase() : '—'],
        ['CONSECUTIVE FAILURES', hook.consecutiveFailures === undefined ? 0 : hook.consecutiveFailures],
        ['CREATED', formatTime(hook.createdAt)]
      ]));
      if (hook.lastError) card.appendChild(el('p', 'result-card__meta', 'LAST ERROR · ' + String(hook.lastError)));

      var outcome = el('div', 'webhook-outcome');
      var actions = el('div', 'actions');
      var ping = gateAdminControl(button('TEST PING', 'btn--accent btn--small', function () {
        governanceTestWebhook(hook, outcome, ping);
      }));
      actions.appendChild(ping);
      actions.appendChild(gateAdminControl(button('DELETE', 'btn--danger btn--small', function () {
        governanceDeleteWebhook(hook, card);
      })));
      card.appendChild(actions);
      card.appendChild(outcome);
      host.appendChild(card);
    });
    var allow = hasWriteCapability();
    if (!allow) {
      var nodes = host.querySelectorAll ? host.querySelectorAll('[data-requires-write]') : [];
      for (var i = 0; i < nodes.length; i += 1) {
        var node = nodes[i];
        if (!node) continue;
        node.disabled = true;
        node.hidden = true;
        if (node.setAttribute) node.setAttribute('hidden', 'hidden');
      }
    }
  }

  function governanceCreateWebhook() {
    if (typeof hasAdminCapability === 'function' && !hasAdminCapability()) {
      notify('error', 'Admin key required to manage webhooks.');
      return Promise.resolve();
    }
    var urlNode = $('webhook-url');
    var url = urlNode ? String(urlNode.value || '').trim() : '';
    var note = $('webhooks-note');
    if (!url) {
      if (note) {
        note.textContent = 'A webhook needs a URL to deliver to.';
        note.hidden = false;
        note.removeAttribute('hidden');
      }
      notify('error', 'WEBHOOK URL IS REQUIRED');
      if (urlNode) urlNode.focus();
      return Promise.resolve();
    }
    var nameNode = $('webhook-name');
    var name = nameNode ? String(nameNode.value || '').trim() : '';
    var secretNode = $('webhook-secret');
    var secret = secretNode ? String(secretNode.value || '').trim() : '';
    var events = webhookEventsSelected();
    var payload = { scopeId: writeScopeValue(), url: url };
    if (name) payload.name = name;
    if (secret) payload.secret = secret;
    if (events.length) payload.events = events;
    var submit = $('webhook-create-btn');
    if (submit) submit.disabled = true;
    return settle('/v1/webhooks', { body: payload }).then(function (result) {
      if (submit) submit.disabled = !hasWriteCapability();
      if (!result.ok) {
        if (note) {
          note.textContent = 'WEBHOOK CREATE FAILED · ' + actionFailureText(result.error);
          note.hidden = false;
          note.removeAttribute('hidden');
        }
        var host = $('webhooks-list');
        if (host) {
          var failure = actionFailurePanel('WEBHOOK CREATE FAILED', result.error);
          if (host.insertBefore) host.insertBefore(failure, host.firstChild || null);
          else host.appendChild(failure);
        }
        notify('error', 'WEBHOOK CREATE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
        return;
      }
      var data = result.data || {};
      var hook = data.webhook || null;
      // The daemon never echoes the secret; the plaintext shown once is the one
      // the operator just supplied (or a generated one the API returned).
      var revealed = secret || (hook && hook.secret ? String(hook.secret) : '') || (data.secret ? String(data.secret) : '');
      webhookRevealSecret(revealed, hook);
      if (urlNode) urlNode.value = '';
      if (nameNode) nameNode.value = '';
      if (secretNode) secretNode.value = '';
      return governanceLoadWebhooks();
    });
  }

  function governanceTestWebhook(hook, outcome, control) {
    if (!outcome) return Promise.resolve();
    clear(outcome);
    outcome.appendChild(loading('SENDING TEST PING · ' + shortId(hook.id)));
    if (control) control.disabled = true;
    return settle('/v1/webhooks/' + enc(hook.id) + '/test', { method: 'POST', body: {} }).then(function (result) {
      clear(outcome);
      if (control) control.disabled = !hasWriteCapability();
      if (!result.ok) {
        outcome.appendChild(actionFailurePanel('TEST PING FAILED · ' + shortId(hook.id), result.error));
        return;
      }
      var data = result.data || {};
      var delivery = data.delivery || null;
      var delivered = data.delivered === true;
      var line = el('div', 'result-card__top');
      var verdict = el('span', 'badge ' + (delivered ? 'badge--pass' : 'badge--fail'), delivered ? 'DELIVERED' : 'NOT DELIVERED');
      line.appendChild(verdict);
      line.appendChild(mono(delivery && delivery.statusCode ? 'HTTP ' + delivery.statusCode : 'NO HTTP STATUS'));
      outcome.appendChild(line);
      outcome.appendChild(kv([
        ['DELIVERED', delivered ? 'TRUE' : 'FALSE'],
        ['HTTP STATUS', delivery && delivery.statusCode !== undefined ? delivery.statusCode : '—'],
        ['ATTEMPTS', delivery && delivery.attempts !== undefined ? delivery.attempts : '—'],
        ['DURATION', delivery && delivery.durationMs !== undefined ? delivery.durationMs + ' ms' : '—'],
        ['REASON', data.message ? String(data.message) : (delivery && delivery.error ? String(delivery.error) : '—')]
      ]));
      // The delivery outcome stays inline; the list keeps its last-status row
      // until the operator refreshes it (a reload here would erase the receipt).
      outcome.appendChild(el('p', 'small muted', 'DELIVERY RECORDED — REFRESH THE LIST TO SEE THE NEW LAST STATUS'));
      notify(delivered ? 'ok' : 'error', delivered ? 'TEST PING DELIVERED' : 'TEST PING NOT DELIVERED');
    });
  }

  function governanceDeleteWebhook(hook, card) {
    openConfirm({
      eyebrow: 'SIGNED DELETE · WEBHOOK',
      title: 'Delete webhook ' + shortId(hook.id) + '?',
      lines: [
        'Deliveries to ' + String(hook.url || 'this endpoint') + ' stop immediately.',
        'Only the endpoint registration is removed; audit and evidence stay untouched.'
      ],
      danger: true,
      requireReason: false,
      confirmLabel: 'DELETE WEBHOOK',
      onConfirm: function () {
        return settle('/v1/webhooks/' + enc(hook.id), { method: 'DELETE' }).then(function (result) {
          if (!result.ok) {
            var note = $('webhooks-note');
            if (note) {
              note.textContent = 'WEBHOOK DELETE FAILED · ' + actionFailureText(result.error);
              note.hidden = false;
              note.removeAttribute('hidden');
            }
            if (card) {
              var failure = actionFailurePanel('WEBHOOK DELETE FAILED', result.error);
              card.appendChild(failure);
            }
            notify('error', 'WEBHOOK DELETE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
            return;
          }
          notify('ok', 'WEBHOOK DELETED · ' + shortId(hook.id));
          return governanceLoadWebhooks();
        });
      }
    });
  }

  // ---- TTL prune: dry run first, destructive run only after review --------

  function governancePruneNumber(id, fallback) {
    var node = $(id);
    var value = Number(node && node.value !== undefined ? node.value : fallback);
    if (!isFinite(value) || value < 0) return fallback;
    return Math.trunc(value);
  }

  /** The exact payload fields POST /v1/prune accepts. */
  function governancePruneOptions(dryRun) {
    var days = governancePruneNumber('prune-stale-days', 0);
    var limit = governancePruneNumber('prune-limit', 0);
    var taskDays = governancePruneNumber('prune-task-ttl-days', 0);
    var hardBox = $('prune-hard-forget');
    var reasonNode = $('prune-reason');
    var reason = reasonNode ? String(reasonNode.value || '').trim() : '';
    var options = {
      scopeId: writeScopeValue(),
      now: Date.now() + days * 86400000,
      dryRun: dryRun === true
    };
    if (limit > 0) options.limit = limit;
    if (taskDays > 0) options.taskTtlMs = taskDays * 86400000;
    if (hardBox && hardBox.checked) options.hardForget = true;
    if (reason) options.reason = reason;
    return options;
  }

  function governancePruneSignature() {
    return JSON.stringify([
      typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0,
      writeScopeValue(),
      governancePruneNumber('prune-stale-days', 0),
      governancePruneNumber('prune-limit', 0),
      governancePruneNumber('prune-task-ttl-days', 0),
      Boolean($('prune-hard-forget') && $('prune-hard-forget').checked)
    ]);
  }

  function governancePruneReviewReady() {
    var review = state.pruneReview;
    return Boolean(review) && review.signature === governancePruneSignature();
  }

  function governanceResetClientState() {
    state.pruneReview = null;
    state.certTombstones = [];
    governanceResetPrune();
    var recent = $('cert-recent');
    if (recent) {
      clear(recent);
      recent.appendChild(el('p', 'small muted', 'Tombstones from forget results appear here with a one-click certificate.'));
    }
    var download = $('cert-download-result');
    if (download) clear(download);
    var verify = $('cert-verify-result');
    if (verify) clear(verify);
  }

  function governanceResetPrune() {
    state.pruneReview = null;
    // A stale preview must never survive an option/scope change.
    var preview = $('prune-preview');
    if (preview) clear(preview);
    var banner = $('prune-warning');
    if (banner) {
      banner.hidden = true;
      banner.setAttribute('hidden', 'hidden');
    }
    var execute = $('prune-execute-btn');
    if (execute) {
      execute.disabled = true;
      execute.hidden = true;
      execute.setAttribute('hidden', 'hidden');
    }
  }

  function governancePruneIdList(title, ids) {
    var box = el('details', 'details');
    box.appendChild(el('summary', null, title + ' · ' + ids.length));
    if (!ids.length) {
      box.appendChild(el('p', 'small muted', 'none'));
      return box;
    }
    var list = el('div', 'claim-card__citations');
    ids.forEach(function (id) { list.appendChild(el('div', 'quote', String(id))); });
    box.appendChild(list);
    return box;
  }

  function governancePruneReport(host, report, dryRun, hardForget) {
    var data = report || {};
    var evidence = Array.isArray(data.expiredEvidenceIds) ? data.expiredEvidenceIds : [];
    var beliefs = Array.isArray(data.expiredBeliefIds) ? data.expiredBeliefIds : [];
    var strip = el('div', 'stats-strip');
    [
      ['EVIDENCE', dryRun ? 'WOULD RETRACT ' + evidence.length : 'RETRACTED ' + (data.prunedEvidenceCount || 0)],
      ['BELIEFS', dryRun ? 'WOULD WITHDRAW ' + beliefs.length : 'WITHDRAWN ' + (data.prunedBeliefCount || 0)],
      ['PINNED SKIPPED', data.pinnedSkipped === undefined ? 0 : data.pinnedSkipped],
      ['SCANNED', (data.scannedEvidence || 0) + ' evidence · ' + (data.scannedBeliefs || 0) + ' beliefs']
    ].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    host.appendChild(strip);
    host.appendChild(kv([
      ['MODE', dryRun ? 'DRY RUN · NOTHING CHANGED' : 'EXECUTED · SIGNED TTL SWEEP'],
      ['SCOPE', data.scopeId],
      ['EVALUATED AT', formatTime(data.now)],
      ['HARD FORGET', String(Boolean(hardForget)).toUpperCase()]
    ]));
    host.appendChild(governancePruneIdList('EVIDENCE IDS', evidence));
    host.appendChild(governancePruneIdList('BELIEF IDS', beliefs));
  }

  function governancePruneDryRun() {
    var host = $('prune-preview');
    var banner = $('prune-warning');
    if (!host) return Promise.resolve();
    clear(host);
    if (banner) {
      banner.hidden = true;
      banner.setAttribute('hidden', 'hidden');
    }
    var options = governancePruneOptions(true);
    host.appendChild(loading('COMPUTING DRY RUN · NOTHING IS TOMBSTONED'));
    return settle('/v1/prune', { body: options }).then(function (result) {
      clear(host);
      if (!result.ok) {
        host.appendChild(actionFailurePanel('PRUNE PREVIEW UNAVAILABLE', result.error));
        notify('error', 'PRUNE DRY RUN FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
        return;
      }
      var report = (result.data && result.data.report) || {};
      state.pruneReview = { signature: governancePruneSignature(), at: Date.now() };
      host.appendChild(el('p', 'section-label', 'DRY RUN PREVIEW · NOTHING WAS TOMBSTONED'));
      governancePruneReport(host, report, true, Boolean(options.hardForget));
      var evidence = Array.isArray(report.expiredEvidenceIds) ? report.expiredEvidenceIds : [];
      var beliefs = Array.isArray(report.expiredBeliefIds) ? report.expiredBeliefIds : [];
      if (evidence.length + beliefs.length === 0) {
        host.appendChild(el('p', 'small muted', 'Nothing is eligible at this evaluation point — a destructive run would change nothing.'));
      }
      if (banner) {
        banner.hidden = false;
        banner.removeAttribute('hidden');
        banner.textContent = 'DRY RUN ONLY · A DESTRUCTIVE RUN RETRACTS ' + evidence.length + ' EVIDENCE + ' + beliefs.length +
          ' BELIEFS FOR ' + scopeLabel(writeScopeValue()) + ' AND WRITES SIGNED TOMBSTONES. REVIEW THE PREVIEW ABOVE, THEN RUN IT.';
      }
      applyGovernanceGates();
      notify('ok', 'PRUNE PREVIEW READY · ' + evidence.length + ' evidence · ' + beliefs.length + ' beliefs');
    });
  }

  function governancePruneExecute() {
    var host = $('prune-preview');
    if (!host || !governancePruneReviewReady() || !hasWriteCapability()) return Promise.resolve();
    var options = governancePruneOptions(false);
    clear(host);
    host.appendChild(loading('COMPUTING THE DESTRUCTIVE SWEEP PLAN'));
    return settle('/v1/prune', { body: governancePruneOptions(true) }).then(function (preview) {
      clear(host);
      if (!preview.ok) {
        host.appendChild(actionFailurePanel('PRUNE PREVIEW UNAVAILABLE', preview.error));
        return;
      }
      var report = (preview.data && preview.data.report) || {};
      var evidence = Array.isArray(report.expiredEvidenceIds) ? report.expiredEvidenceIds : [];
      var beliefs = Array.isArray(report.expiredBeliefIds) ? report.expiredBeliefIds : [];
      openConfirm({
        eyebrow: 'DESTRUCTIVE · SIGNED TTL SWEEP',
        title: 'Run the prune sweep for ' + scopeLabel(writeScopeValue()) + '?',
        lines: [
          'This is destructive: ' + evidence.length + ' evidence and ' + beliefs.length + ' beliefs are retracted with signed tombstones.',
          'A retracted record is never resurrected silently — an expired claim key blocks the identical re-assert.',
          options.hardForget
            ? 'hardForget is ON: evidence payloads are crypto-shredded, not just retracted.'
            : 'Evidence is superseded (audited, no tombstone); beliefs get value tombstones.',
          'The run is signed and appended to the hash-chained audit log.'
        ],
        requireReason: false,
        optionalReason: true,
        danger: true,
        confirmLabel: 'RUN DESTRUCTIVE PRUNE',
        onConfirm: function (reason) {
          if (reason) options.reason = reason;
          clear(host);
          host.appendChild(loading('RUNNING THE SIGNED TTL SWEEP · ' + scopeLabel(writeScopeValue())));
          settle('/v1/prune', { body: options }).then(function (result) {
            clear(host);
            state.pruneReview = null;
            applyGovernanceGates();
            if (!result.ok) {
              host.appendChild(actionFailurePanel('PRUNE FAILED', result.error));
              notify('error', 'PRUNE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
              return;
            }
            var executed = (result.data && result.data.report) || {};
            host.appendChild(el('p', 'section-label', 'PRUNE EXECUTED · SIGNED'));
            governancePruneReport(host, executed, false, Boolean(options.hardForget));
            notify('ok', 'PRUNE EXECUTED · ' + (executed.prunedEvidenceCount || 0) + ' evidence · ' + (executed.prunedBeliefCount || 0) + ' beliefs');
            if (typeof refreshGraphStatsSummary === 'function') refreshGraphStatsSummary();
            if (typeof loadDocsCoverage === 'function') loadDocsCoverage();
          });
        }
      });
    });
  }
`;
