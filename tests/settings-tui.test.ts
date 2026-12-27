import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";

import {
  DEFAULT_KIMI_CODE_CONFIG,
  type KimiCodeConfig,
  type KimiCodeConfigSources,
} from "../src/config.ts";
import {
  KimiSettingsTuiComponent,
  type KimiSettingsTuiOptions,
  type KimiTuiTheme,
} from "../src/settings-tui.ts";
import { parseUsageData, parseUsageSummary, formatKimiUserInfo } from "../src/usage.ts";

const plainTheme: KimiTuiTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
  inverse: (text) => `[${text}]`,
};

const ansiTheme: KimiTuiTheme = {
  fg: (color, text) => {
    const code =
      color === "accent"
        ? "36"
        : color === "success"
          ? "32"
          : color === "warning"
            ? "33"
            : color === "error"
              ? "31"
              : color === "muted"
                ? "90"
                : color === "dim"
                  ? "2"
                  : color === "border"
                    ? "90"
                    : "39";
    return `\x1b[${code}m${text}\x1b[0m`;
  },
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
  inverse: (text) => `\x1b[7m${text}\x1b[27m`,
};

function makeConfig(overrides: Partial<KimiCodeConfig> = {}): KimiCodeConfig {
  return {
    ...DEFAULT_KIMI_CODE_CONFIG,
    ...overrides,
    model: { ...DEFAULT_KIMI_CODE_CONFIG.model, ...overrides.model },
    tools: {
      moonshot_search: { ...DEFAULT_KIMI_CODE_CONFIG.tools.moonshot_search },
      moonshot_fetch: { ...DEFAULT_KIMI_CODE_CONFIG.tools.moonshot_fetch },
      kimi_datasource: { ...DEFAULT_KIMI_CODE_CONFIG.tools.kimi_datasource },
      ...overrides.tools,
    },
    uploads: { ...DEFAULT_KIMI_CODE_CONFIG.uploads, ...overrides.uploads },
  };
}

function makeSources(overrides: Partial<KimiCodeConfigSources> = {}): KimiCodeConfigSources {
  return {
    model: {
      contextWindow: "default",
      maxTokens: "default",
      input: "default",
      reasoning: "default",
      reasoningMap: "default",
      thinkingKeep: "default",
      generation: {
        temperature: "default",
        topP: "default",
        maxCompletionTokens: "default",
      },
    },
    tools: {
      moonshot_search: { enabled: "default", default_collapsed: "default" },
      moonshot_fetch: { enabled: "default", default_collapsed: "default" },
      kimi_datasource: { enabled: "default", default_collapsed: "default" },
    },
    uploads: { thresholdBytes: "default" },
    protocol: "default",
    region: "default",
    ...overrides,
  };
}

const SAMPLE_USAGE_PAYLOAD = {
  usages: {
    limit_5h: { used_ratio: 0.32, reset_time: "2026-05-18T08:15:00Z" },
    limit_7d: { used_ratio: 0.74, reset_time: "2026-05-22T00:00:00Z" },
    limit_month_total: { used_ratio: 0.92, reset_time: "2026-06-01T00:00:00Z" },
    limit_month_code: { used_ratio: 0.4 },
  },
  boosterWallet: {
    balance: { type: "BOOSTER", amount: "20000000000", amountLeft: "18800000000" },
    monthlyChargeLimitEnabled: true,
    monthlyChargeLimit: { currency: "USD", priceInCents: "2000" },
    monthlyUsed: { currency: "USD", priceInCents: "120" },
  },
};

const SAMPLE_USER = {
  userId: "u_1",
  nickname: "alice",
  userLevel: 20,
  userLevelName: "Plus",
  email: "alice@example.com",
  goodsVersion: 2,
};

