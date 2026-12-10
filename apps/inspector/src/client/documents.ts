/**
 * Client runtime, part 9: documents browser, file upload & GitHub sync.
 *
 * Files (or whole folders, recursively) are chunked client-side into
 * 100-file / ≤6 MB batches and submitted sequentially to the shared ingest
 * job model (`POST /v1/ingest/batch`), with live progress polled from
 * `GET /v1/ingest/status`. The same model backs allowlisted server directory
 * imports (`POST /v1/ingest/dir`). GitHub connections are managed through
 * `/v1/sources/github*`. Every filename reaches the DOM through `textContent`
 * — never innerHTML.
 */

export const CLIENT_DOCUMENTS = `
  var docFiles = [];
  var docOffset = 0;
  var docLimit = 30;
  var docTotal = 0;
  var docSearchTimer = 0;
  var docPollTimer = 0;
  var docCoverage = null;
  var DOC_MAX_FILES = 2000;
  var DOC_BATCH_FILES = 100;
  var DOC_BATCH_BYTES = 6 * 1024 * 1024;

  function docSafeName(name) {
    var value = String(name === undefined || name === null ? '' : name);
    return value.replace(/[\\u0000-\\u001f\\u007f]/g, '');
  }

  function docBytesLabel(bytes) {
    var value = Number(bytes) || 0;
    if (value >= 1073741824) return (value / 1073741824).toFixed(1) + ' GB';
    if (value >= 1048576) return (value / 1048576).toFixed(1) + ' MB';
    if (value >= 1024) return (value / 1024).toFixed(1) + ' KB';
    return value + ' B';
  }

  function docCountLabel(count) {
    var text = String(Number(count) || 0);
    var parts = text.split('');
    var out = '';
    var seen = 0;
    for (var i = parts.length - 1; i >= 0; i -= 1) {
      out = parts[i] + out;
      seen += 1;
      if (seen % 3 === 0 && i > 0) out = ',' + out;
    }
    return out;
  }

  function docConfirm(title, lines, okLabel) {
    return new Promise(function (resolve) {
      if (typeof confirmAction !== 'function') { resolve(true); return; }
      var result = confirmAction(title, lines, okLabel);
      if (result && typeof result.then === 'function') {
        result.then(function (value) { resolve(value !== false); }, function () { resolve(false); });
      } else {
        resolve(true);
      }
    });
  }

  function docSelectedLabel() {
    var summary = $('doc-selection');
    if (!summary) return;
    var bytes = 0;
    docFiles.forEach(function (entry) { bytes += entry.file.size || 0; });
    summary.textContent = docFiles.length
      ? docFiles.length + ' FILE' + (docFiles.length === 1 ? '' : 'S') + ' · ' + docBytesLabel(bytes) + ' SELECTED'
      : 'NO FILES SELECTED';
    var start = $('doc-upload-start');
    if (start) start.disabled = docFiles.length === 0;
  }

  function docAddFiles(list) {
    Array.prototype.slice.call(list || []).forEach(function (file) {
      if (!file || typeof file.name !== 'string') return;
      if (docFiles.length >= DOC_MAX_FILES) return;
      var path = docSafeName(file.webkitRelativePath || file.name);
      docFiles.push({ file: file, path: path });
    });
    if (docFiles.length >= DOC_MAX_FILES) {
      notify('info', 'MAX 2,000 FILES PER SELECTION — EXTRA FILES IGNORED');
    }
    docSelectedLabel();
  }

  function docWalkEntry(entry, prefix, into, done) {
    if (!entry) { done(); return; }
    if (entry.isFile) {
      entry.file(function (file) {
        var path = prefix ? prefix + '/' + file.name : file.name;
        var wrapped = file;
        try { Object.defineProperty(wrapped, 'webkitRelativePath', { value: path, configurable: true }); } catch (err) {}
        into.push(wrapped);
        done();
      }, function () { done(); });
      return;
    }
    if (!entry.isDirectory) { done(); return; }
    var reader = entry.createReader();
    var nextPrefix = prefix ? prefix + '/' + entry.name : entry.name;
    var readBatch = function () {
      reader.readEntries(function (entries) {
        if (!entries.length) { done(); return; }
        var index = 0;
        var step = function () {
          if (index >= entries.length) { readBatch(); return; }
          var child = entries[index];
          index += 1;
          docWalkEntry(child, nextPrefix, into, step);
        };
        step();
      }, function () { done(); });
    };
    readBatch();
  }

  function docCollectDrop(event) {
    event.preventDefault();
    var drop = $('doc-drop');
    if (drop) drop.classList.remove('is-over');
    var transfer = event.dataTransfer;
    if (!transfer) return;
    var entries = transfer.items ? Array.prototype.slice.call(transfer.items).map(function (item) {
      return item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
    }).filter(Boolean) : [];
    if (!entries.length) { docAddFiles(transfer.files); return; }
    var collected = [];
    var index = 0;
    var step = function () {
      if (index >= entries.length) { docAddFiles(collected); return; }
      var entry = entries[index];
      index += 1;
      docWalkEntry(entry, '', collected, step);
    };
    step();
  }

  function docSetProgress(percent, label) {
    var value = Number(percent) || 0;
    if (value < 0) value = 0;
    if (value > 100) value = 100;
    var bar = $('doc-progress-bar');
    var track = $('doc-progress');
    var text = $('doc-progress-label');
    if (bar) bar.style.width = value + '%';
    if (track) track.setAttribute('aria-valuenow', String(value));
    if (text) text.textContent = label || value + '%';
  }

  function docRenderJob(job) {
    if (!job) return;
    var processed = Number(job.processedFiles) || 0;
    var total = Number(job.totalFiles) || 0;
    var status = String(job.status || 'queued');
    var terminal = status === 'completed' || status === 'failed';
    var percent = total > 0 ? Math.floor((processed / total) * 100) : (terminal ? 100 : 0);
    if (status === 'completed') percent = 100;
    docSetProgress(percent, status.toUpperCase() + ' · ' + docCountLabel(processed) + '/' + docCountLabel(total) + ' FILES · ' + docCountLabel(job.evidenceCount || 0) + ' EVIDENCE · ' + docCountLabel(job.failedFiles || 0) + ' FAILED');
  }

  function docPollJob(jobId) {
    return new Promise(function (resolve, reject) {
      if (docPollTimer) window.clearInterval(docPollTimer);
      var attempts = 0;
      var check = function () {
        attempts += 1;
        request('/v1/ingest/status?jobId=' + enc(jobId)).then(function (job) {
          docRenderJob(job);
          var status = String((job && job.status) || '');
          if (status === 'completed' || status === 'failed') {
            if (docPollTimer) window.clearInterval(docPollTimer);
            docPollTimer = 0;
            if (status === 'completed') resolve(job);
            else {
              var errors = job && Array.isArray(job.errors) ? job.errors : [];
              reject(new Error(errors.length && errors[0].message ? errors[0].message : 'ingest job failed'));
            }
          } else if (attempts > 2400) {
            if (docPollTimer) window.clearInterval(docPollTimer);
            docPollTimer = 0;
            reject(new Error('ingest job timed out'));
          }
        }).catch(function (error) {
          if (docPollTimer) window.clearInterval(docPollTimer);
          docPollTimer = 0;
          reject(error);
        });
      };
      check();
      docPollTimer = window.setInterval(check, 500);
    });
  }

  function docSubmitBatch(batch, scopeId) {
    var form = new FormData();
    batch.forEach(function (entry) {
      form.append('files', entry.file, entry.path || entry.file.name);
    });
    form.append('scopeId', scopeId);
    var chunkBox = $('doc-chunk');
    if (chunkBox && chunkBox.checked) form.append('chunk', 'true');
    return fetch(apiBase() + '/v1/ingest/batch', { method: 'POST', body: form })
      .then(function (response) {
        return response.text().then(function (text) {
          var data = null;
          if (text) {
            try { data = JSON.parse(text); } catch (err) { data = null; }
          }
          if (!response.ok) {
            throw new Error(data && (data.error || data.message) ? (data.error || data.message) : 'HTTP ' + response.status);
          }
          if (!data || !data.jobId) throw new Error('daemon did not return a jobId');
          return docPollJob(String(data.jobId));
        });
      });
  }

  function docAfterIngest() {
    state.coreGraph = null;
    state.graph = null;
    docSetProgress(100, 'COMPLETE · REFRESHING DOCUMENTS');
    loadDocuments(0);
    loadDocsCoverage();
    if (typeof refreshGraphStatsSummary === 'function') refreshGraphStatsSummary();
  }

  function docStartUpload() {
    if (!docFiles.length) return;
    if (docFiles.length > DOC_MAX_FILES) {
      notify('error', 'MAX 2,000 FILES PER UPLOAD · SELECT A SMALLER BATCH');
      return;
    }
    var batches = [];
    var current = [];
    var currentBytes = 0;
    docFiles.forEach(function (entry) {
      var size = entry.file.size || 0;
      if (current.length >= DOC_BATCH_FILES || (current.length > 0 && currentBytes + size > DOC_BATCH_BYTES)) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(entry);
      currentBytes += size;
    });
    if (current.length) batches.push(current);
    var scopeId = scopeValue();
    var start = $('doc-upload-start');
    var resultHost = $('doc-upload-result');
    if (start) start.disabled = true;
    if (resultHost) {
      clear(resultHost);
      resultHost.appendChild(loading('UPLOADING ' + docCountLabel(docFiles.length) + ' FILES IN ' + batches.length + ' BATCHES'));
    }
    docSetProgress(0, 'STARTING · 0/' + docCountLabel(docFiles.length) + ' FILES');
    var evidence = 0;
    var failed = 0;
    var index = 0;
    function nextBatch() {
      if (index >= batches.length) {
        if (start) start.disabled = false;
        notify(failed ? 'info' : 'ok', 'UPLOAD COMPLETE · ' + docCountLabel(evidence) + ' EVIDENCE · ' + docCountLabel(failed) + ' FAILED');
        if (resultHost) {
          clear(resultHost);
          resultHost.appendChild(kv([
            ['FILES', docCountLabel(docFiles.length)],
            ['BATCHES', batches.length],
            ['EVIDENCE', docCountLabel(evidence)],
            ['FAILED', docCountLabel(failed)]
          ]));
        }
        docAfterIngest();
        return;
      }
      var batch = batches[index];
      index += 1;
      notify('info', 'BATCH ' + index + '/' + batches.length + ' · ' + batch.length + ' FILES');
      docSubmitBatch(batch, scopeId).then(function (job) {
        evidence += job.evidenceCount || 0;
        failed += job.failedFiles || 0;
        nextBatch();
      }).catch(function (error) {
        failed += batch.length;
        if (start) start.disabled = false;
        notify('error', 'BATCH ' + index + ' FAILED · ' + (error && error.message ? error.message : 'unknown'));
        if (resultHost) {
          clear(resultHost);
          resultHost.appendChild(errorPanel('UPLOAD REJECTED', error));
        }
        docAfterIngest();
      });
    }
    nextBatch();
  }

  function docStartDirectory() {
    var input = $('doc-dir-path');
    var path = input ? String(input.value || '').trim() : '';
    if (!path) {
      notify('error', 'ENTER AN ALLOWLISTED SERVER DIRECTORY');
      return;
    }
    var body = { path: path, scopeId: scopeValue() };
    var chunkBox = $('doc-chunk');
    if (chunkBox && chunkBox.checked) body.chunk = true;
    var start = $('doc-dir-start');
    if (start) start.disabled = true;
    docSetProgress(0, 'SUBMITTING DIRECTORY IMPORT');
    request('/v1/ingest/dir', { method: 'POST', body: body }).then(function (data) {
      if (!data || !data.jobId) throw new Error('daemon did not return a jobId');
      notify('ok', 'DIRECTORY ACCEPTED · ' + docCountLabel(data.accepted || 0) + ' FILES · ' + docBytesLabel(data.bytes || 0));
      return docPollJob(String(data.jobId)).then(function (job) {
        if (start) start.disabled = false;
        notify('ok', 'DIRECTORY INGEST COMPLETE · ' + docCountLabel(job.evidenceCount || 0) + ' EVIDENCE · ' + docCountLabel(job.failedFiles || 0) + ' FAILED');
        docAfterIngest();
      });
    }).catch(function (error) {
      if (start) start.disabled = false;
      docSetProgress(0, 'DIRECTORY IMPORT FAILED');
      notify('error', 'DIRECTORY IMPORT FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
    });
  }

  function docParseGlobs(raw) {
    return String(raw || '').split(',').map(function (item) {
      return item.trim();
    }).filter(function (item) {
      return item.length > 0;
    });
  }

  function docConnectGithub() {
    var repoInput = $('gh-repo-url');
    var branchInput = $('gh-branch');
    var globsInput = $('gh-globs');
    var tokenInput = $('gh-token');
    var intervalInput = $('gh-interval');
    var repoUrl = repoInput ? String(repoInput.value || '').trim() : '';
    var branch = branchInput ? String(branchInput.value || '').trim() : '';
    var globs = docParseGlobs(globsInput ? globsInput.value : '');
    var token = tokenInput ? String(tokenInput.value || '').trim() : '';
    var interval = intervalInput ? parseInt(String(intervalInput.value || '0'), 10) : 0;
    if (tokenInput) tokenInput.value = '';
    if (!repoUrl) {
      notify('error', 'ENTER A REPOSITORY URL · e.g. https://github.com/org/repo');
      return;
    }
    if (isNaN(interval) || interval < 0) interval = 0;
    var body = {
      scopeId: scopeValue(),
      repoUrl: repoUrl,
      branch: branch || 'main',
      globs: globs.length ? globs : ['**/*.md', '**/*.mdx', '**/*.txt', '**/*.pdf'],
      autoSyncMinutes: interval
    };
    if (token) body.token = token;
    var connect = $('gh-connect-btn');
    if (connect) connect.disabled = true;
    notify('info', 'CONNECTING REPOSITORY');
    request('/v1/sources/github', { method: 'POST', body: body }).then(function (data) {
      var connection = data && data.connection ? data.connection : data;
      var id = connection && connection.id ? String(connection.id) : '';
      if (connect) connect.disabled = false;
      notify('ok', 'REPOSITORY CONNECTED · ' + (connection && (connection.name || connection.repoUrl) ? (connection.name || connection.repoUrl) : repoUrl));
      loadGithubConnections();
      if (id) docOfferFirstSync(id);
    }).catch(function (error) {
      if (connect) connect.disabled = false;
      notify('error', 'GITHUB CONNECT FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
    });
  }

  function docOfferFirstSync(id) {
    docConfirm('Sync repository now?', [
      'The connection is saved. You can pull this repository immediately or let the schedule handle it.',
      'Immediate sync clones the branch and ingests matching files into the current scope.'
    ], 'Sync now').then(function (yes) {
      if (!yes) return;
      docSyncGithub(id);
    });
  }

  function docSyncGithub(id) {
    notify('info', 'SYNC STARTING');
    request('/v1/sources/github/' + enc(id) + '/sync', { method: 'POST' }).then(function (data) {
      notify('ok', 'SYNC ACCEPTED');
      if (data && data.jobId) {
        docPollJob(String(data.jobId)).then(function () {
          docAfterIngest();
          loadGithubConnections();
        }).catch(function (error) {
          notify('error', 'SYNC FAILED · ' + (error && error.message ? error.message : 'unknown'));
          loadGithubConnections();
        });
      } else {
        window.setTimeout(loadGithubConnections, 1200);
      }
    }).catch(function (error) {
      notify('error', 'SYNC FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
    });
  }

  function docRemoveGithub(connection) {
    var id = connection && connection.id ? String(connection.id) : '';
    if (!id) return;
    var name = connection.name || connection.repoUrl || id;
    docConfirm('Remove repository?', [
      'Disconnect ' + name + ' from the current scope.',
      'Already ingested documents stay until you delete them in the documents table.'
    ], 'Remove').then(function (yes) {
      if (!yes) return;
      request('/v1/sources/github/' + enc(id), { method: 'DELETE' }).then(function () {
        notify('ok', 'REPOSITORY REMOVED');
        loadGithubConnections();
      }).catch(function (error) {
        notify('error', 'REMOVE FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
      });
    });
  }

  function docStatusPill(status) {
    var value = String(status || 'idle').toLowerCase();
    if (value !== 'ok' && value !== 'syncing' && value !== 'error' && value !== 'idle') value = 'idle';
    var pill = el('span', 'badge badge--status', value.toUpperCase());
    pill.setAttribute('data-status', value);
    return pill;
  }

  function loadGithubConnections() {
    var host = $('gh-list');
    if (!host) return;
    clear(host);
    host.appendChild(loading('LOADING REPOSITORIES'));
    settle('/v1/sources/github?scope=' + enc(scopeValue())).then(function (result) {
      clear(host);
      if (!result.ok) {
        host.appendChild(errorPanel('REPOSITORIES UNAVAILABLE', result.error));
        return;
      }
      var connections = (result.data && (result.data.connections || result.data.sources)) || [];
      if (!Array.isArray(connections)) connections = [];
      if (!connections.length) {
        host.appendChild(el('div', 'empty', 'No repositories connected yet — paste a repo URL above to sync a branch.'));
        return;
      }
      connections.forEach(function (connection) {
        var row = el('div', 'claim-card gh-row');
        var head = el('div', 'claim-card__head');
        head.appendChild(el('strong', null, connection.name || connection.repoUrl || 'repository'));
        head.appendChild(docStatusPill(connection.lastStatus));
        row.appendChild(head);
        row.appendChild(kv([
          ['BRANCH', connection.branch || 'main'],
          ['DOCUMENTS', docCountLabel(connection.documentCount || 0)],
          ['LAST COMMIT', connection.lastCommitSha ? String(connection.lastCommitSha).slice(0, 7) : '—'],
          ['LAST SYNC', connection.lastSyncedAt ? formatTime(connection.lastSyncedAt) : 'never']
        ]));
        if (connection.lastError) row.appendChild(el('p', 'small muted', 'LAST ERROR · ' + connection.lastError));
        var actions = el('div', 'claim-card__actions');
        actions.appendChild(button('Sync now', 'btn--accent', function () { docSyncGithub(connection.id); }));
        actions.appendChild(button('Remove', 'btn--danger', function () { docRemoveGithub(connection); }));
        row.appendChild(actions);
        host.appendChild(row);
      });
    });
  }

  // ---- Tier D coverage, per-document status and gap enrichment -----------

  var DOC_TIER_LABELS = {
    tier_d: 'TIER D',
    partial: 'PARTIAL',
    embedded: 'EMBEDDED',
    basic: 'BASIC'
  };

  function docTierStatus(doc) {
    var raw = doc && doc.enrichmentStatus ? String(doc.enrichmentStatus).toLowerCase() : '';
    if (raw === 'tier_d' || raw === 'partial' || raw === 'embedded' || raw === 'basic') return raw;
    return 'unknown';
  }

  function docTierCount(value) {
    var numeric = Number(value);
    return isFinite(numeric) && numeric >= 0 ? Math.round(numeric) : 0;
  }

  /**
   * One honest status pill per document. The daemon's additive
   * enrichmentStatus is authoritative; a daemon that predates it renders an
   * explicit dash instead of pretending the document is complete.
   */
  function docTierPill(doc) {
    var status = docTierStatus(doc);
    var total = docTierCount(doc && doc.chunkCount);
    var enriched = docTierCount(doc && doc.enrichedChunks);
    var embedded = docTierCount(doc && doc.embeddedChunks);
    var pill;
    if (status === 'partial') {
      pill = el('span', 'badge badge--tier',
        'PARTIAL ' + docCountLabel(enriched) + '/' + docCountLabel(total));
      pill.title = docCountLabel(enriched) + ' of ' + docCountLabel(total) +
        ' chunks LLM-analyzed · the rest are still embedded/basic.';
    } else if (status === 'unknown') {
      pill = el('span', 'badge badge--tier', '—');
      pill.title = 'Tier D status unavailable on this daemon.';
    } else {
      pill = el('span', 'badge badge--tier', DOC_TIER_LABELS[status] || status.toUpperCase());
      if (status === 'tier_d') {
        pill.title = 'LLM-analyzed · ' +
          docCountLabel(enriched > 0 ? enriched : total) + '/' + docCountLabel(total) + ' chunks';
      } else if (status === 'embedded') {
        pill.title = 'Tier C dense vectors ready · not yet LLM-analyzed' +
          (embedded > 0 ? ' (' + docCountLabel(embedded) + ' embedded chunks)' : '');
      } else {
        pill.title = 'Tier A/B instant index · not yet LLM-analyzed';
      }
    }
    pill.setAttribute('data-tier', status);
    return pill;
  }

  function docLlmActive() {
    return Boolean(state.capabilities && state.capabilities.llm && state.capabilities.llm.active);
  }

  function docCoverageNumbers(coverage) {
    var source = coverage || {};
    var total = Math.max(0, docTierCount(source.totalDocuments));
    var tierD = Math.max(0, docTierCount(source.tierDDocuments));
    var partial = Math.max(0, docTierCount(source.partialDocuments));
    var embedded = Math.max(0, docTierCount(source.embeddedDocuments));
    var basic = Math.max(0, docTierCount(source.basicDocuments));
    var unenriched = source.unenrichedDocuments === undefined || source.unenrichedDocuments === null
      ? Math.max(0, total - tierD)
      : Math.max(0, docTierCount(source.unenrichedDocuments));
    var percent = total > 0 ? Math.max(0, Math.min(100, Math.round((tierD / total) * 100))) : 0;
    return {
      total: total,
      tierD: tierD,
      partial: partial,
      embedded: embedded,
      basic: basic,
      unenriched: unenriched,
      percent: percent,
      totalChunks: docTierCount(source.totalChunks),
      enrichedChunks: docTierCount(source.enrichedChunks),
      embeddedChunks: docTierCount(source.embeddedChunks),
      unenrichedChunks: docTierCount(source.unenrichedChunks),
      graphComplete: source.graphComplete === true
    };
  }

  function docCoverageHideAction(action) {
    if (!action) return;
    action.hidden = true;
    action.setAttribute('hidden', 'hidden');
  }

  function docCoverageShowAction(action) {
    if (!action) return;
    action.hidden = false;
    action.removeAttribute('hidden');
  }

  /** Paint the Documents-view Tier D banner from /v1/documents.coverage. */
  function renderDocsCoverage(coverage, error) {
    var banner = $('docs-coverage-banner');
    if (!banner) return;
    var title = $('docs-coverage-title');
    var percentNode = $('docs-coverage-percent');
    var fill = $('docs-coverage-bar-fill');
    var bar = $('docs-coverage-bar');
    var action = $('docs-close-gaps-btn');
    var hint = $('docs-coverage-hint');
    var llmOn = docLlmActive();
    docCoverage = coverage && typeof coverage === 'object' ? coverage : null;
    if (error) {
      banner.setAttribute('data-state', 'unknown');
      if (title) title.textContent = 'Tier D coverage unavailable — ' +
        (error && error.message ? error.message : 'daemon did not answer');
      if (percentNode) { percentNode.textContent = '—'; percentNode.setAttribute('data-state', 'unknown'); }
      if (fill) fill.style.width = '0%';
      if (bar) bar.setAttribute('aria-valuenow', '0');
      docCoverageHideAction(action);
      if (hint) hint.textContent = '';
      return;
    }
    if (!docCoverage) {
      banner.setAttribute('data-state', 'unknown');
      if (title) title.textContent = 'Tier D coverage unavailable on this daemon';
      if (percentNode) { percentNode.textContent = '—'; percentNode.setAttribute('data-state', 'unknown'); }
      if (fill) fill.style.width = '0%';
      if (bar) bar.setAttribute('aria-valuenow', '0');
      docCoverageHideAction(action);
      if (hint) {
        hint.textContent = 'This daemon does not report enrichment coverage yet — upgrade it to track Tier D.';
      }
      return;
    }
    var n = docCoverageNumbers(docCoverage);
    if (fill) fill.style.width = n.percent + '%';
    if (bar) {
      bar.setAttribute('aria-valuenow', String(n.percent));
      bar.setAttribute('aria-valuetext', n.tierD + ' of ' + n.total + ' documents Tier D enriched');
    }
    if (n.total === 0) {
      banner.setAttribute('data-state', 'unknown');
      if (title) title.textContent = 'No documents yet — upload files to start Tier A–C indexing';
      if (percentNode) { percentNode.textContent = '0%'; percentNode.setAttribute('data-state', 'unknown'); }
      docCoverageHideAction(action);
      if (hint) hint.textContent = '';
      return;
    }
    if (n.unenriched === 0) {
      banner.setAttribute('data-state', 'complete');
      if (title) {
        title.textContent = 'Graph complete · Tier D (' +
          docCountLabel(n.total) + '/' + docCountLabel(n.total) + ' documents LLM-analyzed)';
      }
      if (percentNode) { percentNode.textContent = n.percent + '%'; percentNode.setAttribute('data-state', 'complete'); }
      docCoverageHideAction(action);
      if (hint) {
        hint.textContent = docCountLabel(n.enrichedChunks) + ' / ' + docCountLabel(n.totalChunks) +
          ' chunks LLM-analyzed · every gap closed.';
      }
      return;
    }
    banner.setAttribute('data-state', 'gaps');
    if (title) {
      title.textContent = 'Tier D coverage: ' + docCountLabel(n.tierD) + ' / ' + docCountLabel(n.total) +
        ' documents (' + n.percent + '%) · ' + docCountLabel(n.unenriched) +
        ' document' + (n.unenriched === 1 ? '' : 's') + ' still embedded/basic';
    }
    if (percentNode) { percentNode.textContent = n.percent + '%'; percentNode.setAttribute('data-state', 'gaps'); }
    docCoverageShowAction(action);
    if (action) {
      action.textContent = 'Close Tier D gaps (' + docCountLabel(n.unenriched) + ' docs)';
      action.disabled = !llmOn;
      action.title = llmOn
        ? 'Run Tier D LLM extraction for the remaining documents in this scope.'
        : 'Configure CORTEX_INGEST_MODEL to enable Tier D LLM enrichment';
    }
    if (hint) {
      hint.textContent = llmOn
        ? 'Tier D extraction runs incrementally · already-enriched chunks are skipped.'
        : 'Configure CORTEX_INGEST_MODEL to enable Tier D LLM enrichment';
    }
  }

  /** Fetch the coverage summary without disturbing the paged table. */
  function loadDocsCoverage() {
    var banner = $('docs-coverage-banner');
    if (!banner) return;
    settle('/v1/documents?scope=' + enc(scopeValue()) + '&limit=1&offset=0').then(function (result) {
      if (!result.ok) {
        renderDocsCoverage(null, result.error);
        return;
      }
      var data = result.data || {};
      var coverage = data.coverage && typeof data.coverage === 'object' ? data.coverage : null;
      renderDocsCoverage(coverage);
    });
  }

  /** Live job progress rendered straight into the banner. */
  function renderDocsCoverageProgress(data, label) {
    var banner = $('docs-coverage-banner');
    if (!banner) return;
    banner.setAttribute('data-state', 'running');
    var text = label || (typeof formatEnrichProgress === 'function' ? formatEnrichProgress(data) : '');
    var title = $('docs-coverage-title');
    if (title) title.textContent = 'Tier D enrichment running · ' + (text || 'starting');
    var percentNode = $('docs-coverage-percent');
    if (percentNode) { percentNode.textContent = 'LIVE'; percentNode.setAttribute('data-state', 'running'); }
    // The bar must actually advance while the job runs: mirror done/total onto
    // the same track the coverage banner uses once the job settles.
    var payload = data && data.progress && typeof data.progress === 'object' ? data.progress : (data || {});
    var done = typeof stackFirstNumber === 'function'
      ? stackFirstNumber(payload, ['processedChunks', 'done', 'chunksDone'], NaN)
      : NaN;
    var total = typeof stackFirstNumber === 'function'
      ? stackFirstNumber(payload, ['totalChunks', 'total', 'chunksTotal'], NaN)
      : NaN;
    if (isFinite(done) && isFinite(total) && total > 0) {
      var percent = Math.min(100, Math.round((done / total) * 100));
      var fill = $('docs-coverage-bar-fill');
      var bar = $('docs-coverage-bar');
      if (fill && fill.style) fill.style.width = percent + '%';
      if (bar) {
        bar.setAttribute('aria-valuenow', String(percent));
        bar.setAttribute('aria-valuetext', stackCount(done) + ' of ' + stackCount(total) + ' chunks processed');
      }
    }
    var hint = $('docs-coverage-hint');
    if (hint) {
      hint.textContent = 'Already-enriched chunks are skipped; the table and graph refresh when the job completes.';
    }
    var action = $('docs-close-gaps-btn');
    if (action) action.disabled = true;
  }

  function docStartGapEnrichment() {
    var action = $('docs-close-gaps-btn');
    if (action) action.disabled = true;
    if (typeof startEnrichmentJob !== 'function') {
      notify('info', 'LLM graph is off — set CORTEX_INGEST_MODEL first.');
      return;
    }
    startEnrichmentJob({});
  }

  function docStartDocEnrichment(doc) {
    var sourceUri = doc && doc.sourceUri ? String(doc.sourceUri) : '';
    if (!sourceUri) return;
    if (typeof startEnrichmentJob !== 'function') {
      notify('info', 'LLM graph is off — set CORTEX_INGEST_MODEL first.');
      return;
    }
    startEnrichmentJob({ sourceUri: sourceUri });
  }

  function docDocumentName(doc) {
    var name = doc.filename || doc.title || doc.sourceUri || '';
    return docSafeName(name);
  }

  function docDeleteDocument(doc) {
    var sourceUri = doc && doc.sourceUri ? String(doc.sourceUri) : '';
    if (!sourceUri) return;
    var name = docDocumentName(doc);
    docConfirm('Delete document?', [
      'Retract every chunk of ' + name + ' from this scope.',
      'Tombstones and the audit trail are kept; derived graph artifacts are re-promoted on the next build.'
    ], 'Delete').then(function (yes) {
      if (!yes) return;
      request('/v1/documents', { method: 'DELETE', body: { scopeId: scopeValue(), sourceUri: sourceUri, reason: 'deleted from UI' } }).then(function () {
        notify('ok', 'DOCUMENT DELETED · ' + name);
        state.coreGraph = null;
        loadDocuments(docOffset);
      }).catch(function (error) {
        notify('error', 'DELETE FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
      });
    });
  }

  function docRenderPagination(total, offset, count) {
    var host = $('docs-pagination');
    if (!host) return;
    clear(host);
    if (total <= docLimit) return;
    var from = total === 0 ? 0 : offset + 1;
    var to = Math.min(offset + count, total);
    host.appendChild(el('span', 'small muted', 'SHOWING ' + docCountLabel(from) + '–' + docCountLabel(to) + ' OF ' + docCountLabel(total)));
    var prev = button('Prev', '', function () { loadDocuments(Math.max(0, docOffset - docLimit)); });
    prev.disabled = offset <= 0;
    var next = button('Next', '', function () { loadDocuments(docOffset + docLimit); });
    next.disabled = offset + docLimit >= total;
    host.appendChild(prev);
    host.appendChild(next);
  }

  function loadDocuments(offset) {
    var host = $('docs-table-host');
    if (!host) return;
    docOffset = offset === undefined || offset === null ? docOffset || 0 : Number(offset) || 0;
    if (docOffset < 0) docOffset = 0;
    var search = $('docs-search');
    var filter = $('docs-filter');
    var tierFilter = $('docs-tier-filter');
    var q = search ? String(search.value || '').trim() : '';
    var sourceType = filter ? String(filter.value || '').trim() : '';
    var tier = tierFilter ? String(tierFilter.value || '').trim() : '';
    if (tier === 'all') tier = '';
    var path = '/v1/documents?scope=' + enc(scopeValue()) + '&q=' + enc(q) +
      '&sourceType=' + enc(sourceType) + '&enrichment=' + enc(tier) +
      '&limit=' + docLimit + '&offset=' + docOffset;
    clear(host);
    host.appendChild(loading('LOADING DOCUMENTS'));
    settle(path).then(function (result) {
      clear(host);
      if (!result.ok) {
        host.appendChild(errorPanel('DOCUMENTS UNAVAILABLE', result.error));
        return;
      }
      var data = result.data || {};
      var documents = data.documents || data.items || [];
      if (!Array.isArray(documents)) documents = [];
      docTotal = Number(data.total);
      if (!isFinite(docTotal) || docTotal < 0) docTotal = docOffset + documents.length;
      var countBox = $('docs-count');
      if (countBox) countBox.textContent = docCountLabel(docTotal) + ' document' + (docTotal === 1 ? '' : 's');
      if (!documents.length) {
        host.appendChild(el('div', 'empty', 'No documents yet — upload files or connect a GitHub repository above.'));
        docRenderPagination(0, 0, 0);
        return;
      }
      var table = el('table', 'data-table');
      var head = el('tr');
      ['DOCUMENT', 'TIER', 'SOURCE', 'CHUNKS', 'SIZE', 'UPDATED', ''].forEach(function (title) {
        head.appendChild(el('th', null, title));
      });
      table.appendChild(head);
      documents.forEach(function (doc) {
        var row = el('tr');
        var nameCell = el('td');
        nameCell.appendChild(el('div', 'doc-name', docDocumentName(doc)));
        var uri = doc.sourceUri ? String(doc.sourceUri) : '';
        if (uri) nameCell.appendChild(mono(shortId(uri), 'small muted'));
        row.appendChild(nameCell);
        var tierCell = el('td');
        tierCell.appendChild(docTierPill(doc));
        row.appendChild(tierCell);
        var sourceCell = el('td');
        var sourceType2 = String(doc.sourceType || 'api').toLowerCase();
        var pill = el('span', 'badge badge--source', sourceType2.toUpperCase());
        pill.setAttribute('data-source', sourceType2);
        sourceCell.appendChild(pill);
        row.appendChild(sourceCell);
        row.appendChild(el('td', null, docCountLabel(doc.chunkCount || 0)));
        row.appendChild(el('td', null, docBytesLabel(doc.totalBytes || doc.bytes || 0)));
        row.appendChild(el('td', null, doc.recordedAt ? formatTime(doc.recordedAt) : '—'));
        var actionCell = el('td');
        if (docTierStatus(doc) !== 'tier_d' && docLlmActive() && doc.sourceUri) {
          var enrichBtn = button('Enrich', 'btn--sm', function () { docStartDocEnrichment(doc); });
          enrichBtn.title = 'Run Tier D LLM extraction for this document only.';
          actionCell.appendChild(enrichBtn);
        }
        actionCell.appendChild(button('Delete', 'btn--danger btn--sm', function () { docDeleteDocument(doc); }));
        row.appendChild(actionCell);
        table.appendChild(row);
      });
      host.appendChild(table);
      docRenderPagination(docTotal, docOffset, documents.length);
    });
  }

  function bindDocuments() {
    var drop = $('doc-drop');
    var input = $('doc-file-input');
    var start = $('doc-upload-start');
    var dirStart = $('doc-dir-start');
    var ghConnect = $('gh-connect-btn');
    var search = $('docs-search');
    var filter = $('docs-filter');
    var tierFilter = $('docs-tier-filter');
    var closeGaps = $('docs-close-gaps-btn');
    var refresh = $('docs-refresh');
    if (input) {
      input.addEventListener('change', function () {
        docFiles = [];
        docAddFiles(input.files);
      });
    }
    if (drop) {
      drop.addEventListener('click', function (event) {
        if (event.target && event.target.closest && event.target.closest('label, input, button')) return;
        if (input) input.click();
      });
      drop.addEventListener('keydown', function (event) {
        if ((event.key === 'Enter' || event.key === ' ') && input) {
          event.preventDefault();
          input.click();
        }
      });
      drop.addEventListener('dragover', function (event) {
        event.preventDefault();
        drop.classList.add('is-over');
      });
      drop.addEventListener('dragleave', function () { drop.classList.remove('is-over'); });
      drop.addEventListener('drop', function (event) { docCollectDrop(event); });
    }
    if (start) start.addEventListener('click', function () { docStartUpload(); });
    if (dirStart) dirStart.addEventListener('click', function () { docStartDirectory(); });
    if (ghConnect) ghConnect.addEventListener('click', function () { docConnectGithub(); });
    if (filter) filter.addEventListener('change', function () { loadDocuments(0); });
    if (tierFilter) tierFilter.addEventListener('change', function () { loadDocuments(0); });
    if (closeGaps) closeGaps.addEventListener('click', function () { docStartGapEnrichment(); });
    if (refresh) refresh.addEventListener('click', function () {
      loadDocuments(docOffset);
      loadDocsCoverage();
      loadGithubConnections();
    });
    if (search) search.addEventListener('input', function () {
      if (docSearchTimer) window.clearTimeout(docSearchTimer);
      docSearchTimer = window.setTimeout(function () { loadDocuments(0); }, 250);
    });
    docSelectedLabel();
    loadDocuments(0);
    loadDocsCoverage();
    loadGithubConnections();
  }
`;
