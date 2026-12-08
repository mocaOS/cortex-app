/**
 * Dependency-free glob matching for feeder include/exclude filters.
 *
 * Supports `*` (within a path segment), `?` (one non-separator character) and
 * `**` (any depth, including zero directories). Paths are matched in POSIX
 * form, relative to the feeder root.
 */

const ESCAPE_RE = /[.+^${}()|[\]\\]/g;

export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] as string;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    out += char.replace(ESCAPE_RE, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

export function matchesGlob(path: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (globToRegExp(pattern).test(path)) return true;
  }
  return false;
}

/** Path filter combining an include list with a deny list. */
export function createPathFilter(
  include: readonly string[],
  exclude: readonly string[],
): { isIncluded(path: string): boolean; isExcluded(path: string): boolean } {
  const includeMatchers = include.map((pattern) => globToRegExp(pattern));
  const excludeMatchers = exclude.map((pattern) => globToRegExp(pattern));
  return {
    isIncluded: (path) => includeMatchers.some((matcher) => matcher.test(path)),
    isExcluded: (path) => excludeMatchers.some((matcher) => matcher.test(path)),
  };
}
