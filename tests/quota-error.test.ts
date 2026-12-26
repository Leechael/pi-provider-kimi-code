import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { improveKimiErrorMessage, isKimiQuotaExhaustedMessage } from "../src/errors.ts";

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

  it("rewrites quota errors into actionable guidance", () => {
    const raw =
      '429 {"error":{"message":"You have exceeded your current quota","type":"exceeded_current_quota_error"}}';
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /hard quota limit/);
    assert.match(improved, /\/kimi-settings/);
    assert.match(improved, new RegExp(`Original error: ${raw.slice(0, 20)}`));
  });

  it("rewrites a 403 used-up plan the same way", () => {
    const raw = "403 You've reached your usage limit";
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /hard quota limit/);
    assert.match(improved, /\/kimi-settings/);
    assert.match(improved, /Original error: 403 You've reached your usage limit/);
  });

  it("rewrites a model-window 401 as context overflow, not login failure", () => {
    const raw = "401 k3-256k supports only 256K context.";
    const improved = improveKimiErrorMessage(raw);
    assert.match(improved, /context window is too small/);
    assert.doesNotMatch(improved, /quota exhausted/);
    assert.match(improved, /Original error: 401 k3-256k supports only 256K context/);
  });

  it("leaves unrelated errors untouched", () => {
    const raw = "500 internal server error";
    assert.equal(improveKimiErrorMessage(raw), raw);
  });
});
