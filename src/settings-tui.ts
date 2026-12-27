import os from "node:os";
import { relative } from "node:path";

import {
  type KimiCodeConfig,
  type KimiCodeConfigSources,
  type KimiConfigSource,
  KIMI_TOOL_NAMES,
  type KimiToolName,
  getGlobalKimiCodeConfigPath,
  getProjectKimiCodeConfigPath,
} from "./config.ts";
import {
  ENV_KIMI_CODE_REGION,
  KIMI_WIRE_PROTOCOLS,
  PROVIDER_VERSION,
  type KimiRegion,
} from "./constants.ts";
import {
  type KimiConfigScope,
  formatByteSize,
  homeRelative,
  parseByteSizeInput,
} from "./settings-ui.ts";
import { truncateToWidth, visibleTextWidth } from "./text-width.ts";
import type {
  KimiExtraUsageData,
  KimiUsageData,
  KimiUsageQuotaItem,
  KimiUsageSnapshot,
  KimiUserInfo,
  KimiUserInfoSnapshot,
} from "./usage.ts";

export interface KimiTuiTheme {
  fg(color: string, text: string): string;
  bg?(color: string, text: string): string;
  bold(text: string): string;
  inverse?(text: string): string;
}

export interface KimiTuiKeybindings {
  matches(data: string, keybinding: string): boolean;
}

export interface KimiTuiHost {
  requestRender(): void;
}

export interface KimiTuiMouseEvent {
  type: "press" | "release" | "move" | "drag" | "click" | "wheel";
  button: "left" | "middle" | "right" | "none";
  x: number;
  y: number;
  wheelDelta?: number;
}

export interface KimiTuiMouseEventResult {
  handled?: boolean;
  focus?: boolean;
  render?: boolean;
}

export interface KimiTuiComponent {
  capturesViewportInput?: boolean;
  render(width: number): string[];
  handleInput(data: string): void;
  handleMouse?(event: KimiTuiMouseEvent): KimiTuiMouseEventResult | undefined;
  invalidate(): void;
  dispose?(): void;
}

export type KimiSettingsRowId =
  | KimiToolName
  | "protocol"
  | "region"
  | "thinkingKeep"
  | "uploadThreshold";

export interface KimiSettingsSnapshotState {
  loading: boolean;
  refreshing: boolean;
  account?: KimiUserInfoSnapshot;
  usage?: KimiUsageSnapshot;
}

export interface KimiSettingsTuiOptions {
  cwd: string;
  home?: string;
  projectTrusted: boolean;
  initialScope: KimiConfigScope;
  drafts: Record<KimiConfigScope, KimiCodeConfig>;
  getEffectiveConfig: () => KimiCodeConfig;
  getSources: () => KimiCodeConfigSources;
  getEnvRegion?: () => KimiRegion;
  onSave: (scope: KimiConfigScope, config: KimiCodeConfig) => Promise<void> | void;
  onRefresh: () => Promise<{
    account: KimiUserInfoSnapshot;
    usage: KimiUsageSnapshot;
  }>;
  onClose: () => void;
  theme: KimiTuiTheme;
  tui: KimiTuiHost;
  keybindings?: KimiTuiKeybindings;
  enableSpinner?: boolean;
}

interface RowDefinition {
  id: KimiSettingsRowId;
  section: "Tools" | "Connection & Model";
  label: string;
  description: string;
}

const SETTINGS_ROWS: readonly RowDefinition[] = [
  {
    id: "moonshot_search",
    section: "Tools",
    label: "Search tool",
    description: "moonshot_search: web search via Moonshot API (p toggles result preview).",
  },
  {
    id: "moonshot_fetch",
    section: "Tools",
    label: "Fetch tool",
    description: "moonshot_fetch: fetch & extract web pages (p toggles result preview).",
  },
  {
    id: "kimi_datasource",
    section: "Tools",
    label: "Real-world data API",
    description: "kimi_datasource: finance, weather & entity data (p toggles preview).",
  },
  {
    id: "protocol",
    section: "Connection & Model",
    label: "Protocol",
    description: "Wire API protocol for Kimi requests (openai, anthropic, responses).",
  },
  {
    id: "region",
    section: "Connection & Model",
    label: "Region",
    description: "Managed API & OAuth region ('auto' uses KIMI_CODE_REGION or mainland-cn).",
  },
  {
    id: "thinkingKeep",
    section: "Connection & Model",
    label: "Keep thinking",
    description: "Reasoning history retained across turns (default, all, last, none).",
  },
  {
    id: "uploadThreshold",
    section: "Connection & Model",
    label: "Upload threshold",
    description: "Text files larger than this use Files API (Enter to edit, ←→ presets).",
  },
];

const REGION_VALUES: ReadonlyArray<KimiRegion | null> = [null, "mainland-cn", "global"];
const THINKING_KEEP_VALUES: ReadonlyArray<KimiCodeConfig["model"]["thinkingKeep"]> = [
  null,
  "all",
  "last",
  "none",
];
const UPLOAD_PRESET_BYTES: readonly number[] = [
  256 * 1024,
  512 * 1024,
  1024 ** 2,
  2 * 1024 ** 2,
  5 * 1024 ** 2,
  10 * 1024 ** 2,
];

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const SPINNER_INTERVAL_MS = 120;

const LEFT_PAD = "  ";