function createHarness(overrides: Partial<KimiSettingsTuiOptions> = {}) {
  let renderCount = 0;
  let closed = false;
  let refreshCalls = 0;
  const saves: Array<{ scope: string; config: KimiCodeConfig }> = [];
  const projectDraft = makeConfig();
  const homeDraft = makeConfig();
  const effective = makeConfig();
  const sources = makeSources();

  let resolveRefresh:
    | ((value: {
        account: { summary: string; info?: typeof SAMPLE_USER; error?: string };
        usage: {
          summary: string;
          data?: NonNullable<ReturnType<typeof parseUsageData>>;
          error?: string;
        };
      }) => void)
    | undefined;

  const opts: KimiSettingsTuiOptions = {
    cwd: "/tmp/project",
    home: "/tmp/home",
    projectTrusted: true,
    initialScope: "project",
    drafts: { project: projectDraft, home: homeDraft },
    getEffectiveConfig: () => effective,
    getSources: () => sources,
    getEnvRegion: () => "mainland-cn",
    onSave: (scope, config) => {
      saves.push({ scope, config });
    },
    onRefresh: () => {
      refreshCalls += 1;
      return new Promise((resolve) => {
        resolveRefresh = resolve;
      });
    },
    onClose: () => {
      closed = true;
    },
    theme: plainTheme,
    tui: {
      requestRender: () => {
        renderCount += 1;
      },
    },
    enableSpinner: false,
    ...overrides,
  };

  const component = new KimiSettingsTuiComponent(opts);
  const finishRefresh = (
    payload: unknown = SAMPLE_USAGE_PAYLOAD,
    user: typeof SAMPLE_USER | undefined = SAMPLE_USER,
  ) => {
    const data = parseUsageData(payload, {
      now: new Date("2026-05-18T04:00:00Z"),
      timeZone: "Asia/Shanghai",
    });
    const summary = parseUsageSummary(payload, {
      now: new Date("2026-05-18T04:00:00Z"),
      timeZone: "Asia/Shanghai",
    });
    resolveRefresh?.({
      account: user
        ? { summary: formatKimiUserInfo(user), info: user }
        : { summary: "Account: missing credentials", error: "missing credentials" },
      usage: data ? { summary, data } : { summary, error: "unavailable" },
    });
  };

  return {
    component,
    finishRefresh,
    saves,
    drafts: opts.drafts,
    get renderCount() {
      return renderCount;
    },
    get closed() {
      return closed;
    },
    get refreshCalls() {
      return refreshCalls;
    },
  };
}

