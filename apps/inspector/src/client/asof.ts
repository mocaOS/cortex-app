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

  function asOfInput(target) { return $(target + '-as-of'); }
  function asOfHistoryInput(target) { return $(target + '-history'); }

  function asOfDateValue(target) {
    var input = asOfInput(target);
    var value = input && input.value ? String(input.value).trim() : '';
    return /^\\d{4}-\\d{2}-\\d{2}$/.test(value) ? value : '';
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
    var badgeNode = $(target + '-asof-badge');
    if (!badgeNode) return;
    var history = asOfHistoryInput(target);
    var iso = asOfDateValue(target);
    if (!iso) {
      badgeNode.textContent = 'LIVE · CURRENT KNOWLEDGE';
      badgeNode.setAttribute('data-state', 'live');
      return;
    }
    badgeNode.textContent = 'AS OF ' + iso + ' · ' + (history && history.checked ? 'INCLUDES HISTORY' : 'VALID THEN ONLY');
    badgeNode.setAttribute('data-state', 'history');
  }

  function applyAsOfPreset(target, preset) {
    var input = asOfInput(target);
    var history = asOfHistoryInput(target);
    var iso = asOfIsoForPreset(preset);
    if (input) input.value = iso;
    if (history) history.checked = Boolean(iso);
    syncAsOfPills(target, preset);
    updateAsOfBadge(target);
    dispatchAsOf(target);
  }

  function dispatchAsOf(target) {
    if (target === 'graph') { scrubGraphAsOf(); return; }
    updateAsOfBadge(target);
    if (state.recall) runRecall();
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

  function bindTimeTravelControls() {
    var pills = document.querySelectorAll('[data-asof-target]');
    Array.prototype.forEach.call(pills, function (pill) {
      pill.addEventListener('click', function () {
        var target = pill.getAttribute('data-asof-target') || 'recall';
        applyAsOfPreset(target, pill.getAttribute('data-asof') || 'now');
      });
    });
    ['graph', 'recall'].forEach(function (target) {
      var input = asOfInput(target);
      if (input) {
        input.addEventListener('change', function () {
          syncAsOfPills(target, presetForDate(target));
          updateAsOfBadge(target);
          dispatchAsOf(target);
        });
      }
      var history = asOfHistoryInput(target);
      if (history) {
        history.addEventListener('change', function () {
          updateAsOfBadge(target);
          if (target === 'recall' && state.recall) runRecall();
        });
      }
      updateAsOfBadge(target);
    });
  }
`;

/** Preset identifiers shipped by the time-travel control. */
export const AS_OF_PRESET_KEYS = ["now", "-7d", "-30d", "-1y"] as const;
