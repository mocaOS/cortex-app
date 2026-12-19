/** Client runtime, part 3: provenance inspector, derivation chain, signed actions. */

export const CLIENT_PROVENANCE = `
  function renderProvenance(node) {
    var body = $('provenance-body');
    if (!body) return;
    clear(body);
    if (!node) {
      body.appendChild(el('div', 'inspector__empty', 'SELECT A NODE ON THE CANVAS\\nTO INSPECT PROVENANCE, TIME, SIGNATURE AND DEPENDENTS'));
      return;
    }
    var top = el('div', 'actions');
    top.appendChild(typeBadge(node.type));
    if (node.type === 'belief') top.appendChild(badge(node.standing));
    body.appendChild(top);

    var data = node.data || {};
    var heading = node.type === 'entity' ? (data.name || node.label) : (data.claimKey || data.name || node.label);
    body.appendChild(el('h2', 'view__title', heading));
    if (node.content) body.appendChild(el('p', 'claim-card__content', node.content));

    if (node.type === 'belief') {
      body.appendChild(kv([
        ['BELIEF ID', node.id],
        ['CLAIM KEY', data.claimKey],
        ['KIND', data.kind],
        ['STANDING', data.standing || node.standing],
        ['INTEGRITY', data.integrity],
        ['ASSERTED BY', data.authorPrincipalId],
        ['RECORDED BY', data.ownerPrincipalId || data.authorPrincipalId],
        ['BUILDER MODEL', data.builderModel],
        ['BUILDER ENDPOINT', data.builderEndpoint],
        ['VALID AT', formatTime(data.validAt)],
        ['INVALID AT', formatTime(data.invalidAt)],
        ['RECORDED AT', formatTime(data.recordedAt)],
        ['PAYLOAD HASH', data.payloadHash],
        ['SEQ', data.seq]
      ]));
      body.appendChild(signatureBlock(data));
      var whyHost = el('div');
      whyHost.appendChild(loading('RESOLVING DERIVATION CHAIN'));
      body.appendChild(el('h3', 'section-label', 'WHY · DERIVATION TO SIGNED EVIDENCE'));
      body.appendChild(whyHost);
      loadWhy(node, whyHost);
    } else if (node.type === 'evidence') {
      body.appendChild(kv([
        ['EVIDENCE ID', node.id],
        ['CONTENT HASH', data.contentHash],
        ['SOURCE URI', data.sourceUri],
        ['INTEGRITY', data.integrity],
        ['MIME TYPE', data.media && data.media.mimeType],
        ['MEDIA SHA256', data.media && data.media.sha256],
        ['RECORDED AT', formatTime(data.recordedAt)],
        ['SEQ', data.seq]
      ]));
      if (data.media) {
        body.appendChild(renderEvidenceMedia(data.media, node.id));
      } else if (typeof data.mediaType === 'string' && data.mediaType.indexOf('image/') === 0) {
        // Metadata-only view of a raster record (e.g. an evidence summary that
        // omits the inline payload): the route is still the safe preview, and
        // a shredded payload degrades to the unavailable notice.
        body.appendChild(renderEvidenceMedia({
          mimeType: data.mediaType,
          sha256: data.mediaSha256,
          caption: data.title
        }, node.id));
      }
      body.appendChild(signatureBlock(data));
      var quote = data.quote || data.content || quotes[node.id];
      if (quote && quote !== node.content) {
        var quoteBox = el('blockquote', 'quote', quote);
        body.appendChild(quoteBox);
      }
      body.appendChild(el('p', 'small muted', 'Evidence is immutable. Forgetting tombstones the value, blocks dependent rebuilds and writes a signed audit entry.'));
    } else {
      body.appendChild(kv([
        ['ENTITY ID', node.id],
        ['NAME', data.name],
        ['KIND', data.kind],
        ['NORMALIZED', data.normalizedName],
        ['CREATED BY', data.createdBy],
        ['CREATED AT', formatTime(data.createdAt)]
      ]));
      body.appendChild(el('p', 'small muted', 'Entities are extracted anchors. Their degree reflects mentions in beliefs and evidence.'));
    }

    var actions = el('div', 'actions');
    if (node.type === 'belief') {
      actions.appendChild(mutatingButton('RETRACT / FORGET', 'btn--danger btn--small', function () { retractNode(node, 'belief'); }));
      actions.appendChild(button('COPY OKF V0.2 MARKDOWN', 'btn--small', function () { copyOkfMarkdown(node); }));
      actions.appendChild(button('COPY ID', 'btn--small', function () { copyText(node.id); }));
    } else if (node.type === 'evidence') {
      actions.appendChild(mutatingButton('RETRACT / FORGET', 'btn--danger btn--small', function () { retractNode(node, 'evidence'); }));
      actions.appendChild(button('COPY OKF V0.2 MARKDOWN', 'btn--small', function () { copyOkfMarkdown(node); }));
      actions.appendChild(button('COPY ID', 'btn--small', function () { copyText(node.id); }));
    } else {
      actions.appendChild(button('FOCUS NEIGHBORHOOD', 'btn--accent btn--small', function () { focusEntity(data.name || node.label); }));
      actions.appendChild(button('COPY ID', 'btn--small', function () { copyText(node.id); }));
    }
    body.appendChild(actions);
    applyWriteCapability();
  }

  /** A mutating control that disappears entirely for a read-only key. */
  function mutatingButton(label, cls, handler) {
    return gateWriteControl(button(label, cls, handler));
  }

  function signatureBlock(data) {
    var box = el('div', 'panel');
    var head = el('div', 'panel__head');
    head.appendChild(el('span', 'panel__title', 'ED25519 SIGNATURE'));
    var signed = Boolean(data && data.signature);
    var tag = el('span', 'badge', signed ? 'SIGNATURE PRESENT' : 'NOT IN THIS LISTING');
    tag.setAttribute('data-standing', signed ? 'corroborated' : 'proposed');
    head.appendChild(tag);
    box.appendChild(head);
    var body = el('div', 'panel__body');
    body.appendChild(el('p', 'mono small', signed ? String(data.signature) : 'Belief listings return the payload hash and standing; the signature blob is checked by POST /v1/verify.'));
    body.appendChild(el('p', 'small muted', signed ? 'Locally attached Ed25519 signature. Run POST /v1/verify in Audit to check chain continuity and signature validity.' : 'Absence here does not mean unsigned — verify the chain before judging.'));
    box.appendChild(body);
    return box;
  }

  function selectNode(node) {
    state.selected = node;
    drawGraph();
    renderProvenance(node);
  }

  function loadWhy(node, host) {
    var scope = (node && node.scopeId) || writeScopeValue();
    var reqGen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    request('/v1/graph?scope=' + enc(scope) + '&belief_id=' + enc(node.id) + '&depth=4').then(function (data) {
      if (typeof currentClientGeneration === 'function' && reqGen !== currentClientGeneration()) return;
      if (!state.selected || state.selected.id !== node.id) return;
      clear(host);
      if (!data || !data.why) {
        host.appendChild(el('div', 'empty', 'NO DERIVATION RECORDED FOR THIS BELIEF'));
        return;
      }
      var summary = el('div', 'stats-strip');
      var rows = [
        ['EVIDENCE CHECKED', (data.stats && data.stats.evidence) || '—'],
        ['DERIVATIONS', (data.stats && data.stats.derivations) || '—'],
        ['CONTESTED', (data.contested && data.contested.length) || 0]
      ];
      rows.forEach(function (row) {
        var stat = el('div', 'stat');
        stat.appendChild(el('div', 'stat__label', row[0]));
        stat.appendChild(el('div', 'stat__value', row[1]));
        summary.appendChild(stat);
      });
      host.appendChild(summary);
      renderWhyChain(host, data.why, 0);
      if (data.contested && data.contested.length) {
        host.appendChild(el('h3', 'section-label', 'CONFLICTING CLAIMS'));
        data.contested.forEach(function (claim) {
          if (!claim || claim.id === node.id) return;
          var card = el('div', 'result-card');
          var top = el('div', 'result-card__top');
          top.appendChild(badge(claim.standing));
          top.appendChild(mono(shortId(claim.id)));
          card.appendChild(top);
          card.appendChild(el('p', 'result-card__content', claim.content));
          card.appendChild(el('p', 'result-card__meta', 'ASSERTED BY ' + (claim.authorPrincipalId || '—')));
          host.appendChild(card);
        });
      }
    }).catch(function (error) {
      if (!state.selected || state.selected.id !== node.id) return;
      clear(host);
      host.appendChild(errorPanel('DERIVATION UNAVAILABLE', error));
    });
  }

  function renderWhyChain(host, why, depth) {
    if (!why || depth > 10) return;
    var box = el('div', 'chain');
    var head = el('div', 'chain__head');
    head.appendChild(badge(why.standing));
    head.appendChild(mono(shortId(why.beliefId)));
    box.appendChild(head);
    box.appendChild(el('p', 'chain__claim', why.content || why.claimKey || '—'));
    box.appendChild(mono('CLAIM ' + (why.claimKey || '—'), 'muted small'));

    (why.derivedFrom || []).forEach(function (edge) {
      if (!edge) return;
      var edgeBox = el('div', 'chain__edge' + (edge.active === false ? ' is-inactive' : ''));
      var label = el('div', 'chain__edge-label', (edge.parentType || 'node') + ' · ' + (edge.edgeStrength || 'weak') + (edge.active === false ? ' · inactive' : '') + ' · ' + shortId(edge.parentId));
      edgeBox.appendChild(label);
      if (edge.parentType === 'evidence' && edge.evidence) {
        var quote = quotes[edge.parentId] || '';
        if (quote) {
          var block = el('blockquote', 'quote', quote);
          var cite = el('cite');
          cite.textContent = (edge.evidence.sourceUri || edge.parentId) + ' · hash ' + String(edge.evidence.contentHash || '').slice(0, 16);
          block.appendChild(cite);
          edgeBox.appendChild(block);
        }
        var flags = el('div', 'actions');
        flags.appendChild(el('span', 'badge', quote ? 'QUOTE VERIFIED' : 'QUOTE NOT RETURNED'));
        flags.appendChild(el('span', 'badge', edge.evidence.status ? String(edge.evidence.status).toUpperCase() : 'STATUS UNKNOWN'));
        edgeBox.appendChild(flags);
        edgeBox.appendChild(kv([['EVIDENCE ID', edge.parentId], ['CONTENT HASH', edge.evidence.contentHash], ['SOURCE URI', edge.evidence.sourceUri]]));
      } else if (edge.node) {
        renderWhyChain(edgeBox, edge.node, depth + 1);
      } else {
        edgeBox.appendChild(kv([['PARENT ID', edge.parentId], ['EDGE', edge.edgeStrength]]));
      }
      box.appendChild(edgeBox);
    });
    host.appendChild(box);
  }

  function copyText(value) {
    var text = String(value || '');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { notify('ok', 'COPIED · ' + shortId(text)); }, function () { notify('error', 'COPY FAILED'); });
    } else {
      notify('info', text);
    }
  }

  function copyLongText(value, label) {
    var text = String(value || '');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { notify('ok', label || 'COPIED'); }, function () { notify('error', 'COPY FAILED'); });
    } else {
      notify('info', label || text);
    }
  }

  function retractNode(node, kind) {
    var dependents = kind === 'evidence' ? citingNodes(node) : dependentNodes(node);
    var lines = [];
    if (kind === 'evidence') {
      lines.push('Tombstone evidence ' + shortId(node.id) + '.');
      lines.push('Every belief citing this evidence will be retracted and queued for rebuild.');
    } else {
      lines.push('Retract belief ' + shortId(node.id) + ' (' + (node.standing || 'unknown') + ').');
      lines.push('The record stays auditable; a signed tombstone is written and dependent claims are retracted.');
    }
    openConfirm({
      eyebrow: 'FORGET · SIGNED + AUDITED',
      title: kind === 'evidence' ? 'Retract evidence + dependents?' : 'Retract this belief?',
      lines: lines,
      dependents: dependents,
      requireReason: true,
      confirmLabel: 'RETRACT / FORGET',
      onConfirm: function (reason) {
        var payload = { scope: (node && node.scopeId) || writeScopeValue(), reason: reason };
        if (kind === 'evidence') payload.evidenceId = node.id; else payload.beliefId = node.id;
        request('/v1/forget', { body: payload }).then(function (data) {
          var retractedBeliefs = data.retracted_belief_ids || data.retractedBeliefIds || [];
          var retractedEvidence = data.retracted_evidence_ids || data.retractedEvidenceIds || [];
          var tombstones = data.tombstone_ids || data.tombstoneIds || [];
          if (typeof governanceRememberTombstones === 'function') governanceRememberTombstones(tombstones);
          notify('ok', 'FORGOTTEN · ' + retractedBeliefs.length + ' beliefs · ' + retractedEvidence.length + ' evidence · tombstone ' + shortId(tombstones[0] || ''));
          state.selected = null;
          state.graph = null;
          state.pending = null;
          loadGraph();
        }).catch(function (error) { notify('error', 'FORGET FAILED · ' + error.message); });
      }
    });
  }
`;
