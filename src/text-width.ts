import sliceAnsi from "slice-ansi";
import stringWidth from "string-width";

function isUnsafeControlCode(code: number): boolean {
  // Preserve BEL (0x07, OSC-8 hyperlink terminator) and ESC (0x1b, ANSI SGR/OSC).
  // Strip remaining C0/DEL/C1 controls (\r, \b, \n, 8-bit CSI 0x9b, etc.) so
  // rendered tool lines cannot move the cursor or disagree with pi-tui's width check.
  if (code === 0x07 || code === 0x1b) return false;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function normalizeTerminalLine(text: string): string {
  // Match pi-tui's visibleWidth tab expansion (1 tab = 3 columns); string-width
  // and slice-ansi otherwise count tabs as 0 columns and overflow terminal width.
  let out = "";
  let copyFrom = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09) {
      out += `${text.slice(copyFrom, i)}   `;
      copyFrom = i + 1;
    } else if (isUnsafeControlCode(code)) {
      out += text.slice(copyFrom, i);
      copyFrom = i + 1;
    }
  }
  return copyFrom === 0 ? text : out + text.slice(copyFrom);
}

export function visibleTextWidth(text: string): number {
  return stringWidth(normalizeTerminalLine(text));
}

// Keep tool renderers independent of either host's TUI component API.
export function truncateToWidth(text: string, width: number, ellipsis = "…"): string {
  if (width <= 0) return "";
  const normalized = normalizeTerminalLine(text);
  if (stringWidth(normalized) <= width) return normalized;

  const normalizedEllipsis = normalizeTerminalLine(ellipsis);
  const ellipsisWidth = stringWidth(normalizedEllipsis);
  if (ellipsisWidth >= width) return sliceAnsi(normalizedEllipsis, 0, width);
  return `${sliceAnsi(normalized, 0, width - ellipsisWidth)}${normalizedEllipsis}`;
}
