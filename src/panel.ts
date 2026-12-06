import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { AGENTS_WINDOW_ID_SUFFIX } from "./agentsWindow";
import { DEFAULT_BASE_URL, OmniRouteClient, serverRootUrl } from "./client";
import {
  clearApiKey,
  describeProbeFailure,
  keyScopeInEffect,
  keyWithheldMessage,
  plainNotificationText,
  resolveConnection,
  saveKeyFromPanel,
  type KeyScope,
} from "./connection";
import { formatExplanation } from "./diagnostics";
import { toggleFavorite } from "./modelInfo";
import type { ModelListing } from "./provider";
import { fetchUsage } from "./usage";
import type { UsageView } from "./usage";

const PROBE_TIMEOUT_MS = 3000;

interface PanelStatus {
  type: "status";
  online: boolean;
  url: string;
  modelCount: number | null;
  hasKey: boolean;
  /** Which stored key is in effect, for the line under the key field. */
  keyScope: KeyScope | "none";
  /** A workspace is open, so the "only in this workspace" box is offered. */
  workspaceKeyAvailable: boolean;
  /** This workspace is set to use its own key. */
  useWorkspaceKey: boolean;
  detail?: string;
  /** A server URL this workspace's settings set and that is ignored, in a sentence. */
  urlNote?: string;
  /** OmniCopilot #8 — the key's own spend. Omitted (not null) when offline. */
  usage?: UsageView;
  models?: Array<{ id: string; name: string; favorite: boolean }>;
}

/** Sent instead of a status when building it failed. */
interface PanelStatusError {
  type: "statusError";
  detail: string;
}

/** The only commands the webview may ask the extension host to run — exactly
 * the links the panel renders. Anything else a message names is ignored. */
const ALLOWED_PANEL_COMMANDS: ReadonlySet<string> = new Set([
  "omnicopilot.refreshModels",
  "omnicopilot.openDashboard",
  "omnicopilot.configureCliTool",
  "omnicopilot.installOmniRoute",
  "omnicopilot.openGitHub",
  "omnicopilot.openSettings",
]);

export function isAllowedPanelCommand(command: unknown): command is string {
  return typeof command === "string" && ALLOWED_PANEL_COMMANDS.has(command);
}

/**
 * What the URL field should hold when a new status arrives. The field follows the
 * host only while it still shows what the host reported last (or, before the
 * first status, while it is empty); a value the user typed is left alone, so a
 * later Save cannot write an old URL back over a change made in Settings.
 *
 * The webview script runs this same function: its source is embedded there, so
 * it must not reference anything outside itself.
 */
export function nextUrlFieldValue(args: {
  current: string;
  lastReported: string | undefined;
  reported: string;
}): string {
  return args.current === (args.lastReported ?? "") ? args.reported : args.current;
}

/** Source of `nextUrlFieldValue` as the webview script embeds it (an expression). */
export function embeddedNextUrlFieldValue(): string {
  return nextUrlFieldValue.toString();
}

/**
 * What the "only in this workspace" box should show when a new status arrives:
 * it follows the host while it still shows what the host reported last, and a box
 * the user changed is left alone until Save, like the URL field.
 *
 * The webview script runs this same function: its source is embedded there, so
 * it must not reference anything outside itself.
 */
export function nextCheckboxValue(args: {
  current: boolean;
  lastReported: boolean | undefined;
  reported: boolean;
}): boolean {
  return args.lastReported === undefined || args.current === args.lastReported
    ? args.reported
    : args.current;
}

/** Source of `nextCheckboxValue` as the webview script embeds it (an expression). */
export function embeddedNextCheckboxValue(): string {
  return nextCheckboxValue.toString();
}

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Text for the panel's markup: safe as element text and inside a quoted attribute value. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char]);
}

/** JSON for the panel's inline script. `<` is written as an escape, so no string can
 * end the script element or open a comment in it. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** Sidebar webview: connection status, server URL and API key form,
 * plus the extension's quick actions — the visual home of the extension. */
