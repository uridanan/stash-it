import { JSDOM, VirtualConsole } from "jsdom";
import { Readability } from "@mozilla/readability";
import { articleFromClientSource, clientSources } from "@/lib/client-source";
import { sanitizeArticleHtml } from "@/lib/sanitize";
import { urlAfterRedirect } from "@/lib/source-url";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 10;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB
/**
 * A real browser identity. WAFs (Akamai in front of Israel Hayom, among
 * others) reject obvious bot agents — the previous "StashBot" token was
 * enough for a 403 — but serve the article to this one.
 */
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/**
 * Must match the Chrome version in BROWSER_USER_AGENT. A Chrome token with
 * client hints from a different version is one of the signals Google uses
 * to refuse a request.
 */
const BROWSER_CLIENT_HINTS: Record<string, string> = {
  "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"macOS"',
};
/**
 * Used only after the browser fetch is blocked. Times of Israel puts a
 * Cloudflare managed challenge in front of clients that don't run JavaScript,
 * including a browser user-agent sent by Node, and still returns the article
 * to the preview crawlers its robots.txt allows.
 */
const PREVIEW_USER_AGENT = "Twitterbot/1.0";
const WORDS_PER_MINUTE = 225;
const EXCERPT_LENGTH = 200;

export type ExtractionErrorCode =
  | "invalid-url"
  | "fetch-failed"
  | "http-error"
  | "not-html"
  | "too-large"
  | "parse-failed"
  | "no-content";

/** Typed error thrown for any extraction failure. Callers save a stub article. */
export class ExtractionError extends Error {
  readonly code: ExtractionErrorCode;

  constructor(code: ExtractionErrorCode, message?: string) {
    super(message ?? `Article extraction failed: ${code}`);
    this.name = "ExtractionError";
    this.code = code;
  }
}

export interface ExtractedArticle {
  title: string;
  siteName: string | null;
  author: string | null;
  excerpt: string | null;
  content: string;
  wordCount: number;
  readingMinutes: number;
  leadImageUrl: string | null;
  /** When the source says it was published. Null when the page doesn't say. */
  publishedAt: Date | null;
  /** BCP-47 language declared by the page, e.g. "he", "fr-CA". */
  lang: string | null;
  /** Signals for automatic tagging that are only visible during extraction. */
  signals: ExtractionSignals;
  /**
   * The page after redirects. A save stores this, so a share link is kept as
   * the article it opened.
   */
  url: string;
}

/**
 * Page facts that inform automatic tagging but aren't worth storing as columns.
 * Gathered while the DOM is still open, since Readability mutates it.
 */
export interface ExtractionSignals {
  /** JSON-LD @type: Product, or og:type=product. */
  isProduct: boolean;
  /** The content embeds a <video> or a player <iframe>. */
  hasEmbeddedMedia: boolean;
}


function assertHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ExtractionError("invalid-url", `Not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ExtractionError(
      "invalid-url",
      `Unsupported URL scheme: ${parsed.protocol}`,
    );
  }
  return parsed;
}

/**
 * Minimal cookie jar for a single redirect chain. Some sites (e.g. Yahoo's
 * consent flow) set cookies on an intermediate redirect hop and only serve
 * the article if later hops send them back; Node's fetch drops cookies
 * between redirects, so we follow redirects manually and carry them.
 * Path/expiry attributes are ignored — the jar lives for one fetch only.
 */
class RedirectCookieJar {
  private cookies = new Map<string, { value: string; domain: string }>();

  store(setCookieLines: string[], requestHost: string): void {
    for (const line of setCookieLines) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = requestHost;
      for (const attr of attrs) {
        const [k, v] = attr.split("=");
        if (k.trim().toLowerCase() === "domain" && v?.trim()) {
          domain = v.trim().replace(/^\./, "").toLowerCase();
        }
      }
      this.cookies.set(`${name}@${domain}`, { value: `${name}=${value}`, domain });
    }
  }

  headerFor(host: string): string | null {
    const lower = host.toLowerCase();
    const matching = [...this.cookies.values()]
      .filter((c) => lower === c.domain || lower.endsWith(`.${c.domain}`))
      .map((c) => c.value);
    return matching.length ? matching.join("; ") : null;
  }
}

interface FollowedResponse {
  res: Response;
  finalUrl: URL;
}

/**
 * A WAF rejection rather than a missing page. 403 is what both Akamai
 * ("Access Denied") and Cloudflare (`cf-mitigated: challenge`) return to a
 * client they refuse. A challenge header covers the same wall on any status.
 */
function isBotWall(res: Response): boolean {
  if (res.status === 403) return true;
  const mitigated = res.headers.get("cf-mitigated") ?? "";
  return /challenge/i.test(mitigated);
}

/**
 * What Chrome sends on a top-level navigation.
 *
 * Google's share resolver (www.google.com/share.google) answers a bare
 * user-agent with 403 from Cloud Run, and answers a navigation that carries
 * the page it just left. The referer is the previous hop: the full URL on
 * the same origin, and only the origin when the host changes, which is
 * Chrome's strict-origin-when-cross-origin default.
 */
function documentHeaders(
  userAgent: string,
  current: URL,
  referer: URL | null,
  cookie: string | null,
  post: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": userAgent,
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
  };
  if (!post) {
    headers["upgrade-insecure-requests"] = "1";
    headers["sec-fetch-dest"] = "document";
    headers["sec-fetch-mode"] = "navigate";
    headers["sec-fetch-user"] = "?1";
    const sameOrigin = referer !== null && referer.origin === current.origin;
    headers["sec-fetch-site"] = referer === null ? "none" : sameOrigin ? "same-origin" : "cross-site";
    if (userAgent === BROWSER_USER_AGENT) {
      Object.assign(headers, BROWSER_CLIENT_HINTS);
    }
  }
  if (post) headers["content-type"] = "application/x-www-form-urlencoded";
  if (referer) {
    headers.referer =
      referer.origin === current.origin ? referer.toString() : `${referer.origin}/`;
  }
  if (cookie) headers.cookie = cookie;
  return headers;
}

function fetchFailureDetail(err: unknown): string {
  if (err instanceof Error && err.cause instanceof Error && err.cause.message) {
    return err.cause.message;
  }
  if (err instanceof Error && err.message) return err.message;
  return "fetch failed";
}

/** Follow redirects manually, carrying cookies set along the chain. */
async function followRedirects(
  startUrl: URL,
  jar: RedirectCookieJar,
  userAgent: string,
  post?: { body: string },
): Promise<FollowedResponse> {
  let current = startUrl;
  let init = post;
  let referer: URL | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const cookie = jar.headerFor(current.hostname);
    let res: Response;
    try {
      res = await fetch(current.toString(), {
        method: init ? "POST" : "GET",
        headers: documentHeaders(userAgent, current, referer, cookie, Boolean(init)),
        ...(init ? { body: init.body } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      // Node 22's default header limit is 16KB. Yahoo's article responses
      // carry about 40KB of headers, so this is the failure Cloud Run
      // reports as "Could not fetch" — the response never becomes a status.
      // The process has to be started with --max-http-header-size (see
      // docker-entrypoint.sh); the detail stays in the message so a missing
      // flag is visible.
      throw new ExtractionError(
        "fetch-failed",
        `Could not fetch ${current} (${fetchFailureDetail(err)})`,
      );
    }

    jar.store(res.headers.getSetCookie(), current.hostname);

    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {});
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new ExtractionError("fetch-failed", `Bad redirect from ${current}`);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new ExtractionError("fetch-failed", `Bad redirect scheme: ${next.protocol}`);
      }
      referer = current;
      current = next;
      init = undefined; // redirected POSTs continue as GET
      continue;
    }
    return { res, finalUrl: current };
  }

  throw new ExtractionError("fetch-failed", `Too many redirects for ${startUrl}`);
}

/**
 * Google answers a share code it will not resolve with this page.
 *
 * The original 301 is cacheable for 30 days, so a browser that followed the
 * link once keeps opening the article after Google has stopped publishing
 * the destination. A fresh request, which is all the server can make, only
 * gets here.
 */
function isDeadShareLink(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "share.google" && parsed.pathname === "/error";
  } catch {
    return false;
  }
}

function assertHtmlResponse(res: Response, url: URL): string {
  if (!res.ok) {
    throw new ExtractionError("http-error", `HTTP ${res.status} for ${url}`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
    throw new ExtractionError("not-html", `Unsupported content-type: ${contentType}`);
  }
  return contentType;
}

/**
 * Yahoo properties bounce non-browser clients to consent.yahoo.com, which
 * serves an "agree" form instead of the article. Submitting the form (with
 * its hidden fields) redirects back to the requested page. Returns null if
 * the page doesn't look like that consent form.
 */
async function submitYahooConsentForm(
  consentHtml: string,
  consentUrl: URL,
  jar: RedirectCookieJar,
  userAgent: string,
): Promise<FollowedResponse | null> {
  if (consentUrl.hostname !== "consent.yahoo.com") return null;

  const hiddenFields = [
    ...consentHtml.matchAll(
      /<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g,
    ),
  ].map((m) => [m[1], m[2]] as [string, string]);
  if (!hiddenFields.some(([name]) => name === "csrfToken")) return null;

  const body = new URLSearchParams([...hiddenFields, ["agree", "agree"]]);
  const followed = await followRedirects(consentUrl, jar, userAgent, {
    body: body.toString(),
  });
  // Still stuck on the consent host: give up and let extraction fail normally.
  if (followed.finalUrl.hostname === "consent.yahoo.com") {
    await followed.res.body?.cancel().catch(() => {});
    return null;
  }
  return followed;
}

type FetchedDocument = { html: string; finalUrl: string };

/**
 * One attempt. Returns null when the host rejected the client as a bot, so
 * the caller can try the other identity. Any other HTTP error is thrown.
 */
async function fetchDocument(
  url: URL,
  userAgent: string,
): Promise<FetchedDocument | null> {
  const jar = new RedirectCookieJar();
  let { res, finalUrl } = await followRedirects(url, jar, userAgent);
  if (isBotWall(res)) {
    await res.body?.cancel().catch(() => {});
    return null;
  }

  let contentType = assertHtmlResponse(res, url);
  let html = await readBodyCapped(res, contentType);

  if (finalUrl.hostname === "consent.yahoo.com") {
    const afterConsent = await submitYahooConsentForm(html, finalUrl, jar, userAgent);
    if (afterConsent) {
      ({ res, finalUrl } = afterConsent);
      if (isBotWall(res)) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      contentType = assertHtmlResponse(res, url);
      html = await readBodyCapped(res, contentType);
    }
  }

  return { html, finalUrl: finalUrl.toString() };
}

async function fetchHtml(url: URL): Promise<FetchedDocument> {
  const asBrowser = await fetchDocument(url, BROWSER_USER_AGENT);
  if (asBrowser) return acceptFetched(asBrowser);

  // Browser identity was refused. Preview crawlers are allowlisted by some
  // of the same hosts (Times of Israel). A fresh jar: the challenge cookies
  // from the rejected attempt are not what the allowlisted agent needs.
  const asPreview = await fetchDocument(url, PREVIEW_USER_AGENT);
  if (asPreview) return acceptFetched(asPreview);

  // Cloudflare in front of c14.co.il answers Cloud Run with 403 and the same
  // wall to a preview crawler. The article is still on the WordPress route,
  // whose id is the number in /article/123.
  const viaWordPress = await fetchC14Post(url);
  if (viaWordPress) return viaWordPress;

  throw new ExtractionError("http-error", `HTTP 403 for ${url}`);
}

/** Article number in https://www.c14.co.il/article/1829744, or null. */
function c14ArticleId(url: URL): string | null {
  const host = url.hostname.replace(/^www\./i, "");
  if (host !== "c14.co.il") return null;
  const match = url.pathname.match(/^\/article\/(\d+)\/?$/);
  return match?.[1] ?? null;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The public WordPress post for a C14 article, when the HTML page is a bot wall.
 * Returns null unless the post's own link is that article.
 */
async function fetchC14Post(page: URL): Promise<FetchedDocument | null> {
  const id = c14ArticleId(page);
  if (!id) return null;
  const endpoint = new URL(`https://www.c14.co.il/wp-json/wp/v2/posts/${id}`);
  let res: Response;
  try {
    res = await fetch(endpoint.toString(), {
      headers: { accept: "application/json", "user-agent": BROWSER_USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const record = data as {
    link?: unknown;
    title?: { rendered?: unknown };
    content?: { rendered?: unknown };
  };
  const body = typeof record.content?.rendered === "string" ? record.content.rendered : "";
  if (!body.trim()) return null;
  const link = typeof record.link === "string" ? record.link : "";
  let linked: URL;
  try {
    linked = new URL(link);
  } catch {
    return null;
  }
  if (c14ArticleId(linked) !== id) return null;
  const title = typeof record.title?.rendered === "string" ? record.title.rendered : "";
  const html = `<!doctype html><html lang="he" dir="rtl"><head><title>${escapeHtmlText(title)}</title></head><body><article>${body}</article></body></html>`;
  return { html, finalUrl: linked.toString() };
}

function acceptFetched(fetched: FetchedDocument): FetchedDocument {
  if (isDeadShareLink(fetched.finalUrl)) {
    throw new ExtractionError(
      "no-content",
      "Google did not return a destination for this share link. If your browser still opens the article, save that page's address.",
    );
  }
  return fetched;
}

async function readBodyCapped(res: Response, contentType: string): Promise<string> {
  const declaredLength = Number(res.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_BODY_BYTES) {
    throw new ExtractionError("too-large");
  }

  const body = res.body;
  if (!body) {
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) throw new ExtractionError("too-large");
    return text;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > MAX_BODY_BYTES) {
          throw new ExtractionError("too-large");
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    if (err instanceof ExtractionError) {
      await reader.cancel().catch(() => {});
      throw err;
    }
    throw new ExtractionError("fetch-failed", "Failed reading response body");
  }

  const buf = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const charset = contentType.match(/charset=["']?([^;"']+)/i)?.[1]?.trim();
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset || "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  return decoder.decode(buf);
}

function metaContent(doc: Document, selector: string): string | null {
  const value = doc.querySelector(selector)?.getAttribute("content")?.trim();
  return value ? value : null;
}

function resolveUrl(candidate: string | null, base: string): string | null {
  if (!candidate) return null;
  try {
    const resolved = new URL(candidate, base);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Some publishers (Israel Hayom) deliver the article inside
 * `<main style="visibility:hidden">` and only reveal it once their scripts
 * run. Readability treats `visibility:hidden` as a hidden node and deletes
 * it, so the parse is left with a date line from the header. A cloak on the
 * main/article element is the page waiting for JavaScript, not a widget the
 * reader should skip.
 */
function revealCloakedContent(doc: Document): void {
  for (const node of doc.querySelectorAll<HTMLElement>("[style]")) {
    if (node.style?.visibility !== "hidden") continue;
    if ((node.textContent ?? "").trim().length < 200) continue;
    const tag = node.tagName;
    if (tag !== "MAIN" && tag !== "ARTICLE" && node.getAttribute("role") !== "main") {
      continue;
    }
    node.style.visibility = "visible";
  }
}

/**
 * Yahoo Finance (and the same pattern elsewhere) puts the rest of a long
 * article in a "Story Continues" block with `display: none` and reveals it
 * on click. Readability deletes that node, so a 13-minute piece was saved
 * as the introduction. Only a collapsed block whose class or test id says
 * it is the article continuation is opened — a hidden menu stays hidden.
 */
const COLLAPSED_ARTICLE =
  /read-?more|story-?continues|continue-reading|show-?more-content/i;

function revealCollapsedArticle(doc: Document): void {
  for (const node of doc.querySelectorAll<HTMLElement>("[style], [hidden]")) {
    const collapsed =
      node.style?.display === "none" || node.hasAttribute("hidden");
    if (!collapsed) continue;
    const hint = `${node.getAttribute("class") ?? ""} ${node.id} ${node.getAttribute("data-testid") ?? ""}`;
    if (!COLLAPSED_ARTICLE.test(hint)) continue;
    if ((node.textContent ?? "").trim().length < 200) continue;
    node.style.display = "block";
    node.removeAttribute("hidden");
  }
}

function visibleWordCount(doc: Document): number {
  const body = doc.body;
  if (!body) return 0;
  const clone = body.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("script, style, noscript").forEach((node) => node.remove());
  const text = collapseWhitespace(clone.textContent ?? "");
  return text ? text.split(/\s+/).length : 0;
}

/** Same-origin JSX/Babel source for one script tag. HTML responses are a redirect, not source. */
async function fetchSameOriginSource(url: URL): Promise<string | null> {
  try {
    const { res, finalUrl } = await followRedirects(
      url,
      new RedirectCookieJar(),
      BROWSER_USER_AGENT,
    );
    if (finalUrl.origin !== url.origin || !res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > 400_000) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body = await readBodyCapped(res, contentType);
    if (body.length > 400_000) return null;
    const head = body.slice(0, 300).trim().toLowerCase();
    if (head.startsWith("<!doctype") || head.startsWith("<html")) return null;
    return body;
  } catch {
    return null;
  }
}

async function recoverClientRendered(
  sources: ReturnType<typeof clientSources>,
): Promise<{ html: string; text: string } | null> {
  if (sources.length === 0) return null;
  const texts: string[] = [];
  for (const source of sources) {
    if (source.kind === "inline") {
      texts.push(source.text);
      continue;
    }
    const text = await fetchSameOriginSource(source.url);
    if (text) texts.push(text);
  }
  return articleFromClientSource(texts);
}

/** Parses a date string, returning null for anything unusable. */
function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // Guard against parsers yielding absurd years from junk input.
  const year = date.getUTCFullYear();
  return year >= 1990 && year <= 2100 ? date : null;
}

/** Every JSON-LD block on the page, flattened through @graph and arrays. */
function jsonLdNodes(doc: Document): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [];
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
  for (const script of scripts) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(script.textContent ?? "");
    } catch {
      continue; // Malformed JSON-LD is common; ignore it.
    }
    const queue: unknown[] = [parsed];
    while (queue.length > 0) {
      const node = queue.pop();
      if (Array.isArray(node)) {
        queue.push(...node);
      } else if (typeof node === "object" && node !== null) {
        const record = node as Record<string, unknown>;
        nodes.push(record);
        if (record["@graph"]) queue.push(record["@graph"]);
      }
    }
  }
  return nodes;
}

function hasJsonLdType(nodes: Record<string, unknown>[], type: string): boolean {
  return nodes.some((node) => {
    const value = node["@type"];
    if (typeof value === "string") return value === type;
    return Array.isArray(value) && value.includes(type);
  });
}

/**
 * Published date, in descending order of trust: Readability's own reading,
 * then the standard meta tags, then JSON-LD, then a <time> element.
 */
function findPublishedAt(
  doc: Document,
  nodes: Record<string, unknown>[],
  readabilityValue: string | null | undefined,
): Date | null {
  const fromMeta =
    metaContent(doc, 'meta[property="article:published_time"]') ??
    metaContent(doc, 'meta[name="article:published_time"]') ??
    metaContent(doc, 'meta[property="og:article:published_time"]') ??
    metaContent(doc, 'meta[name="publish_date"]') ??
    metaContent(doc, 'meta[name="date"]') ??
    metaContent(doc, 'meta[itemprop="datePublished"]');

  const fromJsonLd = nodes
    .map((node) => node.datePublished)
    .find((value): value is string => typeof value === "string");

  const fromTime = doc
    .querySelector("time[datetime]")
    ?.getAttribute("datetime");

  return (
    parseDate(readabilityValue) ??
    parseDate(fromMeta) ??
    parseDate(fromJsonLd) ??
    parseDate(fromTime)
  );
}

/**
 * Whether the page embeds a player.
 *
 * Must run against the original document: the sanitizer's allowlist has no
 * `iframe` or `video`, so by the time we hold the cleaned content every embed
 * is already gone.
 */
function hasEmbeddedMedia(doc: Document): boolean {
  if (doc.querySelector("video, audio")) return true;
  const iframes = doc.querySelectorAll("iframe[src]");
  return Array.from(iframes).some((frame) =>
    /youtube|youtu\.be|vimeo|dailymotion|twitch|wistia|loom|spotify|soundcloud/i.test(
      frame.getAttribute("src") ?? "",
    ),
  );
}

/** Commerce URL shapes common enough to be a reliable signal on their own. */
const PRODUCT_URL_PATTERN =
  /\/(dp|gp\/product|product|products|item|itm|listing|p)\/|\/pd\/|[?&](sku|variant)=/i;

function isProductPage(
  doc: Document,
  nodes: Record<string, unknown>[],
  url: string,
): boolean {
  if (hasJsonLdType(nodes, "Product")) return true;
  const ogType = metaContent(doc, 'meta[property="og:type"]');
  if (ogType && /product/i.test(ogType)) return true;
  if (doc.querySelector('[itemtype*="schema.org/Product" i]')) return true;
  return PRODUCT_URL_PATTERN.test(url);
}

/**
 * Fetch a URL and extract a clean, sanitized article from it.
 * Throws ExtractionError on any failure; callers save a stub article with
 * extractionFailed=true and title = URL hostname.
 */
export async function extractArticle(url: string): Promise<ExtractedArticle> {
  const parsedUrl = assertHttpUrl(url);
  const { html, finalUrl } = await fetchHtml(parsedUrl);

  // Silence jsdom's noisy CSS/script errors on real-world pages.
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("error", () => {});
  virtualConsole.on("jsdomError", () => {});

  let dom: JSDOM;
  try {
    dom = new JSDOM(html, { url: finalUrl, virtualConsole });
  } catch {
    throw new ExtractionError("parse-failed", "jsdom could not parse the document");
  }

  try {
    const doc = dom.window.document;
    revealCloakedContent(doc);
    revealCollapsedArticle(doc);

    // Read metadata before Readability, which mutates the document.
    const ogImage = resolveUrl(
      metaContent(doc, 'meta[property="og:image"]') ??
        metaContent(doc, 'meta[name="og:image"]'),
      finalUrl,
    );
    const ogSiteName = metaContent(doc, 'meta[property="og:site_name"]');
    const docTitle = doc.title?.trim() || null;

    // All of these read the untouched document — Readability rewrites it, and
    // the sanitizer later drops the embeds entirely.
    const jsonLd = jsonLdNodes(doc);
    const metaPublishedAt = findPublishedAt(doc, jsonLd, null);
    const htmlLang =
      doc.documentElement?.getAttribute("lang")?.trim() || null;
    const signals: ExtractionSignals = {
      isProduct: isProductPage(doc, jsonLd, finalUrl),
      hasEmbeddedMedia: hasEmbeddedMedia(doc),
    };

    // Captured before Readability, which deletes script tags as it rewrites
    // the document. Used only when the body itself has no article.
    const pageWords = visibleWordCount(doc);
    const sources = clientSources(doc, finalUrl);

    let parsed: ReturnType<Readability["parse"]>;
    try {
      parsed = new Readability(doc).parse();
    } catch {
      throw new ExtractionError("parse-failed", "Readability failed to parse");
    }

    // A page whose body is an empty root and whose copy ships as JSX source
    // (remac.tech) has nothing for Readability to read. The source is text,
    // so it can be mined without running the page's scripts.
    const recovered =
      parsed?.content || pageWords >= 40
        ? null
        : await recoverClientRendered(sources);

    const rawContent = parsed?.content ?? recovered?.html ?? "";
    const content = sanitizeArticleHtml(rawContent);
    if (!content.trim()) {
      throw new ExtractionError("no-content", "No readable content found");
    }

    const text = collapseWhitespace(parsed?.textContent ?? recovered?.text ?? "");
    const wordCount = text ? text.split(/\s+/).length : 0;
    if (wordCount === 0) {
      throw new ExtractionError("no-content", "No text content found");
    }
    const readingMinutes = Math.max(1, Math.ceil(wordCount / WORDS_PER_MINUTE));

    const readabilityExcerpt = collapseWhitespace(parsed?.excerpt ?? "");
    const excerpt =
      readabilityExcerpt ||
      (text.length > EXCERPT_LENGTH
        ? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…`
        : text) ||
      null;

    const firstImgMatch = content.match(/<img[^>]*\ssrc="([^"]+)"/i);
    const leadImageUrl = ogImage ?? resolveUrl(firstImgMatch?.[1] ?? null, finalUrl);

    return {
      title:
        collapseWhitespace(parsed?.title ?? "") ||
        docTitle ||
        parsedUrl.hostname,
      siteName: collapseWhitespace(parsed?.siteName ?? "") || ogSiteName,
      author: collapseWhitespace(parsed?.byline ?? "") || null,
      excerpt,
      content,
      wordCount,
      readingMinutes,
      leadImageUrl,
      publishedAt: parseDate(parsed?.publishedTime) ?? metaPublishedAt,
      lang: collapseWhitespace(parsed?.lang ?? "") || htmlLang,
      signals,
      url: urlAfterRedirect(parsedUrl.toString(), finalUrl),
    };
  } finally {
    dom.window.close();
  }
}
