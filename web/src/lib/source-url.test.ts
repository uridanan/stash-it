import { describe, expect, it } from "vitest";

import { urlAfterRedirect } from "@/lib/source-url";

describe("urlAfterRedirect", () => {
  it("keeps the page a redirect chain lands on", () => {
    expect(
      urlAfterRedirect(
        "https://share.google/FlmxFlvx78ncwoclK",
        "https://www.c14.co.il/article/1833481",
      ),
    ).toBe("https://www.c14.co.il/article/1833481");
  });

  it("does not replace the saved link with Google's error page", () => {
    expect(
      urlAfterRedirect("https://share.google/gone", "https://share.google/error"),
    ).toBe("https://share.google/gone");
  });
});
