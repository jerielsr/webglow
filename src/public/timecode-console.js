export function selectableAudioInputs(devices) {
  const seenDeviceIds = new Set();
  return devices.filter((device) => {
    if (device.kind !== "audioinput" || typeof device.deviceId !== "string") return false;
    const deviceId = device.deviceId.trim();
    if (!deviceId || deviceId === "default" || seenDeviceIds.has(deviceId)) return false;
    seenDeviceIds.add(deviceId);
    return true;
  });
}

export function strongestAudioChannel(channels) {
  let strongest = null;
  let strongestEnergy = -1;
  for (const channel of channels || []) {
    if (!channel?.length) continue;
    let mean = 0;
    for (let index = 0; index < channel.length; index += 1) mean += channel[index];
    mean /= channel.length;
    let energy = 0;
    for (let index = 0; index < channel.length; index += 1) {
      const centered = channel[index] - mean;
      energy += centered * centered;
    }
    if (energy > strongestEnergy) {
      strongestEnergy = energy;
      strongest = channel;
    }
  }
  return strongest;
}

function audioChannelMetrics(channel) {
  if (!channel?.length) return { peak: 0, rms: 0 };
  let mean = 0;
  for (let index = 0; index < channel.length; index += 1) mean += channel[index];
  mean /= channel.length;
  let peak = 0;
  let energy = 0;
  for (let index = 0; index < channel.length; index += 1) {
    const centered = channel[index] - mean;
    peak = Math.max(peak, Math.abs(centered));
    energy += centered * centered;
  }
  return { peak, rms: Math.sqrt(energy / channel.length) };
}

export class TimecodeConsole {
  constructor({ api, getScenes, getStacks = () => [], getActiveStackId = () => "main", getProgrammer = () => ({}), getSelectedFixtureIds = () => [], getSelectedPhysicalFixtureIds = () => [], getDynamicGuestTarget = () => null, getHitTargetCapabilities = () => ({ intensity: true, color: true, effects: true }), getFixtureGroups = () => [], notify, handleError, desktopBridge = window.webglowDesktop }) {
    this.api = api;
    this.getScenes = getScenes;
    this.getStacks = getStacks;
    this.getActiveStackId = getActiveStackId;
    this.getProgrammer = getProgrammer;
    this.getSelectedFixtureIds = getSelectedFixtureIds;
    this.getSelectedPhysicalFixtureIds = getSelectedPhysicalFixtureIds;
    this.getDynamicGuestTarget = getDynamicGuestTarget;
    this.getHitTargetCapabilities = getHitTargetCapabilities;
    this.getFixtureGroups = getFixtureGroups;
    this.notify = notify;
    this.handleError = handleError;
    this.desktopBridge = desktopBridge;
    this.core = null;
    this.program = { frameRate: "25", sequences: [], segments: [], displayMode: "timecode", snapMode: "off", bpm: 120, beatsPerBar: 4, seekBehavior: "reconstruct-state", timecodeLossBehavior: "hold", timecodeOffsetFrames: 0, autoStart: false, markers: [], templates: [], chases: [], hits: [], macros: [] };
    this.programUndo = [];
    this.programRedo = [];
    this.programSaveQueue = Promise.resolve();
    this.activeSequenceId = null;
    this.selectedCueStackId = null;
    this.selectedEventIds = new Set();
    this.selectionSequenceId = null;
    this.eventClipboard = [];
    this.songRecording = false;
    this.songRecordFrame = 0;
    this.songRecordStartedAt = 0;
    this.songRecordTimer = null;
    this.songRecordSequenceId = null;
    this.songRecordEndFrame = null;
    this.apiRecordingMode = null;
    this.apiRecordingSequenceId = null;
    this.remoteApiRecording = { active: false, sequenceId: null, eventIds: [] };
    this.lastRemoteEventSignature = "";
    this.runtimeRecordingPoll = null;
    this.ltcRecordingPositionTimer = null;
    this.stackRecording = false;
    this.stackRecordStackId = null;
    this.stackRecordStartedAt = 0;
    this.stackRecordTimer = null;
    this.stackRecordMilliseconds = 0;
    this.stackPlaybackTimer = null;
    this.stackPlaybackStackId = null;
    this.stackPlaybackStartedAt = 0;
    this.stackPlaybackGeneration = 0;
    this.manualTimer = null;
    this.stackSaveQueue = Promise.resolve();
    this.recordedAutosaveTimer = null;
    this.recordedProgramDirty = false;
    this.recordedStackIds = new Set();
    this.lastSequenceSnapshot = null;
    this.lastStackSnapshot = null;
    this.stackTimelineSelection = null;
    this.chaseSteps = [];
    this.editingChaseId = null;
    this.editingHitId = null;
    this.hitSourceState = null;
    this.hitSourceAttributes = null;
    this.hitTargetModeChanged = false;
    this.editingMacroId = null;
    this.manuallyTriggeredSequenceIds = new Map();
    this.restartAnchor = null;
    this.lastAdvanceAt = 0;
    this.lastIncomingFrame = null;
    this.timecodeLossHandled = false;
    this.triggeredEventLabel = "No event triggered";
    this.expandedSegmentIds = new Set();
    this.songZoom = 1;
    this.projectZoom = 1;
    this.rippleEdit = false;
    this.currentFrame = 0;
    this.decoder = null;
    this.mediaStream = null;
    this.audioContext = null;
    this.sourceNode = null;
    this.processorNode = null;
    this.silentNode = null;
    this.locked = false;
    this.lastFrameAt = 0;
    this.inputLevel = 0;
    this.playbackMode = null;
    this.lastEvaluatedFrame = null;
    this.testTimer = null;
    this.lockTimer = null;
    this.bound = false;
    this.deviceId = this.getSavedDeviceId();
    this.lastMeterPaint = 0;
    this.inputDevices = [];
    this.hiddenInputDeviceCount = 0;
    this.songPlayhead = null;
    this.songPlayheadSpan = 0;
    this.projectPlayhead = null;
    this.projectPlayheadRange = null;
    this.captureDiagnostics = { active: false, processor: "Stopped", sampleRate: null, channelCount: null, channel: null, channelLevels: [], peak: 0, rms: 0, sampleBlocks: 0, startedAt: null, inputLabel: "" };
    this.decoderDiagnostics = null;
    this.diagnosticEvents = [];
    this.lastDiagnosticsPaint = 0;
    this.lastFrameDiagnosticAt = 0;
    this.bind();
  }

  getSavedDeviceId() {
    try { return window.localStorage.getItem("webglow.timecode-device") || ""; } catch { return ""; }
  }

  async load() {
    this.core = await import("/timecode-core.js");
    const response = await this.api("/timecode/program");
    this.program = {
      ...this.program,
      ...response.program,
      sequences: response.program.sequences || [],
      segments: response.program.segments || [],
      markers: response.program.markers || [],
      templates: response.program.templates || [],
      chases: response.program.chases || [],
      hits: response.program.hits || [],
      macros: response.program.macros || [],
    };
    $("#timecode-record-range-start").value = this.formatPosition(0);
    $("#timecode-record-range-end").value = this.formatPosition(this.framesPerSecond * 10);
    this.activeSequenceId = this.activeSequenceId || this.program.sequences[0]?.id || null;
    this.render();
    await this.refreshDevices();
    this.renderDiagnostics(true);
    if (this.lockTimer) window.clearInterval(this.lockTimer);
    this.lockTimer = window.setInterval(() => this.checkInputLock(), 250);
    if (this.runtimeRecordingPoll) window.clearInterval(this.runtimeRecordingPoll);
    this.runtimeRecordingPoll = window.setInterval(() => { void this.syncApiRecordingState(); }, 750);
    if (this.ltcRecordingPositionTimer) window.clearInterval(this.ltcRecordingPositionTimer);
    this.ltcRecordingPositionTimer = window.setInterval(() => { void this.syncLtcRecordingPosition(); }, 120);
    void this.syncApiRecordingState();
  }

