import * as vscode from "vscode";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AcpClient, EffortLevel, ExitPlanRequest, PermissionRequest, QuestionRequest } from "./acp";
import { readWorkspaceDotEnv } from "./dotenv-reader";
import { resolveVoiceKey, parseVoiceCommand, DEFAULT_SEND_PHRASE } from "./voice";
import { VoiceRecorder, transcribeAudio, resolveWindowsAudioDevice } from "./voice-recorder";
import { VoiceStreamer } from "./voice-streamer";
import { WindowsVoiceSession, speakWindowsTts, plainTextForTts } from "./voice-windows";
import { MediaRef, isIncompatibleAgentError } from "./acp-dispatch";
import { locateGrokCli, extensionWasUpgraded } from "./cli-locator";
import { TerminalManager } from "./terminal-manager";
import {
  FileChip,
  clearImplicitChips,
  makeExplicitChip,
  makeImplicitChip,
  removeChip,
  toggleChip,
} from "./chips";
import { buildPromptBlocks } from "./prompt-builder";
import { isSlashCommandText, slashCommandAllowsImages } from "./slash-filter";
import { mimeToImageExt, normalizeAttachPath, parseFileRef, shouldReadFileInline } from "./file-ref";
import { pickRejectOption, shouldRejectPermission } from "./plan-gate";
import { appendPlanEntry, decideRestoreState } from "./plan-restore";
import { planReviewFileBaseName, sanitizePlanReviewFilePart } from "./plan-review";
import { GROK_PRIMER, isPrimerText } from "./grok-primer";
import {
  SessionListEntry,
  SessionMetaOverrides,
  defaultFs,
  deleteSessionDir,
  listSessions,
  resolveGrokHome,
  sessionsDirFor,
} from "./sessions";

type WebviewMsg =
  | { type: "ready" }
  | { type: "send"; text: string; chips: FileChip[] }
  | { type: "newSession" }
  | { type: "cancel" }
  | { type: "pickModel" }
  | { type: "setMode"; modeId: "agent" | "plan" | "yolo" }
  | { type: "removeChip"; id: string }
  | { type: "toggleChip"; id: string }
  | { type: "openFile"; path: string }
  | { type: "openUrl"; url: string }
  | { type: "openDiff"; path: string; oldText: string; newText: string }
  | { type: "setEffort"; level: string }
  | { type: "openGlobalConfig" }
  | { type: "openProjectConfig" }
  | { type: "runMcpList" }
  | { type: "showLogs" }
  | { type: "dropFile"; path: string; shift: boolean }
  /** Clipboard / path-less drop image (base64 payload, no data: prefix). */
  | { type: "pasteImage"; mimeType: string; data: string; name?: string }
  /** Path-less file drop from webview (base64); host writes a temp file chip. */
  | { type: "dropFileBytes"; mimeType?: string; data: string; name?: string }
  /** Host clipboard bridge — webview Clipboard API is unreliable in VS Code/Cursor. */
  | { type: "clipboardWrite"; text: string }
  | { type: "clipboardRead"; requestId: string }
  /** Webview keyboard focus — drives `grok.chatFocus` context for keybindings. */
  | { type: "chatFocus"; focused: boolean }
  | { type: "permissionAnswer"; requestId: number | string; optionId: string }
  | { type: "exitPlanAnswer"; requestId: number | string; verdict: "approved" | "abandoned" | "rejected"; comment?: string }
  | { type: "questionAnswer"; requestId: number | string; answers?: Record<string, string>; annotations?: Record<string, { notes?: string; preview?: string }> }
  | { type: "questionCancel"; requestId: number | string }
  | { type: "setModel"; modelId: string }
  | { type: "runInstallCmd" }
  | { type: "runGrokLogin" }
  | { type: "logout" }
  | { type: "checkGrokUpdate" }
  | { type: "updateGrok" }
  | { type: "recheckConnection" }
  | { type: "listSessions" }
  | { type: "resumeSession"; id: string }
  | { type: "renameSession"; id: string; name: string }
  | { type: "deleteSession"; id: string; name?: string }
  | { type: "pickFile" }
  | { type: "attachActiveFile" }
  | { type: "attachActiveSelection" }
  | { type: "voiceStart" }
  | { type: "voiceStop" };

const SESSION_META_KEY = "grok.sessionMeta";

// Records the extension version at the last grok-CLI auto-update check, so the
// silent `grok update` fires once per extension upgrade and never on a fresh
// install. See maybeUpdateCliOnUpgrade.
const CLI_UPDATE_VERSION_KEY = "grok.cliUpdateExtVersion";

const execFileAsync = promisify(execFile);

// grok's non-plan ("act") mode id on the wire. The CLI reports this via
// current_mode_update after leaving plan mode (verified against grok 0.2.3 —
// see research/plan-mode.md). The UI labels it "Agent"; the wire calls it
// "default".
const ACT_MODE_ID = "default";

/** Best-effort MIME from a file extension, for inlining generated media. */
function guessMediaMime(p: string): string {
  const ext = p.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "bmp": return "image/bmp";
    case "svg": return "image/svg+xml";
    case "mp4":
    case "m4v": return "video/mp4";
    case "mov": return "video/quicktime";
    case "webm": return "video/webm";
    default: return "image/png";
  }
}

export class GrokSidebar implements vscode.WebviewViewProvider {
  public static readonly viewId = "grok.chat";
  private view?: vscode.WebviewView;
  private client?: AcpClient;
  private output: vscode.OutputChannel;
  private chips: FileChip[] = [];
  private editorWatcher?: vscode.Disposable;
  private terminalManager = new TerminalManager();
  private voiceRecorder = new VoiceRecorder();
  private voiceTempPath?: string;
  private voiceStreamer?: VoiceStreamer;
  private voiceFinalizing = false;
  // Stored so a "grok send" can transparently restart a fresh stream (each
  // message = one clean utterance) without re-resolving the mic device.
  private voiceStreamCtx?: { key: string; ffmpegPath: string; device?: string; phrase: string; keyterms: string[] };
  /** Windows System.Speech continuous dictation (no xAI / ffmpeg). */
  private windowsVoice?: WindowsVoiceSession;
  private windowsVoicePhrase = DEFAULT_SEND_PHRASE;
  private windowsVoiceFinalizing = false;
  /** Accumulate agent prose this turn for optional Windows TTS. */
  private agentSpeakBuf = "";
  /** After a voice-submitted prompt, speak the agent reply via Windows TTS. */
  private speakNextAgentReply = false;
  private configWatcher?: vscode.Disposable;
  private autoApprove = false;
  private planActive = false;
  // Deferred post-turn action. The CLI's exit_plan_mode arrives *during* an
  // in-flight session/prompt, so we can't send a new prompt/set_mode from the
  // approval handler — we'd collide with the running turn. We stash the action
  // here and run it once the current prompt resolves (see handleSend).
  private afterTurn?: () => Promise<void>;
  private cliPath?: string;
  private lastCliVersion = "";
  private sessionStartPromise?: Promise<AcpClient | undefined>;
  private messageListener?: vscode.Disposable;
  private viewDisposeListener?: vscode.Disposable;
  private webviewHtmlSet = false;
  private connectionWatchdog?: ReturnType<typeof setTimeout>;
  private sessionBootstrapped = false;
  // Guards the silent grok-CLI auto-update so it runs at most once per activation.
  private cliUpdateChecked = false;
  private sessionGen = 0;
  private hasHistory = false;
  // True for the whole session-start window (spawn → newSession/load → primer).
  // Model/effort changes are settings that restart or race the session, so they
  // are ignored while priming — the webview also disables the controls (busy),
  // this is the host-side backstop for a click that slips through that window.
  private priming = false;
  // False until the hidden primer has been sent on THIS session load. The primer
  // is no longer sent at session start — it's deferred to the first outbound
  // prompt (ensurePrimed), so a startup or glance-only restore costs nothing.
  // It's (re-)sent on the first send of every load, new OR restored: a primer
  // buried in a restored session's replayed history isn't reliably honored by
  // grok (a /compact can drop it from effective context), so we re-assert it
  // once before the first post-restore turn rather than trusting history.
  private primed = false;
  private suppressContent = false;
  // Plan-reject specific suppression: drop streaming output (the false-approval
  // ramble) but let lifecycle events through so the webview clears `busy` and
  // re-enables the send button when the cancelled turn finally ends.
  private suppressPlanReject = false;
  private lastPlanText = "";
  // Plan text currently shown in the live exit_plan_mode card. Set when we post
  // the card to the webview, read by persistPlanVerdict when the user picks a
  // verdict, then cleared. Decoupled from lastPlanText (which gets nuked the
  // moment we render the card) so the saved history actually has content.
  private pendingPlanText = "";
  // Count of user messages that have entered this session (replayed + live).
  // Persisted on each resolved plan as `afterUserMessage` so the resume view
  // can render plan cards inline with the conversation rather than at the end.
  private userMessageCount = 0;
  // True while a sequence of user_message_chunk events is mid-flight, so we
  // only increment userMessageCount once per user message during replay.
  private inUserMessage = false;
  // True only while replaying a resumed session (session/load). grok ≥0.2.33
  // echoes the *live* prompt back as user_message_chunk too, so this gates the
  // handler to replay-only — the live bubble already comes from send().
  private replaying = false;
  private activeSessionId?: string;
  private titleGenerated = false;
  private firstUserMessageForTitle?: string;

