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
