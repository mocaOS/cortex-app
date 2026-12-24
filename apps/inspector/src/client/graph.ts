/**
 * Client runtime, part 2: lazy core / neighborhood graph explorer.
 *
 * The Graph view never downloads the whole scope. It starts from the fast
 * `/v1/graph/core` projection (highest-degree connected entities *with the real
 * weighted edges between them*), searches entities through `/v1/graph/entity`,
 * expands one hop at a time through `/v1/graph/neighborhood`, and re-promotes
 * the scope through `/v1/graph/build`. Rendering is a calm monochrome canvas
 * with one orange accent; every DOM value goes through `textContent` — never
 * an HTML-string assignment.
 */

export const CLIENT_GRAPH = `
  var GRAPH_BG = '#0c0c0d';
  var GRAPH_EDGE = 'rgba(161, 161, 170, 0.22)';
  var GRAPH_EDGE_ACTIVE = 'rgba(232, 142, 56, 0.85)';
  var GRAPH_NODE_FILL = '#27272a';
  var GRAPH_NODE_STROKE = '#52525b';
  var GRAPH_NEIGHBOR_FILL = '#3f3f46';
  var GRAPH_NEIGHBOR_STROKE = '#a1a1aa';
  var GRAPH_ACTIVE_FILL = '#e88e38';
  var GRAPH_ACTIVE_STROKE = '#fac56d';
  var GRAPH_LABEL = '#a1a1aa';
  var GRAPH_LABEL_ACTIVE = '#fac56d';
  var GRAPH_HUB_LIMIT = 15;
  var GRAPH_MAX_NEIGHBOR_ROWS = 12;
  var GRAPH_MAX_DOC_CARDS = 6;
  var GRAPH_LABEL_FONT = '600 11px Inter, system-ui, -apple-system, sans-serif';
  var GRAPH_CANVAS_FONT = '500 13px Inter, system-ui, -apple-system, sans-serif';
  var GRAPH_EMPTY_TEXT = 'No connected entities yet — upload documents in Documents, or uncheck Connected only.';

  var graphCamera = { scale: 1, x: 0, y: 0 };
  var graphPointer = { mode: null, node: null, x: 0, y: 0, moved: false };
  var graphRaf = 0;
  var graphLayoutFrames = 0;
  var graphHoverId = null;
  var graphFocusId = null;
  var graphSearchTimer = 0;
  var graphSearchSeq = 0;
  var graphLoadSeq = 0;

  function graphGeneration() {
    return typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
  }

  function graphCancelClientTimers() {
    if (graphSearchTimer) { window.clearTimeout(graphSearchTimer); graphSearchTimer = 0; }
    if (graphRebuildTimer) { window.clearInterval(graphRebuildTimer); graphRebuildTimer = 0; }
  }

  function graphResetClientState() {
    graphLoadSeq += 1;
    graphStatsSeq += 1;
    graphSearchSeq += 1;
    graphNeighborBusy = {};
    graphDocPending = {};
    graphCancelClientTimers();
  }
  var graphSearchMatches = [];
  var graphDocCache = {};
  var graphDocPending = {};
  var graphNeighborBusy = {};
  var graphTopHubs = {};
  var graphControlsBound = false;
  var graphStatsSeq = 0;
  var graphLoaded = false;
  var graphEnrichRunning = false;
  var graphPopGapButton = null;
  var GRAPH_ENRICH_BUSY_TITLE = 'Tier D enrichment is already running — the graph refreshes when it finishes.';

  function graphNum(value, fallback) {
    var numeric = Number(value);
    return isFinite(numeric) ? numeric : fallback;
  }

  function graphLog2(value) {
    return Math.log(value > 0 ? value : 1) / Math.LN2;
  }

  function graphCountLabel(value) {
    var numeric = Math.round(graphNum(value, 0));
    var negative = numeric < 0;
    var text = String(Math.abs(numeric));
    var out = '';
    var seen = 0;
    for (var i = text.length - 1; i >= 0; i -= 1) {
      out = text.charAt(i) + out;
      seen += 1;
      if (seen % 3 === 0 && i > 0) out = ',' + out;
    }
    return (negative ? '-' : '') + out;
  }

  function graphErrorMessage(error) {
    return error && error.message ? String(error.message) : 'daemon did not answer';
  }

  function graphLimitValue() {
    var select = $('graph-limit');
    var raw = select ? graphNum(select.value, 100) : 100;
    raw = Math.floor(raw);
    if (raw < 1) return 100;
    if (raw > 500) return 500;
    return raw;
  }

  function graphConnectedOnlyValue() {
    var box = $('graph-connected-only');
    return box ? Boolean(box.checked) : true;
  }

  function graphWeight(value) {
    return Math.max(0, graphNum(value, 1));
  }

  function graphNodeRadius(node) {
    var degree = Math.max(0, graphNum(node && node.degree, 0));
    return Math.min(15, Math.max(5, 5 + graphLog2(degree + 2) * 1.9));
  }

  function graphEdgeWidth(weight) {
    return Math.min(3, 0.8 + graphLog2(graphWeight(weight) + 1) * 0.5);
  }

  function graphCanvasSize() {
    var canvas = $('graph-canvas');
    var width = canvas && canvas.clientWidth ? canvas.clientWidth : 800;
    var height = canvas && canvas.clientHeight ? canvas.clientHeight : 560;
    return { width: width, height: height };
  }

  // ---- view model -------------------------------------------------------

  function graphNewGraph(stats) {
    return {
      nodes: [],
      links: [],
      nodeById: {},
      edgeKeys: {},
      stats: stats || {},
      expanded: {},
      connectedOnly: true,
      limit: 0
    };
  }

  function graphShortId(id) {
    var value = String(id === undefined || id === null ? '' : id);
    return value.length > 20 ? value.slice(0, 10) + '…' + value.slice(-6) : value;
  }

  function graphKindPillText(kind) {
    var value = String(kind === undefined || kind === null ? '' : kind).trim();
    if (!value || value.toLowerCase() === 'auto' || value.toLowerCase() === 'entity') return '';
    return value;
  }

  function graphDescriptionText(value) {
    if (typeof value !== 'string') return '';
    return value.trim();
  }

  function graphAliasList(value) {
    if (Array.isArray(value)) {
      return value.map(function (alias) { return String(alias === undefined || alias === null ? '' : alias).trim(); })
        .filter(function (alias) { return alias.length > 0; });
    }
    if (typeof value === 'string' && value.trim()) {
      var text = value.trim();
      if (text.charAt(0) === '[') {
        try {
          var parsed = JSON.parse(text);
          if (Array.isArray(parsed)) return graphAliasList(parsed);
        } catch (err) {}
      }
      return text.split(',').map(function (alias) { return alias.trim(); })
        .filter(function (alias) { return alias.length > 0; });
    }
    return [];
  }

  function graphAliasLine(aliases) {
    var list = graphAliasList(aliases);
    if (!list.length) return '';
    return 'Also known as: ' + list.join(', ');
  }

  function graphPredicateLabel(predicate) {
    var value = String(predicate === undefined || predicate === null ? '' : predicate).trim();
    if (!value || value.toLowerCase() === 'co_occurs' || value.toLowerCase() === 'relation') return '';
    return value;
  }

  function graphWeightLabel(value) {
    return String(Math.round(graphWeight(value) * 10) / 10);
  }

  function graphNeighborLabel(entry) {
    var item = entry || {};
    var node = item.node || {};
    var name = String(node.name || graphShortId(node.id));
    var predicate = graphPredicateLabel(item.predicate);
    var head = predicate ? (item.direction === 'in' ? name + ' · ' + predicate : predicate + ' · ' + name) : name;
    return head + ' · w' + graphWeightLabel(item.weight) + ' · ' + graphCountLabel(node.degree) + ' links';
  }

  function graphMergeAliases(node, incoming) {
    if (!node) return;
    var aliases = graphAliasList((node.aliases || []).concat(graphAliasList(incoming)));
    var seen = {};
    var out = [];
    aliases.forEach(function (alias) {
      var key = alias.toLowerCase();
      if (seen[key] || alias === node.name) return;
      seen[key] = true;
      out.push(alias);
    });
    if (out.length) node.aliases = out;
  }

  function graphAddNode(graph, spec) {
    if (!graph || !spec) return null;
    var id = spec.id !== undefined && spec.id !== null ? String(spec.id) : '';
    if (!id) return null;
    var existing = graph.nodeById[id];
    var degree = Math.max(0, graphNum(spec.degree, 0));
    var docFreq = Math.max(0, graphNum(spec.docFreq !== undefined ? spec.docFreq : spec.doc_freq, 0));
    var description = graphDescriptionText(spec.description);
    if (existing) {
      if (degree > existing.degree) existing.degree = degree;
      if (docFreq > existing.docFreq) existing.docFreq = docFreq;
      if (spec.name && spec.name !== graphShortId(id)) existing.name = String(spec.name);
      if (spec.kind) existing.kind = String(spec.kind);
      if (spec.scopeId) existing.scopeId = String(spec.scopeId);
      if (description && !existing.description) existing.description = description;
      graphMergeAliases(existing, spec.aliases !== undefined ? spec.aliases : spec.aliases_json);
      return existing;
    }
    var node = {
      id: id,
      name: String(spec.name || spec.label || graphShortId(id)),
      kind: spec.kind ? String(spec.kind) : 'entity',
      description: description,
      aliases: [],
      degree: degree,
      docFreq: docFreq,
      scopeId: spec.scopeId ? String(spec.scopeId) : '',
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      seeded: false,
      fixed: false
    };
    graphMergeAliases(node, spec.aliases !== undefined ? spec.aliases : spec.aliases_json);
    graph.nodeById[id] = node;
    graph.nodes.push(node);
    return node;
  }

  function graphEndpointId(value) {
    if (value && typeof value === 'object') {
      return value.id !== undefined && value.id !== null ? value.id : '';
    }
    return value;
  }

  function graphAddEdge(graph, spec) {
    if (!graph || !spec) return false;
    var sourceId = String(graphEndpointId(spec.source !== undefined ? spec.source : (spec.fromEntityId !== undefined ? spec.fromEntityId : spec.from)));
    var targetId = String(graphEndpointId(spec.target !== undefined ? spec.target : (spec.toEntityId !== undefined ? spec.toEntityId : spec.to)));
    if (!sourceId || !targetId || sourceId === 'undefined' || targetId === 'undefined') return false;
    if (sourceId === targetId) return false;
    var source = graph.nodeById[sourceId];
    var target = graph.nodeById[targetId];
    if (!source || !target) return false;
    var predicate = spec.predicate ? String(spec.predicate) : 'relation';
    var edgeId = spec.id ? String(spec.id) : '';
    var pairKey = sourceId < targetId
      ? sourceId + '|' + targetId + '|' + predicate
      : targetId + '|' + sourceId + '|' + predicate;
    if (edgeId && graph.edgeKeys['id:' + edgeId]) return false;
    if (graph.edgeKeys['pair:' + pairKey]) return false;
    graph.edgeKeys['pair:' + pairKey] = true;
    if (edgeId) graph.edgeKeys['id:' + edgeId] = true;
    graph.links.push({
      id: edgeId,
      source: source,
      target: target,
      predicate: predicate,
      description: graphDescriptionText(spec.description),
      weight: graphWeight(spec.weight)
    });
    return true;
  }

  function graphNeighbors(graph, node) {
    var out = [];
    if (!graph || !node) return out;
    var seen = {};
    graph.links.forEach(function (link) {
      var other = null;
      var direction = 'out';
      if (link.source.id === node.id) other = link.target;
      else if (link.target.id === node.id) {
        other = link.source;
        direction = 'in';
      }
      if (!other || seen[other.id]) return;
      seen[other.id] = true;
      out.push({
        node: other,
        weight: link.weight,
        predicate: link.predicate,
        description: link.description,
        direction: direction
      });
    });
    out.sort(function (a, b) {
      return (b.weight - a.weight) ||
        (b.node.degree - a.node.degree) ||
        String(a.node.name).localeCompare(String(b.node.name));
    });
    return out;
  }

  function graphNeighborIdSet(graph, node) {
    var ids = {};
    if (!graph || !node) return ids;
    graph.links.forEach(function (link) {
      if (link.source.id === node.id) ids[link.target.id] = true;
      else if (link.target.id === node.id) ids[link.source.id] = true;
    });
    return ids;
  }

  function graphUpdateHubs(graph) {
    graphTopHubs = {};
    if (!graph) return;
    var sorted = graph.nodes.slice().sort(function (a, b) {
      return (b.degree - a.degree) ||
        (b.docFreq - a.docFreq) ||
        String(a.id).localeCompare(String(b.id));
    }).slice(0, GRAPH_HUB_LIMIT);
    sorted.forEach(function (node) { graphTopHubs[node.id] = true; });
  }

  function graphFromCore(data) {
    var graph = graphNewGraph(data && data.stats);
    ((data && data.nodes) || []).forEach(function (node) { graphAddNode(graph, node); });
    ((data && data.edges) || []).forEach(function (edge) { graphAddEdge(graph, edge); });
    if (data) {
      graph.connectedOnly = data.connectedOnly !== undefined ? Boolean(data.connectedOnly) : true;
      graph.limit = graphNum(data.limit, 0);
    }
    return graph;
  }

  // ---- deterministic layout ---------------------------------------------

  function graphSeedLayout(graph) {
    if (!graph) return;
    var size = graphCanvasSize();
    var ordered = graph.nodes.slice().sort(function (a, b) {
      return (b.degree - a.degree) || String(a.id).localeCompare(String(b.id));
    });
    var count = Math.max(1, ordered.length);
    ordered.forEach(function (node, index) {
      if (node.seeded) return;
      var angle = index * 2.399963229728653;
      var radius = Math.min(size.width, size.height) * (0.06 + 0.4 * Math.sqrt((index + 1) / count));
      node.x = size.width / 2 + Math.cos(angle) * radius;
      node.y = size.height / 2 + Math.sin(angle) * radius;
      node.vx = 0;
      node.vy = 0;
      node.seeded = true;
    });
  }

  function graphPositionFresh(center, fresh) {
    if (!fresh || !fresh.length) return;
    var size = graphCanvasSize();
    var cx = center && center.seeded ? center.x : size.width / 2;
    var cy = center && center.seeded ? center.y : size.height / 2;
    fresh.forEach(function (node, index) {
      if (node.seeded) return;
      var angle = index * 2.399963229728653;
      var radius = 70 + 26 * (index % 4);
      node.x = cx + Math.cos(angle) * radius;
      node.y = cy + Math.sin(angle) * radius;
      node.vx = 0;
      node.vy = 0;
      node.seeded = true;
    });
  }

  function graphStepSimulation() {
    var graph = state.graph;
    if (!graph) return;
    var nodes = graph.nodes;
    var links = graph.links;
    if (!nodes.length) return;
    var size = graphCanvasSize();
    var width = size.width;
    var height = size.height;
    var area = Math.max(1, width * height);
    var k = Math.sqrt(area / Math.max(1, nodes.length)) * 0.55;
    var i;
    var j;

    for (i = 0; i < nodes.length; i += 1) {
      var a = nodes[i];
      if (a.fixed) continue;
      for (j = i + 1; j < nodes.length; j += 1) {
        var b = nodes[j];
        var dx = b.x - a.x;
        var dy = b.y - a.y;
        var dist2 = dx * dx + dy * dy;
        if (dist2 < 1) dist2 = 1;
        if (dist2 > 640000) continue;
        var dist = Math.sqrt(dist2);
        var force = ((k * k) / dist) * 0.12;
        var fx = (dx / dist) * force;
        var fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        if (!b.fixed) { b.vx += fx; b.vy += fy; }
      }
    }

    for (i = 0; i < links.length; i += 1) {
      var link = links[i];
      var source = link.source;
      var target = link.target;
      var lx = target.x - source.x;
      var ly = target.y - source.y;
      var length = Math.sqrt(lx * lx + ly * ly);
      if (length < 1) length = 1;
      var ideal = 84 + 30 / (1 + link.weight);
      var pull = (length - ideal) * 0.012 * Math.min(3, 0.6 + link.weight * 0.2);
      var px = (lx / length) * pull;
      var py = (ly / length) * pull;
      if (!source.fixed) { source.vx += px; source.vy += py; }
      if (!target.fixed) { target.vx -= px; target.vy -= py; }
    }

    for (i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (node.fixed) continue;
      var hub = Math.min(1, node.degree / 24);
      node.vx += (width / 2 - node.x) * (0.0012 + 0.0035 * hub);
      node.vy += (height / 2 - node.y) * (0.0012 + 0.0035 * hub);
      node.vx *= 0.84;
      node.vy *= 0.84;
      var speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
      if (speed > 5) {
        node.vx = (node.vx / speed) * 5;
        node.vy = (node.vy / speed) * 5;
      }
      node.x += node.vx;
      node.y += node.vy;
    }
  }

  function graphStartLoop(frames) {
    if (frames && frames > graphLayoutFrames) graphLayoutFrames = frames;
    if (graphRaf) return;
    graphRaf = window.requestAnimationFrame(graphFrame);
  }

  function graphFrame() {
    graphRaf = 0;
    if (state.view !== 'graph') { graphLayoutFrames = 0; return; }
    if (graphLayoutFrames > 0) {
      graphStepSimulation();
      graphLayoutFrames -= 1;
    }
    graphDraw();
    if (graphLayoutFrames > 0) graphRaf = window.requestAnimationFrame(graphFrame);
  }

  // Kept for the tab router: redraw instead of restarting physics.
  function startLoop() {
    graphStartLoop(0);
  }

  // Kept for legacy bootstrap code; the cluster panel is gone in this view.
  function renderClusterSummary() {
    var panelNode = $('cluster-panel');
    if (panelNode) panelNode.hidden = true;
  }

  // ---- canvas rendering --------------------------------------------------

  function graphDrawEdge(ctx, link, active) {
    var scale = Math.max(0.5, graphCamera.scale);
    var width = graphEdgeWidth(link.weight);
    if (active) width = Math.min(3, Math.max(1.8, width));
    ctx.beginPath();
    ctx.strokeStyle = active ? GRAPH_EDGE_ACTIVE : GRAPH_EDGE;
    ctx.lineWidth = width / scale;
    ctx.moveTo(link.source.x, link.source.y);
    ctx.lineTo(link.target.x, link.target.y);
    ctx.stroke();
  }

  function graphDrawNode(ctx, node, fill, stroke, active) {
    var scale = Math.max(0.5, graphCamera.scale);
    var radius = graphNodeRadius(node);
    ctx.beginPath();
    ctx.arc(node.x, node.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = (active ? 2 : 1.4) / scale;
    ctx.strokeStyle = stroke;
    ctx.stroke();
    if (active) {
      ctx.beginPath();
      ctx.arc(node.x, node.y, radius + 5 / scale, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(250, 197, 109, 0.5)';
      ctx.lineWidth = 1.5 / scale;
      ctx.stroke();
    }
  }

  function graphTrimLabel(text, max) {
    var value = String(text === undefined || text === null ? '' : text);
    if (value.length <= max) return value;
    return value.slice(0, max - 3) + '...';
  }

  function graphCanvasMessage(ctx, width, height) {
    ctx.fillStyle = '#71717a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = GRAPH_CANVAS_FONT;
    ctx.fillText('No connected entities yet', width / 2, height / 2 - 12);
    ctx.font = '500 11px Inter, system-ui, -apple-system, sans-serif';
    ctx.fillText('Upload documents in Documents, or uncheck Connected only.', width / 2, height / 2 + 12);
  }

  function graphDraw() {
    var canvas = $('graph-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var width = canvas.clientWidth;
    var height = canvas.clientHeight;
    if (!width || !height) return;
    var dpr = canvas.width / width;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = GRAPH_BG;
    ctx.fillRect(0, 0, width, height);

    var graph = state.graph;
    if (!graph) return;
    if (!graph.nodes.length) {
      graphCanvasMessage(ctx, width, height);
      return;
    }

    var selected = state.selected ? graph.nodeById[state.selected.id] : null;
    var hovered = graphHoverId ? graph.nodeById[graphHoverId] : null;
    var focus = graphFocusId ? graph.nodeById[graphFocusId] : null;
    var neighborIds = graphNeighborIdSet(graph, selected);
    var i;

    function isActive(node) {
      return Boolean((selected && node.id === selected.id) ||
        (hovered && node.id === hovered.id) ||
        (focus && node.id === focus.id));
    }

    function isLit(link) {
      return Boolean(
        (selected && (link.source.id === selected.id || link.target.id === selected.id)) ||
        (hovered && (link.source.id === hovered.id || link.target.id === hovered.id))
      );
    }

    ctx.save();
    ctx.translate(graphCamera.x, graphCamera.y);
    ctx.scale(graphCamera.scale, graphCamera.scale);

    for (i = 0; i < graph.links.length; i += 1) {
      if (!isLit(graph.links[i])) graphDrawEdge(ctx, graph.links[i], false);
    }
    for (i = 0; i < graph.links.length; i += 1) {
      if (isLit(graph.links[i])) graphDrawEdge(ctx, graph.links[i], true);
    }

    for (i = 0; i < graph.nodes.length; i += 1) {
      var plain = graph.nodes[i];
      if (isActive(plain) || neighborIds[plain.id]) continue;
      graphDrawNode(ctx, plain, GRAPH_NODE_FILL, GRAPH_NODE_STROKE, false);
    }
    for (i = 0; i < graph.nodes.length; i += 1) {
      var neighborNode = graph.nodes[i];
      if (isActive(neighborNode) || !neighborIds[neighborNode.id]) continue;
      graphDrawNode(ctx, neighborNode, GRAPH_NEIGHBOR_FILL, GRAPH_NEIGHBOR_STROKE, false);
    }
    for (i = 0; i < graph.nodes.length; i += 1) {
      var activeNode = graph.nodes[i];
      if (!isActive(activeNode)) continue;
      graphDrawNode(ctx, activeNode, GRAPH_ACTIVE_FILL, GRAPH_ACTIVE_STROKE, true);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = GRAPH_LABEL_FONT;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 4;
    for (i = 0; i < graph.nodes.length; i += 1) {
      var node = graph.nodes[i];
      var label = false;
      if (isActive(node)) label = true;
      else if (graphTopHubs[node.id]) label = true;
      else if (graph.expanded[node.id]) label = true;
      else if (neighborIds[node.id]) label = true;
      if (!label) continue;
      ctx.fillStyle = isActive(node) ? GRAPH_LABEL_ACTIVE : GRAPH_LABEL;
      ctx.fillText(graphTrimLabel(node.name, 26), node.x, node.y + graphNodeRadius(node) + 11);
    }
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'rgba(0, 0, 0, 0)';
    ctx.restore();
  }

  /**
   * Size the canvas backing store from the CSS box.
   *
   * The wrap's client box is read (never getBoundingClientRect, which includes
   * the border) and only canvas.width / canvas.height are assigned, and only
   * when they actually differ. CSS owns the displayed size
   * (width: 100%; height: 100%), so there is no style.height write-back and
   * therefore no ResizeObserver feedback loop.
   */
  function resizeGraphCanvas() {
    var canvas = $('graph-canvas');
    if (!canvas) return;
    var wrap = canvas.parentElement;
    var cssWidth = wrap && wrap.clientWidth ? Math.floor(wrap.clientWidth) : 0;
    var cssHeight = wrap && wrap.clientHeight ? Math.floor(wrap.clientHeight) : 0;
    if (!cssWidth || !cssHeight) {
      graphDraw();
      return;
    }
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var targetW = Math.max(320, Math.floor(cssWidth * dpr));
    var targetH = Math.max(320, Math.floor(cssHeight * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    graphDraw();
  }

  // ---- interaction helpers ----------------------------------------------

  function graphScreenPoint(event) {
    var canvas = $('graph-canvas');
    var rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function graphToWorld(point) {
    return {
      x: (point.x - graphCamera.x) / graphCamera.scale,
      y: (point.y - graphCamera.y) / graphCamera.scale
    };
  }

  function graphHitTest(point) {
    if (!state.graph) return null;
    var world = graphToWorld(point);
    var best = null;
    var bestDist = Infinity;
    state.graph.nodes.forEach(function (node) {
      var dx = node.x - world.x;
      var dy = node.y - world.y;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist <= graphNodeRadius(node) + 8 && dist < bestDist) {
        best = node;
        bestDist = dist;
      }
    });
    return best;
  }

  function graphCenterOn(node) {
    if (!node) return;
    var size = graphCanvasSize();
    graphCamera.x = size.width / 2 - node.x * graphCamera.scale;
    graphCamera.y = size.height / 2 - node.y * graphCamera.scale;
    graphDraw();
  }

  function graphZoom(factor, anchor) {
    var size = graphCanvasSize();
    var point = anchor || { x: size.width / 2, y: size.height / 2 };
    var world = graphToWorld(point);
    graphCamera.scale = Math.max(0.35, Math.min(2.6, graphCamera.scale * factor));
    graphCamera.x = point.x - world.x * graphCamera.scale;
    graphCamera.y = point.y - world.y * graphCamera.scale;
    graphDraw();
  }

  // Kept for the legacy provenance inspector's "Focus neighborhood" action.
  function focusEntity(name) {
    var value = typeof name === 'string' ? name.trim() : '';
    if (!value) {
      notify('error', 'Search for an entity to focus.');
      return;
    }
    var input = $('graph-search');
    if (input) input.value = value;
    graphFocusQuery(value);
  }

  // ---- entity search -----------------------------------------------------

  function graphCloseSearch() {
    var host = $('graph-search-results');
    var input = $('graph-search');
    if (input) input.setAttribute('aria-expanded', 'false');
    if (!host) return;
    host.hidden = true;
    host.setAttribute('hidden', 'hidden');
    clear(host);
  }

  function graphRenderSearchResults(query) {
    var host = $('graph-search-results');
    var input = $('graph-search');
    if (input) input.setAttribute('aria-expanded', 'true');
    if (!host) return;
    clear(host);
    host.hidden = false;
    host.removeAttribute('hidden');
    if (!graphSearchMatches.length) {
      host.appendChild(el('div', 'empty', 'No entities match "' + query + '"'));
      return;
    }
    graphSearchMatches.forEach(function (match) {
      var row = el('button', 'btn search-result', null);
      row.type = 'button';
      row.setAttribute('role', 'option');
      row.style.display = 'flex';
      row.style.width = '100%';
      row.style.justifyContent = 'space-between';
      row.style.gap = '12px';
      row.appendChild(el('span', null, match.name || shortId(match.id)));
      row.appendChild(el('span', 'small muted', graphCountLabel(match.docFreq) + ' docs · ' + graphCountLabel(match.relationCount) + ' relations'));
      row.addEventListener('click', function (event) {
        event.preventDefault();
        graphFocusMatch(match);
      });
      host.appendChild(row);
    });
  }

  function graphRunSearch(query) {
    var seq = ++graphSearchSeq;
    var scope = scopeValue();
    var path = '/v1/graph/entity?scope=' + enc(scope) +
      '&q=' + enc(query) +
      '&limit=8&neighborLimit=0&evidenceLimit=0';
    request(path).then(function (data) {
      if (seq !== graphSearchSeq) return;
      graphSearchMatches = data && Array.isArray(data.matches) ? data.matches : [];
      graphRenderSearchResults(query);
    }).catch(function (error) {
      if (seq !== graphSearchSeq) return;
      graphSearchMatches = [];
      var host = $('graph-search-results');
      if (!host) return;
      clear(host);
      host.hidden = false;
      host.removeAttribute('hidden');
      host.appendChild(el('div', 'empty', 'Entity search failed — ' + graphErrorMessage(error)));
    });
  }

  function graphFocusQuery(query) {
    var value = String(query === undefined || query === null ? '' : query).trim();
    if (!value) return;
    var scope = scopeValue();
    request('/v1/graph/entity?scope=' + enc(scope) +
      '&q=' + enc(value) +
      '&limit=1&neighborLimit=0&evidenceLimit=0').then(function (data) {
      var matches = data && Array.isArray(data.matches) ? data.matches : [];
      if (matches.length) graphFocusMatch(matches[0]);
      else notify('info', 'No entity matches "' + value + '".');
    }).catch(function (error) {
      notify('error', 'Entity lookup failed — ' + graphErrorMessage(error));
    });
  }

  function graphFocusMatch(match) {
    if (!match || !match.id) return;
    graphFocusId = String(match.id);
    graphSearchMatches = [];
    graphCloseSearch();
    var input = $('graph-search');
    if (input) input.value = match.name || '';
    if (!state.graph) state.graph = graphNewGraph(state.coreGraph && state.coreGraph.stats);
    var existing = state.graph.nodeById[graphFocusId];
    if (existing) {
      graphSelectNode(existing);
      graphCenterOn(existing);
    }
    graphLoadNeighborhood({ entityId: graphFocusId, limit: 30, focus: true, scopeId: match.scopeId });
  }

  // ---- selection + inspector --------------------------------------------

  function graphSelectNode(node) {
    if (!node) {
      state.selected = null;
      if (typeof workshopSyncGraphNode === 'function') workshopSyncGraphNode(null);
      graphRenderInspector(null);
      graphDraw();
      return;
    }
    state.selected = node;
    if (typeof workshopSyncGraphNode === 'function') workshopSyncGraphNode(node);
    graphRenderInspector(node);
    graphDraw();
    graphEnsureDocs(node);
  }

  function graphSelectOrFocus(node) {
    if (!node) return;
    var onCanvas = state.graph && state.graph.nodeById[node.id];
    if (onCanvas) {
      graphSelectNode(onCanvas);
      return;
    }
    graphLoadNeighborhood({ entityId: node.id, limit: 25, focus: true, scopeId: node.scopeId });
  }

  /**
   * The concrete scope a node lives in. Under All scopes the node's own
   * scopeId is authoritative for neighborhood, timeline and document reads;
   * it never falls back to the wildcard, because those routes are
   * strictly single-scope.
   */
  function graphNodeScope(node) {
    var scope = node && node.scopeId ? String(node.scopeId) : '';
    if (!isAllScopes(scope)) return scope;
    return writeScopeValue();
  }

  function graphEnsureDocs(node) {
    if (!node || !node.id) return;
    if (graphDocCache[node.id] || graphDocPending[node.id]) return;
    graphDocPending[node.id] = true;
    var scope = graphNodeScope(node);
    request('/v1/graph/neighborhood?scope=' + enc(scope) + '&entityId=' + enc(node.id) + '&limit=1')
      .then(function (data) {
        graphDocPending[node.id] = false;
        graphDocCache[node.id] = data && Array.isArray(data.documents) ? data.documents : [];
        if (state.selected && state.selected.id === node.id) graphRenderInspector(state.selected);
      })
      .catch(function () {
        graphDocPending[node.id] = false;
        graphDocCache[node.id] = [];
        if (state.selected && state.selected.id === node.id) graphRenderInspector(state.selected);
      });
  }

  function graphNeighborSection(node) {
    var wrap = el('div');
    wrap.appendChild(el('p', 'section-label', 'Connected entities'));
    var neighbors = graphNeighbors(state.graph, node);
    if (!neighbors.length) {
      wrap.appendChild(el('p', 'small muted', 'No connected entities yet. Expand neighbors to look one hop further.'));
      return wrap;
    }
    var list = el('div', 'actions');
    neighbors.slice(0, GRAPH_MAX_NEIGHBOR_ROWS).forEach(function (entry) {
      var item = button(graphNeighborLabel(entry), 'btn--small', function () { graphSelectOrFocus(entry.node); });
      if (entry.description) item.title = entry.description;
      list.appendChild(item);
    });
    wrap.appendChild(list);
    return wrap;
  }

  function graphDocSection(node) {
    var wrap = el('div');
    wrap.appendChild(el('p', 'section-label', 'Source documents'));
    var docs = graphDocCache[node.id];
    if (!docs) {
      if (graphDocPending[node.id]) wrap.appendChild(loading('Loading source documents'));
      else wrap.appendChild(el('p', 'small muted', 'Source documents load with the neighborhood.'));
      return wrap;
    }
    if (!docs.length) {
      wrap.appendChild(el('p', 'small muted', 'No source documents mention this entity yet.'));
      return wrap;
    }
    docs.slice(0, GRAPH_MAX_DOC_CARDS).forEach(function (doc) {
      var card = el('div', 'result-card');
      var top = el('div', 'result-card__top');
      top.appendChild(el('strong', null, doc.filename || doc.sourceUri || 'document'));
      if (doc.recordedAt) top.appendChild(el('span', 'result-card__meta', formatTime(doc.recordedAt)));
      card.appendChild(top);
      if (doc.snippet) card.appendChild(el('p', 'result-card__content', doc.snippet));
      if (doc.sourceUri) card.appendChild(el('div', 'result-card__meta', doc.sourceUri));
      wrap.appendChild(card);
    });
    return wrap;
  }

  function graphNodeProvenanceType(node) {
    var kind = String((node && (node.type || node.kind)) || '').toLowerCase();
    if (kind === 'belief' || kind === 'beliefs') return 'belief';
    if (kind === 'evidence') return 'evidence';
    return 'entity';
  }

  function graphProvenanceNode(node) {
    var type = graphNodeProvenanceType(node);
    return {
      id: node.id,
      type: type,
      label: node.name,
      content: node.description || '',
      standing: node.standing || 'corroborated',
      data: {
        name: node.name,
        kind: node.kind,
        description: node.description,
        normalizedName: node.normalizedName,
        createdAt: node.createdAt
      }
    };
  }

  /**
   * Keep the aside's '#provenance-body' alive for every graph selection:
   * belief/evidence nodes delegate to the shared provenance inspector, while
   * entities render an explicit mention/evidence-link list so operators can
   * see what backs the node they clicked.
   */
  function graphProvenanceSection(node) {
    var body = $('provenance-body');
    if (!body) return;
    if (!node) {
      clear(body);
      body.hidden = true;
      body.setAttribute('hidden', 'hidden');
      return;
    }
    body.hidden = false;
    body.removeAttribute('hidden');
    var type = graphNodeProvenanceType(node);
    if ((type === 'belief' || type === 'evidence') && typeof renderProvenance === 'function') {
      renderProvenance(graphProvenanceNode(node));
      return;
    }
    clear(body);
    body.appendChild(el('p', 'eyebrow', 'ENTITY PROVENANCE'));
    var docs = graphDocCache[node.id];
    var loaded = Array.isArray(docs);
    body.appendChild(kv([
      ['ENTITY ID', node.id],
      ['MENTIONS', graphCountLabel(node.docFreq) + ' documents'],
      ['EVIDENCE LINKS', loaded ? graphCountLabel(docs.length) : (graphDocPending[node.id] ? 'LOADING' : '—')],
      ['RELATIONS', graphCountLabel(node.degree)]
    ]));
    if (!loaded) {
      if (graphDocPending[node.id]) body.appendChild(loading('LOADING EVIDENCE LINKS'));
      else body.appendChild(el('p', 'small muted', 'Evidence links load with the neighborhood.'));
      return;
    }
    body.appendChild(el('p', 'section-label', 'EVIDENCE LINKS · ' + docs.length));
    if (!docs.length) {
      body.appendChild(el('p', 'small muted', 'No evidence links recorded for this entity yet.'));
      return;
    }
    docs.slice(0, GRAPH_MAX_DOC_CARDS).forEach(function (doc) {
      var card = el('div', 'result-card');
      var top = el('div', 'result-card__top');
      top.appendChild(el('span', 'badge', 'EVIDENCE'));
      top.appendChild(mono(doc.filename || doc.sourceUri || doc.evidenceId || 'evidence'));
      card.appendChild(top);
      if (doc.snippet) card.appendChild(el('p', 'result-card__content', doc.snippet));
      if (doc.sourceUri) card.appendChild(el('p', 'result-card__meta', doc.sourceUri));
      card.appendChild(mono('RECORDED ' + formatTime(doc.recordedAt), 'muted small'));
      body.appendChild(card);
    });
  }

  function graphRenderInspector(node, errorText) {
    var body = $('graph-inspector-body');
    var title = $('graph-inspector-title');
    var badgeNode = $('graph-inspector-badge');
    graphSetInspectorOpen(Boolean(node) || Boolean(errorText));
    if (title) title.textContent = node ? (node.name || shortId(node.id)) : 'Select a node';
    if (badgeNode) badgeNode.textContent = node ? String(node.kind || 'entity') : 'Entity';
    if (!body) return;
    clear(body);
    if (errorText) {
      body.appendChild(el('div', 'empty', errorText));
      body.appendChild(button('Retry', 'btn--small', function () { loadGraph(); }));
      graphProvenanceSection(null);
      return;
    }
    if (!node) {
      var graph = state.graph;
      if (!graph || !graph.nodes.length) body.appendChild(el('p', 'inspector__empty', GRAPH_EMPTY_TEXT));
      else body.appendChild(el('p', 'inspector__empty', 'Select a node on the canvas to inspect its entity, connections and source documents.'));
      graphProvenanceSection(null);
      graphApplyInspectorTab(state.inspectorTab);
      return;
    }
    var top = el('div', 'actions');
    var kind = graphKindPillText(node.kind);
    top.appendChild(el('span', kind ? 'badge badge--kind' : 'badge badge--type', kind || String(node.kind || 'entity')));
    if (node.scopeId) {
      var scopeBadge = el('span', 'badge badge--scope mono', String(node.scopeId));
      scopeBadge.title = 'Scope · ' + String(node.scopeId);
      top.appendChild(scopeBadge);
    }
    if (graphFocusId === node.id) top.appendChild(el('span', 'badge', 'FOCUSED'));
    body.appendChild(top);
    body.appendChild(el('h2', 'view__title', node.name || shortId(node.id)));
    var description = graphDescriptionText(node.description);
    if (description) body.appendChild(el('p', 'inspector__description', description));
    var aliasLine = graphAliasLine(node.aliases);
    if (aliasLine) body.appendChild(el('p', 'small muted inspector__aliases', aliasLine));
    body.appendChild(kv([
      ['ENTITY ID', node.id],
      ['KIND', node.kind || 'entity'],
      ['DEGREE', graphCountLabel(node.degree) + ' relations'],
      ['DOCUMENT MENTIONS', graphCountLabel(node.docFreq) + ' documents']
    ]));
    var actions = el('div', 'actions');
    actions.appendChild(button('Expand neighbors', 'btn--accent', function () { graphExpandNode(node); }));
    body.appendChild(actions);
    body.appendChild(graphNeighborSection(node));
    body.appendChild(graphDocSection(node));
    graphProvenanceSection(node);
    graphApplyInspectorTab(state.inspectorTab);
  }

  // ---- entity timeline: the bi-temporal strip ----------------------------

  function graphInspectorTabs() {
    return [$('graph-inspector-tab-overview'), $('graph-inspector-tab-timeline')];
  }

  /** Switch the inspector between the overview and the timeline strip. */
  function graphApplyInspectorTab(name, force) {
    var tab = name === 'timeline' ? 'timeline' : 'overview';
    state.inspectorTab = tab;
    graphInspectorTabs().forEach(function (node) {
      if (!node) return;
      var active = node.id === 'graph-inspector-tab-' + tab;
      node.setAttribute('aria-selected', active ? 'true' : 'false');
      node.setAttribute('tabindex', active ? '0' : '-1');
      node.classList.toggle('is-active', active);
    });
    var overview = $('graph-inspector-body');
    var timeline = $('graph-inspector-timeline-body');
    if (overview) {
      overview.hidden = tab === 'timeline';
      if (tab === 'timeline') overview.setAttribute('hidden', 'hidden');
      else overview.removeAttribute('hidden');
    }
    if (timeline) {
      timeline.hidden = tab !== 'timeline';
      if (tab === 'timeline') timeline.removeAttribute('hidden');
      else timeline.setAttribute('hidden', 'hidden');
    }
    if (tab === 'timeline') {
      // One fetch per (entity, explicit refresh): a re-render of the overview
      // must never restart the timeline read.
      var id = state.selected ? String(state.selected.id) : '';
      if (force === true || !state.timelineLoaded || state.timelineNodeId !== id) {
        graphLoadTimeline(state.selected);
      }
    }
  }

  function bindGraphInspectorTabs() {
    var overview = $('graph-inspector-tab-overview');
    if (overview) overview.addEventListener('click', function () { graphApplyInspectorTab('overview'); });
    var timeline = $('graph-inspector-tab-timeline');
    if (timeline) timeline.addEventListener('click', function () { graphApplyInspectorTab('timeline', true); });
  }

  /**
   * GET /v1/graph/entity/:id/timeline for the selected node.
   *
   * A failed read reports the plain reason inline (403 / 404 / network), never
   * a fabricated "no events"; an empty but successful read says so.
   */
  function graphLoadTimeline(node) {
    var host = $('graph-inspector-timeline-body');
    if (!host) return;
    state.timelineLoaded = true;
    state.timelineNodeId = node ? String(node.id) : '';
    clear(host);
    if (!node) {
      host.appendChild(el('p', 'inspector__empty', 'Select an entity to read its bi-temporal timeline.'));
      return;
    }
    host.appendChild(loading('LOADING BI-TEMPORAL TIMELINE · ' + (node.name || shortId(node.id))));
    var scope = graphNodeScope(node);
    return settle('/v1/graph/entity/' + enc(node.id) + '/timeline?scope=' + enc(scope)).then(function (result) {
      clear(host);
      if (!result.ok) {
        host.appendChild(actionFailurePanel('TIMELINE UNAVAILABLE · ' + (node.name || shortId(node.id)), result.error));
        return;
      }
      var timeline = result.data && result.data.timeline ? result.data.timeline : null;
      if (!timeline || !Array.isArray(timeline.events)) {
        host.appendChild(el('div', 'empty', 'THE DAEMON RETURNED NO TIMELINE OBJECT FOR THIS ENTITY'));
        return;
      }
      graphRenderTimeline(host, timeline, node);
    });
  }

  function graphTimelineTime(value) {
    var numeric = Number(value);
    return isFinite(numeric) ? numeric : NaN;
  }

  function graphTimelinePercent(value, min, max) {
    var numeric = graphTimelineTime(value);
    if (!isFinite(numeric) || !isFinite(min) || !isFinite(max) || max <= min) return 0;
    var pct = ((numeric - min) / (max - min)) * 100;
    return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
  }

  /** Total extent of the strip: stated validity windows plus ledger clocks. */
  function graphTimelineExtent(events) {
    var min = NaN;
    var max = NaN;
    function see(value) {
      var numeric = graphTimelineTime(value);
      if (!isFinite(numeric)) return;
      if (!isFinite(min) || numeric < min) min = numeric;
      if (!isFinite(max) || numeric > max) max = numeric;
    }
    (events || []).forEach(function (event) {
      if (!event) return;
      see(event.validAt !== undefined ? event.validAt : event.timestamp);
      see(event.timestamp);
      see(event.invalidAt);
      see(event.recordedAt);
      see(event.expiredAt);
    });
    if (isFinite(min) && isFinite(max) && max === min) max = min + 1;
    return { min: min, max: max, known: isFinite(min) && isFinite(max) };
  }

  function graphTimelineBarLabel(event) {
    var start = event.validAt !== undefined ? event.validAt : event.timestamp;
    var end = event.invalidAt;
    return (event.kind || 'event') + ' · valid ' + formatTime(start) + (end !== undefined ? ' → ' + formatTime(end) : ' → open');
  }

  /**
   * Render the bi-temporal strip: stated validity windows as bars on one
   * monochrome track, ledger recorded_at markers above them, then the same
   * events as one chronological list. Clicking any marker or row opens the
   * existing provenance/detail panel — never a second truth view.
   */
  function graphRenderTimeline(host, timeline, node) {
    var events = (timeline.events || []).filter(function (event) { return Boolean(event); });
    var entity = timeline.entity || {};
    var head = el('div', 'timeline__head');
    head.appendChild(el('p', 'eyebrow', 'BI-TEMPORAL TIMELINE'));
    head.appendChild(el('h2', 'view__title', entity.name || (node && node.name) || 'entity'));
    var meta = [entity.kind ? String(entity.kind) : '', (entity.aliases || []).length ? 'aliases: ' + entity.aliases.slice(0, 4).join(', ') : '', events.length + ' events']
      .filter(Boolean).join(' · ');
    head.appendChild(el('p', 'small muted', meta));
    host.appendChild(head);

    if (!events.length) {
      host.appendChild(el('div', 'empty', 'NO TIMELINE EVENTS RECORDED FOR THIS ENTITY IN ' + scopeLabel(scopeValue()).toUpperCase()));
      return;
    }

    var extent = graphTimelineExtent(events);
    var track = el('div', 'timeline-track');
    track.setAttribute('role', 'group');
    track.setAttribute('aria-label', 'Bi-temporal track: validity windows as bars, recorded-at markers above');
    var markers = el('div', 'timeline-markers');
    var rail = el('div', 'timeline-rail');
    var bars = el('div', 'timeline-bars');
    var axis = el('div', 'timeline-axis');
    if (extent.known) {
      axis.appendChild(el('span', 'timeline-axis__label', formatTime(extent.min)));
      axis.appendChild(el('span', 'timeline-axis__label', formatTime(extent.max)));
    }

    events.forEach(function (event) {
      var start = event.validAt !== undefined ? event.validAt : event.timestamp;
      var end = event.invalidAt !== undefined ? event.invalidAt : (extent.known ? extent.max : start);
      var left = graphTimelinePercent(start, extent.min, extent.max);
      var right = graphTimelinePercent(end, extent.min, extent.max);
      var width = Math.max(0.8, Math.round((right - left) * 10) / 10);

      var marker = el('button', 'timeline-marker', '');
      marker.type = 'button';
      marker.setAttribute('data-kind', String(event.kind || 'event'));
      marker.setAttribute('aria-label', 'Recorded ' + formatTime(event.recordedAt) + ' · ' + String(event.title || event.kind || 'event'));
      marker.title = 'recorded ' + formatTime(event.recordedAt) + ' · ' + String(event.title || event.kind || 'event');
      marker.style.left = graphTimelinePercent(event.recordedAt, extent.min, extent.max) + '%';
      marker.addEventListener('click', function () { graphTimelineOpen(event); });
      markers.appendChild(marker);

      var bar = el('button', 'timeline-bar', String(event.title || event.kind || 'event'));
      bar.type = 'button';
      bar.setAttribute('data-kind', String(event.kind || 'event'));
      bar.setAttribute('aria-label', graphTimelineBarLabel(event));
      bar.title = graphTimelineBarLabel(event);
      bar.style.left = left + '%';
      bar.style.width = width + '%';
      bar.addEventListener('click', function () { graphTimelineOpen(event); });
      bars.appendChild(bar);
    });

    track.appendChild(markers);
    track.appendChild(el('p', 'small muted timeline-legend', 'Bars are stated validity (valid_at → invalid_at); dots above are when the record was recorded.'));
    track.appendChild(rail);
    track.appendChild(bars);
    track.appendChild(axis);
    host.appendChild(track);

    var list = el('div', 'timeline-events');
    list.appendChild(el('p', 'section-label', 'EVENTS · ' + events.length));
    var measured = events.slice().sort(function (a, b) {
      var left = graphTimelineTime(a.timestamp);
      var right = graphTimelineTime(b.timestamp);
      if (left === right) return String(a.id).localeCompare(String(b.id));
      return (isFinite(left) ? left : 0) - (isFinite(right) ? right : 0);
    });
    measured.forEach(function (event) {
      var row = el('div', 'timeline-event');
      row.setAttribute('data-kind', String(event.kind || 'event'));
      var top = el('div', 'timeline-event__top');
      var tags = el('div', 'actions');
      tags.appendChild(el('span', 'badge badge--type', String(event.kind || 'event').toUpperCase()));
      if (event.standing) tags.appendChild(badge(event.standing));
      top.appendChild(tags);
      top.appendChild(mono(formatTime(event.timestamp), 'muted small'));
      row.appendChild(top);
      row.appendChild(el('p', 'timeline-event__title', event.title || shortId(event.id)));
      if (event.summary) row.appendChild(el('p', 'timeline-event__summary', event.summary));
      if (event.predicate) row.appendChild(el('p', 'timeline-event__summary', 'PREDICATE ' + event.predicate + (event.targetEntityName ? ' → ' + event.targetEntityName : '')));
      row.appendChild(el(
        'p',
        'result-card__meta',
        'VALID ' + formatTime(event.validAt !== undefined ? event.validAt : event.timestamp) +
          ' → ' + (event.invalidAt !== undefined ? formatTime(event.invalidAt) : 'open') +
          ' · RECORDED ' + formatTime(event.recordedAt) +
          (event.sourceUri ? ' · ' + event.sourceUri : '')
      ));
      (event.quotes || []).slice(0, 3).forEach(function (entry) {
        var quote = el('blockquote', 'quote', entry.quote || '[quote not returned]');
        var cite = el('cite');
        cite.textContent = 'EVIDENCE ' + shortId(entry.evidenceId);
        quote.appendChild(cite);
        row.appendChild(quote);
      });
      var open = button('OPEN DETAIL', 'btn--small', function () { graphTimelineOpen(event); });
      row.appendChild(open);
      row.addEventListener('click', function () { graphTimelineOpen(event); });
      list.appendChild(row);
    });
    host.appendChild(list);
  }

  /** Open a timeline event in the existing provenance / entity detail panel. */
  function graphTimelineOpen(event) {
    if (!event) return;
    var onCanvas = state.graph && state.graph.nodeById ? state.graph.nodeById[event.id] : null;
    if (onCanvas) {
      graphSelectNode(onCanvas);
      graphApplyInspectorTab('overview');
      return;
    }
    var type = graphNodeProvenanceType({ type: event.kind });
    var quote = (event.quotes || []).length ? String(event.quotes[0].quote || '') : '';
    if (typeof renderProvenance === 'function') {
      renderProvenance({
        id: event.id,
        type: type,
        label: event.title,
        content: event.summary || '',
        standing: event.standing,
        data: {
          name: event.kind === 'relation' ? (event.targetEntityName || event.title) : event.title,
          claimKey: event.kind === 'relation' ? undefined : event.title,
          kind: event.kind,
          standing: event.standing,
          sourceUri: event.sourceUri,
          quote: quote,
          validAt: event.validAt,
          invalidAt: event.invalidAt,
          recordedAt: event.recordedAt
        }
      });
    }
    graphApplyInspectorTab('overview');
    var section = $('provenance-section');
    if (section) section.open = true;
  }

  // ---- network -----------------------------------------------------------

  // ---- stats, Tier D readiness and the compact topbar bar ----------------

  function graphStatText(value) {
    return value === undefined || value === null ? '—' : graphCountLabel(value);
  }

  /**
   * Normalize the additive Tier D readiness counters of /v1/graph/core.
   * Older daemons omit them entirely; that is reported as *unknown*, never as
   * a fabricated "complete".
   */
  function graphEnrichmentView(stats) {
    var source = stats || {};
    var view = {
      known: false,
      empty: false,
      complete: false,
      totalDocs: NaN,
      enrichedDocs: NaN,
      gapDocs: 0,
      totalChunks: NaN,
      enrichedChunks: NaN,
      embeddedChunks: NaN,
      gapChunks: 0,
      percent: 0
    };
    var explicit = source.graphComplete === true || source.graphComplete === false;
    var hasDocs = source.unenrichedDocuments !== undefined && source.unenrichedDocuments !== null;
    var hasChunks = source.unenrichedEvidence !== undefined && source.unenrichedEvidence !== null;
    var hasEnrichedDocs = source.enrichedDocuments !== undefined && source.enrichedDocuments !== null;
    if (!explicit && !hasDocs && !hasChunks && !hasEnrichedDocs) return view;
    view.known = true;
    view.totalDocs = graphNum(source.documents, NaN);
    view.enrichedDocs = graphNum(source.enrichedDocuments, NaN);
    view.totalChunks = graphNum(source.evidence, NaN);
    view.enrichedChunks = graphNum(source.enrichedEvidence, NaN);
    view.embeddedChunks = graphNum(source.embeddedEvidence, NaN);
    var gapDocs = graphNum(source.unenrichedDocuments, NaN);
    if (!isFinite(gapDocs) && isFinite(view.enrichedDocs) && isFinite(view.totalDocs)) {
      gapDocs = Math.max(0, view.totalDocs - view.enrichedDocs);
    }
    var gapChunks = graphNum(source.unenrichedEvidence, NaN);
    if (!isFinite(gapChunks) && isFinite(view.enrichedChunks) && isFinite(view.totalChunks)) {
      gapChunks = Math.max(0, view.totalChunks - view.enrichedChunks);
    }
    view.gapDocs = isFinite(gapDocs) ? Math.max(0, Math.round(gapDocs)) : 0;
    view.gapChunks = isFinite(gapChunks) ? Math.max(0, Math.round(gapChunks)) : 0;
    // An empty but *reported* scope has no gaps yet and must not be mistaken
    // for an old daemon: the coverage fields are there, there is simply
    // nothing to enrich. Older daemons stay unknown above.
    if (view.totalDocs === 0 && view.gapDocs === 0 && view.gapChunks === 0) {
      view.empty = true;
      view.percent = 0;
      view.complete = false;
      return view;
    }
    view.percent = isFinite(view.enrichedDocs) && isFinite(view.totalDocs) && view.totalDocs > 0
      ? Math.max(0, Math.min(100, Math.round((view.enrichedDocs / view.totalDocs) * 100)))
      : 0;
    if (source.graphComplete === true) view.complete = true;
    else if (source.graphComplete === false) view.complete = false;
    else view.complete = view.gapDocs === 0 && view.gapChunks === 0;
    return view;
  }

  function graphLlmActive() {
    return Boolean(state.capabilities && state.capabilities.llm && state.capabilities.llm.active);
  }

  function graphPlural(count, word) {
    return graphCountLabel(count) + ' ' + word + (Math.round(graphNum(count, 0)) === 1 ? '' : 's');
  }

  function graphStartGapsEnrichment() {
    // A disabled button should already block this, but a double click or a
    // keyboard repeat must never start a second poll loop.
    if (graphEnrichRunning) return;
    if (typeof startEnrichmentJob === 'function') {
      startEnrichmentJob({});
      return;
    }
    notify('info', 'LLM graph is off — set CORTEX_INGEST_MODEL first.');
  }

  /** Every gap-enrichment action in the Graph HUD and the More popover. */
  function graphGapActionNodes() {
    return [$('graph-close-gaps-btn'), graphPopGapButton];
  }

  /**
   * Toggle the enrichment-busy state of both gap buttons. While a job runs a
   * second click could only start duplicate polling, so both are disabled —
   * exactly like the Documents banner's own gap action.
   */
  function graphSetEnrichRunning(running) {
    graphEnrichRunning = Boolean(running);
    var nodes = graphGapActionNodes();
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (!node) continue;
      if (graphEnrichRunning) {
        node.disabled = true;
        node.setAttribute('aria-busy', 'true');
        node.title = GRAPH_ENRICH_BUSY_TITLE;
        continue;
      }
      node.removeAttribute('aria-busy');
      node.disabled = !graphLlmActive() || !graphCanWrite();
      node.title = graphLlmActive()
        ? 'Incrementally enrich every Tier D gap in this scope — already-enriched chunks are skipped.'
        : 'LLM graph is off — set CORTEX_INGEST_MODEL to enable Tier D enrichment.';
    }
  }

  function graphCanWrite() {
    return typeof hasWriteCapability === 'function' ? hasWriteCapability() : true;
  }

  var graphGapsVisible = false;
  var graphReembedVisible = false;

  /**
   * The graph action buttons are writes: their visibility is this module's
   * decision, but a read-only key never sees them.
   */
  function graphTierButton(button, show, which) {
    if (!button) return;
    if (which === 'reembed') graphReembedVisible = Boolean(show);
    else graphGapsVisible = Boolean(show);
    applyWriteGate(button, show);
  }

  /** Re-apply the capability gate after a key change or a panel repaint. */
  function graphApplyActionGates() {
    graphTierButton($('graph-close-gaps-btn'), graphGapsVisible, 'gaps');
    graphTierButton($('graph-reembed-btn'), graphReembedVisible, 'reembed');
    if (graphPopGapButton) graphTierButton(graphPopGapButton, graphGapsVisible, 'gaps');
  }

  /** Tier C embeddings are on for this daemon. */
  function graphEmbeddingsActive() {
    return Boolean(state.capabilities && state.capabilities.embeddings && state.capabilities.embeddings.active);
  }

  /** A later Tier C backfill is only offered while chunks are still unembedded. */
  function graphReembedPending(view) {
    if (!graphEmbeddingsActive()) return false;
    if (!view || !isFinite(view.totalChunks) || view.totalChunks <= 0) return false;
    if (!isFinite(view.embeddedChunks)) return false;
    return view.embeddedChunks < view.totalChunks;
  }

  function graphUpdateReembedButton(view) {
    var button = $('graph-reembed-btn');
    if (!button) return;
    var show = graphReembedPending(view);
    graphTierButton(button, show, 'reembed');
    if (!show) return;
    var running = Boolean(state.capabilities && state.capabilities.embeddings && state.capabilities.embeddings.backfillRunning);
    button.disabled = running || !graphCanWrite();
    button.textContent = running ? 'Backfilling embeddings…' : 'Backfill embeddings';
    button.title = running
      ? 'An embedding backfill is already running — progress is shown below the HUD.'
      : 'Embed every Tier C gap in this scope — already-embedded chunks are skipped.';
  }

  /** Hide the legacy in-viewport strip; the global bar owns the job. */
  function graphActivityHideLegacy() {
    var bar = $('graph-activity');
    if (!bar) return;
    bar.hidden = true;
    bar.setAttribute('hidden', 'hidden');
    bar.removeAttribute('data-mode');
    bar.removeAttribute('data-state');
    var fill = $('graph-activity-fill');
    if (fill && fill.style) fill.style.width = '0%';
    var text = $('graph-activity-label');
    if (text) text.textContent = '';
    var stop = $('graph-activity-stop');
    if (stop) {
      stop.hidden = true;
      stop.setAttribute('hidden', 'hidden');
      stop.removeAttribute('data-job');
    }
  }

  /**
   * Paint the (single) global job bar from the graph viewport. The legacy
   * graph-activity ids stay in the document for parity but never paint a
   * second progress wall.
   */
  function graphActivityShow(label, mode, percent, job) {
    graphActivityHideLegacy();
    if (typeof showGlobalJobBar === 'function') {
      showGlobalJobBar({
        kind: job || 'build',
        mode: mode,
        label: label || 'Working',
        percent: percent
      });
    }
  }

  function graphActivityHide() {
    graphActivityHideLegacy();
    if (typeof hideGlobalJobBar === 'function') hideGlobalJobBar();
  }

  /** done / total as an honest 0–100 percentage, or NaN when unreported. */
  function graphActivityPercent(data) {
    var payload = data && data.progress && typeof data.progress === 'object' ? data.progress : (data || {});
    if (typeof stackFirstNumber !== 'function') return NaN;
    var done = stackFirstNumber(payload, ['embedded', 'processedChunks', 'done', 'processed', 'chunksDone'], NaN);
    var total = stackFirstNumber(payload, ['total', 'evidence', 'totalChunks', 'chunksTotal'], NaN);
    if (!isFinite(done) || !isFinite(total) || total <= 0) return NaN;
    return Math.max(0, Math.min(100, (done / total) * 100));
  }

  /**
   * Live Tier C / Tier D progress from the graph viewport. One renderer for
   * every view: the docked global job bar.
   */
  function renderGraphActivityProgress(kind, data, label) {
    if (typeof renderGlobalJobBar === 'function') {
      renderGlobalJobBar(kind, data, label);
      return;
    }
    var finished = typeof stackJobFinished === 'function' ? stackJobFinished(data) : false;
    if (finished) graphActivityHide();
  }

  /** The floating Tier D pill in the Graph HUD. */
  function graphUpdateTierPill(stats) {
    var pill = $('graph-tier-pill');
    var button = $('graph-close-gaps-btn');
    var view = graphEnrichmentView(stats);
    graphUpdateReembedButton(view);
    if (!pill) {
      graphTierButton(button, false);
      return;
    }
    if (!view.known) {
      pill.textContent = 'Tier D status unknown';
      pill.setAttribute('data-state', 'unknown');
      pill.title = 'This daemon does not report Tier D enrichment coverage yet.';
      graphTierButton(button, false);
      return;
    }
    if (view.empty) {
      // A modern daemon on an empty scope: nothing to enrich yet, and this is
      // *known*, so it must not read as an old-daemon coverage gap.
      pill.textContent = 'No documents yet';
      pill.setAttribute('data-state', 'empty');
      pill.title = 'No documents in this scope yet — upload documents to start Tier A–C indexing, then enrich with an LLM for Tier D.';
      graphTierButton(button, false);
      return;
    }
    if (view.complete) {
      pill.textContent = 'Tier D complete · ' + graphCountLabel(view.totalDocs) + '/' + graphCountLabel(view.totalDocs);
      pill.setAttribute('data-state', 'complete');
      pill.title = 'Every document in this scope is Tier D LLM-analyzed.';
      graphTierButton(button, false);
      return;
    }
    // Tier C and Tier D are two different finish lines: show both so nobody
    // wonders why embeddings are not done yet when the LLM is working.
    var enrichedFraction = graphCountLabel(view.enrichedDocs) + '/' + graphCountLabel(view.totalDocs) + ' enriched';
    var embeddedPercent = isFinite(view.totalChunks) && view.totalChunks > 0 && isFinite(view.embeddedChunks)
      ? Math.max(0, Math.min(100, Math.round((view.embeddedChunks / view.totalChunks) * 100)))
      : NaN;
    var embeddingLabel = graphEmbeddingsActive() && isFinite(embeddedPercent)
      ? embeddedPercent + '% embedded · ' + enrichedFraction
      : '';
    if (embeddingLabel) {
      pill.textContent = embeddingLabel;
      pill.setAttribute('data-state', 'gaps');
      pill.title = 'Tier C embeddings: ' + graphCountLabel(view.embeddedChunks) + ' / ' +
        graphCountLabel(view.totalChunks) + ' chunks embedded · Tier D: ' + enrichedFraction +
        '. Tier D gaps: ' + graphPlural(view.gapDocs, 'document') + ' · ' +
        graphPlural(view.gapChunks, 'chunk') + ' still embedded/basic.';
      var showTierD = view.gapDocs > 0 || view.gapChunks > 0;
      graphTierButton(button, showTierD);
      if (button && showTierD) {
        var llmOn = graphLlmActive();
        button.disabled = graphEnrichRunning || !llmOn || !graphCanWrite();
        button.title = graphEnrichRunning
          ? GRAPH_ENRICH_BUSY_TITLE
          : llmOn
            ? 'Incrementally enrich every Tier D gap in this scope — already-enriched chunks are skipped.'
            : 'LLM graph is off — set CORTEX_INGEST_MODEL to enable Tier D enrichment.';
        if (graphEnrichRunning) button.setAttribute('aria-busy', 'true');
        else button.removeAttribute('aria-busy');
      }
      return;
    }
    var label = view.gapDocs > 0
      ? graphPlural(view.gapDocs, 'doc') + ' unenriched'
      : view.gapChunks > 0
        ? graphPlural(view.gapChunks, 'chunk') + ' unenriched'
        : 'Tier D incomplete';
    pill.textContent = label;
    pill.setAttribute('data-state', 'gaps');
    pill.title = 'Tier D gaps: ' + graphPlural(view.gapDocs, 'document') + ' · ' +
      graphPlural(view.gapChunks, 'chunk') + ' still embedded/basic.';
    var show = view.gapDocs > 0 || view.gapChunks > 0;
    graphTierButton(button, show);
    if (button && show) {
      var llmOn = graphLlmActive();
      button.disabled = graphEnrichRunning || !llmOn || !graphCanWrite();
      button.title = graphEnrichRunning
        ? GRAPH_ENRICH_BUSY_TITLE
        : llmOn
          ? 'Incrementally enrich every Tier D gap in this scope — already-enriched chunks are skipped.'
          : 'LLM graph is off — set CORTEX_INGEST_MODEL to enable Tier D enrichment.';
      if (graphEnrichRunning) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
    }
    graphApplyActionGates();
  }

  /** The "Graph Readiness (Tier D)" block inside the More popover. */
  function graphUpdateStatsTier(stats) {
    var host = $('graph-stats-tier');
    if (!host) return;
    graphPopGapButton = null;
    clear(host);
    host.appendChild(el('p', 'eyebrow', 'GRAPH READINESS (TIER D)'));
    var view = graphEnrichmentView(stats);
    if (!view.known) {
      host.appendChild(el('p', 'small muted', 'Tier D status unknown — this daemon does not report enrichment coverage yet.'));
      return;
    }
    if (view.empty) {
      host.appendChild(el('p', 'small', 'No documents yet'));
      host.appendChild(el('p', 'small muted', 'Upload documents to start Tier A–C indexing, then enrich with an LLM for Tier D.'));
      return;
    }
    if (view.complete) {
      host.appendChild(el('p', 'small', 'Graph complete · Tier D (' +
        graphCountLabel(view.totalDocs) + '/' + graphCountLabel(view.totalDocs) + ' docs LLM-analyzed)'));
      host.appendChild(el('p', 'small muted', 'Every chunk in this scope is embedded and LLM-analyzed.'));
      return;
    }
    host.appendChild(el('p', 'small', graphCountLabel(view.enrichedDocs) + ' / ' +
      graphCountLabel(view.totalDocs) + ' docs Tier D enriched (' + view.percent + '%)'));
    if (isFinite(view.enrichedChunks) && isFinite(view.totalChunks)) {
      host.appendChild(el('p', 'small muted', graphCountLabel(view.enrichedChunks) + ' / ' +
        graphCountLabel(view.totalChunks) + ' chunks enriched'));
    }
    if (view.gapDocs > 0 || view.gapChunks > 0) {
      var llmOn = graphLlmActive();
      var action = button('Close Tier D gaps', 'btn--accent btn--small', graphStartGapsEnrichment);
      action.id = 'stat-pop-enrich-btn';
      action.disabled = graphEnrichRunning || !llmOn;
      if (graphEnrichRunning) {
        action.setAttribute('aria-busy', 'true');
        action.title = GRAPH_ENRICH_BUSY_TITLE;
      } else {
        action.title = llmOn
          ? 'Incrementally enrich every Tier D gap in this scope.'
          : 'LLM graph is off — set CORTEX_INGEST_MODEL to enable Tier D enrichment.';
      }
      host.appendChild(action);
      graphPopGapButton = action;
    }
  }

  /**
   * Paint both the 3 compact inline counters in the topbar and all 7 rows of
   * the "More" popover from one /v1/graph/core stats object.
   */
  function renderGraphStats(stats) {
    var source = stats || {};
    var rows = [
      ['documents', 'stat-documents', 'stat-pop-documents'],
      ['evidence', null, 'stat-pop-evidence'],
      ['beliefs', null, 'stat-pop-beliefs'],
      ['entities', 'stat-entities', 'stat-pop-entities'],
      ['relations', 'stat-relations', 'stat-pop-relations'],
      ['connectedEntities', null, 'stat-pop-connected'],
      ['communities', null, 'stat-pop-communities']
    ];
    rows.forEach(function (row) {
      var text = graphStatText(source[row[0]]);
      if (row[1]) {
        var inline = $(row[1]);
        if (inline) inline.textContent = text;
      }
      var pop = $(row[2]);
      if (pop) pop.textContent = text;
    });
    var relationInline = $('stat-relations');
    if (relationInline && relationInline.setAttribute) {
      relationInline.setAttribute('title', 'Total relations in this graph (including co-occurrences)');
    }
    var relationPop = $('stat-pop-relations');
    if (relationPop && relationPop.setAttribute) {
      relationPop.setAttribute('title', 'Total relations in this graph (including co-occurrences)');
    }
    graphUpdateTierPill(source);
    graphUpdateStatsTier(source);
    return source;
  }

  /** Quietly refresh the counters without touching the canvas (other views). */
  function refreshGraphStatsSummary() {
    var seq = ++graphStatsSeq;
    var gen = graphGeneration();
    var path = '/v1/graph/core?scope=' + enc(scopeValue()) + '&limit=1&connectedOnly=true';
    settle(path).then(function (result) {
      if (seq !== graphStatsSeq || gen !== graphGeneration() || !result.ok) return;
      var data = result.data || {};
      // /v1/graph/core reports communities as a top-level counter next to
      // stats; merge it the same way graphApplyCore does so the More popover
      // never blanks the Communities row.
      var stats = Object.assign({}, data.stats || {});
      if (stats.communities === undefined && typeof data.communities === 'number') {
        stats.communities = data.communities;
      }
      renderGraphStats(stats);
    });
  }

  /** Live progress from GET /v1/enrich/status while a job runs. */
  function renderGraphEnrichProgress(data, label) {
    var finished = typeof stackJobFinished === 'function' ? stackJobFinished(data) : false;
    graphSetEnrichRunning(!finished);
    var pill = $('graph-tier-pill');
    if (!pill) return;
    var text = label || (typeof formatEnrichProgress === 'function' ? formatEnrichProgress(data) : '');
    pill.textContent = text ? 'Enriching · ' + text : 'Enriching…';
    pill.setAttribute('data-state', 'gaps');
    pill.title = 'Tier D enrichment is running. The graph reloads automatically when it completes.';
  }

  function graphUpdateHint() {
    var hint = $('graph-hint');
    if (!hint) return;
    var graph = state.graph;
    if (!graph || !graph.nodes.length) {
      hint.textContent = 'No connected entities in ' + scopeLabel(scopeValue()) + ' yet.';
      return;
    }
    hint.textContent = graphCountLabel(graph.nodes.length) + ' entities · ' +
      graphCountLabel(graph.links.length) + ' relations · click to inspect · double-click to expand';
  }

  function graphToggleHidden(node, show) {
    if (!node) return;
    if (show) {
      node.hidden = false;
      node.removeAttribute('hidden');
    } else {
      node.hidden = true;
      node.setAttribute('hidden', 'hidden');
    }
  }

  /**
   * The prominent empty-graph call to action: it explains *why* the canvas is
   * empty (no documents vs. nothing connected in this view) and offers the one
   * action that fixes it.
   */
  function graphUpdateEmptyCta() {
    var cta = $('graph-empty-cta');
    if (!cta) return;
    var graph = state.graph;
    var nodes = graph && graph.nodes ? graph.nodes.length : 0;
    var stats = (state.coreGraph && state.coreGraph.stats) || (graph && graph.stats) || {};
    var documents = graphNum(stats.documents, 0);
    var connectedOnly = graphConnectedOnlyValue();
    graphToggleHidden(cta, graphLoaded && nodes === 0);
    var title = $('graph-empty-title');
    var text = $('graph-empty-text');
    var showAll = $('graph-show-all-entities');
    if (nodes > 0) {
      graphToggleHidden(showAll, false);
      return;
    }
    if (documents === 0) {
      if (title) title.textContent = 'Your knowledge graph is empty';
      if (text) {
        text.textContent = 'Upload files or connect a Git repository or connector to populate entities and relations immediately (Tier A–C), then enrich with an LLM for Tier D.';
      }
    } else if (connectedOnly) {
      if (title) title.textContent = 'No connected entities in this view yet';
      if (text) {
        text.textContent = 'Every entity in this scope is disconnected at the current node limit. Upload more documents to connect them, or show the disconnected entities.';
      }
    } else {
      if (title) title.textContent = 'No entities in this scope yet';
      if (text) {
        text.textContent = 'Upload files or connect a Git repository or connector to populate entities and relations, or rebuild the graph.';
      }
    }
    graphToggleHidden(showAll, documents > 0 && connectedOnly);
  }

  /** The entity inspector is an overlay drawer: open only on selection. */
  function graphSetInspectorOpen(open) {
    var aside = $('graph-inspector');
    if (aside) aside.setAttribute('data-open', open ? 'true' : 'false');
    graphMarkInspectorOpen(Boolean(open));
  }

  /**
   * Mirror the drawer state onto .graph-shell so the zoom controls can shift
   * clear of an open drawer even in browsers without :has() support.
   */
  function graphMarkInspectorOpen(open) {
    var shell = document && document.querySelector ? document.querySelector('.graph-shell') : null;
    if (!shell || !shell.classList) return;
    if (shell.classList.toggle) shell.classList.toggle('has-inspector-open', open);
    else if (open && shell.classList.add) shell.classList.add('has-inspector-open');
    else if (!open && shell.classList.remove) shell.classList.remove('has-inspector-open');
  }

  function graphOpenStatsPopover() {
    var popover = $('graph-stats-popover');
    var button = $('graph-stats-more-btn');
    graphToggleHidden(popover, true);
    if (button) button.setAttribute('aria-expanded', 'true');
    refreshGraphStatsSummary();
  }

  function graphCloseStatsPopover() {
    var popover = $('graph-stats-popover');
    var button = $('graph-stats-more-btn');
    graphToggleHidden(popover, false);
    if (button) button.setAttribute('aria-expanded', 'false');
  }

  function graphBindEmptyCta() {
    var go = $('graph-go-documents');
    if (go) go.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      activateView('documents');
    });
    var showAll = $('graph-show-all-entities');
    if (showAll) showAll.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      var box = $('graph-connected-only');
      if (box) box.checked = false;
      loadGraph();
    });
    var gaps = $('graph-close-gaps-btn');
    if (gaps) gaps.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      graphStartGapsEnrichment();
    });
    var reembed = $('graph-reembed-btn');
    if (reembed) reembed.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      if (typeof stackStartReembed === 'function') stackStartReembed();
      else notify('info', 'Embeddings are off — set CORTEX_EMBEDDING_MODEL first.');
    });
    var close = $('graph-inspector-close');
    if (close) close.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      graphSelectNode(null);
    });
  }

  function graphBindStatsPopover() {
    var button = $('graph-stats-more-btn');
    var popover = $('graph-stats-popover');
    if (button && button.addEventListener) {
      button.addEventListener('click', function (event) {
        if (event && event.preventDefault) event.preventDefault();
        if (event && event.stopPropagation) event.stopPropagation();
        if (popover && popover.hidden) graphOpenStatsPopover();
        else graphCloseStatsPopover();
      });
    }
    if (!document.addEventListener) return;
    document.addEventListener('click', function (event) {
      if (!popover || popover.hidden) return;
      if (popover.contains && popover.contains(event.target)) return;
      if (event.target === button) return;
      graphCloseStatsPopover();
    });
    document.addEventListener('keydown', function (event) {
      if (event && event.key === 'Escape') graphCloseStatsPopover();
    });
  }

  function graphApplyCore(data) {
    var graph = graphFromCore(data || {});
    var stats = (data && data.stats) || {};
    if (stats.communities === undefined && data && typeof data.communities === 'number') stats.communities = data.communities;
    graph.stats = stats;
    state.coreGraph = data || null;
    state.graph = graph;
    if (typeof workshopApplyProjection === 'function') workshopApplyProjection(data || {});
    graphLoaded = true;
    state.selected = null;
    graphFocusId = null;
    graphHoverId = null;
    graphDocCache = {};
    graphDocPending = {};
    graphNeighborBusy = {};
    graphCamera = { scale: 1, x: 0, y: 0 };
    graphUpdateHubs(graph);
    graphSeedLayout(graph);
    renderGraphStats(stats);
    resizeGraphCanvas();
    graphRenderInspector(null);
    graphUpdateHint();
    graphUpdateEmptyCta();
    graphStartLoop(140);
  }

  function graphApplyLoadError(error) {
    state.coreGraph = null;
    state.graph = graphNewGraph({});
    state.selected = null;
    graphLoaded = false;
    graphFocusId = null;
    graphHoverId = null;
    graphDocCache = {};
    graphDocPending = {};
    renderGraphStats({});
    resizeGraphCanvas();
    var detail = error && error.status === 404
      ? 'Graph API unavailable — this daemon does not expose /v1/graph/core yet.'
      : 'Unable to load graph — ' + graphErrorMessage(error);
    if (typeof workshopSetError === 'function') workshopSetError(detail);
    graphRenderInspector(null, detail);
    var hint = $('graph-hint');
    if (hint) hint.textContent = detail;
    graphUpdateEmptyCta();
    graphStartLoop(0);
    graphDraw();
  }

  function loadGraph(entityQuery) {
    var focusQuery = typeof entityQuery === 'string' ? entityQuery.trim() : '';
    var scope = scopeValue();
    var limit = graphLimitValue();
    var connected = graphConnectedOnlyValue();
    var seq = ++graphLoadSeq;
    var gen = graphGeneration();
    if (typeof workshopSetLoading === 'function') workshopSetLoading();
    var hint = $('graph-hint');
    if (hint) hint.textContent = 'Loading ' + scopeLabel(scope) + ' — top ' + graphCountLabel(limit) + (connected ? ' connected' : '') + ' entities...';
    var path = '/v1/graph/core?scope=' + enc(scope) +
      '&limit=' + enc(limit) +
      '&connectedOnly=' + (connected ? 'true' : 'false');
    request(path).then(function (data) {
      if (seq !== graphLoadSeq || gen !== graphGeneration()) return;
      graphApplyCore(data);
      if (focusQuery) graphFocusQuery(focusQuery);
    }).catch(function (error) {
      if (seq !== graphLoadSeq || gen !== graphGeneration()) return;
      graphApplyLoadError(error);
    });
  }

  function graphApplyNeighborhood(data, options) {
    if (!state.graph) state.graph = graphNewGraph(state.coreGraph && state.coreGraph.stats);
    var graph = state.graph;
    var beforeNodes = graph.nodes.length;
    var beforeLinks = graph.links.length;
    var size = graphCanvasSize();
    var center = graphAddNode(graph, data.center);
    if (center && !center.seeded) {
      center.x = size.width / 2;
      center.y = size.height / 2;
      center.vx = 0;
      center.vy = 0;
      center.seeded = true;
    }
    var fresh = [];
    ((data && data.nodes) || []).forEach(function (spec) {
      var id = spec && spec.id !== undefined && spec.id !== null ? String(spec.id) : '';
      var existed = id ? graph.nodeById[id] : null;
      var node = graphAddNode(graph, spec);
      if (node && !existed && node !== center) fresh.push(node);
    });
    ((data && data.edges) || []).forEach(function (edge) { graphAddEdge(graph, edge); });
    if (center) {
      graph.expanded[center.id] = true;
      if (data && Array.isArray(data.documents)) graphDocCache[center.id] = data.documents;
    }
    graphPositionFresh(center, fresh);
    graphUpdateHubs(graph);
    graphLayoutFrames = Math.min(240, graphLayoutFrames + 120);
    if (center) {
      graphSelectNode(center);
      if (options && options.focus) graphCenterOn(center);
    }
    graphUpdateHint();
    graphUpdateEmptyCta();
    graphStartLoop(120);
    var newNodes = graph.nodes.length - beforeNodes;
    var newLinks = graph.links.length - beforeLinks;
    if (newNodes || newLinks) {
      notify('ok', 'Expanded ' + (center ? center.name : 'entity') + ' · +' +
        graphCountLabel(newNodes) + ' entities · +' + graphCountLabel(newLinks) + ' relations');
    } else {
      notify('info', 'All neighbors of ' + (center ? center.name : 'this entity') + ' are already on the canvas.');
    }
  }

  function graphLoadNeighborhood(options) {
    var entity = options && options.entityId && state.graph ? state.graph.nodeById[options.entityId] : null;
    var scope = !isAllScopes(options && options.scopeId)
      ? String(options.scopeId)
      : graphNodeScope(entity || state.selected);
    var ids = [];
    if (state.graph) {
      state.graph.nodes.forEach(function (node) {
        if (!options.entityId || node.id !== options.entityId) ids.push(node.id);
      });
    }
    var limit = Math.max(1, Math.round(graphNum(options.limit, 25)));
    var path = '/v1/graph/neighborhood?scope=' + enc(scope) +
      '&entityId=' + enc(options.entityId) +
      '&limit=' + enc(limit);
    if (ids.length) path += '&existingIds=' + enc(ids.slice(0, 400).join(','));
    var hint = $('graph-hint');
    if (options.focus && hint) hint.textContent = 'Loading neighborhood...';
    return request(path).then(function (data) {
      if (!data || !data.center) {
        if (hint) graphUpdateHint();
        notify('info', 'No neighbors found for this entity.');
        return null;
      }
      graphApplyNeighborhood(data, options);
      return data;
    }).catch(function (error) {
      if (hint) graphUpdateHint();
      notify('error', 'Neighborhood failed — ' + graphErrorMessage(error));
      return null;
    });
  }

  function graphExpandNode(node) {
    if (!node || !node.id) return;
    if (graphNeighborBusy[node.id]) return;
    graphNeighborBusy[node.id] = true;
    graphLoadNeighborhood({ entityId: node.id, limit: 25, focus: false }).then(function () {
      graphNeighborBusy[node.id] = false;
    }, function () {
      graphNeighborBusy[node.id] = false;
    });
  }

  var graphRebuildTimer = 0;

  function graphRebuildStopTimer() {
    if (graphRebuildTimer) window.clearInterval(graphRebuildTimer);
    graphRebuildTimer = 0;
  }

  function graphDurationLabel(ms) {
    var elapsed = Math.max(0, Math.round(graphNum(ms, 0)));
    if (elapsed < 1000) return elapsed + 'ms';
    return (elapsed / 1000).toFixed(1) + 's';
  }

  function graphRebuildTick(button, startedAt) {
    var seconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    if (button) button.textContent = 'Rebuilding… ' + seconds + 's';
    graphActivityShow('Rebuilding graph… (' + seconds + 's)', 'indeterminate');
  }

  function graphRebuildStop(button) {
    graphRebuildStopTimer();
    graphActivityHide();
    if (button) {
      button.textContent = 'Rebuild';
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }

  function graphRebuild() {
    var rebuild = $('graph-rebuild-btn');
    var hint = $('graph-hint');
    var startedAt = Date.now();
    if (rebuild) {
      rebuild.disabled = true;
      rebuild.setAttribute('aria-busy', 'true');
      rebuild.textContent = 'Rebuilding… 0s';
    }
    if (hint) hint.textContent = 'Rebuilding graph — promoting every clean entity and relation...';
    graphActivityShow('Rebuilding graph…', 'indeterminate');
    graphRebuildStopTimer();
    graphRebuildTimer = window.setInterval(function () { graphRebuildTick(rebuild, startedAt); }, 1000);
    request('/v1/graph/build', { body: { scopeId: writeScopeValue() } }).then(function (data) {
      var result = data || {};
      var elapsedMs = Math.max(0, Date.now() - startedAt);
      graphRebuildStop(rebuild);
      notify('ok', 'Graph rebuilt · +' + graphCountLabel(result.entities) + ' entities · +' +
        graphCountLabel(result.relations) + ' relations · ' + graphDurationLabel(elapsedMs) +
        ' (' + graphCountLabel(elapsedMs) + 'ms)');
      state.coreGraph = null;
      state.graph = null;
      loadGraph();
    }).catch(function (error) {
      graphRebuildStop(rebuild);
      notify('error', 'Graph rebuild failed — ' + graphErrorMessage(error));
      graphUpdateHint();
    });
  }

  function refreshGraphView() {
    if (!state.coreGraph || !state.graph) {
      loadGraph();
      return;
    }
    graphUpdateHubs(state.graph);
    renderGraphStats(state.graph.stats || {});
    graphSeedLayout(state.graph);
    graphDraw();
    graphUpdateHint();
    graphStartLoop(60);
  }

  // ---- controls ----------------------------------------------------------

  function graphBindToolbar() {
    var reload = $('graph-reload');
    if (reload) reload.addEventListener('click', function () { loadGraph(); });
    var connected = $('graph-connected-only');
    if (connected) connected.addEventListener('change', function () { loadGraph(); });
    var limit = $('graph-limit');
    if (limit) limit.addEventListener('change', function () { loadGraph(); });
    var rebuild = $('graph-rebuild-btn');
    if (rebuild) rebuild.addEventListener('click', function () { graphRebuild(); });
    var zoomIn = $('graph-zoom-in');
    if (zoomIn) zoomIn.addEventListener('click', function () { graphZoom(1.2); });
    var zoomOut = $('graph-zoom-out');
    if (zoomOut) zoomOut.addEventListener('click', function () { graphZoom(1 / 1.2); });
    var zoomReset = $('graph-zoom-reset');
    if (zoomReset) zoomReset.addEventListener('click', function () {
      graphCamera = { scale: 1, x: 0, y: 0 };
      graphDraw();
    });
  }

  function graphBindSearch() {
    var input = $('graph-search');
    if (input) {
      input.addEventListener('input', function () {
        if (graphSearchTimer) window.clearTimeout(graphSearchTimer);
        var value = String(input.value || '').trim();
        if (value.length < 2) {
          graphSearchSeq += 1;
          graphSearchMatches = [];
          graphCloseSearch();
          return;
        }
        graphSearchTimer = window.setTimeout(function () { graphRunSearch(value); }, 200);
      });
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (graphSearchMatches.length) graphFocusMatch(graphSearchMatches[0]);
          else {
            var value = String(input.value || '').trim();
            if (value) graphFocusQuery(value);
          }
        } else if (event.key === 'Escape') {
          graphCloseSearch();
        }
      });
    }
    document.addEventListener('click', function (event) {
      var host = $('graph-search-results');
      if (host && host.contains && host.contains(event.target)) return;
      if (event.target === input) return;
      graphCloseSearch();
    });
  }

  function graphBindCanvas(canvas) {
    canvas.style.cursor = 'grab';

    canvas.addEventListener('pointerdown', function (event) {
      if (!state.graph) return;
      var node = graphHitTest(graphScreenPoint(event));
      graphPointer = { mode: node ? 'node' : 'pan', node: node, x: event.clientX, y: event.clientY, moved: false };
      if (node) node.fixed = true;
      if (canvas.setPointerCapture) {
        try { canvas.setPointerCapture(event.pointerId); } catch (err) {}
      }
    });

    canvas.addEventListener('pointermove', function (event) {
      if (graphPointer.mode === 'node' && graphPointer.node) {
        var dx = event.clientX - graphPointer.x;
        var dy = event.clientY - graphPointer.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) graphPointer.moved = true;
        var world = graphToWorld(graphScreenPoint(event));
        graphPointer.node.x = world.x;
        graphPointer.node.y = world.y;
        graphPointer.node.vx = 0;
        graphPointer.node.vy = 0;
        graphPointer.x = event.clientX;
        graphPointer.y = event.clientY;
        graphDraw();
        return;
      }
      if (graphPointer.mode === 'pan') {
        var panX = event.clientX - graphPointer.x;
        var panY = event.clientY - graphPointer.y;
        if (Math.abs(panX) > 3 || Math.abs(panY) > 3) graphPointer.moved = true;
        graphCamera.x += panX;
        graphCamera.y += panY;
        graphPointer.x = event.clientX;
        graphPointer.y = event.clientY;
        graphDraw();
        return;
      }
      var hovered = graphHitTest(graphScreenPoint(event));
      canvas.style.cursor = hovered ? 'pointer' : 'grab';
      var hoverId = hovered ? hovered.id : null;
      if (hoverId !== graphHoverId) {
        graphHoverId = hoverId;
        graphDraw();
      }
    });

    function graphReleasePointer() {
      if (graphPointer.mode === 'node' && graphPointer.node) {
        if (!graphPointer.moved) graphSelectNode(graphPointer.node);
        graphPointer.node.fixed = false;
      }
      if (graphPointer.mode === 'pan' && !graphPointer.moved) graphSelectNode(null);
      graphPointer = { mode: null, node: null, x: 0, y: 0, moved: false };
      graphDraw();
      graphStartLoop(40);
    }

    canvas.addEventListener('pointerup', graphReleasePointer);
    canvas.addEventListener('pointercancel', graphReleasePointer);
    canvas.addEventListener('pointerleave', function () {
      if (graphPointer.mode) graphReleasePointer();
      if (graphHoverId) {
        graphHoverId = null;
        graphDraw();
      }
    });

    canvas.addEventListener('dblclick', function (event) {
      event.preventDefault();
      var node = graphHitTest(graphScreenPoint(event));
      if (node) graphExpandNode(node);
      else {
        graphCamera = { scale: 1, x: 0, y: 0 };
        graphDraw();
      }
    });

    canvas.addEventListener('wheel', function (event) {
      event.preventDefault();
      graphZoom(event.deltaY < 0 ? 1.12 : 0.89, graphScreenPoint(event));
    }, { passive: false });
  }

  function bindGraphControls() {
    if (graphControlsBound) return;
    graphControlsBound = true;
    graphBindToolbar();
    graphBindSearch();
    graphBindEmptyCta();
    graphBindStatsPopover();
    bindGraphInspectorTabs();
    var canvas = $('graph-canvas');
    if (!canvas) return;
    graphBindCanvas(canvas);
    window.addEventListener('resize', resizeGraphCanvas);
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      var observer = new ResizeObserver(function () { resizeGraphCanvas(); });
      observer.observe(canvas.parentElement);
    }
  }
`;
