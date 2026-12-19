/**
 * Client runtime, part 9: durable job history.
 *
 * The global job bar only shows the live in-flight job. Opening its Details
 * drawer also loads the durable job ledger (`GET /v1/jobs?limit=20`) so an
 * operator can inspect past ingest / enrich / reembed / forget jobs, including
 * `interrupted` rows recovered after a restart. Clicking a job fetches
 * `GET /v1/jobs/:id` and renders the detail in place. An older daemon that
 * answers 404 degrades cleanly to an "unavailable" note.
 */

export const CLIENT_JOBS = `
  var JOBS_HISTORY_LIMIT = 20;
  var JOBS_DETAIL_ID = '';

  function jobStatusLabel(status) {
    var text = String(status === undefined || status === null ? '' : status);
    return text ? text.toUpperCase() : 'UNKNOWN';
  }

  function jobFieldText(job, keys) {
    for (var i = 0; i < keys.length; i += 1) {
      var value = job ? job[keys[i]] : undefined;
      if (value !== undefined && value !== null && String(value).length > 0) return String(value);
    }
    return '';
  }

  function clearJobDetail() {
    JOBS_DETAIL_ID = '';
    var panel = $('global-job-detail');
    if (!panel) return;
    clear(panel);
    panel.hidden = true;
    panel.setAttribute('hidden', 'hidden');
  }

  function renderJobDetail(job) {
    var panel = $('global-job-detail');
    if (!panel) return;
    clear(panel);
    var jobId = jobFieldText(job, ['jobId', 'id']) || JOBS_DETAIL_ID;
    var kind = jobFieldText(job, ['kind']) || 'job';
    var status = jobFieldText(job, ['status']) || 'unknown';
    var phase = jobFieldText(job, ['phase']);
    var scopeId = jobFieldText(job, ['scopeId', 'scope_id']);
    var createdAt = jobFieldText(job, ['createdAt', 'startedAt']);
    var error = jobFieldText(job, ['error']);
    var lastStatus = jobFieldText(job, ['lastStatus']);
    var rows = [
      ['Job', jobId],
      ['Kind', kind],
      ['Status', jobStatusLabel(status)],
      ['Phase', phase || '—'],
      ['Scope', scopeId || '—'],
      ['Created', createdAt ? formatTime(Number(createdAt)) : '—']
    ];
    if (lastStatus) rows.push(['Outcome', jobStatusLabel(lastStatus)]);
    if (status === 'interrupted' || lastStatus === 'interrupted') {
      rows.push(['Interrupted', 'yes — process ended before the job finished']);
    }
    if (error) rows.push(['Error', error]);
    panel.appendChild(el('p', 'eyebrow', 'JOB ' + shortId(jobId)));
    panel.appendChild(kv(rows));
    panel.hidden = false;
    panel.removeAttribute('hidden');
  }

  function openJobDetail(jobId) {
    var id = String(jobId || '');
    var panel = $('global-job-detail');
    if (!id) return Promise.resolve({ ok: false, reason: 'missing id' });
    JOBS_DETAIL_ID = id;
    if (panel) {
      clear(panel);
      panel.appendChild(el('p', 'small muted', 'Loading job ' + shortId(id) + '…'));
      panel.hidden = false;
      panel.removeAttribute('hidden');
    }
    return settle('/v1/jobs/' + enc(id)).then(function (result) {
      if (JOBS_DETAIL_ID !== id) return result;
      if (!result.ok) {
        var err = result.error || {};
        var message = err.status === 404
          ? 'Job not found (or outside this key\\'s scopes).'
          : (err.message ? String(err.message) : 'daemon did not answer');
        renderJobDetail({
          jobId: id,
          kind: 'job',
          status: err.status === 404 ? 'not_found' : 'error',
          error: message
        });
        return result;
      }
      var data = result.data || {};
      var job = data.job && typeof data.job === 'object' ? data.job : data;
      renderJobDetail(job);
      return result;
    });
  }

  function renderJobsHistory(jobs) {
    var list = $('global-jobs-list');
    var note = $('global-jobs-note');
    if (!list) return;
    clear(list);
    if (note) note.textContent = '';
    if (!jobs.length) {
      list.appendChild(el('div', 'empty', 'NO BACKGROUND JOBS YET'));
      return;
    }
    jobs.forEach(function (job) {
      if (!job || typeof job !== 'object') return;
      var jobId = jobFieldText(job, ['jobId', 'id']);
      var kind = jobFieldText(job, ['kind']) || 'job';
      var status = jobFieldText(job, ['status']) || 'unknown';
      var phase = jobFieldText(job, ['phase']);
      var scopeId = jobFieldText(job, ['scopeId', 'scope_id']);
      var createdAt = jobFieldText(job, ['createdAt', 'startedAt']);
      var error = jobFieldText(job, ['error']);
      var parts = [
        kind,
        jobStatusLabel(status)
      ];
      if (phase) parts.push('phase=' + phase);
      if (scopeId) parts.push(scopeId);
      if (createdAt) parts.push(formatTime(Number(createdAt)));
      if (status === 'interrupted') parts.push('interrupted');
      if (error) parts.push('error: ' + error);
      var row = el('button', 'job-history__row', parts.join(' · '));
      row.type = 'button';
      row.setAttribute('role', 'listitem');
      row.setAttribute('data-job-id', jobId);
      row.setAttribute('data-kind', kind);
      row.setAttribute('data-status', status);
      if (status === 'interrupted') row.setAttribute('data-interrupted', 'true');
      if (JOBS_DETAIL_ID === jobId) row.setAttribute('aria-pressed', 'true');
      row.addEventListener('click', function (event) {
        if (event && event.preventDefault) event.preventDefault();
        openJobDetail(jobId);
      });
      list.appendChild(row);
    });
  }

  function loadJobsHistory() {
    var list = $('global-jobs-list');
    if (!list) return Promise.resolve({ ok: false, reason: 'no host' });
    var note = $('global-jobs-note');
    var reqGen = typeof currentClientGeneration === 'function' ? currentClientGeneration() : 0;
    clear(list);
    list.appendChild(el('div', 'empty', 'LOADING JOB HISTORY…'));
    return settle('/v1/jobs?limit=' + JOBS_HISTORY_LIMIT).then(function (result) {
      if (typeof currentClientGeneration === 'function' && reqGen !== currentClientGeneration()) {
        return { ok: false, stale: true };
      }
      clear(list);
      if (!result.ok) {
        var err = result.error || {};
        if (err.status === 404) {
          // Older daemon without the unified jobs API: degrade quietly.
          if (note) note.textContent = 'Job history unavailable on this daemon version.';
          list.appendChild(el('div', 'empty', 'JOB HISTORY UNAVAILABLE (OLDER DAEMON)'));
          return { ok: false, notSupported: true };
        }
        if (note) note.textContent = 'Could not load job history.';
        list.appendChild(el('div', 'empty', 'JOB HISTORY UNAVAILABLE'));
        return result;
      }
      var data = result.data || {};
      var jobs = Array.isArray(data.jobs) ? data.jobs : [];
      renderJobsHistory(jobs);
      if (note) {
        var total = typeof data.total === 'number' ? data.total : jobs.length;
        note.textContent = jobs.length < total
          ? 'Showing ' + jobs.length + ' of ' + total + ' jobs'
          : jobs.length + ' job' + (jobs.length === 1 ? '' : 's');
      }
      return result;
    });
  }

  function bindJobsHistory() {
    var refresh = $('global-jobs-refresh');
    if (refresh && refresh.addEventListener) {
      refresh.addEventListener('click', function (event) {
        if (event && event.preventDefault) event.preventDefault();
        loadJobsHistory();
      });
    }
  }
`;
