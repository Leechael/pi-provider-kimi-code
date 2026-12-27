/**
 * Kimi Code Provider Extension
 *
 * Provides access to Kimi models via OAuth device code flow.
 * API endpoint: https://api.kimi.com/coding (Anthropic Messages compatible)
 *
 * Usage:
 *   pi -e ~/workshop/pi-provider-kimi-code
 *   # Then /login kimi-coding, or set KIMI_API_KEY=...
 *
 * Source layout:
 *   src/constants.ts  — module-level consts + env-driven configuration
 *   src/device.ts     — device id + kimi-cli-compatible request headers
 *   src/oauth.ts      — device flow, token refresh, kimi-cli reuse,
 *                       login/refresh handlers, stream-level auth refresh
 *   src/models.ts     — /v1/models discovery + extras-merging helpers
 *   src/payload.ts    — payload pipeline + file upload + transforms
 *   src/project-trust.ts — project config approval compatibility helpers
 *   src/stream.ts     — empty-response filter + streamSimpleKimi orchestrator
 */

import * as piAi from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import os from "node:os";

// pi-ai <=0.79 has no "./compat"
const piAiCompatModule = "@earendil-works/pi-ai/compat";

import {
  type KimiCodeConfig,
  type KimiCodeConfigPatch,
  KIMI_TOOL_NAMES,
  loadHomeKimiCodeConfig,
  loadKimiCodeConfig,
  loadKimiCodeConfigSources,
  loadProjectKimiCodeConfig,
  saveHomeKimiCodeConfig,
  saveProjectKimiCodeConfig,
  type KimiToolName,
} from "./src/config.ts";
import {
  KIMI_GLOBAL_FALLBACK_SOURCE_ID,
  KIMI_WIRE_PROTOCOLS,
  PROVIDER_ID,
  PROVIDER_VERSION,
  type KimiRegion,
  applyKimiRegionEnvBridge,
  getBaseUrl,
  getKimiApiType,
  setKimiRegionOverride,
} from "./src/constants.ts";
import {
  type KimiOAuthCredentials,
  type KimiOAuthExtras,
  buildKimiModelFromConfig,
  applyKimiOAuthExtrasToModel,
  KIMI_CODING_HIGHSPEED_MODEL_ID,
  KIMI_CODING_MODEL_ID,
  KIMI_K3_MODEL_ID,
  KIMI_MODEL_CATALOG_VERSION,
  discoverKimiModelMetadata,
  getKimiModelMetadata,
  hasKimiModelMetadata,
} from "./src/models.ts";
import {
  getKimiApiKey,
  loginKimiCode,
  refreshKimiAuthToken,
  refreshKimiCodeToken,
} from "./src/oauth.ts";
import { isKimiProjectConfigApproved } from "./src/project-trust.ts";
import {
  type KimiConfigScope,
  formatByteSize,
  formatRegionValue,
  formatScopeDescription,
  parseByteSizeInput,
} from "./src/settings-ui.ts";
import { KimiSettingsTuiComponent } from "./src/settings-tui.ts";
import { setStoreResolvedKimiConfig, streamSimpleKimi } from "./src/stream.ts";
import {
  fetchKimiUsageSnapshot,
  fetchKimiUserInfoSnapshot,
  getKimiUsageToken,
} from "./src/usage.ts";
import { buildMoonshotFetchTool, buildMoonshotSearchTool } from "./src/tools/moonshot.ts";
import { buildKimiDatasourceTool } from "./src/tools/datasource.ts";
interface KimiRuntimeState {
  cwd: string;
  config: KimiCodeConfig;
  fallbackSourceId: string;
  modelExtras: KimiOAuthExtras;
  projectTrusted: boolean;
  overrides?: KimiCodeConfigPatch;
}

function buildKimiTool(toolName: KimiToolName, config: KimiCodeConfig) {
  const opts = { defaultCollapsed: config.tools[toolName].default_collapsed };
  if (toolName === "moonshot_search") return buildMoonshotSearchTool(opts);
  if (toolName === "moonshot_fetch") return buildMoonshotFetchTool(opts);
  if (toolName === "kimi_datasource") return buildKimiDatasourceTool(opts);
  return undefined;
}

