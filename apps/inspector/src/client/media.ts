/**
 * Client runtime, media evidence helpers.
 *
 * Evidence payloads may carry an inline image. The shipped JavaScript builds
 * the `data:` URI itself from an allowlisted MIME type and a base64 body, so a
 * hostile `mimeType` / `dataBase64` can never smuggle `javascript:` or SVG
 * markup into the `<img src>`. `renderEvidenceMedia` uses `createElement` and
 * `setAttribute` only — never `innerHTML`.
 *
 * Kept as a JS source string so the tests can evaluate the exact shipped
 * functions (see `test/inspector.test.ts`).
 */

export const SAFE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;

export const CLIENT_MEDIA = `
  var SAFE_IMAGE_MIME_TYPES = ${JSON.stringify(SAFE_IMAGE_MIMES)};
  var SAFE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
  var MAX_MEDIA_BASE64_CHARS = 8 * 1024 * 1024;

  function isSafeImageMime(mime) {
    return SAFE_IMAGE_MIME_TYPES.indexOf(String(mime || '')) !== -1;
  }

  function isSafeImageBase64(value) {
    if (typeof value !== 'string') return false;
    if (value.length < 4 || value.length > MAX_MEDIA_BASE64_CHARS) return false;
    return SAFE_BASE64_RE.test(value);
  }

  function isSafeImageMedia(media) {
    if (!media || typeof media !== 'object') return false;
    if (!isSafeImageMime(media.mimeType)) return false;
    return isSafeImageBase64(media.dataBase64);
  }

  function mediaImageSrc(media) {
    if (!isSafeImageMedia(media)) return '';
    return 'data:' + String(media.mimeType) + ';base64,' + String(media.dataBase64);
  }

  function isMediaErased(media) {
    if (!media || typeof media !== 'object') return false;
    if (media.erased === true || media.purged === true || media.cryptoShredded === true) return true;
    var status = String(media.status || '').toLowerCase();
    if (status === 'erased' || status === 'shredded' || status === 'purged' || status === 'forgotten') return true;
    if (!media.dataBase64 && (media.erasedAt || media.shreddedAt)) return true;
    return false;
  }

  function renderEvidenceMedia(media) {
    var box = el('div', 'media');
    var head = el('div', 'media__head');
    head.appendChild(el('span', 'section-label', 'MEDIA EVIDENCE'));
    head.appendChild(el('span', 'badge badge--type', String((media && media.mimeType) || 'unknown')));
    box.appendChild(head);

    if (isMediaErased(media)) {
      box.appendChild(el('div', 'media__erased', 'MEDIA CRYPTO-SHREDDED'));
      box.appendChild(el('p', 'small muted', 'The payload is gone; the MIME type, content hash and audit trail remain.'));
      return box;
    }

    var src = mediaImageSrc(media);
    if (!src) {
      box.appendChild(el('div', 'media__blocked', 'MEDIA PREVIEW BLOCKED · NOT AN ALLOWLISTED IMAGE DATA URI'));
      return box;
    }

    var frame = el('figure', 'media__frame');
    var img = document.createElement('img');
    img.className = 'media__thumb';
    img.setAttribute('src', src);
    img.setAttribute('alt', String((media && media.caption) || 'Evidence image'));
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    img.setAttribute('referrerpolicy', 'no-referrer');
    frame.appendChild(img);
    box.appendChild(frame);

    var badges = el('div', 'actions');
    badges.appendChild(el('span', 'badge', String((media && media.mimeType) || 'image')));
    if (media && media.sha256) badges.appendChild(el('span', 'badge badge--hash', 'SHA256 ' + String(media.sha256).slice(0, 16)));
    box.appendChild(badges);
    if (media && media.caption) box.appendChild(el('p', 'small', String(media.caption)));
    return box;
  }
`;
