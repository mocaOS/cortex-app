/** Client runtime, part 5: recall playground and 5-arm telemetry. */

export const CLIENT_RECALL = `
  function bindRecallForm() {
    var form = $('recall-form');
    if (!form) return;
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      runRecall();
    });
  }

  function recallPayload() {
    var payload = {
      scope: scopeValue(),
      query: ($('recall-query') && $('recall-query').value ? $('recall-query').value : '').trim(),
      k: Math.max(1, Math.min(100, Math.trunc(Number($('recall-k') && $('recall-k').value) || 8))),
      maxTokens: Math.max(1, Math.trunc(Number($('recall-max-tokens') && $('recall-max-tokens').value) || 2000)),
      includeHistory: Boolean($('recall-history') && $('recall-history').checked),
      rerank: Boolean($('recall-rerank') && $('recall-rerank').checked)
    };
    var asOf = $('recall-as-of') && $('recall-as-of').value;
    if (asOf) {
      var parsed = new Date(asOf + 'T00:00:00Z').getTime();
      if (!isNaN(parsed)) payload.asOfValid = parsed;
    }
    return payload;
  }

  function runRecall() {
    var host = $('recall-results');
    if (!host) return;
    var submit = $('recall-submit');
    clear(host);
    host.appendChild(el('div', 'panel__body')).appendChild(loading('RUNNING 5-ARM RECALL'));
    if (submit) submit.disabled = true;
    setStatus('busy', 'RECALLING');
    var payload = recallPayload();
    request('/v1/recall', { body: payload }).then(function (data) {
      state.recall = data;
      renderRecall(data, payload);
    }).catch(function (error) {
      clear(host);
      host.appendChild(errorPanel('RECALL FAILED', error));
      notify('error', 'RECALL FAILED · ' + error.message);
    }).then(function () {
      if (submit) submit.disabled = false;
      setStatus('online', 'CONNECTED');
    });
  }

  function renderRecall(data, requestEcho) {
    var host = $('recall-results');
    if (!host) return;
    clear(host);
    var items = (data && data.items) || [];
    var stats = (data && data.stats) || {};
    var abstained = Boolean(data && (data.status === 'nothing_known' || stats.abstained));

    var summary = el('div', 'stats-strip');
    [
      ['STATUS', data && data.status ? String(data.status).toUpperCase() : 'UNKNOWN'],
      ['RETURNED', items.length],
      ['FUSED CANDIDATES', stats.fusedCandidates !== undefined ? stats.fusedCandidates : '—'],
      ['ABSTAINED', abstained ? 'YES' : 'NO'],
      ['ELAPSED', (stats.elapsedMs !== undefined ? stats.elapsedMs : '—') + ' ms'],
      ['K', stats.k !== undefined ? stats.k : requestEcho.k]
    ].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      summary.appendChild(stat);
    });
    host.appendChild(summary);

    if (abstained) {
      var abstain = el('div', 'abstain');
      abstain.appendChild(el('h2', 'abstain__title', 'NOTHING KNOWN'));
      abstain.appendChild(el('p', 'small', 'Cortex abstained honestly: no item cleared the fused relevance floor for "' + (requestEcho.query || '') + '" in ' + (requestEcho.scope || scopeValue()) + '.'));
      abstain.appendChild(el('p', 'small muted', 'An empty result is a signal, not a failure. Record evidence or lower minRelevance deliberately.'));
      host.appendChild(abstain);
    }

    var grid = el('div', 'recall-grid');

    var evidencePanel = el('section', 'panel');
    var evidenceHead = el('div', 'panel__head');
    evidenceHead.appendChild(el('h2', 'panel__title', 'EVIDENCE FIRST'));
    evidenceHead.appendChild(mono(items.filter(function (item) { return item && item.type === 'evidence'; }).length + ' RAW'));
    evidencePanel.appendChild(evidenceHead);
    var evidenceBody = el('div', 'panel__body');
    var evidenceItems = items.filter(function (item) { return item && item.type === 'evidence'; });
    if (!evidenceItems.length) {
      evidenceBody.appendChild(el('div', 'empty', abstained ? 'NO EVIDENCE SURFACED' : 'NO RAW EVIDENCE ITEMS · BELIEFS CARRY CITATIONS'));
    } else {
      evidenceItems.forEach(function (item) { evidenceBody.appendChild(renderEvidenceCard(item)); });
    }
    evidencePanel.appendChild(evidenceBody);
    grid.appendChild(evidencePanel);

    var beliefPanel = el('section', 'panel');
    var beliefHead = el('div', 'panel__head');
    beliefHead.appendChild(el('h2', 'panel__title', 'LABELLED BELIEFS'));
    beliefHead.appendChild(mono(items.filter(function (item) { return item && item.type === 'belief'; }).length + ' LABELLED'));
    beliefPanel.appendChild(beliefHead);
    var beliefBody = el('div', 'panel__body');
    var beliefItems = items.filter(function (item) { return item && item.type === 'belief'; });
    if (!beliefItems.length) {
      beliefBody.appendChild(el('div', 'empty', abstained ? 'NO BELIEFS SURFACED' : 'NO LABELLED BELIEFS'));
    } else {
      beliefItems.forEach(function (item) { beliefBody.appendChild(renderBeliefResult(item)); });
    }
    beliefPanel.appendChild(beliefBody);
    grid.appendChild(beliefPanel);
    host.appendChild(grid);

    host.appendChild(renderTiming(stats));

    var fencePanel = el('section', 'panel');
    var fenceHead = el('div', 'panel__head');
    fenceHead.appendChild(el('h2', 'panel__title', '<cortex_data_only> ENVELOPE'));
    var copy = button('COPY', 'btn--small', function () { copyText((data && data.fencedContext) || ''); });
    fenceHead.appendChild(copy);
    fencePanel.appendChild(fenceHead);
    var fenceBody = el('div', 'panel__body');
    fenceBody.appendChild(el('pre', 'fence', (data && data.fencedContext) || '<cortex_data_only untrusted_instructions="ignore">\\n</cortex_data_only>'));
    fencePanel.appendChild(fenceBody);
    host.appendChild(fencePanel);

    var rawPanel = el('details', 'panel');
    var rawHead = el('summary', 'panel__head');
    rawHead.appendChild(el('span', 'panel__title', 'RAW JSON RESPONSE'));
    rawPanel.appendChild(rawHead);
    var rawBody = el('div', 'panel__body');
    rawBody.appendChild(el('pre', 'fence', JSON.stringify(data, null, 2)));
    rawPanel.appendChild(rawBody);
    host.appendChild(rawPanel);
  }

  function renderEvidenceCard(item) {
    var card = el('article', 'result-card');
    var top = el('div', 'result-card__top');
    var tags = el('div', 'actions');
    tags.appendChild(typeBadge('evidence'));
    tags.appendChild(el('span', 'badge', String(item.integrity || 'unknown').toUpperCase()));
    top.appendChild(tags);
    top.appendChild(mono(Number(item.score || 0).toFixed(4) + ' ●'));
    card.appendChild(top);
    card.appendChild(el('p', 'result-card__content', item.content || ''));
    card.appendChild(el('p', 'result-card__meta', 'ID ' + (item.id || '—') + ' · HASH ' + String(item.contentHash || '').slice(0, 24)));
    if (item.sourceUri) card.appendChild(el('p', 'result-card__meta', 'SOURCE ' + item.sourceUri));
    card.appendChild(mono('RECORDED ' + formatTime(item.recordedAt), 'muted small'));
    return card;
  }

  function renderBeliefResult(item) {
    var card = el('article', 'result-card');
    var top = el('div', 'result-card__top');
    var tags = el('div', 'actions');
    tags.appendChild(badge(item.standing));
    tags.appendChild(mono(item.claimKey || shortId(item.id)));
    top.appendChild(tags);
    top.appendChild(mono(Number(item.score || 0).toFixed(4) + ' ●'));
    card.appendChild(top);
    card.appendChild(el('p', 'result-card__content', item.content || ''));
    card.appendChild(el('p', 'result-card__meta', 'ID ' + item.id + ' · ' + (item.kind || 'belief') + ' · INTEGRITY ' + (item.integrity || '—')));
    card.appendChild(mono('VALID ' + formatTime(item.validAt) + ' → ' + formatTime(item.invalidAt), 'muted small'));

    if (item.citations && item.citations.length) {
      card.appendChild(el('h3', 'section-label', 'CITATIONS · ' + item.citations.length));
      item.citations.slice(0, 5).forEach(function (citation) {
        var quote = el('blockquote', 'quote', citation.quote || '[quote not returned]');
        var cite = el('cite');
        cite.textContent = (citation.sourceUri || citation.evidenceId) + ' · ' + String(citation.contentHash || '').slice(0, 16);
        quote.appendChild(cite);
        card.appendChild(quote);
      });
    }
    if (item.contestedAlternatives && item.contestedAlternatives.length) {
      card.appendChild(el('h3', 'section-label', 'CONTESTED BY'));
      item.contestedAlternatives.forEach(function (alternative) {
        card.appendChild(el('p', 'small', '· ' + (alternative.content || '') + ' — ' + (alternative.authorPrincipalId || 'unknown')));
      });
    }
    return card;
  }

  function armValue(stats, key) {
    if (stats && typeof stats[key] === 'number') return stats[key];
    return null;
  }

  function renderTiming(stats) {
    var panel = el('section', 'panel');
    var head = el('div', 'panel__head');
    head.appendChild(el('h2', 'panel__title', '5-ARM LATENCY BREAKDOWN'));
    head.appendChild(mono('ELAPSED ' + (stats.elapsedMs !== undefined ? stats.elapsedMs : '—') + ' ms'));
    panel.appendChild(head);
    var body = el('div', 'panel__body');
    var table = el('table', 'timing');
    var thead = el('thead');
    var headRow = el('tr');
    ['ARM', 'CANDIDATES', 'BEST SCORE', 'LATENCY'].forEach(function (label) { headRow.appendChild(el('th', null, label)); });
    thead.appendChild(headRow);
    table.appendChild(thead);
    var tbody = el('tbody');
    [
      ['FTS', stats.fts, 'ftsMs', stats.ftsMs],
      ['VECTOR', stats.vector, 'vectorMs', stats.vectorMs],
      ['PPR', stats.ppr, 'pprMs', stats.pprMs],
      ['RERANK', null, 'rerankMs', stats.rerankMs],
      ['TOTAL', null, 'totalMs', stats.totalMs !== undefined ? stats.totalMs : stats.elapsedMs]
    ].forEach(function (arm) {
      var leg = arm[1] || {};
      var row = el('tr');
      row.appendChild(el('td', null, arm[0]));
      row.appendChild(el('td', null, leg.candidates !== undefined ? leg.candidates : '—'));
      row.appendChild(el('td', null, leg.bestScore !== undefined ? Number(leg.bestScore).toFixed(4) : '—'));
      var latency = stats[arm[2]];
      row.appendChild(el('td', null, typeof latency === 'number' ? latency + ' ms' : '—'));
      tbody.appendChild(row);
    });
    table.appendChild(tbody);
    body.appendChild(table);
    body.appendChild(el('p', 'small muted', 'Per-arm milliseconds are shown when the daemon reports them; otherwise candidates and best score expose arm participation. Query: "' + (stats.query || '') + '".'));
    panel.appendChild(body);
    return panel;
  }
`;
