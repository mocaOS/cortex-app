/** Client runtime, part 10: maintained Questions & Readiness subview. */

export const CLIENT_QUESTIONS = `
  var QUESTIONS_POLL_MS = 3000;
  var questionsReady = false;
  var questionsState = {
    scope: '',
    list: [],
    readiness: null,
    slug: '',
    view: null,
    preview: null,
    previewArmed: false,
    selectedSection: '',
    busy: false,
    pollTimer: 0,
    seq: 0
  };

  function questionScope() {
    var concrete = concreteScope(scopeValue());
    return concrete || '';
  }

  function questionsStatus(text, state, focus) {
    var node = $('questions-status');
    if (!node) return;
    clear(node);
    node.textContent = String(text || '');
    node.setAttribute('data-state', String(state || 'idle'));
    if (focus) {
      try { node.focus(); } catch (err) {}
    }
  }

  function questionsIsStale(gen) {
    return gen !== currentClientGeneration();
  }

  function questionFormatMs(value) {
    if (value === null || value === undefined || String(value).length === 0) return '—';
    var number = Number(value);
    if (!isFinite(number)) return '—';
    if (number < 1000) return Math.round(number) + 'ms';
    if (number < 60000) return (number / 1000).toFixed(1) + 's';
    return (number / 60000).toFixed(1) + 'm';
  }

  function questionErrorText(err) {
    var code = err && err.data && err.data.code ? String(err.data.code) : '';
    var message = err && err.message ? String(err.message) : String(err || 'request failed');
    return code ? code + ': ' + message : message;
  }

  function questionsSetApplyEnabled(enabled) {
    var btn = $('questions-apply-btn');
    if (!btn) return;
    btn.disabled = !enabled;
    btn.setAttribute('data-requires-write', 'true');
    btn.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  }

  function renderQuestionsReadiness(readiness) {
    var stateNode = $('questions-readiness-state');
    var detailsNode = $('questions-readiness-details');
    var reasonsNode = $('questions-readiness-reasons');
    var data = readiness && typeof readiness === 'object' ? readiness : { state: 'unknown' };
    var state = data.state ? String(data.state) : 'unknown';
    if (stateNode) {
      stateNode.textContent = state;
      stateNode.setAttribute('data-state', state);
    }
    if (detailsNode) {
      clear(detailsNode);
      var rows = [
        ['Ready', data.ready === undefined ? '—' : String(data.ready)],
        ['Queued jobs', data.queuedJobs === null || data.queuedJobs === undefined ? '—' : String(data.queuedJobs)],
        ['Dirty sections', data.dirtySections === null || data.dirtySections === undefined ? '—' : String(data.dirtySections)],
        ['Terminal failures', data.terminalFailures === null || data.terminalFailures === undefined ? '—' : String(data.terminalFailures)],
        ['Expired claims', data.expiredClaims === null || data.expiredClaims === undefined ? '—' : String(data.expiredClaims)],
        ['Oldest queued age', questionFormatMs(data.oldestQueuedAgeMs)],
        ['Last successful drain', questionFormatMs(data.lastSuccessfulDrainMs)],
        ['Next retry', questionFormatMs(data.nextRetryAtMs)]
      ];
      rows.forEach(function (row) {
        var line = el('div', 'kv-row');
        line.appendChild(el('span', 'kv-key', row[0]));
        line.appendChild(el('span', 'kv-value mono', row[1]));
        detailsNode.appendChild(line);
      });
    }
    if (reasonsNode) {
      clear(reasonsNode);
      var reasons = Array.isArray(data.reasons) ? data.reasons : [];
      reasonsNode.textContent = reasons.length > 0 ? reasons.join(', ') : '';
    }
    questionsState.readiness = data;
  }

  function renderQuestionsList() {
    var list = $('questions-list');
    if (!list) return;
    clear(list);
    if (questionsState.list.length === 0) {
      list.appendChild(el('p', 'small muted', 'No maintained questions in this scope.'));
      return;
    }
    questionsState.list.forEach(function (entry) {
      var button = el('button', 'btn btn--small' + (entry.slug === questionsState.slug ? ' is-active' : ''), (entry.title || entry.slug) + ' · ' + entry.slug);
      button.type = 'button';
      button.setAttribute('data-question-slug', entry.slug);
      button.setAttribute('aria-pressed', entry.slug === questionsState.slug ? 'true' : 'false');
      list.appendChild(button);
    });
  }

  function renderQuestionDetail(data) {
    var q = data && data.question ? data.question : data;
    var slug = questionsState.slug;
    var titleNode = $('questions-detail-title');
    var scopeNode = $('questions-detail-scope');
    var revisionNode = $('questions-detail-revision');
    var previewNode = $('questions-detail-preview-revision');
    var statusNode = $('questions-detail-status');
    var sectionsNode = $('questions-sections');
    var citationsNode = $('questions-citations');
    var dirtyNode = $('questions-dirty-list');
    if (titleNode) titleNode.textContent = (q && q.title) || slug;
    if (scopeNode) scopeNode.textContent = questionsState.scope || (data && data.scopeId) || '—';
    if (revisionNode) revisionNode.textContent = (data && data.revision) || (q && q.revision) || '—';
    if (previewNode) previewNode.textContent = data && data.preview && data.preview.revision ? String(data.preview.revision) : '—';
    if (statusNode) statusNode.textContent = questionsState.preview && questionsState.preview.changed ? 'preview pending' : 'current';
    if (sectionsNode) {
      clear(sectionsNode);
      var sections = q && Array.isArray(q.sections) ? q.sections : [];
      sections.forEach(function (section) {
        var item = el('article', 'question-section');
        item.setAttribute('data-section-key', section.sectionKey);
        item.setAttribute('data-status', section.status || 'unknown');
        if (section.sectionKey === questionsState.selectedSection) item.setAttribute('data-selected', 'true');
        var head = el('h4', null, (section.heading || section.sectionKey) + ' · ' + (section.status || 'unknown'));
        item.appendChild(head);
        item.appendChild(el('p', null, section.text || '—'));
        item.tabIndex = 0;
        item.addEventListener('click', function () {
          questionsState.selectedSection = section.sectionKey;
          var current = $('questions-sections');
          if (current) {
            Array.prototype.forEach.call(current.querySelectorAll('[data-section-key]'), function (node) {
              node.setAttribute('data-selected', node.getAttribute('data-section-key') === questionsState.selectedSection ? 'true' : 'false');
            });
          }
        });
        sectionsNode.appendChild(item);
      });
    }
    if (citationsNode) {
      clear(citationsNode);
      var seen = {};
      (q && Array.isArray(q.sections) ? q.sections : []).forEach(function (section) {
        (Array.isArray(section.supportIds) ? section.supportIds : []).forEach(function (id) {
          if (!id || seen[id]) return;
          seen[id] = true;
          var link = el('a', 'citation-link', String(id));
          link.setAttribute('href', '/ui/review?view=open_evidence&selected=' + enc(id));
          citationsNode.appendChild(link);
        });
      });
    }
    if (dirtyNode) {
      clear(dirtyNode);
      var changed = questionsState.preview && Array.isArray(questionsState.preview.changed) ? questionsState.preview.changed : [];
      changed.forEach(function (key) {
        var li = el('li', null, key);
        li.setAttribute('data-section-key', key);
        dirtyNode.appendChild(li);
      });
      var region = $('questions-dirty-region');
      if (region) region.hidden = changed.length === 0;
    }
  }

  function loadQuestionReadiness() {
    var gen = currentClientGeneration();
    var scope = questionScope();
    return settle('/v1/jobs?limit=1' + (scope ? '&scope_id=' + enc(scope) : '')).then(function (result) {
      if (questionsIsStale(gen)) return;
      if (!result.ok) {
        renderQuestionsReadiness({ state: 'unknown' });
        return;
      }
      var data = result.data || {};
      renderQuestionsReadiness(data.learningReadiness || data.readiness || { state: 'unknown' });
    });
  }

  function questionsStopPolling() {
    if (questionsState.pollTimer) {
      window.clearTimeout(questionsState.pollTimer);
      questionsState.pollTimer = 0;
    }
  }

  function questionsSchedulePolling() {
    questionsStopPolling();
    var panel = $('subview-questions');
    if (!panel || panel.hidden || panel.hasAttribute('hidden')) return;
    questionsState.pollTimer = window.setTimeout(function () {
      var current = $('subview-questions');
      if (!current || current.hidden || current.hasAttribute('hidden')) return;
      if (!questionsState.busy) loadQuestionReadiness();
      questionsSchedulePolling();
    }, QUESTIONS_POLL_MS);
  }

  function questionsResetClientState() {
    questionsStopPolling();
    questionsState.scope = '';
    questionsState.list = [];
    questionsState.readiness = null;
    questionsState.slug = '';
    questionsState.view = null;
    questionsState.preview = null;
    questionsState.previewArmed = false;
    questionsState.selectedSection = '';
    questionsState.busy = false;
    questionsState.seq += 1;
    questionsSetApplyEnabled(false);
  }

  function loadQuestionDetail(slug) {
    var gen = currentClientGeneration();
    var scope = questionsState.scope || questionScope();
    var path = '/v1/pages/' + enc(slug) + (scope ? '?scope=' + enc(scope) : '');
    return settle(path).then(function (result) {
      if (questionsIsStale(gen)) return;
      if (!result.ok) {
        questionsStatus('Question detail failed — ' + questionErrorText(result.error), 'error', false);
        return;
      }
      questionsState.view = result.data;
      renderQuestionDetail(result.data);
      var detail = $('questions-detail-status');
      if (detail) detail.textContent = 'loaded';
    });
  }

  function loadQuestionPreview(slug, arm, announce) {
    var gen = currentClientGeneration();
    var scope = questionsState.scope || questionScope();
    var target = slug || questionsState.slug;
    if (!target) return Promise.resolve(null);
    var path = '/v1/pages/' + enc(target) + '/preview' + (scope ? '?scope=' + enc(scope) : '');
    return settle(path).then(function (result) {
      if (questionsIsStale(gen)) return null;
      if (!result.ok) {
        questionsState.preview = null;
        questionsState.previewArmed = false;
        questionsSetApplyEnabled(false);
        questionsStatus('Preview failed — ' + questionErrorText(result.error), 'error', true);
        return null;
      }
      var data = result.data || {};
      var changed = Array.isArray(data.changed) ? data.changed.slice() : [];
      questionsState.preview = {
        slug: target,
        scope: scope,
        expectedRevision: data.revision !== undefined && data.revision !== null ? String(data.revision) : '',
        changed: changed
      };
      questionsState.previewArmed = arm === true && questionsState.preview.expectedRevision.length > 0;
      questionsSetApplyEnabled(questionsState.previewArmed);
      var previewNode = $('questions-detail-preview-revision');
      if (previewNode) previewNode.textContent = questionsState.preview.expectedRevision || '—';
      var dirtyNode = $('questions-dirty-list');
      var dirtyRegion = $('questions-dirty-region');
      if (dirtyNode) {
        clear(dirtyNode);
        changed.forEach(function (key) {
          var li = el('li', null, key);
          li.setAttribute('data-section-key', key);
          dirtyNode.appendChild(li);
        });
      }
      if (dirtyRegion) dirtyRegion.hidden = changed.length === 0;
      if (announce) {
        questionsStatus(
          changed.length > 0
            ? 'Preview ready for revision ' + questionsState.preview.expectedRevision + ' (' + changed.join(', ') + ')'
            : 'Preview ready; no dirty sections at revision ' + questionsState.preview.expectedRevision,
          'preview',
          false
        );
      }
      return questionsState.preview;
    });
  }

  function selectQuestion(slug) {
    if (!slug) return;
    questionsState.slug = slug;
    questionsState.preview = null;
    questionsState.previewArmed = false;
    questionsState.selectedSection = '';
    questionsSetApplyEnabled(false);
    renderQuestionsList();
    loadQuestionDetail(slug).then(function () {
      return loadQuestionPreview(slug, false, false);
    });
  }

  function loadQuestionsView(force) {
    var gen = currentClientGeneration();
    var scope = questionScope();
    var seq = ++questionsState.seq;
    var path = '/v1/questions' + (scope ? '?scope=' + enc(scope) : '');
    var promise = settle(path).then(function (result) {
      if (questionsIsStale(gen) || seq !== questionsState.seq) return;
      if (!result.ok) {
        questionsStatus('Questions failed — ' + questionErrorText(result.error), 'error', false);
        return;
      }
      var data = result.data || {};
      questionsState.scope = data.scopeId || scope;
      questionsState.list = Array.isArray(data.questions) ? data.questions : [];
      var scopeLabel = $('questions-scope-label');
      if (scopeLabel) scopeLabel.textContent = questionsState.scope || 'All scopes';
      if (data.readiness) renderQuestionsReadiness(data.readiness);
      else loadQuestionReadiness();
      var keep = questionsState.slug && questionsState.list.some(function (entry) { return entry.slug === questionsState.slug; });
      if (!keep) questionsState.slug = questionsState.list.length > 0 ? questionsState.list[0].slug : '';
      renderQuestionsList();
      if (questionsState.slug) {
        loadQuestionDetail(questionsState.slug);
      } else {
        renderQuestionDetail({ question: { title: 'No question', sections: [] }, sections: [] });
        questionsStatus('No maintained questions for this scope.', 'empty', false);
      }
      questionsSchedulePolling();
      return data;
    });
    return promise;
  }

  function applyQuestionPreview() {
    var preview = questionsState.preview;
    if (questionsState.busy) return Promise.resolve(null);
    if (!questionsState.previewArmed || !preview || !preview.slug || !preview.expectedRevision) {
      questionsStatus('Preview first; there is no armed revision to apply.', 'stale', true);
      return Promise.resolve(null);
    }
    var gen = currentClientGeneration();
    var slug = preview.slug;
    var scope = preview.scope || questionsState.scope;
    var expectedRevision = preview.expectedRevision;
    questionsState.busy = true;
    questionsState.previewArmed = false;
    questionsSetApplyEnabled(false);
    var path = '/v1/pages/' + enc(slug) + '/refresh';
    return settle(path, {
      method: 'POST',
      body: { scopeId: scope, expectedRevision: expectedRevision, expected_revision: expectedRevision }
    }).then(function (result) {
      questionsState.busy = false;
      if (questionsIsStale(gen)) return null;
      if (!result.ok) {
        var err = result.error || {};
        if (err.status === 409 && err.data && err.data.code === 'question.stale_preview') {
          questionsState.preview = null;
          questionsState.previewArmed = false;
          questionsSetApplyEnabled(false);
          questionsStatus('Stale preview: the question crossed revisions. Preview again before applying.', 'stale', true);
          return loadQuestionPreview(slug, false, true);
        }
        questionsStatus('Apply failed — ' + questionErrorText(err), 'error', true);
        return null;
      }
      var data = result.data || {};
      questionsState.preview = null;
      questionsState.previewArmed = false;
      questionsSetApplyEnabled(false);
      questionsStatus('Applied revision ' + String(data.revision || '') + ' (' + String(data.outcome || data.status || 'updated') + ')', 'ok', false);
      return loadQuestionDetail(slug).then(function () {
        if (questionsState.selectedSection) {
          var node = document.querySelector('#questions-sections [data-section-key="' + String(questionsState.selectedSection).replace(/"/g, '') + '"]');
          if (node && typeof node.focus === 'function') {
            try { node.focus(); return; } catch (err) {}
          }
        }
        return loadQuestionReadiness().then(function () { return loadQuestionsView(true); });
      });
    });
  }

  function bindQuestions() {
    if (questionsReady) return;
    questionsReady = true;
    var refresh = $('questions-refresh-btn');
    if (refresh) refresh.addEventListener('click', function () { loadQuestionsView(true); });
    var preview = $('questions-preview-btn');
    if (preview) preview.addEventListener('click', function () { loadQuestionPreview(questionsState.slug, true, true); });
    var apply = $('questions-apply-btn');
    if (apply) apply.addEventListener('click', function () { applyQuestionPreview(); });
    var list = $('questions-list');
    if (list) {
      list.addEventListener('click', function (event) {
        var target = event.target && event.target.closest ? event.target.closest('[data-question-slug]') : null;
        if (target) selectQuestion(target.getAttribute('data-question-slug'));
      });
    }
    questionsSetApplyEnabled(false);
  }
`;
