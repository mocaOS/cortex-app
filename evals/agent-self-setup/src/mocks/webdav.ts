/**
 * Mock WebDAV server on `127.0.0.1:0`, zero internet.
 *
 * Implements exactly the slice the connector uses: `PROPFIND Depth: 0/1` with a
 * `207 Multi-Status` body (ETag, getlastmodified, content length, collection
 * type), `GET` with the same ETag, and HTTP Basic auth. A file can be deleted
 * upstream later in the run, which is what proves retraction.
 */

export interface WebDavFile {
  path: string;
  content: string;
  etag: string;
  mtime: number;
}

export interface WebDavMock {
  url: string;
  username: string;
  password: string;
  /** Include the collection path so a connector base URL is a subfolder. */
  collectionPath: string;
  files: Map<string, WebDavFile>;
  requests: Array<{ method: string; path: string; depth: string | null; status: number }>;
  deleteFile(path: string): boolean;
  close(): void;
}

export interface WebDavMockOptions {
  collectionPath: string;
  username: string;
  password: string;
  files: Array<{ name: string; content: string }>;
  mtime?: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function encodeHref(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function pathParent(path: string): string {
  if (path === "/") return "/";
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

function xml(body: string): Response {
  return new Response(body, {
    status: 207,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

export function startWebDavMock(options: WebDavMockOptions): WebDavMock {
  const mtime = options.mtime ?? Date.parse("2024-06-01T08:00:00Z");
  const collectionPath =
    options.collectionPath === "/" ? "/" : `/${options.collectionPath.replace(/^\/+|\/+$/gu, "")}`;
  const files = new Map<string, WebDavFile>();
  const directories = new Set<string>(["/"]);
  const ensureDirectories = (filePath: string): void => {
    let parent = pathParent(filePath);
    while (!directories.has(parent)) {
      directories.add(parent);
      parent = pathParent(parent);
    }
  };
  for (const file of options.files) {
    const filePath = `${collectionPath === "/" ? "" : collectionPath}/${file.name}`;
    files.set(filePath, {
      path: filePath,
      content: file.content,
      etag: `etag-${files.size + 1}`,
      mtime,
    });
    ensureDirectories(filePath);
  }

  const knownDirectory = (path: string): boolean => {
    if (path === "/") return true;
    if (directories.has(path)) return true;
    const prefix = `${path}/`;
    for (const filePath of files.keys()) if (filePath.startsWith(prefix)) return true;
    return false;
  };

  const entry = (resourcePath: string, isCollection: boolean): string => {
    const file = files.get(resourcePath);
    const props: string[] = [];
    if (file !== undefined) {
      props.push(`<D:getetag>"${escapeXml(file.etag)}"</D:getetag>`);
    }
    props.push(`<D:getlastmodified>${new Date(file?.mtime ?? mtime).toUTCString()}</D:getlastmodified>`);
    props.push(
      isCollection ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>",
    );
    if (file !== undefined) {
      props.push(`<D:getcontentlength>${Buffer.byteLength(file.content, "utf8")}</D:getcontentlength>`);
    }
    return (
      "<D:response>" +
      `<D:href>${encodeHref(resourcePath)}</D:href>` +
      "<D:propstat><D:prop>" +
      props.join("") +
      "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>" +
      "</D:response>"
    );
  };

  const childrenOf = (directory: string): string[] => {
    const out: string[] = [];
    for (const dir of directories) {
      if (dir !== directory && pathParent(dir) === directory) out.push(dir);
    }
    for (const filePath of files.keys()) {
      if (pathParent(filePath) === directory) out.push(filePath);
    }
    return out.sort((a, b) => a.localeCompare(b));
  };

  const authorized = (request: Request): boolean => {
    const header = request.headers.get("authorization") ?? "";
    const expected = `Basic ${Buffer.from(`${options.username}:${options.password}`, "utf8").toString("base64")}`;
    return header === expected;
  };

  const requests: WebDavMock["requests"] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const path = decodeURIComponent(url.pathname).replace(/\/+$/u, "") || "/";
      const depth = request.headers.get("depth");
      let response: Response;
      if (!authorized(request)) {
        response = new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="cortex-self-setup"' },
        });
      } else if (method === "PROPFIND") {
        const file = files.get(path);
        if (file === undefined && !knownDirectory(path)) {
          response = new Response("not found", { status: 404 });
        } else if (file !== undefined) {
          response = xml(
            '<?xml version="1.0" encoding="utf-8"?>' +
              '<D:multistatus xmlns:D="DAV:">' +
              entry(path, false) +
              "</D:multistatus>",
          );
        } else {
          const resources = [entry(path, true)];
          if ((depth ?? "0") === "1") {
            for (const child of childrenOf(path)) {
              resources.push(entry(child, !files.has(child)));
            }
          }
          response = xml(
            '<?xml version="1.0" encoding="utf-8"?>' +
              '<D:multistatus xmlns:D="DAV:">' +
              resources.join("") +
              "</D:multistatus>",
          );
        }
      } else if (method === "GET") {
        const file = files.get(path);
        response =
          file === undefined
            ? new Response("not found", { status: 404 })
            : new Response(file.content, {
                status: 200,
                headers: {
                  etag: `"${file.etag}"`,
                  "content-type": "text/markdown; charset=utf-8",
                },
              });
      } else if (method === "OPTIONS") {
        response = new Response(null, { status: 200, headers: { DAV: "1, 2" } });
      } else if (method === "HEAD") {
        response = new Response(null, { status: 200 });
      } else {
        response = new Response("not found", { status: 404 });
      }
      requests.push({ method, path, depth, status: response.status });
      return response;
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    username: options.username,
    password: options.password,
    collectionPath,
    files,
    requests,
    deleteFile: (filePath: string): boolean => files.delete(filePath),
    close: () => {
      server.stop(true);
    },
  };
}
