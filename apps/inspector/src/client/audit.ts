/** Client runtime, part 6: cryptographic audit chain and swarm monitor. */

export const CLIENT_AUDIT = `
  function bindAudit() {
    var run = $('verify-btn');
    if (run) run.addEventListener('click', function () { runAudit(); });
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
    var scope = scopeValue();
    Promise.all([
      settle('/v1/verify', { body: {} }),
      settle('/health'),
      settle('/v1/work?scope=' + enc(scope)),
      settle('/v1/watch?scope=' + enc(scope))
    ]).then(function (results) {
      clear(host);
      var verify = results[0];
      var health = results[1];
      var work = results[2];
      var watch = results[3];

      host.appendChild(renderVerifyHero(verify));
      var grid = el('div', 'card-grid');
      grid.appendChild(renderVerifyDetail(verify));
      grid.appendChild(renderHealthCard(health));
      grid.appendChild(renderWorkCard(work));
      grid.appendChild(renderWatchCard(watch));
      host.appendChild(grid);

      if (!verify.ok || !health.ok) {
        notify('error', 'AUDIT INCOMPLETE · one or more daemon endpoints failed');
      } else {
        notify('ok', 'AUDIT COMPLETE · chain head ' + shortId((verify.data && verify.data.headHash) || ''));
      }
    }).then(function () {
      if (submit) submit.disabled = false;
      setStatus('online', 'CONNECTED');
    });
  }

  function renderVerifyHero(result) {
    var pass = result.ok && result.data && result.data.ok !== false;
    var hero = el('section', 'audit-hero ' + (pass ? 'audit-hero--ok' : 'audit-hero--fail'));
    var left = el('div');
    left.appendChild(el('p', 'eyebrow', 'POST /v1/verify · OFFLINE AUDIT CHAIN'));
    left.appendChild(el('h2', 'audit-hero__title ' + (pass ? 'audit-hero__title--ok' : 'audit-hero__title--fail'), pass ? 'CHAIN VERIFIED' : 'VERIFICATION FAILED'));
    var data = result.data || {};
    left.appendChild(el('p', 'small muted', pass
      ? String(data.auditEntries || 0) + ' audit entries · ' + String(data.evidenceChecked || 0) + ' evidence · ' + String(data.beliefChecked || 0) + ' beliefs · ' + String(data.tombstoneChecked || 0) + ' tombstones checked.'
      : 'Failures: ' + (Array.isArray(data.failures) && data.failures.length ? data.failures.join(' · ') : (result.error ? result.error.message : 'daemon did not answer'))));
    hero.appendChild(left);
    var right = el('div');
    right.appendChild(el('div', 'section-label', 'HEAD HASH'));
    right.appendChild(mono(data.headHash || '—'));
    right.appendChild(button('RE-RUN VERIFICATION', 'btn--accent btn--small', function () { runAudit(); }));
    hero.appendChild(right);
    return hero;
  }

  function renderVerifyDetail(result) {
    var panel = panel('AUDIT CHAIN');
    if (!result.ok) {
      panel.body.appendChild(errorPanel('VERIFY UNAVAILABLE', result.error));
      return panel;
    }
    var data = result.data || {};
    panel.body.appendChild(kv([
      ['CHAIN OK', data.ok === false ? 'FALSE' : 'TRUE'],
      ['AUDIT ENTRIES', data.auditEntries],
      ['EVIDENCE CHECKED', data.evidenceChecked],
      ['BELIEFS CHECKED', data.beliefChecked],
      ['TOMBSTONES CHECKED', data.tombstoneChecked],
      ['HEAD HASH', data.headHash]
    ]));
    var failures = data.failures || [];
    panel.body.appendChild(el('h3', 'section-label', 'FAILURES · ' + failures.length));
    if (!failures.length) {
      panel.body.appendChild(el('div', 'empty', 'NO HASH-CHAIN OR SIGNATURE FAILURES'));
    } else {
      var list = el('div', 'claim-card__citations');
      failures.forEach(function (failure) { list.appendChild(el('div', 'quote', String(failure))); });
      panel.body.appendChild(list);
    }
    return panel;
  }

  function renderHealthCard(result) {
    var panelNode = panel('DAEMON & DB HEALTH');
    if (!result.ok) {
      panelNode.body.appendChild(errorPanel('HEALTH UNAVAILABLE', result.error));
      return panelNode;
    }
    var data = result.data || {};
    panelNode.body.appendChild(kv([
      ['STATUS', data.status],
      ['VERSION', data.version],
      ['ENGINE', data.engine],
      ['DRIVER', data.driver],
      ['SCOPES', data.scopes],
      ['EVIDENCE', data.evidenceCount],
      ['BELIEFS', data.beliefCount],
      ['PRINCIPAL', data.principalId],
      ['API KEY REQUIRED', String(Boolean(data.apiKeyRequired)).toUpperCase()],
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

  function renderWorkCard(result) {
    var panelNode = panel('WORK ORDERS · SWARM');
    if (!result.ok) {
      panelNode.body.appendChild(errorPanel('WORK QUEUE UNAVAILABLE', result.error));
      return panelNode;
    }
    var orders = (result.data && result.data.workOrders) || [];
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

  function renderWatchCard(result) {
    var panelNode = panel('WATCHES · INTENTS · HANDOFFS');
    if (!result.ok) {
      panelNode.body.appendChild(errorPanel('SWARM COORDINATION UNAVAILABLE', result.error));
      return panelNode;
    }
    var data = result.data || {};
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
