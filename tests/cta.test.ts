import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const mainTs = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

describe("Billing Bug Fix CTA", () => {
  for (const [name, text] of [
    ["README.md", readme],
    ["src/main.ts", mainTs],
  ] as const) {
    it(`${name} has the $249 offer and no old offer`, () => {
      expect(text).toContain("$249");
      expect(text).toMatch(/paid after you merge/i);
      expect(text).not.toContain("$149");
      expect(text).not.toContain("wise.com");
      expect(text).not.toMatch(/after paying/i);
    });
  }

  it("src/main.ts has the mailto link and offer details link", () => {
    expect(mainTs).toContain(
      'mailto:swainsahil079@gmail.com?subject=Billing%20Bug%20Fix',
    );
    expect(mainTs).toContain("See offer details");
  });
});
