import { afterEach, describe, expect, it, vi } from "vitest";

import { ExtractionError, extractArticle } from "@/lib/extract";

const ARTICLE = `<!doctype html><html lang="en"><head>
<title>Court advises dropping charges</title>
<meta property="og:site_name" content="Example News">
</head><body><article>
<h1>Court advises dropping charges</h1>
${"<p>The judges told the parties that most of the counts should not proceed and explained their reasons at considerable length.</p>".repeat(8)}
</article></body></html>`;

const BROWSER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function page(
  status: number,
  body: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...extra },
  });
}

function installFetch(responses: Response[]): string[] {
  const agents: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      agents.push(headers.get("user-agent") ?? "");
      const next = responses.shift();
      if (!next) throw new Error("fetch called more times than stubbed");
      return next;
    }),
  );
  return agents;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("extractArticle bot walls", () => {
  it("fetches as a browser and does not fall back when that succeeds", async () => {
    const agents = installFetch([page(200, ARTICLE)]);

    const article = await extractArticle("https://example.com/story");

    expect(article.title).toBe("Court advises dropping charges");
    expect(article.wordCount).toBeGreaterThan(20);
    expect(agents).toEqual([BROWSER_AGENT]);
  });

  it("retries a Cloudflare challenge as a preview crawler", async () => {
    const agents = installFetch([
      page(403, "<html><title>Just a quick check</title></html>", {
        "cf-mitigated": "challenge",
      }),
      page(200, ARTICLE),
    ]);

    const article = await extractArticle("https://example.com/story");

    expect(article.title).toBe("Court advises dropping charges");
    expect(agents).toEqual([BROWSER_AGENT, "Twitterbot/1.0"]);
  });

  it("does not retry an ordinary HTTP error", async () => {
    const agents = installFetch([page(500, "<html><title>Error</title></html>")]);

    await expect(extractArticle("https://example.com/story")).rejects.toMatchObject({
      name: "ExtractionError",
      code: "http-error",
    });
    expect(agents).toEqual([BROWSER_AGENT]);
  });

  it("reads an article that is cloaked with visibility:hidden until scripts run", async () => {
    const cloaked = `<!doctype html><html lang="he"><head>
<title>AI shortcuts</title></head><body>
<header class="header"><p><time>23.11.2026</time></p></header>
<main id="main" class="main" style="visibility:hidden">
<article><h1>AI shortcuts</h1>
${"<p>Most people use an AI tool like a chat box, paste a huge file, and hope for the best, which wastes time and repeats the same manual work.</p>".repeat(6)}
</article></main></body></html>`;
    installFetch([page(200, cloaked)]);

    const article = await extractArticle("https://example.com/story");

    expect(article.title).toBe("AI shortcuts");
    expect(article.content).toContain("wastes time");
    expect(article.wordCount).toBeGreaterThan(40);
  });

  it("includes the article text Yahoo hides behind Story Continues", async () => {
    const hidden =
      "<p>The hidden continuation quotes the line about swimming naked when the tide goes out and then continues with enough further sentences that the collapsed block is the rest of the piece rather than a label.</p>".repeat(
        3,
      );
    const menu = `<div class="menu" style="display: none"><p>${"Navigation item that should stay hidden from the saved article. ".repeat(8)}</p></div>`;
    const html = `<!doctype html><html><head><title>Buffett quotes</title></head><body>
${menu}
<div class="body"><p>${"The visible introduction explains who is being quoted and why the list was compiled for readers. ".repeat(6)}</p>
<div class="read-more-wrapper" style="display: none" data-testid="read-more">${hidden}</div>
</div></body></html>`;
    installFetch([page(200, html)]);

    const article = await extractArticle("https://finance.yahoo.com/story");

    expect(article.content).toContain("swimming naked");
    expect(article.content).not.toContain("Navigation item");
    expect(article.wordCount).toBeGreaterThan(80);
  });

  it("reads a page whose copy is in same-origin JSX source", async () => {
    const shell = `<!doctype html><html><head><title>ReMac — Your Mac. In your pocket.</title></head>
<body><div id="root"></div>
<script src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
<script type="text/babel" src="variations/page.jsx"></script>
</body></html>`;
    const source = `const font = '"SF Pro Text", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
function Page() {
  return (<section>
    <h1>Your Mac. In your pocket.</h1>
    <p>ReMac brings the entire macOS surface, terminals, files, screen, and keyboard, to a single fluid iPhone and iPad app that stays connected on the local network.</p>
    <p>Every terminal is a thread. Pin one, scroll back through history, swipe to switch. Long-running jobs keep streaming when you put your phone away.</p>
  </section>);
}`;
    const agents = installFetch([
      page(200, shell),
      page(200, source, { "content-type": "text/javascript; charset=utf-8" }),
    ]);

    const article = await extractArticle("https://example.com/");

    expect(article.title).toBe("ReMac — Your Mac. In your pocket.");
    expect(article.content).toContain("Every terminal is a thread");
    expect(article.content).not.toContain("sans-serif");
    expect(article.wordCount).toBeGreaterThan(40);
    expect(agents).toEqual([BROWSER_AGENT, BROWSER_AGENT]);
  });

  it("still fails when the render source has no prose", async () => {
    const shell = `<!doctype html><html><head><title>Empty</title></head>
<body><div id="root"></div>
<script type="text/babel" src="app.jsx"></script>
</body></html>`;
    installFetch([
      page(200, shell),
      page(200, "const value = 1;\nfunction run(){ return value; }\n", {
        "content-type": "text/javascript",
      }),
    ]);

    await expect(extractArticle("https://example.com/")).rejects.toMatchObject({
      code: "no-content",
    });
  });

  it("sends the previous page as referer when a share link redirects", async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push(`${headers.get("referer") ?? ""}|${headers.get("sec-fetch-site") ?? ""}`);
        if (String(url).includes("share.google/abc")) {
          return new Response("", {
            status: 302,
            headers: { location: "https://www.google.com/share.google?q=abc" },
          });
        }
        return page(200, ARTICLE);
      }),
    );

    const article = await extractArticle("https://share.google/abc");

    expect(article.title).toBe("Court advises dropping charges");
    expect(article.url).toBe("https://www.google.com/share.google?q=abc");
    expect(seen).toEqual(["|none", "https://share.google/|cross-site"]);
  });

  it("stores the article address a redirect chain lands on", async () => {
    installFetch([
      new Response("", {
        status: 302,
        headers: { location: "https://www.google.com/share.google?q=live" },
      }),
      new Response("", {
        status: 301,
        headers: { location: "https://c14.co.il/article/1833481" },
      }),
      new Response("", {
        status: 301,
        headers: { location: "https://www.c14.co.il/article/1833481" },
      }),
      page(200, ARTICLE),
    ]);

    const article = await extractArticle("https://share.google/live");

    expect(article.url).toBe("https://www.c14.co.il/article/1833481");
    expect(article.title).toBe("Court advises dropping charges");
  });

  it("says when a share.google link has expired", async () => {
    installFetch([
      new Response("", {
        status: 302,
        headers: { location: "https://www.google.com/share.google?q=gone" },
      }),
      new Response("", {
        status: 301,
        headers: { location: "https://share.google/error" },
      }),
      page(200, "<html><title>share.google</title><body><p>Something went wrong</p></body></html>"),
    ]);

    await expect(extractArticle("https://share.google/gone")).rejects.toThrow(
      /did not return a destination/,
    );
  });

  it("reads a C14 article from WordPress when Cloudflare rejects the page", async () => {
    const agents = installFetch([
      page(403, "<html><title>Access Denied</title></html>"),
      page(403, "<html><title>Access Denied</title></html>"),
      new Response(
        JSON.stringify({
          link: "https://www.c14.co.il/article/1829744/",
          title: { rendered: "Tesla sets a record" },
          content: {
            rendered: `<p>${"Tesla delivered more than fifty thousand cars in Australia and the Model Y led the ute market by a wide margin this year. ".repeat(4)}</p>`,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ]);

    const article = await extractArticle("https://www.c14.co.il/article/1829744");

    expect(article.title).toBe("Tesla sets a record");
    expect(article.content).toContain("fifty thousand");
    expect(article.url).toBe("https://www.c14.co.il/article/1829744/");
    expect(agents).toEqual([BROWSER_AGENT, "Twitterbot/1.0", BROWSER_AGENT]);
  });

  it("fails when both identities are rejected", async () => {
    const agents = installFetch([
      page(403, "<html><title>Access Denied</title></html>"),
      page(403, "<html><title>Access Denied</title></html>"),
    ]);

    await expect(extractArticle("https://example.com/story")).rejects.toBeInstanceOf(
      ExtractionError,
    );
    expect(agents).toEqual([BROWSER_AGENT, "Twitterbot/1.0"]);
  });
});
