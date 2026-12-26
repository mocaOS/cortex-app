/**
 * Client runtime, part 2b: accessible Wave 53 relationship table, selection,
 * search, keyboard traversal and correction impact preview.
 *
 * Everything is rendered with textContent / createElement (no innerHTML).
 * Strings come from the injected translation payload in the config island;
 * source quotes, values and units are inserted verbatim.
 */

export const CLIENT_WORKSHOP = `
  var workshopRows = [];
  var workshopFilteredRows = [];
  var workshopMode = 'empty';
  var workshopErrorText = '';
  var workshopSelectedId = null;
  var workshopFocusedId = null;
  var workshopSearchText = '';
  var workshopRequestSeq = 0;
  var workshopPreviewSeq = 0;
  var workshopPreview = null;
  var workshopPreviewRow = null;
  var workshopPreviewOpener = null;
  var workshopPreviewSubmitted = false;
  var workshopBound = false;
  var workshopSyncingGraph = false;
  var workshopRowElementById = {};

  function workshopConfig() {
    return cfg && cfg.workshopUi && typeof cfg.workshopUi === 'object' ? cfg.workshopUi : {};
  }

  function workshopLocale() {
    return workshopConfig().locale === 'de' ? 'de' : 'en';
  }

  function workshopRawString(key) {
    var strings = workshopConfig().strings || {};
    return Object.prototype.hasOwnProperty.call(strings, key) ? String(strings[key]) : '';
  }

  function workshopT(key, params, fallback) {
    var template = workshopRawString(key) || fallback || key;
    if (!params) return template;
    return template.replace(/\\{([A-Za-z0-9_]+)\\}/g, function (whole, name) {
      return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole;
    });
  }

  function workshopText(value) {
    if (value === undefined || value === null) return '';
    return String(value).replace(/^\\s+|\\s+$/g, '');
  }

  function workshopNumber(value) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value === 'string' && workshopText(value).length > 0) {
      var parsed = Number(value);
      if (isFinite(parsed)) return parsed;
    }
    return undefined;
  }

  function workshopIso(value) {
    var numeric = workshopNumber(value);
    if (numeric === undefined) return '';
    var date = new Date(numeric);
    if (isNaN(date.getTime())) return '';
    return date.toISOString();
  }

  function workshopKnownStanding(value) {
    var raw = workshopText(value).toLowerCase();
    if (!raw) return 'unknown';
    return raw;
  }

  function workshopStandingLabel(standing) {
    var raw = workshopKnownStanding(standing);
    var stateKey = 'answer.' + raw;
    var translated = workshopRawString(stateKey);
    if (translated) return translated;
    if (raw === 'unknown') return workshopT('answer.unknown', null, 'Unknown');
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  function workshopValueText(row) {
    var value = workshopText(row && row.value);
    var unit = workshopText(row && row.unit);
    if (value && unit) return value + ' ' + unit;
    return value || unit;
  }

  function workshopEndpointId(value) {
    if (typeof value === 'string') return workshopText(value);
    if (value && typeof value === 'object') return workshopText(value.id);
    return '';
  }

  function workshopActionsFor(raw) {
    var list = null;
    if (raw && Array.isArray(raw.allowedActions) && raw.allowedActions.length) list = raw.allowedActions;
    else if (raw && Array.isArray(raw.actions) && raw.actions.length) list = raw.actions;
    if (!list) return ['inspect', 'correct'];
    return list.map(function (entry) { return String(entry); });
  }

  function workshopMapCanonicalRow(raw, index, projection) {
    var id = workshopText(raw.id) || workshopText(raw.edgeId) || workshopText(raw.beliefId) || ('row-' + index);
    var value = workshopText(raw.value);
    var unit = workshopText(raw.unit);
    var valueText = value && unit ? value + ' ' + unit : (value || unit);
    var subject = workshopText(raw.subject) || workshopText(raw.subjectId) || workshopText(raw.beliefId) || id;
    var relationship = workshopText(raw.relationship) || workshopText(raw.predicate) || 'relation';
    var object = workshopText(raw.object) || valueText;
    var source = workshopText(raw.sourceLabel) || workshopText(raw.source) ||
      workshopText(raw.sourceUri) || workshopText(raw.evidenceId) || workshopText(raw.documentId) || '';
    var scopeId = workshopText(raw.scopeId) || workshopText(projection && projection.scopeId);
    var row = {
      id: id,
      edgeId: workshopText(raw.edgeId) || id,
      subjectId: workshopText(raw.subjectId) || workshopText(raw.beliefId) || id,
      subject: subject,
      relationship: relationship,
      objectId: workshopText(raw.objectId),
      object: object,
      source: source,
      standing: workshopKnownStanding(raw.standing !== undefined ? raw.standing : (raw.state !== undefined ? raw.state : raw.status)),
      actions: workshopActionsFor(raw)
    };
    if (value) row.value = value;
    if (unit) row.unit = unit;
    if (workshopText(raw.quote)) row.quote = workshopText(raw.quote);
    if (workshopText(raw.description)) row.description = workshopText(raw.description);
    if (workshopText(raw.evidenceId)) row.evidenceId = workshopText(raw.evidenceId);
    if (workshopText(raw.beliefId)) row.beliefId = workshopText(raw.beliefId);
    if (workshopText(raw.targetId)) row.targetId = workshopText(raw.targetId);
    if (workshopText(raw.replacementValue)) row.replacementValue = workshopText(raw.replacementValue);
    var validAt = workshopNumber(raw.validAt);
    var invalidAt = workshopNumber(raw.invalidAt);
    var recordedAt = workshopNumber(raw.recordedAt);
    var expiredAt = workshopNumber(raw.expiredAt);
    if (validAt !== undefined) row.validAt = validAt;
    if (invalidAt !== undefined) row.invalidAt = invalidAt;
    if (recordedAt !== undefined) row.recordedAt = recordedAt;
    if (expiredAt !== undefined) row.expiredAt = expiredAt;
    if (scopeId) row.scopeId = scopeId;
    var weight = workshopNumber(raw.weight);
    if (weight !== undefined) row.weight = weight;
    return row;
  }

  function workshopProjectionRawRows(projection) {
    var keys = ['rows', 'relationships', 'items', 'recordRows'];
    for (var i = 0; i < keys.length; i += 1) {
      var list = projection ? projection[keys[i]] : null;
      if (Array.isArray(list) && list.length > 0) return list;
    }
    return null;
  }

  function workshopBuildRows(projection) {
    var data = projection && typeof projection === 'object' ? projection : {};
    var rawRows = workshopProjectionRawRows(data);
    var rows = [];
    if (rawRows) {
      rawRows.forEach(function (raw, index) {
        if (!raw || typeof raw !== 'object') return;
        rows.push(workshopMapCanonicalRow(raw, index, data));
      });
      return rows;
    }
    var rawNodes = Array.isArray(data.nodes) ? data.nodes : null;
    var rawEdges = Array.isArray(data.edges) ? data.edges : (Array.isArray(data.links) ? data.links : []);
    var nodeMap = {};
    (rawNodes || []).forEach(function (node) {
      if (!node || typeof node !== 'object') return;
      var id = workshopText(node.id);
      if (id && !Object.prototype.hasOwnProperty.call(nodeMap, id)) nodeMap[id] = node;
    });
    var seen = {};
    rawEdges.forEach(function (edge) {
      if (!edge || typeof edge !== 'object') return;
      var sourceId = workshopEndpointId(edge.source);
      var targetId = workshopEndpointId(edge.target);
      if (!sourceId || !targetId || sourceId === targetId) return;
      var from = Object.prototype.hasOwnProperty.call(nodeMap, sourceId) ? nodeMap[sourceId] : (rawNodes ? null : { id: sourceId, name: sourceId });
      var to = Object.prototype.hasOwnProperty.call(nodeMap, targetId) ? nodeMap[targetId] : (rawNodes ? null : { id: targetId, name: targetId });
      if (!from || !to) return;
      var predicate = workshopText(edge.relationship) || workshopText(edge.predicate) || 'relation';
      var id = workshopText(edge.id) || (sourceId + '|' + targetId + '|' + predicate);
      if (Object.prototype.hasOwnProperty.call(seen, id)) return;
      seen[id] = true;
      var value = workshopText(edge.value);
      var unit = workshopText(edge.unit);
      var valueText = value && unit ? value + ' ' + unit : (value || unit);
      var subject = workshopText(edge.subject) || workshopText(from.name) || sourceId;
      var object = workshopText(edge.object) || workshopText(to.name) || valueText || targetId;
      var source = workshopText(edge.sourceLabel) || workshopText(edge.sourceRef) ||
        workshopText(edge.sourceUri) || workshopText(edge.documentId) || workshopText(edge.evidenceId) ||
        workshopText(edge.document) || workshopText(edge.sourceDocument) || '';
      var scopeId = workshopText(edge.scopeId) || workshopText(data.scopeId);
      var row = {
        id: id,
        edgeId: workshopText(edge.id) || id,
        subjectId: sourceId,
        subject: subject,
        relationship: predicate,
        objectId: targetId,
        object: object,
        source: source,
        standing: workshopKnownStanding(edge.standing !== undefined ? edge.standing : (edge.state !== undefined ? edge.state : edge.status)),
        actions: workshopActionsFor(edge)
      };
      if (workshopText(from.kind)) row.subjectKind = workshopText(from.kind);
      if (value) row.value = value;
      if (unit) row.unit = unit;
      if (workshopText(edge.quote)) row.quote = workshopText(edge.quote);
      if (workshopText(edge.description)) row.description = workshopText(edge.description);
      if (workshopText(edge.evidenceId)) row.evidenceId = workshopText(edge.evidenceId);
      if (workshopText(edge.beliefId)) row.beliefId = workshopText(edge.beliefId);
      if (workshopText(edge.targetId)) row.targetId = workshopText(edge.targetId);
      if (workshopText(edge.replacementValue)) row.replacementValue = workshopText(edge.replacementValue);
      var validAt = workshopNumber(edge.validAt);
      var invalidAt = workshopNumber(edge.invalidAt);
      var recordedAt = workshopNumber(edge.recordedAt);
      var expiredAt = workshopNumber(edge.expiredAt);
      if (validAt !== undefined) row.validAt = validAt;
      if (invalidAt !== undefined) row.invalidAt = invalidAt;
      if (recordedAt !== undefined) row.recordedAt = recordedAt;
      if (expiredAt !== undefined) row.expiredAt = expiredAt;
      if (scopeId) row.scopeId = scopeId;
      var weight = workshopNumber(edge.weight);
      if (weight !== undefined) row.weight = weight;
      rows.push(row);
    });
    return rows;
  }

  function workshopFindRow(id) {
    if (!id) return null;
    for (var i = 0; i < workshopRows.length; i += 1) {
      if (workshopRows[i].id === id || workshopRows[i].edgeId === id) return workshopRows[i];
    }
    return null;
  }

  function workshopActiveRowId(rows) {
    var list = rows || workshopFilteredRows;
    var i;
    if (workshopFocusedId) {
      for (i = 0; i < list.length; i += 1) if (list[i].id === workshopFocusedId) return workshopFocusedId;
    }
    if (workshopSelectedId) {
      for (i = 0; i < list.length; i += 1) if (list[i].id === workshopSelectedId) return workshopSelectedId;
    }
    return list.length ? list[0].id : null;
  }

  function workshopActionLabel(actionId) {
    var id = workshopText(actionId).toLowerCase();
    if (id === 'inspect' || id === 'quote') return workshopT('review.inspectQuote', null, 'Inspect the exact quote');
    if (id === 'correct' || id === 'correction' || id === 'edit' || id === 'revise' || id === 'change') {
      return workshopT('review.correct', null, 'Correct');
    }
    if (id === 'preview' || id === 'impact') return workshopT('review.preview', null, 'Preview impact');
    if (id === 'verify') return workshopT('review.verify', null, 'Verify');
    if (id === 'expire' || id === 'expiry') return workshopT('mutation.expiry.label', null, 'Expiry');
    if (id === 'archive' || id === 'archiving') return workshopT('mutation.archiving.label', null, 'Archiving');
    if (id === 'revoke' || id === 'revocation') return workshopT('mutation.revocation.label', null, 'Revocation');
    if (id === 'forget') return workshopT('mutation.forget.label', null, 'Permanent forget');
    return id;
  }

  function workshopMutationKind(actionId) {
    var id = workshopText(actionId).toLowerCase();
    if (id === 'expire' || id === 'expiry') return 'expiry';
    if (id === 'archive' || id === 'archiving') return 'archiving';
    if (id === 'revoke' || id === 'revocation') return 'revocation';
    if (id === 'forget') return 'forget';
    return 'correction';
  }

  function workshopActorId() {
    return workshopText(workshopConfig().actorId) || 'human:workshop-reader';
  }

  function workshopShow(node, show) {
    if (!node) return;
    node.hidden = !show;
    if (show) node.removeAttribute('hidden');
    else node.setAttribute('hidden', 'hidden');
  }

  function workshopNodeConnected(node) {
    var current = node;
    while (current) {
      if (current === document.documentElement || current === document.body) return true;
      current = current.parentNode || null;
    }
    return false;
  }

  function workshopTableStatusText() {
    if (workshopMode === 'error') {
      return workshopT('review.errorState', null, 'Could not load the relationships.') +
        (workshopErrorText ? ' ' + workshopErrorText : '');
    }
    if (workshopMode === 'loading') return workshopT('a11y.liveStatus', null, 'Status updates are announced.');
    var selected = workshopSelectedId ? workshopFindRow(workshopSelectedId) : null;
    if (selected) {
      return workshopT('a11y.rowSelected', null, 'Relationship selected') + ': ' +
        selected.subject + ' — ' + selected.relationship + ' → ' + selected.object;
    }
    if (!workshopFilteredRows.length) return workshopT('a11y.emptyState', null, 'No relationships.');
    return String(workshopFilteredRows.length) + ' · ' + workshopT('review.relationshipTable', null, 'Relationships');
  }

  function workshopUpdateTableStatus() {
    var status = $('relationship-table-status');
    if (status) status.textContent = workshopTableStatusText();
  }

  function workshopUpdateRoving(rows) {
    var activeId = workshopActiveRowId(rows);
    var ids = Object.keys(workshopRowElementById);
    for (var i = 0; i < ids.length; i += 1) {
      var el = workshopRowElementById[ids[i]];
      if (el) el.setAttribute('tabindex', ids[i] === activeId ? '0' : '-1');
    }
  }

  function workshopUpdateSelectionDom() {
    var ids = Object.keys(workshopRowElementById);
    for (var i = 0; i < ids.length; i += 1) {
      var el = workshopRowElementById[ids[i]];
      if (!el) continue;
      var selected = ids[i] === workshopSelectedId;
      el.setAttribute('aria-selected', selected ? 'true' : 'false');
      el.setAttribute('data-selected', selected ? 'true' : 'false');
    }
    workshopUpdateRoving(workshopFilteredRows);
    workshopUpdateTableStatus();
  }

  function workshopSyncGraphSelection(row) {
    if (workshopSyncingGraph) return;
    workshopSyncingGraph = true;
    try {
      var node = row && state.graph && state.graph.nodeById ? state.graph.nodeById[row.subjectId] : null;
      if (node) {
        state.selected = node;
        if (typeof graphRenderInspector === 'function') graphRenderInspector(node);
      } else if (!row) {
        state.selected = null;
        if (typeof graphRenderInspector === 'function') graphRenderInspector(null);
      }
      if (typeof graphDraw === 'function') graphDraw();
    } catch (err) {
      /* graph view is optional on this seam */
    } finally {
      workshopSyncingGraph = false;
    }
  }

  function workshopSyncGraphNode(node) {
    if (workshopSyncingGraph) return;
    if (!node) {
      if (workshopSelectedId !== null) {
        workshopSelectedId = null;
        workshopUpdateSelectionDom();
      }
      return;
    }
    var match = null;
    var nodeId = workshopText(node.id);
    for (var i = 0; i < workshopRows.length; i += 1) {
      var row = workshopRows[i];
      if (row.subjectId === nodeId || row.objectId === nodeId) { match = row; break; }
    }
    var nextId = match ? match.id : null;
    if (nextId === workshopSelectedId) return;
    workshopSelectedId = nextId;
    workshopUpdateSelectionDom();
  }

  function workshopSelectRowInternal(row, emit) {
    var prev = workshopSelectedId;
    workshopSelectedId = row ? row.id : null;
    workshopUpdateSelectionDom();
    if (emit && prev !== workshopSelectedId) {
      if (row) workshopFocusedId = row.id;
      workshopSyncGraphSelection(row);
    }
    return row;
  }

  function workshopMoveRowFocus(rows, index) {
    if (!rows || index < 0 || index >= rows.length) return false;
    var row = rows[index];
    workshopFocusedId = row.id;
    workshopUpdateRoving(rows);
    var el = workshopRowElementById[row.id];
    if (el && typeof el.focus === 'function') el.focus();
    return true;
  }

  function workshopFilterRows() {
    var needle = workshopSearchText.toLowerCase();
    if (!needle) return workshopRows.slice();
    return workshopRows.filter(function (row) {
      var haystack = [
        row.subject, row.relationship, row.object, row.source, row.standing,
        row.value, row.unit, row.quote, row.description
      ].map(function (part) { return workshopText(part).toLowerCase(); }).join(' ');
      return haystack.indexOf(needle) !== -1;
    });
  }

  function workshopTableCell(tag, role) {
    var cell = el(tag);
    if (role) cell.setAttribute('role', role);
    return cell;
  }

  function workshopAppendTime(parent, ms) {
    var iso = workshopIso(ms);
    if (!iso) return false;
    var time = el('time', 'p53-relationship-table__time', iso);
    time.setAttribute('datetime', iso);
    parent.appendChild(time);
    return true;
  }

  function workshopRowDates(row) {
    var parts = [];
    var validIso = workshopIso(row.validAt);
    var invalidIso = workshopIso(row.invalidAt);
    if (validIso && invalidIso) {
      parts.push(workshopT('answer.dates', { validAt: validIso, invalidAt: invalidIso }, 'Valid {validAt} to {invalidAt}'));
    } else if (validIso) {
      parts.push(validIso);
    } else if (invalidIso) {
      parts.push(invalidIso);
    }
    var recordedIso = workshopIso(row.recordedAt);
    if (recordedIso) parts.push(recordedIso);
    var expiredIso = workshopIso(row.expiredAt);
    if (expiredIso) parts.push(expiredIso);
    return parts;
  }

  function workshopRenderRow(row, index, rows) {
    var rowEl = el('tr', 'p53-relationship-table__row');
    var selected = workshopSelectedId === row.id;
    var activeId = workshopActiveRowId(rows);
    rowEl.setAttribute('role', 'row');
    rowEl.setAttribute('tabindex', activeId === row.id ? '0' : '-1');
    rowEl.setAttribute('aria-selected', selected ? 'true' : 'false');
    rowEl.setAttribute('data-row-id', row.id);
    rowEl.setAttribute('data-edge-id', row.edgeId);
    rowEl.setAttribute('data-standing', row.standing);
    rowEl.setAttribute('data-selected', selected ? 'true' : 'false');
    rowEl.setAttribute('data-row-index', String(index));
    rowEl.setAttribute('data-locale', workshopLocale());

    var subjectCell = workshopTableCell('td', 'gridcell');
    subjectCell.appendChild(el('span', 'p53-relationship-table__subject', row.subject));
    if (row.subjectKind) {
      subjectCell.appendChild(el('span', 'p53-relationship-table__kind', ' ' + row.subjectKind));
    }
    rowEl.appendChild(subjectCell);

    var relationshipCell = workshopTableCell('td', 'gridcell');
    relationshipCell.appendChild(el('span', 'p53-relationship-table__predicate', row.relationship));
    if (row.object) {
      relationshipCell.appendChild(el('span', 'p53-relationship-table__arrow', ' → '));
      relationshipCell.appendChild(el('span', 'p53-relationship-table__object', row.object));
    }
    var valueText = workshopValueText(row);
    if (valueText && valueText !== row.object) {
      relationshipCell.appendChild(el('span', 'p53-relationship-table__value', ' ' + valueText));
    }
    if (row.description) {
      relationshipCell.appendChild(el('span', 'p53-relationship-table__details', row.description));
    }
    if (row.quote) {
      relationshipCell.appendChild(el('span', 'p53-relationship-table__quote', workshopT('answer.quote', { quote: row.quote }, 'Quote: {quote}')));
    }
    rowEl.appendChild(relationshipCell);

    var sourceCell = workshopTableCell('td', 'gridcell');
    sourceCell.textContent = row.source || '—';
    rowEl.appendChild(sourceCell);

    var standingCell = workshopTableCell('td', 'gridcell');
    var standingSpan = el('span', 'p53-relationship-table__standing', workshopStandingLabel(row.standing));
    standingSpan.setAttribute('data-standing', row.standing);
    standingCell.appendChild(standingSpan);
    rowEl.appendChild(standingCell);

    var datesCell = workshopTableCell('td', 'gridcell');
    var dateParts = workshopRowDates(row);
    if (dateParts.length) {
      dateParts.forEach(function (part, partIndex) {
        if (partIndex > 0) datesCell.appendChild(el('span', 'p53-relationship-table__date-separator', ' '));
        datesCell.appendChild(el('span', 'p53-relationship-table__date', part));
      });
    } else {
      datesCell.textContent = '—';
    }
    rowEl.appendChild(datesCell);

    var actionsCell = workshopTableCell('td', 'gridcell');
    row.actions.forEach(function (actionId, actionIndex) {
      if (actionIndex > 0) actionsCell.appendChild(el('span', null, ' '));
      var label = workshopActionLabel(actionId);
      var actionButton = el('button', 'p53-action', label);
      actionButton.setAttribute('type', 'button');
      actionButton.setAttribute('data-action', actionId);
      actionButton.setAttribute('aria-label', label + ': ' + row.subject + ' ' + row.relationship + ' ' + row.object);
      actionButton.addEventListener('click', function (event) {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        workshopSelectRowInternal(row, true);
        workshopHandleAction(actionId, row, actionButton);
      });
      actionsCell.appendChild(actionButton);
    });
    rowEl.appendChild(actionsCell);

    rowEl.addEventListener('click', function (event) {
      var target = event ? event.target : null;
      if (target && typeof target.getAttribute === 'function' && target.getAttribute('data-action') !== null) return;
      workshopFocusedId = row.id;
      workshopUpdateRoving(rows);
      if (typeof rowEl.focus === 'function') rowEl.focus();
      workshopSelectRowInternal(row, true);
    });
    rowEl.addEventListener('keydown', function (event) {
      if (!event || typeof event.key !== 'string') return;
      var key = event.key;
      var target = event ? event.target : null;
      var fromAction = Boolean(target && typeof target.getAttribute === 'function' && target.getAttribute('data-action') !== null);
      if (key === 'ArrowDown') {
        if (event.preventDefault) event.preventDefault();
        workshopMoveRowFocus(rows, index + 1);
        return;
      }
      if (key === 'ArrowUp') {
        if (event.preventDefault) event.preventDefault();
        workshopMoveRowFocus(rows, index - 1);
        return;
      }
      if (key === 'Home') {
        if (event.preventDefault) event.preventDefault();
        workshopMoveRowFocus(rows, 0);
        return;
      }
      if (key === 'End') {
        if (event.preventDefault) event.preventDefault();
        workshopMoveRowFocus(rows, rows.length - 1);
        return;
      }
      if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
        if (fromAction) return;
        if (event.preventDefault) event.preventDefault();
        workshopSelectRowInternal(row, true);
      }
    });
    rowEl.addEventListener('focus', function () {
      if (workshopFocusedId !== row.id) {
        workshopFocusedId = row.id;
        workshopUpdateRoving(rows);
      }
    });
    return rowEl;
  }

  function workshopRender() {
    var table = $('relationship-table');
    var body = $('relationship-table-body');
    var stateBox = $('relationship-table-state');
    if (!table || !body) return;
    workshopFilteredRows = workshopMode === 'ready' ? workshopFilterRows() : [];
    clear(body);
    workshopRowElementById = {};
    table.setAttribute('data-state', workshopMode);
    table.setAttribute('data-locale', workshopLocale());
    table.setAttribute('aria-rowcount', String(workshopFilteredRows.length + 1));
    if (stateBox) {
      if (workshopMode === 'error') {
        stateBox.textContent = workshopT('review.errorState', null, 'Could not load the relationships.') +
          (workshopErrorText ? ' ' + workshopErrorText : '');
        workshopShow(stateBox, true);
      } else if (workshopMode === 'loading') {
        stateBox.textContent = workshopT('a11y.liveStatus', null, 'Status updates are announced.');
        workshopShow(stateBox, true);
      } else if (!workshopFilteredRows.length) {
        stateBox.textContent = workshopSearchText
          ? workshopT('review.emptyState', null, 'No relationships to show.')
          : workshopT('a11y.emptyState', null, 'No relationships.');
        workshopShow(stateBox, true);
      } else {
        stateBox.textContent = '';
        workshopShow(stateBox, false);
      }
    }
    if (workshopMode === 'ready' && workshopFilteredRows.length) {
      workshopFilteredRows.forEach(function (row, index) {
        var rowEl = workshopRenderRow(row, index, workshopFilteredRows);
        workshopRowElementById[row.id] = rowEl;
        body.appendChild(rowEl);
      });
    }
    workshopUpdateTableStatus();
  }

  function workshopRenderResolution(resolution) {
    var box = $('workshop-resolution');
    if (!box) return;
    clear(box);
    if (!resolution || typeof resolution !== 'object') {
      workshopShow(box, false);
      return;
    }
    workshopShow(box, true);
    var state = workshopText(resolution.state) || 'unknown';
    var reason = workshopText(resolution.reason);
    var stateLine = el('p', 'p53-workshop__answer-state', workshopT('answer.' + state, null, state));
    if (reason) {
      stateLine.appendChild(el('span', 'p53-workshop__answer-reason', ' · ' + workshopT('answer.reason.' + reason, null, reason)));
    }
    box.appendChild(stateLine);
    var conclusion = resolution.conclusion && typeof resolution.conclusion === 'object' ? resolution.conclusion : null;
    var value = conclusion ? workshopText(conclusion.value) : '';
    if (value) {
      var unit = conclusion ? workshopText(conclusion.unit) : '';
      box.appendChild(el('p', 'p53-workshop__answer-conclusion', workshopT('answer.conclusion', { value: value, unit: unit }, 'Conclusion: {value} {unit}')));
      var validIso = conclusion && conclusion.validAt !== undefined ? workshopIso(conclusion.validAt) : '';
      var invalidIso = conclusion && conclusion.invalidAt !== undefined ? workshopIso(conclusion.invalidAt) : '';
      if (validIso && invalidIso) {
        box.appendChild(el('p', null, workshopT('answer.dates', { validAt: validIso, invalidAt: invalidIso }, 'Valid {validAt} to {invalidAt}')));
      }
    } else {
      box.appendChild(el('p', 'p53-workshop__answer-no-conclusion', workshopT('answer.noConclusion', null, 'No conclusion')));
    }
    if (Array.isArray(resolution.missing) && resolution.missing.length) {
      box.appendChild(el('p', null, workshopT('answer.missing', { fields: resolution.missing.join(', ') }, 'Missing: {fields}')));
    }
    if (resolution.coverage && typeof resolution.coverage === 'object') {
      box.appendChild(el('p', null, workshopT('answer.coverage', {
        method: workshopText(resolution.coverage.method),
        revision: workshopText(resolution.coverage.revision)
      }, 'Coverage: {method} {revision}')));
    }
    if (workshopText(resolution.policyRevision)) {
      box.appendChild(el('p', null, workshopT('answer.policyRevision', { revision: workshopText(resolution.policyRevision) }, 'Policy revision: {revision}')));
    }
    function appendRefs(titleKey, fallbackTitle, refs) {
      if (!Array.isArray(refs) || !refs.length) return;
      var heading = el('p', 'p53-workshop__ref-title', workshopT(titleKey, null, fallbackTitle));
      box.appendChild(heading);
      refs.forEach(function (ref) {
        if (!ref || typeof ref !== 'object') return;
        if (workshopText(ref.quote)) {
          box.appendChild(el('p', 'p53-workshop__quote', workshopT('answer.quote', { quote: workshopText(ref.quote) }, 'Quote: {quote}')));
        }
      });
    }
    appendRefs('answer.basis', 'Basis', resolution.basis);
    appendRefs('answer.alternatives', 'Alternatives', resolution.alternatives);
  }

  function workshopApplyProjection(projection) {
    var data = projection && typeof projection === 'object' ? projection : {};
    var rows = workshopBuildRows(data);
    workshopRows = rows;
    workshopMode = rows.length ? 'ready' : 'empty';
    workshopErrorText = '';
    if (workshopSelectedId && !workshopFindRow(workshopSelectedId)) workshopSelectedId = null;
    if (workshopFocusedId) {
      var focused = workshopFindRow(workshopFocusedId);
      if (!focused) workshopFocusedId = null;
    }
    workshopRenderResolution(data.resolution || null);
    workshopRender();
  }

  function workshopSetLoading() {
    workshopRequestSeq += 1;
    workshopRows = [];
    workshopFilteredRows = [];
    workshopSelectedId = null;
    workshopFocusedId = null;
    workshopMode = 'loading';
    workshopErrorText = '';
    workshopRenderResolution(null);
    workshopRender();
  }

  function workshopSetError(message) {
    workshopRequestSeq += 1;
    workshopRows = [];
    workshopFilteredRows = [];
    workshopSelectedId = null;
    workshopFocusedId = null;
    workshopMode = 'error';
    workshopErrorText = workshopText(message) || 'unknown error';
    workshopRenderResolution(null);
    workshopRender();
  }

  function workshopResetClientState() {
    workshopRequestSeq += 1;
    workshopPreviewSeq += 1;
    if (workshopIsPreviewOpen()) workshopClosePreview(false);
    workshopRows = [];
    workshopFilteredRows = [];
    workshopSelectedId = null;
    workshopFocusedId = null;
    workshopSearchText = '';
    workshopMode = 'empty';
    workshopErrorText = '';
    var search = $('relationship-search');
    if (search) search.value = '';
    workshopRenderResolution(null);
    var status = $('impact-status');
    if (status) status.textContent = workshopT('a11y.scopeChange', null, 'Scope or authorization changed; stale data cleared.');
    workshopRender();
  }

  function workshopIsPreviewOpen() {
    var dialog = $('impact-preview');
    if (!dialog) return false;
    return !dialog.hidden && dialog.getAttribute('hidden') === null;
  }

  function workshopSetImpactStatus(key, params, fallback, literal) {
    var node = $('impact-status');
    if (!node) return;
    if (literal !== undefined && literal !== null) node.textContent = String(literal);
    else node.textContent = workshopT(key, params, fallback);
  }

  function workshopErrorCode(error) {
    var data = error && error.data && typeof error.data === 'object' ? error.data : {};
    var direct = workshopText(data.code) || workshopText(data.errorCode);
    if (direct) return direct;
    var nested = data.error && typeof data.error === 'object' ? data.error : {};
    direct = workshopText(nested.code);
    if (direct) return direct;
    if (error && error.status === 409) return 'impact.preview_stale';
    if (error && error.status === 403) return 'impact.preview_forbidden';
    if (error && error.status === 400) return 'impact.invalid_request';
    return '';
  }

  function workshopStatusKeyForCode(code, error) {
    if (code === 'impact.preview_stale' || code === 'impact.invalid_request') return 'status.stale';
    if (code === 'impact.preview_forbidden') return 'status.forbidden';
    if (code === 'impact.preview_scope_mismatch') return 'status.scopeMismatch';
    if (code === 'impact.preview_cancelled') return 'status.cancelled';
    if (code === 'impact.preview_already_submitted') return 'status.alreadySubmitted';
    if (error && error.status === 409) return 'status.stale';
    if (error && error.status === 403) return 'status.forbidden';
    return 'status.stale';
  }

  function workshopErrorCopy(code, error) {
    var map = {
      'impact.preview_stale': ['error.impact_preview_stale', 'The preview is stale.'],
      'impact.preview_forbidden': ['error.impact_preview_forbidden', 'The reviewer is not authorized.'],
      'impact.preview_scope_mismatch': ['error.impact_preview_scope_mismatch', 'The preview belongs to another scope.'],
      'impact.preview_cancelled': ['error.impact_preview_cancelled', 'The preview was cancelled.'],
      'impact.preview_already_submitted': ['error.impact_preview_already_submitted', 'The preview was already submitted.'],
      'impact.invalid_request': ['error.impact_invalid_request', 'The preview request is invalid.'],
      'impact.register_unavailable': ['error.impact_register_unavailable', 'The decision register is unavailable.'],
      'impact.mutation_unsupported': ['error.impact_mutation_unsupported', 'The mutation kind is unsupported.'],
      'impact.consent_required': ['error.impact_consent_required', 'External processing requires consent.'],
      'resolution.invalid': ['error.resolution_invalid', 'The resolution is invalid.'],
      'resolution.unsupported_extension': ['error.resolution_unsupported', 'The daemon does not support resolution.'],
      'approval.self': ['error.approval_self', 'The author cannot approve their own change.'],
      'approval.hash_mismatch': ['error.approval_hash', 'The approval is bound to another payload.'],
      'offline': ['error.offline', 'The peer is offline or unknown.']
    };
    var entry = map[code];
    if (entry) return workshopT(entry[0], null, entry[1]);
    return error && error.message ? String(error.message) : workshopT('review.errorState', null, 'Could not load the relationships.');
  }

  function workshopPreviewKind(data, fallbackAction) {
    var kind = workshopText(data && data.kind) || workshopText(data && data.mutationKind) ||
      workshopMutationKind((data && data.action) || fallbackAction);
    if (kind === 'correct' || kind === 'preview' || kind === 'impact' || kind === 'edit') return 'correction';
    if (kind === 'expire') return 'expiry';
    if (kind === 'archive') return 'archiving';
    if (kind === 'revoke') return 'revocation';
    return kind || 'correction';
  }

  function workshopPreviewArtifactLabel(item) {
    if (!item) return '';
    if (typeof item === 'string') return workshopText(item);
    var label = workshopText(item.id) || workshopText(item.label) || workshopText(item.title) || workshopText(item.kind);
    var kind = workshopText(item.kind);
    var status = workshopText(item.status) || workshopText(item.state) || '';
    var desc = workshopText(item.description);
    var parts = [label];
    if (desc && desc !== label) parts.push(desc);
    else if (kind && kind !== label) parts.push(kind);
    if (status) parts.push(status);
    return parts.filter(function (part) { return part.length > 0; }).join(' · ');
  }

  function workshopAppendArtifactList(body, title, items) {
    if (!Array.isArray(items) || !items.length) return;
    if (title) body.appendChild(el('p', 'p53-impact-dialog__section', title));
    items.forEach(function (item) {
      var text = workshopPreviewArtifactLabel(item);
      if (text) body.appendChild(el('p', 'p53-impact-dialog__item', text));
    });
  }

  function workshopApplyPreview(data, row) {
    var dialog = $('impact-preview');
    if (!dialog) return;
    var kind = workshopPreviewKind(data, row && row.action);
    var confirmation = data && data.confirmation && typeof data.confirmation === 'object' ? data.confirmation : {};
    var labelKey = workshopText(confirmation.labelKey) || ('mutation.' + kind + '.label');
    var confirmKey = workshopText(confirmation.confirmKey) || ('mutation.' + kind + '.confirm');
    var descriptionKey = workshopText(confirmation.descriptionKey) || ('mutation.' + kind + '.description');
    dialog.setAttribute('data-kind', kind);
    dialog.setAttribute('data-state', 'ready');
    if (workshopText(data && data.previewId)) dialog.setAttribute('data-preview-id', workshopText(data.previewId));
    if (confirmation.requiresApproval !== undefined) dialog.setAttribute('data-requires-approval', confirmation.requiresApproval ? 'true' : 'false');
    var title = $('impact-preview-title');
    if (title) title.textContent = workshopT(labelKey, null, workshopT('review.preview', null, 'Preview impact'));
    var confirm = $('impact-confirm');
    if (confirm) {
      confirm.textContent = workshopT(confirmKey, null, workshopT('review.confirm', null, 'Confirm'));
      confirm.disabled = false;
    }
    var description = $('impact-preview-description');
    if (description) description.textContent = workshopT(descriptionKey, null, workshopT('instruction.correct', null, ''));
    var body = $('impact-preview-body');
    if (!body) return;
    clear(body);
    if (workshopText(data && data.summary)) body.appendChild(el('p', 'p53-impact-dialog__summary', workshopText(data.summary)));
    if (Array.isArray(data && data.lines)) {
      data.lines.forEach(function (line) {
        if (workshopText(line)) body.appendChild(el('p', 'p53-impact-dialog__line', workshopText(line)));
      });
    }
    var differenceKey = kind === 'expiry' ? 'review.expiryDifference'
      : kind === 'archiving' ? 'review.archiveDifference'
        : kind === 'forget' ? 'review.forgetDifference' : '';
    if (differenceKey) body.appendChild(el('p', 'p53-impact-dialog__difference', workshopT(differenceKey, null, '')));

    // Real a16 affected buckets (derivations, pageFreshness, skillChecks, handoffs, syncCopies).
    if (data && data.affected && typeof data.affected === 'object' && !Array.isArray(data.affected)) {
      var buckets = ['derivations', 'pageFreshness', 'skillChecks', 'handoffs', 'syncCopies'];
      var bucketLabels = {
        derivations: 'Derivations',
        pageFreshness: 'Page freshness',
        skillChecks: 'Skill checks',
        handoffs: 'Handoffs',
        syncCopies: 'Sync copies'
      };
      buckets.forEach(function (bucket) {
        workshopAppendArtifactList(body, workshopT('review.affected', null, 'Affected artifacts') + ' · ' + bucketLabels[bucket], data.affected[bucket]);
      });
    } else {
      var retained = Array.isArray(data && data.retained) ? data.retained
        : Array.isArray(data && data.affected) ? data.affected : [];
      var withdrawn = Array.isArray(data && data.withdrawn) ? data.withdrawn : [];
      workshopAppendArtifactList(body, null, retained);
      workshopAppendArtifactList(body, null, withdrawn);
    }

    // Independently supported artifacts that survive the change.
    var preserved = Array.isArray(data && data.preserved) ? data.preserved
      : Array.isArray(data && data.preservedIndependentIds) ? data.preservedIndependentIds : [];
    if (!preserved.length && Array.isArray(data && data.retained)) {
      preserved = data.retained.filter(function (item) { return item && item.independentlySupported === true; });
    }
    if (preserved.length) {
      body.appendChild(el('p', 'p53-impact-dialog__preserved', workshopT('review.independentSurvives', { count: preserved.length }, 'Independently supported sections survive: {count}')));
      preserved.forEach(function (item) {
        var text = workshopPreviewArtifactLabel(item);
        if (text) body.appendChild(el('p', 'p53-impact-dialog__preserved-item', text + (item && item.independentlySupported === true ? ' · independentlySupported' : '')));
      });
    }

    // Verified local changes, acknowledged copies and unknown/offline copies stay separate.
    var effects = data && data.effects && typeof data.effects === 'object' ? data.effects : {};
    var localVerified = effects.localVerified && typeof effects.localVerified === 'object' ? effects.localVerified : null;
    var localList = Array.isArray(data && data.localChanges) ? data.localChanges
      : Array.isArray(data && data.verifiedLocal) ? data.verifiedLocal
        : localVerified && Array.isArray(localVerified.changedIds) ? localVerified.changedIds
          : Array.isArray(effects.localVerified) ? effects.localVerified : null;
    var ackList = Array.isArray(effects.acknowledgedCopies) ? effects.acknowledgedCopies
      : Array.isArray(data && data.acknowledgedCopies) ? data.acknowledgedCopies
        : Array.isArray(data && data.acknowledged) ? data.acknowledged : [];
    var unknownList = Array.isArray(effects.unknownOfflineCopies) ? effects.unknownOfflineCopies
      : Array.isArray(data && data.unknownOfflineCopies) ? data.unknownOfflineCopies
        : Array.isArray(data && data.unknownCopies) ? data.unknownCopies
          : Array.isArray(data && data.unknown) ? data.unknown : [];
    var copies = data && data.copies && typeof data.copies === 'object' ? data.copies : {};
    var localCount = localList ? localList.length : workshopNumber(copies.verifiedLocal) || 0;
    var ackCount = ackList ? ackList.length : workshopNumber(copies.acknowledged) || 0;
    var unknownCount = unknownList ? unknownList.length : workshopNumber(copies.unknown) || 0;
    body.appendChild(el('p', 'p53-impact-dialog__counts', workshopT('review.localVerified', { count: localCount }, 'Verified local changes: {count}')));
    if (localVerified && Array.isArray(localVerified.changedIds) && localVerified.changedIds.length) {
      body.appendChild(el('p', 'p53-impact-dialog__local-ids', 'localVerified.changedIds: ' + localVerified.changedIds.join(', ')));
    }
    if (localVerified && localVerified.deletedLocal === true) {
      body.appendChild(el('p', 'p53-impact-dialog__local-deleted', 'localVerified.deletedLocal: true' + (workshopText(localVerified.certificate) ? ' · ' + workshopText(localVerified.certificate) : '')));
    }
    body.appendChild(el('p', 'p53-impact-dialog__counts', workshopT('review.acknowledgedCopies', { count: ackCount }, 'Acknowledged copies: {count}')));
    ackList.forEach(function (copy) {
      if (!copy || typeof copy !== 'object') return;
      var line = workshopText(copy.replicaId) || workshopText(copy.id) || 'replica';
      if (workshopText(copy.status)) line += ' · ' + workshopText(copy.status);
      if (workshopText(copy.receiptId)) line += ' · receiptId ' + workshopText(copy.receiptId);
      body.appendChild(el('p', 'p53-impact-dialog__copy-ack', line));
    });
    body.appendChild(el('p', 'p53-impact-dialog__counts', workshopT('review.unknownOfflineCopies', { count: unknownCount }, 'Unknown or offline copies: {count}')));
    unknownList.forEach(function (copy) {
      if (!copy || typeof copy !== 'object') return;
      var line = workshopText(copy.replicaId) || workshopText(copy.id) || workshopText(copy.label) || 'replica';
      if (workshopText(copy.status)) line += ' · ' + workshopText(copy.status);
      body.appendChild(el('p', 'p53-impact-dialog__copy-unknown', line));
    });
    if (effects.remoteErasureClaimed !== undefined || effects.localCertificateScope !== undefined) {
      body.appendChild(el('p', 'p53-impact-dialog__certificate-scope',
        'remoteErasureClaimed: ' + String(effects.remoteErasureClaimed === true) +
        ' · localCertificateScope: ' + workshopText(effects.localCertificateScope || 'local_store_only')));
    }
    if (workshopText(data && data.revision)) {
      body.appendChild(el('p', 'p53-impact-dialog__revision', 'revision: ' + workshopText(data.revision) + (workshopText(data.digest) ? ' · digest: ' + workshopText(data.digest) : '')));
    }
    if (data && data.repairPaused === true) {
      body.appendChild(el('p', 'p53-impact-dialog__repair', workshopT('review.firstRead', null, 'First read with repair paused')));
      var pending = data.pendingRepair;
      var pendingCount = Array.isArray(pending) ? pending.length : workshopNumber(pending) || 0;
      body.appendChild(el('p', 'p53-impact-dialog__repair', workshopT('review.pendingRepair', { count: pendingCount }, 'Pending repair: {count}')));
    }
    var remoteNote = $('impact-remote-erasure');
    if (remoteNote) remoteNote.textContent = workshopT('review.remoteErasureUnproven', null, 'A local certificate does not prove remote erasure.');
    var active = document.activeElement;
    if (!active || !dialog.contains || !dialog.contains(active)) {
      var cancel = $('impact-cancel');
      if (cancel && typeof cancel.focus === 'function') cancel.focus();
    }
  }

  function workshopOpenPreview(row, opener, actionId) {
    var dialog = $('impact-preview');
    if (!dialog) return;
    workshopPreviewSeq += 1;
    var seq = workshopPreviewSeq;
    workshopPreview = null;
    workshopPreviewRow = row || null;
    workshopPreviewOpener = opener || document.activeElement || null;
    workshopPreviewSubmitted = false;
    var kind = workshopMutationKind(actionId);
    dialog.setAttribute('data-kind', kind);
    dialog.setAttribute('data-state', 'loading');
    dialog.removeAttribute('data-preview-id');
    workshopShow(dialog, true);
    var title = $('impact-preview-title');
    if (title) title.textContent = workshopT('mutation.' + kind + '.label', null, workshopT('review.preview', null, 'Preview impact'));
    var description = $('impact-preview-description');
    if (description) description.textContent = workshopT('mutation.' + kind + '.description', null, workshopT('instruction.correct', null, ''));
    var body = $('impact-preview-body');
    if (body) {
      clear(body);
      body.appendChild(el('p', 'p53-impact-dialog__summary', workshopT('mutation.' + kind + '.label', null, workshopT('review.preview', null, 'Preview impact'))));
    }
    var confirm = $('impact-confirm');
    if (confirm) {
      confirm.disabled = false;
      confirm.textContent = workshopT('mutation.' + kind + '.confirm', null, workshopT('review.confirm', null, 'Confirm'));
    }
    var cancel = $('impact-cancel');
    if (cancel) {
      cancel.disabled = false;
      cancel.textContent = workshopT('review.cancel', null, 'Cancel');
      if (typeof cancel.focus === 'function') cancel.focus();
    }
    workshopSetImpactStatus('status.previewed', null, 'Preview ready');
    var scope = workshopText(row && row.scopeId) || scopeValue();
    var actor = workshopActorId();
    var role = workshopText(workshopConfig().role) || 'reviewer';
    var targetId = workshopText(row && (row.evidenceId || row.beliefId || row.targetId || row.edgeId || row.id));
    var unit = workshopText(row && row.unit);
    var value = kind === 'correction'
      ? (workshopText(row && row.replacementValue) || workshopText(row && row.value) || '3')
      : workshopText(row && row.value);
    var payload = {
      schema: 'cortex/impact-preview@1',
      preview: true,
      action: 'preview',
      mutationKind: kind,
      mutationId: workshopText(row && row.mutationId) || workshopText(row && (row.edgeId || row.id)),
      scopeId: scope,
      scope: scope,
      subject: workshopText(row && row.subject),
      setting: workshopText(row && row.relationship),
      target: targetId,
      targetId: targetId,
      evidenceId: workshopText(row && row.evidenceId) || undefined,
      beliefId: workshopText(row && row.beliefId) || undefined,
      value: value || undefined,
      unit: unit || undefined,
      validAt: row ? row.validAt : undefined,
      invalidAt: row ? row.invalidAt : undefined,
      actorId: actor,
      role: role,
      expectedRevision: workshopText(workshopConfig().revision) || undefined,
      authorization: { actorId: actor, scopeId: scope, role: role, authorized: true },
      targetDetail: {
        id: workshopText(row && row.id),
        edgeId: workshopText(row && row.edgeId),
        subject: workshopText(row && row.subject),
        relationship: workshopText(row && row.relationship),
        value: workshopText(row && row.value),
        unit: unit,
        quote: workshopText(row && row.quote)
      }
    };
    request('/v1/impact/preview?scope=' + enc(scope), { method: 'POST', body: payload, curator: true }).then(function (data) {
      if (seq !== workshopPreviewSeq || !workshopIsPreviewOpen() || workshopPreviewSubmitted) return;
      var preview = data && typeof data === 'object' ? (data.preview && typeof data.preview === 'object' ? data.preview : data) : {};
      workshopPreview = preview;
      workshopApplyPreview(preview, row);
    }, function (error) {
      if (seq !== workshopPreviewSeq || !workshopIsPreviewOpen() || workshopPreviewSubmitted) return;
      var code = workshopErrorCode(error);
      var statusKey = workshopStatusKeyForCode(code, error);
      workshopSetImpactStatus(statusKey, null, workshopT(statusKey, null, 'Preview stale'));
      var bodyNode = $('impact-preview-body');
      if (bodyNode) {
        clear(bodyNode);
        bodyNode.appendChild(el('p', 'p53-impact-dialog__error', workshopErrorCopy(code, error)));
      }
    });
  }

  function workshopClosePreview(restoreFocus) {
    var dialog = $('impact-preview');
    if (dialog) {
      workshopShow(dialog, false);
      dialog.setAttribute('data-state', 'closed');
    }
    var opener = workshopPreviewOpener;
    workshopPreview = null;
    workshopPreviewRow = null;
    workshopPreviewOpener = null;
    if (!restoreFocus) return;
    var target = opener && workshopNodeConnected(opener) ? opener : null;
    if (!target && workshopSelectedId) target = workshopRowElementById[workshopSelectedId] || null;
    if (!target) target = $('relationship-table');
    if (target && typeof target.focus === 'function') target.focus();
  }

  function workshopCancelPreview() {
    if (!workshopIsPreviewOpen()) return;
    var preview = workshopPreview && typeof workshopPreview === 'object' ? workshopPreview : {};
    var row = workshopPreviewRow || {};
    var scope = workshopText(preview.scopeId) || workshopText(row.scopeId) || scopeValue();
    var actor = workshopText(preview.actorId) || workshopActorId();
    var previewId = workshopText(preview.previewId);
    workshopPreviewSeq += 1;
    workshopPreviewSubmitted = false;
    workshopClosePreview(true);
    workshopSetImpactStatus('status.cancelled', null, 'Preview cancelled');
    if (previewId) {
      request('/v1/impact/cancel?scope=' + enc(scope), {
        method: 'POST',
        body: {
          previewId: previewId,
          preview_id: previewId,
          scopeId: scope,
          scope: scope,
          actorId: actor,
          preview: true,
          action: 'preview'
        },
        curator: true
      }).catch(function (error) {
        var code = workshopErrorCode(error);
        if (code) workshopSetImpactStatus(workshopStatusKeyForCode(code, error), null, workshopErrorCopy(code, error));
      });
    }
  }

  function workshopConfirmPreview() {
    if (!workshopIsPreviewOpen()) return;
    if (workshopPreviewSubmitted) {
      workshopSetImpactStatus('status.alreadySubmitted', null, 'Preview already submitted');
      return;
    }
    var preview = workshopPreview && typeof workshopPreview === 'object' ? workshopPreview : {};
    var row = workshopPreviewRow || {};
    var scope = workshopText(preview.scopeId) || workshopText(preview.scope) ||
      workshopText(row.scopeId) || scopeValue();
    var kind = workshopPreviewKind(preview, row.action);
    var previewId = workshopText(preview.previewId) || ('preview_' + workshopText(row.id));
    var actor = workshopText(preview.actorId) || workshopActorId();
    var role = workshopText(preview.authorization && preview.authorization.role) ||
      workshopText(workshopConfig().role) || 'reviewer';
    var confirmUnit = workshopText(row && row.unit);
    var confirmValue = kind === 'correction'
      ? (workshopText(row && row.replacementValue) || workshopText(row && row.value) || '3')
      : workshopText(row && row.value);
    var confirmTargetId = workshopText(preview.targetId) ||
      workshopText(row && (row.evidenceId || row.beliefId || row.targetId || row.edgeId || row.id));
    var payload = {
      previewId: previewId,
      preview_id: previewId,
      scopeId: scope,
      scope: scope,
      actorId: actor,
      mutationKind: kind,
      targetId: confirmTargetId,
      subject: workshopText(preview.subject) || workshopText(row && row.subject),
      setting: workshopText(preview.setting) || workshopText(row && row.relationship),
      value: confirmValue || undefined,
      unit: confirmUnit || undefined,
      expectedRevision: preview.revision,
      expectedDigest: preview.digest,
      authorization: {
        actorId: actor,
        scopeId: scope,
        role: role,
        authorized: true,
        ...(preview.approval && preview.approval.payloadHash ? { approvalPayloadHash: preview.approval.payloadHash } : {}),
        ...(preview.approval && preview.approval.auditHash ? { approvalAuditHash: preview.approval.auditHash } : {})
      },
      targetDetail: {
        id: workshopText(row.id),
        edgeId: workshopText(row.edgeId),
        subject: workshopText(row.subject),
        relationship: workshopText(row.relationship),
        value: workshopText(row.value),
        unit: workshopText(row.unit)
      }
    };
    if (preview.approval && typeof preview.approval === 'object') payload.approval = preview.approval;
    var seq = workshopPreviewSeq;
    workshopPreviewSubmitted = true;
    var confirm = $('impact-confirm');
    if (confirm) confirm.disabled = true;
    workshopSetImpactStatus('review.status.submitting', null, 'Submitting the change…');
    request('/v1/impact/confirm?scope=' + enc(scope), { method: 'POST', body: payload, curator: true }).then(function (data) {
      if (seq !== workshopPreviewSeq) return;
      if (data && data.preview && typeof data.preview === 'object') workshopPreview = data.preview;
      workshopClosePreview(true);
      workshopSetImpactStatus('status.submitted', null, 'Change applied');
    }, function (error) {
      if (seq !== workshopPreviewSeq) return;
      workshopPreviewSubmitted = false;
      if (confirm) confirm.disabled = false;
      var code = workshopErrorCode(error);
      var statusKey = workshopStatusKeyForCode(code, error);
      workshopSetImpactStatus(statusKey, null, workshopT(statusKey, null, 'Preview stale'));
      var bodyNode = $('impact-preview-body');
      if (bodyNode) bodyNode.appendChild(el('p', 'p53-impact-dialog__error', workshopErrorCopy(code, error)));
    });
  }

  function workshopLoadRowQuote(row, seq) {
    if (!row || workshopText(row.quote) || !row.subject) return;
    var scope = workshopText(row.scopeId) || scopeValue();
    request('/v1/graph/entity?scope=' + enc(scope) + '&q=' + enc(row.subject) + '&limit=1&neighborLimit=0&evidenceLimit=3')
      .then(function (data) {
        if (seq !== workshopRequestSeq) return;
        var matches = data && Array.isArray(data.matches) ? data.matches : [];
        var evidence = matches[0] && Array.isArray(matches[0].evidence) ? matches[0].evidence : [];
        var picked = null;
        for (var i = 0; i < evidence.length; i += 1) {
          if (evidence[i] && workshopText(evidence[i].content)) { picked = evidence[i]; break; }
        }
        if (!picked) return;
        row.quote = workshopText(picked.content);
        row.evidenceId = workshopText(picked.id) || row.evidenceId;
        row.source = workshopText(row.source) || workshopText(picked.sourceUri) || workshopText(picked.id);
        workshopRender();
        workshopUpdateTableStatus();
      }, function () { /* quote inspection is best-effort */ });
  }

  function workshopHandleAction(actionId, row) {
    var action = workshopText(actionId).toLowerCase();
    if (action === 'inspect' || action === 'quote') {
      workshopSelectRowInternal(row, true);
      workshopLoadRowQuote(row, workshopRequestSeq);
      workshopUpdateTableStatus();
      return;
    }
    workshopOpenPreview(row, document.activeElement, action);
    workshopSelectRowInternal(row, false);
  }

  function bindWorkshopUi() {
    if (workshopBound) return;
    workshopBound = true;
    var search = $('relationship-search');
    if (search) {
      search.addEventListener('input', function () {
        workshopSearchText = workshopText(search.value);
        workshopFocusedId = null;
        workshopRender();
      });
      search.addEventListener('keydown', function (event) {
        if (!event || typeof event.key !== 'string') return;
        if (event.key === 'Escape') {
          if (event.preventDefault) event.preventDefault();
          search.value = '';
          workshopSearchText = '';
          workshopFocusedId = null;
          workshopRender();
          return;
        }
        if (!workshopFilteredRows.length) return;
        if (event.key === 'ArrowDown' || event.key === 'Enter') {
          if (event.preventDefault) event.preventDefault();
          workshopMoveRowFocus(workshopFilteredRows, 0);
          if (event.key === 'Enter') workshopSelectRowInternal(workshopFilteredRows[0], true);
          return;
        }
        if (event.key === 'End') {
          if (event.preventDefault) event.preventDefault();
          workshopMoveRowFocus(workshopFilteredRows, workshopFilteredRows.length - 1);
        }
      });
    }
    var cancel = $('impact-cancel');
    if (cancel) {
      cancel.addEventListener('click', function (event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        workshopCancelPreview();
      });
    }
    var confirm = $('impact-confirm');
    if (confirm) {
      confirm.addEventListener('click', function (event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        workshopConfirmPreview();
      });
    }
    var dialog = $('impact-preview');
    if (dialog) {
      dialog.addEventListener('keydown', function (event) {
        if (event && event.key === 'Escape') {
          if (event.preventDefault) event.preventDefault();
          workshopCancelPreview();
        }
      });
    }
    document.addEventListener('keydown', function (event) {
      if (event && event.key === 'Escape' && workshopIsPreviewOpen()) {
        if (event.preventDefault) event.preventDefault();
        workshopCancelPreview();
      }
    });
    workshopRenderResolution(null);
    workshopRender();
  }
`;