function isToolRowId(id: KimiSettingsRowId): id is KimiToolName {
  return (KIMI_TOOL_NAMES as readonly string[]).includes(id);
}

function partialBlock(fraction: number): string {
  if (fraction < 0.125) return "";
  if (fraction < 0.25) return "▏";
  if (fraction < 0.375) return "▎";
  if (fraction < 0.5) return "▍";
  if (fraction < 0.625) return "▌";
  if (fraction < 0.75) return "▋";
  if (fraction < 0.875) return "▊";
  return "▉";
}

function quotaColor(percent: number): "error" | "warning" | "success" {
  if (percent >= 90) return "error";
  if (percent >= 70) return "warning";
  return "success";
}

function renderProgressBar(
  ratio: number,
  percent: number,
  barWidth: number,
  theme: KimiTuiTheme,
): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const scaled = clamped * barWidth;
  const filled = Math.floor(scaled);
  const partial = filled < barWidth ? partialBlock(scaled - filled) : "";
  const empty = Math.max(0, barWidth - filled - (partial ? 1 : 0));
  const filledStr = `${"█".repeat(filled)}${partial}`;
  const emptyStr = "░".repeat(empty);
  const color = quotaColor(percent);
  return `${filledStr ? theme.fg(color, filledStr) : ""}${emptyStr ? theme.fg("dim", emptyStr) : ""}`;
}

function padRight(text: string, targetWidth: number): string {
  const currentWidth = visibleTextWidth(text);
  if (currentWidth >= targetWidth) return text;
  return `${text}${" ".repeat(targetWidth - currentWidth)}`;
}

function padLeft(text: string, targetWidth: number): string {
  const currentWidth = visibleTextWidth(text);
  if (currentWidth >= targetWidth) return text;
  return `${" ".repeat(targetWidth - currentWidth)}${text}`;
}

function joinLeftRight(left: string, right: string, width: number, minGap = 2): string {
  if (!right) return truncateToWidth(left, width);
  const leftW = visibleTextWidth(left);
  const rightW = visibleTextWidth(right);
  if (leftW + minGap + rightW <= width) {
    return `${left}${" ".repeat(width - leftW - rightW)}${right}`;
  }
  const availableLeft = width - rightW - minGap;
  if (availableLeft >= 12) {
    const truncatedLeft = truncateToWidth(left, availableLeft);
    const actualLeftW = visibleTextWidth(truncatedLeft);
    return `${truncatedLeft}${" ".repeat(Math.max(1, width - actualLeftW - rightW))}${right}`;
  }
  return truncateToWidth(left, width);
}

function formatConfigDisplayPath(scope: KimiConfigScope, cwd: string, home: string): string {
  const filePath =
    scope === "project" ? getProjectKimiCodeConfigPath(cwd) : getGlobalKimiCodeConfigPath(home);
  return scope === "home" ? homeRelative(filePath, home) : relative(cwd, filePath);
}

function formatAccountStyled(info: KimiUserInfo, theme: KimiTuiTheme): string {
  const sep = theme.fg("dim", " · ");
  const parts: string[] = [theme.fg("text", info.nickname || info.userId)];

  const hasGoodsVersion =
    info.goodsVersion !== undefined && Number.isInteger(info.goodsVersion) && info.goodsVersion > 0;
  const planVersion = hasGoodsVersion ? `v${info.goodsVersion}` : null;
  if (info.userLevelName) {
    const details: string[] = [];
    if (info.userLevel > 0) details.push(`Lv ${info.userLevel}`);
    if (planVersion) details.push(planVersion);
    const tier =
      details.length > 0 ? `${info.userLevelName} (${details.join(", ")})` : info.userLevelName;
    parts.push(theme.fg("accent", tier));
  } else if (planVersion) {
    parts.push(theme.fg("accent", `plan ${planVersion}`));
  }

  if (info.email) parts.push(theme.fg("muted", info.email));
  return parts.join(sep);
}

function isSourceOverridingScope(source: KimiConfigSource, scope: KimiConfigScope): boolean {
  if (source === "env" || source === "runtime") return true;
  if (scope === "home" && source === "project") return true;
  return false;
}

function formatEffectiveValueForRow(
  rowId: KimiSettingsRowId,
  config: KimiCodeConfig,
  envRegion: KimiRegion,
): string {
  if (isToolRowId(rowId)) {
    const tool = config.tools[rowId];
    if (!tool.enabled) return "disabled";
    return tool.default_collapsed ? "enabled (preview hidden)" : "enabled (preview shown)";
  }
  if (rowId === "protocol") return config.protocol;
  if (rowId === "region") return config.region ?? `auto (${envRegion})`;
  if (rowId === "thinkingKeep") return config.model.thinkingKeep ?? "default";
  return formatByteSize(config.uploads.thresholdBytes);
}

interface HitBox {
  y: number;
  xStart: number;
  xEnd: number;
}

export class KimiSettingsTuiComponent implements KimiTuiComponent {
  readonly capturesViewportInput = true;

  private readonly options: KimiSettingsTuiOptions;
  private readonly home: string;
  private scope: KimiConfigScope;
  private selectedIndex = 0;

  // Inline edit state for upload threshold
  private editingThreshold = false;
  private editBuffer = "";
  private editCursor = 0;

  // Status / error line shown briefly in footer
  private feedback: { text: string; kind: "error" | "info" } | null = null;

