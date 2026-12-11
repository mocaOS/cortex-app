/** Client runtime, part 5: recall playground and 5-arm telemetry. */

export const CLIENT_RECALL = `
  var recallScopeSubset = [];
  var recallScopeTouched = false;

  function recallConcreteScopes() {
    var out = [];
    var active = scopeValue();
    if (!isAllScopes(active)) out.push(String(active));
    var scopes = state && Array.isArray(state.scopes) ? state.scopes : [];
    scopes.forEach(function (scope) {
      if (!scope) return;
      var id = scope.id || scope.name ? String(scope.id || scope.name) : '';
      if (id && !isAllScopes(id) && out.indexOf(id) === -1) out.push(id);
    });
    return out;
  }

  function recallSelectedScopes() {
    return recallScopeSubset.filter(function (id) { return !isAllScopes(id); });
  }

  /** A concrete active scope seeds the chip bar; All scopes clears it. */
  function resetRecallScopeSubset() {
    recallScopeTouched = false;
    recallScopeSubset = [];
    var active = scopeValue();
    if (!isAllScopes(active)) recallScopeSubset = [String(active)];
    renderRecallScopeChips();
  }

  function recallToggleScope(scopeId) {
    var value = String(scopeId === undefined || scopeId === null ? '' : scopeId);
    if (isAllScopes(value)) {
      recallScopeSubset = [];
      recallScopeTouched = true;
      renderRecallScopeChips();
      return;
    }
    var index = recallScopeSubset.indexOf(value);
    if (index >= 0) recallScopeSubset.splice(index, 1);
    else recallScopeSubset.push(value);
    recallScopeTouched = true;
    renderRecallScopeChips();
  }

  function recallScopeChip(label, active, scopeId) {
    var node = el('button', 'recall-scope-chip' + (active ? ' is-active' : ''), label);
    node.type = 'button';
    node.setAttribute('data-scope', scopeId);
    node.setAttribute('aria-pressed', active ? 'true' : 'false');
    node.addEventListener('click', function () { recallToggleScope(scopeId); });
    return node;
  }

  /**
   * The calm scope-chip bar above the query: All scopes plus one toggle per
   * concrete scope. All is active when no concrete scope is selected.
   */
  function renderRecallScopeChips() {
    var host = $('recall-scope-chips');
    if (!host) return;
    if (!recallScopeTouched) {
      var active = scopeValue();
      recallScopeSubset = isAllScopes(active) ? [] : [String(active)];
    }
    var selected = recallSelectedScopes();
    clear(host);
    host.appendChild(recallScopeChip('All scopes', selected.length === 0, '*'));
    recallConcreteScopes().forEach(function (id) {
      host.appendChild(recallScopeChip(id, selected.indexOf(id) >= 0, id));
    });
    host.setAttribute('data-count', String(selected.length));
  }

  function bindRecallForm() {
    var form = $('recall-form');
    if (form) {
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        runRecall();
      });
    }
    renderRecallScopeChips();
  }

  function recallAsOfValue() {
    var ids = ['asof-date', 'recall-as-of'];
    for (var i = 0; i < ids.length; i += 1) {
      var node = $(ids[i]);
      var value = node && node.value ? String(node.value).trim() : '';
      if (/^\\d{4}-\\d{2}-\\d{2}$/.test(value)) return value;
    }
    return '';
  }

  function recallReasonCodes(data) {
    var stats = (data && data.stats) || {};
    var router = stats.router || {};
    var codes = router.reasonCodes !== undefined ? router.reasonCodes : data && data.reasonCodes;
    if (!Array.isArray(codes)) return [];
    return codes.map(function (code) { return String(code); }).filter(function (code) { return code.length > 0; });
  }

  function recallAbstentionReason(data) {
    var stats = (data && data.stats) || {};
    var traversal = stats.traversal || {};
    var reason = (data && (data.abstentionReason || data.reason)) || traversal.abstentionReason || '';
    return String(reason || '').trim();
  }

  function recallNumberLabel(value, digits) {
    if (value === undefined || value === null || value === '' || !isFinite(Number(value))) return '—';
    if (digits === 0) return String(Math.round(Number(value)));
    return Number(value).toFixed(digits);
  }

  function recallTelemetryRows(entries) {
    var strip = el('div', 'stats-strip');
    entries.forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    return strip;
  }

  function renderRecallRouterSummary(data) {
    var host = $('recall-router-summary');
    if (!host) return;
    var stats = (data && data.stats) || {};
    var router = stats.router || null;
    var traversal = stats.traversal || null;
    if (!router && !traversal) {
      clear(host);
      host.hidden = true;
      host.setAttribute('hidden', 'hidden');
      host.removeAttribute('data-state');
      return;
    }
    host.hidden = false;
    host.removeAttribute('hidden');
    clear(host);
    var abstained = Boolean(data && data.status === 'nothing_known');
    host.setAttribute('data-state', abstained ? 'abstained' : 'routed');
    host.appendChild(el('p', 'eyebrow', 'CONFIDENCE ROUTER & TRAVERSAL'));
    if (router) {
      host.appendChild(recallTelemetryRows([
        ['ROUTE', router.route !== undefined ? String(router.route) : '—'],
        ['CONFIDENCE', recallNumberLabel(router.confidence, 2)],
        ['TAU', recallNumberLabel(router.tau !== undefined ? router.tau : 0.55, 2)],
        ['POLICY', router.policy !== undefined ? String(router.policy) : '—'],
        ['ROUNDS', recallNumberLabel(router.rounds, 0)],
        ['LLM CALLS', recallNumberLabel(router.llmCalls, 0)]
      ]));
    }
    if (traversal) {
      host.appendChild(recallTelemetryRows([
        ['MAX DEPTH', recallNumberLabel(traversal.maxDepth, 0)],
        ['BEAM WIDTH', recallNumberLabel(traversal.beamWidth, 0)],
        ['CHAINS SCORED', recallNumberLabel(traversal.chainsScored, 0)],
        ['GAIN EDGES USED', recallNumberLabel(traversal.gainEdgesUsed, 0)],
        ['EVIDENCE LINKS USED', recallNumberLabel(traversal.evidenceLinksUsed, 0)],
        ['SUBJECT MENTIONS USED', recallNumberLabel(traversal.subjectMentionsUsed, 0)]
      ]));
    }
    var codes = recallReasonCodes(data);
    host.appendChild(el('p', 'small mono', 'REASON CODES · ' + (codes.length ? codes.join(' · ') : '—')));
    var reason = recallAbstentionReason(data);
    if (reason) {
      host.appendChild(el('p', 'small', (abstained ? 'ABSTAINED · ' : 'TRAVERSAL NOTE · ') + reason));
    }
  }

  function recallPayload() {
    var payload = {
      query: ($('recall-query') && $('recall-query').value ? $('recall-query').value : '').trim(),
      k: Math.max(1, Math.min(100, Math.trunc(Number($('recall-k') && $('recall-k').value) || 8))),
      maxTokens: Math.max(1, Math.trunc(Number($('recall-max-tokens') && $('recall-max-tokens').value) || 2000)),
      includeHistory: Boolean($('recall-history') && $('recall-history').checked),
      rerank: Boolean($('recall-rerank') && $('recall-rerank').checked)
    };
    var selected = recallSelectedScopes();
    if (selected.length === 0) payload.scope = '*';
    else if (selected.length === 1) payload.scope = selected[0];
    else payload.scopeIds = selected.slice();
    var asOf = recallAsOfValue();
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
    renderRecallRouterSummary(null);
    host.appendChild(el('div', 'panel__body')).appendChild(loading('RUNNING 5-ARM RECALL'));
    if (submit) submit.disabled = true;
    setStatus('busy', 'RECALLING');
    var payload = recallPayload();
    request('/v1/recall', { body: payload }).then(function (data) {
      state.recall = data;
      renderRecall(data, payload);
    }).catch(function (error) {
      clear(host);
      renderRecallRouterSummary(null);
      host.appendChild(errorPanel('RECALL FAILED', error));
      notify('error', 'RECALL FAILED · ' + error.message);
    }).then(function () {
      if (submit) submit.disabled = false;
      setStatus('online', 'CONNECTED');
    });
  }

  function renderRecallScopeFacets(facets) {
    var box = el('div', 'scope-facets');
    box.setAttribute('role', 'status');
    box.setAttribute('aria-label', 'Scope facets');
    box.appendChild(el('p', 'eyebrow', 'SCOPE FACETS'));
    var row = el('div', 'scope-facets__row');
    facets.forEach(function (facet) {
      if (!facet) return;
      var label = String(facet.scopeId || '—') + ' · ' + String(facet.count !== undefined ? facet.count : '—');
      row.appendChild(el('span', 'scope-facets__chip mono', label));
    });
    box.appendChild(row);
    return box;
  }

  function renderRecall(data, requestEcho) {
    var host = $('recall-results');
    if (!host) return;
    clear(host);
    var items = (data && data.items) || [];
    var stats = (data && data.stats) || {};
    var abstained = Boolean(data && (data.status === 'nothing_known' || stats.abstained));
    renderRecallRouterSummary(data);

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

    var facets = Array.isArray(data && data.scopeFacets) ? data.scopeFacets : [];
    if (facets.length) host.appendChild(renderRecallScopeFacets(facets));

    if (abstained) {
      var abstain = el('div', 'abstain');
      abstain.appendChild(el('h2', 'abstain__title', 'NOTHING KNOWN'));
      var queriedLabel = requestEcho.scope
        ? String(requestEcho.scope)
        : (Array.isArray(requestEcho.scopeIds) ? requestEcho.scopeIds.join(', ') : scopeLabel(scopeValue()));
      abstain.appendChild(el('p', 'small', 'Cortex abstained honestly: no item cleared the fused relevance floor for "' + (requestEcho.query || '') + '" in ' + queriedLabel + '.'));
      abstain.appendChild(el('p', 'small muted', 'An empty result is a signal, not a failure. Record evidence or lower minRelevance deliberately.'));
      var abstainReason = recallAbstentionReason(data);
      if (abstainReason) abstain.appendChild(el('p', 'small mono', 'REASON · ' + abstainReason));
      var abstainCodes = recallReasonCodes(data);
      if (abstainCodes.length) abstain.appendChild(el('p', 'small muted', 'ROUTER CODES · ' + abstainCodes.join(' · ')));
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
    if (item.scopeId) tags.appendChild(el('span', 'badge badge--scope mono', String(item.scopeId)));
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
    if (item.scopeId) tags.appendChild(el('span', 'badge badge--scope mono', String(item.scopeId)));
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