  bind() {
    if (this.bound) return;
    this.bound = true;
    $("#timecode-sequence-form").addEventListener("submit", (event) => { event.preventDefault(); void this.addSequence(); });
    $("#timecode-sequence-select").addEventListener("change", (event) => this.selectSequence(event.currentTarget.value || null));
    $("#timecode-sequence-duplicate").addEventListener("click", () => { void this.duplicateSequence(); });
    $("#timecode-sequence-list").addEventListener("click", (event) => {
      const button = event.target.closest("[data-sequence-id]");
      if (!button) return;
      this.selectSequence(button.dataset.sequenceId);
    });
    $("#timecode-project-sequence-list").addEventListener("click", (event) => {
      const button = event.target.closest("[data-sequence-id]");
      if (!button) return;
      $("#timecode-segment-sequence").value = button.dataset.sequenceId;
      this.renderProjectSequenceCards();
    });
    $("#timecode-sequence-delete").addEventListener("click", () => { void this.deleteSequence(); });
    $("#timecode-save-show-stacks").addEventListener("click", () => { void this.saveShowStacks(); });
    $("#timecode-save-template").addEventListener("click", () => { void this.saveTemplate(); });
    $("#timecode-load-template").addEventListener("click", () => { void this.loadTemplate(); });
    $("#timecode-export-show").addEventListener("click", () => { void this.exportShow(); });
    $("#timecode-import-show").addEventListener("change", (event) => {
      const file = event.currentTarget.files?.[0];
      if (file) void this.importShow(file);
    });
    $("#timecode-set-zero").addEventListener("click", () => { void this.setSequenceZero(); });
    $("#timecode-event-form").addEventListener("submit", (event) => { event.preventDefault(); void this.addCueEvent(); });
    $("#timecode-copy-events").addEventListener("click", () => this.copySelectedEvents());
    $("#timecode-paste-events").addEventListener("click", () => { void this.pasteEventsAtPosition(); });
    $("#timecode-duplicate-events").addEventListener("click", () => { void this.duplicateSelectedEvents(); });
    $("#timecode-delete-events").addEventListener("click", () => { void this.deleteSelectedEvents(); });
    $("#timecode-stretch-selection").addEventListener("click", () => { void this.stretchSelectedEvents(); });
    $("#timecode-quantize-events").addEventListener("click", () => { void this.quantizeSelectedEvents(); });
    $("#timecode-ripple-edit").addEventListener("change", (event) => { this.rippleEdit = event.currentTarget.checked; });
    $("#timecode-song-zoom").addEventListener("input", (event) => { this.songZoom = Number(event.currentTarget.value) || 1; this.renderSequenceEvents(); });
    $("#timecode-project-zoom").addEventListener("input", (event) => { this.projectZoom = Number(event.currentTarget.value) || 1; this.renderProjectTimeline(); });
    $("#timecode-display-mode").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-snap-mode").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-grid-ms").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-bpm").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-beats-per-bar").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-add-marker").addEventListener("click", () => { void this.addMarker(); });
    $("#timecode-event-label").addEventListener("input", (event) => { event.currentTarget.dataset.dirty = "true"; });
    $("#timecode-event-type").addEventListener("change", () => this.updateEventTypeControls());
    $("#timecode-song-record-start").addEventListener("click", () => this.startSongRecording());
    $("#timecode-song-record-stop").addEventListener("click", () => this.stopSongRecording());
    $("#timecode-live-record").addEventListener("change", () => { void this.handleLiveRecordToggle(); });
    $("#timecode-record-section").addEventListener("click", () => this.startSongSectionRecording());
    $("#cue-stack-record-start").addEventListener("click", () => this.startStackRecording());
    $("#cue-stack-record-stop").addEventListener("click", () => this.stopStackRecording());
    $("#cue-stack-play").addEventListener("click", () => { void this.playCueStackTimeline(); });
    $("#cue-stack-play-stop").addEventListener("click", () => this.stopCueStackPlayback());
    $("#cue-stack-duration-ms").addEventListener("change", () => { void this.saveStackTimelineSettings(); });
    $("#cue-stack-loop").addEventListener("change", () => { void this.saveStackTimelineSettings(); });
    $("#cue-stack-loop-count").addEventListener("change", () => { void this.saveStackTimelineSettings(); });
    $("#cue-stack-follow").addEventListener("change", () => { void this.saveStackTimelineSettings(); });
    const songTimeline = $("#timecode-song-timeline");
    songTimeline.addEventListener("dragover", (event) => {
      const types = Array.from(event.dataTransfer?.types || []);
      if (!this.sequence || !types.some((type) => ["application/x-webglow-cue", "application/x-webglow-stack", "application/x-webglow-chase", "application/x-webglow-hit", "application/x-webglow-macro"].includes(type))) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      songTimeline.classList.add("timecode-drop-target");
    });
    songTimeline.addEventListener("dragleave", (event) => {
      if (!songTimeline.contains(event.relatedTarget)) songTimeline.classList.remove("timecode-drop-target");
    });
    songTimeline.addEventListener("drop", (event) => {
      const transfer = event.dataTransfer;
      const cueId = transfer?.getData("application/x-webglow-cue");
      const stackId = transfer?.getData("application/x-webglow-stack");
      const chaseId = transfer?.getData("application/x-webglow-chase");
      const hitId = transfer?.getData("application/x-webglow-hit");
      const macroId = transfer?.getData("application/x-webglow-macro");
      if (!cueId && !stackId && !chaseId && !hitId && !macroId) return;
      event.preventDefault();
      songTimeline.classList.remove("timecode-drop-target");
      if (cueId) void this.addCueFromDrop(cueId, event.clientX);
      else this.addEventFromDrop(stackId ? "stack" : chaseId ? "chase" : hitId ? "hit" : "snapshot", stackId || chaseId || hitId || macroId, event.clientX);
    });
    songTimeline.addEventListener("dblclick", (event) => {
      if (event.target.closest("[data-event-id]")) return;
      const lane = songTimeline.querySelector(".timecode-song-lane");
      if (!lane || !this.sequence) return;
      const bounds = lane.getBoundingClientRect();
      const frame = Math.max(0, Math.min(this.songPlayheadSpan, ((event.clientX - bounds.left) / Math.max(bounds.width, 1)) * this.songPlayheadSpan));
      this.scrubSongTimeline(frame);
    });
    const stackTimeline = $("#cue-stack-timeline");
    stackTimeline.addEventListener("dragover", (event) => {
      if (!Array.from(event.dataTransfer?.types || []).some((type) => ["application/x-webglow-cue", "application/x-webglow-chase", "application/x-webglow-hit", "application/x-webglow-macro"].includes(type))) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      stackTimeline.classList.add("timecode-drop-target");
    });
    stackTimeline.addEventListener("dragleave", (event) => {
      if (!stackTimeline.contains(event.relatedTarget)) stackTimeline.classList.remove("timecode-drop-target");
    });
    stackTimeline.addEventListener("drop", (event) => {
      const transfer = event.dataTransfer;
      const cueId = transfer?.getData("application/x-webglow-cue");
      const chaseId = transfer?.getData("application/x-webglow-chase");
      const hitId = transfer?.getData("application/x-webglow-hit");
      const macroId = transfer?.getData("application/x-webglow-macro");
      if (!cueId && !chaseId && !hitId && !macroId) return;
      event.preventDefault();
      stackTimeline.classList.remove("timecode-drop-target");
      this.addEventToStackTimeline(cueId ? "cue" : chaseId ? "chase" : hitId ? "hit" : "snapshot", cueId || chaseId || hitId || macroId, event.clientX);
    });
    $("#timecode-event-stack").addEventListener("change", (event) => { this.selectedCueStackId = event.currentTarget.value || null; this.renderCueOptions(); });
    $("#timecode-capture-event").addEventListener("click", () => this.captureCurrentPosition());
    $("#timecode-segment-form").addEventListener("submit", (event) => { event.preventDefault(); void this.addSegment(); });
    const projectTimeline = $("#timecode-project-timeline");
    projectTimeline.addEventListener("dragover", (event) => {
      if (!Array.from(event.dataTransfer?.types || []).includes("application/x-webglow-sequence")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      projectTimeline.classList.add("timecode-drop-target");
    });
    projectTimeline.addEventListener("dragleave", (event) => {
      if (!projectTimeline.contains(event.relatedTarget)) projectTimeline.classList.remove("timecode-drop-target");
    });
    projectTimeline.addEventListener("drop", (event) => {
      const sequenceId = event.dataTransfer?.getData("application/x-webglow-sequence");
      if (!sequenceId) return;
      event.preventDefault();
      projectTimeline.classList.remove("timecode-drop-target");
      void this.addSequenceToProjectAt(sequenceId, event.clientX);
    });
    projectTimeline.addEventListener("dblclick", (event) => {
      if (event.target.closest(".timecode-timeline-segment, [data-event-id]")) return;
      const canvas = projectTimeline.querySelector(".timecode-project-canvas");
      if (!canvas || !this.projectPlayheadRange) return;
      const bounds = canvas.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.left) / Math.max(bounds.width, 1)));
      this.scrubProjectTimeline(this.projectPlayheadRange.minimum + fraction * this.projectPlayheadRange.span);
    });
    document.addEventListener("keydown", (event) => this.handleTimelineShortcut(event));
    $("#timecode-frame-rate").addEventListener("change", () => { void this.saveFrameRate(); });
    $("#timecode-save-settings").addEventListener("click", () => { void this.saveFrameRate(); });
    $("#timecode-refresh-devices").addEventListener("click", () => { void this.refreshDevices(true).catch(this.handleError); });
    $("#timecode-audio-device").addEventListener("change", (event) => {
      this.deviceId = event.currentTarget.value;
      try { window.localStorage.setItem("webglow.timecode-device", this.deviceId); } catch {}
      if (this.mediaStream) void this.startInput().catch(this.handleError);
    });
    $("#timecode-start-input").addEventListener("click", () => { void this.startInput().catch(this.handleError); });
    $("#timecode-stop-input").addEventListener("click", () => { void this.stopInput(); });
    $("#timecode-export-diagnostics").addEventListener("click", () => this.exportDiagnostics());
    $("#timecode-arm-ltc").addEventListener("click", () => this.armLtc());
    $("#timecode-play-test").addEventListener("click", () => this.startTest());
    $("#timecode-stop").addEventListener("click", () => this.stopPlayback());
    $("#timecode-seek-behavior").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-loss-behavior").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-offset-frames").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-auto-start").addEventListener("change", () => { void this.saveProgramSettings(); });
    $("#timecode-segment-start-mode").addEventListener("change", () => this.updateSegmentStartControl());
    $("#timecode-segment-trigger-mode").addEventListener("change", () => this.updateSegmentStartControl());
    $("#timecode-sequence-trigger-mode").addEventListener("change", () => { void this.saveActiveSequenceSettings(); });
    $("#timecode-sequence-loop").addEventListener("change", () => { void this.saveActiveSequenceSettings(); });
    $("#timecode-sequence-loop-count").addEventListener("change", () => { void this.saveActiveSequenceSettings(); });
    $("#timecode-sequence-duration-ms").addEventListener("change", () => { void this.saveActiveSequenceSettings(); });
    $("#timecode-event-reorder-earlier").addEventListener("click", () => { void this.moveSelectedEvents(-1); });
    $("#timecode-event-reorder-later").addEventListener("click", () => { void this.moveSelectedEvents(1); });
    $("#chase-form").addEventListener("submit", (event) => { event.preventDefault(); void this.saveChase(); });
    $("#chase-add-step").addEventListener("click", () => this.addChaseStep());
    $("#chase-cancel-edit").addEventListener("click", () => this.resetChaseEditor());
    $("#chase-steps").addEventListener("click", (event) => this.handleChaseStepAction(event));
    $("#chase-steps").addEventListener("change", (event) => this.handleChaseStepChange(event));
    $("#chase-target-mode").addEventListener("change", () => this.updateChaseTargetControls());
    $("#chase-list").addEventListener("click", (event) => { void this.handleChaseAction(event); });
    $("#hit-form").addEventListener("submit", (event) => { event.preventDefault(); void this.saveHit(); });
    $("#hit-from-cue").addEventListener("change", (event) => this.loadHitFromCue(event.currentTarget.value));
    $("#hit-use-programmer").addEventListener("click", () => this.loadHitFromProgrammer());
    $("#hit-cancel-edit").addEventListener("click", () => this.resetHitEditor());
    $("#hit-target-mode").addEventListener("change", () => { if (this.editingHitId) this.hitTargetModeChanged = true; this.updateHitTargetControls(); });
    $("#hit-include-color").addEventListener("change", () => this.updateHitTargetControls());
    $("#hit-sweep-in-enabled").addEventListener("change", () => { $("#hit-sweep-in-options").hidden = !$("#hit-sweep-in-enabled").checked; });
    $("#hit-sweep-out-enabled").addEventListener("change", () => { $("#hit-sweep-out-options").hidden = !$("#hit-sweep-out-enabled").checked; });
    $("#hit-list").addEventListener("click", (event) => { void this.handleHitAction(event); });
    $("#macro-form").addEventListener("submit", (event) => { event.preventDefault(); void this.saveMacro(); });
    $("#macro-use-programmer").addEventListener("click", () => this.loadMacroFromProgrammer());
    $("#macro-cancel-edit").addEventListener("click", () => this.resetMacroEditor());
    $("#macro-target-mode").addEventListener("change", () => this.updateMacroTargetControls());
    $("#macro-list").addEventListener("click", (event) => { void this.handleMacroAction(event); });
    $("#hit-shortcut").addEventListener("keydown", (event) => {
      if (event.key === "Backspace" || event.key === "Delete") return;
      if (event.key === "Tab" || event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
      event.preventDefault();
      event.currentTarget.value = event.key === " " ? "Space" : event.key;
    });
    $("#macro-shortcut").addEventListener("keydown", (event) => {
      if (["Backspace", "Delete", "Tab", "Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
      event.preventDefault();
      event.currentTarget.value = event.key === " " ? "Space" : event.key;
    });
    document.addEventListener("keydown", (event) => this.handleHitShortcut(event));
    navigator.mediaDevices?.addEventListener?.("devicechange", () => {
      const selectedBeforeRefresh = this.deviceId;
      void this.refreshDevices().then(() => {
        if (this.mediaStream && selectedBeforeRefresh && selectedBeforeRefresh !== this.deviceId) void this.startInput().catch(this.handleError);
      }).catch(this.handleError);
    });
    window.addEventListener("beforeunload", () => { void this.stopInput(); this.stopSongRecording(false, false); });
  }

  get sequence() {
    return this.program.sequences.find((sequence) => sequence.id === this.activeSequenceId) || null;
  }

  get framesPerSecond() { return this.core.getRateInfo(this.program.frameRate).actual; }

  frameToMilliseconds(frame) { return Math.max(0, Number(frame) || 0) * 1000 / this.framesPerSecond; }

  millisecondsToFrame(milliseconds) { return Math.max(0, Number(milliseconds) || 0) * this.framesPerSecond / 1000; }

  eventFrame(event) { return Number.isFinite(event.timeMs) ? this.millisecondsToFrame(event.timeMs) : Number(event.frame) || 0; }

  setEventFrame(event, frame) {
    const position = this.snapFrame(Math.max(0, Number(frame) || 0), this.sequence);
    event.frame = position;
    event.timeMs = this.frameToMilliseconds(position);
    return position;
  }

  segmentStartFrame(segment) { return Number.isFinite(segment.startMs) ? this.millisecondsToFrame(segment.startMs) : Number(segment.startFrame) || 0; }

  segmentEndFrame(segment, sequence) {
    if (Number.isFinite(segment.endMs)) return this.millisecondsToFrame(segment.endMs);
    if (Number.isFinite(segment.endFrame)) return segment.endFrame;
    const contentEnd = sequence?.durationMs ? this.millisecondsToFrame(sequence.durationMs)
      : Number.isFinite(sequence?.endFrame) ? sequence.endFrame
        : Math.max(this.framesPerSecond * 5, ...(sequence?.events || []).map((event) => this.eventFrame(event) + (event.durationMs ? this.millisecondsToFrame(event.durationMs) : this.framesPerSecond * 2)));
    return this.segmentStartFrame(segment) + contentEnd;
  }

  formatPosition(frame) {
    const value = Math.max(0, Number(frame) || 0);
    const mode = this.program.displayMode || "timecode";
    if (mode === "timecode") return this.core.formatTimecode(Math.round(value), this.program.frameRate);
    const seconds = value / this.framesPerSecond;
    if (mode === "beat-relative") return (seconds * (this.program.bpm || 120) / 60).toFixed(3) + " beats";
    if (mode === "bars-beats") {
      const beatsPerBar = this.program.beatsPerBar || 4;
      const beats = seconds * (this.program.bpm || 120) / 60;
      const bar = Math.floor(beats / beatsPerBar) + 1;
      const inBar = beats % beatsPerBar;
      const beat = Math.floor(inBar) + 1;
      const tick = Math.round((inBar - Math.floor(inBar)) * 960);
      return `${bar}|${beat}|${String(tick).padStart(3, "0")}`;
    }
    const totalMs = Math.round(seconds * 1000);
    const ms = totalMs % 1000;
    const totalSeconds = Math.floor(totalMs / 1000);
    const ss = totalSeconds % 60;
    const totalMinutes = Math.floor(totalSeconds / 60);
    const mm = totalMinutes % 60;
    const hh = Math.floor(totalMinutes / 60);
    const clock = hh ? `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${String(totalMinutes).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
    return mode === "milliseconds" ? `${clock}.${String(ms).padStart(3, "0")}` : clock;
  }

  parsePosition(value) {
    const input = String(value).trim();
    const mode = this.program.displayMode || "timecode";
    if (mode === "timecode") return this.core.parseTimecode(input, this.program.frameRate);
    if (mode === "bars-beats") {
      const match = input.match(/^(\d+)\s*[|.]\s*(\d+)(?:\s*[|.]\s*(\d+))?$/);
      if (!match) throw new RangeError("Enter bar, beat, and optional tick as bar|beat|tick.");
      const bar = Number(match[1]);
      const beat = Number(match[2]);
      const tick = Number(match[3] || 0);
      const beatsPerBar = this.program.beatsPerBar || 4;
      if (bar < 1 || beat < 1 || beat > beatsPerBar || tick > 960) throw new RangeError("That musical position is outside the configured bar and beat range.");
      const beats = (bar - 1) * beatsPerBar + (beat - 1) + tick / 960;
      return this.millisecondsToFrame(beats * 60_000 / (this.program.bpm || 120));
    }
    if (mode === "beat-relative") {
      const beats = Number(input.replace(/\s*beats?$/i, ""));
      if (!Number.isFinite(beats) || beats < 0) throw new RangeError("Enter a non-negative beat position.");
      return this.millisecondsToFrame(beats * 60_000 / (this.program.bpm || 120));
    }
    const match = input.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/);
    if (!match) throw new RangeError("Enter time as MM:SS or HH:MM:SS.mmm.");
    const hours = Number(match[1] || 0);
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const milliseconds = Number((match[4] || "").padEnd(3, "0") || 0);
    if (minutes > 59 && match[1] || seconds > 59) throw new RangeError("Minutes and seconds must be in the range 00–59.");
    return this.millisecondsToFrame(((hours * 60 + minutes) * 60 + seconds) * 1000 + milliseconds);
  }

  snapFrame(frame, sequence = this.sequence) {
    const mode = this.program.snapMode || "off";
    if (mode === "off") return Math.round(frame / this.framesPerSecond * 1_000) * this.framesPerSecond / 1_000;
    if (mode === "frame") return Math.round(frame);
    if (mode === "grid") {
      const grid = Math.max(1, Number(this.program.gridMs) || 100) / 1_000;
      return this.millisecondsToFrame(Math.round(this.frameToMilliseconds(frame) / (grid * 1_000)) * grid * 1_000);
    }
    const beat = this.framesPerSecond * 60 / (this.program.bpm || 120);
    if (mode === "beat") return Math.round(frame / beat) * beat;
    if (mode === "bar") return Math.round(frame / (beat * (this.program.beatsPerBar || 4))) * beat * (this.program.beatsPerBar || 4);
    if (mode === "marker") {
      const markers = sequence?.markers || this.program.markers || [];
      if (!markers.length) return frame;
      const markerFrames = markers.map((marker) => this.markerFrame(marker));
      return markerFrames.reduce((nearest, markerFrame) => Math.abs(markerFrame - frame) < Math.abs(nearest - frame) ? markerFrame : nearest, markerFrames[0]);
    }
    return frame;
  }

  selectSequence(sequenceId) {
    if (sequenceId !== this.activeSequenceId && (this.songRecording || this.songRecordSequenceId)) this.stopSongRecording(true, false);
    if (this.stackRecording) this.stopStackRecording();
    this.activeSequenceId = sequenceId;
    this.render();
  }

  async persistProgram(successMessage) {
    const payload = structuredClone(this.program);
    const serialized = JSON.stringify(payload);
    const save = this.programSaveQueue.catch(() => undefined).then(() => this.api("/timecode/program", { method: "PUT", body: payload }));
    this.programSaveQueue = save;
    try {
      const response = await save;
      if (JSON.stringify(this.program) === serialized) this.program = response.program;
      this.render();
      if (successMessage) this.notify(successMessage, "success");
    } catch (error) { this.handleError(error); }
  }

  async saveProgramSettings() {
    const bpm = Number($("#timecode-bpm").value);
    const beatsPerBar = Number($("#timecode-beats-per-bar").value);
    const gridMs = Number($("#timecode-grid-ms").value);
    const offsetFrames = Number($("#timecode-offset-frames").value);
    if (!Number.isFinite(bpm) || bpm < 20 || bpm > 300 || !Number.isInteger(beatsPerBar) || beatsPerBar < 1 || beatsPerBar > 16 || !Number.isFinite(gridMs) || gridMs < 1 || gridMs > 60_000 || !Number.isFinite(offsetFrames)) {
      this.notify("Check the BPM, beats per bar, grid size, and timecode offset values.", "error");
      this.updateProgramSettingsControls();
      return;
    }
    let eventPosition;
    let stretchPosition;
    let recordRangeStart;
    let recordRangeEnd;
    try { eventPosition = this.parsePosition($("#timecode-event-frame").value); } catch {}
    try { stretchPosition = this.parsePosition($("#timecode-stretch-duration").value); } catch {}
    try { recordRangeStart = this.parsePosition($("#timecode-record-range-start").value); } catch {}
    try { recordRangeEnd = this.parsePosition($("#timecode-record-range-end").value); } catch {}
    this.program.displayMode = $("#timecode-display-mode").value;
    this.program.snapMode = $("#timecode-snap-mode").value;
    this.program.bpm = bpm;
    this.program.beatsPerBar = beatsPerBar;
    this.program.gridMs = gridMs;
    this.program.seekBehavior = $("#timecode-seek-behavior").value;
    this.program.timecodeLossBehavior = $("#timecode-loss-behavior").value;
    this.program.timecodeOffsetFrames = offsetFrames;
    this.program.autoStart = $("#timecode-auto-start").checked;
    if (Number.isFinite(eventPosition)) $("#timecode-event-frame").value = this.formatPosition(eventPosition);
    if (Number.isFinite(stretchPosition)) $("#timecode-stretch-duration").value = this.formatPosition(stretchPosition);
    if (Number.isFinite(recordRangeStart)) $("#timecode-record-range-start").value = this.formatPosition(recordRangeStart);
    if (Number.isFinite(recordRangeEnd)) $("#timecode-record-range-end").value = this.formatPosition(recordRangeEnd);
    await this.persistProgram("Timeline and timecode settings saved.");
  }

  async addMarker() {
    const sequence = this.sequence;
    if (!sequence) { this.notify("Select a show before adding a marker.", "error"); return; }
    const raw = $("#timecode-event-frame").value;
    let frame;
    try { frame = this.parsePosition(raw); }
    catch (error) { this.notify(error instanceof Error ? error.message : "Enter a valid marker position.", "error"); return; }
    const name = window.prompt("Marker name", "Beat marker")?.trim();
    if (!name) return;
    const marker = { id: crypto.randomUUID(), frame, timeMs: this.frameToMilliseconds(frame), name };
    sequence.markers = [...(sequence.markers ?? []), marker].sort((left, right) => this.markerFrame(left) - this.markerFrame(right));
    await this.persistProgram("Marker added to " + sequence.name + ".");
  }

  markerFrame(marker) { return Number.isFinite(marker.timeMs) ? this.millisecondsToFrame(marker.timeMs) : Number(marker.frame) || 0; }

  async saveActiveSequenceSettings() {
    const sequence = this.sequence;
    if (!sequence) return;
    sequence.triggerMode = $("#timecode-sequence-trigger-mode").value;
    sequence.loop = $("#timecode-sequence-loop").checked;
    sequence.loopCount = Math.max(0, Math.min(1_000, Math.floor(Number($("#timecode-sequence-loop-count").value) || 0)));
    sequence.durationMs = Math.max(0, Math.min(86_400_000, Number($("#timecode-sequence-duration-ms").value) || 0));
    await this.persistProgram("Show playback settings saved.");
  }

  updateSegmentStartControl() {
    const afterPrevious = $("#timecode-segment-start-mode").value === "after-previous";
    $("#timecode-segment-start").disabled = afterPrevious;
    $("#timecode-segment-gap").disabled = !afterPrevious;
    if (afterPrevious) $("#timecode-segment-trigger-mode").value = "automatic";
  }

  async moveSelectedEvents(direction) {
    const sequence = this.sequence;
    if (!sequence || !this.selectedEventIds.size) return;
    const ordered = [...sequence.events].sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    const selected = ordered.filter((event) => this.selectedEventIds.has(event.id));
    if (!selected.length) return;
    const first = this.eventFrame(selected[0]);
    const last = this.eventFrame(selected.at(-1));
    const neighbors = ordered.filter((event) => !this.selectedEventIds.has(event.id));
    const nearest = direction < 0
      ? [...neighbors].reverse().find((event) => this.eventFrame(event) < first)
      : neighbors.find((event) => this.eventFrame(event) > last);
    if (!nearest) return;
    const minimumStep = this.program.snapMode === "off" ? this.millisecondsToFrame(1) : 1;
    const delta = direction < 0
      ? Math.min(-minimumStep, this.eventFrame(nearest) - first)
      : Math.max(minimumStep, this.eventFrame(nearest) - last);
    selected.forEach((event) => this.setEventFrame(event, Math.max(0, this.eventFrame(event) + delta)));
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    await this.persistProgram("Selected timeline events reordered.");
  }

  async quantizeSelectedEvents() {
    const sequence = this.sequence;
    if (!sequence || !this.selectedEventIds.size) return;
    const selected = sequence.events.filter((event) => this.selectedEventIds.has(event.id));
    if (!selected.length) return;
    const mode = this.program.snapMode || "off";
    const gridMs = Math.max(1, Number(this.program.gridMs) || 100);
    selected.forEach((event) => {
      const position = this.eventFrame(event);
      const snapped = mode === "off"
        ? this.millisecondsToFrame(Math.round(this.frameToMilliseconds(position) / gridMs) * gridMs)
        : this.snapFrame(position, sequence);
      this.setEventFrame(event, snapped);
    });
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    await this.persistProgram(`Selected events quantised to ${mode === "off" ? `${gridMs} ms` : mode}.`);
  }

  async addSequence() {
    const name = $("#timecode-sequence-name").value.trim();
    if (!name) return;
    if (this.songRecording || this.songRecordSequenceId) this.stopSongRecording(true, false);
    this.program.sequences.push({ id: crypto.randomUUID(), name, events: [], stackIds: [], triggerMode: "manual", loop: false, loopCount: 0, durationMs: 0, markers: [] });
    this.activeSequenceId = this.program.sequences.at(-1).id;
    $("#timecode-sequence-name").value = "";
    await this.persistProgram("Timeline added.");
  }

  async deleteSequence(sequenceId = this.activeSequenceId) {
    const sequence = this.program.sequences.find((item) => item.id === sequenceId);
    if (!sequence) return;
    if (!window.confirm(`Delete the “${sequence.name}” timeline and its show placements?`)) return;
    if (this.songRecordSequenceId === sequence.id) this.stopSongRecording(true, false);
    this.program.sequences = this.program.sequences.filter((item) => item.id !== sequence.id);
    this.program.segments = this.program.segments.filter((segment) => segment.sequenceId !== sequence.id);
    this.activeSequenceId = this.program.sequences[0]?.id || null;
    await this.persistProgram("Timeline deleted.");
  }

  async deleteResource(kind, id) {
    if (kind === "sequence") return this.deleteSequence(id);
  }

  async renameResource(kind, id) {
    const collection = kind === "sequence" ? this.program.sequences
      : kind === "chase" ? this.program.chases
        : kind === "hit" ? this.program.hits
          : kind === "macro" ? this.program.macros
            : [];
    const resource = collection.find((item) => item.id === id);
    if (!resource) return;
    const label = kind === "sequence" ? "song timeline" : kind;
    const name = window.prompt(`Rename ${label}`, resource.name)?.trim();
    if (!name || name === resource.name) return;
    resource.name = name;
    if (kind !== "sequence") resource.updatedAt = new Date().toISOString();
    await this.persistProgram(`${label[0].toUpperCase()}${label.slice(1)} renamed.`);
  }

  async saveShowStacks() {
    const sequence = this.sequence;
    if (!sequence) return;
    sequence.stackIds = Array.from($("#timecode-show-stacks").selectedOptions).map((option) => option.value);
    await this.persistProgram("Cue stacks assigned to the show.");
  }

  async saveTemplate() {
    const sequence = this.sequence;
    if (!sequence) return;
    const template = { ...structuredClone(sequence), id: crypto.randomUUID(), name: sequence.name + " template" };
    this.program.templates = [...(this.program.templates ?? []), template];
    await this.persistProgram("Show template saved.");
  }

  async loadTemplate() {
    const template = (this.program.templates ?? []).find((item) => item.id === $("#timecode-show-template").value);
    if (!template) { this.notify("Choose a saved show template first.", "error"); return; }
    const sequence = {
      ...structuredClone(template),
      id: crypto.randomUUID(),
      name: template.name.replace(/ template$/i, "") + " copy",
      events: template.events.map((event) => ({ ...event, id: crypto.randomUUID() })),
      markers: (template.markers ?? []).map((marker) => ({ ...marker, id: crypto.randomUUID() })),
    };
    delete sequence.loopCount;
    this.program.sequences.push(sequence);
    this.activeSequenceId = sequence.id;
    await this.persistProgram("Show created from template.");
  }

  async exportShow() {
    const sequence = this.sequence;
    if (!sequence) { this.notify("Select a show to export.", "error"); return; }
    try {
      const response = await fetch("/api/v1/shows/" + encodeURIComponent(sequence.id) + "/export", { credentials: "same-origin", headers: { Accept: "application/json" }, cache: "no-store" });
      const body = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(body?.error?.message || "Show export failed.");
      const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "WebGlow-" + sequence.name.replace(/[^a-z0-9]+/gi, "-") + ".wgshow";
      document.body.append(link); link.click(); link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      this.notify("Show exported with its cue stacks and referenced effects.", "success");
    } catch (error) { this.handleError(error); }
  }

  async importShow(file) {
    try {
      const packageData = JSON.parse(await file.text());
      if (!window.confirm(`Import “${file.name}” into this project? Its cues, cue stacks, referenced chases, hits, and master placements will be added.`)) return;
      const result = await this.api("/shows/import", { method: "POST", body: packageData });
      await this.load();
      this.activeSequenceId = result.showId;
      this.render();
      this.notify(`Imported ${result.name} with ${result.cues} cues and ${result.cueStacks} cue stacks.`, "success");
    } catch (error) { this.notify(error instanceof Error ? error.message : "Unable to import that show.", "error"); }
    finally { $("#timecode-import-show").value = ""; }
  }

  async duplicateSequence() {
    const sequence = this.sequence;
    if (!sequence) return;
    if (this.songRecording || this.songRecordSequenceId) this.stopSongRecording(true, false);
    const duplicate = {
      ...structuredClone(sequence),
      id: crypto.randomUUID(),
      name: sequence.name + " copy",
      events: sequence.events.map((event) => ({ ...structuredClone(event), id: crypto.randomUUID() })),
      markers: (sequence.markers ?? []).map((marker) => ({ ...marker, id: crypto.randomUUID() })),
    };
    this.program.sequences.push(duplicate);
    this.activeSequenceId = duplicate.id;
    this.selectedEventIds.clear();
    this.selectionSequenceId = duplicate.id;
    await this.persistProgram("Timeline duplicated. Drag it onto the project timeline when you're ready to place it.");
  }

  async setSequenceZero() {
    if (!this.sequence) { this.notify("Create or select a song timeline first.", "error"); return; }
    if (!this.locked) { this.notify("Start the LTC monitor and wait for a valid timecode lock first.", "error"); return; }
    this.sequence.sourceStartFrame = this.currentFrame;
    await this.persistProgram("Timeline zero set to the current LTC position.");
  }

  captureCurrentPosition() {
    if (this.songRecording && this.sequence?.id === this.songRecordSequenceId) {
      const position = this.getLiveRecordPosition();
      if (position) $("#timecode-event-frame").value = this.formatPosition(position.frame);
      return;
    }
    if (!this.locked) { this.notify("No locked LTC signal. Enter a timeline position manually or start the monitor.", "error"); return; }
    const origin = this.sequence?.sourceStartFrame;
    const frame = origin === undefined ? this.currentFrame : this.wrapFrame(this.currentFrame - origin);
    $("#timecode-event-frame").value = this.formatPosition(frame);
  }

  async addCueEvent() {
    const sequence = this.sequence;
    if (!sequence) { this.notify("Create or select a song timeline first.", "error"); return; }
    try {
      const frame = this.snapFrame(this.parsePosition($("#timecode-event-frame").value), sequence);
      const type = $("#timecode-event-type").value;
      const durationMs = Math.max(0, Number($("#timecode-event-duration").value) || 0);
      const label = $("#timecode-event-label").value.trim();
      const placed = { id: crypto.randomUUID(), frame, timeMs: this.frameToMilliseconds(frame), type, durationMs, ...(label ? { label } : {}) };
      if (type === "cue") {
        const cueId = $("#timecode-event-cue").value;
        if (!cueId) throw new Error("Record a cue before placing it on a timeline.");
        placed.cueId = cueId;
      } else if (type === "stack") {
        const stackId = $("#timecode-event-stack").value;
        if (!stackId) throw new Error("Create a cue stack before placing a stack event.");
        placed.stackId = stackId;
      } else if (type === "chase") {
        const chaseId = $("#timecode-event-chase").value;
        if (!chaseId) throw new Error("Create a chase before placing a chase event.");
        placed.chaseId = chaseId;
      } else if (type === "hit") {
        const hitId = $("#timecode-event-hit").value;
        if (!hitId) throw new Error("Create a hit before placing a hit event.");
        placed.hitId = hitId;
      } else if (type === "snapshot") {
        const macro = (this.program.macros || []).find((candidate) => candidate.id === $("#timecode-event-macro").value);
        if (!macro) throw new Error("Create a lighting macro before placing a macro event.");
        placed.ids = structuredClone(macro.ids);
        placed.state = structuredClone(macro.state);
        if (!placed.label) placed.label = `Macro · ${macro.name}`;
      }
      sequence.events.push(placed);
      sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
      this.selectedEventIds = new Set([placed.id]);
      this.selectionSequenceId = sequence.id;
      $("#timecode-event-label").value = "";
      await this.persistProgram("Event placed on the show timeline.");
    } catch (error) { this.notify(error instanceof Error ? error.message : "Invalid cue position.", "error"); }
  }

  async addCueFromDrop(cueId, clientX) {
    const sequence = this.sequence;
    const cue = this.getScenes().find((scene) => scene.id === cueId);
    const lane = $("#timecode-song-timeline .timecode-song-lane");
    if (!sequence || !cue || !lane) {
      this.notify("Select a song timeline and drag a saved cue onto its track.", "error");
      return;
    }
    const span = this.songPlayheadSpan || this.core.getRateInfo(this.program.frameRate).nominal * 10;
    const bounds = lane.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(bounds.width, 1)));
    const frame = this.snapFrame(Math.max(0, fraction * span), sequence);
    const placed = { id: crypto.randomUUID(), frame, timeMs: this.frameToMilliseconds(frame), type: "cue", cueId, durationMs: 1_000 };
    sequence.events.push(placed);
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    this.selectedEventIds = new Set([placed.id]);
    this.selectionSequenceId = sequence.id;
    $("#timecode-event-frame").value = this.formatPosition(frame);
    await this.persistProgram(`Cue ${cue.id} added to ${sequence.name}.`);
  }

  addEventFromDrop(type, targetId, clientX) {
    const sequence = this.sequence;
    const lane = $("#timecode-song-timeline .timecode-song-lane");
    if (!sequence || !lane) return;
    const span = this.songPlayheadSpan || this.framesPerSecond * 10;
    const bounds = lane.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(bounds.width, 1)));
    const frame = this.snapFrame(fraction * span, sequence);
    const event = { id: crypto.randomUUID(), frame, timeMs: this.frameToMilliseconds(frame), type, durationMs: type === "hit" ? 250 : 1_000 };
    if (type === "stack") event.stackId = targetId;
    if (type === "chase") event.chaseId = targetId;
    if (type === "hit") event.hitId = targetId;
    if (type === "snapshot") {
      const macro = (this.program.macros || []).find((item) => item.id === targetId);
      if (!macro) return;
      event.ids = structuredClone(macro.ids);
      event.state = structuredClone(macro.state);
      event.label = `Macro · ${macro.name}`;
    }
    sequence.events.push(event);
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    this.selectedEventIds = new Set([event.id]);
    this.selectionSequenceId = sequence.id;
    $("#timecode-event-type").value = type;
    this.updateEventTypeControls();
    $("#timecode-event-frame").value = this.formatPosition(frame);
    void this.persistProgram(`${type} added to ${sequence.name}.`);
  }

  canRecordLiveCue() {
    const sequence = this.sequence;
    return Boolean(sequence && (
      (this.songRecording && sequence.id === this.songRecordSequenceId) ||
      (this.playbackMode === "ltc" && this.locked) ||
      (this.remoteApiRecording?.active && this.remoteApiRecording.sequenceId === sequence.id)
    ));
  }

  async startApiTimelineRecording(clockMode, sequenceId, startFrame = 0, endFrame = null) {
    this.apiRecordingMode = clockMode;
    this.apiRecordingSequenceId = sequenceId;
    try {
      const body = { sequenceId, clockMode, startFrame: Math.max(0, Number(startFrame) || 0), ...(endFrame === null ? {} : { endFrame }) };
      const response = await this.api("/timecode/recording/start", { method: "POST", body });
      this.remoteApiRecording = response.recording || this.remoteApiRecording;
      this.lastRemoteEventSignature = "";
      this.updateDisplays();
    } catch (error) {
      this.apiRecordingMode = null;
      this.apiRecordingSequenceId = null;
      this.handleError(error);
    }
  }

  async stopApiTimelineRecording() {
    try {
      const response = await this.api("/timecode/recording/stop", { method: "POST", body: {} });
      this.remoteApiRecording = response.recording || this.remoteApiRecording;
      await this.mergeRemoteRecordingEvents(this.remoteApiRecording);
    } catch (error) { this.handleError(error); }
    this.apiRecordingMode = null;
    this.apiRecordingSequenceId = null;
    this.updateDisplays();
  }

  async mergeRemoteRecordingEvents(recording) {
    if (!recording?.sequenceId || !Array.isArray(recording.eventIds) || !recording.eventIds.length) return;
    const eventIds = new Set(recording.eventIds);
    const response = await this.api("/timecode/program");
    const remoteSequence = (response.program?.sequences || []).find((sequence) => sequence.id === recording.sequenceId);
    const localSequence = (this.program.sequences || []).find((sequence) => sequence.id === recording.sequenceId);
    if (!remoteSequence || !localSequence) return;
    const known = new Set(localSequence.events.map((event) => event.id));
    const appended = remoteSequence.events.filter((event) => eventIds.has(event.id) && !known.has(event.id));
    if (!appended.length) return;
    localSequence.events.push(...structuredClone(appended));
    localSequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    if (this.activeSequenceId === localSequence.id) {
      this.renderSequenceEvents();
      this.renderSequenceOptions();
    }
  }

  async syncApiRecordingState() {
    if (!this.core) return;
    try {
      const response = await this.api("/timecode/recording/state");
      const recording = response.recording || { active: false, sequenceId: null, eventIds: [] };
      this.remoteApiRecording = recording;
      if (recording.active && recording.sequenceId === this.sequence?.id) $("#timecode-live-record").checked = true;
      else if (!recording.active && !this.songRecording && !this.apiRecordingMode) $("#timecode-live-record").checked = false;
      const signature = (recording.eventIds || []).join("|");
      if (signature && signature !== this.lastRemoteEventSignature) {
        this.lastRemoteEventSignature = signature;
        await this.mergeRemoteRecordingEvents(recording);
      }
      this.updateDisplays();
    } catch {}
  }

  async syncLtcRecordingPosition() {
    const recording = this.remoteApiRecording;
    if (!recording?.active || recording.clockMode !== "ltc" || this.playbackMode !== "ltc" || !this.locked || recording.sequenceId !== this.sequence?.id) return;
    if (this.sequence.sourceStartFrame === undefined) return;
    const position = this.getLiveRecordPosition();
    if (!position) return;
    try {
      const response = await this.api("/timecode/recording/position", { method: "POST", body: { frame: position.frame } });
      this.remoteApiRecording = response.recording || recording;
    } catch {}
  }

  async handleLiveRecordToggle() {
    const checkbox = $("#timecode-live-record");
    if (!checkbox.checked) {
      if (this.remoteApiRecording?.active || this.apiRecordingMode) await this.stopApiTimelineRecording();
      return;
    }
    const sequence = this.sequence;
    if (!sequence || !this.canRecordLiveCue()) {
      checkbox.checked = false;
      return;
    }
    if (this.songRecording) {
      await this.startApiTimelineRecording("internal", sequence.id, this.songRecordFrame, this.songRecordEndFrame);
      return;
    }
    if (this.playbackMode === "ltc" && this.locked) {
      if (sequence.sourceStartFrame === undefined) {
        sequence.sourceStartFrame = this.currentFrame;
        await this.persistProgram("Song zero set to the current LTC frame for realtime recording.");
      }
      const position = this.getLiveRecordPosition();
      await this.startApiTimelineRecording("ltc", sequence.id, position?.frame ?? 0);
      return;
    }
    checkbox.checked = false;
  }

  shouldRecordLiveCue() {
    return Boolean($("#timecode-live-record").checked && this.canRecordLiveCue());
  }

  getLiveRecordPosition() {
    const sequence = this.sequence;
    if (!sequence || !this.canRecordLiveCue()) return null;
    if (this.songRecording && sequence.id === this.songRecordSequenceId) {
      const fps = this.core.getRateInfo(this.program.frameRate).actual;
      const elapsedFrame = Math.max(0, ((performance.now() - this.songRecordStartedAt) / 1000) * fps);
      this.songRecordFrame = this.songRecordEndFrame === null ? elapsedFrame : Math.min(elapsedFrame, this.songRecordEndFrame);
      $("#timecode-song-record-clock").textContent = this.formatPosition(this.songRecordFrame);
      this.updatePlayheads();
      if (this.songRecordEndFrame !== null && elapsedFrame >= this.songRecordEndFrame) return null;
      return { frame: this.songRecordFrame, timeMs: this.frameToMilliseconds(this.songRecordFrame) };
    }
    if (this.remoteApiRecording?.active && this.remoteApiRecording.sequenceId === sequence.id && this.remoteApiRecording.clockMode === "internal" && !(this.playbackMode === "ltc" && this.locked)) {
      return { frame: Number(this.remoteApiRecording.frame) || 0, timeMs: Number(this.remoteApiRecording.timeMs) || 0 };
    }
    const sourceStartFrame = sequence.sourceStartFrame ?? this.currentFrame;
    const frame = this.wrapFrame(this.currentFrame - sourceStartFrame);
    return { frame, timeMs: this.frameToMilliseconds(frame), sourceStartFrame };
  }

  startSongRecording(startFrame = 0, endFrame = null) {
    const sequence = this.sequence;
    if (!sequence) { this.notify("Create or select a song timeline before recording.", "error"); return; }
    if (this.songRecording) return;
    this.songRecording = true;
    this.songRecordSequenceId = sequence.id;
    this.songRecordFrame = Math.max(0, Number(startFrame) || 0);
    this.songRecordEndFrame = endFrame === null ? null : Math.max(this.songRecordFrame, Number(endFrame) || this.songRecordFrame);
    this.songRecordStartedAt = performance.now() - this.frameToMilliseconds(this.songRecordFrame);
    $("#timecode-live-record").checked = true;
    void this.startApiTimelineRecording("internal", sequence.id, this.songRecordFrame, this.songRecordEndFrame);
    const fps = this.core.getRateInfo(this.program.frameRate).actual;
    this.songRecordTimer = window.setInterval(() => {
      const elapsedFrame = Math.max(0, ((performance.now() - this.songRecordStartedAt) / 1000) * fps);
      this.songRecordFrame = this.songRecordEndFrame === null ? elapsedFrame : Math.min(elapsedFrame, this.songRecordEndFrame);
      $("#timecode-song-record-clock").textContent = this.formatPosition(this.songRecordFrame);
      if (this.songRecordFrame >= this.songPlayheadSpan - fps * 2) this.renderSequenceEvents();
      this.updatePlayheads();
      this.updateSongRecordControls();
      if (this.songRecordEndFrame !== null && elapsedFrame >= this.songRecordEndFrame) {
        const recordedSequence = sequence.name;
        this.stopSongRecording(false, false);
        this.notify(`Section recording for ${recordedSequence} completed.`, "success");
      }
    }, 30);
    this.renderSequenceEvents();
    this.updateSongRecordControls();
    this.updateDisplays();
    this.notify(endFrame === null ? `Recording ${sequence.name} from song time zero.` : `Recording ${sequence.name} from ${this.formatPosition(startFrame)} to ${this.formatPosition(endFrame)}.`, "success");
  }

  startSongSectionRecording() {
    const sequence = this.sequence;
    if (!sequence) { this.notify("Create or select a song timeline before recording a section.", "error"); return; }
    let startFrame;
    let endFrame;
    try {
      startFrame = this.parsePosition($("#timecode-record-range-start").value);
      endFrame = this.parsePosition($("#timecode-record-range-end").value);
    } catch (error) {
      this.notify(error instanceof Error ? error.message : "Enter a valid recording range.", "error");
      return;
    }
    if (endFrame <= startFrame) { this.notify("The section end must be after its start.", "error"); return; }
    if (this.songRecording) this.stopSongRecording(false, false);
    sequence.events = sequence.events.filter((event) => {
      const frame = this.eventFrame(event);
      return frame < startFrame || frame >= endFrame;
    });
    this.selectedEventIds.clear();
    this.selectionSequenceId = sequence.id;
    void this.persistProgram(`Cleared timeline events from ${this.formatPosition(startFrame)} to ${this.formatPosition(endFrame)} for a punch-in recording.`);
    this.startSongRecording(startFrame, endFrame);
  }

  stopSongRecording(resetPosition = false, announce = true) {
    const wasRecording = this.songRecording;
    if (this.songRecordTimer) window.clearInterval(this.songRecordTimer);
    this.songRecordTimer = null;
    this.songRecording = false;
    this.songRecordEndFrame = null;
    if (wasRecording && this.apiRecordingMode === "internal") void this.stopApiTimelineRecording();
    void this.flushRecordedEvents();
    if (resetPosition) {
      this.songRecordFrame = 0;
      this.songRecordSequenceId = null;
    }
    this.updateSongRecordControls();
    this.updateDisplays();
    if (wasRecording && announce) this.notify("Song timeline recording stopped.", "success");
  }

  updateSongRecordControls() {
    if (!this.core) return;
    const sequence = this.sequence;
    const recordingCurrentSequence = this.songRecording && sequence?.id === this.songRecordSequenceId;
    const hasRetainedPosition = sequence?.id === this.songRecordSequenceId;
    $("#timecode-song-record-transport").dataset.recording = String(recordingCurrentSequence);
    $("#timecode-song-record-clock").textContent = this.formatPosition(this.songRecordFrame);
    $("#timecode-song-record-status").textContent = recordingCurrentSequence
      ? this.songRecordEndFrame === null ? "Recording · lighting triggers and programmer changes are timestamped" : `Punch recording · ends at ${this.formatPosition(this.songRecordEndFrame)}`
      : hasRetainedPosition && this.songRecordFrame > 0 ? "Stopped · position retained" : "Ready · start at zero";
    $("#timecode-song-record-start").disabled = !sequence || recordingCurrentSequence;
    $("#timecode-song-record-stop").disabled = !recordingCurrentSequence;
    $("#timecode-record-section").disabled = !sequence || recordingCurrentSequence;
  }

  getActiveStack() {
    const activeId = this.stackRecording ? this.stackRecordStackId : this.getActiveStackId();
    return this.getStacks().find((stack) => stack.id === activeId) || null;
  }

  startStackRecording() {
    const stackId = this.getActiveStackId();
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    if (!stack) { this.notify("Create or select a cue stack before recording it.", "error"); return; }
    if (this.stackRecording) this.stopStackRecording(false);
    this.stackRecording = true;
    this.stackRecordStackId = stackId;
    this.stackRecordMilliseconds = 0;
    this.stackRecordStartedAt = performance.now();
    if (this.stackRecordTimer) window.clearInterval(this.stackRecordTimer);
    this.stackRecordTimer = window.setInterval(() => {
      if (!this.stackRecording) return;
      this.stackRecordMilliseconds = Math.max(0, performance.now() - this.stackRecordStartedAt);
      $("#cue-stack-record-clock").textContent = this.formatPosition(this.millisecondsToFrame(this.stackRecordMilliseconds));
      this.updateStackRecordingControls();
    }, 30);
    this.renderStackTimeline(stackId);
    this.updateStackRecordingControls();
    this.notify("Recording manual cue, chase, hit, macro, flash, blackout, and programmer actions from stack time zero.", "success");
  }

  stopStackRecording(announce = true) {
    const wasRecording = this.stackRecording;
    if (this.stackRecordTimer) window.clearInterval(this.stackRecordTimer);
    this.stackRecordTimer = null;
    this.stackRecording = false;
    void this.flushRecordedEvents();
    this.updateStackRecordingControls();
    if (wasRecording && announce) this.notify("Cue-stack timeline recording stopped.", "success");
  }

  updateStackRecordingControls() {
    const stackId = this.getActiveStackId();
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    const isRecording = this.stackRecording && this.stackRecordStackId === stackId;
    const isPlaying = this.stackPlaybackStackId === stackId;
    $("#cue-stack-record-clock").textContent = this.formatPosition(this.millisecondsToFrame(this.stackRecordMilliseconds));
    $("#cue-stack-record-start").disabled = !stack || isRecording;
    $("#cue-stack-record-stop").disabled = !isRecording;
    $("#cue-stack-play").disabled = !stack || isPlaying;
    $("#cue-stack-play-stop").disabled = !isPlaying;
    $("#cue-stack-duration-ms").disabled = !stack;
    $("#cue-stack-loop").disabled = !stack;
    $("#cue-stack-loop-count").disabled = !stack;
    $("#cue-stack-follow").disabled = !stack;
    $("#cue-stack-timeline-status").textContent = isRecording
      ? `Recording ${stack?.name || "cue stack"} · manual lighting actions are being timestamped`
      : isPlaying ? `Playing ${stack?.name || "cue stack"} timeline`
        : stack?.timelineEvents?.length ? `${stack.timelineEvents.length} recorded event${stack.timelineEvents.length === 1 ? "" : "s"} · drag markers or edit times below`
      : "Record manual lighting actions against this stack's own zero, then arrange or edit them independently.";
  }

  recordStackEvent(sourceEvent, stackId = this.getActiveStackId(), capturedPosition = null) {
    if (!this.stackRecording || stackId !== this.stackRecordStackId) return Promise.resolve();
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    if (!stack) return Promise.resolve();
    const position = capturedPosition || this.getStackRecordPosition(stackId);
    if (!position) return Promise.resolve();
    const { frame, timeMs } = position;
    const eventData = structuredClone(sourceEvent);
    const event = { id: crypto.randomUUID(), frame, timeMs, durationMs: 0, ...eventData };
    stack.timelineEvents = [...(stack.timelineEvents || []), event].sort((left, right) => (left.timeMs ?? this.frameToMilliseconds(left.frame)) - (right.timeMs ?? this.frameToMilliseconds(right.frame)));
    if (timeMs > (stack.timelineDurationMs || 0)) stack.timelineDurationMs = Math.ceil(timeMs);
    this.stackRecordMilliseconds = timeMs;
    this.renderStackTimeline(stackId);
    return this.saveStackTimelineSettings(stackId, true);
  }

  recordStackCue(cueId, stackId = this.getActiveStackId(), capturedPosition = null) {
    if (!this.getScenes().some((scene) => scene.id === cueId)) return Promise.resolve();
    return this.recordStackEvent({ type: "cue", cueId }, stackId, capturedPosition);
  }

  getStackRecordPosition(stackId = this.stackRecordStackId) {
    if (!this.stackRecording || !stackId || stackId !== this.stackRecordStackId) return null;
    const timeMs = Math.max(0, performance.now() - this.stackRecordStartedAt);
    return { frame: this.millisecondsToFrame(timeMs), timeMs };
  }

  async recordLiveTimelineEvent(type, target = {}, capturedPosition = null, durationMs = 0, label = "") {
    if (!this.shouldRecordLiveCue()) return;
    const sequence = this.sequence;
    const position = capturedPosition || this.getLiveRecordPosition();
    if (!sequence || !position) return;
    if (this.songRecording && sequence.id === this.songRecordSequenceId && this.songRecordEndFrame !== null && position.frame >= this.songRecordEndFrame) return;
    const event = {
      id: crypto.randomUUID(),
      frame: position.frame,
      timeMs: position.timeMs ?? this.frameToMilliseconds(position.frame),
      type,
      durationMs,
      ...(label ? { label } : {}),
      ...structuredClone(target),
    };
    sequence.events.push(event);
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    this.selectedEventIds = new Set([event.id]);
    this.selectionSequenceId = sequence.id;
    await this.persistProgram(`${label || type} recorded at ${this.formatPosition(position.frame)}.`);
  }

  recordManualTimecodeEvent(type, target = {}, capturedPosition = null, durationMs = 0, label = "", capturedStackPosition = null) {
    const stackTask = this.stackRecording
      ? this.recordStackEvent({ type, ...structuredClone(target), durationMs, ...(label ? { label } : {}) }, this.stackRecordStackId, capturedStackPosition)
      : Promise.resolve();
    const songTask = this.shouldRecordLiveCue()
      ? this.recordLiveTimelineEvent(type, target, capturedPosition, durationMs, label)
      : Promise.resolve();
    return Promise.all([stackTask, songTask]);
  }

  recordProgrammerSnapshot(state, ids) {
    const cleanState = structuredClone(state || {});
    delete cleanState.ids;
    delete cleanState.target;
    if (!Object.keys(cleanState).length) return;
    const now = performance.now();
    let changed = false;
    const updateOrCreate = (events, position, prior, key, markDirty) => {
      const reusable = prior && prior.key === key && now - prior.at < 280
        ? events.find((event) => event.id === prior.id)
        : null;
      if (reusable) {
        reusable.frame = position.frame;
        reusable.timeMs = position.timeMs;
        reusable.ids = structuredClone(ids);
        reusable.state = structuredClone(cleanState);
      } else {
        const snapshot = {
          id: crypto.randomUUID(), frame: position.frame, timeMs: position.timeMs,
          type: "snapshot", label: "Live programmer", ids: structuredClone(ids), state: structuredClone(cleanState),
        };
        events.push(snapshot);
        prior = { id: snapshot.id, key, at: now };
      }
      events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
      markDirty();
      changed = true;
      return prior;
    };
    if (this.shouldRecordLiveCue()) {
      const sequence = this.sequence;
      const position = this.getLiveRecordPosition();
      if (sequence && position && (this.songRecordEndFrame === null || position.frame < this.songRecordEndFrame)) {
        this.lastSequenceSnapshot = updateOrCreate(sequence.events, position, this.lastSequenceSnapshot, sequence.id,
          () => { this.recordedProgramDirty = true; });
        this.selectionSequenceId = sequence.id;
      }
    }
    if (this.stackRecording && this.stackRecordStackId) {
      const stack = this.getStacks().find((candidate) => candidate.id === this.stackRecordStackId);
      if (stack) {
        const timeMs = Math.max(0, now - this.stackRecordStartedAt);
        const position = { frame: this.millisecondsToFrame(timeMs), timeMs };
        this.lastStackSnapshot = updateOrCreate(stack.timelineEvents || (stack.timelineEvents = []), position, this.lastStackSnapshot,
          stack.id, () => { this.recordedStackIds.add(stack.id); });
        stack.timelineDurationMs = Math.max(Number(stack.timelineDurationMs) || 0, timeMs);
        this.stackRecordMilliseconds = timeMs;
        this.renderStackTimeline(stack.id);
      }
    }
    if (changed) this.scheduleRecordedEventsSave();
  }

  scheduleRecordedEventsSave() {
    if (this.recordedAutosaveTimer) window.clearTimeout(this.recordedAutosaveTimer);
    this.recordedAutosaveTimer = window.setTimeout(() => { void this.flushRecordedEvents(); }, 900);
  }

  async flushRecordedEvents() {
    if (this.recordedAutosaveTimer) window.clearTimeout(this.recordedAutosaveTimer);
    this.recordedAutosaveTimer = null;
    const saveProgram = this.recordedProgramDirty;
    const stackIds = [...this.recordedStackIds];
    this.recordedProgramDirty = false;
    this.recordedStackIds.clear();
    const tasks = [];
    if (saveProgram) tasks.push(this.persistProgram());
    for (const stackId of stackIds) tasks.push(this.saveStackTimelineSettings(stackId, true));
    await Promise.all(tasks);
  }

  addEventToStackTimeline(type, targetId, clientX) {
    const stackId = this.getActiveStackId();
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    const cue = type === "cue" ? this.getScenes().find((scene) => scene.id === targetId) : null;
    const chase = type === "chase" ? (this.program.chases || []).find((item) => item.id === targetId) : null;
    const hit = type === "hit" ? (this.program.hits || []).find((item) => item.id === targetId) : null;
    const macro = type === "snapshot" ? (this.program.macros || []).find((item) => item.id === targetId) : null;
    const track = $("#cue-stack-timeline .cue-stack-track");
    if (!stack || !track || (type === "cue" && !cue) || (type === "chase" && !chase) || (type === "hit" && !hit) || (type === "snapshot" && !macro)) {
      this.notify("Drag a cue, chase, hit, or macro onto the cue-stack timeline.", "error");
      return;
    }
    const durationMs = Math.max(1_000, Number(stack.timelineDurationMs) || 10_000);
    const bounds = track.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(bounds.width, 1)));
    const timeMs = Math.round(fraction * durationMs);
    const frame = this.millisecondsToFrame(timeMs);
    const event = { id: crypto.randomUUID(), frame, timeMs, type, durationMs: type === "hit" ? hit.durationMs : 0 };
    if (cue) event.cueId = cue.id;
    if (chase) event.chaseId = chase.id;
    if (hit) event.hitId = hit.id;
    if (macro) {
      event.ids = structuredClone(macro.ids);
      event.state = structuredClone(macro.state);
      event.label = `Macro · ${macro.name}`;
    }
    stack.timelineEvents = [...(stack.timelineEvents || []), event].sort((left, right) => (left.timeMs ?? 0) - (right.timeMs ?? 0));
    stack.timelineDurationMs = Math.max(Number(stack.timelineDurationMs) || 0, timeMs);
    this.renderStackTimeline(stackId);
    void this.saveStackTimelineSettings(stackId, true);
  }

  async saveStackTimelineSettings(stackId = this.getActiveStackId(), quiet = false) {
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    if (!stack) return;
    const durationMs = stackId === this.getActiveStackId() ? Math.max(0, Number($("#cue-stack-duration-ms").value) || 0) : Math.max(0, Number(stack.timelineDurationMs) || 0);
    const loop = stackId === this.getActiveStackId() ? $("#cue-stack-loop").checked : Boolean(stack.loop);
    const loopCount = stackId === this.getActiveStackId() ? Math.max(0, Math.min(1_000, Math.floor(Number($("#cue-stack-loop-count").value) || 0))) : Math.max(0, Number(stack.loopCount) || 0);
    const followStackId = stackId === this.getActiveStackId() ? $("#cue-stack-follow").value || null : stack.followStackId || null;
    stack.timelineDurationMs = Math.max(durationMs, ...(stack.timelineEvents || []).map((event) => Number(event.timeMs) || this.frameToMilliseconds(event.frame)));
    stack.loop = loop;
    stack.loopCount = loopCount;
    stack.followStackId = followStackId || undefined;
    const body = {
      events: (stack.timelineEvents || []).map((event) => ({ ...event, timeMs: Number.isFinite(event.timeMs) ? event.timeMs : this.frameToMilliseconds(event.frame) })),
      durationMs: stack.timelineDurationMs,
      loop,
      loopCount,
      followStackId,
    };
    const save = this.stackSaveQueue.catch(() => undefined).then(() => this.api(`/cue-stacks/${encodeURIComponent(stackId)}/timeline`, { method: "PUT", body }));
    this.stackSaveQueue = save;
    try {
      const result = await save;
      const current = this.getStacks().find((candidate) => candidate.id === stackId);
      if (current) Object.assign(current, result.stack);
      if (stackId === this.getActiveStackId()) this.renderStackTimeline(stackId);
      if (!quiet) this.notify("Cue-stack timeline saved.", "success");
    } catch (error) { this.handleError(error); }
  }

  async playCueStackTimeline(stackId = this.getActiveStackId()) {
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    if (!stack) { this.notify("Select a cue stack to play its timeline.", "error"); return; }
    this.stopCueStackPlayback();
    const events = [...(stack.timelineEvents || [])].sort((left, right) => (left.timeMs ?? this.frameToMilliseconds(left.frame)) - (right.timeMs ?? this.frameToMilliseconds(right.frame)));
    const playbackEvents = events.length ? events : (stack.cueOrder || []).map((cueId, index) => ({ id: `fallback-${index}`, type: "cue", cueId, timeMs: index * 1_000 }));
    if (!playbackEvents.length) { this.notify("Record or arrange at least one cue event before playing this stack timeline.", "error"); return; }
    this.stackPlaybackStackId = stackId;
    this.stackPlaybackStartedAt = performance.now();
    const generation = ++this.stackPlaybackGeneration;
    const durationMs = Math.max(Number(stack.timelineDurationMs) || 0, ...playbackEvents.map((event) => (Number(event.timeMs) || this.frameToMilliseconds(event.frame)) + 1_000), 1_000);
    const totalCycles = stack.loop ? (stack.loopCount || 0) : 1;
    let cursor = 0;
    let cycle = 0;
    const tick = () => {
      if (generation !== this.stackPlaybackGeneration || this.stackPlaybackStackId !== stackId) return;
      const elapsed = performance.now() - this.stackPlaybackStartedAt;
      const localTime = totalCycles === 0 ? elapsed % durationMs : elapsed - cycle * durationMs;
      while (cursor < playbackEvents.length && (Number(playbackEvents[cursor].timeMs) || this.frameToMilliseconds(playbackEvents[cursor].frame)) <= localTime) {
        const event = playbackEvents[cursor++];
        void this.triggerStackEvent(event);
      }
      const finishedCycle = localTime >= durationMs;
      const finished = totalCycles > 0 && cycle + 1 >= totalCycles;
      if (finishedCycle && finished) {
        this.stopCueStackPlayback();
        if (stack.followStackId) void this.playCueStackTimeline(stack.followStackId);
        return;
      }
      if (finishedCycle) { cycle += 1; cursor = 0; this.stackPlaybackStartedAt = performance.now() - cycle * durationMs; }
      this.stackPlaybackTimer = window.setTimeout(tick, 10);
    };
    tick();
    this.renderStackTimeline(stackId);
    this.updateStackRecordingControls();
  }

  async triggerStackEvent(event) {
    const type = event.type || "cue";
    if (type === "stack") return this.playCueStackTimeline(event.stackId);
    return this.api("/timecode/events/trigger", { method: "POST", body: {
      type, eventId: event.id, cueId: event.cueId, chaseId: event.chaseId, hitId: event.hitId,
      stackId: event.stackId, ids: event.ids, state: event.state, durationMs: event.durationMs, label: event.label,
    } });
  }

  stopCueStackPlayback() {
    if (this.stackPlaybackTimer) window.clearTimeout(this.stackPlaybackTimer);
    this.stackPlaybackTimer = null;
    this.stackPlaybackStackId = null;
    this.stackPlaybackGeneration += 1;
    this.updateStackRecordingControls();
  }

  renderStackTimeline(stackId = this.getActiveStackId()) {
    const root = $("#cue-stack-timeline");
    if (!root || !this.core) return;
    root.replaceChildren();
    const stack = this.getStacks().find((candidate) => candidate.id === stackId);
    if (!stack) {
      root.append(element("p", "console-empty", "Select a cue stack to record its independent timeline."));
      this.updateStackRecordingControls();
      return;
    }
    if (stackId === this.getActiveStackId()) {
      $("#cue-stack-duration-ms").value = String(stack.timelineDurationMs || 0);
      $("#cue-stack-loop").checked = Boolean(stack.loop);
      $("#cue-stack-loop-count").value = String(stack.loopCount || 0);
      const follow = $("#cue-stack-follow");
      follow.replaceChildren(new Option("None", ""), ...this.getStacks().filter((candidate) => candidate.id !== stackId).map((candidate) => option(candidate.id, candidate.name)));
      follow.value = stack.followStackId || "";
    }
    const events = [...(stack.timelineEvents || [])].sort((left, right) => (left.timeMs ?? this.frameToMilliseconds(left.frame)) - (right.timeMs ?? this.frameToMilliseconds(right.frame)));
    const maxEventTime = Math.max(0, ...events.map((event) => Number(event.timeMs) || this.frameToMilliseconds(event.frame)));
    const durationMs = Math.max(1_000, Number(stack.timelineDurationMs) || 0, maxEventTime + 1_000);
    const track = element("div", "cue-stack-track");
    track.setAttribute("aria-label", `${stack.name} cue-stack timeline`);
    const ticks = element("div", "cue-stack-track-range");
    ticks.append(element("span", "", "00:00"), element("span", "", this.formatPosition(this.millisecondsToFrame(durationMs))));
    events.forEach((event) => {
      const timeMs = Number.isFinite(event.timeMs) ? event.timeMs : this.frameToMilliseconds(event.frame);
      const marker = button(this.eventDisplayLabel(event), "cue-stack-event-marker event-" + (event.type || "cue"));
      marker.dataset.eventId = event.id;
      marker.style.left = `${Math.max(0, Math.min(100, timeMs / durationMs * 100))}%`;
      marker.title = `${this.formatPosition(this.millisecondsToFrame(timeMs))} · ${this.eventDisplayLabel(event)} · drag to move`;
      this.bindStackEventDrag(marker, track, event, durationMs);
      track.append(marker);
    });
    if (!events.length) track.append(element("span", "timecode-drop-hint", "Drag cues, chases, or hits here, or press Record stack and trigger them live."));
    root.append(ticks, track);
    const list = element("div", "cue-stack-event-list");
    events.forEach((event) => {
      const row = element("article", "timecode-event-row cue-stack-event-row");
      const position = element("input");
      const timeMs = Number.isFinite(event.timeMs) ? event.timeMs : this.frameToMilliseconds(event.frame);
      position.value = this.formatPosition(this.millisecondsToFrame(timeMs));
      position.setAttribute("aria-label", "Cue-stack event position");
      position.addEventListener("change", () => {
        try {
          const frame = this.snapFrame(this.parsePosition(position.value), null);
          event.frame = frame;
          event.timeMs = this.frameToMilliseconds(frame);
          stack.timelineEvents.sort((left, right) => (left.timeMs ?? this.frameToMilliseconds(left.frame)) - (right.timeMs ?? this.frameToMilliseconds(right.frame)));
          void this.saveStackTimelineSettings(stackId, true);
        } catch (error) { this.notify(error instanceof Error ? error.message : "Invalid cue-stack position.", "error"); }
      });
      const typeSelect = document.createElement("select");
      typeSelect.setAttribute("aria-label", "Cue-stack event type");
      typeSelect.replaceChildren(...["cue", "stack", "chase", "hit", "blackout", "flash", "snapshot"].map((type) => option(type, type === "stack" ? "Cue stack" : type === "snapshot" ? "Output snapshot" : type[0].toUpperCase() + type.slice(1))));
      const snapshotOption = [...typeSelect.options].find((item) => item.value === "snapshot");
      if (snapshotOption && event.type !== "snapshot") snapshotOption.disabled = true;
      typeSelect.value = event.type || "cue";
      const targetSelect = document.createElement("select");
      targetSelect.setAttribute("aria-label", "Cue-stack event target");
      const targetFieldFor = (type) => type === "cue" ? "cueId" : type === "stack" ? "stackId" : type === "chase" ? "chaseId" : type === "hit" ? "hitId" : null;
      const updateTargetOptions = () => {
        const type = typeSelect.value;
        const targetField = targetFieldFor(type);
        for (const field of ["cueId", "stackId", "chaseId", "hitId"]) if (field !== targetField) delete event[field];
        if (type !== "snapshot") { delete event.ids; delete event.state; }
        if (type === "cue") targetSelect.replaceChildren(...this.getScenes().map((scene) => option(scene.id, `${scene.id} · ${scene.name}`)));
        else if (type === "stack") targetSelect.replaceChildren(...this.getStacks().filter((candidate) => candidate.id !== stackId).map((candidate) => option(candidate.id, candidate.name)));
        else if (type === "chase") targetSelect.replaceChildren(...(this.program.chases || []).map((chase) => option(chase.id, chase.name)));
        else if (type === "hit") targetSelect.replaceChildren(...(this.program.hits || []).map((hit) => option(hit.id, hit.name)));
        else if (type === "snapshot") targetSelect.replaceChildren(option("", `Recorded output · ${Array.isArray(event.ids) ? event.ids.length + " fixtures" : event.ids || "fixtures"}`));
        else targetSelect.replaceChildren(option("", type === "blackout" ? "All fixtures" : "All fixtures · white"));
        if (targetField) targetSelect.value = event[targetField] || targetSelect.options[0]?.value || "";
        targetSelect.disabled = !targetField || targetSelect.options.length === 0;
        if (targetField && targetSelect.value) event[targetField] = targetSelect.value;
      };
      updateTargetOptions();
      typeSelect.addEventListener("change", () => {
        event.type = typeSelect.value;
        updateTargetOptions();
        void this.saveStackTimelineSettings(stackId, true);
      });
      targetSelect.addEventListener("change", () => {
        const field = targetFieldFor(typeSelect.value);
        if (field) event[field] = targetSelect.value;
        void this.saveStackTimelineSettings(stackId, true);
      });
      const label = element("input");
      label.value = event.label || "";
      label.maxLength = 80;
      label.placeholder = "Event label";
      label.setAttribute("aria-label", "Cue-stack event label");
      label.addEventListener("change", () => { event.label = label.value.trim() || undefined; void this.saveStackTimelineSettings(stackId, true); });
      const duration = element("input");
      duration.type = "number"; duration.min = "0"; duration.step = "1"; duration.value = String(event.durationMs || 0);
      duration.setAttribute("aria-label", "Cue-stack event duration in milliseconds");
      duration.disabled = (event.type || "cue") === "blackout";
      duration.addEventListener("change", () => { event.durationMs = Math.max(0, Number(duration.value) || 0); void this.saveStackTimelineSettings(stackId, true); });
      const remove = button("Remove", "console-button danger-button");
      remove.addEventListener("click", () => { stack.timelineEvents = (stack.timelineEvents || []).filter((candidate) => candidate.id !== event.id); void this.saveStackTimelineSettings(stackId, true); });
      row.append(position, typeSelect, targetSelect, label, duration, remove);
      list.append(row);
    });
    root.append(list);
    this.updateStackRecordingControls();
  }

  bindStackEventDrag(handle, track, draggedEvent, durationMs) {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.pointerType !== "touch") return;
      event.preventDefault();
      const stack = this.getStacks().find((candidate) => (candidate.timelineEvents || []).some((item) => item.id === draggedEvent.id));
      if (!stack) return;
      const bounds = track.getBoundingClientRect();
      const startX = event.clientX;
      const startTime = Number.isFinite(draggedEvent.timeMs) ? draggedEvent.timeMs : this.frameToMilliseconds(draggedEvent.frame);
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const next = Math.max(0, Math.min(durationMs, startTime + ((moveEvent.clientX - startX) / Math.max(bounds.width, 1)) * durationMs));
        const frame = this.snapFrame(this.millisecondsToFrame(next), null);
        draggedEvent.frame = frame;
        draggedEvent.timeMs = this.frameToMilliseconds(frame);
        handle.style.left = `${Math.max(0, Math.min(100, draggedEvent.timeMs / durationMs * 100))}%`;
      };
      const finish = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        stack.timelineEvents.sort((left, right) => (left.timeMs ?? this.frameToMilliseconds(left.frame)) - (right.timeMs ?? this.frameToMilliseconds(right.frame)));
        void this.saveStackTimelineSettings(stack.id, true);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish, { once: true });
      handle.addEventListener("pointercancel", finish, { once: true });
    });
  }

  async recordCueAtCurrentLtc(cueId, capturedPosition = null) {
    if (!this.canRecordLiveCue()) throw new Error("Start song recording or arm LTC and wait for a locked signal before recording to the timeline.");
    const sequence = this.sequence;
    if (!sequence) throw new Error("Select a song timeline before recording cues live.");
    const currentSongFrame = capturedPosition?.frame ?? this.songRecordFrame;
    if (this.songRecording && sequence.id === this.songRecordSequenceId && this.songRecordEndFrame !== null && currentSongFrame >= this.songRecordEndFrame) return null;
    let frame;
    if (this.songRecording && sequence.id === this.songRecordSequenceId) {
      frame = capturedPosition?.frame ?? this.songRecordFrame;
    } else {
      if (sequence.sourceStartFrame === undefined) sequence.sourceStartFrame = capturedPosition?.sourceStartFrame ?? this.currentFrame;
      frame = capturedPosition?.frame ?? this.wrapFrame(this.currentFrame - sequence.sourceStartFrame);
    }
    const placed = { id: crypto.randomUUID(), frame, timeMs: capturedPosition?.timeMs ?? this.frameToMilliseconds(frame), type: "cue", cueId, durationMs: 1_000 };
    sequence.events.push(placed);
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    this.selectedEventIds = new Set([placed.id]);
    this.selectionSequenceId = sequence.id;
    await this.persistProgram("Cue recorded to the song timeline at " + this.formatPosition(frame) + ".");
    return frame;
  }

  async addSegment() {
    const sequenceId = $("#timecode-segment-sequence").value;
    if (!sequenceId) { this.notify("Create a song timeline before placing it on the project.", "error"); return; }
    try {
      let startFrame = this.parsePosition($("#timecode-segment-start").value);
      const startMode = $("#timecode-segment-start-mode").value;
      const gapMs = Math.max(0, Number($("#timecode-segment-gap").value) || 0);
      if (startMode === "after-previous") {
        const previous = [...this.program.segments].sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right)).at(-1);
        const previousSequence = this.program.sequences.find((item) => item.id === previous?.sequenceId);
        startFrame = previous ? this.segmentEndFrame(previous, previousSequence) + this.millisecondsToFrame(gapMs) : 0;
      }
      const startMs = this.frameToMilliseconds(startFrame);
      const sequence = this.program.sequences.find((item) => item.id === sequenceId);
      this.program.segments.push({ id: crypto.randomUUID(), sequenceId, startFrame, startMs, startMode, gapFrames: this.millisecondsToFrame(gapMs), triggerMode: $("#timecode-segment-trigger-mode").value || sequence?.triggerMode || "automatic", loopCount: sequence?.loop ? sequence.loopCount || 0 : 1 });
      this.program.segments.sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right));
      await this.persistProgram("Timeline placed on the show clock.");
    } catch (error) { this.notify(error instanceof Error ? error.message : "Invalid project timecode.", "error"); }
  }

  async addSequenceToProjectAt(sequenceId, clientX) {
    const sequence = this.program.sequences.find((item) => item.id === sequenceId);
    if (!sequence) return;
    const root = $("#timecode-project-timeline");
    const canvas = root.querySelector(".timecode-project-canvas");
    const range = this.projectPlayheadRange || { minimum: 0, span: this.core.getRateInfo(this.program.frameRate).nominal * 60 };
    const bounds = (canvas || root).getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(bounds.width, 1)));
    const startFrame = this.snapFrame(Math.max(0, range.minimum + fraction * range.span));
    // Dragging a song timeline onto the master project clock should play it automatically.
    this.program.segments.push({ id: crypto.randomUUID(), sequenceId, startFrame, startMs: this.frameToMilliseconds(startFrame), triggerMode: "automatic", startMode: "absolute", loopCount: sequence.loop ? sequence.loopCount || 0 : 1 });
    this.program.segments.sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right));
    $("#timecode-segment-sequence").value = sequenceId;
    $("#timecode-segment-start").value = this.formatPosition(startFrame);
    await this.persistProgram(`${sequence.name} placed on the project timeline.`);
  }

  scrubSongTimeline(relativeFrame) {
    const sequence = this.sequence;
    if (!sequence) return;
    const segment = this.program.segments.find((item) => item.sequenceId === sequence.id);
    const projectFrame = this.wrapFrame((segment ? this.segmentStartFrame(segment) : 0) + relativeFrame);
    $("#timecode-event-frame").value = this.formatPosition(relativeFrame);
    if (this.playbackMode === "test") {
      $("#timecode-test-start").value = this.core.formatTimecode(Math.round(projectFrame), this.program.frameRate);
      this.startTest();
      return;
    }
    this.currentFrame = projectFrame;
    this.lastEvaluatedFrame = projectFrame;
    this.updateClocks();
    void this.api("/timecode/reconstruct", { method: "POST", body: { frame: projectFrame, sequenceId: sequence.id, localFrame: relativeFrame } }).catch(this.handleError);
  }

  scrubProjectTimeline(frame) {
    const position = this.snapFrame(Math.max(0, frame), null);
    $("#timecode-test-start").value = this.core.formatTimecode(Math.round(position), this.program.frameRate);
    this.currentFrame = position;
    this.lastEvaluatedFrame = position;
    if (this.playbackMode === "test") this.startTest();
    else {
      this.updateClocks();
      void this.handleTimelineSeek(position, "Timeline scrub");
    }
  }

  copySelectedEvents() {
    const sequence = this.sequence;
    if (!sequence) return;
    const selected = sequence.events.filter((event) => this.selectedEventIds.has(event.id)).sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    if (!selected.length) return;
    const startFrame = this.eventFrame(selected[0]);
    this.eventClipboard = selected.map((event) => ({ ...structuredClone(event), id: undefined, offset: this.eventFrame(event) - startFrame }));
    this.updateTimelineSelectionUI();
    this.notify(`Copied ${selected.length} timeline cue${selected.length === 1 ? "" : "s"}.`, "success");
  }

  async pasteEventsAtPosition() {
    const sequence = this.sequence;
    if (!sequence || !this.eventClipboard.length) return;
    let startFrame;
    try {
      startFrame = this.parsePosition($("#timecode-event-frame").value);
    } catch (error) {
      this.notify(error instanceof Error ? error.message : "Enter a valid paste position.", "error");
      return;
    }
    const pasted = this.eventClipboard.map((event) => {
      const copy = { ...structuredClone(event), id: crypto.randomUUID() };
      delete copy.offset;
      delete copy.timeMs;
      this.setEventFrame(copy, Math.max(0, startFrame + event.offset));
      return copy;
    });
    sequence.events.push(...pasted);
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    this.selectedEventIds = new Set(pasted.map((event) => event.id));
    this.selectionSequenceId = sequence.id;
    await this.persistProgram(`Pasted ${pasted.length} event${pasted.length === 1 ? "" : "s"} at ${this.formatPosition(startFrame)}.`);
  }

  async duplicateSelectedEvents() {
    const sequence = this.sequence;
    if (!sequence) return;
    const selected = sequence.events.filter((event) => this.selectedEventIds.has(event.id)).sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    if (!selected.length) return;
    const startFrame = this.eventFrame(selected[0]);
    const nextFrame = this.eventFrame(selected.at(-1)) + this.framesPerSecond;
    const duplicates = selected.map((event) => {
      const copy = { ...structuredClone(event), id: crypto.randomUUID() };
      this.setEventFrame(copy, nextFrame + this.eventFrame(event) - startFrame);
      return copy;
    });
    sequence.events.push(...duplicates);
    sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
    this.selectedEventIds = new Set(duplicates.map((event) => event.id));
    this.selectionSequenceId = sequence.id;
    $("#timecode-event-frame").value = this.formatPosition(nextFrame);
    await this.persistProgram(`Duplicated ${duplicates.length} cue${duplicates.length === 1 ? "" : "s"} one second after the selection.`);
  }

  async deleteSelectedEvents() {
    const sequence = this.sequence;
    if (!sequence || !this.selectedEventIds.size) return;
    const removed = this.selectedEventIds.size;
    sequence.events = sequence.events.filter((event) => !this.selectedEventIds.has(event.id));
    this.selectedEventIds.clear();
    await this.persistProgram(`Deleted ${removed} timeline cue${removed === 1 ? "" : "s"}.`);
  }

  async stretchSelectedEvents() {
    const sequence = this.sequence;
    const selected = sequence?.events.filter((event) => this.selectedEventIds.has(event.id)).sort((left, right) => this.eventFrame(left) - this.eventFrame(right)) ?? [];
    if (!sequence || selected.length < 2) { this.notify("Select at least two timeline events to stretch a section.", "error"); return; }
    try {
      const requestedEnd = this.parsePosition($("#timecode-stretch-duration").value);
      const start = this.eventFrame(selected[0]);
      const oldEnd = this.eventFrame(selected.at(-1));
      if (requestedEnd <= start || oldEnd <= start) throw new Error("The new section end must be after its start.");
      const scale = (requestedEnd - start) / (oldEnd - start);
      selected.forEach((event) => this.setEventFrame(event, start + (this.eventFrame(event) - start) * scale));
      sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
      await this.persistProgram("Selected timeline section stretched proportionally.");
    } catch (error) { this.notify(error instanceof Error ? error.message : "Enter a valid stretch position.", "error"); }
  }

  selectTimelineEvent(eventId, inputEvent) {
    const sequence = this.sequence;
    if (!sequence) return;
    if (this.selectionSequenceId !== sequence.id) this.selectedEventIds.clear();
    const additive = inputEvent.shiftKey || inputEvent.ctrlKey || inputEvent.metaKey;
    if (!additive) {
      this.selectedEventIds = new Set([eventId]);
    } else {
      this.selectedEventIds.add(eventId);
    }
    this.selectionSequenceId = sequence.id;
    this.updateTimelineSelectionUI();
  }

  updateTimelineSelectionUI() {
    const count = this.selectedEventIds.size;
    const sequence = this.sequence;
    const visibleIds = new Set((sequence?.events || []).map((event) => event.id));
    if (count && [...this.selectedEventIds].some((id) => !visibleIds.has(id))) this.selectedEventIds = new Set([...this.selectedEventIds].filter((id) => visibleIds.has(id)));
    const visibleCount = this.selectedEventIds.size;
    $("#timecode-selection-status").textContent = visibleCount
      ? `${visibleCount} cue${visibleCount === 1 ? "" : "s"} selected${this.eventClipboard.length ? ` · ${this.eventClipboard.length} copied` : ""}`
      : this.eventClipboard.length ? `No cues selected · ${this.eventClipboard.length} copied` : "No cues selected";
    $("#timecode-copy-events").disabled = visibleCount === 0;
    $("#timecode-paste-events").disabled = !sequence || this.eventClipboard.length === 0;
    $("#timecode-duplicate-events").disabled = visibleCount === 0;
    $("#timecode-delete-events").disabled = visibleCount === 0;
    $("#timecode-stretch-selection").disabled = visibleCount < 2;
    $("#timecode-quantize-events").disabled = visibleCount === 0;
    $("#timecode-event-reorder-earlier").disabled = visibleCount === 0;
    $("#timecode-event-reorder-later").disabled = visibleCount === 0;
    document.querySelectorAll("#timecode-song-timeline [data-event-id], #timecode-sequence-events [data-event-id]").forEach((node) => {
      const selected = this.selectedEventIds.has(node.dataset.eventId);
      node.classList.toggle("selected", selected);
      if (node.matches("button")) node.setAttribute("aria-pressed", String(selected));
    });
  }

  handleTimelineShortcut(event) {
    if (!event.metaKey && !event.ctrlKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest("input, textarea, select, [contenteditable='true']")) return;
    if (!target.closest("#timecode-song-timeline, #timecode-sequence-events, .timecode-edit-toolbar")) return;
    const key = event.key.toLocaleLowerCase();
    if (key === "c" && this.selectedEventIds.size) {
      event.preventDefault();
      this.copySelectedEvents();
    } else if (key === "v" && this.eventClipboard.length) {
      event.preventDefault();
      void this.pasteEventsAtPosition();
    }
  }

  async saveFrameRate() {
    const nextRate = $("#timecode-frame-rate").value;
    if (!this.core) return;
    let recordRangeStartMs;
    let recordRangeEndMs;
    try { recordRangeStartMs = this.frameToMilliseconds(this.parsePosition($("#timecode-record-range-start").value)); } catch {}
    try { recordRangeEndMs = this.frameToMilliseconds(this.parsePosition($("#timecode-record-range-end").value)); } catch {}
    if (nextRate !== this.program.frameRate && (this.program.sequences.length || this.program.segments.length)) {
      if (!window.confirm("Changing frame rate keeps frame numbers as-is, so their displayed SMPTE times will change. Continue?")) {
        $("#timecode-frame-rate").value = this.program.frameRate;
        return;
      }
    }
    if (nextRate !== this.program.frameRate) this.stopPlayback();
    if (nextRate !== this.program.frameRate && this.songRecording) this.stopSongRecording(false);
    this.program.frameRate = nextRate;
    if (Number.isFinite(recordRangeStartMs)) $("#timecode-record-range-start").value = this.formatPosition(this.millisecondsToFrame(recordRangeStartMs));
    if (Number.isFinite(recordRangeEndMs)) $("#timecode-record-range-end").value = this.formatPosition(this.millisecondsToFrame(recordRangeEndMs));
    if (this.decoder) this.decoder.setFrameRate(nextRate);
    await this.persistProgram("Timecode frame rate saved.");
  }

  async refreshDevices(askPermission = false) {
    const select = $("#timecode-audio-device");
    const previous = this.deviceId || select.value;
    if (!navigator.mediaDevices?.enumerateDevices) {
      select.replaceChildren(option("", "Microphone selection is not available in this browser"));
      this.inputDevices = [];
      await this.updatePermissionDiagnostics();
      return;
    }
    try {
      if (askPermission) {
        if (this.desktopBridge?.requestMicrophoneAccess) {
          const granted = await this.desktopBridge.requestMicrophoneAccess();
          if (!granted) throw new Error("Microphone access was denied in macOS Privacy & Security settings.");
        }
        const probe = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        probe.getTracks().forEach((track) => track.stop());
      }
      // `default` is a browser alias for the system-selected microphone, not
      // a physical input. Keep the separate Default option and list every
      // addressable audioinput, including communications aliases if present.
      const enumeratedDevices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput");
      this.hiddenInputDeviceCount = enumeratedDevices.filter((device) =>
        device.deviceId !== "default" && (typeof device.deviceId !== "string" || !device.deviceId.trim()),
      ).length;
      const devices = selectableAudioInputs(enumeratedDevices);
      this.inputDevices = devices;
      select.replaceChildren(option("", "Default microphone"));
      devices.forEach((device, index) => {
        // Browsers hide labels until permission is granted; ordinal labels make
        // every discovered input selectable without implying there is only one.
        const fallback = `Audio input ${index + 1}`;
        select.append(option(device.deviceId, device.label?.trim() || fallback));
      });
      select.value = devices.some((device) => device.deviceId === previous) ? previous : "";
      this.deviceId = select.value;
      await this.updatePermissionDiagnostics();
      return devices;
    } catch (error) {
      await this.updatePermissionDiagnostics(error);
      throw error;
    }
  }

  async updatePermissionDiagnostics(error) {
    const set = (id, message, tone = "") => {
      const target = $(id);
      if (!target) return;
      target.textContent = message;
      target.dataset.tone = tone;
    };
    const secure = window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);
    set("#permission-secure-status", secure ? "Available" : "Blocked · use HTTPS or localhost", secure ? "success" : "error");
    set("#permission-fullscreen-status", document.documentElement.requestFullscreen ? "Supported · user action required" : "Not supported by this browser", document.documentElement.requestFullscreen ? "success" : "");
    set("#permission-wake-status", "wakeLock" in navigator ? "Automatic request on displays" : "Automatic best-effort fallback on displays", "");
    const count = this.inputDevices.length;
    const hiddenInputs = this.hiddenInputDeviceCount;
    const inputSummary = count === 0
      ? hiddenInputs > 0
        ? `${hiddenInputs} input${hiddenInputs === 1 ? "" : "s"} hidden until microphone access · refresh inputs after granting`
        : "No additional selectable inputs · Default microphone remains available"
      : count + (count === 1 ? " additional input · plus Default microphone" : " additional inputs · plus Default microphone")
        + (hiddenInputs > 0 ? ` · ${hiddenInputs} more need microphone access` : "");
    set("#permission-input-count", inputSummary);
    let microphoneState = this.mediaStream ? "Granted · LTC monitor is using the microphone" : "Not checked";
    let microphoneTone = this.mediaStream ? "success" : "";
    if (error) {
      microphoneState = "Unavailable · " + (error instanceof Error ? error.message : String(error));
      microphoneTone = "error";
    } else if (!this.mediaStream) {
      try {
        if (this.desktopBridge?.getMicrophoneAccessStatus) {
          const desktopState = await this.desktopBridge.getMicrophoneAccessStatus();
          if (desktopState === "denied" || desktopState === "restricted") {
            microphoneState = desktopState === "restricted" ? "Restricted by macOS" : "Denied by macOS";
            microphoneTone = "error";
          } else if (desktopState === "granted") {
            microphoneState = "Granted by macOS · start LTC monitor to enumerate inputs";
            microphoneTone = "success";
          } else if (desktopState === "not-determined") {
            microphoneState = "Permission not requested yet";
          }
        } else if (navigator.permissions?.query) {
          const result = await navigator.permissions.query({ name: "microphone" });
          microphoneState = result.state === "granted" ? "Granted by browser" : result.state === "denied" ? "Denied by browser" : "Permission not requested yet";
          microphoneTone = result.state === "granted" ? "success" : result.state === "denied" ? "error" : "";
        }
      } catch {
        // Some browsers intentionally do not expose microphone permission state.
      }
    }
    set("#permission-microphone-status", microphoneState, microphoneTone);
  }

  recordDiagnostic(message, details = {}) {
    this.diagnosticEvents.push({ at: new Date().toISOString(), message, ...details });
    if (this.diagnosticEvents.length > 250) this.diagnosticEvents.shift();
    this.renderDiagnosticEvents();
  }

  recordCapturedSamples(metadata = {}) {
    const levels = Array.isArray(metadata.channelLevels) ? metadata.channelLevels : [];
    const selectedLevel = levels.find((level) => level.channel === metadata.channelIndex) || {};
    this.captureDiagnostics.sampleBlocks += 1;
    this.captureDiagnostics.channelCount = Number(metadata.channelCount) || this.captureDiagnostics.channelCount;
    this.captureDiagnostics.channel = Number(metadata.channelIndex) > 0 ? Number(metadata.channelIndex) : this.captureDiagnostics.channel;
    if (levels.length) this.captureDiagnostics.channelLevels = levels.map((level) => ({ channel: level.channel, rms: level.rms, peak: level.peak }));
    this.captureDiagnostics.peak = Number.isFinite(selectedLevel.peak) ? selectedLevel.peak : this.captureDiagnostics.peak;
    this.captureDiagnostics.rms = Number.isFinite(selectedLevel.rms) ? selectedLevel.rms : this.captureDiagnostics.rms;
    const decoder = this.decoder?.getDiagnostics?.();
    if (decoder) this.decoderDiagnostics = decoder;
    this.renderDiagnostics();
  }

  receiveDecoderDiagnostics(diagnostics) {
    this.decoderDiagnostics = diagnostics;
    this.renderDiagnostics();
  }

  diagnosticSummary() {
    const capture = this.captureDiagnostics;
    const decoder = this.decoderDiagnostics;
    if (!capture.active) return "Start the monitor to capture diagnostic data.";
    if (!decoder || decoder.samples === 0) return "Audio capture is open, but no sample buffers have reached the decoder yet.";
    const elapsedMs = capture.startedAt ? Date.now() - Date.parse(capture.startedAt) : 0;
    if (decoder.peak < 0.008) return "Samples are arriving, but the signal is below the LTC decoder's minimum level.";
    if (decoder.zeroCrossings < 8 && elapsedMs > 1_000) return "Signal level is present, but the waveform is not producing enough polarity transitions for LTC.";
    if (decoder.intervals > 20 && decoder.invalidIntervals / decoder.intervals > 0.2) return "Transitions are present, but their timing does not fit the selected frame rate. Check the LTC frame-rate setting.";
    if (!decoder.syncMatches && elapsedMs > 1_000) return "Biphase transitions are being decoded, but no SMPTE frame sync word is found. Confirm this is forward LTC and select its exact frame rate.";
    if (decoder.syncMatches && !decoder.decodedFrames) return "SMPTE sync was found, but the time address is invalid for the selected frame rate.";
    if (decoder.decodedFrames && this.locked) return `LTC locked · latest frame ${decoder.lastTimecode || "—"}.`;
    if (decoder.decodedFrames) return `Frames were decoded earlier, but no new frame has arrived recently. Last frame: ${decoder.lastTimecode || "—"}.`;
    return "Signal received · waiting for a complete LTC frame.";
  }

  renderDiagnostics(force = false) {
    const now = performance.now();
    if (!force && now - this.lastDiagnosticsPaint < 200) return;
    this.lastDiagnosticsPaint = now;
    const capture = this.captureDiagnostics;
    const decoder = this.decoderDiagnostics || this.decoder?.getDiagnostics?.();
    const set = (selector, value) => {
      const target = $(selector);
      if (target) target.textContent = value;
    };
    const sampleRate = capture.sampleRate ? `${Math.round(capture.sampleRate).toLocaleString()} Hz` : "—";
    const channels = capture.channelCount ? `${capture.channelCount} ch` : "—";
    const channel = capture.channel ? ` · using ch ${capture.channel}` : "";
    set("#timecode-diag-capture", `${capture.processor} · ${sampleRate} · ${channels}${channel}`);
    const channelLevels = capture.channelLevels.map((level) => `ch${level.channel} ${(level.rms * 100).toFixed(1)}% RMS`).join(" · ");
    set("#timecode-diag-signal", `Peak ${capture.peak.toFixed(3)} · RMS ${capture.rms.toFixed(3)}${channelLevels ? ` · ${channelLevels}` : ""} · ${capture.sampleBlocks.toLocaleString()} blocks`);
    set("#timecode-diag-decoder", decoder
      ? `${decoder.zeroCrossings.toLocaleString()} transitions · ${decoder.intervals.toLocaleString()} intervals (${decoder.invalidIntervals.toLocaleString()} off-timing) · ${decoder.syncMatches.toLocaleString()} syncs · ${decoder.decodedFrames.toLocaleString()} frames`
      : "No decoder data yet.");
    set("#timecode-diag-last-frame", decoder?.lastTimecode
      ? `${decoder.lastTimecode} · ${decoder.lastFrameAt ? new Date(decoder.lastFrameAt).toLocaleTimeString() : ""}`
      : "No valid frame decoded yet.");
    set("#timecode-diagnostics-status", this.diagnosticSummary());
    const detail = $("#timecode-input-detail");
    if (detail) detail.textContent = this.captureDiagnostics.active ? this.diagnosticSummary() : "Choose an input, then start the monitor.";
  }

  renderDiagnosticEvents() {
    const list = $("#timecode-diagnostics-events");
    if (!list) return;
    const recent = this.diagnosticEvents.slice(-8).reverse();
    list.replaceChildren(...recent.map((entry) => {
      const item = document.createElement("li");
      const when = new Date(entry.at).toLocaleTimeString();
      const details = Object.entries(entry).filter(([key]) => key !== "at" && key !== "message")
        .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join(" · ");
      item.textContent = `${when} · ${entry.message}${details ? ` · ${details}` : ""}`;
      return item;
    }));
  }

  exportDiagnostics() {
    this.recordDiagnostic("Diagnostics exported");
    const report = {
      application: "WebGlow",
      exportedAt: new Date().toISOString(),
      userAgent: navigator.userAgent,
      frameRate: this.program.frameRate,
      selectedInput: this.captureDiagnostics.inputLabel,
      capture: { ...this.captureDiagnostics },
      decoder: this.decoder?.getDiagnostics?.() || this.decoderDiagnostics,
      events: this.diagnosticEvents,
      note: "This report contains audio levels and decoder counters only; it does not contain or record microphone audio.",
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `WebGlow-LTC-diagnostics-${new Date().toISOString().replaceAll(":", "-").slice(0, 19)}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  async startInput() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone capture requires a secure browser context or the WebGlow macOS app.");
    await this.stopInput();
    this.diagnosticEvents = [];
    this.captureDiagnostics = {
      active: false,
      processor: "Opening input",
      sampleRate: null,
      channelCount: null,
      channel: null,
      channelLevels: [],
      peak: 0,
      rms: 0,
      sampleBlocks: 0,
      startedAt: new Date().toISOString(),
      inputLabel: $("#timecode-audio-device").selectedOptions[0]?.textContent || "Default microphone",
    };
    this.decoderDiagnostics = null;
    this.recordDiagnostic("Opening LTC input", { frameRate: this.program.frameRate, input: this.captureDiagnostics.inputLabel });
    this.renderDiagnostics(true);
    if (this.desktopBridge?.requestMicrophoneAccess) {
      const granted = await this.desktopBridge.requestMicrophoneAccess();
      if (!granted) {
        const error = new Error("Microphone access was denied in macOS Privacy & Security settings.");
        this.recordDiagnostic("Microphone permission denied", { message: error.message });
        await this.updatePermissionDiagnostics(error);
        throw error;
      }
    }
    const audio = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      ...(this.deviceId ? { deviceId: { exact: this.deviceId } } : {}),
    };
    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } catch (error) {
      this.recordDiagnostic("Microphone capture failed", {
        name: error instanceof Error && "name" in error ? error.name : "CaptureError",
        message: error instanceof Error ? error.message : String(error),
      });
      if (!this.deviceId) {
        await this.updatePermissionDiagnostics(error);
        throw error;
      }
      const failedDeviceId = this.deviceId;
      let currentDevices = this.inputDevices;
      try { currentDevices = await this.refreshDevices(true); } catch {}
      if (currentDevices.some((device) => device.deviceId === failedDeviceId)) {
        this.deviceId = failedDeviceId;
        $("#timecode-audio-device").value = failedDeviceId;
        try { window.localStorage.setItem("webglow.timecode-device", failedDeviceId); } catch {}
        const errorName = error instanceof Error && "name" in error ? error.name : "CaptureError";
        const errorMessage = error instanceof Error ? error.message : String(error);
        const selectedLabel = currentDevices.find((device) => device.deviceId === failedDeviceId)?.label || "selected input";
        const selectedError = new Error(`Could not open ${selectedLabel} (${errorName}): ${errorMessage}`);
        await this.updatePermissionDiagnostics(selectedError);
        throw selectedError;
      }
      this.deviceId = "";
      try { window.localStorage.removeItem("webglow.timecode-device"); } catch {}
      $("#timecode-audio-device").value = "";
      this.notify("The selected microphone is no longer available; using the default input.", "error");
      const { deviceId: _staleDeviceId, ...defaultAudio } = audio;
      try {
        this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: defaultAudio, video: false });
      } catch (fallbackError) {
        await this.updatePermissionDiagnostics(fallbackError);
        throw fallbackError;
      }
    }
    // Enumerate again after permission is granted: this is when browsers expose
    // the complete input list and human-readable labels.
    await this.refreshDevices();
    const track = this.mediaStream.getAudioTracks()[0];
    const trackSettings = track?.getSettings?.() || {};
    this.captureDiagnostics.inputLabel = track?.label || this.captureDiagnostics.inputLabel;
    this.captureDiagnostics.channelCount = trackSettings.channelCount || null;
    if (!this.deviceId && track?.getSettings().deviceId) {
      this.deviceId = track.getSettings().deviceId;
      try { window.localStorage.setItem("webglow.timecode-device", this.deviceId); } catch {}
    }
    this.audioContext = new AudioContext({ latencyHint: "interactive" });
    await this.audioContext.resume();
    this.captureDiagnostics.sampleRate = this.audioContext.sampleRate;
    this.decoder = new this.core.LtcDecoder(
      this.program.frameRate,
      (frame) => this.receiveLtcFrame(frame),
      (level) => this.receiveLevel(level),
      (diagnostics) => this.receiveDecoderDiagnostics(diagnostics),
    );
    this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);
    this.silentNode = this.audioContext.createGain();
    this.silentNode.gain.value = 0;
    let workletReady = false;
    if (this.audioContext.audioWorklet && window.AudioWorkletNode) {
      try {
        const processorUrl = new URL("/timecode-processor.js?v=6", window.location.href);
        const response = await fetch(processorUrl, { cache: "no-store", credentials: "same-origin" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentType = response.headers.get("content-type") || "";
        if (contentType && !/javascript|ecmascript/i.test(contentType)) {
          throw new Error(`unexpected content type ${contentType}`);
        }
        await this.audioContext.audioWorklet.addModule(processorUrl.href);
        this.processorNode = new AudioWorkletNode(this.audioContext, "webglow-ltc-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCountMode: "max",
          channelInterpretation: "discrete",
        });
        this.processorNode.port.onmessage = (event) => {
          const message = event.data;
          if (message?.samples) {
            this.recordCapturedSamples(message);
            this.decoder?.pushSamples(message.samples, this.audioContext?.sampleRate);
          } else if (message instanceof Float32Array) {
            // Compatibility with a worklet loaded from an older PWA cache.
            this.recordCapturedSamples({ channelIndex: 1, channelCount: 1 });
            this.decoder?.pushSamples(message, this.audioContext?.sampleRate);
          }
        };
        workletReady = true;
      } catch (error) {
        // AudioWorklet is preferred, but a module URL/MIME or browser issue must
        // not make LTC monitoring unusable. ScriptProcessor is deprecated but
        // remains a practical compatibility fallback for this low-bandwidth
        // mono signal path.
        console.warn("WebGlow LTC AudioWorklet unavailable; using compatibility audio processor.", error);
        this.recordDiagnostic("AudioWorklet failed; using compatibility processor", {
          name: error instanceof Error && "name" in error ? error.name : "WorkletError",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!workletReady) {
      const reportedChannels = track?.getSettings().channelCount || 2;
      const processor = this.audioContext.createScriptProcessor(1024, Math.max(1, Math.min(32, reportedChannels)), 1);
      processor.onaudioprocess = (event) => {
        const channels = Array.from({ length: event.inputBuffer.numberOfChannels }, (_, index) => event.inputBuffer.getChannelData(index));
        const selectedChannel = strongestAudioChannel(channels);
        if (selectedChannel) {
          const channelIndex = channels.indexOf(selectedChannel);
          const channelLevels = channels.map((channel, index) => ({ channel: index + 1, ...audioChannelMetrics(channel) }));
          this.recordCapturedSamples({
            channelIndex: channelIndex + 1,
            channelCount: channels.length,
            channelLevels,
          });
          this.decoder?.pushSamples(selectedChannel, this.audioContext?.sampleRate);
        }
        event.outputBuffer.getChannelData(0).fill(0);
      };
      this.processorNode = processor;
    }
    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.silentNode);
    this.silentNode.connect(this.audioContext.destination);
    this.captureDiagnostics.active = true;
    this.captureDiagnostics.processor = workletReady ? "AudioWorklet" : "ScriptProcessor";
    this.recordDiagnostic("LTC monitor started", {
      processor: this.captureDiagnostics.processor,
      sampleRate: this.captureDiagnostics.sampleRate,
      channels: this.captureDiagnostics.channelCount,
      input: this.captureDiagnostics.inputLabel,
    });
    $("#timecode-start-input").disabled = true;
    $("#timecode-stop-input").disabled = false;
    this.updateDisplays();
    this.renderDiagnostics(true);
  }

  async stopInput() {
    const wasActive = Boolean(this.mediaStream);
    if (this.decoder) this.decoderDiagnostics = this.decoder.getDiagnostics();
    if (this.sourceNode) this.sourceNode.disconnect();
    if (this.processorNode) {
      this.processorNode.disconnect();
      if ("onaudioprocess" in this.processorNode) this.processorNode.onaudioprocess = null;
      if ("port" in this.processorNode) this.processorNode.port.onmessage = null;
    }
    if (this.silentNode) this.silentNode.disconnect();
    this.mediaStream?.getTracks().forEach((track) => track.stop());
    if (this.audioContext && this.audioContext.state !== "closed") await this.audioContext.close().catch(() => undefined);
    this.sourceNode = null;
    this.processorNode = null;
    this.silentNode = null;
    this.audioContext = null;
    this.mediaStream = null;
    this.decoder = null;
    this.captureDiagnostics.active = false;
    this.captureDiagnostics.processor = "Stopped";
    this.locked = false;
    this.inputLevel = 0;
    if (this.playbackMode === "ltc") this.stopPlayback();
    $("#timecode-start-input").disabled = false;
    $("#timecode-stop-input").disabled = true;
    $("#timecode-input-level").value = 0;
    $("#timecode-input-detail").textContent = "Choose an input, then start the monitor.";
    await this.updatePermissionDiagnostics();
    this.updateDisplays();
    if (wasActive) this.recordDiagnostic("LTC monitor stopped");
    this.renderDiagnostics(true);
  }

  receiveLevel(level) {
    const now = performance.now();
    this.inputLevel = Math.min(1, Math.max(level.rms * 2.6, level.peak * 0.9));
    this.captureDiagnostics.peak = level.peak;
    this.captureDiagnostics.rms = level.rms;
    if (now - this.lastMeterPaint < 40) return;
    this.lastMeterPaint = now;
    $("#timecode-input-level").value = this.inputLevel;
    this.renderDiagnostics();
  }

  receiveLtcFrame(frame) {
    const wasLocked = this.locked;
    this.lastFrameAt = performance.now();
    this.locked = true;
    this.timecodeLossHandled = false;
    this.lastIncomingFrame = frame.frames;
    $("#timecode-incoming-clock").textContent = frame.timecode;
    this.currentFrame = frame.frames;
    if (!wasLocked || this.lastFrameAt - this.lastFrameDiagnosticAt > 5_000) {
      this.recordDiagnostic(wasLocked ? "LTC frame stream active" : "LTC lock acquired", { timecode: frame.timecode });
      this.lastFrameDiagnosticAt = this.lastFrameAt;
    }
    if (this.program.autoStart && this.mediaStream && this.playbackMode !== "ltc") this.armLtc();
    this.updateDisplays();
    if (this.playbackMode === "ltc") {
      const adjusted = this.wrapFrame(frame.frames + Number(this.program.timecodeOffsetFrames || 0));
      this.advanceShow(adjusted, "LTC");
    }
  }

  checkInputLock() {
    if (this.locked && performance.now() - this.lastFrameAt > 1_200) {
      this.locked = false;
      this.lastIncomingFrame = null;
      $("#timecode-incoming-clock").textContent = "--:--:--:--";
      this.lastEvaluatedFrame = null;
      this.updateDisplays();
      if (this.apiRecordingMode === "ltc") {
        $("#timecode-live-record").checked = false;
        void this.stopApiTimelineRecording();
      }
      this.renderDiagnostics(true);
      if (!this.timecodeLossHandled && this.playbackMode === "ltc") {
        this.timecodeLossHandled = true;
        void this.handleTimecodeLoss();
      }
    }
  }

  async handleTimecodeLoss() {
    const behavior = this.program.timecodeLossBehavior || "hold";
    if (behavior === "stop") {
      this.stopPlayback();
      this.notify("LTC signal lost. Timecode playback stopped.", "error");
      return;
    }
    if (behavior === "blackout") {
      try { await this.api("/lights/batch", { method: "POST", body: { ids: "all", state: { on: false, fadeMs: 0 } } }); }
      catch (error) { this.handleError(error); }
      this.stopPlayback();
      this.notify("LTC signal lost. Fixtures were blacked out.", "error");
      return;
    }
    if (behavior === "reconstruct-state") {
      try { await this.api("/timecode/reconstruct", { method: "POST", body: { frame: this.currentFrame } }); }
      catch (error) { this.handleError(error); }
      this.notify("LTC signal lost. The current timeline look was reconstructed.", "error");
      return;
    }
    this.notify("LTC signal lost. Current fixture output is being held.", "error");
  }

  armLtc() {
    if (this.playbackMode === "ltc") {
      this.stopPlayback();
      return;
    }
    if (!this.mediaStream) {
      this.notify("Start the LTC monitor first. It can be armed while waiting for signal lock.", "error");
      return;
    }
    this.stopTestTimer();
    if (this.manualTimer) window.clearInterval(this.manualTimer);
    this.manualTimer = null;
    this.playbackMode = "ltc";
    this.lastEvaluatedFrame = null;
    this.updateDisplays();
  }

  startTest() {
    try {
      const start = this.core.parseTimecode($("#timecode-test-start").value, this.program.frameRate);
      this.stopTestTimer();
      if (this.manualTimer) window.clearInterval(this.manualTimer);
      this.manualTimer = null;
      this.playbackMode = "test";
      this.restartAnchor = null;
      this.manuallyTriggeredSequenceIds.clear();
      const dayFrames = this.core.framesPerDay(this.program.frameRate);
      this.lastEvaluatedFrame = (start - 1 + dayFrames) % dayFrames;
      this.currentFrame = start;
      this.lastAdvanceAt = performance.now();
      const startedAt = performance.now();
      const fps = this.core.getRateInfo(this.program.frameRate).actual;
      this.advanceShow(start, "Test");
      this.testTimer = window.setInterval(() => {
        const next = (start + Math.floor(((performance.now() - startedAt) / 1000) * fps)) % dayFrames;
        if (next !== this.currentFrame) this.advanceShow(next, "Test");
      }, Math.max(12, Math.floor(1000 / fps / 2)));
      this.updateDisplays();
    } catch (error) { this.notify(error instanceof Error ? error.message : "Invalid test start timecode.", "error"); }
  }

  stopTestTimer() {
    if (this.testTimer) window.clearInterval(this.testTimer);
    this.testTimer = null;
  }

  stopPlayback() {
    this.stopTestTimer();
    if (this.manualTimer) window.clearInterval(this.manualTimer);
    this.manualTimer = null;
    this.playbackMode = null;
    this.lastEvaluatedFrame = null;
    this.lastAdvanceAt = 0;
    this.updateDisplays();
  }

  advanceShow(frame, source) {
    const dayFrames = this.core.framesPerDay(this.program.frameRate);
    const current = ((Number(frame) % dayFrames) + dayFrames) % dayFrames;
    const previous = this.lastEvaluatedFrame;
    const now = performance.now();
    const elapsedWall = this.lastAdvanceAt ? Math.max(0, (now - this.lastAdvanceAt) * this.framesPerSecond / 1_000) : 0;
    this.lastAdvanceAt = now;
    this.currentFrame = current;
    this.updateClocks();
    if (previous === null) {
      this.lastEvaluatedFrame = (current - 1 + dayFrames) % dayFrames;
    }
    const last = this.lastEvaluatedFrame;
    const elapsed = (current - last + dayFrames) % dayFrames;
    this.lastEvaluatedFrame = current;
    const seekThreshold = Math.max(this.framesPerSecond * 0.5, elapsedWall * 4 + 3);
    const seek = previous !== null && (elapsed > this.framesPerSecond * 3 || Math.abs(elapsed - elapsedWall) > seekThreshold);
    if (seek) {
      this.handleTimelineSeek(current, source);
      return;
    }
    if (!elapsed || elapsed > this.framesPerSecond * 10) return;
    const due = this.scheduledEvents().map((event) => ({
      ...event,
      distance: (event.frame - last + dayFrames) % dayFrames,
    })).filter((event) => event.distance > 0 && event.distance <= elapsed).sort((left, right) => left.distance - right.distance);
    due.forEach((event) => { void this.triggerTimelineEvent(event, source); });
  }

  async handleTimelineSeek(frame, source) {
    const behavior = this.program.seekBehavior || "reconstruct-state";
    this.triggeredEventLabel = `Seek · ${this.formatPosition(frame)} · ${behavior}`;
    this.updateDisplays();
    if (behavior === "position-only") return;
    if (behavior === "catch-up") {
      const exact = this.scheduledEvents().filter((event) => Math.abs(event.frame - frame) < 0.51);
      exact.forEach((event) => { void this.triggerTimelineEvent(event, `${source} catch-up`); });
      return;
    }
    if (behavior === "restart-show") {
      const sequence = this.sequence;
      if (!sequence) { this.notify("Select a show to restart when timecode seeks.", "error"); return; }
      const segment = [...this.program.segments].filter((item) => item.sequenceId === sequence.id).sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right))[0];
      this.restartAnchor = { sequenceId: sequence.id, segmentId: segment?.id || null, frame };
      this.manuallyTriggeredSequenceIds.clear();
      try { await this.api("/timecode/reconstruct", { method: "POST", body: { frame, sequenceId: sequence.id, localFrame: 0 } }); }
      catch (error) { this.handleError(error); }
      this.triggerScheduledAtFrame(frame, `${source} restart`);
      return;
    }
    try { await this.api("/timecode/reconstruct", { method: "POST", body: { frame } }); }
    catch (error) { this.handleError(error); }
  }

  async triggerTimelineEvent(event, source = "Timecode") {
    const type = event.type || "cue";
    const target = type === "cue" ? `Cue ${event.cueId}` : type === "stack" ? `Stack ${event.stackId}` : type === "chase" ? `Chase ${event.chaseId}` : type === "hit" ? `Hit ${event.hitId}` : type;
    this.triggeredEventLabel = `${source} · ${event.label || target}${event.sequenceName ? ` · ${event.sequenceName}` : ""}`;
    this.updateDisplays();
    try {
      if (type === "cue") {
        const result = await this.api("/timecode/events/trigger", { method: "POST", body: { type, cueId: event.cueId, eventId: event.id, durationMs: event.durationMs, label: event.label } });
        this.notify(`${source}: ran cue ${event.cueId}${event.sequenceName ? ` · ${event.sequenceName}` : ""}.`, "success");
        return result;
      }
      if (type === "stack") return await this.playCueStackTimeline(event.stackId);
      return await this.api("/timecode/events/trigger", { method: "POST", body: {
        type, eventId: event.id, chaseId: event.chaseId, hitId: event.hitId, durationMs: event.durationMs,
        ids: event.ids, state: event.state, label: event.label,
      } });
    } catch (error) { this.handleError(error); }
  }

  triggerScheduledAtFrame(frame, source) {
    this.scheduledEvents().filter((event) => Math.abs(event.frame - frame) < 0.51)
      .forEach((event) => { void this.triggerTimelineEvent(event, source); });
  }

  wrapFrame(frame) {
    const dayFrames = this.core.framesPerDay(this.program.frameRate);
    return ((Number(frame) % dayFrames) + dayFrames) % dayFrames;
  }

  scheduledEvents() {
    const sequences = new Map(this.program.sequences.map((sequence) => [sequence.id, sequence]));
    const dayFrames = this.core.framesPerDay(this.program.frameRate);
    const current = this.currentFrame;
    const events = [];
    const stackMap = new Map(this.getStacks().map((stack) => [stack.id, stack]));
    const addStackEvents = (stackId, startFrame, parentId, sequenceId, sequenceName, depth = 0, ancestors = new Set()) => {
      if (depth >= 16 || ancestors.has(stackId)) return;
      const stack = stackMap.get(stackId);
      if (!stack) return;
      const chain = new Set(ancestors);
      chain.add(stackId);
      const stackEvents = stack.timelineEvents?.length
        ? stack.timelineEvents
        : (stack.cueOrder || []).map((cueId, index) => ({ id: `${stack.id}-cue-${index}`, type: "cue", cueId, frame: 0, timeMs: index * 1_000 }));
      const lastEventMs = Math.max(0, ...stackEvents.map((event) => Number(event.timeMs) || this.frameToMilliseconds(event.frame)));
      const durationMs = Math.max(1_000, Number(stack.timelineDurationMs) || 0, lastEventMs + 1_000);
      const durationFrames = this.millisecondsToFrame(durationMs);
      const cycles = stack.loop ? (stack.loopCount ? Math.min(stack.loopCount, 1_000) : Number.POSITIVE_INFINITY) : 1;
      let relative = (current - startFrame + dayFrames) % dayFrames;
      if (relative > dayFrames / 2) relative -= dayFrames;
      const currentCycle = Math.max(0, Math.floor(relative / Math.max(1, durationFrames)));
      const firstCycle = currentCycle;
      const lastCycle = Number.isFinite(cycles) ? Math.min(cycles - 1, firstCycle + 3) : firstCycle + 3;
      for (let loopIndex = firstCycle; loopIndex <= lastCycle; loopIndex += 1) {
        for (const stackEvent of stackEvents) {
          const offset = this.millisecondsToFrame(Number(stackEvent.timeMs) || this.frameToMilliseconds(stackEvent.frame));
          const frameAt = this.wrapFrame(startFrame + loopIndex * durationFrames + offset);
          const scheduled = {
            ...structuredClone(stackEvent),
            id: `${parentId}:${stack.id}:${loopIndex}:${stackEvent.id}`,
            type: stackEvent.type || "cue",
            frame: frameAt,
            sequenceId,
            sequenceName: `${sequenceName} · ${stack.name}`,
            loopIndex,
          };
          if (scheduled.type === "stack") addStackEvents(scheduled.stackId, frameAt, scheduled.id, sequenceId, scheduled.sequenceName, depth + 1, chain);
          else events.push(scheduled);
        }
      }
      if (Number.isFinite(cycles) && stack.followStackId) {
        const followFrame = this.wrapFrame(startFrame + durationFrames * cycles);
        addStackEvents(stack.followStackId, followFrame, `${parentId}:${stack.id}:follow`, sequenceId, `${sequenceName} · ${stack.name}`, depth + 1, chain);
      }
    };
    this.program.segments.forEach((segment) => {
      const sequence = sequences.get(segment.sequenceId);
      if (!sequence) return;
      const manualAnchor = this.manuallyTriggeredSequenceIds.get(segment.id);
      const restartAnchor = this.restartAnchor?.segmentId === segment.id ? this.restartAnchor.frame : this.restartAnchor?.sequenceId === sequence.id && !this.restartAnchor.segmentId ? this.restartAnchor.frame : null;
      const manual = (segment.triggerMode || sequence.triggerMode || "automatic") === "manual" && manualAnchor === undefined && restartAnchor === null;
      if (manual) return;
      const baseStart = manualAnchor ?? restartAnchor ?? this.segmentStartFrame(segment);
      const durationFrames = sequence.durationMs ? this.millisecondsToFrame(sequence.durationMs)
        : Number.isFinite(sequence.endFrame) ? sequence.endFrame
          : Math.max(this.framesPerSecond, ...sequence.events.map((event) => this.eventFrame(event) + this.framesPerSecond));
      const shouldLoop = sequence.loop === true || Number(segment.loopCount) > 1 || Number(sequence.loopCount) > 1;
      const configuredLoops = Number(segment.loopCount ?? sequence.loopCount ?? 0);
      const loops = shouldLoop ? (configuredLoops > 0 ? Math.min(configuredLoops, 1_000) : Number.POSITIVE_INFINITY) : 1;
      let firstLoop = 0;
      if (shouldLoop && durationFrames > 0) {
        const relative = (current - baseStart + dayFrames) % dayFrames;
        firstLoop = Math.max(0, Math.floor(relative / durationFrames) - 1);
      }
      const lastLoop = shouldLoop ? (Number.isFinite(loops) ? Math.min(loops - 1, firstLoop + 3) : firstLoop + 3) : 0;
      for (let loopIndex = firstLoop; loopIndex <= lastLoop; loopIndex += 1) {
        for (const event of sequence.events) {
          const eventOffset = this.eventFrame(event) + loopIndex * durationFrames;
          if (sequence.durationMs && eventOffset > durationFrames) continue;
          const frameAt = (baseStart + eventOffset) % dayFrames;
          const parentId = `${segment.id}:${loopIndex}:${event.id}`;
          if ((event.type || "cue") === "stack") addStackEvents(event.stackId, frameAt, parentId, sequence.id, sequence.name);
          else events.push({ ...event, id: parentId, sequenceId: sequence.id, sequenceName: sequence.name, frame: frameAt, loopIndex });
        }
      }
    });
    return events.sort((left, right) => left.frame - right.frame);
  }

  refreshCueOptions() {
    this.renderCueOptions();
    this.renderChaseHitEditors();
    this.renderSequenceEvents();
    this.renderProjectTimeline();
    this.renderStackTimeline(this.getActiveStackId());
    this.updateStackRecordingControls();
  }

  render() {
    $("#timecode-frame-rate").value = this.program.frameRate;
    this.renderSequenceOptions();
    this.renderCueOptions();
    this.renderChaseHitEditors();
    this.renderSequenceEvents();
    this.renderProjectTimeline();
    this.updateProgramSettingsControls();
    this.updateEventTypeControls();
    this.renderStackTimeline(this.getActiveStackId());
    this.updateStackRecordingControls();
    this.updateDisplays();
  }

  renderSequenceOptions() {
    const editor = $("#timecode-sequence-select");
    const project = $("#timecode-segment-sequence");
    const templateSelect = $("#timecode-show-template");
    const activeId = this.sequence?.id || this.activeSequenceId;
    editor.replaceChildren(...this.program.sequences.map((sequence) => option(sequence.id, sequence.name)));
    project.replaceChildren(...this.program.sequences.map((sequence) => option(sequence.id, sequence.name)));
    if (this.program.sequences.length) {
      editor.value = this.program.sequences.some((sequence) => sequence.id === activeId) ? activeId : this.program.sequences[0].id;
      if (!this.activeSequenceId || !this.program.sequences.some((sequence) => sequence.id === this.activeSequenceId)) this.activeSequenceId = editor.value;
      project.value = this.program.sequences.some((sequence) => sequence.id === activeId) ? activeId : this.program.sequences[0].id;
    }
    editor.disabled = !this.program.sequences.length;
    project.disabled = !this.program.sequences.length;
    const templates = this.program.templates ?? [];
    const previousTemplateId = templateSelect.value;
    templateSelect.replaceChildren(new Option(templates.length ? "Choose template" : "No templates", ""), ...templates.map((template) => option(template.id, template.name)));
    templateSelect.value = templates.some((template) => template.id === previousTemplateId) ? previousTemplateId : "";
    templateSelect.disabled = !templates.length;
    const showStackSelect = $("#timecode-show-stacks");
    const selectedStackIds = new Set(this.sequence?.stackIds ?? []);
    showStackSelect.replaceChildren(...this.getStacks().map((stack) => option(stack.id, stack.name)));
    Array.from(showStackSelect.options).forEach((stackOption) => { stackOption.selected = selectedStackIds.has(stackOption.value); });
    showStackSelect.disabled = !this.sequence;
    $("#timecode-save-show-stacks").disabled = !this.sequence;
    $("#timecode-save-template").disabled = !this.sequence;
    $("#timecode-load-template").disabled = !templates.length;
    $("#timecode-export-show").disabled = !this.sequence;
    $("#timecode-sequence-duplicate").disabled = !this.sequence;
    const list = $("#timecode-sequence-list");
    list.replaceChildren();
    this.program.sequences.forEach((sequence) => {
      const card = button("", "timecode-sequence-card" + (sequence.id === activeId ? " selected" : ""));
      card.dataset.sequenceId = sequence.id;
      card.dataset.contextResource = "sequence";
      card.dataset.resourceId = sequence.id;
      card.title = "Right-click to rename or delete this timeline";
      card.setAttribute("aria-pressed", String(sequence.id === activeId));
      const cueCount = sequence.events.length;
      card.append(element("strong", "", sequence.name), element("span", "", cueCount + (cueCount === 1 ? " cue" : " cues")));
      list.append(card);
    });
    $("#timecode-active-sequence").textContent = this.sequence ? "Editing · " + this.sequence.name : "Select a song timeline";
    $("#timecode-sequence-delete").disabled = !this.sequence;
    $("#timecode-set-zero").disabled = !this.sequence;
    $("#timecode-sequence-trigger-mode").value = this.sequence?.triggerMode || "manual";
    $("#timecode-sequence-loop").checked = this.sequence?.loop === true;
    $("#timecode-sequence-loop-count").value = String(this.sequence?.loopCount || 0);
    $("#timecode-sequence-duration-ms").value = String(this.sequence?.durationMs || 0);
    ["#timecode-sequence-trigger-mode", "#timecode-sequence-loop", "#timecode-sequence-loop-count", "#timecode-sequence-duration-ms"].forEach((selector) => { $(selector).disabled = !this.sequence; });
    this.renderProjectSequenceCards();
  }

  updateProgramSettingsControls() {
    $("#timecode-display-mode").value = this.program.displayMode || "timecode";
    $("#timecode-snap-mode").value = this.program.snapMode || "off";
    $("#timecode-grid-ms").value = String(this.program.gridMs || 100);
    $("#timecode-bpm").value = String(this.program.bpm || 120);
    $("#timecode-beats-per-bar").value = String(this.program.beatsPerBar || 4);
    $("#timecode-seek-behavior").value = this.program.seekBehavior || "reconstruct-state";
    $("#timecode-loss-behavior").value = this.program.timecodeLossBehavior || "hold";
    $("#timecode-offset-frames").value = String(this.program.timecodeOffsetFrames || 0);
    $("#timecode-auto-start").checked = this.program.autoStart === true;
    $("#timecode-project-zoom").value = String(this.projectZoom);
    $("#timecode-song-zoom").value = String(this.songZoom);
  }

  renderProjectSequenceCards() {
    const root = $("#timecode-project-sequence-list");
    const selectedId = $("#timecode-segment-sequence").value;
    root.replaceChildren();
    this.program.sequences.forEach((sequence) => {
      const placements = this.program.segments.filter((segment) => segment.sequenceId === sequence.id).length;
      const card = button("", "timecode-sequence-card" + (sequence.id === selectedId ? " selected" : ""));
      card.dataset.sequenceId = sequence.id;
      card.dataset.contextResource = "sequence";
      card.dataset.resourceId = sequence.id;
      card.title = "Right-click to rename or delete this timeline";
      card.setAttribute("aria-pressed", String(sequence.id === selectedId));
      card.draggable = true;
      card.addEventListener("dragstart", (event) => {
        event.dataTransfer?.setData("application/x-webglow-sequence", sequence.id);
        event.dataTransfer?.setData("text/plain", sequence.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
      });
      card.append(element("strong", "", sequence.name), element("span", "", placements + (placements === 1 ? " show placement" : " show placements")));
      root.append(card);
    });
  }

  renderCueOptions() {
    const stacks = this.getStacks();
    const stackSelect = $("#timecode-event-stack");
    const priorStackId = this.selectedCueStackId || stackSelect.value;
    stackSelect.replaceChildren(...stacks.map((stack) => option(stack.id, stack.name)));
    this.selectedCueStackId = stacks.some((stack) => stack.id === priorStackId) ? priorStackId : stacks[0]?.id || null;
    stackSelect.value = this.selectedCueStackId || "";
    stackSelect.disabled = stacks.length === 0;
    const cues = this.getScenes().filter((scene) => scene.stackId === this.selectedCueStackId);
    const select = $("#timecode-event-cue");
    const previous = select.value;
    select.replaceChildren(...cues.map((scene) => option(scene.id, `${scene.id} · ${scene.name}`)));
    if (cues.some((scene) => scene.id === previous)) select.value = previous;
    select.disabled = cues.length === 0;
    const chaseSelect = $("#timecode-event-chase");
    const previousChase = chaseSelect.value;
    chaseSelect.replaceChildren(...(this.program.chases ?? []).map((chase) => option(chase.id, chase.name)));
    if ((this.program.chases ?? []).some((chase) => chase.id === previousChase)) chaseSelect.value = previousChase;
    chaseSelect.disabled = !(this.program.chases ?? []).length;
    const hitSelect = $("#timecode-event-hit");
    const previousHit = hitSelect.value;
    hitSelect.replaceChildren(...(this.program.hits ?? []).map((hit) => option(hit.id, hit.name)));
    if ((this.program.hits ?? []).some((hit) => hit.id === previousHit)) hitSelect.value = previousHit;
    hitSelect.disabled = !(this.program.hits ?? []).length;
    const macroSelect = $("#timecode-event-macro");
    const previousMacro = macroSelect.value;
    macroSelect.replaceChildren(...(this.program.macros ?? []).map((macro) => option(macro.id, macro.name)));
    if ((this.program.macros ?? []).some((macro) => macro.id === previousMacro)) macroSelect.value = previousMacro;
    macroSelect.disabled = !(this.program.macros ?? []).length;
    this.updateEventTypeControls();
  }

  updateEventTypeControls() {
    const type = $("#timecode-event-type")?.value || "cue";
    const cue = $("#timecode-cue-field");
    const stack = $("#timecode-event-stack");
    const chase = $("#timecode-chase-field");
    const hit = $("#timecode-hit-field");
    const macro = $("#timecode-macro-field");
    if (!cue || !stack || !chase || !hit || !macro) return;
    cue.hidden = type !== "cue";
    stack.closest("label").hidden = type !== "stack" && type !== "cue";
    chase.hidden = type !== "chase";
    hit.hidden = type !== "hit";
    macro.hidden = type !== "snapshot";
    $("#timecode-event-cue").required = type === "cue";
    stack.required = type === "stack" || type === "cue";
    $("#timecode-event-chase").required = type === "chase";
    $("#timecode-event-hit").required = type === "hit";
    $("#timecode-event-macro").required = type === "snapshot";
    $("#timecode-event-duration").disabled = type === "blackout";
  }

  eventDisplayLabel(event) {
    if (event.label) return event.label;
    const type = event.type || "cue";
    if (type === "cue") {
      const cue = this.getScenes().find((candidate) => candidate.id === event.cueId);
      return cue ? `${cue.id} · ${cue.name}` : `Cue ${event.cueId || "?"}`;
    }
    if (type === "stack") return `Stack · ${this.getStacks().find((stack) => stack.id === event.stackId)?.name || event.stackId || "?"}`;
    if (type === "chase") return `Chase · ${(this.program.chases || []).find((chase) => chase.id === event.chaseId)?.name || event.chaseId || "?"}`;
    if (type === "hit") return `Hit · ${(this.program.hits || []).find((hit) => hit.id === event.hitId)?.name || event.hitId || "?"}`;
    if (type === "snapshot") return `Output snapshot · ${Array.isArray(event.ids) ? event.ids.length + " fixtures" : event.ids || "fixtures"}`;
    return type === "blackout" ? "Blackout" : "Flash";
  }

  renderChaseHitEditors() {
    if (!$("#chase-form") || !$("#hit-form") || !$("#macro-form")) return;
    const groups = this.getFixtureGroups();
    const groupSelect = $("#chase-group");
    const previousGroup = groupSelect.value;
    groupSelect.replaceChildren(...groups.map((group) => option(group.id, group.name)));
    if (groups.some((group) => group.id === previousGroup)) groupSelect.value = previousGroup;
    const macroGroupSelect = $("#macro-group");
    const previousMacroGroup = macroGroupSelect.value;
    macroGroupSelect.replaceChildren(...groups.map((group) => option(group.id, group.name)));
    if (groups.some((group) => group.id === previousMacroGroup)) macroGroupSelect.value = previousMacroGroup;
    $("#chase-add-step").disabled = (this.chaseSteps || []).length >= 256;
    if (!this.chaseSteps.length && !this.editingChaseId) this.chaseSteps = [this.makeChaseStep()];
    this.renderChaseSteps();
    this.updateChaseTargetControls();
    const cueSelect = $("#hit-from-cue");
    const previousCue = cueSelect.value;
    cueSelect.replaceChildren(new Option("Current programmer output", ""), ...this.getScenes().map((scene) => option(scene.id, `${scene.id} · ${scene.name}`)));
    if (this.getScenes().some((scene) => scene.id === previousCue)) cueSelect.value = previousCue;
    this.updateHitTargetControls();
    this.updateMacroTargetControls();
    this.renderChaseList();
    this.renderHitList();
    this.renderMacroList();
  }

  updateChaseTargetControls() {
    const mode = $("#chase-target-mode").value;
    $("#chase-group-field").hidden = mode !== "group";
    const order = $("#chase-fixture-order");
    if (mode === "selected" && !order.value) order.placeholder = this.getSelectedFixtureIds().join(", ") || "Select fixtures in Program";
    if (mode === "group") $("#chase-group").disabled = !this.getFixtureGroups().length;
  }

  updateHitTargetControls() {
    const mode = $("#hit-target-mode").value;
    $("#hit-from-cue").disabled = mode !== "cue" && !$("#hit-from-cue").value;
    const capabilities = mode === "selected" && this.editingHitId
      ? this.getHitTargetCapabilities("hit", this.editingHitId) || {}
      : this.getHitTargetCapabilities(mode, $("#hit-from-cue").value) || {};
    const includeColor = $("#hit-include-color");
    if (!capabilities.color) includeColor.checked = false;
    includeColor.closest("label").hidden = !capabilities.color;
    $("#hit-color-field").hidden = !capabilities.color || !includeColor.checked;
    $("#hit-effect-fields").hidden = !capabilities.effects;
    const hasColorLook = capabilities.color && includeColor.checked;
    let selectedPatternUnavailable = false;
    document.querySelectorAll("#hit-pattern [data-requires-color]").forEach((option) => {
      option.disabled = !hasColorLook;
      if (option.selected && option.disabled) selectedPatternUnavailable = true;
    });
    if (selectedPatternUnavailable) $("#hit-pattern").value = "solid";
  }

  makeChaseStep(programmer = this.getProgrammer()) {
    const state = programmer || {};
    return {
      id: crypto.randomUUID(),
      state: {
        on: true,
        brightness: Number(state.brightness ?? 100),
        color: state.color || "#FFFFFF",
        pattern: state.pattern || "solid",
        speed: Number(state.speed ?? 50),
        fadeMs: Number(state.fadeMs ?? 250),
      },
      durationMs: 500,
      transitionMs: Number(state.fadeMs ?? 250),
    };
  }

  addChaseStep() {
    if (this.chaseSteps.length >= 256) { this.notify("A chase can contain up to 256 steps.", "error"); return; }
    this.chaseSteps.push(this.makeChaseStep());
    this.renderChaseSteps();
  }

  renderChaseSteps() {
    const root = $("#chase-steps");
    root.replaceChildren();
    this.chaseSteps.forEach((step, index) => {
      const row = element("article", "chase-step-row");
      row.dataset.stepIndex = String(index);
      row.draggable = true;
      row.addEventListener("dragstart", (event) => { event.dataTransfer?.setData("application/x-webglow-chase-step", String(index)); });
      row.addEventListener("dragover", (event) => { if (event.dataTransfer?.types.includes("application/x-webglow-chase-step")) event.preventDefault(); });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const source = Number(event.dataTransfer?.getData("application/x-webglow-chase-step"));
        if (!Number.isInteger(source) || source === index || !this.chaseSteps[source]) return;
        const [moved] = this.chaseSteps.splice(source, 1);
        this.chaseSteps.splice(index, 0, moved);
        this.renderChaseSteps();
      });
      const color = document.createElement("input"); color.type = "color"; color.value = step.state.color || "#FFFFFF"; color.dataset.stepField = "color"; color.dataset.stepIndex = String(index); color.setAttribute("aria-label", `Step ${index + 1} color`);
      const brightness = document.createElement("input"); brightness.type = "number"; brightness.min = "0"; brightness.max = "100"; brightness.value = String(step.state.brightness ?? 100); brightness.dataset.stepField = "brightness"; brightness.dataset.stepIndex = String(index); brightness.setAttribute("aria-label", `Step ${index + 1} intensity`);
      const pattern = document.createElement("select"); pattern.dataset.stepField = "pattern"; pattern.dataset.stepIndex = String(index); pattern.setAttribute("aria-label", `Step ${index + 1} pattern`);
      pattern.replaceChildren(...["solid", "pulse", "strobe", "breathe", "chase", "rainbow", "twinkle", "ramp-up", "ramp-down"].map((value) => option(value, value)));
      pattern.value = step.state.pattern || "solid";
      const speed = document.createElement("input"); speed.type = "number"; speed.min = "0"; speed.max = "100"; speed.value = String(step.state.speed ?? 50); speed.dataset.stepField = "speed"; speed.dataset.stepIndex = String(index); speed.setAttribute("aria-label", `Step ${index + 1} speed`);
      const duration = document.createElement("input"); duration.type = "number"; duration.min = "50"; duration.max = "60000"; duration.value = String(step.durationMs ?? 500); duration.dataset.stepField = "durationMs"; duration.dataset.stepIndex = String(index); duration.setAttribute("aria-label", `Step ${index + 1} duration in milliseconds`);
      const fade = document.createElement("input"); fade.type = "number"; fade.min = "0"; fade.max = "60000"; fade.value = String(step.transitionMs ?? step.state.fadeMs ?? 0); fade.dataset.stepField = "transitionMs"; fade.dataset.stepIndex = String(index); fade.setAttribute("aria-label", `Step ${index + 1} transition milliseconds`);
      const moveUp = button("↑", "console-button subtle-button"); moveUp.dataset.stepAction = "up"; moveUp.dataset.stepIndex = String(index); moveUp.disabled = index === 0;
      const moveDown = button("↓", "console-button subtle-button"); moveDown.dataset.stepAction = "down"; moveDown.dataset.stepIndex = String(index); moveDown.disabled = index === this.chaseSteps.length - 1;
      const remove = button("×", "console-button danger-button"); remove.dataset.stepAction = "remove"; remove.dataset.stepIndex = String(index); remove.disabled = this.chaseSteps.length <= 1;
      row.append(element("strong", "", `Step ${index + 1}`), color, brightness, pattern, speed, duration, fade, moveUp, moveDown, remove);
      root.append(row);
    });
  }

  handleChaseStepAction(event) {
    const control = event.target.closest("[data-step-action]");
    if (!control) return;
    const index = Number(control.dataset.stepIndex);
    if (control.dataset.stepAction === "remove") this.chaseSteps.splice(index, 1);
    else {
      const next = index + (control.dataset.stepAction === "up" ? -1 : 1);
      if (next < 0 || next >= this.chaseSteps.length) return;
      [this.chaseSteps[index], this.chaseSteps[next]] = [this.chaseSteps[next], this.chaseSteps[index]];
    }
    this.renderChaseSteps();
  }

  handleChaseStepChange(event) {
    const control = event.target.closest("[data-step-field]");
    if (!control) return;
    const step = this.chaseSteps[Number(control.dataset.stepIndex)];
    if (!step) return;
    const field = control.dataset.stepField;
    const value = field === "color" || field === "pattern" ? control.value : Number(control.value);
    if (field === "durationMs") step.durationMs = value;
    else if (field === "transitionMs") step.transitionMs = value;
    else step.state[field] = value;
  }

  async saveChase() {
    const targetMode = $("#chase-target-mode").value;
    const selected = this.getSelectedFixtureIds();
    let fixtureIds = targetMode === "all" ? "all" : selected;
    let fixtureGroupId;
    if (targetMode === "selected" && !selected.length) { this.notify("Select fixtures in Program before saving a selected-fixture chase.", "error"); return; }
    if (targetMode === "group") {
      const group = this.getFixtureGroups().find((candidate) => candidate.id === $("#chase-group").value);
      if (!group?.fixtureIds.length) { this.notify("Choose a fixture group with at least one fixture.", "error"); return; }
      fixtureGroupId = group.id;
      fixtureIds = group.fixtureIds;
    }
    if (!this.chaseSteps.length) { this.notify("A chase needs at least one step.", "error"); return; }
    const orderText = $("#chase-fixture-order").value.trim();
    const fixtureOrder = orderText ? orderText.split(",").map((id) => id.trim()).filter(Boolean) : (fixtureIds === "all" ? undefined : [...fixtureIds]);
    const body = {
      name: $("#chase-name").value.trim(),
      fixtureIds,
      ...(fixtureGroupId ? { fixtureGroupId } : {}),
      ...(fixtureOrder?.length ? { fixtureOrder } : {}),
      steps: this.chaseSteps.map((step) => ({ ...structuredClone(step), state: { ...step.state, on: true } })),
      direction: $("#chase-direction").value,
      bpm: Math.max(20, Math.min(300, Number($("#chase-bpm").value) || 120)),
      rateMultiplier: Math.max(0.1, Math.min(8, Number($("#chase-rate").value) || 1)),
      repetitions: Math.max(1, Math.min(1_000, Math.floor(Number($("#chase-repetitions").value) || 1))),
      infinite: $("#chase-infinite").checked,
      width: Math.max(1, Math.min(512, Math.floor(Number($("#chase-width").value) || 1))),
      phase: Math.max(0, Math.min(1, Number($("#chase-phase").value) || 0)),
    };
    try {
      let chase;
      if (this.editingChaseId) {
        const result = await this.api(`/chases/${encodeURIComponent(this.editingChaseId)}`, { method: "PATCH", body });
        chase = result.chase;
        this.program.chases = (this.program.chases || []).map((item) => item.id === chase.id ? chase : item);
      } else {
        const result = await this.api("/chases", { method: "POST", body: { id: crypto.randomUUID(), ...body } });
        chase = result.chase;
        this.program.chases = [...(this.program.chases || []), chase];
      }
      this.resetChaseEditor();
      this.renderChaseHitEditors();
      this.renderCueOptions();
      this.notify(`Chase “${chase.name}” saved.`, "success");
    } catch (error) { this.handleError(error); }
  }

  resetChaseEditor() {
    this.editingChaseId = null;
    this.chaseSteps = [this.makeChaseStep()];
    $("#chase-id").value = "";
    $("#chase-name").value = "";
    $("#chase-target-mode").value = "selected";
    $("#chase-fixture-order").value = "";
    $("#chase-direction").value = "forward";
    $("#chase-bpm").value = "120";
    $("#chase-rate").value = "1";
    $("#chase-repetitions").value = "1";
    $("#chase-infinite").checked = false;
    $("#chase-width").value = "1";
    $("#chase-phase").value = "0";
    $("#chase-cancel-edit").hidden = true;
    this.renderChaseSteps();
    this.updateChaseTargetControls();
  }

  editChase(chase) {
    this.editingChaseId = chase.id;
    $("#chase-id").value = chase.id;
    $("#chase-name").value = chase.name;
    $("#chase-target-mode").value = chase.fixtureGroupId ? "group" : chase.fixtureIds === "all" ? "all" : "selected";
    $("#chase-group").value = chase.fixtureGroupId || "";
    $("#chase-fixture-order").value = (chase.fixtureOrder || (chase.fixtureIds === "all" ? [] : chase.fixtureIds)).join(", ");
    $("#chase-direction").value = chase.direction;
    $("#chase-bpm").value = String(chase.bpm || this.program.bpm || 120);
    $("#chase-rate").value = String(chase.rateMultiplier || 1);
    $("#chase-repetitions").value = String(chase.repetitions || 1);
    $("#chase-infinite").checked = Boolean(chase.infinite);
    $("#chase-width").value = String(chase.width || 1);
    $("#chase-phase").value = String(chase.phase || 0);
    this.chaseSteps = structuredClone(chase.steps || []);
    $("#chase-cancel-edit").hidden = false;
    this.renderChaseSteps();
    this.updateChaseTargetControls();
  }

  renderChaseList() {
    const root = $("#chase-list");
    root.replaceChildren();
    (this.program.chases || []).forEach((chase) => {
      const row = element("article", "effect-list-row");
      row.dataset.contextResource = "chase";
      row.dataset.resourceId = chase.id;
      row.title = "Right-click to show API calls, rename, or delete this chase";
      row.draggable = true;
      row.addEventListener("dragstart", (event) => {
        if (event.target.closest(".api-call-control")) { event.preventDefault(); return; }
        event.dataTransfer?.setData("application/x-webglow-chase", chase.id);
        event.dataTransfer?.setData("text/plain", chase.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
      });
      const details = element("div", "effect-list-details");
      details.append(element("strong", "", chase.name), element("span", "", `${chase.steps.length} steps · ${chase.direction} · ${chase.infinite ? "looping" : `${chase.repetitions} reps`}`));
      const controls = element("div", "effect-list-controls");
      const actions = [["go", "Go"], ["pause", "Pause"], ["stop", "Stop"], ["reverse", "Reverse"], ["previous", "Prev"], ["next", "Next"], ["speed-up", "Speed +"], ["slow-down", "Speed −"], ["tap", "Tap BPM"], ["flash", "Flash"], ["release", "Release"], ["edit", "Edit"], ["delete", "Delete"]];
      actions.forEach(([action, label]) => {
        const control = button(label, action === "delete" ? "console-button danger-button" : "console-button subtle-button");
        control.dataset.chaseId = chase.id;
        control.dataset.chaseAction = action;
        if (action === "delete") { control.hidden = true; control.dataset.contextDelete = "true"; }
        controls.append(control);
      });
      const chaseControlPath = "/chases/" + encodeURIComponent(chase.id) + "/control";
      const apiControl = window.webglowApiCallControl?.("Chase · " + chase.name, "POST", chaseControlPath, { action: "go" }, [
        { label: "Pause", method: "POST", path: chaseControlPath, body: { action: "pause" } },
        { label: "Stop", method: "POST", path: chaseControlPath, body: { action: "stop" } },
        { label: "Reverse", method: "POST", path: chaseControlPath, body: { action: "reverse" } },
        { label: "Previous step", method: "POST", path: chaseControlPath, body: { action: "previous" } },
        { label: "Next step", method: "POST", path: chaseControlPath, body: { action: "next" } },
        { label: "Release fixtures", method: "POST", path: chaseControlPath, body: { action: "release" } },
      ]);
      if (apiControl) controls.append(apiControl);
      row.append(details, controls);
      root.append(row);
    });
    if (!(this.program.chases || []).length) root.append(element("p", "console-empty", "Create a chase from one or more timed fixture steps."));
  }

  async handleChaseAction(event) {
    const control = event.target.closest("[data-chase-action]");
    if (!control) return;
    const { chaseId, chaseAction: action } = control.dataset;
    const chase = (this.program.chases || []).find((item) => item.id === chaseId);
    if (!chase) return;
    if (action === "edit") { this.editChase(chase); return; }
    if (action === "delete") {
      if (!window.confirm(`Delete chase “${chase.name}” and remove its timeline references?`)) return;
      try {
        await this.api(`/chases/${encodeURIComponent(chaseId)}`, { method: "DELETE" });
        const latest = await this.api("/timecode/program");
        this.program = latest.program;
        this.render();
        this.notify("Chase deleted.", "success");
      } catch (error) { this.handleError(error); }
      return;
    }
    const recordPosition = action === "go" && this.shouldRecordLiveCue() ? this.getLiveRecordPosition() : null;
    const stackRecordPosition = action === "go" ? this.getStackRecordPosition() : null;
    try {
      const result = await this.api(`/chases/${encodeURIComponent(chaseId)}/control`, { method: "POST", body: { action } });
      if (action === "go") await this.recordManualTimecodeEvent("chase", { chaseId }, recordPosition, 0, `Chase · ${chase.name}`, stackRecordPosition);
      this.notify(`${chase.name} · ${result.playback}.`, "success");
    } catch (error) { this.handleError(error); }
  }

  loadHitFromCue(cueId) {
    if (!cueId) {
      this.loadHitFromProgrammer();
      return;
    }
    const cue = this.getScenes().find((scene) => scene.id === cueId);
    if (!cue) return;
    this.hitSourceAttributes = null;
    this.captureHitSourceState(cue.state || {});
    $("#hit-target-mode").value = "cue";
    this.fillHitLookControls(this.hitSourceState, Object.prototype.hasOwnProperty.call(cue.state || {}, "color") || Array.isArray(cue.state?.colors));
    this.updateHitTargetControls();
  }

  captureHitSourceState(source = {}) {
    const fields = ["on", "brightness", "color", "colors", "colorTransition", "colorTransitions", "colorStepMs", "pattern", "speed", "mediaUrl", "mediaKind", "mediaOpacity", "layers"];
    this.hitSourceState = Object.fromEntries(fields
      .filter((field) => Object.prototype.hasOwnProperty.call(source, field))
      .map((field) => [field, structuredClone(source[field])]));
  }

  fillHitLookControls(source = {}, includeColor = false) {
    $("#hit-color").value = source.color || "#FFFFFF";
    $("#hit-brightness").value = String(source.brightness ?? 100);
    $("#hit-pattern").value = source.pattern || "solid";
    $("#hit-speed").value = String(source.speed ?? 50);
    $("#hit-include-color").checked = includeColor;
    this.updateHitTargetControls();
  }

  loadHitFromProgrammer() {
    $("#hit-from-cue").value = "";
    if ($("#hit-target-mode").value === "cue") $("#hit-target-mode").value = "selected";
    const programmer = this.getProgrammer() || {};
    this.hitSourceAttributes = Array.isArray(programmer.attributes) ? [...programmer.attributes] : [];
    this.captureHitSourceState(programmer);
    const colorWasProgrammed = this.hitSourceAttributes.includes("colour") || (typeof programmer.color === "string" && programmer.color.toUpperCase() !== "#FFFFFF");
    this.fillHitLookControls(this.hitSourceState, colorWasProgrammed);
    this.updateHitTargetControls();
  }

  async saveHit() {
    const targetMode = $("#hit-target-mode").value;
    const selectedSourceCue = this.getScenes().find((cue) => cue.id === $("#hit-from-cue").value);
    const sourceCue = targetMode === "cue" ? selectedSourceCue : null;
    const selected = this.getSelectedFixtureIds();
    const editingHit = this.editingHitId ? (this.program.hits || []).find((hit) => hit.id === this.editingHitId) : null;
    let ids;
    let guestTarget;
    if (editingHit && !this.hitTargetModeChanged) {
      ids = structuredClone(editingHit.ids);
      guestTarget = editingHit.guestTarget;
    } else if (targetMode === "all") ids = "all";
    else if (targetMode === "fixtures") ids = "fixtures";
    else if (targetMode === "guests") ids = "guests";
    else if (targetMode === "selected-guests") {
      ids = this.getSelectedPhysicalFixtureIds();
      guestTarget = "all";
    }
    else if (targetMode === "cue") {
      if (!sourceCue) { this.notify("Choose a source cue for the hit targets.", "error"); return; }
      ids = sourceCue.ids;
    } else {
      const dynamicGuests = this.getDynamicGuestTarget();
      if (dynamicGuests) {
        const dynamicIds = new Set(dynamicGuests.guestIds || []);
        ids = selected.filter((id) => !dynamicIds.has(id));
        guestTarget = dynamicGuests.guestTarget;
      } else if (selected.length) ids = selected;
      else if (Array.isArray(editingHit?.ids)) {
        ids = [...editingHit.ids];
        guestTarget = editingHit.guestTarget;
      } else { this.notify("Select fixtures or a scalable phone group in Program before saving a selected-fixture hit.", "error"); return; }
    }
    const capabilities = editingHit && !this.hitTargetModeChanged
      ? this.getHitTargetCapabilities("hit", editingHit.id) || {}
      : this.getHitTargetCapabilities(targetMode, sourceCue?.id) || {};
    const programmer = this.hitSourceState || this.getProgrammer() || {};
    const explicitlyProgrammedColor = !this.hitSourceState && (programmer.attributes?.includes("colour") || (typeof programmer.color === "string" && programmer.color.toUpperCase() !== "#FFFFFF"));
    const includeColor = ($("#hit-include-color").checked || explicitlyProgrammedColor) && capabilities.color === true;
    const stateFields = [
      ...(includeColor ? ["colors", "colorTransition", "colorTransitions", "colorStepMs"] : []),
      ...(capabilities.effects ? ["mediaUrl", "mediaKind", "mediaOpacity", "layers"] : []),
    ];
    const state = Object.fromEntries(stateFields
      .filter((field) => Object.prototype.hasOwnProperty.call(programmer, field))
      .map((field) => [field, structuredClone(programmer[field])]));
    state.on = true;
    state.fadeMs = Math.max(0, Math.min(60_000, Number($("#hit-fade").value) || 0));
    if (capabilities.intensity !== false) state.brightness = Math.max(0, Math.min(100, Number($("#hit-brightness").value) || 0));
    if (includeColor) state.color = explicitlyProgrammedColor && !$("#hit-include-color").checked ? programmer.color : $("#hit-color").value;
    if (capabilities.effects) {
      const chosenPattern = $("#hit-pattern").value;
      const needsColor = $("#hit-pattern").selectedOptions[0]?.dataset.requiresColor === "true";
      state.pattern = needsColor && !includeColor ? "solid" : chosenPattern;
      state.speed = Math.max(0, Math.min(100, Number($("#hit-speed").value) || 0));
    }
    const sweepInMs = Math.max(0, Math.min(60_000, Number($("#hit-sweep-in-ms").value) || 0));
    const sweepOutMs = Math.max(0, Math.min(60_000, Number($("#hit-sweep-out-ms").value) || 0));
    const body = {
      name: $("#hit-name").value.trim(),
      ...(targetMode === "cue" && sourceCue ? { sourceCueId: sourceCue.id, stackId: sourceCue.stackId } : editingHit && this.hitTargetModeChanged ? { sourceCueId: null, stackId: null } : {}),
      ids,
      ...(guestTarget === undefined ? {} : { guestTarget }),
      ...(editingHit && this.hitTargetModeChanged ? { guestTarget: guestTarget ?? null } : {}),
      colorEnabled: includeColor,
      state,
      durationMs: Math.max(1, Math.min(300_000, Number($("#hit-duration").value) || 1)),
      ...(this.editingHitId
        ? { sweepInMs: $("#hit-sweep-in-enabled").checked ? sweepInMs : null, sweepInDirection: $("#hit-sweep-in-enabled").checked ? $("#hit-sweep-in-direction").value : null }
        : $("#hit-sweep-in-enabled").checked ? { sweepInMs, sweepInDirection: $("#hit-sweep-in-direction").value } : {}),
      ...(this.editingHitId
        ? { sweepOutMs: $("#hit-sweep-out-enabled").checked ? sweepOutMs : null, sweepOutDirection: $("#hit-sweep-out-enabled").checked ? $("#hit-sweep-out-direction").value : null }
        : $("#hit-sweep-out-enabled").checked ? { sweepOutMs, sweepOutDirection: $("#hit-sweep-out-direction").value } : {}),
      retriggerPolicy: $("#hit-policy").value,
      ...(($("#hit-shortcut").value.trim()) ? { shortcut: $("#hit-shortcut").value.trim() } : this.editingHitId ? { shortcut: null } : {}),
      notes: $("#hit-notes").value.trim(),
      ...(editingHit && this.hitTargetModeChanged ? { excludedIds: [] } : {}),
    };
    try {
      let hit;
      if (this.editingHitId) {
        const result = await this.api(`/hits/${encodeURIComponent(this.editingHitId)}`, { method: "PATCH", body });
        hit = result.hit;
        this.program.hits = (this.program.hits || []).map((item) => item.id === hit.id ? hit : item);
      } else {
        const result = await this.api("/hits", { method: "POST", body: { id: crypto.randomUUID(), ...body } });
        hit = result.hit;
        this.program.hits = [...(this.program.hits || []), hit];
      }
      this.resetHitEditor();
      this.renderChaseHitEditors();
      this.renderCueOptions();
      this.notify(`Hit “${hit.name}” saved.`, "success");
    } catch (error) { this.handleError(error); }
  }

  async duplicateHit(hitId) {
    const hit = (this.program.hits || []).find((item) => item.id === hitId);
    if (!hit) return;
    const { id: _id, updatedAt: _updatedAt, ...copy } = structuredClone(hit);
    try {
      const result = await this.api("/hits", { method: "POST", body: { ...copy, id: crypto.randomUUID(), name: `${hit.name} copy` } });
      this.program.hits = [...(this.program.hits || []), result.hit];
      this.renderChaseHitEditors();
      this.renderCueOptions();
      this.notify(`Hit “${result.hit.name}” duplicated.`, "success");
    } catch (error) { this.handleError(error); }
  }

  async updateHitFromProgrammer(hitId, mode = "merge") {
    const hit = (this.program.hits || []).find((item) => item.id === hitId);
    if (!hit) return;
    const selected = this.getSelectedFixtureIds();
    if (mode === "remove") {
      if (!selected.length) { this.notify("Select fixtures or joined phones to remove from this hit.", "error"); return; }
      const selectedIds = new Set(selected);
      const existingExcluded = new Set(hit.excludedIds || []);
      let ids = hit.ids;
      let excludedIds = [...existingExcluded];
      if (typeof hit.ids === "string" || hit.guestTarget) {
        for (const id of selected) existingExcluded.add(id);
        excludedIds = [...existingExcluded];
        if (Array.isArray(hit.ids)) ids = hit.ids.filter((id) => !selectedIds.has(id));
      } else if (Array.isArray(hit.ids)) {
        ids = hit.ids.filter((id) => !selectedIds.has(id));
      }
      const dynamicTarget = typeof hit.ids === "string" || Boolean(hit.guestTarget);
      const removed = dynamicTarget
        ? selected.filter((id) => !hit.excludedIds?.includes(id)).length
        : Array.isArray(hit.ids) ? hit.ids.filter((id) => selectedIds.has(id)).length : 0;
      if (!removed && !dynamicTarget) {
        this.notify(`None of the selected fixtures or phones belong to “${hit.name}”.`, "error");
        return;
      }
      if (!Array.isArray(ids) || ids.length || hit.guestTarget) {
        try {
          const result = await this.api(`/hits/${encodeURIComponent(hitId)}`, { method: "PATCH", body: { ids, excludedIds } });
          this.program.hits = (this.program.hits || []).map((item) => item.id === hitId ? result.hit : item);
          this.renderChaseHitEditors();
          this.notify(`Removed selected fixture/phone target${removed === 1 ? "" : "s"} from “${hit.name}”.`, "success");
        } catch (error) { this.handleError(error); }
      } else {
        this.notify("A hit must keep at least one target. Add another target before removing its final fixture.", "error");
      }
      return;
    }

    const programmer = this.getProgrammer() || {};
    const capabilities = this.getHitTargetCapabilities("selected") || {};
    const attributes = Array.isArray(programmer.attributes) ? programmer.attributes : [];
    const state = { on: true, fadeMs: hit.state.fadeMs ?? 0 };
    if (attributes.includes("intensity") && capabilities.intensity !== false) state.brightness = Number(programmer.brightness ?? 100);
    if (attributes.includes("colour") && capabilities.color !== false) {
      state.color = programmer.color || "#FFFFFF";
      if (Array.isArray(programmer.colors) && programmer.colors.length >= 2) state.colors = structuredClone(programmer.colors);
      if (programmer.colorTransition) state.colorTransition = programmer.colorTransition;
      if (Array.isArray(programmer.colorTransitions) && programmer.colorTransitions.length >= 2) state.colorTransitions = structuredClone(programmer.colorTransitions);
      if (Number.isFinite(programmer.colorStepMs)) state.colorStepMs = programmer.colorStepMs;
    }
    if (attributes.includes("effect") && capabilities.effects !== false) {
      state.pattern = programmer.pattern || "solid";
      state.speed = Number(programmer.speed ?? 50);
      if (state.pattern === "multi-chase" || state.pattern === "color-chase") {
        state.colors = structuredClone(programmer.colors || []);
        state.colorTransitions = structuredClone(programmer.colorTransitions || []);
        state.colorStepMs = Number(programmer.colorStepMs ?? 750);
      }
      state.layers = structuredClone(programmer.layers || []);
      if (programmer.mediaTouched) {
        state.mediaUrl = programmer.mediaUrl || null;
        state.mediaKind = programmer.mediaKind || null;
        state.mediaOpacity = Number(programmer.mediaOpacity ?? 100);
      }
    }
    const writtenAttributes = ["intensity", "colour", "effect"].filter((attribute) => attributes.includes(attribute) && (
      attribute === "intensity" ? capabilities.intensity !== false : attribute === "colour" ? capabilities.color !== false : capabilities.effects !== false
    ));
    if (!writtenAttributes.length) {
      this.notify("Select a supported programmer attribute before updating this hit.", "error");
      return;
    }
    try {
      const body = {
        state,
        stateMode: mode === "replace" ? "replace" : "merge",
        ...(mode === "replace" || writtenAttributes.includes("colour") ? { colorEnabled: writtenAttributes.includes("colour") } : {}),
      };
      const result = await this.api(`/hits/${encodeURIComponent(hitId)}`, { method: "PATCH", body });
      this.program.hits = (this.program.hits || []).map((item) => item.id === hitId ? result.hit : item);
      this.renderChaseHitEditors();
      this.notify(mode === "replace"
        ? `Hit “${hit.name}” overwritten with the selected programmer attributes.`
        : `Hit “${hit.name}” updated by merging selected programmer attributes.`, "success");
    } catch (error) { this.handleError(error); }
  }

  resetHitEditor() {
    this.editingHitId = null;
    this.hitSourceState = null;
    this.hitSourceAttributes = null;
    this.hitTargetModeChanged = false;
    $("#hit-id").value = "";
    $("#hit-name").value = "";
    $("#hit-from-cue").value = "";
    $("#hit-target-mode").value = "selected";
    $("#hit-duration").value = "250";
    $("#hit-policy").value = "restart";
    $("#hit-shortcut").value = "";
    $("#hit-color").value = "#FFFFFF";
    $("#hit-include-color").checked = false;
    $("#hit-brightness").value = "100";
    $("#hit-pattern").value = "solid";
    $("#hit-speed").value = "80";
    $("#hit-sweep-in-enabled").checked = false;
    $("#hit-sweep-in-options").hidden = true;
    $("#hit-sweep-in-ms").value = "600";
    $("#hit-sweep-in-direction").value = "forward";
    $("#hit-sweep-out-enabled").checked = false;
    $("#hit-sweep-out-options").hidden = true;
    $("#hit-sweep-out-ms").value = "400";
    $("#hit-sweep-out-direction").value = "reverse";
    $("#hit-fade").value = "0";
    $("#hit-notes").value = "";
    $("#hit-cancel-edit").hidden = true;
    this.updateHitTargetControls();
  }

  editHit(hit) {
    this.editingHitId = hit.id;
    this.hitTargetModeChanged = false;
    this.hitSourceAttributes = null;
    this.captureHitSourceState(hit.state || {});
    const sourceCue = this.getScenes().find((scene) => scene.id === hit.sourceCueId);
    const cueTargetsMatch = sourceCue && (hit.ids === sourceCue.ids ||
      (Array.isArray(hit.ids) && Array.isArray(sourceCue.ids) && hit.ids.length === sourceCue.ids.length && hit.ids.every((id) => sourceCue.ids.includes(id))));
    $("#hit-id").value = hit.id;
    $("#hit-name").value = hit.name;
    $("#hit-from-cue").value = hit.sourceCueId || "";
    $("#hit-target-mode").value = hit.ids === "all" ? "all" : hit.ids === "fixtures" ? "fixtures" : hit.ids === "guests" ? "guests" : hit.guestTarget === "all" ? "selected-guests" : hit.sourceCueId && cueTargetsMatch ? "cue" : "selected";
    $("#hit-duration").value = String(hit.durationMs);
    $("#hit-policy").value = hit.retriggerPolicy;
    $("#hit-shortcut").value = hit.shortcut || "";
    $("#hit-color").value = hit.state.color || "#FFFFFF";
    $("#hit-include-color").checked = Boolean(hit.state.color || (Array.isArray(hit.state.colors) && hit.state.colors.length));
    $("#hit-brightness").value = String(hit.state.brightness ?? 100);
    $("#hit-pattern").value = hit.state.pattern || "solid";
    $("#hit-speed").value = String(hit.state.speed ?? 50);
    $("#hit-sweep-in-enabled").checked = (hit.sweepInMs ?? 0) > 0;
    $("#hit-sweep-in-options").hidden = !$("#hit-sweep-in-enabled").checked;
    $("#hit-sweep-in-ms").value = String(hit.sweepInMs ?? 600);
    $("#hit-sweep-in-direction").value = hit.sweepInDirection || "forward";
    $("#hit-sweep-out-enabled").checked = (hit.sweepOutMs ?? 0) > 0;
    $("#hit-sweep-out-options").hidden = !$("#hit-sweep-out-enabled").checked;
    $("#hit-sweep-out-ms").value = String(hit.sweepOutMs ?? 400);
    $("#hit-sweep-out-direction").value = hit.sweepOutDirection || "reverse";
    $("#hit-fade").value = String(hit.state.fadeMs ?? 0);
    $("#hit-notes").value = hit.notes || "";
    $("#hit-cancel-edit").hidden = false;
    this.updateHitTargetControls();
  }

  renderHitList() {
    const root = $("#hit-list");
    root.replaceChildren();
    (this.program.hits || []).forEach((hit) => {
      const row = element("article", "effect-list-row");
      row.dataset.contextResource = "hit";
      row.dataset.resourceId = hit.id;
      row.title = "Right-click to show API calls, set a FreeShow trigger key, rename, or delete this HIT";
      row.draggable = true;
      row.addEventListener("dragstart", (event) => {
        if (event.target.closest(".api-call-control")) { event.preventDefault(); return; }
        event.dataTransfer?.setData("application/x-webglow-hit", hit.id);
        event.dataTransfer?.setData("text/plain", hit.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
      });
      const details = element("div", "effect-list-details");
      const sweepSummary = [hit.sweepInMs ? `${hit.sweepInMs} ms in · ${hit.sweepInDirection || "forward"}` : "", hit.sweepOutMs ? `${hit.sweepOutMs} ms out · ${hit.sweepOutDirection || "reverse"}` : ""].filter(Boolean).join(" · ");
      const targetParts = [];
      if (hit.ids === "all") targetParts.push("all fixtures + joined phones · dynamic + re-scaled");
      else if (hit.ids === "fixtures") targetParts.push("all fixtures · dynamic");
      else if (hit.ids === "guests") targetParts.push("all joined phones · dynamic + re-scaled");
      else if (hit.ids.length) targetParts.push(`${hit.ids.length} fixed fixture${hit.ids.length === 1 ? "" : "s"}`);
      if (hit.guestTarget === "all") targetParts.push("joined phones · all · dynamic + re-scaled");
      else if (hit.guestTarget?.section) targetParts.push(`joined phones · ${hit.guestTarget.section} · dynamic + re-scaled`);
      if (hit.excludedIds?.length) targetParts.push(`${hit.excludedIds.length} excluded`);
      const targetSummary = targetParts.join(" + ") || "No targets";
      details.append(element("strong", "", hit.name), element("span", "", `${targetSummary} · ${hit.durationMs} ms hold${sweepSummary ? ` · ${sweepSummary}` : ""} · ${hit.state.fadeMs ?? 0} ms fade-out · ${hit.retriggerPolicy}${hit.shortcut ? ` · ${hit.shortcut}` : ""}`));
      if (hit.notes) details.append(element("small", "", hit.notes));
      const controls = element("div", "effect-list-controls");
      [["trigger", "GO"], ["update", "Update"], ["edit", "Edit"], ["duplicate", "Duplicate"], ["delete", "Delete"]].forEach(([action, label]) => {
        const control = button(label, action === "delete" ? "console-button danger-button" : action === "trigger" ? "console-button go-button" : "console-button subtle-button");
        control.dataset.hitId = hit.id;
        control.dataset.hitAction = action;
        if (action === "delete") { control.hidden = true; control.dataset.contextDelete = "true"; }
        controls.append(control);
      });
      row.append(details, controls);
      root.append(row);
    });
    if (!(this.program.hits || []).length) root.append(element("p", "console-empty", "Save a one-shot from the current programmer or an existing cue."));
  }

  async handleHitAction(event) {
    const control = event.target.closest("[data-hit-action]");
    if (!control) return;
    const { hitId, hitAction: action } = control.dataset;
    const hit = (this.program.hits || []).find((item) => item.id === hitId);
    if (!hit) return;
    if (action === "edit") { this.editHit(hit); return; }
    if (action === "update") {
      window.webglowOpenHitUpdateDialog?.(hit);
      return;
    }
    if (action === "duplicate") { await this.duplicateHit(hitId); return; }
    if (action === "delete") {
      if (!window.confirm(`Delete hit “${hit.name}” and remove its timeline references?`)) return;
      try {
        await this.api(`/hits/${encodeURIComponent(hitId)}`, { method: "DELETE" });
        const latest = await this.api("/timecode/program");
        this.program = latest.program;
        this.render();
        this.notify("Hit deleted.", "success");
      } catch (error) { this.handleError(error); }
      return;
    }
    const recordPosition = this.shouldRecordLiveCue() ? this.getLiveRecordPosition() : null;
    const stackRecordPosition = this.getStackRecordPosition();
    const totalDurationMs = (hit.sweepInMs ?? 0) + hit.durationMs + (hit.sweepOutMs ?? 0) + (hit.state.fadeMs ?? 0);
    try {
      const result = await this.api(`/hits/${encodeURIComponent(hitId)}/trigger`, { method: "POST" });
      await this.recordManualTimecodeEvent("hit", { hitId }, recordPosition, totalDurationMs, `Hit · ${hit.name}`, stackRecordPosition);
      this.triggeredEventLabel = `Manual · ${hit.name}`;
      this.updateDisplays();
      this.notify(result.policy === "ignore" ? `${hit.name} is already active.` : `${hit.name} triggered.`, "success");
    } catch (error) { this.handleError(error); }
  }

  handleHitShortcut(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const pressed = event.key === " " ? "Space" : event.key;
    const macro = (this.program.macros || []).find((item) => item.shortcut?.toLocaleLowerCase() === pressed.toLocaleLowerCase());
    if (macro) {
      event.preventDefault();
      void this.triggerMacro(macro, "Keyboard").catch(this.handleError);
      return;
    }
    const hit = (this.program.hits || []).find((item) => item.shortcut?.toLocaleLowerCase() === pressed.toLocaleLowerCase());
    if (!hit) return;
    event.preventDefault();
    const recordPosition = this.shouldRecordLiveCue() ? this.getLiveRecordPosition() : null;
    const stackRecordPosition = this.getStackRecordPosition();
    const totalDurationMs = (hit.sweepInMs ?? 0) + hit.durationMs + (hit.sweepOutMs ?? 0) + (hit.state.fadeMs ?? 0);
    void this.api(`/hits/${encodeURIComponent(hit.id)}/trigger`, { method: "POST" }).then(() => {
      return this.recordManualTimecodeEvent("hit", { hitId: hit.id }, recordPosition, totalDurationMs, `Hit · ${hit.name}`, stackRecordPosition);
    }).then(() => {
      this.triggeredEventLabel = `Keyboard · ${hit.name}`;
      this.updateDisplays();
    }).catch(this.handleError);
  }

  loadMacroFromProgrammer() {
    const state = this.getProgrammer() || {};
    $("#macro-color").value = state.color || "#FFFFFF";
    $("#macro-brightness").value = String(state.brightness ?? 100);
    $("#macro-pattern").value = state.pattern || "solid";
    $("#macro-speed").value = String(state.speed ?? 50);
    $("#macro-fade").value = String(state.fadeMs ?? 250);
    if (this.getSelectedFixtureIds().length) $("#macro-target-mode").value = "selected";
    this.updateMacroTargetControls();
    this.notify("Current programmer look loaded into the macro editor.", "success");
  }

  updateMacroTargetControls() {
    const mode = $("#macro-target-mode").value;
    const field = $("#macro-group-field");
    const group = $("#macro-group");
    field.hidden = mode !== "group";
    group.disabled = mode === "group" && !this.getFixtureGroups().length;
  }

  renderMacroList() {
    const root = $("#macro-list");
    if (!root) return;
    root.replaceChildren();
    for (const macro of this.program.macros || []) {
      const row = element("article", "effect-list-row");
      row.dataset.contextResource = "macro";
      row.dataset.resourceId = macro.id;
      row.title = "Right-click to show API calls, rename, or delete this macro";
      row.draggable = true;
      row.addEventListener("dragstart", (event) => {
        event.dataTransfer?.setData("application/x-webglow-macro", macro.id);
        event.dataTransfer?.setData("text/plain", macro.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
      });
      const details = element("div", "effect-list-details");
      details.append(element("strong", "", macro.name), element("span", "", `${Array.isArray(macro.ids) ? macro.ids.length + " fixtures" : macro.ids}${macro.shortcut ? ` · ${macro.shortcut}` : ""}`));
      if (macro.notes) details.append(element("small", "", macro.notes));
      const controls = element("div", "effect-list-controls");
      [["trigger", "Executor / Go"], ["edit", "Edit"], ["delete", "Delete"]].forEach(([action, label]) => {
        const control = button(label, action === "delete" ? "console-button danger-button" : action === "trigger" ? "console-button go-button" : "console-button subtle-button");
        control.dataset.macroId = macro.id;
        control.dataset.macroAction = action;
        if (action === "delete") { control.hidden = true; control.dataset.contextDelete = "true"; }
        controls.append(control);
      });
      const apiControl = window.webglowApiCallControl?.("Macro · " + macro.name, "POST", "/macros/" + encodeURIComponent(macro.id) + "/trigger");
      if (apiControl) controls.append(apiControl);
      row.append(details, controls);
      root.append(row);
    }
    if (!(this.program.macros || []).length) root.append(element("p", "console-empty", "Save a programmer look as a reusable macro, or drag a macro from here onto a timeline."));
  }

  editMacro(macro) {
    this.editingMacroId = macro.id;
    $("#macro-id").value = macro.id;
    $("#macro-name").value = macro.name;
    const groups = this.getFixtureGroups();
    const matchedGroup = Array.isArray(macro.ids) ? groups.find((group) => group.fixtureIds.length === macro.ids.length && group.fixtureIds.every((id) => macro.ids.includes(id))) : null;
    $("#macro-target-mode").value = matchedGroup ? "group" : macro.ids === "all" ? "all" : macro.ids === "guests" ? "guests" : "selected";
    $("#macro-group").value = matchedGroup?.id || "";
    $("#macro-shortcut").value = macro.shortcut || "";
    $("#macro-color").value = macro.state.color || "#FFFFFF";
    $("#macro-brightness").value = String(macro.state.brightness ?? 100);
    $("#macro-pattern").value = macro.state.pattern || "solid";
    $("#macro-speed").value = String(macro.state.speed ?? 50);
    $("#macro-fade").value = String(macro.state.fadeMs ?? 250);
    $("#macro-notes").value = macro.notes || "";
    $("#macro-cancel-edit").hidden = false;
    this.updateMacroTargetControls();
  }

  async saveMacro() {
    const targetMode = $("#macro-target-mode").value;
    const selected = this.getSelectedFixtureIds();
    let ids;
    if (targetMode === "all") ids = "all";
    else if (targetMode === "guests") ids = "guests";
    else if (targetMode === "group") {
      const group = this.getFixtureGroups().find((item) => item.id === $("#macro-group").value);
      if (!group) { this.notify("Choose a fixture group for this macro.", "error"); return; }
      ids = [...group.fixtureIds];
    } else {
      if (!selected.length && !this.editingMacroId) { this.notify("Select fixtures in Program before saving a selected-fixture macro.", "error"); return; }
      const existing = (this.program.macros || []).find((item) => item.id === this.editingMacroId);
      ids = selected.length ? selected : existing?.ids;
    }
    if (!ids) { this.notify("Choose at least one fixture for this macro.", "error"); return; }
    const programmer = this.getProgrammer() || {};
    const state = {
      on: true,
      brightness: Math.max(0, Math.min(100, Number($("#macro-brightness").value) || 0)),
      color: $("#macro-color").value,
      pattern: $("#macro-pattern").value,
      speed: Math.max(0, Math.min(100, Number($("#macro-speed").value) || 0)),
      fadeMs: Math.max(0, Math.min(60_000, Number($("#macro-fade").value) || 0)),
      ...(programmer.colors ? { colors: programmer.colors } : {}),
    };
    const body = {
      name: $("#macro-name").value.trim(), ids, state,
      ...(($("#macro-shortcut").value.trim()) ? { shortcut: $("#macro-shortcut").value.trim() } : {}),
      notes: $("#macro-notes").value.trim(),
    };
    try {
      let macro;
      if (this.editingMacroId) {
        const result = await this.api(`/macros/${encodeURIComponent(this.editingMacroId)}`, { method: "PATCH", body });
        macro = result.macro;
        this.program.macros = (this.program.macros || []).map((item) => item.id === macro.id ? macro : item);
      } else {
        const result = await this.api("/macros", { method: "POST", body: { id: crypto.randomUUID(), ...body } });
        macro = result.macro;
        this.program.macros = [...(this.program.macros || []), macro];
      }
      this.resetMacroEditor();
      this.renderChaseHitEditors();
      this.renderCueOptions();
      this.notify(`Macro “${macro.name}” saved.`, "success");
    } catch (error) { this.handleError(error); }
  }

  resetMacroEditor() {
    this.editingMacroId = null;
    $("#macro-id").value = "";
    $("#macro-name").value = "";
    $("#macro-target-mode").value = "selected";
    $("#macro-group").value = "";
    $("#macro-shortcut").value = "";
    $("#macro-brightness").value = "100";
    $("#macro-color").value = "#FFFFFF";
    $("#macro-pattern").value = "solid";
    $("#macro-speed").value = "50";
    $("#macro-fade").value = "250";
    $("#macro-notes").value = "";
    $("#macro-cancel-edit").hidden = true;
    this.updateMacroTargetControls();
  }

  async triggerMacro(macro, source = "Manual") {
    const recordPosition = this.shouldRecordLiveCue() ? this.getLiveRecordPosition() : null;
    const stackRecordPosition = this.getStackRecordPosition();
    const result = await this.api(`/macros/${encodeURIComponent(macro.id)}/trigger`, { method: "POST" });
    await this.recordManualTimecodeEvent("snapshot", { ids: macro.ids, state: macro.state }, recordPosition, 0, `Macro · ${macro.name}`, stackRecordPosition);
    this.triggeredEventLabel = `${source} · ${macro.name}`;
    this.updateDisplays();
    this.notify(result.count ? `${macro.name} triggered on ${result.count} fixture${result.count === 1 ? "" : "s"}.` : `${macro.name} triggered.`, "success");
  }

  async handleMacroAction(event) {
    const control = event.target.closest("[data-macro-action]");
    if (!control) return;
    const { macroId, macroAction: action } = control.dataset;
    const macro = (this.program.macros || []).find((item) => item.id === macroId);
    if (!macro) return;
    if (action === "edit") { this.editMacro(macro); return; }
    if (action === "delete") {
      if (!window.confirm(`Delete macro “${macro.name}”? Existing recorded output snapshots are kept.`)) return;
      try {
        await this.api(`/macros/${encodeURIComponent(macroId)}`, { method: "DELETE" });
        this.program.macros = (this.program.macros || []).filter((item) => item.id !== macroId);
        this.renderChaseHitEditors();
        this.renderCueOptions();
        this.notify("Macro deleted.", "success");
      } catch (error) { this.handleError(error); }
      return;
    }
    try { await this.triggerMacro(macro); }
    catch (error) { this.handleError(error); }
  }

  renderSequenceEvents() {
    const root = $("#timecode-sequence-events");
    const timeline = $("#timecode-song-timeline");
    root.replaceChildren();
    timeline.replaceChildren();
    this.songPlayhead = null;
    this.songPlayheadSpan = 0;
    const sequence = this.sequence;
    if (this.selectionSequenceId !== (sequence?.id || null)) {
      this.selectedEventIds.clear();
      this.selectionSequenceId = sequence?.id || null;
    }
    const visibleEventIds = new Set((sequence?.events || []).map((event) => event.id));
    this.selectedEventIds = new Set([...this.selectedEventIds].filter((id) => visibleEventIds.has(id)));
    $("#timecode-sequence-origin").textContent = sequence?.sourceStartFrame === undefined
      ? "LTC zero not set · capture uses the clock as-is"
      : "Song zero: " + this.core.formatTimecode(sequence.sourceStartFrame, this.program.frameRate);
    if (!sequence) {
      root.append(element("p", "console-empty", "Add or select a song timeline to start cue mapping."));
      timeline.append(element("p", "console-empty", "Select a song timeline first."));
      this.updateTimelineSelectionUI();
      return;
    }
    const cueList = this.getScenes();
    const stacks = this.getStacks();
    const fps = this.framesPerSecond;
    const recordingEnd = this.songRecording && sequence.id === this.songRecordSequenceId ? this.songRecordFrame + fps * 3 : 0;
    const maximum = Math.max(
      fps * 10,
      recordingEnd,
      sequence.durationMs ? this.millisecondsToFrame(sequence.durationMs) : 0,
      ...sequence.events.map((event) => this.eventFrame(event) + (event.durationMs ? this.millisecondsToFrame(event.durationMs) : fps * 2)),
    );
    const trackScroll = element("div", "timecode-track-scroll");
    const canvas = element("div", "timecode-track-canvas");
    canvas.style.width = `${this.songZoom * 100}%`;
    canvas.style.minWidth = `max(720px, ${720 * this.songZoom}px)`;
    const range = element("div", "timecode-timeline-range");
    range.append(element("span", "", this.formatPosition(0)), element("span", "", this.formatPosition(maximum)));
    const lane = element("div", "timecode-song-lane");
    lane.setAttribute("aria-label", `${sequence.name} song timeline. Drop saved cues here, or drag markers to reposition them.`);
    this.songPlayhead = element("div", "timecode-playhead");
    this.songPlayhead.setAttribute("aria-hidden", "true");
    this.songPlayheadSpan = maximum;
    const visualLanes = [];
    [...(sequence.markers || [])].sort((left, right) => this.markerFrame(left) - this.markerFrame(right)).forEach((marker) => {
      const position = this.markerFrame(marker);
      const line = element("i", "timecode-song-marker");
      line.style.left = `${Math.max(0, Math.min(100, position / maximum * 100))}%`;
      line.title = `${marker.name} · ${this.formatPosition(position)}`;
      lane.append(line);
    });
    [...sequence.events].sort((a, b) => this.eventFrame(a) - this.eventFrame(b)).forEach((event) => {
      const eventFrame = this.eventFrame(event);
      const eventWidthFrames = Math.max(fps * 0.35, event.durationMs ? this.millisecondsToFrame(event.durationMs) : 0);
      let laneIndex = visualLanes.findIndex((lastFrame) => lastFrame <= eventFrame);
      if (laneIndex === -1) { laneIndex = visualLanes.length; visualLanes.push(-Infinity); }
      visualLanes[laneIndex] = eventFrame + eventWidthFrames;
      const marker = button(this.eventDisplayLabel(event), "timecode-cue-marker" + (this.selectedEventIds.has(event.id) ? " selected" : ""));
      marker.dataset.eventId = event.id;
      marker.style.left = `${Math.max(0, Math.min(100, (eventFrame / maximum) * 100))}%`;
      marker.style.width = `${Math.max(2.5, Math.min(40, eventWidthFrames / maximum * 100))}%`;
      marker.style.transform = "translateX(0)";
      marker.style.top = `${laneIndex * 1.75}rem`;
      marker.title = `${this.formatPosition(eventFrame)} · ${this.eventDisplayLabel(event)} · drag to move, resize the right edge`;
      marker.setAttribute("aria-label", `${this.eventDisplayLabel(event)} at ${this.formatPosition(eventFrame)}. Drag to move; Shift-click or Command/Ctrl-click to select multiple events.`);
      marker.setAttribute("aria-pressed", String(this.selectedEventIds.has(event.id)));
      marker.addEventListener("pointerdown", (pointerEvent) => {
        marker.focus({ preventScroll: true });
        if (!this.selectedEventIds.has(event.id)) this.selectTimelineEvent(event.id, pointerEvent);
      });
      marker.addEventListener("click", (clickEvent) => {
        if (clickEvent.detail === 0) this.selectTimelineEvent(event.id, clickEvent);
      });
      marker.append(element("span", "timecode-event-resize"));
      this.bindSongEventDrag(marker, lane, event, maximum);
      lane.append(marker);
    });
    if (!sequence.events.length) lane.append(element("span", "timecode-drop-hint", "Drag a cue here or use the placement form above"));
    lane.style.height = `${Math.max(2.8, visualLanes.length * 1.75 + 1)}rem`;
    canvas.append(range, lane, this.songPlayhead);
    trackScroll.append(canvas);
    timeline.append(trackScroll);
    if (!sequence.events.length) root.append(element("p", "console-empty", "Place cues, stacks, chases, hits, flashes, or blackouts above, or drag cues onto the song timeline."));
    sequence.events.forEach((event) => {
      const row = element("article", "timecode-event-row");
      row.dataset.eventId = event.id;
      if (this.selectedEventIds.has(event.id)) row.classList.add("selected");
      row.addEventListener("click", (clickEvent) => {
        if (clickEvent.target === row) this.selectTimelineEvent(event.id, clickEvent);
      });
      const position = element("input");
      position.value = this.formatPosition(this.eventFrame(event));
      position.setAttribute("aria-label", "Timeline event position");
      position.addEventListener("change", () => {
        try {
          this.setEventFrame(event, this.parsePosition(position.value));
          sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
          this.selectedEventIds = new Set([event.id]);
          this.selectionSequenceId = sequence.id;
          void this.persistProgram("Event time updated.");
        } catch (error) { this.notify(error instanceof Error ? error.message : "Invalid event position.", "error"); }
      });
      const typeSelect = document.createElement("select");
      typeSelect.setAttribute("aria-label", "Timeline event type");
      typeSelect.replaceChildren(...["cue", "stack", "chase", "hit", "blackout", "flash", "snapshot"].map((type) => option(type, type === "stack" ? "Cue stack" : type === "snapshot" ? "Output snapshot" : type[0].toUpperCase() + type.slice(1))));
      const snapshotOption = [...typeSelect.options].find((item) => item.value === "snapshot");
      if (snapshotOption && event.type !== "snapshot") snapshotOption.disabled = true;
      typeSelect.value = event.type || "cue";
      const targetSelect = document.createElement("select");
      targetSelect.setAttribute("aria-label", "Timeline event target");
      const updateTargetOptions = () => {
        const type = typeSelect.value;
        const targetField = type === "cue" ? "cueId" : type === "stack" ? "stackId" : type === "chase" ? "chaseId" : type === "hit" ? "hitId" : null;
        for (const field of ["cueId", "stackId", "chaseId", "hitId"]) if (field !== targetField) delete event[field];
        if (type !== "snapshot") { delete event.ids; delete event.state; }
        if (type === "cue") targetSelect.replaceChildren(...cueList.map((scene) => option(scene.id, `${scene.id} · ${scene.name}`)));
        else if (type === "stack") targetSelect.replaceChildren(...stacks.map((stack) => option(stack.id, stack.name)));
        else if (type === "chase") targetSelect.replaceChildren(...(this.program.chases || []).map((chase) => option(chase.id, chase.name)));
        else if (type === "hit") targetSelect.replaceChildren(...(this.program.hits || []).map((hit) => option(hit.id, hit.name)));
        else if (type === "snapshot") targetSelect.replaceChildren(option("", `Recorded output · ${Array.isArray(event.ids) ? event.ids.length + " fixtures" : event.ids || "fixtures"}`));
        else targetSelect.replaceChildren(option("", type === "blackout" ? "All fixtures" : "All fixtures · white"));
        if (targetField) targetSelect.value = event[targetField] || targetSelect.options[0]?.value || "";
        targetSelect.disabled = !targetField || targetSelect.options.length === 0;
        if (targetField && targetSelect.value) event[targetField] = targetSelect.value;
      };
      updateTargetOptions();
      typeSelect.addEventListener("change", () => {
        event.type = typeSelect.value;
        updateTargetOptions();
        void this.persistProgram("Timeline event type updated.");
      });
      targetSelect.addEventListener("change", () => {
        const type = typeSelect.value;
        const targetField = type === "cue" ? "cueId" : type === "stack" ? "stackId" : type === "chase" ? "chaseId" : type === "hit" ? "hitId" : null;
        if (targetField) event[targetField] = targetSelect.value;
        void this.persistProgram("Timeline event target updated.");
      });
      const label = element("input");
      label.value = event.label || "";
      label.maxLength = 80;
      label.placeholder = "Event label";
      label.setAttribute("aria-label", "Timeline event label");
      label.addEventListener("change", () => { event.label = label.value.trim() || undefined; void this.persistProgram("Timeline event label updated."); });
      const duration = element("input");
      duration.type = "number";
      duration.min = "0";
      duration.step = "1";
      duration.value = String(event.durationMs || 0);
      duration.setAttribute("aria-label", "Event duration in milliseconds");
      duration.disabled = (event.type || "cue") === "blackout";
      duration.addEventListener("change", () => { event.durationMs = Math.max(0, Number(duration.value) || 0); void this.persistProgram("Timeline event duration updated."); });
      const remove = button("Remove", "console-button danger-button");
      remove.addEventListener("click", () => {
        sequence.events = sequence.events.filter((item) => item.id !== event.id);
        this.selectedEventIds.delete(event.id);
        void this.persistProgram("Event removed from timeline.");
      });
      row.append(position, typeSelect, targetSelect, label, duration, remove);
      root.append(row);
    });
    this.updateTimelineSelectionUI();
    this.updatePlayheads();
  }

  bindSongEventDrag(handle, lane, draggedEvent, span) {
    handle.addEventListener("pointerdown", (event) => {
      if (event.target.closest(".timecode-event-resize")) return;
      if (event.button !== 0 && event.pointerType !== "touch") return;
      event.preventDefault();
      const sequence = this.sequence;
      if (!sequence) return;
      if (!this.selectedEventIds.has(draggedEvent.id)) {
        this.selectedEventIds = new Set([draggedEvent.id]);
        this.selectionSequenceId = sequence.id;
        this.updateTimelineSelectionUI();
      }
      const moving = sequence.events.filter((item) => this.selectedEventIds.has(item.id));
      const startingFrames = new Map(sequence.events.map((item) => [item.id, this.eventFrame(item)]));
      const first = Math.min(...moving.map((item) => startingFrames.get(item.id)));
      const last = Math.max(...moving.map((item) => startingFrames.get(item.id)));
      const ripple = this.rippleEdit;
      const following = ripple ? sequence.events.filter((item) => !this.selectedEventIds.has(item.id) && startingFrames.get(item.id) > last) : [];
      const startX = event.clientX;
      const bounds = lane.getBoundingClientRect();
      let changed = false;
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const rawDelta = ((moveEvent.clientX - startX) / Math.max(bounds.width, 1)) * span;
        const safeDelta = this.snapFrame(first + rawDelta, sequence) - first;
        const earliest = Math.min(first, ...following.map((item) => startingFrames.get(item.id)));
        const clampedDelta = Math.max(-earliest, safeDelta);
        if (clampedDelta === 0) return;
        changed = true;
        for (const item of moving) this.setEventFrame(item, startingFrames.get(item.id) + clampedDelta);
        for (const item of following) this.setEventFrame(item, startingFrames.get(item.id) + clampedDelta);
        lane.querySelectorAll("[data-event-id]").forEach((marker) => {
          const item = sequence.events.find((candidate) => candidate.id === marker.dataset.eventId);
          if (!item) return;
          const position = this.eventFrame(item);
          marker.style.left = `${Math.max(0, Math.min(100, (position / span) * 100))}%`;
          marker.title = `${this.formatPosition(position)} · ${this.eventDisplayLabel(item)} · drag to move`;
        });
      };
      const finish = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        if (!changed) return;
        sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right));
        void this.persistProgram(ripple ? "Timeline events moved with ripple edit." : "Timeline event positions updated.");
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish, { once: true });
      handle.addEventListener("pointercancel", finish, { once: true });
    });
    const resize = handle.querySelector(".timecode-event-resize");
    if (resize) this.bindSongEventResize(resize, lane, draggedEvent, span);
  }

  bindSongEventResize(handle, lane, event, span) {
    handle.addEventListener("pointerdown", (pointerEvent) => {
      pointerEvent.preventDefault();
      pointerEvent.stopPropagation();
      const startX = pointerEvent.clientX;
      const bounds = lane.getBoundingClientRect();
      const startFrame = this.eventFrame(event);
      const startDuration = this.millisecondsToFrame(Number(event.durationMs) || 0);
      handle.setPointerCapture(pointerEvent.pointerId);
      const move = (moveEvent) => {
        const delta = ((moveEvent.clientX - startX) / Math.max(bounds.width, 1)) * span;
        const requestedEnd = this.snapFrame(startFrame + Math.max(0, startDuration + delta), this.sequence);
        event.durationMs = Math.max(0, this.frameToMilliseconds(Math.max(0, requestedEnd - startFrame)));
        const marker = handle.closest("[data-event-id]");
        if (marker) marker.style.width = `${Math.max(2.5, Math.min(40, this.millisecondsToFrame(event.durationMs) / span * 100))}%`;
      };
      const finish = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        void this.persistProgram("Timeline event duration resized.");
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish, { once: true });
      handle.addEventListener("pointercancel", finish, { once: true });
    });
  }

  bindFrameDrag(handle, track, initialFrame, span, setFrame) {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.pointerType !== "touch") return;
      event.preventDefault();
      const startX = event.clientX;
      const startFrame = initialFrame;
      const bounds = track.getBoundingClientRect();
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const delta = ((moveEvent.clientX - startX) / Math.max(bounds.width, 1)) * span;
        const frame = Math.max(0, this.snapFrame(startFrame + delta, null));
        setFrame(frame);
        if (handle.classList.contains("timecode-timeline-segment")) {
          const segment = this.program.segments.find((item) => item.id === handle.dataset.segmentId);
          if (segment) handle.style.left = `${Math.max(0, Math.min(100, (this.segmentStartFrame(segment) / span) * 100))}%`;
        }
      };
      const finish = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        this.program.sequences.forEach((sequence) => sequence.events.sort((left, right) => this.eventFrame(left) - this.eventFrame(right)));
        this.program.segments.sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right));
        void this.persistProgram("Timeline position updated.");
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish, { once: true });
      handle.addEventListener("pointercancel", finish, { once: true });
    });
  }

  moveSegment(segmentId, direction) {
    const ordered = [...this.program.segments].sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right));
    const index = ordered.findIndex((segment) => segment.id === segmentId);
    const other = ordered[index + direction];
    if (!other) return;
    const segment = ordered[index];
    const segmentStart = this.segmentStartFrame(segment);
    const otherStart = this.segmentStartFrame(other);
    const segmentEnd = this.segmentEndFrame(segment, this.program.sequences.find((item) => item.id === segment.sequenceId));
    const otherEnd = this.segmentEndFrame(other, this.program.sequences.find((item) => item.id === other.sequenceId));
    this.setSegmentStart(segment, otherStart);
    this.setSegmentStart(other, segmentStart);
    if (Number.isFinite(segment.endFrame)) this.setSegmentEnd(segment, otherStart + (segmentEnd - segmentStart));
    if (Number.isFinite(other.endFrame)) this.setSegmentEnd(other, segmentStart + (otherEnd - otherStart));
    this.program.segments.sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right));
    void this.persistProgram("Show placements reordered.");
  }

  setSegmentStart(segment, frame) {
    const current = this.segmentStartFrame(segment);
    const delta = frame - current;
    segment.startFrame = frame;
    segment.startMs = this.frameToMilliseconds(frame);
    segment.startMode = "absolute";
    if (Number.isFinite(segment.endFrame)) {
      segment.endFrame += delta;
      segment.endMs = this.frameToMilliseconds(segment.endFrame);
    }
  }

  setSegmentEnd(segment, frame) {
    const end = Math.max(this.segmentStartFrame(segment), frame);
    segment.endFrame = end;
    segment.endMs = this.frameToMilliseconds(end);
  }

  async triggerShow(segmentId) {
    const segment = this.program.segments.find((item) => item.id === segmentId);
    const sequence = this.program.sequences.find((item) => item.id === segment?.sequenceId);
    if (!segment || !sequence) return;
    this.activeSequenceId = sequence.id;
    this.manuallyTriggeredSequenceIds.set(segment.id, this.currentFrame);
    this.restartAnchor = null;
    if (!this.playbackMode) this.startManualClock();
    this.triggeredEventLabel = `Manual start · ${sequence.name} · ${this.formatPosition(this.currentFrame)}`;
    this.triggerScheduledAtFrame(this.currentFrame, "Manual show");
    this.renderSequenceOptions();
    this.renderProjectTimeline();
    this.updateDisplays();
  }

  startManualClock() {
    this.stopTestTimer();
    if (this.manualTimer) window.clearInterval(this.manualTimer);
    this.playbackMode = "manual";
    const startFrame = this.currentFrame;
    const startedAt = performance.now();
    this.lastEvaluatedFrame = this.wrapFrame(startFrame - 1);
    this.lastAdvanceAt = startedAt;
    this.manualTimer = window.setInterval(() => {
      const next = this.wrapFrame(startFrame + Math.floor((performance.now() - startedAt) * this.framesPerSecond / 1_000));
      if (next !== this.currentFrame) this.advanceShow(next, "Manual");
    }, Math.max(12, Math.floor(1_000 / this.framesPerSecond / 2)));
  }

  renderProjectTimeline() {
    const root = $("#timecode-project-timeline");
    const segmentList = $("#timecode-project-segments");
    root.replaceChildren();
    segmentList.replaceChildren();
    this.projectPlayhead = null;
    const fps = this.framesPerSecond;
    this.projectPlayheadRange = { minimum: 0, span: fps * 60 };
    if (!this.program.segments.length) {
      root.append(element("p", "console-empty", "Add a song timeline and place it on the show clock."));
      return;
    }
    const sequences = new Map(this.program.sequences.map((sequence) => [sequence.id, sequence]));
    const plotted = this.program.segments.map((segment) => {
      const sequence = sequences.get(segment.sequenceId);
      const start = this.segmentStartFrame(segment);
      return { segment, sequence, start, end: this.segmentEndFrame(segment, sequence) };
    }).filter((entry) => entry.sequence);
    if (!plotted.length) {
      root.append(element("p", "console-empty", "Add a song timeline and place it on the show clock."));
      return;
    }
    const minimum = 0;
    const maximum = Math.max(fps * 60, this.currentFrame + fps * 10, ...plotted.map((entry) => entry.end));
    const span = Math.max(1, maximum - minimum);
    const range = element("div", "timecode-timeline-range");
    range.append(element("span", "", this.formatPosition(minimum)), element("span", "", this.formatPosition(maximum)));
    const lanes = [];
    plotted.sort((left, right) => left.start - right.start).forEach((entry) => {
      let laneIndex = lanes.findIndex((lane) => lane.end <= entry.start);
      if (laneIndex === -1) { laneIndex = lanes.length; lanes.push({ end: -Infinity, entries: [] }); }
      lanes[laneIndex].end = entry.end;
      lanes[laneIndex].entries.push(entry);
      entry.laneIndex = laneIndex;
    });
    const canvas = element("div", "timecode-track-canvas timecode-project-canvas");
    canvas.style.width = `${this.projectZoom * 100}%`;
    canvas.style.minWidth = `max(720px, ${720 * this.projectZoom}px)`;
    let laneTop = 0;
    lanes.forEach((layer) => {
      const lane = element("div", "timecode-project-lane");
      const expanded = layer.entries.some((entry) => this.expandedSegmentIds.has(entry.segment.id));
      const laneHeight = expanded ? 5.05 : 2.65;
      lane.style.top = `${laneTop}rem`;
      lane.style.height = `${laneHeight}rem`;
      laneTop += laneHeight;
      layer.entries.forEach(({ segment, sequence, start, end }) => {
        const block = button(sequence.name, "timecode-timeline-segment");
        block.dataset.segmentId = segment.id;
        block.style.left = `${((start - minimum) / span) * 100}%`;
        block.style.width = `${Math.max(3, ((end - start) / span) * 100)}%`;
        block.title = `${sequence.name} · drag to move · double-click to ${this.expandedSegmentIds.has(segment.id) ? "collapse" : "expand"} internal events`;
        block.addEventListener("dblclick", (event) => {
          event.preventDefault();
          if (this.expandedSegmentIds.has(segment.id)) this.expandedSegmentIds.delete(segment.id);
          else this.expandedSegmentIds.add(segment.id);
          this.renderProjectTimeline();
        });
        const resize = element("span", "segment-resize-handle");
        resize.title = "Drag to resize the show placement";
        block.append(resize);
        this.bindFrameDrag(block, lane, start - minimum, span, (frame) => this.setSegmentStart(segment, frame + minimum));
        this.bindSegmentResize(resize, lane, segment, start, span);
        lane.append(block);
        if (this.expandedSegmentIds.has(segment.id)) {
          const eventTrack = element("div", "timecode-expanded-show-track");
          eventTrack.style.top = "2.55rem";
          eventTrack.setAttribute("aria-label", `${sequence.name} internal timeline`);
          sequence.events.forEach((event) => {
            const marker = element("i", `timecode-timeline-marker event-${event.type || "cue"}`);
            const projectPosition = start + this.eventFrame(event);
            marker.style.left = `${((projectPosition - minimum) / span) * 100}%`;
            marker.title = `${this.formatPosition(projectPosition)} · ${this.eventDisplayLabel(event)}`;
            eventTrack.append(marker);
          });
          lane.append(eventTrack);
        }
      });
      canvas.append(lane);
    });
    canvas.style.height = `${Math.max(3, laneTop)}rem`;
    this.projectPlayhead = element("div", "timecode-playhead project-playhead");
    this.projectPlayhead.setAttribute("aria-hidden", "true");
    this.projectPlayheadRange = { minimum, span };
    canvas.append(this.projectPlayhead);
    const scroll = element("div", "timecode-track-scroll");
    scroll.append(canvas);
    root.append(range, scroll);
    plotted.sort((left, right) => left.start - right.start).forEach(({ segment, sequence, start }) => {
      const row = element("article", "timecode-event-row");
      const position = element("input");
      position.value = this.formatPosition(start);
      position.setAttribute("aria-label", "Show start position");
      position.addEventListener("change", () => {
        try {
          this.setSegmentStart(segment, this.snapFrame(this.parsePosition(position.value), null));
          this.program.segments.sort((left, right) => this.segmentStartFrame(left) - this.segmentStartFrame(right));
          void this.persistProgram("Show timeline placement updated.");
        } catch (error) { this.notify(error instanceof Error ? error.message : "Invalid show position.", "error"); }
      });
      const endPosition = element("input");
      endPosition.value = this.formatPosition(this.segmentEndFrame(segment, sequence));
      endPosition.setAttribute("aria-label", "Show end position");
      endPosition.addEventListener("change", () => {
        try { this.setSegmentEnd(segment, this.snapFrame(this.parsePosition(endPosition.value), null)); void this.persistProgram("Show end time updated."); }
        catch (error) { this.notify(error instanceof Error ? error.message : "Invalid show end position.", "error"); }
      });
      const sequenceSelect = document.createElement("select");
      sequenceSelect.setAttribute("aria-label", "Show in project timeline");
      sequenceSelect.replaceChildren(...this.program.sequences.map((item) => option(item.id, item.name)));
      sequenceSelect.value = sequence.id;
      sequenceSelect.addEventListener("change", () => {
        segment.sequenceId = sequenceSelect.value;
        void this.persistProgram("Placed song timeline updated.");
      });
      const triggerMode = document.createElement("select");
      triggerMode.setAttribute("aria-label", "Show trigger mode");
      triggerMode.replaceChildren(option("automatic", "Auto"), option("manual", "Manual"));
      triggerMode.value = segment.triggerMode || sequence.triggerMode || "automatic";
      triggerMode.addEventListener("change", () => { segment.triggerMode = triggerMode.value; void this.persistProgram("Show trigger mode updated."); });
      const loopCount = element("input");
      loopCount.type = "number"; loopCount.min = "0"; loopCount.max = "1000"; loopCount.step = "1"; loopCount.value = String(segment.loopCount ?? 1); loopCount.setAttribute("aria-label", "Show loop count, zero uses infinite loop setting");
      loopCount.addEventListener("change", () => { segment.loopCount = Math.max(0, Math.min(1000, Math.floor(Number(loopCount.value) || 0))); void this.persistProgram("Show loop count updated."); });
      const run = button("Trigger now", "console-button go-button");
      run.addEventListener("click", () => { void this.triggerShow(segment.id); });
      const earlier = button("↑", "console-button subtle-button order-control");
      earlier.title = "Move show earlier on the master timeline";
      earlier.addEventListener("click", () => this.moveSegment(segment.id, -1));
      const later = button("↓", "console-button subtle-button order-control");
      later.title = "Move show later on the master timeline";
      later.addEventListener("click", () => this.moveSegment(segment.id, 1));
      const expand = button(this.expandedSegmentIds.has(segment.id) ? "Hide tracks" : "Show tracks", "console-button subtle-button");
      expand.addEventListener("click", () => { if (this.expandedSegmentIds.has(segment.id)) this.expandedSegmentIds.delete(segment.id); else this.expandedSegmentIds.add(segment.id); this.renderProjectTimeline(); });
      const remove = button("Remove", "console-button danger-button");
      remove.addEventListener("click", () => {
        this.program.segments = this.program.segments.filter((item) => item.id !== segment.id);
        this.manuallyTriggeredSequenceIds.delete(segment.id);
        this.expandedSegmentIds.delete(segment.id);
        void this.persistProgram("Timeline placement removed.");
      });
      row.append(element("span", "timecode-row-title", sequence.name), position, endPosition, sequenceSelect, triggerMode, loopCount, earlier, later, run, expand, remove);
      segmentList.append(row);
    });
    this.updatePlayheads();
  }

  bindSegmentResize(handle, lane, segment, start, span) {
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const bounds = lane.getBoundingClientRect();
      const startEnd = this.segmentEndFrame(segment, this.program.sequences.find((item) => item.id === segment.sequenceId));
      handle.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const delta = ((moveEvent.clientX - startX) / Math.max(bounds.width, 1)) * span;
        this.setSegmentEnd(segment, this.snapFrame(startEnd + delta, null));
        const block = handle.closest(".timecode-timeline-segment");
        if (block) block.style.width = `${Math.max(3, ((this.segmentEndFrame(segment, this.program.sequences.find((item) => item.id === segment.sequenceId)) - start) / span) * 100)}%`;
      };
      const finish = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        void this.persistProgram("Show placement resized.");
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", finish, { once: true });
      handle.addEventListener("pointercancel", finish, { once: true });
    });
  }

  updateClocks() {
    if (!this.core) return;
    const value = this.core.formatTimecode(this.currentFrame, this.program.frameRate);
    $("#timecode-control-clock").textContent = value;
    $("#timecode-settings-clock").textContent = value;
    this.updatePlayheads();
  }

  updatePlayheads() {
    if (!this.core) return;
    const sequence = this.sequence;
    const songPositionActive = sequence?.id === this.songRecordSequenceId && (
      this.songRecording || (this.songRecordFrame > 0 && !this.locked && this.playbackMode !== "ltc" && this.playbackMode !== "test")
    );
    const show = this.playbackMode === "test" || this.playbackMode === "ltc" || this.locked || songPositionActive;
    const position = (playhead, frame, span) => {
      if (!playhead) return;
      const visible = show && span > 0 && frame >= 0 && frame <= span;
      playhead.hidden = !visible;
      if (!visible) return;
      playhead.style.left = `${Math.max(0, Math.min(100, (frame / span) * 100))}%`;
      playhead.dataset.timecode = this.formatPosition(frame);
      playhead.title = "Playhead · " + playhead.dataset.timecode;
    };
    const relativeFrame = songPositionActive
      ? this.songRecordFrame
      : sequence?.sourceStartFrame === undefined
        ? this.currentFrame
        : this.wrapFrame(this.currentFrame - sequence.sourceStartFrame);
    position(this.songPlayhead, relativeFrame, this.songPlayheadSpan);
    const projectRange = this.projectPlayheadRange;
    position(this.projectPlayhead, this.currentFrame - (projectRange?.minimum || 0), projectRange?.span || 0);
  }

  updateDisplays() {
    if (!this.core) return;
    this.updateClocks();
    const listening = Boolean(this.mediaStream);
    const inputStatus = this.locked ? "LTC locked" : listening ? "Listening · waiting for LTC" : "LTC input stopped";
    $("#timecode-settings-status").textContent = this.locked ? "LTC locked" : listening ? "Listening" : "Input stopped";
    $("#timecode-control-input").textContent = inputStatus;
    $("#timecode-control-status").textContent = this.playbackMode === "ltc" ? "LTC armed" : this.playbackMode === "test" ? "Test playing" : this.playbackMode === "manual" ? "Manual show" : "Disarmed";
    $("#timecode-triggered-event").textContent = this.triggeredEventLabel || "No event triggered";
    $("#timecode-triggered-event").title = this.triggeredEventLabel || "No event triggered";
    $("#timecode-incoming-clock").textContent = this.lastIncomingFrame === null ? "--:--:--:--" : this.core.formatTimecode(this.lastIncomingFrame, this.program.frameRate);
    $("#timecode-arm-ltc").setAttribute("aria-pressed", String(this.playbackMode === "ltc"));
    $("#timecode-arm-ltc").textContent = this.playbackMode === "ltc" ? "Disarm LTC" : "Arm LTC";
    $("#timecode-settings-status").dataset.tone = this.locked ? "success" : "";
    const liveRecord = $("#timecode-live-record");
    liveRecord.disabled = !this.canRecordLiveCue();
    liveRecord.title = this.remoteApiRecording?.active && this.remoteApiRecording.sequenceId === this.sequence?.id
      ? "Recording is armed. Authenticated API cue, hit, chase, and light actions will be saved on this timeline."
      : this.songRecording
      ? "Lighting triggers, programmer changes, and authenticated API actions are timestamped against this song's recording clock."
      : this.canRecordLiveCue()
        ? "Record button in Program, saved effects, and authenticated API actions will add events at the current LTC position."
        : "Start song recording, or select a song, arm LTC, and wait for signal lock to record live lighting actions.";
    this.updateSongRecordControls();
  }
}

function $(selector) { return document.querySelector(selector); }

function option(value, text) {
  const node = document.createElement("option");
  node.value = value;
  node.textContent = text;
  return node;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, className) {
  const node = element("button", className, text);
  node.type = "button";
  return node;
}
