/**
 * Local defensive admission for learning text. Runs before staging,
 * persistence, embedding or model egress. Clean text is returned verbatim.
 */
import { CortexError } from "./types.ts";

export type LearningPrivacyMode = "minimize" | "reject";

const REDACTED = "[redacted]";

const SENSITIVE_LABELS = [
  "password", "passwd", "passcode", "pwd",
  "secret", "client[ _-]?secret", "shared[ _-]?secret", "secret[ _-]?key",
  "api[ _-]?key", "apikey", "access[ _-]?key", "private[ _-]?key", "signing[ _-]?key",
  "access[ _-]?token", "refresh[ _-]?token", "id[ _-]?token",
  "auth[ _-]?token", "session[ _-]?token", "bearer[ _-]?token", "token",
  "credential", "credentials", "authorization", "auth",
  "ssn", "social[ _-]?security(?:[ _-]?number)?",
  "credit[ _-]?card(?:[ _-]?number)?", "card[ _-]?number", "cvv", "cvc", "pin",
  "cookie", "session[ _-]?cookie", "set[ _-]?cookie",
].join("|");

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

const LABELLED_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_])(["']?(?:${SENSITIVE_LABELS})["']?\s*[:=]\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|((?:(?:Bearer|Basic|Token)[ \t]+)?[^\r\n,;'"}\]]+))`,
  "gi",
);

function fail(kind: "invalid" | "marker" | "rejected"): never {
  const message =
    kind === "invalid"
      ? "text and privacy mode must be valid"
      : kind === "marker"
        ? "unknown or malformed privacy marker"
        : "sensitive content rejected by privacy mode";
  throw new CortexError(`learning_privacy_${kind}`, message);
}

/** Validate every marker occurrence and replace valid ones with [redacted]. */
function redactMarkers(text: string): { text: string; hadMarker: boolean } {
  const parts: string[] = [];
  let cursor = 0;
  let index = 0;
  let hadMarker = false;
  while (index < text.length) {
    const open = text.indexOf("[[", index);
    const closeBefore = text.indexOf("]]", index);
    if (open === -1) {
      if (closeBefore !== -1) fail("marker");
      parts.push(text.slice(cursor));
      break;
    }
    if (closeBefore !== -1 && closeBefore < open) fail("marker");
    if (!text.startsWith("[[private:", open)) fail("marker");
    const close = text.indexOf("]]", open + 10);
    if (close === -1) fail("marker");
    const content = text.slice(open + 10, close);
    if (content.length === 0 || content.includes("[[")) fail("marker");
    parts.push(text.slice(cursor, open), REDACTED);
    hadMarker = true;
    cursor = close + 2;
    index = cursor;
  }
  if (cursor === 0 && parts.length === 0) parts.push(text);
  return { text: parts.join(""), hadMarker };
}

/**
 * Admit learning text under an operator privacy mode.
 * - reject: throw on any email, labelled sensitive field or private marker.
 * - minimize: mask those values as [redacted].
 * Unknown or malformed [[...]] markers throw under either mode without
 * including any source content in the error.
 */
export function admitLearningText(
  text: string,
  privacy: "reject" | "minimize",
): string {
  if (typeof text !== "string" || (privacy !== "reject" && privacy !== "minimize")) {
    fail("invalid");
  }
  const marked = redactMarkers(text);
  if (privacy === "reject") {
    if (marked.hadMarker) fail("rejected");
    EMAIL_RE.lastIndex = 0;
    const hasEmail = EMAIL_RE.test(text);
    LABELLED_RE.lastIndex = 0;
    const hasLabelled = LABELLED_RE.test(text);
    if (hasEmail || hasLabelled) fail("rejected");
    return text;
  }
  EMAIL_RE.lastIndex = 0;
  let out = marked.text.replace(EMAIL_RE, REDACTED);
  LABELLED_RE.lastIndex = 0;
  out = out.replace(
    LABELLED_RE,
    (
      _match: string,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
    ) => {
      if (doubleQuoted !== undefined) return `${prefix}"${REDACTED}"`;
      if (singleQuoted !== undefined) return `${prefix}'${REDACTED}'`;
      return `${prefix}${REDACTED}`;
    },
  );
  return out;
}
