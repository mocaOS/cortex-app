/**
 * `@mocaos/cortex-connectors` public surface.
 *
 * One tiny plugin contract (`ConnectorPlugin<TConfig>`), one generic SQLite
 * store with AES-256-GCM secrets, one sync orchestrator that writes strictly
 * through `CortexEngine`, and the thirteen built-in zero-dependency connectors:
 * Paperless-ngx, web crawl, WebDAV, Nextcloud, Dropbox, Google Drive, OneDrive,
 * SharePoint, YouTube, Notion, Slack, S3 / MinIO / R2 and Linear.
 */

export * from "./types.ts";
export * from "./registry.ts";
export * from "./store.ts";
export * from "./sync.ts";
export * from "./paperless.ts";
export * from "./web-crawl.ts";
export * from "./webdav.ts";
export * from "./nextcloud.ts";
export * from "./dropbox.ts";
export * from "./gdrive.ts";
export * from "./onedrive.ts";
export * from "./youtube.ts";
export * from "./notion.ts";
export * from "./slack.ts";
export * from "./s3.ts";
export * from "./linear.ts";
export * from "./p70-source-freshness.ts";
export * from "./p77-sync-reconcile.ts";

/**
 * SharePoint is re-exported by name, not by `export *`.
 *
 * `sharepoint.ts` and `onedrive.ts` both export `DEFAULT_GRAPH_BASE_URL` and
 * `DEFAULT_AUTH_BASE_URL` (same Graph/Azure values, different module scope).
 * Two star exports would be a TS2308 ambiguous-export collision, so the
 * SharePoint constants are aliased with an explicit prefix instead.
 */
export {
  DEFAULT_AUTH_BASE_URL as SHAREPOINT_DEFAULT_AUTH_BASE_URL,
  DEFAULT_GRAPH_BASE_URL as SHAREPOINT_DEFAULT_GRAPH_BASE_URL,
  DEFAULT_MAX_FILE_BYTES,
  MAX_SHAREPOINT_FILE_BYTES,
  SHAREPOINT_GRAPH_SCOPE,
  createSharePointPlugin,
  normalizeHttpBaseUrl,
  parseSharePointCursorState,
  parseSharePointSiteUrl,
  parseStringList,
  renderSharePointDocument,
  sharePointPlugin,
} from "./sharepoint.ts";

export type {
  SharePointConfig,
  SharePointDrive,
  SharePointSite,
  SharePointSiteAddress,
} from "./sharepoint.ts";
