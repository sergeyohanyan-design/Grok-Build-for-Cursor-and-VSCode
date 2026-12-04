(function () {
  const vscode = acquireVsCodeApi();

  const $ = (id) => document.getElementById(id);
  const messagesEl = $("messages");
  const input = $("input");
  const actionBtn = $("action-btn");
  const chipsRow = $("chips-row");
  const inputHighlight = $("input-highlight");
  const newBtn = $("new-btn");
  const historyBtn = $("history-btn");
  const modeBtn = $("mode-btn");
  const modelBtn = $("model-btn");
  const modelLabel = $("model-label");
  const gearBtn = $("gear-btn");
  const addBtn = $("add-btn");
  const uploadBtn = $("upload-btn");
  const chipsEl = $("chips");
  const donutArc = $("donut-arc");
  const donutLabel = $("donut-label");
  const slashPopover = $("slash-popover");
  const modePopover = $("mode-popover");
  const modelPopover = $("model-popover");
  const gearPopover = $("gear-popover");
  const addPopover = $("add-popover");
  const historyPopover = $("history-popover");
  const dropOverlay = $("drop-overlay");

  // grok's accepted reasoning-effort values, lowest → highest (matches the CLI;
  // `max` is not a real grok level and is intentionally excluded — see #3/#4).
  const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh"];
  const EFFORT_TOOLTIPS = {
    none: "None — no extra reasoning",
    minimal: "Minimal — least reasoning",
    low: "Low — fast, lightweight reasoning",
    medium: "Medium — balanced",
    high: "High — deeper reasoning",
    xhigh: "XHigh — deepest reasoning, slowest",
  };

  const state = {
    welcomeVisible: true,
    currentModelId: null,
    availableModels: [],
    currentModeId: "agent",
    effort: "",
    cwd: "",
    contextWindow: 200000,
    useCtrlEnter: false,
    commands: [],
    chips: [],
    busy: false,
    // Voice-input button: "idle" | "listening" | "transcribing" (see nextMicState).
    mic: "idle",
    // Whether the host found a voice API key. Optimistic until the host says
    // otherwise; drives the mic button's "needs setup" hint.
    voiceConfigured: true,
    // Streaming dictation: text typed before the mic started ("base"), and
    // whether live partials have begun replacing the tail.
    voiceBase: "",
    voiceLive: false,
    // The configured send phrase (for highlighting it in the composer).
    voiceSendPhrase: "grok send",
    // Messages dictated while Grok was busy, flushed when the turn ends.
    voiceQueue: [],
    activeAgentEl: null,
    activeAgentRaw: "",
    activeUserEl: null,
    activeUserRaw: "",
    activeThoughtEl: null,
    activeThoughtHdrEl: null,
    thoughtStartTime: null,
    activeToolGroupEl: null,
    slashFiltered: [],
    slashActive: 0,
    pendingDiffByToolCallId: new Map(),
    toolItemsByToolCallId: new Map(),
    agentRenderScheduled: false,
    thoughtBuffer: "",
    thoughtRenderScheduled: false,
    sessions: [],
    activeSessionId: null,
    sessionSearch: "",
    renamingSessionId: null,
    replaying: false,
    // Live ask_user_question tool calls (toolCallId → {questions, fromReplay}).
    // grok emits a tool_call alongside the live x.ai/ask_user_question request; we
    // stash it to suppress the generic tool chip (the interactive card from
    // `questionRequest` stands in).
    questionToolCalls: new Map(),
    // Restored question cards on resume (toolCallId → card element). On replay grok
    // sends a tool_call per question (with rawInput.questions); we render the card
    // immediately and fill the answer in whenever it arrives — on the tool_call
    // snapshot or a later update with the same toolCallId.
    restoredCardsByToolCallId: new Map(),
    // Saved plan cards waiting to be rendered inline as the conversation replays.
    // Each entry has { text, verdict, afterUserMessage? }. We drain entries whose
    // afterUserMessage matches the current userMsgCount as user messages stream
    // in, and dump anything left (legacy plans w/o position, or plans after the
    // last replayed user msg) at the end of replay.
    planHistoryQueue: [],
    userMsgCount: 0,
    // Element rendered below a resolved plan card while the host is waiting on
    // grok's response to the verdict (or its comment). Visible only between
    // the verdict click and the first incoming agent chunk; cleared by any
    // arriving content or by reset.
    planProcessingEl: null,
    // When true, the busy state is "locked" (e.g. session-start priming): the
    // send button shows a spinner and is disabled. When false, busy is
    // "stoppable" (regular prompts, verdict afterTurn) and the send button
    // shows a stop icon that the user can click to cancel grok mid-stream.
    busyLocked: false,
    // Session-start window: welcome shows "Starting" until setBusy:false clears it.
    startingPhase: false,
    cliVersion: "",
    connectionState: "idle",
    connectTimer: null,
    // Extension version (from initialState) — shown in the gear → About panel.
    extVersion: "",
    // Which gear-popover view is showing ("main"|"model"|"about"|"config"), so an
    // async grokUpdateStatus only re-renders About when it's the visible view.
    gearView: "main",
    // Latest `grok update --check` result for the About panel: { checking } while
    // in flight, then { current, latest, updateAvailable, error }.
    grokUpdate: null,
    modelSearch: "",
    // While replaying, suppress everything from the start of the current user
    // message (a primer turn) through the end of grok's response to it — until
    // the next user message starts. Keeps the chat clean of our session-start
    // priming when the user resumes a session.
    suppressReplayTurn: false,
    // While replaying, suppress just the user bubble for a marker-only verdict
    // message ([Plan cancelled] with no comment) — grok's response to it still
    // renders. Distinct from suppressReplayTurn (which hides the whole turn).
    skipUserBubble: false,
    agentPendingEl: null,
    hasUserSent: false,
    optimisticUserText: null,
  };

  // Matches any version of the extension's primer (v1, v2, …). Used during
  // session replay to detect and hide the primer + grok's ack from the
  // restored conversation.
  const PRIMER_PATTERN = /^\s*\[grok-build-(?:vscode|gui) primer v\d+\]/;

  // The host prepends a plan-verdict protocol marker ([Plan approved|rejected|
  // cancelled]) to the wire-level prompt so grok can recognize the verdict. It's
  // grok-only plumbing — never shown live. On replay grok echoes the raw prompt,
  // so strip the marker here to keep the restored view consistent with live.
  const PLAN_MARKER_PATTERN = /^\s*\[Plan (approved|rejected|cancelled)\]\s*/i;
  function stripPlanMarker(text) {
    const m = PLAN_MARKER_PATTERN.exec(text || "");
    if (!m) return { matched: false, rest: text };
    return { matched: true, rest: (text || "").slice(m[0].length) };
  }

  // ---------- icons ----------

  const ICON = {
    eye: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
    eyeOff: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`,
    file: `<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>`,
    cpu: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M15 2v2"/><path d="M15 20v2"/><path d="M2 15h2"/><path d="M2 9h2"/><path d="M20 15h2"/><path d="M20 9h2"/><path d="M9 2v2"/><path d="M9 20v2"/></svg>`,
    squarePen: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/></svg>`,
    arrowUp: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>`,
    square: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>`,
    spinner: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`,
    gear: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`,
    sparkle: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>`,
    shield: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>`,
    bot: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>`,
    listTree: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12h-8"/><path d="M21 6H8"/><path d="M21 18h-8"/><path d="M3 6v4c0 1.1.9 2 2 2h3"/><path d="M3 10v6c0 1.1.9 2 2 2h3"/></svg>`,
    zap: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/></svg>`,
    copy: `<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
    check: `<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
    clock: `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
    plus: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>`,
    upload: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m17 8-5-5-5 5"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/></svg>`,
    selection: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M4 12h10"/><path d="M4 17h14"/></svg>`,
    folder: `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`,
    image: `<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>`,
    trash: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>`,
    pencil: `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg>`,
    mic: `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>`,
    // Animated equalizer bars shown while listening (CSS drives the bounce).
    micWaves: `<span class="mic-waves" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`,
  };

  const GROK_MARK = `<svg class="grok-mark-svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M17.559 6.552L17.583 6.542L17.598 6.575L16.98 7.496L16.586 8.187L16.426 8.555L16.356 8.762L16.26 9.177L16.223 9.706L16.24 10.052L16.307 10.466L16.488 11.226L16.531 11.549L16.554 11.917L16.534 12.447L16.486 12.815L16.413 13.161L16.317 13.482L16.165 13.875L16.021 14.174L15.819 14.519L15.587 14.842L15.378 15.095L15.05 15.424L14.797 15.635L14.52 15.834L14.175 16.042L13.783 16.232L13.185 16.436L12.586 16.554L11.964 16.59L11.596 16.575L11.227 16.529L10.813 16.438L10.513 16.347L10.168 16.208L9.869 16.063L9.592 15.908L9.357 15.74L10.099 15.268L10.513 15.06L10.698 15.009L10.813 15.016L11.135 15.122L11.435 15.19L11.872 15.238L12.148 15.234L12.54 15.197L13.024 15.077L13.415 14.916L13.714 14.753L14.083 14.483L14.382 14.194L14.641 13.875L14.875 13.483L15.075 12.999L15.149 12.723L15.195 12.447L15.22 11.94L15.172 11.48L15.102 11.18L14.965 10.789L14.867 10.605L14.797 10.553L14.682 10.571L14.451 10.714L10.698 13.514L10.398 13.722L10.345 13.713L10.436 13.598L10.997 13.027L15.073 8.939L17.537 6.567Z"/><path d="M11.765 7.519L12.218 7.512L12.494 7.535L12.816 7.58L13.277 7.694L13.691 7.834L14.059 8.002L14.382 8.18L14.636 8.341L14.686 8.394L14.29 8.657L13.83 8.93L13.599 9.049L13.415 9.111L13.346 9.117L13.231 9.093L12.862 8.962L12.586 8.897L12.148 8.846L11.872 8.843L11.596 8.87L11.135 8.961L10.721 9.106L10.398 9.264L10.053 9.495L9.684 9.822L9.536 9.983L9.33 10.259L9.165 10.535L9.007 10.881L8.897 11.203L8.849 11.411L8.799 11.756L8.793 12.032L8.8 12.309L8.848 12.654L8.92 12.953L9.053 13.322L9.166 13.552L9.334 13.828L9.645 14.22L9.673 14.289L9.262 14.704L8.625 15.284L6.806 16.853L6.069 17.458L6.038 17.444L6.104 17.352L6.998 16.339L7.389 15.855L7.664 15.394L7.78 15.072L7.85 14.704L7.866 14.427L7.85 14.105L7.8 13.828L7.603 13.184L7.51 12.746L7.461 12.286L7.461 11.733L7.51 11.318L7.625 10.812L7.765 10.397L8.001 9.891L8.321 9.384L8.625 9.01L9.04 8.609L9.546 8.23L10.099 7.925L10.559 7.745L10.882 7.648L11.204 7.579L11.757 7.52Z"/><path d="M19.181 8.164L19.195 8.146L19.218 8.16L23.794 11.572L23.8 12.424L23.798 12.447L23.732 12.502L19.195 15.889L19.178 15.878L19.183 14.059L21.92 12.009L19.181 9.96L19.18 8.187Z"/><path d="M4.786 8.164L4.802 8.151L4.824 8.164L4.818 9.96L2.077 12.009L4.818 14.059L4.821 15.878L4.802 15.888L1.371 13.327L0.22 12.462L0.2 12.424L0.202 11.595L0.22 11.559L4.779 8.169Z"/></svg>`;

  const MODE_META = {
    agent: {
      icon: ICON.bot,
      label: "Agent mode",
      shortLabel: "Agent",
      desc: "Grok acts directly, asking approval only for changes it judges sensitive",
    },
    plan: {
      icon: ICON.listTree,
      label: "Plan mode",
      shortLabel: "Plan",
      desc: "Grok explores and proposes a plan; file writes and commands are blocked until you approve it",
    },
    yolo: {
      icon: ICON.zap,
      label: "YOLO",
      shortLabel: "YOLO",
      desc: "Grok will automatically approve all permission requests",
    },
  };

  // ---------- helpers ----------

  function capitalize(s) {
    if (!s) return "";
    if (s === "xhigh") return "XHigh";
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function toK(n) {
    n = Math.max(0, Number(n) || 0);
    if (n < 1000) return String(n);
    if (n < 10000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
    return Math.round(n / 1000) + "K";
  }

  function truncate(s, max) {
    return s.length > max ? s.slice(0, max) + "…" : s;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function formatTime(ts) {
    const d = new Date(ts);
    let h = d.getHours();
    const m = d.getMinutes();
    const ampm = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${m.toString().padStart(2, "0")} ${ampm}`;
  }

  const { looksLikeFileRef, formatRelativeTime, modelDisplayName, nextMicState, trailingSendPhrase, buildQuestionAnswers, isSubagentToolCall, subagentLabel, isScrolledToBottom } = globalThis.GrokWebviewHelpers;

  function updateModeBtn(modeId) {
    const meta = MODE_META[modeId] || MODE_META.agent;
    if (modeBtn) {
      const pillLabel = meta.shortLabel || meta.label;
      modeBtn.innerHTML =
        `${meta.icon}<span class="btn-label">${escapeHtml(pillLabel)}</span><span class="pill-chevron">▾</span>`;
      modeBtn.title = meta.label;
      modeBtn.classList.toggle("plan-active", modeId === "plan");
      modeBtn.classList.toggle("yolo-active", modeId === "yolo");
    }
  }

  function updateModelPill() {
    const name = modelDisplayName(state.currentModelId, state.availableModels) || "Grok Build";
    if (modelLabel) modelLabel.textContent = truncate(name, 16);
    if (modelBtn) {
      modelBtn.title = state.busy
        ? `${name} — available once ready`
        : `Model: ${name} — click to change`;
      modelBtn.classList.toggle("disabled", state.busy);
    }
  }

  function formatContextTokens(n) {
    if (!n) return "";
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M ctx`;
    if (n >= 1000) return `${Math.round(n / 1000)}K ctx`;
    return `${n} ctx`;
  }

  newBtn.innerHTML = ICON.squarePen;
  historyBtn.innerHTML = ICON.clock;
  if (actionBtn) actionBtn.innerHTML = ICON.mic;
  gearBtn.innerHTML = ICON.gear;
  if (addBtn) {
    addBtn.innerHTML = `${ICON.plus}<span class="btn-label">Context</span>`;
    addBtn.classList.add("footer-pill", "context-toolbar-btn");
  }
  if (uploadBtn) uploadBtn.innerHTML = ICON.upload;
  if (dropOverlay) {
    const iconEl = dropOverlay.querySelector(".drop-overlay-icon");
    if (iconEl) iconEl.innerHTML = ICON.upload;
  }
  updateModeBtn("agent");
  updateModelPill();

  // ---------- markdown ----------

  function renderDiffCode(code) {
    const lines = code.replace(/\n+$/, "").split("\n");
    const body = lines.map((ln) => {
      let cls = "diff-line";
      if (/^@@/.test(ln)) cls += " diff-hunk";
      else if (/^(\+\+\+|---|diff |index )/.test(ln)) cls += " diff-meta";
      else if (ln[0] === "+") cls += " diff-add";
      else if (ln[0] === "-") cls += " diff-del";
      return `<span class="${cls}">${escapeHtml(ln) || "&nbsp;"}</span>`;
    }).join("");
    return `<code class="diff-code">${body}</code>`;
  }

  function renderMarkdown(raw) {
    const codeBlocks = [];
    let s = raw.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const i = codeBlocks.length;
      const isDiff = lang === "diff";
      const inner = isDiff
        ? renderDiffCode(code)
        : `<code>${escapeHtml(code).trimEnd()}</code>`;
      codeBlocks.push(
        `<div class="code-block${isDiff ? " diff" : ""}">` +
          `<button class="code-copy-btn" type="button" title="Copy code">` +
            `<span class="code-copy-glyph">${ICON.copy}</span>` +
            `<span class="code-copy-label">Copy code</span>` +
          `</button>` +
          `<pre>${inner}</pre>` +
        `</div>`
      );
      return `\x00B${i}\x00`;
    });

    function inline(t) {
      return t
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/`([^`\n]+)`/g, (_, code) => {
          if (looksLikeFileRef(code)) {
            const safe = code.replace(/"/g, "&quot;");
            return `<a href="${safe}" class="file-ref-link"><code>${code}</code></a>`;
          }
          return `<code>${code}</code>`;
        })
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, url) => {
          const safe = url.replace(/"/g, "&quot;");
          return `<a href="${safe}">${text}</a>`;
        })
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    }

    // GFM tables: header row | separator row (|---|---|) | data rows
    const tables = [];
    {
      const isTableRow = (l) => /^\s*\|.+\|\s*$/.test(l);
      const isSep = (l) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(l);
      const splitRow = (l) =>
        l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const srcLines = s.split('\n');
      const kept = [];
      let i = 0;
      while (i < srcLines.length) {
        if (i + 1 < srcLines.length && isTableRow(srcLines[i]) && isSep(srcLines[i + 1])) {
          const headers = splitRow(srcLines[i]);
          const sepCells = splitRow(srcLines[i + 1]);
          if (headers.length === sepCells.length) {
            const aligns = sepCells.map(c => {
              const L = c.startsWith(':'), R = c.endsWith(':');
              return L && R ? 'center' : R ? 'right' : L ? 'left' : '';
            });
            const rows = [];
            let j = i + 2;
            while (j < srcLines.length && isTableRow(srcLines[j])) {
              const cells = splitRow(srcLines[j]);
              while (cells.length < headers.length) cells.push('');
              rows.push(cells.slice(0, headers.length));
              j++;
            }
            const styleFor = (k) => aligns[k] ? ` style="text-align:${aligns[k]}"` : '';
            let html = '<div class="md-table-wrap"><table><thead><tr>';
            headers.forEach((h, k) => { html += `<th${styleFor(k)}>${inline(h)}</th>`; });
            html += '</tr></thead><tbody>';
            for (const row of rows) {
              html += '<tr>';
              row.forEach((c, k) => { html += `<td${styleFor(k)}>${inline(c)}</td>`; });
              html += '</tr>';
            }
            html += '</tbody></table></div>';
            const idx = tables.length;
            tables.push(html);
            kept.push(`\x00T${idx}\x00`);
            i = j;
            continue;
          }
        }
        kept.push(srcLines[i]);
        i++;
      }
      s = kept.join('\n');
    }

    // Expand inline numbered lists: "1. A 2. B 3. C" on one line → separate lines
    function expandInline(line) {
      if (!/^\s*\d+\. /.test(line)) return [line];
      const indent = line.match(/^(\s*)/)[1];
      const parts = line.trim().split(/(?<=\S)\s+(?=\d+\. )/);
      if (parts.length <= 1) return [line];
      const nums = parts.map(p => parseInt(p.match(/^(\d+)\./)?.[1] ?? '0'));
      const sequential = nums.every((n, i) => n === i + 1);
      return sequential ? parts.map(p => indent + p) : [line];
    }

    const rawLines = s.split('\n');
    const lines = [];
    for (const ln of rawLines) lines.push(...expandInline(ln));

    let out = '';
    // stack: { tag:'ul'|'ol', indent:number, liOpen:boolean }[]
    let stack = [];
    let pendingBreak = false;
    let lastWasBlock = false;
    let lastPara = false;

    function closeLiAt(i) {
      if (stack[i].liOpen) { out += '</li>'; stack[i].liOpen = false; }
    }
    function closeFrom(depth) {
      for (let i = stack.length - 1; i >= depth; i--) {
        closeLiAt(i);
        out += `</${stack[i].tag}>`;
      }
      stack = stack.slice(0, depth);
    }

    for (const line of lines) {
      if (!line.trim()) {
        if (stack.length === 0 && !lastWasBlock) pendingBreak = true;
        lastPara = false;
        continue;
      }
      lastWasBlock = false;

      const tm = line.trim().match(/^\x00T(\d+)\x00$/);
      if (tm) {
        closeFrom(0);
        out += `\x00T${tm[1]}\x00`;
        lastWasBlock = true;
        lastPara = false;
        pendingBreak = false;
        continue;
      }

      const hm = line.match(/^(#{1,3}) (.+)$/);
      if (hm) {
        closeFrom(0);
        out += `<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>`;
        lastWasBlock = true;
        lastPara = false;
        pendingBreak = false;
        continue;
      }

      const lm = line.match(/^( *)([-*]|\d+\.) (.+)$/);
      if (lm) {
        const indent = lm[1].length;
        const isOl = /\d/.test(lm[2][0]);
        const tag = isOl ? 'ol' : 'ul';
        const content = lm[3];

        while (stack.length > 0 && stack[stack.length - 1].indent > indent) {
          closeLiAt(stack.length - 1);
          out += `</${stack[stack.length - 1].tag}>`;
          stack.pop();
        }

        if (stack.length === 0 || stack[stack.length - 1].indent < indent) {
          out += `<${tag}>`;
          stack.push({ tag, indent, liOpen: false });
        } else {
          closeLiAt(stack.length - 1);
          if (stack[stack.length - 1].tag !== tag) {
            out += `</${stack[stack.length - 1].tag}><${tag}>`;
            stack[stack.length - 1].tag = tag;
          }
        }

        out += `<li>${inline(content)}`;
        stack[stack.length - 1].liOpen = true;
        lastPara = false;
        pendingBreak = false;
        continue;
      }

      closeFrom(0);
      if (pendingBreak) { out += '<br><br>'; pendingBreak = false; }
      else if (lastPara) out += '<br>';
      out += inline(line);
      lastPara = true;
    }

    closeFrom(0);
    return out
      .replace(/\x00B(\d+)\x00/g, (_, i) => codeBlocks[+i])
      .replace(/\x00T(\d+)\x00/g, (_, i) => tables[+i]);
  }

  // ---------- popovers ----------

  function closePopovers() {
    modePopover.hidden = true;
    if (modelPopover) modelPopover.hidden = true;
    gearPopover.hidden = true;
    addPopover.hidden = true;
    historyPopover.hidden = true;
    if (modelBtn) modelBtn.classList.remove("popover-open");
    if (addBtn) addBtn.classList.remove("popover-open");
  }

  function positionPopover(popover, btn) {
    const parent = popover.parentElement;
    const parentRect = parent.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const spaceAbove = btnRect.top - 12;
    popover.style.top = "auto";
    popover.style.bottom = (parentRect.bottom - btnRect.top + 6) + "px";
    popover.style.left = (btnRect.left - parentRect.left) + "px";
    popover.style.right = "auto";
    popover.style.maxHeight = Math.min(480, Math.max(220, spaceAbove)) + "px";
    if (popover.classList.contains("gear-popover")) {
      popover.style.minWidth = "268px";
    } else if (popover.classList.contains("model-popover")) {
      popover.style.minWidth = "280px";
    } else if (popover.classList.contains("history-popover")) {
      popover.style.minWidth = "260px";
    }
    requestAnimationFrame(() => {
      const pw = popover.getBoundingClientRect().width;
      const leftOffset = btnRect.left - parentRect.left;
      if (leftOffset + pw > parentRect.width) {
        popover.style.left = Math.max(4, parentRect.width - pw - 4) + "px";
      }
    });
  }

  function positionDropdownPopover(popover, btn) {
    const parentRect = popover.parentElement.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    popover.style.bottom = "auto";
    popover.style.top = (btnRect.bottom - parentRect.top + 4) + "px";
    popover.style.left = (btnRect.left - parentRect.left) + "px";
    popover.style.right = "auto";
    requestAnimationFrame(() => {
      const pw = popover.getBoundingClientRect().width;
      const leftOffset = btnRect.left - parentRect.left;
      if (leftOffset + pw > parentRect.width) {
        popover.style.left = Math.max(0, parentRect.width - pw) + "px";
      }
    });
  }

  // ---------- gear popover ----------

  function addSection(label) {
    const el = document.createElement("div");
    el.className = "popover-section";
    el.textContent = label;
    gearPopover.appendChild(el);
  }

  function addGearItem(labelHtml, onclick) {
    const el = document.createElement("div");
    el.className = "toolbar-popover-item";
    el.innerHTML = labelHtml;
    el.onclick = (e) => { e.stopPropagation(); onclick(); };
    gearPopover.appendChild(el);
  }

  // A non-clickable, muted info row (e.g. version lines in the About panel).
  function addGearInfo(labelHtml) {
    const el = document.createElement("div");
    el.className = "popover-info";
    el.innerHTML = labelHtml;
    gearPopover.appendChild(el);
  }

  function renderGearMain() {
    state.gearView = "main";
    gearPopover.innerHTML = "";

    // ── Model + effort header ─────────────────────────────────────────────
    const modelEffortSection = document.createElement("div");
    modelEffortSection.className = "popover-section popover-section-first";
    modelEffortSection.textContent = "Model and Effort";
    gearPopover.appendChild(modelEffortSection);

    // ── Model + effort row ────────────────────────────────────────────────
    const row = document.createElement("div");
    row.className = "model-effort-row";

    // Model + effort both restart or race the session, so they're locked while
    // a turn is in flight or the session is still priming (the hidden primer) —
    // the same `busy` signal that disables send/submit.
    const settingsLocked = state.busy;

    const nameBtn = document.createElement("button");
    nameBtn.className = "toolbar-btn model-name-btn" + (settingsLocked ? " disabled" : "");
    const modelName = modelDisplayName(state.currentModelId, state.availableModels) || "Grok Build";
    nameBtn.innerHTML = `<span class="btn-label">${escapeHtml(truncate(modelName, 16))}</span>`;
    nameBtn.disabled = settingsLocked;
    nameBtn.title = settingsLocked
      ? `${modelName} — available once the session is ready`
      : `${modelName} — click to change`;
    if (!settingsLocked) nameBtn.onclick = (e) => { e.stopPropagation(); renderModelPicker(); };
    row.appendChild(nameBtn);

    const dotsEl = document.createElement("span");
    dotsEl.className = "effort-dots" + (settingsLocked ? " disabled" : "");
    const currentIdx = EFFORT_LEVELS.indexOf(state.effort);
    EFFORT_LEVELS.forEach((id, i) => {
      const dot = document.createElement("span");
      dot.className = "effort-dot" + (i <= currentIdx ? " active" : "") + (settingsLocked ? " disabled" : "");
      // Render the dot as a CSS-shaped span (see chat.css). Avoids the classic
      // ● vs ○ Unicode size mismatch where the empty glyph is visibly larger.
      dot.title = settingsLocked
        ? "Available once the session is ready"
        : (EFFORT_TOOLTIPS[id] || capitalize(id));
      if (!settingsLocked) dot.onclick = (e) => {
        e.stopPropagation();
        state.effort = state.effort === id ? "" : id;
        vscode.postMessage({ type: "setEffort", level: state.effort });
        renderGearMain();
        gearPopover.hidden = false;
      };
      dotsEl.appendChild(dot);
    });
    row.appendChild(dotsEl);
    gearPopover.appendChild(row);

    // ── Session ───────────────────────────────────────────────────────────
    addSection("Session");
    addGearItem("<span>Compact conversation</span>", () => {
      vscode.postMessage({ type: "send", text: "/compact", chips: [] });
      closePopovers();
    });

    // ── Other ─────────────────────────────────────────────────────────────
    // Collapses the former Config / Account / Debug sections into sub-views
    // (mirrors the Model picker), keeping the main menu short.
    addSection("Other");
    addGearItem('<span>About</span><span class="popover-chevron">›</span>', () => renderAboutPanel(true));
    addGearItem('<span>Config &amp; debug</span><span class="popover-chevron">›</span>', () => renderConfigDebugPanel());
    addGearItem("<span>Log out</span>", () => {
      vscode.postMessage({ type: "logout" });
      closePopovers();
    });
  }

  // About: extension + Grok Build versions, update availability, and an action to
  // update the CLI on demand. `check` triggers a fresh `grok update --check`; the
  // async grokUpdateStatus reply re-renders this view (check=false) to fill it in.
  function renderAboutPanel(check) {
    state.gearView = "about";
    if (check) {
      state.grokUpdate = { checking: true };
      vscode.postMessage({ type: "checkGrokUpdate" });
    }
    const u = state.grokUpdate || {};
    gearPopover.innerHTML = "";
    addGearItem('<span class="popover-back">← About</span>', renderGearMain);
    addGearInfo(`<span>This extension</span><span class="popover-ver">v${escapeHtml(state.extVersion || "?")}</span>`);
    // The CLI version comes from the ACP `initialize` handshake, but the native
    // Windows build doesn't report one there — so fall back to the version the
    // update check returns (its `currentVersion`), which is always populated.
    const cliVer = state.cliVersion || u.current || "";
    addGearInfo(`<span>Grok Build CLI</span><span class="popover-ver">${cliVer ? "v" + escapeHtml(cliVer) : "—"}</span>`);

    let statusHtml, canUpdate = false;
    if (u.checking) {
      statusHtml = '<span class="loading-dots">Checking for updates</span>';
    } else if (u.error) {
      statusHtml = '<span class="popover-warn">Couldn’t check — try updating anyway</span>';
      canUpdate = true;
    } else if (u.updateAvailable) {
      statusHtml = `<span class="popover-update-avail">Update available · v${escapeHtml(u.latest || "")}</span>`;
      canUpdate = true;
    } else if (u.current || u.latest) {
      statusHtml = '<span class="popover-ver">CLI is up to date</span>';
    } else {
      statusHtml = '<span class="popover-ver">—</span>';
    }
    addGearInfo(statusHtml);

    // The update action only appears when there's actually something to do —
    // when the CLI is up to date the grayed status line above says so on its own.
    if (canUpdate) {
      const btn = document.createElement("div");
      btn.className = "toolbar-popover-item popover-action";
      btn.innerHTML = "<span>Update Grok Build CLI</span>";
      btn.onclick = (e) => { e.stopPropagation(); vscode.postMessage({ type: "updateGrok" }); closePopovers(); };
      gearPopover.appendChild(btn);
    }
  }

  // Config & debug: the former Config + Debug items behind one sub-view.
  function renderConfigDebugPanel() {
    state.gearView = "config";
    gearPopover.innerHTML = "";
    addGearItem('<span class="popover-back">← Config &amp; debug</span>', renderGearMain);
    addGearItem('<span>Open global config</span><span class="popover-external">↗</span>', () => {
      vscode.postMessage({ type: "openGlobalConfig" });
      closePopovers();
    });
    addGearItem('<span>Open project config</span><span class="popover-external">↗</span>', () => {
      vscode.postMessage({ type: "openProjectConfig" });
      closePopovers();
    });
    addGearItem('<span>MCP servers</span><span class="popover-external">↗</span>', () => {
      vscode.postMessage({ type: "runMcpList" });
      closePopovers();
    });
    addGearItem("<span>Show extension logs</span>", () => {
      vscode.postMessage({ type: "showLogs" });
      closePopovers();
    });
  }

  function renderModelPicker() {
    state.gearView = "model";
    gearPopover.innerHTML = "";
    addGearItem('<span class="popover-back">← Model</span>', renderGearMain);
    appendModelList(gearPopover, "");
  }

  function filterModels(query) {
    const all = state.availableModels.length
      ? state.availableModels
      : [{ modelId: state.currentModelId || "grok-build", name: state.currentModelId || "grok-build" }];
    const q = (query || "").trim().toLowerCase();
    if (!q) return all;
    return all.filter((m) => {
      const name = (m.name || "").toLowerCase();
      const id = (m.modelId || "").toLowerCase();
      return name.includes(q) || id.includes(q);
    });
  }

  function appendModelList(container, query) {
    const models = filterModels(query);
    const settingsLocked = state.busy;
    if (!models.length) {
      const empty = document.createElement("div");
      empty.className = "popover-empty";
      empty.textContent = "No models match your search.";
      container.appendChild(empty);
      return;
    }
    for (const m of models) {
      const active = m.modelId === state.currentModelId;
      const el = document.createElement("div");
      el.className = "model-card" + (active ? " active" : "") + (settingsLocked ? " disabled" : "");
      const ctx = formatContextTokens(m.totalContextTokens);
      el.innerHTML =
        `<span class="model-card-radio" aria-hidden="true"></span>` +
        `<div class="model-card-content">` +
          `<span class="model-card-name">${escapeHtml(m.name || m.modelId)}</span>` +
          `<span class="model-card-meta">` +
            (ctx ? `<span class="model-card-ctx">${escapeHtml(ctx)}</span>` : "") +
            `<span class="model-card-id muted">${escapeHtml(m.modelId)}</span>` +
          `</span>` +
        `</div>` +
        (active ? '<span class="model-card-badge">Active</span>' : "");
      if (!settingsLocked) {
        el.onclick = (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: "setModel", modelId: m.modelId });
          closePopovers();
          if (modelBtn) modelBtn.classList.remove("popover-open");
        };
      }
      container.appendChild(el);
    }
  }

  function renderModelListBody() {
    const list = $("model-list");
    if (!list) return;
    list.innerHTML = "";
    appendModelList(list, state.modelSearch);
  }

  function renderEffortRow(container) {
    const section = document.createElement("div");
    section.className = "popover-section";
    section.textContent = "Reasoning effort";
    container.appendChild(section);
    const row = document.createElement("div");
    row.className = "effort-row-expanded";
    const settingsLocked = state.busy;
    const currentIdx = EFFORT_LEVELS.indexOf(state.effort);
    EFFORT_LEVELS.forEach((id, i) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "effort-pill" + (i <= currentIdx ? " active" : "") + (settingsLocked ? " disabled" : "");
      btn.textContent = capitalize(id);
      btn.title = EFFORT_TOOLTIPS[id] || capitalize(id);
      if (!settingsLocked) {
        btn.onclick = (e) => {
          e.stopPropagation();
          state.effort = state.effort === id ? "" : id;
          vscode.postMessage({ type: "setEffort", level: state.effort });
          openModelPopover();
        };
      }
      row.appendChild(btn);
    });
    container.appendChild(row);
  }

  function openModelPopover() {
    if (!modelPopover || !modelBtn) return;
    if (!modelPopover.hidden) {
      closePopovers();
      modelBtn.classList.remove("popover-open");
      return;
    }
    closePopovers();
    state.modelSearch = "";
    modelPopover.innerHTML = "";
    const currentName = modelDisplayName(state.currentModelId, state.availableModels) || "Grok Build";

    const header = document.createElement("div");
    header.className = "popover-header";
    header.innerHTML =
      `<div class="popover-header-title">Select model</div>` +
      `<div class="popover-header-sub muted">Current · ${escapeHtml(currentName)}</div>`;

    const searchWrap = document.createElement("div");
    searchWrap.className = "popover-search-wrap";
    const search = document.createElement("input");
    search.type = "text";
    search.className = "popover-search";
    search.placeholder = "Search models…";
    search.value = "";
    search.oninput = () => {
      state.modelSearch = search.value;
      renderModelListBody();
    };
    search.onkeydown = (e) => e.stopPropagation();
    search.onclick = (e) => e.stopPropagation();
    searchWrap.appendChild(search);

    const list = document.createElement("div");
    list.className = "model-list";
    list.id = "model-list";

    modelPopover.appendChild(header);
    modelPopover.appendChild(searchWrap);
    modelPopover.appendChild(list);
    renderModelListBody();
    renderEffortRow(modelPopover);
    positionDropdownPopover(modelPopover, modelBtn);
    modelPopover.hidden = false;
    modelBtn.classList.add("popover-open");
    requestAnimationFrame(() => search.focus());
  }

  function openGearPopover() {
    if (!gearPopover.hidden) { closePopovers(); return; }
    closePopovers();
    renderGearMain();
    positionPopover(gearPopover, gearBtn);
    gearPopover.hidden = false;
  }

  function openModePopover() {
    if (!modePopover.hidden) { closePopovers(); return; }
    closePopovers();
    modePopover.innerHTML = "";
    for (const [id, meta] of Object.entries(MODE_META)) {
      const el = document.createElement("div");
      const active = id === state.currentModeId;
      el.className = "toolbar-popover-item mode-popover-item" +
        (active ? " active" : "") +
        (meta.disabled ? " disabled" : "");
      el.innerHTML =
        `<span class="mode-item-icon">${meta.icon}</span>` +
        `<span class="mode-item-body">` +
          `<span class="mode-item-label">${escapeHtml(meta.label)}</span>` +
          `<span class="mode-item-desc">${escapeHtml(meta.desc)}</span>` +
          (meta.disabledNote ? `<span class="mode-item-disabled-note">${escapeHtml(meta.disabledNote)}</span>` : "") +
        `</span>` +
        (active ? '<span class="popover-check">✓</span>' : "");
      el.onclick = (e) => {
        e.stopPropagation();
        if (meta.disabled) return;
        vscode.postMessage({ type: "setMode", modeId: id });
        closePopovers();
      };
      modePopover.appendChild(el);
    }
    const modeAnchor = modeBtn;
    positionPopover(modePopover, modeAnchor);
    modePopover.hidden = false;
  }

  function addContextItem(icon, label, desc, onClick, opts) {
    opts = opts || {};
    const item = document.createElement("div");
    item.className = "context-menu-item";
    item.innerHTML =
      `<span class="context-menu-icon">${icon}</span>` +
      `<span class="context-menu-body">` +
        `<span class="context-menu-label">${escapeHtml(label)}</span>` +
        (desc ? `<span class="context-menu-desc muted">${escapeHtml(desc)}</span>` : "") +
      `</span>` +
      (opts.shortcut ? `<kbd class="context-menu-kbd">${escapeHtml(opts.shortcut)}</kbd>` : "") +
      `<span class="context-menu-chevron" aria-hidden="true">›</span>`;
    item.onclick = (e) => { e.stopPropagation(); onClick(); closePopovers(); };
    addPopover.appendChild(item);
  }

  function openAddPopover() {
    if (!addPopover.hidden) {
      closePopovers();
      if (addBtn) addBtn.classList.remove("popover-open");
      return;
    }
    closePopovers();
    addPopover.innerHTML = "";

    const header = document.createElement("div");
    header.className = "popover-header";
    header.innerHTML =
      `<div class="popover-header-title">Add context</div>` +
      `<div class="popover-header-sub muted">Files, images, and code for Grok Build</div>`;
    addPopover.appendChild(header);

    const section = document.createElement("div");
    section.className = "popover-section";
    section.textContent = "Attach";
    addPopover.appendChild(section);

    addContextItem(ICON.upload, "Upload files", "Images, PDFs, code, folders from disk", () => {
      vscode.postMessage({ type: "pickFile" });
    });
    addContextItem(ICON.file, "Active editor file", "Include the file open in your editor", () => {
      vscode.postMessage({ type: "attachActiveFile" });
    });
    addContextItem(ICON.selection, "Selected lines", "Attach only the highlighted selection", () => {
      vscode.postMessage({ type: "attachActiveSelection" });
    });
    addContextItem(ICON.folder, "Browse workspace", "Pick files from this project", () => {
      vscode.postMessage({ type: "pickFile" });
    });

    const hint = document.createElement("div");
    hint.className = "context-drop-hint muted";
    hint.innerHTML = `<span class="context-drop-icon">${ICON.upload}</span> Drop files onto the chat to attach instantly`;
    addPopover.appendChild(hint);

    const anchor = addBtn || uploadBtn;
    positionPopover(addPopover, anchor);
    addPopover.hidden = false;
    if (addBtn) addBtn.classList.add("popover-open");
  }

  function renderHistoryList() {
    historyPopover.innerHTML = "";

    const searchWrap = document.createElement("div");
    searchWrap.className = "history-search-wrap";
    const search = document.createElement("input");
    search.type = "text";
    search.className = "history-search";
    search.placeholder = "Search sessions…";
    search.value = state.sessionSearch;
    search.oninput = () => {
      state.sessionSearch = search.value;
      renderSessionRows();
    };
    search.onkeydown = (e) => { e.stopPropagation(); };
    search.onclick = (e) => e.stopPropagation();
    searchWrap.appendChild(search);
    historyPopover.appendChild(searchWrap);

    const list = document.createElement("div");
    list.className = "history-list";
    historyPopover.appendChild(list);

    function renderSessionRows() {
      list.innerHTML = "";
      const q = state.sessionSearch.trim().toLowerCase();
      const filtered = state.sessions.filter((s) => {
        if (!q) return true;
        return (s.displayName || "").toLowerCase().includes(q);
      });
      if (filtered.length === 0) {
        const empty = document.createElement("div");
        empty.className = "history-empty";
        empty.textContent = state.sessions.length === 0 ? "No sessions yet." : "No matches.";
        list.appendChild(empty);
        return;
      }
      for (const s of filtered) {
        list.appendChild(renderSessionRow(s));
      }
    }

    function renderSessionRow(s) {
      const row = document.createElement("div");
      const active = s.id === state.activeSessionId;
      row.className = "history-row" + (active ? " active" : "");

      const main = document.createElement("div");
      main.className = "history-row-main";

      if (state.renamingSessionId === s.id) {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "history-rename";
        inp.value = s.displayName;
        inp.onclick = (e) => e.stopPropagation();
        inp.onkeydown = (e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            vscode.postMessage({ type: "renameSession", id: s.id, name: inp.value });
            state.renamingSessionId = null;
          } else if (e.key === "Escape") {
            state.renamingSessionId = null;
            renderSessionRows();
          }
        };
        inp.onblur = () => {
          if (state.renamingSessionId === s.id) {
            vscode.postMessage({ type: "renameSession", id: s.id, name: inp.value });
            state.renamingSessionId = null;
          }
        };
        main.appendChild(inp);
        setTimeout(() => { inp.focus(); inp.select(); }, 0);
      } else {
        const name = document.createElement("div");
        name.className = "history-row-name";
        name.textContent = s.displayName || "Untitled";
        name.title = s.rawSummary || s.displayName || "";
        main.appendChild(name);

        const meta = document.createElement("div");
        meta.className = "history-row-meta";
        const parts = [];
        if (s.numMessages) parts.push(`${s.numMessages} msg`);
        parts.push(formatRelativeTime(s.updatedAt));
        meta.textContent = parts.join(" · ");
        main.appendChild(meta);

        // Whole row is the click target; the rename/delete buttons below
        // stopPropagation so they don't also trigger a resume.
        row.onclick = () => {
          if (active) { closePopovers(); return; }
          vscode.postMessage({ type: "resumeSession", id: s.id });
          closePopovers();
        };
      }

      row.appendChild(main);

      const actions = document.createElement("div");
      actions.className = "history-row-actions";
      const renameBtn = document.createElement("button");
      renameBtn.className = "history-action-btn";
      renameBtn.innerHTML = ICON.pencil;
      renameBtn.title = "Rename";
      renameBtn.onclick = (e) => {
        e.stopPropagation();
        state.renamingSessionId = s.id;
        renderSessionRows();
      };
      actions.appendChild(renameBtn);
      // No delete for the active session: it's the live conversation and the CLI
      // re-persists it, so a delete wouldn't stick. Rename is still fine.
      if (!active) {
        const delBtn = document.createElement("button");
        delBtn.className = "history-action-btn history-action-danger";
        delBtn.innerHTML = ICON.trash;
        delBtn.title = "Delete";
        delBtn.onclick = (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: "deleteSession", id: s.id, name: s.displayName });
        };
        actions.appendChild(delBtn);
      }
      row.appendChild(actions);

      return row;
    }

    renderSessionRows();
  }

  function openHistoryPopover() {
    if (!historyPopover.hidden) { closePopovers(); return; }
    closePopovers();
    state.sessionSearch = "";
    state.renamingSessionId = null;
    renderHistoryList();
    positionDropdownPopover(historyPopover, historyBtn);
    historyPopover.hidden = false;
    vscode.postMessage({ type: "listSessions" });
  }

  // ---------- messages ----------

  function clearWelcome() {
    if (!state.welcomeVisible) return;
    const welcome = $("welcome");
    if (welcome) {
      welcome.classList.remove("welcome-fade-out");
      welcome.classList.add("welcome-dismissed");
      welcome.hidden = true;
    }
    state.welcomeVisible = false;
  }

  function fadeWelcomeOnFirstMessage() {
    if (!state.welcomeVisible || state.hasUserSent) return;
    state.hasUserSent = true;
    const welcome = $("welcome");
    if (!welcome) return;
    welcome.classList.add("welcome-fade-out");
    setTimeout(() => {
      if (welcome.classList.contains("welcome-fade-out")) clearWelcome();
    }, 400);
  }

  function restoreWelcomeScreen() {
    const welcome = $("welcome");
    if (!welcome) return;
    welcome.classList.remove("welcome-dismissed", "welcome-fade-out");
    welcome.hidden = false;
    const loader = $("welcome-loader");
    if (loader) loader.classList.remove("done");
    const ver = $("welcome-version");
    if (ver) {
      ver.hidden = false;
      ver.classList.add("loading-dots");
      ver.classList.remove("connected", "error");
      ver.textContent = "Starting";
    }
    const onb = $("welcome-onboarding");
    if (onb) onb.innerHTML = "";
    state.welcomeVisible = true;
    state.connectionState = "connecting";
    state.startingPhase = false;
    state.hasUserSent = false;
    state.optimisticUserText = null;
  }

  function showAgentPending() {
    if (state.agentPendingEl || state.suppressReplayTurn) return;
    const el = document.createElement("div");
    el.className = "agent-pending";
    el.innerHTML =
      `<div class="agent-pending-inner">` +
        `<div class="agent-pending-avatar">` +
          `<span class="agent-pending-mark">${GROK_MARK}</span>` +
          `<span class="agent-pending-ring" aria-hidden="true"></span>` +
        `</div>` +
        `<div class="agent-pending-body">` +
          `<span class="agent-pending-label loading-dots">Thinking</span>` +
          `<div class="thinking-wave" aria-hidden="true">` +
            `<span></span><span></span><span></span><span></span><span></span>` +
          `</div>` +
        `</div>` +
        `<div class="agent-pending-shimmer"></div>` +
      `</div>`;
    messagesEl.appendChild(el);
    state.agentPendingEl = el;
    scrollToBottom();
  }

  function hideAgentPending() {
    if (!state.agentPendingEl) return;
    state.agentPendingEl.remove();
    state.agentPendingEl = null;
  }

  function setConnectionStatus(status, info) {
    info = info || {};
    state.connectionState = status;
    const verEl = $("welcome-version");
    const loader = $("welcome-loader");
    if (status === "connecting") {
      if (verEl) {
        verEl.classList.add("loading-dots");
        verEl.classList.remove("connected", "error");
        verEl.textContent = info.updating ? "Updating Grok Build CLI" : "Starting";
      }
      if (loader) loader.classList.add("active");
      if (state.connectTimer) clearTimeout(state.connectTimer);
      state.connectTimer = setTimeout(() => {
        if (state.connectionState === "connecting") {
          setConnectionStatus("error", {
            message: "Connection timed out — check Grok CLI and try again",
          });
        }
      }, 60000);
    } else if (status === "connected") {
      if (state.connectTimer) { clearTimeout(state.connectTimer); state.connectTimer = null; }
      if (info.version) state.cliVersion = info.version;
      state.startingPhase = false;
      if (verEl) verEl.hidden = true;
      if (loader) {
        loader.classList.remove("active");
        loader.classList.add("ready");
      }
    } else if (status === "error") {
      if (state.connectTimer) { clearTimeout(state.connectTimer); state.connectTimer = null; }
      state.startingPhase = false;
      if (verEl) {
        verEl.classList.remove("loading-dots", "connected");
        verEl.classList.add("error");
        verEl.textContent = info.message || "Connection failed";
      }
      if (loader) loader.classList.remove("active");
      const onb = $("welcome-onboarding");
      if (onb && !onb.innerHTML.trim()) {
        onb.innerHTML =
          `<div class="onb">` +
            `<p class="onb-desc">${escapeHtml(info.message || "Could not connect to Grok CLI")}</p>` +
            `<button class="onb-action" type="button" data-act="recheck">Retry connection</button>` +
          `</div>`;
      }
    }
  }

  function resetForNewSession() {
    hideAgentPending();
    for (const child of Array.from(messagesEl.children)) {
      if (child.id !== "welcome") child.remove();
    }
    restoreWelcomeScreen();
    const loader = $("welcome-loader");
    if (loader) loader.classList.add("active");
    setConnectionStatus("connecting", {});
    state.pendingDiffByToolCallId.clear();
    state.toolItemsByToolCallId.clear();
    state.activeAgentEl = null;
    state.activeAgentRaw = "";
    state.activeUserEl = null;
    state.activeUserRaw = "";
    state.activeThoughtEl = null;
    state.activeThoughtHdrEl = null;
    state.thoughtBuffer = "";
    state.activeToolGroupEl = null;
    state.replaying = false;
    state.planHistoryQueue = [];
    state.userMsgCount = 0;
    state.suppressReplayTurn = false;
    state.skipUserBubble = false;
    hidePlanProcessing();
  }

  function showOnboarding(mode, info) {
    info = info || {};
    const welcome = $("welcome");
    if (welcome) {
      welcome.classList.remove("welcome-dismissed", "welcome-fade-out");
      welcome.hidden = false;
    }
    state.welcomeVisible = true;
    const onb = $("welcome-onboarding");
    const ver = $("welcome-version");
    if (!onb) return;
    if (mode === "missing-cli") {
      if (ver) { ver.classList.remove("loading-dots"); ver.textContent = "CLI not installed"; }
      onb.innerHTML =
        `<div class="onb">` +
          `<p class="onb-heading">Install the Grok CLI</p>` +
          `<p class="onb-desc">Download and install the Grok CLI from the official xAI site, then return here and re-check the connection.</p>` +
          `<button class="onb-action" type="button" data-act="runInstall">Open install page</button>` +
          `<button class="onb-action onb-secondary" type="button" data-act="recheck">Re-check connection</button>` +
        `</div>`;
    } else if (mode === "auth-required") {
      if (ver) {
        ver.hidden = false;
        ver.classList.remove("loading-dots");
        ver.textContent = info.message || "Authentication required";
      }
      onb.innerHTML =
        `<div class="onb">` +
          `<p class="onb-heading">Sign in to continue</p>` +
          `<p class="onb-desc"><strong>SuperGrok Heavy subscription</strong> &mdash; required for the <em>Grok Build</em> entitlement.</p>` +
          `<button class="onb-action" type="button" data-act="runLogin">Open terminal &amp; run <code>grok login</code></button>` +
          `<button class="onb-action onb-secondary" type="button" data-act="recheck">Re-check connection</button>` +
        `</div>`;
    } else {
      onb.innerHTML = "";
    }
  }

  function makeCollapsible(el, container) {
    el.classList.add("collapsible");
    const expandBtn = document.createElement("button");
    expandBtn.className = "msg-expand-btn";
    expandBtn.textContent = "Show more";
    container.appendChild(expandBtn);
    expandBtn.onclick = () => {
      el.classList.remove("collapsible");
      expandBtn.style.display = "none";
      const collapseBtn = document.createElement("button");
      collapseBtn.className = "msg-collapse-btn";
      collapseBtn.textContent = "Show less";
      container.appendChild(collapseBtn);
      collapseBtn.onclick = () => {
        el.classList.add("collapsible");
        expandBtn.style.display = "";
        collapseBtn.remove();
      };
    };
  }

  function addMessage(role, text, chips) {
    if (role === "user") fadeWelcomeOnFirstMessage();
    const el = document.createElement("div");
    el.className = `msg ${role}`;
    el._copyText = text || "";

    let contentParent = el;
    if (role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "msg-bubble";
      el.appendChild(bubble);
      contentParent = bubble;
    }

    const body = document.createElement("div");
    body.className = "body";
    if (text) body.innerHTML = renderMarkdown(text);
    contentParent.appendChild(body);

    if (role === "user" && chips && chips.length > 0) {
      const chipsRow = document.createElement("div");
      chipsRow.className = "msg-chips";
      for (const chip of chips) {
        const tag = document.createElement("span");
        tag.className = "msg-chip";
        const fileName = chip.relPath.split("/").pop() || chip.relPath;
        tag.innerHTML = `<span class="msg-chip-icon">${ICON.file}</span><span>${escapeHtml(truncate(fileName, 22))}</span>`;
        tag.title = chip.relPath;
        chipsRow.appendChild(tag);
      }
      contentParent.appendChild(chipsRow);
    }

    if (role === "user" || role === "agent") {
      const actions = document.createElement("div");
      actions.className = "msg-actions";
      const copyBtn = document.createElement("button");
      copyBtn.className = "msg-action-btn msg-copy-btn";
      copyBtn.type = "button";
      copyBtn.title = "Copy message";
      copyBtn.innerHTML = `<span class="msg-action-glyph">${ICON.copy}</span>`;
      const ts = document.createElement("span");
      ts.className = "msg-timestamp";
      ts.textContent = formatTime(Date.now());
      actions.appendChild(copyBtn);
      actions.appendChild(ts);
      el.appendChild(actions);
    }

    messagesEl.appendChild(el);
    scrollToBottom();
    if (role === "user" && text) {
      requestAnimationFrame(() => {
        if (body.scrollHeight > 56) makeCollapsible(el, contentParent);
      });
    }
    return body;
  }

  const TOOL_VERB = {
    read_file: "Read", file_read: "Read",
    write_file: "Write", file_write: "Write", write: "Write",
    bash: "Run", execute: "Run", run_command: "Run", run_terminal_command: "Run",
    shell: "Run", run_bash: "Run",
    list_dir: "List", list_directory: "List",
    search_files: "Search", grep: "Search", ripgrep: "Search",
    search_replace: "Edit", edit_file: "Edit", str_replace: "Edit",
    web_search: "Web search", search_web: "Web search",
    web_fetch: "Fetch", webfetch: "Fetch",
  };

  function toolName(call) {
    return call.tool || call.name || call.title || "";
  }
  function toolFilePath(call) {
    const r = call.rawInput || call.input || {};
    return r.target_file || r.filePath || r.file_path || r.path ||
      (Array.isArray(r.paths) ? r.paths[0] : "");
  }
  function prettyPath(p) {
    if (!p) return "";
    if (p === "." || p === "./") return "root folder";
    return p.split("/").pop() || p;
  }
  function categorize(call) {
    const n = toolName(call);
    if (call.kind === "read" || /^(read_file|file_read|list_dir|list_directory)$/.test(n)) return "explore";
    if (/^(web_search|search_web|web_fetch|webfetch)$/.test(n)) return "web";
    return "other";
  }
  function summarizeTools(calls) {
    let explore = 0, web = 0, other = 0;
    for (const c of calls) {
      const cat = categorize(c);
      if (cat === "explore") explore++;
      else if (cat === "web") web++;
      else other++;
    }
    const parts = [];
    if (explore) parts.push(`Explored ${explore} item${explore === 1 ? "" : "s"}`);
    if (web) parts.push("searched web");
    if (other) parts.push(`ran ${other} command${other === 1 ? "" : "s"}`);
    return parts.length ? parts.join(", ").replace(/^./, (c) => c.toUpperCase()) : "Tool calls";
  }

  function inProgressLabel(call) {
    const name = toolName(call);
    const filePath = toolFilePath(call);
    if (/^(list_dir|list_directory)$/.test(name)) {
      return filePath ? `Listing ${prettyPath(filePath)}` : "Listing files";
    }
    if (/^(read_file|file_read)$/.test(name) || call.kind === "read") {
      return filePath ? `Reading ${prettyPath(filePath)}` : "Reading file";
    }
    if (/^(web_search|search_web)$/.test(name)) return "Searching web";
    if (/^(web_fetch|webfetch)$/.test(name)) return "Fetching page";
    if (/^(grep|ripgrep|search_files)$/.test(name)) return "Searching code";
    if (/^(write_file|file_write|write|edit_file|search_replace|str_replace)$/.test(name) || call.kind === "edit") {
      return filePath ? `Editing ${prettyPath(filePath)}` : "Editing file";
    }
    if (/^(bash|execute|run_command|run_terminal_command|shell|run_bash)$/.test(name) || call.kind === "execute") {
      return "Running command";
    }
    return name ? `Running ${name}` : "Running tool";
  }

  function toolLabel(call) {
    const name = toolName(call);
    const verb = TOOL_VERB[name] ||
      (call.kind === "read" ? "Read" : call.kind === "edit" ? "Edit" :
       call.kind === "execute" ? "Run" : null);
    const r = call.rawInput || call.input || {};
    const filePath = toolFilePath(call);
    const command = r.command || r.cmd;

    let target = "";
    if (filePath) {
      const base = prettyPath(filePath);
      const isRead = name === "read_file" || name === "file_read";
      if (isRead && r.offset != null && r.limit != null) {
        const end = Number(r.offset) + Number(r.limit) - 1;
        target = `${base} lines ${r.offset}-${end}`;
      } else {
        target = base;
      }
    } else if (command) {
      target = command.length > 40 ? command.slice(0, 40) + "…" : command;
    } else {
      const fallback = Object.values(r).find(
        (v) => typeof v === "string" && v.length > 0 && v.length < 120
      ) || "";
      target = fallback ? fallback.split("/").pop() || fallback : "";
    }

    if (verb && target) return `${verb} ${target}`;
    if (verb) return verb;
    return name || "tool";
  }

  function closeToolGroup() {
    if (!state.activeToolGroupEl) return;
    const el = state.activeToolGroupEl;
    const calls = el._calls || [];

    if (calls.length === 1) {
      const flat = document.createElement("div");
      flat.className = "tool-flat";
      flat.textContent = toolLabel(calls[0]);
      el.replaceWith(flat);
    } else {
      el.classList.remove("in-progress");
      const hdr = el.querySelector(".tool-group-header");
      hdr.querySelector(".tool-group-label").textContent = summarizeTools(calls);
      const chev = hdr.querySelector(".tool-chevron");
      if (chev) chev.textContent = "▾";
    }
    state.activeToolGroupEl = null;
  }

  // LOCAL PATCH: seal early agent/thought bubbles above a new tool group so
  // later agent text lands *below* the tools (latest work stays visible).
  function sealLiveOutputAbove() {
    flushAgent();
    flushThought();
    state.activeAgentEl = null;
    state.activeAgentRaw = "";
    state.activeThoughtEl = null;
    state.activeThoughtHdrEl = null;
    state.thoughtBuffer = "";
    state.thoughtStartTime = null;
  }

  function agentBubbleIsStale() {
    if (!state.activeAgentEl || !messagesEl) return false;
    const wrapper = state.activeAgentEl.closest(".msg-wrapper") ?? state.activeAgentEl.parentElement;
    if (!wrapper || !wrapper.parentElement) return false;
    return wrapper.nextElementSibling != null;
  }

  function addToToolGroup(call) {
    hideAgentPending();
    clearWelcome();
    if (!state.activeToolGroupEl) {
      sealLiveOutputAbove();
      const el = document.createElement("div");
      el.className = "tool-group in-progress";
      el._calls = [];
      const hdr = document.createElement("div");
      hdr.className = "tool-group-header";
      const body = document.createElement("div");
      body.className = "tool-group-body";
      body.hidden = true;
      el.appendChild(hdr);
      el.appendChild(body);
      messagesEl.appendChild(el);
      state.activeToolGroupEl = el;
    }

    const el = state.activeToolGroupEl;
    el._calls.push(call);
    const hdr = el.querySelector(".tool-group-header");
    const body = el.querySelector(".tool-group-body");

    const item = document.createElement("div");
    item.className = "tool-item";
    item.textContent = toolLabel(call);
    body.appendChild(item);
    if (call.toolCallId) state.toolItemsByToolCallId.set(call.toolCallId, item);

    hdr.innerHTML =
      `<span class="tool-group-label">${escapeHtml(inProgressLabel(call))}</span>` +
      `<span class="tool-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>` +
      `<span class="tool-chevron" aria-hidden="true">▾</span>`;
    hdr.onclick = () => {
      const expanded = !body.hidden;
      body.hidden = expanded;
      el.classList.toggle("expanded", !expanded);
    };
    scrollToBottom();
  }

  function attachDiffPreviewToToolItem(toolCallId, diff) {
    const item = state.toolItemsByToolCallId.get(toolCallId);
    if (!item || item.querySelector(".preview-link")) return; // already attached
    const oldLines = (diff.oldText || "").split("\n").length;
    const newLines = (diff.newText || "").split("\n").length;
    const sub = document.createElement("div");
    sub.className = "tool-item-subtitle";
    sub.textContent = `${oldLines} → ${newLines} lines`;
    item.appendChild(sub);
    const preview = document.createElement("button");
    preview.className = "preview-link";
    preview.textContent = "open diff preview →";
    preview.onclick = (e) => {
      e.stopPropagation(); // don't toggle the tool-group expand/collapse
      vscode.postMessage({
        type: "openDiff",
        path: diff.path,
        oldText: diff.oldText,
        newText: diff.newText,
      });
    };
    item.appendChild(preview);
    scrollToBottom();
  }

  function addSessionContextBanner() {
    clearWelcome();
    const existing = document.getElementById("summarizing-indicator");
    if (existing) existing.remove();
    const el = document.createElement("div");
    el.className = "session-context-banner";
    el.textContent = "Context from previous session applied";
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  function addError(text) {
    clearWelcome();
    const el = document.createElement("div");
    el.className = "msg error";
    el.textContent = text;
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  // Hover actions for an inlined image/video, anchored top-right like the
  // code-block copy button: copy the on-disk path, or open it in VS Code. Both
  // are the only way to reach a *video's* file (its click drives playback
  // controls, so the click-to-open we give images can't apply there).
  function buildMediaActions(path) {
    const actions = document.createElement("div");
    actions.className = "generated-media-actions";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "generated-media-btn";
    copyBtn.title = "Copy path";
    copyBtn.innerHTML = ICON.copy;
    copyBtn.onclick = (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(path).then(() => {
        copyBtn.innerHTML = ICON.check;
        copyBtn.classList.add("copied");
        setTimeout(() => { copyBtn.innerHTML = ICON.copy; copyBtn.classList.remove("copied"); }, 1500);
      });
    };

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "generated-media-btn";
    openBtn.title = "Open in VS Code";
    openBtn.innerHTML = ICON.file;
    openBtn.onclick = (e) => {
      e.stopPropagation();
      vscode.postMessage({ type: "openFile", path });
    };

    actions.appendChild(copyBtn);
    actions.appendChild(openBtn);
    return actions;
  }

  // Render generated media (grok `/imagine` image or `/imagine-video` video).
  // `src` is a renderable source the host resolved for a generated file — a
  // webview URI streamed from disk (big videos) or a base64 data: URI; `url` is
  // a remote link we open externally. Clicking an image opens its source file in
  // VS Code; video gets native <video> controls. Both expose hover icons (copy
  // path / open in VS Code) over the top-right corner.
  function addGeneratedMedia(msg) {
    if (state.suppressReplayTurn) return;
    const isVideo = msg.media === "video";
    closeToolGroup();
    clearWelcome();
    const el = document.createElement("div");
    el.className = "generated-image" + (isVideo ? " generated-video" : "");
    if (msg.src) {
      if (isVideo) {
        const video = document.createElement("video");
        video.src = msg.src;
        video.controls = true;
        video.preload = "metadata";
        video.playsInline = true;
        el.appendChild(video);
      } else {
        const img = document.createElement("img");
        img.src = msg.src;
        img.alt = "Generated image";
        img.loading = "lazy";
        if (msg.path) {
          img.title = "Open " + msg.path;
          img.style.cursor = "pointer";
          img.onclick = () => vscode.postMessage({ type: "openFile", path: msg.path });
        }
        el.appendChild(img);
      }
      if (msg.path) el.appendChild(buildMediaActions(msg.path));
    } else if (msg.url) {
      const link = document.createElement("button");
      link.className = "preview-link";
      link.textContent = isVideo ? "open generated video ↗" : "open generated image ↗";
      link.onclick = () => vscode.postMessage({ type: "openUrl", url: msg.url });
      el.appendChild(link);
    }
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  // Distinct card for a subagent tool call (grok's parallel-subagent feature),
  // so delegated work reads as "Subagent: <type>" instead of disappearing into
  // the generic tool group. Collapsed scaffold — child-call nesting awaits a
  // probe of the live subagent wire shape (research/subagents.md).
  function addSubagentCard(call) {
    hideAgentPending();
    closeToolGroup();
    clearWelcome();
    const el = document.createElement("div");
    el.className = "subagent-card";
    const label = escapeHtml(subagentLabel(call));
    el.innerHTML =
      `<span class="subagent-badge">${ICON.listTree || "🤖"}</span>` +
      `<span class="subagent-label">Subagent: ${label}</span>`;
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  function addPlanNotice(text) {
    clearWelcome();
    const el = document.createElement("div");
    el.className = "plan-notice";
    el.innerHTML = `${ICON.listTree}<span>${escapeHtml(text)}</span>`;
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  function appendThought(text) {
    if (state.suppressReplayTurn) return; // thinking inside the primer turn
    hideAgentPending();
    hidePlanProcessing(); // thought streaming → indicator obsolete
    state.activeUserEl = null;
    state.skipUserBubble = false; // marker-only verdict turn is over
    clearWelcome();
    if (!state.activeThoughtEl) {
      if (!state.thoughtStartTime) state.thoughtStartTime = Date.now();
      state.thoughtBuffer = "";
      const el = document.createElement("div");
      el.className = "msg thinking";
      const hdr = document.createElement("div");
      hdr.className = "thinking-header";
      hdr.innerHTML = `<span class="thinking-chevron">▶</span><span class="thinking-label loading-dots">Thinking</span>`;
      const body = document.createElement("div");
      body.className = "thinking-body";
      body.hidden = true;
      hdr.onclick = () => {
        const open = body.hidden;
        body.hidden = !open;
        hdr.querySelector(".thinking-chevron").textContent = open ? "▼" : "▶";
      };
      el.appendChild(hdr);
      el.appendChild(body);
      messagesEl.appendChild(el);
      state.activeThoughtEl = body;
      state.activeThoughtHdrEl = hdr;
    }
    state.thoughtBuffer += text;
    if (!state.thoughtRenderScheduled) {
      state.thoughtRenderScheduled = true;
      requestAnimationFrame(flushThought);
    }
  }

  function flushThought() {
    state.thoughtRenderScheduled = false;
    if (!state.activeThoughtEl) return;
    state.activeThoughtEl.textContent = state.thoughtBuffer;
    scrollToBottom();
  }

  function appendAgent(text) {
    if (state.suppressReplayTurn) return; // grok's response to the primer
    hideAgentPending();
    hidePlanProcessing(); // agent output started — clear the indicator
    state.activeUserEl = null;
    state.skipUserBubble = false; // marker-only verdict turn is over
    closeToolGroup();
    clearWelcome();
    // LOCAL PATCH: if the live agent bubble already has siblings below it
    // (tools), start a fresh bubble under the tools instead of growing above.
    if (agentBubbleIsStale()) {
      state.activeAgentEl = null;
      state.activeAgentRaw = "";
    }
    if (!state.activeAgentEl) {
      state.activeAgentEl = addMessage("agent", "");
      state.activeAgentRaw = "";
    }
    state.activeAgentRaw += text;
    if (!state.agentRenderScheduled) {
      state.agentRenderScheduled = true;
      requestAnimationFrame(flushAgent);
    }
  }

  function flushAgent() {
    state.agentRenderScheduled = false;
    if (!state.activeAgentEl) return;
    state.activeAgentEl.innerHTML = renderMarkdown(state.activeAgentRaw);
    const wrapper = state.activeAgentEl.parentElement;
    if (wrapper) wrapper._copyText = state.activeAgentRaw;
    scrollToBottom();
  }

  // Finalize the current agent turn (flush buffers, stamp the "Thought for Ns"
  // label, close any open tool group) and clear the active-element handles so
  // the next chunk starts a fresh bubble. Used on promptComplete and at the
  // user-message boundary while replaying a loaded session.
  function commitAgentTurn() {
    hideAgentPending();
    flushAgent();
    flushThought();
    if (state.thoughtStartTime && state.activeThoughtHdrEl) {
      const label = state.activeThoughtHdrEl.querySelector(".thinking-label");
      // Replayed turns have no real elapsed time, so drop the seconds. The live
      // header animated its ellipsis via .loading-dots — strip it once settled.
      if (label) {
        label.classList.remove("loading-dots");
        label.textContent = state.replaying
          ? "Thought"
          : `Thought for ${Math.round((Date.now() - state.thoughtStartTime) / 1000)}s`;
      }
      state.thoughtStartTime = null;
    }
    closeToolGroup();
    state.activeAgentEl = null;
    state.activeAgentRaw = "";
    state.activeThoughtEl = null;
    state.activeThoughtHdrEl = null;
  }

  // Replayed user prompts (session/load) arrive as user_message_chunk updates.
  // Commit any in-flight agent turn first, then accumulate into one user bubble.
  function appendUserChunk(text) {
    // Replay-only: live user bubbles come from the optimistic `userMessage`
    // post. grok ≥0.2.33 echoes the live prompt back as a user_message_chunk;
    // the host already drops those, but guard here too so a stray live echo
    // can never double the bubble.
    if (!state.replaying) return;
    if (state.activeAgentEl || state.activeThoughtEl || state.activeToolGroupEl) {
      commitAgentTurn();
    }
    clearWelcome();
    if (!state.activeUserEl && !state.skipUserBubble) {
      // A new user message is starting. If we're replaying and this message is
      // the extension's primer, suppress it AND grok's response to it — both
      // are extension plumbing the user never typed, and we don't want them
      // surfacing as fake user bubbles on every session restore.
      if (state.replaying && PRIMER_PATTERN.test(text)) {
        state.suppressReplayTurn = true;
        return;
      }
      state.suppressReplayTurn = false;
      // Drain saved plan cards that should appear BEFORE this user message — the
      // verdict message that resolved a plan is the boundary, so drain first even
      // for a marker-only verdict that itself renders no bubble.
      drainPlanHistory(state.userMsgCount);
      if (state.replaying) {
        const mk = stripPlanMarker(text);
        if (mk.matched) {
          // A plan-verdict protocol message. Live never counted or showed a
          // marker-only verdict (e.g. plain "[Plan cancelled]"), so skip it here
          // too — both to hide the grok-only marker and to keep userMsgCount
          // aligned with the afterUserMessage positions the host persisted.
          if (!mk.rest.trim()) {
            state.skipUserBubble = true;
            return;
          }
          // Marker + comment: drop the marker, keep the user's words. Live
          // counted this (the comment), so we count it here too.
          text = mk.rest;
        }
      }
      state.userMsgCount += 1;
      state.activeUserEl = addMessage("user", "");
      state.activeUserRaw = "";
    }
    if (state.skipUserBubble) return; // marker-only verdict: no user bubble
    if (state.suppressReplayTurn) return; // still inside the primer's user message
    state.activeUserRaw += text;
    state.activeUserEl.innerHTML = renderMarkdown(state.activeUserRaw);
    scrollToBottom();
  }

  // Render and dequeue every saved plan whose `afterUserMessage` <= cutoff.
  // Plans without a saved position never drain here — they fall out at the end
  // of replay when we flush the rest of the queue.
  function drainPlanHistory(cutoff) {
    if (!state.planHistoryQueue.length) return;
    state.planHistoryQueue = state.planHistoryQueue.filter((p) => {
      if (typeof p.afterUserMessage === "number" && p.afterUserMessage <= cutoff) {
        addPlanHistoryCard(p.text, p.verdict, p.planPath, p.planName);
        return false;
      }
      return true;
    });
  }

  function flushPlanHistory() {
    if (!state.planHistoryQueue.length) return;
    for (const p of state.planHistoryQueue) addPlanHistoryCard(p.text, p.verdict, p.planPath, p.planName);
    state.planHistoryQueue = [];
  }

  function showPlanProcessing() {
    hidePlanProcessing(); // dedupe
    clearWelcome();
    const el = document.createElement("div");
    el.className = "plan-processing";
    el.innerHTML = '<span class="plan-processing-dots"><span></span><span></span><span></span></span>';
    el.setAttribute("aria-label", "Grok is processing");
    messagesEl.appendChild(el);
    state.planProcessingEl = el;
    scrollToBottom();
  }

  function hidePlanProcessing() {
    if (state.planProcessingEl && state.planProcessingEl.parentElement) {
      state.planProcessingEl.parentElement.removeChild(state.planProcessingEl);
    }
    state.planProcessingEl = null;
  }

  // Follow new output only while the user is already at the bottom. Scrolling
  // up to read is sticky until they return to the bottom themselves.
  let pinToBottom = true;
  messagesEl.addEventListener("scroll", () => {
    pinToBottom = isScrolledToBottom(
      messagesEl.scrollTop,
      messagesEl.scrollHeight,
      messagesEl.clientHeight,
    );
  }, { passive: true });

  function scrollToBottom() {
    if (!pinToBottom) return;
    requestAnimationFrame(() => {
      if (!pinToBottom) return;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      requestAnimationFrame(() => {
        if (!pinToBottom) return;
        messagesEl.scrollTop = messagesEl.scrollHeight;
      });
    });
  }

  // ---------- permission card ----------

  function addPermissionCard(req) {
    clearWelcome();
    const el = document.createElement("div");
    el.className = "card permission perm-card";

    const panel = document.createElement("div");
    panel.className = "perm-card-panel";

    const title = document.createElement("div");
    title.className = "perm-card-title";
    const rawTitle = req.toolCall?.title || `permission: ${req.toolCall?.kind || "tool"}`;
    const codeMatch = rawTitle.match(/`([^`]+)`/);
    if (codeMatch) {
      const before = rawTitle.slice(0, codeMatch.index);
      const after = rawTitle.slice((codeMatch.index || 0) + codeMatch[0].length);
      title.innerHTML =
        `${escapeHtml(before)}<code class="perm-path">${escapeHtml(codeMatch[1])}</code>${escapeHtml(after)}`;
    } else {
      title.textContent = rawTitle;
    }
    panel.appendChild(title);

    const diff = state.pendingDiffByToolCallId.get(req.toolCall?.toolCallId);
    if (diff) {
      const subtitle = document.createElement("div");
      subtitle.className = "perm-card-subtitle";
      const oldLines = (diff.oldText || "").split("\n").length;
      const newLines = (diff.newText || "").split("\n").length;
      subtitle.textContent = `${diff.path} — ${oldLines} → ${newLines} lines`;
      panel.appendChild(subtitle);

      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "preview-link perm-preview-link";
      preview.textContent = "open diff preview →";
      preview.onclick = () =>
        vscode.postMessage({
          type: "openDiff",
          path: diff.path,
          oldText: diff.oldText,
          newText: diff.newText,
        });
      panel.appendChild(preview);
    }
    el.appendChild(panel);

    const actions = document.createElement("div");
    actions.className = "card-actions perm-card-actions";
    for (const opt of req.options || []) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = opt.name;
      if (opt.kind === "allow_always") btn.classList.add("perm-session");
      if (opt.kind === "allow_once") btn.classList.add("perm-yes");
      if (opt.kind === "reject_once") btn.classList.add("perm-no");
      btn.onclick = () => {
        vscode.postMessage({
          type: "permissionAnswer",
          requestId: req.id,
          optionId: opt.optionId,
        });
        el.classList.add("resolved");
        for (const b of actions.querySelectorAll("button")) b.disabled = true;
        const chosen = document.createElement("div");
        chosen.className = "perm-chosen";
        chosen.textContent = opt.name;
        el.appendChild(chosen);
      };
      actions.appendChild(btn);
    }
    el.appendChild(actions);
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  // ---------- question card (ask_user_question) ----------

  // A "Grok is asking" label + the question text, prominent. Shared by the live
  // and restored cards so they look identical.
  function buildQuestionHead(el, headingText) {
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = headingText;
    el.appendChild(title);
    return title;
  }

  // The green "✓ <labels>" line shown once a question is answered (or "(skipped)").
  function answerLineEl(labels) {
    const ans = document.createElement("div");
    ans.className = "question-answer";
    ans.textContent = labels ? "✓ " + labels : "(skipped)";
    return ans;
  }

  // Inline card for grok's x.ai/ask_user_question. Renders each question with
  // its options; single-select with one question resolves on click (like the
  // permission card), otherwise the user picks across questions and submits.
  // The host replies with { outcome: "accepted", answers } — keyed by question
  // text — which unblocks grok's tool mid-turn. On answer the card COLLAPSES to
  // the question + a clear green "✓ <chosen>" so it's obvious grok received it
  // (the bare grey-out gave no such signal).
  function addQuestionCard(req) {
    clearWelcome();
    const questions = Array.isArray(req.questions) ? req.questions : [];
    const el = document.createElement("div");
    el.className = "card question";

    const title = buildQuestionHead(el, "Grok is asking");

    // selections[i] = array of chosen labels for question i.
    const selections = questions.map(() => []);
    const oneClick = questions.length === 1 && !questions[0].multiSelect;

    let submitBtn;
    let skip;
    // Collapse the card to its answered/skipped representation: drop the option
    // buttons + Submit + Skip, retitle, and append the chosen answer per block.
    const collapse = (skipped) => {
      el.classList.add("resolved");
      title.textContent = skipped ? "Skipped" : "You answered";
      const actions = el.querySelector(".card-actions");
      if (actions) actions.remove();
      if (skip) skip.remove();
      [...el.querySelectorAll(".question-block")].forEach((block, qi) => {
        const opts = block.querySelector(".question-options");
        if (opts) opts.remove();
        block.appendChild(answerLineEl(skipped ? "" : (selections[qi] || []).join(", ")));
      });
    };
    const submit = () => {
      const { answers } = buildQuestionAnswers(questions, selections);
      vscode.postMessage({ type: "questionAnswer", requestId: req.id, answers, annotations: {} });
      collapse(false);
    };

    questions.forEach((q, qi) => {
      const block = document.createElement("div");
      block.className = "question-block";
      const qText = document.createElement("div");
      qText.className = "question-text";
      qText.textContent = questionText(q);
      block.appendChild(qText);

      const opts = document.createElement("div");
      opts.className = "question-options";
      for (const opt of q.options || []) {
        const btn = document.createElement("button");
        btn.className = "question-option";
        const lbl = document.createElement("span");
        lbl.className = "question-option-label";
        lbl.textContent = opt.label || "";
        btn.appendChild(lbl);
        if (opt.description) {
          const desc = document.createElement("span");
          desc.className = "question-option-desc";
          desc.textContent = opt.description;
          btn.appendChild(desc);
        }
        btn.onclick = () => {
          if (oneClick) {
            selections[qi] = [opt.label];
            submit();
            return;
          }
          if (q.multiSelect) {
            const i = selections[qi].indexOf(opt.label);
            if (i >= 0) { selections[qi].splice(i, 1); btn.classList.remove("selected"); }
            else { selections[qi].push(opt.label); btn.classList.add("selected"); }
          } else {
            selections[qi] = [opt.label];
            for (const sib of opts.querySelectorAll(".question-option")) sib.classList.remove("selected");
            btn.classList.add("selected");
          }
          if (submitBtn) {
            submitBtn.disabled = !buildQuestionAnswers(questions, selections).allAnswered;
          }
        };
        opts.appendChild(btn);
      }
      block.appendChild(opts);
      el.appendChild(block);
    });

    if (!oneClick) {
      const actions = document.createElement("div");
      actions.className = "card-actions";
      submitBtn = document.createElement("button");
      submitBtn.className = "primary";
      submitBtn.textContent = "Submit";
      submitBtn.disabled = true;
      submitBtn.onclick = submit;
      actions.appendChild(submitBtn);
      el.appendChild(actions);
    }

    skip = document.createElement("button");
    skip.className = "question-skip";
    skip.textContent = "Skip";
    skip.onclick = () => {
      vscode.postMessage({ type: "questionCancel", requestId: req.id });
      collapse(true);
    };
    el.appendChild(skip);

    messagesEl.appendChild(el);
    scrollToBottom();
  }

  // Extract the text payload from a tool_call_update's content array
  // (`[{ type:"content", content:{ type:"text", text } }]`, with a flatter
  // `{ text }` fallback).
  function toolUpdateText(call) {
    const c = call && call.content;
    if (Array.isArray(c)) {
      for (const item of c) {
        const t = (item && item.content && item.content.text) ?? (item && item.text);
        if (typeof t === "string") return t;
      }
    }
    return "";
  }

  // The ask_user_question tool is named differently per agent (grok-build:
  // `ask_user_question`, cursor/composer: `AskQuestion`), and on session REPLAY
  // grok relabels the tool_call's title to the display form "Ask: <question>".
  // So we detect by title OR by the presence of `rawInput.questions`.
  function isQuestionToolTitle(title) {
    const t = String(title || "").replace(/[_\s]/g, "").toLowerCase();
    return t === "askuserquestion" || t === "askquestion";
  }
  // Pull the question list from a (possibly replayed) ask tool_call. Falls back to
  // synthesizing one question from an "Ask: <question>" display title when the
  // structured rawInput.questions didn't survive the replay.
  function questionsFromCall(call) {
    const q = call && call.rawInput && call.rawInput.questions;
    if (Array.isArray(q) && q.length) return q;
    const title = String((call && call.title) || "");
    if (/^ask[:\s]/i.test(title)) return [{ question: title.replace(/^ask[:\s]+/i, "").trim() }];
    return null;
  }
  function isQuestionTool(call) {
    return isQuestionToolTitle(call && call.title) || questionsFromCall(call) != null;
  }

  // A question's display text (grok-build uses `question`, cursor uses `prompt`).
  function questionText(q) {
    return (q && (q.question || q.prompt)) || "";
  }

  // Resolve the chosen labels per question from grok's replayed tool result.
  // Two formats exist (the agents differ):
  //   grok-build: `User has answered your questions: "<question>"="<labels>", …`
  //   cursor:     `User questions responses:\nQuestion <qid>: Selected option(s) <oid>, <oid>`
  // Returns an array of label strings parallel to `questions` (empty = unmatched).
  function restoredLabelsByQuestion(questions, answerText) {
    const text = String(answerText || "");
    const out = questions.map(() => "");
    let m, matched = false;
    // Format A — quoted "question"="labels".
    const reA = /"([^"]+)"\s*=\s*"([^"]*)"/g;
    while ((m = reA.exec(text))) {
      const qi = questions.findIndex((q) => questionText(q) === m[1]);
      if (qi >= 0) { out[qi] = m[2]; matched = true; }
    }
    if (matched) return out;
    // Format B — option ids per question id; map ids back to labels.
    const reB = /Question\s+([^\s:]+)\s*:\s*Selected option\(s\)\s*([^\n]*)/gi;
    while ((m = reB.exec(text))) {
      const qid = m[1].trim();
      const qi = questions.findIndex((q) => String(q && q.id) === qid);
      if (qi < 0) continue;
      const opts = questions[qi].options || [];
      out[qi] = m[2].split(",").map((s) => s.trim()).filter(Boolean).map((id) => {
        const o = opts.find((x) => String(x && x.id) === id || (x && x.label) === id);
        return o ? o.label : id;
      }).join(", ");
    }
    return out;
  }

  function cleanAnswerText(text) {
    return String(text || "")
      .replace(/^User has answered your questions:\s*/i, "")
      .replace(/^User questions responses:\s*/i, "")
      .replace(/\s*You can now continue.*$/is, "")
      .trim();
  }

  // Read-only "You answered" card rebuilt during session resume. The questions
  // render immediately (they're always on the replayed tool_call); the answer is
  // filled in by `fillRestoredAnswer` when it lands (on the tool_call snapshot or
  // a later update). Handles both the grok-build and cursor/composer schemas.
  // Returns the card element so the update path can fill its answer later.
  function addRestoredQuestionCard(questions, answerText) {
    clearWelcome();
    const qs = Array.isArray(questions) ? questions : [];
    const el = document.createElement("div");
    el.className = "card question resolved";
    el._questions = qs;
    buildQuestionHead(el, "You answered");
    qs.forEach((q) => {
      const block = document.createElement("div");
      block.className = "question-block";
      const qText = document.createElement("div");
      qText.className = "question-text";
      qText.textContent = questionText(q);
      block.appendChild(qText);
      el.appendChild(block);
    });
    messagesEl.appendChild(el);
    if (answerText) fillRestoredAnswer(el, answerText);
    scrollToBottom();
    return el;
  }

  // Append the chosen answer(s) to a restored card once the result text is known.
  // Idempotent — the answer often arrives both on the tool_call and in an update.
  function fillRestoredAnswer(el, answerText) {
    if (!el || el._answered || !answerText) return;
    const qs = el._questions || [];
    const labels = restoredLabelsByQuestion(qs, answerText);
    const anyLabel = labels.some((l) => l);
    if (qs.length && anyLabel) {
      [...el.querySelectorAll(".question-block")].forEach((block, qi) => {
        if (!block.querySelector(".question-answer")) block.appendChild(answerLineEl(labels[qi]));
      });
    } else {
      const clean = cleanAnswerText(answerText);
      if (clean) el.appendChild(answerLineEl(clean));
    }
    el._answered = true;
  }

  // ---------- plan card ----------

  const VERDICT_LABEL = {
    approved: "Approved",
    rejected: "Rejected",
    abandoned: "Cancelled",
  };

  function pathBaseName(p) {
    return String(p || "").split(/[\\/]/).filter(Boolean).pop() || "plan.md";
  }

  function addPlanFileLink(el, planPath, planName) {
    if (!planPath) return;
    const planTools = document.createElement("div");
    planTools.className = "plan-tools";
    const link = document.createElement("a");
    link.className = "file-ref-link plan-file-link";
    link.href = planPath;
    link.title = planPath;
    const code = document.createElement("code");
    code.textContent = planName || pathBaseName(planPath);
    link.appendChild(code);
    planTools.appendChild(link);
    el.appendChild(planTools);
  }

  function addPlanCard(req) {
    clearWelcome();
    // Finalize any in-flight Thinking / agent / tool group so it doesn't sit
    // above the plan card showing "Thinking..." forever. Stamps "Thought for Ns"
    // on the header and closes the tool group.
    commitAgentTurn();
    const el = document.createElement("div");
    el.className = "card plan";
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = "Plan ready for review";
    el.appendChild(title);

    const sub = document.createElement("div");
    sub.className = "card-subtitle";
    sub.textContent = "Nothing has been written yet. Approve, reject with feedback, or cancel to leave plan mode.";
    el.appendChild(sub);

    const planText = req.plan || "";
    addPlanFileLink(el, req.planPath, req.planName);

    const body = document.createElement("div");
    body.className = "plan-body";
    body.innerHTML = planText ? renderMarkdown(planText) : "(empty plan)";
    el.appendChild(body);

    const feedback = document.createElement("textarea");
    feedback.className = "plan-feedback";
    feedback.rows = 2;
    feedback.placeholder = "Optional comment — Grok decides what to do with it";
    el.appendChild(feedback);

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const mk = (label, cls, verdict, withComment) => {
      const b = document.createElement("button");
      b.textContent = label;
      if (cls) b.classList.add(cls);
      b.dataset.verdict = verdict;
      b.onclick = () => {
        const comment = withComment ? feedback.value.trim() : "";
        vscode.postMessage({
          type: "exitPlanAnswer",
          requestId: req.id,
          verdict,
          ...(comment ? { comment } : {}),
        });
        el.classList.add("resolved");
        // Collapse to the same clean representation as a restored history card:
        // drop the buttons + comment box and show one colored verdict label.
        // (The comment, if any, lands as its own user bubble below.)
        actions.remove();
        feedback.remove();
        const status = document.createElement("div");
        status.className = "plan-verdict-label plan-verdict-" + verdict;
        status.textContent = VERDICT_LABEL[verdict] ?? "Resolved";
        el.appendChild(status);
      };
      return b;
    };
    actions.appendChild(mk("Approve & implement", "primary", "approved", true));
    actions.appendChild(mk("Reject", "", "rejected", true));
    actions.appendChild(mk("Cancel", "secondary", "abandoned", true));
    el.appendChild(actions);
    messagesEl.appendChild(el);
    scrollToBottom();
  }

  // Read-only plan card for resumed sessions. The original exit_plan_mode request
  // is long gone, so there's nothing to respond to — we just show the plan text
  // grok wrote during that session, recovered from ~/.grok/sessions/.../plan.md,
  // and the verdict the user gave it (persisted in globalState).
  function addPlanHistoryCard(text, verdict, planPath, planName) {
    clearWelcome();
    const el = document.createElement("div");
    el.className = "card plan plan-history";
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = "Plan from this session";
    el.appendChild(title);

    const sub = document.createElement("div");
    sub.className = "card-subtitle";
    const verdictLabel = VERDICT_LABEL[verdict];
    sub.textContent = verdictLabel
      ? `Restored from the previous session — you ${verdictLabel.toLowerCase()} this plan.`
      : "Restored from the previous session.";
    el.appendChild(sub);

    addPlanFileLink(el, planPath, planName);

    const body = document.createElement("div");
    body.className = "plan-body";
    body.innerHTML = text ? renderMarkdown(text) : "(empty plan)";
    el.appendChild(body);

    if (verdictLabel) {
      const status = document.createElement("div");
      status.className = "plan-verdict-label plan-verdict-" + verdict;
      status.textContent = verdictLabel;
      el.appendChild(status);
    }

    messagesEl.appendChild(el);
    scrollToBottom();
  }

  // ---------- chips ----------

  function isImagePath(p) {
    return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(p || "");
  }

  function renderChips() {
    chipsEl.innerHTML = "";
    const visible = state.chips.filter((c) => !c.hidden);
    for (const chip of state.chips) {
      const el = document.createElement("div");
      const img = isImagePath(chip.path);
      el.className = "chip" + (chip.hidden ? " chip-hidden" : "") + (img ? " chip-image" : "");
      el.title = chip.path;
      const fileName = (chip.relPath.split("/").pop() || chip.relPath);
      el.innerHTML = (chip.hidden ? ICON.eyeOff : (img ? ICON.image : ICON.file)) +
        `<span>${truncate(fileName, 18)}</span>`;
      el.onclick = () => vscode.postMessage({ type: "toggleChip", id: chip.id });
      chipsEl.appendChild(el);
    }
    if (chipsRow) chipsRow.hidden = state.chips.length === 0;
    if (addBtn) {
      const n = visible.length;
      addBtn.dataset.count = n > 0 ? String(n) : "";
      addBtn.title = n > 0 ? `${n} file${n === 1 ? "" : "s"} attached` : "Add context";
    }
    updateActionButton();
  }

  // ---------- donut ----------

  function updateDonut(used) {
    const max = Math.max(1, Number(state.contextWindow) || 200000);
    used = Math.max(0, Number(used) || 0);
    const pct = Math.min(100, Math.round((used / max) * 100));
    const circumference = 2 * Math.PI * 5;
    const arc = (pct / 100) * circumference;
    donutArc.setAttribute("stroke-dasharray", `${arc} ${circumference}`);
    let color = "var(--vscode-charts-green, #4ec9b0)";
    if (pct > 90) color = "var(--vscode-charts-red, #f48771)";
    else if (pct > 70) color = "var(--vscode-charts-yellow, #d7ba7d)";
    donutArc.setAttribute("stroke", color);
    donutLabel.textContent = `${toK(used)}/${toK(max)}`;
    donutLabel.title = `${used.toLocaleString()} / ${max.toLocaleString()} tokens`;
  }

  // ---------- slash autocomplete ----------

  function updateSlash() {
    const m = (input.value.slice(0, input.selectionStart || 0)).match(/(?:^|\n)\/(\S*)$/);
    if (!m) { slashPopover.hidden = true; state.slashFiltered = []; return; }
    const q = m[1].toLowerCase().replace(/^\//, "");
    const cmds = state.commands || [];
    const prefix = cmds.filter((c) => String(c.name || "").replace(/^\//, "").toLowerCase().startsWith(q));
    state.slashFiltered = prefix.length
      ? prefix
      : cmds.filter((c) => String(c.name || "").replace(/^\//, "").toLowerCase().includes(q));
    if (!state.slashFiltered.length) { slashPopover.hidden = true; return; }
    state.slashActive = 0;
    renderSlash();
    slashPopover.hidden = false;
  }

  function renderSlash() {
    slashPopover.innerHTML = "";
    let activeEl = null;
    state.slashFiltered.forEach((cmd, i) => {
      const el = document.createElement("div");
      el.className = `slash-item${i === state.slashActive ? " active" : ""}`;
      if (i === state.slashActive) activeEl = el;
      const name = document.createElement("div");
      name.className = "slash-name";
      name.textContent = `/${cmd.name}`;
      el.appendChild(name);
      if (cmd.description) {
        const d = document.createElement("div");
        d.className = "slash-desc";
        d.textContent = cmd.description;
        el.appendChild(d);
      }
      el.onclick = () => pickSlash(cmd);
      slashPopover.appendChild(el);
    });
    if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
  }

  function pickSlash(cmd) {
    const name = String(cmd.name || "").replace(/^\//, "");
    input.value = input.value.replace(/(?:^|\n)\/(\S*)$/, (full) =>
      full.startsWith("\n") ? `\n/${name} ` : `/${name} `,
    );
    slashPopover.hidden = true;
    input.focus();
  }

  // ---------- send ----------

  function hasComposerContent() {
    return !!input.value.trim() || state.chips.some((c) => !c.hidden);
  }

  function updateActionButton() {
    if (!actionBtn) return;
    actionBtn.classList.remove(
      "stop", "initializing", "mic-mode", "send-mode",
      "listening", "transcribing", "connecting", "needs-setup",
    );
    if (state.busy) {
      if (state.busyLocked) {
        actionBtn.innerHTML = ICON.spinner;
        actionBtn.title = "Initializing…";
        actionBtn.classList.add("initializing");
        actionBtn.disabled = true;
        return;
      }
      actionBtn.innerHTML = ICON.square;
      actionBtn.title = "Stop";
      actionBtn.classList.add("stop");
      actionBtn.disabled = false;
      return;
    }
    if (state.mic === "listening") {
      actionBtn.innerHTML = ICON.micWaves;
      actionBtn.title = "Listening — click to stop";
      actionBtn.classList.add("listening");
      actionBtn.disabled = false;
      return;
    }
    if (state.mic === "connecting") {
      actionBtn.innerHTML = ICON.spinner;
      actionBtn.title = "Starting mic…";
      actionBtn.classList.add("connecting");
      actionBtn.disabled = false;
      return;
    }
    if (state.mic === "transcribing") {
      actionBtn.innerHTML = ICON.spinner;
      actionBtn.title = "Transcribing…";
      actionBtn.classList.add("transcribing");
      actionBtn.disabled = true;
      return;
    }
    if (hasComposerContent()) {
      actionBtn.innerHTML = ICON.arrowUp;
      actionBtn.title = "Send";
      actionBtn.classList.add("send-mode");
      actionBtn.disabled = false;
      return;
    }
    actionBtn.innerHTML = ICON.mic;
    actionBtn.title = state.voiceConfigured
      ? "Voice input (Windows speech / STT)"
      : "Voice — needs setup";
    actionBtn.classList.add("mic-mode");
    actionBtn.classList.toggle("needs-setup", !state.voiceConfigured);
    actionBtn.disabled = false;
  }

  function onActionClick() {
    if (state.busy) {
      vscode.postMessage({ type: "cancel" });
      return;
    }
    if (state.mic === "listening" || state.mic === "connecting") {
      toggleMic();
      return;
    }
    if (hasComposerContent()) {
      sendOrStop();
    } else {
      toggleMic();
    }
  }

  function sendOrStop() {
    if (state.busy) {
      // Stop mode: ask the host to cancel grok's in-flight turn. We do NOT
      // clear state.busy here — that happens when the cancelled turn actually
      // ends (agentEnd / agentError), so the button stays as "Stop" until the
      // CLI confirms.
      vscode.postMessage({ type: "cancel" });
      return;
    }
    const text = input.value.trim();
    if (!text && state.chips.every((c) => c.hidden)) return;
    const visibleChips = state.chips.filter((c) => !c.hidden);
    fadeWelcomeOnFirstMessage();
    state.optimisticUserText = text;
    addMessage("user", text, visibleChips);
    state.busy = true;
    updateActionButton();
    state.activeAgentEl = null;
    state.activeAgentRaw = "";
    state.activeThoughtEl = null;
    state.activeThoughtHdrEl = null;
    state.thoughtStartTime = null;
    state.activeToolGroupEl = null;
    showAgentPending();
    vscode.postMessage({ type: "send", text, chips: state.chips });
    input.value = "";
    renderInputHighlight();
    slashPopover.hidden = true;
  }

  // ---------- voice input ----------

  // The mic button records in the extension host (webviews can't reach the mic)
  // and transcribes via xAI Speech-to-Text. We optimistically flip to
  // "listening" on click for instant feedback; the host confirms or, on any
  // setup failure (no API key, ffmpeg missing), sends "voiceError" to reset us.
  function setMic(event) {
    state.mic = nextMicState(state.mic, event);
    updateActionButton();
  }

  function toggleMic() {
    if (state.mic === "idle") {
      // Skip the optimistic "listening" flash when we know no key is set — the
      // host will pop the setup guidance instead of recording. Still send
      // voiceStart so the host (the authority on the key) makes the call.
      if (state.voiceConfigured) {
        // Remember what's already typed; live partials replace only the tail.
        state.voiceBase = input.value;
        state.voiceLive = false;
        state.voiceQueue = [];
        setMic("start");
      }
      vscode.postMessage({ type: "voiceStart" });
    } else if (state.mic === "listening" || state.mic === "connecting") {
      setMic("stop");
      vscode.postMessage({ type: "voiceStop" });
    }
    // "transcribing": ignore clicks until the transcript or an error arrives.
  }

  // Append a transcript to whatever's typed (batch mode — one-shot result).
  function insertTranscript(text) {
    const t = (text || "").trim();
    if (!t) return;
    const cur = input.value;
    const sep = cur && !/\s$/.test(cur) ? " " : "";
    input.value = cur + sep + t;
    input.focus();
    updateSlash();
    renderInputHighlight();
  }

  // base + live transcript, with a separating space unless base already ends in
  // whitespace (or the tail is empty). Used for streaming partials/final.
  function composeVoiceTail(base, text) {
    const t = text || "";
    if (!base) return t;
    if (!t || /\s$/.test(base)) return base + t;
    return base + " " + t;
  }

  // Mirror the composer text onto the backdrop, wrapping a trailing send command
  // ("grok send") in an accent pill. Call whenever the input value changes.
  function renderInputHighlight() {
    if (!inputHighlight) return;
    const text = input.value;
    const range = trailingSendPhrase(text, state.voiceSendPhrase);
    if (!range) {
      inputHighlight.textContent = "";
    } else {
      const before = text.slice(0, range.index);
      const cmd = text.slice(range.index, range.index + range.length);
      inputHighlight.innerHTML = escapeHtml(before) + '<span class="cmd-token">' + escapeHtml(cmd) + "</span>";
    }
    inputHighlight.scrollTop = input.scrollTop;
    inputHighlight.scrollLeft = input.scrollLeft;
  }

  // Submit a voice-dictated message (continuous "grok send"). Mirrors sendOrStop's
  // send path but takes explicit text (the composer is cleared separately so the
  // mic can keep listening for the next utterance).
  function submitVoiceMessage(text) {
    const t = (text || "").trim();
    if (!t) return;
    fadeWelcomeOnFirstMessage();
    state.optimisticUserText = t;
    addMessage("user", t, state.chips.filter((c) => !c.hidden));
    state.busy = true;
    updateActionButton();
    showAgentPending();
    state.activeAgentEl = null;
    state.activeAgentRaw = "";
    state.activeThoughtEl = null;
    state.activeThoughtHdrEl = null;
    state.thoughtStartTime = null;
    state.activeToolGroupEl = null;
    vscode.postMessage({ type: "send", text: t, chips: state.chips });
  }

  // Send the next message dictated while Grok was busy (so you can keep talking
  // through Grok's responses without waiting).
  function flushVoiceQueue() {
    if (state.busy || !state.voiceQueue.length) return;
    submitVoiceMessage(state.voiceQueue.shift());
  }

  // ---------- inbound ----------

  window.addEventListener("message", (e) => {
    const msg = e.data;
    switch (msg.type) {
      case "clipboardText": {
        const resolve = pendingClipboardReads.get(msg.requestId);
        if (resolve) {
          pendingClipboardReads.delete(msg.requestId);
          resolve(typeof msg.text === "string" ? msg.text : "");
        }
        break;
      }
      case "modKey":
        // Host keybinding (focusedView == grok.chat) when workbench steals C/V/X/A.
        runModKey(String(msg.key || "").toLowerCase(), !!msg.shiftKey);
        break;
      case "initialState":
        state.useCtrlEnter = msg.useCtrlEnter;
        state.effort = msg.effort || "";
        state.cwd = msg.cwd || "";
        state.extVersion = msg.extVersion || "";
        break;
      case "grokUpdateStatus":
        // Reply to the About panel's checkGrokUpdate. The check also reports the
        // CLI's current version — adopt it, since the ACP handshake doesn't always
        // give us one (native Windows build) and otherwise the panel would show a
        // bare "—" right next to a confident "CLI is up to date".
        state.grokUpdate = {
          current: msg.current, latest: msg.latest,
          updateAvailable: !!msg.updateAvailable, error: msg.error || null,
        };
        if (msg.current) state.cliVersion = msg.current;
        if (!gearPopover.hidden && state.gearView === "about") renderAboutPanel(false);
        break;
      case "initialized": {
        state.cliVersion = msg.info.version || "";
        const onb = $("welcome-onboarding");
        if (onb) onb.innerHTML = "";
        if (state.connectionState !== "connected") {
          state.startingPhase = true;
          setConnectionStatus("connecting", {});
        }
        break;
      }
      case "cliUpdating": {
        setConnectionStatus("connecting", { updating: true });
        break;
      }
      case "connectionState":
        if (msg.state === "connecting") setConnectionStatus("connecting", { updating: msg.updating });
        else if (msg.state === "connected") setConnectionStatus("connected", { version: msg.version });
        else if (msg.state === "error") setConnectionStatus("error", { message: msg.message });
        break;
      case "session": {
        state.currentModelId = msg.currentModelId;
        state.availableModels = msg.models || [];
        const m = state.availableModels.find((x) => x.modelId === msg.currentModelId);
        if (m?.totalContextTokens) state.contextWindow = m.totalContextTokens;
        updateDonut(0);
        updateModelPill();
        if (state.connectionState !== "connected") {
          setConnectionStatus("connected", { version: state.cliVersion });
        }
        break;
      }
      case "modelChanged":
        state.currentModelId = msg.modelId;
        updateModelPill();
        break;
      case "modeChanged":
        state.currentModeId = msg.modeId;
        updateModeBtn(msg.modeId);
        break;
      case "openModePopover":
        openModePopover();
        break;
      case "openModelPopover":
        openModelPopover();
        break;
      case "voiceState":
        // Host confirms a transition (e.g. recording actually started). Only
        // accept the known states; ignore anything unexpected.
        if (msg.status === "listening" || msg.status === "transcribing") {
          state.mic = msg.status;
          updateActionButton();
        } else if (msg.status === "idle") {
          // Hard reset — the host stopped voice (e.g. session switch). Clear the
          // live flag and any queued messages too, not just the button.
          state.mic = "idle";
          state.voiceLive = false;
          state.voiceQueue = [];
          updateActionButton();
        }
        break;
      case "voiceConfigured":
        state.voiceConfigured = !!msg.value;
        if (typeof msg.sendPhrase === "string") state.voiceSendPhrase = msg.sendPhrase;
        updateActionButton();
        renderInputHighlight();
        break;
      case "voicePartial":
        // Live streaming update: replace the tail after the pre-dictation base.
        state.voiceLive = true;
        input.value = composeVoiceTail(state.voiceBase, msg.text || "");
        renderInputHighlight();
        break;
      case "voiceSubmit": {
        // Continuous "grok send": submit now (or queue if Grok is mid-response),
        // clear the composer, and keep the mic listening for the next utterance.
        const t = (msg.text || "").trim();
        state.voiceBase = "";
        state.voiceLive = false;
        input.value = "";
        renderInputHighlight();
        if (t) {
          if (state.busy) state.voiceQueue.push(t);
          else submitVoiceMessage(t);
        }
        break;
      }
      case "voiceTranscript":
        // Final result. Streaming replaces the live tail; batch appends.
        if (state.voiceLive) {
          input.value = composeVoiceTail(state.voiceBase, (msg.text || "").trim());
          input.focus();
          updateSlash();
          renderInputHighlight();
        } else {
          insertTranscript(msg.text);
        }
        state.voiceLive = false;
        setMic("transcript");
        // "grok send" detected: submit hands-free — but only when idle, so it
        // never doubles as a "stop" on an in-flight turn.
        if (msg.send && !state.busy) sendOrStop();
        break;
      case "voiceError":
        // Setup/record/transcribe failed (the host already showed the reason).
        state.voiceLive = false;
        setMic("error");
        break;
      case "chips":
        state.chips = msg.chips;
        renderChips();
        break;
      case "commandsUpdate":
        state.commands = msg.commands || [];
        break;
      case "userMessage":
        fadeWelcomeOnFirstMessage();
        drainPlanHistory(state.userMsgCount);
        state.userMsgCount += 1;
        if (state.optimisticUserText !== null && msg.text === state.optimisticUserText) {
          state.optimisticUserText = null;
        } else {
          addMessage("user", msg.text, msg.chips || []);
        }
        if (!state.agentPendingEl && state.busy) showAgentPending();
        // If the indicator is showing and a NEW (live-send) user message comes
        // in, hide it. (When the host posts a userMessage as part of the verdict
        // flow, it then immediately posts planProcessing, which re-shows it
        // after we hide here — the net effect is correct: indicator below.)
        hidePlanProcessing();
        break;
      case "agentStart":
        showAgentPending();
        break;
      case "thoughtChunk":
        appendThought(msg.text);
        break;
      case "messageChunk":
        appendAgent(msg.text);
        break;
      case "media":
        addGeneratedMedia(msg);
        break;
      case "userMessageChunk":
        appendUserChunk(msg.text);
        break;
      case "historyReplay":
        if (msg.active) {
          state.replaying = true;
          state.suppressReplayTurn = false; // fresh replay starts unsuppressed
        } else {
          commitAgentTurn(); // finalize the last turn while still flagged as replay
          state.replaying = false;
          state.suppressReplayTurn = false; // replay over → no longer suppressing
          // Anything left in the queue is either legacy (no afterUserMessage)
          // or was resolved after the final user message of the session. Render
          // it now at the bottom so we don't silently drop those plans.
          flushPlanHistory();
        }
        break;
      case "planHistoryQueue":
        // Sent by the host right before replay starts. Drives inline placement
        // of historical plan cards from appendUserChunk / live userMessage.
        state.planHistoryQueue = (msg.plans || []).slice();
        state.userMsgCount = 0;
        break;
      case "planProcessing":
        showPlanProcessing();
        break;
      case "toolCall":
        if (state.suppressReplayTurn) break; // tool calls inside the primer turn (unlikely but defensive)
        if (isQuestionTool(msg.call)) {
          // No generic tool chip — the question card stands in for it.
          if (state.replaying) {
            // Resume: render the read-only card NOW from the tool_call (the
            // questions are always present); the answer rides on this snapshot or
            // arrives in a later update keyed by the same toolCallId.
            const el = addRestoredQuestionCard(questionsFromCall(msg.call) || [], toolUpdateText(msg.call));
            if (msg.call.toolCallId) state.restoredCardsByToolCallId.set(msg.call.toolCallId, el);
          } else {
            // Live: the interactive card comes from `questionRequest`; just stash
            // so the matching update is recognized (and the chip stays suppressed).
            state.questionToolCalls.set(msg.call.toolCallId, { questions: questionsFromCall(msg.call) || [] });
          }
          break;
        }
        if (isSubagentToolCall(msg.call)) {
          addSubagentCard(msg.call);
          break;
        }
        addToToolGroup(msg.call);
        break;
      case "toolCallUpdate": {
        if (state.suppressReplayTurn) break;
        // Resume: fill the answer into the matching restored card when it lands.
        const restoredEl = state.restoredCardsByToolCallId.get(msg.call?.toolCallId);
        if (restoredEl) {
          fillRestoredAnswer(restoredEl, toolUpdateText(msg.call));
          break;
        }
        // Live: the interactive card already handled the answer; drop the stash so
        // the chip stays suppressed and we don't fall through to the diff path.
        if (state.questionToolCalls.has(msg.call?.toolCallId)) {
          if (toolUpdateText(msg.call) || String(msg.call?.status).toLowerCase() === "completed") {
            state.questionToolCalls.delete(msg.call.toolCallId);
          }
          break;
        }
        // Fallback: a replayed answer update with no matching card (tool_call
        // missing/unmatched). Rebuild a card from the result text rather than
        // leaving the resumed turn blank.
        if (state.replaying) {
          const t = toolUpdateText(msg.call);
          if (/answered your questions|questions responses/i.test(t)) {
            addRestoredQuestionCard([], t);
            break;
          }
        }
        const c = msg.call?.content;
        if (Array.isArray(c)) {
          for (const item of c) {
            if (item?.type === "diff") {
              const diff = {
                path: item.path,
                oldText: item.oldText ?? "",
                newText: item.newText ?? "",
              };
              state.pendingDiffByToolCallId.set(msg.call.toolCallId, diff);
              attachDiffPreviewToToolItem(msg.call.toolCallId, diff);
            }
          }
        }
        break;
      }
      case "permissionRequest":
        addPermissionCard(msg.req);
        break;
      case "exitPlanRequest":
        addPlanCard(msg.req);
        break;
      case "questionRequest":
        addQuestionCard(msg.req);
        break;
      case "planHistory":
        addPlanHistoryCard(msg.text, msg.verdict, msg.planPath, msg.planName);
        break;
      case "planNotice":
        addPlanNotice(msg.text);
        break;
      case "planBlocked":
        addPlanNotice(
          msg.kind === "terminal"
            ? `Plan mode blocked a command: ${msg.target}`
            : `Plan mode blocked a write to ${msg.target}`,
        );
        break;
      case "promptComplete":
        // Finalize the Thinking block and update the token donut — but DO NOT
        // clear busy here. agentEnd is now the single authoritative "user can
        // send again" signal, so that the verdict → afterTurn flow can keep
        // busy=true across two consecutive client.prompt() calls (the original
        // turn ends emitting promptComplete; afterTurn's follow-up turn then
        // runs and emits its own agentEnd at the end, which clears busy).
        commitAgentTurn();
        if (msg.meta?.totalTokens) updateDonut(msg.meta.totalTokens);
        break;
      case "agentReset": {
        hidePlanProcessing(); // turn is being reset, indicator no longer applies
        // Drop the in-flight agent bubble entirely. Used when the host wants to
        // suppress the rest of the current turn (e.g. after Reject, where
        // grok's false "approved" response would otherwise leak through).
        if (state.activeAgentEl) {
          const wrapper = state.activeAgentEl.closest(".msg-wrapper") ?? state.activeAgentEl.parentElement;
          (wrapper ?? state.activeAgentEl).remove();
        }
        state.activeAgentEl = null;
        state.activeAgentRaw = "";
        state.activeThoughtEl = null;
        state.activeThoughtHdrEl = null;
        state.thoughtStartTime = null;
        // Also clear the rAF-scheduled flag so the next messageChunk arms its
        // own rAF instead of relying on the stale one that might fire on a
        // detached element.
        state.agentRenderScheduled = false;
        break;
      }
      case "agentError":
        hideAgentPending();
        addError(msg.text);
        state.busy = false;
        updateActionButton();
        flushVoiceQueue(); // don't strand messages dictated during this turn
        break;
      case "agentEnd":
        hideAgentPending();
        state.busy = false;
        updateActionButton();
        flushVoiceQueue(); // send anything dictated while Grok was responding
        break;
      case "exit":
        addError(`Grok exited (code ${msg.code}). Click the new session button to restart.`);
        state.busy = false;
        state.voiceQueue = []; // session is dead — drop anything queued for it
        updateActionButton();
        break;
      case "setBusy":
        // Host-driven busy state for flows where there's no natural agentEnd
        // (e.g. session-start priming). When `locked` is true the button shows
        // a spinner and is disabled (no interrupt option); when false (or
        // omitted) the button shows a stop icon and clicks cancel the in-flight
        // CLI work.
        state.busy = !!msg.value;
        state.busyLocked = !!msg.locked;
        updateActionButton();
        if (!state.busy) {
          flushVoiceQueue();
          if (state.startingPhase) {
            state.startingPhase = false;
            setConnectionStatus("connected", { version: state.cliVersion });
          } else if (state.connectionState === "connecting") {
            setConnectionStatus("connected", { version: state.cliVersion });
          }
        }
        updateModelPill();
        if (!gearPopover.hidden) renderGearMain();
        if (modelPopover && !modelPopover.hidden) openModelPopover();
        break;
      case "summarizing": {
        clearWelcome();
        const si = document.createElement("div");
        si.id = "summarizing-indicator";
        si.className = "session-context-banner loading-dots";
        si.textContent = "Summarizing";
        messagesEl.appendChild(si);
        scrollToBottom();
        break;
      }
      case "sessionContext":
        addSessionContextBanner();
        break;
      case "clearMessages":
        resetForNewSession();
        break;
      case "onboarding":
        showOnboarding(msg.state, { platform: msg.platform, message: msg.message });
        break;
      case "error":
        addError(msg.text);
        break;
      case "xaiNotification":
        break;
      case "sessions":
        state.sessions = msg.entries || [];
        state.activeSessionId = msg.activeId || null;
        if (!historyPopover.hidden) renderHistoryList();
        break;
    }
  });

  // ---------- wire ----------

  if (actionBtn) {
    actionBtn.onclick = (e) => { e.stopPropagation(); onActionClick(); };
    updateActionButton();
  }
  newBtn.onclick = () => {
    resetForNewSession();
    vscode.postMessage({ type: "newSession" });
  };
  if (modeBtn) modeBtn.onclick = (e) => { e.stopPropagation(); openModePopover(); };
  if (modelBtn) modelBtn.onclick = (e) => { e.stopPropagation(); openModelPopover(); };
  if (uploadBtn) uploadBtn.onclick = (e) => { e.stopPropagation(); vscode.postMessage({ type: "pickFile" }); };
  gearBtn.onclick = (e) => { e.stopPropagation(); openGearPopover(); };
  addBtn.onclick = (e) => { e.stopPropagation(); openAddPopover(); };
  historyBtn.onclick = (e) => { e.stopPropagation(); openHistoryPopover(); };
  modePopover.addEventListener("click", (e) => e.stopPropagation());
  if (modelPopover) modelPopover.addEventListener("click", (e) => e.stopPropagation());
  gearPopover.addEventListener("click", (e) => e.stopPropagation());
  addPopover.addEventListener("click", (e) => e.stopPropagation());
  historyPopover.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", (e) => {
    const copyBtn = e.target.closest(".code-copy-btn");
    if (copyBtn) {
      e.preventDefault();
      e.stopPropagation();
      const codeEl = copyBtn.parentElement && copyBtn.parentElement.querySelector("pre code");
      // innerText (not textContent) so diff blocks, whose lines are block-level
      // spans with no literal newlines, still copy as one line per row.
      const text = codeEl ? codeEl.innerText : "";
      navigator.clipboard.writeText(text).then(() => {
        const label = copyBtn.querySelector(".code-copy-label");
        const glyph = copyBtn.querySelector(".code-copy-glyph");
        const prevLabel = label ? label.textContent : "";
        const prevGlyph = glyph ? glyph.innerHTML : "";
        if (label) label.textContent = "Copied";
        if (glyph) glyph.innerHTML = ICON.check;
        copyBtn.classList.add("copied");
        setTimeout(() => {
          if (label) label.textContent = prevLabel;
          if (glyph) glyph.innerHTML = prevGlyph;
          copyBtn.classList.remove("copied");
        }, 1500);
      });
      return;
    }
    const onbAction = e.target.closest(".onb-action");
    if (onbAction) {
      e.preventDefault();
      e.stopPropagation();
      const act = onbAction.dataset.act;
      if (act === "runInstall") vscode.postMessage({ type: "runInstallCmd" });
      else if (act === "runLogin") vscode.postMessage({ type: "runGrokLogin" });
      else if (act === "recheck") vscode.postMessage({ type: "recheckConnection" });
      return;
    }
    const onbCopy = e.target.closest(".onb-copy");
    if (onbCopy) {
      e.preventDefault();
      e.stopPropagation();
      const cmd = onbCopy.dataset.cmd || "";
      navigator.clipboard.writeText(cmd).then(() => {
        const prevHtml = onbCopy.innerHTML;
        onbCopy.innerHTML = ICON.check;
        onbCopy.classList.add("copied");
        setTimeout(() => {
          onbCopy.innerHTML = prevHtml;
          onbCopy.classList.remove("copied");
        }, 1500);
      });
      return;
    }
    const msgCopyBtn = e.target.closest(".msg-copy-btn");
    if (msgCopyBtn) {
      e.preventDefault();
      e.stopPropagation();
      const msgEl = msgCopyBtn.closest(".msg");
      const text = (msgEl && msgEl._copyText) || "";
      navigator.clipboard.writeText(text).then(() => {
        const glyph = msgCopyBtn.querySelector(".msg-action-glyph");
        const prevGlyph = glyph ? glyph.innerHTML : "";
        if (glyph) glyph.innerHTML = ICON.check;
        msgCopyBtn.classList.add("copied");
        setTimeout(() => {
          if (glyph) glyph.innerHTML = prevGlyph;
          msgCopyBtn.classList.remove("copied");
        }, 1500);
      });
      return;
    }
    closePopovers();
    const a = e.target.closest("a[href]");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") || "";
    if (/^https?:\/\//i.test(href)) {
      vscode.postMessage({ type: "openUrl", url: href });
    } else if (/^[a-zA-Z]:[\\/]/.test(href) || href.startsWith("\\\\") || !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      vscode.postMessage({ type: "openFile", path: href });
    }
  });

  input.addEventListener("input", () => {
    updateSlash();
    renderInputHighlight();
    updateActionButton();
  });
  input.addEventListener("scroll", () => {
    if (!inputHighlight) return;
    inputHighlight.scrollTop = input.scrollTop;
    inputHighlight.scrollLeft = input.scrollLeft;
  });
  renderInputHighlight();
  input.addEventListener("keydown", (e) => {
    if (!slashPopover.hidden && state.slashFiltered.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.slashActive = (state.slashActive + 1) % state.slashFiltered.length;
        renderSlash(); return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        state.slashActive = (state.slashActive - 1 + state.slashFiltered.length) % state.slashFiltered.length;
        renderSlash(); return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        pickSlash(state.slashFiltered[state.slashActive]); return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        pickSlash(state.slashFiltered[state.slashActive]);
        sendOrStop();
        return;
      }
      if (e.key === "Escape") { slashPopover.hidden = true; return; }
    }
    const sendKey = state.useCtrlEnter
      ? e.key === "Enter" && (e.metaKey || e.ctrlKey)
      : e.key === "Enter" && !e.shiftKey;
    if (sendKey) { e.preventDefault(); sendOrStop(); }
  });

  let dragDepth = 0;
  function showDropOverlay() {
    document.body.classList.add("dragging");
    if (dropOverlay) dropOverlay.hidden = false;
  }
  function hideDropOverlay() {
    dragDepth = 0;
    document.body.classList.remove("dragging");
    if (dropOverlay) dropOverlay.hidden = true;
  }

  /**
   * Convert a file:// URI or Windows-mangled path to something the host can
   * open. Host also runs normalizeAttachPath; we fix the common webview forms
   * here so logs and chips look sane.
   */
  function fileUriOrPathToFs(raw) {
    let p = String(raw || "").trim();
    if (!p) return "";
    if (/^file:/i.test(p)) {
      try {
        // URL parser handles file:///C:/... correctly enough for path extraction
        const u = new URL(p);
        p = decodeURIComponent(u.pathname || "");
      } catch {
        p = decodeURIComponent(p.replace(/^file:\/\//i, ""));
      }
    }
    // Windows: /C:/Users/... → C:/Users/...
    if (/^\/[A-Za-z]:\//.test(p) || /^\/[A-Za-z]:\\/.test(p)) p = p.slice(1);
    return p;
  }

  function postDropPath(path, shift) {
    const cleaned = fileUriOrPathToFs(path);
    if (!cleaned) return;
    vscode.postMessage({ type: "dropFile", path: cleaned, shift: !!shift });
  }

  document.addEventListener("dragenter", (e) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepth++;
    showDropOverlay();
  });
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragleave", (e) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) hideDropOverlay();
  });
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const m = dataUrl.match(/^data:[^;]*;base64,(.+)$/);
        resolve(m ? m[1] : "");
      };
      reader.onerror = () => reject(reader.error || new Error("read failed"));
      reader.readAsDataURL(blob);
    });
  }

  document.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    hideDropOverlay();
    const shift = e.shiftKey;

    // Prefer path when Electron exposes it; otherwise ship bytes (VS Code
    // webviews often strip File.path on Windows).
    const fileList = e.dataTransfer?.files;
    if (fileList && fileList.length) {
      (async () => {
        for (let i = 0; i < fileList.length; i++) {
          const f = fileList[i];
          if (!f) continue;
          if (f.path) {
            postDropPath(f.path, shift);
            continue;
          }
          try {
            if (f.size > 25 * 1024 * 1024) continue;
            const data = await blobToBase64(f);
            if (!data) continue;
            if (f.type && f.type.indexOf("image/") === 0) {
              vscode.postMessage({
                type: "pasteImage",
                mimeType: f.type || "image/png",
                data,
                name: f.name || "dropped.png",
              });
            } else {
              vscode.postMessage({
                type: "dropFileBytes",
                mimeType: f.type || "application/octet-stream",
                data,
                name: f.name || "dropped-file",
              });
            }
          } catch (err) {
            // host logs aren't available here; fail quietly per file
          }
        }
      })();
      return;
    }

    const data =
      e.dataTransfer?.getData("text/uri-list") ||
      e.dataTransfer?.getData("text/plain") ||
      "";
    if (!data) return;
    const lines = data.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
    for (const line of lines) {
      const uri = line.trim();
      if (/^file:/i.test(uri)) {
        postDropPath(uri, shift);
      } else if (/^([A-Za-z]:[\\/]|\/)/.test(uri) || uri.startsWith("\\\\")) {
        postDropPath(uri, shift);
      }
    }
  });

  /**
   * Paste images from the system clipboard into the chat as attachments.
   * Screenshots / "Copy image" land as image/* clipboard items; we base64 them
   * and hand off to the host (which writes a temp file + chip).
   * Plain text paste is left alone so the composer still works.
   */
  function postClipboardImageBlob(blob, nameHint) {
    return new Promise((resolve) => {
      if (!blob) { resolve(false); return; }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || "");
        const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!m) { resolve(false); return; }
        const mimeType = m[1] || blob.type || "image/png";
        const name = nameHint || blob.name || "clipboard.png";
        vscode.postMessage({ type: "pasteImage", mimeType, data: m[2], name });
        resolve(true);
      };
      reader.onerror = () => resolve(false);
      reader.readAsDataURL(blob);
    });
  }

  document.addEventListener("paste", async (e) => {
    const cd = e.clipboardData;
    if (!cd) return;

    const imageBlobs = [];
    // items[] is the usual path for screenshot / "Copy image"
    if (cd.items && cd.items.length) {
      for (let i = 0; i < cd.items.length; i++) {
        const item = cd.items[i];
        if (item && item.type && item.type.indexOf("image/") === 0) {
          const f = item.getAsFile();
          if (f) imageBlobs.push(f);
        }
      }
    }
    // files[] fallback (some hosts put the image there)
    if (imageBlobs.length === 0 && cd.files && cd.files.length) {
      for (let i = 0; i < cd.files.length; i++) {
        const f = cd.files[i];
        if (f && f.type && f.type.indexOf("image/") === 0) imageBlobs.push(f);
      }
    }

    if (imageBlobs.length === 0) {
      // No image — if the clipboard is a local file path, attach it.
      const text = (cd.getData("text/plain") || "").trim();
      if (
        text &&
        !text.includes("\n") &&
        (/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(text) || /^file:/i.test(text)) &&
        (/^([A-Za-z]:[\\/]|\/|\\\\|file:)/i.test(text))
      ) {
        e.preventDefault();
        postDropPath(text, e.shiftKey);
      }
      return;
    }

    e.preventDefault();
    for (const blob of imageBlobs) {
      await postClipboardImageBlob(blob);
    }
  });

  /**
   * VS Code / Cursor often steals Ctrl/Cmd+C/V/X/A/Z for the code editor, so the
   * webview never gets a native clipboard/undo action. Re-implement the common
   * edit shortcuts here (capture phase) + host keybindings (modKey) + host
   * clipboard bridge (vscode.env.clipboard) so transcript copy + composer paste
   * keep working after Marketplace updates / host focus changes.
   *
   * Use KeyboardEvent.code (KeyC/…) — e.key breaks on non-Latin layouts (RU etc.).
   */
  const pendingClipboardReads = new Map(); // requestId -> resolve(text)

  function isEditableTarget(el) {
    if (!el || el.disabled || el.readOnly) return false;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || "").toLowerCase();
    return tag === "textarea" || (tag === "input" && /^(text|search|url|tel|password|email|number)$/i.test(el.type || "text"));
  }

  /** Map physical key → letter for mod shortcuts (layout-independent). */
  function modLetterFromEvent(e) {
    const code = String(e && e.code || "");
    if (code === "KeyC") return "c";
    if (code === "KeyV") return "v";
    if (code === "KeyX") return "x";
    if (code === "KeyA") return "a";
    if (code === "KeyZ") return "z";
    if (code === "KeyY") return "y";
    const key = String(e && e.key || "").toLowerCase();
    if (key === "c" || key === "v" || key === "x" || key === "a" || key === "z" || key === "y") return key;
    return "";
  }

  function getSelectedText() {
    const el = document.activeElement;
    if (isEditableTarget(el) && typeof el.selectionStart === "number") {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      if (start !== end) return String(el.value || "").slice(start, end);
    }
    const sel = window.getSelection && window.getSelection();
    return sel ? String(sel.toString()) : "";
  }

  function syncComposerHelpers() {
    try {
      if (typeof updateSlash === "function") updateSlash();
      if (typeof renderInputHighlight === "function") renderInputHighlight();
    } catch (_) { /* optional helpers */ }
  }

  function insertTextIntoEditable(el, text) {
    if (!el || text == null) return;
    // Prefer insertText so the browser keeps an undo stack (el.value = wipes it).
    try {
      el.focus();
      if (document.execCommand && document.execCommand("insertText", false, String(text))) {
        el.dispatchEvent(new Event("input", { bubbles: true }));
        syncComposerHelpers();
        return;
      }
    } catch (_) { /* fall through */ }
    if (typeof el.selectionStart === "number") {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const value = String(el.value || "");
      el.value = value.slice(0, start) + text + value.slice(end);
      const pos = start + String(text).length;
      try {
        el.selectionStart = el.selectionEnd = pos;
      } catch (_) { /* some inputs reject selection */ }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      syncComposerHelpers();
      return;
    }
    if (el.isContentEditable) {
      try { document.execCommand("insertText", false, text); } catch (_) { /* ignore */ }
    }
  }

  function deleteEditableSelection(el) {
    if (!el || typeof el.selectionStart !== "number") return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (start === end) return;
    const value = String(el.value || "");
    el.value = value.slice(0, start) + value.slice(end);
    try {
      el.selectionStart = el.selectionEnd = start;
    } catch (_) { /* ignore */ }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    try {
      if (typeof updateSlash === "function") updateSlash();
      if (typeof renderInputHighlight === "function") renderInputHighlight();
    } catch (_) { /* optional helpers */ }
  }

  function isImageFilePathText(text) {
    const t = String(text || "").trim();
    return !!(
      t &&
      !t.includes("\n") &&
      (/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(t) || /^file:/i.test(t)) &&
      (/^([A-Za-z]:[\\/]|\/|\\\\|file:)/i.test(t))
    );
  }

  async function writeClipboardText(text) {
    if (!text) return false;
    // Prefer host bridge — webview Clipboard API often fails in VS Code/Cursor.
    try {
      vscode.postMessage({ type: "clipboardWrite", text: String(text) });
    } catch (_) { /* continue to local fallbacks */ }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fall through */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      // Host write was already requested; treat as success so cut can proceed.
      return true;
    }
  }

  function readClipboardTextHost() {
    return new Promise((resolve) => {
      const requestId = "cb-" + Date.now() + "-" + Math.random().toString(36).slice(2, 9);
      const timer = setTimeout(() => {
        if (pendingClipboardReads.has(requestId)) {
          pendingClipboardReads.delete(requestId);
          resolve("");
        }
      }, 2000);
      pendingClipboardReads.set(requestId, (text) => {
        clearTimeout(timer);
        resolve(typeof text === "string" ? text : "");
      });
      try {
        vscode.postMessage({ type: "clipboardRead", requestId });
      } catch (_) {
        clearTimeout(timer);
        pendingClipboardReads.delete(requestId);
        resolve("");
      }
    });
  }

  async function handleModPaste(e) {
    // Images first (clipboard.read), then plain text via host bridge.
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        const items = await navigator.clipboard.read();
        const imageBlobs = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const types = item.types || [];
          for (let j = 0; j < types.length; j++) {
            const type = types[j];
            if (type && type.indexOf("image/") === 0) {
              try {
                const blob = await item.getType(type);
                if (blob) imageBlobs.push(blob);
              } catch (_) { /* skip type */ }
            }
          }
        }
        if (imageBlobs.length) {
          for (const blob of imageBlobs) {
            await postClipboardImageBlob(blob);
          }
          return true;
        }
      }
    } catch (_) { /* permission / unsupported */ }

    let text = await readClipboardTextHost();
    if (!text) {
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          text = await navigator.clipboard.readText();
        }
      } catch (_) { /* ignore */ }
    }
    if (!text) return false;

    if (isImageFilePathText(text)) {
      postDropPath(text.trim(), !!(e && e.shiftKey));
      return true;
    }

    let el = document.activeElement;
    if (!isEditableTarget(el) && input) {
      // Host-forwarded paste often arrives with focus still on the webview body.
      try { input.focus(); } catch (_) { /* ignore */ }
      el = document.activeElement;
    }
    if (isEditableTarget(el)) {
      insertTextIntoEditable(el, text);
      return true;
    }
    // Last resort: put text in the composer so paste is never a silent no-op.
    if (input) {
      insertTextIntoEditable(input, text);
      return true;
    }
    return true;
  }

  function runModKey(key, shiftKey) {
    const active = document.activeElement;
    if (key === "a") {
      const target = isEditableTarget(active) ? active : input;
      if (target && typeof target.select === "function") {
        try { target.focus(); } catch (_) { /* ignore */ }
        target.select();
      }
      return;
    }
    if (key === "z" || key === "y") {
      // Ctrl+Z undo; Ctrl+Y / Ctrl+Shift+Z redo. Host may forward these when
      // the workbench would otherwise undo the editor instead of the composer.
      const target = isEditableTarget(active) ? active : input;
      if (!target) return;
      try { target.focus(); } catch (_) { /* ignore */ }
      const redo = key === "y" || (key === "z" && !!shiftKey);
      try {
        document.execCommand(redo ? "redo" : "undo");
      } catch (_) { /* ignore */ }
      target.dispatchEvent(new Event("input", { bubbles: true }));
      syncComposerHelpers();
      return;
    }
    if (key === "c" || key === "x") {
      const selected = getSelectedText();
      if (!selected) return;
      void writeClipboardText(selected).then((ok) => {
        if (ok && key === "x" && isEditableTarget(document.activeElement)) {
          deleteEditableSelection(document.activeElement);
        }
      });
      return;
    }
    if (key === "v") {
      void handleModPaste({ shiftKey: !!shiftKey });
    }
  }

  // Capture-phase fallback when the key event actually reaches the webview.
  // Prefer e.code so RU/DE/… layouts still map physical C/V/X/A/Z/Y keys.
  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey) return;
    const key = modLetterFromEvent(e);
    if (!key) return;
    // Leave Ctrl+Shift+C (and friends) alone; Shift+V = paste, Shift+Z = redo.
    if (e.shiftKey && key !== "v" && key !== "z") return;

    e.preventDefault();
    e.stopPropagation();
    runModKey(key, e.shiftKey);
  }, true);

  // Tell the host when this webview has keyboard focus so keybindings can use
  // `grok.chatFocus` even if `focusedView == grok.chat` is flaky (secondary bar).
  function postChatFocus(focused) {
    try { vscode.postMessage({ type: "chatFocus", focused: !!focused }); } catch (_) { /* ignore */ }
  }
  window.addEventListener("focus", () => postChatFocus(true));
  window.addEventListener("blur", () => postChatFocus(false));
  document.addEventListener("focusin", () => postChatFocus(true));
  document.addEventListener("focusout", (e) => {
    const next = e.relatedTarget;
    if (!next || (next !== document && !document.documentElement.contains(next))) {
      postChatFocus(false);
    }
  });

  const verBoot = $("welcome-version");
  if (verBoot) {
    verBoot.classList.add("loading-dots");
    verBoot.textContent = "Starting";
  }
  state.startingPhase = true;
  vscode.postMessage({ type: "ready" });
  postChatFocus(true);
})();
