/** Client runtime, part 4: human curator governance queue. */

export const CLIENT_CURATOR = `
  var curatorLoadSeq = 0;
  var conflictOffset = 0;
  var conflictLimit = 50;
  var conflictSeq = 0;

  function curatorGeneration() {
    return typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
  }

  function curatorResetClientState() {
    curatorLoadSeq += 1;
    conflictSeq += 1;
    conflictOffset = 0;
    if (state) state.conflictReceipts = [];
    var conflictsHost = $('conflicts-list');
    if (conflictsHost) clear(conflictsHost);
    var curatorHost = $('curator-groups');
    if (curatorHost) clear(curatorHost);
    var note = $('conflicts-note');
    if (note) {
      note.textContent = '';
      note.hidden = true;
      note.setAttribute('hidden', 'hidden');
      note.setAttribute('data-state', 'ok');
    }
  }

  function curatorForgottenTombstones(data) {
    if (typeof parseForgottenTombstones === 'function') return parseForgottenTombstones(data);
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
      scopeId: belief.scopeId || belief.scope_id || writeScopeValue(),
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
    // Curator approvals/retractions are writes: gate them on the active key.
    applyWriteCapability();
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
    var approve = gateWriteControl(button('APPROVE', 'btn--accent btn--small', function () { approveBelief(belief); }));
    if (!belief.payloadHash) {
      approve.disabled = true;
      approve.title = 'payloadHash missing from this listing';
    }
    actions.appendChild(approve);
    var retract = gateWriteControl(button('RETRACT', 'btn--danger btn--small', function () { retractBeliefFromQueue(belief); }));
    actions.appendChild(retract);
    card.appendChild(actions);
    return card;
  }

  function bindCurator() {
    var refresh = $('curator-refresh');
    if (refresh) refresh.addEventListener('click', function () { state.pending = null; loadCurator(); });
    var conflicts = $('conflicts-refresh');
    if (conflicts) conflicts.addEventListener('click', function () { loadConflicts(conflictOffset); });
  }

  function loadCurator() {
    var host = $('curator-groups');
    if (!host) return;
    var seq = ++curatorLoadSeq;
    var gen = curatorGeneration();
    clear(host);
    var scope = writeScopeValue();
    host.appendChild(loading('LOADING CURATOR QUEUE · ' + scopeLabel(scope)));
    loadConflicts(conflictOffset);
    request('/v1/curator/pending').then(function (data) {
      if (seq !== curatorLoadSeq || gen !== curatorGeneration()) return;
      renderCuratorGroups(curatedGroups(beliefsFromPayload(data)), 'SOURCE · GET /v1/curator/pending · all scopes');
    }).catch(function (error) {
      if (seq !== curatorLoadSeq || gen !== curatorGeneration()) return;
      if (error.status !== 404 && error.status !== 405 && error.status !== 501) {
        clear(host);
        host.appendChild(errorPanel('CURATOR QUEUE UNAVAILABLE', error));
        return;
      }
      Promise.all([
        settle('/v1/recall', { body: { scope: scope, query: '', k: 100, maxTokens: 8000, includeHistory: true, minStanding: 'proposed' } }),
        settle('/v1/graph?scope=' + enc(scope) + '&mode=contested&limit=50')
      ]).then(function (results) {
        if (seq !== curatorLoadSeq || gen !== curatorGeneration()) return;
        var beliefs = [];
        var seenIds = {};
        function pushBelief(entry) {
          if (!entry) return;
          var id = entry.id !== undefined && entry.id !== null ? String(entry.id) : '';
          if (id) {
            if (seenIds[id]) return;
            seenIds[id] = true;
          }
          beliefs.push(entry);
        }
        var reviewable = { proposed: true, corroborated: true, contested: true };
        if (results[0].ok && results[0].data && results[0].data.items) {
          results[0].data.items.forEach(function (item) {
            if (item && item.type === 'belief' && reviewable[String(item.standing)]) pushBelief(item);
          });
        }
        if (results[1].ok && results[1].data && results[1].data.contested) {
          results[1].data.contested.forEach(function (belief) {
            if (belief && belief.id) pushBelief(belief);
          });
        }
        if (!results[0].ok && !results[1].ok) {
          clear(host);
          host.appendChild(errorPanel('CURATOR QUEUE UNAVAILABLE', results[0].error));
          return;
        }
        renderCuratorGroups(curatedGroups(beliefs), 'SOURCE · FALLBACK /v1/recall + /v1/graph?mode=contested&limit=50 (daemon has no /v1/curator/pending) · scope-limited');
      });
    });
  }

  // ---- open conflicts: side-by-side verified quotes + signed resolution ----

  /**
   * Every open contradiction the daemon reports for this scope.
   *
   * The list is never faked: a 404/403/5xx renders the plain reason plus the
   * raw detail inline, so an unreadable panel can never look like "no
   * conflicts". Resolution is a signed curator act — accept one side or retract
   * both — and the resulting receipt stays visible above the refreshed list.
   */
  function loadConflicts(offset) {
    var host = $('conflicts-list');
    var note = $('conflicts-note');
    if (!host) return Promise.resolve();
    conflictOffset = offset === undefined || offset === null
      ? Math.max(0, Number(conflictOffset) || 0)
      : Math.max(0, Number(offset) || 0);
    var seq = ++conflictSeq;
    var gen = curatorGeneration();
    clear(host);
    var scope = writeScopeValue();
    var label = scopeLabel(scope);
    host.appendChild(loading('LOADING OPEN CONFLICTS · ' + label));
    if (note) {
      note.textContent = '';
      note.hidden = true;
      note.setAttribute('hidden', 'hidden');
    }
    var path = '/v1/conflicts?scope=' + enc(scope) + '&limit=' + conflictLimit + '&offset=' + conflictOffset;
    return settle(path).then(function (result) {
      if (seq !== conflictSeq || gen !== curatorGeneration()) return;
      clear(host);
      if (!result.ok) {
        if (note) {
          note.textContent = 'Open conflicts could not be read for ' + label + '.';
          note.hidden = false;
          note.removeAttribute('hidden');
          note.setAttribute('data-state', 'error');
        }
        host.appendChild(actionFailurePanel('CONFLICTS UNAVAILABLE', result.error));
        return;
      }
      if (note) note.setAttribute('data-state', 'ok');
      var data = result.data || {};
      var groups = data.conflicts || [];
      if (!Array.isArray(groups)) groups = [];
      var offsetValue = Number(data.offset);
      if (!isFinite(offsetValue) || offsetValue < 0) offsetValue = conflictOffset;
      var limitValue = Number(data.limit);
      if (!isFinite(limitValue) || limitValue <= 0) limitValue = conflictLimit;
      var hasTotal = data.totalGroups !== undefined && data.totalGroups !== null && isFinite(Number(data.totalGroups));
      var total = hasTotal ? Math.max(0, Number(data.totalGroups)) : offsetValue + groups.length;
      var hasMore = data.hasMore === true || (offsetValue + groups.length < total);
      renderConflictReceipts(host);
      var summary = el('div', 'stats-strip');
      [['OPEN CONFLICTS', total], ['SCOPE', label], ['ACTION MODEL', 'SIGNED ACT']].forEach(function (row) {
        var stat = el('div', 'stat');
        stat.appendChild(el('div', 'stat__label', row[0]));
        stat.appendChild(el('div', 'stat__value', row[1]));
        summary.appendChild(stat);
      });
      host.appendChild(summary);
      if (!groups.length) {
        host.appendChild(el('div', 'empty', 'NO OPEN CONTRADICTIONS IN ' + label.toUpperCase()));
        if (offsetValue > 0) {
          var back = el('div', 'actions');
          back.appendChild(button('Prev', '', function () {
            loadConflicts(Math.max(0, offsetValue - limitValue));
          }));
          host.appendChild(back);
        }
        return;
      }
      if (note) note.textContent = 'SOURCE · GET /v1/conflicts?scope=' + label +
        '&limit=' + limitValue + '&offset=' + offsetValue + ' · resolution is signed into the audit chain';
      if (note) {
        note.hidden = false;
        note.removeAttribute('hidden');
      }
      groups.forEach(function (group) { host.appendChild(renderConflictGroup(group)); });
      if (hasMore || offsetValue > 0 || total > groups.length) {
        var from = offsetValue + 1;
        var to = offsetValue + groups.length;
        var paging = el('div', 'actions');
        paging.appendChild(el('span', 'small muted',
          'SHOWING ' + from + '–' + to + ' OF ' + total + ' CONFLICT GROUP' + (total === 1 ? '' : 'S')));
        var prev = button('Prev', '', function () {
          loadConflicts(Math.max(0, offsetValue - limitValue));
        });
        prev.disabled = offsetValue <= 0;
        paging.appendChild(prev);
        if (hasMore) {
          var next = button('Next', '', function () {
            loadConflicts(offsetValue + limitValue);
          });
          paging.appendChild(next);
        }
        host.appendChild(paging);
      }
      applyWriteCapability();
    });
  }

  function conflictSideCard(candidate) {
    var card = el('section', 'claim-card claim-card--conflict');
    var top = el('div', 'claim-card__top');
    var tags = el('div', 'actions');
    tags.appendChild(badge(candidate.standing));
    tags.appendChild(mono(shortId(candidate.beliefId)));
    top.appendChild(tags);
    top.appendChild(mono(formatTime(candidate.recordedAt), 'muted small'));
    card.appendChild(top);

    card.appendChild(el('p', 'claim-card__content', candidate.content || '—'));
    card.appendChild(kv([
      ['ASSERTED BY', candidate.assertedBy],
      ['KIND', candidate.kind],
      ['VALID FROM', formatTime(candidate.validAt)],
      ['VALID UNTIL', formatTime(candidate.invalidAt)],
      ['DERIVED FROM', (candidate.derivedFrom || []).length + ' parents']
    ]));

    var quotes = candidate.quotes || [];
    card.appendChild(el('h3', 'section-label', 'VERIFIED QUOTES · ' + quotes.length));
    if (!quotes.length) {
      card.appendChild(el('p', 'small muted', 'No verbatim quote survives for this side — the evidence no longer contains it.'));
    } else {
      var citations = el('div', 'claim-card__citations');
      quotes.slice(0, 4).forEach(function (entry) {
        var quote = el('blockquote', 'quote', entry.quote || '[quote not returned]');
        var cite = el('cite');
        cite.textContent = 'EVIDENCE ' + shortId(entry.evidenceId);
        quote.appendChild(cite);
        citations.appendChild(quote);
      });
      card.appendChild(citations);
    }
    return card;
  }

  function renderConflictGroup(group) {
    var card = el('article', 'group group--conflict');
    var head = el('div', 'group__head');
    var left = el('div');
    left.appendChild(el('h2', 'view__title', group.claimKey || 'claim'));
    var candidates = group.candidates || [];
    left.appendChild(el('p', 'small muted', candidates.length + ' competing sides · detected ' + formatTime(group.detectedAt) + ' · scope ' + (group.scopeId || scopeLabel(writeScopeValue()))));
    head.appendChild(left);
    var flags = el('div', 'actions');
    flags.appendChild(el('span', 'badge', 'OPEN CONTRADICTION'));
    head.appendChild(flags);
    card.appendChild(head);

    var grid = el('div', 'conflict-pair');
    candidates.forEach(function (candidate) {
      var side = el('div', 'conflict-side');
      side.appendChild(conflictSideCard(candidate));
      var actions = el('div', 'actions');
      actions.appendChild(gateWriteControl(button('ACCEPT THIS SIDE', 'btn--accent btn--small', function () {
        resolveConflict(group, 'accept_winner', candidate.beliefId);
      })));
      side.appendChild(actions);
      grid.appendChild(side);
    });
    card.appendChild(grid);

    var footer = el('div', 'actions');
    footer.appendChild(gateWriteControl(button('RETRACT BOTH', 'btn--danger btn--small', function () {
      resolveConflict(group, 'retract_both', '');
    })));
    footer.appendChild(el('span', 'small muted', 'Both actions require a short reason; it is signed into the audit chain.'));
    card.appendChild(footer);
    return card;
  }

  function resolveConflict(group, action, winnerBeliefId) {
    var isWinner = action === 'accept_winner';
    openConfirm({
      eyebrow: 'SIGNED CURATOR ACT · OFF-AGENT',
      title: isWinner ? 'Accept this side of "' + (group.claimKey || 'claim') + '"?' : 'Retract both sides of "' + (group.claimKey || 'claim') + '"?',
      lines: isWinner
        ? [
            'The chosen belief ' + shortId(winnerBeliefId) + ' is promoted to accepted standing.',
            'Every losing side is retracted with your signed reason; dependents cascade.',
            'The adjustment is signed and appended to the hash-chained audit log.'
          ]
        : [
            'Every competing side of this claim key is withdrawn with your signed reason.',
            'The records stay auditable: tombstones are written, nothing is deleted.',
            'The adjustment is signed and appended to the hash-chained audit log.'
          ],
      requireReason: true,
      danger: !isWinner,
      confirmLabel: isWinner ? 'ACCEPT THIS SIDE' : 'RETRACT BOTH',
      onConfirm: function (reason) {
        var gen = curatorGeneration();
        var activeScope = group.scopeId || writeScopeValue();
        var payload = {
          scopeId: activeScope,
          claimKey: group.claimKey,
          action: action,
          reason: reason
        };
        if (isWinner) payload.winnerBeliefId = winnerBeliefId;
        var note = $('conflicts-note');
        if (note) {
          note.textContent = 'SIGNING ' + (isWinner ? 'ACCEPT_WINNER' : 'RETRACT_BOTH') + ' FOR ' + group.claimKey + '…';
          note.hidden = false;
          note.removeAttribute('hidden');
          note.setAttribute('data-state', 'pending');
        }
        settle('/v1/conflicts/resolve', { body: payload, curator: true }).then(function (result) {
          if (gen !== curatorGeneration()) return;
          if (!result.ok) {
            if (note) {
              note.textContent = 'RESOLUTION FAILED · ' + group.claimKey;
              note.hidden = false;
              note.removeAttribute('hidden');
              note.setAttribute('data-state', 'error');
            }
            var host = $('conflicts-list');
            if (host) {
              var failure = actionFailurePanel('RESOLUTION FAILED · ' + group.claimKey, result.error);
              if (host.insertBefore) host.insertBefore(failure, host.firstChild || null);
              else host.appendChild(failure);
            }
            notify('error', 'CONFLICT RESOLUTION FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
            return;
          }
          var resolved = (result.data && result.data.result) || {};
          state.conflictReceipts.unshift({
            claimKey: String(resolved.claimKey || group.claimKey || ''),
            action: String(resolved.action || action),
            scopeId: String(resolved.scopeId || group.scopeId || writeScopeValue()),
            winnerBeliefId: resolved.winnerBeliefId ? String(resolved.winnerBeliefId) : '',
            approvedBeliefId: resolved.approvedBeliefId ? String(resolved.approvedBeliefId) : '',
            retractedBeliefIds: Array.isArray(resolved.retractedBeliefIds) ? resolved.retractedBeliefIds : [],
            at: Date.now()
          });
          if (state.conflictReceipts.length > 6) state.conflictReceipts.length = 6;
          notify('ok', 'CONFLICT ' + (isWinner ? 'RESOLVED · WINNER ACCEPTED' : 'RESOLVED · BOTH RETRACTED'));
          if (typeof invalidateGraphCaches === 'function') invalidateGraphCaches();
          else { state.coreGraph = null; state.graph = null; state.pending = null; }
          loadConflicts(conflictOffset);
        });
      }
    });
  }

  /** The signed standing/audit change of the last resolutions, above the list. */
  function renderConflictReceipts(host) {
    var receipts = state.conflictReceipts || [];
    if (!receipts.length) return;
    var wrap = el('div', 'conflict-receipts');
    wrap.appendChild(el('p', 'eyebrow', 'RESOLUTION RECEIPTS · SIGNED + AUDITED'));
    receipts.forEach(function (receipt) {
      var card = el('div', 'result-card result-card--receipt');
      var top = el('div', 'result-card__top');
      top.appendChild(el('span', 'badge', receipt.action === 'accept_winner' ? 'ACCEPT WINNER' : 'RETRACT BOTH'));
      top.appendChild(mono(receipt.claimKey || '—'));
      card.appendChild(top);
      var retracted = receipt.retractedBeliefIds || [];
      card.appendChild(kv([
        ['STANDING CHANGE', receipt.action === 'accept_winner'
          ? 'WINNER → ACCEPTED · ' + retracted.length + ' LOSING SIDE(S) RETRACTED'
          : 'ALL SIDES RETRACTED · ' + retracted.length + ' BELIEF(S) WITHDRAWN'],
        ['WINNER', receipt.winnerBeliefId ? shortId(receipt.winnerBeliefId) : '—'],
        ['APPROVED BELIEF', receipt.approvedBeliefId ? shortId(receipt.approvedBeliefId) : '—'],
        ['RETRACTED', retracted.length ? retracted.map(shortId).join(' · ') : 'none'],
        ['SCOPE', receipt.scopeId],
        ['RECORDED', formatTime(receipt.at)]
      ]));
      card.appendChild(el('p', 'result-card__meta', 'SIGNED INTO THE HASH-CHAINED AUDIT LOG · VERIFY IN ADVANCED → AUDIT & SYNC'));
      wrap.appendChild(card);
    });
    host.appendChild(wrap);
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
        var gen = curatorGeneration();
        request('/v1/approve', {
          body: { scope: belief.scopeId || belief.scope_id || writeScopeValue(), beliefId: belief.id, payloadHash: belief.payloadHash },
          curator: true
        }).then(function (data) {
          if (gen !== curatorGeneration()) return;
          var approved = data && data.approvedBy ? data.approvedBy : 'curator';
          notify('ok', 'APPROVED · ' + shortId(belief.id) + ' by ' + approved);
          state.pending = null;
          if (typeof invalidateGraphCaches === 'function') invalidateGraphCaches();
          else { state.coreGraph = null; state.graph = null; state.pending = null; }
          loadCurator();
        }).catch(function (error) {
          if (gen !== curatorGeneration()) return;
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
        var gen = curatorGeneration();
        var activeScope = belief.scopeId || belief.scope_id || writeScopeValue();
        request('/v1/forget', { body: { scope: activeScope, beliefId: belief.id, reason: reason } }).then(function (data) {
          if (gen !== curatorGeneration()) return;
          var retracted = data.retracted_belief_ids || data.retractedBeliefIds || [];
          var tombstones = curatorForgottenTombstones(data);
          if (typeof governanceRememberTombstones === 'function') governanceRememberTombstones(tombstones, activeScope);
          notify('ok', 'RETRACTED · ' + retracted.length + ' beliefs · tombstone ' + shortId(tombstones[0] || ''));
          state.pending = null;
          if (typeof invalidateGraphCaches === 'function') invalidateGraphCaches();
          else { state.coreGraph = null; state.graph = null; state.pending = null; }
          loadCurator();
        }).catch(function (error) {
          if (gen !== curatorGeneration()) return;
          notify('error', 'RETRACTION FAILED · ' + error.message);
        });
      }
    });
  }
`;
