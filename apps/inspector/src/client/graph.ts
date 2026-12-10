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
  var GRAPH_EDGE_ACTIVE = 'rgba(249, 115, 22, 0.85)';
  var GRAPH_NODE_FILL = '#27272a';
  var GRAPH_NODE_STROKE = '#52525b';
  var GRAPH_NEIGHBOR_FILL = '#3f3f46';
  var GRAPH_NEIGHBOR_STROKE = '#a1a1aa';
  var GRAPH_ACTIVE_FILL = '#f97316';
  var GRAPH_ACTIVE_STROKE = '#fdba74';
  var GRAPH_LABEL = '#a1a1aa';
  var GRAPH_LABEL_ACTIVE = '#fdba74';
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
  var graphSearchMatches = [];
  var graphDocCache = {};
  var graphDocPending = {};
  var graphNeighborBusy = {};
  var graphTopHubs = {};
  var graphControlsBound = false;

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
      ctx.strokeStyle = 'rgba(253, 186, 116, 0.5)';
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

  function resizeGraphCanvas() {
    var canvas = $('graph-canvas');
    if (!canvas || !canvas.parentElement) return;
    var rect = canvas.parentElement.getBoundingClientRect();
    var cssWidth = rect.width > 0 ? rect.width : 800;
    var cssHeight = rect.height > 0 ? rect.height : 520;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(320, Math.floor(cssWidth * dpr));
    canvas.height = Math.max(320, Math.floor(cssHeight * dpr));
    canvas.style.width = cssWidth + 'px';
    canvas.style.height = cssHeight + 'px';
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
    graphLoadNeighborhood({ entityId: graphFocusId, limit: 30, focus: true });
  }

  // ---- selection + inspector --------------------------------------------

  function graphSelectNode(node) {
    if (!node) {
      state.selected = null;
      graphRenderInspector(null);
      graphDraw();
      return;
    }
    state.selected = node;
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
    graphLoadNeighborhood({ entityId: node.id, limit: 25, focus: true });
  }

  function graphEnsureDocs(node) {
    if (!node || !node.id) return;
    if (graphDocCache[node.id] || graphDocPending[node.id]) return;
    graphDocPending[node.id] = true;
    var scope = scopeValue();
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
      return;
    }
    var top = el('div', 'actions');
    var kind = graphKindPillText(node.kind);
    top.appendChild(el('span', kind ? 'badge badge--kind' : 'badge badge--type', kind || String(node.kind || 'entity')));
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
  }

  // ---- network -----------------------------------------------------------

  function renderGraphStats(stats) {
    var host = $('graph-stats');
    if (!host) return;
    clear(host);
    var source = stats || {};
    [
      ['Documents', source.documents],
      ['Evidence', source.evidence],
      ['Beliefs', source.beliefs],
      ['Entities', source.entities],
      ['Relations', source.relations],
      ['Connected entities', source.connectedEntities],
      ['Communities', source.communities]
    ].forEach(function (row) {
      var card = el('div', 'stat');
      card.appendChild(el('div', 'stat__label', row[0]));
      card.appendChild(el('div', 'stat__value', row[1] === undefined || row[1] === null ? '—' : graphCountLabel(row[1])));
      host.appendChild(card);
    });
  }

  function graphUpdateHint() {
    var hint = $('graph-hint');
    if (!hint) return;
    var graph = state.graph;
    if (!graph || !graph.nodes.length) {
      hint.textContent = 'No connected entities in ' + scopeValue() + ' yet.';
      return;
    }
    hint.textContent = graphCountLabel(graph.nodes.length) + ' entities · ' +
      graphCountLabel(graph.links.length) + ' relations · click to inspect · double-click to expand';
  }

  function graphApplyCore(data) {
    var graph = graphFromCore(data || {});
    var stats = (data && data.stats) || {};
    if (stats.communities === undefined && data && typeof data.communities === 'number') stats.communities = data.communities;
    graph.stats = stats;
    state.coreGraph = data || null;
    state.graph = graph;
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
    graphStartLoop(140);
  }

  function graphApplyLoadError(error) {
    state.coreGraph = null;
    state.graph = graphNewGraph({});
    state.selected = null;
    graphFocusId = null;
    graphHoverId = null;
    graphDocCache = {};
    graphDocPending = {};
    renderGraphStats({});
    resizeGraphCanvas();
    var detail = error && error.status === 404
      ? 'Graph API unavailable — this daemon does not expose /v1/graph/core yet.'
      : 'Unable to load graph — ' + graphErrorMessage(error);
    graphRenderInspector(null, detail);
    var hint = $('graph-hint');
    if (hint) hint.textContent = detail;
    graphStartLoop(0);
    graphDraw();
  }

  function loadGraph(entityQuery) {
    var focusQuery = typeof entityQuery === 'string' ? entityQuery.trim() : '';
    var scope = scopeValue();
    var limit = graphLimitValue();
    var connected = graphConnectedOnlyValue();
    var seq = ++graphLoadSeq;
    var hint = $('graph-hint');
    if (hint) hint.textContent = 'Loading ' + scope + ' — top ' + graphCountLabel(limit) + (connected ? ' connected' : '') + ' entities...';
    var path = '/v1/graph/core?scope=' + enc(scope) +
      '&limit=' + enc(limit) +
      '&connectedOnly=' + (connected ? 'true' : 'false');
    request(path).then(function (data) {
      if (seq !== graphLoadSeq) return;
      graphApplyCore(data);
      if (focusQuery) graphFocusQuery(focusQuery);
    }).catch(function (error) {
      if (seq !== graphLoadSeq) return;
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
    var scope = scopeValue();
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

  function graphRebuild() {
    var rebuild = $('graph-rebuild-btn');
    var hint = $('graph-hint');
    if (rebuild) rebuild.disabled = true;
    if (hint) hint.textContent = 'Rebuilding graph — promoting every clean entity and relation...';
    request('/v1/graph/build', { body: { scopeId: scopeValue() } }).then(function (data) {
      var result = data || {};
      notify('ok', 'Graph rebuilt · +' + graphCountLabel(result.entities) + ' entities · +' +
        graphCountLabel(result.relations) + ' relations');
      state.coreGraph = null;
      state.graph = null;
      loadGraph();
    }).catch(function (error) {
      notify('error', 'Graph rebuild failed — ' + graphErrorMessage(error));
      graphUpdateHint();
    }).then(function () {
      if (rebuild) rebuild.disabled = false;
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