  // Async account & usage state
  private snapshot: KimiSettingsSnapshotState = {
    loading: true,
    refreshing: false,
  };
  private spinnerIndex = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  // Hit-testing metadata populated on each render()
  private rowYMap = new Map<number, number>();
  private scopeHitBoxes: Partial<Record<KimiConfigScope, HitBox>> = {};
  private mousePressedRow: number | null = null;

  // Serialized save queue so rapid toggles never race writes
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(options: KimiSettingsTuiOptions) {
    this.options = options;
    this.home = options.home ?? os.homedir();
    this.scope = options.initialScope;
    this.startSpinnerIfNeeded();
    void this.triggerRefresh(true);
  }

  /** Wait until any in-flight save finishes before closing/reloading. */
  async waitForPendingSaves(): Promise<void> {
    await this.saveQueue;
  }

  invalidate(): void {
    // Stateless per-frame render; nothing cached to clear.
  }

  dispose(): void {
    this.disposed = true;
    this.stopSpinner();
  }

  private startSpinnerIfNeeded(): void {
    if (this.options.enableSpinner === false) return;
    if (this.spinnerTimer || this.disposed) return;
    if (!this.snapshot.loading && !this.snapshot.refreshing) return;
    this.spinnerTimer = setInterval(() => {
      if (this.disposed || (!this.snapshot.loading && !this.snapshot.refreshing)) {
        this.stopSpinner();
        return;
      }
      this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
      this.options.tui.requestRender();
    }, SPINNER_INTERVAL_MS);
    this.spinnerTimer.unref?.();
  }

  private stopSpinner(): void {
    if (!this.spinnerTimer) return;
    clearInterval(this.spinnerTimer);
    this.spinnerTimer = null;
  }

  private async triggerRefresh(initial: boolean): Promise<void> {
    if (!initial && (this.snapshot.loading || this.snapshot.refreshing)) return;
    if (initial) {
      this.snapshot.loading = true;
    } else {
      this.snapshot.refreshing = true;
    }
    this.startSpinnerIfNeeded();
    if (!this.disposed) this.options.tui.requestRender();

    try {
      const result = await this.options.onRefresh();
      if (this.disposed) return;
      this.snapshot = {
        loading: false,
        refreshing: false,
        account: result.account,
        usage: result.usage,
      };
    } catch (error) {
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.snapshot = {
        ...this.snapshot,
        loading: false,
        refreshing: false,
        usage: this.snapshot.usage ?? { summary: `Usage: ${message}`, error: message },
      };
    } finally {
      this.stopSpinner();
      if (!this.disposed) this.options.tui.requestRender();
    }
  }

  private currentDraft(): KimiCodeConfig {
    return this.options.drafts[this.scope];
  }

  private envRegion(): KimiRegion {
    return this.options.getEnvRegion ? this.options.getEnvRegion() : ENV_KIMI_CODE_REGION;
  }

  private enqueueSave(): void {
    const scope = this.scope;
    const snapshot = JSON.parse(JSON.stringify(this.options.drafts[scope])) as KimiCodeConfig;
    this.saveQueue = this.saveQueue.then(async () => {
      try {
        await this.options.onSave(scope, snapshot);
        if (!this.disposed) this.options.tui.requestRender();
      } catch (error) {
        if (!this.disposed) {
          const message = error instanceof Error ? error.message : String(error);
          this.feedback = { text: message, kind: "error" };
          this.options.tui.requestRender();
        }
      }
    });
  }

  private getRowSource(rowId: KimiSettingsRowId): KimiConfigSource {
    const sources = this.options.getSources();
    if (isToolRowId(rowId)) {
      const toolSource = sources.tools[rowId];
      // Show the most specific non-default source across enabled / default_collapsed
      if (toolSource.enabled !== "default") return toolSource.enabled;
      return toolSource.default_collapsed;
    }
    if (rowId === "protocol") return sources.protocol;
    if (rowId === "region") {
      if (sources.region !== "default") return sources.region;
      const envVal = process.env.KIMI_CODE_REGION?.trim();
      if (envVal === "global" || envVal === "mainland-cn") return "env";
      return "default";
    }
    if (rowId === "thinkingKeep") return sources.model.thinkingKeep;
    return sources.uploads.thresholdBytes;
  }

  private isRowOverridden(rowId: KimiSettingsRowId): {
    source: KimiConfigSource;
    overridden: boolean;
    effectiveDiffers: boolean;
  } {
    const source = this.getRowSource(rowId);
    const overridden = isSourceOverridingScope(source, this.scope);
    if (!overridden) return { source, overridden: false, effectiveDiffers: false };

    const draft = this.currentDraft();
    const effective = this.options.getEffectiveConfig();
    let effectiveDiffers = false;
    if (isToolRowId(rowId)) {
      effectiveDiffers =
        draft.tools[rowId].enabled !== effective.tools[rowId].enabled ||
        draft.tools[rowId].default_collapsed !== effective.tools[rowId].default_collapsed;
    } else if (rowId === "protocol") {
      effectiveDiffers = draft.protocol !== effective.protocol;
    } else if (rowId === "region") {
      effectiveDiffers = draft.region !== effective.region;
    } else if (rowId === "thinkingKeep") {
      effectiveDiffers = draft.model.thinkingKeep !== effective.model.thinkingKeep;
    } else {
      effectiveDiffers = draft.uploads.thresholdBytes !== effective.uploads.thresholdBytes;
    }
    return { source, overridden, effectiveDiffers };
  }