  constructor(
    private context: vscode.ExtensionContext,
    output: vscode.OutputChannel,
  ) {
    this.output = output;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const isFreshWebview = this.view !== view;
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "media"),
        vscode.Uri.joinPath(this.context.extensionUri, "resources"),
        // grok writes generated media under ~/.grok/sessions/<cwd>/<id>/{images,videos};
        // serving it via asWebviewUri (instead of a base64 data: URI) lets the
        // webview stream a multi-MB video from disk — see postGeneratedMedia.
        vscode.Uri.file(resolveGrokHome()),
      ],
    };
    this.messageListener?.dispose();
    this.messageListener = view.webview.onDidReceiveMessage((m: WebviewMsg) => void this.onMessage(m));
    this.viewDisposeListener?.dispose();
    this.viewDisposeListener = view.onDidDispose(() => {
      this.webviewHtmlSet = false;
      this.view = undefined;
    });
    if (isFreshWebview || !this.webviewHtmlSet) {
      view.webview.html = this.getHtml(view.webview);
      this.webviewHtmlSet = true;
      this.output.appendLine("[webview] HTML loaded — awaiting ready");
    } else {
      this.output.appendLine("[webview] re-resolved — syncing state (no reload)");
      void this.bootstrapSession().then(() => this.syncWebviewState());
    }
    void this.bootstrapSession();
    this.watchActiveEditor();
    // Re-tell the webview whether voice is set up when the relevant settings
    // change, so the mic button's "needs setup" hint updates without a reload.
    this.configWatcher?.dispose();
    this.configWatcher = vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        !IS_MARKETPLACE_BUILD &&
        (e.affectsConfiguration("grok.voiceApiKey") ||
          e.affectsConfiguration("grok.ffmpegPath") ||
          e.affectsConfiguration("grok.voiceSendPhrase") ||
          e.affectsConfiguration("grok.voiceEngine") ||
          e.affectsConfiguration("grok.voiceTts"))
      ) {
        this.postVoiceConfigured();
      }
    });
  }

  /**
   * Which STT backend to use. `auto` = Windows System.Speech on win32 (no API
   * key), otherwise xAI cloud STT. Explicit `windows` / `xai` override.
   */
  private resolveVoiceEngine(): "windows" | "xai" {
    if (IS_MARKETPLACE_BUILD) return "xai";
    const raw = (vscode.workspace.getConfiguration("grok").get<string>("voiceEngine", "auto") || "auto").toLowerCase();
    if (raw === "windows") return "windows";
    if (raw === "xai") return "xai";
    return process.platform === "win32" ? "windows" : "xai";
  }

  private voiceTtsEnabled(): boolean {
    return !!vscode.workspace.getConfiguration("grok").get<boolean>("voiceTts", true);
  }

  private onAgentTurnStart(): void {
    this.agentSpeakBuf = "";
  }

  /** After a voice-originated turn, read the agent reply with Windows SAPI. */
  private maybeSpeakAgentReply(): void {
    if (!this.speakNextAgentReply) {
      this.agentSpeakBuf = "";
      return;
    }
    this.speakNextAgentReply = false;
    if (!this.voiceTtsEnabled() || process.platform !== "win32") {
      this.agentSpeakBuf = "";
      return;
    }
    const plain = plainTextForTts(this.agentSpeakBuf);
    this.agentSpeakBuf = "";
    if (!plain) return;
    void speakWindowsTts(plain, { log: (m) => this.output.appendLine(m) });
  }

  insertActiveMention(opts?: { selection?: boolean; uri?: vscode.Uri }): void {
    const editor = vscode.window.activeTextEditor;
    const uri = opts?.uri ?? editor?.document.uri;
    if (!uri) return;
    const relPath = vscode.workspace.asRelativePath(uri);
    let selStart: number | undefined;
    let selEnd: number | undefined;
    if (opts?.selection && editor && !editor.selection.isEmpty) {
      selStart = editor.selection.start.line + 1;
      selEnd = editor.selection.end.line + 1;
    }
    this.chips.push(makeExplicitChip(uri.fsPath, relPath, selStart, selEnd));
    this.postChips();
    this.reveal();
  }

  newSession(): void {
    this.sessionBootstrapped = false;
    void this.startSession();
  }

  /** Send `/compact` with no file chips so grok intercepts the builtin. */
  compactConversation(): void {
    this.reveal();
    void this.handleSend("/compact", []);
  }

  async pickModel(): Promise<void> {
    if (!this.client || !this.client.availableModels.length) {
      vscode.window.showInformationMessage("Start a session first.");
      return;
    }
    const items = this.client.availableModels.map((m) => ({
      label: m.name ?? m.modelId,
      description: m.modelId === this.client!.currentModelId ? "$(check) current" : "",
      detail: m.description,
      modelId: m.modelId,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: "Pick a Grok model",
    });
    if (picked) await this.switchModel(picked.modelId);
  }

  /**
   * Switch the active model. Models belong to "agent types" (e.g. grok-build vs
   * cursor for the composer models); the CLI binds the agent at spawn and locks
   * it after the first turn, so a live `set_model` only works within the same
   * agent. When it's rejected for a cross-agent model we persist the choice and
   * restart — `newSession` re-applies it before the primer runs, while the agent
   * is still rebindable. Same-agent switches stay live (history intact).
   */
  async switchModel(modelId: string): Promise<void> {
    const client = this.client;
    // Ignore switches fired during the session-start window: the live set_model
    // would race the hidden primer (sometimes landing before the agent locks,
    // sometimes after — see research/model-switch-race-probe.cjs), making the
    // outcome unpredictable. The webview disables the control while busy; this
    // is the backstop for a click already in flight.
    if (!client || this.priming || modelId === client.currentModelId) return;
    const cfg = vscode.workspace.getConfiguration("grok");
    try {
      await client.setModel(modelId);
      await cfg.update("defaultModel", modelId, vscode.ConfigurationTarget.Global);
    } catch (e) {
      if (!isIncompatibleAgentError(e)) {
        vscode.window.showErrorMessage(`Failed to set model: ${(e as Error).message}`);
        return;
      }
      if (!this.hasHistory) {
        await cfg.update("defaultModel", modelId, vscode.ConfigurationTarget.Global);
        await this.startSession();
        return;
      }
      const mode = await this.pickRestartMode("Switching to this model requires a new session.");
      if (!mode) return; // dismissed — keep the current model
      await cfg.update("defaultModel", modelId, vscode.ConfigurationTarget.Global);
      await this.restartSession(mode);
    }
  }

  openModePopover(): void {
    this.reveal();
    this.post({ type: "openModePopover" });
  }

  openModelPopover(): void {
    this.reveal();
    this.post({ type: "openModelPopover" });
  }

  uploadFiles(): void {
    void this.pickFileFromComputer();
  }

  attachActiveFile(): void {
    this.addActiveEditorChip();
    this.reveal();
  }

  /**
   * Development / testing helper. Posts a realistic dummy `exitPlanRequest` so
   * the plan-review card (Approve / Reject / Cancel) appears in the webview.
   * Lets you exercise the three options, the feedback textarea, the resolved
   * state, and the downstream notice/mode logic without a live grok process.
   * The "Reject" button is the one labeled "Keep planning" in the real flow.
   */
  debugShowDummyPlan(): void {
    if (IS_MARKETPLACE_BUILD) return;
    const dummyPlan = `# Add structured logging to API client

## Summary
Introduce a small \`logger.ts\` module and instrument the HTTP layer. No behavior change for end users.

## Detailed steps
1. Create \`src/lib/logger.ts\` with info, warn, and error helpers.
2. Update \`src/api/client.ts\` (two call sites) to log request lifecycle events.
3. Add unit tests in \`tests/logger.test.ts\` covering formatting and levels.
4. Run the integration suite to confirm nothing regressed.

## Risk / notes
- Log volume may increase in development builds.
- Default log level stays unchanged in production.

See design doc for the full rollout diagram.`;

    this.post({
      type: "exitPlanRequest",
      req: {
        id: "dummy-plan-" + Date.now(),
        sessionId: this.activeSessionId || "dummy-session",
        plan: dummyPlan,
      },
    });

    // Make the bottom mode button reflect Plan during the manual test.
    this.post({ type: "modeChanged", modeId: "plan" });
  }

  /**
   * The mode the UI should show. Plan and YOLO are *client* states that the CLI
   * doesn't model (the CLI only knows agent/plan), so we derive the button label
   * here rather than echoing the CLI's raw mode id.
   */
  private displayMode(): "agent" | "plan" | "yolo" {
    if (this.planActive) return "plan";
    if (this.autoApprove) return "yolo";
    return "agent";
  }

  private postMode(): void {
    this.post({ type: "modeChanged", modeId: this.displayMode() });
  }

  /** Toggle the client-enforced plan gate and keep the live client in sync. */
  private setPlanActive(v: boolean): void {
    this.planActive = v;
    if (this.client) this.client.planActive = v;
    this.postMode();
  }

  async setMode(modeId: "agent" | "plan" | "yolo"): Promise<void> {
    // Agent/plan/yolo are mutually exclusive. Plan = client write/exec gate;
    // YOLO = auto-approve. Both ride on top of the CLI's agent mode, except
    // Plan which also tells the CLI to plan instead of act.
    if (modeId === "yolo") {
      this.autoApprove = true;
      this.setPlanActive(false); // posts displayMode → "yolo"
      if (this.client) {
        try { await this.client.setMode(ACT_MODE_ID); } catch { /* CLI stays put; gate is what matters */ }
      }
      return;
    }
    this.autoApprove = false;
    if (modeId === "plan") {
      this.setPlanActive(true); // posts displayMode → "plan"
      if (this.client) {
        try { await this.client.setMode("plan"); }
        catch (e) { vscode.window.showErrorMessage(`Couldn't switch mode: ${(e as Error).message}`); }
      }
      return;
    }
    // agent
    this.setPlanActive(false); // posts displayMode → "agent"
    if (this.client) {
      try { await this.client.setMode(ACT_MODE_ID); }
      catch (e) { vscode.window.showErrorMessage(`Couldn't switch mode: ${(e as Error).message}`); }
    }
  }

  /**
   * Resolve a plan-review card. The CLI's `exit_plan_mode` treats *any* response
   * as approval, so the protocol verdict is cosmetic — our gate is the real
   * decision. Crucially, this fires *during* the planning prompt's turn, so we
   * only respond here and defer any new prompt/set_mode to `afterTurn`, which
   * runs once that turn completes (handleSend).
   *
   * Three verdicts:
   *  - `approved`: drop gate, return CLI to act mode, send "implement now".
   *  - `rejected`: keep gate up. If the user left a comment, send it as a plain
   *    user message after the turn ends and let grok decide what to do next
   *    (re-plan, ask clarifying questions, etc.) — we don't force a specific
   *    "revise the plan" framing.
   *  - `abandoned`: drop gate (exit plan mode entirely), no follow-up prompt.
   *    The user wants to back out and continue freely.
   *
   * `rejected`/`abandoned` cut off the CLI's false-approval continuation via
   * `cancel()` + a content-only suppression flag. Lifecycle events
   * (`promptComplete`, `agentEnd`) still reach the webview so `busy` clears and
   * the send button re-enables when the cancelled turn finally ends.
   */
  private handleExitPlan(
    requestId: number | string,
    verdict: "approved" | "abandoned" | "rejected",
    comment?: string,
  ): void {
    const client = this.client;
    if (!client) return;
    const gen = this.sessionGen;
    client.respondExitPlan(requestId, verdict);
    this.persistPlanVerdict(verdict);

    const feedback = comment?.trim();

    if (verdict === "approved") {
      // Drop the gate now, then once the planning turn ends, return the CLI to
      // act mode and have it implement. The wire-level prompt uses the same
      // [Plan approved] marker the primer trained grok to recognize, so all
      // three verdicts speak a consistent protocol. If the user attached a
      // comment, post it as their user bubble immediately and append it to the
      // wire-level prompt — same pattern as reject/cancel.
      this.setPlanActive(false);
      if (feedback) {
        this.userMessageCount += 1;
        this.post({ type: "userMessage", text: feedback, chips: [] });
      }
      this.post({ type: "planProcessing" }); // indicator while we wait for grok
      const promptToGrok = feedback ? `[Plan approved] ${feedback}` : "[Plan approved]";
      this.afterTurn = async () => {
        try { await client.setMode(ACT_MODE_ID); } catch { /* CLI usually auto-exits already */ }
        this.post({ type: "agentStart" });
        try {
          await this.ensurePrimed(client, gen);
          if (gen !== this.sessionGen) return;
          const meta = await client.prompt(promptToGrok);
          if (gen !== this.sessionGen) return;
          this.post({ type: "agentEnd", meta });
        } catch (err) {
          if (gen !== this.sessionGen) return;
          const e = err as any;
          this.post({ type: "agentError", text: e?.data?.message ?? e?.message ?? String(err) });
        }
      };
      return;
    }

    // rejected / abandoned: cancel the in-flight turn and suppress its content
    // so the false-approval response doesn't reach the screen.
    void client.cancel();
    this.post({ type: "agentReset" });
    this.suppressPlanReject = true;

    // If the user attached a comment, post it as their user bubble IMMEDIATELY
    // (not deferred to afterTurn) so it lands in the conversation right after
    // the verdict click. Same text gets sent to grok later, verbatim — what the
    // user sees IS what grok receives, no wire-level boilerplate prefix.
    if (feedback) {
      this.userMessageCount += 1;
      this.post({ type: "userMessage", text: feedback, chips: [] });
      this.post({ type: "planProcessing" }); // grok will process this comment
    }

    if (verdict === "rejected") {
      // Stay in plan mode. The wire-level prompt is always prefixed with the
      // [Plan rejected] marker the primer trained grok to recognize — even when
      // the user typed a comment, grok needs the unambiguous verdict tag in
      // front of it to distinguish "Reject + free-form note" from a regular
      // user message. The webview's user bubble (posted earlier in this
      // function) still shows just the user's words.
      this.setPlanActive(true);
      if (!feedback) {
        this.post({
          type: "planNotice",
          text: "Plan rejected — staying in Plan mode. Grok is processing the rejection…",
        });
        this.post({ type: "planProcessing" });
      }
      const promptToGrok = feedback ? `[Plan rejected] ${feedback}` : "[Plan rejected]";
      this.afterTurn = async () => {
        this.suppressPlanReject = false;
        try { await client.setMode("plan"); } catch { /* gate still enforces */ }
        this.post({ type: "agentStart" });
        try {
          await this.ensurePrimed(client, gen);
          if (gen !== this.sessionGen) return;
          const meta = await client.prompt(promptToGrok);
          if (gen !== this.sessionGen) return;
          this.post({ type: "agentEnd", meta });
        } catch (err) {
          if (gen !== this.sessionGen) return;
          const e = err as any;
          this.post({ type: "agentError", text: e?.data?.message ?? e?.message ?? String(err) });
        }
      };
      return;
    }

    // abandoned: drop the gate, return to agent mode. The wire-level prompt is
    // always prefixed with the [Plan cancelled] marker (per the primer
    // contract). With a comment, the marker precedes the user's words; without
    // one, the marker stands alone.
    this.setPlanActive(false);
    if (!feedback) {
      this.post({
        type: "planNotice",
        text: "Plan abandoned — switched to Agent mode. Grok is processing the cancellation…",
      });
      this.post({ type: "planProcessing" });
    }
    const promptToGrok = feedback ? `[Plan cancelled] ${feedback}` : "[Plan cancelled]";
    this.afterTurn = async () => {
      this.suppressPlanReject = false;
      try { await client.setMode(ACT_MODE_ID); } catch { /* best-effort */ }
      this.post({ type: "agentStart" });
      try {
        const meta = await client.prompt(promptToGrok);
        if (gen !== this.sessionGen) return;
        this.post({ type: "agentEnd", meta });
      } catch (err) {
        if (gen !== this.sessionGen) return;
        const e = err as any;
        this.post({ type: "agentError", text: e?.data?.message ?? e?.message ?? String(err) });
      }
    };
  }

  /** Send the extension's standing instructions ("primer") to grok exactly once
   *  per grok session, lazily — right before the first outbound prompt that needs
   *  it, not at session start. The primer's user bubble and grok's ack are hidden
   *  from the live chat (suppressContent). A restored session already carries the
   *  primer in its replayed history, so it's marked primed during replay and is
   *  never re-sent. Best-effort: a failed primer leaves the session unprimed (the
   *  next outbound prompt retries) and never blocks the user's real prompt — the
   *  plan-gate, not the primer, is the actual enforcement. */
  private async ensurePrimed(client: AcpClient, gen: number): Promise<void> {
    if (this.primed) return;
    const prevSuppress = this.suppressContent;
    this.suppressContent = true;
    try {
      await client.prompt(GROK_PRIMER);
      if (gen === this.sessionGen) this.primed = true;
    } catch (e) {
      this.output.appendLine(`[primer] failed: ${(e as Error).message}`);
    } finally {
      this.suppressContent = prevSuppress;
    }
  }

  /** Persist this plan (text + verdict) so the resume view can replay every plan
   *  the user resolved in this session — grok's on-disk plan.md only retains the
   *  latest, so we'd otherwise lose plans the agent overwrote later. */
  private persistPlanVerdict(verdict: "approved" | "abandoned" | "rejected"): void {
    const sid = this.activeSessionId ?? this.client?.sessionId;
    if (!sid) return;
    const overrides = this.context.globalState.get<SessionMetaOverrides>(SESSION_META_KEY, {});
    const cur = overrides[sid] ?? {};
    const planText = this.pendingPlanText || "";
    this.pendingPlanText = "";
    const plans = appendPlanEntry(cur.plans, {
      text: planText,
      verdict,
      afterUserMessage: this.userMessageCount,
    });
    const next: SessionMetaOverrides = {
      ...overrides,
      [sid]: { ...cur, lastPlanVerdict: verdict, plans },
    };
    void this.context.globalState.update(SESSION_META_KEY, next);
  }

  /** Run and clear any deferred post-turn action set by `handleExitPlan`. */
  private async runAfterTurn(): Promise<void> {
    const fn = this.afterTurn;
    if (!fn) return;
    this.afterTurn = undefined;
    await fn();
  }

  /**
   * Forward generated media (grok's `/imagine` image or `/imagine-video` video)
   * to the webview. Remote URLs pass through as a link. File paths — how grok
   * writes media into its session dir — are served via `asWebviewUri` when they
   * live under a `localResourceRoots` entry (the grok home is one), so the
   * webview streams the file straight from disk. That matters for video: a
   * multi-MB clip base64-inlined into a single `postMessage` was silently
   * dropped, which is why `/imagine-video` never rendered. Files outside the
   * served roots fall back to a base64 `data:` URI. Best-effort: a failure just
   * drops the media rather than breaking the turn.
   */
  private async postGeneratedMedia(m: MediaRef, gen: number): Promise<void> {
    try {
      if (m.kind === "data") {
        this.post({ type: "media", media: m.media, src: `data:${m.mimeType};base64,${m.data}` });
        return;
      }
      if (m.kind === "uri") {
        this.post({ type: "media", media: m.media, url: m.uri });
        return;
      }
      const mime = m.mimeType || guessMediaMime(m.path);
      // Served from disk when the file is under a localResourceRoot (grok home):
      // the webview pulls bytes lazily, so even a big video renders.
      const webview = this.view?.webview;
      if (webview && this.isServableFromDisk(m.path)) {
        const src = webview.asWebviewUri(vscode.Uri.file(m.path)).toString();
        this.post({ type: "media", media: m.media, src, mimeType: mime, path: m.path });
        return;
      }
      // Outside the served roots — inline as base64 so it still renders.
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(m.path));
      if (gen !== this.sessionGen) return;
      const b64 = Buffer.from(bytes).toString("base64");
      this.post({ type: "media", media: m.media, src: `data:${mime};base64,${b64}`, path: m.path });
    } catch (e) {
      this.output.appendLine(`[media] failed to forward generated media: ${(e as Error).message}`);
    }
  }

  /** True when `p` resolves inside the grok home — the localResourceRoot grok
   * generated media lives under, so `asWebviewUri` can serve it from disk. */
  private isServableFromDisk(p: string): boolean {
    try {
      const root = path.resolve(resolveGrokHome());
      const rel = path.relative(root, path.resolve(p));
      return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  /**
   * Sign out of the Grok CLI (`grok logout` — clears `~/.grok/auth.json`). The
   * CLI owns auth, so we shell out to it, tear down the live session, and drop
   * the webview back to the auth-required onboarding state. Resolves issue #13.
   */
  async logout(): Promise<void> {
    const cliPath = this.cliPath || locateGrokCli(
      vscode.workspace.getConfiguration("grok").get<string>("cliPath", ""),
    );
    if (!cliPath) {
      this.post({ type: "onboarding", state: "missing-cli", platform: process.platform });
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      "Sign out of Grok? This clears the CLI's cached credentials.",
      { modal: true },
      "Sign Out",
    );
    if (choice !== "Sign Out") return;
    // Bump the generation + dispose the client first so its `exit` (and any
    // in-flight turn) doesn't race the onboarding state we're about to show.
    this.sessionGen++;
    this.client?.dispose();
    this.client = undefined;
    const term = vscode.window.createTerminal("Grok Logout");
    term.sendText(`"${cliPath}" logout`);
    this.post({ type: "clearMessages" });
    this.post({ type: "onboarding", state: "auth-required" });
  }

  dispose(): void {
    this.client?.dispose();
    this.messageListener?.dispose();
    this.viewDisposeListener?.dispose();
    if (this.connectionWatchdog) clearTimeout(this.connectionWatchdog);
    this.editorWatcher?.dispose();
    this.configWatcher?.dispose();
    this.terminalManager.disposeAll();
    this.voiceRecorder.cancel();
    this.voiceStreamer?.cancel();
    try { if (this.voiceTempPath) fs.unlinkSync(this.voiceTempPath); } catch { /* best effort */ }
  }

  // ---------- internals ----------

  private async ensureClient(): Promise<AcpClient | undefined> {
    if (this.client?.sessionId) return this.client;
    await this.bootstrapSession();
    return this.client;
  }

  /** Start grok once per activation — independent of webview ready/reload. */
  async bootstrapSession(): Promise<void> {
    if (this.client?.sessionId && this.activeSessionId) {
      this.syncWebviewState();
      return;
    }
    if (this.sessionStartPromise) {
      await this.sessionStartPromise;
      this.syncWebviewState();
      return;
    }
    if (this.sessionBootstrapped && !this.client) {
      // Prior bootstrap failed — allow retry from the webview.
      await this.startSession();
      this.syncWebviewState();
      return;
    }
    if (this.sessionBootstrapped) {
      this.syncWebviewState();
      return;
    }
    this.sessionBootstrapped = true;
    await this.startSession();
    this.syncWebviewState();
  }

  /**
   * Silently update the grok CLI when *our extension* was upgraded since the last
   * run (the user opted into silent updates). Runs once per activation, before we
   * spawn grok — so no grok process holds the binary open (matters on Windows) and
   * the next `initialize` reports the new version on the welcome screen. Never on a
   * fresh install (no prior version recorded), never blocking: a failed/slow update
   * is logged and we proceed with the current binary.
   */
  private async maybeUpdateCliOnUpgrade(cliPath: string): Promise<void> {
    if (this.cliUpdateChecked) return;
    this.cliUpdateChecked = true;
    const cfg = vscode.workspace.getConfiguration("grok");
    if (!cfg.get<boolean>("autoUpdateCliOnUpgrade", false)) {
      const current = (this.context.extension.packageJSON as { version?: string })?.version ?? "";
      void this.context.globalState.update(CLI_UPDATE_VERSION_KEY, current);
      return;
    }
    const current = (this.context.extension.packageJSON as { version?: string })?.version ?? "";
    const lastSeen = this.context.globalState.get<string>(CLI_UPDATE_VERSION_KEY);
    try {
      if (extensionWasUpgraded(lastSeen, current)) {
        this.output.appendLine(`Extension upgraded ${lastSeen} → ${current}; updating grok CLI (silent).`);
        this.post({ type: "cliUpdating" });
        try {
          const { stdout, stderr } = await execFileAsync(cliPath, ["update"], { timeout: 180_000 });
          if (stdout?.trim()) this.output.appendLine(stdout.trim());
          if (stderr?.trim()) this.output.appendLine(stderr.trim());
        } catch (e) {
          this.output.appendLine(`grok update failed (continuing with current binary): ${(e as Error).message}`);
        }
      }
    } finally {
      // Record the current version regardless, so a fresh install sets the baseline
      // (no update) and the *next* upgrade is the one that triggers.
      void this.context.globalState.update(CLI_UPDATE_VERSION_KEY, current);
    }
  }

  /**
   * On-demand "is a newer grok available?" check for the gear → About panel.
   * Read-only — `grok update --check --json` doesn't touch the binary, so it's
   * safe while a session is live. Posts a grokUpdateStatus back to the webview.
   */
  private async checkGrokUpdate(): Promise<void> {
    const cliPath = this.cliPath || locateGrokCli(
      vscode.workspace.getConfiguration("grok").get<string>("cliPath", ""),
    );
    if (!cliPath) {
      this.post({ type: "grokUpdateStatus", error: "grok CLI not found" });
      return;
    }
    try {
      const { stdout } = await execFileAsync(cliPath, ["update", "--check", "--json"], { timeout: 30_000 });
      const info = JSON.parse(stdout) as { currentVersion?: string; latestVersion?: string; updateAvailable?: boolean };
      this.post({
        type: "grokUpdateStatus",
        current: info.currentVersion ?? null,
        latest: info.latestVersion ?? null,
        updateAvailable: !!info.updateAvailable,
      });
    } catch (e) {
      this.output.appendLine(`grok update --check failed: ${(e as Error).message}`);
      this.post({ type: "grokUpdateStatus", error: (e as Error).message });
    }
  }

  /**
   * On-demand "Update Grok Build" from the About panel. grok holds its binary
   * open while running (a hard lock on Windows), so we tear the session down,
   * run `grok update`, then resume the *same* session on the fresh binary —
   * preserving the conversation. The welcome lifecycle (Updating… → Starting… →
   * Connected · v<new>) shows progress. cliUpdateChecked is already set, so
   * startSession's silent path won't re-run the update.
   */
  private async updateGrokCliOnDemand(): Promise<void> {
    const cliPath = this.cliPath || locateGrokCli(
      vscode.workspace.getConfiguration("grok").get<string>("cliPath", ""),
    );
    if (!cliPath) {
      this.post({ type: "onboarding", state: "missing-cli", platform: process.platform });
      return;
    }
    const resumeId = this.activeSessionId;
    // Free the binary: bump the generation so the disposed client's events are
    // ignored, then tear it down before the update replaces the executable.
    this.sessionGen++;
    this.client?.dispose();
    this.client = undefined;
    this.post({ type: "clearMessages" });
    this.post({ type: "cliUpdating" });
    try {
      const { stdout, stderr } = await execFileAsync(cliPath, ["update"], { timeout: 180_000 });
      if (stdout?.trim()) this.output.appendLine(stdout.trim());
      if (stderr?.trim()) this.output.appendLine(stderr.trim());
    } catch (e) {
      this.output.appendLine(`grok update failed: ${(e as Error).message}`);
      void vscode.window.showWarningMessage(`Grok Build update failed: ${(e as Error).message}`);
    }
    // Respawn on the (possibly) updated binary, resuming the same session.
    await this.startSession(resumeId);
  }

  /** Confirm a restart for a setting that only applies on a fresh session
   *  (reasoning effort, cross-agent model). Returns the chosen restart mode, or
   *  undefined if the user dismissed the dialog. */
  private async pickRestartMode(message: string): Promise<"clear" | "summarize" | undefined> {
    const choice = await vscode.window.showInformationMessage(
      message,
      "Summarize & Restart",
      "Just Restart",
    );
    if (!choice) return undefined;
    return choice === "Just Restart" ? "clear" : "summarize";
  }

  /** Restart the session. "clear" drops the visible history; "summarize" first
   *  captures a one-paragraph summary of the conversation and re-injects it as
   *  hidden context after the restart so the new session keeps the thread. */
  private async restartSession(mode: "clear" | "summarize"): Promise<void> {
    if (mode === "clear") {
      this.post({ type: "clearMessages" });
      await this.startSession();
      return;
    }
    const currentClient = this.client;
    this.post({ type: "summarizing" });
    const chunks: string[] = [];
    const captureChunk = (t: string) => chunks.push(t);
    currentClient?.on("messageChunk", captureChunk);
    this.suppressContent = true;
    try {
      await currentClient?.prompt(
        "Summarize our conversation so far in a concise paragraph. Be brief.",
      );
    } catch { /* best effort */ } finally {
      currentClient?.off("messageChunk", captureChunk);
      this.suppressContent = false;
    }
    const summary = chunks.join("").trim();

    await this.startSession(); // resets suppressContent to false

    if (summary && this.client) {
      this.post({ type: "sessionContext" });
      this.suppressContent = true;
      try {
        await this.ensurePrimed(this.client, this.sessionGen);
        await this.client.prompt(`[Context from previous session]\n${summary}`);
      } catch { /* best effort */ } finally {
        this.suppressContent = false;
      }
    }
  }

  private async startSession(
    resumeId?: string,
    opts?: { force?: boolean },
  ): Promise<AcpClient | undefined> {
    const force = opts?.force ?? true;
    if (this.sessionStartPromise) {
      this.output.appendLine("[session] startup in flight — awaiting existing attempt");
      const client = await this.sessionStartPromise;
      this.syncWebviewState();
      return client;
    }
    if (!force && this.client?.sessionId && this.activeSessionId) {
      this.output.appendLine("[session] reusing live client — syncing webview");
      this.syncWebviewState();
      return this.client;
    }
    this.sessionStartPromise = this.doStartSession(resumeId);
    try {
      return await this.sessionStartPromise;
    } finally {
      this.sessionStartPromise = undefined;
    }
  }

  private async doStartSession(resumeId?: string): Promise<AcpClient | undefined> {
    const gen = ++this.sessionGen;
    // Stop any in-progress voice capture so listening never carries across a
    // new/resumed/restarted session (covers New Session, history resume, and
    // model/effort restarts — all of which route through here).
    this.stopVoiceInput();
    this.client?.dispose();
    this.client = undefined;
    this.autoApprove = false;
    this.planActive = false;
    this.afterTurn = undefined;
    this.hasHistory = false;
    this.primed = false;
    this.suppressContent = false;
    this.suppressPlanReject = false;
    this.lastPlanText = "";
    this.pendingPlanText = "";
    this.userMessageCount = 0;
    this.inUserMessage = false;
    this.activeSessionId = undefined;
    this.titleGenerated = false;
    this.firstUserMessageForTitle = undefined;
    this.priming = true;
    this.post({ type: "modeChanged", modeId: "agent" });
    if (resumeId) this.post({ type: "clearMessages" });

    // Lock the composer (spinner, disabled) for the whole session-start window —
    // start() + newSession()/load + primer — so a prompt can't be sent before
    // the session exists, which would otherwise throw "no session". primeGrok
    // clears it on success; the failure paths below clear it too.
    this.post({ type: "setBusy", value: true, locked: true });
    this.post({ type: "connectionState", state: "connecting" });
    if (this.connectionWatchdog) clearTimeout(this.connectionWatchdog);
    this.connectionWatchdog = setTimeout(() => {
      if (gen !== this.sessionGen) return;
      this.output.appendLine("[session] connection watchdog fired (45s)");
      this.post({
        type: "connectionState",
        state: "error",
        message: "Connection timed out — check Grok CLI and try again",
      });
      this.post({ type: "setBusy", value: false });
    }, 45_000);

    const cfg = vscode.workspace.getConfiguration("grok");
    const cliPath = locateGrokCli(cfg.get<string>("cliPath", ""));
    this.cliPath = cliPath || undefined;
    if (!cliPath) {
      if (gen === this.sessionGen) {
        this.post({ type: "connectionState", state: "error", message: "Grok CLI not found" });
        this.post({ type: "onboarding", state: "missing-cli", platform: process.platform });
      }
      if (gen === this.sessionGen) {
        if (this.connectionWatchdog) { clearTimeout(this.connectionWatchdog); this.connectionWatchdog = undefined; }
        this.priming = false;
        this.post({ type: "setBusy", value: false });
      }
      return undefined;
    }

    // Best-effort CLI update in the background — never block session startup.
    void this.maybeUpdateCliOnUpgrade(cliPath);
    if (gen !== this.sessionGen) {
      return undefined;
    }

    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const env = this.buildEnv(cwd);
    const effortStr = cfg.get<string>("defaultEffort", "");
    const effort = effortStr ? (effortStr as EffortLevel) : undefined;
    const client = new AcpClient({
      cliPath,
      cwd,
      env,
      effort,
      log: (msg) => this.output.appendLine(msg),
    });
    this.client = client;

    // fs handlers (mandatory — the agent calls these to read/write files)
    client.fsRead = async (p: string) => {
      try {
        const uri = vscode.Uri.file(p);
        const bytes = await vscode.workspace.fs.readFile(uri);
        return Buffer.from(bytes).toString("utf8");
      } catch {
        return fs.readFileSync(p, "utf8");
      }
    };
    client.fsWrite = async (p: string, content: string) => {
      try {
        const uri = vscode.Uri.file(p);
        const dir = vscode.Uri.file(path.dirname(p));
        await vscode.workspace.fs.createDirectory(dir);
        await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
      } catch {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content, "utf8");
      }
    };
    client.terminal = this.terminalManager;

    client.on("initialized", (init) => {
      if (gen !== this.sessionGen) return;
      const ver = init?.serverInfo?.version ?? init?.version ?? "";
      this.lastCliVersion = ver ? String(ver) : "";
      this.post({
        type: "initialized",
        info: {
          cliPath,
          cwd,
          version: this.lastCliVersion || null,
          init: { protocolVersion: init?.protocolVersion },
        },
      });
    });
    client.on("session", (res) => {
      if (gen !== this.sessionGen) return;
      if (res?.sessionId) this.activeSessionId = res.sessionId;
      this.post({
        type: "session",
        sessionId: res.sessionId,
        models: client.availableModels,
        currentModelId: client.currentModelId,
      });
    });
    client.on("modelChanged", (id) => {
      if (gen !== this.sessionGen) return;
      this.post({ type: "modelChanged", modelId: id });
    });
    client.on("modeChanged", (id) => {
      if (gen !== this.sessionGen) return;
      if (id === "plan") {
        // CLI entered plan mode (covers the agent self-initiating it from a
        // natural-language request). Raise our gate so the exit is enforced.
        this.autoApprove = false;
        this.setPlanActive(true);
      } else {
        // CLI reports a non-plan mode. Do NOT auto-drop the gate here: the buggy
        // exit_plan_mode emits "default" even when the user chose to keep
        // planning. The gate is lowered only by explicit user action (approve,
        // or pick Agent/YOLO). Just refresh the button label.
        this.postMode();
      }
    });
    client.on("commandsUpdate", (cmds) => {
      if (gen !== this.sessionGen) return;
      this.post({ type: "commandsUpdate", commands: cmds });
    });
    client.on("messageChunk", (text: string) => {
      if (gen !== this.sessionGen) return;
      this.inUserMessage = false;
      if (this.speakNextAgentReply && typeof text === "string") {
        this.agentSpeakBuf += text;
      }
      this.post({ type: "messageChunk", text });
    });
    client.on("userMessageChunk", (text: string) => {
      if (gen !== this.sessionGen) return;
      // grok ≥0.2.33 echoes the *live* prompt back as user_message_chunk; 0.2.3
      // did not (its comment here read "the agent never echoes them back"). The
      // live bubble + userMessageCount come from send(), so a forwarded live
      // echo would render a duplicate bubble and double-count. Only the CLI's
      // session/load *replay* should drive user bubbles from here.
      if (!this.replaying) return;
      // Our own hidden primer(s) replay as user messages. Don't count them toward
      // plan positions (the webview hides them too, via its matching
      // PRIMER_PATTERN) but DO forward so the webview can suppress the whole
      // primer turn (its bubble + grok's ack). We deliberately do NOT mark the
      // session primed from this: a primer buried in replayed history isn't
      // reliably honored by grok (a /compact can drop it), so the first
      // post-restore send re-primes instead of trusting the replay.
      if (!this.inUserMessage && isPrimerText(text)) {
        this.inUserMessage = true;
        this.post({ type: "userMessageChunk", text });
        return;
      }
      // The first chunk after a non-user chunk marks the start of a new user
      // message — count it so the next persisted plan knows where it lives.
      if (!this.inUserMessage) {
        this.userMessageCount += 1;
        this.inUserMessage = true;
      }
      this.post({ type: "userMessageChunk", text });
    });
    client.on("thoughtChunk", (text: string) => {
      if (gen !== this.sessionGen) return;
      this.inUserMessage = false;
      this.post({ type: "thoughtChunk", text });
    });
    client.on("mediaContent", (m: MediaRef) => {
      if (gen !== this.sessionGen) return;
      void this.postGeneratedMedia(m, gen);
    });
    client.on("toolCall", (u) => {
      if (gen !== this.sessionGen) return;
      this.inUserMessage = false;
      this.post({ type: "toolCall", call: u });
    });
    client.on("toolCallUpdate", (u) => {
      if (gen !== this.sessionGen) return;
      this.inUserMessage = false;
      this.post({ type: "toolCallUpdate", call: u });
    });
    client.on("plan", (u) => {
      if (gen !== this.sessionGen) return;
      // Stash plan text — x.ai/exit_plan_mode params are typically empty
      this.lastPlanText =
        (typeof u?.plan === "string" ? u.plan : "") ||
        (typeof u?.planText === "string" ? u.planText : "") ||
        (typeof u?.content === "string" ? u.content : "") ||
        (typeof u?.content?.text === "string" ? u.content.text : "");
      this.output.appendLine(`[plan] event payload keys: ${Object.keys(u ?? {}).join(", ")}`);
    });
    client.on("promptComplete", (meta) => {
      if (gen !== this.sessionGen) return;
      this.post({ type: "promptComplete", meta });
    });
    client.on("xaiNotification", (u) => {
      if (gen !== this.sessionGen) return;
      this.post({ type: "xaiNotification", update: u });
    });
    client.on("permissionRequest", (req: PermissionRequest) => {
      if (gen !== this.sessionGen) return;
      // While planning, decline any mutating permission outright. Agent mode
      // skips this prompt for edits it deems safe — the fs/terminal gate is the
      // real backstop — but if the CLI *does* ask, we say no without bothering
      // the user.
      if (this.planActive && shouldRejectPermission(req.toolCall?.kind, {
        active: true,
        workspaceRoot: cwd,
      })) {
        const rejectId = pickRejectOption(req.options);
        if (rejectId) {
          client.respondPermission(req.id, rejectId);
          this.post({
            type: "planNotice",
            text: `Plan mode declined a ${req.toolCall?.kind ?? "tool"} request — approve the plan first.`,
          });
          return;
        }
        // No decline option offered — fall through and let the user decide.
      }
      if (this.autoApprove) {
        const opt = req.options.find((o) => o.kind === "allow_always") ??
                    req.options.find((o) => o.kind === "allow_once");
        if (opt) { client.respondPermission(req.id, opt.optionId); return; }
      }
      this.post({ type: "permissionRequest", req });
    });
    client.on("mutationBlocked", (info: { kind: string; target: string }) => {
      if (gen !== this.sessionGen) return;
      this.post({ type: "planBlocked", kind: info.kind, target: info.target });
    });
    client.on("planFileContent", (content: string) => {
      if (gen !== this.sessionGen) return;
      if (typeof content === "string" && content.trim()) this.lastPlanText = content;
    });
    client.on("exitPlanRequest", (req: ExitPlanRequest) => {
      if (gen !== this.sessionGen) return;
      void this.postExitPlanRequest(req, gen);
    });
    client.on("questionRequest", (req: QuestionRequest) => {
      if (gen !== this.sessionGen) return;
      // Questions are read-only and need a human — surface them in every mode
      // (plan/YOLO included); there's no sensible auto-answer.
      this.post({ type: "questionRequest", req });
    });
    const onExit = (code: number | null) => {
      if (gen !== this.sessionGen) return; // suppress exit events from disposed/replaced clients
      this.post({ type: "exit", code });
    };
    client.on("exit", onExit);
    client.on("stderr", (text: string) => this.output.append(text));

    try {
      await client.start();
      if (gen !== this.sessionGen) { client.dispose(); return undefined; }
      const defaultModel = cfg.get<string>("defaultModel", "");
      if (resumeId) {
        // Queue any saved plans BEFORE replay starts so the webview can interleave
        // them inline with user messages as they replay (instead of dumping all
        // cards at the bottom).
        const overrides = this.context.globalState.get<SessionMetaOverrides>(SESSION_META_KEY, {});
        const saved = overrides[resumeId]?.plans ?? [];
        if (saved.length > 0) {
          this.post({ type: "planHistoryQueue", plans: await this.withPlanReviewPaths(saved, resumeId) });
          this.lastPlanText = saved[saved.length - 1].text;
        } else {
          // Legacy session (no per-plan persistence): fall back to the on-disk
          // latest plan, which we'll render at the bottom after replay.
          const planPath = path.join(sessionsDirFor(resolveGrokHome(process.env), cwd), resumeId, "plan.md");
          if (fs.existsSync(planPath)) {
            try {
              const planText = fs.readFileSync(planPath, "utf8");
              let snapshot: { path: string; name: string } | undefined;
              try {
                snapshot = await this.createPlanReviewSnapshot(planText, resumeId);
              } catch (e) {
                this.output.appendLine(`[plan-review] ${(e as Error).message}`);
              }
              this.post({
                type: "planHistoryQueue",
                plans: [{
                  text: planText,
                  verdict: undefined as any,
                  planPath: snapshot?.path,
                  planName: snapshot?.name,
                }],
              });
              this.lastPlanText = planText;
            } catch (e) {
              this.output.appendLine(`[plan-restore] ${(e as Error).message}`);
            }
          }
        }

        // Bracket the replay so the webview can render finalized "Thought"
        // headers (no elapsed time — the original timing isn't in the stream).
        this.post({ type: "historyReplay", active: true });
        this.replaying = true;
        try {
          await client.loadSession(resumeId, defaultModel || undefined);
        } catch (e) {
          // A resumed session's agent is fixed by its history, so a cross-agent
          // default model (e.g. a Composer model while resuming a grok-build
          // session, or vice-versa) can't be applied with a live set_model — it
          // errors MODEL_SWITCH_INCOMPATIBLE_AGENT. The session itself already
          // loaded and replayed; just keep its own model instead of letting the
          // whole resume crash with "Grok exited (code null)".
          if (!isIncompatibleAgentError(e)) throw e;
          this.output.appendLine(
            `[resume] kept the session's own model; default '${defaultModel}' needs a different agent`,
          );
        } finally {
          this.replaying = false;
          this.post({ type: "historyReplay", active: false });
        }
        this.activeSessionId = resumeId;
        this.titleGenerated = true; // existing session, name already in storage
        this.hasHistory = true;

        // Plan-gate restoration: the CLI replays its own current_mode_update
        // events during loadSession, which our modeChanged handler honors by
        // raising the gate. Override that here with the actual verdict-driven
        // decision (see plan-restore.ts) so a Cancelled or Approved session
        // doesn't come back stuck in Plan mode.
        const decision = decideRestoreState(saved);
        this.setPlanActive(decision.planActive);
        const targetMode = decision.cliMode === "plan" ? "plan" : ACT_MODE_ID;
        try { await client.setMode(targetMode); } catch { /* best-effort */ }
      } else {
        await client.newSession(defaultModel || undefined);
        this.activeSessionId = client.sessionId;
      }
      if (gen !== this.sessionGen) { client.dispose(); this.client = undefined; return undefined; }

      // Session is live — unlock the composer now. The "system prompt" (primer)
      // that teaches grok the plan-verdict protocol is no longer sent here; it's
      // deferred to the user's first real send (ensurePrimed), on a new OR
      // restored session. This drops the startup round-trip and the busy lock
      // that waited on it, and a glance-only restore costs nothing. See
      // src/grok-primer.ts.
      if (gen === this.sessionGen) {
        if (this.connectionWatchdog) { clearTimeout(this.connectionWatchdog); this.connectionWatchdog = undefined; }
        this.output.appendLine(`[session] connected (session=${client.sessionId}, v=${this.lastCliVersion || "?"})`);
        this.post({
          type: "connectionState",
          state: "connected",
          version: this.lastCliVersion,
          sessionId: client.sessionId,
        });
      }
      return client;
    } catch (err) {
      if (gen !== this.sessionGen) { client.dispose(); return undefined; }
      const msg = (err as any).message ?? String(err);
      const authRequired = /auth|unauthor|forbidden|401|403|api[_\s-]?key|credential|sign.?in/i.test(msg);
      if (authRequired) client.off("exit", onExit);
      client.dispose();
      this.client = undefined;
      if (this.connectionWatchdog) { clearTimeout(this.connectionWatchdog); this.connectionWatchdog = undefined; }
      this.output.appendLine(`[session] failed: ${msg}`);
      this.post({ type: "connectionState", state: "error", message: msg });
      if (authRequired) {
        this.post({ type: "onboarding", state: "auth-required", message: msg });
      } else {
        this.post({ type: "error", text: `Failed to start Grok: ${msg}` });
      }
      return undefined;
    } finally {
      if (gen === this.sessionGen) {
        this.priming = false;
        this.post({ type: "setBusy", value: false });
        this.syncWebviewState();
      }
    }
  }

  private async onMessage(msg: WebviewMsg): Promise<void> {
    switch (msg.type) {
      case "ready":
        this.postInitialState();
        break;
      case "send":
        await this.handleSend(msg.text, msg.chips);
        break;
      case "newSession":
        await this.startSession();
        break;
      case "cancel":
        await this.client?.cancel();
        break;
      case "pickModel":
        await this.pickModel();
        break;
      case "setMode":
        await this.setMode(msg.modeId);
        break;
      case "removeChip":
        this.chips = removeChip(this.chips, msg.id);
        this.postChips();
        break;
      case "toggleChip":
        this.chips = toggleChip(this.chips, msg.id);
        this.postChips();
        break;
      case "openFile": {
        const ref = parseFileRef(msg.path);
        let p = ref.path;
        if (!path.isAbsolute(p)) {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root) p = path.join(root, p);
        }
        const uri = vscode.Uri.file(p);
        if (ref.startLine != null) {
          const startLine = Math.max(0, ref.startLine - 1);
          const endLine = ref.endLine != null ? Math.max(startLine, ref.endLine - 1) : startLine;
          try {
            const doc = await vscode.workspace.openTextDocument(uri);
            await vscode.window.showTextDocument(doc, {
              selection: new vscode.Range(startLine, 0, endLine, Number.MAX_SAFE_INTEGER),
            });
          } catch {
            void vscode.commands.executeCommand("vscode.open", uri);
          }
        } else {
          void vscode.commands.executeCommand("vscode.open", uri);
        }
        break;
      }
      case "openUrl":
        void vscode.env.openExternal(vscode.Uri.parse(msg.url));
        break;
      case "openDiff":
        await this.openDiffEditor(msg.path, msg.oldText, msg.newText);
        break;
      case "dropFile":
        this.addDroppedFile(msg.path, msg.shift);
        break;
      case "pasteImage":
        await this.addPastedImage(msg.mimeType, msg.data, msg.name);
        break;
      case "dropFileBytes":
        await this.addDroppedFileBytes(msg.data, msg.name, msg.mimeType);
        break;
      case "clipboardWrite":
        try {
          await vscode.env.clipboard.writeText(msg.text ?? "");
        } catch (e) {
          this.output.appendLine(`[clipboard] write failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        break;
      case "clipboardRead": {
        let text = "";
        try {
          text = await vscode.env.clipboard.readText();
        } catch (e) {
          this.output.appendLine(`[clipboard] read failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        this.post({ type: "clipboardText", requestId: msg.requestId, text });
        break;
      }
      case "chatFocus":
        void vscode.commands.executeCommand("setContext", "grok.chatFocus", !!msg.focused);
        break;
      case "permissionAnswer":
        this.client?.respondPermission(msg.requestId, msg.optionId);
        break;
      case "exitPlanAnswer":
        this.handleExitPlan(msg.requestId, msg.verdict, msg.comment);
        break;
      case "questionAnswer":
        this.client?.respondQuestion(msg.requestId, msg.answers ?? {}, msg.annotations ?? {});
        break;
      case "questionCancel":
        this.client?.respondQuestionCancelled(msg.requestId);
        break;
      case "setModel":
        await this.switchModel(msg.modelId);
        break;
      case "setEffort": {
        if (this.priming) break; // ignore changes fired mid-session-start (see switchModel)
        const newLevel = msg.level;
        const cfg2 = vscode.workspace.getConfiguration("grok");

        if (!this.hasHistory || !this.client) {
          await cfg2.update("defaultEffort", newLevel, vscode.ConfigurationTarget.Global);
          await this.startSession();
          break;
        }

        const mode = await this.pickRestartMode("Changing reasoning effort requires restarting the session.");
        if (!mode) break; // dismissed
        await cfg2.update("defaultEffort", newLevel, vscode.ConfigurationTarget.Global);
        await this.restartSession(mode);
        break;
      }
      case "openGlobalConfig": {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        const globalCfg = path.join(home, ".grok", "config.toml");
        if (!fs.existsSync(globalCfg)) {
          fs.mkdirSync(path.dirname(globalCfg), { recursive: true });
          fs.writeFileSync(globalCfg, "# Grok global configuration\n");
        }
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(globalCfg));
        break;
      }
      case "openProjectConfig": {
        const cwd2 = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
        const projCfg = path.join(cwd2, ".grok", "config.toml");
        if (!fs.existsSync(projCfg)) {
          fs.mkdirSync(path.dirname(projCfg), { recursive: true });
          fs.writeFileSync(projCfg, "# Grok project configuration\n# MCP servers here apply to this workspace only.\n");
        }
        await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(projCfg));
        break;
      }
      case "runMcpList": {
        // Run grok as the terminal's own process (shellPath/shellArgs) rather than
        // typing a quoted path into the user's shell. On Windows the default
        // terminal is PowerShell, which parses `"C:\…\grok.exe" mcp list` as a
        // string literal and errors "Unexpected token". Launching the binary
        // directly sidesteps shell quoting entirely and behaves the same on
        // PowerShell, cmd, and POSIX shells.
        const mcpCli = this.cliPath || locateGrokCli(
          vscode.workspace.getConfiguration("grok").get<string>("cliPath", ""),
        );
        const mcpCwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const term = mcpCli
          ? vscode.window.createTerminal({ name: "Grok MCP", shellPath: mcpCli, shellArgs: ["mcp", "list"], cwd: mcpCwd })
          : vscode.window.createTerminal("Grok MCP");
        term.show();
        if (!mcpCli) term.sendText("grok mcp list");
        break;
      }
      case "showLogs":
        this.output.show();
        break;
      case "runInstallCmd": {
        void vscode.env.openExternal(vscode.Uri.parse("https://x.ai/cli"));
        break;
      }
      case "runGrokLogin": {
        const cliPath = this.cliPath || locateGrokCli(
          vscode.workspace.getConfiguration("grok").get<string>("cliPath", ""),
        );
        if (!cliPath) {
          this.post({ type: "onboarding", state: "missing-cli" });
          break;
        }
        const term = vscode.window.createTerminal({
          name: "Grok Login", shellPath: cliPath, shellArgs: ["login"],
        });
        term.show();
        break;
      }
      case "recheckConnection":
        await this.startSession();
        break;
      case "logout":
        await this.logout();
        break;
      case "checkGrokUpdate":
        await this.checkGrokUpdate();
        break;
      case "updateGrok":
        await this.updateGrokCliOnDemand();
        break;
      case "listSessions":
        this.postSessionsList();
        break;
      case "resumeSession":
        await this.startSession(msg.id);
        break;
      case "renameSession":
        this.renameSession(msg.id, msg.name);
        break;
      case "deleteSession":
        await this.deleteSession(msg.id, msg.name);
        break;
      case "pickFile":
        await this.pickFileFromComputer();
        break;
      case "attachActiveFile":
        this.attachActiveFile();
        break;
      case "attachActiveSelection":
        this.insertActiveMention({ selection: true });
        this.reveal();
        break;
      case "voiceStart":
        await this.handleVoiceStart();
        break;
      case "voiceStop":
        await this.handleVoiceStop();
        break;
    }

  }

  private postSessionsList(): void {
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const overrides = this.context.globalState.get<SessionMetaOverrides>(SESSION_META_KEY, {});
    const entries = listSessions({
      fs: defaultFs,
      grokHome: resolveGrokHome(process.env),
      cwd,
      overrides,
      log: (m) => this.output.appendLine(m),
    });
    this.post({
      type: "sessions",
      entries,
      activeId: this.activeSessionId,
    });
  }

  private renameSession(id: string, name: string): void {
    const overrides = this.context.globalState.get<SessionMetaOverrides>(SESSION_META_KEY, {});
    const trimmed = (name || "").trim();
    const next: SessionMetaOverrides = { ...overrides };
    if (!trimmed) {
      const cur = next[id];
      if (cur) {
        const { customName: _drop, ...rest } = cur;
        if (Object.keys(rest).length === 0) delete next[id];
        else next[id] = rest;
      }
    } else {
      next[id] = { ...(next[id] ?? {}), customName: trimmed };
    }
    void this.context.globalState.update(SESSION_META_KEY, next);
    this.postSessionsList();
  }

  private async deleteSession(id: string, name?: string): Promise<void> {
    const label = name ? `session "${name}"` : "this session";
    const choice = await vscode.window.showWarningMessage(
      `Delete ${label}? This cannot be undone.`,
      { modal: true },
      "Delete",
    );
    if (choice !== "Delete") return;
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    try {
      deleteSessionDir({
        fs: defaultFs,
        grokHome: resolveGrokHome(process.env),
        cwd,
        id,
      });
    } catch (e) {
      this.output.appendLine(`[sessions] delete failed for ${id}: ${(e as Error).message}`);
    }
    const overrides = this.context.globalState.get<SessionMetaOverrides>(SESSION_META_KEY, {});
    if (overrides[id]) {
      const next = { ...overrides };
      delete next[id];
      void this.context.globalState.update(SESSION_META_KEY, next);
    }
    if (this.activeSessionId === id) {
      await this.startSession();
    }
    this.postSessionsList();
  }

  private async pickFileFromComputer(): Promise<void> {
    // Windows/Linux: canSelectFiles + canSelectFolders together forces a
    // *folder-only* dialog (VS Code API). Files grey out / cannot be chosen.
    // Prefer file selection; folders aren't needed for chat context chips.
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      openLabel: "Add to chat",
      defaultUri: workspaceRoot,
      filters: {
        Images: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"],
        Documents: ["pdf", "docx", "txt", "md", "csv", "xlsx"],
        Code: ["ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "json", "dart", "php"],
        "All files": ["*"],
      },
    });
    if (!picked || picked.length === 0) return;
    for (const uri of picked) {
      this.addDroppedFile(uri.fsPath, false);
    }
    this.reveal();
  }

  /** Resolve the Speech-to-Text key from settings or the host environment. */
  private resolveVoiceApiKey(cwd: string): string | undefined {
    if (IS_MARKETPLACE_BUILD) return undefined;
    const setting = vscode.workspace.getConfiguration("grok").get<string>("voiceApiKey", "");
    const env = { ...process.env, ...readWorkspaceDotEnv(cwd) } as Record<string, string | undefined>;
    return resolveVoiceKey({ setting, env });
  }

  /** Tell the webview whether voice is ready (Windows speech or an xAI STT key). */
  private postVoiceConfigured(): void {
    if (IS_MARKETPLACE_BUILD) {
      this.post({ type: "voiceConfigured", value: false, sendPhrase: DEFAULT_SEND_PHRASE });
      return;
    }
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const cfg = vscode.workspace.getConfiguration("grok");
    const engine = this.resolveVoiceEngine();
    const ready = engine === "windows" || !!this.resolveVoiceApiKey(cwd);
    this.post({
      type: "voiceConfigured",
      value: ready,
      sendPhrase: cfg.get<string>("voiceSendPhrase", DEFAULT_SEND_PHRASE),
    });
  }

  /** Show actionable guidance for setting up the voice API key. */
  private async promptVoiceKeySetup(): Promise<void> {
    if (IS_MARKETPLACE_BUILD) return;
    const pick = await vscode.window.showErrorMessage(
      "Voice input needs an xAI Speech-to-Text key (or set grok.voiceEngine to \"windows\" for free system speech). Set the grok.voiceApiKey setting in VS Code (separate from your Grok CLI login).",
      "Open Settings",
      "Get a Key",
    );
    if (pick === "Open Settings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "grok.voiceEngine");
    } else if (pick === "Get a Key") {
      await vscode.env.openExternal(vscode.Uri.parse("https://console.x.ai"));
    }
  }

  /** Begin recording the microphone (in the extension host — the webview can't
   *  reach the mic). The webview has already flipped its button to "listening";
   *  on any setup failure we send `voiceError` to reset it. */
  private async handleVoiceStart(): Promise<void> {
    if (IS_MARKETPLACE_BUILD) {
      this.post({ type: "voiceError" });
      return;
    }
    // Prefer Windows System.Speech on win32 (auto) — no API key / ffmpeg.
    if (this.resolveVoiceEngine() === "windows") {
      await this.startWindowsVoice();
      return;
    }
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const key = this.resolveVoiceApiKey(cwd);
    if (!key) {
      void this.promptVoiceKeySetup();
      this.post({ type: "voiceError" });
      return;
    }
    const cfg = vscode.workspace.getConfiguration("grok");
    const ffmpegPath = cfg.get<string>("ffmpegPath", "") || "ffmpeg";
    const device = cfg.get<string>("voiceInputDevice", "") || undefined;

    // Streaming (default): live transcription over the STT WebSocket, so "grok
    // send" can submit hands-free without a stop-click. Batch is the fallback.
    if (cfg.get<boolean>("voiceStreaming", true)) {
      await this.startVoiceStream(key, ffmpegPath, device, cfg);
      return;
    }

    const tmp = path.join(os.tmpdir(), `grok-voice-${Date.now()}.wav`);
    try {
      await this.voiceRecorder.start({ ffmpegPath, outputPath: tmp, device, log: (m) => this.output.appendLine(m) });
      this.voiceTempPath = tmp;
      this.post({ type: "voiceState", status: "listening" });
    } catch (e) {
      const msg = (e as Error).message;
      this.output.appendLine(`[voice] start failed: ${msg}`);
      // ffmpeg-missing is the common, fixable case — offer a jump to its setting.
      if (/ffmpeg/i.test(msg)) {
        const pick = await vscode.window.showErrorMessage(msg, "Open Settings");
        if (pick === "Open Settings") {
          await vscode.commands.executeCommand("workbench.action.openSettings", "grok.ffmpegPath");
        }
      } else {
        vscode.window.showErrorMessage(msg);
      }
      this.post({ type: "voiceError" });
    }
  }

  /** Windows System.Speech continuous dictation (mic → partials → composer). */
  private async startWindowsVoice(): Promise<void> {
    this.stopVoiceInput();
    const cfg = vscode.workspace.getConfiguration("grok");
    const phrase = cfg.get<string>("voiceSendPhrase", DEFAULT_SEND_PHRASE);
    this.windowsVoicePhrase = phrase;
    this.windowsVoiceFinalizing = false;
    const session = new WindowsVoiceSession();
    this.windowsVoice = session;
    const isCurrent = () => this.windowsVoice === session;

    session.on("partial", (ev: { text: string; speechFinal: boolean }) => {
      if (!isCurrent()) return;
      this.post({ type: "voicePartial", text: ev.text });
      if (ev.speechFinal && phrase) {
        const parsed = parseVoiceCommand(ev.text, phrase);
        if (parsed.send) this.commitWindowsVoice(parsed.text);
      }
    });
    session.on("error", (e: Error) => {
      if (!isCurrent()) return;
      this.output.appendLine(`[voice:win] ${e.message}`);
      if (!this.windowsVoiceFinalizing) {
        vscode.window.showErrorMessage(`Windows speech failed: ${e.message}`);
        this.post({ type: "voiceError" });
      }
      this.windowsVoice = undefined;
    });
    session.on("ended", () => {
      if (isCurrent() && !this.windowsVoiceFinalizing) {
        void this.finalizeWindowsVoice();
      }
    });

    try {
      await session.start({ log: (m) => this.output.appendLine(m) });
      if (!isCurrent()) {
        session.cancel();
        return;
      }
      this.post({ type: "voiceState", status: "listening" });
    } catch (e) {
      if (!isCurrent()) return;
      this.windowsVoice = undefined;
      const msg = (e as Error).message;
      this.output.appendLine(`[voice:win] start failed: ${msg}`);
      vscode.window.showErrorMessage(msg);
      this.post({ type: "voiceError" });
    }
  }

  /** "grok send" under Windows speech: submit and keep listening. */
  private commitWindowsVoice(text: string): void {
    const old = this.windowsVoice;
    this.windowsVoice = undefined;
    old?.cancel();
    if (text.trim()) {
      this.speakNextAgentReply = this.voiceTtsEnabled();
      this.post({ type: "voiceSubmit", text: text.trim() });
    }
    void this.startWindowsVoice();
  }

  private async finalizeWindowsVoice(): Promise<void> {
    if (this.windowsVoiceFinalizing) return;
    this.windowsVoiceFinalizing = true;
    const session = this.windowsVoice;
    this.windowsVoice = undefined;
    if (!session) {
      this.windowsVoiceFinalizing = false;
      return;
    }
    this.post({ type: "voiceState", status: "transcribing" });
    let finalText = "";
    try {
      finalText = await session.stop();
    } catch {
      finalText = session.transcript;
    }
    const phrase = this.windowsVoicePhrase || DEFAULT_SEND_PHRASE;
    const { text, send } = parseVoiceCommand(finalText, phrase);
    this.windowsVoiceFinalizing = false;
    if (!text && !send) {
      this.post({ type: "voiceError" });
      return;
    }
    if (send || text) this.speakNextAgentReply = this.voiceTtsEnabled();
    this.post({ type: "voiceTranscript", text, send });
  }

  /** Begin a hands-free streaming session. Resolves the mic device once, then
   *  opens a stream; each "grok send" commits the message and restarts a fresh
   *  stream so the mic keeps listening with zero clicks. */
  private async startVoiceStream(
    key: string,
    ffmpegPath: string,
    device: string | undefined,
    cfg: vscode.WorkspaceConfiguration,
  ): Promise<void> {
    const phrase = cfg.get<string>("voiceSendPhrase", DEFAULT_SEND_PHRASE);
    // Bias the model toward the send phrase + "Grok" so it spells them right
    // (fixes the "grok send" → "gronsent" mishearing).
    const keyterms = [...new Set([phrase, "Grok"].map((s) => (s || "").trim()).filter(Boolean))];
    // Resolve the Windows mic once so per-message restarts don't re-enumerate.
    let resolved = device;
    if (process.platform === "win32" && !resolved) {
      try { resolved = await resolveWindowsAudioDevice(ffmpegPath, (m) => this.output.appendLine(m)); } catch { /* streamer surfaces it */ }
    }
    this.voiceStreamCtx = { key, ffmpegPath, device: resolved, phrase, keyterms };
    this.voiceFinalizing = false;
    await this.openVoiceStream();
  }

  /** Open (or re-open after a "grok send") a streaming session from the stored
   *  context. Late events from a superseded streamer are ignored via identity. */
  private async openVoiceStream(): Promise<void> {
    const ctx = this.voiceStreamCtx;
    if (!ctx) return;
    const streamer = new VoiceStreamer();
    this.voiceStreamer = streamer;
    const isCurrent = () => this.voiceStreamer === streamer;

    streamer.on("partial", (ev: { text: string; speechFinal: boolean }) => {
      if (!isCurrent()) return;
      this.post({ type: "voicePartial", text: ev.text });
      // A finished utterance ending in the send phrase → submit + keep listening.
      if (ev.speechFinal && ctx.phrase) {
        const parsed = parseVoiceCommand(ev.text, ctx.phrase);
        if (parsed.send) this.commitVoiceStream(parsed.text);
      }
    });
    streamer.on("ended", () => {
      // Stream ended on its own (long silence hit the ffmpeg cap, or a device
      // drop): finalize whatever we have and go idle. The user re-clicks to resume.
      if (isCurrent()) void this.finalizeVoiceStream();
    });
    streamer.on("error", (e: Error) => {
      if (!isCurrent()) return;
      this.output.appendLine(`[voice] stream error: ${e.message}`);
      if (!this.voiceFinalizing) {
        vscode.window.showErrorMessage(`Voice transcription failed: ${e.message}`);
        this.post({ type: "voiceError" });
      }
      this.voiceStreamer = undefined;
      this.voiceStreamCtx = undefined;
    });

    try {
      await streamer.start({ ffmpegPath: ctx.ffmpegPath, apiKey: ctx.key, device: ctx.device, keyterms: ctx.keyterms, log: (m) => this.output.appendLine(m) });
      if (!isCurrent()) { streamer.cancel(); return; }
      this.post({ type: "voiceState", status: "listening" });
    } catch (e) {
      if (!isCurrent()) return;
      this.voiceStreamer = undefined;
      this.voiceStreamCtx = undefined;
      const msg = (e as Error).message;
      this.output.appendLine(`[voice] stream start failed: ${msg}`);
      if (/ffmpeg/i.test(msg)) {
        const pick = await vscode.window.showErrorMessage(msg, "Open Settings");
        if (pick === "Open Settings") {
          await vscode.commands.executeCommand("workbench.action.openSettings", "grok.ffmpegPath");
        }
      } else {
        vscode.window.showErrorMessage(msg);
      }
      this.post({ type: "voiceError" });
    }
  }

  /** "grok send": submit the message and KEEP listening by restarting a fresh
   *  stream (each message = one clean utterance). No clicks needed. */
  private commitVoiceStream(text: string): void {
    const old = this.voiceStreamer;
    this.voiceStreamer = undefined; // detach so late events are ignored
    old?.cancel();
    if (text.trim()) {
      this.speakNextAgentReply = this.voiceTtsEnabled();
      this.post({ type: "voiceSubmit", text: text.trim() });
    }
    void this.openVoiceStream(); // reuses cached device → fast restart
  }

  /** Stop streaming entirely (manual click, or a self-ended stream): finalize the
   *  remaining transcript and return to idle. */
  private async finalizeVoiceStream(): Promise<void> {
    if (this.voiceFinalizing) return;
    this.voiceFinalizing = true;
    const streamer = this.voiceStreamer;
    this.voiceStreamer = undefined;
    this.voiceStreamCtx = undefined;
    if (!streamer) { this.voiceFinalizing = false; return; }
    this.post({ type: "voiceState", status: "transcribing" });
    let finalText = "";
    try { finalText = await streamer.stop(); } catch { finalText = streamer.transcript; }
    const phrase = vscode.workspace.getConfiguration("grok").get<string>("voiceSendPhrase", DEFAULT_SEND_PHRASE);
    const { text, send } = parseVoiceCommand(finalText, phrase);
    this.voiceFinalizing = false;
    if (!text && !send) {
      this.post({ type: "voiceError" });
      return;
    }
    if (send || text) this.speakNextAgentReply = this.voiceTtsEnabled();
    this.post({ type: "voiceTranscript", text, send });
  }

  /** Hard-stop any voice capture (no transcript) and reset the mic to idle.
   *  Called on session switch/restart so listening never bleeds across sessions. */
  private stopVoiceInput(): void {
    const wasActive =
      !!this.voiceStreamer || this.voiceRecorder.active || !!this.windowsVoice;
    this.voiceStreamer?.cancel();
    this.voiceStreamer = undefined;
    this.voiceStreamCtx = undefined;
    this.voiceFinalizing = false;
    this.windowsVoiceFinalizing = false;
    this.windowsVoice?.cancel();
    this.windowsVoice = undefined;
    this.voiceRecorder.cancel();
    try { if (this.voiceTempPath) fs.unlinkSync(this.voiceTempPath); } catch { /* best effort */ }
    this.voiceTempPath = undefined;
    if (wasActive) this.post({ type: "voiceState", status: "idle" });
  }

  /** Stop recording, transcribe via xAI STT, and send the text to the composer. */
  private async handleVoiceStop(): Promise<void> {
    if (IS_MARKETPLACE_BUILD) {
      this.post({ type: "voiceError" });
      return;
    }
    // Windows system speech path.
    if (this.windowsVoice) {
      await this.finalizeWindowsVoice();
      return;
    }
    // Streaming path: finalize the live stream.
    if (this.voiceStreamer) {
      await this.finalizeVoiceStream();
      return;
    }
    if (!this.voiceRecorder.active) {
      this.post({ type: "voiceError" });
      return;
    }
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const key = this.resolveVoiceApiKey(cwd);
    if (!key) {
      this.voiceRecorder.cancel();
      this.post({ type: "voiceError" });
      return;
    }
    let wavPath: string;
    try {
      wavPath = await this.voiceRecorder.stop();
    } catch (e) {
      this.output.appendLine(`[voice] stop failed: ${(e as Error).message}`);
      vscode.window.showErrorMessage(`Voice recording failed: ${(e as Error).message}`);
      this.post({ type: "voiceError" });
      return;
    }
    this.post({ type: "voiceState", status: "transcribing" });
    try {
      const raw = await transcribeAudio(wavPath, key, (m) => this.output.appendLine(m));
      // Strip a trailing "grok send" (configurable) so dictation can submit
      // hands-free. The webview inserts `text` and, if `send`, fires the send.
      const sendPhrase = vscode.workspace.getConfiguration("grok").get<string>("voiceSendPhrase", DEFAULT_SEND_PHRASE);
      const { text, send } = parseVoiceCommand(raw, sendPhrase);
      if (!text && !send) {
        vscode.window.showInformationMessage("Voice input: nothing was transcribed (silence?).");
        this.post({ type: "voiceError" });
        return;
      }
      if (send || text) this.speakNextAgentReply = this.voiceTtsEnabled();
      this.post({ type: "voiceTranscript", text, send });
    } catch (e) {
      this.output.appendLine(`[voice] transcription failed: ${(e as Error).message}`);
      vscode.window.showErrorMessage((e as Error).message);
      this.post({ type: "voiceError" });
    } finally {
      try { if (this.voiceTempPath) fs.unlinkSync(this.voiceTempPath); } catch { /* best effort */ }
      this.voiceTempPath = undefined;
    }
  }

  private async openDiffEditor(filePath: string, oldText: string, newText: string): Promise<void> {
    const tmp = vscode.Uri.parse(`untitled:${filePath}.before`);
    const after = vscode.Uri.file(filePath);
    // Write oldText into a virtual untitled doc, then diff against the file on disk that contains newText.
    const beforeDoc = await vscode.workspace.openTextDocument({ content: oldText, language: "plaintext" });
    const afterDoc = await vscode.workspace.openTextDocument({ content: newText, language: "plaintext" });
    await vscode.commands.executeCommand(
      "vscode.diff",
      beforeDoc.uri,
      afterDoc.uri,
      `Grok proposed: ${path.basename(filePath)}`,
    );
    // (tmp/after refs intentionally unused — we use openTextDocument's auto URIs)
    void tmp; void after;
  }

  private async postExitPlanRequest(req: ExitPlanRequest, gen: number): Promise<void> {
    const plan = req.plan || this.lastPlanText;
    let snapshot: { path: string; name: string } | undefined;
    try {
      snapshot = await this.createPlanReviewSnapshot(plan);
    } catch (e) {
      this.output.appendLine(`[plan-review] ${(e as Error).message}`);
    }
    if (gen !== this.sessionGen) return;
    // Hold onto the plan text until the user picks a verdict so persistPlanVerdict
    // can save it. Cleared (via resolved/pending) so the next plan starts fresh.
    this.pendingPlanText = plan;
    this.lastPlanText = "";
    this.post({
      type: "exitPlanRequest",
      req: { ...req, plan, planPath: snapshot?.path, planName: snapshot?.name },
    });
  }

  private async withPlanReviewPaths<T extends { text: string }>(
    plans: T[],
    sessionId?: string,
  ): Promise<Array<T & { planPath?: string; planName?: string }>> {
    const out: Array<T & { planPath?: string; planName?: string }> = [];
    for (const plan of plans) {
      try {
        const snapshot = await this.createPlanReviewSnapshot(plan.text, sessionId);
        out.push({ ...plan, planPath: snapshot.path, planName: snapshot.name });
      } catch (e) {
        this.output.appendLine(`[plan-review] ${(e as Error).message}`);
        out.push(plan);
      }
    }
    return out;
  }

  private async createPlanReviewSnapshot(plan: string, sessionId?: string): Promise<{ path: string; name: string }> {
    const content = plan && plan.trim() ? plan : "(empty plan)\n";
    const sessionPart = sanitizePlanReviewFilePart(
      sessionId ?? this.activeSessionId ?? this.client?.sessionId ?? "session",
    ).slice(0, 80);
    const dir = vscode.Uri.joinPath(this.context.globalStorageUri, "plan-reviews", sessionPart);
    await vscode.workspace.fs.createDirectory(dir);
    const uri = await this.uniquePlanReviewUri(dir, `${planReviewFileBaseName(content)}.md`);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
    return { path: uri.fsPath, name: path.basename(uri.fsPath) };
  }

  private async uniquePlanReviewUri(dir: vscode.Uri, fileName: string): Promise<vscode.Uri> {
    const ext = path.extname(fileName);
    const stem = path.basename(fileName, ext);
    for (let i = 0; i < 100; i += 1) {
      const suffix = i === 0 ? "" : `-${i + 1}`;
      const uri = vscode.Uri.joinPath(dir, `${stem}${suffix}${ext}`);
      try {
        await vscode.workspace.fs.stat(uri);
      } catch {
        return uri;
      }
    }
    return vscode.Uri.joinPath(dir, `${stem}-${Date.now()}${ext}`);
  }

  private addDroppedFile(absPath: string, shiftHeld: boolean): void {
    // Webview drag-drop on Windows often yields `/C:/...` (from file:///…);
    // existsSync fails silently unless we normalize first.
    const resolved = normalizeAttachPath(absPath);
    if (!resolved || !fs.existsSync(resolved)) {
      this.output.appendLine(
        `[attach] path not found: raw=${JSON.stringify(absPath)} normalized=${JSON.stringify(resolved)}`,
      );
      void vscode.window.showWarningMessage(
        `Couldn't attach file (path not found). Try + → Upload files, or paste an image with Ctrl+V.`,
      );
      return;
    }
    const uri = vscode.Uri.file(resolved);
    const relPath = vscode.workspace.asRelativePath(uri);
    if (shiftHeld) {
      // Only read the whole file (to count lines for an inline selection) when
      // it's small enough not to freeze the host thread. Large files fall back
      // to a plain no-selection chip.
      let totalLines: number | undefined;
      try {
        if (shouldReadFileInline(fs.statSync(resolved).size)) {
          totalLines = fs.readFileSync(resolved, "utf8").split("\n").length;
        }
      } catch {
        /* fall back to a no-selection chip */
      }
      this.chips.push(
        totalLines != null
          ? makeExplicitChip(resolved, relPath, 1, totalLines)
          : makeExplicitChip(resolved, relPath),
      );
    } else {
      this.chips.push(makeExplicitChip(resolved, relPath));
    }
    this.postChips();
    this.output.appendLine(`[attach] chip added: ${resolved}`);
  }

  /**
   * Persist a clipboard image (from the webview paste handler) into global
   * storage and attach it as a normal file chip.
   */
  private async addPastedImage(
    mimeType: string,
    base64: string,
    name?: string,
  ): Promise<void> {
    await this.writeTempAttach(base64, name || "clipboard.png", mimeType, "clipboard-pastes");
  }

  /** Path-less drag-drop from the webview (Electron often strips File.path). */
  private async addDroppedFileBytes(
    base64: string,
    name?: string,
    mimeType?: string,
  ): Promise<void> {
    await this.writeTempAttach(base64, name || "dropped-file", mimeType, "dropped-files");
  }

  private async writeTempAttach(
    base64: string,
    name: string,
    mimeType: string | undefined,
    subdir: string,
  ): Promise<void> {
    if (!base64 || typeof base64 !== "string") {
      void vscode.window.showWarningMessage("Attachment was empty.");
      return;
    }
    try {
      const isImage = !!(mimeType && mimeType.startsWith("image/")) ||
        /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name);
      const ext = isImage
        ? mimeToImageExt(mimeType || "image/png")
        : (path.extname(name) || "");
      const safeName = (name || `attach${ext || ".bin"}`)
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
        .slice(0, 80);
      const stamp = Date.now();
      const fileName =
        ext && safeName.toLowerCase().endsWith(ext.toLowerCase())
          ? `${stamp}-${safeName}`
          : `${stamp}-${safeName}${ext}`;
      const dir = vscode.Uri.joinPath(this.context.globalStorageUri, subdir);
      await vscode.workspace.fs.createDirectory(dir);
      const uri = vscode.Uri.joinPath(dir, fileName);
      const buf = Buffer.from(base64, "base64");
      if (buf.length === 0) {
        void vscode.window.showWarningMessage("Attachment was empty.");
        return;
      }
      if (buf.length > 25 * 1024 * 1024) {
        void vscode.window.showWarningMessage("File is too large to attach (>25MB).");
        return;
      }
      await vscode.workspace.fs.writeFile(uri, buf);
      this.addDroppedFile(uri.fsPath, false);
      this.reveal();
      this.output.appendLine(`[attach] ${subdir} saved: ${uri.fsPath} (${buf.length} bytes)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[attach] temp attach failed: ${msg}`);
      void vscode.window.showErrorMessage(`Couldn't attach file: ${msg}`);
    }
  }

  private async handleSend(text: string, chips: FileChip[]): Promise<void> {
    const client = await this.ensureClient();
    if (!client) return;
    const gen = this.sessionGen;

    // Image chips → ACP image content blocks (real vision). Code/docs stay text.
    const { blocks, imageCount, warnings } = buildPromptBlocks(text, chips, {
      readFile: (p) => fs.readFileSync(p, "utf8"),
      readFileBase64: (p) => fs.readFileSync(p).toString("base64"),
      extName: (p) => path.extname(p),
      fileSize: (p) => fs.statSync(p).size,
    });
    for (const w of warnings) this.output.appendLine(`[attach] ${w}`);
    if (imageCount > 0) {
      this.output.appendLine(
        `[attach] sending ${imageCount} image block(s) via ACP vision (${blocks.length} content block(s) total)`,
      );
    }

    const slash = isSlashCommandText(text);
    const imagineSlash = slashCommandAllowsImages(text);
    // Non-imagine slash cmds must not ride file chips onto the wire, and they
    // shouldn't steal the chips the user still wants for the next real prompt.
    if (!slash || imagineSlash) {
      this.chips = [];
      this.postChips();
    }

    const isFirstSend = !this.hasHistory;
    this.hasHistory = true;
    if (isFirstSend && !slash) this.firstUserMessageForTitle = text;
    const sentChips = !slash || imagineSlash ? chips.filter((c) => !c.hidden) : [];
    this.userMessageCount += 1;
    this.inUserMessage = false; // live send isn't part of the streamed-chunk count path
    this.post({ type: "userMessage", text, chips: sentChips });
    this.onAgentTurnStart();
    this.post({ type: "agentStart" });

    try {
      // First real send of a fresh session: slip the hidden primer in as its own
      // turn first (no-op once primed / on a restored, already-primed session).
      // Slash builtins (`/compact`, `/context`, …) must stay the entire prompt
      // or grok will not intercept them — don't inject the primer ahead.
      if (!isSlashCommandText(text)) {
        await this.ensurePrimed(client, gen);
        if (gen !== this.sessionGen) return;
      }
      const meta = await client.prompt(blocks);
      if (gen !== this.sessionGen) return; // session was switched mid-turn
      // Skip agentEnd if a verdict was clicked mid-turn (afterTurn is queued).
      // Otherwise busy clears here, then the user could send during the brief
      // gap before afterTurn's own client.prompt starts. afterTurn emits its
      // own agentEnd at the end of its prompt, so busy stays true throughout.
      if (!this.afterTurn) {
        this.post({ type: "agentEnd", meta });
        this.maybeSpeakAgentReply();
      }
      this.maybeGenerateTitle();
    } catch (err) {
      if (gen !== this.sessionGen) return; // prompt rejected because we disposed the old client — don't leak the error into the new session
      const e = err as any;
      const message = e?.data?.message ?? e?.message ?? String(err);
      this.speakNextAgentReply = false;
      this.agentSpeakBuf = "";
      this.post({ type: "agentError", text: message });
    } finally {
      // If the user approved/declined a plan mid-turn, the follow-up action was
      // deferred until now (a new prompt can't overlap the one above).
      try { await this.runAfterTurn(); }
      finally { this.suppressPlanReject = false; } // safety net for plan-reject suppression
    }
  }

  private maybeGenerateTitle(): void {
    if (this.titleGenerated) return;
    const sid = this.client?.sessionId ?? this.activeSessionId;
    const first = this.firstUserMessageForTitle;
    if (!sid || !first) return;
    this.titleGenerated = true;
    const overrides = this.context.globalState.get<SessionMetaOverrides>(SESSION_META_KEY, {});
    if (overrides[sid]?.customName) return;
    const cleaned = first.replace(/\s+/g, " ").trim();
    if (!cleaned) return;
    const title = cleaned.length > 50 ? cleaned.slice(0, 47) + "…" : cleaned;
    const next: SessionMetaOverrides = {
      ...overrides,
      [sid]: { ...(overrides[sid] ?? {}), customName: title },
    };
    void this.context.globalState.update(SESSION_META_KEY, next);
  }

  private postInitialState(): void {
    this.output.appendLine("[webview] ready");
    const cfg = vscode.workspace.getConfiguration("grok");
    if (cfg.get<boolean>("includeActiveFileByDefault", true)) {
      this.addActiveEditorChip();
    }
    void this.bootstrapSession();
  }

  /** Push host state to the webview without respawning grok. */
  private syncWebviewState(): void {
    const cfg = vscode.workspace.getConfiguration("grok");
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    this.post({
      type: "initialState",
      effort: cfg.get("defaultEffort", ""),
      cwd,
      useCtrlEnter: cfg.get("useCtrlEnterToSend", false),
      extVersion: (this.context.extension.packageJSON as { version?: string })?.version ?? "",
    });
    this.postVoiceConfigured();
    this.postMode();

    const live = this.client;
    if (live?.sessionId && this.activeSessionId) {
      this.post({
        type: "connectionState",
        state: "connected",
        version: this.lastCliVersion,
        sessionId: live.sessionId,
      });
      this.post({
        type: "session",
        sessionId: live.sessionId,
        models: live.availableModels,
        currentModelId: live.currentModelId,
      });
      this.post({ type: "commandsUpdate", commands: live.availableCommands });
      this.postChips();
      return;
    }
    if (this.priming) {
      this.post({ type: "connectionState", state: "connecting" });
      this.post({ type: "setBusy", value: true, locked: true });
    }
  }

  private postChips(): void {
    this.post({ type: "chips", chips: this.chips });
  }

  private static readonly SUPPRESS_TYPES = new Set([
    "messageChunk", "userMessageChunk", "thoughtChunk", "toolCall", "toolCallUpdate",
    "promptComplete", "xaiNotification", "userMessage", "agentStart", "agentEnd",
  ]);
  // Subset: content only, not lifecycle. Lets promptComplete/agentEnd through so
  // the webview's `busy` state clears when the false-approval turn ends.
  private static readonly PLAN_REJECT_SUPPRESS = new Set([
    "messageChunk", "userMessageChunk", "thoughtChunk", "toolCall", "toolCallUpdate", "xaiNotification",
  ]);

  private post(message: any): void {
    if (this.suppressContent && GrokSidebar.SUPPRESS_TYPES.has(message.type)) return;
    if (this.suppressPlanReject && GrokSidebar.PLAN_REJECT_SUPPRESS.has(message.type)) return;
    this.view?.webview.postMessage(message);
  }

  /**
   * Workbench keybindings for Ctrl/Cmd+C/V/X/A/Z/Y while Grok is focused.
   * VS Code/Cursor often never deliver those keys into the webview; the host
   * claims them when `focusedView == grok.chat || grok.chatFocus` and forwards here.
   */
  dispatchModKey(key: "c" | "v" | "x" | "a" | "z" | "y", shiftKey = false): void {
    this.post({ type: "modKey", key, shiftKey });
  }

  /** Show/focus the Grok webview panel (no-op until the view has been resolved once). */
  openPanel(): void {
    this.reveal();
  }

  private reveal(): void {
    this.view?.show?.(true);
  }

  private watchActiveEditor(): void {
    this.editorWatcher?.dispose();
    this.editorWatcher = vscode.window.onDidChangeActiveTextEditor(() => {
      const includeActive = vscode.workspace
        .getConfiguration("grok")
        .get<boolean>("includeActiveFileByDefault", true);
      if (!includeActive) return;
      this.chips = clearImplicitChips(this.chips);
      this.addActiveEditorChip();
    });
  }

  private addActiveEditorChip(): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "file") return;
    const relPath = vscode.workspace.asRelativePath(editor.document.uri);
    this.chips.push(makeImplicitChip(editor.document.uri.fsPath, relPath));
    this.postChips();
  }

  private buildEnv(cwd: string): NodeJS.ProcessEnv {
    const dotEnv = readWorkspaceDotEnv(cwd);
    const env: NodeJS.ProcessEnv = { ...process.env, ...dotEnv };

    if (!IS_MARKETPLACE_BUILD) {
      const genericKey = "XAI" + "_API_KEY";
      const cliKey = "GROK_CODE_" + genericKey;
      if (env[genericKey] && !env[cliKey]) {
        env[cliKey] = env[genericKey];
      }
    }

    if (Object.keys(dotEnv).length > 0) {
      this.output.appendLine(`[env] loaded ${Object.keys(dotEnv).length} workspace env var(s)`);
    }
    return env;
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const mediaUri = (file: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", file));
    const resourceUri = (file: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "resources", file));

    const grokMarkSvg = `<svg class="grok-mark-svg" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M17.559 6.552L17.583 6.542L17.598 6.575L16.98 7.496L16.586 8.187L16.426 8.555L16.356 8.762L16.26 9.177L16.223 9.706L16.24 10.052L16.307 10.466L16.488 11.226L16.531 11.549L16.554 11.917L16.534 12.447L16.486 12.815L16.413 13.161L16.317 13.482L16.165 13.875L16.021 14.174L15.819 14.519L15.587 14.842L15.378 15.095L15.05 15.424L14.797 15.635L14.52 15.834L14.175 16.042L13.783 16.232L13.185 16.436L12.586 16.554L11.964 16.59L11.596 16.575L11.227 16.529L10.813 16.438L10.513 16.347L10.168 16.208L9.869 16.063L9.592 15.908L9.357 15.74L10.099 15.268L10.513 15.06L10.698 15.009L10.813 15.016L11.135 15.122L11.435 15.19L11.872 15.238L12.148 15.234L12.54 15.197L13.024 15.077L13.415 14.916L13.714 14.753L14.083 14.483L14.382 14.194L14.641 13.875L14.875 13.483L15.075 12.999L15.149 12.723L15.195 12.447L15.22 11.94L15.172 11.48L15.102 11.18L14.965 10.789L14.867 10.605L14.797 10.553L14.682 10.571L14.451 10.714L10.698 13.514L10.398 13.722L10.345 13.713L10.436 13.598L10.997 13.027L15.073 8.939L17.537 6.567Z"/><path d="M11.765 7.519L12.218 7.512L12.494 7.535L12.816 7.58L13.277 7.694L13.691 7.834L14.059 8.002L14.382 8.18L14.636 8.341L14.686 8.394L14.29 8.657L13.83 8.93L13.599 9.049L13.415 9.111L13.346 9.117L13.231 9.093L12.862 8.962L12.586 8.897L12.148 8.846L11.872 8.843L11.596 8.87L11.135 8.961L10.721 9.106L10.398 9.264L10.053 9.495L9.684 9.822L9.536 9.983L9.33 10.259L9.165 10.535L9.007 10.881L8.897 11.203L8.849 11.411L8.799 11.756L8.793 12.032L8.8 12.309L8.848 12.654L8.92 12.953L9.053 13.322L9.166 13.552L9.334 13.828L9.645 14.22L9.673 14.289L9.262 14.704L8.625 15.284L6.806 16.853L6.069 17.458L6.038 17.444L6.104 17.352L6.998 16.339L7.389 15.855L7.664 15.394L7.78 15.072L7.85 14.704L7.866 14.427L7.85 14.105L7.8 13.828L7.603 13.184L7.51 12.746L7.461 12.286L7.461 11.733L7.51 11.318L7.625 10.812L7.765 10.397L8.001 9.891L8.321 9.384L8.625 9.01L9.04 8.609L9.546 8.23L10.099 7.925L10.559 7.745L10.882 7.648L11.204 7.579L11.757 7.52Z"/><path d="M19.181 8.164L19.195 8.146L19.218 8.16L23.794 11.572L23.8 12.424L23.798 12.447L23.732 12.502L19.195 15.889L19.178 15.878L19.183 14.059L21.92 12.009L19.181 9.96L19.18 8.187Z"/><path d="M4.786 8.164L4.802 8.151L4.824 8.164L4.818 9.96L2.077 12.009L4.818 14.059L4.821 15.878L4.802 15.888L1.371 13.327L0.22 12.462L0.2 12.424L0.202 11.595L0.22 11.559L4.779 8.169Z"/></svg>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data:; media-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';" />
<link rel="stylesheet" href="${mediaUri("chat.css")}" />
<link rel="stylesheet" href="${mediaUri("grok-theme.css")}" />
</head>
<body>

  <header class="top-bar">
    <div class="top-brand">
      <span class="top-mark grok-mark-wrap">${grokMarkSvg}</span>
      <span class="top-brand-text">Grok Build</span>
    </div>
    <div class="top-model-wrap">
      <button id="model-btn" class="toolbar-btn top-model-btn" type="button" title="Select model">
        <span class="model-pill-dot"></span>
        <span id="model-label" class="btn-label">Grok Build</span>
        <span class="pill-chevron">▾</span>
      </button>
    </div>
    <div class="top-actions">
      <button id="history-btn" class="toolbar-btn icon-btn" type="button" title="Session history"></button>
      <button id="new-btn" class="toolbar-btn icon-btn" type="button" title="New session"></button>
    </div>
    <div id="model-popover" class="toolbar-popover model-popover model-popover-dropdown" hidden></div>
    <div id="history-popover" class="toolbar-popover history-popover popover-up" hidden></div>
  </header>

  <div id="drop-overlay" class="drop-overlay" hidden>
    <div class="drop-overlay-inner">
      <span class="drop-overlay-icon"></span>
      <p class="drop-overlay-title">Drop files here</p>
      <p class="drop-overlay-desc muted">Images, code, docs — add as context</p>
    </div>
  </div>

  <main id="messages" class="messages">
    <div class="welcome" id="welcome">
      <div class="welcome-loader-wrap" id="welcome-loader">
        <div class="welcome-loader-ring"></div>
        <span class="welcome-mark grok-mark-wrap">${grokMarkSvg}</span>
      </div>
      <h2>Grok Build</h2>
      <p class="welcome-byline muted">Plan · Build · Ship</p>
      <p id="welcome-version" class="welcome-status muted loading-dots" hidden>Starting</p>
      <div id="welcome-onboarding"></div>
    </div>
  </main>

  <footer class="composer">
    <div id="chips-row" class="chips-row" hidden>
      <div id="chips"></div>
    </div>
    <div class="composer-controls composer-controls-footer">
      <div class="controls-cluster controls-left">
        <button id="add-btn" class="toolbar-btn footer-pill context-toolbar-btn" type="button" title="Add context"></button>
        <button id="mode-btn" class="toolbar-btn footer-pill mode-toolbar-btn" type="button" title="Switch mode"></button>
      </div>
      <div class="controls-cluster controls-right">
        <div class="context-donut" id="donut" title="Context usage">
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5" fill="none" stroke="var(--vscode-editorWidget-border,#444)" stroke-width="3"/>
            <circle id="donut-arc" cx="8" cy="8" r="5" fill="none" stroke="var(--vscode-charts-green,#4ec9b0)" stroke-width="3" stroke-dasharray="0 999" transform="rotate(-90 8 8)"/>
          </svg>
          <span id="donut-label" class="donut-label">0/200K</span>
        </div>
        <button id="gear-btn" class="toolbar-btn icon-btn footer-icon-btn" type="button" title="Settings"></button>
      </div>
    </div>
    <div class="composer-input-wrap">
      <div id="input-highlight" class="input-highlight" aria-hidden="true"></div>
      <textarea id="input" placeholder="Ask Grok Build anything…" rows="2"></textarea>
      <button id="action-btn" class="action-btn mic-mode" type="button" title="Voice input"></button>
    </div>
    <button id="upload-btn" type="button" hidden aria-hidden="true" tabindex="-1"></button>
    <div id="mode-popover" class="toolbar-popover popover-up" hidden></div>
    <div id="gear-popover" class="toolbar-popover gear-popover popover-up" hidden></div>
    <div id="add-popover" class="toolbar-popover add-context-popover popover-up" hidden></div>
    <div id="slash-popover" class="slash-popover" hidden></div>
  </footer>

  <script nonce="${nonce}" src="${mediaUri("webview-helpers.js")}"></script>
  <script nonce="${nonce}" src="${mediaUri("chat.js")}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  let text = "";
  const possible = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) text += possible.charAt(Math.floor(Math.random() * possible.length));
  return text;
}
