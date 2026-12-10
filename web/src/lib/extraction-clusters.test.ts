import { describe, expect, it } from "vitest";

import {
  CLUSTER_MIN,
  MAX_ATTEMPTS,
  articleHost,
  decideAttempt,
  hostsToRetry,
  isRetryCandidate,
  unresolvedClusters,
  type WatchedArticle,
} from "@/lib/extraction-clusters";

function article(overrides: Partial<WatchedArticle> = {}): WatchedArticle {
  return {
    id: "a",
    url: "https://www.timesofisrael.com/story",
    userId: "u",
    content: "",
    wordCount: 0,
    extractionFailed: true,
    extractionError: "http-error",
    extractionAttempts: 0,
    ...overrides,
  };
}

describe("articleHost", () => {
  it("strips a leading www and ignores text articles", () => {
    expect(articleHost("https://www.TimesOfIsrael.com/a")).toBe("timesofisrael.com");
    expect(articleHost("stash-text:abc")).toBeNull();
    expect(articleHost("not a url")).toBeNull();
  });
});

describe("hostsToRetry", () => {
  it("retries a host once three open failures share it", () => {
    const rows = [1, 2, 3].map((n) =>
      article({ id: String(n), url: `https://news.example/a${n}` }),
    );
    rows.push(article({ id: "solo", url: "https://other.example/a", extractionError: "http-error" }));
    expect(hostsToRetry(rows)).toEqual(["news.example"]);
  });

  it("skips rows that have no stored reason or have spent their retries", () => {
    const rows = Array.from({ length: CLUSTER_MIN }, (_, n) =>
      article({
        id: String(n),
        extractionError: n === 0 ? null : "http-error",
        extractionAttempts: n === 1 ? MAX_ATTEMPTS : 0,
      }),
    );
    expect(rows.filter(isRetryCandidate)).toHaveLength(1);
    expect(hostsToRetry(rows)).toEqual([]);
  });
});

describe("decideAttempt", () => {
  it("clears the failure when the refetch is a real article", () => {
    expect(
      decideAttempt(article(), { ok: true, wordCount: 400, error: null, failed: false }),
    ).toMatchObject({
      extractionFailed: false,
      extractionError: null,
      extractionAttempts: 0,
      replaceContent: true,
    });
  });

  it("keeps a longer saved body when the refetch is a wall", () => {
    const decision = decideAttempt(
      article({
        content: "<p>The full article.</p>",
        wordCount: 400,
        extractionFailed: false,
        extractionError: "thin-content",
      }),
      { ok: true, wordCount: 4, error: "blocked-page", failed: true },
    );
    expect(decision.replaceContent).toBe(false);
    expect(decision.extractionFailed).toBe(true);
    expect(decision.extractionError).toBe("blocked-page");
  });

  it("accepts a thin body once the retries are used up", () => {
    const decision = decideAttempt(
      article({ extractionError: "thin-content", extractionAttempts: MAX_ATTEMPTS - 1, wordCount: 5 }),
      { ok: true, wordCount: 5, error: "thin-content", failed: false },
    );
    expect(decision).toMatchObject({
      extractionFailed: false,
      extractionError: null,
      extractionAttempts: MAX_ATTEMPTS,
      replaceContent: true,
    });
  });

  it("does not replace stored text when the refetch throws", () => {
    const decision = decideAttempt(
      article({ content: "<p>Imported copy.</p>", wordCount: 80, extractionFailed: false }),
      { ok: false, error: "fetch-failed" },
    );
    expect(decision.replaceContent).toBe(false);
    expect(decision.extractionFailed).toBe(false);
    expect(decision.extractionAttempts).toBe(1);
  });
});

describe("unresolvedClusters", () => {
  it("reports a host whose wall survived every retry", () => {
    const rows = [1, 2, 3].map((n) =>
      article({
        id: String(n),
        url: `https://www.timesofisrael.com/story-${n}`,
        extractionAttempts: MAX_ATTEMPTS,
      }),
    );
    rows.push(
      article({
        id: "thin",
        extractionError: "thin-content",
        extractionAttempts: MAX_ATTEMPTS,
      }),
    );
    expect(unresolvedClusters(rows)).toEqual([
      {
        host: "timesofisrael.com",
        error: "http-error",
        count: 3,
        sampleUrl: "https://www.timesofisrael.com/story-1",
        exhausted: true,
      },
    ]);
  });
});
