/**
 * Client runtime, OKF v0.2 Markdown projection.
 *
 * Mirrors `renderBeliefMarkdown` / `renderEvidenceMarkdown` from
 * `packages/core/src/okf.ts` (plain YAML front matter + cited claim body) so a
 * curator can paste a belief straight into Obsidian or Notion. Generated
 * entirely in the browser; nothing is uploaded.
 *
 * Kept as a JS source string so the tests can evaluate the exact shipped
 * function instead of a re-implementation.
 */

export const CLIENT_OKF = `
  function okfQuote(value) {
    return JSON.stringify(String(value === undefined || value === null ? '' : value));
  }

  function okfIso(ms) {
    var value = Number(ms);
    if (!isFinite(value) || value <= 0) return '';
    return new Date(value).toISOString();
  }

  function okfArray(values) {
    var out = [];
    (values || []).forEach(function (value) {
      if (value === undefined || value === null || value === '') return;
      var text = String(value);
      if (out.indexOf(text) === -1) out.push(text);
    });
    return '[' + out.map(function (value) { return okfQuote(value); }).join(', ') + ']';
  }

  function okfCitations(source) {
    var fromData = source && source.data && Array.isArray(source.data.citations) ? source.data.citations : [];
    if (fromData.length) return fromData;
    if (source && Array.isArray(source.citations)) return source.citations;
    return [];
  }

  function buildOkfMarkdown(node, extra) {
    extra = extra || {};
    var data = (node && node.data) || {};
    var kind = node && node.type === 'evidence' ? 'evidence' : 'belief';
    var claimKey = data.claimKey || data.name || (node && node.label) || (node && node.id) || 'claim';
    var claim = (node && (node.content || data.content)) || data.quote || '';
    var citations = extra.citations || okfCitations(node);
    var derived = [];
    var sources = [];
    citations.forEach(function (citation) {
      if (!citation) return;
      if (citation.evidenceId) derived.push(String(citation.evidenceId));
      if (citation.sourceUri) sources.push(String(citation.sourceUri));
    });
    var standing = data.standing || (node && node.standing) || (kind === 'evidence' ? 'accepted' : 'proposed');
    var lines = [
      '---',
      'okf_version: "0.2"',
      'id: ' + okfQuote(node && node.id),
      'type: ' + okfQuote(kind),
      'kind: ' + okfQuote(data.kind),
      'scope: ' + okfQuote(extra.scope || data.scopeId),
      'claim_key: ' + okfQuote(claimKey),
      'status: ' + okfQuote(standing),
      'standing: ' + okfQuote(standing),
      'trust_tier: ' + okfQuote(data.integrity),
      'content_hash: ' + okfQuote(data.contentHash),
      'payload_hash: ' + okfQuote(data.payloadHash),
      'sources: ' + okfArray(sources),
      'generated: ' + okfQuote(okfIso(data.recordedAt)),
      'verified: ' + okfQuote(okfIso(data.recordedAt)),
      'valid_from: ' + okfQuote(okfIso(data.validAt || data.recordedAt)),
      'valid_until: ' + okfQuote(okfIso(data.invalidAt)),
      'derived_from: ' + okfArray(derived),
      'author: ' + okfQuote(data.authorPrincipalId),
      'builder_model: ' + okfQuote(data.builderModel),
      'builder_endpoint: ' + okfQuote(data.builderEndpoint),
      'signature: ' + okfQuote(data.signature),
      '---',
      '',
      '# ' + claimKey,
      '',
      claim || '_no claim content returned_',
      ''
    ];

    if (citations.length) {
      lines.push('## Cited evidence');
      lines.push('');
      citations.forEach(function (citation) {
        if (!citation) return;
        lines.push('- ' + okfQuote(citation.sourceUri || citation.evidenceId || 'evidence') + ' — ' + okfQuote(citation.quote || '[quote not returned]') + ' · hash ' + okfQuote(String(citation.contentHash || '').slice(0, 16)) + ' · evidence ' + okfQuote(citation.evidenceId || ''));
      });
      lines.push('');
    }

    if (extra.why) {
      lines.push('## Derivation chain');
      lines.push('');
      var pushChain = function (why, depth) {
        if (!why || depth > 6) return;
        lines.push('- ' + okfQuote(why.claimKey || why.beliefId || 'belief') + ' · ' + okfQuote(why.standing) + ' · ' + okfQuote(why.content || ''));
        (why.derivedFrom || []).forEach(function (edge) {
          if (!edge) return;
          if (edge.parentType === 'evidence') {
            lines.push('  - ' + 'evidence ' + okfQuote(edge.parentId) + ' · ' + okfQuote(edge.edgeStrength));
          } else if (edge.node) {
            pushChain(edge.node, depth + 1);
          }
        });
      };
      pushChain(extra.why, 0);
      lines.push('');
    }

    return lines.join('\\n');
  }

  function copyOkfMarkdown(node) {
    var markdown = buildOkfMarkdown(node, { scope: (node && node.scopeId) || writeScopeValue(), citations: okfCitations(node) });
    copyLongText(markdown, 'OKF V0.2 MARKDOWN COPIED · PASTE INTO OBSIDIAN / NOTION');
  }
`;

/** Function names exported by `CLIENT_OKF`, for tests and composition checks. */
export const OKF_CLIENT_EXPORTS = ["buildOkfMarkdown", "copyOkfMarkdown"] as const;
