/**
 * YouTube Transcriber connector.
 *
 * Turns YouTube videos, playlists and whole channels into clean, timestamped,
 * searchable transcripts. Pure `fetch` against the public YouTube surface,
 * zero extra npm dependencies:
 *
 * - `parseYouTubeSource()` is a dependency-free URL parser for `watch?v=`,
 *   `youtu.be/`, `shorts/`, `embed/`, `playlist?list=`, `channel/UC…`, raw
 *   `UC…` channel ids and `/@handle` channel URLs.
 * - Channel and playlist sources resolve through the public Atom feeds
 *   (`/feeds/videos.xml?channel_id=…` / `?playlist_id=…`); a `/@handle` page is
 *   read once to extract its `"channelId":"UC…"`.
 * - Each video's watch page supplies title, author, publish date, description
 *   and the `captionTracks` list. The best configured caption track is chosen,
 *   preferring manually authored captions over auto-generated ASR.
 * - Caption payloads are parsed in BOTH YouTube timedtext formats (`json3` and
 *   the classic XML `<text start="…" dur="…">`), HTML entities decoded, and
 *   rendered as one timestamped Markdown line per cue.
 * - Captions-disabled videos fall back cleanly to title + description and are
 *   tagged `metadata.hasCaptions = false`.
 * - Videos already tracked in the cursor are skipped before any watch-page
 *   request, so an incremental sync costs one feed read when nothing changed.
 *
 * `validAt` is the upstream publish date, and `sourceUri` is the stable
 * `youtube://videos/<id>` provenance id, so retraction is exact and idempotent.
 */

import { CortexError, sha256Hex } from "@mocaos/cortex-core";

import { assertNoConfigSecrets, scrubConnectorSecrets } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorFieldSpec,
  ConnectorPlugin,
  ConnectorSyncCursor,
  ConnectorVerifyResult,
} from "./types.ts";

export interface YouTubeConfig {
  /** Video, playlist or channel URLs (see {@link parseYouTubeSource}). */
  urls: string[];
  /** Preferred caption languages in priority order. Defaults to `["en", "de"]`. */
  languages?: string[];
  /** Upper bound on videos transcribed in one sync. Defaults to 25. */
  maxVideos?: number;
  /** Prefix every transcript line with its `[mm:ss]` cue time. Defaults to true. */
  includeTimestamps?: boolean;
  /** Base URL of the YouTube surface (injectable for hermetic tests). */
  youtubeBaseUrl?: string;
}

/** Where a configured source points. */
export type YouTubeSource =
  | { kind: "video"; videoId: string }
  | { kind: "playlist"; playlistId: string }
  | { kind: "channel"; channelId: string }
  | { kind: "handle"; handle: string };

/** One cue parsed out of a `timedtext` payload. */
export interface YouTubeCaptionSegment {
  startMs: number;
  durationMs?: number;
  text: string;
}

/** One `captionTracks` entry from `ytInitialPlayerResponse`. */
export interface YouTubeCaptionTrack {
  baseUrl: string;
  languageCode: string;
  kind?: string;
  name?: string;
}

/** The slice of a watch page this connector depends on. */
export interface YouTubeWatchPage {
  title?: string;
  author?: string;
  channelId?: string;
  published?: string;
  description?: string;
  durationSeconds?: number;
  captionTracks: YouTubeCaptionTrack[];
}

/** One `<entry>` of a channel/playlist Atom feed. */
export interface YouTubeFeedEntry {
  videoId: string;
  title: string;
  author?: string;
  published?: string;
  channelId?: string;
}

export interface YouTubeAtomFeed {
  title?: string;
  author?: string;
  entries: YouTubeFeedEntry[];
}

export const DEFAULT_YOUTUBE_BASE_URL = "https://www.youtube.com";
export const DEFAULT_YOUTUBE_MAX_VIDEOS = 25;
export const DEFAULT_YOUTUBE_LANGUAGES: readonly string[] = ["en", "de"];
/** Absolute ceiling accepted from configuration for one sync run. */
export const MAX_YOUTUBE_VIDEOS_PER_SYNC = 200;

const DEFAULT_TIMEOUT_MS = 20_000;

/** YouTube ids are 11 base64url characters; stay tolerant for fixtures. */
const LOOSE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{10,}$/;
const HANDLE_RE = /^[A-Za-z0-9._-]{1,100}$/;
const PLAYLIST_PREFIX_RE = /^(?:PL|UU|OL|FL|LL|RD)/;
const LANGUAGE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i;