async function registerConfiguredMoonshotTools(
  pi: ExtensionAPI,
  config: KimiCodeConfig,
  options: { updateActiveTools: boolean },
): Promise<void> {
  for (const toolName of KIMI_TOOL_NAMES) {
    if (config.tools[toolName].enabled) {
      const tool = buildKimiTool(toolName, config);
      if (tool) pi.registerTool(tool);
    }
  }

  if (!options.updateActiveTools) return;

  const activeTools = new Set(pi.getActiveTools());
  for (const toolName of KIMI_TOOL_NAMES) {
    if (config.tools[toolName].enabled) {
      activeTools.add(toolName);
    } else {
      activeTools.delete(toolName);
    }
  }
  await (pi.setActiveTools([...activeTools]) as unknown as Promise<void> | void);
}

function reloadEffectiveKimiRuntimeConfig(
  state: KimiRuntimeState,
  cwd: string,
  projectTrusted: boolean,
): KimiCodeConfig {
  const config = loadKimiCodeConfig(
    { cwd, home: os.homedir(), includeProject: projectTrusted },
    state.overrides,
  );
  state.cwd = cwd;
  state.config = config;
  state.projectTrusted = projectTrusted;
  // Push the effective region (project/home JSON wins over the env capture;
  // env KIMI_CODE_REGION already sits in the merged config via the env layer)
  // and re-bridge pi core's OAuth host so /login follows settings changes
  // without a restart.
  setKimiRegionOverride(config.region);
  applyKimiRegionEnvBridge();
  setStoreResolvedKimiConfig({
    model: config.model,
    modelExtras: state.modelExtras,
    protocol: config.protocol,
    uploads: config.uploads,
  });
  return config;
}

async function applyEffectiveKimiRuntimeConfig(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
  cwd: string,
  options: { updateActiveTools: boolean; projectTrusted: boolean },
): Promise<KimiCodeConfig> {
  const config = reloadEffectiveKimiRuntimeConfig(state, cwd, options.projectTrusted);
  await registerConfiguredMoonshotTools(pi, config, options);
  return config;
}

async function refreshModelExtras(
  state: KimiRuntimeState,
  token = getKimiUsageToken(),
): Promise<boolean> {
  if (!token) return false;
  const extras = await discoverKimiModelMetadata(token, state.config.protocol, {
    refreshAccessToken: refreshKimiAuthToken,
  });
  if (Object.keys(extras).length === 0) return false;
  Object.assign(state.modelExtras, extras);
  return true;
}

// Discovery can lose a race with a concurrent OAuth refresh: the token it
// started with may already be dead by the time the request goes out. Retry
// once, but only when the stored token actually changed underneath us.
async function discoverModelExtras(state: KimiRuntimeState): Promise<boolean> {
  const token = getKimiUsageToken();
  if (await refreshModelExtras(state, token)) return true;
  const refreshedToken = getKimiUsageToken();
  if (!refreshedToken || refreshedToken === token) return false;
  return refreshModelExtras(state, refreshedToken);
}

async function refreshSettingsSnapshots(
  pi: ExtensionAPI,
  state: KimiRuntimeState,
): Promise<{
  usageSnapshot: Awaited<ReturnType<typeof fetchKimiUsageSnapshot>>;
  userInfoSnapshot: Awaited<ReturnType<typeof fetchKimiUserInfoSnapshot>>;
}> {
  const modelDiscoveryToken = getKimiUsageToken();
  const [usageSnapshot, userInfoSnapshot, initialModelsRefreshed] = await Promise.all([
    fetchKimiUsageSnapshot(),
    fetchKimiUserInfoSnapshot(),
    refreshModelExtras(state),
  ]);
  let modelsRefreshed = initialModelsRefreshed;
  const refreshedToken = getKimiUsageToken();
  if (!modelsRefreshed && refreshedToken && refreshedToken !== modelDiscoveryToken) {
    modelsRefreshed = await refreshModelExtras(state);
  }
  if (modelsRefreshed) {
    try {
      await registerKimiProvider(pi, state);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith(STALE_EXTENSION_RUNTIME_PREFIX)) throw error;
    }
  }
  return { usageSnapshot, userInfoSnapshot };
}

