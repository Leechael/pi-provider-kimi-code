import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { truncateToWidth } from "../src/text-width.ts";
import { textComponent } from "../src/tools/common.ts";

describe("truncateToWidth", () => {
  it("returns empty string for non-positive widths", () => {
    assert.equal(truncateToWidth("hello", 0), "");
    assert.equal(truncateToWidth("hello", -3), "");
  });

  it("leaves strings within the target width untouched", () => {
    assert.equal(truncateToWidth("hello", 5), "hello");
    assert.equal(truncateToWidth("你好", 4), "你好");
  });

  it("expands tabs so rendered lines never exceed pi-tui visibleWidth", () => {
    const nearLimit = `\t${"x".repeat(79)}`;
    const truncatedNearLimit = truncateToWidth(nearLimit, 80);
    assert.ok(
      visibleWidth(truncatedNearLimit) <= 80,
      `expected width <= 80, got ${visibleWidth(truncatedNearLimit)}`,
    );
    assert.equal(truncatedNearLimit.includes("\t"), false);

    const longTabbed = `\t\t${"x".repeat(120)}`;
    const truncatedLong = truncateToWidth(longTabbed, 80);
    assert.ok(
      visibleWidth(truncatedLong) <= 80,
      `expected width <= 80, got ${visibleWidth(truncatedLong)}`,
    );
    assert.ok(truncatedLong.endsWith("…"));
  });

  it("strips CR, backspace, and 8-bit CSI controls while splitting CRLF in textComponent", () => {
    const component = textComponent(`first\r\n\t${"a".repeat(79)}\r\n\u009b31m${"b".repeat(80)}`);
    const lines = component.render(80);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      assert.equal(line.includes("\r"), false);
      assert.equal(line.includes("\u009b"), false);
      assert.ok(visibleWidth(line) <= 80, `expected width <= 80, got ${visibleWidth(line)}`);
    }
  });

  it("truncates CJK wide characters cleanly at odd and even column boundaries", () => {
    // Each character is 2 columns; ellipsis "…" is 1 column.
    const odd = truncateToWidth("你好世界", 5);
    assert.equal(odd, "你好…");
    assert.ok(visibleWidth(odd) <= 5);

    const even = truncateToWidth("你好世界", 4);
    assert.equal(even, "你…");
    assert.ok(visibleWidth(even) <= 4);
  });

  it("keeps emoji and VS15 sequences within pi-tui visibleWidth", () => {
    const vs15Line = `⚡\uFE0E${"x".repeat(79)}`;
    const truncatedVs15 = truncateToWidth(vs15Line, 80);
    assert.ok(
      visibleWidth(truncatedVs15) <= 80,
      `expected width <= 80, got ${visibleWidth(truncatedVs15)}`,
    );

    const zwjLine = "👨‍👩‍👧‍👦".repeat(10);
    const truncatedZwj = truncateToWidth(zwjLine, 9);
    assert.ok(visibleWidth(truncatedZwj) <= 9);
  });

  it("closes active ANSI SGR styles and OSC-8 hyperlinks when truncating", () => {
    const styled = "\x1b[31m\x1b[4mhello world\x1b[0m";
    const truncatedStyled = truncateToWidth(styled, 6);
    assert.ok(visibleWidth(truncatedStyled) <= 6);
    assert.ok(truncatedStyled.endsWith("…"));
    // Underline (24) and foreground (39) reset codes precede the trailing ellipsis.
    assert.ok(
      truncatedStyled.endsWith("\x1b[24m\x1b[39m…") ||
        truncatedStyled.endsWith("\x1b[39m\x1b[24m…"),
      `unexpected SGR reset tail in ${JSON.stringify(truncatedStyled)}`,
    );

    const osc8 = "\x1b]8;;https://kimi.com\x07Kimi Code Documentation\x1b]8;;\x07";
    const truncatedOsc8 = truncateToWidth(osc8, 10);
    assert.ok(visibleWidth(truncatedOsc8) <= 10);
    assert.ok(truncatedOsc8.includes("\x1b]8;;\x07"), "expected OSC-8 hyperlink close sequence");
  });

  it("clips the ellipsis itself when ellipsis width >= target width", () => {
    const oneCol = truncateToWidth("abcdef", 1, "...");
    assert.equal(oneCol, ".");
    assert.ok(visibleWidth(oneCol) <= 1);
  });
});