  private cycleRow(rowId: KimiSettingsRowId, direction: 1 | -1): void {
    this.feedback = null;
    const draft = this.currentDraft();

    if (isToolRowId(rowId)) {
      const tool = draft.tools[rowId];
      // 3-state cycle: disabled -> enabled (collapsed) -> enabled (expanded)
      const currentState = !tool.enabled ? 0 : tool.default_collapsed ? 1 : 2;
      const nextState = (currentState + direction + 3) % 3;
      if (nextState === 0) {
        tool.enabled = false;
      } else if (nextState === 1) {
        tool.enabled = true;
        tool.default_collapsed = true;
      } else {
        tool.enabled = true;
        tool.default_collapsed = false;
      }
      this.enqueueSave();
      return;
    }

    if (rowId === "protocol") {
      const idx = KIMI_WIRE_PROTOCOLS.indexOf(draft.protocol);
      const next = (idx + direction + KIMI_WIRE_PROTOCOLS.length) % KIMI_WIRE_PROTOCOLS.length;
      draft.protocol = KIMI_WIRE_PROTOCOLS[next]!;
      this.enqueueSave();
      return;
    }

    if (rowId === "region") {
      const idx = REGION_VALUES.indexOf(draft.region);
      const safeIdx = idx === -1 ? 0 : idx;
      const next = (safeIdx + direction + REGION_VALUES.length) % REGION_VALUES.length;
      draft.region = REGION_VALUES[next] ?? null;
      this.enqueueSave();
      return;
    }

    if (rowId === "thinkingKeep") {
      const idx = THINKING_KEEP_VALUES.indexOf(draft.model.thinkingKeep);
      const safeIdx = idx === -1 ? 0 : idx;
      const next =
        (safeIdx + direction + THINKING_KEEP_VALUES.length) % THINKING_KEEP_VALUES.length;
      draft.model.thinkingKeep = THINKING_KEEP_VALUES[next] ?? null;
      this.enqueueSave();
      return;
    }

    // Upload threshold presets on left/right
    const current = draft.uploads.thresholdBytes;
    const exactIdx = UPLOAD_PRESET_BYTES.indexOf(current);
    if (exactIdx !== -1) {
      const nextIdx =
        (exactIdx + direction + UPLOAD_PRESET_BYTES.length) % UPLOAD_PRESET_BYTES.length;
      draft.uploads.thresholdBytes = UPLOAD_PRESET_BYTES[nextIdx]!;
    } else if (direction === 1) {
      const higher = UPLOAD_PRESET_BYTES.find((bytes) => bytes > current);
      draft.uploads.thresholdBytes = higher ?? UPLOAD_PRESET_BYTES[0]!;
    } else {
      const lower = [...UPLOAD_PRESET_BYTES].reverse().find((bytes) => bytes < current);
      draft.uploads.thresholdBytes = lower ?? UPLOAD_PRESET_BYTES[UPLOAD_PRESET_BYTES.length - 1]!;
    }
    this.enqueueSave();
  }

  private toggleToolPreview(rowId: KimiSettingsRowId): void {
    if (!isToolRowId(rowId)) return;
    this.feedback = null;
    const tool = this.currentDraft().tools[rowId];
    if (!tool.enabled) {
      tool.enabled = true;
      tool.default_collapsed = false;
    } else {
      tool.default_collapsed = !tool.default_collapsed;
    }
    this.enqueueSave();
  }

  private startThresholdEdit(): void {
    this.feedback = null;
    this.editingThreshold = true;
    this.editBuffer = formatByteSize(this.currentDraft().uploads.thresholdBytes);
    this.editCursor = this.editBuffer.length;
  }

  private commitThresholdEdit(): void {
    const trimmed = this.editBuffer.trim();
    if (!trimmed) {
      this.editingThreshold = false;
      this.feedback = null;
      return;
    }
    const bytes = parseByteSizeInput(trimmed);
    if (bytes === undefined || bytes <= 0) {
      this.feedback = {
        text: "Upload threshold must be a positive size, for example 2 MiB or 512 KiB",
        kind: "error",
      };
      return;
    }
    this.currentDraft().uploads.thresholdBytes = bytes;
    this.editingThreshold = false;
    this.feedback = null;
    this.enqueueSave();
  }

  private cancelThresholdEdit(): void {
    this.editingThreshold = false;
    this.feedback = null;
  }

  private matchesKey(data: string, binding: string): boolean {
    return this.options.keybindings?.matches(data, binding) ?? false;
  }

  private isUp(data: string): boolean {
    return this.matchesKey(data, "tui.select.up") || data === "\x1b[A" || data === "\x1bOA";
  }

  private isDown(data: string): boolean {
    return this.matchesKey(data, "tui.select.down") || data === "\x1b[B" || data === "\x1bOB";
  }

  private isLeft(data: string): boolean {
    return this.matchesKey(data, "tui.editor.cursorLeft") || data === "\x1b[D" || data === "\x1bOD";
  }

  private isRight(data: string): boolean {
    return (
      this.matchesKey(data, "tui.editor.cursorRight") || data === "\x1b[C" || data === "\x1bOC"
    );
  }

  private isConfirm(data: string): boolean {
    return (
      this.matchesKey(data, "tui.select.confirm") ||
      data === "\r" ||
      data === "\n" ||
      data === "\x1b[13u"
    );
  }