async function openSettingsMenu(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  state: KimiRuntimeState,
): Promise<void> {
  const projectTrusted = await isKimiProjectConfigApproved(ctx, ctx.cwd);
  const home = os.homedir();
  const homeDraft = loadHomeKimiCodeConfig(home);
  const drafts: Record<KimiConfigScope, KimiCodeConfig> = {
    project: projectTrusted ? loadProjectKimiCodeConfig(ctx.cwd) : homeDraft,
    home: homeDraft,
  };
  let scope: KimiConfigScope = projectTrusted ? "project" : "home";
  let dirty = false;

  const saveScope = async (targetScope: KimiConfigScope, config: KimiCodeConfig) => {
    saveScopeKimiCodeConfig(targetScope, ctx.cwd, config);
    await applyEffectiveKimiRuntimeConfig(pi, state, ctx.cwd, {
      updateActiveTools: true,
      projectTrusted: targetScope === "project" ? true : projectTrusted,
    });
    dirty = true;
  };

  if (typeof ctx.ui.custom === "function") {
    let sources = loadKimiCodeConfigSources({
      cwd: ctx.cwd,
      home,
      includeProject: projectTrusted,
    });
    let activeComponent: KimiSettingsTuiComponent | undefined;

    await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      activeComponent = new KimiSettingsTuiComponent({
        cwd: ctx.cwd,
        home,
        projectTrusted,
        initialScope: scope,
        drafts,
        getEffectiveConfig: () => state.config,
        getSources: () => sources,
        onSave: async (targetScope, config) => {
          await saveScope(targetScope, config);
          sources = loadKimiCodeConfigSources({
            cwd: ctx.cwd,
            home,
            includeProject: targetScope === "project" ? true : projectTrusted,
          });
        },
        onRefresh: async () => {
          const { usageSnapshot, userInfoSnapshot } = await refreshSettingsSnapshots(pi, state);
          return { account: userInfoSnapshot, usage: usageSnapshot };
        },
        onClose: () => done(undefined),
        theme,
        tui,
        keybindings,
      });
      return activeComponent as never;
    });

    await activeComponent?.waitForPendingSaves();
    activeComponent?.dispose();
    if (dirty) await ctx.reload();
    return;
  }

  const { usageSnapshot, userInfoSnapshot } = await refreshSettingsSnapshots(pi, state);
  const usage = usageSnapshot.summary;
  const account = userInfoSnapshot.summary;

  const toolLabel = (toolName: KimiToolName) => {
    if (toolName === "moonshot_search") return "Search tool";
    if (toolName === "moonshot_fetch") return "Fetch tool";
    return "Real-world data API";
  };

  const formatToolMenuValue = (toolName: KimiToolName) => {
    const tool = drafts[scope].tools[toolName];
    if (!tool.enabled) return "disabled";
    return tool.default_collapsed ? "enabled without preview" : "enabled with preview";
  };

  const save = async () => {
    try {
      await saveScope(scope, drafts[scope]);
    } catch (error: unknown) {
      ctx.ui.notify((error as Error).message, "error");
    }
  };

  for (;;) {
    const choices = [
      ...(projectTrusted ? [{ id: "scope", label: `Config scope: ${scope}` }] : []),
      ...KIMI_TOOL_NAMES.map((toolName) => ({
        id: toolName as string,
        label: `${toolLabel(toolName)}: ${formatToolMenuValue(toolName)}`,
      })),
      { id: "protocol", label: `Protocol: ${drafts[scope].protocol}` },
      { id: "region", label: `Region: ${formatRegionValue(drafts[scope].region)}` },
      {
        id: "thinkingKeep",
        label: `Keep thinking: ${drafts[scope].model.thinkingKeep ?? "default"}`,
      },
      {
        id: "uploadThreshold",
        label: `Upload threshold: ${formatByteSize(drafts[scope].uploads.thresholdBytes)}`,
      },
      { id: "done", label: "Done" },
    ];
    const scopeDescription = projectTrusted
      ? formatScopeDescription(scope, ctx.cwd)
      : `Project config disabled until the project is trusted; editing home config only (${formatScopeDescription("home", ctx.cwd)})`;
    const title = [
      `Kimi settings (provider v${PROVIDER_VERSION})`,
      `Account: ${account}`,
      usage,
      scopeDescription,
    ].join("\n");
    const selected = await ctx.ui.select(
      title,
      choices.map((choice) => choice.label),
    );
    const choice = choices.find((candidate) => candidate.label === selected);
    if (!choice || choice.id === "done") break;

    if (choice.id === "scope") {
      const selectedScope = await ctx.ui.select("Config scope", ["project", "home"]);
      if (selectedScope) scope = selectedScope as KimiConfigScope;
      continue;
    }

    if ((KIMI_TOOL_NAMES as readonly string[]).includes(choice.id)) {
      const toolName = choice.id as KimiToolName;
      const tool = drafts[scope].tools[toolName];
      for (;;) {
        const enabledOption = `Enabled: ${tool.enabled}`;
        const previewOption = `Show preview: ${!tool.default_collapsed}`;
        const setting = await ctx.ui.select(
          `${toolLabel(toolName)} (${toolName}): ${formatToolMenuValue(toolName)}`,
          [enabledOption, previewOption, "Back"],
        );
        if (setting === enabledOption) {
          tool.enabled = !tool.enabled;
          await save();
        } else if (setting === previewOption) {
          tool.default_collapsed = !tool.default_collapsed;
          await save();
        } else {
          break;
        }
      }
      continue;
    }

    if (choice.id === "protocol") {
      const protocol = await ctx.ui.select("API protocol", ["openai", "anthropic", "responses"]);
      if (protocol === undefined) continue;
      drafts[scope].protocol = protocol as KimiCodeConfig["protocol"];
      await save();
      continue;
    }

    if (choice.id === "region") {
      const region = await ctx.ui.select("Managed deployment region", [
        "auto",
        "mainland-cn",
        "global",
      ]);
      if (region === undefined) continue;
      drafts[scope].region = region === "auto" ? null : (region as KimiRegion);
      await save();
      continue;
    }

    if (choice.id === "thinkingKeep") {
      const thinkingKeep = await ctx.ui.select("Reasoning history to retain", [
        "default",
        "all",
        "last",
        "none",
      ]);
      if (thinkingKeep === undefined) continue;
      drafts[scope].model.thinkingKeep =
        thinkingKeep === "default"
          ? null
          : (thinkingKeep as KimiCodeConfig["model"]["thinkingKeep"]);
      await save();
      continue;
    }

    const currentThreshold = formatByteSize(drafts[scope].uploads.thresholdBytes);
    const value = await ctx.ui.input(
      `Upload threshold (B, KiB, MiB, or GiB; current: ${currentThreshold})`,
      currentThreshold,
    );
    if (value === undefined || !value.trim()) continue;
    const bytes = parseByteSizeInput(value);
    if (bytes === undefined || bytes <= 0) {
      ctx.ui.notify("Upload threshold must be a positive size, for example 2 MiB", "error");
      continue;
    }
    drafts[scope].uploads.thresholdBytes = bytes;
    await save();
  }

  if (dirty) await ctx.reload();
}