const CONFIG_SCHEMA: readonly ConnectorFieldSpec[] = [
  {
    key: "urls",
    label: "YouTube URLs",
    type: "csv",
    required: true,
    placeholder:
      "https://www.youtube.com/watch?v=..., https://www.youtube.com/channel/UC...",
    description:
      "Videos, playlists, channel ids (UC…) or channel URLs (…/channel/UC…, …/@handle). " +
      "Comma- or newline-separated.",
  },
  {
    key: "languages",
    label: "Preferred caption languages",
    type: "csv",
    defaultValue: DEFAULT_YOUTUBE_LANGUAGES.join(", "),
    placeholder: "en, de",
    description:
      "Caption languages in priority order. Manually authored captions are preferred over auto-generated ones.",
  },
  {
    key: "maxVideos",
    label: "Videos per sync",
    type: "number",
    defaultValue: DEFAULT_YOUTUBE_MAX_VIDEOS,
    description: "Upper bound on videos transcribed in one sync run.",
  },
  {
    key: "includeTimestamps",
    label: "Include timestamps",
    type: "boolean",
    defaultValue: true,
    description: "Prefix every transcript line with its [mm:ss] cue time.",
  },
  {
    key: "apiKey",
    label: "YouTube Data API key (optional)",
    type: "secret",
    description:
      "Optional YouTube Data API v3 key for extended playlist/metadata lookups. " +
      "Encrypted at rest; supply it as a secret, never inside the config.",
  },
];

function invalid(message: string): CortexError {
  return new CortexError("invalid_request", message);
}

function aborted(): CortexError {
  return new CortexError("aborted", "Sync aborted");
}

function stripCode(message: string): string {
  return message.replace(/^[a-z_]+:\s*/i, "");
}

// ---------------------------------------------------------------------------
// Config parsing
// ---------------------------------------------------------------------------

/** Parse a UI csv value or an API array of strings into a trimmed list. */
export function parseYouTubeStringList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const entries = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\n]/)
      : undefined;
  if (!entries) throw invalid("expected a comma-separated list of strings");
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") throw invalid("list entries must be strings");
    const text = entry.trim();
    if (text.length === 0) continue;
    out.push(text);
  }
  return out;
}