export class OmniPanelProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = "omnicopilot.panel";

  private view: vscode.WebviewView | undefined;
  /** Number of the newest `refreshStatus` call. */
  private statusGen = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.LogOutputChannel,
    /** After a Save or a Clear: refreshes everything that depends on the connection
     * (the status bar, the picker and this panel's status). */
    private readonly onSettingsSaved: () => Promise<void>,
    /** What the model picker lists right now (the provider's own listing): the panel
     * shows that count and never downloads the catalog itself. */
    private readonly currentListing: () => Promise<ModelListing>
  ) {}

  /** Reveal the panel (used by the managementCommand / status bar). */
  async focus(): Promise<void> {
    await vscode.commands.executeCommand(`${OmniPanelProvider.viewId}.focus`);
  }

  /** Push a fresh status snapshot into the webview, if it is open and showing. A
   * hidden panel is not refreshed (nobody sees it): it refreshes when it becomes
   * visible again. A refresh that finishes after a newer one started is dropped: a
   * slow probe of a URL the user has already moved away from must not overwrite
   * the newer status. */
  async refreshStatus(): Promise<void> {
    if (!this.view || this.view.visible === false) return;
    const gen = ++this.statusGen;
    let message: PanelStatus | PanelStatusError;
    try {
      message = await this.buildStatus();
    } catch (err) {
      // Reading the connection failed (SecretStorage, for one). Say so in the panel,
      // so a failing newest refresh never leaves "Checking…" with nothing posted.
      this.log.error(`Panel status failed: ${String(err)}`);
      message = { type: "statusError", detail: `OmniRoute: ${plainNotificationText(String(err))}` };
    }
    if (gen !== this.statusGen || !this.view) return;
    void this.view.webview.postMessage(message);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();

    view.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      try {
        await this.handleMessage(msg);
      } catch (err) {
        this.log.error(`Panel message failed: ${String(err)}`);
        void vscode.window.showErrorMessage(`OmniRoute: ${plainNotificationText(String(err))}`);
      }
    });

    view.onDidChangeVisibility(() => {
      if (view.visible) void this.refreshStatus();
    });

    void this.refreshStatus();
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    switch (msg.type) {
      case "ready":
      case "test":
        await this.refreshStatus();
        break;

      case "save": {
        // The webview leaves out a field the user has not seen filled yet (Save pressed
        // before the first status): an absent URL keeps the configured address, an
        // absent box keeps the switch. An empty URL the user left there is the default.
        // Store the server root; `/v1` is appended per request by the client.
        const url = msg.url === undefined ? undefined : serverRootUrl(String(msg.url ?? ""));

        // Empty key field = keep the stored key; the explicit Clear button removes it.
        // Saving is the user confirming this URL in our own UI, so it is also
        // the one place a stored key is approved for a changed origin. Approve
        // first, then write the setting: the configuration change then finds the
        // key approved instead of reporting it withheld.
        const stored = await saveKeyFromPanel(this.context, {
          key: String(msg.apiKey ?? "").trim(),
          useWorkspaceKey: msg.useWorkspaceKey === undefined ? undefined : msg.useWorkspaceKey === true,
          url,
        });
        if (stored) this.log.info("API key stored via panel");

        // An unchanged URL is not written again (Save with only a new key).
        if (url !== undefined && url !== serverRootUrl((await resolveConnection(this.context)).baseUrl)) {
          await vscode.workspace
            .getConfiguration("omnicopilot")
            .update("baseUrl", url, vscode.ConfigurationTarget.Global);
        }

        // The refresh after a change of the connection, this panel's status included.
        await this.onSettingsSaved();
        break;
      }

      case "favorite": {
        const id = typeof msg.id === "string" ? msg.id.trim() : "";
        if (!id) break;
        const cfg = vscode.workspace.getConfiguration("omnicopilot");
        const current = cfg.get<string[]>("favoriteModels", []);
        const next = toggleFavorite(Array.isArray(current) ? current : [], id);
        await cfg.update("favoriteModels", next, vscode.ConfigurationTarget.Global);
        break;
      }

      case "clearKey":
        // Only the key in effect goes: this workspace's own, or the global one.
        await clearApiKey(this.context, await keyScopeInEffect(this.context));
        this.log.info("API key cleared via panel");
        await this.onSettingsSaved();
        break;

      case "action":
        if (isAllowedPanelCommand(msg.command)) {
          await vscode.commands.executeCommand(msg.command);
        } else {
          this.log.warn(`Ignored a panel action that is not allowed: ${JSON.stringify(msg.command)}`);
        }
        break;
    }
  }

  private async buildStatus(): Promise<PanelStatus> {
    const connection = await resolveConnection(this.context);
    const url = connection.baseUrl;
    const apiKey = connection.apiKey;
    const client = new OmniRouteClient({ baseUrl: url, apiKey });

    const probe = await client.probe(PROBE_TIMEOUT_MS);
    const online = probe.ok;
    let modelCount: number | null = null;
    let detail: string | undefined = keyWithheldMessage(connection);
    let usage: UsageView | undefined;
    let models: Array<{ id: string; name: string; favorite: boolean }> | undefined;
    if (!probe.ok) {
      const why = formatExplanation(describeProbeFailure(url, probe, PROBE_TIMEOUT_MS));
      detail = detail ? `${detail}\n${why}` : why;
    }
    if (online) {
      // The count is the picker's: what the provider listed, after the chat-model
      // filter and omnicopilot.modelFilter. A failure to read it leaves the status
      // without a count rather than failing the whole status.
      try {
        const listing = await this.currentListing();
        if (listing.ok) {
          modelCount = listing.count;
          const favorites = vscode.workspace.getConfiguration("omnicopilot").get<string[]>("favoriteModels", []);
          const kept = new Set(Array.isArray(favorites) ? favorites : []);
          models = listing.infos
            .filter((info) => !info.id.endsWith(AGENTS_WINDOW_ID_SUFFIX))
            .map((info) => ({ id: info.omniModelId, name: info.name, favorite: kept.has(info.omniModelId) }));
        } else if (listing.failure?.message) {
          detail = detail ? `${detail} ${listing.failure.message}` : listing.failure.message;
        }
      } catch (err) {
        this.log.warn(`Panel model count failed: ${String(err)}`);
      }
      // The usage endpoints answer to a key. With none in effect (none stored, or the
      // stored one withheld from this server) they are not asked and the section is hidden.
      try {
        if (apiKey) usage = await fetchUsage(url, apiKey, vscode.l10n.t);
      } catch {
        // An unreachable/refused usage endpoint must not blank the status —
        // the section simply hides. `unsupported` is the same signal, kept
        // distinct inside the view so the panel can hide it deliberately.
        usage = undefined;
      }
    }

    return {
      type: "status",
      online,
      url: serverRootUrl(url),
      modelCount,
      hasKey: connection.hasStoredKey,
      keyScope: connection.keyScope,
      workspaceKeyAvailable: connection.workspaceKeyAvailable,
      useWorkspaceKey: connection.useWorkspaceKey,
      detail,
      urlNote: connection.ignoredWorkspaceUrl
        ? vscode.l10n.t(
            "This workspace's settings set another server URL ({0}). It is ignored.",
            connection.ignoredWorkspaceUrl
          )
        : undefined,
      usage,
      models,
    };
  }

  private html(): string {
    const nonce = randomBytes(16).toString("base64");
    const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    const t = vscode.l10n.t;
    const S = {
      checking: t("Checking…"),
      testing: t("Testing…"),
      serverUrl: t("Server URL"),
      apiKey: t("API key"),
      keyPlaceholder: t("paste your OmniRoute API key"),
      saveTest: t("Save & Test"),
      clearKey: t("Clear key"),
      clearKeyTitle: t("Remove the stored API key"),
      keyStored: t("A key is stored in the OS keychain. Leave the field empty to keep it."),
      useWorkspaceKey: t("Use this key only in this workspace"),
      usingWorkspaceKey: t("Using this workspace's key"),
      usingGlobalKey: t("Using your global key"),
      keyNone: t("No key stored — only needed when your OmniRoute requires one."),
      onlineWithCount: t("Online — {0} models available"),
      online: t("Online"),
      onlineBlocked: t("Online (models blocked)"),
      offline: t("Offline — server unreachable"),
      statusFailed: t("Could not read the connection status."),
      linkRefresh: t("Refresh models in the picker"),
      searchModels: t("Search models"),
      searchPlaceholder: t("model name"),
      linkDashboard: t("Open OmniRoute dashboard"),
      linkCli: t("Configure a coding CLI (Codex, Claude Code…)"),
      linkInstall: t("Install OmniRoute"),
      linkGitHub: t("OmniRoute on GitHub"),
      linkSettings: t("Extension settings"),
      usageTitle: t("My usage"),
      usageDaily: t("Daily"),
      usageWeekly: t("Weekly"),
      usageResetsIn: t("resets in {0}"),
      usageDisabled: t("Usage is not enabled for this key. An admin can turn on the usage command for it in OmniRoute."),
      usageEmpty: t("Usage is reported, but nothing is cached yet — it fills in after the first requests."),
      footProduct: t("A Cheaper Inference product"),
      footLicense: t("MIT License"),
      footCreated: t("Created by {0}"),
    };
    // The same strings for the markup below. They come from the translation bundles,
    // and the markup must not depend on what a translation contains.
    const H = Object.fromEntries(
      Object.entries(S).map(([key, text]) => [key, escapeHtml(text)])
    ) as typeof S;
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  /* OmniRoute by Cheaper Inference — brand colours. Light is the default; the
     VS Code theme class on <body> switches them. High contrast defers to the
     theme's own colours. */
  body {
    --omni-accent: #e5ac82; --omni-accent-hover: #edb78b; --omni-accent-fg: #241b15;
    --omni-link: #8f4d26; --omni-focus: #99562f;
    --omni-ok: #3c735b; --omni-warn: #8a591c; --omni-danger: #ae4340;
    --omni-track: rgba(32,33,28,.18); --omni-track-outline: none; --omni-bar: var(--omni-accent);
  }
  body.vscode-dark {
    --omni-link: #e5ac82; --omni-focus: #e5ac82;
    --omni-ok: #9ecbbb; --omni-warn: #e5c28c; --omni-danger: #edaaa1;
    --omni-track: rgba(242,240,232,.18);
  }
  body.vscode-high-contrast, body.vscode-high-contrast-light {
    /* High-contrast themes define no button background: fall back to colours they do define. */
    --omni-accent: var(--vscode-button-background, transparent); --omni-accent-hover: var(--vscode-button-hoverBackground);
    --omni-accent-fg: var(--vscode-button-foreground, var(--vscode-foreground));
    --omni-link: var(--vscode-textLink-foreground); --omni-focus: var(--vscode-focusBorder);
    --omni-ok: var(--vscode-charts-green); --omni-warn: var(--vscode-charts-orange); --omni-danger: var(--vscode-charts-red);
    /* Usage bar: the track is an outline and the fill is the text colour, so the fill
       is read against the editor background (widget.border and progressBar.background
       are both contrastBorder here, which made fill and track one colour). */
    --omni-track: transparent;
    --omni-track-outline: 1px solid var(--vscode-contrastBorder, var(--vscode-foreground));
    --omni-bar: var(--vscode-foreground);
  }
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 10px 14px; }
  .brand { display: flex; align-items: center; gap: 8px; margin: 2px 0 12px; }
  .brand svg { flex: none; width: 20px; height: 20px; }
  .brand-text { display: flex; flex-direction: column; line-height: 1.25; }
  .brand-name { font-size: 13.5px; font-weight: 600; }
  .brand-by { font-size: 10px; color: var(--vscode-descriptionForeground); }
  h3 { margin: 4px 0 10px; font-size: 13px; display: flex; align-items: center; gap: 7px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--omni-danger); display: inline-block; }
  .dot.on { background: var(--omni-ok); }
  .muted { color: var(--vscode-descriptionForeground); font-size: 11.5px; margin: 2px 0 12px; word-break: break-all; }
  label { display: block; font-size: 11px; margin: 10px 0 3px; color: var(--vscode-descriptionForeground); text-transform: uppercase; letter-spacing: .04em; }
  input { width: 100%; box-sizing: border-box; padding: 5px 7px; border-radius: 3px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); outline: none; }
  input:focus { border-color: var(--omni-focus); }
  .row { display: flex; gap: 6px; margin-top: 12px; }
  button { flex: 1; padding: 5px 8px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; cursor: pointer;
    background: var(--omni-accent); color: var(--omni-accent-fg); font-size: 12px; }
  button:hover { background: var(--omni-accent-hover); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground)); }
  button:focus-visible, a:focus-visible { outline: 1px solid var(--omni-focus); outline-offset: 2px; }
  .links { margin-top: 16px; border-top: 1px solid var(--vscode-widget-border, rgba(128,128,128,.25)); padding-top: 8px; }
  button.link { display: block; flex: none; width: 100%; text-align: left;
    background: transparent; border: none; border-radius: 3px; padding: 5px 2px;
    font-family: inherit; font-size: 12.5px; color: var(--omni-link); }
  button.link:hover { background: transparent; text-decoration: underline; }
  .model-list { max-height: 240px; overflow: auto; margin: 4px 0 12px; }
  .badge { font-weight: 600; }
  .warn { color: var(--omni-warn); font-size: 11.5px; margin-top: 8px; word-break: break-word; white-space: pre-line; }
  label.check { display: flex; align-items: center; gap: 6px; margin: 8px 0 0; font-size: 11.5px;
    text-transform: none; letter-spacing: normal; color: var(--vscode-foreground); }
  label.check input { width: auto; margin: 0; }
  .keyhint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 3px; }
  .usage-row { margin-bottom: 8px; }
  .bar { height: 4px; margin-top: 4px; border-radius: 2px; background: var(--omni-track); outline: var(--omni-track-outline); overflow: hidden; }
  .bar-fill { height: 100%; border-radius: 2px; background: var(--omni-bar); }
  .foot { margin-top: 18px; font-size: 10.5px; line-height: 1.5; color: var(--vscode-descriptionForeground); }
  .foot a { color: var(--omni-link); text-decoration: underline; }