  private isCancel(data: string): boolean {
    return this.matchesKey(data, "tui.select.cancel") || data === "\x1b" || data === "\x1b[27u";
  }

  private isTab(data: string): boolean {
    return (
      this.matchesKey(data, "tui.input.tab") ||
      data === "\t" ||
      data === "\x1b[Z" ||
      data === "\x1b[9u"
    );
  }

  private isBackspace(data: string): boolean {
    return (
      this.matchesKey(data, "tui.editor.deleteCharBackward") ||
      data === "\x7f" ||
      data === "\b" ||
      data === "\x1b[127u"
    );
  }

  private isDelete(data: string): boolean {
    return this.matchesKey(data, "tui.editor.deleteCharForward") || data === "\x1b[3~";
  }

  private handleEditInput(data: string): void {
    if (data === "\x03") {
      this.options.onClose();
      return;
    }
    if (this.isCancel(data)) {
      this.cancelThresholdEdit();
      return;
    }
    if (this.isConfirm(data)) {
      this.commitThresholdEdit();
      return;
    }
    if (this.isBackspace(data)) {
      if (this.editCursor > 0) {
        this.editBuffer =
          this.editBuffer.slice(0, this.editCursor - 1) + this.editBuffer.slice(this.editCursor);
        this.editCursor -= 1;
        this.feedback = null;
      }
      return;
    }
    if (this.isDelete(data)) {
      if (this.editCursor < this.editBuffer.length) {
        this.editBuffer =
          this.editBuffer.slice(0, this.editCursor) + this.editBuffer.slice(this.editCursor + 1);
        this.feedback = null;
      }
      return;
    }
    if (this.isLeft(data)) {
      this.editCursor = Math.max(0, this.editCursor - 1);
      return;
    }
    if (this.isRight(data)) {
      this.editCursor = Math.min(this.editBuffer.length, this.editCursor + 1);
      return;
    }
    if (
      this.matchesKey(data, "tui.editor.cursorLineStart") ||
      data === "\x01" ||
      data === "\x1b[H"
    ) {
      this.editCursor = 0;
      return;
    }
    if (this.matchesKey(data, "tui.editor.cursorLineEnd") || data === "\x05" || data === "\x1b[F") {
      this.editCursor = this.editBuffer.length;
      return;
    }
    if (this.matchesKey(data, "tui.editor.deleteToLineStart") || data === "\x15") {
      this.editBuffer = this.editBuffer.slice(this.editCursor);
      this.editCursor = 0;
      this.feedback = null;
      return;
    }
    // Accept printable ASCII characters (including pasted segments)
    if (!data.startsWith("\x1b")) {
      const printable = data.replace(/[^\x20-\x7e]/g, "");
      if (printable.length > 0) {
        this.editBuffer =
          this.editBuffer.slice(0, this.editCursor) +
          printable +
          this.editBuffer.slice(this.editCursor);
        this.editCursor += printable.length;
        this.feedback = null;
      }
    }
  }

  handleInput(data: string): void {
    if (this.editingThreshold) {
      this.handleEditInput(data);
      return;
    }

    if (data === "\x03" || this.isCancel(data) || data === "q" || data === "Q") {
      this.options.onClose();
      return;
    }

    if (this.isUp(data) || data === "k") {
      this.selectedIndex = (this.selectedIndex - 1 + SETTINGS_ROWS.length) % SETTINGS_ROWS.length;
      this.feedback = null;
      return;
    }

    if (this.isDown(data) || data === "j") {
      this.selectedIndex = (this.selectedIndex + 1) % SETTINGS_ROWS.length;
      this.feedback = null;
      return;
    }

    if (this.isTab(data)) {
      if (this.options.projectTrusted) {
        this.scope = this.scope === "project" ? "home" : "project";
        this.feedback = null;
      }
      return;
    }

    if (data === "r" || data === "R") {
      void this.triggerRefresh(false);
      return;
    }

    const row = SETTINGS_ROWS[this.selectedIndex];
    if (!row) return;

    if (data === "p" || data === "P") {
      this.toggleToolPreview(row.id);
      return;
    }

    if (this.isLeft(data) || data === "h") {
      this.cycleRow(row.id, -1);
      return;
    }

    if (this.isRight(data) || data === "l") {
      this.cycleRow(row.id, 1);
      return;
    }

    if (this.isConfirm(data) || data === " ") {
      if (row.id === "uploadThreshold") {
        this.startThresholdEdit();
      } else {
        this.cycleRow(row.id, 1);
      }
    }
  }

  handleMouse(event: KimiTuiMouseEvent): KimiTuiMouseEventResult | undefined {
    if (this.editingThreshold) return undefined;

    if (event.type === "wheel" && event.wheelDelta) {
      const delta = event.wheelDelta < 0 ? -1 : 1;
      const next = Math.max(0, Math.min(SETTINGS_ROWS.length - 1, this.selectedIndex + delta));
      const changed = next !== this.selectedIndex;
      this.selectedIndex = next;
      if (changed) this.feedback = null;
      return { handled: true, render: changed };
    }

    if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) {
      return undefined;
    }

    // Check scope pills in header
    if (this.options.projectTrusted && event.type === "click") {
      for (const candidate of ["project", "home"] as const) {
        const box = this.scopeHitBoxes[candidate];
        if (box && event.y === box.y && event.x >= box.xStart && event.x < box.xEnd) {
          if (this.scope !== candidate) {
            this.scope = candidate;
            this.feedback = null;
            return { handled: true, focus: true, render: true };
          }
          return { handled: true, focus: true, render: false };
        }
      }
    }