function saveScopeKimiCodeConfig(
  scope: KimiConfigScope,
  cwd: string,
  config: KimiCodeConfig,
): void {
  if (scope === "project") {
    saveProjectKimiCodeConfig(cwd, config);
  } else {
    saveHomeKimiCodeConfig(os.homedir(), config);
  }
}

function filterAvailableKimiModels<T extends { id: string }>(
  models: T[],
  extras: KimiOAuthExtras,
): T[] {
  const available =
    extras.modelCatalogVersion === KIMI_MODEL_CATALOG_VERSION && extras.modelCatalog
      ? new Set(Object.keys(extras.modelCatalog))
      : null;
  return models.filter((model) => !available || available.has(model.id));
}

function catalogModelIds(extras: KimiOAuthExtras): string[] {
  if (extras.modelCatalogVersion === KIMI_MODEL_CATALOG_VERSION && extras.modelCatalog) {
    return Object.keys(extras.modelCatalog);
  }
  return [KIMI_CODING_MODEL_ID, KIMI_CODING_HIGHSPEED_MODEL_ID, KIMI_K3_MODEL_ID];
}

function buildKimiCatalogModels(state: KimiRuntimeState) {
  return catalogModelIds(state.modelExtras).map((modelId) =>
    applyKimiOAuthExtrasToModel(
      buildKimiModelFromConfig(state.config.model, modelId),
      getKimiModelMetadata(state.modelExtras, modelId),
      state.config.model.reasoningMap,
    ),
  );
}

