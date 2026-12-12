/**
 * Client runtime, part 9: documents browser, file upload & GitHub sync.
 *
 * Files (or whole folders, recursively) are chunked client-side into
 * 100-file / ≤6 MB batches and submitted sequentially to the shared ingest
 * job model (`POST /v1/ingest/batch`), with live progress polled from
 * `GET /v1/ingest/status`. The same model backs allowlisted server directory
 * imports (`POST /v1/ingest/dir`). Git connections for GitHub, GitLab and
 * Gitea are managed through `/v1/sources/git*` (tolerant of least-privilege
 * tokens, with plain-language error notices), and opt-in connector plugins
 * (Paperless-ngx first) render straight from `/v1/connectors` schemas. Every
 * filename and provider message reaches the DOM through `textContent` — never
 * innerHTML.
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
    if (start) start.disabled = docFiles.length === 0 || !docCanWrite();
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
    var scopeId = writeTargetScope('upload-target-scope');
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
    var body = { path: path, scopeId: writeTargetScope('upload-target-scope') };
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

  // ---- Git forges (GitHub / GitLab / Gitea) ------------------------------

  var DOC_GIT_VENDOR_LABELS = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea' };

  var DOC_GIT_SCOPE_HINTS = {
    github: 'Fine-grained: Contents (Read-only) + Metadata (Read-only). Wikis need classic repo scope.',
    gitlab: 'Classic: read_api + read_repository (read_user not needed). Fine-grained: Code: Download, Project: Read, Repository: Read (+ Wiki: Read).',
    gitea: 'Repository: Read (read:user not needed).'
  };

  var DOC_GIT_REPO_PLACEHOLDERS = {
    github: 'https://github.com/owner/repo',
    gitlab: 'https://gitlab.com/group/subgroup/project',
    gitea: 'https://gitea.example.org/owner/repo'
  };

  var DOC_GIT_BASE_PLACEHOLDERS = {
    github: 'https://github.example.org (optional — leave blank for github.com)',
    gitlab: 'https://gitlab.example.org (optional — defaults to gitlab.com)',
    gitea: 'https://gitea.example.org or http://192.168.x.x:3000'
  };

  var DOC_GIT_TOKEN_PLACEHOLDERS = {
    github: 'ghp_… · stored encrypted',
    gitlab: 'glpat-… · stored encrypted',
    gitea: 'Gitea token · stored encrypted'
  };

  var docGitActiveVendor = '';

  function docGitVendor() {
    var select = $('gh-vendor');
    var raw = select ? String(select.value || '').toLowerCase() : 'github';
    return DOC_GIT_VENDOR_LABELS[raw] ? raw : 'github';
  }

  function docGitVendorLabel(vendor) {
    var raw = String(vendor === undefined || vendor === null ? '' : vendor).trim();
    var key = raw.toLowerCase();
    if (DOC_GIT_VENDOR_LABELS[key]) return DOC_GIT_VENDOR_LABELS[key];
    // Never relabel an unknown forge as GitHub — show it safely instead.
    return raw || 'git';
  }

  function docGitBaseLooksLikeVendor(value, vendor) {
    var text = String(value || '').trim().toLowerCase();
    if (!text) return true;
    var host = text.replace(/^[a-z][a-z0-9+.-]*:\\/\\//, '').split('/')[0];
    if (vendor === 'github') return host.indexOf('github') !== -1;
    if (vendor === 'gitlab') return host.indexOf('gitlab') !== -1;
    if (vendor === 'gitea') return host.indexOf('gitea') !== -1 || host.indexOf('codeberg') !== -1;
    return false;
  }

  /**
   * A GitLab URL must never be submitted as GitHub after a vendor switch:
   * on change, the instance URL only survives when it already names the
   * newly selected forge (or is empty).
   */
  function docGitClearBaseUrlForVendor(vendor) {
    var input = $('gh-base-url');
    if (!input) return false;
    var value = String(input.value || '').trim();
    if (!value) return false;
    if (docGitBaseLooksLikeVendor(value, vendor)) return false;
    input.value = '';
    return true;
  }

  function docGitBaseUrl() {
    var input = $('gh-base-url');
    if (!input) return '';
    return String(input.value || '').trim().replace(/\\/+$/, '');
  }

  function docGitWikiEnabled() {
    var box = $('gh-wiki-enabled');
    return Boolean(box && box.checked);
  }

  /**
   * The instance URL stays visible for every vendor (GitHub Enterprise too);
   * one vendor switch drives the placeholders, hint and safe URL clearing.
   */
  function docSyncGitVendorUi() {
    var vendor = docGitVendor();
    var wrap = $('gh-base-url-wrap');
    if (wrap) {
      wrap.hidden = false;
      wrap.removeAttribute('hidden');
    }
    var previous = docGitActiveVendor;
    docGitActiveVendor = vendor;
    if (previous && previous !== vendor) docGitClearBaseUrlForVendor(vendor);
    var baseInput = $('gh-base-url');
    if (baseInput) baseInput.placeholder = DOC_GIT_BASE_PLACEHOLDERS[vendor];
    var tokenInput = $('gh-token');
    if (tokenInput) tokenInput.placeholder = DOC_GIT_TOKEN_PLACEHOLDERS[vendor];
    var repoInput = $('gh-repo-url');
    if (repoInput) repoInput.placeholder = DOC_GIT_REPO_PLACEHOLDERS[vendor];
    var hint = $('gh-scope-hint');
    if (hint) hint.textContent = DOC_GIT_SCOPE_HINTS[vendor];
    var panel = $('view-documents');
    if (panel) panel.setAttribute('data-git-vendor', vendor);
    return vendor;
  }

  function docGitRawText(raw) {
    if (raw === undefined || raw === null) return '';
    if (typeof raw === 'string') return raw;
    if (typeof raw === 'object' && raw.message !== undefined) return String(raw.message);
    try { return JSON.stringify(raw); } catch (err) { return String(raw); }
  }

  /**
   * Client-side mirror of the daemon's explainGitError: when a response does
   * not come back with an 'explained' field, the operator still gets plain language and
   * the exact minimum scopes instead of opaque provider JSON.
   */
  function docExplainGitError(raw) {
    var text = docGitRawText(raw);
    var lower = text.toLowerCase();
    if (/insufficient_granular_scope|insufficient_scope|required scope|missing.*scope/.test(lower)) {
      return {
        title: 'Token is authenticated but is missing a required scope',
        fix: 'GitLab: classic read_api + read_repository (read_user is not needed) or fine-grained Code: Download, Project: Read, Repository: Read (+ Wiki: Read). Gitea: Repository: Read (read:user is not needed). GitHub: Contents (Read-only) + Metadata (Read-only); wikis need the classic repo scope.',
        raw: text
      };
    }
    if (/resource not accessible|forbidden|\\b403\\b/.test(lower)) {
      return {
        title: 'Token cannot read this repository',
        fix: 'Grant the token read access to the repository contents (GitHub: Contents + Metadata read-only; a classic token needs repo scope for wikis). Private repositories must be explicitly selected when the token is created.',
        raw: text
      };
    }
    if (/\\b401\\b|bad credentials|unauthorized|authentication failed|could not read username/.test(lower)) {
      return {
        title: 'The token was rejected or has expired',
        fix: 'Create a fresh personal access token for this forge, paste it again and retry. Tokens are stored encrypted and never returned by the API.',
        raw: text
      };
    }
    if (/\\b404\\b|not found|project not found|repository not found/.test(lower)) {
      return {
        title: 'Repository not found (or hidden from this token)',
        fix: 'Check the repository URL and the branch, and make sure the token can see this repository. For self-hosted forges set the Instance URL so the right API is queried.',
        raw: text
      };
    }
    if (/could not resolve host|econnrefused|connection refused|network|timeout|timed out|ssrf|certificate|fetch failed/.test(lower)) {
      return {
        title: 'The forge is unreachable from this daemon',
        fix: 'Check the Instance URL, that the forge is running, and that this daemon can reach it on the network. Plain http:// is allowed for self-hosted LAN forges.',
        raw: text
      };
    }
    if (/terminal prompts disabled|could not read from remote|fatal:.*clone|clone failed/.test(lower)) {
      return {
        title: 'Git clone authentication failed',
        fix: 'The token may be valid for the REST API but not for git clone. Use a token with repository read access and check the branch name exists.',
        raw: text
      };
    }
    return {
      title: 'Git repository sync failed',
      fix: 'Check the repository URL, the branch name and the token, then retry. Expand the raw provider response for the exact wording.',
      raw: text
    };
  }

  function docNoticeNode(info) {
    var box = el('div', 'notice notice--error');
    box.setAttribute('data-state', 'error');
    box.appendChild(el('p', 'notice__title', info && info.title ? info.title : 'Sync failed'));
    if (info && info.fix) box.appendChild(el('p', 'notice__fix', info.fix));
    var details = el('details', 'details notice__raw');
    details.appendChild(el('summary', null, 'Raw provider response'));
    var body = el('div', 'details__body');
    var raw = info && info.raw !== undefined && info.raw !== null ? info.raw : '';
    body.appendChild(el('pre', 'notice__pre', String(raw || 'no provider detail')));
    details.appendChild(body);
    box.appendChild(details);
    return box;
  }

  function docGitErrorNode(raw) {
    return docNoticeNode(docExplainGitError(raw));
  }

  function docGitExplained(error) {
    var data = error && error.data ? error.data : null;
    var nested = data && data.error && typeof data.error === 'object' ? data.error : null;
    var explained = (nested && nested.explained) || (data && data.explained) || null;
    var code = (nested && nested.code) || (data && data.code) || '';
    var message = (nested && nested.message) || (data && data.message) || (error && error.message) || '';
    if (code === 'forge_auth_failed') {
      // A forge 401 is forwarded as 403 so it never logs the operator out;
      // the code is authoritative — the PAT itself is invalid or expired.
      return {
        title: 'The token was rejected or has expired',
        fix: 'Create a fresh personal access token for this forge, paste it again and retry. Tokens are stored encrypted and never returned by the API.',
        raw: docGitRawText(message)
      };
    }
    if (explained) return explained;
    return docExplainGitError(message || error);
  }

  function docRenderGitError(explained) {
    var host = $('gh-error-notice');
    if (!host) return;
    clear(host);
    var info = explained && explained.title ? explained : docExplainGitError(explained);
    host.hidden = false;
    host.removeAttribute('hidden');
    host.setAttribute('data-state', 'error');
    host.appendChild(el('p', 'notice__title', info.title || 'Git repository sync failed'));
    if (info.fix) host.appendChild(el('p', 'notice__fix', info.fix));
    var details = el('details', 'details notice__raw');
    details.appendChild(el('summary', null, 'Raw provider response'));
    var body = el('div', 'details__body');
    body.appendChild(el('pre', 'notice__pre', String(info.raw || 'no provider detail')));
    details.appendChild(body);
    host.appendChild(details);
  }

  function docClearGitError() {
    var host = $('gh-error-notice');
    if (!host) return;
    clear(host);
    host.hidden = true;
    host.setAttribute('hidden', 'hidden');
    host.setAttribute('data-state', 'idle');
  }

  function docGitVerifyStatus(state, text) {
    var box = $('gh-verify-status');
    if (!box) return;
    clear(box);
    if (!state || state === 'idle') {
      box.hidden = true;
      box.setAttribute('data-state', 'idle');
      return;
    }
    box.hidden = false;
    box.removeAttribute('hidden');
    box.setAttribute('data-state', state);
    box.textContent = text || '';
  }

  function docVerifyGitToken() {
    var tokenInput = $('gh-token');
    var token = tokenInput ? String(tokenInput.value || '').trim() : '';
    var btn = $('gh-verify-btn');
    docClearGitError();
    if (!token) {
      docGitVerifyStatus('error', 'Paste a personal access token first.');
      notify('error', 'PASTE A TOKEN BEFORE TESTING');
      return;
    }
    var body = { vendor: docGitVendor(), token: token };
    var baseUrl = docGitBaseUrl();
    if (baseUrl) body.baseUrl = baseUrl;
    if (btn) btn.disabled = true;
    docGitVerifyStatus('pending', 'Testing token…');
    settle('/v1/sources/git/verify', { method: 'POST', body: body }).then(function (result) {
      if (btn) btn.disabled = false;
      if (!result.ok) {
        var message = result.error && result.error.message ? result.error.message : 'daemon did not answer';
        docGitVerifyStatus('error', 'Token test failed · ' + message);
        docRenderGitError(docGitExplained(result.error));
        return;
      }
      var data = result.data || {};
      if (data.valid) {
        // Least-privilege tokens return 403 on GET /user; the token is still
        // accepted and repository access is verified on connect.
        var suffix = data.login ? ' · ' + String(data.login) : '';
        docGitVerifyStatus('ok', 'Token accepted' + suffix + (data.message ? ' · ' + String(data.message) : ''));
        notify('ok', 'TOKEN ACCEPTED');
        return;
      }
      docGitVerifyStatus('error', 'Token rejected · ' + (data.message || 'check the token and scopes'));
      docRenderGitError(data.explained || docExplainGitError(data.message || data.raw || 'Token rejected'));
    });
  }

  function docPickGitRepo(repo) {
    if (!repo) return;
    var url = repo.cloneUrl || repo.webUrl || ((repo.owner ? repo.owner + '/' : '') + (repo.name || ''));
    var repoInput = $('gh-repo-url');
    if (repoInput && url) repoInput.value = String(url);
    var branchInput = $('gh-branch');
    if (branchInput && repo.defaultBranch) branchInput.value = String(repo.defaultBranch);
    var browseHost = $('gh-browse-list');
    if (browseHost) {
      clear(browseHost);
      browseHost.removeAttribute('data-page');
    }
    docClearGitError();
    notify('ok', 'REPOSITORY SELECTED · ' + (repo.fullName || repo.name || url));
  }

  function docBrowseGitRepos() {
    var host = $('gh-browse-list');
    var btn = $('gh-browse-btn');
    if (!host) return;
    var vendor = docGitVendor();
    var tokenInput = $('gh-token');
    var token = tokenInput ? String(tokenInput.value || '').trim() : '';
    var body = { vendor: vendor, page: Number(host.getAttribute('data-page')) || 1 };
    var baseUrl = docGitBaseUrl();
    if (baseUrl) body.baseUrl = baseUrl;
    if (token) body.token = token;
    if (btn) btn.disabled = true;
    clear(host);
    host.appendChild(loading('BROWSING ' + docGitVendorLabel(vendor).toUpperCase() + ' REPOSITORIES'));
    settle('/v1/sources/git/browse', { method: 'POST', body: body }).then(function (result) {
      if (btn) btn.disabled = false;
      clear(host);
      if (!result.ok) {
        docRenderGitError(docGitExplained(result.error));
        host.appendChild(errorPanel('REPOSITORIES UNAVAILABLE', result.error));
        return;
      }
      var data = result.data || {};
      var repos = Array.isArray(data.repos) ? data.repos : [];
      if (!repos.length) {
        host.appendChild(el('div', 'empty', 'No repositories visible to this token — check the token scopes and the Instance URL.'));
        return;
      }
      repos.forEach(function (repo) {
        if (!repo) return;
        var name = String(repo.fullName || ((repo.owner ? repo.owner + '/' : '') + (repo.name || '')) || 'repository');
        var option = button(name, 'gh-repo-option', function () { docPickGitRepo(repo); });
        var meta = [repo.isPrivate ? 'PRIVATE' : 'PUBLIC'];
        if (repo.defaultBranch) meta.push(String(repo.defaultBranch));
        option.appendChild(el('span', 'badge badge--source', meta.join(' · ')));
        host.appendChild(option);
      });
      // Ask for the next page only when the forge filled this one.
      if (repos.length >= 50) {
        host.setAttribute('data-page', String(body.page + 1));
        host.appendChild(button('Next page of repositories', 'btn--ghost', function () { docBrowseGitRepos(); }));
      } else {
        host.removeAttribute('data-page');
      }
    });
  }

  /**
   * Derive a clean canonical scope id from a repository reference:
   * https://github.com/owner/my-repo.git → scope:repo-my-repo.
   */
  function docRepoScopeId(repoUrl) {
    var raw = String(repoUrl || '').trim();
    var path = raw;
    if (/^[a-z]+:\\/\\//i.test(raw)) {
      try { path = new URL(raw).pathname; } catch (err) { path = raw; }
    }
    path = path.replace(/[?#].*$/, '');
    path = path.replace(/^\\/+|\\/+$/g, '').replace(/\\.git$/i, '');
    var parts = path.split('/').filter(function (part) { return part.length > 0; });
    var name = parts.length ? parts[parts.length - 1] : path;
    var slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) slug = 'repo';
    return 'scope:repo-' + slug;
  }

  /** Create (or reuse) the private scope a repository should be ingested into. */
  function docCreateScopeForRepo(repoUrl) {
    var id = docRepoScopeId(repoUrl);
    var name = id.indexOf('scope:') === 0 ? id.slice(6) : id;
    return settle('/v1/scopes', { method: 'POST', body: { id: id, name: name, kind: 'private' } }).then(function (result) {
      if (!result.ok) {
        var status = result.error && result.error.status;
        // A second connect into the same repository reuses its scope.
        if (status !== 409) {
          notify('error', 'SCOPE CREATE FAILED · ' + (result.error && result.error.message ? result.error.message : 'daemon did not answer'));
          return '';
        }
      }
      var refresher = typeof loadScopes === 'function' ? loadScopes() : null;
      return Promise.resolve(refresher).then(function () {
        var target = $('git-target-scope');
        if (target) target.value = id;
        var shared = $('write-scope-input');
        if (shared) shared.value = id;
        notify('ok', 'SCOPE CREATED · ' + id);
        return id;
      });
    });
  }

  /** The quick create button: derive + create without connecting immediately. */
  function docQuickCreateRepoScope() {
    var repoInput = $('gh-repo-url');
    var repoUrl = repoInput ? String(repoInput.value || '').trim() : '';
    if (!repoUrl) {
      notify('error', 'ENTER A REPOSITORY URL FIRST');
      return;
    }
    docCreateScopeForRepo(repoUrl).then(function (id) {
      if (!id) return;
      var create = $('gh-create-scope');
      if (create) create.checked = false;
    });
  }

  function docConnectGit() {
    var repoInput = $('gh-repo-url');
    var branchInput = $('gh-branch');
    var globsInput = $('gh-globs');
    var tokenInput = $('gh-token');
    var intervalInput = $('gh-interval');
    var vendor = docSyncGitVendorUi();
    var repoUrl = repoInput ? String(repoInput.value || '').trim() : '';
    var branch = branchInput ? String(branchInput.value || '').trim() : '';
    var globs = docParseGlobs(globsInput ? globsInput.value : '');
    var token = tokenInput ? String(tokenInput.value || '').trim() : '';
    var interval = intervalInput ? parseInt(String(intervalInput.value || '0'), 10) : 0;
    var wikiEnabled = docGitWikiEnabled();
    docClearGitError();
    if (!repoUrl) {
      notify('error', 'ENTER A REPOSITORY URL · e.g. ' + DOC_GIT_REPO_PLACEHOLDERS[vendor]);
      return;
    }
    if (isNaN(interval) || interval < 0) interval = 0;
    var connect = $('gh-connect-btn');
    if (connect) connect.disabled = true;
    var createCheckbox = $('gh-create-scope');
    var createNew = Boolean(createCheckbox && createCheckbox.checked);

    function connectInto(targetScope) {
      var body = {
        scopeId: targetScope,
        vendor: vendor,
        repoUrl: repoUrl,
        globs: globs.length ? globs : ['**/*.md', '**/*.mdx', '**/*.txt', '**/*.pdf'],
        autoSyncMinutes: interval,
        wikiEnabled: wikiEnabled
      };
      // Blank branch lets the daemon resolve the repo's default branch.
      if (branch) body.branch = branch;
      var baseUrl = docGitBaseUrl();
      if (baseUrl) body.baseUrl = baseUrl;
      if (token) body.token = token;
      notify('info', 'CONNECTING REPOSITORY · ' + docGitVendorLabel(vendor).toUpperCase() + ' · ' + targetScope);
      request('/v1/sources/git', { method: 'POST', body: body }).then(function (data) {
        var connection = data && data.connection ? data.connection : data;
        var id = connection && connection.id ? String(connection.id) : '';
        if (connect) connect.disabled = false;
        // Only a successful connect may consume the pasted token.
        if (tokenInput) tokenInput.value = '';
        notify('ok', 'REPOSITORY CONNECTED · ' + (connection && (connection.name || connection.repoUrl) ? (connection.name || connection.repoUrl) : repoUrl));
        loadGitConnections();
        if (id) docOfferFirstSync(id);
      }).catch(function (error) {
        if (connect) connect.disabled = false;
        notify('error', 'CONNECT FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
        docRenderGitError(docGitExplained(error));
      });
    }

    if (createNew) {
      docCreateScopeForRepo(repoUrl).then(function (id) {
        if (!id) {
          if (connect) connect.disabled = false;
          return;
        }
        connectInto(id);
      });
      return;
    }
    connectInto(writeTargetScope('git-target-scope'));
  }

  function docOfferFirstSync(id) {
    docConfirm('Sync repository now?', [
      'The connection is saved. You can pull this repository immediately or let the schedule handle it.',
      'Immediate sync clones the branch and ingests matching files into the current scope.'
    ], 'Sync now').then(function (yes) {
      if (!yes) return;
      docSyncGit(id);
    });
  }

  function docGitAfterSync(data) {
    var payload = data && data.result ? data.result : (data || {});
    var failure = payload.error || payload.lastError || (data && data.connection && data.connection.lastError);
    var documents = Number(payload.documentsIngested || payload.documents || payload.evidenceCount || payload.ingested || 0);
    if (failure) {
      notify('error', 'SYNC FAILED · ' + String(failure));
      docRenderGitError(docExplainGitError(failure));
    } else if (isFinite(documents) && documents > 0) {
      notify('ok', 'SYNC COMPLETE · ' + docCountLabel(documents) + ' DOCUMENTS');
      docAfterIngest();
    } else {
      notify('ok', 'SYNC COMPLETE');
    }
    loadGitConnections();
  }

  function docSyncGit(connection) {
    var id = connection && connection.id ? String(connection.id) : (connection ? String(connection) : '');
    if (!id) return;
    notify('info', 'SYNC STARTING');
    request('/v1/sources/git/' + enc(id) + '/sync', { method: 'POST' }).then(function (data) {
      if (data && data.jobId) {
        notify('ok', 'SYNC ACCEPTED');
        docPollJob(String(data.jobId)).then(function () {
          docAfterIngest();
          loadGitConnections();
        }).catch(function (error) {
          notify('error', 'SYNC FAILED · ' + (error && error.message ? error.message : 'unknown'));
          loadGitConnections();
        });
        return;
      }
      docGitAfterSync(data);
    }).catch(function (error) {
      notify('error', 'SYNC FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
      docRenderGitError(docGitExplained(error));
      loadGitConnections();
    });
  }

  function docAbortGit(connection) {
    var id = connection && connection.id ? String(connection.id) : (connection ? String(connection) : '');
    if (!id) return;
    request('/v1/sources/git/' + enc(id) + '/abort', { method: 'POST' }).then(function () {
      notify('ok', 'SYNC ABORTED · CONNECTION UNLOCKED');
      loadGitConnections();
    }).catch(function (error) {
      notify('error', 'ABORT FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
      loadGitConnections();
    });
  }

  function docRemoveGit(connection) {
    var id = connection && connection.id ? String(connection.id) : '';
    if (!id) return;
    var name = connection.name || connection.repoUrl || id;
    docConfirm('Remove repository?', [
      'Disconnect ' + name + ' from the current scope.',
      'Already ingested documents stay until you delete them in the documents table.'
    ], 'Remove').then(function (yes) {
      if (!yes) return;
      request('/v1/sources/git/' + enc(id), { method: 'DELETE' }).then(function () {
        notify('ok', 'REPOSITORY REMOVED');
        loadGitConnections();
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

  function docVendorBadge(vendor) {
    var raw = String(vendor === undefined || vendor === null || vendor === '' ? 'git' : vendor).trim();
    var badge = el('span', 'badge badge--vendor', docGitVendorLabel(raw).toUpperCase());
    badge.setAttribute('data-vendor', raw.toLowerCase());
    return badge;
  }

  function docGitRow(connection) {
    var row = el('div', 'claim-card gh-row');
    var head = el('div', 'claim-card__head');
    var body = el('div', 'gh-row__body');
    body.appendChild(el('strong', 'gh-row__name', connection.name || connection.repoUrl || 'repository'));
    body.appendChild(el('p', 'gh-row__meta', connection.repoUrl || connection.baseUrl || ''));
    head.appendChild(body);
    var tags = el('div', 'gh-row__tags');
    tags.appendChild(docVendorBadge(connection.vendor));
    if (connection.wikiEnabled) tags.appendChild(el('span', 'badge badge--wiki', 'WIKI'));
    tags.appendChild(docStatusPill(connection.lastStatus));
    head.appendChild(tags);
    row.appendChild(head);
    row.appendChild(kv([
      ['BRANCH', connection.branch || 'main'],
      ['DOCUMENTS', docCountLabel(connection.documentCount || 0)],
      ['LAST COMMIT', connection.lastCommitSha ? String(connection.lastCommitSha).slice(0, 7) : '—'],
      ['LAST SYNC', connection.lastSyncedAt ? formatTime(connection.lastSyncedAt) : 'never']
    ]));
    if (connection.lastError) row.appendChild(docGitErrorNode(connection.lastError));
    var actions = el('div', 'claim-card__actions');
    actions.appendChild(gateWriteControl(button('Sync now', 'btn--accent', function () { docSyncGit(connection); })));
    var abortBtn = gateWriteControl(button('Abort', '', function () { docAbortGit(connection); }));
    abortBtn.title = 'Abort an in-flight sync and unlock the connection.';
    abortBtn.setAttribute('data-active', String(connection.lastStatus || '').toLowerCase() === 'syncing' ? 'true' : 'false');
    actions.appendChild(abortBtn);
    actions.appendChild(gateWriteControl(button('Remove', 'btn--danger', function () { docRemoveGit(connection); })));
    row.appendChild(actions);
    return row;
  }

  function docRenderGitConnections(data, error) {
    var host = $('gh-list');
    if (!host) return;
    clear(host);
    if (error) {
      docSetSourceCount('docs-chip-git-count', '—');
      host.appendChild(errorPanel('REPOSITORIES UNAVAILABLE', error));
      return;
    }
    var connections = (data && (data.connections || data.sources)) || [];
    if (!Array.isArray(connections)) connections = [];
    docSetSourceCount('docs-chip-git-count', connections.length);
    if (!connections.length) {
      host.appendChild(el('div', 'empty', 'No repositories connected yet — pick a forge above and paste a repo URL, or browse the repositories this token can read.'));
      return;
    }
    connections.forEach(function (connection) {
      if (!connection) return;
      host.appendChild(docGitRow(connection));
    });
  }

  function loadGitConnections() {
    var host = $('gh-list');
    if (!host) return;
    clear(host);
    host.appendChild(loading('LOADING REPOSITORIES'));
    settle('/v1/sources/git?scope=' + enc(writeScopeValue())).then(function (result) {
      if (result.ok) {
        docRenderGitConnections(result.data);
        return;
      }
      var status = result.error && result.error.status;
      // Older daemons only expose the backwards-compatible GitHub alias.
      if (status === 404 || status === 405 || status === 400) {
        settle('/v1/sources/github?scope=' + enc(writeScopeValue())).then(function (legacy) {
          docRenderGitConnections(legacy.ok ? legacy.data : null, legacy.ok ? null : legacy.error);
        });
        return;
      }
      docRenderGitConnections(null, result.error);
    });
  }

  /** Backwards-compatible alias for the pre-multi-forge loader name. */
  function loadGithubConnections() {
    return loadGitConnections();
  }

  // ---- Generic connector plugins (Paperless-ngx first) -------------------

  var connPlugins = [];
  var connFieldNodes = [];

  function connPluginById(id) {
    var wanted = String(id || '');
    for (var i = 0; i < connPlugins.length; i += 1) {
      if (String(connPlugins[i].id || '') === wanted) return connPlugins[i];
    }
    return null;
  }

  function connSelectedPlugin() {
    var select = $('conn-plugin');
    return select ? connPluginById(select.value) : null;
  }

  function connSetStatus(state, text) {
    var box = $('conn-verify-status');
    if (!box) return;
    clear(box);
    if (!state || state === 'idle') {
      box.hidden = true;
      box.setAttribute('data-state', 'idle');
      return;
    }
    box.hidden = false;
    box.removeAttribute('hidden');
    box.setAttribute('data-state', state);
    box.textContent = text || '';
  }

  function connSchema(plugin) {
    return plugin && Array.isArray(plugin.configSchema) ? plugin.configSchema : [];
  }

  /** The plugin's configSchema is the only source of form fields. */
  function connRenderFields(plugin) {
    var host = $('conn-fields');
    if (!host) return;
    clear(host);
    connFieldNodes = [];
    var fields = connSchema(plugin);
    if (!fields.length) {
      host.appendChild(el('p', 'small muted', plugin
        ? 'This connector needs no extra configuration.'
        : 'Pick a connector plugin to render its configuration form.'));
      return;
    }
    fields.forEach(function (spec) {
      var key = spec && spec.key !== undefined && spec.key !== null ? String(spec.key) : '';
      if (!key) return;
      var type = String(spec.type || 'text').toLowerCase();
      var input = el('input', 'input');
      if (type === 'secret') input.className = 'input input--mono';
      else if (type === 'url' || type === 'csv') input.className = 'input input--mono';
      input.type = type === 'secret' ? 'password' : (type === 'number' ? 'number' : (type === 'boolean' ? 'checkbox' : 'text'));
      if (spec.placeholder) input.placeholder = String(spec.placeholder);
      if (spec.required) {
        input.required = true;
        input.setAttribute('aria-required', 'true');
      }
      if (spec.defaultValue !== undefined && spec.defaultValue !== null && type !== 'boolean') {
        input.value = String(spec.defaultValue);
      }
      var label;
      if (type === 'boolean') {
        label = el('label', 'switch switch--sm');
        var text = String(spec.label || key);
        if (spec.required) text += ' (required)';
        label.appendChild(input);
        var track = el('span', 'switch__track');
        track.setAttribute('aria-hidden', 'true');
        label.appendChild(track);
        label.appendChild(el('span', 'switch__label', text));
        if (spec.defaultValue === true) input.checked = true;
      } else {
        label = el('label', 'field');
        var title = String(spec.label || key);
        label.appendChild(el('span', 'field__label', spec.required ? title + ' *' : title));
        label.appendChild(input);
        if (spec.description) label.appendChild(el('p', 'small muted', String(spec.description)));
      }
      host.appendChild(label);
      connFieldNodes.push({ key: key, type: type, secret: type === 'secret', node: input });
    });
  }

  function connRenderPlugin(plugin) {
    var desc = $('conn-plugin-desc');
    var nameInput = $('conn-name');
    if (desc) {
      desc.textContent = plugin && plugin.description
        ? String(plugin.description)
        : 'Connector plugins are discovered from the daemon — nothing is loaded until one is configured.';
    }
    if (nameInput && plugin && !String(nameInput.value || '').trim()) {
      nameInput.value = String(plugin.label || plugin.id || '');
    }
    connRenderFields(plugin);
  }

  function connCollect() {
    var config = {};
    var secrets = {};
    connFieldNodes.forEach(function (field) {
      if (!field || !field.node) return;
      var node = field.node;
      var value;
      if (field.type === 'boolean') {
        value = node.checked === true;
      } else {
        value = String(node.value === undefined || node.value === null ? '' : node.value).trim();
        if (!value.length) return;
        if (field.type === 'number') {
          var numeric = Number(value);
          value = isFinite(numeric) ? numeric : value;
        } else if (field.type === 'csv') {
          value = value.split(',').map(function (item) { return item.trim(); }).filter(function (item) { return item.length > 0; });
        }
      }
      if (field.secret) secrets[field.key] = value;
      else config[field.key] = value;
    });
    return { config: config, secrets: secrets };
  }

  function connExplainError(raw) {
    var text = docGitRawText(raw);
    var lower = text.toLowerCase();
    if (/\\b401\\b|unauthorized|invalid token|authentication/.test(lower)) {
      return { title: 'The connector token was rejected', fix: 'Create a fresh API token in the source system and paste it again — tokens are stored encrypted and never returned by the API.', raw: text };
    }
    if (/\\b403\\b|forbidden|permission/.test(lower)) {
      return { title: 'The connector token is missing a permission', fix: 'Grant the token read access to documents. Paperless-ngx only needs a read-only API token.', raw: text };
    }
    if (/\\b404\\b|not found/.test(lower)) {
      return { title: 'The connector endpoint was not found', fix: 'Check the instance URL — it should point at the source system root (e.g. https://paperless.example.org).', raw: text };
    }
    if (/could not resolve|econnrefused|connection refused|timeout|timed out|fetch failed|network|ssrf/.test(lower)) {
      return { title: 'The source system is unreachable', fix: 'Check the instance URL, that the service is running and that this daemon can reach it on the network.', raw: text };
    }
    return { title: 'Connector sync failed', fix: 'Check the instance URL, the API token and its permissions, then retry. Expand the raw response for the exact wording.', raw: text };
  }

  function connErrorNode(raw) {
    return docNoticeNode(connExplainError(raw));
  }

  function docErrorText(error) {
    return error && error.message ? String(error.message) : 'daemon did not answer';
  }

  function connVerify() {
    var plugin = connSelectedPlugin();
    var btn = $('conn-verify-btn');
    if (!plugin) {
      connSetStatus('error', 'No connector plugin available on this daemon.');
      return;
    }
    var payload = connCollect();
    if (btn) btn.disabled = true;
    connSetStatus('pending', 'Testing connection…');
    settle('/v1/connectors/' + enc(plugin.id) + '/verify', { method: 'POST', body: { config: payload.config, secrets: payload.secrets } }).then(function (result) {
      if (btn) btn.disabled = false;
      if (!result.ok) {
        connSetStatus('error', 'Test failed · ' + docErrorText(result.error));
        return;
      }
      var data = result.data || {};
      if (data.ok) {
        connSetStatus('ok', data.message ? String(data.message) : 'Connection verified.');
        notify('ok', 'CONNECTION VERIFIED');
      } else {
        connSetStatus('error', data.message ? String(data.message) : 'Connection rejected — check the token and permissions.');
      }
    });
  }

  function connConnect() {
    var plugin = connSelectedPlugin();
    var btn = $('conn-connect-btn');
    if (!plugin) {
      notify('error', 'NO CONNECTOR PLUGIN AVAILABLE');
      return;
    }
    var nameInput = $('conn-name');
    var name = nameInput ? String(nameInput.value || '').trim() : '';
    var intervalInput = $('conn-interval');
    var interval = intervalInput ? parseInt(String(intervalInput.value || '0'), 10) : 0;
    if (isNaN(interval) || interval < 0) interval = 0;
    var payload = connCollect();
    var body = {
      pluginId: String(plugin.id || ''),
      scopeId: writeScopeValue(),
      name: name || String(plugin.label || plugin.id || 'connector'),
      config: payload.config,
      autoSyncMinutes: interval
    };
    if (Object.keys(payload.secrets).length) body.secrets = payload.secrets;
    if (btn) btn.disabled = true;
    notify('info', 'CONNECTING ' + body.name.toUpperCase());
    request('/v1/sources/connectors', { method: 'POST', body: body }).then(function () {
      if (btn) btn.disabled = false;
      // Secrets are stored server-side; never leave them in the DOM.
      connFieldNodes.forEach(function (field) {
        if (field && field.secret && field.node) field.node.value = '';
      });
      notify('ok', 'CONNECTOR CONNECTED · ' + body.name);
      connSetStatus('ok', 'Connector saved.');
      loadConnectorSources();
    }).catch(function (error) {
      if (btn) btn.disabled = false;
      notify('error', 'CONNECT FAILED · ' + docErrorText(error));
      connSetStatus('error', 'Connect failed · ' + docErrorText(error));
    });
  }

  function connSync(source) {
    var id = source && source.id ? String(source.id) : (source ? String(source) : '');
    if (!id) return;
    notify('info', 'SYNC STARTING');
    request('/v1/sources/connectors/' + enc(id) + '/sync', { method: 'POST' }).then(function (data) {
      if (data && data.jobId) {
        notify('ok', 'SYNC ACCEPTED');
        docPollJob(String(data.jobId)).then(function () {
          docAfterIngest();
          loadConnectorSources();
        }).catch(function (error) {
          notify('error', 'SYNC FAILED · ' + docErrorText(error));
          loadConnectorSources();
        });
        return;
      }
      var result = data && data.result ? data.result : (data || {});
      var failure = result.error || result.lastError || (data && data.source && data.source.lastError);
      var documents = Number(result.documentsIngested || result.documents || result.evidenceCount || result.ingested || 0);
      if (failure) {
        notify('error', 'SYNC FAILED · ' + String(failure));
      } else {
        notify('ok', documents > 0 ? 'SYNC COMPLETE · ' + docCountLabel(documents) + ' DOCUMENTS' : 'SYNC COMPLETE');
      }
      if (!failure && documents > 0) docAfterIngest();
      loadConnectorSources();
    }).catch(function (error) {
      notify('error', 'SYNC FAILED · ' + docErrorText(error));
      loadConnectorSources();
    });
  }

  function connAbort(source) {
    var id = source && source.id ? String(source.id) : (source ? String(source) : '');
    if (!id) return;
    request('/v1/sources/connectors/' + enc(id) + '/abort', { method: 'POST' }).then(function () {
      notify('ok', 'SYNC ABORTED · CONNECTOR UNLOCKED');
      loadConnectorSources();
    }).catch(function (error) {
      notify('error', 'ABORT FAILED · ' + docErrorText(error));
      loadConnectorSources();
    });
  }

  function connRemove(source) {
    var id = source && source.id ? String(source.id) : '';
    if (!id) return;
    var name = source.name || source.pluginId || id;
    docConfirm('Remove connector?', [
      'Disconnect ' + name + ' from the current scope.',
      'Already ingested documents stay until you delete them in the documents table.'
    ], 'Remove').then(function (yes) {
      if (!yes) return;
      request('/v1/sources/connectors/' + enc(id), { method: 'DELETE' }).then(function () {
        notify('ok', 'CONNECTOR REMOVED');
        loadConnectorSources();
      }).catch(function (error) {
        notify('error', 'REMOVE FAILED · ' + docErrorText(error));
      });
    });
  }

  function connRow(source) {
    var row = el('div', 'claim-card gh-row');
    var head = el('div', 'claim-card__head');
    var body = el('div', 'gh-row__body');
    body.appendChild(el('strong', 'gh-row__name', source.name || source.pluginId || 'connector'));
    body.appendChild(el('p', 'gh-row__meta', String(source.pluginId || 'connector')));
    head.appendChild(body);
    var tags = el('div', 'gh-row__tags');
    var pluginBadge = el('span', 'badge badge--vendor', String(source.pluginId || 'connector').toUpperCase());
    pluginBadge.setAttribute('data-vendor', String(source.pluginId || 'connector').toLowerCase());
    tags.appendChild(pluginBadge);
    tags.appendChild(docStatusPill(source.lastStatus));
    head.appendChild(tags);
    row.appendChild(head);
    row.appendChild(kv([
      ['DOCUMENTS', docCountLabel(source.documentCount || 0)],
      ['LAST SYNC', source.lastSyncedAt ? formatTime(source.lastSyncedAt) : 'never']
    ]));
    if (source.lastError) row.appendChild(connErrorNode(source.lastError));
    var actions = el('div', 'claim-card__actions');
    actions.appendChild(gateWriteControl(button('Sync now', 'btn--accent', function () { connSync(source); })));
    var abortBtn = gateWriteControl(button('Abort', '', function () { connAbort(source); }));
    abortBtn.title = 'Abort an in-flight connector sync and unlock it.';
    abortBtn.setAttribute('data-active', String(source.lastStatus || '').toLowerCase() === 'syncing' ? 'true' : 'false');
    actions.appendChild(abortBtn);
    actions.appendChild(gateWriteControl(button('Remove', 'btn--danger', function () { connRemove(source); })));
    row.appendChild(actions);
    return row;
  }

  function loadConnectorPlugins() {
    var select = $('conn-plugin');
    var connect = $('conn-connect-btn');
    var verify = $('conn-verify-btn');
    if (!select) return;
    settle('/v1/connectors').then(function (result) {
      connPlugins = result.ok && result.data && Array.isArray(result.data.plugins) ? result.data.plugins : [];
      clear(select);
      if (!connPlugins.length) {
        var empty = el('option', null, result.ok ? 'No connector plugins enabled' : 'Connectors unavailable on this daemon');
        empty.value = '';
        select.appendChild(empty);
        select.disabled = true;
        if (connect) connect.disabled = true;
        if (verify) verify.disabled = true;
        connRenderPlugin(null);
        return;
      }
      select.disabled = false;
      if (connect) connect.disabled = false;
      if (verify) verify.disabled = false;
      connPlugins.forEach(function (plugin) {
        var option = el('option', null, plugin.label || plugin.id || 'connector');
        option.value = String(plugin.id || '');
        select.appendChild(option);
      });
      var current = connPluginById(select.value);
      if (!current) {
        select.value = String(connPlugins[0].id || '');
        current = connPlugins[0];
      }
      connRenderPlugin(current);
    });
  }

  function loadConnectorSources() {
    var host = $('conn-list');
    if (!host) return;
    clear(host);
    host.appendChild(loading('LOADING CONNECTORS'));
    settle('/v1/sources/connectors?scope=' + enc(writeScopeValue())).then(function (result) {
      clear(host);
      if (!result.ok) {
        // Older daemons: stay quiet instead of painting a red error panel.
        if (result.error && result.error.status === 404) {
          docSetSourceCount('docs-chip-conn-count', 0);
          host.appendChild(el('div', 'empty', 'No connectors available on this daemon yet.'));
          return;
        }
        docSetSourceCount('docs-chip-conn-count', '—');
        host.appendChild(errorPanel('CONNECTORS UNAVAILABLE', result.error));
        return;
      }
      var sources = result.data && Array.isArray(result.data.sources) ? result.data.sources : [];
      docSetSourceCount('docs-chip-conn-count', sources.length);
      if (!sources.length) {
        host.appendChild(el('div', 'empty', 'No connectors configured yet — pick a plugin to connect Paperless-ngx or another document system.'));
        return;
      }
      sources.forEach(function (source) {
        if (!source) return;
        host.appendChild(connRow(source));
      });
    });
  }

  // ---- write capability for the library actions --------------------------

  function docCanWrite() {
    return typeof hasWriteCapability === 'function' ? hasWriteCapability() : true;
  }

  var docGapsVisible = false;
  var docReembedVisible = false;

  /** Re-apply the capability gate to the controls this module owns. */
  function docApplyActionGates() {
    var gaps = $('docs-close-gaps-btn');
    if (gaps) applyWriteGate(gaps, docGapsVisible);
    var reembed = $('docs-reembed-btn');
    if (reembed) applyWriteGate(reembed, docReembedVisible);
    var start = $('doc-upload-start');
    if (start) start.disabled = docFiles.length === 0 || !docCanWrite();
  }

  // ---- Tier D coverage, per-document status and gap enrichment -----------

  var DOC_TIER_LABELS = {
    tier_d: 'TIER D',
    partial: 'PARTIAL',
    embedded: 'EMBEDDED',
    basic: 'BASIC',
    skipped_low_signal: 'LOW-SIGNAL'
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

  function docEmbeddingsActive() {
    return Boolean(state.capabilities && state.capabilities.embeddings && state.capabilities.embeddings.active);
  }

  /**
   * Surface the Tier C backfill where the corpus state is shown. It is only
   * offered while embeddings are on and chunks are still unembedded, so the
   * banner stays clutter-free once the backfill is done.
   */
  function docSetReembedAction(show) {
    var action = $('docs-reembed-btn');
    if (!action) return;
    docReembedVisible = Boolean(show);
    if (!show) {
      docCoverageHideAction(action);
      docApplyActionGates();
      return;
    }
    docCoverageShowAction(action);
    var running = Boolean(state.capabilities && state.capabilities.embeddings && state.capabilities.embeddings.backfillRunning);
    action.textContent = running ? 'Backfilling embeddings…' : 'Backfill embeddings';
    action.title = running
      ? 'An embedding backfill is already running — live progress is shown above.'
      : 'Embed every Tier C gap in this scope — already-embedded chunks are skipped.';
    docApplyActionGates();
    if (running) action.disabled = true;
  }

  /**
   * Normalize the coverage summary. skipped_low_signal is a TERMINAL
   * outcome (no LLM call was owed), so it counts as covered — never as a gap
   * the operator still has to close.
   */
  function docCoverageNumbers(coverage) {
    var source = coverage || {};
    var total = Math.max(0, docTierCount(source.totalDocuments));
    var tierD = Math.max(0, docTierCount(source.tierDDocuments));
    var partial = Math.max(0, docTierCount(source.partialDocuments));
    var embedded = Math.max(0, docTierCount(source.embeddedDocuments));
    var basic = Math.max(0, docTierCount(source.basicDocuments));
    var skippedDocs = Math.max(0, docTierCount(source.skippedLowSignalDocuments));
    var skippedChunks = Math.max(0, docTierCount(source.skippedLowSignalChunks));
    var enrichedDocs = source.enrichedDocuments === undefined || source.enrichedDocuments === null
      ? tierD + partial
      : Math.max(0, docTierCount(source.enrichedDocuments));
    var covered = Math.max(0, enrichedDocs + skippedDocs);
    var unenriched = source.unenrichedDocuments === undefined || source.unenrichedDocuments === null
      ? Math.max(0, total - covered)
      : Math.max(0, docTierCount(source.unenrichedDocuments));
    var percent = total > 0 ? Math.max(0, Math.min(100, Math.round((covered / total) * 100))) : 0;
    return {
      total: total,
      tierD: tierD,
      partial: partial,
      embedded: embedded,
      basic: basic,
      enriched: enrichedDocs,
      covered: covered,
      skippedDocs: skippedDocs,
      skippedChunks: skippedChunks,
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

  /**
   * Paint the Documents-view coverage strip. It is strictly STATIC corpus
   * coverage: a running job's percentage lives only in the global job bar, so
   * this strip can never jump between two contradictory numbers.
   */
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
      docSetReembedAction(false);
      if (hint) hint.textContent = '';
      docGapsVisible = false;
      docApplyActionGates();
      return;
    }
    if (!docCoverage) {
      banner.setAttribute('data-state', 'unknown');
      if (title) title.textContent = 'Tier D coverage unavailable on this daemon';
      if (percentNode) { percentNode.textContent = '—'; percentNode.setAttribute('data-state', 'unknown'); }
      if (fill) fill.style.width = '0%';
      if (bar) bar.setAttribute('aria-valuenow', '0');
      docCoverageHideAction(action);
      docSetReembedAction(false);
      if (hint) hint.textContent = 'Upgrade the daemon to report per-document Tier D coverage.';
      docGapsVisible = false;
      docApplyActionGates();
      return;
    }
    var n = docCoverageNumbers(docCoverage);
    docSetReembedAction(docEmbeddingsActive() && n.totalChunks > 0 && n.embeddedChunks < n.totalChunks);
    if (fill) fill.style.width = n.percent + '%';
    if (bar) {
      bar.setAttribute('aria-valuenow', String(n.percent));
      bar.setAttribute('aria-valuetext', n.covered + ' of ' + n.total + ' documents Tier D covered');
    }
    if (n.total === 0) {
      banner.setAttribute('data-state', 'unknown');
      if (title) title.textContent = 'No documents yet';
      if (percentNode) { percentNode.textContent = '0%'; percentNode.setAttribute('data-state', 'unknown'); }
      docCoverageHideAction(action);
      if (hint) hint.textContent = 'Upload files or connect a source to start indexing.';
      docGapsVisible = false;
      docApplyActionGates();
      return;
    }
    if (n.unenriched === 0) {
      banner.setAttribute('data-state', 'complete');
      if (title) title.textContent = docCountLabel(n.total) + ' docs · 100% Tier D';
      if (percentNode) { percentNode.textContent = n.percent + '%'; percentNode.setAttribute('data-state', 'complete'); }
      docCoverageHideAction(action);
      docGapsVisible = false;
      if (hint) {
        hint.textContent = docCountLabel(n.enrichedChunks) + ' / ' + docCountLabel(n.totalChunks) + ' chunks analyzed' +
          (n.skippedChunks > 0 ? ' · ' + docCountLabel(n.skippedChunks) + ' low-signal skipped' : ' ' + '· every gap closed');
      }
      docApplyActionGates();
      return;
    }
    banner.setAttribute('data-state', 'gaps');
    if (title) {
      title.textContent = docCountLabel(n.enriched) + ' / ' + docCountLabel(n.total) + ' docs enriched · ' +
        docCountLabel(n.unenriched) + ' pending';
    }
    if (percentNode) { percentNode.textContent = n.percent + '%'; percentNode.setAttribute('data-state', 'gaps'); }
    docCoverageShowAction(action);
    if (action) {
      action.textContent = 'Enrich gaps';
      action.title = llmOn
        ? 'Run Tier D LLM extraction for the ' + docCountLabel(n.unenriched) + ' remaining document' + (n.unenriched === 1 ? '' : 's') + ' in this scope.'
        : 'Configure CORTEX_INGEST_MODEL to enable Tier D LLM enrichment';
      applyWriteGate(action, true, !llmOn);
    }
    if (hint) {
      hint.textContent = (n.skippedChunks > 0 ? docCountLabel(n.skippedChunks) + ' low-signal skipped · ' : '') +
        (llmOn ? 'enrich runs incrementally' : 'set CORTEX_INGEST_MODEL to enrich');
    }
    docGapsVisible = true;
    docApplyActionGates();
  }

  /**
   * Refresh the coverage summary. The table read already returns coverage,
   * so a table load in flight is joined instead of issuing a second
   * GET /v1/documents — opening the Documents view costs exactly one read.
   */
  function loadDocsCoverage() {
    var banner = $('docs-coverage-banner');
    if (!banner) return;
    if (docTableInFlight) return docTableInFlight;
    return settle('/v1/documents?scope=' + enc(scopeValue()) + '&limit=1&offset=0').then(function (result) {
      if (!result.ok) {
        renderDocsCoverage(null, result.error);
        return;
      }
      var data = result.data || {};
      var coverage = data.coverage && typeof data.coverage === 'object' ? data.coverage : null;
      renderDocsCoverage(coverage);
    });
  }

  /**
   * A job is running. The Documents strip says so in ONE short line and
   * disables its action; the percentage belongs to the global job bar only, so
   * the two surfaces can never show contradictory numbers.
   */
  function renderDocsCoverageProgress(data, label) {
    var banner = $('docs-coverage-banner');
    if (!banner) return;
    banner.setAttribute('data-state', 'running');
    var hint = $('docs-coverage-hint');
    if (hint) hint.textContent = 'Enriching — live progress is in the bar above.';
    var action = $('docs-close-gaps-btn');
    if (action) action.disabled = true;
    if (typeof setJobStopButtons === 'function') {
      var finished = typeof stackJobFinished === 'function' ? stackJobFinished(data) : false;
      setJobStopButtons(finished ? '' : 'enrich');
    }
  }

  /** Live Tier C backfill progress: same one-line hint, never the % bar. */
  function renderDocsReembedProgress(data, label) {
    var banner = $('docs-coverage-banner');
    if (!banner) return;
    banner.setAttribute('data-state', 'running');
    var hint = $('docs-coverage-hint');
    if (hint) hint.textContent = 'Embedding — live progress is in the bar above.';
    if (typeof setJobStopButtons === 'function') {
      var finished = typeof stackJobFinished === 'function' ? stackJobFinished(data) : false;
      setJobStopButtons(finished ? '' : 'reembed');
    }
    var action = $('docs-reembed-btn');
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
    startEnrichmentJob({ sourceUri: sourceUri, scopeId: docWriteScope(doc) });
  }

  /** The concrete scope a document belongs to; never the wildcard. */
  function docWriteScope(doc) {
    var scoped = doc && doc.scopeId ? String(doc.scopeId) : '';
    if (!isAllScopes(scoped)) return scoped;
    return writeScopeValue();
  }

  function docScopeBadge(doc) {
    var scopeId = doc && doc.scopeId ? String(doc.scopeId) : '';
    var node = el('span', 'badge badge--scope mono', scopeId || '—');
    if (scopeId) node.title = 'Scope · ' + scopeId;
    return node;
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
      request('/v1/documents', { method: 'DELETE', body: { scopeId: docWriteScope(doc), sourceUri: sourceUri, reason: 'deleted from UI' } }).then(function () {
        notify('ok', 'DOCUMENT DELETED · ' + name);
        state.coreGraph = null;
        loadDocuments(docOffset);
      }).catch(function (error) {
        notify('error', 'DELETE FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
      });
    });
  }

  /**
   * Archive a whole document: hidden from recall, search, vectors and this
   * table, but kept as a signed row so beliefs can still cite it. Reversible,
   * zero cascade — the plain-language middle state between active and deleted.
   */
  function docArchiveDocument(doc) {
    var sourceUri = doc && doc.sourceUri ? String(doc.sourceUri) : '';
    if (!sourceUri) return;
    var name = docDocumentName(doc);
    docConfirm('Archive document?', [
      'Hide ' + name + ' from recall, search and this document list.',
      'Nothing is deleted: every chunk stays a valid citation anchor for the beliefs built on it, and Archive is reversible with Unarchive.'
    ], 'Archive').then(function (yes) {
      if (!yes) return;
      request('/v1/archive/by-source', {
        method: 'POST',
        body: { scope: docWriteScope(doc), sourcePrefix: sourceUri, reason: 'archived from UI' }
      }).then(function () {
        notify('ok', 'DOCUMENT ARCHIVED · ' + name + ' · still a citation anchor');
        state.coreGraph = null;
        if (typeof loadDocsCoverage === 'function') loadDocsCoverage();
        loadDocuments(docOffset);
      }).catch(function (error) {
        notify('error', 'ARCHIVE FAILED · ' + (error && error.message ? error.message : 'daemon did not answer'));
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

  var docTableInFlight = null;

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
    // "All" is the absence of a filter, never a literal value the daemon has
    // to understand: omitting the parameter keeps old daemons honest.
    if (sourceType === 'all') sourceType = '';
    if (tier === 'all') tier = '';
    var path = '/v1/documents?scope=' + enc(scopeValue()) + '&q=' + enc(q);
    if (sourceType) path += '&sourceType=' + enc(sourceType);
    if (tier) path += '&enrichment=' + enc(tier);
    path += '&limit=' + docLimit + '&offset=' + docOffset;
    clear(host);
    host.appendChild(loading('LOADING DOCUMENTS'));
    var tableRequest = settle(path).then(function (result) {
      docTableInFlight = null;
      clear(host);
      if (!result.ok) {
        host.appendChild(errorPanel('DOCUMENTS UNAVAILABLE', result.error));
        return;
      }
      var data = result.data || {};
      // The same read carries the coverage summary: one GET, never two.
      if (data.coverage && typeof data.coverage === "object") renderDocsCoverage(data.coverage);
      var documents = data.documents || data.items || [];
      if (!Array.isArray(documents)) documents = [];
      docTotal = Number(data.total);
      if (!isFinite(docTotal) || docTotal < 0) docTotal = docOffset + documents.length;
      // First run on an empty scope opens the add-source panel; a populated
      // library keeps it collapsed so the documents table owns the fold.
      var sourcesFiltered = Boolean(q) || Boolean(sourceType) || Boolean(tier) || docOffset > 0;
      if (docTotal === 0 && documents.length === 0 && !sourcesFiltered && !docSourcesDismissed) {
        docSetSourcesOpen(true, docSourcesTab, true);
      } else if (docTotal > 0 && docSourcesAutoOpened) {
        docSetSourcesOpen(false, null);
      }
      var countBox = $('docs-count');
      if (countBox) countBox.textContent = docCountLabel(docTotal) + ' document' + (docTotal === 1 ? '' : 's');
      if (!documents.length) {
        host.appendChild(el('div', 'empty', 'No documents yet — upload files, connect a Git repository or attach a connector above.'));
        docRenderPagination(0, 0, 0);
        return;
      }
      var table = el('table', 'data-table');
      var head = el('tr');
      var allScopes = isAllScopes(scopeValue());
      var headers = allScopes
        ? ['DOCUMENT', 'SCOPE', 'TIER', 'SOURCE', 'CHUNKS', 'SIZE', 'UPDATED', '']
        : ['DOCUMENT', 'TIER', 'SOURCE', 'CHUNKS', 'SIZE', 'UPDATED', ''];
      headers.forEach(function (title) {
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
        if (allScopes) {
          var scopeCell = el('td');
          scopeCell.appendChild(docScopeBadge(doc));
          row.appendChild(scopeCell);
        }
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
          var enrichBtn = gateWriteControl(button('Enrich', 'btn--sm', function () { docStartDocEnrichment(doc); }));
          enrichBtn.title = 'Run Tier D LLM extraction for this document only.';
          actionCell.appendChild(enrichBtn);
        }
        actionCell.appendChild(gateWriteControl(button('Archive', 'btn--sm', function () { docArchiveDocument(doc); })));
        actionCell.appendChild(gateWriteControl(button('Delete', 'btn--danger btn--sm', function () { docDeleteDocument(doc); })));
        row.appendChild(actionCell);
        table.appendChild(row);
      });
      host.appendChild(table);
      docRenderPagination(docTotal, docOffset, documents.length);
      docApplyActionGates();
    });
    docTableInFlight = tableRequest;
    return tableRequest;
  }

  // ---- Library-first sources strip and collapsible tabbed panel -----------

  var DOC_SOURCE_TABS = ['upload', 'git', 'connectors'];
  var docSourcesTab = 'upload';
  var docSourcesDismissed = false;
  var docSourcesAutoOpened = false;

  function docSourceTabName(name) {
    var wanted = String(name || '').trim();
    return DOC_SOURCE_TABS.indexOf(wanted) >= 0 ? wanted : 'upload';
  }

  function docSourcesOpen() {
    var panel = $('docs-sources-panel');
    return Boolean(panel && !panel.hidden);
  }

  function docSetSourceCount(id, count) {
    var node = $(id);
    if (!node) return;
    node.textContent = String(count);
  }

  /** Activate one source tab: aria-selected on the tab, hidden on the panes. */
  function docSetSourceTab(name) {
    var active = docSourceTabName(name);
    docSourcesTab = active;
    for (var i = 0; i < DOC_SOURCE_TABS.length; i += 1) {
      var tab = DOC_SOURCE_TABS[i];
      var selected = tab === active;
      var tabButton = $('docs-tab-' + tab);
      if (tabButton) {
        tabButton.setAttribute('aria-selected', selected ? 'true' : 'false');
        tabButton.setAttribute('tabindex', selected ? '0' : '-1');
      }
      var pane = $('docs-pane-' + tab);
      if (pane) {
        if (selected) {
          pane.hidden = false;
          pane.removeAttribute('hidden');
        } else {
          pane.hidden = true;
          pane.setAttribute('hidden', 'hidden');
        }
      }
    }
  }

  function docSetSourcesOpen(open, tabName, auto) {
    var panel = $('docs-sources-panel');
    var toggle = $('docs-add-source-btn');
    if (!panel) return;
    if (tabName) docSetSourceTab(tabName);
    if (open) {
      panel.hidden = false;
      panel.removeAttribute('hidden');
      if (toggle) toggle.setAttribute('aria-expanded', 'true');
      docSourcesAutoOpened = Boolean(auto);
      if (typeof refreshTargetScopes === 'function') refreshTargetScopes();
    } else {
      panel.hidden = true;
      panel.setAttribute('hidden', 'hidden');
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
      docSourcesAutoOpened = false;
    }
  }

  function docOpenSourcesPanel(tabName) {
    docSourcesDismissed = false;
    docSourcesAutoOpened = false;
    docSetSourcesOpen(true, tabName || docSourcesTab);
  }

  function docCloseSourcesPanel() {
    docSourcesDismissed = true;
    docSetSourcesOpen(false, null);
  }

  function docBindSourcesPanel() {
    // Primary CTA: one-time files/folders upload.
    var addSource = $('docs-add-source-btn');
    if (addSource) addSource.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      if (docSourcesOpen() && docSourcesTab === 'upload') docSetSourcesOpen(false, null);
      else docOpenSourcesPanel('upload');
    });
    // Secondary CTA: ongoing sync through Git repos or a connector.
    var connect = $('docs-connect-btn');
    if (connect) connect.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      if (docSourcesOpen() && (docSourcesTab === 'git' || docSourcesTab === 'connectors')) {
        docSetSourcesOpen(false, null);
      } else {
        docOpenSourcesPanel('git');
      }
    });
    var close = $('docs-sources-close');
    if (close) close.addEventListener('click', function (event) {
      if (event && event.preventDefault) event.preventDefault();
      docCloseSourcesPanel();
    });
    for (var i = 0; i < DOC_SOURCE_TABS.length; i += 1) {
      (function (tab) {
        var chip = $('docs-chip-' + tab);
        if (chip) chip.addEventListener('click', function (event) {
          if (event && event.preventDefault) event.preventDefault();
          docOpenSourcesPanel(tab);
        });
        var tabButton = $('docs-tab-' + tab);
        if (tabButton) tabButton.addEventListener('click', function (event) {
          if (event && event.preventDefault) event.preventDefault();
          docSetSourceTab(tab);
        });
      })(DOC_SOURCE_TABS[i]);
    }
    docSetSourceTab(docSourcesTab);
  }

  function bindDocuments() {
    var drop = $('doc-drop');
    var input = $('doc-file-input');
    var start = $('doc-upload-start');
    var dirStart = $('doc-dir-start');
    var ghVendor = $('gh-vendor');
    var ghVerify = $('gh-verify-btn');
    var ghBrowse = $('gh-browse-btn');
    var ghConnect = $('gh-connect-btn');
    var connPlugin = $('conn-plugin');
    var connVerifyBtn = $('conn-verify-btn');
    var connConnectBtn = $('conn-connect-btn');
    var search = $('docs-search');
    var filter = $('docs-filter');
    var tierFilter = $('docs-tier-filter');
    var closeGaps = $('docs-close-gaps-btn');
    var reembed = $('docs-reembed-btn');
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
    if (ghVendor) ghVendor.addEventListener('change', function () {
      docSyncGitVendorUi();
      docClearGitError();
    });
    if (ghVerify) ghVerify.addEventListener('click', function () { docVerifyGitToken(); });
    if (ghBrowse) ghBrowse.addEventListener('click', function () { docBrowseGitRepos(); });
    if (ghConnect) ghConnect.addEventListener('click', function () { docConnectGit(); });
    var ghCreateScope = $('gh-create-scope-btn');
    if (ghCreateScope) ghCreateScope.addEventListener('click', function () { docQuickCreateRepoScope(); });
    if (connPlugin) connPlugin.addEventListener('change', function () {
      connRenderPlugin(connSelectedPlugin());
      connSetStatus('idle');
    });
    if (connVerifyBtn) connVerifyBtn.addEventListener('click', function () { connVerify(); });
    if (connConnectBtn) connConnectBtn.addEventListener('click', function () { connConnect(); });
    if (filter) filter.addEventListener('change', function () { loadDocuments(0); });
    if (tierFilter) tierFilter.addEventListener('change', function () { loadDocuments(0); });
    if (closeGaps) closeGaps.addEventListener('click', function () { docStartGapEnrichment(); });
    if (reembed) reembed.addEventListener('click', function () {
      if (typeof stackStartReembed === 'function') stackStartReembed();
      else notify('info', 'Embeddings are off — set CORTEX_EMBEDDING_MODEL first.');
    });
    if (refresh) refresh.addEventListener('click', function () {
      loadDocuments(docOffset);
      loadDocsCoverage();
      loadGitConnections();
      loadConnectorSources();
    });
    if (search) search.addEventListener('input', function () {
      if (docSearchTimer) window.clearTimeout(docSearchTimer);
      docSearchTimer = window.setTimeout(function () { loadDocuments(0); }, 250);
    });
    docSelectedLabel();
    docSyncGitVendorUi();
    docBindSourcesPanel();
    loadDocuments(0);
    loadDocsCoverage();
    loadGitConnections();
    loadConnectorPlugins();
    loadConnectorSources();
  }
`;
