/**
 * Client runtime, part 8: bulk ingest.
 *
 * Browser upload (multipart `POST /v1/ingest/batch`) and allowlisted
 * server-side directory ingest (`POST /v1/ingest/dir`) share one background
 * job model; progress is polled from `GET /v1/ingest/status` every second.
 * Every filename reaches the DOM through `textContent` — never innerHTML.
 */

export const CLIENT_INGEST = `
  var ingestFiles = [];
  var ingestPollTimer = 0;
  var ingestActiveJob = '';

  function ingestCancelAllPolling() {
    if (ingestPollTimer) window.clearInterval(ingestPollTimer);
    ingestPollTimer = 0;
    ingestActiveJob = '';
  }
  var INGEST_MAX_FILES = 2000;
  var INGEST_BATCH_FILES = 100;
  var INGEST_BATCH_BYTES = 6 * 1024 * 1024;

  function safeIngestName(name) {
    var value = String(name === undefined || name === null ? '' : name);
    return value.replace(/[\\u0000-\\u001f\\u007f]/g, '');
  }

  function ingestBytesLabel(bytes) {
    var value = Number(bytes) || 0;
    if (value >= 1048576) return (value / 1048576).toFixed(1) + ' MB';
    if (value >= 1024) return (value / 1024).toFixed(1) + ' KB';
    return value + ' B';
  }

  function updateIngestSelection() {
    var summary = $('ingest-selection');
    var start = $('ingest-start');
    var bytes = 0;
    ingestFiles.forEach(function (entry) { bytes += entry.file.size || 0; });
    if (summary) {
      summary.textContent = ingestFiles.length
        ? ingestFiles.length + ' FILE' + (ingestFiles.length === 1 ? '' : 'S') + ' · ' + ingestBytesLabel(bytes) + ' SELECTED'
        : 'NO FILES SELECTED';
    }
    if (start) start.disabled = ingestFiles.length === 0;
  }

  function addIngestFiles(list) {
    Array.prototype.slice.call(list || []).forEach(function (file) {
      if (!file || typeof file.name !== 'string') return;
      var path = safeIngestName(file.webkitRelativePath || file.name);
      ingestFiles.push({ file: file, path: path });
    });
    updateIngestSelection();
  }

  function walkIngestEntry(entry, prefix, into, done) {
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
          walkIngestEntry(child, nextPrefix, into, step);
        };
        step();
      }, function () { done(); });
    };
    readBatch();
  }

  function collectIngestDrop(event) {
    event.preventDefault();
    var drop = $('ingest-drop');
    if (drop) drop.classList.remove('is-over');
    var transfer = event.dataTransfer;
    if (!transfer) return;
    var entries = transfer.items ? Array.prototype.slice.call(transfer.items).map(function (item) {
      return item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
    }).filter(Boolean) : [];
    if (!entries.length) { addIngestFiles(transfer.files); return; }
    var collected = [];
    var index = 0;
    var step = function () {
      if (index >= entries.length) { addIngestFiles(collected); return; }
      var entry = entries[index];
      index += 1;
      walkIngestEntry(entry, '', collected, step);
    };
    step();
  }

  function bindIngest() {
    var drop = $('ingest-drop');
    var input = $('ingest-file-input');
    var start = $('ingest-start');
    var dirStart = $('ingest-dir-start');
    var refresh = $('ingest-refresh-graph');
    if (input) {
      input.addEventListener('change', function () {
        ingestFiles = [];
        addIngestFiles(input.files);
      });
    }
    if (drop) {
      drop.addEventListener('click', function (event) {
        if (event.target && event.target.closest && event.target.closest('label')) return;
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
      drop.addEventListener('drop', function (event) { collectIngestDrop(event); });
    }
    if (start) start.addEventListener('click', function () { startIngestUpload(); });
    if (dirStart) dirStart.addEventListener('click', function () { startIngestDirectory(); });
    if (refresh) refresh.addEventListener('click', function () { refreshIngestedGraph(); });
  }

  function startIngestUpload() {
    if (!ingestFiles.length) return;
    if (ingestFiles.length > INGEST_MAX_FILES) {
      notify('error', 'MAX 2,000 FILES PER UPLOAD · SELECT A SMALLER BATCH');
      return;
    }
    var batches = [];
    var current = [];
    var currentBytes = 0;
    ingestFiles.forEach(function (entry) {
      var size = entry.file.size || 0;
      if (current.length >= INGEST_BATCH_FILES || (current.length > 0 && currentBytes + size > INGEST_BATCH_BYTES)) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(entry);
      currentBytes += size;
    });
    if (current.length) batches.push(current);
    var chunkBox = $('ingest-chunk');
    var chunk = chunkBox && chunkBox.checked;
    var scopeId = writeScopeValue();
    var start = $('ingest-start');
    if (start) start.disabled = true;
    var totalEvidence = 0;
    var totalFailed = 0;
    var index = 0;
    function nextBatch() {
      if (index >= batches.length) {
        notify('ok', 'INGEST COMPLETE · ' + totalEvidence + ' EVIDENCE · ' + totalFailed + ' FAILED');
        if (start) start.disabled = false;
        loadIngestJobs();
        return;
      }
      var batch = batches[index];
      index += 1;
      notify('ok', 'BATCH ' + index + '/' + batches.length + ' · ' + batch.length + ' FILES');
      submitIngestBatch(batch, scopeId, chunk).then(function (job) {
        totalEvidence += job.evidenceCount || 0;
        totalFailed += job.failedFiles || 0;
        nextBatch();
      }).catch(function (error) {
        notify('error', 'BATCH ' + index + ' FAILED · ' + (error && error.message ? error.message : 'unknown'));
        if (start) start.disabled = false;
        loadIngestJobs();
      });
    }
    nextBatch();
  }

  function submitIngestBatch(batch, scopeId, chunk) {
    var form = new FormData();
    batch.forEach(function (entry) {
      form.append('files', entry.file, entry.path || entry.file.name);
    });
    form.append('scopeId', scopeId);
    if (chunk) form.append('chunk', 'true');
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
          return waitForIngestJob(String(data.jobId));
        });
      });
  }

  function waitForIngestJob(jobId) {
    return new Promise(function (resolve, reject) {
      var attempts = 0;
      var timer = window.setInterval(function () {
        attempts += 1;
        fetch(apiBase() + '/v1/ingest/status?jobId=' + enc(jobId))
          .then(function (response) { return response.json(); })
          .then(function (job) {
            renderIngestJob(job);
            if (job && (job.status === 'completed' || job.status === 'failed')) {
              window.clearInterval(timer);
              resolve(job);
            } else if (attempts > 1200) {
              window.clearInterval(timer);
              reject(new Error('ingest job timed out'));
            }
          })
          .catch(function (error) {
            window.clearInterval(timer);
            reject(error);
          });
      }, 500);
    });
  }

  function startIngestDirectory() {
    var input = $('ingest-dir-path');
    var path = input ? String(input.value || '').trim() : '';
    if (!path) {
      notify('error', 'ENTER AN ALLOWLISTED SERVER DIRECTORY');
      return;
    }
    var body = { path: path, scopeId: writeScopeValue() };
    var chunk = $('ingest-chunk');
    if (chunk && chunk.checked) body.chunk = true;
    postIngest('/v1/ingest/dir', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body)
    });
  }

  function postIngest(path, init) {
    var host = $('ingest-results');
    if (host) {
      clear(host);
      host.appendChild(loading('SUBMITTING INGEST JOB'));
    }
    setStatus('busy', 'INGESTING');
    fetch(apiBase() + path, init).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        if (text) {
          try { data = JSON.parse(text); } catch (err) { data = null; }
        }
        if (!response.ok) {
          var message = data && (data.error || data.message) ? (data.error || data.message) : 'HTTP ' + response.status;
          throw new Error(String(message));
        }
        return data;
      });
    }).then(function (data) {
      setStatus('online', 'CONNECTED');
      if (!data || !data.jobId) {
        throw new Error('daemon did not return a jobId');
      }
      notify('ok', 'INGEST ACCEPTED · ' + (data.accepted || 0) + ' FILES · ' + ingestBytesLabel(data.bytes || 0));
      trackIngestJob(String(data.jobId));
    }).catch(function (error) {
      setStatus('offline', 'OFFLINE');
      var start = $('ingest-start');
      if (start) start.disabled = ingestFiles.length === 0;
      if (host) {
        clear(host);
        host.appendChild(errorPanel('INGEST REJECTED', error));
      }
      notify('error', 'INGEST FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
    });
  }

  function trackIngestJob(jobId) {
    ingestActiveJob = jobId;
    if (ingestPollTimer) window.clearInterval(ingestPollTimer);
    pollIngestJob(jobId);
    ingestPollTimer = window.setInterval(function () { pollIngestJob(jobId); }, 1000);
  }

  function stopIngestPolling() {
    if (ingestPollTimer) window.clearInterval(ingestPollTimer);
    ingestPollTimer = 0;
  }

  function pollIngestJob(jobId) {
    request('/v1/ingest/status?jobId=' + enc(jobId)).then(function (job) {
      renderIngestJob(job);
      var status = String((job && job.status) || '');
      if (status === 'completed' || status === 'failed') {
        stopIngestPolling();
        loadIngestJobs();
        if (status === 'completed') {
          notify('ok', 'INGEST COMPLETE · ' + (job.evidenceCount || 0) + ' EVIDENCE · +' + (job.graphEntities || 0) + ' ENTITIES · +' + (job.graphRelations || 0) + ' RELATIONS');
        } else {
          notify('error', 'INGEST FAILED · ' + (job.errors && job.errors.length ? job.errors[0].message : 'see job results'));
        }
      }
    }).catch(function () {});
  }

  function renderIngestJob(job) {
    if (!job) return;
    var processed = Number(job.processedFiles) || 0;
    var total = Number(job.totalFiles) || 0;
    var status = String(job.status || 'queued');
    var terminal = status === 'completed' || status === 'failed';
    var percent = total > 0 ? Math.floor((processed / total) * 100) : (terminal ? 100 : 0);
    if (status === 'completed') percent = 100;
    if (percent > 100) percent = 100;
    if (percent < 0) percent = 0;
    var bar = $('ingest-progress-bar');
    var track = $('ingest-progress');
    if (bar) bar.style.width = percent + '%';
    if (track) track.setAttribute('aria-valuenow', String(percent));
    var badgeNode = $('ingest-job-badge');
    if (badgeNode) badgeNode.textContent = status.toUpperCase();
    var label = $('ingest-progress-label');
    if (label) {
      label.textContent = status.toUpperCase() + ' · ' + processed + '/' + total + ' FILES · ' + (job.evidenceCount || 0) + ' EVIDENCE · ' + (job.failedFiles || 0) + ' FAILED';
    }
    var host = $('ingest-results');
    if (!host) return;
    clear(host);
    var strip = el('div', 'stats-strip');
    [['PROCESSED', processed], ['EVIDENCE', job.evidenceCount || 0], ['GRAPH ENT', job.graphEntities === undefined ? '—' : job.graphEntities], ['GRAPH REL', job.graphRelations === undefined ? '—' : job.graphRelations], ['FAILED', job.failedFiles || 0], ['DUPLICATES', job.duplicateFiles || 0], ['BLOCKED', job.blockedFiles || 0], ['BYTES', ingestBytesLabel(job.bytes || 0)]].forEach(function (row) {
      var stat = el('div', 'stat');
      stat.appendChild(el('div', 'stat__label', row[0]));
      stat.appendChild(el('div', 'stat__value', row[1]));
      strip.appendChild(stat);
    });
    host.appendChild(strip);
    host.appendChild(kv([
      ['JOB', job.id],
      ['KIND', job.kind],
      ['SCOPE', job.scopeId],
      ['STARTED', formatTime(job.startedAt)],
      ['FINISHED', formatTime(job.finishedAt)]
    ]));
    if (job.graphBuildError) {
      host.appendChild(el('p', 'small muted', 'GRAPH BUILD WARNING · ' + job.graphBuildError));
    }
    var errors = Array.isArray(job.errors) ? job.errors : [];
    host.appendChild(el('h3', 'section-label', 'ERRORS · ' + errors.length));
    if (!errors.length) {
      host.appendChild(el('div', 'empty', 'NO FILE-LEVEL ERRORS'));
    } else {
      var list = el('div', 'claim-card__citations');
      errors.slice(0, 10).forEach(function (entry) {
        var item = el('div', 'ingest-error');
        item.appendChild(mono(safeIngestName(entry && entry.filename ? entry.filename : 'unknown')));
        item.appendChild(el('p', 'small muted', entry && entry.message ? entry.message : 'unknown error'));
        list.appendChild(item);
      });
      host.appendChild(list);
    }
  }

  function loadIngestJobs() {
    var host = $('ingest-jobs');
    if (!host) return;
    var reqGen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    settle('/v1/ingest/jobs?limit=10').then(function (result) {
      if (typeof currentClientGeneration === 'function' && reqGen !== currentClientGeneration()) return;
      clear(host);
      if (!result.ok) {
        host.appendChild(errorPanel('JOB HISTORY UNAVAILABLE', result.error));
        return;
      }
      var jobs = (result.data && result.data.jobs) || [];
      if (!jobs.length) {
        host.appendChild(el('div', 'empty', 'NO INGEST JOBS YET'));
        return;
      }
      var table = el('table', 'data-table');
      var head = el('tr');
      ['JOB', 'KIND', 'STATUS', 'FILES', 'EVIDENCE', 'FAILED', 'CREATED'].forEach(function (title) {
        head.appendChild(el('th', null, title));
      });
      table.appendChild(head);
      jobs.forEach(function (job) {
        var row = el('tr');
        row.appendChild(el('td', null, mono(shortId(job.id))));
        row.appendChild(el('td', null, job.kind || '—'));
        row.appendChild(el('td', null, String(job.status || '—').toUpperCase()));
        row.appendChild(el('td', null, (job.processedFiles || 0) + '/' + (job.totalFiles || 0)));
        row.appendChild(el('td', null, job.evidenceCount || 0));
        row.appendChild(el('td', null, job.failedFiles || 0));
        row.appendChild(el('td', null, formatTime(job.createdAt)));
        table.appendChild(row);
      });
      host.appendChild(table);
      if (ingestActiveJob) {
        var active = jobs.filter(function (job) { return job.id === ingestActiveJob; })[0];
        if (active && (active.status === 'running' || active.status === 'queued')) renderIngestJob(active);
      }
    });
  }

  function refreshIngestedGraph() {
    state.graph = null;
    notify('ok', 'GRAPH CACHE CLEARED · RELOADING');
    if (state.view === 'graph') {
      loadGraph();
    } else {
      activateView('graph');
    }
  }
`;
