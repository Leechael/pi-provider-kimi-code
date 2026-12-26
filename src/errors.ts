// Kimi error-message classification, mirroring upstream kimi-code #4477 /
// #4703 / #6838 / #7269: quota exhaustion is a hard limit with explicit
// non-retryability, and a model-window 401 is a context overflow — not a
// login failure.

const QUOTA_ERROR_CODE = "exceeded_current_quota_error";
// Spent Kimi plans return 403 with this phrasing (upstream #6838), not the
// 429 quota code. Keep the match tight so a generic 403 stays a 403.
const KIMI_USAGE_LIMIT_MESSAGE =
  /you(?:['’]ve| have) reached (?:your|the|kimi) (?:\(?[\w-]+\)? )*usage limit\b/i;
// Upstream #7269: "k3-256k supports only 256K context." is a 401 that used
// to be treated as auth and cancelled compaction. Model id, then the window.
const KIMI_CONTEXT_LIMIT_MESSAGE = /^(?:401 )?\S+ supports only \d+[km] context\.?\s*$/i;

/**
 * Detect Kimi's structured quota error in a flattened error message
 * (status line + JSON body). The 429 + quota-code pair avoids matching
 * unrelated transient rate limits; the 403 usage-limit phrasing covers a
 * spent subscription.
 */
export function isKimiQuotaExhaustedMessage(message: unknown): boolean {
  const text = String(message ?? "");
  const lower = text.toLowerCase();
  if (lower.includes(QUOTA_ERROR_CODE) && /\b429\b/.test(text)) return true;
  return KIMI_USAGE_LIMIT_MESSAGE.test(text);
}

/**
 * Detect Kimi's model-window 401 ("k3-256k supports only 256K context").
 * Distinct from the membership 401 "current plan supports only kimi-k3 up
 * to 256K context", which is a permission failure rather than overflow.
 */
export function isKimiContextOverflowMessage(message: unknown): boolean {
  return KIMI_CONTEXT_LIMIT_MESSAGE.test(String(message ?? "").trim());
}

/**
 * Rewrite a raw upstream error into actionable text. Returns the input
 * unchanged when nothing applies.
 */
export function improveKimiErrorMessage(message: string): string {
  if (isKimiQuotaExhaustedMessage(message)) {
    return (
      "Kimi Code quota exhausted. This is a hard quota limit, not a " +
      "transient rate limit — retrying will keep failing until the quota " +
      "window resets. Run /kimi-settings to check your current usage. " +
      `Original error: ${message}`
    );
  }
  if (isKimiContextOverflowMessage(message)) {
    return (
      "This Kimi model's context window is too small for the conversation " +
      "— not an authentication failure. Compact the session or switch to a " +
      "larger-window model. " +
      `Original error: ${message}`
    );
  }
  return message;
}