describe("KimiSettingsTuiComponent", () => {
  it("opens immediately with loading state and updates once async refresh completes", async () => {
    const h = createHarness();

    const loadingOutput = h.component.render(100).join("\n");
    assert.match(loadingOutput, /Kimi Code Settings/);
    assert.match(loadingOutput, /Loading…/);
    assert.match(loadingOutput, /Loading usage…/);
    assert.match(loadingOutput, /\[● project\]/);

    h.finishRefresh();
    await new Promise((r) => setImmediate(r));

    const loadedOutput = h.component.render(100).join("\n");
    assert.match(loadedOutput, /alice · Plus \(Lv 20, v2\) · alice@example\.com/);
    assert.match(loadedOutput, /5h limit/);
    assert.match(loadedOutput, /32%/);
    assert.match(loadedOutput, /Weekly limit/);
    assert.match(loadedOutput, /74%/);
    assert.match(loadedOutput, /Monthly limit/);
    assert.match(loadedOutput, /92%/);
    assert.match(loadedOutput, /kimi 52% · code 40%/);
    assert.match(loadedOutput, /Extra Usage/);
    assert.match(loadedOutput, /\$1\.20 \/ \$20\.00 · Balance \$188\.00/);
    assert.ok(h.renderCount > 0);
    h.component.dispose();
  });

  it("never exceeds viewport visibleWidth across narrow and wide terminals with ANSI colors", async () => {
    const h = createHarness({ theme: ansiTheme });
    h.finishRefresh();
    await new Promise((r) => setImmediate(r));

    for (const width of [20, 40, 60, 80, 100, 120, 160]) {
      const lines = h.component.render(width);
      assert.ok(lines.length > 0, `expected rendered lines for width ${width}`);
      for (const [index, line] of lines.entries()) {
        const w = visibleWidth(line);
        assert.ok(
          w <= width,
          `line ${index} exceeded width ${width} (got ${w}): ${JSON.stringify(line)}`,
        );
      }
    }
    h.component.dispose();
  });

  it("cycles tool states, toggles preview with p, and cycles protocol/region/thinking", async () => {
    const h = createHarness();
    h.finishRefresh();
    await new Promise((r) => setImmediate(r));

    // Row 0: Search tool (starts disabled) -> Space -> enabled (preview hidden) -> Space -> enabled (preview shown) -> p -> hidden
    h.component.handleInput(" ");
    assert.equal(h.drafts.project.tools.moonshot_search.enabled, true);
    assert.equal(h.drafts.project.tools.moonshot_search.default_collapsed, true);

    h.component.handleInput(" ");
    assert.equal(h.drafts.project.tools.moonshot_search.enabled, true);
    assert.equal(h.drafts.project.tools.moonshot_search.default_collapsed, false);

    h.component.handleInput("p");
    assert.equal(h.drafts.project.tools.moonshot_search.default_collapsed, true);

    // Move down 3 times to Protocol (row 3)
    h.component.handleInput("j");
    h.component.handleInput("j");
    h.component.handleInput("j");
    h.component.handleInput("\x1b[C"); // right -> anthropic
    assert.equal(h.drafts.project.protocol, "anthropic");
    h.component.handleInput("\x1b[D"); // left -> openai
    assert.equal(h.drafts.project.protocol, "openai");

    // Move down to Region (row 4)
    h.component.handleInput("j");
    h.component.handleInput(" "); // auto -> mainland-cn
    assert.equal(h.drafts.project.region, "mainland-cn");
    h.component.handleInput(" "); // mainland-cn -> global
    assert.equal(h.drafts.project.region, "global");

    // Move down to Keep thinking (row 5)
    h.component.handleInput("j");
    h.component.handleInput(" "); // all -> last
    assert.equal(h.drafts.project.model.thinkingKeep, "last");

    await h.component.waitForPendingSaves();
    assert.equal(h.saves.length, 8);
    h.component.dispose();
  });

  it("supports inline editing and preset stepping for upload threshold", async () => {
    const h = createHarness();
    h.finishRefresh();
    await new Promise((r) => setImmediate(r));

    // Navigate up once to wrap to last row (Upload threshold)
    h.component.handleInput("\x1b[A");

    // Right arrow steps from 1 MiB to 2 MiB
    h.component.handleInput("\x1b[C");
    assert.equal(h.drafts.project.uploads.thresholdBytes, 2 * 1024 ** 2);

    // Enter starts inline edit mode
    h.component.handleInput("\r");
    const editView = h.component.render(100).join("\n");
    assert.match(editView, /Enter save · Esc cancel edit/);

    // Clear with Ctrl+U and type invalid value
    h.component.handleInput("\x15");
    h.component.handleInput("nope");
    h.component.handleInput("\r");
    assert.match(h.component.render(100).join("\n"), /must be a positive size/);
    assert.equal(h.closed, false);

    // Clear and enter valid value
    h.component.handleInput("\x15");
    h.component.handleInput("512 KiB");
    h.component.handleInput("\r");
    assert.equal(h.drafts.project.uploads.thresholdBytes, 512 * 1024);

    // Re-enter edit and press Esc: exits edit mode without closing settings
    h.component.handleInput("\r");
    h.component.handleInput("\x1b");
    assert.equal(h.closed, false);

    // Esc in normal mode closes settings
    h.component.handleInput("\x1b");
    assert.equal(h.closed, true);

    await h.component.waitForPendingSaves();
    h.component.dispose();
  });

  it("switches scopes via Tab and mouse click, and warns when overridden by env", async () => {
    const effective = makeConfig({ protocol: "anthropic" });
    const sources = makeSources({ protocol: "env" });
    const h = createHarness({
      getEffectiveConfig: () => effective,
      getSources: () => sources,
    });
    h.finishRefresh();
    await new Promise((r) => setImmediate(r));

    // Tab switches project -> home
    h.component.handleInput("\t");
    let rendered = h.component.render(100);
    assert.match(rendered.join("\n"), /\[● home\]/);

    // Move to Protocol row and verify override warning in footer
    h.component.handleInput("j");
    h.component.handleInput("j");
    h.component.handleInput("j");
    rendered = h.component.render(100);
    assert.match(rendered.join("\n"), /Active value is overridden by env: anthropic/);

    // Trigger refresh with 'r'
    assert.equal(h.refreshCalls, 1);
    h.component.handleInput("r");
    assert.equal(h.refreshCalls, 2);

    // Mouse click on a row selects & toggles it
    const searchRowY = rendered.findIndex((line) => line.includes("Search tool"));
    assert.ok(searchRowY > 0);
    h.component.handleMouse({ type: "press", button: "left", x: 5, y: searchRowY });
    h.component.handleMouse({ type: "click", button: "left", x: 5, y: searchRowY });
    assert.equal(h.drafts.home.tools.moonshot_search.enabled, true);

    await h.component.waitForPendingSaves();
    h.component.dispose();
  });

  it("locks scope to home when project is untrusted", async () => {
    const h = createHarness({ projectTrusted: false, initialScope: "home" });
    h.finishRefresh();
    await new Promise((r) => setImmediate(r));

    const output = h.component.render(100).join("\n");
    assert.match(output, /\[home only\]/);
    assert.match(output, /Project config disabled until trusted/);
    assert.doesNotMatch(output, /Tab scope/);

    // Tab is a no-op
    h.component.handleInput("\t");
    assert.match(h.component.render(100).join("\n"), /\[home only\]/);
    h.component.dispose();
  });
});
