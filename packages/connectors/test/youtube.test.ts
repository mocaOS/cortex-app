/**
 * YouTube Transcriber connector against a hermetic mock YouTube surface.
 *
 * One real `Bun.serve` on 127.0.0.1:0 implements the slice of YouTube the
 * connector uses: channel + playlist Atom feeds (`/feeds/videos.xml`), channel
 * pages for `/@handle` resolution, watch pages with an embedded
 * `ytInitialPlayerResponse` (videoDetails + `captionTracks`), and `timedtext`
 * caption payloads in both `json3` and classic XML. The tests therefore
 * exercise the real HTTP, parsing and rendering paths, never a stubbed module.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  syncConnectorSource,
} from "../src/index.ts";
import {
  createYouTubePlugin,
  decodeHtmlEntities,
  formatYouTubeTimestamp,
  parseTimedTextCaptions,
  parseYouTubeAtomFeed,
  parseYouTubeSource,
  parseYouTubeSources,
  parseYouTubeWatchPage,
  pickCaptionTrack,
  renderYouTubeTranscript,
  youtubePlugin,
} from "../src/youtube.ts";
import type { ConnectorDocument } from "../src/types.ts";
import type { YouTubeCaptionTrack, YouTubeConfig } from "../src/youtube.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Mock YouTube surface
// ---------------------------------------------------------------------------

interface MockCaption {
  languageCode: string;
  kind?: "asr";
  format: "json3" | "xml";
  body: string;
}

interface MockVideo {
  id: string;
  title: string;
  author: string;
  published: string;
  description: string;
  captions: MockCaption[];
  watchStatus?: number;
}

interface MockState {
  channelId: string;
  channelTitle: string;
  handle: string;
  videos: MockVideo[];
  playlistId: string;
  playlistTitle: string;
  playlistVideoIds: string[];
  feedStatus?: number;
  hideChannelId: boolean;
  requests: string[];
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  close: () => void;
}

const CHANNEL_ID = "UCmockChannelId0000001";
const PLAYLIST_ID = "PLmockPlaylistId0000001";

function videoId(index: number): string {
  return `vid${String(index).padStart(8, "0")}`;
}

function startMock(overrides: Partial<MockState> = {}): MockServer {
  const state: MockState = {
    channelId: CHANNEL_ID,
    channelTitle: "Cortex Channel",
    handle: "cortexchannel",
    videos: [],
    playlistId: PLAYLIST_ID,
    playlistTitle: "Cortex Playlist",
    playlistVideoIds: [],
    hideChannelId: false,
    requests: [],
    ...overrides,
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request: Request): Response {
      const url = new URL(request.url);
      state.requests.push(`${url.pathname}${url.search}`);
      const origin = url.origin;

      if (url.pathname === "/feeds/videos.xml") {
        if (state.feedStatus !== undefined) {
          return new Response("feed failure", { status: state.feedStatus });
        }
        const channelId = url.searchParams.get("channel_id");
        const playlistId = url.searchParams.get("playlist_id");
        let ids: string[] | undefined;
        let title = "";
        let author = "";
        if (channelId !== null && channelId === state.channelId) {
          ids = state.videos.map((video) => video.id);
          title = state.channelTitle;
          author = state.channelTitle;
        } else if (playlistId !== null && playlistId === state.playlistId) {
          ids = state.playlistVideoIds;
          title = state.playlistTitle;
          author = state.playlistTitle;
        }
        if (ids === undefined) return new Response("not found", { status: 404 });
        return xml(atomFeed(state, ids, title, author));
      }

      if (url.pathname === `/@${state.handle}`) {
        const channelJson = state.hideChannelId ? "" : `"channelId":"${state.channelId}",`;
        return html(
          `<html><head><title>${escapeXml(state.channelTitle)}</title></head>` +
            `<body><script>window.ytInitialData = {${channelJson}"header":{}};</script></body></html>`,
        );
      }

      if (url.pathname === "/watch") {
        const id = url.searchParams.get("v") ?? "";
        const video = state.videos.find((candidate) => candidate.id === id);
        if (!video) return new Response("missing video", { status: 404 });
        if (video.watchStatus !== undefined) {
          return new Response("watch failure", { status: video.watchStatus });
        }
        return html(watchPageHtml(origin, state, video));
      }

      if (url.pathname === "/timedtext") {
        const id = url.searchParams.get("v") ?? "";
        const language = url.searchParams.get("lang") ?? "";
        const video = state.videos.find((candidate) => candidate.id === id);
        const caption = video?.captions.find((entry) => entry.languageCode === language);
        if (!caption) return new Response("missing caption", { status: 404 });
        if (caption.format === "json3") {
          return new Response(caption.body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return xml(caption.body);
      }

      return new Response("not found", { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  const close = (): void => {
    server.stop(true);
  };
  cleanups.push(close);
  return { state, baseUrl, close };
}

function xml(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function html(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function atomFeed(state: MockState, ids: string[], title: string, author: string): string {
  const entries = ids
    .map((id) => state.videos.find((video) => video.id === id))
    .filter((video): video is MockVideo => video !== undefined)
    .map(
      (video) =>
        `<entry>` +
        `<id>yt:video:${video.id}</id>` +
        `<yt:videoId>${video.id}</yt:videoId>` +
        `<yt:channelId>${state.channelId}</yt:channelId>` +
        `<title>${escapeXml(video.title)}</title>` +
        `<link rel="alternate" href="https://www.youtube.com/watch?v=${video.id}"/>` +
        `<author><name>${escapeXml(video.author)}</name></author>` +
        `<published>${video.published}</published>` +
        `</entry>`,
    );
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">` +
    `<title>${escapeXml(title)}</title>` +
    `<author><name>${escapeXml(author)}</name></author>` +
    `${entries.join("")}</feed>`
  );
}

function watchPageHtml(origin: string, state: MockState, video: MockVideo): string {
  const captionTracks = video.captions.map((caption) => ({
    baseUrl: `${origin}/timedtext?v=${video.id}&lang=${caption.languageCode}`,
    languageCode: caption.languageCode,
    ...(caption.kind === "asr" ? { kind: "asr" } : {}),
    name: { simpleText: `${caption.languageCode} captions` },
  }));
  const player = {
    videoDetails: {
      videoId: video.id,
      title: video.title,
      author: video.author,
      channelId: state.channelId,
      lengthSeconds: "754",
      shortDescription: video.description,
    },
    microformat: {
      playerMicroformatRenderer: { publishDate: video.published, uploadDate: video.published },
    },
    captions: { playerCaptionsTracklistRenderer: { captionTracks } },
  };
  return (
    `<html><head><title>${escapeXml(video.title)} - YouTube</title></head><body>` +
    `<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>` +
    `</body></html>`
  );
}

function mockCaption(
  languageCode: string,
  body: string,
  kind?: "asr",
): MockCaption {
  return {
    languageCode,
    format: "xml",
    body,
    ...(kind === "asr" ? { kind } : {}),
  };
}

function mockVideo(index: number, overrides: Partial<MockVideo> = {}): MockVideo {
  const id = videoId(index);
  return {
    id,
    title: `Video ${index}`,
    author: "Cortex Channel",
    published: `2024-0${index}-15T10:00:00Z`,
    description: `Description of video ${index}.`,
    captions: [
      mockCaption(
        "en",
        `<transcript><text start="0" dur="2.5">Hello &amp; welcome to video ${index}</text>` +
          `<text start="2.5" dur="2">It&#39;s a &quot;test&quot;</text>` +
          `<text start="65" dur="3">Minute two</text>` +
          `<text start="3725" dur="3">Past the hour</text></transcript>`,
      ),
    ],
    ...overrides,
  };
}

function youtubeConfig(mock: MockServer, overrides: Partial<YouTubeConfig> = {}): YouTubeConfig {
  return {
    urls: [`https://www.youtube.com/channel/${mock.state.channelId}`],
    youtubeBaseUrl: mock.baseUrl,
    ...overrides,
  };
}

async function collect(
  _mock: MockServer,
  config: YouTubeConfig,
  cursor: { cursor?: string; itemHashes: Record<string, string> } = { itemHashes: {} },
  signal?: AbortSignal,
): Promise<Array<{ kind: string; doc: ConnectorDocument }>> {
  const plugin = createYouTubePlugin({ timeoutMs: 5_000 });
  const events: Array<{ kind: string; doc: ConnectorDocument }> = [];
  const controller = signal ? undefined : new AbortController();
  for await (const event of plugin.fetchDelta(
    config,
    {},
    cursor,
    signal ?? (controller as AbortController).signal,
  )) {
    if (event.kind !== "upsert") continue;
    events.push({ kind: event.kind, doc: event.doc });
  }
  return events;
}

interface EngineSetup {
  engine: CortexEngine;
  signer: ReturnType<typeof generateKeypair>;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  sourceId: string;
}

function engineSetup(
  _mock: MockServer,
  config: YouTubeConfig,
  secrets: Record<string, string> = {},
): EngineSetup {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const signer = generateKeypair("human:youtube", "human");
  engine.registerPrincipal(signer);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("youtube-test-key"));
  const registry = new ConnectorRegistry();
  registry.register(createYouTubePlugin({ timeoutMs: 5_000 }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "youtube",
    scopeId,
    name: "YouTube",
    config: config as unknown as Record<string, unknown>,
    secrets,
    autoSyncMinutes: 60,
  });
  return { engine, signer, store, registry, scopeId, sourceId: source.id };
}

async function sync(
  setup: EngineSetup,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof syncConnectorSource>>> {
  return syncConnectorSource({
    engine: setup.engine,
    signer: setup.signer,
    store: setup.store,
    registry: setup.registry,
    sourceId: setup.sourceId,
    ...(signal ? { signal } : {}),
  });
}

// ---------------------------------------------------------------------------
// Pure URL parser
// ---------------------------------------------------------------------------

describe("parseYouTubeSource", () => {
  const id = "dQw4w9WgXcQ";

  test("parses every supported video URL shape", () => {
    expect(parseYouTubeSource(`https://www.youtube.com/watch?v=${id}`)).toEqual({
      kind: "video",
      videoId: id,
    });
    expect(parseYouTubeSource(`https://www.youtube.com/watch?v=${id}&t=42s&list=PL123456789`)).toEqual({
      kind: "video",
      videoId: id,
    });
    expect(parseYouTubeSource(`https://youtu.be/${id}?t=10`)).toEqual({ kind: "video", videoId: id });
    expect(parseYouTubeSource(`https://www.youtube.com/shorts/${id}`)).toEqual({
      kind: "video",
      videoId: id,
    });
    expect(parseYouTubeSource(`https://www.youtube.com/embed/${id}`)).toEqual({
      kind: "video",
      videoId: id,
    });
    expect(parseYouTubeSource(`https://m.youtube.com/watch?v=${id}`)).toEqual({
      kind: "video",
      videoId: id,
    });
    expect(parseYouTubeSource(`youtu.be/${id}`)).toEqual({ kind: "video", videoId: id });
    expect(parseYouTubeSource(id)).toEqual({ kind: "video", videoId: id });
  });

  test("parses playlists, channels, raw channel ids and handles", () => {
    expect(parseYouTubeSource("https://www.youtube.com/playlist?list=PL1234567890abcdef")).toEqual({
      kind: "playlist",
      playlistId: "PL1234567890abcdef",
    });
    expect(parseYouTubeSource("https://www.youtube.com/channel/UCmockChannelId0000001")).toEqual({
      kind: "channel",
      channelId: "UCmockChannelId0000001",
    });
    expect(parseYouTubeSource("https://www.youtube.com/channel/UCmockChannelId0000001/videos")).toEqual({
      kind: "channel",
      channelId: "UCmockChannelId0000001",
    });
    expect(parseYouTubeSource("UCmockChannelId0000001")).toEqual({
      kind: "channel",
      channelId: "UCmockChannelId0000001",
    });
    expect(parseYouTubeSource("https://www.youtube.com/@mkbhd")).toEqual({
      kind: "handle",
      handle: "mkbhd",
    });
    expect(parseYouTubeSource("https://www.youtube.com/@mkbhd/videos")).toEqual({
      kind: "handle",
      handle: "mkbhd",
    });
    expect(parseYouTubeSource("@mkbhd")).toEqual({ kind: "handle", handle: "mkbhd" });
    expect(parseYouTubeSource("PL1234567890abcdef")).toEqual({
      kind: "playlist",
      playlistId: "PL1234567890abcdef",
    });
  });

  test("rejects everything unrecognized", () => {
    expect(parseYouTubeSource("")).toBeUndefined();
    expect(parseYouTubeSource("   ")).toBeUndefined();
    expect(parseYouTubeSource("not a url")).toBeUndefined();
    expect(parseYouTubeSource("https://example.com/foo")).toBeUndefined();
    expect(parseYouTubeSource("https://example.com/watch?v=")).toBeUndefined();
    expect(parseYouTubeSource("definitely-not-a-url")).toBeUndefined();
  });

  test("parseYouTubeSources requires one entry and deduplicates", () => {
    expect(() => parseYouTubeSources([])).toThrow(/at least one/);
    expect(() => parseYouTubeSources("")).toThrow(/at least one/);
    expect(() => parseYouTubeSources([`https://example.com/nope`])).toThrow(/not a recognised/);
    const sources = parseYouTubeSources(
      [`https://youtu.be/${id}`, `https://youtu.be/${id}`, "@mkbhd", "@mkbhd"],
    );
    expect(sources).toEqual([
      { kind: "video", videoId: id },
      { kind: "handle", handle: "mkbhd" },
    ]);
    // The form sends a csv string; the engine may store an array.
    expect(parseYouTubeSources(`https://youtu.be/${id}`)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Timedtext + rendering
// ---------------------------------------------------------------------------

describe("parseTimedTextCaptions", () => {
  test("parses classic XML cues with entities decoded", () => {
    const segments = parseTimedTextCaptions(
      `<?xml version="1.0" encoding="utf-8" ?><transcript>` +
        `<text start="1.5" dur="2.25">Hello &amp; welcome</text>` +
        `<text start="0" dur="1.5">It&#39;s &quot;fine&quot;</text>` +
        `<text start="3723.4" dur="2">Past &amp;amp; hour</text>` +
        `</transcript>`,
    );
    expect(segments).toEqual([
      { startMs: 0, durationMs: 1500, text: 'It\'s "fine"' },
      { startMs: 1500, durationMs: 2250, text: "Hello & welcome" },
      { startMs: 3_723_400, durationMs: 2000, text: "Past & hour" },
    ]);
  });

  test("parses json3 events and joins multi-seg cues", () => {
    const segments = parseTimedTextCaptions(
      JSON.stringify({
        wireMagic: "pb3",
        events: [
          { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
          { tStartMs: 61000, dDurationMs: 2000, segs: [{ utf8: "Minute\u00a0two" }] },
          { tStartMs: 62000, segs: [] },
        ],
      }),
    );
    expect(segments).toEqual([
      { startMs: 0, durationMs: 1500, text: "Hello world" },
      { startMs: 61000, durationMs: 2000, text: "Minute two" },
    ]);
  });

  test("parses srv3 <p t d> cues and tolerates empty payloads", () => {
    expect(
      parseTimedTextCaptions(`<timedtext><body><p t="0" d="1000"><s>Hi</s><s> there</s></p></body></timedtext>`),
    ).toEqual([{ startMs: 0, durationMs: 1000, text: "Hi there" }]);
    expect(parseTimedTextCaptions("")).toEqual([]);
    expect(parseTimedTextCaptions("<html>error page</html>")).toEqual([]);
    expect(parseTimedTextCaptions("{}")).toEqual([]);
  });

  test("decodes the YouTube entity set without dropping unknown refs", () => {
    expect(decodeHtmlEntities("a &amp; b &lt;c&gt; &#65; &#x1F600; &unknown;")).toBe(
      "a & b <c> A \u{1f600} &unknown;",
    );
  });

  test("formats cue offsets as mm:ss and h:mm:ss", () => {
    expect(formatYouTubeTimestamp(0)).toBe("00:00");
    expect(formatYouTubeTimestamp(4_900)).toBe("00:04");
    expect(formatYouTubeTimestamp(65_000)).toBe("01:05");
    expect(formatYouTubeTimestamp(3_725_000)).toBe("1:02:05");
    expect(formatYouTubeTimestamp(-10)).toBe("00:00");
  });
});

describe("renderYouTubeTranscript", () => {
  test("renders the self-describing header and timestamped cues", () => {
    const markdown = renderYouTubeTranscript({
      videoId: "vid00000001",
      title: "Cortex & Friends",
      author: "Cortex Channel",
      published: "2024-01-15T10:00:00Z",
      language: "en",
      includeTimestamps: true,
      segments: [
        { startMs: 0, text: "Hello" },
        { startMs: 65_000, text: "Later" },
      ],
    });
    expect(markdown.startsWith("# Cortex & Friends\nChannel: Cortex Channel")).toBe(true);
    expect(markdown).toContain(
      "Channel: Cortex Channel · Published: 2024-01-15T10:00:00Z · Language: en · URL: https://www.youtube.com/watch?v=vid00000001",
    );
    expect(markdown).toContain("[00:00] Hello");
    expect(markdown).toContain("[01:05] Later");
  });

  test("omits timestamps when configured and falls back to descriptions", () => {
    const noTimestamps = renderYouTubeTranscript({
      videoId: "vid00000001",
      title: "T",
      segments: [{ startMs: 0, text: "Hello" }],
      includeTimestamps: false,
    });
    expect(noTimestamps).not.toContain("[00:00]");

    const captionless = renderYouTubeTranscript({
      videoId: "vid00000002",
      title: "Captionless",
      author: "Channel",
      published: "2024-02-01T00:00:00Z",
      description: "This video has no captions.",
    });
    expect(captionless).toContain("Language: —");
    expect(captionless).toContain("This video has no captions.");
    expect(captionless).toContain("_No transcript available for this video._");
  });
});

// ---------------------------------------------------------------------------
// Atom feed + watch page parsers + track selection
// ---------------------------------------------------------------------------

describe("feed, watch page and caption selection", () => {
  test("parseYouTubeAtomFeed reads entries, author and published", () => {
    const feed = parseYouTubeAtomFeed(
      `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">` +
        `<title>Cortex &amp; Co</title><author><name>Feed Owner</name></author>` +
        `<entry><id>yt:video:vid00000001</id><yt:videoId>vid00000001</yt:videoId>` +
        `<yt:channelId>UCmockChannelId0000001</yt:channelId>` +
        `<title>First &amp; best</title><author><name>Alice</name></author>` +
        `<published>2024-03-01T10:00:00+00:00</published></entry>` +
        `<entry><yt:videoId>vid00000002</yt:videoId><title>Second</title></entry>` +
        `<entry><yt:videoId>vid00000002</yt:videoId><title>Duplicate</title></entry>` +
        `</feed>`,
    );
    expect(feed.title).toBe("Cortex & Co");
    expect(feed.author).toBe("Feed Owner");
    expect(feed.entries).toEqual([
      {
        videoId: "vid00000001",
        title: "First & best",
        author: "Alice",
        published: "2024-03-01T10:00:00+00:00",
        channelId: "UCmockChannelId0000001",
      },
      { videoId: "vid00000002", title: "Second" },
    ]);
  });

  test("parseYouTubeWatchPage extracts details and caption tracks", () => {
    const page = parseYouTubeWatchPage(
      `<html><head><title>Ignored - YouTube</title></head><body><script>` +
        `var ytInitialPlayerResponse = ${JSON.stringify({
          videoDetails: {
            videoId: "vid00000001",
            title: "Real title",
            author: "Real author",
            channelId: "UCmockChannelId0000001",
            lengthSeconds: "754",
            shortDescription: "Line one\nLine two",
          },
          microformat: { playerMicroformatRenderer: { publishDate: "2024-03-01T10:00:00Z" } },
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [
                {
                  baseUrl: "http://127.0.0.1:1/timedtext?v=x&lang=de",
                  languageCode: "de",
                  name: { simpleText: "Deutsch" },
                },
              ],
            },
          },
        })};</script></body></html>`,
    );
    expect(page.title).toBe("Real title");
    expect(page.author).toBe("Real author");
    expect(page.channelId).toBe("UCmockChannelId0000001");
    expect(page.published).toBe("2024-03-01T10:00:00Z");
    expect(page.description).toBe("Line one\nLine two");
    expect(page.durationSeconds).toBe(754);
    expect(page.captionTracks).toEqual([
      { baseUrl: "http://127.0.0.1:1/timedtext?v=x&lang=de", languageCode: "de", name: "Deutsch" },
    ]);
  });

  test("pickCaptionTrack prefers manual captions, then language order", () => {
    const asrEnglish: YouTubeCaptionTrack = {
      baseUrl: "http://x/en-asr",
      languageCode: "en",
      kind: "asr",
    };
    const manualGerman: YouTubeCaptionTrack = { baseUrl: "http://x/de", languageCode: "de" };
    const manualEnglish: YouTubeCaptionTrack = { baseUrl: "http://x/en", languageCode: "en" };
    expect(pickCaptionTrack([asrEnglish, manualGerman], ["en", "de"])).toBe(manualGerman);
    expect(pickCaptionTrack([asrEnglish, manualEnglish], ["en", "de"])).toBe(manualEnglish);
    expect(pickCaptionTrack([asrEnglish], ["en", "de"])).toBe(asrEnglish);
    expect(pickCaptionTrack([asrEnglish, manualGerman], ["en"])).toBe(asrEnglish);
    expect(pickCaptionTrack([asrEnglish], ["fr"])).toBeUndefined();
    expect(pickCaptionTrack([], ["en"])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Config validation + verify
// ---------------------------------------------------------------------------

describe("YouTube Transcriber config", () => {
  test("describes itself like the Cortex app catalog entry", () => {
    expect(youtubePlugin.id).toBe("youtube");
    expect(youtubePlugin.label).toBe("YouTube Transcriber");
    expect(youtubePlugin.description).toBe(
      "Ingest YouTube videos, playlists, and channels as clean, timestamped searchable transcripts.",
    );
    const keys = youtubePlugin.configSchema.map((field) => field.key);
    expect(keys).toEqual(["urls", "languages", "maxVideos", "includeTimestamps", "apiKey"]);
    const byKey = new Map(youtubePlugin.configSchema.map((field) => [field.key, field]));
    expect(byKey.get("urls")?.type).toBe("csv");
    expect(byKey.get("urls")?.required).toBe(true);
    expect(byKey.get("languages")?.defaultValue).toBe("en, de");
    expect(byKey.get("maxVideos")?.defaultValue).toBe(25);
    expect(byKey.get("includeTimestamps")?.defaultValue).toBe(true);
    expect(byKey.get("apiKey")?.type).toBe("secret");
    expect(byKey.get("apiKey")?.required).toBeUndefined();
  });

  test("validateConfig rejects secret keys inside config", () => {
    const plugin = createYouTubePlugin();
    expect(() =>
      plugin.validateConfig({
        urls: ["https://youtu.be/dQw4w9WgXcQ"],
        apiKey: "plaintext-key",
      } as unknown as YouTubeConfig),
    ).toThrow(/apiKey must be supplied in secrets, not config/);
    expect(() =>
      plugin.validateConfig({
        urls: ["https://youtu.be/dQw4w9WgXcQ"],
        token: "plaintext",
      } as unknown as YouTubeConfig),
    ).toThrow(/token must be supplied in secrets, not config/);
    // An untouched empty secret field is tolerated.
    expect(() =>
      plugin.validateConfig({
        urls: ["https://youtu.be/dQw4w9WgXcQ"],
        apiKey: "",
      } as unknown as YouTubeConfig),
    ).not.toThrow();
  });

  test("validateConfig enforces urls, languages, maxVideos and base URL", () => {
    const plugin = createYouTubePlugin();
    expect(() => plugin.validateConfig({ urls: [] })).toThrow(/at least one/);
    expect(() =>
      plugin.validateConfig({ urls: ["https://example.com/not-youtube"] }),
    ).toThrow(/not a recognised/);
    expect(() =>
      plugin.validateConfig({ urls: ["https://youtu.be/dQw4w9WgXcQ"], maxVideos: 0 }),
    ).toThrow(/positive integer/);
    expect(() =>
      plugin.validateConfig({ urls: ["https://youtu.be/dQw4w9WgXcQ"], languages: ["klingon"] }),
    ).toThrow(/valid language code/);
    expect(() =>
      plugin.validateConfig({
        urls: ["https://youtu.be/dQw4w9WgXcQ"],
        youtubeBaseUrl: "ftp://youtube.com",
      }),
    ).toThrow(/http:\/\//);
    expect(() =>
      plugin.validateConfig({
        urls: ["https://youtu.be/dQw4w9WgXcQ"],
        includeTimestamps: "maybe" as unknown as boolean,
      }),
    ).toThrow(/boolean/);
    // Valid forms from the generic UI (csv strings, defaults).
    expect(() =>
      plugin.validateConfig({
        urls: "https://youtu.be/dQw4w9WgXcQ\nhttps://www.youtube.com/@mkbhd" as unknown as string[],
        languages: "EN, de" as unknown as string[],
        maxVideos: 5,
        includeTimestamps: true,
      }),
    ).not.toThrow();
  });

  test("verify probes the first source and maps failures", async () => {
    const mock = startMock({ videos: [mockVideo(1)] });
    const plugin = createYouTubePlugin({ timeoutMs: 5_000 });

    const channelProbe = await plugin.verify(youtubeConfig(mock), {});
    expect(channelProbe.ok).toBe(true);
    expect(channelProbe.statusCode).toBe(200);
    expect(channelProbe.message).toBe(
      "Connected to YouTube (1 source configured, channel feed reachable)",
    );
    expect(mock.state.requests.some((url) => url.startsWith("/feeds/videos.xml?channel_id="))).toBe(
      true,
    );

    const videoProbe = await plugin.verify(
      { urls: [`https://www.youtube.com/watch?v=${videoId(1)}`], youtubeBaseUrl: mock.baseUrl },
      {},
    );
    expect(videoProbe.ok).toBe(true);
    expect(videoProbe.message).toMatch(/video watch page reachable/);

    const failing = startMock({ feedStatus: 404 });
    const notFound = await plugin.verify(youtubeConfig(failing), {});
    expect(notFound.ok).toBe(false);
    expect(notFound.statusCode).toBe(404);
    expect(notFound.message).toMatch(/not found/i);

    const invalid = await plugin.verify({ urls: ["nope"] }, {});
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toMatch(/not a recognised/);
  });
});

// ---------------------------------------------------------------------------
// Delta fetching
// ---------------------------------------------------------------------------

describe("fetchDelta", () => {
  test("ingests a channel feed with captions, timestamps and validAt", async () => {
    const mock = startMock({ videos: [mockVideo(1)] });
    const events = await collect(mock, youtubeConfig(mock));
    expect(events).toHaveLength(1);
    const doc = events[0]?.doc;
    expect(doc).toBeDefined();
    if (!doc) return;

    expect(doc.externalId).toBe(videoId(1));
    expect(doc.sourceUri).toBe(`youtube://videos/${videoId(1)}`);
    expect(doc.title).toBe("Video 1");
    expect(doc.validAt).toBe(Date.parse("2024-01-15T10:00:00Z"));
    expect(doc.content.split("\n")[0]).toBe("# Video 1");
    expect(doc.content).toContain(
      `Channel: Cortex Channel · Published: 2024-01-15T10:00:00Z · Language: en · URL: https://www.youtube.com/watch?v=${videoId(1)}`,
    );
    expect(doc.content).toContain("[00:00] Hello & welcome to video 1");
    expect(doc.content).toContain(`[00:02] It's a "test"`);
    expect(doc.content).toContain("[01:05] Minute two");
    expect(doc.content).toContain("[1:02:05] Past the hour");
    expect(doc.metadata.hasCaptions).toBe(true);
    expect(doc.metadata.language).toBe("en");
    expect(doc.metadata.captionKind).toBe("manual");
    expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/);

    expect(mock.state.requests).toContain(`/watch?v=${videoId(1)}`);
    expect(mock.state.requests).toContain(`/timedtext?v=${videoId(1)}&lang=en`);
  });

  test("resolves /@handle through the channel page before the feed", async () => {
    const mock = startMock({ videos: [mockVideo(2)] });
    const events = await collect(
      mock,
      youtubeConfig(mock, { urls: [`https://www.youtube.com/@${mock.state.handle}`] }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.doc.externalId).toBe(videoId(2));
    expect(mock.state.requests[0]).toBe(`/@${mock.state.handle}`);
    expect(mock.state.requests).toContain(`/feeds/videos.xml?channel_id=${mock.state.channelId}`);
  });

  test("fails clearly when a handle cannot be resolved", async () => {
    const mock = startMock({ videos: [mockVideo(1)], hideChannelId: true });
    const plugin = createYouTubePlugin({ timeoutMs: 5_000 });
    const iterate = async (): Promise<void> => {
      for await (const _event of plugin.fetchDelta(
        youtubeConfig(mock, { urls: [`https://www.youtube.com/@${mock.state.handle}`] }),
        {},
        { itemHashes: {} },
        new AbortController().signal,
      )) {
        // drain
      }
    };
    await expect(iterate()).rejects.toThrow(
      new RegExp(`could not resolve YouTube handle @${mock.state.handle}`),
    );
  });

  test("reads playlist feeds and honours maxVideos", async () => {
    const mock = startMock({
      videos: [mockVideo(1), mockVideo(2), mockVideo(3)],
      playlistVideoIds: [videoId(1), videoId(2), videoId(3)],
    });
    const config = youtubeConfig(mock, {
      urls: [`https://www.youtube.com/playlist?list=${PLAYLIST_ID}`],
      maxVideos: 2,
    });
    const events = await collect(mock, config);
    expect(events.map((event) => event.doc.externalId)).toEqual([videoId(1), videoId(2)]);
    expect(
      mock.state.requests.some((url) => url.startsWith(`/feeds/videos.xml?playlist_id=${PLAYLIST_ID}`)),
    ).toBe(true);
    expect(mock.state.requests).not.toContain(`/watch?v=${videoId(3)}`);
  });

  test("prefers manual captions across languages and can force a language", async () => {
    const asrEnglish = JSON.stringify({
      events: [{ tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: "Automatic English" }] }],
    });
    const video = mockVideo(4, {
      captions: [
        { languageCode: "en", kind: "asr", format: "json3", body: asrEnglish },
        mockCaption("de", `<transcript><text start="0" dur="2">Manuelles Deutsch</text></transcript>`),
      ],
    });
    const mock = startMock({ videos: [video], playlistVideoIds: [video.id] });

    const preferred = await collect(mock, youtubeConfig(mock));
    expect(preferred).toHaveLength(1);
    expect(preferred[0]?.doc.metadata.language).toBe("de");
    expect(preferred[0]?.doc.metadata.captionKind).toBe("manual");
    expect(preferred[0]?.doc.content).toContain("Manuelles Deutsch");
    expect(preferred[0]?.doc.content).not.toContain("Automatic English");

    const forced = await collect(mock, youtubeConfig(mock, { languages: ["en"] }));
    expect(forced[0]?.doc.metadata.language).toBe("en");
    expect(forced[0]?.doc.metadata.captionKind).toBe("asr");
    expect(forced[0]?.doc.content).toContain("Automatic English");
  });

  test("parses json3 captions when the watch page advertises them", async () => {
    const video = mockVideo(5, {
      captions: [
        {
          languageCode: "en",
          format: "json3",
          body: JSON.stringify({
            events: [
              { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: "JSON3 first" }] },
              { tStartMs: 61_000, dDurationMs: 2000, segs: [{ utf8: "JSON3 second" }] },
            ],
          }),
        },
      ],
    });
    const mock = startMock({ videos: [video], playlistVideoIds: [video.id] });
    const events = await collect(mock, youtubeConfig(mock));
    const content = events[0]?.doc.content ?? "";
    expect(content).toContain("[00:00] JSON3 first");
    expect(content).toContain("[01:01] JSON3 second");
  });

  test("falls back to the description when captions are disabled", async () => {
    const video = mockVideo(6, { captions: [], description: "Chapter list only, no captions." });
    const mock = startMock({ videos: [video], playlistVideoIds: [video.id] });
    const events = await collect(mock, youtubeConfig(mock));
    expect(events).toHaveLength(1);
    const doc = events[0]?.doc;
    expect(doc?.metadata.hasCaptions).toBe(false);
    expect(doc?.metadata.captionKind).toBeNull();
    expect(doc?.metadata.language).toBeNull();
    expect(doc?.content).toContain("Language: —");
    expect(doc?.content).toContain("Chapter list only, no captions.");
    expect(doc?.content).toContain("_No transcript available for this video._");
  });

  test("renders clean paragraphs when timestamps are disabled", async () => {
    const mock = startMock({ videos: [mockVideo(7)] });
    const events = await collect(mock, youtubeConfig(mock, { includeTimestamps: false }));
    const content = events[0]?.doc.content ?? "";
    expect(content).not.toContain("[00:00]");
    expect(content).toContain("Hello & welcome to video 7");
    expect(content).toContain("Minute two");
  });

  test("skips tracked videos without a watch-page request (incremental)", async () => {
    const mock = startMock({ videos: [mockVideo(1), mockVideo(2)] });
    const cursor = { itemHashes: { [videoId(1)]: "previously-synced-hash" } };
    const events = await collect(mock, youtubeConfig(mock), cursor);
    expect(events.map((event) => event.doc.externalId)).toEqual([videoId(2)]);
    expect(mock.state.requests).not.toContain(`/watch?v=${videoId(1)}`);
    expect(mock.state.requests).toContain(`/watch?v=${videoId(2)}`);
  });

  test("skips unplayable videos instead of failing the whole run", async () => {
    const mock = startMock({
      videos: [mockVideo(1, { watchStatus: 404 }), mockVideo(2)],
    });
    const events = await collect(mock, youtubeConfig(mock));
    expect(events.map((event) => event.doc.externalId)).toEqual([videoId(2)]);
  });

  test("respects an abort before and during iteration", async () => {
    const mock = startMock({ videos: [mockVideo(1), mockVideo(2)] });
    const plugin = createYouTubePlugin({ timeoutMs: 5_000 });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      (async () => {
        for await (const _event of plugin.fetchDelta(
          youtubeConfig(mock),
          {},
          { itemHashes: {} },
          preAborted.signal,
        )) {
          // drain
        }
      })(),
    ).rejects.toThrow(/aborted/);

    const midRun = new AbortController();
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const event of plugin.fetchDelta(
          youtubeConfig(mock),
          {},
          { itemHashes: {} },
          midRun.signal,
        )) {
          if (event.kind === "upsert") seen.push(event.doc.externalId);
          midRun.abort();
        }
      })(),
    ).rejects.toThrow(/aborted/);
    expect(seen).toEqual([videoId(1)]);
  });
});

// ---------------------------------------------------------------------------
// End-to-end through syncConnectorSource
// ---------------------------------------------------------------------------

describe("syncConnectorSource E2E", () => {
  test("records transcript evidence once and skips it on the next sync", async () => {
    const mock = startMock({
      videos: [
        mockVideo(1),
        mockVideo(2, { captions: [], description: "No captions here." }),
      ],
    });
    const setup = engineSetup(mock, youtubeConfig(mock));

    const first = await sync(setup);
    expect(first.itemsUpserted).toBe(2);
    expect(first.itemsSkipped).toBe(0);
    expect(first.evidenceCount).toBeGreaterThanOrEqual(2);
    expect(first.itemsBlocked).toBe(0);

    const evidence = setup.engine.listEvidenceBySource(
      setup.scopeId,
      `youtube://videos/${videoId(1)}`,
    );
    expect(evidence.length).toBeGreaterThan(0);
    const joined = evidence.map((record) => record.content ?? "").join("\n\n");
    expect(joined).toContain("# Video 1");
    expect(joined).toContain("[00:00] Hello & welcome to video 1");
    const withMetadata = evidence[0];
    expect(withMetadata?.sourceClass).toBe("youtube");
    expect(withMetadata?.validAt).toBe(Date.parse("2024-01-15T10:00:00Z"));
    expect(withMetadata?.metadata?.pluginId).toBe("youtube");
    expect(withMetadata?.metadata?.title).toBe("Video 1");

    const captionlessEvidence = setup.engine.listEvidenceBySource(
      setup.scopeId,
      `youtube://videos/${videoId(2)}`,
    );
    expect(captionlessEvidence.length).toBeGreaterThan(0);
    expect(captionlessEvidence.map((record) => record.content ?? "").join("\n")).toContain(
      "No captions here.",
    );

    const cursor = setup.store.getCursor(setup.sourceId);
    expect(Object.keys(cursor.itemHashes).sort()).toEqual([videoId(1), videoId(2)].sort());

    const watchRequestsBefore = mock.state.requests.filter((url) => url.startsWith("/watch?")).length;
    const second = await sync(setup);
    expect(second.itemsUpserted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    // Incremental skip happens inside the plugin, before any watch request.
    const watchRequestsAfter = mock.state.requests.filter((url) => url.startsWith("/watch?")).length;
    expect(watchRequestsAfter).toBe(watchRequestsBefore);
    expect(Object.keys(setup.store.getCursor(setup.sourceId).itemHashes)).toHaveLength(2);

    const status = setup.store.get(setup.sourceId);
    expect(status?.lastStatus).toBe("ok");
    expect(status?.documentCount).toBe(2);
  });

  test("surfaces upstream feed failures as a scrubbed connector error", async () => {
    const mock = startMock({ feedStatus: 500 });
    const setup = engineSetup(mock, youtubeConfig(mock));
    await expect(sync(setup)).rejects.toThrow(/channel feed/);
    const status = setup.store.get(setup.sourceId);
    expect(status?.lastStatus).toBe("error");
    expect(status?.lastError).toMatch(/HTTP 500/);
  });
});
