/**
 * Text saved through the API has no page to open.
 *
 * The row still needs a unique `url` — that column is how a second save of
 * the same URL (and the same text) finds the article it already stored. The
 * value is `stash-text:` plus a hash, which is not a link. Anything a person
 * might click, or a model might treat as the source, goes through `sourceUrl`
 * and gets null back.
 */

export const TEXT_ARTICLE_PREFIX = "stash-text:";

export function isTextArticleUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && url.startsWith(TEXT_ARTICLE_PREFIX);
}

/** The page this article was saved from, or null when there isn't one. */
export function sourceUrl(url: string | null | undefined): string | null {
  if (!url || isTextArticleUrl(url)) return null;
  return url;
}

/**
 * The address to store after a fetch has followed redirects.
 *
 * A share.google link is not the article. The hop that lands on
 * `share.google/error` is Google refusing to name the destination, so the
 * requested link is kept rather than replacing it with that error page.
 */
export function urlAfterRedirect(requested: string, finalUrl: string): string {
  let final: URL;
  try {
    final = new URL(finalUrl);
  } catch {
    return requested;
  }
  if (final.protocol !== "http:" && final.protocol !== "https:") return requested;
  if (final.hostname === "share.google" && final.pathname === "/error") return requested;
  return final.toString();
}
