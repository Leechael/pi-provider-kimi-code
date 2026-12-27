// Stream wrapper + empty-response filter. Reads every side-effect source
// (process.env, options, apiKey) at the top and hands a plain
// KimiPayloadContext to applyKimiPayloadMutations. The actual logic lives in
// the pure units in payload.ts; this file just wires SDK streaming + filter +
// error fallback together.

import type {
  Api,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import * as piAi from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

type KimiStreamSimple = (
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

// pi 0.80.8 unexported the global streamSimple* functions. Depending on how
// this module is loaded, the pi-ai root now offers one of four shapes:
//   - pi extension loader (jiti/Bun): root aliases to the compat entrypoint,
//     which exposes lazy per-API factories (anthropicMessagesApi et al.)
//   - pi <=0.79: root only has the legacy streamSimple* globals
//   - Oh My Pi 19+: root exports the generic streamSimple dispatcher alongside
//     isBuiltinApi, while the legacy per-API subpaths moved
//   - plain Node with pi-ai >=0.80.8 (tests, SDK use): root has none of the
//     above, so lazyApi + a dynamic subpath import reaches the implementation
// Detect whichever shape is present so the extension loads in all four.
export type PiAiStreamRuntime = {
  anthropicMessagesApi?: () => { streamSimple: KimiStreamSimple };
  openAICompletionsApi?: () => { streamSimple: KimiStreamSimple };
  openAIResponsesApi?: () => { streamSimple: KimiStreamSimple };
  streamSimpleAnthropic?: KimiStreamSimple;
  streamSimpleOpenAICompletions?: KimiStreamSimple;
  streamSimpleOpenAIResponses?: KimiStreamSimple;
  streamSimple?: KimiStreamSimple;
  isBuiltinApi?: (api: Api) => boolean;
  lazyApi?: (load: () => Promise<object>) => { streamSimple: KimiStreamSimple };
};

const piAiRuntime = piAi as unknown as PiAiStreamRuntime;

// The ./api/* subpath exports only exist on pi-ai >=0.80.8, so a literal
// specifier would fail type resolution against older pi-ai. Computed
// specifiers keep the imports invisible to TypeScript; they are only ever
// evaluated in plain-Node environments where the subpaths do resolve.
const anthropicMessagesModule = "@earendil-works/pi-ai/api/anthropic-messages";
const openAICompletionsModule = "@earendil-works/pi-ai/api/openai-completions";
const openAIResponsesModule = "@earendil-works/pi-ai/api/openai-responses";

export function resolveStreamSimpleImpls(
  runtime: PiAiStreamRuntime,
  loaders: Record<KimiWireProtocol, () => Promise<object>> = {
    openai: () => import(openAICompletionsModule),
    anthropic: () => import(anthropicMessagesModule),
    responses: () => import(openAIResponsesModule),
  },
): Record<KimiWireProtocol, KimiStreamSimple | undefined> {
  // lazyApi is the last resort; it only exists on pi-ai versions that ship the
  // ./api/* subpath modules. Undefined when none of the lookup paths resolve
  // (e.g. pi <=0.79 has no responses entry point at all).
  const lazyStreamSimple = (load: () => Promise<object>): KimiStreamSimple | undefined =>
    runtime.lazyApi?.(load)?.streamSimple;

  // omp exports the generic dispatcher from pi-ai's root and identifies it
  // with isBuiltinApi. Prefer it there because the legacy per-API subpaths moved.
  const ompStreamSimple = runtime.isBuiltinApi ? runtime.streamSimple : undefined;

  return {
    openai:
      runtime.openAICompletionsApi?.().streamSimple ??
      runtime.streamSimpleOpenAICompletions ??
      ompStreamSimple ??
      lazyStreamSimple(loaders.openai),
    anthropic:
      runtime.anthropicMessagesApi?.().streamSimple ??
      runtime.streamSimpleAnthropic ??
      ompStreamSimple ??
      lazyStreamSimple(loaders.anthropic),
    responses:
      runtime.openAIResponsesApi?.().streamSimple ??
      runtime.streamSimpleOpenAIResponses ??
      ompStreamSimple ??
      lazyStreamSimple(loaders.responses),
  };
}

// Not readonly: tests swap entries to simulate runtimes missing an API.
const streamSimpleImpls: Record<KimiWireProtocol, KimiStreamSimple | undefined> =
  resolveStreamSimpleImpls(piAiRuntime);
import {
  DEFAULT_KIMI_CODE_CONFIG,
  type KimiCodeConfig,
  type KimiResolvedModelConfig,
} from "./config.ts";

import {
  ENV_KIMI_CODE_PROTOCOL,
  PROVIDER_ID,
  type KimiWireProtocol,
  getApiProtocol,
  getBaseUrl,
} from "./constants.ts";
import { getKimiProviderHeaders } from "./device.ts";
import { improveKimiErrorMessage } from "./errors.ts";
import {
  KIMI_CODING_MODEL_ID,
  KIMI_K3_2_FLASH_MODEL_ID,
  type KimiOAuthExtras,
  getKimiModelMetadata,
  hasKimiModelMetadata,
  isKimiK3FamilyModel,
} from "./models.ts";
import {
  isKimiAuthErrorMessage,
  readStoredOAuthCredential,
  refreshKimiAuthToken,
} from "./oauth.ts";
import {
  type Uploader,
  applyKimiPayloadMutations,
  isRecord,
  resolveCacheRetention,
  uploadKimiFile,
} from "./payload.ts";

function improveErrorEvent(event: AssistantMessageEvent): AssistantMessageEvent {
  if (event.type !== "error") return event;
  const message = event.error?.errorMessage;
  if (!message) return event;
  const improved = improveKimiErrorMessage(message);
  if (improved === message || !event.error) return event;
  return { ...event, error: { ...event.error, errorMessage: improved } };
}

interface KimiStreamRuntimeConfig {
  model: KimiResolvedModelConfig;
  modelExtras?: KimiOAuthExtras;
  protocol: KimiCodeConfig["protocol"];
  uploads: KimiCodeConfig["uploads"];
}

let resolvedStore: KimiStreamRuntimeConfig | null = null;

export function setStoreResolvedKimiConfig(config: KimiStreamRuntimeConfig): void {
  resolvedStore = config;
}

// =============================================================================
// Event stream filter: suppress Kimi "(Empty response: ...)" text blocks
// =============================================================================
// The Kimi API wraps thinking-only responses (no text content) into a text
// block like: (Empty response: {'content': [{'type': 'thinking', ...}]}).
// This leaks internal state to the user. We buffer text_start/text_delta
// events and drop the whole block if text_end starts with the marker.
// Pure async generator — no closure dependencies, testable with synthetic
// event arrays.

const EMPTY_RESPONSE_PREFIX = "(Empty response:";

export async function* filterEmptyResponseStream(
  upstream: AsyncIterable<AssistantMessageEvent>,
): AsyncIterable<AssistantMessageEvent> {
  const suppressedIndices = new Set<number>();
  let textBuffer: AssistantMessageEvent[] = [];
  let bufferedText = "";
  let bufferingIndex: number | null = null;

  const suppressBufferedTextBlock = (): void => {
    if (bufferingIndex !== null) suppressedIndices.add(bufferingIndex);
    textBuffer = [];
    bufferedText = "";
    bufferingIndex = null;
  };

  const flushBufferedTextBlock = async function* (): AsyncIterable<AssistantMessageEvent> {
    for (const buffered of textBuffer) yield buffered;
    textBuffer = [];
    bufferedText = "";
    bufferingIndex = null;
  };

  for await (const event of upstream) {
    // Start buffering only long enough to decide whether this text block is
    // Kimi's synthetic "(Empty response: ...)" wrapper. Normal text is flushed
    // as soon as it diverges from the marker so output still streams.
    if (event.type === "text_start") {
      bufferingIndex = event.contentIndex;
      textBuffer = [event];
      bufferedText = "";
      continue;
    }

    if (
      bufferingIndex !== null &&
      "contentIndex" in event &&
      event.contentIndex === bufferingIndex
    ) {
      if (event.type === "text_delta") {
        bufferedText += event.delta;
        textBuffer.push(event);
        if (bufferedText.startsWith(EMPTY_RESPONSE_PREFIX)) {
          suppressBufferedTextBlock();
          continue;
        }
        if (EMPTY_RESPONSE_PREFIX.startsWith(bufferedText)) {
          continue;
        }
        yield* flushBufferedTextBlock();
        continue;
      }
      if (event.type === "text_end") {
        if (event.content.startsWith(EMPTY_RESPONSE_PREFIX)) {
          // Suppress entire text block. Do NOT splice the message content
          // array: it is a shared reference into session state, and mutating
          // it would shift subsequent contentIndex values, corrupting the
          // stream.
          suppressBufferedTextBlock();
        } else {
          yield* flushBufferedTextBlock();
          yield event;
        }
        continue;
      }
    }

    // Skip any event targeting an already-suppressed content index.
    if ("contentIndex" in event && suppressedIndices.has(event.contentIndex)) {
      continue;
    }

    // Clean suppressed blocks out of the final message.
    if (event.type === "done" && suppressedIndices.size > 0) {
      event.message.content = event.message.content.filter(
        (block) =>
          !(
            block.type === "text" &&
            typeof block.text === "string" &&
            block.text.startsWith(EMPTY_RESPONSE_PREFIX)
          ),
      );
    }

    yield event;
  }

  if (bufferingIndex !== null) {
    yield* flushBufferedTextBlock();
  }
}

// =============================================================================
// Stream wrapper: orchestrates payload mutation + event filter
// =============================================================================

const KIMI_API_KEY_ENV_REFERENCES = new Set(["$KIMI_API_KEY", "${KIMI_API_KEY}"]);

// On the normal request path pi resolves the provider credential through its
// ModelRuntime and hands it to us. Callers that arrive through pi-ai's global
// api registry (a bare agentLoop() with no streamFn) have no ModelRuntime
// behind them and pass nothing, so read the same credential store pi itself
// would have read instead of sending an unauthenticated request. Kept last so
// an explicit key and the environment override keep their existing precedence.
function getStoredKimiAccessToken(): string {
  return readStoredOAuthCredential(PROVIDER_ID)?.access?.trim() || "";
}

export function resolveKimiApiKey(apiKey: string | undefined): string {
  if (apiKey !== undefined && KIMI_API_KEY_ENV_REFERENCES.has(apiKey)) {
    return process.env.KIMI_API_KEY?.trim() || getStoredKimiAccessToken();
  }
  return apiKey || process.env.KIMI_API_KEY || getStoredKimiAccessToken();
}

// SimpleStreamOptions.headers is Record<string, string> on pi <=0.79 and
// ProviderHeaders (Record<string, string | null>, null = suppress the header
// when pi-ai assembles the request) on >=0.80.8. Accept and preserve both
// shapes; defined locally because ProviderHeaders is not exported on old pi.
type HeaderMap = Record<string, string | null>;

export function mergeKimiRequestHeaders(headers?: HeaderMap): HeaderMap {
  // Caller values override our Kimi defaults. Nulls are retained rather than
  // deleted so the suppression semantics reach pi-ai, which strips null
  // entries (including its own defaults) when building the request.
  return { ...getKimiProviderHeaders(), ...headers };
}

const KIMI_OPENAI_COMPLETIONS_COMPAT = {
  supportsStrictMode: false,
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  maxTokensField: "max_tokens",
  thinkingFormat: "deepseek",
} as const;

function hasDiscoveredModelMetadata(metadata: KimiOAuthExtras | undefined): boolean {
  if (!metadata) return false;
  if (metadata.modelCatalog === undefined) return hasKimiModelMetadata(metadata);
  const { modelCatalog: _, ...fields } = metadata;
  return hasKimiModelMetadata(fields);
}

// pi-ai's kimi-coding catalog splits K3-style models (kimi-for-coding and K3
// effort models: effort levels, mid-convo tool additions, openai thinking
// format) from non-effort models (kimi-for-coding-highspeed, k3.2-flash),
// which 400 on tool-bearing mid-conversation system messages.
function kimiOpenAICompletionsCompat(
  modelId: string,
  supportEfforts: readonly string[] | undefined,
  hasDiscoveredMetadata: boolean,
  existingCompat: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const k3Style =
    supportEfforts !== undefined
      ? supportEfforts.length > 0
      : hasDiscoveredMetadata
        ? false
        : modelId === KIMI_CODING_MODEL_ID ||
          (isKimiK3FamilyModel(modelId) && modelId !== KIMI_K3_2_FLASH_MODEL_ID);
  return {
    ...KIMI_OPENAI_COMPLETIONS_COMPAT,
    ...(k3Style
      ? {
          supportsReasoningEffort: true,
          thinkingFormat: "openai",
          requiresReasoningContentOnAssistantMessages: true,
          supportsMidConvoToolAdditions: true,
        }
      : {}),
    supportsMidConvoSystemMessages: true,
    ...existingCompat,
  };
}

function streamSimpleForProtocol(
  protocol: KimiWireProtocol,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
): AssistantMessageEventStream {
  const impl = streamSimpleImpls[protocol];
  // Resolution runs once at module load against whichever pi-ai shape is
  // installed, so an old pi-ai can leave the entry point undefined. Throw a
  // descriptive error here — the caller invokes this inside the retry loop's
  // try, so it surfaces as a stream error event instead of an unhandled
  // rejection from a bare "not a function" TypeError.
  if (!impl) {
    throw new Error(
      `installed pi-ai has no streamSimple entry point for ${getApiProtocol(protocol)}; ` +
        "upgrade pi-ai or choose another KIMI_CODE_PROTOCOL",
    );
  }
  return impl(model, context, options);
}

// Test hook: swap a resolved stream factory (pass undefined to simulate a
// pi-ai runtime that lacks the entry point). Returns a restore function.
export function overrideStreamSimpleForTests(
  protocol: KimiWireProtocol,
  impl: KimiStreamSimple | undefined,
): () => void {
  const original = streamSimpleImpls[protocol];
  streamSimpleImpls[protocol] = impl;
  return () => {
    streamSimpleImpls[protocol] = original;
  };
}

export function streamSimpleKimi(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const filtered = createAssistantMessageEventStream();
  const initialKey = resolveKimiApiKey(options?.apiKey);

  const cacheKeyOverride = (
    options as (SimpleStreamOptions & { prompt_cache_key?: unknown }) | undefined
  )?.prompt_cache_key;
  const cacheKey = (typeof cacheKeyOverride === "string" && cacheKeyOverride) || options?.sessionId;
  const cacheRetention = resolveCacheRetention(options?.cacheRetention);
  const streamConfig = resolvedStore ?? {
    model: {
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: ["text"],
      reasoning: model.reasoning,
      reasoningMap: {},
      thinkingKeep: null,
      generation: {},
    },
    protocol: ENV_KIMI_CODE_PROTOCOL,
    uploads: DEFAULT_KIMI_CODE_CONFIG.uploads,
  };
  const catalogMetadata = streamConfig.modelExtras
    ? getKimiModelMetadata(streamConfig.modelExtras, model.id)
    : undefined;
  const discoveredModel = model as Model<Api> & {
    supportsThinkingType?: "only" | "no" | "both";
    wireProtocol?: KimiCodeConfig["protocol"];
    supportEfforts?: string[];
    defaultEffort?: string;
  };
  const modelConfig: KimiResolvedModelConfig = {
    ...streamConfig.model,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: [...model.input],
    reasoning: model.reasoning,
    supportsThinkingType:
      discoveredModel.supportsThinkingType ??
      (model.reasoning ? catalogMetadata?.supportsThinkingType : "no"),
    supportEfforts: discoveredModel.supportEfforts
      ? [...discoveredModel.supportEfforts]
      : catalogMetadata?.supportEfforts
        ? [...catalogMetadata.supportEfforts]
        : undefined,
    defaultEffort: discoveredModel.defaultEffort ?? catalogMetadata?.defaultEffort,
  };
  const hasDiscoveredMetadata =
    discoveredModel.supportsThinkingType !== undefined ||
    discoveredModel.supportEfforts !== undefined ||
    hasDiscoveredModelMetadata(catalogMetadata);
  const wireProtocol =
    discoveredModel.wireProtocol ?? catalogMetadata?.protocol ?? streamConfig.protocol;
  const apiProtocol = getApiProtocol(wireProtocol);
  const originalOnPayload = options?.onPayload;
  // The pi-side model id ("kimi-for-coding") is what users select via /model
  // and what gets persisted into sessions. The wire model id discovered at
  // OAuth login (e.g. a versioned alias the server exposes) gets carried on
  // the model object via modifyModels and rewritten into the request payload
  // here so /v1/chat/completions and /v1/messages see the real wire id.
  const wireModelId =
    (model as Model<Api> & { wireModelId?: unknown }).wireModelId ?? catalogMetadata?.wireModelId;
  const buildPatchedOptions = (apiKey: string): SimpleStreamOptions => {
    const upload: Uploader | undefined = apiKey
      ? (mimeType, data) =>
          uploadKimiFile(apiKey, mimeType, data, streamConfig.uploads.thresholdBytes)
      : undefined;
    // Only forward apiKey if we actually have one — never override the
    // caller's credential (e.g. Claude Code OAuth token) with an empty string.
    const apiKeyOverride = apiKey ? { apiKey } : {};
    return {
      ...options,
      ...apiKeyOverride,
      // Cast to whatever headers shape the installed pi-ai declares:
      // Record<string, string> on pi <=0.79, ProviderHeaders on >=0.80.8.
      headers: mergeKimiRequestHeaders(options?.headers) as SimpleStreamOptions["headers"],
      onPayload: async (payload, modelData) => {
        let nextPayload: unknown = payload;

        if (isRecord(nextPayload)) {
          await applyKimiPayloadMutations(nextPayload, {
            api: apiProtocol,
            upload,
            uploadCacheScope: apiKey ? `${getBaseUrl(wireProtocol)}:${apiKey}` : undefined,
            cacheKey,
            cacheRetention,
            reasoning: options?.reasoning,
            requestMaxTokens: options?.maxTokens,
            modelConfig,
          });
          if (typeof wireModelId === "string" && wireModelId && nextPayload.model === model.id) {
            nextPayload.model = wireModelId;
          }
        }

        if (originalOnPayload) {
          const res = await originalOnPayload(nextPayload, modelData);
          if (res !== undefined) nextPayload = res;
        }

        return nextPayload;
      },
    };
  };

  void (async () => {
    let attempt = 0;
    let currentKey = initialKey;

    while (true) {
      const patchedOptions = buildPatchedOptions(currentKey);
      // Route by the module-level protocol flag, not model.api, since we
      // register with a custom api type (kimi-openai-completions /
      // kimi-anthropic-messages / kimi-openai-responses) to avoid overriding
      // the built-in Anthropic/OpenAI stream handlers.
      const existingCompat = (model as { compat?: Record<string, unknown> }).compat;
      const runtimeModel = {
        ...model,
        api: apiProtocol,
        baseUrl: getBaseUrl(wireProtocol),
        // Kimi's anthropic-protocol endpoint speaks adaptive thinking and
        // rejects/ignores the interleaved-thinking beta header; pi-ai >=0.82
        // keys both behaviors off these compat flags (its own built-in
        // kimi-coding models carry them in generated metadata).
        // Responses rejects prompt_cache_retention (400) unless this is off.
        // OpenAI-completions: pi-ai's detectCompat only matches api.moonshot.*,
        // not api.kimi.com/coding/v1 or provider "kimi-coding", so declare the
        // flags from pi-ai's kimi-coding catalog explicitly while letting any
        // explicit model.compat entries override them.
        ...(wireProtocol === "anthropic"
          ? {
              compat: {
                ...existingCompat,
                forceAdaptiveThinking: true,
                allowEmptySignature: true,
              },
            }
          : wireProtocol === "responses"
            ? {
                compat: {
                  ...existingCompat,
                  supportsLongCacheRetention: false,
                },
              }
            : wireProtocol === "openai"
              ? {
                  compat: kimiOpenAICompletionsCompat(
                    model.id,
                    modelConfig.supportEfforts,
                    hasDiscoveredMetadata,
                    existingCompat,
                  ),
                }
              : {}),
      } as Model<Api>;

      let shouldRetry = false;
      let prefixBuffer: AssistantMessageEvent[] = [];

      try {
        // Inside the try so a missing pi-ai stream entry point (old pi-ai +
        // a protocol it does not ship) surfaces through the catch's error
        // event instead of escaping the async IIFE as an unhandled rejection.
        const upstream = streamSimpleForProtocol(
          wireProtocol,
          runtimeModel,
          context,
          patchedOptions,
        );
        for await (const event of filterEmptyResponseStream(upstream)) {
          // streamAnthropic emits a synthetic "start" event synchronously,
          // before the for-await loop begins iterating and therefore before
          // the HTTP request is actually made.  If the request 401s, the loop
          // throws and the catch block emits "error".  Without buffering, the
          // "start" event (which carries an empty AssistantMessage) leaks into
          // the session history and the TUI, leaving a phantom empty assistant
          // bubble.  We buffer "start" events and only flush them once we see
          // a non-error event that proves the stream is alive.
          if (event.type === "start") {
            prefixBuffer.push(event);
            continue;
          }

          // Speculative OAuth refresh on the first auth error. We retry once
          // so short-lived Kimi tokens invalidated before the local expires
          // timestamp lapses don't surface as raw 401s to the user.
          if (
            attempt === 0 &&
            event.type === "error" &&
            isKimiAuthErrorMessage(event.error?.errorMessage)
          ) {
            console.error(
              `[kimi-coding] upstream error on first event, attempting refresh: ${event.error?.errorMessage?.slice(0, 200)}`,
            );
            const refreshed = await refreshKimiAuthToken(currentKey);
            if (refreshed && refreshed !== currentKey) {
              console.error("[kimi-coding] retrying stream with refreshed token");
              currentKey = refreshed;
              shouldRetry = true;
              break; // discard prefixBuffer — don't leak the stale start
            }
            console.error(
              "[kimi-coding] refresh did not yield a new token, forwarding original error",
            );
          }

          // First non-start, non-retry event: flush buffered prefix, then
          // stream normally. Quota-exhaustion errors get an actionable
          // rewrite (hard limit, not a transient 429).
          for (const e of prefixBuffer) filtered.push(e);
          prefixBuffer = [];
          filtered.push(improveErrorEvent(event));
        }

        // Stream ended normally: flush any remaining buffered starts.
        if (!shouldRetry) {
          for (const e of prefixBuffer) filtered.push(e);
        }
      } catch (err) {
        // Upstream threw rather than emitting a stream `error` event. This can
        // be the same stale-token 401 surfaced as an exception (depending on
        // the SDK path / network layer), so mirror the in-stream refresh
        // branch: on attempt 0, try one OAuth refresh + retry. Either way,
        // discard `prefixBuffer` — we never confirmed the stream actually
        // started, and flushing the buffered `start` would resurrect the
        // phantom empty assistant message this PR set out to fix.
        console.error("[kimi-coding] stream error:", err);
        if (attempt === 0 && isKimiAuthErrorMessage(err instanceof Error ? err.message : err)) {
          const refreshed = await refreshKimiAuthToken(currentKey);
          if (refreshed && refreshed !== currentKey) {
            console.error("[kimi-coding] retrying stream after thrown error with refreshed token");
            currentKey = refreshed;
            shouldRetry = true;
          }
        }
        if (!shouldRetry) {
          filtered.push({
            type: "error",
            reason: "error",
            error: {
              role: "assistant",
              api: model.api,
              provider: model.provider,
              model: model.id,
              content: [],
              stopReason: "error",
              errorMessage: improveKimiErrorMessage(
                err instanceof Error ? err.message : String(err),
              ),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              timestamp: Date.now(),
            },
          });
        }
      }

      if (shouldRetry) {
        attempt++;
        continue;
      }
      break;
    }
  })();

  return filtered;
}
