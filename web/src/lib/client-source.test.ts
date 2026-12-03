import { describe, expect, it } from "vitest";

import { articleFromClientSource, proseFragments } from "@/lib/client-source";

const SOURCE = `const font = '"SF Pro Text", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
const motion = "color .25s ease, border-color .25s ease";
function Page() {
  return (<section>
    <h2>Sessions like messages.</h2>
    <p>Every terminal is a thread. Pin one, scroll back through history, swipe to switch. Long-running jobs keep streaming when you put your phone away.</p>
  </section>);
}`;

describe("proseFragments", () => {
  it("keeps sentences and drops font stacks and transitions", () => {
    const fragments = proseFragments(SOURCE);

    expect(fragments).toContain("Sessions like messages.");
    expect(fragments.some((line) => line.includes("scroll back through history"))).toBe(true);
    expect(fragments.some((line) => line.includes("sans-serif"))).toBe(false);
    expect(fragments.some((line) => line.includes("ease"))).toBe(false);
  });

  it("keeps string props that sit in an expression between tags", () => {
    const source = `<div>
      {[
        { title: "Sign in and scan", body: "Open ReMac on iPhone, sign in with the same Apple account, then scan the QR code on your Mac." }
      ]}
    </div>`;
    const fragments = proseFragments(source);
    expect(fragments.some((line) => line.startsWith("Open ReMac on iPhone"))).toBe(true);
  });

  it("returns null until the source has enough prose to be a page", () => {
    expect(articleFromClientSource(["<p>Too short to be an article.</p>"])).toBeNull();
    const article = articleFromClientSource([
      `<p>${"ReMac brings the entire macOS surface to a phone and keeps the session available when you step away from the desk. ".repeat(3)}</p>`,
    ]);
    expect(article?.text).toContain("step away from the desk");
    expect(article?.html.startsWith("<p>")).toBe(true);
  });
});