    // Check setting rows
    const rowIndex = this.rowYMap.get(event.y);
    if (rowIndex === undefined) return undefined;

    if (event.type === "press") {
      this.mousePressedRow = rowIndex;
      this.selectedIndex = rowIndex;
      this.feedback = null;
      return { handled: true, focus: true, render: true };
    }

    if (event.type === "click") {
      const targetIndex = this.mousePressedRow ?? rowIndex;
      this.mousePressedRow = null;
      this.selectedIndex = targetIndex;
      const row = SETTINGS_ROWS[targetIndex];
      if (row) {
        if (row.id === "uploadThreshold") {
          this.startThresholdEdit();
        } else {
          this.cycleRow(row.id, 1);
        }
      }
      return { handled: true, focus: true, render: true };
    }

    return undefined;
  }

  private renderScopePills(theme: KimiTuiTheme): {
    text: string;
    projectOffset: number;
    projectWidth: number;
    homeOffset: number;
    homeWidth: number;
  } {
    if (!this.options.projectTrusted) {
      const text = theme.fg("dim", "[home only]");
      return { text, projectOffset: -1, projectWidth: 0, homeOffset: -1, homeWidth: 0 };
    }

    const projectLabel =
      this.scope === "project"
        ? theme.bold(theme.fg("accent", "[● project]"))
        : theme.fg("muted", "project");
    const homeLabel =
      this.scope === "home"
        ? theme.bold(theme.fg("accent", "[● home]"))
        : theme.fg("muted", "home");
    const gap = "  ";
    const tabHint = `  ${theme.fg("dim", "(Tab)")}`;

    const projectWidth = visibleTextWidth(projectLabel);
    const homeWidth = visibleTextWidth(homeLabel);
    return {
      text: `${projectLabel}${gap}${homeLabel}${tabHint}`,
      projectOffset: 0,
      projectWidth,
      homeOffset: projectWidth + gap.length,
      homeWidth,
    };
  }

  private renderHeader(lines: string[], width: number): void {
    const theme = this.options.theme;
    const innerWidth = Math.max(1, width - 2);
    const titleLeft = `${LEFT_PAD}${theme.bold(theme.fg("accent", "Kimi Code Settings"))}  ${theme.fg("dim", `v${PROVIDER_VERSION}`)}`;
    const pills = this.renderScopePills(theme);
    const leftW = visibleTextWidth(titleLeft);
    const pillsW = visibleTextWidth(pills.text);

    this.scopeHitBoxes = {};
    if (leftW + 2 + pillsW <= innerWidth) {
      const lineY = lines.length;
      const startX = innerWidth - pillsW;
      lines.push(joinLeftRight(titleLeft, pills.text, innerWidth));
      if (this.options.projectTrusted) {
        this.scopeHitBoxes.project = {
          y: lineY,
          xStart: startX + pills.projectOffset,
          xEnd: startX + pills.projectOffset + pills.projectWidth,
        };
        this.scopeHitBoxes.home = {
          y: lineY,
          xStart: startX + pills.homeOffset,
          xEnd: startX + pills.homeOffset + pills.homeWidth,
        };
      }
    } else {
      lines.push(titleLeft);
      const pillY = lines.length;
      lines.push(`${LEFT_PAD}${pills.text}`);
      if (this.options.projectTrusted) {
        this.scopeHitBoxes.project = {
          y: pillY,
          xStart: LEFT_PAD.length + pills.projectOffset,
          xEnd: LEFT_PAD.length + pills.projectOffset + pills.projectWidth,
        };
        this.scopeHitBoxes.home = {
          y: pillY,
          xStart: LEFT_PAD.length + pills.homeOffset,
          xEnd: LEFT_PAD.length + pills.homeOffset + pills.homeWidth,
        };
      }
    }

    // Account line
    const spinner = SPINNER_FRAMES[this.spinnerIndex]!;
    const metaLabelWidth = 9;
    const accountLabel = theme.fg("muted", padRight("Account", metaLabelWidth));
    let accountValue: string;
    if (this.snapshot.loading && !this.snapshot.account) {
      accountValue = theme.fg("dim", `${spinner} Loading…`);
    } else if (this.snapshot.account?.info) {
      accountValue = formatAccountStyled(this.snapshot.account.info, theme);
    } else if (this.snapshot.account?.error) {
      accountValue = theme.fg("warning", this.snapshot.account.error);
    } else if (this.snapshot.account?.summary) {
      accountValue = theme.fg("text", this.snapshot.account.summary);
    } else {
      accountValue = theme.fg("dim", "unavailable");
    }
    lines.push(`${LEFT_PAD}${accountLabel}${accountValue}`);

    // Config file line
    const fileLabel = theme.fg("muted", padRight("File", metaLabelWidth));
    const displayPath = formatConfigDisplayPath(this.scope, this.options.cwd, this.home);
    lines.push(`${LEFT_PAD}${fileLabel}${theme.fg("muted", displayPath)}`);

    if (!this.options.projectTrusted) {
      lines.push(
        `${LEFT_PAD}${theme.fg("dim", "Project config disabled until trusted (editing home config only)")}`,
      );
    }
  }

  private renderQuotaLine(
    lines: string[],
    item: KimiUsageQuotaItem,
    labelWidth: number,
    barWidth: number,
    width: number,
  ): void {
    const theme = this.options.theme;
    const labelStr = theme.fg("text", padRight(item.label, labelWidth));

    if (item.ratio === undefined || item.percent === undefined) {
      lines.push(`${LEFT_PAD}${labelStr}  ${theme.fg("muted", `${item.usedOnly ?? 0} used`)}`);
      return;
    }

    const bar = renderProgressBar(item.ratio, item.percent, barWidth, theme);
    const pctStr = theme.fg(quotaColor(item.percent), padLeft(`${item.percent}%`, 4));
    const prefix = `${LEFT_PAD}${labelStr}  ${bar} ${pctStr}`;
    const prefixW = visibleTextWidth(prefix);

    const metaParts: string[] = [];
    if (item.detail) metaParts.push(item.detail);
    if (item.resetText) metaParts.push(item.resetText);

    if (metaParts.length === 0) {
      lines.push(prefix);
      return;
    }

    const combined = metaParts.join(" · ");
    const remaining = width - 2 - prefixW - 2;
    if (remaining >= visibleTextWidth(combined)) {
      lines.push(`${prefix}  ${theme.fg("muted", combined)}`);
      return;
    }

    // Try putting the shorter detail inline and wrapping the rest underneath
    const subIndent = `${LEFT_PAD}${" ".repeat(labelWidth + 2)}`;
    if (item.detail && item.resetText && remaining >= visibleTextWidth(item.detail)) {
      lines.push(`${prefix}  ${theme.fg("muted", item.detail)}`);
      lines.push(`${subIndent}${theme.fg("dim", item.resetText)}`);
      return;
    }

    lines.push(prefix);
    lines.push(`${subIndent}${theme.fg("dim", combined)}`);
  }

  private renderExtraUsage(
    lines: string[],
    extra: KimiExtraUsageData,
    labelWidth: number,
    barWidth: number,
    width: number,
  ): void {
    const theme = this.options.theme;
    const labelStr = theme.fg("text", padRight("Extra Usage", labelWidth));

    if (extra.hasMonthlyLimit && extra.ratio !== undefined && extra.percent !== undefined) {
      const bar = renderProgressBar(extra.ratio, extra.percent, barWidth, theme);
      const pctStr = theme.fg(quotaColor(extra.percent), padLeft(`${extra.percent}%`, 4));
      const prefix = `${LEFT_PAD}${labelStr}  ${bar} ${pctStr}`;
      const summary = `${extra.monthlyUsedText} / ${extra.monthlyLimitText} · Balance ${extra.balanceText}`;
      const remaining = width - 2 - visibleTextWidth(prefix) - 2;
      if (remaining >= visibleTextWidth(summary)) {
        lines.push(`${prefix}  ${theme.fg("muted", summary)}`);
      } else {
        lines.push(prefix);
        lines.push(`${LEFT_PAD}${" ".repeat(labelWidth + 2)}${theme.fg("dim", summary)}`);
      }
      return;
    }

    const summary = `Used ${extra.monthlyUsedText} · Limit ${extra.monthlyLimitText} · Balance ${extra.balanceText}`;
    lines.push(`${LEFT_PAD}${labelStr}  ${theme.fg("muted", summary)}`);
  }

  private renderUsageSection(lines: string[], width: number): void {
    const theme = this.options.theme;
    const innerWidth = Math.max(1, width - 2);
    const spinner = SPINNER_FRAMES[this.spinnerIndex]!;
    const headingLeft = `${LEFT_PAD}${theme.bold(theme.fg("muted", "Usage"))}`;
    const headingRight = this.snapshot.refreshing
      ? theme.fg("dim", `${spinner} Refreshing…`)
      : !this.snapshot.loading
        ? theme.fg("dim", "r refresh")
        : "";
    lines.push(joinLeftRight(headingLeft, headingRight, innerWidth));

    if (this.snapshot.loading && !this.snapshot.usage) {
      lines.push(`${LEFT_PAD}${theme.fg("dim", `${spinner} Loading usage…`)}`);
      return;
    }

    const usageSnapshot = this.snapshot.usage;
    if (!usageSnapshot) {
      lines.push(`${LEFT_PAD}${theme.fg("dim", "No usage data")}`);
      return;
    }

    if (usageSnapshot.error) {
      lines.push(`${LEFT_PAD}${theme.fg("warning", usageSnapshot.error)}`);
      return;
    }

    const data: KimiUsageData | undefined = usageSnapshot.data;
    if (!data || (data.quotas.length === 0 && !data.extraUsage)) {
      lines.push(`${LEFT_PAD}${theme.fg("muted", "No usage data")}`);
      return;
    }

    const allLabels = [
      ...data.quotas.map((q) => q.label),
      ...(data.extraUsage ? ["Extra Usage"] : []),
    ];
    const labelWidth = Math.min(20, Math.max(11, ...allLabels.map((l) => visibleTextWidth(l))));
    const barWidth = Math.max(10, Math.min(22, width - labelWidth - 42));

    for (const item of data.quotas) {
      this.renderQuotaLine(lines, item, labelWidth, barWidth, width);
    }
    if (data.extraUsage) {
      this.renderExtraUsage(lines, data.extraUsage, labelWidth, barWidth, width);
    }
  }

  private formatRowValue(row: RowDefinition, selected: boolean): string {
    const theme = this.options.theme;
    const draft = this.currentDraft();

    if (row.id === "uploadThreshold" && this.editingThreshold) {
      const before = this.editBuffer.slice(0, this.editCursor);
      const atCursor = this.editBuffer[this.editCursor] ?? " ";
      const after = this.editBuffer.slice(this.editCursor + 1);
      const cursorChar = theme.inverse ? theme.inverse(atCursor) : `\x1b[7m${atCursor}\x1b[27m`;
      return `${theme.fg("accent", `[${before}`)}${cursorChar}${theme.fg("accent", `${after}]`)}`;
    }

    if (isToolRowId(row.id)) {
      const tool = draft.tools[row.id];
      if (!tool.enabled) {
        return selected ? theme.fg("accent", "disabled") : theme.fg("dim", "disabled");
      }
      const status = selected
        ? theme.bold(theme.fg("success", "enabled"))
        : theme.fg("success", "enabled");
      const preview = tool.default_collapsed
        ? theme.fg("dim", " · preview hidden")
        : theme.fg("muted", " · preview shown");
      return `${status}${preview}`;
    }

    if (row.id === "protocol") {
      return selected
        ? theme.bold(theme.fg("accent", draft.protocol))
        : theme.fg("text", draft.protocol);
    }

    if (row.id === "region") {
      if (draft.region === null) {
        const autoText = selected
          ? theme.bold(theme.fg("accent", "auto"))
          : theme.fg("text", "auto");
        return `${autoText} ${theme.fg("dim", `(${this.envRegion()})`)}`;
      }
      return selected
        ? theme.bold(theme.fg("accent", draft.region))
        : theme.fg("text", draft.region);
    }

    if (row.id === "thinkingKeep") {
      const val = draft.model.thinkingKeep ?? "default";
      return selected ? theme.bold(theme.fg("accent", val)) : theme.fg("text", val);
    }

    const sizeText = formatByteSize(draft.uploads.thresholdBytes);
    return selected ? theme.bold(theme.fg("accent", sizeText)) : theme.fg("text", sizeText);
  }

  private renderSettingsSections(lines: string[], width: number): void {
    const theme = this.options.theme;
    this.rowYMap.clear();

    const labelWidth = Math.max(...SETTINGS_ROWS.map((row) => visibleTextWidth(row.label))) + 2;
    let currentSection: string | null = null;

    for (let i = 0; i < SETTINGS_ROWS.length; i++) {
      const row = SETTINGS_ROWS[i]!;
      if (row.section !== currentSection) {
        lines.push("");
        lines.push(`${LEFT_PAD}${theme.bold(theme.fg("muted", row.section))}`);
        currentSection = row.section;
      }

      const selected = i === this.selectedIndex;
      const cursor = selected ? theme.fg("accent", "→ ") : "  ";
      const paddedLabel = padRight(row.label, labelWidth);
      const labelStyled = selected
        ? theme.bold(theme.fg("accent", paddedLabel))
        : theme.fg("text", paddedLabel);
      const valueStyled = this.formatRowValue(row, selected);
      const left = `${cursor}${labelStyled}${valueStyled}`;

      const { source, overridden } = this.isRowOverridden(row.id);
      const sourceText = `(${source})`;
      const right = overridden ? theme.fg("warning", sourceText) : theme.fg("dim", sourceText);

      const lineY = lines.length;
      this.rowYMap.set(lineY, i);
      lines.push(joinLeftRight(left, right, Math.max(1, width - 2)));
    }
  }

  private renderFooter(lines: string[], width: number): void {
    const theme = this.options.theme;
    lines.push("");

    if (this.feedback) {
      const color = this.feedback.kind === "error" ? "error" : "success";
      lines.push(`${LEFT_PAD}${theme.fg(color, this.feedback.text)}`);
    } else {
      const row = SETTINGS_ROWS[this.selectedIndex];
      if (row) {
        const { source, overridden, effectiveDiffers } = this.isRowOverridden(row.id);
        if (overridden && effectiveDiffers) {
          const effectiveText = formatEffectiveValueForRow(
            row.id,
            this.options.getEffectiveConfig(),
            this.envRegion(),
          );
          lines.push(
            `${LEFT_PAD}${theme.fg("warning", `Active value is overridden by ${source}: ${effectiveText}`)}`,
          );
        } else {
          lines.push(`${LEFT_PAD}${theme.fg("muted", row.description)}`);
        }
      }
    }

    const hint = this.editingThreshold
      ? "Enter save · Esc cancel edit · Units: B, KiB, MiB, GiB"
      : this.options.projectTrusted
        ? "↑↓ navigate · Space/←→ change · p preview · Tab scope · r refresh · Esc done"
        : "↑↓ navigate · Space/←→ change · p preview · r refresh · Esc done";
    lines.push(`${LEFT_PAD}${theme.fg("dim", hint)}`);
    lines.push(theme.fg("border", "─".repeat(Math.max(1, width))));
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    const theme = this.options.theme;
    const lines: string[] = [theme.fg("border", "─".repeat(width))];

    this.renderHeader(lines, width);
    lines.push("");
    this.renderUsageSection(lines, width);
    this.renderSettingsSections(lines, width);
    this.renderFooter(lines, width);

    return lines.map((line) => truncateToWidth(line, width, "…"));
  }
}
