/**
 * Client runtime, part 9: visible knowledge-graph build.
 *
 * `POST /v1/graph/build` promotes the zero-LLM Auto-KG entities and
 * co-occurrence relations into the curated graph that `/v1/graph` renders.
 * Every result value reaches the DOM through `textContent` — never innerHTML.
 */

export const CLIENT_GRAPH_BUILD = `
  function bindGraphBuild() {
    var start = $('graph-build-start');
    if (!start) return;
    start.addEventListener('click', function () { startGraphBuild(); });
  }

  function graphBuildNumber(id, fallback, min) {
    var input = $(id);
    var raw = input ? Number(input.value) : NaN;
    if (!isFinite(raw)) return fallback;
    raw = Math.floor(raw);
    if (raw < min) return min;
    return raw;
  }

  function startGraphBuild() {
    var host = $('graph-build-result');
    var start = $('graph-build-start');
    var body = {
      scopeId: writeScopeValue(),
      maxEntities: graphBuildNumber('graph-build-max-entities', 2000, 1),
      maxRelations: graphBuildNumber('graph-build-max-relations', 20000, 0)
    };
    if (start) start.disabled = true;
    if (host) { clear(host); host.appendChild(loading('PROMOTING AUTO-KG ENTITIES')); }
    setStatus('busy', 'BUILDING GRAPH');
    request('/v1/graph/build', { body: body }).then(function (data) {
      setStatus('online', 'CONNECTED');
      var result = data || {};
      if (host) renderGraphBuildResult(host, result);
      var entities = result.entities !== undefined ? result.entities : 0;
      var relations = result.relations !== undefined ? result.relations : 0;
      notify((entities + relations) > 0 ? 'ok' : 'info',
        'GRAPH BUILD · ' + signedGraphCount(entities) + ' ENTITIES · ' + signedGraphCount(relations) + ' RELATIONS');
      state.graph = null;
      loadGraph();
    }).catch(function (error) {
      setStatus('offline', 'OFFLINE');
      if (host) { clear(host); host.appendChild(errorPanel('GRAPH BUILD FAILED', error)); }
      notify('error', 'GRAPH BUILD FAILED · ' + (error && error.message ? error.message : 'unknown error'));
    }).then(function () {
      if (start) start.disabled = false;
    });
  }

  function signedGraphCount(value) {
    var numeric = Number(value);
    if (!isFinite(numeric)) return '0';
    return (numeric > 0 ? '+' : '') + numeric;
  }

  function renderGraphBuildResult(host, data) {
    clear(host);
    var strip = el('div', 'stats-strip');
    [
      ['ENTITIES', data.entities !== undefined ? data.entities : '—'],
      ['RELATIONS', data.relations !== undefined ? data.relations : '—'],
      ['SCANNED', data.entitiesScanned !== undefined ? data.entitiesScanned : '—'],
      ['ELAPSED', (data.elapsedMs !== undefined ? data.elapsedMs : 0) + ' MS']
    ].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    host.appendChild(strip);
    host.appendChild(kv([['SCOPE', scopeLabel(writeScopeValue())], ['COUNTED', 'NET ROWS THIS BUILD']]));
    var note = el('p', 'small muted');
    note.textContent = 'REPEAT IS SAFE — ONLY MISSING ROWS ARE INSERTED; A SMALLER HEAD PRUNES THE REST.';
    host.appendChild(note);
    var actions = el('div', 'toolbar');
    actions.appendChild(button('Refresh graph', 'btn--small', function () { refreshIngestedGraph(); }));
    host.appendChild(actions);
  }
`;