/** Normalize a YouTube base URL to `scheme://host[:port][/path]`. */
export function normalizeYouTubeBaseUrl(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length === 0) throw invalid("youtubeBaseUrl must not be empty");
  if (!/^https?:\/\//i.test(trimmed)) {
    throw invalid("youtubeBaseUrl must start with http:// or https://");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw invalid("youtubeBaseUrl is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalid("youtubeBaseUrl must start with http:// or https://");
  }
  if (!url.hostname) throw invalid("youtubeBaseUrl must contain a host");
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalid("youtubeBaseUrl must not contain a query string or fragment");
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

function parseLanguages(value: unknown): string[] {
  const raw = parseYouTubeStringList(value);
  if (raw.length === 0) return [...DEFAULT_YOUTUBE_LANGUAGES];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const code = entry.toLowerCase().replace(/_/g, "-");
    if (!LANGUAGE_RE.test(code)) {
      throw invalid(`language "${entry}" is not a valid language code`);
    }
    if (seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

function parseMaxVideos(value: unknown): number {
  if (value === undefined || value === null || value === "") return DEFAULT_YOUTUBE_MAX_VIDEOS;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw invalid("maxVideos must be a positive integer");
  }
  return Math.min(parsed, MAX_YOUTUBE_VIDEOS_PER_SYNC);
}

function parseIncludeTimestamps(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (text === "true" || text === "1") return true;
    if (text === "false" || text === "0") return false;
  }
  throw invalid("includeTimestamps must be a boolean");
}

/** Parse and validate every configured source, rejecting unknown URLs. */
export function parseYouTubeSources(urls: unknown): YouTubeSource[] {
  const raw = parseYouTubeStringList(urls);
  if (raw.length === 0) {
    throw invalid("urls must contain at least one YouTube video, playlist or channel");
  }
  const sources: YouTubeSource[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const source = parseYouTubeSource(entry);
    if (!source) throw invalid(`"${entry}" is not a recognised YouTube video, playlist or channel`);
    const key =
      source.kind === "video"
        ? `v:${source.videoId}`
        : source.kind === "playlist"
          ? `p:${source.playlistId}`
          : source.kind === "channel"
            ? `c:${source.channelId}`
            : `h:${source.handle.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
  }
  return sources;
}

function validateYouTubeConfig(config: YouTubeConfig): void {
  if (config === null || typeof config !== "object") throw invalid("config must be an object");
  assertNoConfigSecrets(config as unknown as Record<string, unknown>);
  parseYouTubeSources(config.urls);
  parseLanguages(config.languages);
  parseMaxVideos(config.maxVideos);
  parseIncludeTimestamps(config.includeTimestamps);
  if (config.youtubeBaseUrl !== undefined && config.youtubeBaseUrl !== "") {
    normalizeYouTubeBaseUrl(config.youtubeBaseUrl);
  }
}

// ---------------------------------------------------------------------------
// Pure URL parser
// ---------------------------------------------------------------------------

/**
 * Parse one configured source into its stable shape.
 *
 * Accepts absolute URLs (`https://www.youtube.com/watch?v=…`, `https://youtu.be/…`,
 * `/shorts/…`, `/embed/…`, `/playlist?list=…`, `/channel/UC…`, `/@handle`), a raw
 * `UC…` channel id, a raw `PL…` playlist id, a bare `/@handle`, and a raw
 * 11-character video id. Returns `undefined` for anything else.
 */
export function parseYouTubeSource(input: string): YouTubeSource | undefined {
  const raw = String(input ?? "").trim();
  if (raw.length === 0) return undefined;

  if (raw.startsWith("@")) {
    const handle = raw.slice(1).trim();
    return HANDLE_RE.test(handle) ? { kind: "handle", handle } : undefined;
  }
  if (CHANNEL_ID_RE.test(raw)) return { kind: "channel", channelId: raw };
  if (!/[/?]/.test(raw) && LOOSE_ID_RE.test(raw)) {
    if (raw.length > 11 && PLAYLIST_PREFIX_RE.test(raw)) {
      return { kind: "playlist", playlistId: raw };
    }
    if (VIDEO_ID_RE.test(raw)) return { kind: "video", videoId: raw };
  }

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;

  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/^m\./, "")
    .replace(/^music\./, "");
  const path = url.pathname.replace(/\/+$/, "");
  const videoParam = url.searchParams.get("v");
  const listParam = url.searchParams.get("list");

  if (host === "youtu.be") {
    const segment = path.split("/").filter(Boolean)[0];
    return segment && LOOSE_ID_RE.test(segment) ? { kind: "video", videoId: segment } : undefined;
  }

  if (videoParam && LOOSE_ID_RE.test(videoParam)) {
    return { kind: "video", videoId: videoParam };
  }

  const embedded = /^\/(?:shorts|embed|v|live)\/([^/]+)$/.exec(path);
  if (embedded) {
    const videoId = decodeURIComponent(embedded[1] as string);
    return LOOSE_ID_RE.test(videoId) ? { kind: "video", videoId } : undefined;
  }

  const channel = /^\/channel\/([^/]+)/.exec(path);
  if (channel) {
    const target = decodeURIComponent(channel[1] as string);
    if (CHANNEL_ID_RE.test(target)) return { kind: "channel", channelId: target };
    if (HANDLE_RE.test(target)) return { kind: "handle", handle: target };
    return undefined;
  }

  const handle = /^\/@([^/]+)/.exec(path);
  if (handle) {
    const target = decodeURIComponent(handle[1] as string);
    return HANDLE_RE.test(target) ? { kind: "handle", handle: target } : undefined;
  }

  if (listParam && LOOSE_ID_RE.test(listParam)) {
    return { kind: "playlist", playlistId: listParam };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Text / XML / JSON helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

/**
 * Decode the HTML/XML entity set YouTube emits.
 *
 * Unknown named entities and out-of-range numeric references are left verbatim
 * instead of being dropped.
 */
export function decodeHtmlEntities(text: string): string {
  return String(text ?? "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? safeFromCodePoint(code, match)
        : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? safeFromCodePoint(code, match)
        : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function safeFromCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

function matchFirst(text: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(text);
  return match?.[1];
}

function cleanXmlText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : undefined;
}

function jsonStringField(text: string, key: string): string | undefined {
  let from = 0;
  const needle = `"${key}":"`;
  for (let attempts = 0; attempts < 8; attempts += 1) {
    const index = text.indexOf(needle, from);
    if (index < 0) return undefined;
    let raw = "";
    let i = index + needle.length;
    let closed = false;
    while (i < text.length) {
      const char = text[i] as string;
      if (char === "\\") {
        raw += char + (text[i + 1] ?? "");
        i += 2;
        continue;
      }
      if (char === '"') {
        closed = true;
        break;
      }
      raw += char;
      i += 1;
    }
    if (closed) {
      try {
        return JSON.parse(`"${raw}"`) as string;
      } catch {
        return raw;
      }
    }
    from = index + needle.length;
  }
  return undefined;
}

function extractJsonContainer(text: string, key: string): string | undefined {
  const needle = `"${key}":`;
  let from = 0;
  for (let attempts = 0; attempts < 16; attempts += 1) {
    const index = text.indexOf(needle, from);
    if (index < 0) return undefined;
    let i = index + needle.length;
    while (i < text.length && /\s/.test(text[i] as string)) i += 1;
    const opener = text[i];
    if (opener !== "{" && opener !== "[") {
      from = index + needle.length;
      continue;
    }
    const closer = opener === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const char = text[j] as string;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === opener) depth += 1;
      else if (char === closer) {
        depth -= 1;
        if (depth === 0) return text.slice(i, j + 1);
      }
    }
    return undefined;
  }
  return undefined;
}

function parseJsonContainer(text: string, key: string): unknown {
  const container = extractJsonContainer(text, key);
  if (container === undefined) return undefined;
  try {
    return JSON.parse(container) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ---------------------------------------------------------------------------
// Atom feed + watch page parsers
// ---------------------------------------------------------------------------

/**
 * Parse a YouTube Atom feed (`/feeds/videos.xml`) into video ids with metadata.
 *
 * The feed title/author are returned too, so a watch page that omits the
 * author still renders `Channel: …` from the feed.
 */
export function parseYouTubeAtomFeed(xml: string): YouTubeAtomFeed {
  const text = String(xml ?? "");
  const firstEntry = text.search(/<entry\b/);
  const head = firstEntry >= 0 ? text.slice(0, firstEntry) : text;
  const feed: YouTubeAtomFeed = {
    title: cleanXmlText(matchFirst(head, /<title\b[^>]*>([\s\S]*?)<\/title>/)),
    author: cleanXmlText(
      matchFirst(head, /<author\b[^>]*>[\s\S]*?<name\b[^>]*>([\s\S]*?)<\/name>/),
    ),
    entries: [],
  };
  const seen = new Set<string>();
  const entryPattern = /<entry\b[^>]*>([\s\S]*?)<\/entry>/g;
  for (const match of text.matchAll(entryPattern)) {
    const body = match[1] as string;
    const videoId = cleanXmlText(
      matchFirst(body, /<(?:[A-Za-z0-9]+:)?videoId\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?videoId>/) ??
        matchFirst(body, /<id\b[^>]*>\s*yt:video:([^<\s]+)\s*<\/id>/),
    );
    if (!videoId || !LOOSE_ID_RE.test(videoId) || seen.has(videoId)) continue;
    seen.add(videoId);
    const entry: YouTubeFeedEntry = {
      videoId,
      title: cleanXmlText(matchFirst(body, /<title\b[^>]*>([\s\S]*?)<\/title>/)) ?? `Video ${videoId}`,
    };
    const author = cleanXmlText(
      matchFirst(body, /<author\b[^>]*>[\s\S]*?<name\b[^>]*>([\s\S]*?)<\/name>/),
    );
    if (author !== undefined) entry.author = author;
    const published = cleanXmlText(matchFirst(body, /<published\b[^>]*>([\s\S]*?)<\/published>/));
    if (published !== undefined) entry.published = published;
    const channelId = cleanXmlText(
      matchFirst(body, /<(?:[A-Za-z0-9]+:)?channelId\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9]+:)?channelId>/),
    );
    if (channelId !== undefined) entry.channelId = channelId;
    feed.entries.push(entry);
  }
  return feed;
}

function readCaptionTracks(raw: unknown): YouTubeCaptionTrack[] {
  if (!Array.isArray(raw)) return [];
  const tracks: YouTubeCaptionTrack[] = [];
  for (const entry of raw) {
    const record = asRecord(entry);
    if (!record) continue;
    const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.replace(/&amp;/g, "&") : "";
    const languageCode = typeof record.languageCode === "string" ? record.languageCode : "";
    if (baseUrl.length === 0 || languageCode.length === 0) continue;
    if (!/^https?:\/\//i.test(baseUrl)) continue;
    const track: YouTubeCaptionTrack = { baseUrl, languageCode };
    if (typeof record.kind === "string" && record.kind.length > 0) track.kind = record.kind;
    const name = asRecord(record.name);
    const label =
      (name && typeof name.simpleText === "string" ? name.simpleText : undefined) ??
      (typeof record.name === "string" ? record.name : undefined);
    if (label !== undefined && label.length > 0) track.name = label;
    tracks.push(track);
  }
  return tracks;
}

/** Extract title, author, dates, description and caption tracks from a watch page. */
export function parseYouTubeWatchPage(html: string): YouTubeWatchPage {
  const text = String(html ?? "");
  const details = asRecord(parseJsonContainer(text, "videoDetails"));

  const title =
    (details && typeof details.title === "string" && details.title.trim().length > 0
      ? details.title.trim()
      : undefined) ??
    cleanXmlText(matchFirst(text, /<meta\b[^>]*name="title"[^>]*content="([^"]*)"/i)) ??
    cleanXmlText(matchFirst(text, /<meta\b[^>]*property="og:title"[^>]*content="([^"]*)"/i)) ??
    cleanXmlText(matchFirst(text, /<title\b[^>]*>([\s\S]*?)<\/title>/))?.replace(
      /\s*-\s*YouTube\s*$/i,
      "",
    );

  const author =
    (details && typeof details.author === "string" && details.author.trim().length > 0
      ? details.author.trim()
      : undefined) ??
    cleanXmlText(matchFirst(text, /<link\b[^>]*itemprop="name"[^>]*content="([^"]*)"/i)) ??
    cleanXmlText(matchFirst(text, /"ownerChannelName":"([^"]*)"/));

  const published =
    jsonStringField(text, "publishDate") ??
    jsonStringField(text, "uploadDate") ??
    cleanXmlText(matchFirst(text, /<meta\b[^>]*itemprop="datePublished"[^>]*content="([^"]*)"/i));

  const description =
    (details && typeof details.shortDescription === "string" ? details.shortDescription : undefined) ??
    jsonStringField(text, "shortDescription");

  const durationRaw = details?.lengthSeconds;
  const durationSeconds =
    typeof durationRaw === "number"
      ? durationRaw
      : typeof durationRaw === "string" && /^\d+$/.test(durationRaw.trim())
        ? Number(durationRaw.trim())
        : undefined;

  const page: YouTubeWatchPage = {
    captionTracks: readCaptionTracks(parseJsonContainer(text, "captionTracks")),
  };
  if (title !== undefined) page.title = title;
  if (author !== undefined) page.author = author;
  if (published !== undefined) page.published = published;
  if (description !== undefined) page.description = description;
  if (durationSeconds !== undefined && Number.isFinite(durationSeconds)) {
    page.durationSeconds = durationSeconds;
  }
  if (details && typeof details.channelId === "string" && details.channelId.length > 0) {
    page.channelId = details.channelId;
  } else {
    const channelId = /"channelId":"(UC[A-Za-z0-9_-]{10,})"/.exec(text)?.[1];
    if (channelId !== undefined) page.channelId = channelId;
  }
  return page;
}

/**
 * Choose the best caption track for the configured language order.
 *
 * Manual captions beat auto-generated ASR globally; within the same kind the
 * configured language order wins, and an exact language match beats a
 * `de-CH → de` prefix match.
 */
export function pickCaptionTrack(
  tracks: readonly YouTubeCaptionTrack[],
  languages: readonly string[],
): YouTubeCaptionTrack | undefined {
  const wanted = languages.map((language) => language.toLowerCase());
  if (wanted.length === 0) return undefined;
  let best: { track: YouTubeCaptionTrack; rank: number } | undefined;
  for (const track of tracks) {
    const code = track.languageCode.toLowerCase().replace(/_/g, "-");
    let languageRank = -1;
    let exact = false;
    for (let index = 0; index < wanted.length; index += 1) {
      const candidate = wanted[index] as string;
      if (code === candidate) {
        languageRank = index;
        exact = true;
        break;
      }
      if (languageRank < 0 && code.startsWith(`${candidate}-`)) languageRank = index;
    }
    if (languageRank < 0) continue;
    const asr = track.kind === "asr" ? 1 : 0;
    const rank = asr * 1000 + languageRank * 10 + (exact ? 0 : 1);
    if (!best || rank < best.rank) best = { track, rank };
  }
  return best?.track;
}

// ---------------------------------------------------------------------------
// Timedtext parsing
// ---------------------------------------------------------------------------

function normalizeCueText(text: string): string {
  return text
    .replace(/\u200b/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function xmlSegments(xml: string): YouTubeCaptionSegment[] {
  const segments: YouTubeCaptionSegment[] = [];
  const pattern = /<(text|p)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  for (const match of xml.matchAll(pattern)) {
    const tag = match[1] as string;
    const attrs = match[2] as string;
    const body = match[3] as string;
    const text = normalizeCueText(decodeHtmlEntities(decodeHtmlEntities(body)));
    if (text.length === 0) continue;
    // Classic timedtext: start/dur in (fractional) seconds.
    // srv3: <p t="…" d="…"> in milliseconds.
    const startRaw = tag === "p" ? /\bt="(-?[0-9.]+)"/.exec(attrs)?.[1] : /\bstart="(-?[0-9.]+)"/.exec(attrs)?.[1];
    const durationRaw = tag === "p" ? /\bd="(-?[0-9.]+)"/.exec(attrs)?.[1] : /\bdur="(-?[0-9.]+)"/.exec(attrs)?.[1];
    const startValue = startRaw !== undefined ? Number(startRaw) : Number.NaN;
    if (!Number.isFinite(startValue) || startValue < 0) continue;
    const startMs = Math.round((tag === "p" ? startValue : startValue * 1000));
    const segment: YouTubeCaptionSegment = { startMs, text };
    const durationValue = durationRaw !== undefined ? Number(durationRaw) : Number.NaN;
    if (Number.isFinite(durationValue) && durationValue > 0) {
      segment.durationMs = Math.round(tag === "p" ? durationValue : durationValue * 1000);
    }
    segments.push(segment);
  }
  return segments;
}

function json3Segments(payload: string): YouTubeCaptionSegment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return [];
  }
  const record = asRecord(parsed);
  const events = Array.isArray(record?.events) ? record.events : [];
  const segments: YouTubeCaptionSegment[] = [];
  for (const entry of events) {
    const event = asRecord(entry);
    if (!event) continue;
    const startRaw = event.tStartMs;
    if (typeof startRaw !== "number" || !Number.isFinite(startRaw) || startRaw < 0) continue;
    let text = "";
    if (Array.isArray(event.segs)) {
      for (const seg of event.segs) {
        const segRecord = asRecord(seg);
        if (segRecord && typeof segRecord.utf8 === "string") text += segRecord.utf8;
      }
    }
    const cleaned = normalizeCueText(text);
    if (cleaned.length === 0) continue;
    const segment: YouTubeCaptionSegment = { startMs: Math.round(startRaw), text: cleaned };
    if (typeof event.dDurationMs === "number" && Number.isFinite(event.dDurationMs) && event.dDurationMs > 0) {
      segment.durationMs = Math.round(event.dDurationMs);
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * Parse a `timedtext` payload in either YouTube format.
 *
 * Accepts `json3` (`{"events":[{"tStartMs":…,"segs":[{"utf8":…}]}]}`) and the
 * classic XML transcript (`<text start="1.5" dur="2.0">…</text>`, entities
 * decoded), plus the srv3 `<p t="…" d="…">` shape. Cues are sorted by start.
 */
export function parseTimedTextCaptions(raw: string): YouTubeCaptionSegment[] {
  const text = String(raw ?? "").trim();
  if (text.length === 0) return [];
  let segments: YouTubeCaptionSegment[] = [];
  if (text.startsWith("{") || text.startsWith("[")) {
    segments = json3Segments(text);
  }
  if (segments.length === 0 && text.includes("<")) {
    segments = xmlSegments(text);
  }
  return segments.sort((a, b) => a.startMs - b.startMs);
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

/** Render a cue offset as `mm:ss` (or `h:mm:ss` past one hour). */
export function formatYouTubeTimestamp(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(Number.isFinite(milliseconds) ? milliseconds / 1000 : 0));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function paragraphBody(segments: readonly YouTubeCaptionSegment[]): string {
  const paragraphs: string[] = [];
  let current: string[] = [];
  let currentLength = 0;
  let lastStart: number | undefined;
  const flush = (): void => {
    if (current.length > 0) paragraphs.push(current.join(" "));
    current = [];
    currentLength = 0;
  };
  for (const segment of segments) {
    const gap = lastStart !== undefined ? segment.startMs - lastStart : 0;
    if (current.length > 0 && (gap > 5000 || currentLength + segment.text.length > 1200)) flush();
    current.push(segment.text);
    currentLength += segment.text.length + 1;
    lastStart = segment.startMs;
  }
  flush();
  return paragraphs.join("\n\n");
}

export interface YouTubeTranscriptInput {
  videoId: string;
  title: string;
  author?: string;
  published?: string;
  language?: string;
  segments?: readonly YouTubeCaptionSegment[];
  includeTimestamps?: boolean;
  description?: string;
}

/**
 * Render one video as contextual Markdown.
 *
 * The header repeats title, channel, publish date, caption language and the
 * canonical URL so a recalled chunk is self-describing. Caption cues become one
 * `[mm:ss] text` line each (or clean paragraphs when timestamps are disabled);
 * captionless videos fall back to the description with an explicit note.
 */
export function renderYouTubeTranscript(input: YouTubeTranscriptInput): string {
  const segments = input.segments ?? [];
  const header = [
    `# ${input.title}`,
    `Channel: ${input.author ?? "—"} · Published: ${input.published ?? "—"} · ` +
      `Language: ${input.language ?? "—"} · URL: https://www.youtube.com/watch?v=${input.videoId}`,
  ].join("\n");

  if (segments.length > 0) {
    const body =
      input.includeTimestamps === false
        ? paragraphBody(segments)
        : segments
            .map((segment) => `[${formatYouTubeTimestamp(segment.startMs)}] ${segment.text}`)
            .join("\n");
    return `${header}\n\n${body}`;
  }

  const description = String(input.description ?? "").trim();
  const body = description.length > 0 ? description : "(no description)";
  return `${header}\n\n${body}\n\n_No transcript available for this video._`;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  text: string;
}

type FetchImpl = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

interface RequestContext {
  fetchImpl: FetchImpl;
  timeoutMs: number;
}

async function requestText(
  context: RequestContext,
  url: string,
  signal: AbortSignal | undefined,
  secrets: Record<string, string> | undefined,
): Promise<HttpResult> {
  const controller = new AbortController();
  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), context.timeoutMs);
  try {
    const response = await context.fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.8",
        "User-Agent": "cortex-youtube-transcriber/2.0 (+https://cortex.eco)",
      },
      signal: controller.signal,
      redirect: "follow",
    });
    const text = await response.text();
    return { status: response.status, text };
  } catch (error) {
    if (signal?.aborted) throw aborted();
    const raw = error instanceof Error ? error.message : String(error);
    throw new CortexError(
      "connector_sync_failed",
      `YouTube request failed: ${scrubConnectorSecrets(raw, secrets)}`,
    );
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
  }
}

function statusMessage(status: number): string {
  if (status === 404) return "YouTube resource not found (HTTP 404).";
  if (status === 429) return "YouTube rate limited the request (HTTP 429). Retry later.";
  if (status >= 500) return `YouTube is unavailable (HTTP ${status}).`;
  return `YouTube returned HTTP ${status}.`;
}

// ---------------------------------------------------------------------------
// Source resolution + document building
// ---------------------------------------------------------------------------

interface VideoCandidate {
  videoId: string;
  title?: string;
  author?: string;
  published?: string;
  channelId?: string;
}

function extractChannelIdFromPage(html: string): string | undefined {
  return (
    /"channelId":"(UC[A-Za-z0-9_-]{10,})"/.exec(html)?.[1] ??
    /"externalId":"(UC[A-Za-z0-9_-]{10,})"/.exec(html)?.[1] ??
    /\/channel\/(UC[A-Za-z0-9_-]{10,})/.exec(html)?.[1]
  );
}

async function fetchAtomFeed(
  context: RequestContext,
  base: string,
  param: "channel_id" | "playlist_id",
  id: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
): Promise<YouTubeAtomFeed> {
  const url = `${base}/feeds/videos.xml?${param}=${encodeURIComponent(id)}`;
  const response = await requestText(context, url, signal, secrets);
  if (response.status !== 200) {
    throw new CortexError(
      "connector_sync_failed",
      `YouTube ${param === "channel_id" ? "channel" : "playlist"} feed for ${id} failed. ` +
        statusMessage(response.status),
    );
  }
  return parseYouTubeAtomFeed(response.text);
}

async function resolveVideoCandidates(
  context: RequestContext,
  sources: readonly YouTubeSource[],
  base: string,
  signal: AbortSignal,
  secrets: Record<string, string>,
): Promise<VideoCandidate[]> {
  const candidates: VideoCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: VideoCandidate): void => {
    if (seen.has(candidate.videoId)) return;
    seen.add(candidate.videoId);
    candidates.push(candidate);
  };

  for (const source of sources) {
    if (signal.aborted) throw aborted();
    if (source.kind === "video") {
      push({ videoId: source.videoId });
      continue;
    }
    if (source.kind === "channel") {
      const feed = await fetchAtomFeed(context, base, "channel_id", source.channelId, signal, secrets);
      for (const entry of feed.entries) {
        push({ ...entry, channelId: entry.channelId ?? source.channelId });
      }
      continue;
    }
    if (source.kind === "playlist") {
      const feed = await fetchAtomFeed(context, base, "playlist_id", source.playlistId, signal, secrets);
      for (const entry of feed.entries) push({ ...entry });
      continue;
    }
    // `/@handle`: read the channel page once to learn its UC… id.
    const response = await requestText(context, `${base}/@${encodeURIComponent(source.handle)}`, signal, secrets);
    if (response.status !== 200) {
      throw new CortexError(
        "connector_sync_failed",
        `YouTube channel page for @${source.handle} failed. ${statusMessage(response.status)}`,
      );
    }
    const channelId = extractChannelIdFromPage(response.text);
    if (channelId === undefined) {
      throw new CortexError(
        "connector_sync_failed",
        `could not resolve YouTube handle @${source.handle} to a channel id`,
      );
    }
    const feed = await fetchAtomFeed(context, base, "channel_id", channelId, signal, secrets);
    for (const entry of feed.entries) push({ ...entry, channelId: entry.channelId ?? channelId });
  }
  return candidates;
}

interface VideoDocumentInput {
  videoId: string;
  page: YouTubeWatchPage;
  candidate: VideoCandidate;
  segments: readonly YouTubeCaptionSegment[];
  language?: string;
  captionKind?: "manual" | "asr";
  includeTimestamps: boolean;
  channelId?: string;
}

function buildVideoDocument(input: VideoDocumentInput): ConnectorDocument {
  const title =
    input.page.title ??
    input.candidate.title ??
    `Video ${input.videoId}`;
  const author = input.page.author ?? input.candidate.author;
  const published =
    input.page.published ??
    input.candidate.published;
  const channelId = input.page.channelId ?? input.candidate.channelId;
  const hasCaptions = input.segments.length > 0 && input.language !== undefined;

  const content = renderYouTubeTranscript({
    videoId: input.videoId,
    title,
    ...(author !== undefined ? { author } : {}),
    ...(published !== undefined ? { published } : {}),
    ...(hasCaptions && input.language !== undefined ? { language: input.language } : {}),
    segments: input.segments,
    includeTimestamps: input.includeTimestamps,
    ...(input.page.description !== undefined ? { description: input.page.description } : {}),
  });

  const contentHash = sha256Hex(
    JSON.stringify([
      "youtube-transcriber-v1",
      input.videoId,
      title,
      author ?? null,
      published ?? null,
      hasCaptions ? (input.language ?? null) : null,
      input.captionKind ?? null,
      content,
    ]),
  );

  const doc: ConnectorDocument = {
    externalId: input.videoId,
    sourceUri: `youtube://videos/${input.videoId}`,
    title,
    content,
    contentHash,
    metadata: {
      provider: "youtube",
      videoId: input.videoId,
      title,
      author: author ?? null,
      channelId: channelId ?? null,
      published: published ?? null,
      language: hasCaptions ? (input.language ?? null) : null,
      hasCaptions,
      captionKind: hasCaptions ? (input.captionKind ?? "manual") : null,
      includeTimestamps: input.includeTimestamps,
      durationSeconds: input.page.durationSeconds ?? null,
      url: `https://www.youtube.com/watch?v=${input.videoId}`,
    },
  };
  if (published !== undefined) {
    const validAt = Date.parse(published);
    if (Number.isFinite(validAt)) doc.validAt = validAt;
  }
  return doc;
}

async function* fetchYouTubeDelta(
  context: RequestContext,
  config: YouTubeConfig,
  secrets: Record<string, string>,
  cursor: ConnectorSyncCursor,
  signal: AbortSignal,
): AsyncIterable<ConnectorDeltaEvent> {
  const base = normalizeYouTubeBaseUrl(config.youtubeBaseUrl ?? DEFAULT_YOUTUBE_BASE_URL);
  const sources = parseYouTubeSources(config.urls);
  const languages = parseLanguages(config.languages);
  const maxVideos = parseMaxVideos(config.maxVideos);
  const includeTimestamps = parseIncludeTimestamps(config.includeTimestamps);

  if (signal.aborted) throw aborted();
  const candidates = await resolveVideoCandidates(context, sources, base, signal, secrets);

  let emitted = 0;
  let attempted = 0;
  for (const candidate of candidates) {
    if (signal.aborted) throw aborted();
    // `maxVideos` bounds work: both transcriptions and upstream watch requests.
    if (emitted >= maxVideos || attempted >= maxVideos) break;
    // Incremental skip: a tracked video costs zero watch-page requests.
    if (cursor.itemHashes[candidate.videoId] !== undefined) continue;

    attempted += 1;
    const response = await requestText(
      context,
      `${base}/watch?v=${encodeURIComponent(candidate.videoId)}`,
      signal,
      secrets,
    );
    // A playlist entry can be private, removed or region-blocked; skip it
    // rather than failing the whole run.
    if (response.status !== 200) continue;

    const page = parseYouTubeWatchPage(response.text);
    const track = pickCaptionTrack(page.captionTracks, languages);
    let segments: YouTubeCaptionSegment[] = [];
    let language: string | undefined;
    if (track) {
      const captions = await requestText(context, track.baseUrl, signal, secrets);
      if (captions.status === 200) {
        segments = parseTimedTextCaptions(captions.text);
      }
      if (segments.length > 0) language = track.languageCode.toLowerCase().replace(/_/g, "-");
    }

    const doc = buildVideoDocument({
      videoId: candidate.videoId,
      page,
      candidate,
      segments,
      ...(language !== undefined ? { language } : {}),
      ...(segments.length > 0 && track
        ? { captionKind: track.kind === "asr" ? ("asr" as const) : ("manual" as const) }
        : {}),
      includeTimestamps,
    });
    emitted += 1;
    yield { kind: "upsert", doc };
  }
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

/** Build the YouTube Transcriber connector. */
export function createYouTubePlugin(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ConnectorPlugin<YouTubeConfig> {
  const fetchImpl: FetchImpl =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const context: RequestContext = { fetchImpl, timeoutMs };

  return {
    id: "youtube",
    label: "YouTube Transcriber",
    description:
      "Ingest YouTube videos, playlists, and channels as clean, timestamped searchable transcripts.",
    configSchema: CONFIG_SCHEMA,
    validateConfig(config: YouTubeConfig): void {
      validateYouTubeConfig(config);
    },
    async verify(
      config: YouTubeConfig,
      secrets: Record<string, string>,
    ): Promise<ConnectorVerifyResult> {
      let base: string;
      let sources: YouTubeSource[];
      try {
        validateYouTubeConfig(config);
        base = normalizeYouTubeBaseUrl(config.youtubeBaseUrl ?? DEFAULT_YOUTUBE_BASE_URL);
        sources = parseYouTubeSources(config.urls);
      } catch (error) {
        return {
          ok: false,
          message:
            error instanceof Error ? stripCode(error.message) : "Invalid configuration.",
        };
      }
      const first = sources[0] as YouTubeSource;
      const probe =
        first.kind === "video"
          ? { url: `${base}/watch?v=${encodeURIComponent(first.videoId)}`, label: "video watch page" }
          : first.kind === "channel"
            ? {
                url: `${base}/feeds/videos.xml?channel_id=${encodeURIComponent(first.channelId)}`,
                label: "channel feed",
              }
            : first.kind === "playlist"
              ? {
                  url: `${base}/feeds/videos.xml?playlist_id=${encodeURIComponent(first.playlistId)}`,
                  label: "playlist feed",
                }
              : { url: `${base}/@${encodeURIComponent(first.handle)}`, label: "channel page" };
      try {
        const response = await requestText(context, probe.url, undefined, secrets);
        if (response.status === 200) {
          const count = sources.length;
          return {
            ok: true,
            statusCode: 200,
            message: `Connected to YouTube (${count} source${count === 1 ? "" : "s"} configured, ${probe.label} reachable)`,
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          message: `YouTube ${probe.label} failed. ${statusMessage(response.status)}`,
        };
      } catch (error) {
        return {
          ok: false,
          message: scrubConnectorSecrets(
            error instanceof Error ? stripCode(error.message) : String(error),
            secrets,
          ),
        };
      }
    },
    fetchDelta(
      config: YouTubeConfig,
      secrets: Record<string, string>,
      cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      return fetchYouTubeDelta(context, config, secrets, cursor, signal);
    },
  };
}

/** Default YouTube Transcriber instance. */
export const youtubePlugin: ConnectorPlugin<YouTubeConfig> = createYouTubePlugin();
