/** Client runtime, part 4: human curator governance queue. */

export const CLIENT_CURATOR = `
  function beliefsFromPayload(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    var keys = ['pending', 'beliefs', 'items', 'proposals', 'queue'];
    for (var i = 0; i < keys.length; i += 1) {
      if (Array.isArray(payload[keys[i]])) return payload[keys[i]];
    }
    if (Array.isArray(payload.groups)) {
      var flat = [];
      payload.groups.forEach(function (group) {
        var entries = group.beliefs || group.claims || group.items || group.proposals || [];
        if (Array.isArray(entries)) entries.forEach(function (entry) { flat.push(entry && entry.belief ? entry.belief : entry); });
      });
      return flat;
    }
    return [];
  }

  function normalizeBelief(entry) {
    if (!entry) return null;
    var belief = entry.belief && entry.belief.id ? entry.belief : entry;
    if (!belief.id) return null;
    var citations = belief.citations || entry.citations || [];
    return {
      id: belief.id,
      scopeId: belief.scopeId || belief.scope_id || scopeValue(),
      claimKey: belief.claimKey || belief.claim_key || belief.normalizedClaim || ('claim:' + shortId(belief.id)),
      content: belief.content || '',
      standing: belief.standing || 'proposed',
      integrity: belief.integrity,
      kind: belief.kind,
      authorPrincipalId: belief.authorPrincipalId || belief.author_principal_id || belief.assertedBy || '—',
      ownerPrincipalId: belief.ownerPrincipalId || belief.recordedBy,
      builderModel: belief.builderModel || belief.builder_model,
      builderEndpoint: belief.builderEndpoint || belief.builder_endpoint,
      payloadHash: belief.payloadHash || belief.payload_hash,
      signature: belief.signature,
      sequence: belief.seq,
      recordedAt: belief.recordedAt || belief.recorded_at,
      validAt: belief.validAt,
      invalidAt: belief.invalidAt,
      citations: citations,
      contestedAlternatives: belief.contestedAlternatives || []
    };
  }

  function curatedGroups(beliefs) {
    var groups = {};
    var order = [];
    beliefs.forEach(function (entry) {
      var belief = normalizeBelief(entry);
      if (!belief) return;
      var key = belief.claimKey || belief.id;
      if (!groups[key]) { groups[key] = []; order.push(key); }
      groups[key].push(belief);
    });
    return order.map(function (key) { return { claimKey: key, beliefs: groups[key] }; });
  }

  function groupMetrics(group) {
    var principals = {};
    var roots = {};
    var quotesCount = 0;
    group.beliefs.forEach(function (belief) {
      if (belief.authorPrincipalId && belief.authorPrincipalId !== '—') principals[belief.authorPrincipalId] = true;
      (belief.citations || []).forEach(function (citation) {
        var root = citation.contentHash || citation.evidenceId;
        if (root) roots[root] = true;
        if (citation.quote) quotesCount += 1;
      });
    });
    return {
      principals: Object.keys(principals).length,
      roots: Object.keys(roots).length,
      quotes: quotesCount,
      claims: group.beliefs.length
    };
  }

  function renderCuratorGroups(groups, sourceNote) {
    var host = $('curator-groups');
    var note = $('curator-note');
    if (!host) return;
    clear(host);
    if (note) note.textContent = sourceNote || '';
    if (!groups.length) {
      host.appendChild(el('div', 'empty', 'NO PROPOSED, CORROBORATED OR CONTESTED BELIEFS IN THIS SCOPE'));
      return;
    }
    var summary = el('div', 'stats-strip');
    var pendingCount = 0;
    var contestedCount = 0;
    groups.forEach(function (group) {
      group.beliefs.forEach(function (belief) {
        pendingCount += 1;
        if (belief.standing === 'contested') contestedCount += 1;
      });
    });
    [['CLAIM GROUPS', groups.length], ['OPEN CLAIMS', pendingCount], ['CONTESTED', contestedCount]].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      summary.appendChild(stat);
    });
    host.appendChild(summary);

    groups.forEach(function (group) {
      var metrics = groupMetrics(group);
      var card = el('article', 'group');
      var head = el('div', 'group__head');
      var left = el('div');
      left.appendChild(el('h2', 'view__title', group.claimKey));
      left.appendChild(el('p', 'small muted', metrics.claims + ' claims · ' + metrics.principals + ' distinct principals · ' + metrics.roots + ' evidence roots · ' + metrics.quotes + ' quotes'));
      head.appendChild(left);
      var flags = el('div', 'actions');
      if (metrics.principals > 1) flags.appendChild(el('span', 'badge', 'MULTI-PRINCIPAL'));
      if (metrics.claims > 1) flags.appendChild(el('span', 'badge', 'CONFLICT'));
      head.appendChild(flags);
      card.appendChild(head);

      var grid = el('div', 'group__claims');
      group.beliefs.forEach(function (belief) { grid.appendChild(renderClaimCard(belief)); });
      card.appendChild(grid);
      host.appendChild(card);
    });
  }

  function renderClaimCard(belief) {
    var card = el('section', 'claim-card');
    var top = el('div', 'claim-card__top');
    var tags = el('div', 'actions');
    tags.appendChild(badge(belief.standing));
    tags.appendChild(mono(shortId(belief.id)));
    top.appendChild(tags);
    top.appendChild(mono(formatTime(belief.recordedAt), 'muted small'));
    card.appendChild(top);

    card.appendChild(el('p', 'claim-card__content', belief.content || '—'));
    card.appendChild(kv([
      ['SCOPE', belief.scopeId],
      ['ASSERTED BY', belief.authorPrincipalId],
      ['MODEL', belief.builderModel],
      ['ENDPOINT', belief.builderEndpoint],
      ['PAYLOAD HASH', belief.payloadHash],
      ['VALID AT', formatTime(belief.validAt)],
      ['INVALID AT', formatTime(belief.invalidAt)]
    ]));

    if (belief.citations && belief.citations.length) {
      card.appendChild(el('h3', 'section-label', 'CITED EVIDENCE · ' + belief.citations.length));
      var citations = el('div', 'claim-card__citations');
      belief.citations.slice(0, 6).forEach(function (citation) {
        var quote = el('blockquote', 'quote', citation.quote || '[quote not returned]');
        var cite = el('cite');
        cite.textContent = (citation.sourceUri || citation.evidenceId || '') + ' · ' + String(citation.contentHash || '').slice(0, 16);
        quote.appendChild(cite);
        citations.appendChild(quote);
      });
      card.appendChild(citations);
    } else {
      card.appendChild(el('p', 'small muted', 'No citation quotes returned for this claim.'));
    }

    var contests = belief.contestedAlternatives || [];
    if (contests.length) {
      card.appendChild(el('h3', 'section-label', 'CONTESTING CLAIMS'));
      contests.forEach(function (alternative) {
        var alt = el('div', 'result-card');
        var altTop = el('div', 'result-card__top');
        altTop.appendChild(badge(alternative.standing));
        altTop.appendChild(mono(shortId(alternative.beliefId)));
        alt.appendChild(altTop);
        alt.appendChild(el('p', 'result-card__content', alternative.content || ''));
        alt.appendChild(el('p', 'result-card__meta', 'BY ' + (alternative.authorPrincipalId || '—')));
        card.appendChild(alt);
      });
    }

    var actions = el('div', 'actions');
    var approve = button('APPROVE', 'btn--accent btn--small', function () { approveBelief(belief); });
    if (!belief.payloadHash) {
      approve.disabled = true;
      approve.title = 'payloadHash missing from this listing';
    }
    actions.appendChild(approve);
    actions.appendChild(button('RETRACT', 'btn--danger btn--small', function () { retractBeliefFromQueue(belief); }));
    card.appendChild(actions);
    return card;
  }

  function bindCurator() {
    var refresh = $('curator-refresh');
    if (refresh) refresh.addEventListener('click', function () { state.pending = null; loadCurator(); });
  }

  function loadCurator() {
    var host = $('curator-groups');
    if (!host) return;
    clear(host);
    host.appendChild(loading('LOADING CURATOR QUEUE · ' + scopeValue()));
    var scope = scopeValue();
    request('/v1/curator/pending').then(function (data) {
      renderCuratorGroups(curatedGroups(beliefsFromPayload(data)), 'SOURCE · GET /v1/curator/pending · all scopes');
    }).catch(function (error) {
      if (error.status !== 404 && error.status !== 405 && error.status !== 501) {
        clear(host);
        host.appendChild(errorPanel('CURATOR QUEUE UNAVAILABLE', error));
        return;
      }
      Promise.all([
        settle('/v1/recall', { body: { scope: scope, query: '', k: 100, maxTokens: 8000, includeHistory: true, minStanding: 'proposed' } }),
        settle('/v1/graph?scope=' + enc(scope))
      ]).then(function (results) {
        var beliefs = [];
        var reviewable = { proposed: true, corroborated: true, contested: true };
        if (results[0].ok && results[0].data && results[0].data.items) {
          results[0].data.items.forEach(function (item) {
            if (item && item.type === 'belief' && reviewable[String(item.standing)]) beliefs.push(item);
          });
        }
        if (results[1].ok && results[1].data && results[1].data.contested) {
          results[1].data.contested.forEach(function (belief) { if (belief && belief.id) beliefs.push(belief); });
        }
        if (!results[0].ok && !results[1].ok) {
          clear(host);
          host.appendChild(errorPanel('CURATOR QUEUE UNAVAILABLE', results[0].error));
          return;
        }
        renderCuratorGroups(curatedGroups(beliefs), 'SOURCE · FALLBACK /v1/recall + /v1/graph (daemon has no /v1/curator/pending) · scope-limited');
      });
    });
  }

  function approveBelief(belief) {
    if (!belief.payloadHash) {
      notify('error', 'Cannot approve without the exact payloadHash.');
      return;
    }
    openConfirm({
      eyebrow: 'HUMAN APPROVAL · OFF-AGENT',
      title: 'Approve "' + (belief.claimKey || shortId(belief.id)) + '"?',
      lines: [
        'Belief ' + shortId(belief.id) + ' moves toward accepted standing under your curator principal.',
        'payloadHash ' + belief.payloadHash,
        'The approval is signed and appended to the hash-chained audit log.'
      ],
      danger: false,
      confirmLabel: 'APPROVE',
      onConfirm: function () {
        request('/v1/approve', {
          body: { scope: scopeValue(), beliefId: belief.id, payloadHash: belief.payloadHash },
          curator: true
        }).then(function (data) {
          var approved = data && data.approvedBy ? data.approvedBy : 'curator';
          notify('ok', 'APPROVED · ' + shortId(belief.id) + ' by ' + approved);
          state.pending = null;
          loadCurator();
        }).catch(function (error) {
          if (error.status === 404 || error.status === 405) {
            notify('error', 'APPROVAL ROUTE MISSING · POST /v1/approve not enabled on this daemon');
          } else if (error.status === 401 || error.status === 403) {
            notify('error', 'CURATOR TOKEN REJECTED · set a human/curator token in the header');
          } else {
            notify('error', 'APPROVAL FAILED · ' + error.message);
          }
        });
      }
    });
  }

  function retractBeliefFromQueue(belief) {
    openConfirm({
      eyebrow: 'CURATOR RETRACTION · SIGNED + AUDITED',
      title: 'Retract "' + (belief.claimKey || shortId(belief.id)) + '"?',
      lines: [
        'Belief ' + shortId(belief.id) + ' is tombstoned, not deleted.',
        'Dependent claims are retracted and queued for rebuild.'
      ],
      requireReason: true,
      confirmLabel: 'RETRACT',
      onConfirm: function (reason) {
        request('/v1/forget', { body: { scope: scopeValue(), beliefId: belief.id, reason: reason } }).then(function (data) {
          var retracted = data.retracted_belief_ids || data.retractedBeliefIds || [];
          notify('ok', 'RETRACTED · ' + retracted.length + ' beliefs · tombstone ' + shortId((data.tombstone_ids || [])[0] || ''));
          state.pending = null;
          loadCurator();
        }).catch(function (error) { notify('error', 'RETRACTION FAILED · ' + error.message); });
      }
    });
  }
`;
