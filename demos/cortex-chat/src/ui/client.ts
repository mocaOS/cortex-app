/**
 * Cortex Chat client — plain, dependency-free browser JavaScript.
 *
 * Shipped as a string so the server can inline it under a CSP nonce with zero
 * bundler. `node --check` passes on this source (see test/chat-demo.test.ts).
 *
 * Safety: markdown is escaped BEFORE any formatting, links are scheme-checked
 * and every dynamic value that is not markdown goes through textContent.
 */

export const CLIENT_JS = String.raw`
(function () {
  "use strict";

  var cfgEl = document.getElementById("cortex-chat-config");
  var CFG = {};
  try { CFG = JSON.parse((cfgEl && cfgEl.textContent) || "{}"); } catch (err) { CFG = {}; }
  var $ = function (id) { return document.getElementById(id); };
  var LS_KEY = "cortex-chat:v2";
  var THEME_KEY = "cortex-chat:theme";
  var ALL_SCOPES_ID = "*";

  var state = {
    sessions: [],
    activeId: null,
    scopeId: CFG.defaultScopeId || "scope:acme-eng",
    scopes: Array.isArray(CFG.scopes) ? CFG.scopes : [],
    allScopesSupported: Boolean(CFG.allScopesSupported),
    allScopes: CFG.allScopes || null,
    presets: Array.isArray(CFG.presets) ? CFG.presets : [],
    suggestions: Array.isArray(CFG.suggestions) ? CFG.suggestions : [],
    presetId: "cortex",
    askMode: "chat",
    streaming: null,
    timer: null,
    lastEvidenceId: null,
    lastEvidenceTitle: "",
    inspectorStack: [],
    inspectorQuote: "",
    inspectorUri: "",
    forgetTarget: null,
    forgetReceipt: null,
    lastQuestion: "",
    asOf: null,
    asOfIso: "",
    pendingMedia: null,
    graph: null
  };
  // Monotonic request token: a stale evidence/why fetch that resolves after a
  // newer inspector navigation (or a close) is dropped, never painted.
  var inspectorReqSeq = 0;

  // ---------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------
  function esc(value) {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function uid(prefix) {
    return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }
  function toast(message) {
    var node = $("toast");
    if (!node) return;
    node.textContent = message;
    node.setAttribute("data-show", "true");
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { node.setAttribute("data-show", "false"); }, 3200);
  }
  function copyText(text, label) {
    var done = function () { toast(label || "Copied"); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text); done();
    }
  }
  function fallbackCopy(text) {
    var area = document.createElement("textarea");
    area.value = text; area.setAttribute("readonly", ""); area.style.position = "fixed";
    area.style.opacity = "0"; document.body.appendChild(area); area.select();
    try { document.execCommand("copy"); } catch (err) { /* ignore */ }
    document.body.removeChild(area);
  }
  function timeOf(ts) {
    var d = new Date(ts || Date.now());
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  }
  function shortHash(hash) { return (hash || "").slice(0, 12); }
  function standingLabel(standing) { return (standing || "proposed").toUpperCase(); }
  function integrityLabel(integrity) { return String(integrity || "agent_derived").replace(/_/g, " ").toUpperCase(); }
  function activeSession() {
    for (var i = 0; i < state.sessions.length; i += 1) {
      if (state.sessions[i].id === state.activeId) return state.sessions[i];
    }
    return null;
  }
  function allScopesFallback(summary) {
    var source = summary || state.allScopes || {};
    var counts = source.counts || {};
    return {
      id: ALL_SCOPES_ID,
      name: "All scopes",
      kind: "all",
      counts: counts,
      policyHint: source.policyHint || "Recall every scope you can read."
    };
  }
  // "All scopes" (scope id "*") is always the first selector option when
  // supported; the concrete scope list behind it stays exactly what
  // /api/scopes returned.
  function withAllScopes(list, summary) {
    var concrete = [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && list[i].id !== ALL_SCOPES_ID) concrete.push(list[i]);
    }
    if (!state.allScopesSupported) return concrete;
    return [allScopesFallback(summary)].concat(concrete);
  }
  function activeScope() {
    for (var i = 0; i < state.scopes.length; i += 1) {
      if (state.scopes[i].id === state.scopeId) return state.scopes[i];
    }
    if (state.scopeId === ALL_SCOPES_ID) return allScopesFallback(null);
    return state.scopes[0] || { id: state.scopeId, name: "Acme Engineering", kind: "team", counts: {} };
  }
  function scopeName(id) {
    if (id === ALL_SCOPES_ID) return "All scopes";
    for (var i = 0; i < state.scopes.length; i += 1) {
      if (state.scopes[i].id === id) return state.scopes[i].name;
    }
    return id;
  }
  // Writes stay strictly single-scope (R5): under "All scopes" the drawer
  // targets the first concrete scope instead of sending "*" to /api/record.
  function concreteWriteScopeId() {
    if (state.scopeId && state.scopeId !== ALL_SCOPES_ID) return state.scopeId;
    for (var i = 0; i < state.scopes.length; i += 1) {
      var candidate = state.scopes[i] && state.scopes[i].id;
      if (candidate && candidate !== ALL_SCOPES_ID) return candidate;
    }
    return "scope:private";
  }
  function badge(standing) {
    var span = el("span", "badge", standingLabel(standing));
    span.setAttribute("data-standing", standing || "proposed");
    return span;
  }
  function contestedBadge(count) {
    var span = el("span", "badge", "CONTESTED" + (count ? " · " + count : ""));
    span.setAttribute("data-standing", "contested");
    return span;
  }
  var SAFE_MEDIA = /^image\/(png|jpeg|webp)$/;
  var BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
  function mediaUrl(media) {
    if (!media || !SAFE_MEDIA.test(String(media.mimeType || ""))) return null;
    var data = String(media.dataBase64 || "");
    if (!data || !BASE64.test(data)) return null;
    return "data:" + media.mimeType + ";base64," + data;
  }
  function shortDate(ms) {
    try { return new Date(ms).toISOString().slice(0, 10); } catch (err) { return ""; }
  }
  function isSafeHttpUrl(uri) {
    return /^https?:\/\//i.test(String(uri || "").trim());
  }

  // ---------------------------------------------------------------------
  // persistence (sessions only; memory is Cortex)
  // ---------------------------------------------------------------------
  function loadSessions() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      state.sessions = Array.isArray(parsed) ? parsed.slice(0, 20) : [];
    } catch (err) { state.sessions = []; }
  }
  function saveSessions() {
    try {
      state.sessions = state.sessions.slice(0, 20);
      localStorage.setItem(LS_KEY, JSON.stringify(state.sessions));
    } catch (err) { /* storage full or disabled: demo still works */ }
  }
  function ensureSession() {
    var session = activeSession();
    if (session) return session;
    session = {
      id: uid("chat"), title: "New chat", messages: [],
      scopeId: state.scopeId, presetId: state.presetId, createdAt: Date.now()
    };
    state.sessions.unshift(session);
    state.activeId = session.id;
    syncUrl();
    saveSessions();
    return session;
  }
  function syncUrl() {
    if (!state.activeId) return;
    try {
      var url = new URL(window.location.href);
      url.searchParams.set("chat", state.activeId);
      window.history.replaceState({}, "", url.toString());
    } catch (err) { /* ignore */ }
  }

  // ---------------------------------------------------------------------
  // markdown (escaped first, then a deliberately small formatter)
  // ---------------------------------------------------------------------
  // Citations: the writer emits [1], [3], [1][3], [1, 3], [1; 3], [1 & 3],
  // [1 and 3] and the recall layer emits [src_1] / [src_1, src_3] /
  // [Research Summary, src_2]. Every one of those becomes the same clickable
  // badge; markdown links [label](url) and code spans are never touched.
  var CITE_SRC = /src_([0-9]+)/gi;
  var CITE_NUM = /^[0-9]+(?:\s*(?:,|;|\+|&amp;|&|and)\s*[0-9]+)*$/i;

  function citeSource(sources, n, isSrcToken) {
    if (!sources || !sources.length) {
      // Before the sources frame lands, keep the shapes the writer emits live;
      // renderAll() re-renders with exact source validation once it arrives.
      if (isSrcToken ? n >= 1 && n <= 99 : n >= 1 && n <= 50) return { index: n };
      return null;
    }
    for (var i = 0; i < sources.length; i += 1) {
      if (Number(sources[i].index) === n) return sources[i];
    }
    return null;
  }
  function citeButton(n, source) {
    var name = source && (source.title || source.sourceUri);
    var scope = source && source.scopeId ? scopeName(source.scopeId) : "";
    var title = name ? "Source " + n + ": " + name + (scope ? " · " + scope : "") : "Open source " + n;
    return '<button class="cite" type="button" data-cite="' + n +
      '" aria-label="Open source ' + n + '" title="' + esc(title) + '">' + n + "</button>";
  }
  function renderCiteGroup(inner, sources) {
    var buttons = [];
    var match;
    CITE_SRC.lastIndex = 0;
    var tokenNumbers = [];
    while ((match = CITE_SRC.exec(inner)) !== null) tokenNumbers.push(Number(match[1]));
    if (tokenNumbers.length) {
      for (var i = 0; i < tokenNumbers.length; i += 1) {
        var fromToken = citeSource(sources, tokenNumbers[i], true);
        if (fromToken) buttons.push(citeButton(tokenNumbers[i], fromToken));
      }
      return buttons.length ? buttons.join("") : null;
    }
    var compact = inner.replace(/\s+/g, " ").trim();
    if (!CITE_NUM.test(compact)) return null;
    var numbers = compact.match(/[0-9]+/g) || [];
    for (var j = 0; j < numbers.length; j += 1) {
      var n = Number(numbers[j]);
      var source = citeSource(sources, n, false);
      if (source) buttons.push(citeButton(n, source));
    }
    return buttons.length ? buttons.join("") : null;
  }
  var ORPHAN_SRC = /\s?\[[^\[\]]*src_[0-9]+[^\[\]]*\]/gi;
  function citeReplace(text, sources, orphan) {
    // sources === null means "document text": never invent citation badges.
    if (sources === null) return String(text);
    if (orphan) {
      // A finished answer with no sources: strip the recall layer's [src_N]
      // tokens (v1 behaviour) instead of rendering dead buttons. Plain numeric
      // brackets stay literal text.
      return String(text).replace(ORPHAN_SRC, "");
    }
    return String(text).replace(/\[([^\[\]]{0,200})\](?!\()/g, function (whole, inner) {
      var rendered = renderCiteGroup(inner, sources);
      return rendered === null ? whole : rendered;
    });
  }
  function inline(text, sources, orphan) {
    var tick = String.fromCharCode(96);
    var guards = [];
    var out = String(text);
    // Inline code is extracted first so [1] inside a code span stays literal.
    out = out.replace(new RegExp(tick + "([^" + tick + "]+)" + tick, "g"), function (_, code) {
      guards.push("<code>" + code + "</code>");
      return "\u0001" + (guards.length - 1) + "\u0001";
    });
    out = citeReplace(out, sources, orphan);
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (_, label, href) {
      if (!/^(https?:\/\/|\/(?!\/))/i.test(href)) return label;
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
    });
    out = out.replace(/\u0001([0-9]+)\u0001/g, function (_, index) {
      return guards[Number(index)] || "";
    });
    return out;
  }
  function isFence(line) {
    var tick = String.fromCharCode(96);
    return line.trim().indexOf(tick + tick + tick) === 0;
  }
  function renderMarkdown(markdown, sources, orphan) {
    var text = esc(markdown || "");
    var lines = text.split("\n");
    var html = [];
    var paragraph = [];
    var list = null;
    var code = null;
    function flushParagraph() {
      if (paragraph.length) {
        html.push("<p>" + inline(paragraph.join(" "), sources, orphan) + "</p>");
        paragraph = [];
      }
    }
    function flushList() {
      if (list) { html.push("</" + list + ">"); list = null; }
    }
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (code !== null) {
        if (isFence(line)) {
          html.push("<pre><code>" + code.join("\n") + "</code></pre>");
          code = null;
        } else {
          code.push(line);
        }
        continue;
      }
      if (isFence(line)) { flushParagraph(); flushList(); code = []; continue; }
      if (/^\s*$/.test(line)) { flushParagraph(); flushList(); continue; }
      var heading = /^(#{1,4})\s+(.*)$/.exec(line);
      if (heading) {
        flushParagraph(); flushList();
        var level = heading[1].length;
        html.push("<h" + level + ">" + inline(heading[2], sources, orphan) + "</h" + level + ">");
        continue;
      }
      if (/^&gt;\s?/.test(line)) {
        flushParagraph(); flushList();
        html.push("<blockquote>" + inline(line.replace(/^&gt;\s?/, ""), sources, orphan) + "</blockquote>");
        continue;
      }
      if (/^([-*_])\1{2,}\s*$/.test(line)) { flushParagraph(); flushList(); html.push("<hr />"); continue; }
      var ordered = /^\s*\d+\.\s+(.*)$/.exec(line);
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      if (ordered || bullet) {
        flushParagraph();
        var want = ordered ? "ol" : "ul";
        if (list !== want) { flushList(); html.push("<" + want + ">"); list = want; }
        html.push("<li>" + inline((ordered || bullet)[1], sources, orphan) + "</li>");
        continue;
      }
      if (list) { flushList(); }
      paragraph.push(line.trim());
    }
    if (code !== null) html.push("<pre><code>" + code.join("\n") + "</code></pre>");
    flushParagraph(); flushList();
    return html.join("\n");
  }

  // ---------------------------------------------------------------------
  // rendering: empty state, presets, suggestions
  // ---------------------------------------------------------------------
  function suggestionsForPreset() {
    var out = [];
    var seen = {};
    var preset = null;
    for (var i = 0; i < state.presets.length; i += 1) {
      if (state.presets[i].id === state.presetId) preset = state.presets[i];
    }
    var add = function (q) {
      if (!q || seen[q]) return;
      seen[q] = true;
      out.push(q);
    };
    if (preset && Array.isArray(preset.starters)) preset.starters.forEach(add);
    state.suggestions.forEach(function (s) { add(s.question || s.label); });
    return out.slice(0, 6);
  }
  function renderPresets() {
    var host = $("presets");
    host.textContent = "";
    state.presets.forEach(function (preset) {
      var b = el("button", "preset");
      b.type = "button";
      b.setAttribute("aria-pressed", preset.id === state.presetId ? "true" : "false");
      var spark = el("span", "preset__spark", "✦");
      spark.setAttribute("aria-hidden", "true");
      b.appendChild(spark);
      b.appendChild(document.createTextNode(preset.name));
      b.addEventListener("click", function () {
        state.presetId = preset.id;
        var session = activeSession();
        if (session) { session.presetId = preset.id; saveSessions(); }
        renderEmpty();
      });
      host.appendChild(b);
    });
  }
  function renderEmpty() {
    var preset = null;
    for (var i = 0; i < state.presets.length; i += 1) {
      if (state.presets[i].id === state.presetId) preset = state.presets[i];
    }
    if (preset) $("empty-desc").textContent = preset.description;
    renderPresets();
    var host = $("suggestions");
    host.textContent = "";
    suggestionsForPreset().forEach(function (question) {
      var found = null;
      state.suggestions.forEach(function (s) { if ((s.question || s.label) === question) found = s; });
      var b = el("button", "suggestion");
      b.type = "button";
      var eyebrow = el("span", "eyebrow", found ? found.eyebrow : "ASK CORTEX");
      var label = el("span", "suggestion__label", found ? found.label : question);
      b.appendChild(eyebrow); b.appendChild(label);
      b.addEventListener("click", function () { send(question); });
      host.appendChild(b);
    });
  }

  // ---------------------------------------------------------------------
  // rendering: thread
  // ---------------------------------------------------------------------
  function renderAll() {
    var session = activeSession();
    var hasMessages = Boolean(session && session.messages.length);
    $("empty").hidden = hasMessages;
    $("thread").textContent = "";
    if (!hasMessages) { renderEmpty(); return; }
    session.messages.forEach(function (message, index) {
      $("thread").appendChild(message.role === "user" ? renderUser(message, index) : renderAssistant(message, index, session));
    });
    scrollToBottom();
  }
  function renderUser(message, index) {
    var wrap = el("div", "msg msg--user");
    var bubble = el("div", "bubble-user", message.content);
    wrap.appendChild(bubble);
    var actions = el("div", "msg__actions");
    var copy = el("button", "action", "Copy");
    copy.type = "button";
    copy.addEventListener("click", function () { copyText(message.content, "Message copied"); });
    var edit = el("button", "action", "Edit");
    edit.type = "button";
    edit.addEventListener("click", function () { startEdit(wrap, bubble, message, index); });
    actions.appendChild(copy); actions.appendChild(edit);
    wrap.appendChild(actions);
    return wrap;
  }
  function startEdit(wrap, bubble, message, index) {
    var session = activeSession();
    if (!session || state.streaming) return;
    var area = el("textarea", "textarea");
    area.value = message.content;
    area.style.width = "min(640px, 92%)";
    area.setAttribute("aria-label", "Edit message and resend");
    bubble.replaceWith(area);
    area.focus();
    var finish = function (save) {
      if (!save) { renderAll(); return; }
      var text = area.value.trim();
      if (!text) { renderAll(); return; }
      session.messages = session.messages.slice(0, index);
      saveSessions();
      renderAll();
      send(text);
    };
    area.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); finish(true); }
      if (event.key === "Escape") { event.preventDefault(); finish(false); }
    });
  }
  function renderAssistant(message, index, session) {
    var wrap = el("div", "msg");
    wrap.setAttribute("data-msg-index", String(index));
    if (message.system) {
      var note = el("div", "system-note");
      note.textContent = message.content;
      wrap.appendChild(note);
      return wrap;
    }
    var assistant = el("div", "assistant");
    var head = el("div", "assistant__head");
    var mark = el("span", "mark");
    mark.setAttribute("aria-hidden", "true");
    var name = el("span", "assistant__name", "Cortex");
    var meta = el("span", "assistant__meta", message.done ? "ANSWERED " + timeOf(message.ts) : "WORKING");
    head.appendChild(mark); head.appendChild(name); head.appendChild(meta);
    assistant.appendChild(head);

    if (message.thinking && message.thinking.length) {
      assistant.appendChild(renderThinking(message));
    }
    var streaming = Boolean(state.streaming && state.streaming.messageId === message.id);
    if (streaming && !message.content) {
      assistant.appendChild(renderLive(message));
    }
    if (message.content) {
      assistant.appendChild(renderAnswer(message, index, session));
    } else if (message.error) {
      assistant.appendChild(renderAnswer(message, index, session));
    }
    assistant.appendChild(renderAssistantActions(message, index, session));
    wrap.appendChild(assistant);
    return wrap;
  }
  function renderThinking(message) {
    var card = el("div", "thinking");
    card.setAttribute("data-open", message.thinkingOpen || (!message.done && message.thinking.length > 0) ? "true" : "false");
    var head = el("button", "thinking__head");
    head.type = "button";
    head.setAttribute("aria-expanded", card.getAttribute("data-open"));
    var spark = el("span", "thinking__spark", "✦");
    spark.setAttribute("aria-hidden", "true");
    var title = el("span", "thinking__title", "THINKING · " + message.thinking.length + " STEPS");
    head.appendChild(spark); head.appendChild(title);
    if (!message.done) head.appendChild(el("span", "spinner"));
    var chev = el("span", "thinking__chev", "▾");
    chev.setAttribute("aria-hidden", "true");
    head.appendChild(chev);
    head.addEventListener("click", function () {
      var open = card.getAttribute("data-open") === "true";
      card.setAttribute("data-open", open ? "false" : "true");
      message.thinkingOpen = !open;
      head.setAttribute("aria-expanded", String(!open));
    });
    var body = el("div", "thinking__body");
    var ol = el("ol", "thinking__steps");
    message.thinking.forEach(function (step) {
      var li = el("li", "thinking__step");
      li.setAttribute("data-failed", step.failed ? "true" : "false");
      var span = el("span");
      if (step.tool) {
        var code = el("code", null, step.tool);
        span.appendChild(code);
        span.appendChild(document.createTextNode(" " + (step.summary || "")));
      } else {
        span.textContent = step.text || "";
      }
      li.appendChild(span);
      ol.appendChild(li);
    });
    body.appendChild(ol);
    card.appendChild(head); card.appendChild(body);
    return card;
  }
  function renderLive(message) {
    var box = el("div", "live");
    box.appendChild(el("span", "live-dot"));
    var label = el("span", "live__label", message.stage || "Searching memory…");
    label.setAttribute("data-stage-label", "");
    box.appendChild(label);
    var elapsed = el("span", "live__elapsed", "0.0s");
    elapsed.setAttribute("data-elapsed", "");
    box.appendChild(elapsed);
    if (message.stageStill) box.appendChild(el("span", "live__still", message.stageStill));
    return box;
  }
  function renderAnswer(message, index, session) {
    var card = el("div", "answer");
    card.setAttribute("data-msg-index", String(index));
    var head = el("div", "answer__head");
    var mark = el("span", "mark");
    mark.setAttribute("aria-hidden", "true");
    head.appendChild(mark);
    head.appendChild(el("span", "eyebrow", message.nothingKnown ? "HONEST ABSTENTION" : "GROUNDED ANSWER"));
    if (message.asOfIso) head.appendChild(el("span", "asof-badge", "AS OF " + message.asOfIso));
    card.appendChild(head);
    var md = el("div", "markdown-content");
    var streaming = Boolean(state.streaming && state.streaming.messageId === message.id);
    var orphan = !streaming && (!message.sources || message.sources.length === 0);
    md.innerHTML = message.error && !message.content
      ? "<p>" + esc("Error: " + message.error) + "</p>"
      : renderMarkdown(message.content, message.sources || [], orphan);
    card.appendChild(md);
    if (message.sources && message.sources.length) card.appendChild(renderSources(message));
    if (message.trace) card.appendChild(renderTrace(message.trace));
    if (message.nothingKnown) {
      var notice = el("div", "notice notice--warn", "nothing_known · Cortex abstained instead of guessing");
      card.appendChild(notice);
    }
    if (message.notice) card.appendChild(el("div", "notice notice--error", message.notice));
    return card;
  }
  function renderSources(message) {
    var wrap = el("div", "sources");
    var head = el("div", "sources__head");
    head.appendChild(el("span", "eyebrow", "Sources"));
    head.appendChild(el("span", "eyebrow", message.sources.length + " CITED"));
    wrap.appendChild(head);
    var list = el("div", "sources__list");
    message.sources.forEach(function (source) {
      var chip = el("button", "source-chip");
      chip.type = "button";
      chip.setAttribute("data-source", String(source.index));
      chip.setAttribute("aria-label", "Open source " + source.index + ": " + source.title);
      chip.setAttribute("title", "Open source " + source.index + ": " + source.title + " — full source with the cited passage highlighted");
      chip.appendChild(el("span", "source-chip__index", String(source.index)));
      chip.appendChild(el("span", "source-chip__title", source.title));
      // A federated answer cites records from several scopes: each chip shows
      // the scope it belongs to so treating them as one blast radius is visible.
      if (source.scopeId && (state.scopeId === ALL_SCOPES_ID || source.scopeId !== state.scopeId)) {
        chip.appendChild(el("span", "source-chip__scope", scopeName(source.scopeId)));
      }
      if (source.type === "belief" && source.standing) chip.appendChild(badge(source.standing));
      if (source.contestedCount) chip.appendChild(contestedBadge(source.contestedCount));
      chip.addEventListener("click", function () { openSource(source); });
      list.appendChild(chip);
    });
    wrap.appendChild(list);
    return wrap;
  }
  function renderTrace(trace) {
    var strip = el("div", "trace");
    var parts = [
      "recall " + Number(trace.ms || 0).toFixed(0) + "ms",
      (trace.evidenceCount || 0) + " evidence",
      (trace.beliefCount || 0) + " beliefs",
      (trace.contestedCount || 0) + " contested"
    ];
    if (trace.whyMs) parts.push("why " + Number(trace.whyMs).toFixed(0) + "ms");
    parts.forEach(function (part, i) {
      if (i > 0) strip.appendChild(el("span", "trace__sep", "·"));
      strip.appendChild(el("span", null, part));
    });
    if (trace.contestedCount) {
      strip.appendChild(el("span", "trace__sep", "·"));
      strip.appendChild(el("span", "trace__dot"));
      strip.appendChild(el("span", null, "dissent visible"));
    }
    return strip;
  }
  function renderAssistantActions(message, index, session) {
    var actions = el("div", "answer__actions");
    var copy = el("button", "action", "Copy answer");
    copy.type = "button";
    copy.addEventListener("click", function () { copyText(message.content, "Answer copied"); });
    var mcp = el("button", "action", "Copy MCP call");
    mcp.type = "button";
    mcp.addEventListener("click", function () {
      var call = "cortex_recall(" + JSON.stringify({ scope_id: session.scopeId || state.scopeId, query: state.lastQuestion || message.question || "my question", k: 8 }, null, 2) + ")";
      copyText(call, "cortex_recall call copied");
    });
    var download = el("button", "action", "Download");
    download.type = "button";
    download.addEventListener("click", function () { downloadText("cortex-answer.md", message.content || ""); });
    if (index === session.messages.length - 1) {
      var regen = el("button", "action", "Regenerate");
      regen.type = "button";
      regen.addEventListener("click", function () {
        if (state.streaming) return;
        var question = message.question || state.lastQuestion;
        if (!question) return;
        session.messages = session.messages.slice(0, index);
        saveSessions(); renderAll(); send(question);
      });
      actions.appendChild(regen);
    }
    actions.appendChild(copy); actions.appendChild(mcp); actions.appendChild(download);
    return actions;
  }
  function downloadText(filename, text) {
    try {
      var blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = filename; a.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (err) { toast("Download unavailable"); }
  }
  function scrollToBottom() {
    var main = $("main");
    if (!main) return;
    main.scrollTop = main.scrollHeight;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(function () { main.scrollTop = main.scrollHeight; });
    }
  }

  // ---------------------------------------------------------------------
  // streaming
  // ---------------------------------------------------------------------
  function send(text) {
    var query = String(text || "").trim();
    if (!query || state.streaming) return;
    var session = ensureSession();
    state.lastQuestion = query;
    // Recent completed turns carry the subject of follow-up questions ("him",
    // "that project"); the Researcher resolves those references server-side.
    var recentHistory = (session.messages || []).filter(function (m) {
      return (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" && m.content.trim().length > 0 && !m.error;
    }).slice(-10).map(function (m) {
      return { role: m.role, content: m.content.slice(0, 1200) };
    });
    $("empty").hidden = true;
    session.messages.push({ id: uid("msg"), role: "user", content: query, ts: Date.now() });
    if (session.messages.filter(function (m) { return m.role === "user"; }).length === 1) {
      session.title = query.slice(0, 56);
    }
    session.scopeId = state.scopeId;
    var assistant = {
      id: uid("msg"), role: "assistant", content: "", ts: Date.now(),
      question: query, sources: [], thinking: [], trace: null,
      done: false, error: null, nothingKnown: false, stage: "Connecting…",
      asOfIso: state.asOf ? state.asOfIso : null
    };
    session.messages.push(assistant);
    var controller = new AbortController();
    state.streaming = { controller: controller, messageId: assistant.id, sessionId: session.id };
    saveSessions();
    renderAll();
    updateComposerState();
    $("composer-input").value = "";
    $("composer-input").focus();
    var startedAt = performance.now();
    state.timer = setInterval(function () {
      var elapsedNode = document.querySelector("[data-elapsed]");
      if (elapsedNode) {
        var seconds = (performance.now() - startedAt) / 1000;
        elapsedNode.textContent = seconds.toFixed(1) + "s";
      }
      if (secondsSince(startedAt) > 12) {
        var live = document.querySelector(".live");
        if (live && !live.querySelector(".live__still")) {
          live.appendChild(el("span", "live__still", " · still working"));
        }
      }
    }, 120);

    function startRequest(attempt) {
      assistant.reconnecting = false;
      var payload = { query: query, scopeId: state.scopeId, mode: state.askMode, history: recentHistory };
      if (state.asOf) { payload.asOfValid = state.asOf; payload.asOfIso = state.asOfIso; }
      if (assistant.requestId) payload.requestId = assistant.requestId;
      fetch("/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal
      }).then(function (response) {
        if (!response.ok || !response.body) {
          return response.text().then(function (body) {
            throw new Error("HTTP " + response.status + ": " + body.slice(0, 200));
          });
        }
        var requestId = response.headers.get("x-request-id");
        if (requestId) assistant.requestId = requestId;
        var reader = response.body.getReader();
        var decoder = new TextDecoder();
        var buffer = "";
        function pump() {
          return reader.read().then(function (result) {
            if (result.done) {
              if (!assistant.reconnecting) finishStream(assistant);
              return;
            }
            buffer += decoder.decode(result.value, { stream: true });
            var index = buffer.indexOf("\n\n");
            while (index >= 0) {
              var raw = buffer.slice(0, index);
              buffer = buffer.slice(index + 2);
              if (raw.indexOf("event: shutdown") >= 0) {
                if (attempt < 2) {
                  // Transparent reconnect: one X-Request-ID, partial answer reset.
                  assistant.reconnecting = true;
                  assistant.content = "";
                  assistant.sources = [];
                  assistant.thinking = [];
                  assistant.trace = null;
                  assistant.done = false;
                  assistant.stage = "Reconnecting to the stream…";
                  try { reader.cancel(); } catch (err) { /* ignore */ }
                  renderAll();
                  setTimeout(function () { startRequest(attempt + 1); }, 120);
                  return;
                }
              } else {
                handleRawFrame(raw, assistant, session);
              }
              index = buffer.indexOf("\n\n");
            }
            return pump();
          });
        }
        return pump();
      }).catch(function (error) {
        if (error && error.name === "AbortError") {
          assistant.done = true;
          assistant.stage = "Stopped";
          assistant.notice = assistant.content ? "STOPPED · partial answer kept, request aborted" : "STOPPED · request aborted before any answer arrived";
          finishStream(assistant);
          toast("Stopped");
          return;
        }
        assistant.error = error && error.message ? error.message : String(error);
        assistant.done = true;
        finishStream(assistant);
      });
    }
    startRequest(0);
  }
  function secondsSince(start) { return (performance.now() - start) / 1000; }
  function handleRawFrame(raw, assistant, session) {
    var dataLines = [];
    raw.split("\n").forEach(function (line) {
      if (line.indexOf("data:") === 0) dataLines.push(line.slice(5).trim());
    });
    if (!dataLines.length) return;
    var frame;
    try { frame = JSON.parse(dataLines.join("")); } catch (err) { return; }
    if (!frame || typeof frame !== "object") return;
    if (frame.status) {
      assistant.stage = frame.status.message || assistant.stage;
    }
    if (Object.prototype.hasOwnProperty.call(frame, "thinking") && typeof frame.thinking === "string") {
      assistant.thinking.push({ text: frame.thinking });
    }
    if (Object.prototype.hasOwnProperty.call(frame, "tool_call")) {
      var call = frame.tool_call || {};
      assistant.thinking.push({
        tool: call.tool || "cortex_tool",
        summary: call.summary || JSON.stringify(call.args || {}).slice(0, 100)
      });
    }
    if (Object.prototype.hasOwnProperty.call(frame, "cortex_trace")) {
      assistant.trace = frame.cortex_trace;
    }
    if (Object.prototype.hasOwnProperty.call(frame, "sources") && Array.isArray(frame.sources) && frame.sources.length) {
      assistant.sources = frame.sources;
    }
    if (Object.prototype.hasOwnProperty.call(frame, "evidence") && frame.evidence && Array.isArray(frame.evidence.items)) {
      var byId = {};
      frame.evidence.items.forEach(function (item) { byId[item.id] = item; });
      assistant.sources.forEach(function (source) {
        if (byId[source.id] && byId[source.id].quoteVerified) source.quoteVerified = true;
      });
    }
    if (Object.prototype.hasOwnProperty.call(frame, "content") && typeof frame.content === "string") {
      assistant.content += frame.content;
      assistant.stage = "Composing…";
    }
    if (Object.prototype.hasOwnProperty.call(frame, "done")) {
      assistant.done = true;
      if (frame.done && frame.done.nothingKnown) assistant.nothingKnown = true;
      if (frame.done && frame.done.requestId) assistant.requestId = frame.done.requestId;
    }
    if (Object.prototype.hasOwnProperty.call(frame, "error")) {
      assistant.error = (frame.error && frame.error.message) || "Unknown stream error";
    }
    // Never break on a done frame: late frames are legal.
    renderAll();
    updateComposerState();
  }
  function finishStream(assistant) {
    if (assistant.done !== true) assistant.done = true;
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    state.streaming = null;
    saveSessions();
    renderAll();
    updateComposerState();
    refreshScopes(false);
  }
  function updateComposerState() {
    var streaming = Boolean(state.streaming);
    $("send-btn").disabled = streaming || $("composer-input").value.trim().length === 0;
    $("stop-btn").hidden = !streaming;
    $("composer-input").disabled = streaming;
  }

  // ---------------------------------------------------------------------
  // scopes and sessions
  // ---------------------------------------------------------------------
  function refreshScopes(notify) {
    fetch("/api/scopes").then(function (r) { return r.json(); }).then(function (payload) {
      if (payload && Array.isArray(payload.scopes)) {
        state.allScopesSupported = Boolean(payload.allScopesSupported);
        state.allScopes = payload.allScopes || state.allScopes;
        state.scopes = withAllScopes(payload.scopes, payload.allScopes);
        if (payload.mode) {
          $("header-mode").setAttribute("data-mode", payload.mode);
          $("header-mode").textContent = payload.mode === "live-pi-sdk" ? "PI SDK LIVE" : payload.mode === "remote" ? "REMOTE GRAPH" : "ZERO-KEY LOCAL";
        }
        renderScopes();
        renderScopeLabels();
        if (notify) toast("Scopes refreshed");
      }
    }).catch(function () { /* offline: keep last known scopes */ });
  }
  function renderScopeLabels() {
    var scope = activeScope();
    var name = scope.name || scope.id;
    Array.prototype.forEach.call(document.querySelectorAll("[data-scope-name]"), function (node) { node.textContent = name; });
    Array.prototype.forEach.call(document.querySelectorAll("[data-scope-id]"), function (node) { node.textContent = scope.id; });
    var scopeCount = 0;
    for (var i = 0; i < state.scopes.length; i += 1) {
      if (state.scopes[i].id !== ALL_SCOPES_ID) scopeCount += 1;
    }
    var countNode = document.querySelector("[data-scope-count]");
    if (countNode) countNode.textContent = String(scopeCount);
  }
  function renderScopes() {
    var host = $("scope-list");
    host.textContent = "";
    state.scopes.forEach(function (scope) {
      var b = el("button", "scope-item");
      b.type = "button";
      b.setAttribute("aria-pressed", scope.id === state.scopeId ? "true" : "false");
      var name = el("span", "scope-item__name");
      var dot = el("span", "dot");
      dot.setAttribute("data-standing", scope.kind === "org" ? "corroborated" : "accepted");
      name.appendChild(dot);
      name.appendChild(document.createTextNode(scope.name));
      b.appendChild(name);
      var counts = scope.counts || {};
      b.appendChild(el("span", "scope-item__meta", (scope.kind || "team") + " · " + (counts.evidence || 0) + " evidence · " + (counts.beliefs || 0) + " beliefs · " + (counts.contested || 0) + " contested"));
      if (scope.policyHint) b.appendChild(el("span", "scope-item__hint", scope.policyHint));
      b.addEventListener("click", function () {
        state.scopeId = scope.id;
        var session = ensureSession();
        session.scopeId = scope.id;
        session.messages.push({
          id: uid("msg"), role: "assistant", ts: Date.now(), done: true, system: true,
          content: scope.id === ALL_SCOPES_ID
            ? "**Scope switched to All scopes.** Recall now federates across every readable scope; each citation still carries its own scope and opens the exact record."
            : "**Scope switched to " + scope.name + ".** Recall now reads " + (counts.evidence || 0) + " evidence items and " + (counts.beliefs || 0) + " beliefs. Nothing outside [" + scope.id + "] can be recalled.",
          sources: [], thinking: [], nothingKnown: false
        });
        saveSessions();
        renderAll(); renderScopes(); renderScopeLabels(); closeSidebar();
        if ($("graph-drawer").getAttribute("data-open") === "true") loadGraph();
        toast(scope.id === ALL_SCOPES_ID ? "Recall across all scopes" : "Recall blast radius: " + scope.name);
      });
      host.appendChild(b);
    });
    $("scope-hint").textContent = activeScope().policyHint || "";
  }
  function renderSessions() {
    var host = $("session-list");
    host.textContent = "";
    var query = ($("session-search").value || "").toLowerCase();
    var listed = state.sessions.filter(function (session) {
      if (!query) return true;
      return (session.title || "").toLowerCase().indexOf(query) >= 0;
    });
    if (!listed.length) { host.appendChild(el("p", "hint", "No sessions yet.")); return; }
    listed.forEach(function (session) {
      var row = el("div", "session-item");
      var open = el("button", "session-item__title", session.title || "New chat");
      open.type = "button";
      open.style.border = "0"; open.style.background = "transparent"; open.style.color = "inherit";
      open.style.textAlign = "left"; open.style.padding = "0"; open.style.flex = "1";
      open.setAttribute("aria-current", session.id === state.activeId ? "true" : "false");
      open.addEventListener("click", function () {
        state.activeId = session.id;
        state.scopeId = session.scopeId || state.scopeId;
        state.presetId = session.presetId || state.presetId;
        syncUrl(); renderAll(); renderSessions(); renderScopes(); renderScopeLabels(); closeSidebar();
      });
      var del = el("button", "session-item__del", "×");
      del.type = "button";
      del.setAttribute("aria-label", "Delete session");
      del.addEventListener("click", function () {
        state.sessions = state.sessions.filter(function (s) { return s.id !== session.id; });
        if (state.activeId === session.id) state.activeId = state.sessions[0] ? state.sessions[0].id : null;
        saveSessions(); renderSessions(); renderAll();
      });
      row.appendChild(open); row.appendChild(del);
      host.appendChild(row);
    });
  }
  function newChat() {
    if (state.streaming) return;
    var session = { id: uid("chat"), title: "New chat", messages: [], scopeId: state.scopeId, presetId: state.presetId, createdAt: Date.now() };
    state.sessions.unshift(session);
    state.activeId = session.id;
    syncUrl(); saveSessions(); renderAll(); renderSessions(); closeSidebar();
    $("composer-input").focus();
  }
  function closeSidebar() {
    $("sidebar").setAttribute("data-open", "false");
    $("sidebar").setAttribute("aria-hidden", "true");
    $("sidebar-backdrop").hidden = true;
    $("menu-btn").setAttribute("aria-expanded", "false");
  }
  function openSidebar() {
    $("sidebar").setAttribute("data-open", "true");
    $("sidebar").setAttribute("aria-hidden", "false");
    $("sidebar-backdrop").hidden = false;
    $("menu-btn").setAttribute("aria-expanded", "true");
    renderScopes(); renderSessions();
  }

  // ---------------------------------------------------------------------
  // source inspector
  // ---------------------------------------------------------------------
  function openSource(source) {
    if (!source) return;
    if (source.type === "belief") openWhy(source.id, source);
    else openEvidence(source.id, source.quote || null, source);
  }
  function inspectorOpen() {
    $("inspector").hidden = false;
    $("inspector-panel").focus();
  }
  function resetInspectorSubbar() {
    var subbar = $("inspector-subbar");
    if (!subbar) return null;
    // Hide first so no previous passage count/integrity flashes while the next
    // evidence request is still in flight, then drop its content entirely.
    subbar.hidden = true;
    subbar.textContent = "";
    return subbar;
  }
  function closeInspector() {
    inspectorReqSeq += 1;
    $("inspector").hidden = true;
    $("inspector-body").textContent = "";
    resetInspectorSubbar();
    state.inspectorStack = [];
    state.inspectorQuote = "";
    state.inspectorUri = "";
  }
  function pushInspector(entry) {
    state.inspectorStack.push(entry);
    if (state.inspectorStack.length > 4) state.inspectorStack.shift();
    renderInspectorBreadcrumb();
  }
  function renderInspectorBreadcrumb() {
    var body = $("inspector-body");
    if (state.inspectorStack.length < 2) return;
    var bar = el("div", "modal__section");
    var back = el("button", "btn btn--small", "← Back");
    back.type = "button";
    back.addEventListener("click", function () {
      state.inspectorStack.pop();
      var previous = state.inspectorStack[state.inspectorStack.length - 1];
      if (!previous) { closeInspector(); return; }
      if (previous.type === "belief") openWhy(previous.id, null, true);
      else openEvidence(previous.id, previous.quote, null, true, previous.noFallbackQuery);
    });
    bar.appendChild(back);
    body.insertBefore(bar, body.firstChild);
  }

  // ---- full-source document rendering -----------------------------------
  function normalizeWithMap(text) {
    var out = [];
    var map = [];
    var previousSpace = false;
    for (var i = 0; i < text.length; i += 1) {
      var ch = text.charAt(i);
      if (/\s/.test(ch)) {
        if (!previousSpace && out.length) { out.push(" "); map.push(i); }
        previousSpace = true;
        continue;
      }
      previousSpace = false;
      out.push(ch.toLowerCase());
      map.push(i);
    }
    return { text: out.join(""), map: map };
  }
  function locateQuote(content, quote) {
    var needle = String(quote || "").trim();
    if (!needle || !content) return null;
    var index = content.indexOf(needle);
    if (index >= 0) return { start: index, end: index + needle.length };
    index = content.toLowerCase().indexOf(needle.toLowerCase());
    if (index >= 0) return { start: index, end: index + needle.length };
    var hay = normalizeWithMap(content);
    var needleNormalized = needle.replace(/\s+/g, " ").trim().toLowerCase();
    if (!needleNormalized) return null;
    var at = hay.text.indexOf(needleNormalized);
    if (at < 0) return null;
    var start = hay.map[at];
    var endAt = Math.min(hay.map.length - 1, at + needleNormalized.length - 1);
    var end = hay.map[endAt] + 1;
    if (typeof start !== "number" || typeof end !== "number" || end <= start) return null;
    return { start: start, end: end };
  }
  function markInHtml(html, quote) {
    var needle = esc(String(quote || "").trim());
    if (!needle || !html) return html;
    // Split into tags and text nodes so a quote like "http" can never land
    // inside an attribute such as <a href="https://httpbin.org">.
    var parts = String(html).split(/(<[^>]+>)/g);
    var lowerNeedle = needle.toLowerCase();
    for (var i = 0; i < parts.length; i += 1) {
      if (i % 2 === 1 || parts[i].charAt(0) === "<") continue;
      var segment = parts[i];
      var index = segment.indexOf(needle);
      if (index < 0) {
        index = segment.toLowerCase().indexOf(lowerNeedle);
        if (index < 0) continue;
        needle = segment.slice(index, index + needle.length);
      }
      parts[i] = segment.slice(0, index) +
        '<mark class="source-doc__mark">' + needle + "</mark>" +
        segment.slice(index + needle.length);
      return parts.join("");
    }
    return html;
  }
  function sourceChunkNode(kind) {
    return el("div", "source-doc__chunk " + kind + " markdown-content");
  }
  function highlightedNode() {
    var node = sourceChunkNode("source-doc__highlight");
    node.setAttribute("id", "inspector-highlight");
    node.setAttribute("data-highlight", "true");
    return node;
  }
  function renderSourceDoc(detail, quote) {
    var doc = el("div", "source-doc");
    var chunks = Array.isArray(detail.chunks) ? detail.chunks : [];
    var fullContent = String(detail.fullContent || detail.content || "");
    var matchedQuote = String(detail.matchedQuote || quote || "");
    if (chunks.length > 1) {
      chunks.forEach(function (chunk) {
        var isMatch = Boolean(chunk.isMatch) || chunk.id === detail.matchedChunkId;
        var node = isMatch ? highlightedNode() : sourceChunkNode("source-doc__context");
        var html = renderMarkdown(String(chunk.content || ""), null);
        if (isMatch && matchedQuote) html = markInHtml(html, matchedQuote);
        node.innerHTML = html || "<p></p>";
        doc.appendChild(node);
      });
      return doc;
    }
    var location = locateQuote(fullContent, matchedQuote);
    if (location) {
      var before = fullContent.slice(0, location.start);
      var match = fullContent.slice(location.start, location.end);
      var after = fullContent.slice(location.end);
      if (before.trim().length) {
        var beforeNode = sourceChunkNode("source-doc__context");
        beforeNode.innerHTML = renderMarkdown(before, null);
        doc.appendChild(beforeNode);
      }
      var matchNode = highlightedNode();
      matchNode.innerHTML = renderMarkdown(match, null) || "<p></p>";
      doc.appendChild(matchNode);
      if (after.trim().length) {
        var afterNode = sourceChunkNode("source-doc__context");
        afterNode.innerHTML = renderMarkdown(after, null);
        doc.appendChild(afterNode);
      }
      return doc;
    }
    var whole = highlightedNode();
    whole.innerHTML = renderMarkdown(fullContent || String(detail.content || ""), null) || "<p></p>";
    doc.appendChild(whole);
    return doc;
  }
  function jumpToHighlight() {
    var node = $("inspector-highlight");
    if (!node && document.querySelector) node = document.querySelector("#inspector-highlight");
    if (!node) return false;
    if (typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "center" });
      return true;
    }
    return false;
  }
  function scrollToHighlight() {
    var run = function () { jumpToHighlight(); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
    setTimeout(run, 80);
  }
  function renderInspectorSubbar(detail, quote) {
    var subbar = $("inspector-subbar");
    if (!subbar) return;
    var chunkCount = Number(detail.chunkCount || (Array.isArray(detail.chunks) ? detail.chunks.length : 1) || 1);
    var matchedIndex = Number(detail.matchedChunkIndex || 0);
    state.inspectorQuote = String(detail.matchedQuote || quote || detail.matchedContent || detail.content || "");
    state.inspectorUri = String(detail.sourceUri || "");
    // Rebuild from scratch: openEvidence/closeInspector clear the subbar's text
    // so no stale passage count survives a failed or superseded navigation.
    subbar.textContent = "";
    var counter = el("span", "modal__subbar-count", "Passage " + (matchedIndex + 1) + " of " + chunkCount);
    counter.setAttribute("id", "inspector-passage");
    var integrity = el("span", "badge badge--integrity", integrityLabel(detail.integrity));
    integrity.setAttribute("id", "inspector-integrity");
    var spacer = el("span", "modal__subbar-spacer");
    var jump = el("button", "btn btn--small", "Jump to cited passage");
    jump.type = "button";
    jump.setAttribute("id", "inspector-jump-btn");
    jump.setAttribute("title", "Scroll back to the cited passage");
    jump.addEventListener("click", function () {
      if (!jumpToHighlight()) toast("The cited passage is not on screen");
    });
    var copy = el("button", "btn btn--small", "Copy quote");
    copy.type = "button";
    copy.setAttribute("id", "inspector-copy-btn");
    copy.hidden = !state.inspectorQuote;
    copy.addEventListener("click", function () {
      copyText(state.inspectorQuote || "No quote loaded", "Quote copied");
    });
    var link = el("button", "btn btn--small", "Open source");
    link.type = "button";
    link.setAttribute("id", "inspector-link-btn");
    var uri = state.inspectorUri;
    link.hidden = !isSafeHttpUrl(uri);
    link.addEventListener("click", function () {
      if (isSafeHttpUrl(uri)) window.open(uri, "_blank", "noopener");
    });
    subbar.appendChild(counter);
    subbar.appendChild(integrity);
    subbar.appendChild(spacer);
    subbar.appendChild(jump);
    subbar.appendChild(copy);
    subbar.appendChild(link);
    subbar.hidden = false;
  }
  function renderEvidenceActions(detail, content) {
    var actions = el("div", "modal__actions");
    var match = String(detail.matchedQuote || "");
    var copy = el("button", "btn btn--small", "Copy quote");
    copy.type = "button";
    copy.addEventListener("click", function () { copyText(match || content.slice(0, 400), "Quote copied"); });
    if (isSafeHttpUrl(detail.sourceUri)) {
      var open = el("button", "btn btn--small", "Open source URI");
      open.type = "button";
      open.addEventListener("click", function () {
        if (isSafeHttpUrl(detail.sourceUri)) window.open(detail.sourceUri, "_blank", "noopener");
      });
      actions.appendChild(open);
    }
    var assert = el("button", "btn btn--small", "Assert belief from this");
    assert.type = "button";
    assert.addEventListener("click", function () {
      closeInspector();
      openDrawer();
      $("evidence-content").value = content;
      $("evidence-title").value = detail.title || "";
      $("evidence-uri").value = detail.sourceUri || "";
      $("claim-quote").value = match || content.slice(0, 160);
      state.lastEvidenceId = detail.id;
      $("assert-btn").disabled = false;
      $("assert-hint").textContent = "Asserting against existing evidence " + detail.id + ".";
    });
    var forget = el("button", "btn btn--danger btn--small", "Forget this evidence");
    forget.type = "button";
    forget.addEventListener("click", function () { openForget({ kind: "evidence", id: detail.id, title: detail.title, content: content.slice(0, 200), media: Boolean(detail.media || detail.mediaShredded) }); });
    actions.appendChild(copy); actions.appendChild(assert); actions.appendChild(forget);
    return actions;
  }
  function openEvidence(id, quote, source, isBack, noFallbackQuery) {
    var body = $("inspector-body");
    var reqSeq = (inspectorReqSeq += 1);
    $("inspector-glyph").textContent = "▤";
    $("inspector-title").textContent = source && source.title ? source.title : "Evidence";
    $("inspector-sub").textContent = "EVIDENCE · " + id;
    body.textContent = "";
    // Kill the previous passage counter/URI before the next fetch starts: a
    // stale request must never paint over a newer one.
    resetInspectorSubbar();
    state.inspectorQuote = quote || "";
    state.inspectorUri = "";
    if (!isBack) pushInspector({ type: "evidence", id: id, quote: quote, noFallbackQuery: Boolean(noFallbackQuery) });
    body.appendChild(el("p", "hint", "Loading evidence…"));
    inspectorOpen();
    // A why() edge already names the passage; never replace it with an
    // unrelated chat question just because the edge carried no quote.
    var query = quote || (noFallbackQuery ? "" : state.lastQuestion || "");
    fetch("/api/evidence/" + encodeURIComponent(id) + "?q=" + encodeURIComponent(query))
      .then(function (r) { if (!r.ok) throw new Error("evidence not found"); return r.json(); })
      .then(function (detail) {
        if (reqSeq !== inspectorReqSeq) return;
        body.textContent = "";
        renderInspectorBreadcrumb();
        $("inspector-title").textContent = detail.title || "Evidence";
        $("inspector-sub").textContent = "EVIDENCE · " + integrityLabel(detail.integrity) + " · RECORDED " + new Date(detail.recordedAt).toISOString().slice(0, 10) + " · HASH " + shortHash(detail.contentHash);
        renderInspectorSubbar(detail, quote);
        var content = String(detail.content || "");

        var badges = el("div", "modal__section");
        var badgeRow = el("div", "claim__head");
        badgeRow.appendChild(el("span", "badge badge--integrity", integrityLabel(detail.integrity)));
        if (detail.standing) badgeRow.appendChild(badge(detail.standing));
        if (detail.quoteVerified) badgeRow.appendChild(el("span", "verified", "QUOTE VERIFIED ✓"));
        if (detail.status !== "active") badgeRow.appendChild(el("span", "badge", "RETRACTED"));
        badges.appendChild(badgeRow);
        body.appendChild(badges);

        var tabs = el("div", "inspector-tabs");
        var tabFull = el("button", "inspector-tab", "Full source");
        tabFull.type = "button";
        var tabProv = el("button", "inspector-tab", "Provenance & lineage");
        tabProv.type = "button";
        tabs.appendChild(tabFull);
        tabs.appendChild(tabProv);
        body.appendChild(tabs);
        var pane = el("div", "inspector-pane");
        body.appendChild(pane);

        function setTab(which) {
          tabFull.setAttribute("aria-pressed", which === "full" ? "true" : "false");
          tabProv.setAttribute("aria-pressed", which === "prov" ? "true" : "false");
          pane.textContent = "";
          if (which === "full") {
            renderEvidenceMedia(pane, detail);
            pane.appendChild(renderSourceDoc(detail, quote));
            scrollToHighlight();
          } else {
            renderProvenancePane(pane, detail, content);
          }
        }
        tabFull.addEventListener("click", function () { setTab("full"); });
        tabProv.addEventListener("click", function () { setTab("prov"); });
        setTab("full");

        body.appendChild(renderEvidenceActions(detail, content));
      })
      .catch(function (error) {
        if (reqSeq !== inspectorReqSeq) return;
        body.textContent = "";
        resetInspectorSubbar();
        renderInspectorBreadcrumb();
        body.appendChild(el("div", "notice notice--error", error.message || "Could not load evidence"));
      });
  }
  function renderEvidenceMedia(host, detail) {
    if (!detail.media) {
      // Only a record that actually carried an image earns the shred notice;
      // a plain retracted text record must not look like lost media.
      if (detail.mediaShredded) {
        var shredded = el("div", "modal__section");
        shredded.appendChild(el("div", "notice notice--warn", "MEDIA SHREDDED · no image payload remains"));
        host.appendChild(shredded);
      }
      return;
    }
    var mediaSection = el("div", "modal__section");
    mediaSection.appendChild(el("div", "eyebrow", "Image evidence"));
    var url = mediaUrl(detail.media);
    if (url) {
      var figure = el("figure", "evidence-media");
      var thumb = el("img", "evidence-thumb");
      thumb.setAttribute("src", url);
      thumb.setAttribute("alt", detail.media.caption || detail.title || "Evidence image");
      thumb.setAttribute("loading", "lazy");
      figure.appendChild(thumb);
      if (detail.media.caption) figure.appendChild(el("figcaption", "evidence-media__caption", detail.media.caption));
      mediaSection.appendChild(figure);
    } else {
      mediaSection.appendChild(el("div", "notice notice--warn", "Image payload failed strict MIME/base64 validation"));
    }
    var mediaMeta = el("div", "claim__head");
    mediaMeta.appendChild(el("span", "badge badge--integrity", String(detail.media.mimeType).toUpperCase()));
    mediaMeta.appendChild(el("span", "media-hash", "sha256 " + shortHash(detail.media.sha256)));
    mediaSection.appendChild(mediaMeta);
    host.appendChild(mediaSection);
  }
  function renderProvenancePane(host, detail, content) {
    renderEvidenceMedia(host, detail);

    var quoteSection = el("div", "modal__section");
    quoteSection.appendChild(el("div", "eyebrow", "Matched evidence · verbatim"));
    var box = el("div", "quote-box");
    var match = String(detail.matchedQuote || "");
    if (match && content.indexOf(match) >= 0) {
      var idx = content.indexOf(match);
      var before = content.slice(Math.max(0, idx - 260), idx);
      var after = content.slice(idx + match.length, idx + match.length + 260);
      box.innerHTML = (before ? '<span class="before">' + esc(before) + "</span>" : "") + "<mark>" + esc(match) + "</mark>" + (after ? '<span class="after">' + esc(after) + "</span>" : "");
    } else {
      box.textContent = content;
    }
    quoteSection.appendChild(box);
    host.appendChild(quoteSection);

    if (detail.quotes && detail.quotes.length) {
      var qSection = el("div", "modal__section");
      qSection.appendChild(el("div", "eyebrow", "Verbatim quotes"));
      detail.quotes.forEach(function (q) {
        var line = el("div", "recorded");
        line.appendChild(el("div", "recorded__id", q.claimKey + " · " + (q.verified ? "verified" : "NOT FOUND")));
        line.appendChild(el("div", null, "“" + q.quote + "”"));
        qSection.appendChild(line);
      });
      host.appendChild(qSection);
    }

    if (detail.citingBeliefs && detail.citingBeliefs.length) {
      var bSection = el("div", "modal__section");
      bSection.appendChild(el("div", "eyebrow", "Beliefs built on this evidence"));
      detail.citingBeliefs.forEach(function (belief) {
        var line = el("button", "recorded");
        line.type = "button";
        line.style.textAlign = "left";
        var top = el("div", "recorded__id", belief.claimKey);
        var mid = el("div", null, belief.content.slice(0, 180));
        var badges = el("div", "claim__head");
        badges.appendChild(badge(belief.standing));
        line.appendChild(top); line.appendChild(mid); line.appendChild(badges);
        line.addEventListener("click", function () { openWhy(belief.id); });
        bSection.appendChild(line);
      });
      host.appendChild(bSection);
    }

    if (detail.contestedAlternatives && detail.contestedAlternatives.length) {
      var claims = [];
      var seenClaims = {};
      (detail.citingBeliefs || []).forEach(function (belief) {
        if (seenClaims[belief.id]) return;
        seenClaims[belief.id] = true;
        claims.push({
          beliefId: belief.id,
          content: belief.content,
          standing: belief.standing,
          authorPrincipalId: belief.authorPrincipalId
        });
      });
      detail.contestedAlternatives.forEach(function (alternative) {
        if (seenClaims[alternative.beliefId]) return;
        seenClaims[alternative.beliefId] = true;
        claims.push(alternative);
      });
      host.appendChild(renderContested(claims));
    }
  }
  function openWhy(id, source, isBack) {
    var body = $("inspector-body");
    var reqSeq = (inspectorReqSeq += 1);
    $("inspector-glyph").textContent = "✦";
    $("inspector-title").textContent = "Belief inspector";
    $("inspector-sub").textContent = "BELIEF · " + id;
    body.textContent = "";
    resetInspectorSubbar();
    state.inspectorQuote = "";
    state.inspectorUri = "";
    if (!isBack) pushInspector({ type: "belief", id: id });
    body.appendChild(el("p", "hint", "Loading why() tree…"));
    inspectorOpen();
    // The source's own scope resolves the belief when one answer federated
    // across scopes; without it the server searches the readable scopes.
    var scopeQuery = source && source.scopeId ? "?scope=" + encodeURIComponent(source.scopeId) : "";
    fetch("/api/why/" + encodeURIComponent(id) + scopeQuery)
      .then(function (r) { if (!r.ok) throw new Error("belief not found"); return r.json(); })
      .then(function (detail) {
        if (reqSeq !== inspectorReqSeq) return;
        body.textContent = "";
        renderInspectorBreadcrumb();
        var belief = detail.belief;
        $("inspector-title").textContent = belief.claimKey;
        $("inspector-sub").textContent = "BELIEF · " + integrityLabel(belief.integrity) + " · " + (detail.depth || 1) + "-LEVEL WHY() TREE";
        var panel = el("div", "belief-panel");
        panel.appendChild(el("div", "belief-panel__content", belief.content));
        var row = el("div", "claim__head");
        row.appendChild(badge(belief.standing));
        row.appendChild(el("span", "badge badge--integrity", integrityLabel(belief.integrity)));
        panel.appendChild(row);
        var meta = el("div", "belief-panel__meta");
        meta.appendChild(el("span", null, "KIND " + String(belief.kind_).toUpperCase()));
        meta.appendChild(el("span", null, "AUTHOR " + belief.authorPrincipalId));
        if (belief.validAt) meta.appendChild(el("span", null, "VALID " + new Date(belief.validAt).toISOString().slice(0, 10)));
        meta.appendChild(el("span", null, "HASH " + shortHash(belief.contentHash || "")));
        panel.appendChild(meta);
        body.appendChild(panel);

        if (belief.citations && belief.citations.length) {
          var citeSection = el("div", "modal__section");
          citeSection.appendChild(el("div", "eyebrow", "Cited evidence · verbatim quote"));
          belief.citations.forEach(function (citation) {
            var box = el("div", "recorded");
            var top = el("div", "claim__head");
            top.appendChild(el("span", "recorded__id", citation.title));
            if (citation.quoteVerified) top.appendChild(el("span", "verified", "QUOTE VERIFIED ✓"));
            box.appendChild(top);
            var quoteText = citation.quote || citation.content.slice(0, 260);
            box.appendChild(el("div", "quote-box", quoteText));
            box.addEventListener("click", function () { openEvidence(citation.evidenceId, quoteText, null, false, true); });
            citeSection.appendChild(box);
          });
          body.appendChild(citeSection);
        }

        var whySection = el("div", "modal__section");
        whySection.appendChild(el("div", "eyebrow", "WHY THIS IS BELIEVED · derivedFrom"));
        var tree = el("div", "why-tree");
        tree.appendChild(renderWhyRoot(detail.why, detail.evidence));
        whySection.appendChild(tree);
        body.appendChild(whySection);

        if (detail.contested && detail.contested.length) {
          var sameClaim = detail.contested.filter(function (c) { return c.claimKey === belief.claimKey; });
          if (sameClaim.length) {
            body.appendChild(renderContested(sameClaim.map(function (c) {
              return { beliefId: c.id, content: c.content, standing: c.standing, authorPrincipalId: c.authorPrincipalId };
            })));
          }
        }

        var actions = el("div", "modal__actions");
        var copy = el("button", "btn btn--small", "Copy quote");
        copy.type = "button";
        copy.addEventListener("click", function () {
          var first = belief.citations && belief.citations[0];
          copyText(first ? first.content.slice(0, 400) : belief.content, "Quote copied");
        });
        var forget = el("button", "btn btn--danger btn--small", "Forget this belief");
        forget.type = "button";
        forget.addEventListener("click", function () { openForget({ kind: "belief", id: belief.id, title: belief.claimKey, content: belief.content.slice(0, 200) }); });
        actions.appendChild(copy); actions.appendChild(forget);
        if (belief.citations) {
          belief.citations.forEach(function (citation) {
            var openEv = el("button", "btn btn--small", "Evidence " + shortHash(citation.evidenceId));
            openEv.type = "button";
            openEv.addEventListener("click", function () { openEvidence(citation.evidenceId, citation.quote || citation.content.slice(0, 120), null, false, true); });
            actions.appendChild(openEv);
          });
        }
        body.appendChild(actions);
      })
      .catch(function (error) {
        if (reqSeq !== inspectorReqSeq) return;
        body.textContent = "";
        body.appendChild(el("div", "notice notice--error", error.message || "Could not load belief"));
      });
  }
  function renderWhyRoot(node, evidenceMap) {
    var wrap = el("div", "why-node");
    var row = el("div", "why-row");
    row.appendChild(el("span", "dot", ""));
    row.querySelector(".dot").setAttribute("data-standing", node.standing || "proposed");
    row.appendChild(el("span", "why-row__label", node.claimKey));
    row.appendChild(badge(node.standing));
    wrap.appendChild(row);
    if (node.derivedFrom && node.derivedFrom.length) {
      var children = el("div", "why-children");
      node.derivedFrom.forEach(function (edge) {
        if (edge.parentType === "belief") {
          var edgeRow = el("div", "why-row");
          edgeRow.setAttribute("data-edge", edge.edgeStrength || "strict");
          edgeRow.setAttribute("data-active", edge.active ? "true" : "false");
          edgeRow.appendChild(el("span", "why-row__edge", (edge.edgeStrength || "strict") + " belief"));
          if (edge.node) {
            var button = el("button", "why-row");
            button.type = "button";
            button.style.flex = "1";
            button.appendChild(el("span", "dot", ""));
            button.querySelector(".dot").setAttribute("data-standing", edge.node.standing || "proposed");
            button.appendChild(el("span", "why-row__id", shortHash(edge.parentId)));
            button.appendChild(el("span", "why-row__label", edge.node.claimKey));
            button.appendChild(badge(edge.node.standing));
            button.addEventListener("click", function () { openWhy(edge.parentId); });
            edgeRow.appendChild(button);
            children.appendChild(edgeRow);
            children.appendChild(renderWhyRoot(edge.node, evidenceMap));
          } else {
            edgeRow.appendChild(el("span", "why-row__label", shortHash(edge.parentId)));
            children.appendChild(edgeRow);
          }
        } else {
          var item = evidenceMap[edge.parentId] || { title: "Evidence", content: "", contentHash: "" };
          var evRow = el("button", "why-row");
          evRow.type = "button";
          evRow.setAttribute("data-edge", edge.edgeStrength || "strict");
          evRow.setAttribute("data-active", edge.active ? "true" : "false");
          evRow.appendChild(el("span", "why-row__id", shortHash(edge.parentId)));
          evRow.appendChild(el("span", "why-row__label", item.title || item.sourceUri || "Evidence"));
          if (edge.evidence && edge.evidence.quoteVerified) evRow.appendChild(el("span", "verified", "VERIFIED"));
          evRow.addEventListener("click", function () { openEvidence(edge.parentId, item.content || "", null, false, true); });
          children.appendChild(evRow);
        }
      });
      wrap.appendChild(children);
    }
    return wrap;
  }
  function renderContested(items) {
    var section = el("div", "modal__section");
    var head = el("div", "eyebrow");
    head.appendChild(document.createTextNode("Contested · both sides visible"));
    head.style.color = "var(--warning)";
    section.appendChild(head);
    var panel = el("div", "contested-panel");
    items.forEach(function (item) {
      var claim = el("div", "claim");
      var cHead = el("div", "claim__head");
      cHead.appendChild(badge(item.standing || "contested"));
      claim.appendChild(cHead);
      claim.appendChild(el("div", null, item.content));
      claim.appendChild(el("div", "claim__author", item.authorPrincipalId || "unknown author"));
      panel.appendChild(claim);
    });
    section.appendChild(panel);
    return section;
  }

  // ---------------------------------------------------------------------
  // evidence drawer
  // ---------------------------------------------------------------------
  function openDrawer() {
    $("drawer").setAttribute("data-open", "true");
    $("drawer").setAttribute("aria-hidden", "false");
    $("drawer-backdrop").hidden = false;
    $("evidence-title").focus();
  }
  function closeDrawer() {
    $("drawer").setAttribute("data-open", "false");
    $("drawer").setAttribute("aria-hidden", "true");
    $("drawer-backdrop").hidden = true;
  }
  function renderRecorded(evidence) {
    var box = el("div", "recorded");
    box.appendChild(el("div", "recorded__id", "RECORDED · " + evidence.id));
    box.appendChild(el("div", null, evidence.title + " · " + evidence.chars + " chars · " + shortHash(evidence.contentHash)));
    box.appendChild(el("div", "recorded__id", evidence.sourceUri || "no source URI"));
    if (evidence.media) {
      box.appendChild(el("div", "recorded__id", "MEDIA · " + String(evidence.media.mimeType).toUpperCase() + " · " + Math.round((evidence.media.bytes || 0) / 1024) + " KB · sha256 " + shortHash(evidence.media.sha256)));
    }
    $("drawer-results").textContent = "";
    $("drawer-results").appendChild(box);
  }
  function renderMediaPreview() {
    var host = $("evidence-image-preview");
    if (!host) return;
    host.textContent = "";
    var media = state.pendingMedia;
    if (!media) { host.hidden = true; return; }
    host.hidden = false;
    var url = mediaUrl(media);
    if (!url) { host.appendChild(el("div", "notice notice--warn", "Unsupported image payload")); return; }
    var figure = el("figure", "evidence-media");
    var thumb = el("img", "evidence-thumb evidence-thumb--small");
    thumb.setAttribute("src", url);
    thumb.setAttribute("alt", media.name || media.mimeType);
    figure.appendChild(thumb);
    figure.appendChild(el("figcaption", "evidence-media__caption", media.name || media.mimeType));
    host.appendChild(figure);
    var row = el("div", "claim__head");
    row.appendChild(el("span", "badge badge--integrity", String(media.mimeType).toUpperCase()));
    row.appendChild(el("span", "media-hash", Math.round((media.bytes || 0) / 1024) + " KB"));
    var remove = el("button", "btn btn--small btn--danger", "Remove image");
    remove.type = "button";
    remove.addEventListener("click", function () { clearPendingMedia(); });
    row.appendChild(remove);
    host.appendChild(row);
  }
  function clearPendingMedia() {
    state.pendingMedia = null;
    var input = $("evidence-image");
    if (input) input.value = "";
    renderMediaPreview();
  }
  function acceptImageFile(file) {
    if (!file) return;
    if (!SAFE_MEDIA.test(String(file.type || ""))) { toast("Use a PNG, JPEG or WebP image"); return; }
    if (file.size > 1250000) { toast("Image too large (max 1.25 MB)"); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var result = String(reader.result || "");
      var comma = result.indexOf(",");
      if (comma < 0) { toast("Could not read image"); return; }
      var dataBase64 = result.slice(comma + 1);
      if (!BASE64.test(dataBase64)) { toast("Unsupported image encoding"); return; }
      state.pendingMedia = { mimeType: file.type, dataBase64: dataBase64, bytes: file.size, name: file.name };
      if (!$("evidence-title").value) $("evidence-title").value = file.name;
      renderMediaPreview();
      toast("Image attached · " + file.type);
    };
    reader.onerror = function () { toast("Could not read image"); };
    reader.readAsDataURL(file);
  }
  function bindDrawer() {
    $("evidence-open").addEventListener("click", openDrawer);
    $("drawer-close").addEventListener("click", closeDrawer);
    $("drawer-backdrop").addEventListener("click", closeDrawer);
    $("evidence-image").addEventListener("change", function (event) {
      var file = event.target.files && event.target.files[0];
      acceptImageFile(file);
    });
    var drop = $("evidence-content");
    ["dragover", "drop"].forEach(function (name) {
      drop.addEventListener(name, function (event) {
        event.preventDefault();
        if (name !== "drop" || !event.dataTransfer || !event.dataTransfer.files.length) return;
        var file = event.dataTransfer.files[0];
        if (SAFE_MEDIA.test(String(file.type || ""))) { acceptImageFile(file); return; }
        $("evidence-title").value = file.name;
        var reader = new FileReader();
        reader.onload = function () { $("evidence-content").value = String(reader.result || ""); };
        reader.readAsText(file);
      });
    });
    $("evidence-form").addEventListener("submit", function (event) {
      event.preventDefault();
      var content = $("evidence-content").value;
      var caption = $("evidence-caption").value.trim();
      var media = state.pendingMedia;
      if (content.trim().length < 8 && media) {
        content = caption || ("Image evidence: " + (media.name || media.mimeType));
      }
      if (content.trim().length < 8) { toast("Paste at least 8 characters or attach an image"); return; }
      var button = $("record-btn");
      button.disabled = true;
      var payload = {
        scopeId: concreteWriteScopeId(),
        title: $("evidence-title").value || (media ? "Image evidence" : "Pasted evidence"),
        sourceUri: $("evidence-uri").value || undefined,
        content: content,
        sourceClass: "document",
        integrity: "machine_captured"
      };
      if (media) {
        payload.media = { mimeType: media.mimeType, dataBase64: media.dataBase64, caption: caption || undefined };
      }
      fetch("/api/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json().then(function (body) { return { ok: r.ok, body: body }; }); })
        .then(function (result) {
          button.disabled = false;
          if (!result.ok) throw new Error((result.body.error && result.body.error.message) || "Record failed");
          state.lastEvidenceId = result.body.evidence.id;
          state.lastEvidenceTitle = result.body.evidence.title;
          renderRecorded(result.body.evidence);
          $("claim-quote").value = content.trim().slice(0, 160);
          $("assert-btn").disabled = false;
          $("assert-hint").textContent = "Evidence " + result.body.evidence.id + " is live in " + result.body.evidence.scopeId + ". Assert a claim against it below.";
          clearPendingMedia();
          $("evidence-caption").value = "";
          refreshScopes(false);
          toast("Evidence recorded");
        })
        .catch(function (error) { button.disabled = false; toast(error.message || "Record failed"); });
    });
    $("assert-form").addEventListener("submit", function (event) {
      event.preventDefault();
      if (!state.lastEvidenceId) { toast("Record evidence first"); return; }
      var claimKey = $("claim-key").value.trim();
      var content = $("claim-content").value.trim();
      var quote = $("claim-quote").value.trim();
      if (!claimKey || !content) { toast("Claim key and content are required"); return; }
      var button = $("assert-btn");
      button.disabled = true;
      fetch("/api/assert", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scopeId: concreteWriteScopeId(),
          kind: "fact",
          claimKey: claimKey,
          content: content,
          derivedFrom: [state.lastEvidenceId],
          quotes: quote ? [quote] : [],
          title: state.lastEvidenceTitle || claimKey
        })
      }).then(function (r) { return r.json().then(function (body) { return { ok: r.ok, body: body }; }); })
        .then(function (result) {
          button.disabled = false;
          if (!result.ok) {
            var error = result.body.error || {};
            throw new Error((error.code ? error.code + ": " : "") + (error.message || "Assert failed"));
          }
          var box = el("div", "recorded");
          box.appendChild(el("div", "recorded__id", "ASSERTED · " + result.body.belief.id));
          box.appendChild(el("div", null, result.body.belief.content));
          var row = el("div", "claim__head");
          row.appendChild(badge(result.body.belief.standing));
          if (result.body.belief.quoteVerified) row.appendChild(el("span", "verified", "QUOTE VERIFIED ✓"));
          box.appendChild(row);
          $("drawer-results").appendChild(box);
          $("assert-hint").textContent = "Quote verified verbatim against " + state.lastEvidenceId + ".";
          refreshScopes(false);
          toast("Belief asserted");
        })
        .catch(function (error) { button.disabled = false; $("assert-hint").textContent = error.message || "Assert failed"; toast(error.message || "Assert failed"); });
    });
  }

  // ---------------------------------------------------------------------
  // forget flow
  // ---------------------------------------------------------------------
  function openForget(target) {
    state.forgetTarget = target;
    state.forgetReceipt = null;
    $("forget-dialog").hidden = false;
    $("forget-receipt").textContent = "";
    $("forget-confirm").disabled = false;
    $("forget-confirm").textContent = "Forget & crypto-shred";
    var body = $("forget-body");
    body.textContent = "";
    var intro = el("p", null, "This is signed, cascading and irreversible. Cortex will:");
    body.appendChild(intro);
    var list = el("ul");
    list.appendChild(el("li", null, "tombstone the value and the claim key;"));
    list.appendChild(el("li", null, "wipe the AES-256-GCM payload key (crypto-shred) for the evidence;"));
    list.appendChild(el("li", null, "retract every belief that derives only from it, and create rebuild work orders."));
    body.appendChild(list);
    var card = el("div", "recorded");
    card.appendChild(el("div", "recorded__id", target.kind.toUpperCase() + " · " + target.id));
    card.appendChild(el("div", null, target.title || ""));
    card.appendChild(el("div", "recorded__id", target.content || ""));
    body.appendChild(card);
    body.appendChild(el("p", "hint", "After this, asking the same question must return nothing_known."));
    $("forget-confirm").focus();
  }
  function closeForget() {
    $("forget-dialog").hidden = true;
    state.forgetTarget = null;
  }
  function confirmForget() {
    var target = state.forgetTarget;
    if (!target) return;
    var button = $("forget-confirm");
    button.disabled = true;
    button.textContent = "Shredding…";
    var payload = { cryptoShred: true, reason: "demo: forget & crypto-shred" };
    if (target.kind === "evidence") payload.evidenceId = target.id;
    else payload.beliefId = target.id;
    fetch("/api/forget", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json().then(function (body) { return { ok: r.ok, body: body }; }); })
      .then(function (result) {
        if (!result.ok) throw new Error((result.body.error && result.body.error.message) || "Forget failed");
        var receipt = result.body.receipt || result.body;
        state.forgetReceipt = receipt;
        renderReceipt(receipt, target);
        closeInspector();
        button.textContent = "Close";
        button.disabled = false;
        button.onclick = function () { button.onclick = null; closeForget(); };
        refreshScopes(false);
        toast("Crypto-shred receipt ready");
      })
      .catch(function (error) {
        button.disabled = false;
        button.textContent = "Retry";
        var body = $("forget-body");
        body.appendChild(el("div", "notice notice--error", error.message || "Forget failed"));
      });
  }
  function renderReceipt(receipt, target) {
    var host = $("forget-receipt");
    host.textContent = "";
    var box = el("div", "receipt");
    var head = el("div", "claim__head");
    head.appendChild(el("span", "verified", receipt.cryptoShredded ? "cryptoShredded ✓" : "retracted"));
    box.appendChild(head);
    box.appendChild(el("div", "receipt__line", "SCOPE " + receipt.scopeId));
    box.appendChild(el("div", "receipt__line", "TOMBSTONE " + (receipt.tombstoneId || (receipt.tombstoneIds || [])[0] || "—")));
    box.appendChild(el("div", "receipt__line", "RETRACTED EVIDENCE " + (receipt.retractedEvidenceIds || []).length + " · BELIEFS " + (receipt.retractedBeliefIds || []).length));
    if ((receipt.survivingIndependentIds || []).length) {
      box.appendChild(el("div", "receipt__line", "SURVIVED " + (receipt.survivingIndependentIds || []).length + " independent id(s)"));
    } else {
      box.appendChild(el("div", "receipt__line", "SURVIVED 0 independent id(s)"));
    }
    if ((receipt.rebuildWorkOrderIds || []).length) {
      box.appendChild(el("div", "receipt__line", "WORK ORDERS " + (receipt.rebuildWorkOrderIds || []).length));
    } else {
      box.appendChild(el("div", "receipt__line", "WORK ORDERS 0"));
    }
    box.appendChild(el("div", "receipt__line", "AUDIT HASH " + (receipt.auditHash || "")));
    if (target && target.media) {
      var shredLine = el("div", "receipt__line", "MEDIA · verifying shred…");
      box.appendChild(shredLine);
      fetch("/api/evidence/" + encodeURIComponent(target.id))
        .then(function (r) { return r.json(); })
        .then(function (detail) {
          shredLine.textContent = detail && detail.media
            ? "MEDIA · STILL PRESENT"
            : "MEDIA · SHREDDED ✓ · no payload remains";
        })
        .catch(function () { shredLine.textContent = "MEDIA · verification unavailable"; });
    }
    host.appendChild(box);
    var follow = el("button", "btn btn--full btn--small", "Ask the follow-up question");
    follow.type = "button";
    follow.style.marginTop = "8px";
    follow.addEventListener("click", function () {
      closeForget();
      var question = target && target.title && /token/i.test(target.title)
        ? "What is our legacy 90-day API token rotation policy?"
        : "What do we now know about " + (target && target.title ? target.title : "this topic") + "?";
      send(question);
    });
    host.appendChild(follow);
  }

  // ---------------------------------------------------------------------
  // bi-temporal as-of pin (sidebar picker + composer badge)
  // ---------------------------------------------------------------------
  function updateAsOfPin() {
    var badge = $("asof-badge");
    var value = $("asof-badge-value");
    var input = $("asof-input");
    if (state.asOf) {
      if (badge) badge.hidden = false;
      if (value) value.textContent = state.asOfIso;
      if (input) input.value = state.asOfIso;
    } else {
      if (badge) badge.hidden = true;
      if (value) value.textContent = "";
    }
  }
  function setAsOf(ms, iso) {
    state.asOf = ms;
    state.asOfIso = ms ? (iso || shortDate(ms)) : "";
    var input = $("asof-input");
    if (input) input.value = state.asOfIso;
    updateAsOfPin();
  }
  function clearAsOf() {
    setAsOf(null, "");
    toast("Bi-temporal pin cleared");
  }
  function applyAsOf() {
    var input = $("asof-input");
    var value = ((input && input.value) || "").trim();
    if (!value) { clearAsOf(); return; }
    var ms = Date.parse(value + "T12:00:00.000Z");
    if (!Number.isFinite(ms)) { toast("Pick a valid date"); return; }
    setAsOf(ms, value);
    toast("Bi-temporal recall pinned to " + value);
    closeSidebar();
  }

  // ---------------------------------------------------------------------
  // live scope graph drawer
  // ---------------------------------------------------------------------
  function openGraph() {
    // The trigger lives in the sidebar: close the drawer before the graph
    // overlay so the two panels never stack.
    closeSidebar();
    $("graph-drawer").setAttribute("data-open", "true");
    $("graph-drawer").setAttribute("aria-hidden", "false");
    $("graph-backdrop").hidden = false;
    $("graph-btn").setAttribute("aria-expanded", "true");
    $("graph-close").focus();
    loadGraph();
  }
  function closeGraph() {
    $("graph-drawer").setAttribute("data-open", "false");
    $("graph-drawer").setAttribute("aria-hidden", "true");
    $("graph-backdrop").hidden = true;
    $("graph-btn").setAttribute("aria-expanded", "false");
  }
  function loadGraph() {
    var body = $("graph-body");
    body.textContent = "";
    body.appendChild(el("p", "hint", "Reading graphInspect() and detectCommunities()…"));
    fetch("/api/graph?scope=" + encodeURIComponent(state.scopeId))
      .then(function (r) { if (!r.ok) throw new Error("graph scope not found"); return r.json(); })
      .then(function (graph) { state.graph = graph; renderGraph(graph); })
      .catch(function (error) {
        body.textContent = "";
        body.appendChild(el("div", "notice notice--error", error.message || "Could not load the scope graph"));
      });
  }
  function graphSection(title, count) {
    var section = el("div", "modal__section");
    var head = el("div", "eyebrow", title + (count !== undefined ? " · " + count : ""));
    section.appendChild(head);
    return section;
  }
  function renderGraph(graph) {
    var body = $("graph-body");
    body.textContent = "";
    var scope = graph.scope || {};
    $("graph-title").textContent = (scope.name || "Scope") + " · graph";

    var audit = graph.audit || {};
    var auditSkipped = audit.skipped === true;
    var auditOk = audit.ok === true;
    var auditCard = el("div", "graph-audit");
    var auditHead = el("div", "claim__head");
    var auditDot = el("span", "dot");
    auditDot.setAttribute("data-standing", auditSkipped ? "proposed" : auditOk ? "accepted" : "retracted");
    auditHead.appendChild(auditDot);
    auditHead.appendChild(el("span", "eyebrow", "OFFLINE ED25519 AUDIT CHAIN"));
    if (auditSkipped) {
      // An All-scopes view has no single chain: never say "CHAIN VERIFIED".
      auditHead.appendChild(el("span", "badge", "MULTI-SCOPE · PICK ONE SCOPE TO VERIFY"));
    } else if (auditOk) {
      auditHead.appendChild(el("span", "verified", "CHAIN VERIFIED"));
    } else {
      var broken = el("span", "badge", "CHAIN BROKEN");
      broken.setAttribute("data-standing", "retracted");
      auditHead.appendChild(broken);
    }
    auditCard.appendChild(auditHead);
    auditCard.appendChild(el("div", "graph-audit__meta", auditSkipped
      ? "verification skipped · audit " + (audit.auditEntries || 0) + " · evidence " + (audit.evidenceChecked || 0) + " · beliefs " + (audit.beliefChecked || 0) + " · tombstones " + (audit.tombstoneChecked || 0)
      : "audit " + (audit.auditEntries || 0) + " · evidence " + (audit.evidenceChecked || 0) + " · beliefs " + (audit.beliefChecked || 0) + " · tombstones " + (audit.tombstoneChecked || 0)));
    if (!auditSkipped) {
      auditCard.appendChild(el("div", "media-hash", "head " + shortHash(audit.headHash || "")));
    }
    if (audit.failures && audit.failures.length) {
      auditCard.appendChild(el("div", "notice notice--error", audit.failures.join(" · ")));
    }
    body.appendChild(auditCard);

    var stats = graph.stats || {};
    var strip = el("div", "graph-stats");
    [["evidence", stats.evidence], ["beliefs", stats.beliefs], ["entities", stats.entities], ["relations", stats.relations], ["derivations", stats.derivations]].forEach(function (entry) {
      var cell = el("div", "graph-stat");
      cell.appendChild(el("div", "graph-stat__value", String(entry[1] || 0)));
      cell.appendChild(el("div", "graph-stat__label", entry[0]));
      strip.appendChild(cell);
    });
    body.appendChild(strip);

    var entities = graph.entities || [];
    var entitySection = graphSection("Entities", entities.length);
    if (entities.length) {
      var chips = el("div", "graph-chips");
      entities.forEach(function (entity) {
        var chip = el("span", "graph-chip");
        chip.appendChild(el("span", "graph-chip__name", entity.name));
        if (entity.kind) chip.appendChild(el("span", "graph-chip__kind", entity.kind));
        chips.appendChild(chip);
      });
      entitySection.appendChild(chips);
    } else {
      entitySection.appendChild(el("p", "hint", "No curated entities in this scope yet."));
    }
    body.appendChild(entitySection);

    var communities = graph.communities || [];
    var communitySection = graphSection("Communities", communities.length);
    if (communities.length) {
      var list = el("div", "graph-communities");
      communities.forEach(function (community) {
        var card = el("div", "graph-community");
        var head = el("div", "graph-community__head");
        head.appendChild(el("span", "graph-community__label", community.label || community.id));
        head.appendChild(el("span", "badge badge--integrity", "SIZE " + community.size));
        head.appendChild(el("span", "media-hash", "cohesion " + Math.round((community.cohesion || 0) * 100) + "%"));
        card.appendChild(head);
        card.appendChild(el("div", "graph-community__entities", (community.entityNames || []).join(" · ")));
        card.appendChild(el("div", "media-hash", (community.evidenceIds || []).length + " linked evidence id(s)"));
        list.appendChild(card);
      });
      communitySection.appendChild(list);
    } else {
      communitySection.appendChild(el("p", "hint", "No communities detected — the graph is still too sparse."));
    }
    body.appendChild(communitySection);

    var contested = graph.contested || [];
    var contestedSection = graphSection("Contested beliefs", contested.length);
    if (contested.length) {
      contested.forEach(function (belief) {
        var button = el("button", "graph-claim");
        button.type = "button";
        var head = el("div", "claim__head");
        head.appendChild(badge(belief.standing || "contested"));
        head.appendChild(el("span", "recorded__id", belief.claimKey));
        button.appendChild(head);
        button.appendChild(el("div", "graph-claim__content", belief.content));
        button.appendChild(el("div", "claim__author", belief.authorPrincipalId || "unknown author"));
        button.addEventListener("click", function () {
          closeGraph();
          openWhy(belief.id, belief);
        });
        contestedSection.appendChild(button);
      });
    } else {
      contestedSection.appendChild(el("p", "hint", "No contested beliefs in this scope — consensus is unbroken."));
    }
    body.appendChild(contestedSection);
  }

  // ---------------------------------------------------------------------
  // bindings
  // ---------------------------------------------------------------------
  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch (err) { /* ignore */ }
    $("theme-toggle").setAttribute("aria-label", theme === "dark" ? "Switch to light theme" : "Switch to dark theme");
  }
  function bind() {
    $("menu-btn").addEventListener("click", openSidebar);
    $("sidebar-close").addEventListener("click", closeSidebar);
    $("sidebar-backdrop").addEventListener("click", closeSidebar);
    $("header-scope").addEventListener("click", openSidebar);
    $("new-chat-btn").addEventListener("click", newChat);
    $("sidebar-new-chat").addEventListener("click", newChat);
    $("session-search").addEventListener("input", renderSessions);
    $("graph-btn").addEventListener("click", openGraph);
    $("graph-close").addEventListener("click", closeGraph);
    $("graph-backdrop").addEventListener("click", closeGraph);
    $("asof-apply").addEventListener("click", applyAsOf);
    $("asof-clear").addEventListener("click", clearAsOf);
    $("asof-badge-clear").addEventListener("click", clearAsOf);
    $("asof-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter") { event.preventDefault(); applyAsOf(); }
    });
    $("theme-toggle").addEventListener("click", function () { applyTheme(state.theme === "dark" ? "light" : "dark"); });
    $("reset-seed").addEventListener("click", function () {
      var button = $("reset-seed");
      button.disabled = true;
      fetch("/api/reset", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
        .then(function (r) { return r.json(); })
        .then(function () {
          button.disabled = false;
          state.sessions = [];
          state.activeId = null;
          state.presetId = "cortex";
          state.scopeId = CFG.defaultScopeId || "scope:acme-eng";
          saveSessions();
          refreshScopes(false);
          renderAll(); renderSessions();
          newChat();
          toast("Demo seed reset");
        })
        .catch(function () { button.disabled = false; toast("Reset failed"); });
    });
    $("composer").addEventListener("submit", function (event) {
      event.preventDefault();
      send($("composer-input").value);
    });
    $("composer-input").addEventListener("input", updateComposerState);
    $("composer-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send($("composer-input").value); }
    });
    $("stop-btn").addEventListener("click", function () {
      if (state.streaming) state.streaming.controller.abort();
    });
    $("mode-chat").addEventListener("click", function () { state.askMode = "chat"; setModePills(); });
    $("mode-deep").addEventListener("click", function () { state.askMode = "deep"; setModePills(); });
    $("inspector-close").addEventListener("click", closeInspector);
    $("inspector-jump-btn").addEventListener("click", function () {
      if (!jumpToHighlight()) toast("The cited passage is not on screen");
    });
    $("inspector-copy-btn").addEventListener("click", function () {
      copyText(state.inspectorQuote || "No quote loaded", "Quote copied");
    });
    $("inspector-link-btn").addEventListener("click", function () {
      if (isSafeHttpUrl(state.inspectorUri)) window.open(state.inspectorUri, "_blank", "noopener");
    });
    $("inspector").addEventListener("click", function (event) { if (event.target === $("inspector")) closeInspector(); });
    $("forget-cancel").addEventListener("click", closeForget);
    $("forget-confirm").addEventListener("click", confirmForget);
    $("forget-dialog").addEventListener("click", function (event) { if (event.target === $("forget-dialog")) closeForget(); });
    bindDrawer();
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape") return;
      if (!$("forget-dialog").hidden) { closeForget(); return; }
      if ($("inspector").hidden === false) { closeInspector(); return; }
      if ($("graph-drawer").getAttribute("data-open") === "true") { closeGraph(); return; }
      if ($("drawer").getAttribute("data-open") === "true") { closeDrawer(); return; }
      if ($("sidebar").getAttribute("data-open") === "true") closeSidebar();
    });
    document.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var cite = target.closest("[data-cite]");
      if (cite) {
        var session = activeSession();
        var index = Number(cite.getAttribute("data-cite"));
        var message = null;
        // Resolve inside the answer that carries the badge, so [1] in an
        // earlier turn opens THAT turn's source — not the newest answer's.
        // If the badge is inside a known message, never fall back to another
        // turn's sources: an orphan [1] must stay dead, not open someone else.
        var holder = cite.closest && cite.closest("[data-msg-index]");
        var heldByMessage = false;
        if (session && holder) {
          heldByMessage = true;
          var msgIndex = Number(holder.getAttribute("data-msg-index"));
          var candidate = session.messages[msgIndex];
          if (candidate && candidate.role === "assistant") message = candidate;
        }
        if (!message && session && !heldByMessage) {
          for (var i = session.messages.length - 1; i >= 0; i -= 1) {
            if (session.messages[i].role === "assistant" && session.messages[i].sources && session.messages[i].sources.length) { message = session.messages[i]; break; }
          }
        }
        if (message) {
          var source = null;
          (message.sources || []).forEach(function (s) { if (Number(s.index) === index) source = s; });
          if (source) { openSource(source); return; }
        }
        toast("Source " + index + " is not in this answer");
      }
    });
  }
  function setModePills() {
    $("mode-chat").setAttribute("aria-pressed", state.askMode === "chat" ? "true" : "false");
    $("mode-deep").setAttribute("aria-pressed", state.askMode === "deep" ? "true" : "false");
  }

  // ---------------------------------------------------------------------
  // boot
  // ---------------------------------------------------------------------
  loadSessions();
  try {
    var savedTheme = localStorage.getItem(THEME_KEY);
    applyTheme(savedTheme === "light" ? "light" : "dark");
  } catch (err) { applyTheme("dark"); }
  var boot = new URL(window.location.href).searchParams.get("chat");
  if (boot && state.sessions.some(function (s) { return s.id === boot; })) state.activeId = boot;
  else if (state.sessions.length) state.activeId = state.sessions[0].id;
  var bootSession = activeSession();
  if (bootSession && bootSession.scopeId) state.scopeId = bootSession.scopeId;
  bind();
  setModePills();
  updateAsOfPin();
  state.scopes = withAllScopes(state.scopes, state.allScopes);
  renderScopes();
  renderScopeLabels();
  renderSessions();
  renderAll();
  updateComposerState();
  refreshScopes(false);

  // Hermetic test hooks: only when the harness opts in before evaluating the
  // client (the shipped document never sets this flag).
  if (typeof window !== "undefined" && window.__CORTEX_CHAT_HOOKS__) {
    window.CortexChatTest = {
      state: state,
      renderMarkdown: renderMarkdown,
      renderAll: renderAll,
      openEvidence: openEvidence,
      openSource: openSource,
      jumpToHighlight: jumpToHighlight,
      renderSourceDoc: renderSourceDoc,
      renderEvidenceActions: renderEvidenceActions,
      renderEvidenceMedia: renderEvidenceMedia,
      markInHtml: markInHtml,
      isSafeHttpUrl: isSafeHttpUrl,
      concreteWriteScopeId: concreteWriteScopeId
    };
  }
})();
`;
