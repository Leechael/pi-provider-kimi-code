import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai/compat";

import { improveKimiErrorMessage, isKimiQuotaExhaustedMessage } from "../src/errors.ts";

function assistantError(errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "kimi-coding",
    model: "k3-256k",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

describe("Kimi quota error classification", () => {
  it("matches a 429 carrying exceeded_current_quota_error", () => {
    const message =
      '429 {"error":{"message":"You have exceeded your current quota","type":"exceeded_current_quota_error"}}';
    assert.equal(isKimiQuotaExhaustedMessage(message), true);
  });

  it("matches nested anthropic-style error bodies", () => {
    const message =
      'Error: 429 {"error":{"type":"error","error":{"type":"exceeded_current_quota_error","message":"quota exceeded"}}}';
    assert.equal(isKimiQuotaExhaustedMessage(message), true);
  });

  it("does not match a plain transient 429 rate limit", () => {
    assert.equal(isKimiQuotaExhaustedMessage('429 {"error":{"type":"rate_limit_error"}}'), false);
  });

  it("does not match the quota code without a 429 status", () => {
    assert.equal(isKimiQuotaExhaustedMessage("exceeded_current_quota_error"), false);
  });

  it("matches a 403 used-up Kimi plan as quota exhaustion", () => {
    // Upstream kimi-code #6838: a spent subscription returns 403
    // "You've reached your usage limit", not the 429 quota code.
    assert.equal(isKimiQuotaExhaustedMessage("403 You've reached your usage limit"), true);
    assert.equal(isKimiQuotaExhaustedMessage("403 You have reached the Kimi usage limit."), true);
    assert.equal(isKimiQuotaExhaustedMessage("403 forbidden"), false);
  });

  it("matches official 403 usage-limit phrasings, including nested JSON", () => {
    for (const phrasing of [
      "You've reached your 5-hour usage limit.",
      "You've reached your weekly usage limit. Your quota will be refreshed in the next cycle.",
      "You've reached the Extra Usage limit set for your account by your organization.",
    ]) {
      assert.equal(isKimiQuotaExhaustedMessage(`403 ${phrasing}`), true, phrasing);
      assert.equal(
        isKimiQuotaExhaustedMessage(
          `403 {"error":{"type":"access_terminated_error","message":${JSON.stringify(phrasing)}}}`,
        ),
        true,
        phrasing,
      );
    }
  });

  it("matches a 403 carrying exceeded_current_quota_error regardless of wording", () => {
    assert.equal(
      isKimiQuotaExhaustedMessage(
        '403 {"error":{"type":"exceeded_current_quota_error","message":"No quota left."}}',
      ),
      true,
    );
  });

  it("does not treat a 401 that mentions usage limits as quota exhaustion", () => {
    assert.equal(isKimiQuotaExhaustedMessage("401 You've reached your 5-hour usage limit."), false);
  });

  it("ignores status-like numbers inside embedded JSON bodies", () => {
    assert.equal(
      isKimiQuotaExhaustedMessage(
        '400 {"error":{"message":"You\'ve reached your usage limit","request_id":"req-403"}}',
      ),
      false,
    );
    assert.equal(
      isKimiQuotaExhaustedMessage(
        '500 {"error":{"type":"exceeded_current_quota_error","request_id":"req-429"}}',
      ),
      false,
    );
  });

  it("rewrites quota errors into actionable guidance", () => {
    const raw =
      '429 {"error":{"message":"You have exceeded your current quota","type":"exceeded_current_quota_error"}}';
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /quota exceeded/);
    assert.match(improved, /hard quota limit/);
    assert.match(improved, /\/kimi-settings/);
    assert.match(improved, new RegExp(`Original error: ${raw.slice(0, 20)}`));
  });

  it("rewrites a 403 used-up plan the same way", () => {
    const raw = "403 You've reached your usage limit";
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /quota exceeded/);
    assert.match(improved, /hard quota limit/);
    assert.match(improved, /\/kimi-settings/);
    assert.match(improved, /Original error: 403 You've reached your usage limit/);
  });

  it("rewrites a model-window 401 as context overflow, not login failure", () => {
    const raw = "401 k3-256k supports only 256K context.";
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /exceeds the context window/);
    assert.doesNotMatch(improved, /quota exceeded/);
    assert.match(improved, /Original error: 401 k3-256k supports only 256K context/);
  });

  it("rewrites a flattened JSON model-window 401 as context overflow", () => {
    const raw =
      '401 {"error":{"message":"k3-256k supports only 256K context.","type":"invalid_request_error"}}';
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /exceeds the context window/);
    assert.doesNotMatch(improved, /quota exceeded/);
    assert.match(improved, /Original error: 401 /);
  });

  it("matches pi-ai's overflow and retryability classifiers after rewriting", () => {
    for (const raw of [
      "401 k3-256k supports only 256K context.",
      '401 {"error":{"message":"k3-256k supports only 256K context.","type":"invalid_request_error"}}',
    ]) {
      const msg = assistantError(improveKimiErrorMessage(raw));
      assert.equal(isContextOverflow(msg), true, raw);
      assert.equal(isRetryableAssistantError(msg), false, raw);
    }

    for (const raw of [
      '429 {"error":{"message":"You have exceeded your current quota","type":"exceeded_current_quota_error"}}',
      "403 You've reached your 5-hour usage limit.",
      '403 {"error":{"type":"access_terminated_error","message":"You\'ve reached your weekly usage limit."}}',
    ]) {
      const msg = assistantError(improveKimiErrorMessage(raw));
      assert.equal(isRetryableAssistantError(msg), false, raw);
    }
  });

  it("does not rewrite a 401 that mentions a window but is not the overflow sentence", () => {
    const raw = "401 k3-256k supports only 256K context. Upgrade your plan to use 1M context.";
    assert.equal(improveKimiErrorMessage(raw), raw);
  });

  it("leaves unrelated errors untouched", () => {
    const raw = "500 internal server error";
    assert.equal(improveKimiErrorMessage(raw), raw);
  });
});
