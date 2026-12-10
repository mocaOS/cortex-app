/**
 * Client runtime, bi-temporal time-travel controls.
 *
 * Both the Graph Explorer and the Recall Playground expose an `AS OF date`
 * control (presets NOW / -7D / -30D / -1Y plus a custom ISO date). Every scrub
 * forwards `asOfValid` + `includeHistory` to `/v1/recall`, so the surface shows
 * exactly what the institution knew on that date — not what it knows now.
 *
 * No DOM work runs at module load, which lets the tests evaluate the date
 * helpers directly.
 */

export const CLIENT_ASOF = `
  var AS_OF_PRESETS = ["now", "-7d", "-30d", "-1y"];
  var AS_OF_DAY_MS = 86400000;

  function asOfInputIds(target) {
    if (target === 'recall') return ['asof-date', 'recall-as-of'];
    return [target + '-as-of'];
  }

  function asOfBadgeIds(target) {
    if (target === 'recall') return ['asof-badge', 'recall-asof-badge'];
    return [target + '-asof-badge'];
  }

  function asOfInput(target) { return $(target + '-as-of'); }
  function asOfHistoryInput(target) { return $(target + '-history'); }

  function asOfIsoValue(value) {
    var text = value === undefined || value === null ? '' : String(value).trim();
    return /^\\d{4}-\\d{2}-\\d{2}$/.test(text) ? text : '';
  }

  /**
   * The Recall Playground exposes the visible '#asof-date' and keeps the
   * canonical '#recall-as-of' in sync with it (and vice versa). Either field
   * can seed the effective cut-off, so a preset click and a typed date behave
   * identically and both badges stay honest.
   */
  function asOfDateValue(target) {
    var ids = asOfInputIds(target);
    for (var i = 0; i < ids.length; i += 1) {
      var input = $(ids[i]);
      var iso = asOfIsoValue(input && input.value);
      if (iso) return iso;
    }
    return '';
  }

  function setAsOfDateValue(target, iso) {
    var value = asOfIsoValue(iso);
    asOfInputIds(target).forEach(function (id) {
      var input = $(id);
      if (input) input.value = value;
    });
  }

  function asOfMillis(target) {
    var value = asOfDateValue(target);
    if (!value) return null;
    var parsed = new Date(value + 'T00:00:00Z').getTime();
    return isNaN(parsed) ? null : parsed;
  }

  function asOfIsoForPreset(preset, nowMs) {
    var days = preset === '-7d' ? 7 : preset === '-30d' ? 30 : preset === '-1y' ? 365 : 0;
    if (!days) return '';
    var base = typeof nowMs === 'number' && isFinite(nowMs) ? nowMs : Date.now();
    return new Date(base - days * AS_OF_DAY_MS).toISOString().slice(0, 10);
  }

  function syncAsOfPills(target, preset) {
    var pills = document.querySelectorAll('[data-asof-target="' + target + '"]');
    Array.prototype.forEach.call(pills, function (pill) {
      var active = pill.getAttribute('data-asof') === preset;
      pill.classList.toggle('is-active', active);
      pill.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function presetForDate(target, nowMs) {
    var value = asOfDateValue(target);
    if (!value) return 'now';
    for (var i = 1; i < AS_OF_PRESETS.length; i += 1) {
      if (value === asOfIsoForPreset(AS_OF_PRESETS[i], nowMs)) return AS_OF_PRESETS[i];
    }
    return 'custom';
  }

  function updateAsOfBadge(target) {
    var history = asOfHistoryInput(target);
    var iso = asOfDateValue(target);
    var text = iso
      ? 'AS OF ' + iso + ' · ' + (history && history.checked ? 'INCLUDES HISTORY' : 'VALID THEN ONLY')
      : 'LIVE · CURRENT KNOWLEDGE';
    var stateName = iso ? 'history' : 'live';
    asOfBadgeIds(target).forEach(function (id) {
      var badgeNode = $(id);
      if (!badgeNode) return;
      badgeNode.textContent = text;
      badgeNode.setAttribute('data-state', stateName);
    });
  }

  function applyAsOfPreset(target, preset) {
    var history = asOfHistoryInput(target);
    var iso = asOfIsoForPreset(preset);
    setAsOfDateValue(target, iso);
    if (history) history.checked = Boolean(iso);
    syncAsOfPills(target, preset);
    updateAsOfBadge(target);
    dispatchAsOf(target);
  }

  function dispatchAsOf(target) {
    if (target === 'graph') { scrubGraphAsOf(); return; }
    updateAsOfBadge(target);
    if (typeof state !== 'undefined' && state && state.recall && typeof runRecall === 'function') runRecall();
  }

  function scrubGraphAsOf() {
    var iso = asOfDateValue('graph');
    var results = $('graph-asof-results');
    if (results) { clear(results); results.hidden = !iso; }
    state.graphAsOf = iso || null;
    state.graph = null;
    state.selected = null;
    var focus = $('entity-search') && $('entity-search').value ? $('entity-search').value.trim() : '';
    loadGraph(focus || undefined);
    notify('info', iso ? 'TIME TRAVEL · WHAT THE ORGANIZATION KNEW AS OF ' + iso : 'LIVE · CURRENT KNOWLEDGE');
  }

  function renderGraphAsOfSummary(recallResult) {
    var host = $('graph-asof-results');
    if (!host) return;
    clear(host);
    var iso = asOfDateValue('graph');
    if (!iso) {
      host.hidden = true;
      host.setAttribute('hidden', 'hidden');
      return;
    }
    host.hidden = false;
    host.removeAttribute('hidden');
    var items = (recallResult && recallResult.items) || [];
    var beliefs = items.filter(function (item) { return item && item.type === 'belief'; });
    var evidence = items.filter(function (item) { return item && item.type === 'evidence'; });
    host.appendChild(el('p', 'eyebrow', 'BI-TEMPORAL TIME TRAVEL · WHAT THE ORGANIZATION KNEW AS OF ' + iso));
    var strip = el('div', 'stats-strip');
    [['BELIEFS VALID THEN', beliefs.length], ['EVIDENCE KNOWN THEN', evidence.length], ['MODE', 'AS OF VALID']].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    host.appendChild(strip);
    if (!beliefs.length) {
      host.appendChild(el('div', 'empty', 'NOTHING KNOWN AS OF ' + iso + ' — THE ORGANIZATION HAD NOT YET RECORDED THIS'));
      return;
    }
    beliefs.slice(0, 6).forEach(function (item) {
      var card = el('article', 'result-card');
      var top = el('div', 'result-card__top');
      top.appendChild(badge(item.standing));
      top.appendChild(mono(item.claimKey || shortId(item.id)));
      card.appendChild(top);
      card.appendChild(el('p', 'result-card__content', item.content || ''));
      card.appendChild(mono('VALID ' + formatTime(item.validAt) + ' → ' + formatTime(item.invalidAt), 'muted small'));
      host.appendChild(card);
    });
  }

  function bindAsOfField(target, id) {
    var input = $(id);
    if (!input) return;
    input.addEventListener('change', function () {
      var raw = input.value ? String(input.value).trim() : '';
      // Empty clears the cut-off; a partial/typed value waits for a real date.
      if (raw && !asOfIsoValue(raw)) return;
      setAsOfDateValue(target, raw);
      syncAsOfPills(target, presetForDate(target));
      updateAsOfBadge(target);
      dispatchAsOf(target);
    });
  }

  function bindTimeTravelControls() {
    var pills = document.querySelectorAll('[data-asof-target]');
    Array.prototype.forEach.call(pills, function (pill) {
      pill.addEventListener('click', function () {
        var target = pill.getAttribute('data-asof-target') || 'recall';
        applyAsOfPreset(target, pill.getAttribute('data-asof') || 'now');
      });
    });
    ['graph', 'recall'].forEach(function (target) {
      asOfInputIds(target).forEach(function (id) { bindAsOfField(target, id); });
      var history = asOfHistoryInput(target);
      if (history) {
        history.addEventListener('change', function () {
          updateAsOfBadge(target);
          if (target === 'recall' && typeof state !== 'undefined' && state && state.recall && typeof runRecall === 'function') runRecall();
        });
      }
      // Seed both fields and both badges from whichever one already carries a
      // date, so switching views never shows two different time cut-offs.
      var iso = asOfDateValue(target);
      if (iso) setAsOfDateValue(target, iso);
      syncAsOfPills(target, presetForDate(target));
      updateAsOfBadge(target);
    });
  }
`;

/** Preset identifiers shipped by the time-travel control. */
export const AS_OF_PRESET_KEYS = ["now", "-7d", "-30d", "-1y"] as const;
