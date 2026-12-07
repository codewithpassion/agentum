/**
 * A run names files by their path in its VM (`/library/agents/…/report.md`),
 * which nobody in Slack can open. This turns each such path into a markdown
 * link to the file on the Library page, before the text becomes mrkdwn.
 */

/** `/library/` then a path, in backticks or bare. Trailing sentence punctuation is not part of it. */
const LIBRARY_PATH = /`\/library\/([^`\s]+)`|\/library\/([^\s`()[\]<>"']+)/g;
const TRAILING = /[.,;:!?]+$/;
const TRAILING_SLASHES = /\/+$/;

export const linkLibraryPaths = (
  text: string,
  publicBaseUrl: string | undefined
): string => {
  if (!publicBaseUrl) {
    return text;
  }
  const base = publicBaseUrl.replace(TRAILING_SLASHES, "");
  return text.replace(
    LIBRARY_PATH,
    (match, quoted: string | undefined, bare: string | undefined) => {
      const raw = quoted ?? bare ?? "";
      const trailing = quoted ? "" : (raw.match(TRAILING)?.[0] ?? "");
      const path = raw.slice(0, raw.length - trailing.length);
      if (path === "" || path.endsWith("/")) {
        return match;
      }
      const name = path.slice(path.lastIndexOf("/") + 1);
      return `[${name}](${base}/library?file=${encodeURIComponent(path)})${trailing}`;
    }
  );
};