// Node reports a missing subpath export (pi-ai <=0.79) and a missing package
// with these codes. All mean "this pi-ai has no compat layer", which is an
// expected configuration rather than a failure worth reporting: the fallback
// simply does not exist there.
//
// MODULE_NOT_FOUND (the CJS code, without the ERR_ prefix) covers pi's jiti
// extension loader on old pi versions: it aliases the bare "@earendil-works/pi-ai"
// specifier straight to dist/index.js, so the "/compat" subpath degrades into
// the bogus file path "dist/index.js/compat" and fails legacy CJS resolution
// instead of exports-map resolution.
const MODULE_UNAVAILABLE_CODES = new Set([
  "ERR_MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "MODULE_NOT_FOUND",
]);

// Every api id this extension can hand out, not only the one for the currently
// configured protocol: sessions persist the api id that was current when the
// model was resolved, so a session created before a protocol switch still
// carries the other id and would keep crashing. streamSimpleKimi routes on the
// model's wireProtocol / the resolved runtime config and never on model.api, so
// all three ids dispatch identically.
const KIMI_FALLBACK_APIS = KIMI_WIRE_PROTOCOLS.map((protocol) => getKimiApiType(protocol));

export type PiAiApiRegistry = {
  registerApiProvider: (
    provider: {
      api: string;
      stream: typeof streamSimpleKimi;
      streamSimple: typeof streamSimpleKimi;
    },
    sourceId: string,
  ) => void;
  unregisterApiProviders: (sourceId: string) => void;
  getApiProvider: (api: string) => unknown;
};

type OmpCustomApiRegistry = {
  registerCustomApi: (
    api: string,
    streamSimple: typeof streamSimpleKimi,
    sourceId?: string,
    stream?: typeof streamSimpleKimi,
  ) => void;
  unregisterCustomApis: (sourceId: string) => void;
  getCustomApi: (api: string) => unknown;
};

// Upstream pi-ai >=0.80.8 exposes registerApiProvider/getApiProvider/
// unregisterApiProviders on "./compat" (and on the aliased root in pi's
// extension loader). Oh My Pi 19+ remaps "./compat" to its root pi-ai shim,
// which exposes registerCustomApi/getCustomApi/unregisterCustomApis instead.
// Validate and adapt whichever surface is present so neither host throws on
// missing methods or drops cross-protocol session fallback registrations.
export function adaptPiAiApiRegistry(mod: unknown): PiAiApiRegistry | null {
  if (!mod || typeof mod !== "object") return null;
  const piRegistry = mod as Partial<PiAiApiRegistry>;
  if (
    typeof piRegistry.getApiProvider === "function" &&
    typeof piRegistry.registerApiProvider === "function" &&
    typeof piRegistry.unregisterApiProviders === "function"
  ) {
    return piRegistry as PiAiApiRegistry;
  }
  const ompRegistry = mod as Partial<OmpCustomApiRegistry>;
  if (
    typeof ompRegistry.getCustomApi === "function" &&
    typeof ompRegistry.registerCustomApi === "function" &&
    typeof ompRegistry.unregisterCustomApis === "function"
  ) {
    return {
      getApiProvider: (api) => ompRegistry.getCustomApi!(api),
      registerApiProvider: (provider, sourceId) =>
        ompRegistry.registerCustomApi!(
          provider.api,
          provider.streamSimple,
          sourceId,
          provider.stream,
        ),
      unregisterApiProviders: (sourceId) => ompRegistry.unregisterCustomApis!(sourceId),
    };
  }
  return null;
}

