/** Client runtime, part 6: cryptographic audit chain and swarm monitor. */

export const CLIENT_AUDIT = `
  function auditResetClientState() {
    state.auditRan = false;
    state.auditProof = null;
    state.auditScope = '';
    var host = $('audit-results');
    if (host) clear(host);
  }

  function auditDisplayValue(value) {
    return value === undefined || value === null || value === '' ? '—' : String(value);
  }

  function bindAudit() {
    var run = $('verify-btn');
    if (run) run.addEventListener('click', function () { runAudit(); });
    var copy = $('audit-copy-proof');
    if (copy) copy.addEventListener('click', function () { copyAuditProof(); });
  }

  function auditProofReceipt() {
    var proof = state.auditProof;
    return JSON.stringify({
      receipt: 'cortex.audit.verifyAuditChain',
      scope: (state && state.auditScope) ? state.auditScope : writeScopeValue(),
      verifiedAt: new Date().toISOString(),
      proof: proof || null
    }, null, 2);
  }

  function copyAuditProof() {
    if (!state.auditProof) {
      notify('error', 'RUN CHAIN VERIFICATION FIRST · THEN COPY THE SIGNED RECEIPT');
      return;
    }
    copyLongText(auditProofReceipt(), 'AUDIT PROOF JSON COPIED · SIGNED RECEIPT');
  }

  function bindSync() {
    var exportBtn = $('sync-export');
    if (exportBtn) exportBtn.addEventListener('click', function () { previewSync(); });
    var importBtn = $('sync-import');
    if (importBtn) importBtn.addEventListener('click', function () { importSync(); });
  }

  function syncCounts(entries) {
    var strip = el('div', 'sync-counts');
    entries.forEach(function (entry) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', entry[0]));
      stat.appendChild(el('div', 'stat__value', entry[1]));
      strip.appendChild(stat);
    });
    return strip;
  }

  function countOf(value) {
    return Array.isArray(value) ? value.length : 0;
  }

  function previewSync() {
    var host = $('sync-export-result');
    if (!host) return;
    clear(host);
    host.appendChild(loading('EXPORTING SIGNED SYNC BUNDLE'));
    var sinceInput = $('sync-since');
    var since = Math.max(0, Math.trunc(Number((sinceInput && sinceInput.value) || 0) || 0));
    var path = '/v1/sync/export?scope=' + enc(writeScopeValue()) + '&sinceSeq=' + since;
    settle(path).then(function (result) {
      clear(host);
      if (!result.ok) {
        host.appendChild(errorPanel('EXPORT UNAVAILABLE', result.error));
        notify('error', 'SYNC EXPORT FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
        return;
      }
      var data = result.data || {};
      host.appendChild(syncCounts([
        ['EVIDENCE', countOf(data.evidence)],
        ['BELIEFS', countOf(data.beliefs)],
        ['TOMBSTONES', countOf(data.tombstones)],
        ['ENTITIES', countOf(data.entities)],
        ['RELATIONS', countOf(data.relations)],
        ['DERIVATIONS', countOf(data.derivations)]
      ]));
      host.appendChild(kv([
        ['SCOPE', data.scopeId],
        ['SINCE SEQ', since],
        ['EXPORTED AT', formatTime(data.exportedAt)],
        ['EXPORTED BY', data.exportedBy ? shortId(data.exportedBy) : '—'],
        ['SIGNATURE', data.signature ? 'SIGNED' : 'UNSIGNED'],
        ['BI-TEMPORAL', 'VALID AT EXPORT']
      ]));
      host.appendChild(el('p', 'result-card__meta', data.signature
        ? 'BUNDLE SIGNED · TOMBSTONE-PRECEDENCE READY · PASTE INTO A PEER /v1/sync/import'
        : 'UNSIGNED BUNDLE · TRUST DEPENDS ON THE PEER TRANSPORT'));
      notify('ok', 'SYNC EXPORT READY · ' + countOf(data.evidence) + ' evidence · ' + countOf(data.tombstones) + ' tombstones');
    });
  }

  function importSync() {
    var host = $('sync-import-result');
    var input = $('sync-bundle');
    if (!host || !input) return;
    clear(host);
    if (typeof hasAdminCapability === 'function' && !hasAdminCapability()) {
      host.appendChild(el('div', 'empty', 'ADMIN KEY REQUIRED TO IMPORT SYNC BUNDLES'));
      notify('error', 'ADMIN KEY REQUIRED');
      return;
    }
    var text = String(input.value || '').trim();
    if (!text) {
      host.appendChild(el('div', 'empty', 'PASTE A PEER SYNCBUNDLE JSON FIRST'));
      notify('error', 'PEER BUNDLE IS EMPTY');
      return;
    }
    var payload;
    try {
      payload = JSON.parse(text);
    } catch (err) {
      host.appendChild(el('div', 'empty', 'BUNDLE IS NOT VALID JSON'));
      notify('error', 'PEER BUNDLE IS NOT VALID JSON');
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      host.appendChild(el('div', 'empty', 'BUNDLE MUST BE A JSON OBJECT'));
      notify('error', 'PEER BUNDLE MUST BE A JSON OBJECT');
      return;
    }
    var submit = $('sync-import');
    if (submit) submit.disabled = true;
    host.appendChild(loading('IMPORTING · TOMBSTONES APPLIED BEFORE RECORDS'));
    setStatus('busy', 'SYNCING');
    settle('/v1/sync/import', { body: payload }).then(function (result) {
      clear(host);
      if (submit) submit.disabled = false;
      setStatus('online', 'CONNECTED');
      if (!result.ok) {
        host.appendChild(errorPanel('IMPORT REJECTED', result.error));
        notify('error', 'SYNC IMPORT FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon rejected the bundle'));
        return;
      }
      var data = result.data || {};
      var retracted = data.evidenceRetractedByTombstone || [];
      host.appendChild(syncCounts([
        ['EVIDENCE', data.evidenceImported || 0],
        ['BELIEFS', data.beliefsImported || 0],
        ['TOMBSTONES', data.tombstonesImported || 0],
        ['BLOCKED', data.tombstoneBlocked || 0],
        ['SKIPPED', data.skipped || 0]
      ]));
      host.appendChild(kv([
        ['SCOPE', data.scopeId],
        ['SIGNATURE', data.signatureValid ? 'VALID' : 'NOT VERIFIED'],
        ['PEER REGISTERED', String(Boolean(data.peerRegistered)).toUpperCase()],
        ['PROPAGATED DELETIONS', retracted.length]
      ]));
      host.appendChild(el('h3', 'section-label', 'TOMBSTONE PRECEDENCE · ' + retracted.length));
      if (!retracted.length) {
        host.appendChild(el('div', 'empty', 'NO PROPAGATED DELETIONS IN THIS BUNDLE'));
      } else {
        retracted.slice(0, 24).forEach(function (evidenceId) {
          var line = el('div', 'result-card');
          var top = el('div', 'result-card__top');
          top.appendChild(el('span', 'badge', 'RETRACTED'));
          top.appendChild(mono(shortId(evidenceId)));
          line.appendChild(top);
          line.appendChild(el('p', 'result-card__meta', 'DELETED ON THIS REPLICA BY PEER TOMBSTONE · DEPENDENTS CASCADED'));
          host.appendChild(line);
        });
      }
      state.graph = null;
      state.auditRan = false;
      notify('ok', 'SYNC COMPLETE · ' + (data.evidenceImported || 0) + ' evidence · ' + retracted.length + ' deletions propagated');
    });
  }

  function runAudit() {
    var host = $('audit-results');
    if (!host) return;
    clear(host);
    host.appendChild(loading('VERIFYING AUDIT CHAIN + SWARM STATE'));
    state.auditRan = true;
    var submit = $('verify-btn');
    if (submit) submit.disabled = true;
    setStatus('busy', 'VERIFYING');
    var scope = writeScopeValue();
    var gen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    state.auditScope = scope;
    Promise.all([
      settle('/v1/verify', { body: {} }),
      settle('/health'),
      settle('/v1/work?scope=' + enc(scope)),
      settle('/v1/watch?scope=' + enc(scope))
    ]).then(function (results) {
      if (gen !== (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) return;
      clear(host);
      var verify = results[0];
      var health = results[1];
      var work = results[2];
      var watch = results[3];

      if (health.ok) {
        renderModelTier(health.data && health.data.models);
        renderWave28Telemetry(health.data || {});
      }
      state.auditScope = scope;
      state.auditProof = verify.ok ? verify.data : { ok: false, failures: [verify.error && verify.error.message ? verify.error.message : 'daemon did not answer'] };
      host.appendChild(renderVerifyHero(verify));
      var grid = el('div', 'card-grid');
      grid.appendChild(renderVerifyDetail(verify));
      grid.appendChild(renderHealthCard(health));
      grid.appendChild(renderWorkCard(work, scope));
      grid.appendChild(renderWatchCard(watch, scope));
      host.appendChild(grid);

      var verifyStatus = verify.error && verify.error.status;
      if (verifyStatus === 401 || verifyStatus === 403) {
        notify('error', 'ADMIN KEY REQUIRED · /v1/verify needs an admin role key');
      } else if (!verify.ok || !health.ok) {
        notify('error', 'AUDIT INCOMPLETE · one or more daemon endpoints failed');
      } else {
        notify('ok', 'AUDIT COMPLETE · chain head ' + shortId((verify.data && verify.data.headHash) || ''));
      }
    }).then(function () {
      if (submit) submit.disabled = false;
      if (gen === (typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0)) setStatus('online', 'CONNECTED');
    });
  }

  function wave28TelemetryValue(value) {
    if (typeof formatTelemetryCount === 'function') return formatTelemetryCount(value);
    if (value === undefined || value === null || value === '') return '—';
    var numeric = Number(value);
    return isFinite(numeric) ? String(Math.round(numeric)) : '—';
  }

  function wave28TelemetrySnapshot(payload) {
    if (typeof wave28Telemetry === 'function') return wave28Telemetry(payload);
    return {
      router: { enabled: false, defaultTau: null },
      gainEdges: null,
      evidenceLinks: null,
      subjectMentions: null,
      claimFacets: null,
      abstentions: null
    };
  }

  function wave28TauLabel(value) {
    if (value === undefined || value === null || !isFinite(Number(value))) return '';
    return ' · τ=' + String(Math.round(Number(value) * 100) / 100);
  }

  /**
   * Evidence-engineering counters inside Audit & Sync. Reads the additive /health fields and
   * degrades to a dash for any field an older daemon omits.
   */
  function renderWave28Telemetry(payload) {
    var host = $('wave28-telemetry-body');
    if (!host) return;
    var telemetry = wave28TelemetrySnapshot(payload);
    var router = telemetry.router || {};
    clear(host);
    var strip = el('div', 'stats-strip');
    [
      ['ROUTER', (router.enabled ? 'ON' : 'OFF') + wave28TauLabel(router.defaultTau)],
      ['SUBJECT MENTIONS', wave28TelemetryValue(telemetry.subjectMentions)],
      ['EVIDENCE LINKS', wave28TelemetryValue(telemetry.evidenceLinks)],
      ['SEMANTIC-GAIN EDGES', wave28TelemetryValue(telemetry.gainEdges)],
      ['CLAIM FACETS', wave28TelemetryValue(telemetry.claimFacets)],
      ['ABSTENTIONS', wave28TelemetryValue(telemetry.abstentions)]
    ].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    host.appendChild(strip);
    host.appendChild(el(
      'p',
      'small muted',
      'Evidence-engineering counters are read from GET /health. Missing tables read as an honest dash, never a fabricated zero.'
    ));
  }

  function renderVerifyHero(result) {
    var pass = result.ok && result.data && result.data.ok !== false;
    var hero = el('section', 'audit-hero ' + (pass ? 'audit-hero--ok' : 'audit-hero--fail'));
    var left = el('div');
    left.appendChild(el('p', 'eyebrow', 'POST /v1/verify · OFFLINE AUDIT CHAIN'));
    left.appendChild(el('h2', 'audit-hero__title ' + (pass ? 'audit-hero__title--ok' : 'audit-hero__title--fail'), pass ? 'CHAIN VERIFIED' : 'VERIFICATION FAILED'));
    var data = result.data || {};
    var verifyStatus = result.error && result.error.status;
    var failText = verifyStatus === 401 || verifyStatus === 403
      ? 'ADMIN KEY REQUIRED · /v1/verify requires an admin role key.'
      : 'Failures: ' + (Array.isArray(data.failures) && data.failures.length ? data.failures.join(' · ') : (result.error ? result.error.message : 'daemon did not answer'));
    left.appendChild(el('p', 'small muted', pass
      ? auditDisplayValue(data.auditEntries) + ' audit entries · ' + auditDisplayValue(data.evidenceChecked) + ' evidence · ' + auditDisplayValue(data.beliefChecked) + ' beliefs · ' + auditDisplayValue(data.tombstoneChecked) + ' tombstones checked.'
      : failText));
    hero.appendChild(left);
    var right = el('div');
    right.appendChild(el('div', 'section-label', 'HEAD HASH'));
    right.appendChild(mono(data.headHash || '—'));
    right.appendChild(button('RE-RUN VERIFICATION', 'btn--accent btn--small', function () { runAudit(); }));
    right.appendChild(button('COPY AUDIT PROOF JSON', 'btn--small', function () { copyAuditProof(); }));
    hero.appendChild(right);
    return hero;
  }

  function renderVerifyDetail(result) {
    var card = panel('AUDIT CHAIN');
    if (!result.ok) {
      card.body.appendChild(errorPanel('VERIFY UNAVAILABLE', result.error));
      return card;
    }
    var data = result.data || {};
    card.body.appendChild(kv([
      ['CHAIN OK', data.ok === false ? 'FALSE' : 'TRUE'],
      ['AUDIT ENTRIES', data.auditEntries],
      ['EVIDENCE CHECKED', data.evidenceChecked],
      ['BELIEFS CHECKED', data.beliefChecked],
      ['TOMBSTONES CHECKED', data.tombstoneChecked],
      ['HEAD HASH', data.headHash]
    ]));
    var failures = data.failures || [];
    card.body.appendChild(el('h3', 'section-label', 'FAILURES · ' + failures.length));
    if (!failures.length) {
      card.body.appendChild(el('div', 'empty', 'NO HASH-CHAIN OR SIGNATURE FAILURES'));
    } else {
      var list = el('div', 'claim-card__citations');
      failures.forEach(function (failure) { list.appendChild(el('div', 'quote', String(failure))); });
      card.body.appendChild(list);
    }
    return card;
  }

  function renderHealthCard(result) {
    var panelNode = panel('DAEMON & DB HEALTH');
    if (!result.ok) {
      panelNode.body.appendChild(errorPanel('HEALTH UNAVAILABLE', result.error));
      return panelNode;
    }
    var data = result.data || {};
    var jobs = data.jobs && typeof data.jobs === 'object' ? data.jobs : {};
    var operational = data.operational && typeof data.operational === 'object' ? data.operational : {};
    var warmup = data.warmup && typeof data.warmup === 'object' ? data.warmup : {};
    panelNode.body.appendChild(kv([
      ['STATUS', auditDisplayValue(data.status)],
      ['VERSION', auditDisplayValue(data.version)],
      ['ENGINE', auditDisplayValue(data.engine)],
      ['DRIVER', auditDisplayValue(data.driver)],
      ['SCOPES', auditDisplayValue(data.scopes)],
      ['EVIDENCE', auditDisplayValue(data.evidenceCount)],
      ['BELIEFS', auditDisplayValue(data.beliefCount)],
      ['TOMBSTONES', auditDisplayValue(data.tombstoneCount)],
      ['PRINCIPAL', auditDisplayValue(data.principalId)],
      ['API KEY REQUIRED', data.apiKeyRequired === undefined ? '—' : String(Boolean(data.apiKeyRequired)).toUpperCase()],
      ['CURATOR TOKEN REQUIRED', data.curatorTokenRequired === undefined ? '—' : String(Boolean(data.curatorTokenRequired)).toUpperCase()],
      ['STORE PATH', auditDisplayValue(data.storePath)],
      ['WARMUP', warmup.state === undefined ? '—' : auditDisplayValue(warmup.state)],
      ['OPERATIONAL', operational.state === undefined ? '—' : auditDisplayValue(operational.state)],
      ['JOBS BUSY', jobs.busy === undefined ? '—' : auditDisplayValue(jobs.busy)],
      ['ROLE', data.session && data.session.role ? auditDisplayValue(data.session.role) : '—'],
      ['UPTIME', formatUptime(data.uptimeMs)]
    ]));
    return panelNode;
  }

  function statusCounts(orders) {
    var counts = { open: 0, claimed: 0, done: 0, cancelled: 0, failed: 0 };
    (orders || []).forEach(function (order) {
      var status = String((order && order.status) || 'open');
      if (counts[status] === undefined) counts[status] = 0;
      counts[status] += 1;
    });
    return counts;
  }

  function renderWorkCard(result, effectiveScope) {
    var panelNode = panel('WORK ORDERS · SWARM');
    if (!result.ok) {
      panelNode.body.appendChild(errorPanel('WORK QUEUE UNAVAILABLE', result.error));
      return panelNode;
    }
    var orders = (result.data && result.data.workOrders) || [];
    if (effectiveScope) panelNode.body.appendChild(el('p', 'small muted', 'EFFECTIVE SCOPE · ' + scopeLabel(effectiveScope)));
    var counts = statusCounts(orders);
    var strip = el('div', 'stats-strip');
    [['PENDING (open)', counts.open], ['CLAIMED', counts.claimed], ['COMPLETED (done)', counts.done], ['FAILED', counts.failed], ['CANCELLED', counts.cancelled]].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    panelNode.body.appendChild(strip);
    panelNode.body.appendChild(el('h3', 'section-label', 'ORDERS · ' + orders.length));
    if (!orders.length) {
      panelNode.body.appendChild(el('div', 'empty', 'NO WORK ORDERS IN THIS SCOPE'));
      return panelNode;
    }
    var table = el('table', 'data-table');
    var head = el('tr');
    ['KIND', 'STATUS', 'OWNER', 'LEASE', 'CREATED'].forEach(function (label) { head.appendChild(el('th', null, label)); });
    table.appendChild(head);
    orders.slice(0, 40).forEach(function (order) {
      var row = el('tr');
      row.appendChild(el('td', null, order.kind || '—'));
      row.appendChild(el('td', null, String(order.status || '—').toUpperCase()));
      row.appendChild(el('td', null, shortId(order.leaseOwner || order.createdBy || '—')));
      row.appendChild(el('td', null, formatTime(order.leaseExpiresAt)));
      row.appendChild(el('td', null, formatTime(order.createdAt)));
      table.appendChild(row);
    });
    panelNode.body.appendChild(table);
    return panelNode;
  }

  function renderWatchCard(result, effectiveScope) {
    var panelNode = panel('WATCHES · INTENTS · HANDOFFS');
    if (!result.ok) {
      panelNode.body.appendChild(errorPanel('SWARM COORDINATION UNAVAILABLE', result.error));
      return panelNode;
    }
    var data = result.data || {};
    if (effectiveScope) panelNode.body.appendChild(el('p', 'small muted', 'EFFECTIVE SCOPE · ' + scopeLabel(effectiveScope)));
    var watches = data.watches || [];
    var intents = data.intents || [];
    var handoffs = data.handoffs || [];
    var strip = el('div', 'stats-strip');
    [['WATCHES', watches.length], ['ACTIVE INTENTS', intents.filter(function (intent) { return intent && intent.active; }).length], ['HANDOFFS', handoffs.length], ['DELTAS', (data.deltas || []).length]].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    panelNode.body.appendChild(strip);

    panelNode.body.appendChild(el('h3', 'section-label', 'WATCHES'));
    if (!watches.length) {
      panelNode.body.appendChild(el('div', 'empty', 'NO WATCHES'));
    } else {
      watches.forEach(function (watch) {
        var line = el('div', 'result-card');
        var top = el('div', 'result-card__top');
        top.appendChild(el('span', 'badge', watch.active ? 'ACTIVE' : 'PAUSED'));
        top.appendChild(mono(shortId(watch.id)));
        line.appendChild(top);
        line.appendChild(el('p', 'result-card__content', watch.query || '—'));
        line.appendChild(el('p', 'result-card__meta', 'LAST SEEN SEQ ' + (watch.lastSeenSeq !== undefined ? watch.lastSeenSeq : '—') + ' · BY ' + shortId(watch.createdBy || '—')));
        panelNode.body.appendChild(line);
      });
    }

    panelNode.body.appendChild(el('h3', 'section-label', 'INTENTS'));
    if (!intents.length) {
      panelNode.body.appendChild(el('div', 'empty', 'NO ACTIVE INTENTS'));
    } else {
      intents.slice(0, 20).forEach(function (intent) {
        var line = el('div', 'result-card');
        var top = el('div', 'result-card__top');
        top.appendChild(el('span', 'badge', intent.active ? 'ACTIVE' : 'EXPIRED'));
        top.appendChild(mono(intent.subject || shortId(intent.id)));
        line.appendChild(top);
        line.appendChild(el('p', 'result-card__content', intent.content || '—'));
        line.appendChild(el('p', 'result-card__meta', 'EXPIRES ' + formatTime(intent.expiresAt) + ' · BY ' + shortId(intent.createdBy || '—')));
        panelNode.body.appendChild(line);
      });
    }

    panelNode.body.appendChild(el('h3', 'section-label', 'HANDOFFS'));
    if (!handoffs.length) {
      panelNode.body.appendChild(el('div', 'empty', 'NO PRINCIPAL HANDOFFS'));
    } else {
      handoffs.slice(0, 20).forEach(function (handoff) {
        var line = el('div', 'result-card');
        var top = el('div', 'result-card__top');
        top.appendChild(el('span', 'badge', 'HANDOFF'));
        top.appendChild(mono(shortId(handoff.id)));
        line.appendChild(top);
        line.appendChild(el('p', 'result-card__content', shortId(handoff.fromPrincipal) + ' → ' + shortId(handoff.toPrincipal)));
        line.appendChild(el('p', 'result-card__meta', (handoff.beliefIds || []).length + ' beliefs · ' + formatTime(handoff.createdAt) + (handoff.note ? ' · ' + handoff.note : '')));
        panelNode.body.appendChild(line);
      });
    }
    return panelNode;
  }
`;
