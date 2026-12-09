/** Client runtime, part 2: graph loading, force layout, canvas rendering. */

export const CLIENT_GRAPH = `
  function buildGraph(graphResult, recallResult, whyNodes) {
    var nodes = [];
    var links = [];
    var byId = {};
    quotes = {};

    function addNode(spec) {
      if (!spec || !spec.id) return null;
      if (byId[spec.id]) {
        var existing = byId[spec.id];
        if (spec.standing && !existing.standing) existing.standing = spec.standing;
        if (spec.content && !existing.content) existing.content = spec.content;
        if (spec.data && existing.data && Object.keys(existing.data).length === 0) existing.data = spec.data;
        return existing;
      }
      var node = {
        id: String(spec.id),
        type: spec.type || 'belief',
        label: spec.label || shortId(spec.id),
        standing: spec.standing || null,
        content: spec.content || '',
        data: spec.data || {},
        x: 0, y: 0, vx: 0, vy: 0, seeded: false, fixed: false, degree: 0
      };
      byId[node.id] = node;
      nodes.push(node);
      return node;
    }

    function addLink(sourceId, targetId, kind) {
      var source = byId[sourceId];
      var target = byId[targetId];
      if (!source || !target || source === target) return;
      for (var i = 0; i < links.length; i += 1) {
        var current = links[i];
        if ((current.source === source && current.target === target) || (current.source === target && current.target === source)) return;
      }
      links.push({ source: source, target: target, kind: kind || 'citation' });
      source.degree += 1;
      target.degree += 1;
    }

    var items = (recallResult && recallResult.items) || [];
    items.forEach(function (item) {
      if (!item || !item.id) return;
      if (item.type === 'evidence') {
        addNode({ id: item.id, type: 'evidence', label: shortId(item.id), content: item.content, data: item });
        if (item.content) quotes[item.id] = item.content;
      } else {
        addNode({ id: item.id, type: 'belief', label: item.claimKey || shortId(item.id), standing: item.standing, content: item.content, data: item });
      }
    });

    items.forEach(function (item) {
      if (!item || item.type !== 'belief') return;
      (item.citations || []).forEach(function (citation) {
        if (!citation || !citation.evidenceId) return;
        if (citation.quote) quotes[citation.evidenceId] = citation.quote;
        addNode({
          id: citation.evidenceId,
          type: 'evidence',
          label: shortId(citation.evidenceId),
          content: citation.quote || '',
          data: { id: citation.evidenceId, content: citation.quote || '', contentHash: citation.contentHash, sourceUri: citation.sourceUri }
        });
        addLink(item.id, citation.evidenceId, 'citation');
      });
      (item.derivedFrom || []).forEach(function (parentId) {
        addNode({ id: parentId, type: 'belief', label: shortId(parentId) });
        addLink(item.id, parentId, 'derivation');
      });
    });

    var contested = (graphResult && graphResult.contested) || [];
    contested.forEach(function (belief) {
      if (!belief || !belief.id) return;
      addNode({ id: belief.id, type: 'belief', label: belief.claimKey || shortId(belief.id), standing: belief.standing, content: belief.content, data: belief });
    });

    var entities = (graphResult && graphResult.entities) || [];
    entities.slice(0, 160).forEach(function (entity) {
      if (!entity || !entity.id) return;
      addNode({ id: entity.id, type: 'entity', label: entity.name, data: entity });
    });

    (whyNodes || []).forEach(function (why) {
      if (!why || !why.beliefId) return;
      addNode({
        id: why.beliefId,
        type: 'belief',
        label: why.claimKey || shortId(why.beliefId),
        standing: why.standing,
        content: why.content
      });
      (why.derivedFrom || []).forEach(function (edge) {
        if (!edge || !edge.parentId) return;
        if (edge.parentType === 'evidence') {
          var evidenceData = edge.evidence || {};
          addNode({ id: edge.parentId, type: 'evidence', label: shortId(edge.parentId), content: quotes[edge.parentId] || '', data: { id: edge.parentId, contentHash: evidenceData.contentHash, sourceUri: evidenceData.sourceUri, status: evidenceData.status } });
          addLink(why.beliefId, edge.parentId, 'citation');
        } else {
          addNode({
            id: edge.parentId,
            type: 'belief',
            label: (edge.node && edge.node.claimKey) || shortId(edge.parentId),
            standing: edge.node && edge.node.standing,
            content: edge.node && edge.node.content
          });
          addLink(why.beliefId, edge.parentId, 'derivation');
        }
      });
    });

    nodes.forEach(function (node) {
      if (node.type !== 'belief' || !node.content) return;
      var haystack = node.content.toLowerCase();
      entities.forEach(function (entity) {
        if (!entity || !entity.name || entity.name.length < 3) return;
        if (haystack.indexOf(entity.name.toLowerCase()) === -1) return;
        if (byId[entity.id]) addLink(node.id, entity.id, 'entity');
      });
    });

    return { nodes: nodes, links: links, stats: (graphResult && graphResult.stats) || null };
  }

  var CLUSTER_COLORS = ['#38bdf8', '#f97316', '#a78bfa', '#22c55e', '#fbbf24', '#f472b6', '#2dd4bf', '#facc15', '#818cf8', '#fb7185'];

  function clusterColor(index) {
    return CLUSTER_COLORS[index % CLUSTER_COLORS.length];
  }

  function communityLabel(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (value && typeof value === 'object') {
      var keys = ['label', 'name', 'title', 'id'];
      for (var i = 0; i < keys.length; i += 1) {
        var candidate = value[keys[i]];
        if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
        if (typeof candidate === 'number') return String(candidate);
      }
    }
    return '';
  }

  function communityMembers(entry) {
    var out = [];
    var buckets = ['members', 'nodeIds', 'nodes', 'entities'];
    for (var b = 0; b < buckets.length; b += 1) {
      var bucket = entry[buckets[b]];
      if (!Array.isArray(bucket)) continue;
      for (var i = 0; i < bucket.length; i += 1) {
        var member = bucket[i];
        var id = typeof member === 'string' ? member : (member && typeof member === 'object' && typeof member.id === 'string' ? member.id : '');
        if (id && out.indexOf(id) === -1) out.push(id);
      }
    }
    return out;
  }

  function computeClusters(nodes, links, communities) {
    var known = {};
    var parent = {};
    var byNode = {};
    var labels = {};
    var i;

    function find(id) {
      var root = id;
      while (parent[root] !== undefined && parent[root] !== root) root = parent[root];
      while (id !== root) {
        var next = parent[id];
        parent[id] = root;
        id = next;
      }
      return root;
    }

    function union(a, b) {
      var ra = find(a);
      var rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    }

    nodes.forEach(function (node) {
      known[node.id] = true;
      parent[node.id] = node.id;
    });

    if (Array.isArray(communities)) {
      communities.forEach(function (entry, index) {
        if (typeof entry === 'string') {
          if (nodes[index]) { byNode[nodes[index].id] = entry; labels[entry] = entry; }
          return;
        }
        if (!entry || typeof entry !== 'object') return;
        var clusterId = communityLabel(entry.id) || ('community-' + (index + 1));
        var label = communityLabel(entry.label) || communityLabel(entry.name);
        communityMembers(entry).forEach(function (nodeId) {
          if (!known[nodeId]) return;
          byNode[nodeId] = clusterId;
          if (label) labels[clusterId] = label;
        });
      });
    } else if (communities && typeof communities === 'object') {
      Object.keys(communities).forEach(function (nodeId) {
        var resolved = communityLabel(communities[nodeId]);
        if (known[nodeId] && resolved) { byNode[nodeId] = resolved; labels[resolved] = resolved; }
      });
    }

    var useCommunities = Object.keys(byNode).length > 0;
    (links || []).forEach(function (link) {
      var source = link.source && typeof link.source === 'object' ? link.source.id : link.source;
      var target = link.target && typeof link.target === 'object' ? link.target.id : link.target;
      if (!known[source] || !known[target]) return;
      if (useCommunities && (byNode[source] || byNode[target])) return;
      union(source, target);
    });

    var groups = {};
    nodes.forEach(function (node) {
      var assigned = byNode[node.id];
      var key = assigned ? 'community:' + assigned : 'component:' + find(node.id);
      if (!groups[key]) groups[key] = { label: assigned ? (labels[assigned] || ('Community ' + assigned)) : '', nodeIds: [] };
      groups[key].nodeIds.push(node.id);
    });

    var byId = {};
    nodes.forEach(function (node) { byId[node.id] = node; });

    var clusters = Object.keys(groups).map(function (key) {
      var group = groups[key];
      var typeCounts = {};
      group.nodeIds.forEach(function (nodeId) {
        var type = String((byId[nodeId] && byId[nodeId].type) || 'belief').toLowerCase();
        typeCounts[type] = (typeCounts[type] || 0) + 1;
      });
      var dominantType = 'belief';
      var best = -1;
      Object.keys(typeCounts).forEach(function (type) {
        if (typeCounts[type] > best) { dominantType = type; best = typeCounts[type]; }
      });
      return { id: 0, label: group.label, nodeIds: group.nodeIds, size: group.nodeIds.length, dominantType: dominantType, typeCounts: typeCounts };
    });

    clusters.sort(function (a, b) { return b.size - a.size || String(a.nodeIds[0]).localeCompare(String(b.nodeIds[0])); });
    return clusters.map(function (cluster, index) {
      cluster.id = index + 1;
      cluster.label = cluster.label || ('Cluster ' + (index + 1));
      return cluster;
    });
  }

  function clusterBounds(cluster) {
    if (!state.graph || !cluster) return null;
    var parts = cluster.nodeIds
      .map(function (id) { return state.graph.nodes.filter(function (node) { return node.id === id; })[0]; })
      .filter(Boolean);
    if (!parts.length) return null;
    var minX = Infinity; var minY = Infinity; var maxX = -Infinity; var maxY = -Infinity;
    parts.forEach(function (node) {
      minX = Math.min(minX, node.x); minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x); maxY = Math.max(maxY, node.y);
    });
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
  }

  function fitCluster(cluster) {
    var bounds = clusterBounds(cluster);
    var canvas = $('graph-canvas');
    if (!bounds || !canvas) return;
    var width = canvas.clientWidth || 800;
    var height = canvas.clientHeight || 560;
    var spanX = Math.max(140, bounds.maxX - bounds.minX + 160);
    var spanY = Math.max(140, bounds.maxY - bounds.minY + 160);
    var scale = Math.min(2.2, Math.min(width / spanX, height / spanY));
    graphView.scale = Math.max(0.35, scale);
    graphView.x = width / 2 - bounds.cx * graphView.scale;
    graphView.y = height / 2 - bounds.cy * graphView.scale;
    drawGraph();
  }

  function renderClusterSummary() {
    var panelNode = $('cluster-panel');
    var host = $('cluster-summary');
    var modeBadge = $('cluster-mode-badge');
    if (!panelNode || !host) return;
    panelNode.hidden = !state.clusterMode;
    if (!state.clusterMode) return;
    clear(host);
    var clusters = (state.graph && state.graph.clusters) || [];
    if (modeBadge) modeBadge.textContent = (state.graph && state.graph.communitySource) || 'LOCAL COMPONENTS';
    if (!clusters.length) {
      host.appendChild(el('div', 'empty', 'NO CLUSTERS IN THE DISPLAYED GRAPH'));
      return;
    }
    clusters.forEach(function (cluster, index) {
      var row = el('div', 'cluster-row');
      var swatch = el('span', 'cluster-swatch');
      swatch.style.background = clusterColor(index);
      row.appendChild(swatch);
      var body = el('div', 'cluster-row__body');
      var title = el('div', 'cluster-row__title', 'C' + cluster.id + ' · ' + String(cluster.label).slice(0, 34));
      body.appendChild(title);
      var types = Object.keys(cluster.typeCounts || {}).map(function (type) { return type + ' ' + cluster.typeCounts[type]; }).join(' · ');
      body.appendChild(el('div', 'cluster-row__meta', cluster.size + ' nodes · ' + (types || cluster.dominantType)));
      row.appendChild(body);
      row.appendChild(button('FIT', 'btn--small', function () { fitCluster(cluster); }));
      host.appendChild(row);
    });
  }

  function renderGraphStats(graphResult, recallResult) {
    var host = $('graph-stats');
    if (!host) return;
    clear(host);
    var stats = (graphResult && graphResult.stats) || {};
    var items = (recallResult && recallResult.items) || [];
    var rows = [
      ['DOCUMENTS', stats.documents !== undefined ? stats.documents : '—'],
      ['EVIDENCE', stats.evidence !== undefined ? stats.evidence : items.filter(function (i) { return i.type === 'evidence'; }).length],
      ['BELIEFS', stats.beliefs !== undefined ? stats.beliefs : '—'],
      ['ENTITIES', stats.entities !== undefined ? stats.entities : '—'],
      ['RELATIONS', stats.relations !== undefined ? stats.relations : '—'],
      ['AUTO ENTITIES', stats.autoEntities !== undefined ? stats.autoEntities : '—'],
      ['AUTO LINKS', stats.autoEntityLinks !== undefined ? stats.autoEntityLinks : '—'],
      ['COMMUNITIES', stats.communities !== undefined ? stats.communities : '—'],
      ['DERIVATIONS', stats.derivations !== undefined ? stats.derivations : '—'],
      ['TOMBSTONES', stats.tombstones !== undefined ? stats.tombstones : '—']
    ];
    rows.forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      host.appendChild(stat);
    });
  }

  function seedPositions(nodes) {
    var canvas = $('graph-canvas');
    var width = (canvas && canvas.clientWidth) || 800;
    var height = (canvas && canvas.clientHeight) || 560;
    nodes.forEach(function (node, index) {
      if (node.seeded) return;
      var angle = (index / Math.max(1, nodes.length)) * Math.PI * 2;
      var radius = Math.min(width, height) * (0.16 + 0.26 * ((index * 37 % 100) / 100));
      node.x = width / 2 + Math.cos(angle) * radius;
      node.y = height / 2 + Math.sin(angle) * radius;
      node.seeded = true;
    });
  }

  function resizeCanvas() {
    var canvas = $('graph-canvas');
    if (!canvas || !canvas.parentElement) return;
    var rect = canvas.parentElement.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(320, Math.floor(rect.width * dpr));
    canvas.height = Math.max(320, Math.floor(rect.height * dpr));
    canvas.style.width = rect.width + 'px';
    canvas.style.height = rect.height + 'px';
    if (state.graph) drawGraph();
  }

  function startLoop() {
    if (raf) window.cancelAnimationFrame(raf);
    raf = window.requestAnimationFrame(frame);
  }

  function frame() {
    raf = 0;
    if (state.view !== 'graph' || !state.graph) return;
    stepSimulation();
    drawGraph();
    raf = window.requestAnimationFrame(frame);
  }

  function stepSimulation() {
    var graph = state.graph;
    if (!graph) return;
    var nodes = graph.nodes;
    var links = graph.links;
    var canvas = $('graph-canvas');
    var width = (canvas && canvas.clientWidth) || 800;
    var height = (canvas && canvas.clientHeight) || 560;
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
        if (dist2 > 360000) continue;
        var force = 900 / dist2;
        var d = Math.sqrt(dist2);
        var fx = (dx / d) * force;
        var fy = (dy / d) * force;
        a.vx -= fx; a.vy -= fy;
        if (!b.fixed) { b.vx += fx; b.vy += fy; }
      }
    }

    for (i = 0; i < links.length; i += 1) {
      var link = links[i];
      var source = link.source;
      var target = link.target;
      var lx = target.x - source.x;
      var ly = target.y - source.y;
      var length = Math.sqrt(lx * lx + ly * ly) || 1;
      var desired = link.kind === 'entity' ? 70 : 96;
      var strength = link.kind === 'derivation' ? 0.012 : 0.008;
      var pull = (length - desired) * strength;
      var px = (lx / length) * pull;
      var py = (ly / length) * pull;
      if (!source.fixed) { source.vx += px; source.vy += py; }
      if (!target.fixed) { target.vx -= px; target.vy -= py; }
    }

    for (i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (node.fixed) continue;
      node.vx += (width / 2 - node.x) * 0.0008;
      node.vy += (height / 2 - node.y) * 0.0008;
      node.vx *= 0.86;
      node.vy *= 0.86;
      var speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy);
      if (speed > 6) { node.vx = (node.vx / speed) * 6; node.vy = (node.vy / speed) * 6; }
      node.x += node.vx;
      node.y += node.vy;
      node.x = Math.max(16, Math.min(width - 16, node.x));
      node.y = Math.max(16, Math.min(height - 16, node.y));
    }
  }

  function beliefColor(standing) {
    switch (String(standing || '').toLowerCase()) {
      case 'accepted': return '#22c55e';
      case 'corroborated': return '#38bdf8';
      case 'proposed': return '#fbbf24';
      case 'contested': return '#f97316';
      case 'superseded': return '#525252';
      case 'retracted': return '#ef4444';
      default: return '#a1a1aa';
    }
  }

  function edgeColor(kind) {
    if (kind === 'derivation') return 'rgba(56,189,248,0.28)';
    if (kind === 'entity') return 'rgba(113,113,122,0.22)';
    return 'rgba(249,115,22,0.24)';
  }

  function drawGraph() {
    var canvas = $('graph-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var dpr = canvas.width / Math.max(1, canvas.clientWidth);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var width = canvas.clientWidth;
    var height = canvas.clientHeight;
    ctx.clearRect(0, 0, width, height);
    var graph = state.graph;
    if (!graph) return;

    ctx.save();
    ctx.translate(graphView.x, graphView.y);
    ctx.scale(graphView.scale, graphView.scale);

    if (state.clusterMode && graph.clusters && graph.clusters.length) {
      var uiScale = Math.max(0.6, graphView.scale);
      graph.clusters.forEach(function (cluster, index) {
        if (cluster.size < 2) return;
        var bounds = clusterBounds(cluster);
        if (!bounds) return;
        var color = clusterColor(index);
        var pad = 30;
        var x = bounds.minX - pad;
        var y = bounds.minY - pad;
        var w = Math.max(60, bounds.maxX - bounds.minX + pad * 2);
        var h = Math.max(60, bounds.maxY - bounds.minY + pad * 2);
        ctx.globalAlpha = 0.055;
        ctx.fillStyle = color;
        ctx.fillRect(x, y, w, h);
        ctx.globalAlpha = 0.5;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1 / uiScale;
        ctx.setLineDash([7 / uiScale, 5 / uiScale]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = color;
        ctx.font = '600 ' + Math.round(11 / uiScale) + 'px "JetBrains Mono", monospace';
        ctx.textAlign = 'left';
        ctx.fillText('C' + cluster.id + ' · ' + cluster.size + ' NODES', x + 8 / uiScale, y - 7 / uiScale);
        ctx.globalAlpha = 1;
      });
    }

    graph.links.forEach(function (link) {
      ctx.beginPath();
      ctx.strokeStyle = edgeColor(link.kind);
      ctx.lineWidth = 1 / graphView.scale;
      ctx.moveTo(link.source.x, link.source.y);
      ctx.lineTo(link.target.x, link.target.y);
      ctx.stroke();
    });

    var showLabels = graphView.scale > 0.55;
    graph.nodes.forEach(function (node) {
      var radius = 7 + Math.min(8, Math.sqrt(node.degree) * 2.4);
      var selected = state.selected && state.selected.id === node.id;
      ctx.beginPath();
      if (node.type === 'entity') {
        ctx.arc(node.x, node.y, radius * 0.78, 0, Math.PI * 2);
        ctx.fillStyle = '#52525b';
        ctx.fill();
        ctx.strokeStyle = '#71717a';
      } else if (node.type === 'evidence') {
        var size = radius * 0.95;
        ctx.rect(node.x - size / 2, node.y - size / 2, size, size);
        ctx.fillStyle = '#e5e5e5';
        ctx.fill();
        ctx.strokeStyle = '#a1a1aa';
      } else {
        var sides = 6;
        for (var s = 0; s < sides; s += 1) {
          var angle = (Math.PI / 3) * s + Math.PI / 6;
          var px = node.x + Math.cos(angle) * radius;
          var py = node.y + Math.sin(angle) * radius;
          if (s === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fillStyle = beliefColor(node.standing);
        ctx.globalAlpha = node.standing === 'superseded' || node.standing === 'retracted' ? 0.45 : 0.9;
        ctx.fill();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = beliefColor(node.standing);
      }
      ctx.lineWidth = 1.2 / graphView.scale;
      ctx.stroke();
      if (selected) {
        ctx.beginPath();
        ctx.arc(node.x, node.y, radius + 6 / graphView.scale, 0, Math.PI * 2);
        ctx.strokeStyle = '#ff6b00';
        ctx.lineWidth = 2 / graphView.scale;
        ctx.stroke();
      }
      if (showLabels && (node.type !== 'entity' || selected || node.degree > 2)) {
        ctx.font = '10px "JetBrains Mono", monospace';
        ctx.fillStyle = selected ? '#ff6b00' : '#8a8a90';
        ctx.textAlign = 'center';
        ctx.fillText(node.label.length > 22 ? node.label.slice(0, 21) + '…' : node.label, node.x, node.y + radius + 13);
      }
    });
    ctx.restore();
  }

  function screenPoint(event) {
    var canvas = $('graph-canvas');
    var rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function toWorld(point) {
    return { x: (point.x - graphView.x) / graphView.scale, y: (point.y - graphView.y) / graphView.scale };
  }

  function hitTest(point) {
    if (!state.graph) return null;
    var world = toWorld(point);
    var best = null;
    var bestDist = 24 / graphView.scale;
    state.graph.nodes.forEach(function (node) {
      var dx = node.x - world.x;
      var dy = node.y - world.y;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < bestDist) { best = node; bestDist = dist; }
    });
    return best;
  }

  function bindGraphControls() {
    var canvas = $('graph-canvas');
    if (!canvas) return;

    canvas.addEventListener('pointerdown', function (event) {
      if (!state.graph) return;
      var point = screenPoint(event);
      var node = hitTest(point);
      pointer = { mode: node ? 'node' : 'pan', node: node, x: event.clientX, y: event.clientY, moved: false };
      if (node) node.fixed = true;
      canvas.setPointerCapture && canvas.setPointerCapture(event.pointerId);
    });

    canvas.addEventListener('pointermove', function (event) {
      if (!pointer.mode) return;
      var dx = event.clientX - pointer.x;
      var dy = event.clientY - pointer.y;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) pointer.moved = true;
      if (pointer.mode === 'node' && pointer.node) {
        var world = toWorld(screenPoint(event));
        pointer.node.x = world.x;
        pointer.node.y = world.y;
        pointer.node.vx = 0;
        pointer.node.vy = 0;
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        drawGraph();
      } else if (pointer.mode === 'pan') {
        graphView.x += dx;
        graphView.y += dy;
        pointer.x = event.clientX;
        pointer.y = event.clientY;
        drawGraph();
      }
    });

    function release() {
      if (pointer.mode === 'node' && pointer.node && !pointer.moved) selectNode(pointer.node);
      if (pointer.mode === 'node' && pointer.node) pointer.node.fixed = false;
      pointer = { mode: null, node: null, x: 0, y: 0, moved: false };
      startLoop();
    }
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('pointerleave', function () { if (pointer.mode) release(); });

    canvas.addEventListener('wheel', function (event) {
      event.preventDefault();
      var point = screenPoint(event);
      var world = toWorld(point);
      var factor = event.deltaY < 0 ? 1.12 : 0.89;
      graphView.scale = Math.max(0.35, Math.min(2.6, graphView.scale * factor));
      graphView.x = point.x - world.x * graphView.scale;
      graphView.y = point.y - world.y * graphView.scale;
      drawGraph();
    }, { passive: false });

    var zoomIn = $('zoom-in');
    var zoomOut = $('zoom-out');
    var zoomReset = $('zoom-reset');
    if (zoomIn) zoomIn.addEventListener('click', function () { graphView.scale = Math.min(2.6, graphView.scale * 1.2); drawGraph(); });
    if (zoomOut) zoomOut.addEventListener('click', function () { graphView.scale = Math.max(0.35, graphView.scale / 1.2); drawGraph(); });
    if (zoomReset) zoomReset.addEventListener('click', function () { graphView = { scale: 1, x: 0, y: 0 }; drawGraph(); });

    var communityToggle = $('graph-communities');
    if (communityToggle) {
      communityToggle.checked = Boolean(state.clusterMode);
      communityToggle.addEventListener('change', function () {
        state.clusterMode = Boolean(communityToggle.checked);
        renderClusterSummary();
        drawGraph();
      });
    }
    var search = $('entity-search');
    if (search) search.addEventListener('keydown', function (event) { if (event.key === 'Enter') { event.preventDefault(); focusEntity(search.value.trim()); } });
    var reload = $('graph-reload');
    if (reload) reload.addEventListener('click', function () { state.graph = null; loadGraph(); });
    window.addEventListener('resize', resizeCanvas);
    if (typeof ResizeObserver !== 'undefined') {
      var observer = new ResizeObserver(function () { resizeCanvas(); });
      observer.observe(canvas.parentElement);
    }
  }

  function graphFromRecall(recallResult) {
    return { nodes: [], links: [], stats: null, recall: recallResult };
  }

  function mergeRecallItems(target, extra) {
    var seen = {};
    (target.items || []).forEach(function (item) { if (item && item.id) seen[item.id] = true; });
    ((extra && extra.items) || []).forEach(function (item) {
      if (!item || !item.id || seen[item.id]) return;
      seen[item.id] = true;
      target.items.push(item);
    });
    return target;
  }

  function recallTerms(graphResult, entityQuery) {
    var terms = [];
    var seen = {};
    function push(term) {
      var value = String(term || '').trim();
      if (value.length < 2 || seen[value.toLowerCase()]) return;
      seen[value.toLowerCase()] = true;
      terms.push(value);
    }
    if (entityQuery) push(entityQuery);
    ((graphResult && graphResult.entities) || []).forEach(function (entity) { if (entity && entity.name) push(entity.name); });
    if (!terms.length) {
      String(scopeValue()).split(/[^a-z0-9]+/i).forEach(push);
    }
    return terms.slice(0, 24);
  }

  function collectWhyNodes(why, out, depth) {
    if (!why || !why.beliefId || depth > 10) return;
    out.push(why);
    (why.derivedFrom || []).forEach(function (edge) {
      if (edge && edge.parentType === 'belief' && edge.node) collectWhyNodes(edge.node, out, depth + 1);
    });
  }

  function fetchWhys(scope, beliefIds) {
    var requests = beliefIds.slice(0, 12).map(function (beliefId) {
      return request('/v1/graph?scope=' + enc(scope) + '&belief_id=' + enc(beliefId) + '&depth=4')
        .then(function (data) { return (data && data.why) || null; })
        .catch(function () { return null; });
    });
    return Promise.all(requests).then(function (results) {
      var collected = [];
      results.forEach(function (why) { collectWhyNodes(why, collected, 0); });
      return collected;
    });
  }

  function finishGraph(graphResult, recallResult, whyNodes) {
    state.graph = buildGraph(graphResult, recallResult, whyNodes || []);
    state.selected = null;
    var communities = graphResult && graphResult.communities;
    var hasRemote = Array.isArray(communities) ? communities.length > 0 : Boolean(communities && Object.keys(communities).length);
    state.graph.communitySource = hasRemote ? 'REMOTE COMMUNITIES' : 'LOCAL COMPONENTS';
    state.graph.clusters = computeClusters(state.graph.nodes, state.graph.links, communities);
    renderGraphStats(graphResult, recallResult);
    renderClusterSummary();
    resizeCanvas();
    seedPositions(state.graph.nodes);
    var hint = $('graph-hint');
    if (hint) {
      hint.textContent = state.graph.nodes.length
        ? state.graph.nodes.length + ' NODES · ' + state.graph.links.length + ' LINKS · CLICK A NODE FOR PROVENANCE'
        : 'NO NODES IN ' + scopeValue().toUpperCase() + ' — FOCUS AN ENTITY, SEARCH A TERM, OR RECORD EVIDENCE';
    }
    renderProvenance(null);
    startLoop();
  }

  function loadGraph(entityQuery) {
    var scope = scopeValue();
    var asOf = asOfMillis('graph');
    var asOfLabel = asOfDateValue('graph');
    var hint = $('graph-hint');
    if (hint) hint.textContent = 'LOADING GRAPH · ' + scope + (asOfLabel ? ' · AS OF ' + asOfLabel : '');
    var query = '/v1/graph?scope=' + enc(scope);
    if (entityQuery) query += '&entity=' + enc(entityQuery) + '&depth=3';
    var graphPromise = request(query).catch(function (error) { return { __error: error }; });
    var recallBody = { scope: scope, query: '', k: 100, maxTokens: 6000, includeHistory: true, minStanding: 'proposed' };
    if (asOf !== null) recallBody.asOfValid = asOf;
    var recallPromise = request('/v1/recall', { body: recallBody }).catch(function (error) { return { __error: error }; });
    Promise.all([graphPromise, recallPromise]).then(function (results) {
      var graphResult = results[0] || {};
      var recallResult = results[1] || {};
      if (graphResult.__error && recallResult.__error) {
        if (hint) hint.textContent = 'UNABLE TO LOAD GRAPH — ' + graphResult.__error.message;
        return;
      }
      if (graphResult.__error) graphResult = graphFromRecall(recallResult);
      if (recallResult.__error) recallResult = { items: [] };
      var merged = { items: (recallResult.items || []).slice(), stats: recallResult.stats || null };
      var terms = recallTerms(graphResult, entityQuery);
      var shouldSeed = (merged.items.length === 0 || Boolean(entityQuery)) && terms.length > 0;
      var seedPromise = Promise.resolve();
      if (shouldSeed) {
        seedPromise = Promise.all(terms.map(function (term) {
          var seedBody = { scope: scope, query: term, k: 8, maxTokens: 2500, includeHistory: true, minStanding: 'proposed' };
          if (asOf !== null) seedBody.asOfValid = asOf;
          return request('/v1/recall', { body: seedBody })
            .then(function (data) { return data; })
            .catch(function () { return null; });
        })).then(function (responses) {
          responses.forEach(function (response) { if (response) mergeRecallItems(merged, response); });
        });
      }
      return seedPromise.then(function () {
        renderGraphAsOfSummary(merged);
        var neighborhoodIds = (graphResult.neighborhood && graphResult.neighborhood.beliefIds) || [];
        var beliefsInRecall = merged.items.filter(function (item) { return item && item.type === 'belief'; }).map(function (item) { return item.id; });
        var whyIds = neighborhoodIds.concat(beliefsInRecall);
        if (!whyIds.length) { finishGraph(graphResult, merged, []); return; }
        return fetchWhys(scope, whyIds).then(function (whyNodes) { finishGraph(graphResult, merged, whyNodes); });
      });
    });
  }

  function focusEntity(name) {
    if (!name) { notify('error', 'Type an entity or search term to focus.'); return; }
    state.graph = null;
    state.selected = null;
    loadGraph(name);
    notify('ok', 'FOCUS · "' + name + '"');
  }
`;
