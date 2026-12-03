import { describe, expect, it } from "vitest";

import { displayImageUrl, toRowData, type ArticleListItem } from "@/components/article-list-data";

function article(overrides: Partial<ArticleListItem> = {}): ArticleListItem {
  return {
    id: "a1",
    url: "https://example.com/story",
    title: "A story",
    siteName: "Example",
    excerpt: "The opening lines.",
    readingMinutes: 4,
    savedAt: "2026-06-01T00:00:00.000Z",
    starred: false,
    state: "UNREAD",
    ...overrides,
  };
}

describe("displayImageUrl", () => {
  it("keeps an https picture", () => {
    expect(displayImageUrl("https://cdn.example.com/hero.jpg")).toBe(
      "https://cdn.example.com/hero.jpg",
    );
  });

  it("drops anything that is not an http(s) URL", () => {
    expect(displayImageUrl(null)).toBeNull();
    expect(displayImageUrl(undefined)).toBeNull();
    expect(displayImageUrl("")).toBeNull();
    expect(displayImageUrl("not a url")).toBeNull();
    expect(displayImageUrl("javascript:alert(1)")).toBeNull();
    expect(displayImageUrl("data:image/gif;base64,R0lGOD")).toBeNull();
  });

  it("strips credentials before the browser fetches the picture", () => {
    expect(displayImageUrl("https://user:secret@cdn.example.com/hero.jpg")).toBe(
      "https://cdn.example.com/hero.jpg",
    );
  });
});

describe("toRowData", () => {
  it("passes a safe lead image through to the card", () => {
    const row = toRowData(
      article({ leadImageUrl: "https://cdn.example.com/hero.jpg" }),
    );
    expect(row.leadImageUrl).toBe("https://cdn.example.com/hero.jpg");
  });

  it("leaves the card without a picture when the article has none", () => {
    expect(toRowData(article()).leadImageUrl).toBeNull();
  });
});
