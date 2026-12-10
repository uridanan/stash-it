import { describe, expect, it } from "vitest";

import { ExtractionError } from "@/lib/extract";
import {
  extractionErrorCode,
  extractionFlags,
  suspectReason,
} from "@/lib/extraction-quality";

const article = (words: string, title = "A real headline") => ({
  title,
  content: `<p>${words}</p>`,
  wordCount: words.split(/\s+/).filter(Boolean).length,
});

describe("suspectReason", () => {
  it("recognises a challenge page and a date-line fragment", () => {
    expect(
      suspectReason(article("Just a quick check. Enable JavaScript and cookies to continue.")),
    ).toBe("blocked-page");
    expect(suspectReason({ title: "Access Denied", content: "<p>nope</p>", wordCount: 1 })).toBe(
      "blocked-page",
    );
    expect(suspectReason(article("Monday 23 November 2026"))).toBe("thin-content");
  });

  it("accepts a normal article", () => {
    const words = Array.from({ length: 40 }, () => "sentence").join(" ");
    expect(suspectReason(article(words))).toBeNull();
    expect(extractionFlags(article(words))).toEqual({
      extractionFailed: false,
      extractionError: null,
    });
  });
});

describe("extractionFlags", () => {
  it("fails a blocked page and keeps a thin body readable", () => {
    expect(extractionFlags(article("Access Denied", "Access Denied"))).toEqual({
      extractionFailed: true,
      extractionError: "blocked-page",
    });
    expect(extractionFlags(article("Monday 23 November 2026"))).toEqual({
      extractionFailed: false,
      extractionError: "thin-content",
    });
  });
});

describe("extractionErrorCode", () => {
  it("uses the extractor's code", () => {
    expect(extractionErrorCode(new ExtractionError("http-error"))).toBe("http-error");
    expect(extractionErrorCode(new Error("nope"))).toBe("fetch-failed");
  });
});