</style>
</head>
<body>
  <header class="brand">
    <svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true" focusable="false">
      <rect x=".75" y=".75" width="46.5" height="46.5" rx="10.5" fill="#e5ac82" stroke="#040d10" stroke-width="1.5"/>
      <g transform="translate(10 10) scale(1.166667)" fill="none" stroke="#040d10" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="m10.586 5.414-5.172 5.172"/><path d="m18.586 13.414-5.172 5.172"/><path d="M6 12h12"/>
        <circle cx="12" cy="20" r="2"/><circle cx="12" cy="4" r="2"/><circle cx="20" cy="12" r="2"/><circle cx="4" cy="12" r="2"/>
      </g>
    </svg>
    <div class="brand-text"><span class="brand-name">OmniRoute</span><span class="brand-by">by Cheaper Inference</span></div>
  </header>
  <h3><span id="dot" class="dot"></span><span id="statusText">${H.checking}</span></h3>
  <div class="muted" id="urlText"></div>

  <label for="url">${H.serverUrl}</label>
  <input id="url" type="text" placeholder="${DEFAULT_BASE_URL}" />
  <div class="keyhint" id="urlNote" style="display:none"></div>

  <label for="key">${H.apiKey}</label>
  <input id="key" type="password" placeholder="${H.keyPlaceholder}" />
  <label class="check" id="wsRow" for="useWs" style="display:none"><input id="useWs" type="checkbox" /><span id="useWsText"></span></label>
  <div class="keyhint" id="keyHint"></div>
  <div class="keyhint" id="keyScope"></div>

  <div class="row">
    <button id="save">${H.saveTest}</button>
    <button id="clearKey" class="secondary" title="${H.clearKeyTitle}">${H.clearKey}</button>
  </div>
  <div class="warn" id="detail" style="display:none"></div>

  <div id="usage" style="display:none">
    <label id="usageTitle"></label>
    <div id="usageBody" class="muted"></div>
  </div>

  <label for="modelSearch">${H.searchModels}</label>
  <input id="modelSearch" type="text" placeholder="${H.searchPlaceholder}" />
  <div id="models" class="model-list"></div>

  <div class="links">
    <button type="button" class="link" data-cmd="omnicopilot.refreshModels">↻ ${H.linkRefresh}</button>
    <button type="button" class="link" data-cmd="omnicopilot.openDashboard">▤ ${H.linkDashboard}</button>
    <button type="button" class="link" data-cmd="omnicopilot.configureCliTool">⌨ ${H.linkCli}</button>
    <button type="button" class="link" data-cmd="omnicopilot.installOmniRoute">⇩ ${H.linkInstall}</button>
    <button type="button" class="link" data-cmd="omnicopilot.openGitHub">★ ${H.linkGitHub}</button>
    <button type="button" class="link" data-cmd="omnicopilot.openSettings">⚙ ${H.linkSettings}</button>
  </div>

  <footer class="foot" id="foot"></footer>

  <script nonce="${nonce}">
    const S = ${scriptJson(S)};
    const vscodeApi = acquireVsCodeApi();
    const $ = (id) => document.getElementById(id);
    const nextUrlFieldValue = ${embeddedNextUrlFieldValue()};
    const nextCheckboxValue = ${embeddedNextCheckboxValue()};
    // The URL the host reported last; the field follows the host while it holds it.
    let lastReportedUrl;
    // Same for the "only in this workspace" box.
    let lastReportedUseWorkspaceKey;
    // Whether the URL field and the box hold something the user could see: a status
    // filled them, or the user typed / clicked before one arrived. Until then Save
    // leaves them out, so the host keeps the configured address and the key scope.
    let urlKnown = false;
    let boxKnown = false;
    $("url").addEventListener("input", () => { urlKnown = true; });
    $("useWs").addEventListener("change", () => { boxKnown = true; });
    $("useWsText").textContent = S.useWorkspaceKey;

    $("save").addEventListener("click", () => {
      // What is saved becomes the host's value: let the next status replace it
      // with the normalised URL the host stored.
      if (urlKnown) lastReportedUrl = $("url").value;
      if (boxKnown) lastReportedUseWorkspaceKey = $("useWs").checked;
      vscodeApi.postMessage({
        type: "save",
        ...(urlKnown ? { url: $("url").value } : {}),
        apiKey: $("key").value,
        ...(boxKnown ? { useWorkspaceKey: $("useWs").checked } : {}),
      });
      $("key").value = "";
      $("statusText").textContent = S.testing;
    });
    $("clearKey").addEventListener("click", () => vscodeApi.postMessage({ type: "clearKey" }));
    let listedModels = [];
    function drawModels(models) {
      if (models) listedModels = models;
      const query = $("modelSearch").value.trim().toLowerCase();
      const root = $("models");
      root.textContent = "";
      for (const model of listedModels) {
        if (query && !String(model.name).toLowerCase().includes(query)) continue;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "link";
        row.textContent = (model.favorite ? "★ " : "☆ ") + model.name;
        row.addEventListener("click", () => vscodeApi.postMessage({ type: "favorite", id: model.id }));
        root.append(row);
      }
    }
    $("modelSearch").addEventListener("input", () => drawModels());
    document.querySelectorAll("button.link").forEach((el) =>
      el.addEventListener("click", () => vscodeApi.postMessage({ type: "action", command: el.dataset.cmd }))
    );

    // Footer credit. The localized "Created by {0}" is split around {0} so the
    // name becomes a real link wherever the language puts it.
    (() => {
      const foot = $("foot");
      foot.append("© 2026 OmniRoute · " + S.footProduct + " · " + S.footLicense + " · ");
      const a = document.createElement("a");
      a.href = "https://github.com/diegosouzapw";
      a.rel = "noopener noreferrer";
      a.textContent = "Diego Souza";
      const parts = S.footCreated.split("{0}");
      if (parts.length > 1) foot.append(parts[0], a, parts.slice(1).join("{0}"));
      else foot.append(S.footCreated + " ", a);
    })();

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg.type === "statusError") {
        $("dot").className = "dot";
        $("statusText").textContent = S.statusFailed;
        const failure = $("detail");
        failure.textContent = msg.detail;
        failure.style.display = "block";
        return;
      }
      if (msg.type !== "status") return;
      drawModels(msg.models);
      $("dot").className = "dot" + (msg.online ? " on" : "");
      $("url").value = nextUrlFieldValue({
        current: $("url").value,
        lastReported: lastReportedUrl,
        reported: msg.url,
      });
      lastReportedUrl = msg.url;
      $("urlText").textContent = msg.url;
      const note = $("urlNote");
      note.textContent = msg.urlNote || "";
      note.style.display = msg.urlNote ? "block" : "none";
      $("keyHint").textContent = msg.hasKey ? S.keyStored : S.keyNone;
      $("wsRow").style.display = msg.workspaceKeyAvailable ? "flex" : "none";
      $("useWs").checked = nextCheckboxValue({
        current: $("useWs").checked,
        lastReported: lastReportedUseWorkspaceKey,
        reported: msg.useWorkspaceKey === true,
      });
      lastReportedUseWorkspaceKey = msg.useWorkspaceKey === true;
      urlKnown = true;
      boxKnown = true;
      $("keyScope").textContent =
        msg.keyScope === "workspace" ? S.usingWorkspaceKey : msg.keyScope === "global" ? S.usingGlobalKey : "";
      const st = $("statusText");
      st.textContent = "";
      if (msg.online) {
        if (msg.modelCount !== null) {
          // Localized pattern with {0} for the count; badge-wrap the number.
          const [prefix, suffix] = S.onlineWithCount.split("{0}");
          st.append(prefix ?? "");
          const badge = document.createElement("span");
          badge.className = "badge";
          badge.textContent = String(msg.modelCount);
          st.append(badge, suffix ?? "");
        } else {
          st.textContent = msg.detail ? S.onlineBlocked : S.online;
        }
      } else {
        st.textContent = S.offline;
      }
      const d = $("detail");
      if (msg.detail) { d.textContent = msg.detail; d.style.display = "block"; }
      else { d.style.display = "none"; }

      // OmniCopilot #8 — the key's own spend. Build with textContent/createElement
      // only: quota numbers come from the server and must never be parsed as markup.
      const usageEl = $("usage");
      const usageBody = $("usageBody");
      usageBody.textContent = "";
      const u = msg.usage;
      if (!u || u.kind === "unsupported") {
        usageEl.style.display = "none";
      } else {
        $("usageTitle").textContent = S.usageTitle;
        usageEl.style.display = "block";
        if (u.kind === "disabled") {
          usageBody.textContent = S.usageDisabled;
        } else {
          // The host wrote every text; percent (0-100) or null only sizes the bar,
          // which is decorative — what is left is already in the row's text.
          const line = (label, text, percent) => {
            const row = document.createElement("div");
            row.className = "usage-row";
            const b = document.createElement("strong");
            b.textContent = label + ": ";
            row.append(b, text);
            if (percent !== null && percent !== undefined) {
              const bar = document.createElement("div");
              bar.className = "bar";
              bar.setAttribute("aria-hidden", "true");
              const fill = document.createElement("div");
              fill.className = "bar-fill";
              fill.style.width = Math.min(100, Math.max(0, percent)) + "%";
              bar.append(fill);
              row.append(bar);
            }
            usageBody.append(row);
          };
          const reset = (value) => value ? " · " + S.usageResetsIn.replace("{0}", value) : "";
          const pers = u.personal;
          // The host decides whether a window has anything to say: an empty text hides its row.
          if (pers && pers.dailyText)
            line(S.usageDaily, pers.dailyText + reset(pers.dailyResetIn), pers.dailyPercentLeft);
          if (pers && pers.weeklyText)
            line(S.usageWeekly, pers.weeklyText + reset(pers.weeklyResetIn), pers.weeklyPercentLeft);
          const providers = Array.isArray(u.providers) ? u.providers : [];
          if (providers.length === 0 && usageBody.childElementCount === 0) {
            usageBody.textContent = S.usageEmpty;
          } else {
            for (const snap of providers) {
              const windows = Object.entries(snap.quotas ?? {});
              for (const [, q] of windows) {
                // The host already resolved text, label, percentLeft and resetIn.
                const label = snap.provider + (windows.length > 1 ? " · " + q.label : "");
                line(label, q.text + reset(q.resetIn), q.percentLeft);
              }
            }
          }
        }
      }
    });

    vscodeApi.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
  }
}