async function loadPiAiApiRegistry(action: string): Promise<PiAiApiRegistry | null> {
  const rootRegistry = adaptPiAiApiRegistry(piAi);
  if (rootRegistry) return rootRegistry;
  try {
    return adaptPiAiApiRegistry(await import(piAiCompatModule));
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (typeof code === "string" && MODULE_UNAVAILABLE_CODES.has(code)) return null;
    console.error(
      `[pi-provider-kimi-code] failed to ${action} the global api fallback:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

let nextFallbackSourceId = 0;
const liveFallbackSources = new Set<string>();

function createKimiGlobalFallbackSourceId(): string {
  nextFallbackSourceId += 1;
  return `${KIMI_GLOBAL_FALLBACK_SOURCE_ID}:${nextFallbackSourceId}`;
}

async function registerKimiGlobalApiFallback(sourceId: string): Promise<void> {
  if (!liveFallbackSources.has(sourceId)) return;
  const registry = await loadPiAiApiRegistry("register");
  if (!registry) return;
  for (const api of KIMI_FALLBACK_APIS) {
    // Never displace an entry someone else owns: this is a shared,
    // process-wide table and the fallback only exists to fill a hole, not to
    // win a conflict. pi-ai installs its own builtins under the same rule.
    if (registry.getApiProvider(api)) continue;
    registry.registerApiProvider(
      { api, stream: streamSimpleKimi, streamSimple: streamSimpleKimi },
      sourceId,
    );
  }
}

// The registry outlives each session. Remove only the entries owned by the
// retiring runtime, then hand any holes to another live runtime.
async function unregisterKimiGlobalApiFallback(sourceId: string): Promise<void> {
  if (!liveFallbackSources.delete(sourceId)) return;
  const registry = await loadPiAiApiRegistry("unregister");
  if (!registry) return;
  registry.unregisterApiProviders(sourceId);
  const successor = liveFallbackSources.values().next().value;
  if (successor) await registerKimiGlobalApiFallback(successor);
}

async function registerKimiProvider(pi: ExtensionAPI, state: KimiRuntimeState): Promise<void> {
  await registerKimiGlobalApiFallback(state.fallbackSourceId);
  pi.registerProvider(PROVIDER_ID, {
    baseUrl: getBaseUrl(state.config.protocol),
    apiKey: "$KIMI_API_KEY",
    api: getKimiApiType(state.config.protocol),
    streamSimple: streamSimpleKimi,

    models: filterAvailableKimiModels(buildKimiCatalogModels(state), state.modelExtras),

    oauth: {
      name: "Kimi Code (OAuth)",
      login: async (callbacks) => {
        const credentials = await loginKimiCode(callbacks);
        return credentials;
      },
      refreshToken: async (credentials) => {
        const refreshed = await refreshKimiCodeToken(credentials);
        return refreshed;
      },
      getApiKey: getKimiApiKey,
      // Reflect server-side model identity on the registered model after login
      // / refresh. We never rewrite the model id (pi-side `/model` selections
      // and persisted sessions reference it); only the human-facing name, the
      // context window, and an out-of-band `wireModelId` carried into the
      // request payload by streamSimpleKimi.
      modifyModels: (models, cred) => {
        const extras = cred as KimiOAuthCredentials;
        // Retain previously discovered extras when this credential carries
        // none (legacy format or failed discovery): applying empty metadata
        // would strip thinking levels the startup discovery already found.
        if (hasKimiModelMetadata(extras)) state.modelExtras = extras;
        reloadEffectiveKimiRuntimeConfig(state, state.cwd, state.projectTrusted);
        const available =
          extras.modelCatalogVersion === KIMI_MODEL_CATALOG_VERSION && extras.modelCatalog
            ? new Set(Object.keys(extras.modelCatalog))
            : null;
        if (!available) {
          return [
            ...models.filter((model) => model.provider !== PROVIDER_ID),
            ...models
              .filter((model) => model.provider === PROVIDER_ID)
              .map((model) => {
                const metadata = getKimiModelMetadata(extras, model.id);
                if (!hasKimiModelMetadata(metadata)) return model;
                return applyKimiOAuthExtrasToModel(
                  model,
                  metadata,
                  state.config.model.reasoningMap,
                );
              }),
          ];
        }
        const catalogModels = catalogModelIds(extras).map((modelId) => {
          const existing = models.find(
            (model) => model.provider === PROVIDER_ID && model.id === modelId,
          );
          return applyKimiOAuthExtrasToModel(
            existing ?? {
              ...buildKimiModelFromConfig(state.config.model, modelId),
              api: getKimiApiType(state.config.protocol),
              provider: PROVIDER_ID,
              baseUrl: getBaseUrl(state.config.protocol),
            },
            getKimiModelMetadata(extras, modelId),
            state.config.model.reasoningMap,
          );
        });
        let insertedCatalog = false;
        return models.flatMap((model) => {
          if (model.provider !== PROVIDER_ID) return [model];
          if (insertedCatalog) return [];
          insertedCatalog = true;
          return catalogModels;
        });
      },
    },
  });
}

// What pi throws from any `pi` method once the extension runtime behind it has
// been retired, which is what a /reload does. Same wording on every version
// this extension supports (0.78.1 through 0.83.0); if it ever changes, the
// worst case is that a reload race gets logged instead of ignored.
const STALE_EXTENSION_RUNTIME_PREFIX = "This extension ctx is stale";

let pendingModelDiscovery: Promise<void> = Promise.resolve();

/**
 * Resolves once the discovery started by the most recent extension load has
 * settled. Nothing in the runtime waits for it; it exists so tests can observe
 * the deferred registration without polling.
 */
export function kimiModelDiscoverySettled(): Promise<void> {
  return pendingModelDiscovery;
}

// pi's extension loader awaits this factory before it builds the session, and
// the TUI only draws its first frame after that returns, so a network round
// trip here is a stall the user sees on every launch and every /reload. The
// stored OAuth credential already carries the last known catalog (pi replays it
// through oauth.modifyModels), so register what the config describes right away
// and fold the fresh metadata in when it lands.
function startModelDiscovery(pi: ExtensionAPI, state: KimiRuntimeState): void {
  pendingModelDiscovery = discoverModelExtras(state)
    .then((discovered) => {
      if (!discovered) return;
      reloadEffectiveKimiRuntimeConfig(state, state.cwd, state.projectTrusted);
      return registerKimiProvider(pi, state);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      // A /reload retires this extension runtime while discovery may still be
      // in flight, and registering against a retired runtime throws. The
      // reloaded factory runs its own discovery, so there is nothing to redo.
      if (message.startsWith(STALE_EXTENSION_RUNTIME_PREFIX)) return;
      // Anything else used to surface as an extension load failure, back when
      // this ran inside the factory. Deferring it must not make it invisible:
      // the provider stays registered with the metadata it already had, and
      // the user needs to know why it stopped refreshing.
      console.error("[kimi-coding] deferred model discovery failed:", message);
    });
}

export function KimiCode(overrides?: KimiCodeConfigPatch): ExtensionFactory {
  return async (pi: ExtensionAPI) => {
    // Region handling (setKimiRegionOverride + the OAuth host bridge) happens
    // in reloadEffectiveKimiRuntimeConfig, which runs just below and on every
    // /kimi-settings save.
    const cwd = process.cwd();
    const config = loadKimiCodeConfig(
      { cwd, home: os.homedir(), includeProject: false },
      overrides,
    );
    const state: KimiRuntimeState = {
      cwd,
      config,
      fallbackSourceId: createKimiGlobalFallbackSourceId(),
      modelExtras: {},
      projectTrusted: false,
      overrides,
    };
    reloadEffectiveKimiRuntimeConfig(state, cwd, false);
    liveFallbackSources.add(state.fallbackSourceId);
    try {
      await registerKimiProvider(pi, state);
    } catch (error) {
      liveFallbackSources.delete(state.fallbackSourceId);
      throw error;
    }

    await registerConfiguredMoonshotTools(pi, state.config, { updateActiveTools: false });

    pi.on("session_start", async (_event, ctx) => {
      const projectTrusted = await isKimiProjectConfigApproved(ctx, ctx.cwd);
      await applyEffectiveKimiRuntimeConfig(pi, state, ctx.cwd, {
        updateActiveTools: true,
        projectTrusted,
      });
      await registerKimiProvider(pi, state);
    });

    pi.on("session_shutdown", async () => {
      await unregisterKimiGlobalApiFallback(state.fallbackSourceId);
    });

    pi.registerCommand("kimi-settings", {
      description: "Show Kimi usage and configure optional Kimi tools",
      handler: async (_args, ctx) => {
        if (ctx.mode !== "tui") {
          ctx.ui.notify("/kimi-settings requires TUI mode", "error");
          return;
        }
        await openSettingsMenu(pi, ctx, state);
      },
    });

    startModelDiscovery(pi, state);
  };
}

export default KimiCode();
