(() => {
  "use strict";

  const API = "/api/v1";
  const VIEWS = { "/admin": "console", "/admin/playback": "playback", "/admin/timelines": "playback", "/admin/deck": "deck", "/admin/setup": "setup", "/admin/monitor": "monitor", "/admin/settings": "settings" };
  const state = {
    lights: [],
    wledUrlDrafts: new Map(),
    dmxProfiles: [],
    dmxStatus: null,
    artnetStatus: null,
    dmxPatchSignature: "",
    editingDmxProfile: null,
    dmxPatchFixtureId: "",
    scenes: [],
    stacks: [],
    playbackFaders: [],
    selectedCueIds: new Set(),
    cueClipboard: [],
    activeCueStackId: null,
    editorUndo: [],
    editorRedo: [],
    applyingEditorSnapshot: false,
    draggingCueId: null,
    draggingCueStackId: null,
    settings: {},
    status: null,
    selected: new Set(),
    selectedGuestIds: new Set(),
    programmerGuestTarget: false,
    programmerGuestSection: null,
    fixturePageId: "",
    selectedFixtureGroupId: "",
    deferredInstall: null,
    metricsTimer: null,
    cloudflaredTimer: null,
    cuePlaybackTimer: null,
    rosterTimer: null,
    metrics: null,
    guests: null,
    history: null,
    mediaAssets: [],
    selectedMediaId: null,
    timecodeConsole: null,
    masterWheelControl: false,
    blackoutActive: false,
    blackoutRestoreIds: [],
    liveApplyTimer: null,
    liveApplyInFlight: false,
    liveApplySettled: Promise.resolve(),
    liveApplyQueued: false,
    activeCueId: null,
    activeCueReleased: false,
    footerActiveCueId: null,
    footerActiveCueReleased: false,
    cueReleaseInFlight: false,
    clearAfterApply: false,
    programmerAttributes: new Set(["intensity", "effect"]),
    draggingFixtureId: null,
    tapTimes: [],
    currentBpm: null,
    programmer: { on: false, brightness: 0, brightnessTouched: false, color: "#000000", colors: ["#000000", "#000000", "#000000"], colorTransition: "snap", colorTransitions: ["snap", "snap", "snap"], colorStepMs: 750, pattern: "solid", speed: 0, fadeMs: 1000, layers: [], mediaOpacity: 0, mediaTouched: false },
  };
  const $ = (selector) => document.querySelector(selector);
  const toast = $("#toast");
  const consoleFooter = $("#console-footer");
  const statusElement = $("#portal-status");
  let toastTimer = null;
  let authRefreshPromise = null;

  function updateToastFooterOffset() {
    if (!consoleFooter) return;
    const footerHeight = Math.ceil(consoleFooter.getBoundingClientRect().height);
    document.documentElement.style.setProperty("--console-footer-height", `${footerHeight}px`);
  }
  if (consoleFooter) {
    updateToastFooterOffset();
    if (typeof window.ResizeObserver === "function") {
      new window.ResizeObserver(updateToastFooterOffset).observe(consoleFooter);
    }
    window.addEventListener("resize", updateToastFooterOffset, { passive: true });
  }

  function setStatus(message, tone = "") {
    statusElement.textContent = message;
    statusElement.dataset.tone = tone;
  }
  function notify(message, tone = "") {
    if (toastTimer) window.clearTimeout(toastTimer);
    toast.textContent = message;
    toast.dataset.tone = tone;
    toast.hidden = false;
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, 4200);
  }
  function isEditorMutation(path, method) {
    const verb = method.toUpperCase();
    if (path === "/timecode/program" && verb === "PUT") return true;
    if (path === "/shows/import" && verb === "POST") return true;
    if (path === "/scenes" && verb === "POST") return true;
    if (/^\/scenes\/[^/]+$/.test(path) && ["PATCH", "DELETE"].includes(verb)) return true;
    if (path === "/cue-stacks" && verb === "POST") return true;
    if (/^\/cue-stacks\/[^/]+$/.test(path) && ["PATCH", "DELETE"].includes(verb)) return true;
    if (path === "/cue-stacks/order" && verb === "PUT") return true;
    if (/^\/cue-stacks\/[^/]+\/(cues\/order|timeline)$/.test(path) && verb === "PUT") return true;
    if (path === "/chases" && verb === "POST") return true;
    if (/^\/chases\/[^/]+$/.test(path) && ["PATCH", "DELETE"].includes(verb)) return true;
    if (path === "/hits" && verb === "POST") return true;
    if (/^\/hits\/[^/]+$/.test(path) && ["PATCH", "DELETE"].includes(verb)) return true;
    if (path === "/macros" && verb === "POST") return true;
    if (/^\/macros\/[^/]+$/.test(path) && ["PATCH", "DELETE"].includes(verb)) return true;
    return false;
  }
  async function fetchEditorSnapshot() {
    const response = await fetch(API + "/editor/snapshot", { credentials: "same-origin", headers: { Accept: "application/json", "X-WebGlow-Console": "true" }, cache: "no-store" });
    if (!response.ok) throw new Error("Unable to save the current programming state for undo.");
    return response.json();
  }
  function updateEditorHistoryButtons() {
    const undo = $("#editor-history-undo");
    const redo = $("#editor-history-redo");
    if (undo) undo.disabled = state.editorUndo.length === 0;
    if (redo) redo.disabled = state.editorRedo.length === 0;
  }
  async function api(path, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    let editorSnapshot = null;
    if (!state.applyingEditorSnapshot && isEditorMutation(path, method)) {
      try { editorSnapshot = await fetchEditorSnapshot(); }
      catch (error) { console.warn("Editor undo snapshot was unavailable.", error); }
    }
    const response = await fetch(API + path, {
      method,
      credentials: "same-origin",
      headers: options.body === undefined
        ? { Accept: "application/json", "X-WebGlow-Console": "true" }
        : { Accept: "application/json", "Content-Type": "application/json", "X-WebGlow-Console": "true" },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: "no-store",
    });
    const body = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = new Error(body?.error?.message || "Request failed (" + response.status + ").");
      error.status = response.status;
      throw error;
    }
    if (editorSnapshot) {
      state.editorUndo.push(editorSnapshot);
      if (state.editorUndo.length > 50) state.editorUndo.shift();
      state.editorRedo = [];
      updateEditorHistoryButtons();
    }
    if (method !== "GET" && state.history) {
      window.setTimeout(() => { void loadHistory(!$("#command-history-panel").hidden).catch(() => undefined); }, 0);
    }
    if (response.status === 204) return undefined;
    return body;
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(text, className) {
    const node = element("button", className || "console-button subtle-button", text);
    node.type = "button";
    return node;
  }
  function refreshAuthStatusAndShowLogin() {
    if (authRefreshPromise) return authRefreshPromise;
    authRefreshPromise = api("/auth/status")
      .then((status) => { state.status = status; showAuth(); })
      .catch(() => { showAuth(); })
      .finally(() => { authRefreshPromise = null; });
    return authRefreshPromise;
  }
  function handleError(error, inline) {
    const unauthorized = error?.status === 401;
    const message = unauthorized
      ? "Your portal session could not be verified. Sign in with your portal username and password; Bearer tokens are only for external API clients."
      : error instanceof Error ? error.message : "The request could not be completed.";
    if (inline) {
      inline.textContent = message;
      if (unauthorized) void refreshAuthStatusAndShowLogin();
      return;
    }
    setStatus(message, "error");
    notify(message, "error");
    if (unauthorized) void refreshAuthStatusAndShowLogin();
  }
  function displayUrl(id) {
    const base = state.settings.publicBaseUrl || window.location.origin;
    return new URL("display/" + encodeURIComponent(id), base.replace(/\/$/, "") + "/").toString();
  }
  function guestJoinUrl() {
    const base = state.settings.publicBaseUrl || window.location.origin;
    return new URL("/", base).toString();
  }
  async function copyText(value) {
    const text = String(value ?? "");
    if (typeof window.webglowDesktop?.writeClipboardText === "function") {
      try {
        await window.webglowDesktop.writeClipboardText(text);
        return true;
      } catch {
        // Fall through to the browser clipboard paths if desktop IPC is unavailable.
      }
    }
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Clipboard API access can be unavailable outside a secure browser context.
    }

    const helper = document.createElement("textarea");
    const previousFocus = document.activeElement;
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.setAttribute("aria-hidden", "true");
    helper.tabIndex = -1;
    Object.assign(helper.style, {
      position: "fixed",
      top: "0",
      left: "0",
      width: "1px",
      height: "1px",
      padding: "0",
      border: "0",
      opacity: "0",
      fontSize: "16px",
    });
    document.body.append(helper);
    let copied = false;
    try {
      helper.focus({ preventScroll: true });
      helper.select();
      helper.setSelectionRange(0, helper.value.length);
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      helper.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    }
    if (!copied) notify("Could not copy to the clipboard. Select the displayed text and copy it manually.", "error");
    return copied;
  }
  function apiCallControl(title, method, path, body, additionalRequests = []) {
    const control = element("div", "api-call-control");
    const trigger = button("API", "api-call-trigger");
    trigger.title = "Click for API examples, or right-click this item";
    trigger.setAttribute("aria-label", "Show API call for " + title);
    trigger.addEventListener("click", () => openApiCallDialog(title, [{ method, path, body }, ...additionalRequests]));
    control.append(trigger);
    return control;
  }
  window.webglowApiCallControl = apiCallControl;
  function openApiCallDialog(title, requests) {
    const dialog = $("#api-call-dialog");
    const root = $("#api-call-dialog-requests");
    const base = state.settings.publicBaseUrl || window.location.origin;
    const quoteShell = (value) => "'" + String(value).replaceAll("'", "'\\''") + "'";
    $("#api-call-dialog-title").textContent = title;
    root.replaceChildren();
    requests.forEach((request) => {
      const url = new URL(API + request.path, base).toString();
      const serializedBody = request.body === undefined ? "" : JSON.stringify(request.body, null, 2);
      const curl = [
        "curl --request " + request.method + " " + quoteShell(url),
        "  --header 'Authorization: Bearer <YOUR_TOKEN>'",
        ...(request.body === undefined ? [] : ["  --header 'Content-Type: application/json'", "  --data-raw " + quoteShell(serializedBody)]),
      ].join(" \\\n");
      const example = element("article", "api-call-request");
      if (request.label) example.append(element("strong", "", request.label));
      example.append(element("code", "api-call-endpoint", request.method + " " + url));
      if (serializedBody) example.append(element("pre", "api-call-body", serializedBody));
      const actions = element("div", "api-call-actions");
      const copyUrl = button("Copy URL", "api-call-copy");
      copyUrl.addEventListener("click", async () => { if (await copyText(url)) notify("API URL copied.", "success"); });
      const copy = button("Copy cURL", "api-call-copy");
      copy.addEventListener("click", async () => { if (await copyText(curl)) notify("API cURL copied. Replace <YOUR_TOKEN> with your Bearer token.", "success"); });
      actions.append(copyUrl, copy);
      example.append(actions);
      root.append(example);
    });
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
  $("#api-call-dialog-close").addEventListener("click", () => $("#api-call-dialog").close());
  $("#wled-preset-close").addEventListener("click", () => $("#wled-preset-dialog").close());
  $("#wled-preset-dialog").addEventListener("click", (event) => { if (event.target === event.currentTarget) event.currentTarget.close(); });
  $("#wled-preset-select").addEventListener("change", () => { $("#wled-preset-apply").disabled = !$("#wled-preset-select").value; });
  $("#wled-preset-refresh").addEventListener("click", () => { const id = $("#wled-preset-dialog").dataset.lightId; if (id) void loadWledPresetChoices(id); });
  $("#wled-preset-target").addEventListener("change", () => {
    const lightId = $("#wled-preset-target").value;
    const light = state.lights.find((candidate) => candidate.id === lightId);
    if (!light || light.kind !== "wled") return;
    $("#wled-preset-dialog").dataset.lightId = lightId;
    $("#wled-preset-title").textContent = "WLED presets · " + light.name;
    void loadWledPresetChoices(lightId);
  });
  $("#wled-preset-apply").addEventListener("click", async () => {
    const dialog = $("#wled-preset-dialog");
    const lightId = dialog.dataset.lightId;
    const presetId = Number($("#wled-preset-select").value);
    if (!lightId || !Number.isInteger(presetId)) return;
    try {
      const result = await api("/lights/" + encodeURIComponent(lightId) + "/wled/preset", { method: "POST", body: { presetId } });
      const index = state.lights.findIndex((light) => light.id === lightId);
      if (index >= 0 && result.light) state.lights[index] = result.light;
      $("#wled-preset-status").textContent = `Active on WLED: preset ${result.activePreset.id} · ${result.activePreset.name}`;
      $("#wled-preset-off").disabled = false;
      renderFixtureGrid(); renderSetupLights();
      notify(`WLED preset ${result.activePreset.id} · ${result.activePreset.name} triggered.`, "success");
    } catch (error) { handleError(error); }
  });
  $("#wled-preset-off").addEventListener("click", async () => {
    const dialog = $("#wled-preset-dialog");
    const lightId = dialog.dataset.lightId;
    if (!lightId) return;
    try {
      const result = await api("/lights/" + encodeURIComponent(lightId) + "/wled/preset", { method: "POST", body: { presetId: null } });
      const index = state.lights.findIndex((light) => light.id === lightId);
      if (index >= 0 && result.light) state.lights[index] = result.light;
      $("#wled-preset-status").textContent = "Preset off · WLED segment returned to Solid.";
      $("#wled-preset-select").value = "";
      $("#wled-preset-off").disabled = true;
      renderFixtureGrid(); renderSetupLights();
      notify("WLED preset stopped; the segment is now using Solid.", "success");
    } catch (error) { handleError(error); }
  });
  $("#api-call-dialog").addEventListener("click", (event) => {
    if (event.target === event.currentTarget) event.currentTarget.close();
  });
  $("#resource-name-close").addEventListener("click", () => $("#resource-name-dialog").close("cancel"));
  $("#resource-name-cancel").addEventListener("click", () => $("#resource-name-dialog").close("cancel"));
  $("#resource-name-dialog").addEventListener("click", (event) => {
    if (event.target === event.currentTarget) event.currentTarget.close("cancel");
  });
  const resourceContextMenu = element("div", "resource-context-menu");
  resourceContextMenu.hidden = true;
  resourceContextMenu.setAttribute("role", "menu");
  resourceContextMenu.setAttribute("aria-label", "Item actions");
  document.body.append(resourceContextMenu);
  function closeResourceContextMenu() {
    resourceContextMenu.hidden = true;
    resourceContextMenu.replaceChildren();
  }
  function addContextMenuAction(label, action, destructive = false) {
    const control = button(label, "resource-context-menu-action" + (destructive ? " destructive" : ""));
    control.setAttribute("role", "menuitem");
    control.addEventListener("click", () => {
      closeResourceContextMenu();
      action();
    });
    resourceContextMenu.append(control);
  }
  document.addEventListener("contextmenu", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const resource = target?.closest(".fixture-item, .fixture-group-entry, .guest-section-card, .fixture-page-tab, .cue-stack-tab, .cue-row, .effect-list-row, .timecode-sequence-card, .playback-fader-card, .setup-row, .dmx-profile-card, .media-card");
    const trigger = resource?.querySelector(".api-call-trigger");
    const deleteControl = resource?.querySelector("[data-context-delete]");
    let apiAction = trigger ? () => trigger.click() : null;
    let deleteAction = deleteControl ? () => deleteControl.click() : null;
    let deleteLabel = "Delete…";
    let fixtureCopyAction = null;
    let fixtureCopyLabel = "Copy selected attributes to programmer";
    let fixtureMergePasteAction = null;
    let fixtureMergePasteLabel = "Paste programmer attributes here · merge";
    let fixtureOverwriteAction = null;
    let freeShowAction = null;
    const resourceKind = resource?.dataset.contextResource;
    const resourceId = resource?.dataset.resourceId;
    const renameableResources = ["cue", "cue-stack", "fixture-group", "fixture-page", "fixture", "dmx-profile", "sequence", "chase", "hit", "macro", "playback-fader"];
    const renameAction = renameableResources.includes(resourceKind) && resourceId ? () => { void renameResourceFromContext(resourceKind, resourceId); } : null;
    if (resourceKind === "fixture") {
      const light = state.lights.find((candidate) => candidate.id === resourceId);
      if (light) {
        if (!apiAction) apiAction = () => openApiCallDialog("Fixture · " + light.name, fixtureApiRequests(light));
        const selectedAttributes = selectedFixtureAttributes(light);
        if (selectedAttributes.length) {
          fixtureCopyLabel = "Copy " + formatFixtureAttributes(selectedAttributes) + " to programmer";
          fixtureCopyAction = () => copyFixtureAttributesToProgrammer(light);
        }
        const pasteAttributes = selectedAttributesForPaste(light);
        if (pasteAttributes.length) {
          fixtureMergePasteLabel = "Paste " + formatFixtureAttributes(pasteAttributes) + " · merge";
          fixtureMergePasteAction = () => { void pasteProgrammerToFixture(light, "merge"); };
        }
        fixtureOverwriteAction = () => { void pasteProgrammerToFixture(light, "overwrite"); };
      }
    }
    if (resourceKind === "cue") {
      const scene = state.scenes.find((candidate) => candidate.id === resourceId);
      if (scene) {
        apiAction = () => openApiCallDialog("Cue " + scene.id + " · " + scene.name, cueApiRequests(scene));
        freeShowAction = () => openCueApiModal(scene);
      }
    }
    if (resourceKind === "hit") {
      const hit = state.timecodeConsole?.program?.hits?.find((candidate) => candidate.id === resourceId);
      if (hit) {
        apiAction = () => openApiCallDialog("HIT · " + hit.name, [
          { label: "Trigger HIT", method: "POST", path: "/hits/" + encodeURIComponent(hit.id) + "/trigger" },
        ]);
        freeShowAction = () => openFreeShowTriggerModal("hit", hit);
      }
    }
    if (resourceKind === "sequence") {
      const sequence = state.timecodeConsole?.program?.sequences?.find((candidate) => candidate.id === resourceId);
      if (sequence) {
        apiAction = () => openApiCallDialog("Song timeline · " + sequence.name, [
          { label: "Start at zero", method: "POST", path: "/timecode/sequences/" + encodeURIComponent(sequence.id) + "/playback", body: { action: "go", positionMs: 0 } },
          { label: "Start at 42 seconds", method: "POST", path: "/timecode/sequences/" + encodeURIComponent(sequence.id) + "/playback", body: { action: "go", positionMs: 42000 } },
          { label: "Pause timeline", method: "POST", path: "/timecode/sequences/" + encodeURIComponent(sequence.id) + "/playback", body: { action: "pause" } },
          { label: "Stop timeline", method: "POST", path: "/timecode/sequences/" + encodeURIComponent(sequence.id) + "/playback", body: { action: "stop" } },
        ]);
        freeShowAction = () => openFreeShowTriggerModal("sequence", sequence);
      }
    }
    if (resourceKind === "playback-fader") {
      const fader = state.playbackFaders.find((candidate) => candidate.id === resourceId);
      if (fader) {
        deleteLabel = "Remove fader…";
        deleteAction = () => { void removePlaybackFader(fader.id); };
        apiAction = () => openApiCallDialog("Playback fader · " + fader.name, [
          { label: "GO / trigger", method: "POST", path: "/playback/faders/" + encodeURIComponent(fader.id) + "/control", body: { action: fader.targetType === "stack" ? "go" : "trigger" } },
          { label: "Back / release", method: "POST", path: "/playback/faders/" + encodeURIComponent(fader.id) + "/control", body: { action: fader.targetType === "stack" ? "back" : "release" } },
          { label: "FreeShow control key", method: "GET", path: "/playback/faders/" + encodeURIComponent(fader.id) + "/trigger-token" },
        ]);
        freeShowAction = () => openFreeShowTriggerModal("fader", fader);
      }
    }
    if (resourceKind === "cue-stack") {
      const stack = state.stacks.find((candidate) => candidate.id === resourceId);
      if (stack) {
        const path = "/cue-stacks/" + encodeURIComponent(stack.id);
        apiAction = () => openApiCallDialog("Cue stack · " + stack.name, [
          { label: "GO next cue", method: "POST", path: path + "/go" },
          { label: "Back to previous cue", method: "POST", path: path + "/back" },
        ]);
        deleteAction = () => { void deleteCueStackById(stack.id); };
        if (stack.id === "main") deleteLabel = "Delete Main stack…";
      }
    }
    if (resourceKind === "fixture-group") {
      const group = (state.settings.fixtureGroups || []).find((candidate) => candidate.id === resourceId);
      if (group) deleteAction = () => { void deleteFixtureGroup(group); };
    }
    if (resourceKind === "dmx-profile") {
      const profile = state.dmxProfiles.find((candidate) => candidate.id === resourceId);
      if (profile) apiAction = () => openApiCallDialog("DMX profile · " + profile.name, [
        { label: "List DMX profiles", method: "GET", path: "/dmx/profiles" },
        { label: "Update profile", method: "PATCH", path: "/dmx/profiles/" + encodeURIComponent(profile.id), body: { name: profile.name, channels: profile.channels } },
        { label: "Delete profile", method: "DELETE", path: "/dmx/profiles/" + encodeURIComponent(profile.id) },
      ]);
    }
    if (resourceKind === "media") {
      const asset = state.mediaAssets.find((candidate) => candidate.id === resourceId);
      if (asset) apiAction = () => openApiCallDialog(asset.name || "Media asset · " + asset.id, [
        { label: "List media assets", method: "GET", path: "/media" },
        ...(!asset.builtIn ? [{ label: "Delete media asset", method: "DELETE", path: "/media/" + encodeURIComponent(asset.id) }] : []),
      ]);
    }
    if (resourceKind === "fixture-page" || resource?.dataset.contextDelete === "fixture-page") {
      const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
      const pageId = resourceId || resource?.dataset.pageId;
      if (pages.length > 1) deleteAction = () => { void deleteFixturePage(pageId); };
    }
    if (resourceKind === "sequence") deleteAction = () => { void state.timecodeConsole?.deleteResource("sequence", resourceId); };
    if (!apiAction && !freeShowAction && !renameAction && !deleteAction) return;
    event.preventDefault();
    closeResourceContextMenu();
    if (apiAction) addContextMenuAction("Show API calls", apiAction);
    if (fixtureCopyAction) addContextMenuAction(fixtureCopyLabel, fixtureCopyAction);
    if (fixtureMergePasteAction) addContextMenuAction(fixtureMergePasteLabel, fixtureMergePasteAction);
    if (fixtureOverwriteAction) addContextMenuAction("Overwrite fixture look from programmer", fixtureOverwriteAction);
    if (freeShowAction) addContextMenuAction("FreeShow trigger key…", freeShowAction);
    if (renameAction) addContextMenuAction("Rename…", renameAction);
    if (deleteAction) addContextMenuAction(deleteLabel, deleteAction, true);
    resourceContextMenu.hidden = false;
    const bounds = resourceContextMenu.getBoundingClientRect();
    resourceContextMenu.style.left = Math.max(8, Math.min(event.clientX, window.innerWidth - bounds.width - 8)) + "px";
    resourceContextMenu.style.top = Math.max(8, Math.min(event.clientY, window.innerHeight - bounds.height - 8)) + "px";
    resourceContextMenu.querySelector("button")?.focus({ preventScroll: true });
  });

  function selectedFixtureAttributes(light) {
    const capabilities = lightCapabilities(light);
    return ["intensity", "colour", "effect"].filter((attribute) => state.programmerAttributes.has(attribute) && (
      attribute === "intensity" ? capabilities.intensity : attribute === "colour" ? capabilities.color : capabilities.effects
    ));
  }
  function selectedAttributesForPaste(light) {
    return selectedFixtureAttributes(light);
  }
  function copyFixtureAttributesToProgrammer(light) {
    const attributes = selectedFixtureAttributes(light);
    if (!attributes.length) {
      notify("Select at least one attribute supported by this fixture.", "error");
      return;
    }
    const source = light.state;
    const next = { ...state.programmer };
    if (attributes.includes("intensity")) {
      next.on = source.on;
      next.brightness = source.brightness;
    }
    if (attributes.includes("colour")) next.color = source.color;
    if (attributes.includes("effect")) {
      next.pattern = source.pattern || "solid";
      next.speed = source.speed ?? 50;
      next.colors = Array.isArray(source.colors) && source.colors.length >= 2
        ? [...source.colors]
        : [source.color || "#FFFFFF", source.color || "#FFFFFF"];
      next.colorTransition = source.colorTransition || "snap";
      next.colorTransitions = Array.isArray(source.colorTransitions) ? [...source.colorTransitions] : [];
      next.colorStepMs = source.colorStepMs ?? 750;
      next.phaseOffset = source.phaseOffset ?? 0;
      next.layers = Array.isArray(source.layers) ? source.layers.map((layer) => ({ ...layer })) : [];
      next.mediaUrl = source.mediaUrl || null;
      next.mediaKind = source.mediaKind || null;
      next.mediaOpacity = source.mediaOpacity ?? 100;
    }
    setProgrammerInputs(next);
    updateMultiChaseControls();
    updateProgrammerCapabilities();
    notify("Copied " + formatFixtureAttributes(attributes) + " from “" + light.name + "” to the programmer. Output was not changed.", "success");
  }
  function formatFixtureAttributes(attributes) {
    const labels = { intensity: "dimmer", colour: "colour", effect: "effect" };
    return attributes.map((attribute) => labels[attribute] || attribute).join(" + ");
  }
  function programmerEffectPatch(programmer) {
    const palettePattern = programmer.pattern === "multi-chase" || programmer.pattern === "color-chase";
    return {
      pattern: programmer.pattern || "solid",
      speed: programmer.speed ?? 50,
      colors: palettePattern && Array.isArray(programmer.colors) && programmer.colors.length >= 2 ? programmer.colors : null,
      colorTransition: programmer.colorTransition || "snap",
      colorTransitions: palettePattern && Array.isArray(programmer.colorTransitions) && programmer.colorTransitions.length >= 2 ? programmer.colorTransitions : null,
      colorStepMs: programmer.colorStepMs ?? 750,
      phaseOffset: programmer.phaseOffset ?? 0,
      layers: Array.isArray(programmer.layers) ? programmer.layers : [],
      mediaUrl: programmer.mediaUrl || null,
      mediaKind: programmer.mediaKind || null,
      mediaOpacity: programmer.mediaOpacity ?? 100,
    };
  }
  function programmerPatchForFixture(light, mode) {
    const overwrite = mode === "overwrite";
    const capabilities = lightCapabilities(light);
    const attributes = overwrite
      ? ["intensity", "colour", "effect"].filter((attribute) => attribute === "intensity" ? capabilities.intensity : attribute === "colour" ? capabilities.color : capabilities.effects)
      : selectedAttributesForPaste(light);
    const programmer = effectiveProgrammer();
    const patch = { fadeMs: programmer.fadeMs };
    if (attributes.includes("intensity")) {
      patch.on = programmer.on;
      patch.brightness = programmer.brightness;
    }
    if (attributes.includes("colour")) patch.color = programmer.color;
    if (attributes.includes("effect")) Object.assign(patch, programmerEffectPatch(programmer));
    return { attributes, patch };
  }
  async function pasteProgrammerToFixture(light, mode) {
    const { attributes, patch } = programmerPatchForFixture(light, mode);
    if (!attributes.length) {
      notify("Select an attribute supported by “" + light.name + "” before pasting.", "error");
      return;
    }
    try {
      const result = await api("/lights/" + encodeURIComponent(light.id), { method: "PATCH", body: patch });
      const updated = result?.light || result;
      state.lights = state.lights.map((candidate) => candidate.id === light.id ? updated : candidate);
      renderFixtureGrid();
      renderSetupLights();
      updateProgrammerCapabilities();
      notify(mode === "overwrite"
        ? "Overwrote “" + light.name + "” with the complete programmer look."
        : "Merged " + formatFixtureAttributes(attributes) + " into “" + light.name + "”; other attributes were preserved.", "success");
    } catch (error) { handleError(error); }
  }

  function promptResourceName(title, currentName) {
    const dialog = $("#resource-name-dialog");
    const input = $("#resource-name-value");
    $("#resource-name-title").textContent = title;
    dialog.returnValue = "";
    input.value = currentName;
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => resolve(dialog.returnValue === "save" ? input.value.trim() : null), { once: true });
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      window.requestAnimationFrame(() => { input.focus(); input.select(); });
    });
  }
  async function renameResourceFromContext(kind, id) {
    if (["chase", "hit", "macro", "sequence"].includes(kind)) {
      await state.timecodeConsole?.renameResource(kind, id);
      return;
    }
    if (kind === "cue") {
      const scene = state.scenes.find((candidate) => candidate.id === id);
      if (!scene) return;
      const name = window.prompt("Rename cue", scene.name)?.trim();
      if (!name || name === scene.name) return;
      try {
        const result = await api("/scenes/" + encodeURIComponent(id), { method: "PATCH", body: { name } });
        state.scenes = state.scenes.map((candidate) => candidate.id === id ? result.scene : candidate);
        renderCueList();
        notify("Cue renamed.", "success");
      } catch (error) { handleError(error); }
      return;
    }
    if (kind === "cue-stack") {
      const stack = state.stacks.find((candidate) => candidate.id === id);
      if (!stack) return;
      const name = await promptResourceName("Rename cue stack", stack.name);
      if (!name || name === stack.name) return;
      try {
        const result = await api("/cue-stacks/" + encodeURIComponent(id), { method: "PATCH", body: { name } });
        state.stacks = state.stacks.map((candidate) => candidate.id === id ? result.stack : candidate);
        renderCueList();
        notify("Cue stack renamed.", "success");
      } catch (error) { handleError(error); }
      return;
    }
    if (kind === "playback-fader") {
      const fader = state.playbackFaders.find((candidate) => candidate.id === id);
      if (!fader) return;
      const name = await promptResourceName("Rename playback fader", fader.name);
      if (!name || name === fader.name) return;
      try {
        const faders = state.playbackFaders.map((candidate) => candidate.id === id ? { ...candidate, name } : candidate);
        const result = await api("/playback/faders", { method: "PUT", body: { faders } });
        state.playbackFaders = result.faders || faders;
        renderPlaybackFaderDeck();
        notify("Playback fader renamed.", "success");
      } catch (error) { handleError(error); }
      return;
    }
    if (kind === "fixture-group") {
      const group = (state.settings.fixtureGroups || []).find((candidate) => candidate.id === id);
      if (!group) return;
      const name = window.prompt("Rename fixture group", group.name)?.trim();
      if (!name || name === group.name) return;
      try { await persistFixtureGroupUpdate(group, { name }, "renamed"); }
      catch (error) { handleError(error); }
      return;
    }
    if (kind === "fixture") {
      const light = state.lights.find((candidate) => candidate.id === id);
      if (!light) return;
      const name = window.prompt("Rename fixture", light.name)?.trim();
      if (!name || name === light.name) return;
      try {
        const updated = await api("/lights/" + encodeURIComponent(id), { method: "PATCH", body: { name } });
        state.lights = state.lights.map((candidate) => candidate.id === id ? { ...candidate, ...updated } : candidate);
        renderFixtureGrid();
        renderSetupLights();
        notify("Fixture renamed.", "success");
      } catch (error) { handleError(error); }
      return;
    }
    if (kind === "dmx-profile") {
      const profile = state.dmxProfiles.find((candidate) => candidate.id === id);
      if (!profile || profile.builtIn) return;
      const name = window.prompt("Rename DMX profile", profile.name)?.trim();
      if (!name || name === profile.name) return;
      try {
        const result = await api("/dmx/profiles/" + encodeURIComponent(id), { method: "PATCH", body: { name, channels: profile.channels } });
        state.dmxProfiles = state.dmxProfiles.map((candidate) => candidate.id === id ? result.profile : candidate);
        renderDmxSetup();
        renderSetupLights();
        notify("DMX profile renamed.", "success");
      } catch (error) { handleError(error); }
      return;
    }
    if (kind === "fixture-page") {
      const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
      const page = pages.find((candidate) => candidate.id === id);
      if (!page) return;
      const name = window.prompt("Rename fixture page", page.name)?.trim();
      if (!name || name === page.name) return;
      if (pages.some((candidate) => candidate.id !== page.id && candidate.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        notify("Fixture page names must be unique.", "error");
        return;
      }
      page.name = name;
      await persistFixturePages(pages, "Fixture page renamed.");
    }
  }
  document.addEventListener("pointerdown", (event) => {
    if (!resourceContextMenu.hidden && event.target instanceof Node && !resourceContextMenu.contains(event.target)) closeResourceContextMenu();
  });
  window.addEventListener("scroll", closeResourceContextMenu, true);
  window.addEventListener("resize", closeResourceContextMenu);
  function hasExplicitProgrammerTarget() {
    return state.selected.size > 0 || state.selectedGuestIds.size > 0 || state.programmerGuestTarget;
  }
  function selectedProgrammerIds() {
    const phoneIds = state.programmerGuestTarget
      ? state.settings.guestControlMode === "scalable"
        ? state.lights.filter((light) => light.guest && (!state.programmerGuestSection || light.guest.section === state.programmerGuestSection)).map((light) => light.id)
        : state.lights.filter((light) => light.guest).map((light) => light.id)
      : [...state.selectedGuestIds];
    return [...new Set([...state.selected, ...phoneIds])];
  }
  function targetIds() {
    const ids = selectedProgrammerIds();
    if (ids.length) return ids;
    return hasExplicitProgrammerTarget() ? [] : "all";
  }
  function selectedLights() {
    const ids = selectedProgrammerIds();
    if (ids.length) {
      const selected = new Set(ids);
      return state.lights.filter((light) => selected.has(light.id));
    }
    return hasExplicitProgrammerTarget() ? [] : state.lights;
  }
  function lightCapabilities(light) {
    const profileId = light.kind === "dmx" ? light.dmx?.profileId : light.kind === "artnet" ? light.artnet?.profileId : null;
    if (!profileId) return { intensity: true, color: true, effects: true, dimmerOnly: false };
    const profile = state.dmxProfiles.find((candidate) => candidate.id === profileId);
    const channels = profile?.channels || [];
    const functions = new Set(channels.map((channel) => channel.function));
    const color = ["red", "green", "blue"].every((channel) => functions.has(channel));
    const dimmerOnly = channels.length === 1 && functions.has("dimmer");
    return {
      intensity: functions.has("dimmer") || color,
      color,
      effects: !dimmerOnly && (color || functions.has("operation") || functions.has("speed")),
      dimmerOnly,
    };
  }
  function programmerCapabilities(lights = selectedLights()) {
    if (!lights.length) return { intensity: true, color: true, effects: true, dimmerOnly: false };
    const perLight = lights.map(lightCapabilities);
    return {
      intensity: perLight.some((capability) => capability.intensity),
      color: perLight.some((capability) => capability.color),
      effects: perLight.some((capability) => capability.effects),
      dimmerOnly: perLight.every((capability) => capability.dimmerOnly),
      hasDimmerOnly: perLight.some((capability) => capability.dimmerOnly),
    };
  }
  function updateProgrammerCapabilities() {
    const lights = selectedLights();
    const capabilities = programmerCapabilities(lights);
    const wledTargets = lights.filter((light) => light.kind === "wled");
    const wledPresetsButton = $("#programmer-wled-presets");
    wledPresetsButton.disabled = wledTargets.length === 0;
    wledPresetsButton.textContent = wledTargets.length > 1 ? "WLED presets · " + wledTargets.length : "WLED presets";
    wledPresetsButton.title = wledTargets.length > 1
      ? "Choose a selected WLED fixture, then choose one of its saved presets"
      : wledTargets.length === 1 ? "Choose a saved preset for the selected WLED fixture" : "Select a WLED fixture to browse its saved presets";
    const colorTab = document.querySelector('[data-attribute="colour"]');
    const effectTab = document.querySelector('[data-attribute="effect"]');
    const intensityTab = document.querySelector('[data-attribute="intensity"]');
    intensityTab.hidden = !capabilities.intensity;
    colorTab.hidden = !capabilities.color;
    effectTab.hidden = !capabilities.effects;
    $("#programmer-brightness-control").hidden = !capabilities.intensity;
    $("#programmer-colour-controls").hidden = !capabilities.color;
    $("#programmer-speed-control").hidden = !capabilities.effects;
    $("#programmer-pattern-control").hidden = !capabilities.effects;
    $("#programmer-direction-control").hidden = !capabilities.effects;
    $("#programmer-tap-control").hidden = !capabilities.effects;
    $("#programmer-effect-presets").hidden = !capabilities.effects;
    $("#visual-layer-panel").hidden = !capabilities.effects;
    $("#make-chase").hidden = !capabilities.effects;
    const note = $("#programmer-capability-note");
    note.hidden = !capabilities.hasDimmerOnly;
    note.textContent = capabilities.dimmerOnly
      ? "This fixture profile only supports dimmer intensity. Colour and effect controls are unavailable."
      : "Some selected fixtures are dimmer-only. Colour and effects will apply only to fixtures whose profiles support them.";
    updateMultiChaseControls();
  }
  function colorClamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }
  function colorHexToRgb(hex) {
    const value = /^#[0-9A-F]{6}$/i.test(hex) ? hex.slice(1) : "000000";
    return {
      red: Number.parseInt(value.slice(0, 2), 16),
      green: Number.parseInt(value.slice(2, 4), 16),
      blue: Number.parseInt(value.slice(4, 6), 16),
    };
  }
  function colorRgbToHex(red, green, blue) {
    return "#" + [red, green, blue].map((value) => Math.round(colorClamp(Number(value) || 0, 0, 255)).toString(16).padStart(2, "0")).join("").toUpperCase();
  }
  function colorRgbToHsi({ red, green, blue }) {
    const r = red / 255;
    const g = green / 255;
    const b = blue / 255;
    const intensity = (r + g + b) / 3;
    const minimum = Math.min(r, g, b);
    const saturation = intensity === 0 ? 0 : 1 - minimum / intensity;
    const numerator = 0.5 * ((r - g) + (r - b));
    const denominator = Math.sqrt((r - g) ** 2 + (r - b) * (g - b));
    let hue = 0;
    if (denominator > 0.000001) {
      const angle = Math.acos(colorClamp(numerator / denominator, -1, 1)) * 180 / Math.PI;
      hue = b > g ? 360 - angle : angle;
    }
    return {
      hue: Math.round(hue) % 360,
      saturation: Math.round(saturation * 100),
      intensity: Math.round(intensity * 100),
    };
  }
  function colorHsiToHex(hue, saturation, intensity) {
    const h = ((Number(hue) % 360) + 360) % 360;
    const s = colorClamp(Number(saturation) / 100, 0, 1);
    const i = colorClamp(Number(intensity) / 100, 0, 1);
    let red;
    let green;
    let blue;
    const radians = (degrees) => degrees * Math.PI / 180;
    if (h < 120) {
      blue = i * (1 - s);
      red = i * (1 + s * Math.cos(radians(h)) / Math.cos(radians(60 - h)));
      green = 3 * i - (red + blue);
    } else if (h < 240) {
      const sectorHue = h - 120;
      red = i * (1 - s);
      green = i * (1 + s * Math.cos(radians(sectorHue)) / Math.cos(radians(60 - sectorHue)));
      blue = 3 * i - (red + green);
    } else {
      const sectorHue = h - 240;
      green = i * (1 - s);
      blue = i * (1 + s * Math.cos(radians(sectorHue)) / Math.cos(radians(60 - sectorHue)));
      red = 3 * i - (green + blue);
    }
    return colorRgbToHex(red * 255, green * 255, blue * 255);
  }
  function syncProgramColorPicker() {
    const color = $("#program-colour").value.toUpperCase();
    $("#program-color-preview").style.backgroundColor = color;
    $("#program-color-hex").textContent = color;
    const rgb = colorHexToRgb(color);
    const models = { rgb, hsi: colorRgbToHsi(rgb) };
    Object.entries(models).forEach(([model, components]) => {
      const controls = $("#program-color-" + model);
      Object.entries(components).forEach(([channel, value]) => {
        controls.querySelectorAll(`[data-color-channel="${channel}"]`).forEach((input) => { input.value = String(value); });
      });
    });
  }
  function commitProgramColor(color) {
    const picker = $("#program-colour");
    picker.value = /^#[0-9A-F]{6}$/i.test(color) ? color.toUpperCase() : "#000000";
    const normalized = picker.value.toUpperCase();
    const firstPaletteColor = $("#program-color-palette input[type=\"color\"]");
    if (firstPaletteColor) {
      firstPaletteColor.value = normalized;
      const value = firstPaletteColor.closest(".color-picker-row")?.querySelector(".color-picker-value");
      if (value) value.textContent = normalized;
    }
    syncProgramColorPicker();
    syncProgrammerFromInputs();
    updateCommandLine();
    scheduleProgrammerApply();
  }
  function updateProgramColorFromComponent(input) {
    const controls = input.closest("[data-color-controls]");
    const model = controls?.dataset.colorControls;
    const channel = input.dataset.colorChannel;
    const limits = model === "rgb"
      ? { red: [0, 255], green: [0, 255], blue: [0, 255] }
      : model === "hsi" ? { hue: [0, 359], saturation: [0, 100], intensity: [0, 100] } : null;
    const bounds = limits?.[channel];
    if (!controls || !bounds || input.value === "") return;
    const value = Math.round(colorClamp(Number(input.value), bounds[0], bounds[1]));
    if (!Number.isFinite(value)) return;
    controls.querySelectorAll(`[data-color-channel="${channel}"]`).forEach((field) => { field.value = String(value); });
    const componentValue = (name) => Number(controls.querySelector(`input[type="number"][data-color-channel="${name}"]`).value);
    const color = model === "rgb"
      ? colorRgbToHex(componentValue("red"), componentValue("green"), componentValue("blue"))
      : colorHsiToHex(componentValue("hue"), componentValue("saturation"), componentValue("intensity"));
    commitProgramColor(color);
  }
  function setProgramColorMode(mode) {
    const selectedMode = mode === "hsi" ? "hsi" : "rgb";
    $("#program-color-rgb").hidden = selectedMode !== "rgb";
    $("#program-color-hsi").hidden = selectedMode !== "hsi";
    document.querySelectorAll("[data-color-mode]").forEach((button) => {
      const active = button.dataset.colorMode === selectedMode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }
  function effectiveProgrammer() {
    const grand = Number($("#grand-master").value) / 100;
    const rate = Number($("#rate-master").value) / 100;
    const fade = Number($("#fade-master").value) / 100;
    const { mediaTouched: _mediaTouched, brightnessTouched: _brightnessTouched, ...programmer } = state.programmer;
    const brightness = Math.round(state.programmer.brightness * grand);
    return {
      ...programmer,
      on: Boolean(state.programmer.on && brightness > 0),
      brightness,
      speed: Math.min(100, Math.round(state.programmer.speed * rate)),
      fadeMs: Math.round(state.programmer.fadeMs * fade),
    };
  }
  function syncProgrammerFromInputs() {
    const basePattern = $("#program-pattern").value;
    const colors = [...document.querySelectorAll("#program-color-palette input[type=\"color\"]")].map((input) => input.value.toUpperCase());
    const multiChaseEnabled = basePattern === "chase" && state.programmer.pattern === "multi-chase";
    const brightness = Number($("#program-brightness").value);
    const brightnessChanged = Number.isFinite(brightness) && brightness !== state.programmer.brightness;
    state.programmer = {
      ...state.programmer,
      on: brightnessChanged ? brightness > 0 : Boolean(state.programmer.on && brightness > 0),
      brightness,
      brightnessTouched: state.programmer.brightnessTouched || brightnessChanged,
      color: $("#program-colour").value,
      colors: colors.length >= 2 ? colors : ["#2EA8FF", "#FF3D81"],
      colorTransitions: [...document.querySelectorAll("#program-color-palette [data-color-transition]")].map((select) => select.value),
      colorStepMs: Math.round(Math.max(0.1, Math.min(60, Number($("#program-color-step").value) || 0.75)) * 1000),
      pattern: multiChaseEnabled ? "multi-chase" : basePattern,
      speed: Number($("#program-speed").value),
      fadeMs: Number($("#program-fade").value),
      layers: readVisualLayers(),
      ...(state.programmer.mediaTouched ? { mediaUrl: state.programmer.mediaUrl || null, mediaKind: state.programmer.mediaKind || null, mediaOpacity: Number($("#program-media-opacity").value) } : {}),
    };
  }
  const QUICK_EFFECT_PRESETS = {
    chase: { pattern: "chase", speed: 55, fadeMs: 450 },
    "color-chase": {
      pattern: "color-chase", speed: 42, fadeMs: 450,
      colors: ["#38BDF8", "#A78BFA", "#FB7185", "#FBBF24"],
      colorTransitions: ["fade", "ramp-up", "snap", "ramp-down"], colorStepMs: 700,
    },
    "multi-color-chase": {
      pattern: "multi-chase", speed: 42, fadeMs: 450,
      colors: ["#38BDF8", "#A78BFA", "#FB7185", "#FBBF24"],
      colorTransitions: ["fade", "ramp-up", "snap", "ramp-down"], colorStepMs: 700,
    },
    rainbow: { pattern: "rainbow", speed: 34, fadeMs: 500 },
    breathe: { pattern: "breathe", speed: 24, fadeMs: 900 },
    sparkle: { pattern: "twinkle", speed: 64, fadeMs: 250 },
    strobe: { pattern: "strobe", speed: 72, fadeMs: 0 },
    "ramp-up": { pattern: "ramp-up", speed: 30, fadeMs: 650 },
    "ramp-down": { pattern: "ramp-down", speed: 30, fadeMs: 650 },
  };
  function applyQuickEffectPreset(name) {
    const preset = QUICK_EFFECT_PRESETS[name];
    if (!preset) return;
    const multiChase = preset.pattern === "multi-chase";
    $("#program-pattern").value = multiChase ? "chase" : preset.pattern;
    $("#program-speed").value = String(preset.speed);
    $("#program-speed-output").textContent = preset.speed + "%";
    $("#program-fade").value = String(preset.fadeMs);
    persistProgramFadePreference();
    if (preset.colors) {
      state.programmer.colors = [...preset.colors];
      state.programmer.colorTransitions = [...preset.colorTransitions];
      state.programmer.colorStepMs = preset.colorStepMs;
      $("#program-colour").value = preset.colors[0];
      $("#program-color-step").value = String(preset.colorStepMs / 1000);
      renderPalettePickers(preset.colors, preset.colorTransitions);
    }
    state.programmer.pattern = preset.pattern;
    syncProgramColorPicker();
    updateMultiChaseControls();
    syncProgrammerFromInputs();
    document.querySelectorAll("[data-effect-preset]").forEach((button) => {
      button.classList.toggle("active", button.dataset.effectPreset === name);
      button.setAttribute("aria-pressed", String(button.dataset.effectPreset === name));
    });
    updateCommandLine();
    scheduleProgrammerApply();
  }
  function updateMultiChaseControls() {
    const supportsColor = programmerCapabilities(selectedLights()).color;
    const enabled = supportsColor && $("#program-pattern").value === "chase" && state.programmer.pattern === "multi-chase";
    const colorOnly = supportsColor && $("#program-pattern").value === "color-chase";
    const trigger = $("#multi-chase-toggle");
    trigger.setAttribute("aria-pressed", String(enabled));
    trigger.classList.toggle("active", enabled);
    trigger.innerHTML = enabled ? '<span aria-hidden="true">✓</span><span>Multi-colour on</span>' : '<span aria-hidden="true">＋</span><span>Add colours</span>';
    trigger.title = enabled ? "Turn off the multi-colour chase" : "Add colours and automatically select a multi-colour chase";
    trigger.hidden = !supportsColor || colorOnly;
    $("#multi-chase-options").hidden = !supportsColor || (!enabled && !colorOnly);
    $(".multi-chase-palette-heading strong").textContent = colorOnly ? "Colour-change palette · dimmer stays fixed" : "Chase palette";
  }
  function renderPalettePickers(colors, transitions) {
    const root = $("#program-color-palette");
    root.replaceChildren();
    const palette = Array.isArray(colors) && colors.length >= 2 ? colors.slice(0, 8) : ["#2EA8FF", "#FF3D81", "#FFD447"];
    const transitionValues = Array.isArray(transitions) ? transitions : [];
    palette.forEach((color, index) => {
      const row = element("div", "color-picker-row");
      const input = document.createElement("input");
      input.type = "color";
      input.value = /^#[0-9A-F]{6}$/i.test(color) ? color : "#2EA8FF";
      input.setAttribute("aria-label", `Chase colour ${index + 1}`);
      const name = element("span", "color-picker-name", `Colour ${index + 1}`);
      const value = element("code", "color-picker-value", input.value.toUpperCase());
      const transition = document.createElement("select");
      transition.dataset.colorTransition = "";
      transition.setAttribute("aria-label", `Transition from colour ${index + 1} to the next colour`);
      [["snap", "Snap"], ["fade", "Fade"], ["ramp-up", "Ramp up"], ["ramp-down", "Ramp down"]].forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        transition.append(option);
      });
      const savedTransition = transitionValues[index];
      transition.value = ["snap", "fade", "ramp-up", "ramp-down"].includes(savedTransition) ? savedTransition : "snap";
      transition.addEventListener("change", () => { syncProgrammerFromInputs(); scheduleProgrammerApply(); });
      input.addEventListener("input", () => {
        value.textContent = input.value.toUpperCase();
        if (index === 0) {
          $("#program-colour").value = input.value;
          syncProgramColorPicker();
        }
        syncProgrammerFromInputs();
        if (index === 0) updateCommandLine();
        scheduleProgrammerApply();
      });
      const remove = button("×", "console-button subtle-button color-remove");
      remove.title = `Remove colour ${index + 1}`;
      remove.setAttribute("aria-label", `Remove chase colour ${index + 1}`);
      remove.disabled = palette.length <= 2;
      remove.addEventListener("click", () => {
        if (palette.length <= 2) return;
        const next = [...document.querySelectorAll("#program-color-palette input[type=\"color\"]")].map((item) => item.value);
        next.splice(index, 1);
        const nextTransitions = [...document.querySelectorAll("#program-color-palette [data-color-transition]")].map((item) => item.value);
        nextTransitions.splice(index, 1);
        if (index === 0) $("#program-colour").value = next[0];
        renderPalettePickers(next, nextTransitions);
        syncProgramColorPicker();
        syncProgrammerFromInputs();
        if (index === 0) updateCommandLine();
        scheduleProgrammerApply();
      });
      row.append(input, name, value, transition, remove);
      root.append(row);
    });
    $("#program-add-color").disabled = palette.length >= 8;
  }
  function addPaletteColor() {
    const palette = [...document.querySelectorAll("#program-color-palette input[type=\"color\"]")].map((input) => input.value);
    if (palette.length >= 8) return;
    const transitions = [...document.querySelectorAll("#program-color-palette [data-color-transition]")].map((select) => select.value);
    const suggestions = ["#37C9FF", "#FF8A3D", "#B56CFF", "#5AE0A1", "#FFE05A"];
    palette.push(suggestions[(palette.length - 3 + suggestions.length) % suggestions.length]);
    transitions.push("snap");
    renderPalettePickers(palette, transitions);
    syncProgrammerFromInputs();
    scheduleProgrammerApply();
  }
  function readVisualLayers() {
    return [...document.querySelectorAll(".visual-layer-card")].map((card) => ({
      id: card.dataset.layerId,
      pattern: card.querySelector("[data-layer-field=pattern]").value,
      direction: card.querySelector("[data-layer-field=direction]").value,
      color: card.querySelector("[data-layer-field=color]").value.toUpperCase(),
      opacity: Number(card.querySelector("[data-layer-field=opacity]").value),
      density: Number(card.querySelector("[data-layer-field=density]").value),
      size: Number(card.querySelector("[data-layer-field=size]").value),
      speed: Number(card.querySelector("[data-layer-field=speed]").value),
    }));
  }
  function renderVisualLayers(layers = []) {
    const root = $("#program-visual-layers");
    root.replaceChildren();
    const safeLayers = Array.isArray(layers) ? layers.slice(0, 8) : [];
    $("#visual-layer-count").textContent = safeLayers.length + " layer" + (safeLayers.length === 1 ? "" : "s");
    $("#visual-layer-empty").hidden = safeLayers.length > 0;
    $("#program-add-layer").disabled = safeLayers.length >= 8;
    safeLayers.forEach((layer, index) => {
      const card = element("article", "visual-layer-card");
      card.dataset.layerId = layer.id || "layer-" + (index + 1);
      const heading = element("div", "visual-layer-card-heading");
      heading.append(element("strong", "", "Layer " + (index + 1)));
      const remove = button("Remove", "console-button subtle-button");
      remove.setAttribute("aria-label", "Remove visual layer " + (index + 1));
      heading.append(remove);
      const patternLabel = element("label", "console-field");
      patternLabel.append(element("span", "", "Pattern"));
      const pattern = document.createElement("select");
      pattern.dataset.layerField = "pattern";
      [["snowflakes", "Falling snowflakes"], ["squares", "Square grid"], ["orbit", "Rotating circles"], ["bar-sweep", "Moving light bar"]].forEach(([value, label]) => pattern.add(new Option(label, value)));
      pattern.value = ["snowflakes", "squares", "orbit", "bar-sweep"].includes(layer.pattern) ? layer.pattern : "snowflakes";
      patternLabel.append(pattern);
      const directionLabel = element("label", "console-field layer-direction-field");
      directionLabel.append(element("span", "", "Bar direction"));
      const direction = document.createElement("select");
      direction.dataset.layerField = "direction";
      [["top-to-bottom", "Top to bottom"], ["bottom-to-top", "Bottom to top"], ["left-to-right", "Left to right"], ["right-to-left", "Right to left"]].forEach(([value, label]) => direction.add(new Option(label, value)));
      direction.value = ["top-to-bottom", "bottom-to-top", "left-to-right", "right-to-left"].includes(layer.direction) ? layer.direction : "top-to-bottom";
      directionLabel.hidden = pattern.value !== "bar-sweep";
      directionLabel.append(direction);
      const colorLabel = element("label", "console-field layer-color-field");
      colorLabel.append(element("span", "", "Colour"));
      const color = document.createElement("input");
      color.type = "color";
      color.dataset.layerField = "color";
      color.value = /^#[0-9A-F]{6}$/i.test(layer.color) ? layer.color : "#EAF8FF";
      colorLabel.append(color);
      const fields = [
        ["opacity", "Opacity", 0, 100, 1, 68, "%"],
        ["density", "Density", 1, 120, 1, 30, ""],
        ["size", "Size", 8, 100, 1, 48, "%"],
        ["speed", "Speed", 0, 100, 1, 35, "%"],
      ];
      const controls = element("div", "visual-layer-controls");
      fields.forEach(([key, label, min, max, step, fallback, suffix]) => {
        const field = element("label", "console-field layer-range-field");
        const title = element("span", "", label);
        const value = Number.isFinite(Number(layer[key])) ? Number(layer[key]) : fallback;
        const output = element("output", "", String(value) + suffix);
        title.append(document.createTextNode(" "), output);
        const input = document.createElement("input");
        input.type = "range";
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value);
        input.dataset.layerField = key;
        input.addEventListener("input", () => {
          output.textContent = input.value + suffix;
          syncProgrammerFromInputs();
          scheduleProgrammerApply();
        });
        field.append(title, input);
        controls.append(field);
      });
      const handleLayerEdit = () => { syncProgrammerFromInputs(); scheduleProgrammerApply(); };
      pattern.addEventListener("change", () => { directionLabel.hidden = pattern.value !== "bar-sweep"; handleLayerEdit(); });
      direction.addEventListener("change", handleLayerEdit);
      color.addEventListener("input", handleLayerEdit);
      remove.addEventListener("click", () => {
        state.programmer.layers = readVisualLayers().filter((item) => item.id !== card.dataset.layerId);
        renderVisualLayers(state.programmer.layers);
        syncProgrammerFromInputs();
        scheduleProgrammerApply();
      });
      card.append(heading, patternLabel, directionLabel, colorLabel, controls);
      root.append(card);
    });
  }
  function addVisualLayer() {
    const layers = readVisualLayers();
    if (layers.length >= 8) return;
    layers.push({ id: "layer-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6), pattern: "snowflakes", direction: "top-to-bottom", color: "#EAF8FF", opacity: 68, density: 30, size: 48, speed: 35 });
    renderVisualLayers(layers);
    syncProgrammerFromInputs();
    scheduleProgrammerApply();
  }
  function updateFaderOutput(input, output, suffix) {
    output.textContent = input.value + suffix;
  }
  function bindTouchReorder(handle, itemSelector, getId, onDrop) {
    handle.addEventListener("pointerdown", (startEvent) => {
      if (startEvent.pointerType !== "touch" && startEvent.pointerType !== "pen") return;
      const source = handle.closest(itemSelector);
      if (!source) return;
      const startX = startEvent.clientX;
      const startY = startEvent.clientY;
      let dragging = false;
      const cleanup = () => {
        source.classList.remove("touch-reorder-active");
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onEnd);
        document.removeEventListener("pointercancel", onCancel);
      };
      const onMove = (event) => {
        if (!dragging && Math.hypot(event.clientX - startX, event.clientY - startY) < 9) return;
        dragging = true;
        event.preventDefault();
        source.classList.add("touch-reorder-active");
      };
      const onEnd = (event) => {
        cleanup();
        if (!dragging) return;
        event.preventDefault();
        const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(itemSelector);
        if (target && target !== source) onDrop(getId(source), getId(target));
      };
      const onCancel = () => cleanup();
      document.addEventListener("pointermove", onMove, { passive: false });
      document.addEventListener("pointerup", onEnd, { once: true });
      document.addEventListener("pointercancel", onCancel, { once: true });
    });
  }
  function setMasterWheelControl(enabled) {
    state.masterWheelControl = Boolean(enabled);
    $("#master-wheel-control").checked = state.masterWheelControl;
    try { window.localStorage.setItem("webglow.master-wheel-control", String(state.masterWheelControl)); } catch {}
  }
  function syncMasters() {
    updateFaderOutput($("#grand-master"), $("#grand-master-output"), "%");
    updateFaderOutput($("#rate-master"), $("#rate-master-output"), "%");
    updateFaderOutput($("#fade-master"), $("#fade-master-output"), "%");
    $("#header-grand-master").value = $("#grand-master").value;
    updateFaderOutput($("#header-grand-master"), $("#header-grand-master-output"), "%");
    const footerSummary = $("#footer-master-summary");
    const grand = $("#grand-master").value;
    const rate = $("#rate-master").value;
    const fade = $("#fade-master").value;
    footerSummary.textContent = `G ${grand}% · R ${rate}% · F ${fade}%`;
    footerSummary.title = `Grand ${grand}% · Rate ${rate}% · Fade ${fade}%`;
    footerSummary.setAttribute("aria-label", `Grand ${grand} percent, rate ${rate} percent, fade ${fade} percent`);
    updateCommandLine();
  }
  function setFooterPlaybackOpen(open) {
    const panel = $("#footer-playback-panel");
    const toggle = $("#footer-playback-toggle");
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.title = open ? "Close Masters Playback" : "Open Masters Playback";
  }
  function setMasterValues(values) {
    Object.entries(values).forEach(([id, value]) => { $("#" + id).value = String(value); });
    syncMasters();
  }
  function restoreProgramFadePreference() {
    try {
      const saved = window.localStorage.getItem("webglow.program-fade-ms");
      if (saved === null) return;
      const fadeMs = Number(saved);
      if (!Number.isFinite(fadeMs) || fadeMs < 0 || fadeMs > 60_000) return;
      const select = $("#program-fade");
      const value = String(Math.round(fadeMs));
      if (![...select.options].some((option) => option.value === value)) {
        select.add(new Option((Number(value) / 1000) + " s", value));
      }
      select.value = value;
      state.programmer.fadeMs = Number(value);
    } catch {}
  }
  function persistProgramFadePreference() {
    try {
      const fadeMs = Number($("#program-fade").value);
      if (Number.isFinite(fadeMs) && fadeMs >= 0 && fadeMs <= 60_000) {
        window.localStorage.setItem("webglow.program-fade-ms", String(Math.round(fadeMs)));
      }
    } catch {}
  }
  function restoreMasterPreferences() {
    try { setMasterWheelControl(window.localStorage.getItem("webglow.master-wheel-control") === "true"); } catch { setMasterWheelControl(false); }
    try {
      const division = window.localStorage.getItem("webglow.tap-division");
      if (["1", "2", "4", "8"].includes(division)) $("#tap-division").value = division;
    } catch {}
    syncMasters();
  }
  function tapTempo() {
    const now = performance.now();
    state.tapTimes = [...state.tapTimes.filter((time) => now - time < 2500), now].slice(-4);
    if (state.tapTimes.length < 2) {
      notify("Tap again to set tempo.", "success");
      return;
    }
    const intervals = state.tapTimes.slice(1).map((time, index) => time - state.tapTimes[index]);
    const average = intervals.reduce((sum, interval) => sum + interval, 0) / intervals.length;
    const bpm = 60_000 / average;
    state.currentBpm = Math.round(bpm);
    $("#tap-tempo").textContent = "Tap · " + state.currentBpm + " BPM";
    const division = Number($("#tap-division").value) || 1;
    const targetFrequency = bpm / 60 / division;
    const speed = Math.round(Math.max(0, Math.min(100, ((targetFrequency - 0.05) / 2.95) * 100)));
    $("#program-speed").value = String(speed);
    updateFaderOutput($("#program-speed"), $("#program-speed-output"), "%");
    syncProgrammerFromInputs();
    // Tap tempo is an absolute target. Leave the playback rate neutral so a
    // pre-existing Rate master value cannot silently skew the tapped timing.
    setMasterValues({ "rate-master": 100 });
    scheduleProgrammerApply();
    const actualFrequency = 0.05 + (2.95 * speed / 100);
    const isClamped = Math.abs(actualFrequency - targetFrequency) > 0.03;
    notify("Tap tempo " + Math.round(bpm) + " BPM · 1:" + division + " · " + actualFrequency.toFixed(2) + " Hz" + (isClamped ? " (effect speed limit)" : ""), "success");
  }
  function updateCommandLine() {
    const target = selectedLights();
    const hasExplicitTarget = hasExplicitProgrammerTarget();
    const physicalTargets = target.filter((light) => !light.guest);
    const phoneTargets = target.filter((light) => light.guest);
    const fixtureLabel = physicalTargets.length
      ? physicalTargets.map((light) => String(light.fixtureNumber || state.lights.filter((candidate) => !candidate.guest).indexOf(light) + 1)).join(" + ")
      : "";
    const phoneLabel = state.programmerGuestTarget
      ? "Phone screens · " + (state.programmerGuestSection || "All joined")
      : phoneTargets.length ? phoneTargets.length + " selected phone" + (phoneTargets.length === 1 ? "" : "s") : "";
    const fixtureText = !hasExplicitTarget ? "All" : [fixtureLabel, phoneLabel].filter(Boolean).join(" + ") || "Selected targets";
    $("#command-line").textContent =
      "Fixture " + fixtureText + "  @ " + state.programmer.brightness + "  " +
      state.programmer.color + "  " + state.programmer.pattern + "  Fade " + (effectiveProgrammer().fadeMs / 1000) + "s";
    const targetSummary = [
      physicalTargets.length ? physicalTargets.length + " fixture" + (physicalTargets.length === 1 ? "" : "s") : "",
      phoneLabel ? phoneTargets.length + " joined" : "",
    ].filter(Boolean).join(" + ");
    $("#programmer-target").textContent = !hasExplicitTarget
      ? "All fixtures"
      : targetSummary || (state.programmerGuestSection || "Joined phones") + " · waiting";
    $("#footer-programmer-target").textContent = $("#programmer-target").textContent;
  }
  function renderFixtureGroupControls() {
    const pool = $("#fixture-group-pool");
    if (!pool) return;
    const groups = state.settings.fixtureGroups || [];
    const existingId = groups.some((group) => group.id === state.selectedFixtureGroupId) ? state.selectedFixtureGroupId : "";
    state.selectedFixtureGroupId = existingId;
    pool.replaceChildren();
    groups.forEach((group, index) => {
      const entry = element("div", "fixture-group-entry");
      entry.dataset.groupId = group.id;
      entry.dataset.contextResource = "fixture-group";
      entry.dataset.resourceId = group.id;
      entry.title = "Right-click to show API calls, rename, or delete this group";
      const groupButton = button("", "fixture-group-slot");
    const physicalIds = new Set(state.lights.filter((light) => !light.guest).map((light) => light.id));
    const physicalFixtureIds = group.fixtureIds.filter((id) => physicalIds.has(id));
    const fixtureCount = physicalFixtureIds.length;
      groupButton.setAttribute("aria-label", group.name + ", " + fixtureCount + " fixtures. Select group.");
      groupButton.setAttribute("aria-pressed", String(group.id === existingId));
      groupButton.title = "Select " + group.name;
      groupButton.append(
        element("span", "fixture-group-slot-number", String(index + 1).padStart(2, "0")),
        element("strong", "", group.name),
        element("small", "", fixtureCount + " fixture" + (fixtureCount === 1 ? "" : "s")),
      );
      groupButton.addEventListener("click", () => chooseFixtureGroup(group.id));
      const apiControl = apiCallControl(
        "Group · " + group.name,
        "POST",
        "/fixture-groups/" + encodeURIComponent(group.id) + "/go",
        { state: { on: false, fadeMs: 500 } },
        [
          { label: "Increase dimmer by 10%", method: "POST", path: "/fixture-groups/" + encodeURIComponent(group.id) + "/dimmer", body: { action: "increase", percent: 10 } },
          { label: "Decrease dimmer by 10%", method: "POST", path: "/fixture-groups/" + encodeURIComponent(group.id) + "/dimmer", body: { action: "decrease", percent: 10 } },
          { label: "Toggle off / restore previous level", method: "POST", path: "/fixture-groups/" + encodeURIComponent(group.id) + "/dimmer", body: { action: "toggle" } },
          { label: "Set RGB colour", method: "POST", path: "/fixture-groups/" + encodeURIComponent(group.id) + "/go", body: { state: { color: [0, 0, 0] } } },
        ],
      );
      const remove = button("Delete", "console-button danger-button");
      remove.hidden = true;
      remove.dataset.contextDelete = "true";
      remove.addEventListener("click", () => { void deleteFixtureGroup(group); });
      entry.append(groupButton, apiControl, remove);
      pool.append(entry);
    });
    $("#fixture-group-empty").hidden = groups.length > 0;
    $("#fixture-group-summary").textContent = groups.length
      ? groups.length + " saved · " + state.selected.size + " selected"
      : "No groups stored";
    const selected = groups.find((group) => group.id === existingId);
    $("#fixture-group-on").disabled = !selected || !selected.fixtureIds.length;
    $("#fixture-group-off").disabled = !selected || !selected.fixtureIds.length;
    $("#update-fixture-group").disabled = !selected || !state.selected.size;
  }
  function setCueTargetControls() {
    const target = $("#cue-target-mode").value;
    $("#cue-scale-copy").textContent = target === "selected"
      ? "Scale effects across selected fixtures"
      : "Re-scale effects as guests join or leave";
  }
  function orderedConfiguredLights(lights) {
    const mode = state.settings.fixtureSortMode || "id";
    const customOrder = new Map((state.settings.fixtureOrder || []).map((id, index) => [id, index]));
    return [...lights].sort((left, right) => {
      if (mode === "custom") {
        const leftRank = customOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = customOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) return leftRank - rightRank;
      }
      if (mode === "seat" && left.fixtureNumber !== right.fixtureNumber) return (left.fixtureNumber ?? Number.MAX_SAFE_INTEGER) - (right.fixtureNumber ?? Number.MAX_SAFE_INTEGER);
      return left.id.localeCompare(right.id, undefined, { numeric: true, sensitivity: "base" });
    });
  }
  function nextFixturePlacement(index, canvas = $("#fixture-page-canvas")) {
    const width = canvas?.clientWidth || canvas?.parentElement?.clientWidth || 700;
    const columns = Math.max(2, Math.min(6, Math.floor(width / 190)));
    const cellWidth = 100 / columns;
    return { x: Math.round((index % columns) * cellWidth), y: Math.floor(index / columns) * 140, width: Math.max(12, Math.round(cellWidth - 3)), height: 116 };
  }
  function fixturePagesFor(lights) {
    if (Array.isArray(state.settings.fixturePages) && state.settings.fixturePages.length) {
      const configuredIds = new Set(lights.map((light) => light.id));
      return state.settings.fixturePages.map((page) => ({ ...page, placements: page.placements.filter((placement) => configuredIds.has(placement.fixtureId)).map((placement) => ({ ...placement })) }));
    }
    return [{ id: "page-main", name: "Page 1", placements: orderedConfiguredLights(lights).map((light, index) => ({ fixtureId: light.id, ...nextFixturePlacement(index) })) }];
  }
  function fixtureApiRequests(light) {
    const lightPath = "/lights/" + encodeURIComponent(light.id);
    const capabilities = lightCapabilities(light);
    const state = { on: light.state.on, brightness: light.state.brightness };
    if (capabilities.color) state.color = light.state.color;
    const examples = [
        { label: "Increase dimmer by 10%", method: "POST", path: lightPath + "/dimmer", body: { action: "increase", percent: 10 } },
        { label: "Decrease dimmer by 10%", method: "POST", path: lightPath + "/dimmer", body: { action: "decrease", percent: 10 } },
        { label: "Toggle off / restore previous level", method: "POST", path: lightPath + "/dimmer", body: { action: "toggle" } },
      ];
    if (capabilities.color) examples.push({ label: "Set RGB colour", method: "PATCH", path: lightPath, body: { color: [0, 0, 0] } });
    if (light.kind === "wled") examples.push(
      { label: "List saved WLED presets and their names", method: "GET", path: lightPath + "/wled/presets" },
      { label: "Trigger WLED preset 1", method: "POST", path: lightPath + "/wled/preset", body: { presetId: 1 } },
      { label: "Turn preset off and return to Solid", method: "POST", path: lightPath + "/wled/preset", body: { presetId: null } },
    );
    return [{ method: "PATCH", path: lightPath, body: state }, ...examples];
  }
  function fixturePreview(light) {
    const preview = element("span", "fixture-live-preview pattern-" + light.state.pattern + (light.state.on ? "" : " is-off"));
    const palette = Array.isArray(light.state.colors) ? light.state.colors : [];
    preview.style.setProperty("--fixture-colour", palette[0] || light.state.color || "#000000");
    if (palette[1]) preview.style.setProperty("--fixture-colour-two", palette[1]);
    if (palette[2]) preview.style.setProperty("--fixture-colour-three", palette[2]);
    preview.style.setProperty("--fixture-level", String(light.state.brightness / 100));
    preview.title = light.wledPreset ? `WLED preset ${light.wledPreset.id} · ${light.wledPreset.name}` : light.state.on ? light.state.pattern + " · " + Math.round(light.state.brightness) + "%" : "Output off";
    return preview;
  }
  function createFixtureTile(light, index, options = {}) {
    const kind = options.kind || "page";
    const isGuest = kind === "guest";
    const isLibrary = kind === "library";
    const selected = isGuest
      ? state.selectedGuestIds.has(light.id) || (state.programmerGuestTarget && state.settings.guestControlMode !== "scalable")
      : state.selected.has(light.id);
    const item = element("div", "fixture-item" + (isGuest ? " guest-fixture-item" : isLibrary ? " fixture-library-item" : " fixture-page-item"));
    item.dataset.fixtureId = light.id;
    item.dataset.fixtureKind = kind;
    if (!isGuest) {
      item.dataset.contextResource = "fixture";
      item.dataset.resourceId = light.id;
    }
    const fixture = button("", "fixture-button" + (selected ? " selected" : ""));
    fixture.style.setProperty("--fixture-colour", light.state.color);
    fixture.dataset.fixtureKind = light.kind || "display";
    fixture.setAttribute("aria-pressed", String(selected));
    const number = element("strong", "fixture-number", String(light.fixtureNumber || index + 1));
    const label = element("span", "", light.name);
    const outputLabel = light.kind === "wled" ? "WLED · " + light.wled?.url
      : light.kind === "dmx" ? "DMX · " + (light.dmx?.profileId || "profile") + " @ " + light.dmx?.startAddress
        : light.kind === "artnet" ? "Art-Net · " + light.artnet?.address + " U" + light.artnet?.universe + " @ " + light.artnet?.startAddress
          : light.id;
    const output = element("small", "", outputLabel + " · " + (light.state.on ? light.state.pattern + " · " + Math.round(light.state.brightness) + "%" : "Off"));
    fixture.append(number, label, output, fixturePreview(light));
    if (!isLibrary) fixture.addEventListener("click", () => {
      if (state.justDraggedFixture) { state.justDraggedFixture = false; return; }
      if (isGuest) {
        state.programmerGuestTarget = false;
        state.programmerGuestSection = null;
        if (state.selectedGuestIds.has(light.id)) state.selectedGuestIds.delete(light.id);
        else state.selectedGuestIds.add(light.id);
      } else {
        if (state.selected.has(light.id)) state.selected.delete(light.id);
        else state.selected.add(light.id);
      }
      renderFixtureGrid();
      updateCommandLine();
    });
    else fixture.addEventListener("click", () => { void addFixtureToPage(light.id, state.fixturePageId); });
    item.append(fixture);
    if (!isGuest) {
      const grip = button("⠿", "fixture-drag-handle");
      grip.title = "Drag to arrange this fixture";
      grip.setAttribute("aria-label", "Drag " + light.name + " to arrange fixtures");
      grip.addEventListener("pointerdown", (event) => beginFixtureDrag(event, item, light.id, kind, options.pageId));
      item.append(grip);
      if (!isLibrary) {
        const resize = button("↘", "fixture-resize-handle");
        resize.title = "Drag to resize this fixture tile";
        resize.setAttribute("aria-label", "Resize " + light.name + " tile");
        resize.addEventListener("pointerdown", (event) => beginFixtureResize(event, item, light.id, options.pageId));
        item.append(resize);
      }
    }
    if (isLibrary) {
      const currentPage = fixturePagesFor(state.lights.filter((candidate) => !candidate.guest)).find((page) => page.id === state.fixturePageId);
      const alreadyAdded = currentPage?.placements.some((placement) => placement.fixtureId === light.id) === true;
      const add = button(alreadyAdded ? "On this page" : "＋ Add", "fixture-library-add");
      add.disabled = alreadyAdded;
      add.addEventListener("click", () => { if (!add.disabled) void addFixtureToPage(light.id, state.fixturePageId); });
      item.append(add);
    } else if (!isGuest) {
      const remove = button("×", "fixture-page-remove");
      remove.title = "Remove this fixture from the current page";
      remove.setAttribute("aria-label", "Remove " + light.name + " from this page");
      remove.addEventListener("click", (event) => { event.stopPropagation(); void removeFixtureFromPage(light.id, options.pageId); });
      item.append(remove);
    }
    return item;
  }
  function beginFixtureDrag(startEvent, sourceItem, fixtureId, sourceKind, sourcePageId) {
    if (startEvent.button !== 0 && startEvent.pointerType !== "touch" && startEvent.pointerType !== "pen") return;
    startEvent.preventDefault();
    const handle = startEvent.currentTarget;
    const pointerId = startEvent.pointerId;
    try { handle.setPointerCapture(pointerId); } catch {}
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const sourceRect = sourceItem.getBoundingClientRect();
    const canvas = $("#fixture-page-canvas");
    const canvasRect = canvas.getBoundingClientRect();
    const offsetX = startX - sourceRect.left;
    const offsetY = startY - sourceRect.top;
    const defaultPlacement = nextFixturePlacement(0, canvas);
    const ghostWidth = sourceKind === "page" ? sourceRect.width : canvasRect.width * (defaultPlacement.width / 100);
    const ghostHeight = sourceKind === "page" ? sourceRect.height : defaultPlacement.height;
    let dragging = false;
    let ghost = null;
    let raf = 0;
    let pendingEvent = null;
    let hoveredTarget = null;
    const clearDropTarget = () => {
      canvas.classList.remove("fixture-drop-target");
      document.querySelectorAll(".fixture-page-tab.fixture-drop-target").forEach((tab) => tab.classList.remove("fixture-drop-target"));
      hoveredTarget = null;
    };
    const paintDrag = (event) => {
      if (!ghost) {
        ghost = element("div", "fixture-drag-ghost");
        const preview = sourceItem.querySelector(".fixture-button")?.cloneNode(true);
        if (preview) ghost.append(preview);
        ghost.style.width = ghostWidth + "px";
        ghost.style.height = ghostHeight + "px";
        document.body.append(ghost);
      }
      ghost.style.transform = `translate3d(${event.clientX - offsetX}px, ${event.clientY - offsetY}px, 0)`;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const pageTab = target?.closest("[data-fixture-page-drop]");
      const targetCanvas = target?.closest("#fixture-page-canvas");
      const nextTarget = pageTab || targetCanvas || null;
      if (hoveredTarget !== nextTarget) {
        clearDropTarget();
        hoveredTarget = nextTarget;
        hoveredTarget?.classList.add("fixture-drop-target");
      }
    };
    const cleanup = () => {
      sourceItem.classList.remove("fixture-dragging");
      ghost?.remove();
      clearDropTarget();
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onCancel);
    };
    const onMove = (event) => {
      if (event.pointerId !== pointerId) return;
      if (!dragging && Math.hypot(event.clientX - startX, event.clientY - startY) < 5) return;
      dragging = true;
      state.justDraggedFixture = true;
      sourceItem.classList.add("fixture-dragging");
      event.preventDefault();
      pendingEvent = event;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (pendingEvent) paintDrag(pendingEvent); });
    };
    const onEnd = (event) => {
      if (event.pointerId !== pointerId) return;
      if (dragging) paintDrag(event);
      const target = dragging ? document.elementFromPoint(event.clientX, event.clientY) : null;
      const pageTab = target?.closest("[data-fixture-page-drop]");
      const targetCanvas = target?.closest("#fixture-page-canvas");
      cleanup();
      if (!dragging) return;
      event.preventDefault();
      if (pageTab) void addFixtureToPage(fixtureId, pageTab.dataset.fixturePageDrop);
      else if (targetCanvas) {
        const rect = targetCanvas.getBoundingClientRect();
        const widthPercent = sourceKind === "page" ? (Number.parseFloat(sourceItem.style.getPropertyValue("--fixture-width")) || defaultPlacement.width) : defaultPlacement.width;
        const height = sourceKind === "page" ? sourceRect.height : defaultPlacement.height;
        const left = event.clientX - offsetX - rect.left;
        const top = event.clientY - offsetY - rect.top;
        const x = Math.max(0, Math.min(90, Math.round(left / (rect.width || 1) * 100)));
        const y = Math.max(0, Math.min(20_000, Math.round(top)));
        void placeFixtureOnPage(fixtureId, targetCanvas.dataset.pageId, { x, y, width: widthPercent, height }, sourceKind, sourcePageId);
      }
      window.setTimeout(() => { state.justDraggedFixture = false; }, 350);
    };
    const onCancel = () => { cleanup(); window.setTimeout(() => { state.justDraggedFixture = false; }, 350); };
    document.addEventListener("pointermove", onMove, { passive: false });
    document.addEventListener("pointerup", onEnd, { passive: false });
    document.addEventListener("pointercancel", onCancel, { passive: true });
  }
  function beginFixtureResize(startEvent, item, fixtureId, pageId) {
    if (startEvent.button !== 0 && startEvent.pointerType !== "touch" && startEvent.pointerType !== "pen") return;
    startEvent.preventDefault();
    startEvent.stopPropagation();
    const handle = startEvent.currentTarget;
    const pointerId = startEvent.pointerId;
    try { handle.setPointerCapture(pointerId); } catch {}
    const canvas = item.closest("#fixture-page-canvas");
    if (!canvas) return;
    const canvasWidth = canvas.clientWidth || 1;
    const startRect = item.getBoundingClientRect();
    const startX = startEvent.clientX;
    const startY = startEvent.clientY;
    const placement = {
      x: Number.parseFloat(item.style.getPropertyValue("--fixture-x")) || 0,
      width: Number.parseFloat(item.style.getPropertyValue("--fixture-width")) || startRect.width / canvasWidth * 100,
      height: Number.parseFloat(item.style.getPropertyValue("--fixture-height")) || startRect.height,
      y: Number.parseFloat(item.style.getPropertyValue("--fixture-y")) || 0,
    };
    let width = placement.width;
    let height = placement.height;
    let raf = 0;
    let pendingEvent = null;
    const updateCanvasHeight = () => {
      const bottoms = [...canvas.querySelectorAll(".fixture-page-item")].map((tile) =>
        (Number.parseFloat(tile.style.getPropertyValue("--fixture-y")) || 0) +
        (Number.parseFloat(tile.style.getPropertyValue("--fixture-height")) || 116) + 20);
      canvas.style.height = Math.max(300, ...bottoms) + "px";
    };
    const paintResize = (event) => {
      width = Math.max(12, Math.min(100 - placement.x, placement.width + (event.clientX - startX) / canvasWidth * 100));
      height = Math.max(80, Math.min(600, placement.height + event.clientY - startY));
      item.style.setProperty("--fixture-width", width + "%");
      item.style.setProperty("--fixture-height", height + "px");
      updateCanvasHeight();
    };
    const cleanup = () => {
      item.classList.remove("fixture-resizing");
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onCancel);
    };
    const onMove = (event) => {
      if (event.pointerId !== pointerId) return;
      event.preventDefault();
      state.justDraggedFixture = true;
      item.classList.add("fixture-resizing");
      pendingEvent = event;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (pendingEvent) paintResize(pendingEvent); });
    };
    const onEnd = (event) => {
      if (event.pointerId !== pointerId) return;
      if (pendingEvent) paintResize(event);
      cleanup();
      const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
      const page = pages.find((candidate) => candidate.id === pageId);
      const current = page?.placements.find((candidate) => candidate.fixtureId === fixtureId);
      if (current) {
        current.width = Math.round(width * 10) / 10;
        current.height = Math.round(height);
        current.x = Math.min(current.x, Math.max(0, 100 - current.width));
        item.style.setProperty("--fixture-x", current.x + "%");
        void persistFixturePages(pages, "Fixture tile resized.");
      }
      window.setTimeout(() => { state.justDraggedFixture = false; }, 350);
    };
    const onCancel = () => { cleanup(); renderFixtureGrid(); window.setTimeout(() => { state.justDraggedFixture = false; }, 350); };
    document.addEventListener("pointermove", onMove, { passive: false });
    document.addEventListener("pointerup", onEnd, { passive: false });
    document.addEventListener("pointercancel", onCancel, { passive: true });
  }
  async function persistFixturePages(pages, successMessage = "Fixture page saved.") {
    const previousPages = state.settings.fixturePages;
    state.settings = { ...state.settings, fixturePages: pages };
    if (!pages.some((page) => page.id === state.fixturePageId)) state.fixturePageId = pages[0]?.id || "";
    renderFixtureGrid();
    try {
      const result = await api("/settings", { method: "PATCH", body: { fixturePages: pages } });
      state.settings = { ...state.settings, ...result };
      if (!pages.some((page) => page.id === state.fixturePageId)) state.fixturePageId = pages[0]?.id || "";
      renderFixtureGrid();
      notify(successMessage, "success");
    } catch (error) {
      state.settings = { ...state.settings, fixturePages: previousPages };
      renderFixtureGrid();
      handleError(error);
    }
  }
  async function deleteFixturePage(pageId) {
    const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
    if (pages.length <= 1) return;
    const page = pages.find((candidate) => candidate.id === pageId);
    if (!page || !window.confirm("Delete fixture page “" + page.name + "”? Its fixture arrangement will be removed; fixtures remain on other pages.")) return;
    const remaining = pages.filter((candidate) => candidate.id !== page.id);
    state.fixturePageId = remaining[0].id;
    await persistFixturePages(remaining, "Fixture page deleted.");
  }
  async function addFixtureToPage(fixtureId, pageId) {
    const lights = state.lights.filter((light) => !light.guest);
    const pages = fixturePagesFor(lights);
    const page = pages.find((candidate) => candidate.id === pageId);
    if (!page || page.placements.some((placement) => placement.fixtureId === fixtureId)) return;
    page.placements.push({ fixtureId, ...nextFixturePlacement(page.placements.length) });
    await persistFixturePages(pages, "Fixture added to " + page.name + ".");
  }
  async function removeFixtureFromPage(fixtureId, pageId) {
    const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
    const page = pages.find((candidate) => candidate.id === pageId);
    if (!page) return;
    page.placements = page.placements.filter((placement) => placement.fixtureId !== fixtureId);
    await persistFixturePages(pages, "Fixture removed from this page.");
  }
  async function placeFixtureOnPage(fixtureId, pageId, placement, sourceKind, sourcePageId) {
    const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
    const page = pages.find((candidate) => candidate.id === pageId);
    if (!page) return;
    const existing = page.placements.find((placement) => placement.fixtureId === fixtureId);
    if (sourceKind === "library" && existing) return;
    if (existing && sourcePageId !== pageId) return;
    const savedPlacement = {
      x: Math.max(0, Math.min(90, Math.round(Math.min(placement.x, 100 - placement.width)))),
      y: Math.max(0, Math.min(20_000, Math.round(placement.y))),
      width: Math.max(12, Math.min(100, Math.round(placement.width * 10) / 10)),
      height: Math.max(80, Math.min(600, Math.round(placement.height))),
    };
    if (existing) Object.assign(existing, savedPlacement);
    else page.placements.push({ fixtureId, ...savedPlacement });
    await persistFixturePages(pages, existing ? "Fixture position saved." : "Fixture added to this page.");
  }
  function renderFixturePageTabs(pages, configuredLights) {
    const tabs = $("#fixture-page-tabs");
    tabs.replaceChildren();
    pages.forEach((page) => {
      const tab = button("", "fixture-page-tab" + (page.id === state.fixturePageId ? " active" : ""));
      const count = page.placements.filter((placement) => configuredLights.some((light) => light.id === placement.fixtureId)).length;
      tab.append(element("strong", "", page.name), element("small", "", count + " fixture" + (count === 1 ? "" : "s")));
      tab.dataset.fixturePageDrop = page.id;
      tab.dataset.pageId = page.id;
      tab.dataset.contextResource = "fixture-page";
      tab.dataset.resourceId = page.id;
      tab.dataset.contextDelete = "fixture-page";
      tab.title = "Right-click to rename or delete this page";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(page.id === state.fixturePageId));
      tab.addEventListener("click", () => {
        if (state.justDraggedFixture) { state.justDraggedFixture = false; return; }
        state.fixturePageId = page.id;
        renderFixtureGrid();
      });
      tabs.append(tab);
    });
  }
  function renderGuestFixtureSheet(guestLights) {
    const root = $("#guest-fixture-grid");
    const reusableVideos = new Map([...root.querySelectorAll("video.guest-preview-media[data-preview-key]")].map((video) => [video.dataset.previewKey, video]));
    root.replaceChildren();
    const mode = state.settings.guestControlMode || "individual";
    root.classList.toggle("is-scalable", mode === "scalable");
    $("#guest-fixture-count").textContent = guestLights.length + " joined";
    $("#guest-fixture-empty").hidden = guestLights.length > 0;
    $("#guest-control-hint").textContent = mode === "scalable"
      ? "Scalable mode: choose a section or the separate All joined phones group. Each tile previews current phone content; combine it with physical fixtures by selecting both."
      : "Select one or more joined phones to program them individually. These stay separate from the fixture sheet, but can be selected together with physical fixtures.";
    if (mode === "individual") {
      guestLights.forEach((light, index) => root.append(createFixtureTile(light, index, { kind: "guest" })));
      reusableVideos.forEach((video) => { video.pause(); video.removeAttribute("src"); video.load(); });
      return;
    }
    const sections = state.settings.seatSections || ["Left", "Centre", "Right"];
    const targets = [...sections.map((section) => ({ section, title: section, all: false, lights: guestLights.filter((light) => light.guest?.section === section) })), { section: null, title: "All joined phones", all: true, lights: guestLights }];
    targets.forEach((target) => {
      const card = element("article", "guest-section-card" + (target.all ? " guest-all-phones-card" : ""));
      card.dataset.guestTarget = target.all ? "all" : "section";
      const representative = target.lights[0];
      const output = representative?.state;
      const select = button("", "guest-section-select" + (state.programmerGuestTarget && state.programmerGuestSection === target.section ? " selected" : ""));
      select.setAttribute("aria-pressed", String(state.programmerGuestTarget && state.programmerGuestSection === target.section));
      select.append(element("strong", "", target.title), element("small", "", target.lights.length + " phone" + (target.lights.length === 1 ? "" : "s")));
      select.addEventListener("click", () => {
        const alreadySelected = state.programmerGuestTarget && state.programmerGuestSection === target.section;
        state.programmerGuestTarget = !alreadySelected;
        state.programmerGuestSection = alreadySelected ? null : target.section;
        renderFixtureGrid();
        updateCommandLine();
      });
      const preview = element("div", "guest-preview-window pattern-" + (output?.pattern || "solid") + (output?.on ? "" : " is-off"));
      const palette = Array.isArray(output?.colors) ? output.colors : [];
      preview.style.setProperty("--guest-preview-colour", palette[0] || output?.color || "#000000");
      if (palette[1]) preview.style.setProperty("--guest-preview-colour-two", palette[1]);
      if (output?.on && representative?.state.mediaUrl) {
        if (representative.state.mediaKind === "video") {
          const previewKey = (target.section || "all") + "::" + representative.state.mediaUrl;
          const video = reusableVideos.get(previewKey) || document.createElement("video");
          reusableVideos.delete(previewKey);
          video.className = "guest-preview-media";
          video.dataset.previewKey = previewKey;
          if (video.src !== new URL(representative.state.mediaUrl, window.location.href).toString()) video.src = representative.state.mediaUrl;
          video.muted = true;
          video.loop = true;
          video.autoplay = true;
          video.playsInline = true;
          preview.append(video);
        } else {
          const image = document.createElement("img");
          image.className = "guest-preview-media";
          image.src = representative.state.mediaUrl;
          image.alt = "Current audience display media preview";
          preview.append(image);
        }
      }
      const layerSummary = output?.layers?.length ? " · " + output.layers.map((layer) => layer.pattern === "bar-sweep" ? "moving bar" : layer.pattern).join(", ") : "";
      const description = !representative ? "Waiting for a phone" : !output.on ? "Output off" : output.mediaUrl ? (output.mediaKind === "video" ? "Video" : "Image") + " · " + output.pattern + layerSummary : output.pattern + " · " + Math.round(output.brightness) + "%" + layerSummary;
      preview.append(element("span", "guest-preview-title", representative?.name || "Preview"), element("small", "guest-preview-description", description));
      card.append(select, preview);
      if (target.lights.length) {
        const ids = target.lights.map((light) => light.id);
        card.append(apiCallControl("Phone screens · " + target.title, "POST", "/lights/batch", { ids, state: output ? { on: output.on, brightness: output.brightness, color: output.color } : { on: true }, direction: "forward" }, [
          { label: "Increase dimmer by 10%", method: "POST", path: "/lights/dimmer", body: { ids, action: "increase", percent: 10 } },
          { label: "Decrease dimmer by 10%", method: "POST", path: "/lights/dimmer", body: { ids, action: "decrease", percent: 10 } },
          { label: "Toggle off / restore previous level", method: "POST", path: "/lights/dimmer", body: { ids, action: "toggle" } },
          { label: "Set RGB colour", method: "POST", path: "/lights/batch", body: { ids, state: { color: [0, 0, 0] } } },
        ]));
      }
      root.append(card);
    });
    reusableVideos.forEach((video) => { video.pause(); video.removeAttribute("src"); video.load(); });
  }
  function renderFixtureSelectionMacros() {
    const root = $("#fixture-selection-macros");
    if (!root) return;
    root.replaceChildren();
    const addMacro = (label, value, title) => {
      const control = button(label, "console-button subtle-button");
      control.dataset.selectionMacro = value;
      control.title = title;
      root.append(control);
    };
    addMacro("Odd", "odd", "Select odd-numbered physical fixtures; phone selection is unchanged.");
    addMacro("Even", "even", "Select even-numbered physical fixtures; phone selection is unchanged.");
    for (const groupCount of [2, 3, 4, 5]) {
      for (let group = 1; group <= groupCount; group += 1) {
        addMacro(`${group} of ${groupCount}`, `partition:${group}:${groupCount}`, `Select fixture positions ${group}, ${group + groupCount}, ${group + 2 * groupCount}, …; phone selection is unchanged.`);
      }
    }
  }

  function applyFixtureSelectionMacro(value) {
    const allPhysical = orderedConfiguredLights(state.lights.filter((light) => !light.guest));
    const selectedIds = state.selected;
    const selectedPhysical = allPhysical.filter((light) => selectedIds.has(light.id));
    const physical = selectedPhysical.length ? selectedPhysical : allPhysical;
    if (!physical.length) {
      notify("There are no physical fixtures to select.", "error");
      return;
    }
    let selected;
    if (value === "odd" || value === "even") {
      const odd = value === "odd";
      selected = physical.filter((light, index) => {
        const fixtureNumber = Number.isInteger(light.fixtureNumber) ? light.fixtureNumber : index + 1;
        return fixtureNumber % 2 === (odd ? 1 : 0);
      });
    } else {
      const match = /^partition:(\d+):(\d+)$/.exec(value);
      if (!match) return;
      const group = Number(match[1]);
      const groupCount = Number(match[2]);
      selected = physical.filter((_, index) => index % groupCount === group - 1);
    }
    state.selected = new Set(selected.map((light) => light.id));
    renderFixtureGrid();
    updateCommandLine();
    notify(`${selected.length} fixture${selected.length === 1 ? "" : "s"} selected from ${selectedPhysical.length ? "the current selection" : "all configured fixtures"} · joined-phone selection unchanged.`, "success");
  }

  function renderFixtureGrid() {
    const grid = $("#fixture-grid");
    const canvas = $("#fixture-page-canvas");
    const library = $("#fixture-library");
    const configuredLights = orderedConfiguredLights(state.lights.filter((light) => !light.guest));
    const guestLights = state.lights.filter((light) => light.guest).sort((left, right) => (left.guest?.section || "").localeCompare(right.guest?.section || "") || left.name.localeCompare(right.name));
    $("#fixture-empty").hidden = configuredLights.length > 0;
    grid.hidden = configuredLights.length === 0;
    $("#fixture-count").textContent = configuredLights.length + " fixture" + (configuredLights.length === 1 ? "" : "s");
    $("#fixture-sort-hint").textContent = "Drag the grip to move a fixture, or drag its ↘ corner to resize it. Page layouts are saved as you go; phone joins are separate below.";
    renderFixtureSelectionMacros();
    renderFixtureGroupControls();
    const pages = fixturePagesFor(configuredLights);
    if (!pages.some((page) => page.id === state.fixturePageId)) state.fixturePageId = pages[0]?.id || "";
    const page = pages.find((candidate) => candidate.id === state.fixturePageId);
    renderFixturePageTabs(pages, configuredLights);
    canvas.replaceChildren();
    canvas.dataset.pageId = page?.id || "";
    canvas.setAttribute("aria-label", (page?.name || "Fixture page") + " layout");
    const members = new Set();
    const pageLights = (page?.placements || []).flatMap((placement, index) => {
      const light = configuredLights.find((candidate) => candidate.id === placement.fixtureId);
      if (!light || members.has(light.id)) return [];
      members.add(light.id);
      const item = createFixtureTile(light, configuredLights.indexOf(light), { kind: "page", pageId: page.id });
      const defaults = nextFixturePlacement(index, canvas);
      const maxY = Math.max(0, Number(placement.y) || 0);
      const width = Math.max(12, Math.min(100, Number(placement.width) || defaults.width));
      const height = Math.max(80, Math.min(600, Number(placement.height) || defaults.height));
      item.style.setProperty("--fixture-x", Math.max(0, Math.min(90, Number(placement.x) || 0)) + "%");
      item.style.setProperty("--fixture-y", maxY + "px");
      item.style.setProperty("--fixture-width", width + "%");
      item.style.setProperty("--fixture-height", height + "px");
      canvas.append(item);
      return [maxY + height + 20];
    });
    const canvasHeight = Math.max(300, ...pageLights);
    canvas.style.height = canvasHeight + "px";
    library.replaceChildren();
    configuredLights.forEach((light, index) => library.append(createFixtureTile(light, index, { kind: "library" })));
    $("#fixture-library-details").hidden = configuredLights.length === 0;
    renderGuestFixtureSheet(guestLights);
    updateProgrammerCapabilities();
    updateCommandLine();
  }
  const DMX_CHANNEL_FUNCTIONS = [["operation", "Operation mode"], ["red", "Red"], ["green", "Green"], ["blue", "Blue"], ["dimmer", "Dimmer"], ["speed", "Speed"], ["fixed", "Fixed value"]];
  function addDmxChannelRow(channel = {}, channelNumber = $("#dmx-profile-channels").children.length + 1) {
    const row = element("div", "dmx-channel-row");
    const name = document.createElement("input");
    name.maxLength = 40;
    name.required = true;
    name.value = channel.name || "Channel " + channelNumber;
    name.setAttribute("aria-label", "DMX channel " + channelNumber + " name");
    const fn = document.createElement("select");
    fn.setAttribute("aria-label", "DMX channel " + channelNumber + " function");
    DMX_CHANNEL_FUNCTIONS.forEach(([value, label]) => { const option = document.createElement("option"); option.value = value; option.textContent = label; fn.append(option); });
    fn.value = channel.function || "fixed";
    const fixed = document.createElement("input");
    fixed.type = "number"; fixed.min = "0"; fixed.max = "255"; fixed.step = "1"; fixed.value = String(channel.fixedValue ?? 0);
    fixed.className = "dmx-channel-fixed"; fixed.title = "Fixed DMX value (0–255)";
    const modes = document.createElement("input");
    modes.type = "text"; modes.className = "dmx-channel-modes"; modes.placeholder = "solid=0, chase=160";
    modes.value = Object.entries(channel.operationValues || {}).map(([pattern, output]) => pattern + "=" + output).join(", ");
    modes.title = "Pattern-to-DMX operation values";
    const remove = button("×", "console-button danger-button dmx-channel-remove");
    remove.setAttribute("aria-label", "Remove channel " + channelNumber);
    remove.addEventListener("click", () => { if ($("#dmx-profile-channels").children.length > 1) row.remove(); });
    const sync = () => { fixed.hidden = fn.value !== "fixed"; modes.hidden = fn.value !== "operation"; };
    fn.addEventListener("change", sync); sync();
    row.append(name, fn, fixed, modes, remove);
    $("#dmx-profile-channels").append(row);
  }
  function resetDmxProfileForm() {
    state.editingDmxProfile = null;
    $("#dmx-profile-name").value = "";
    $("#dmx-profile-form-title").textContent = "Create custom profile";
    $("#save-dmx-profile").textContent = "Save profile";
    $("#cancel-dmx-profile-edit").hidden = true;
    $("#dmx-profile-channels").replaceChildren();
    [["Red", "red"], ["Green", "green"], ["Blue", "blue"]].forEach(([name, fn], index) => addDmxChannelRow({ name, function: fn }, index + 1));
  }
  function profileFromEditor() {
    const channels = [...$("#dmx-profile-channels").querySelectorAll(".dmx-channel-row")].map((row) => {
      const [name, fn, fixed, modes] = row.querySelectorAll("input, select");
      const channel = { name: name.value.trim(), function: fn.value };
      if (fn.value === "fixed") channel.fixedValue = Number(fixed.value);
      if (fn.value === "operation") {
        const values = {};
        for (const entry of modes.value.split(",").map((item) => item.trim()).filter(Boolean)) {
          const [pattern, output, ...extra] = entry.split("=").map((part) => part.trim());
          if (!pattern || output === undefined || extra.length || !/^\d+$/.test(output)) throw new Error("Operation mappings use pattern=value, for example solid=0, chase=160.");
          if (Object.hasOwn(values, pattern)) throw new Error("An operation pattern can only be mapped once per channel.");
          values[pattern] = Number(output);
        }
        if (Object.keys(values).length) channel.operationValues = values;
      }
      return channel;
    });
    return { name: $("#dmx-profile-name").value.trim(), channels };
  }
  function renderDmxSetup() {
    const status = state.dmxStatus;
    $("#dmx-connection-summary").textContent = status ? (status.connected ? "Adapter detected · ready for output" : "No uDMX adapter detected") : "Adapter status unavailable";
    $("#dmx-connection-summary").dataset.tone = status?.connected ? "success" : "error";
    renderDetailList("#dmx-connection-details", [
      ["Adapter", status?.device || "Unknown"],
      ["USB ID", (status?.vendorId || "0x16c0") + ":" + (status?.productId || "0x05dc")],
      ["Patched fixtures", String(status?.patchedFixtures ?? state.lights.filter((light) => light.kind === "dmx").length)],
      ["Universe", "512 channels"],
      ...(status?.lastError ? [["Last output issue", status.lastError]] : []),
    ]);
    const artnet = state.artnetStatus;
    const artnetSummary = $("#artnet-output-summary");
    if (artnetSummary) {
      artnetSummary.textContent = !artnet
        ? "Art-Net status unavailable"
        : !artnet.interfaceAvailable
          ? "Selected network interface is not available"
          : artnet.lastError
            ? "Output issue · " + artnet.lastError
            : artnet.configuredFixtures
              ? artnet.packetsSent ? "UDP output active · fixture receipt is not confirmed" : "Ready · " + artnet.configuredFixtures + " fixture(s) configured"
              : artnet.discoveryPacketsSent ? "Discovery packet(s) sent · no Art-Net fixtures configured" : "No Art-Net fixtures configured";
      artnetSummary.dataset.tone = !artnet || !artnet.interfaceAvailable || artnet.lastError ? "error" : artnet.packetsSent ? "success" : "";
    }
    if (artnet) {
      renderDetailList("#artnet-output-details", [
        ["Selected interface", artnet.selectedInterface === "auto" ? "Automatic routing" : (artnet.selectedInterface + (artnet.interfaceAddress ? " · " + artnet.interfaceAddress : ""))],
        ["Detected interfaces", (artnet.interfaces || []).length ? artnet.interfaces.map((item) => item.label).join(" · ") : "No active IPv4 interface detected"],
        ["Art-Net fixtures", String(artnet.configuredFixtures)],
        ["Destinations", String(artnet.destinations)],
        ["ArtDmx packets sent", String(artnet.packetsSent)],
        ...(artnet.lastPacketAt ? [["Last packet", new Date(artnet.lastPacketAt).toLocaleTimeString()]] : []),
        ["ArtPoll discovery packets", String(artnet.discoveryPacketsSent || 0)],
        ...(artnet.lastDiscoveryAt ? [["Last discovery", new Date(artnet.lastDiscoveryAt).toLocaleTimeString()]] : []),
        ...(artnet.lastError ? [["Last output issue", artnet.lastError]] : []),
      ]);
      const interfaceSelect = $("#artnet-interface");
      if (interfaceSelect) {
        const selectedInterface = state.settings.artnetInterface || artnet.selectedInterface || "auto";
        interfaceSelect.replaceChildren(new Option("Automatic routing", "auto"));
        (artnet.interfaces || []).forEach((item) => interfaceSelect.append(new Option(item.label, item.name)));
        if (selectedInterface !== "auto" && !(artnet.interfaces || []).some((item) => item.name === selectedInterface)) {
          interfaceSelect.append(new Option("Unavailable · " + selectedInterface, selectedInterface));
        }
        interfaceSelect.value = selectedInterface;
      }
    }
    const networkPermission = $("#permission-network-status");
    if (networkPermission) {
      networkPermission.textContent = artnet?.lastError
        ? "Host network request failed · " + artnet.lastError
        : artnet?.packetsSent
          ? "Host sent Art-Net UDP packets · fixture receipt is not confirmed"
          : artnet?.discoveryPacketsSent
            ? "Art-Net discovery sent from host · local-network permission state cannot be read here"
          : navigator.onLine ? "Portal online · host local-network access not yet tested" : "Browser is offline";
      networkPermission.dataset.tone = artnet?.lastError ? "error" : (artnet?.packetsSent || artnet?.discoveryPacketsSent) ? "success" : navigator.onLine ? "" : "error";
    }
    const select = $("#new-dmx-profile");
    const selected = select.value;
    select.replaceChildren();
    state.dmxProfiles.forEach((profile) => { const option = document.createElement("option"); option.value = profile.id; option.textContent = profile.name + " · " + profile.channels.length + " ch"; select.append(option); });
    if (state.dmxProfiles.some((profile) => profile.id === selected)) select.value = selected;
    const patchSelect = $("#dmx-patch-fixture");
    if (patchSelect) {
      const previous = state.dmxPatchFixtureId || patchSelect.value;
      patchSelect.replaceChildren(new Option("Choose a DMX fixture", ""));
      state.lights.filter((light) => light.kind === "dmx").forEach((light) => patchSelect.append(new Option((light.fixtureNumber ? "#" + light.fixtureNumber + " · " : "") + light.name, light.id)));
      state.dmxPatchFixtureId = state.lights.some((light) => light.id === previous && light.kind === "dmx") ? previous : "";
      patchSelect.value = state.dmxPatchFixtureId;
      $("#dmx-patch-selection").textContent = state.dmxPatchFixtureId ? "Selected: " + (state.lights.find((light) => light.id === state.dmxPatchFixtureId)?.name || state.dmxPatchFixtureId) + " · tap a channel to set its start address." : "Select a fixture, then choose its start channel.";
      renderDmxPatchGrid();
    }
    const list = $("#dmx-profile-list");
    list.replaceChildren();
    state.dmxProfiles.forEach((profile) => {
      const card = element("article", "dmx-profile-card");
      if (!profile.builtIn) {
        card.dataset.contextResource = "dmx-profile";
        card.dataset.resourceId = profile.id;
      }
      const header = element("div", "dmx-profile-card-head");
      const title = element("div");
      title.append(element("strong", "", profile.name), element("span", "", profile.channels.length + " channels" + (profile.builtIn ? " · built in" : " · custom")));
      header.append(title);
      const detail = element("p", "console-copy", profile.channels.map((channel, index) => (index + 1) + ". " + channel.name + " — " + channel.function).join(" · "));
      card.append(header, detail);
      if (profile.builtIn) {
        const customize = button("Use as template", "console-button subtle-button");
        customize.addEventListener("click", () => {
          state.editingDmxProfile = null;
          $("#dmx-profile-name").value = profile.name + " (custom)";
          $("#dmx-profile-form-title").textContent = "Create custom profile from preset";
          $("#save-dmx-profile").textContent = "Save as custom profile";
          $("#cancel-dmx-profile-edit").hidden = true;
          $("#dmx-profile-channels").replaceChildren();
          profile.channels.forEach((channel, index) => addDmxChannelRow(channel, index + 1));
          $("#dmx-profile-name").focus();
        });
        card.append(customize);
      }
      if (!profile.builtIn) {
        const actions = element("div", "row-actions");
        const edit = button("Edit", "console-button subtle-button");
        edit.addEventListener("click", () => {
          state.editingDmxProfile = profile.id;
          $("#dmx-profile-name").value = profile.name;
          $("#dmx-profile-form-title").textContent = "Edit custom profile";
          $("#save-dmx-profile").textContent = "Save changes";
          $("#cancel-dmx-profile-edit").hidden = false;
          $("#dmx-profile-channels").replaceChildren();
          profile.channels.forEach((channel, index) => addDmxChannelRow(channel, index + 1));
          $("#dmx-profile-name").focus();
        });
        const remove = button("Delete", "console-button danger-button");
        remove.hidden = true;
        remove.dataset.contextDelete = "true";
        remove.addEventListener("click", async () => {
          if (!window.confirm("Delete DMX profile “" + profile.name + "”? It cannot be deleted while fixtures use it.")) return;
          try { await api("/dmx/profiles/" + encodeURIComponent(profile.id), { method: "DELETE" }); await loadDmxSetup(); notify("DMX profile deleted.", "success"); }
          catch (error) { handleError(error); }
        });
        actions.append(edit, remove); card.append(actions);
      }
      list.append(card);
    });
    if (!state.dmxProfiles.length) list.append(element("p", "console-empty", "No DMX profiles are available."));
  }
  function renderDmxPatchGrid() {
    const grid = $("#dmx-universe-grid");
    if (!grid) return;
    grid.replaceChildren();
    const occupancy = new Map();
    state.lights.filter((light) => light.kind === "dmx" && light.dmx).forEach((light) => {
      const profile = state.dmxProfiles.find((candidate) => candidate.id === light.dmx.profileId);
      (profile?.channels || []).forEach((channel, index) => {
        const address = light.dmx.startAddress + index;
        if (address <= 512) occupancy.set(address, { light, channel, start: index === 0 });
      });
    });
    for (let address = 1; address <= 512; address += 1) {
      const cell = button(String(address), "dmx-channel-cell");
      const assigned = occupancy.get(address);
      cell.dataset.channel = String(address);
      cell.setAttribute("role", "gridcell");
      if ((address - 1) % 32 === 0) cell.classList.add("universe-row-start");
      if (assigned) {
        cell.classList.add("occupied");
        if (assigned.start) cell.classList.add("fixture-start");
        cell.title = "Channel " + address + " · " + assigned.light.name + " · " + assigned.channel.name + (assigned.start ? " · fixture start" : "");
      } else cell.title = "Channel " + address + " · unpatched";
      cell.addEventListener("dragover", (event) => event.preventDefault());
      cell.addEventListener("drop", (event) => {
        event.preventDefault();
        const fixtureId = event.dataTransfer?.getData("text/plain") || state.dmxPatchFixtureId;
        if (fixtureId) void patchDmxFixture(fixtureId, address);
      });
      cell.addEventListener("click", () => {
        if (!state.dmxPatchFixtureId) {
          notify("Choose a DMX fixture before selecting its start channel.", "error");
          return;
        }
        void patchDmxFixture(state.dmxPatchFixtureId, address);
      });
      grid.append(cell);
    }
  }
  async function patchDmxFixture(lightId, startAddress) {
    const light = state.lights.find((item) => item.id === lightId && item.kind === "dmx");
    if (!light?.dmx) return;
    try {
      const result = await api("/lights/" + encodeURIComponent(lightId) + "/dmx-patch", { method: "PATCH", body: { ...light.dmx, startAddress } });
      state.lights[state.lights.findIndex((item) => item.id === lightId)] = result.light;
      state.dmxPatchFixtureId = lightId;
      renderDmxSetup();
      renderSetupLights();
      renderFixtureGrid();
      notify("" + result.light.name + " patched at DMX address " + startAddress + (result.outputWarning ? " · output unavailable; saved in WebGlow" : ""), result.outputWarning ? "" : "success");
    } catch (error) { handleError(error); }
  }
  async function loadDmxSetup() {
    const [profiles, status, artnetStatus] = await Promise.all([api("/dmx/profiles"), api("/dmx/status"), api("/artnet/status")]);
    state.dmxProfiles = profiles.profiles || [];
    state.dmxStatus = status;
    state.artnetStatus = artnetStatus;
    renderDmxSetup();
    renderSetupLights();
  }
  async function loadWledPresetChoices(lightId) {
    const select = $("#wled-preset-select");
    const status = $("#wled-preset-status");
    select.replaceChildren(new Option("Loading saved presets…", ""));
    $("#wled-preset-apply").disabled = true;
    $("#wled-preset-off").disabled = true;
    status.textContent = "Reading saved presets from WLED…";
    try {
      const result = await api("/lights/" + encodeURIComponent(lightId) + "/wled/presets");
      const active = result.activePreset || null;
      const index = state.lights.findIndex((candidate) => candidate.id === lightId);
      if (index >= 0) state.lights[index] = { ...state.lights[index], wledPreset: active || undefined };
      select.replaceChildren(new Option(result.presets?.length ? "Choose a preset" : "No saved presets", ""), ...(result.presets || []).map((preset) => new Option(`${preset.id} · ${preset.name}`, String(preset.id))));
      if (active) select.value = String(active.id);
      status.textContent = active ? `Active on WLED: preset ${active.id} · ${active.name}` : result.presets?.length ? `${result.presets.length} saved preset${result.presets.length === 1 ? "" : "s"} found on WLED.` : "No saved presets found on this WLED device.";
      $("#wled-preset-apply").disabled = !result.presets?.length;
      $("#wled-preset-off").disabled = !active;
      renderFixtureGrid();
      renderSetupLights();
      return result;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : "Unable to read presets from WLED.";
      handleError(error);
      return null;
    }
  }

  async function openWledPresetDialog(lightId, targetLightIds = [lightId]) {
    const targets = [...new Set(targetLightIds)].map((id) => state.lights.find((candidate) => candidate.id === id)).filter((light) => light?.kind === "wled");
    const initial = targets.find((candidate) => candidate.id === lightId) || targets[0];
    if (!initial) return;
    const dialog = $("#wled-preset-dialog");
    const targetField = $("#wled-preset-target-field");
    const targetSelect = $("#wled-preset-target");
    targetField.hidden = targets.length <= 1;
    targetSelect.replaceChildren(...targets.map((light) => new Option(light.name + (light.fixtureNumber ? " · #" + light.fixtureNumber : ""), light.id)));
    targetSelect.value = initial.id;
    dialog.dataset.lightId = initial.id;
    $("#wled-preset-title").textContent = "WLED presets · " + initial.name;
    $("#wled-preset-select").replaceChildren(new Option("Loading saved presets…", ""));
    $("#wled-preset-apply").disabled = true;
    $("#wled-preset-off").disabled = !initial.wledPreset;
    dialog.showModal();
    await loadWledPresetChoices(initial.id);
  }

  function renderSetupLights() {
    const list = $("#setup-lights");
    list.replaceChildren();
    const configuredLights = state.lights.filter((light) => !light.guest);
    $("#setup-empty").hidden = configuredLights.length > 0;
    configuredLights.forEach((light, index) => {
      const row = element("article", "setup-row console-setup-row");
      row.dataset.contextResource = "fixture";
      row.dataset.resourceId = light.id;
      const number = element("label", "fixture-number-field");
      number.append(element("span", "", "Fixture number"));
      const numberInput = document.createElement("input");
      numberInput.type = "number";
      numberInput.min = "1";
      numberInput.max = "9999";
      numberInput.step = "1";
      numberInput.required = true;
      numberInput.value = String(light.fixtureNumber || index + 1);
      number.append(numberInput);
      const name = element("label");
      name.append(element("span", "", "Fixture name"));
      const nameInput = document.createElement("input");
      nameInput.value = light.name;
      nameInput.maxLength = 80;
      name.append(nameInput);
      const id = element("label");
      const isWled = light.kind === "wled";
      const isDmx = light.kind === "dmx";
      const isArtNet = light.kind === "artnet";
      id.append(element("span", "", isWled ? "WLED URL" : isDmx ? "DMX patch" : isArtNet ? "Art-Net patch" : "Fixture ID"));
      const idInput = document.createElement("input");
      const fixtureProfileId = isDmx ? light.dmx?.profileId : isArtNet ? light.artnet?.profileId : undefined;
      const fixtureStartAddress = isDmx ? light.dmx?.startAddress : isArtNet ? light.artnet?.startAddress : undefined;
      const profile = state.dmxProfiles.find((item) => item.id === fixtureProfileId);
      idInput.value = isWled ? state.wledUrlDrafts.get(light.id) ?? light.wled?.url ?? ""
        : isDmx || isArtNet ? (profile?.name || fixtureProfileId) + " · Address " + fixtureStartAddress + "–" + ((fixtureStartAddress || 1) + (profile?.channels.length || 1) - 1)
          : light.id;
      id.append(idInput);
      let addressInput;
      let artnetAddressInput;
      let artnetUniverseInput;
      let artnetStartInput;
      const artnetFields = [];
      if (isDmx) {
        idInput.readOnly = true;
        addressInput = document.createElement("input");
        addressInput.type = "number"; addressInput.min = "1"; addressInput.max = "512"; addressInput.step = "1";
        addressInput.inputMode = "numeric"; addressInput.value = String(light.dmx?.startAddress || 1);
        addressInput.setAttribute("aria-label", "DMX start address for " + light.name);
        id.append(element("span", "dmx-typed-address-label", "Start address"), addressInput);
      } else if (isArtNet) {
        idInput.readOnly = true;
        const artnetAddressField = element("label");
        artnetAddressField.append(element("span", "", "Fixture IPv4 address"));
        artnetAddressInput = document.createElement("input");
        artnetAddressInput.type = "text";
        artnetAddressInput.inputMode = "decimal";
        artnetAddressInput.autocomplete = "off";
        artnetAddressInput.value = light.artnet?.address || "";
        artnetAddressInput.setAttribute("aria-label", "Art-Net IPv4 address for " + light.name);
        artnetAddressField.append(artnetAddressInput);
        const artnetUniverseField = element("label");
        artnetUniverseField.append(element("span", "", "Universe"));
        artnetUniverseInput = document.createElement("input");
        artnetUniverseInput.type = "number"; artnetUniverseInput.min = "0"; artnetUniverseInput.max = "32767"; artnetUniverseInput.step = "1";
        artnetUniverseInput.inputMode = "numeric"; artnetUniverseInput.value = String(light.artnet?.universe ?? 0);
        artnetUniverseInput.setAttribute("aria-label", "Art-Net universe for " + light.name);
        artnetUniverseField.append(artnetUniverseInput);
        const artnetStartField = element("label");
        artnetStartField.append(element("span", "", "Channel start address"));
        artnetStartInput = document.createElement("input");
        artnetStartInput.type = "number"; artnetStartInput.min = "1"; artnetStartInput.max = "512"; artnetStartInput.step = "1";
        artnetStartInput.inputMode = "numeric"; artnetStartInput.value = String(light.artnet?.startAddress || 1);
        artnetStartInput.setAttribute("aria-label", "Art-Net channel start address for " + light.name);
        artnetStartField.append(artnetStartInput);
        artnetFields.push(artnetAddressField, artnetUniverseField, artnetStartField);
        addressInput = artnetStartInput;
      } else if (isWled) {
        idInput.type = "url";
        idInput.placeholder = "http://wled.local";
        idInput.inputMode = "url";
        idInput.autocomplete = "url";
        idInput.addEventListener("input", () => state.wledUrlDrafts.set(light.id, idInput.value));
        id.append(element("small", "wled-connection-note", "Segment " + (light.wled?.segment ?? 0) + " · Save stores this URL and tests it from the WebGlow service host."));
      }
      const actions = element("div", "row-actions");
      const save = button("Save", "console-button subtle-button");
      const destroy = button("Delete", "console-button danger-button");
      destroy.hidden = true;
      destroy.dataset.contextDelete = "true";
      if (isDmx) {
        row.draggable = true;
        row.title = "Drag this fixture onto a channel in the patch table";
        row.addEventListener("dragstart", (event) => {
          state.dmxPatchFixtureId = light.id;
          if (event.dataTransfer) { event.dataTransfer.setData("text/plain", light.id); event.dataTransfer.effectAllowed = "move"; }
          const patchSelect = $("#dmx-patch-fixture");
          if (patchSelect) patchSelect.value = light.id;
          $("#dmx-patch-selection").textContent = "Selected: " + light.name + " · drop on a channel to repatch.";
        });
      }
      save.addEventListener("click", async () => {
        try {
          let saved = light;
          let outputWarning;
          if (isDmx && Number(addressInput.value) !== light.dmx?.startAddress) {
            const patched = await api("/lights/" + encodeURIComponent(light.id) + "/dmx-patch", { method: "PATCH", body: { ...light.dmx, startAddress: Number(addressInput.value) } });
            saved = patched.light;
            outputWarning = patched.outputWarning;
          } else if (isArtNet && (
            artnetAddressInput.value.trim() !== light.artnet?.address ||
            Number(artnetUniverseInput.value) !== light.artnet?.universe ||
            Number(artnetStartInput.value) !== light.artnet?.startAddress
          )) {
            const patched = await api("/lights/" + encodeURIComponent(light.id) + "/artnet-patch", {
              method: "PATCH",
              body: { ...light.artnet, address: artnetAddressInput.value.trim(), universe: Number(artnetUniverseInput.value), startAddress: Number(artnetStartInput.value) },
            });
            saved = patched.light;
            outputWarning = patched.outputWarning;
          } else if (isWled && idInput.value.trim() !== light.wled?.url) {
            const configured = await api("/lights/" + encodeURIComponent(light.id) + "/wled/config", { method: "PATCH", body: { url: idInput.value.trim(), segment: light.wled?.segment ?? 0 } });
            saved = configured.light;
            outputWarning = configured.outputWarning;
          }
          const updated = await api("/lights/" + encodeURIComponent(light.id), { method: "PATCH", body: { name: nameInput.value, fixtureNumber: Number(numberInput.value) } });
          state.lights[state.lights.findIndex((candidate) => candidate.id === light.id)] = { ...saved, ...updated, ...(saved.dmx ? { dmx: saved.dmx } : {}), ...(saved.artnet ? { artnet: saved.artnet } : {}) };
          if (isWled) state.wledUrlDrafts.delete(light.id);
          if (isDmx || isArtNet) { await loadDmxSetup(); }
          renderFixtureGrid();
          renderSetupLights();
          if (outputWarning) notify((isWled ? "WLED URL" : isArtNet ? "Art-Net patch" : "DMX patch") + " saved, but output failed: " + outputWarning, "error");
          else notify("Fixture details saved. Its stable fixture ID is unchanged.", "success");
        } catch (error) { handleError(error); }
      });
      destroy.addEventListener("click", async () => {
        if (!window.confirm("Delete “" + light.name + "”? This only removes it from WebGlow.")) return;
        try {
          await api("/lights/" + encodeURIComponent(light.id), { method: "DELETE" });
          state.wledUrlDrafts.delete(light.id);
          state.lights = state.lights.filter((candidate) => candidate.id !== light.id);
          state.selected.delete(light.id);
          if (isDmx || isArtNet) { state.dmxPatchSignature = ""; void loadDmxSetup().catch(handleError); }
          renderFixtureGrid();
          renderSetupLights();
          notify("Fixture deleted.", "success");
        } catch (error) { handleError(error); }
      });
      actions.append(save);
      let displayUrlRow;
      if (isWled) {
        const presets = button(light.wledPreset ? "Preset: " + light.wledPreset.name : "WLED presets", "console-button subtle-button");
        presets.title = light.wledPreset ? `Active WLED preset ${light.wledPreset.id} · ${light.wledPreset.name}` : "Load and trigger saved presets from this WLED fixture";
        presets.addEventListener("click", () => { void openWledPresetDialog(light.id); });
        const refresh = button("Refresh WLED", "console-button go-button");
        refresh.addEventListener("click", async () => {
          try {
            const result = await api("/lights/" + encodeURIComponent(light.id) + "/wled/refresh", { method: "POST" });
            state.lights[state.lights.findIndex((candidate) => candidate.id === light.id)] = result.light;
            renderFixtureGrid();
            renderSetupLights();
            notify("WLED state refreshed.", "success");
          } catch (error) { handleError(error); }
        });
        actions.append(presets, refresh);
      } else if (!isDmx && !isArtNet) {
        const copy = button("Copy URL", "console-button go-button");
        const show = button("Show URL", "console-button subtle-button");
        const url = element("div", "display-url");
        const code = element("code", "", displayUrl(light.id));
        code.hidden = true;
        copy.addEventListener("click", async () => { if (await copyText(displayUrl(light.id))) notify("Display URL copied.", "success"); });
        show.addEventListener("click", () => { code.hidden = !code.hidden; show.textContent = code.hidden ? "Show URL" : "Hide URL"; });
        actions.append(copy, show);
        displayUrlRow = url;
        url.append(code);
      }
      if (isDmx) {
        const select = button(state.dmxPatchFixtureId === light.id ? "Selected for patch" : "Select to patch", "console-button subtle-button");
        select.addEventListener("click", () => {
          state.dmxPatchFixtureId = light.id;
          $("#dmx-patch-fixture").value = light.id;
          $("#dmx-patch-selection").textContent = "Selected: " + light.name + " · tap a channel to set its start address.";
          $("#dmx-patch-panel").hidden = false;
          $("#toggle-dmx-patch").setAttribute("aria-expanded", "true");
          $("#toggle-dmx-patch").textContent = "Close patch table";
        });
        actions.append(select);
      }
      actions.append(destroy);
      row.append(number, name, id, ...artnetFields, actions);
      if (displayUrlRow) row.append(displayUrlRow);
      list.append(row);
    });
  }
  function compareCueIds(left, right) {
    const numericCueId = /^\d{1,3}(?:\.\d{1,3})?$/;
    const leftIsNumeric = numericCueId.test(left);
    const rightIsNumeric = numericCueId.test(right);
    if (leftIsNumeric && rightIsNumeric) return Number(left) - Number(right) || left.localeCompare(right);
    if (leftIsNumeric !== rightIsNumeric) return leftIsNumeric ? -1 : 1;
    return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
  }
  function renderCueList() {
    const list = $("#cue-list");
    list.replaceChildren();
    const stack = state.stacks.find((candidate) => candidate.id === state.activeCueStackId) || state.stacks[0];
    state.activeCueStackId = stack?.id || null;
    const stackTabs = $("#cue-stack-tabs");
    stackTabs.replaceChildren();
    state.stacks.forEach((candidate) => {
      const tab = button("", "cue-stack-tab" + (candidate.id === state.activeCueStackId ? " active" : ""));
      tab.dataset.stackId = candidate.id;
      tab.dataset.contextResource = "cue-stack";
      tab.dataset.resourceId = candidate.id;
      tab.dataset.contextDelete = "cue-stack";
      tab.draggable = state.stacks.length > 1;
      tab.setAttribute("aria-pressed", String(candidate.id === state.activeCueStackId));
      tab.title = "Right-click for GO/Back API calls, rename, or delete this stack";
      const count = state.scenes.filter((scene) => scene.stackId === candidate.id).length;
      const grip = element("span", "reorder-grip", "⠿");
      grip.title = "Drag to reorder cue stacks";
      tab.append(grip, element("strong", "", candidate.name), element("span", "", count + (count === 1 ? " cue" : " cues")));
      bindTouchReorder(grip, ".cue-stack-tab", (item) => item.dataset.stackId, (sourceId, targetId) => {
        const ordered = [...state.stacks];
        const from = ordered.findIndex((item) => item.id === sourceId);
        const to = ordered.findIndex((item) => item.id === targetId);
        if (from < 0 || to < 0 || from === to) return;
        const [moved] = ordered.splice(from, 1);
        ordered.splice(to, 0, moved);
        state.justDraggedCueStack = true;
        void api("/cue-stacks/order", { method: "PUT", body: { stackIds: ordered.map((item) => item.id) } }).then((result) => {
          state.stacks = result.stacks;
          renderCueList();
        }).catch(handleError).finally(() => window.setTimeout(() => { state.justDraggedCueStack = false; }, 220));
      });
      tab.addEventListener("click", () => {
        if (state.justDraggedCueStack) return;
        state.activeCueStackId = candidate.id;
        try { window.localStorage.setItem("webglow.active-cue-stack", candidate.id); } catch {}
        renderCueList();
      });
      tab.addEventListener("dragstart", (event) => {
        state.draggingCueStackId = candidate.id;
        event.dataTransfer?.setData("text/plain", candidate.id);
        event.dataTransfer?.setData("application/x-webglow-stack", candidate.id);
      });
      tab.addEventListener("dragover", (event) => { if (state.draggingCueStackId) event.preventDefault(); });
      tab.addEventListener("drop", (event) => {
        event.preventDefault();
        const sourceId = state.draggingCueStackId || event.dataTransfer?.getData("text/plain");
        if (!sourceId || sourceId === candidate.id) return;
        const ordered = [...state.stacks];
        const from = ordered.findIndex((item) => item.id === sourceId);
        const to = ordered.findIndex((item) => item.id === candidate.id);
        if (from < 0 || to < 0) return;
        const [moved] = ordered.splice(from, 1);
        ordered.splice(to, 0, moved);
        state.justDraggedCueStack = true;
        void api("/cue-stacks/order", { method: "PUT", body: { stackIds: ordered.map((item) => item.id) } }).then((result) => {
          state.stacks = result.stacks;
          renderCueList();
        }).catch(handleError).finally(() => window.setTimeout(() => { state.justDraggedCueStack = false; }, 160));
      });
      stackTabs.append(tab);
    });
    $("#cue-stack-title").textContent = stack?.name || "No cue stack";
    $("#cue-stack-name").value = "";
    const rank = new Map((stack?.cueOrder || []).map((id, index) => [id, index]));
    const visibleScenes = state.scenes.filter((scene) => stack && scene.stackId === stack.id).sort((left, right) => (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER) || compareCueIds(left.id, right.id));
    const knownCueIds = new Set(state.scenes.map((scene) => scene.id));
    state.selectedCueIds = new Set([...state.selectedCueIds].filter((id) => knownCueIds.has(id)));
    const moveTarget = $("#cue-move-target");
    moveTarget.replaceChildren(...state.stacks.map((candidate) => new Option(candidate.name, candidate.id)));
    moveTarget.value = stack?.id || "";
    updateCueSelectionControls();
    $("#cue-empty").hidden = visibleScenes.length > 0;
    $("#cue-empty").textContent = stack ? `The ${stack.name} stack is empty. Record a cue or update this stack from the programmer.` : "Create a cue stack to start programming.";
    $("#cue-go-next").disabled = !stack;
    $("#cue-back").disabled = !stack;
    const active = state.scenes.find((scene) => scene.id === state.footerActiveCueId);
    $("#active-cue").textContent = active
      ? (state.footerActiveCueReleased ? "Killed " : "Live ") + active.id + " · " + active.name
      : "Standby";
    $("#kill-active-cue").disabled = !active || state.cueReleaseInFlight;
    const followSelect = $("#cue-follow-id");
    const priorFollow = followSelect.value;
    followSelect.replaceChildren(new Option("None", ""), ...state.scenes.map((scene) => new Option(scene.id + " · " + scene.name, scene.id)));
    followSelect.value = state.scenes.some((scene) => scene.id === priorFollow) ? priorFollow : "";
    visibleScenes.forEach((scene) => {
      const row = element("article", "cue-row" + (scene.id === state.activeCueId ? " active" : "") + (state.selectedCueIds.has(scene.id) ? " selected" : ""));
      row.draggable = true;
      row.dataset.cueId = scene.id;
      row.dataset.contextResource = "cue";
      row.dataset.resourceId = scene.id;
      row.title = "Right-click for API calls, FreeShow setup, rename, or delete";
      row.addEventListener("dragstart", (event) => {
        if (event.target.closest(".api-call-control")) { event.preventDefault(); return; }
        state.draggingCueId = scene.id;
        event.dataTransfer?.setData("text/plain", scene.id);
        event.dataTransfer?.setData("application/x-webglow-cue", scene.id);
        event.dataTransfer?.setData("application/x-webglow-cue-group", JSON.stringify(state.selectedCueIds.has(scene.id) ? [...state.selectedCueIds] : [scene.id]));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "copyMove";
      });
      row.addEventListener("dragover", (event) => { if (state.draggingCueId) event.preventDefault(); });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const sourceId = state.draggingCueId || event.dataTransfer?.getData("text/plain");
        if (!sourceId || sourceId === scene.id) return;
        const movingIds = state.selectedCueIds.has(sourceId) ? state.selectedCueIds : new Set([sourceId]);
        const moving = visibleScenes.filter((item) => movingIds.has(item.id));
        const ordered = visibleScenes.filter((item) => !movingIds.has(item.id));
        const to = ordered.findIndex((item) => item.id === scene.id);
        if (!moving.length || to < 0) return;
        ordered.splice(to, 0, ...moving);
        void api(`/cue-stacks/${encodeURIComponent(stack.id)}/cues/order`, { method: "PUT", body: { cueOrder: ordered.map((item) => item.id) } })
          .then((result) => { state.stacks = state.stacks.map((item) => item.id === result.stack.id ? result.stack : item); renderCueList(); })
          .catch(handleError);
      });
      const cueNumber = element("span", "cue-number", scene.id);
      const fadeControl = element("label", "cue-fade-editor");
      fadeControl.title = "Default fade duration. Advanced per-attribute timings can override this value.";
      const fadeInput = document.createElement("input");
      fadeInput.type = "number";
      fadeInput.min = "0";
      fadeInput.max = "60";
      fadeInput.step = "0.01";
      fadeInput.value = String(Number(scene.state.fadeMs || 0) / 1000);
      fadeInput.setAttribute("aria-label", "Fade time for cue " + scene.id + " in seconds");
      fadeInput.addEventListener("pointerdown", (event) => event.stopPropagation());
      fadeInput.addEventListener("change", () => { void updateCueFade(scene.id, fadeInput); });
      fadeControl.append(fadeInput, element("span", "", "s"));
      row.append(
        cueNumber,
        element("span", "cue-name", scene.name),
        element("span", "cue-targets", (scene.ids === "all" ? "All · dynamic" : scene.ids === "guests" ? "Guests · dynamic" : scene.ids.length + " selected") + (scene.scaleEffect ? " · scaled" : "")),
        fadeControl,
      );
      const grip = element("span", "reorder-grip", "⠿");
      grip.title = "Drag to reorder this cue";
      cueNumber.prepend(grip);
      bindTouchReorder(grip, ".cue-row", (item) => item.dataset.cueId, (sourceId, targetId) => {
        const movingIds = state.selectedCueIds.has(sourceId) ? state.selectedCueIds : new Set([sourceId]);
        const moving = visibleScenes.filter((item) => movingIds.has(item.id));
        const ordered = visibleScenes.filter((item) => !movingIds.has(item.id));
        const to = ordered.findIndex((item) => item.id === targetId);
        if (!moving.length || to < 0) return;
        ordered.splice(to, 0, ...moving);
        state.justDraggedCue = true;
        void api(`/cue-stacks/${encodeURIComponent(stack.id)}/cues/order`, { method: "PUT", body: { cueOrder: ordered.map((item) => item.id) } })
          .then((result) => { state.stacks = state.stacks.map((item) => item.id === result.stack.id ? result.stack : item); renderCueList(); })
          .catch(handleError).finally(() => window.setTimeout(() => { state.justDraggedCue = false; }, 220));
      });
      const actions = element("div", "cue-actions");
      const selectCue = document.createElement("input");
      selectCue.type = "checkbox";
      selectCue.className = "cue-select-checkbox";
      selectCue.checked = state.selectedCueIds.has(scene.id);
      selectCue.setAttribute("aria-label", "Select cue " + scene.id + " for copy, move, or duplicate");
      selectCue.addEventListener("change", () => {
        if (selectCue.checked) state.selectedCueIds.add(scene.id);
        else state.selectedCueIds.delete(scene.id);
        renderCueList();
      });
      const load = button("Load", "console-button subtle-button");
      const go = button("Go", "console-button go-button");
      const update = button("Update", "console-button subtle-button");
      const earlier = button("↑", "console-button subtle-button order-control");
      const later = button("↓", "console-button subtle-button order-control");
      const deleteCue = button("Delete", "console-button subtle-button");
      deleteCue.hidden = true;
      deleteCue.dataset.contextDelete = "true";
      earlier.title = "Move cue earlier in this stack";
      later.title = "Move cue later in this stack";
      const cueIndex = visibleScenes.findIndex((candidate) => candidate.id === scene.id);
      earlier.disabled = cueIndex <= 0;
      later.disabled = cueIndex < 0 || cueIndex >= visibleScenes.length - 1;
      load.title = "Load this cue into the programmer for editing without changing live output";
      load.addEventListener("click", () => loadCueToProgrammer(scene));
      go.addEventListener("click", () => runCue(scene));
      update.addEventListener("click", () => openCueUpdateDialog(scene));
      earlier.addEventListener("click", () => { void moveCueOrder(scene.id, -1); });
      later.addEventListener("click", () => { void moveCueOrder(scene.id, 1); });
      deleteCue.addEventListener("click", () => deleteCueById(scene.id));
      actions.append(selectCue, load, go, update, earlier, later, deleteCue);
      row.append(actions);
      list.append(row);
    });
    state.timecodeConsole?.refreshCueOptions();
  }
  function updateCueSelectionControls() {
    const count = state.selectedCueIds.size;
    $("#cue-selection-count").textContent = count ? count + " cue" + (count === 1 ? "" : "s") + " selected" : state.cueClipboard.length ? "Clipboard · " + state.cueClipboard.length + " cue" + (state.cueClipboard.length === 1 ? "" : "s") : "No cues selected";
    $("#cue-copy-selected").disabled = count === 0;
    $("#cue-duplicate-selected").disabled = count === 0;
    $("#cue-paste-selected").disabled = state.cueClipboard.length === 0 || !state.activeCueStackId;
    $("#cue-move-selected").disabled = count === 0 || !$("#cue-move-target").value || state.selectedCueIds.size === 0;
  }
  async function moveCueOrder(cueId, direction) {
    const stack = state.stacks.find((candidate) => candidate.id === state.activeCueStackId);
    if (!stack) return;
    const rank = new Map(stack.cueOrder.map((id, index) => [id, index]));
    const ordered = state.scenes.filter((scene) => scene.stackId === stack.id).sort((left, right) => (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER) || compareCueIds(left.id, right.id));
    const from = ordered.findIndex((scene) => scene.id === cueId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= ordered.length) return;
    [ordered[from], ordered[to]] = [ordered[to], ordered[from]];
    try {
      const result = await api(`/cue-stacks/${encodeURIComponent(stack.id)}/cues/order`, { method: "PUT", body: { cueOrder: ordered.map((scene) => scene.id) } });
      state.stacks = state.stacks.map((candidate) => candidate.id === stack.id ? result.stack : candidate);
      renderCueList();
    } catch (error) { handleError(error); }
  }
  async function deleteCueStackById(stackId) {
    const stack = state.stacks.find((item) => item.id === stackId);
    if (!stack) return;
    const cueIds = state.scenes.filter((scene) => scene.stackId === stack.id).map((scene) => scene.id);
    const otherStacks = state.stacks.filter((candidate) => candidate.id !== stack.id);
    const destination = stack.id === "main" || !otherStacks.length
      ? stack.name + " · preserved cues"
      : (otherStacks.find((candidate) => candidate.id === "main") || otherStacks[0]).name;
    const detail = cueIds.length
      ? ` Its ${cueIds.length} cue${cueIds.length === 1 ? "" : "s"} will be kept in “${destination}”.`
      : "";
    if (!window.confirm("Delete cue stack “" + stack.name + "”?" + detail)) return;
    try {
      await api("/cue-stacks/" + encodeURIComponent(stack.id), { method: "DELETE" });
      await loadScenes();
      const preservedCue = state.scenes.find((scene) => cueIds.includes(scene.id));
      const preservedStack = preservedCue && state.stacks.find((candidate) => candidate.id === preservedCue.stackId);
      try {
        if (state.activeCueStackId) window.localStorage.setItem("webglow.active-cue-stack", state.activeCueStackId);
        else window.localStorage.removeItem("webglow.active-cue-stack");
      } catch {}
      renderCueList();
      notify(preservedStack
        ? `Cue stack deleted; its cues were kept in “${preservedStack.name}”.`
        : `Cue stack “${stack.name}” deleted.`, "success");
    } catch (error) { handleError(error); }
  }
  function renderServerDetails(metrics) {
    const details = $("#server-details");
    details.replaceChildren();
    const add = (key, value) => {
      const row = element("div");
      row.append(element("dt", "", key), element("dd", "", value));
      details.append(row);
    };
    add("Portal address", window.location.origin);
    add("Display address", state.settings.publicBaseUrl || "Current portal address");
    add("Portal access", "Username and password");
    add("Automation token", state.settings.controllerBearerTokenConfigured ? "Configured" : "Not configured");
    add("Recovery token", state.settings.passwordResetConfigured ? "Configured" : "Not configured");
    if (state.settings.server) {
      add("Bind address", state.settings.server.host || "Unknown");
      add("Listening port", String(state.settings.server.port));
      if (state.settings.server.restartRequired) add("Listener settings", "Saved changes apply after restart");
      const https = state.settings.server.https;
      if (https) {
        add("HTTPS listener", https.enabled ? "Enabled · public port " + https.publicPort : "Disabled");
        add("HTTPS certificate", https.certificateMode === "local-ca" ? "WebGlow-generated local CA" : https.certificateMode === "custom" ? "Custom PEM certificate" : "Not configured");
        if (https.configuredHosts?.length) add("Additional certificate names", https.configuredHosts.join(", "));
        if (https.localCaFingerprint) add("Local CA SHA-256", https.localCaFingerprint);
        const trustNote = $("#https-trust-note");
        trustNote.textContent = https.certificateMode === "local-ca"
          ? "WebGlow generated a local CA and an IP/domain-matched server certificate. Browsers still warn until the CA is installed and trusted on each device. For a zero-warning guest experience, provide a publicly trusted certificate for your domain. WebGlow learns the current HTTP host automatically; restart after saving a different public URL to add that name."
          : https.certificateMode === "custom"
            ? "The custom certificate must include the exact IP address or domain in the public URL and a complete certificate chain. Browser trust depends on the issuing authority. Set WEBGLOW_TLS_CERT_FILE and WEBGLOW_TLS_KEY_FILE in the deployment environment; restart after changing certificate files."
            : "HTTPS is disabled. Set WEBGLOW_HTTPS_ENABLED=true in the application environment and restart WebGlow.";
        $("#download-https-ca").hidden = https.certificateMode !== "local-ca";
      }
      add("CORS policy", state.settings.server.corsOrigin);
      add("Persistent storage", state.settings.server.persistence);
    }
  }
  function renderSecretStatus() {
    const apiConfigured = state.settings.controllerBearerTokenConfigured === true;
    const recoveryConfigured = state.settings.passwordResetConfigured === true;
    $("#api-token-status").textContent = apiConfigured
      ? "A Bearer token is active. Reveal it here or generate a replacement."
      : "No Bearer token is configured. Generate one to enable token-authenticated management API access.";
    $("#recovery-token-status").textContent = recoveryConfigured
      ? "A recovery key is configured. Keep a copy somewhere safe."
      : "No recovery key is configured. Generate one to enable Forgot password? on the sign-in screen.";
  }
  function renderGuestSharing() {
    const enabled = state.settings.guestRegistrationEnabled === true;
    $("#guest-registration-enabled").checked = enabled;
    $("#guest-share").hidden = !enabled;
    $("#setup-guest-share").hidden = !enabled;
    if (!enabled) return;
    $("#guest-join-url").textContent = guestJoinUrl();
    const qrUrl = "/api/v1/guest-registration/qr?cache=" + Date.now();
    $("#guest-qr").src = qrUrl;
    $("#setup-guest-qr").src = qrUrl;
  }
  async function downloadQrPng(source, filename) {
    const image = new Image();
    image.src = source;
    await image.decode();
    const size = 1200;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser could not prepare the QR image.");
    context.clearRect(0, 0, size, size);
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, size, size);
    const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("PNG conversion failed.")), "image/png"));
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
  function openQrModal(image) {
    const modal = $("#qr-modal");
    const preview = $("#qr-modal-image");
    preview.src = image.currentSrc || image.src;
    preview.alt = image.alt || "Enlarged QR code";
    $("#qr-modal-label").textContent = image.id === "public-url-qr-image" ? $("#public-url-qr-label").textContent : guestJoinUrl();
    modal.dataset.filename = image.id === "public-url-qr-image" ? "WebGlow-application-QR.png" : "WebGlow-guest-join-QR.png";
    if (typeof modal.showModal === "function") modal.showModal();
    else modal.setAttribute("open", "");
  }
  function cueApiRequests(scene) {
    const stackId = scene.stackId || "main";
    return [
      { label: `GO Cue ${scene.id}`, method: "POST", path: "/scenes/" + encodeURIComponent(scene.id) + "/go" },
      { label: `GO Cue ${scene.id} with a 1 s fade override`, method: "POST", path: "/scenes/" + encodeURIComponent(scene.id) + "/go", body: { fadeMs: 1000 } },
      { label: `Release Cue ${scene.id} with a fade`, method: "POST", path: "/scenes/" + encodeURIComponent(scene.id) + "/release", body: { fadeMs: scene.fadeOutMs ?? scene.state.fadeMs ?? 0 } },
      { label: "GO next cue in " + (state.stacks.find((stack) => stack.id === stackId)?.name || "Main"), method: "POST", path: "/cue-stacks/" + encodeURIComponent(stackId) + "/go" },
      { label: "Back to previous cue", method: "POST", path: "/cue-stacks/" + encodeURIComponent(stackId) + "/back" },
    ];
  }
  function freeShowTokenPath() {
    const modal = $("#cue-api-modal");
    const type = modal.dataset.resourceType;
    const collection = type === "hit" ? "hits" : type === "sequence" ? "timecode/sequences" : type === "fader" ? "playback/faders" : "scenes";
    return "/" + collection + "/" + encodeURIComponent(modal.dataset.resourceId || "") + "/trigger-token";
  }
  function freeShowResourceLabel() {
    const type = $("#cue-api-modal").dataset.resourceType;
    return type === "hit" ? "HIT" : type === "sequence" ? "song timeline" : type === "fader" ? "playback fader" : "cue";
  }
  function openFreeShowTriggerModal(type, item) {
    const base = state.settings.publicBaseUrl || window.location.origin;
    const url = new URL("/api/v1/", base).toString();
    const label = type === "hit" ? "HIT" : type === "sequence" ? "Song timeline" : type === "fader" ? "Playback fader" : "Cue";
    $("#cue-api-title").textContent = "FreeShow · " + label + " · " + item.name;
    $("#cue-api-url").value = url;
    const modal = $("#cue-api-modal");
    modal.dataset.resourceType = type;
    modal.dataset.resourceId = item.id;
    $("#cue-api-instructions").textContent = type === "hit"
      ? "Use this shared POST URL. In FreeShow, send only triggerToken as a JSON message value; the key selects this HIT, which uses its saved hold, sweep, and fade-out timings."
      : type === "sequence"
        ? "Use this shared POST URL. In FreeShow, send triggerToken as a JSON message value to play this song timeline. Add positionMs (milliseconds) to start at a cue position inside the song, for example 42000 starts at 42 seconds. Events earlier than that position are skipped."
        : type === "fader"
          ? "Use this shared POST URL. In FreeShow, send triggerToken to address this fader. An optional action can be go, back, pause, resume, release, trigger, or intensity; fadeMs and master can be supplied when relevant."
          : "Use this shared POST URL. In FreeShow, send triggerToken as a JSON message value to run this cue. You can also supply fadeMs in milliseconds to override the cue fade for this trigger.";
    $("#cue-trigger-key").value = "";
    $("#cue-trigger-key").type = "password";
    $("#load-cue-trigger-key").textContent = "Show current key";
    $("#copy-cue-trigger-key").disabled = true;
    $("#cue-trigger-key-status").textContent = "No key loaded. Generate or show this " + freeShowResourceLabel() + "'s trigger key.";
    if (typeof modal.showModal === "function") modal.showModal();
    else modal.setAttribute("open", "");
  }
  function openCueApiModal(scene) { openFreeShowTriggerModal("cue", scene); }
  function closeCueApiModal() {
    $("#cue-api-modal").close();
    $("#cue-trigger-key").value = "";
    $("#cue-trigger-key").type = "password";
  }
  document.addEventListener("click", (event) => {
    const image = event.target.closest?.("img.qr-code-preview");
    if (image) openQrModal(image);
  });
  $("#qr-modal-close").addEventListener("click", () => $("#qr-modal").close());
  $("#qr-modal").addEventListener("click", (event) => { if (event.target === event.currentTarget) event.currentTarget.close(); });
  $("#cue-api-modal-close").addEventListener("click", closeCueApiModal);
  $("#cue-api-modal").addEventListener("click", (event) => { if (event.target === event.currentTarget) closeCueApiModal(); });
  $("#cue-api-modal").addEventListener("close", () => {
    $("#cue-trigger-key").value = "";
    $("#cue-trigger-key").type = "password";
    $("#copy-cue-trigger-key").disabled = true;
    $("#load-cue-trigger-key").textContent = "Show current key";
  });
  $("#copy-cue-api-url").addEventListener("click", async () => {
    if (await copyText($("#cue-api-url").value)) notify("FreeShow trigger URL copied.", "success");
  });
  $("#load-cue-trigger-key").addEventListener("click", async () => {
    const input = $("#cue-trigger-key");
    if (input.type === "text") {
      input.type = "password";
      $("#load-cue-trigger-key").textContent = "Show current key";
      return;
    }
    try {
      const label = freeShowResourceLabel();
      const result = await api(freeShowTokenPath());
      input.value = result.token || "";
      if (result.configured) {
        input.type = "text";
        $("#load-cue-trigger-key").textContent = "Hide key";
        $("#copy-cue-trigger-key").disabled = false;
        $("#cue-trigger-key-status").textContent = "This key can trigger only this " + label + ". Add it to a FreeShow message named triggerToken.";
      } else {
        $("#copy-cue-trigger-key").disabled = true;
        $("#cue-trigger-key-status").textContent = "No FreeShow trigger key is configured for this " + label + ". Generate one below.";
      }
    } catch (error) { handleError(error); }
  });
  $("#generate-cue-trigger-key").addEventListener("click", async () => {
    const label = freeShowResourceLabel();
    if (!window.confirm("Generate or rotate this " + label + "'s FreeShow key? The previous key will stop working.")) return;
    try {
      const result = await api(freeShowTokenPath(), { method: "POST", body: {} });
      $("#cue-trigger-key").value = result.token;
      $("#cue-trigger-key").type = "text";
      $("#load-cue-trigger-key").textContent = "Hide key";
      $("#copy-cue-trigger-key").disabled = false;
      $("#cue-trigger-key-status").textContent = "Copy this key into FreeShow as the value of a message named triggerToken.";
      notify(label + "-only FreeShow key generated.", "success");
    } catch (error) { handleError(error); }
  });
  $("#copy-cue-trigger-key").addEventListener("click", async () => {
    const token = $("#cue-trigger-key").value;
    if (!token) return;
    if (await copyText(token)) notify("FreeShow trigger key copied.", "success");
  });
  $("#revoke-cue-trigger-key").addEventListener("click", async () => {
    const label = freeShowResourceLabel();
    if (!window.confirm("Revoke this " + label + "'s FreeShow key? It will no longer trigger the item.")) return;
    try {
      await api(freeShowTokenPath(), { method: "DELETE" });
      $("#cue-trigger-key").value = "";
      $("#cue-trigger-key").type = "password";
      $("#load-cue-trigger-key").textContent = "Show current key";
      $("#copy-cue-trigger-key").disabled = true;
      $("#cue-trigger-key-status").textContent = "The FreeShow trigger key was revoked.";
      notify("FreeShow trigger key revoked.", "success");
    } catch (error) { handleError(error); }
  });
  $("#qr-modal-download").addEventListener("click", async () => {
    try { await downloadQrPng($("#qr-modal-image").src, $("#qr-modal").dataset.filename || "WebGlow-QR.png"); notify("Transparent PNG downloaded.", "success"); }
    catch (error) { handleError(error); }
  });
  function formatBytes(bytes) {
    const units = ["B", "KB", "MB", "GB"];
    let value = Number(bytes) || 0;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
    return (value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)) + " " + units[unit];
  }
  function formatDuration(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours ? hours + "h " + minutes + "m" : minutes + "m " + (total % 60) + "s";
  }
  function renderDetailList(selector, entries) {
    const root = $(selector);
    root.replaceChildren();
    entries.forEach(([key, value]) => {
      const row = element("div");
      row.append(element("dt", "", key), element("dd", "", value));
      root.append(row);
    });
  }
  function renderCommandHistory() {
    const list = $("#command-history-list");
    list.replaceChildren();
    const data = state.history || { events: [], count: 0, storageBytes: 0, retention: state.settings.historyRetention || "month" };
    const events = data.events || [];
    $("#history-summary").textContent = data.count + " commands · " + formatBytes(data.storageBytes);
    $("#history-load-older").hidden = !data.hasMore;
    $("#history-undo").disabled = !data.undoAvailable;
    $("#history-redo").disabled = !data.redoAvailable;
    if (!events.length) {
      const emptyMessage = data.count > 0
        ? "Open History to load the retained command list."
        : "No commands in the selected history window yet.";
      list.append(element("p", "console-empty", emptyMessage));
      return;
    }
    events.forEach((entry) => {
      const row = element("article", "history-row");
      const stamp = new Date(entry.at);
      row.append(
        element("time", "history-time", Number.isNaN(stamp.getTime()) ? "—" : stamp.toLocaleString()),
        element("strong", "history-action", entry.action),
        element("span", "history-summary-text", entry.summary),
        element("span", "history-fixtures", entry.fixtureIds?.length ? entry.fixtureIds.length + " fixtures" : "system"),
      );
      if (entry.detail) row.append(element("small", "history-detail", entry.detail));
      if (entry.canRestore) {
        const restore = button("Restore point", "console-button subtle-button history-restore");
        restore.title = "Restore the affected fixtures to their output at this history point";
        restore.addEventListener("click", () => { void restoreHistoryPoint(entry.id); });
        row.append(restore);
      }
      list.append(row);
    });
    if (data.count > events.length) list.append(element("p", "history-detail", "Showing the latest " + events.length + " of " + data.count + " retained commands."));
  }
  async function restoreHistoryPoint(eventId) {
    if (!window.confirm("Restore the affected fixtures to their output at this history point?")) return;
    try {
      const result = await api("/history/" + encodeURIComponent(eventId) + "/restore", { method: "POST", body: {} });
      mergeUpdatedLights(result.lights || []);
      renderFixtureGrid();
      await loadHistory(!$("#command-history-panel").hidden);
      notify("Fixtures restored to the selected history point.", "success");
    } catch (error) { handleError(error); }
  }
  function mergeUpdatedLights(updated) {
    const byId = new Map(updated.map((light) => [light.id, light]));
    state.lights = state.lights.map((light) => byId.get(light.id) || light);
  }
  async function moveHistory(direction) {
    try {
      const result = await api("/history/" + direction, { method: "POST", body: {} });
      mergeUpdatedLights(result.lights || []);
      renderFixtureGrid();
      await loadHistory(!$("#command-history-panel").hidden);
      notify(direction === "undo" ? "Output change undone." : "Output change redone.", "success");
    } catch (error) { handleError(error); }
  }
  async function moveEditorHistory(direction) {
    const source = direction === "undo" ? state.editorUndo : state.editorRedo;
    const destination = direction === "undo" ? state.editorRedo : state.editorUndo;
    if (!source.length) return;
    let current;
    let target;
    try {
      current = await fetchEditorSnapshot();
      target = source.pop();
      state.applyingEditorSnapshot = true;
      await api("/editor/snapshot", { method: "PUT", body: target });
      destination.push(current);
      updateEditorHistoryButtons();
      state.timecodeConsole?.stopPlayback();
      state.timecodeConsole?.stopSongRecording(true, false);
      await Promise.all([loadScenes(), loadLights()]);
      await state.timecodeConsole?.load();
      notify(direction === "undo" ? "Programming edit undone." : "Programming edit redone.", "success");
    } catch (error) {
      if (target) source.push(target);
      handleError(error);
    } finally {
      state.applyingEditorSnapshot = false;
      updateEditorHistoryButtons();
    }
  }
  function renderMediaLibrary() {
    const list = $("#media-library");
    list.replaceChildren();
    const totalBytes = state.mediaAssets.reduce((total, asset) => total + asset.sizeBytes, 0);
    $("#media-storage").textContent = formatBytes(totalBytes) + " in library";
    $("#apply-media").disabled = !state.mediaAssets.some((asset) => asset.id === state.selectedMediaId);
    state.mediaAssets.forEach((asset) => {
      const row = element("article", "media-card" + (asset.id === state.selectedMediaId ? " selected" : ""));
      row.dataset.contextResource = "media";
      row.dataset.resourceId = asset.id;
      const choose = button("", "media-select");
      choose.setAttribute("aria-pressed", String(asset.id === state.selectedMediaId));
      if (asset.kind === "image") {
        const image = element("img");
        image.src = asset.url;
        image.alt = "";
        choose.append(image);
      } else {
        choose.append(element("span", "media-video-mark", asset.url.toLowerCase().endsWith(".webm") || asset.url.toLowerCase().endsWith(".mp4") ? "▶" : "GIF"));
      }
      const details = element("div", "media-card-details");
      const label = asset.name || (asset.kind === "video" ? "Video loop" : asset.url.toLowerCase().endsWith(".gif") ? "Animated GIF" : "Still image");
      details.append(element("b", "", label), element("span", "", (asset.builtIn ? "Built-in preset · " : "") + formatBytes(asset.sizeBytes)));
      choose.addEventListener("click", () => {
        state.selectedMediaId = asset.id;
        $("#program-media-status").textContent = label + " ready to add";
        renderMediaLibrary();
      });
      row.append(choose, details);
      if (!asset.builtIn) {
        const remove = button("Delete", "console-button subtle-button");
        remove.hidden = true;
        remove.dataset.contextDelete = "true";
        remove.addEventListener("click", async () => {
          if (!window.confirm("Delete this media file? Displays using it will no longer be able to load it.")) return;
          try {
            await api("/media/" + encodeURIComponent(asset.id), { method: "DELETE" });
            state.mediaAssets = state.mediaAssets.filter((candidate) => candidate.id !== asset.id);
            if (state.selectedMediaId === asset.id) state.selectedMediaId = null;
            if (state.programmer.mediaUrl === asset.url) { state.programmer.mediaUrl = null; state.programmer.mediaKind = null; state.programmer.mediaTouched = true; }
            renderMediaLibrary();
            notify("Media deleted.", "success");
          } catch (error) { handleError(error); }
        });
        row.append(remove);
      }
      list.append(row);
    });
    if (!state.mediaAssets.length) list.append(element("p", "console-empty", "Upload a GIF, image, or silent video to build a media layer."));
    if (state.programmer.mediaUrl) {
      const current = state.mediaAssets.find((asset) => asset.url === state.programmer.mediaUrl);
      $("#program-media-opacity").value = String(state.programmer.mediaOpacity ?? 100);
      $("#program-media-opacity-output").textContent = $("#program-media-opacity").value + "%";
      const selected = state.mediaAssets.find((asset) => asset.id === state.selectedMediaId);
      const label = (asset) => asset.name || (asset.kind === "video" ? "video loop" : asset.url.toLowerCase().endsWith(".gif") ? "animated GIF" : "still image");
      $("#program-media-status").textContent = selected && selected.url !== state.programmer.mediaUrl
        ? "Selected · " + label(selected) + " ready to add"
        : current ? "Playing · " + label(current) : "A media layer is in the current look";
    } else if (state.selectedMediaId) {
      $("#program-media-status").textContent = "Selected · ready to add as a layer";
    } else {
      $("#program-media-status").textContent = "No media layer in the current look";
    }
  }
  function renderMonitoring() {
    const metrics = state.metrics;
    const guests = state.guests;
    if (!metrics) return;
    const traffic = metrics.traffic || {};
    const process = metrics.process || {};
    const host = metrics.host || {};
    $("#monitor-cpu").textContent = Number(process.cpuPercent || 0).toFixed(1) + "%";
    $("#monitor-memory").textContent = formatBytes(process.rssBytes);
    $("#monitor-sockets").textContent = String(traffic.activeDisplaySockets || 0);
    $("#monitor-guests-count").textContent = String(guests?.registered || 0);
    renderDetailList("#monitor-process", [
      ["Uptime", formatDuration(metrics.uptimeSeconds)],
      ["CPU", Number(process.cpuPercent || 0).toFixed(1) + "%"],
      ["RSS memory", formatBytes(process.rssBytes)],
      ["Heap used", formatBytes(process.heapUsedBytes) + " of " + formatBytes(process.heapTotalBytes)],
      ["Started", metrics.startedAt ? new Date(metrics.startedAt).toLocaleString() : "—"],
    ]);
    renderDetailList("#monitor-traffic", [
      ["Requests", String(traffic.requests || 0)],
      ["Received", formatBytes(traffic.receivedBytes)],
      ["Sent", formatBytes(traffic.sentBytes)],
      ["Display sockets", String(traffic.activeDisplaySockets || 0)],
      ["Scope", traffic.note || "WebGlow service traffic"],
    ]);
    renderDetailList("#monitor-host", [
      ["Runtime", (host.platform || "—") + " · " + (host.architecture || "—")],
      ["CPUs", String(host.cpus || "—")],
      ["Free memory", formatBytes(host.freeMemoryBytes) + " of " + formatBytes(host.totalMemoryBytes)],
      ["Load average", Array.isArray(host.loadAverage) ? host.loadAverage.map((value) => Number(value).toFixed(2)).join(" · ") : "—"],
    ]);
    renderDetailList("#monitor-guests", [
      ["Registration", guests?.registrationEnabled ? "Open" : "Closed"],
      ["Registered", String(guests?.registered || 0)],
      ["Active lights", String(guests?.active || 0)],
      ["Guest sockets", String(guests?.activeSockets || 0)],
      ["Guest state", formatBytes(guests?.resources?.persistedStateBytes)],
      ["Guest traffic", formatBytes(guests?.resources?.outboundWebsocketBytes)],
    ]);
    const guestList = $("#monitor-guest-list");
    guestList.replaceChildren();
    (guests?.guests || []).slice(0, 24).forEach((guest) => {
      const row = element("div", "monitor-guest" + (guest.connected ? " connected" : ""));
      const seen = guest.lastSeenAt ? new Date(guest.lastSeenAt).toLocaleString() : "unknown";
      row.append(element("b", "", guest.name), element("span", "", guest.connected ? "Connected" : "Offline · " + seen));
      guestList.append(row);
    });
    if (!(guests?.guests || []).length) guestList.append(element("p", "console-empty", "No guest lights have registered."));
    $("#monitor-updated").textContent = "Last refreshed " + new Date().toLocaleTimeString() + ". Values update every 15 seconds while the portal is open.";
  }
  async function loadLights() {
    const [result, groupResult] = await Promise.all([api("/lights"), api("/fixture-groups")]);
    const previousGuestIds = new Set(state.lights.filter((light) => light.guest).map((light) => light.id));
    state.lights = (result.lights || []).sort((left, right) => left.id.localeCompare(right.id));
    state.settings.fixtureGroups = groupResult.groups || [];
    const existing = new Set(state.lights.map((light) => light.id));
    state.selected = new Set([...state.selected].filter((id) => existing.has(id)));
    state.selectedGuestIds = new Set([...state.selectedGuestIds].filter((id) => existing.has(id)));
    renderFixtureGrid();
    const joinedGuests = state.lights.filter((light) => light.guest && !previousGuestIds.has(light.id));
    if (joinedGuests.length && state.settings.guestControlMode === "scalable" && state.programmerGuestTarget && joinedGuests.some((light) => !state.programmerGuestSection || light.guest?.section === state.programmerGuestSection)) {
      scheduleProgrammerApply();
    }
    renderSetupLights();
    const signature = JSON.stringify(state.lights.filter((light) => light.kind === "dmx").map((light) => [light.id, light.name, light.fixtureNumber, light.dmx]));
    if (signature !== state.dmxPatchSignature) {
      state.dmxPatchSignature = signature;
      renderDmxSetup();
    }
  }
  async function loadScenes() {
    const result = await api("/scenes");
    state.scenes = result.scenes || [];
    state.stacks = result.stacks || [];
    try {
      const rememberedStack = window.localStorage.getItem("webglow.active-cue-stack");
      state.activeCueStackId = state.stacks.some((stack) => stack.id === rememberedStack) ? rememberedStack : state.stacks[0]?.id || null;
    } catch { state.activeCueStackId = state.stacks[0]?.id || null; }
    try {
      const remembered = window.localStorage.getItem("webglow.active-cue");
      state.activeCueId = state.scenes.some((scene) => scene.id === remembered) ? remembered : null;
      state.activeCueReleased = Boolean(state.activeCueId && window.localStorage.getItem("webglow.active-cue-released") === state.activeCueId);
      state.footerActiveCueId = state.activeCueId;
      state.footerActiveCueReleased = state.activeCueReleased;
    } catch { state.activeCueId = null; state.activeCueReleased = false; state.footerActiveCueId = null; state.footerActiveCueReleased = false; }
    renderCueList();
    void refreshCuePlayback();
  }
  async function refreshCuePlayback() {
    try {
      const playback = await api("/playback/state");
      const activeCueByStack = playback.activeCueByStack || {};
      const releasedCueByStack = playback.releasedCueByStack || {};
      const activeId = state.scenes.some((scene) => scene.id === activeCueByStack[state.activeCueStackId])
        ? activeCueByStack[state.activeCueStackId]
        : null;
      const released = Boolean(activeId && releasedCueByStack[state.activeCueStackId] === activeId);
      const footerStackId = state.stacks.some((stack) => stack.id === playback.lastActiveCueStackId)
        ? playback.lastActiveCueStackId
        : state.activeCueStackId;
      const footerId = state.scenes.some((scene) => scene.id === activeCueByStack[footerStackId])
        ? activeCueByStack[footerStackId]
        : null;
      const footerReleased = Boolean(footerId && releasedCueByStack[footerStackId] === footerId);
      if (state.activeCueId === activeId && state.activeCueReleased === released && state.footerActiveCueId === footerId && state.footerActiveCueReleased === footerReleased) return;
      state.activeCueId = activeId;
      state.activeCueReleased = released;
      state.footerActiveCueId = footerId;
      state.footerActiveCueReleased = footerReleased;
      try {
        if (activeId) window.localStorage.setItem("webglow.active-cue", activeId);
        else window.localStorage.removeItem("webglow.active-cue");
        if (released) window.localStorage.setItem("webglow.active-cue-released", activeId);
        else window.localStorage.removeItem("webglow.active-cue-released");
      } catch {}
      renderCueList();
    } catch {}
  }
  async function loadSettings() {
    state.settings = await api("/settings");
    $("#public-base-url").value = state.settings.publicBaseUrl || "";
    renderServerDetails(state.metrics);
    renderSecretStatus();
    renderGuestSharing();
    $("#history-retention").value = state.settings.historyRetention || "month";
    $("#guest-auto-remove-enabled").checked = state.settings.guestAutoRemoveEnabled === true;
    $("#guest-inactivity-hours").value = String(state.settings.guestInactivityHours || 24);
    $("#guest-remember-hours").value = String(state.settings.guestRememberHours || 24);
    $("#auto-refresh-devices").checked = state.settings.autoRefreshDevices !== false;
    $("#seat-sections").value = (state.settings.seatSections || ["Left", "Centre", "Right"]).join("\n");
    $("#guest-control-mode").value = state.settings.guestControlMode || "individual";
    $("#virtual-subsections-enabled").checked = state.settings.virtualSubsectionsEnabled === true;
    $("#virtual-subsections-count").value = String(state.settings.virtualSubsectionsCount || 3);
    $("#virtual-subsections-count-field").hidden = !$("#virtual-subsections-enabled").checked;
    $("#fixture-sort-mode").value = state.settings.fixtureSortMode || "id";
    $("#network-host").value = state.settings.networkHost || state.settings.server?.host || "0.0.0.0";
    $("#network-port").value = String(state.settings.networkPort || state.settings.server?.port || 1828);
    $("#https-port").value = String(state.settings.httpsPort || state.settings.server?.https?.port || 18443);
    $("#allowed-client-networks").value = (state.settings.allowedClientNetworks || []).join("\n");
    $("#allowed-origins").value = (state.settings.allowedOrigins || []).join("\n");
    $("#wled-request-timeout").value = String(state.settings.wledRequestTimeoutMs || 5000);
    renderFixtureGroupControls();
    renderFixtureGrid();
    renderSettingsCategory(document.querySelector("[data-settings-tab].active")?.dataset.settingsTab || "display");
    void loadCloudflared().catch(handleError);
    void loadNetworkLogs().catch(handleError);
  }
  function renderNetworkLogs(entries) {
    const container = $("#network-logs");
    container.replaceChildren();
    if (!entries.length) {
      container.append(element("p", "console-copy", "No network events recorded yet."));
      return;
    }
    for (const entry of entries) {
      const row = element("article", "network-log-entry");
      const heading = element("div", "network-log-heading");
      heading.append(element("strong", "network-log-level " + entry.level, entry.level.toUpperCase()));
      heading.append(element("time", "", new Date(entry.timestamp).toLocaleString()));
      const description = element("p", "network-log-message", entry.message);
      const detailParts = [entry.category, entry.method, entry.route, entry.status ? "HTTP " + entry.status : "", entry.source || "", Number.isFinite(entry.durationMs) ? entry.durationMs + " ms" : ""].filter(Boolean);
      row.append(heading, description, element("small", "network-log-detail", detailParts.join(" · ")));
      container.append(row);
    }
  }
  async function loadNetworkLogs() {
    const result = await api("/network/logs?limit=200");
    renderNetworkLogs(result.entries || []);
  }
  async function loadCloudflared() {
    const tunnel = await api("/tunnel");
    state.cloudflared = tunnel;
    const labels = {
      unconfigured: "Not configured",
      unavailable: "Install cloudflared",
      stopped: "Disconnected",
      starting: "Connecting…",
      connected: "Connected",
      stopping: "Disconnecting…",
      error: "Connection error",
    };
    $("#cloudflared-state").textContent = labels[tunnel.state] || tunnel.state;
    $("#cloudflared-state").dataset.tone = tunnel.state === "connected" ? "success" : tunnel.state === "error" || tunnel.state === "unavailable" ? "error" : "";
    $("#cloudflared-message").textContent = tunnel.message + (tunnel.hostname ? " Public hostname: https://" + tunnel.hostname : "");
    if (document.activeElement !== $("#cloudflared-hostname")) $("#cloudflared-hostname").value = tunnel.hostname || "";
    if (document.activeElement !== $("#cloudflared-auto-start")) $("#cloudflared-auto-start").checked = tunnel.autoStart === true;
    $("#cloudflared-output").textContent = tunnel.output?.length ? tunnel.output.join("\n") : "No tunnel output yet.";
    $("#cloudflared-connect").disabled = tunnel.state === "connected" || tunnel.state === "starting" || tunnel.state === "stopping" || !tunnel.configured || !tunnel.installed;
    $("#cloudflared-disconnect").disabled = tunnel.state === "stopped" || tunnel.state === "unconfigured" || tunnel.state === "unavailable";
    if (["starting", "connected", "stopping"].includes(tunnel.state)) {
      if (!state.cloudflaredTimer) state.cloudflaredTimer = window.setInterval(() => { void loadCloudflared().catch(() => undefined); }, 3000);
    } else if (state.cloudflaredTimer) {
      window.clearInterval(state.cloudflaredTimer);
      state.cloudflaredTimer = null;
    }
  }
  async function loadGuests() {
    const guests = await api("/guests");
    state.guests = guests;
    renderMonitoring();
  }
  async function loadHistory(includeEvents = false, append = false) {
    const offset = append ? (state.history?.events?.length || 0) : 0;
    const query = includeEvents ? "?includeEvents=true&offset=" + offset : "";
    const result = await api("/history" + query);
    if (append && state.history) result.events = [...(state.history.events || []), ...(result.events || [])];
    state.history = result;
    renderCommandHistory();
    $("#history-storage").textContent = state.history.count + " commands · " + formatBytes(state.history.storageBytes) + " on disk";
  }
  async function loadMedia() {
    const response = await api("/media");
    state.mediaAssets = response.assets || [];
    if (!state.selectedMediaId && state.programmer.mediaUrl) {
      state.selectedMediaId = state.mediaAssets.find((asset) => asset.url === state.programmer.mediaUrl)?.id || null;
    }
    if (!state.mediaAssets.some((asset) => asset.id === state.selectedMediaId)) state.selectedMediaId = null;
    renderMediaLibrary();
  }
  async function loadMetrics() {
    try {
      const metrics = await api("/metrics");
      state.metrics = metrics;
      renderServerDetails(metrics);
      renderMonitoring();
    } catch (error) {
      handleError(error);
    }
  }
  function scheduleProgrammerApply() {
    if (state.liveApplyTimer) window.clearTimeout(state.liveApplyTimer);
    $("#live-programmer-status").textContent = "Sending live output…";
    state.liveApplyTimer = window.setTimeout(() => {
      state.liveApplyTimer = null;
      void applyProgrammer(true);
    }, 65);
  }
  async function applyProgrammer(live = false) {
    syncProgrammerFromInputs();
    if (state.liveApplyInFlight) {
      state.liveApplyQueued = true;
      return;
    }
    state.liveApplyInFlight = true;
    let settleLiveApply;
    state.liveApplySettled = new Promise((resolve) => { settleLiveApply = resolve; });
    try {
      if (state.programmerGuestTarget && !selectedLights().length) {
        $("#live-programmer-status").textContent = state.programmerGuestSection ? "Waiting for phones in " + state.programmerGuestSection : "Waiting for audience guests";
        return;
      }
      const program = effectiveProgrammer();
      const programmedTargets = targetIds();
      const useChaseHelper = program.pattern === "chase" && !program.layers?.length && !state.programmer.mediaTouched;
      const result = useChaseHelper
        ? await api("/lights/chase", { method: "POST", body: { ids: programmedTargets, color: program.color, speed: program.speed, fadeMs: program.fadeMs, direction: $("#program-direction").value, on: program.on } })
        : await api("/lights/batch", { method: "POST", body: { ids: programmedTargets, state: program, direction: $("#program-direction").value } });
      state.lights = result.lights || state.lights;
      state.timecodeConsole?.recordProgrammerSnapshot(program, programmedTargets);
      renderFixtureGrid();
      renderSetupLights();
      const message = "Live on " + result.count + " fixture" + (result.count === 1 ? "" : "s");
      $("#live-programmer-status").textContent = message;
      if (!live) { setStatus("Live programmer applied to " + result.count + " fixture" + (result.count === 1 ? "" : "s"), "success"); notify("Live output applied.", "success"); }
    } catch (error) { $("#live-programmer-status").textContent = "Live output unavailable"; handleError(error); }
    finally {
      state.liveApplyInFlight = false;
      settleLiveApply?.();
      if (state.clearAfterApply) {
        state.clearAfterApply = false;
        state.liveApplyQueued = false;
        void clearProgrammer();
      } else if (state.liveApplyQueued) {
        state.liveApplyQueued = false;
        scheduleProgrammerApply();
      }
    }
  }
  async function clearProgrammer() {
    if (state.liveApplyTimer) window.clearTimeout(state.liveApplyTimer);
    state.liveApplyTimer = null;
    state.liveApplyQueued = false;
    if (state.liveApplyInFlight) {
      state.clearAfterApply = true;
      $("#live-programmer-status").textContent = "Clear queued after current output…";
      return;
    }
    state.clearAfterApply = false;
    state.programmerGuestTarget = false;
    state.programmerGuestSection = null;
    state.selectedGuestIds.clear();
    state.selected.clear();
    setProgrammerInputs({
      on: false,
      brightness: 0,
      color: "#000000",
      colors: ["#000000", "#000000"],
      colorTransition: "snap",
      colorTransitions: ["snap", "snap"],
      pattern: "solid",
      speed: 0,
      layers: [],
      mediaUrl: null,
      mediaKind: null,
      mediaOpacity: 0,
    });
    state.blackoutActive = false;
    state.blackoutRestoreIds = [];
    renderBlackoutState();
    $("#program-direction").value = "forward";
    renderFixtureGrid();
    updateCommandLine();
    $("#live-programmer-status").textContent = "Stopping live cues and clearing all fixtures to off…";
    try {
      const result = await api("/playback/clear", { method: "POST", body: {} });
      state.lights = result.lights || state.lights;
      await refreshCuePlayback();
      renderFixtureGrid();
      renderSetupLights();
      renderCueList();
      const stoppedCueCount = Number(result.releasedCueCount || 0);
      const summary = "Programmer cleared · all fixtures off (0%) and blank" + (stoppedCueCount ? " · stopped " + stoppedCueCount + " live cue" + (stoppedCueCount === 1 ? "" : "s") : "");
      const outputWarnings = Array.isArray(result.outputWarnings) ? result.outputWarnings : [];
      $("#live-programmer-status").textContent = summary;
      if (outputWarnings.length) {
        const warning = summary + " · " + outputWarnings.join(" · ");
        setStatus(warning, "error");
        notify(warning + ".", "error");
      } else {
        setStatus(summary, "success");
        notify(summary + ".", "success");
      }
    } catch (error) {
      $("#live-programmer-status").textContent = "Clear failed · retry Clear";
      handleError(error);
    }
  }
  async function makeChase() {
    syncProgrammerFromInputs();
    if (state.programmerGuestTarget && !selectedLights().length) {
      notify("This programmer target is waiting for phones to join.", "error");
      return;
    }
    try {
      const program = effectiveProgrammer();
      const programmedTargets = targetIds();
      const useBatch = program.pattern === "multi-chase" || program.pattern === "color-chase" || Boolean(program.layers?.length) || state.programmer.mediaTouched;
      const result = useBatch
        ? await api("/lights/batch", { method: "POST", body: { ids: programmedTargets, state: program, direction: $("#program-direction").value } })
        : await api("/lights/chase", { method: "POST", body: { ids: programmedTargets, color: program.color, speed: program.speed, fadeMs: program.fadeMs, direction: $("#program-direction").value, on: program.on } });
      state.lights = result.lights || state.lights;
      state.timecodeConsole?.recordProgrammerSnapshot(program, programmedTargets);
      renderFixtureGrid();
      renderSetupLights();
      notify("Chase created.", "success");
    } catch (error) { handleError(error); }
  }
  async function flashFixtures() {
    const before = selectedLights().map((light) => ({ id: light.id, state: { ...light.state } }));
    if (!before.length) return;
    const recordPosition = state.timecodeConsole?.shouldRecordLiveCue() ? state.timecodeConsole.getLiveRecordPosition() : null;
    const stackRecordPosition = state.timecodeConsole?.getStackRecordPosition() || null;
    try {
      await api("/lights/batch", { method: "POST", body: { ids: targetIds(), state: { on: true, brightness: 100, fadeMs: 0 } } });
      await state.timecodeConsole?.recordManualTimecodeEvent("flash", {}, recordPosition, 350, "Flash", stackRecordPosition);
      window.setTimeout(() => {
        void Promise.all(before.map((light) => api("/lights/" + encodeURIComponent(light.id), {
          method: "PATCH",
          body: { on: light.state.on, brightness: light.state.brightness, fadeMs: 0 },
        }))).then(loadLights).catch(handleError);
      }, 350);
    } catch (error) { handleError(error); }
  }
  function renderBlackoutState() {
    ["#blackout", "#master-blackout"].forEach((selector) => {
      const control = $(selector);
      control.textContent = state.blackoutActive ? "Restore output" : "Blackout";
      control.setAttribute("aria-pressed", String(state.blackoutActive));
      control.classList.toggle("active", state.blackoutActive);
    });
  }
  async function blackout() {
    try {
      if (state.blackoutActive) {
        if (state.blackoutRestoreIds.length) await api("/lights/batch", { method: "POST", body: { ids: state.blackoutRestoreIds, state: { on: true, fadeMs: effectiveProgrammer().fadeMs } } });
        state.blackoutActive = false;
        state.blackoutRestoreIds = [];
        renderBlackoutState();
        await loadLights();
        notify("Blackout released; previous live fixtures restored.", "success");
        return;
      }
      const recordPosition = state.timecodeConsole?.shouldRecordLiveCue() ? state.timecodeConsole.getLiveRecordPosition() : null;
      const stackRecordPosition = state.timecodeConsole?.getStackRecordPosition() || null;
      state.blackoutRestoreIds = state.lights.filter((light) => light.state.on).map((light) => light.id);
      await api("/lights/batch", { method: "POST", body: { ids: "all", state: { on: false, fadeMs: 0 } } });
      await state.timecodeConsole?.recordManualTimecodeEvent("blackout", {}, recordPosition, 0, "Blackout", stackRecordPosition);
      state.blackoutActive = true;
      renderBlackoutState();
      await loadLights();
      notify("Blackout active.", "success");
    } catch (error) { handleError(error); }
  }
  async function restoreOutput() {
    if (state.blackoutActive) return blackout();
    try {
      await api("/lights/batch", { method: "POST", body: { ids: "all", state: { on: true, fadeMs: effectiveProgrammer().fadeMs } } });
      await loadLights();
      notify("Output restored.", "success");
    } catch (error) { handleError(error); }
  }
  function selectedFixtureGroup() {
    return (state.settings.fixtureGroups || []).find((group) => group.id === state.selectedFixtureGroupId);
  }
  function chooseFixtureGroup(groupId = state.selectedFixtureGroupId) {
    if (groupId) state.selectedFixtureGroupId = groupId;
    const group = selectedFixtureGroup();
    if (!group) return;
    const known = new Set(state.lights.filter((light) => !light.guest).map((light) => light.id));
    state.selected = new Set(group.fixtureIds.filter((id) => known.has(id)));
    renderFixtureGrid();
    updateCommandLine();
    notify("Selected " + state.selected.size + " fixtures from “" + group.name + "”.", "success");
  }
  async function setFixtureGroupOutput(on) {
    const group = selectedFixtureGroup();
    if (!group) { notify("Choose a fixture group first.", "error"); return; }
    try {
      const result = await api("/fixture-groups/" + encodeURIComponent(group.id) + "/go", {
        method: "POST",
        body: { state: { on, fadeMs: effectiveProgrammer().fadeMs } },
      });
      const updated = new Map((result.lights || []).map((light) => [light.id, light]));
      state.lights = state.lights.map((light) => updated.get(light.id) || light);
      renderFixtureGrid();
      renderSetupLights();
      notify(group.name + (on ? " on." : " off."), "success");
    } catch (error) { handleError(error); }
  }
  async function saveFixtureGroup() {
    const name = $("#fixture-group-name").value.trim();
    const fixtureIds = [...state.selected].filter((id) => state.lights.some((light) => light.id === id && !light.guest));
    if (!name) { notify("Enter a name for this fixture group.", "error"); return; }
    if (!fixtureIds.length) { notify("Select fixtures to save as a group.", "error"); return; }
    try {
      const result = await api("/fixture-groups", { method: "POST", body: { name, fixtureIds } });
      state.settings.fixtureGroups = [...(state.settings.fixtureGroups || []), result.group];
      state.selectedFixtureGroupId = result.group.id;
      $("#fixture-group-name").value = "";
      renderFixtureGroupControls();
      notify("Fixture group “" + result.group.name + "” saved.", "success");
    } catch (error) { handleError(error); }
  }
  async function persistFixtureGroupUpdate(group, changes, action) {
    const result = await api("/fixture-groups/" + encodeURIComponent(group.id), { method: "PATCH", body: changes });
    state.settings.fixtureGroups = (state.settings.fixtureGroups || []).map((candidate) => candidate.id === group.id ? result.group : candidate);
    renderFixtureGroupControls();
    notify("Fixture group “" + result.group.name + "” " + action + ".", "success");
  }
  async function updateFixtureGroup() {
    const group = selectedFixtureGroup();
    if (!group) { notify("Choose a fixture group to edit.", "error"); return; }
    try {
      const fixtureIds = [...state.selected].filter((id) => state.lights.some((light) => light.id === id && !light.guest));
      if (!fixtureIds.length) { notify("Select configured fixtures; phone screens are managed separately.", "error"); return; }
      await persistFixtureGroupUpdate(group, { fixtureIds }, "updated");
    } catch (error) { handleError(error); }
  }
  async function deleteFixtureGroup(group = selectedFixtureGroup()) {
    if (!group || !window.confirm("Delete fixture group “" + group.name + "”?")) return;
    try {
      await api("/fixture-groups/" + encodeURIComponent(group.id), { method: "DELETE" });
      state.settings.fixtureGroups = state.settings.fixtureGroups.filter((candidate) => candidate.id !== group.id);
      state.selectedFixtureGroupId = "";
      $("#fixture-group-name").value = "";
      renderFixtureGroupControls();
      notify("Fixture group deleted.", "success");
    } catch (error) { handleError(error); }
  }
  async function recordCue() {
    syncProgrammerFromInputs();
    if (!state.activeCueStackId || !state.stacks.some((stack) => stack.id === state.activeCueStackId)) {
      notify("Create a cue stack before recording a cue.", "error");
      return;
    }
    const recordLive = $("#timecode-live-record").checked;
    if (recordLive && !state.timecodeConsole?.canRecordLiveCue()) {
      notify("Start song recording, or select a timeline, arm LTC, and wait for a locked signal.", "error");
      return;
    }
    const recordPosition = recordLive ? state.timecodeConsole.getLiveRecordPosition() : null;
    const stackRecordPosition = state.timecodeConsole?.getStackRecordPosition() || null;
    try {
      const id = $("#cue-number").value.trim();
      const name = $("#cue-name").value.trim();
      const targetMode = $("#cue-target-mode").value;
      const metadata = readCueMetadata(false);
      const selectedTargets = selectedProgrammerIds();
      if (targetMode === "selected" && !selectedTargets.length) {
        notify("Select fixtures, choose Audience guests, or choose All fixtures for a dynamic cue.", "error");
        return;
      }
      const result = await api("/scenes", {
        method: "POST",
        body: {
          id,
          stackId: state.activeCueStackId,
          ...(name ? { name } : {}),
          ...metadata,
          ids: targetMode === "selected" ? selectedTargets : targetMode,
          state: getStoredCueState(cueTargetLights(targetMode, selectedTargets)),
          scaleEffect: $("#cue-scale-effect").checked,
          ...(state.programmerAttributes.has("effect") ? { effectDirection: $("#program-direction").value } : {}),
        },
      });
      state.scenes.push(result.scene);
      state.scenes.sort((left, right) => compareCueIds(left.id, right.id));
      const stack = state.stacks.find((item) => item.id === result.scene.stackId);
      if (stack && !stack.cueOrder.includes(result.scene.id)) stack.cueOrder.push(result.scene.id);
      state.activeCueStackId = result.scene.stackId;
      try { window.localStorage.setItem("webglow.active-cue-stack", state.activeCueStackId); } catch {}
      renderCueList();
      await state.timecodeConsole?.recordStackCue(result.scene.id, result.scene.stackId, stackRecordPosition);
      if (recordLive) await state.timecodeConsole.recordCueAtCurrentLtc(result.scene.id, recordPosition);
      const next = Number(id) + 1;
      const nextId = Number.isFinite(next) && next <= 999 ? String(next) : "";
      $("#cue-number").value = nextId && !state.scenes.some((scene) => scene.id === nextId) ? nextId : allocateCueIds(1)[0] || "";
      $("#cue-name").value = "";
      await loadHistory();
      notify("Cue " + id + " recorded.", "success");
    } catch (error) { handleError(error); }
  }
  function cueTargetLights(targetMode, selectedTargets = selectedProgrammerIds()) {
    if (targetMode === "selected") {
      const selected = new Set(selectedTargets);
      return state.lights.filter((light) => selected.has(light.id));
    }
    if (targetMode === "guests") return state.lights.filter((light) => light.guest);
    return state.lights;
  }
  function mergeCueTargets(existingIds, incomingIds) {
    // Dynamic "all" already contains every selected fixture; keep its future-join behavior.
    if (existingIds === "all" || incomingIds === "all") return "all";
    const resolve = (ids) => ids === "guests"
      ? state.lights.filter((light) => light.guest).map((light) => light.id)
      : Array.isArray(ids) ? ids : [];
    const merged = [...new Set([...resolve(existingIds), ...resolve(incomingIds)])];
    // Keep the dynamic guest target if it is the complete merged target.
    if (existingIds === "guests" && incomingIds === "guests") return "guests";
    return merged;
  }
  function openCueUpdateDialog(scene) {
    const dialog = $("#cue-update-dialog");
    dialog.dataset.resourceType = "cue";
    dialog.querySelector(".eyebrow").textContent = "Cue update";
    const selectedTargets = selectedProgrammerIds();
    const targetMode = $("#cue-target-mode").value;
    const selected = new Set(selectedTargets);
    const cueTargets = scene.ids === "all"
      ? state.lights.map((light) => light.id)
      : scene.ids === "guests" ? state.lights.filter((light) => light.guest).map((light) => light.id) : scene.ids;
    const removableCount = cueTargets.filter((id) => selected.has(id)).length;
    $("#cue-update-dialog-title").textContent = "Update Cue " + scene.id + " · " + scene.name;
    $("#cue-update-dialog-summary").textContent = targetMode === "selected"
      ? selectedTargets.length + " selected fixture/phone" + (selectedTargets.length === 1 ? "" : "s") + " will be written."
      : targetMode === "guests" ? "All joined phones, including future joins, will remain the cue target."
        : "All fixtures and joined phones, including future joins, will remain the cue target.";
    $("#cue-update-merge").disabled = targetMode === "selected" && selectedTargets.length === 0;
    $("#cue-update-overwrite").disabled = targetMode === "selected" && selectedTargets.length === 0;
    $("#cue-update-remove-summary").textContent = removableCount
      ? removableCount + " selected fixture/phone" + (removableCount === 1 ? "" : "s") + " currently belong to this cue."
      : "Select one or more fixtures or joined phones that belong to this cue to enable Remove.";
    $("#cue-update-remove").disabled = removableCount === 0;
    dialog.dataset.cueId = scene.id;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
  function hitIncludesLight(hit, light) {
    if ((hit.excludedIds || []).includes(light.id)) return false;
    const explicit = hit.ids === "all" || hit.ids === "fixtures" && !light.guest || hit.ids === "guests" && Boolean(light.guest) || Array.isArray(hit.ids) && hit.ids.includes(light.id);
    const dynamicGuest = hit.guestTarget === "all" || (typeof hit.guestTarget === "object" && hit.guestTarget?.section === light.guest?.section);
    return explicit || Boolean(light.guest && dynamicGuest);
  }
  function openHitUpdateDialog(hit) {
    const dialog = $("#cue-update-dialog");
    const selectedTargets = selectedProgrammerIds();
    const selected = new Set(selectedTargets);
    const removableCount = state.lights.filter((light) => selected.has(light.id) && hitIncludesLight(hit, light)).length;
    const programmer = state.timecodeConsole?.getProgrammer?.() || {};
    const attributes = (programmer.attributes || []).filter((attribute) => ["intensity", "colour", "effect"].includes(attribute));
    dialog.dataset.resourceType = "hit";
    dialog.dataset.resourceId = hit.id;
    dialog.querySelector(".eyebrow").textContent = "HIT update";
    $("#cue-update-dialog-title").textContent = "Update HIT · " + hit.name;
    $("#cue-update-dialog-summary").textContent = attributes.length
      ? `${attributes.join(", ")} will be applied to this saved hit. Its current targets and timing will be preserved.`
      : "Select one or more programmer attributes before updating this hit.";
    $("#cue-update-merge").disabled = attributes.length === 0;
    $("#cue-update-overwrite").disabled = attributes.length === 0;
    $("#cue-update-remove-summary").textContent = removableCount
      ? `${removableCount} selected fixture/phone${removableCount === 1 ? "" : "s"} currently belong to this hit.`
      : "Select one or more fixtures or joined phones that belong to this hit to enable Remove.";
    $("#cue-update-remove").disabled = removableCount === 0;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }
  window.webglowOpenHitUpdateDialog = openHitUpdateDialog;
  function closeCueUpdateDialog() {
    const dialog = $("#cue-update-dialog");
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    delete dialog.dataset.resourceType;
    delete dialog.dataset.resourceId;
  }
  function submitCueUpdate(mode) {
    const dialog = $("#cue-update-dialog");
    const type = dialog.dataset.resourceType || "cue";
    const resourceId = dialog.dataset.resourceId || dialog.dataset.cueId;
    const scene = state.scenes.find((candidate) => candidate.id === resourceId);
    const hit = state.timecodeConsole?.program?.hits?.find((candidate) => candidate.id === resourceId);
    closeCueUpdateDialog();
    if (type === "hit" && hit) void state.timecodeConsole?.updateHitFromProgrammer(hit.id, mode);
    else if (scene) void updateCue(scene, mode);
  }
  $("#cue-update-dialog-close").addEventListener("click", closeCueUpdateDialog);
  $("#cue-update-cancel").addEventListener("click", closeCueUpdateDialog);
  $("#cue-update-dialog").addEventListener("click", (event) => { if (event.target === event.currentTarget) closeCueUpdateDialog(); });
  $("#cue-update-dialog").addEventListener("close", () => {
    delete $("#cue-update-dialog").dataset.cueId;
    delete $("#cue-update-dialog").dataset.resourceType;
    delete $("#cue-update-dialog").dataset.resourceId;
  });
  $("#cue-update-merge").addEventListener("click", () => submitCueUpdate("merge"));
  $("#cue-update-overwrite").addEventListener("click", () => submitCueUpdate("replace"));
  $("#cue-update-remove").addEventListener("click", () => submitCueUpdate("remove"));

  async function updateCue(scene, mode = "merge") {
    if (mode === "remove") {
      const selectedTargets = selectedProgrammerIds();
      if (!selectedTargets.length) {
        notify("Select one or more fixtures or joined phones to remove from the cue.", "error");
        return;
      }
      const selected = new Set(selectedTargets);
      const originalTargets = scene.ids === "all"
        ? state.lights.map((light) => light.id)
        : scene.ids === "guests" ? state.lights.filter((light) => light.guest).map((light) => light.id) : scene.ids;
      const nextTargets = originalTargets.filter((id) => !selected.has(id));
      const removedCount = originalTargets.length - nextTargets.length;
      if (!removedCount) {
        notify("None of the selected fixtures or phones are targets of Cue " + scene.id + ".", "error");
        return;
      }
      const dynamicWarning = typeof scene.ids === "string"
        ? " This converts its dynamic target to the current fixture list; future joins will not be added automatically."
        : "";
      if (!window.confirm("Remove " + removedCount + " selected fixture/phone" + (removedCount === 1 ? "" : "s") + " from Cue " + scene.id + "? Its saved look will not change." + dynamicWarning)) return;
      try {
        const result = await api("/scenes/" + encodeURIComponent(scene.id), { method: "PATCH", body: { ids: nextTargets } });
        state.scenes = state.scenes.map((candidate) => candidate.id === result.scene.id ? result.scene : candidate);
        await loadScenes();
        notify("Removed " + removedCount + " selected fixture/phone" + (removedCount === 1 ? "" : "s") + " from Cue " + scene.id + ".", "success");
      } catch (error) { handleError(error); }
      return;
    }
    const targetMode = $("#cue-target-mode").value;
    const selectedTargets = selectedProgrammerIds();
    if (targetMode === "selected" && !selectedTargets.length) {
      notify("Select fixtures, choose Audience guests, or choose All fixtures before updating targets.", "error");
      return;
    }
    try {
      const cueState = getStoredCueState(cueTargetLights(targetMode, selectedTargets));
      if ((!state.programmerAttributes.has("intensity") || !Object.hasOwn(cueState, "brightness")) && cueState.on !== false) delete cueState.on;
      const selectedFixtureMerge = mode === "merge" && targetMode === "selected";
      const result = await api("/scenes/" + encodeURIComponent(scene.id), {
        method: "PATCH",
        body: {
          name: $("#cue-name").value.trim() || scene.name,
          ...readCueMetadata(true),
          ...(selectedFixtureMerge
            ? { fixtureStates: Object.fromEntries(selectedTargets.map((id) => [id, cueState])) }
            : { state: cueState }),
          stateMode: mode,
          ids: mode === "merge"
            ? mergeCueTargets(scene.ids, targetMode === "selected" ? selectedTargets : targetMode)
            : targetMode === "selected" ? selectedTargets : targetMode,
          scaleEffect: $("#cue-scale-effect").checked,
          ...(state.programmerAttributes.has("effect") ? { effectDirection: $("#program-direction").value } : {}),
        },
      });
      state.scenes = state.scenes.map((candidate) => candidate.id === result.scene.id ? result.scene : candidate);
      await loadScenes();
      notify(mode === "replace"
        ? "Cue " + scene.id + " overwritten with the selected programmer attributes. Unselected output attributes were removed."
        : selectedFixtureMerge
          ? "Cue " + scene.id + " merged into the selected fixture(s) only. Other fixtures and unselected saved attributes were preserved."
          : "Cue " + scene.id + " merged. Existing fixture targets and unselected saved attributes were preserved.", "success");
    } catch (error) { handleError(error); }
  }
  async function updateCueFade(cueId, input) {
    const current = state.scenes.find((scene) => scene.id === cueId);
    if (!current) return;
    const value = input.value.trim();
    const seconds = Number(value);
    if (!value || !Number.isFinite(seconds) || seconds < 0 || seconds > 60) {
      input.value = String(Number(current.state.fadeMs || 0) / 1000);
      notify("Fade must be between 0 and 60 seconds.", "error");
      return;
    }
    const fadeMs = Math.round(seconds * 1000);
    try {
      const result = await api("/scenes/" + encodeURIComponent(cueId), { method: "PATCH", body: { state: { fadeMs } } });
      Object.assign(current, result.scene);
      input.value = String(Number(current.state.fadeMs || 0) / 1000);
      notify("Cue " + cueId + " fade updated to " + (fadeMs / 1000) + " s.", "success");
    } catch (error) {
      input.value = String(Number(current.state.fadeMs || 0) / 1000);
      handleError(error);
    }
  }
  function readCueMetadata(clearFollow) {
    const attributeTimings = {};
    for (const [group, selector] of [["intensity", "#cue-intensity-timing"], ["colour", "#cue-colour-timing"], ["effect", "#cue-effect-timing"], ["media", "#cue-media-timing"]]) {
      const value = $(selector).value.trim();
      if (!value) continue;
      const match = value.match(/^(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?$/);
      if (!match) throw new Error("Enter attribute timing as fade milliseconds or fade,delay milliseconds.");
      attributeTimings[group] = { fadeMs: Number(match[1]), delayMs: Number(match[2] || 0) };
    }
    const followCueId = $("#cue-follow-id").value;
    return {
      delayMs: Number($("#cue-delay-ms").value || 0),
      fadeOutMs: Number($("#cue-fade-out-ms").value || 0),
      followDelayMs: Number($("#cue-follow-delay-ms").value || 0),
      notes: $("#cue-notes").value.trim(),
      ...(Object.keys(attributeTimings).length || clearFollow ? { attributeTimings } : {}),
      ...(followCueId ? { followCueId } : clearFollow ? { followCueId: null } : {}),
    };
  }
  function runCueStep(direction) {
    const stack = state.stacks.find((candidate) => candidate.id === state.activeCueStackId);
    const order = new Map((stack?.cueOrder || []).map((id, index) => [id, index]));
    const stackScenes = state.scenes.filter((scene) => scene.stackId === state.activeCueStackId)
      .sort((left, right) => (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.id) ?? Number.MAX_SAFE_INTEGER) || compareCueIds(left.id, right.id));
    if (!stackScenes.length) {
      notify("Record a cue before using GO.", "error");
      return;
    }
    const currentIndex = stackScenes.findIndex((scene) => scene.id === state.activeCueId);
    const fallback = direction > 0 ? 0 : stackScenes.length - 1;
    const nextIndex = currentIndex < 0 ? fallback : Math.max(0, Math.min(stackScenes.length - 1, currentIndex + direction));
    void runCue(stackScenes[nextIndex]);
  }
  async function killActiveCue() {
    const scene = state.scenes.find((candidate) => candidate.id === state.footerActiveCueId);
    if (!scene) {
      notify("There is no active cue to kill.", "error");
      return;
    }
    if (state.cueReleaseInFlight) return;
    if (state.liveApplyInFlight || state.clearAfterApply) {
      notify("Wait for the current programmer update to finish, then kill the cue.", "error");
      return;
    }
    state.cueReleaseInFlight = true;
    $("#kill-active-cue").disabled = true;
    if (state.liveApplyTimer) window.clearTimeout(state.liveApplyTimer);
    state.liveApplyTimer = null;
    state.liveApplyQueued = false;
    try {
      const result = await api("/scenes/" + encodeURIComponent(scene.id) + "/release", { method: "POST", body: {} });
      const releasedById = new Map((result.lights || []).map((light) => [light.id, light]));
      state.lights = state.lights.map((light) => releasedById.get(light.id) || light);
      state.footerActiveCueReleased = true;
      if (scene.stackId === state.activeCueStackId) state.activeCueReleased = true;
      try {
        window.localStorage.setItem("webglow.active-cue-released", scene.id);
        window.localStorage.setItem("webglow.active-cue", scene.id);
      } catch {}
      renderFixtureGrid();
      renderSetupLights();
      renderCueList();
      const message = "Cue " + scene.id + " killed · output released";
      setStatus(message, "success");
      notify("Cue " + scene.id + " killed. Its stack position remains available for GO and Back.", "success");
    } catch (error) {
      handleError(error);
    } finally {
      state.cueReleaseInFlight = false;
      renderCueList();
    }
  }
  async function runCue(scene) {
    try {
      if (state.liveApplyTimer) window.clearTimeout(state.liveApplyTimer);
      state.liveApplyTimer = null;
      state.liveApplyQueued = false;
      if (state.liveApplyInFlight) {
        $("#live-programmer-status").textContent = "Waiting for programmer output before cue…";
        await state.liveApplySettled;
      }
      const recordPosition = state.timecodeConsole?.shouldRecordLiveCue()
        ? state.timecodeConsole.getLiveRecordPosition()
        : null;
      const stackRecordPosition = state.timecodeConsole?.getStackRecordPosition() || null;
      const result = await api("/scenes/" + encodeURIComponent(scene.id) + "/go", { method: "POST" });
      await state.timecodeConsole?.recordStackCue(scene.id, scene.stackId, stackRecordPosition);
      if (recordPosition) {
        try { await state.timecodeConsole.recordCueAtCurrentLtc(scene.id, recordPosition); }
        catch (error) { handleError(error); }
      }
      state.lights = result.lights || state.lights;
      state.activeCueId = scene.id;
      state.activeCueReleased = false;
      state.footerActiveCueId = scene.id;
      state.footerActiveCueReleased = false;
      try { window.localStorage.setItem("webglow.active-cue", scene.id); } catch {}
      try { window.localStorage.removeItem("webglow.active-cue-released"); } catch {}
      renderFixtureGrid();
      renderSetupLights();
      renderCueList();
      setStatus("Cue " + scene.id + " live", "success");
      notify("Cue " + scene.id + " is live.", "success");
    } catch (error) { handleError(error); }
  }
  function loadCueToProgrammer(scene) {
    const sceneIds = Array.isArray(scene.ids) ? scene.ids : [];
    const currentSelection = selectedProgrammerIds();
    const previewFixtureId = currentSelection.length === 1
      ? currentSelection[0]
      : sceneIds.length === 1 ? sceneIds[0] : undefined;
    setProgrammerInputs({ ...(scene.state || {}), ...(previewFixtureId ? scene.fixtureStates?.[previewFixtureId] : {}) });
    $("#program-direction").value = scene.effectDirection || "forward";
    $("#cue-number").value = scene.id;
    $("#cue-name").value = scene.name;
    $("#cue-notes").value = scene.notes || "";
    $("#cue-delay-ms").value = String(scene.delayMs || 0);
    $("#cue-fade-out-ms").value = String(scene.fadeOutMs || 0);
    $("#cue-follow-id").value = scene.followCueId || "";
    $("#cue-follow-delay-ms").value = String(scene.followDelayMs || 0);
    for (const [group, selector] of [["intensity", "#cue-intensity-timing"], ["colour", "#cue-colour-timing"], ["effect", "#cue-effect-timing"], ["media", "#cue-media-timing"]]) {
      const timing = scene.attributeTimings?.[group];
      $(selector).value = timing ? String(timing.fadeMs) + "," + String(timing.delayMs) : "";
    }
    $("#cue-scale-effect").checked = scene.scaleEffect === true;
    $("#cue-target-mode").value = scene.ids === "all" ? "all" : scene.ids === "guests" ? "guests" : "selected";
    state.programmerGuestTarget = scene.ids === "guests";
    state.programmerGuestSection = null;
    state.selected = new Set(sceneIds.filter((id) => state.lights.some((light) => light.id === id && !light.guest)));
    state.selectedGuestIds = new Set(sceneIds.filter((id) => state.lights.some((light) => light.id === id && light.guest)));
    setCueTargetControls();
    renderFixtureGrid();
    updateCommandLine();
    notify("Cue " + scene.id + " loaded into the live programmer. Adjust the look, then choose Update to save those values to the cue.", "success");
  }
  async function deleteCueById(id) {
    if (!window.confirm("Delete Cue " + id + "?")) return;
    try {
      await api("/scenes/" + encodeURIComponent(id), { method: "DELETE" });
      state.scenes = state.scenes.filter((scene) => scene.id !== id);
      if (state.activeCueId === id) {
        state.activeCueId = null;
        state.activeCueReleased = false;
        try { window.localStorage.removeItem("webglow.active-cue"); } catch {}
        try { window.localStorage.removeItem("webglow.active-cue-released"); } catch {}
      }
      if (state.footerActiveCueId === id) {
        state.footerActiveCueId = null;
        state.footerActiveCueReleased = false;
      }
      renderCueList();
      notify("Cue " + id + " deleted.", "success");
    } catch (error) { handleError(error); }
  }
  function allocateCueIds(count) {
    const used = new Set(state.scenes.map((scene) => scene.id));
    const result = [];
    for (let candidate = 1; candidate <= 999 && result.length < count; candidate += 1) {
      if (!used.has(String(candidate))) { result.push(String(candidate)); used.add(String(candidate)); }
    }
    if (result.length !== count) throw new Error("No free cue numbers remain. Remove an unused cue number first.");
    return result;
  }
  function copySelectedCues() {
    const selected = state.scenes.filter((scene) => state.selectedCueIds.has(scene.id));
    if (!selected.length) return;
    state.cueClipboard = structuredClone(selected);
    updateCueSelectionControls();
    notify(selected.length + " cue" + (selected.length === 1 ? "" : "s") + " copied.", "success");
  }
  async function pasteCueCopies(targetStackId, nameSuffix = " copy") {
    const sources = state.cueClipboard;
    if (!sources.length) return;
    const ids = allocateCueIds(sources.length);
    const remap = new Map(sources.map((scene, index) => [scene.id, ids[index]]));
    const created = [];
    try {
      for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index];
        const result = await api("/scenes", { method: "POST", body: {
          id: ids[index],
          name: (source.name || "Cue") + nameSuffix,
          ...(source.label === undefined ? {} : { label: source.label }),
          ...(source.notes === undefined ? {} : { notes: source.notes }),
          stackId: targetStackId,
          ids: source.ids,
          state: source.state,
          ...(source.attributeTimings === undefined ? {} : { attributeTimings: source.attributeTimings }),
          ...(source.delayMs === undefined ? {} : { delayMs: source.delayMs }),
          ...(source.fadeOutMs === undefined ? {} : { fadeOutMs: source.fadeOutMs }),
          ...(source.followCueId === undefined ? {} : { followCueId: remap.get(source.followCueId) || source.followCueId }),
          ...(source.followDelayMs === undefined ? {} : { followDelayMs: source.followDelayMs }),
          ...(source.scaleEffect === undefined ? {} : { scaleEffect: source.scaleEffect }),
          ...(source.effectDirection === undefined ? {} : { effectDirection: source.effectDirection }),
        } });
        created.push(result.scene);
      }
      await loadScenes();
      state.selectedCueIds = new Set(created.map((scene) => scene.id));
      renderCueList();
      notify("Created " + created.length + " cue" + (created.length === 1 ? "" : "s") + " in " + (state.stacks.find((stack) => stack.id === targetStackId)?.name || "the selected stack") + ".", "success");
    } catch (error) { handleError(error); }
  }
  async function duplicateSelectedCues() {
    const selected = state.scenes.filter((scene) => state.selectedCueIds.has(scene.id));
    if (!selected.length) return;
    state.cueClipboard = structuredClone(selected);
    await pasteCueCopies(state.activeCueStackId, " copy");
  }
  async function moveSelectedCues() {
    const targetStackId = $("#cue-move-target").value;
    const selected = state.scenes.filter((scene) => state.selectedCueIds.has(scene.id) && scene.stackId !== targetStackId);
    if (!targetStackId || !selected.length) return;
    try {
      for (const scene of selected) await api("/scenes/" + encodeURIComponent(scene.id), { method: "PATCH", body: { stackId: targetStackId } });
      await loadScenes();
      notify("Moved " + selected.length + " cue" + (selected.length === 1 ? "" : "s") + " into " + (state.stacks.find((stack) => stack.id === targetStackId)?.name || "the selected stack") + ".", "success");
    } catch (error) { handleError(error); }
  }
  function playbackFaderTargets() {
    return $("#playback-fader-type").value === "stack"
      ? state.stacks.map((stack) => ({ id: stack.id, name: stack.name }))
      : (state.timecodeConsole?.program?.hits || []).map((hit) => ({ id: hit.id, name: hit.name }));
  }
  function renderPlaybackFaderTargets() {
    const select = $("#playback-fader-target");
    if (!select) return;
    const targets = playbackFaderTargets();
    const previous = select.value;
    select.replaceChildren(...targets.map((target) => new Option(target.name, target.id)));
    if (targets.some((target) => target.id === previous)) select.value = previous;
    $("#playback-fader-form button[type=submit]").disabled = targets.length === 0;
    select.disabled = targets.length === 0;
  }
  async function refreshPlaybackFaders() {
    try {
      const result = await api("/playback/faders");
      state.playbackFaders = result.faders || [];
      state.stacks = result.stacks || state.stacks;
      if (state.timecodeConsole?.program) state.timecodeConsole.program.hits = result.hits || state.timecodeConsole.program.hits || [];
      renderPlaybackFaderTargets();
      renderPlaybackFaderDeck();
    } catch (error) { handleError(error); }
  }
  function renderPlaybackFaderDeck() {
    const root = $("#playback-fader-grid");
    if (!root) return;
    root.replaceChildren();
    const ordered = [...state.playbackFaders].sort((left, right) => left.slot - right.slot);
    if (!ordered.length) {
      root.append(element("p", "console-empty playback-fader-empty", "No faders assigned yet. Assign a cue stack or HIT above to create your playback surface."));
      return;
    }
    for (const fader of ordered) {
      const card = element("article", "playback-fader-card");
      card.classList.toggle("playback-fader-hit", fader.targetType === "hit");
      card.dataset.contextResource = "playback-fader";
      card.dataset.resourceId = fader.id;
      card.title = "Right-click to show API calls, rename, or remove this fader";
      const target = fader.targetType === "stack"
        ? state.stacks.find((stack) => stack.id === fader.targetId)
        : (state.timecodeConsole?.program?.hits || []).find((hit) => hit.id === fader.targetId);
      const targetName = target?.name || "Missing " + fader.targetType;
      const header = element("header", "playback-fader-header");
      header.append(element("span", "playback-fader-slot", String(fader.slot).padStart(2, "0")), element("div", "playback-fader-title", fader.name), element("small", "playback-fader-target", (fader.targetType === "stack" ? "Cue stack" : "HIT") + " · " + targetName));
      card.append(header);
      const controls = element("div", "playback-fader-controls");
      if (fader.targetType === "stack" && target) {
        const modeLabel = element("label", "playback-fader-mode", "Dimmer mix");
        const mode = document.createElement("select");
        mode.append(new Option("LTP · latest", "ltp"), new Option("HTP · highest", "htp"));
        mode.value = target.mixMode || "ltp";
        mode.addEventListener("change", async () => {
          try {
            const result = await api("/cue-stacks/" + encodeURIComponent(target.id), { method: "PATCH", body: { mixMode: mode.value } });
            state.stacks = state.stacks.map((stack) => stack.id === target.id ? result.stack : stack);
            notify(target.name + " dimmer mix set to " + mode.value.toUpperCase() + ".", "success");
          } catch (error) { handleError(error); }
        });
        modeLabel.append(mode);
        const masterLabel = element("label", "playback-fader-master");
        masterLabel.append(element("span", "playback-fader-master-name", "Stack master"));
        const master = document.createElement("input");
        master.type = "range"; master.min = "0"; master.max = "100"; master.value = String(target.master ?? 100);
        master.setAttribute("aria-label", "Intensity master for " + fader.name);
        master.title = "Drag the large handle or click along the track to set intensity";
        const output = element("output", "", master.value + "%");
        let masterSendTimer = null;
        const applyMaster = async () => {
          masterSendTimer = null;
          try {
            const result = await api("/playback/faders/" + encodeURIComponent(fader.id) + "/control", { method: "POST", body: { action: "intensity", master: Number(master.value) } });
            if (result.stack) state.stacks = state.stacks.map((stack) => stack.id === target.id ? result.stack : stack);
            if (result.lights) { state.lights = result.lights; renderFixtureGrid(); renderSetupLights(); }
          } catch (error) { handleError(error); }
        };
        master.addEventListener("input", () => {
          output.value = master.value + "%"; output.textContent = master.value + "%";
          if (masterSendTimer) window.clearTimeout(masterSendTimer);
          masterSendTimer = window.setTimeout(() => { void applyMaster(); }, 80);
        });
        master.addEventListener("change", () => {
          if (masterSendTimer) window.clearTimeout(masterSendTimer);
          void applyMaster();
        });
        masterLabel.append(output, master);
        controls.append(modeLabel, masterLabel);
      }
      const actions = element("div", "playback-fader-actions");
      const specs = fader.targetType === "stack"
        ? [["GO", "go", "go-button"], ["Back", "back", "subtle-button"], ["Pause follow", "pause", "subtle-button"], ["Resume follow", "resume", "subtle-button"], ["Release", "release", "danger-button"]]
        : [["GO", "trigger", "go-button"], ["Release", "release", "danger-button"]];
      for (const [label, action, style] of specs) {
        const control = button(label, "console-button " + style + " playback-fader-action");
        control.addEventListener("click", async () => {
          control.disabled = true;
          try {
            const result = await api("/playback/faders/" + encodeURIComponent(fader.id) + "/control", { method: "POST", body: { action } });
            if (Array.isArray(result?.lights)) { state.lights = result.lights; renderFixtureGrid(); renderSetupLights(); }
            await refreshCuePlayback();
            await loadScenes();
            if (action === "go" || action === "trigger") notify(fader.name + " triggered.", "success");
            else if (action === "release") notify(fader.name + " released.", "success");
          } catch (error) { handleError(error); }
          finally { control.disabled = false; }
        });
        actions.append(control);
      }
      controls.append(actions);
      card.append(controls);
      root.append(card);
    }
  }
  async function removePlaybackFader(faderId) {
    const fader = state.playbackFaders.find((candidate) => candidate.id === faderId);
    if (!fader || !window.confirm("Remove playback fader “" + fader.name + "” from the deck?")) return;
    try {
      const faders = state.playbackFaders.filter((item) => item.id !== faderId);
      const result = await api("/playback/faders", { method: "PUT", body: { faders } });
      state.playbackFaders = result.faders || faders;
      renderPlaybackFaderDeck();
      notify("Playback fader removed.", "success");
    } catch (error) { handleError(error); }
  }
  async function assignPlaybackFader(event) {
    event.preventDefault();
    const targetId = $("#playback-fader-target").value;
    const target = playbackFaderTargets().find((item) => item.id === targetId);
    if (!target) { notify("Choose a cue stack or HIT first.", "error"); return; }
    const slot = Number($("#playback-fader-slot").value);
    const fader = {
      id: crypto.randomUUID(), slot, name: $("#playback-fader-name").value.trim() || target.name,
      targetType: $("#playback-fader-type").value, targetId,
    };
    const faders = [...state.playbackFaders.filter((item) => item.slot !== slot), fader];
    try {
      const result = await api("/playback/faders", { method: "PUT", body: { faders } });
      state.playbackFaders = result.faders || faders;
      $("#playback-fader-name").value = "";
      renderPlaybackFaderDeck();
      notify("Fader " + slot + " assigned to " + target.name + ".", "success");
    } catch (error) { handleError(error); }
  }
  function switchView(path, replace) {
    const normalized = VIEWS[path] ? path : "/admin";
    const view = VIEWS[normalized];
    document.querySelectorAll(".app-view").forEach((section) => { section.hidden = section.id !== "view-" + view; });
    document.querySelector(".console-shell").classList.toggle("timeline-view-active", view === "playback");
    document.querySelectorAll("[data-view-link]").forEach((link) => {
      link.classList.toggle("active", link.dataset.viewLink === view);
    });
    document.title = "WebGlow " + (view === "console" ? "Program" : view[0].toUpperCase() + view.slice(1));
    if (!replace && window.location.pathname !== normalized) window.history.pushState({}, "", normalized);
    if (view === "deck") void refreshPlaybackFaders();
  }
  function showAuth() {
    document.body.classList.add("auth-locked");
    $("#auth-dialog").hidden = false;
    $("#auth-title").textContent = state.status?.setupRequired ? "Create your portal owner" : "Sign in to WebGlow";
    $("#auth-copy").textContent = state.status?.setupRequired
      ? "This first account protects the Program, Setup, and Settings areas. Use at least 12 characters for the password."
      : "Use your portal username and password to continue. A Bearer token is only needed by external API clients.";
    $("#auth-submit").textContent = state.status?.setupRequired ? "Create account" : "Sign in";
    $("#show-reset").hidden = state.status?.setupRequired || !state.status?.passwordResetConfigured;
    $("#auth-username").focus();
  }
  async function submitAuth(event) {
    event.preventDefault();
    const error = $("#auth-error");
    error.textContent = "";
    try {
      await api(state.status?.setupRequired ? "/auth/setup" : "/auth/login", {
        method: "POST",
        body: { username: $("#auth-username").value, password: $("#auth-password").value },
      });
      const ready = await bootstrap();
      if (!ready) {
        error.textContent = state.status?.authenticated
          ? "Your portal sign-in was accepted, but a management request was still rejected. Refresh /admin and sign in again; you do not need a Bearer token for portal access."
          : "Your credentials were accepted, but this browser did not retain the portal session. Open /admin directly using the same address and protocol, then sign in again.";
        return;
      }
      $("#auth-password").value = "";
      notify("Portal access granted.", "success");
    } catch (failure) { error.textContent = failure instanceof Error ? failure.message : "Unable to sign in."; }
  }
  async function submitReset(event) {
    event.preventDefault();
    const error = $("#reset-error");
    error.textContent = "";
    try {
      await api("/auth/reset-password", {
        method: "POST",
        body: { username: $("#reset-username").value, resetToken: $("#reset-token").value, newPassword: $("#reset-password").value },
      });
      $("#reset-dialog").hidden = true;
      $("#auth-dialog").hidden = false;
      $("#auth-error").textContent = "Password reset. Sign in with your new password.";
    } catch (failure) { error.textContent = failure instanceof Error ? failure.message : "Unable to reset the password."; }
  }
  async function bootstrap() {
    try {
      state.status = await api("/auth/status");
      if (!state.status.authenticated) { showAuth(); return false; }
      document.body.classList.remove("auth-locked");
      $("#auth-dialog").hidden = true;
      $("#reset-dialog").hidden = true;
      updateToastFooterOffset();
      await Promise.all([loadLights(), loadScenes(), loadSettings(), loadMetrics(), loadGuests(), loadHistory(), loadMedia(), loadDmxSetup()]);
      if (!state.cuePlaybackTimer) state.cuePlaybackTimer = window.setInterval(() => { void refreshCuePlayback(); }, 700);
      if (!state.timecodeConsole) {
        const { TimecodeConsole } = await import("/timecode-console.js");
        state.timecodeConsole = new TimecodeConsole({
          api,
          getScenes: () => state.scenes,
          getStacks: () => state.stacks,
          getActiveStackId: () => state.activeCueStackId,
          getProgrammer: () => ({ ...effectiveProgrammer(), attributes: [...state.programmerAttributes], ids: selectedProgrammerIds(), target: $("#cue-target-mode").value }),
          getSelectedFixtureIds: () => selectedProgrammerIds(),
          getSelectedPhysicalFixtureIds: () => [...state.selected],
          getDynamicGuestTarget: () => {
            if (!state.programmerGuestTarget || state.settings.guestControlMode !== "scalable") return null;
            const guestIds = state.lights
              .filter((light) => light.guest && (!state.programmerGuestSection || light.guest.section === state.programmerGuestSection))
              .map((light) => light.id);
            return {
              guestTarget: state.programmerGuestSection ? { section: state.programmerGuestSection } : "all",
              guestIds,
            };
          },
          getHitTargetCapabilities: (mode, cueId) => {
            let targets = selectedLights();
            if (mode === "all") targets = state.lights;
            else if (mode === "fixtures") targets = state.lights.filter((light) => !light.guest);
            else if (mode === "guests") targets = state.lights.filter((light) => light.guest);
            else if (mode === "selected-guests") targets = [...new Map([...state.lights.filter((light) => state.selected.has(light.id)), ...state.lights.filter((light) => light.guest)].map((light) => [light.id, light])).values()];
            else if (mode === "hit") {
              const hit = state.timecodeConsole?.program?.hits?.find((candidate) => candidate.id === cueId);
              if (!hit) targets = [];
              else {
                const ids = Array.isArray(hit.ids) ? new Set(hit.ids) : null;
                targets = state.lights.filter((light) => {
                  const explicit = hit.ids === "all" || hit.ids === "fixtures" && !light.guest || hit.ids === "guests" && Boolean(light.guest) || ids?.has(light.id);
                  const dynamicGuest = hit.guestTarget === "all" || (typeof hit.guestTarget === "object" && hit.guestTarget?.section === light.guest?.section);
                  return (explicit || Boolean(light.guest && dynamicGuest)) && !(hit.excludedIds || []).includes(light.id);
                });
              }
            }
            else if (mode === "cue") {
              const cue = state.scenes.find((scene) => scene.id === cueId);
              if (!cue) targets = [];
              else if (cue.ids === "all") targets = state.lights;
              else if (cue.ids === "guests") targets = state.lights.filter((light) => light.guest);
              else {
                const ids = new Set(cue.ids);
                targets = state.lights.filter((light) => ids.has(light.id));
              }
            }
            return programmerCapabilities(targets);
          },
          getFixtureGroups: () => state.settings.fixtureGroups || [],
          notify,
          handleError,
        });
      }
      await state.timecodeConsole.load();
      switchView(window.location.pathname, true);
      setStatus("Connected", "success");
      if (state.metricsTimer) window.clearInterval(state.metricsTimer);
      state.metricsTimer = window.setInterval(() => {
        void loadMetrics();
        void loadHistory(!$("#command-history-panel").hidden).catch(handleError);
        if (document.querySelector('[data-settings-tab].active')?.dataset.settingsTab === "network") void loadNetworkLogs().catch(handleError);
      }, 15000);
      if (state.rosterTimer) window.clearInterval(state.rosterTimer);
      state.rosterTimer = window.setInterval(() => {
        if (state.settings.autoRefreshDevices === false) return;
        void loadLights().catch(handleError);
        void loadGuests().catch(handleError);
      }, 5000);
      return true;
    } catch (error) {
      handleError(error);
      return false;
    }
  }
  function renderSettingsCategory(category) {
    document.querySelectorAll("[data-settings-tab]").forEach((tab) => tab.classList.toggle("active", tab.dataset.settingsTab === category));
    document.querySelectorAll("[data-settings-category]").forEach((panel) => { panel.hidden = panel.dataset.settingsCategory !== category; });
    if (category === "network") void loadNetworkLogs().catch(handleError);
  }
  async function exportShowfile() {
    const includeMedia = $("#showfile-include-media").checked;
    const control = $("#showfile-export");
    control.disabled = true;
    try {
      const response = await fetch(API + "/showfile?includeMedia=" + String(includeMedia), { credentials: "same-origin", headers: { Accept: "application/json", "X-WebGlow-Console": "true" }, cache: "no-store" });
      if (!response.ok) {
        const body = await response.json().catch(() => undefined);
        throw new Error(body?.error?.message || "Showfile export failed (" + response.status + ").");
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "WebGlow-Showfile-" + new Date().toISOString().slice(0, 10) + ".wgshow";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      notify(includeMedia ? "Showfile exported with referenced media." : "Showfile exported without media files.", "success");
    } catch (error) { handleError(error); }
    finally { control.disabled = false; }
  }
  async function importShowfile(file) {
    let showfile;
    try { showfile = JSON.parse(await file.text()); }
    catch { notify("That file is not valid WebGlow showfile JSON.", "error"); return; }
    const fixtureCount = Array.isArray(showfile?.fixtures) ? showfile.fixtures.length : 0;
    const cueCount = Array.isArray(showfile?.cues) ? showfile.cues.length : 0;
    const timelineCount = Array.isArray(showfile?.timecode?.sequences) ? showfile.timecode.sequences.length : 0;
    const message = `Load “${file.name}”? This replaces ${fixtureCount} configured fixture(s), ${cueCount} cue(s), cue stacks, timelines and audience-section ordering. Guest lights, fixture groups and portal/server settings are preserved. WLED fixtures may change output.`;
    if (!window.confirm(message)) return;
    const input = $("#showfile-import");
    input.disabled = true;
    setStatus("Loading showfile…");
    try {
      const result = await api("/showfile", { method: "PUT", body: showfile });
      state.editorUndo = [];
      state.editorRedo = [];
      updateEditorHistoryButtons();
      try {
        window.localStorage.removeItem("webglow.active-cue");
        window.localStorage.removeItem("webglow.active-cue-stack");
      } catch {}
      await Promise.all([loadLights(), loadScenes(), loadSettings(), loadMedia(), loadHistory(true), loadDmxSetup()]);
      if (state.timecodeConsole) await state.timecodeConsole.load();
      const warnings = [];
      if (result.missingMedia) warnings.push(result.missingMedia + " media reference(s) were unavailable and cleared");
      if (result.wledFailures) warnings.push(result.wledFailures + " WLED fixture(s) did not respond");
      if (result.dmxFailures) warnings.push(result.dmxFailures + " DMX output update(s) failed; check the uDMX connection in Setup");
      if (result.artnetFailures) warnings.push(result.artnetFailures + " Art-Net output update(s) failed; check the network interface and UDP 6454 access");
      setStatus("Connected", "success");
      notify("Showfile loaded: " + result.cues + " cues, " + result.timelines + " timeline(s)." + (warnings.length ? " " + warnings.join("; ") + "." : ""), warnings.length ? "error" : "success");
    } catch (error) { handleError(error); }
    finally { input.value = ""; input.disabled = false; }
  }
  function getStoredCueState(lights = selectedLights()) {
    const value = effectiveProgrammer();
    const stored = { fadeMs: value.fadeMs };
    const capabilities = programmerCapabilities(lights);
    const allTargetsOff = lights.length > 0 && lights.every((light) => !light.state.on);
    const canStoreIntensity = state.programmerAttributes.has("intensity") && capabilities.intensity;
    if (canStoreIntensity) {
      // A switched-off single fixture keeps its last dimmer level. Record that
      // level along with on:false so the cue can recall the off state without
      // throwing away the frontlight's stored intensity.
      const rememberedLevel = lights.length === 1 && !lights[0].state.on && !state.programmer.brightnessTouched
        ? lights[0].state.brightness
        : undefined;
      const brightness = rememberedLevel ?? value.brightness;
      stored.on = Boolean(value.on && !allTargetsOff && brightness > 0);
      stored.brightness = brightness;
    } else if (!value.on || allTargetsOff) {
      // Off is a universal fixture state. Preserve it even when the intensity
      // attribute is not selected or a fixture profile is still unresolved.
      const rememberedLevel = lights.length === 1 && !lights[0].state.on && !state.programmer.brightnessTouched
        ? lights[0].state.brightness
        : undefined;
      stored.on = false;
      stored.brightness = rememberedLevel ?? value.brightness;
    }
    if (state.programmerAttributes.has("colour") && capabilities.color) stored.color = value.color;
    if (state.programmerAttributes.has("effect") && capabilities.effects) {
      stored.pattern = value.pattern;
      stored.speed = value.speed;
      if (value.pattern === "multi-chase" || value.pattern === "color-chase") {
        stored.colors = value.colors;
        stored.colorTransitions = value.colorTransitions;
        stored.colorStepMs = value.colorStepMs;
      }
      stored.layers = value.layers || [];
      if (state.programmer.mediaTouched) {
        stored.mediaUrl = value.mediaUrl || null;
        stored.mediaKind = value.mediaKind || null;
        stored.mediaOpacity = value.mediaOpacity;
      }
    }
    return stored;
  }
  function setProgrammerInputs(value = {}) {
    const programFadeMs = Number($("#program-fade").value);
    const brightness = Number.isFinite(value.brightness) ? value.brightness : 0;
    state.programmer = {
      on: value.on === false ? false : brightness > 0,
      brightness,
      brightnessTouched: Number.isFinite(value.brightness),
      color: value.color || "#000000",
      colors: Array.isArray(value.colors) && value.colors.length >= 2 ? value.colors : ["#2EA8FF", "#FF3D81", "#FFD447"],
      colorTransition: value.colorTransition === "ramp" ? "ramp-up" : (["snap", "fade", "ramp-up", "ramp-down"].includes(value.colorTransition) ? value.colorTransition : "snap"),
      colorTransitions: Array.isArray(value.colorTransitions) && value.colorTransitions.length >= 2
        ? value.colorTransitions.slice(0, 8).map((transition) => transition === "ramp" ? "ramp-up" : (["snap", "fade", "ramp-up", "ramp-down"].includes(transition) ? transition : "snap"))
        : Array(Math.min(8, Math.max(2, Array.isArray(value.colors) ? value.colors.length : 3))).fill(value.colorTransition === "ramp" ? "ramp-up" : (["snap", "fade", "ramp-up", "ramp-down"].includes(value.colorTransition) ? value.colorTransition : "snap")),
      colorStepMs: Number.isFinite(value.colorStepMs) ? value.colorStepMs : 750,
      pattern: value.pattern || "solid",
      speed: Number.isFinite(value.speed) ? value.speed : 0,
      fadeMs: Number.isFinite(programFadeMs) ? programFadeMs : 1000,
      layers: Array.isArray(value.layers) ? value.layers.map((layer) => ({ ...layer })) : [],
      mediaOpacity: Number.isFinite(value.mediaOpacity) ? value.mediaOpacity : 0,
      mediaTouched: value.mediaUrl !== undefined || value.mediaKind !== undefined,
      ...(value.mediaUrl === undefined ? {} : { mediaUrl: value.mediaUrl }),
      ...(value.mediaKind === undefined ? {} : { mediaKind: value.mediaKind }),
    };
    $("#program-brightness").value = String(state.programmer.brightness);
    $("#program-speed").value = String(state.programmer.speed);
    $("#program-colour").value = state.programmer.color;
    state.programmer.colorTransitions = Array.from({ length: state.programmer.colors.length }, (_, index) => state.programmer.colorTransitions[index] || "snap");
    renderPalettePickers(state.programmer.colors, state.programmer.colorTransitions);
    syncProgramColorPicker();
    $("#program-color-step").value = String(state.programmer.colorStepMs / 1000);
    $("#program-pattern").value = state.programmer.pattern === "multi-chase" ? "chase" : state.programmer.pattern;
    const fadeSelect = $("#program-fade");
    const fadeValue = String(state.programmer.fadeMs);
    if (![...fadeSelect.options].some((option) => option.value === fadeValue)) {
      fadeSelect.add(new Option((Number(state.programmer.fadeMs) / 1000) + " s", fadeValue));
    }
    fadeSelect.value = fadeValue;
    $("#program-media-opacity").value = String(state.programmer.mediaOpacity);
    $("#program-media-opacity-output").textContent = state.programmer.mediaOpacity + "%";
    const mediaId = typeof state.programmer.mediaUrl === "string" ? state.programmer.mediaUrl.match(/^\/media\/([^/?#]+)/)?.[1] : null;
    state.selectedMediaId = mediaId || null;
    renderVisualLayers(state.programmer.layers);
    renderMediaLibrary();
    updateMultiChaseControls();
    updateFaderOutput($("#program-brightness"), $("#program-brightness-output"), "%");
    updateFaderOutput($("#program-speed"), $("#program-speed-output"), "%");
    updateCommandLine();
  }
  function registerPwa() {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/service-worker.js").catch(() => undefined);
    window.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      state.deferredInstall = event;
      $("#install-app").hidden = false;
    });
    $("#install-app").addEventListener("click", async () => {
      if (!state.deferredInstall) return;
      state.deferredInstall.prompt();
      await state.deferredInstall.userChoice;
      state.deferredInstall = null;
      $("#install-app").hidden = true;
    });
  }

  document.addEventListener("click", (event) => {
    const link = event.target.closest("a[data-route]");
    if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    switchView(new URL(link.href).pathname);
  });
  window.addEventListener("popstate", () => switchView(window.location.pathname, true));
  $("#toggle-command-history").addEventListener("click", () => {
    const panel = $("#command-history-panel");
    panel.hidden = !panel.hidden;
    $("#toggle-command-history").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) void loadHistory(true).catch(handleError);
  });
  $("#history-undo").addEventListener("click", () => { void moveHistory("undo"); });
  $("#history-redo").addEventListener("click", () => { void moveHistory("redo"); });
  $("#editor-history-undo").addEventListener("click", () => { void moveEditorHistory("undo"); });
  $("#editor-history-redo").addEventListener("click", () => { void moveEditorHistory("redo"); });
  $("#footer-playback-toggle").addEventListener("click", () => {
    setFooterPlaybackOpen($("#footer-playback-panel").hidden);
  });
  document.addEventListener("pointerdown", (event) => {
    if ($("#footer-playback-panel").hidden || !(event.target instanceof Element) || event.target.closest(".console-footer-playback")) return;
    setFooterPlaybackOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (document.querySelector("dialog[open], [role='dialog']:not([hidden])")) return;
      if (!resourceContextMenu.hidden) {
        closeResourceContextMenu();
        event.preventDefault();
        return;
      }
      if (!$("#footer-playback-panel").hidden) setFooterPlaybackOpen(false);
      event.preventDefault();
      void clearProgrammer();
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
    const key = event.key.toLocaleLowerCase();
    if (key === "z" && event.shiftKey || key === "y") {
      event.preventDefault();
      void moveEditorHistory("redo");
    } else if (key === "z") {
      event.preventDefault();
      void moveEditorHistory("undo");
    }
  });
  $("#history-load-older").addEventListener("click", async (event) => {
    const control = event.currentTarget;
    control.disabled = true;
    try { await loadHistory(true, true); } catch (error) { handleError(error); }
    finally { control.disabled = false; }
  });
  $("#program-brightness").addEventListener("input", (event) => {
    updateFaderOutput(event.currentTarget, $("#program-brightness-output"), "%");
    syncProgrammerFromInputs(); updateCommandLine(); scheduleProgrammerApply();
  });
  $("#program-speed").addEventListener("input", (event) => {
    updateFaderOutput(event.currentTarget, $("#program-speed-output"), "%");
    syncProgrammerFromInputs(); updateCommandLine(); scheduleProgrammerApply();
  });
  ["#grand-master", "#rate-master", "#fade-master"].forEach((selector) => {
    $(selector).addEventListener("input", () => { syncMasters(); scheduleProgrammerApply(); });
  });
  $("#header-grand-master").addEventListener("input", (event) => {
    $("#grand-master").value = event.currentTarget.value;
    syncMasters();
    scheduleProgrammerApply();
  });
  $("#tap-division").addEventListener("change", (event) => {
    try { window.localStorage.setItem("webglow.tap-division", event.currentTarget.value); } catch {}
    notify("Tap division set to 1:" + event.currentTarget.value + ". Tap again to apply it.", "success");
  });
  $("#master-wheel-control").addEventListener("change", (event) => {
    setMasterWheelControl(event.currentTarget.checked);
    notify(state.masterWheelControl ? "Mouse-wheel fader control enabled." : "Mouse-wheel fader control disabled.", "success");
  });
  $("#master-deck").addEventListener("wheel", (event) => {
    if (!state.masterWheelControl) return;
    const fader = event.target.closest(".touch-fader");
    const input = fader?.querySelector('input[type="range"]');
    if (!input || input.disabled) return;
    event.preventDefault();
    const direction = event.deltaY < 0 ? 1 : -1;
    const steps = Math.max(1, Math.round(Math.abs(event.deltaY) / 100));
    const step = Number(input.step) || 1;
    const next = Math.max(Number(input.min), Math.min(Number(input.max), Number(input.value) + direction * step * steps));
    input.value = String(next);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, { passive: false });
  document.querySelectorAll("[data-settings-tab]").forEach((tab) => tab.addEventListener("click", () => renderSettingsCategory(tab.dataset.settingsTab)));
  $("#network-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = {
      networkHost: $("#network-host").value.trim(),
      networkPort: Number($("#network-port").value),
      httpsPort: Number($("#https-port").value),
      allowedClientNetworks: $("#allowed-client-networks").value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
      allowedOrigins: $("#allowed-origins").value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
      wledRequestTimeoutMs: Number($("#wled-request-timeout").value),
    };
    const activeServer = state.settings.server || {};
    const restartRequired = values.networkHost !== activeServer.host || values.networkPort !== activeServer.port || values.httpsPort !== activeServer.https?.port;
    const status = $("#network-settings-status");
    status.textContent = "Saving…";
    try {
      const result = await api("/settings", { method: "PATCH", body: values });
      state.settings = { ...state.settings, ...result };
      if (state.settings.server) {
        state.settings.server.corsOrigin = values.allowedOrigins.length ? values.allowedOrigins.join(", ") : state.settings.server.corsOrigin;
        state.settings.server.restartRequired = restartRequired;
      }
      renderServerDetails(state.metrics);
      status.textContent = restartRequired ? "Saved. Restart WebGlow to apply listener address or port changes." : "Saved. Access rules and WLED timeout are active now.";
      notify(restartRequired ? "Network settings saved; restart WebGlow to apply listener changes." : "Network access and WLED settings saved.", "success");
      await loadNetworkLogs();
    } catch (error) {
      status.textContent = "";
      handleError(error);
    }
  });
  $("#network-logs-refresh").addEventListener("click", () => { void loadNetworkLogs().catch(handleError); });
  $("#network-logs-clear").addEventListener("click", async () => {
    try { await api("/network/logs", { method: "DELETE" }); await loadNetworkLogs(); }
    catch (error) { handleError(error); }
  });
  async function sendArtNetDiscovery() {
    const result = await api("/artnet/discover", { method: "POST" });
    await loadDmxSetup();
    return result;
  }
  $("#permissions-refresh").addEventListener("click", () => {
    if (!state.timecodeConsole) return;
    void state.timecodeConsole.refreshDevices().catch(handleError);
  });
  $("#permission-request-mic").addEventListener("click", () => {
    if (!state.timecodeConsole) return;
    void state.timecodeConsole.refreshDevices(true).then(() => notify("Microphone access checked. " + state.timecodeConsole.inputDevices.length + " addressable input(s) found.", "success")).catch(handleError);
  });
  $("#permission-request-all").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const status = $("#permission-all-status");
    button.disabled = true;
    status.textContent = "Requesting microphone and local-network access…";
    const errors = [];
    let microphoneRequested = false;
    let networkRequested = false;
    try {
      if (!state.timecodeConsole) throw new Error("The microphone permission checker is not available.");
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone access requires the WebGlow app or a secure browser context.");
      await state.timecodeConsole.refreshDevices(true);
      microphoneRequested = true;
    } catch (error) {
      errors.push("Microphone: " + (error instanceof Error ? error.message : String(error)));
    }
    try {
      await sendArtNetDiscovery();
      networkRequested = true;
    } catch (error) {
      errors.push("Local network: " + (error instanceof Error ? error.message : String(error)));
      await loadDmxSetup().catch(() => undefined);
    } finally {
      await state.timecodeConsole?.updatePermissionDiagnostics().catch(() => undefined);
      await loadDmxSetup().catch(() => undefined);
      button.disabled = false;
    }
    const requested = [microphoneRequested ? "microphone" : "", networkRequested ? "local network" : ""].filter(Boolean).join(" and ");
    status.textContent = errors.length
      ? "Permission request finished with an issue: " + errors.join(" · ")
      : "Requested " + requested + ". macOS may show a prompt; successful UDP send does not confirm fixture receipt.";
    notify(errors.length ? status.textContent : "Requested " + requested + ". Approve any system prompts that appear.", errors.length ? "error" : "success");
  });
  $("#artnet-interface").addEventListener("change", async (event) => {
    try {
      const result = await api("/settings", { method: "PATCH", body: { artnetInterface: event.currentTarget.value } });
      state.settings = { ...state.settings, ...result };
      await loadDmxSetup();
      notify("Art-Net network interface saved. Output status is shown below.", "success");
    } catch (error) {
      handleError(error);
      await loadDmxSetup().catch(() => undefined);
    }
  });
  $("#artnet-discover").addEventListener("click", async () => {
    try {
      const result = await sendArtNetDiscovery();
      notify("Sent " + result.sent + " Art-Net discovery packet(s) on " + result.interface + ". Check for a macOS Local Network prompt.", "success");
    } catch (error) { handleError(error); }
  });
  $("#refresh-artnet-status").addEventListener("click", () => { void loadDmxSetup().catch(handleError); });
  $("#settings-about").addEventListener("click", () => {
    const trigger = $("#settings-about");
    const verse = $("#psalm-easter-egg");
    const show = verse.hidden;
    trigger.setAttribute("aria-expanded", String(show));
    if (show) {
      verse.hidden = false;
      requestAnimationFrame(() => verse.classList.add("is-visible"));
    } else {
      verse.classList.remove("is-visible");
      window.setTimeout(() => { if (trigger.getAttribute("aria-expanded") !== "true") verse.hidden = true; }, 320);
    }
  });
  $("#showfile-export").addEventListener("click", () => { void exportShowfile(); });
  $("#showfile-import").addEventListener("change", (event) => {
    const file = event.currentTarget.files?.[0];
    if (file) void importShowfile(file);
  });
  $("#fixture-sort-mode").addEventListener("change", async (event) => {
    try {
      const result = await api("/settings", { method: "PATCH", body: { fixtureSortMode: event.currentTarget.value } });
      state.settings = { ...state.settings, ...result };
      renderFixtureGrid();
      notify("Fixture order saved.", "success");
    } catch (error) { handleError(error); }
  });
  $("#fixture-page-add").addEventListener("click", () => {
    const pages = fixturePagesFor(state.lights.filter((light) => !light.guest));
    if (pages.length >= 12) { notify("A maximum of 12 fixture pages is available.", "error"); return; }
    const suggested = "Page " + (pages.length + 1);
    const name = window.prompt("Name this fixture page", suggested)?.trim();
    if (!name) return;
    if (pages.some((page) => page.name.toLocaleLowerCase() === name.toLocaleLowerCase())) { notify("Fixture page names must be unique.", "error"); return; }
    const id = "page-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
    pages.push({ id, name, placements: [] });
    state.fixturePageId = id;
    void persistFixturePages(pages, "Fixture page created.");
  });
  $("#audience-behavior-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const seatSections = $("#seat-sections").value.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
    try {
      const result = await api("/settings", { method: "PATCH", body: {
        seatSections,
        guestControlMode: $("#guest-control-mode").value,
        autoRefreshDevices: $("#auto-refresh-devices").checked,
        virtualSubsectionsEnabled: $("#virtual-subsections-enabled").checked,
        virtualSubsectionsCount: Number($("#virtual-subsections-count").value),
      } });
      state.settings = { ...state.settings, ...result };
      state.programmerGuestTarget = false;
      state.programmerGuestSection = null;
      state.selectedGuestIds.clear();
      renderFixtureGrid();
      notify("Phone screen mode, sections, and roster settings saved.", "success");
    } catch (error) { handleError(error); }
  });
  $("#virtual-subsections-enabled").addEventListener("change", (event) => {
    $("#virtual-subsections-count-field").hidden = !event.currentTarget.checked;
  });
  $("#reset-masters").addEventListener("click", () => {
    setMasterValues({ "grand-master": 100, "rate-master": 100, "fade-master": 100 });
    scheduleProgrammerApply();
    notify("Masters reset to full output.", "success");
  });
  document.querySelectorAll("[data-master-preset]").forEach((preset) => preset.addEventListener("click", () => {
    const values = {
      full: { "grand-master": 100, "rate-master": 100, "fade-master": 100 },
      half: { "grand-master": 50, "rate-master": 100, "fade-master": 100 },
      snap: { "grand-master": 100, "rate-master": 100, "fade-master": 0 },
    };
    setMasterValues(values[preset.dataset.masterPreset] || values.full);
    scheduleProgrammerApply();
    notify(preset.textContent + " master preset selected.", "success");
  }));
  $("#tap-tempo").addEventListener("click", tapTempo);
  $("#program-colour").addEventListener("input", () => { commitProgramColor($("#program-colour").value); });
  document.querySelectorAll("[data-color-channel]").forEach((input) => input.addEventListener("input", () => updateProgramColorFromComponent(input)));
  document.querySelectorAll("[data-color-mode]").forEach((button) => button.addEventListener("click", () => setProgramColorMode(button.dataset.colorMode)));
  $("#program-pattern").addEventListener("change", () => {
    if ($("#program-pattern").value !== "chase" && state.programmer.pattern === "multi-chase") state.programmer.pattern = $("#program-pattern").value;
    updateMultiChaseControls(); syncProgrammerFromInputs(); updateCommandLine(); scheduleProgrammerApply();
  });
  $("#multi-chase-toggle").addEventListener("click", () => {
    const enable = $("#program-pattern").value !== "chase" || state.programmer.pattern !== "multi-chase";
    if (enable) {
      $("#program-pattern").value = "chase";
      const first = $("#program-color-palette input[type=\"color\"]");
      if (first) { first.value = $("#program-colour").value; first.dispatchEvent(new Event("input", { bubbles: true })); }
    }
    state.programmer.pattern = enable ? "multi-chase" : "chase";
    updateMultiChaseControls(); syncProgrammerFromInputs(); updateCommandLine(); scheduleProgrammerApply();
  });
  $("#program-color-step").addEventListener("input", () => { syncProgrammerFromInputs(); scheduleProgrammerApply(); });
  $("#program-add-color").addEventListener("click", addPaletteColor);
  $("#program-add-layer").addEventListener("click", addVisualLayer);
  $("#screen-look-effect").addEventListener("click", (event) => {
    const panel = $("#visual-layer-panel");
    const open = panel.hidden;
    panel.hidden = !open;
    event.currentTarget.setAttribute("aria-expanded", String(open));
    if (open) requestAnimationFrame(() => panel.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  });
  document.querySelectorAll("[data-effect-preset]").forEach((button) => button.addEventListener("click", () => applyQuickEffectPreset(button.dataset.effectPreset)));
  $("#program-media-opacity").addEventListener("input", () => {
    $("#program-media-opacity-output").textContent = $("#program-media-opacity").value + "%";
    if (state.programmer.mediaTouched) { syncProgrammerFromInputs(); scheduleProgrammerApply(); }
  });
  $("#program-fade").addEventListener("change", () => { persistProgramFadePreference(); syncProgrammerFromInputs(); updateCommandLine(); });
  $("#program-direction").addEventListener("change", () => {
    updateCommandLine();
    if ($("#program-pattern").value !== "solid") scheduleProgrammerApply();
  });
  document.querySelectorAll("[data-attribute]").forEach((tab) => tab.addEventListener("click", () => {
    const attribute = tab.dataset.attribute;
    if (state.programmerAttributes.has(attribute)) state.programmerAttributes.delete(attribute);
    else state.programmerAttributes.add(attribute);
    tab.classList.toggle("active", state.programmerAttributes.has(attribute));
    tab.setAttribute("aria-pressed", String(state.programmerAttributes.has(attribute)));
    document.body.dataset.attribute = [...state.programmerAttributes].join(" ");
  }));
  $("#make-chase").addEventListener("click", makeChase);
  $("#flash-fixtures").addEventListener("click", flashFixtures);
  $("#blackout").addEventListener("click", blackout);
  $("#master-blackout").addEventListener("click", blackout);
  $("#restore-output").addEventListener("click", restoreOutput);
  $("#clear-programmer").addEventListener("click", () => { void clearProgrammer(); });
  $("#kill-active-cue").addEventListener("click", () => { void killActiveCue(); });
  $("#all-fixtures").addEventListener("click", () => {
    state.selected = new Set(state.lights.filter((light) => !light.guest).map((light) => light.id));
    renderFixtureGrid();
    notify("All fixtures selected.", "success");
  });
  $("#fixture-selection-macros").addEventListener("click", (event) => {
    const control = event.target.closest("[data-selection-macro]");
    if (!control) return;
    applyFixtureSelectionMacro(control.dataset.selectionMacro);
  });
  $("#fixture-group-on").addEventListener("click", () => { void setFixtureGroupOutput(true); });
  $("#fixture-group-off").addEventListener("click", () => { void setFixtureGroupOutput(false); });
  $("#save-fixture-group").addEventListener("click", () => { void saveFixtureGroup(); });
  $("#update-fixture-group").addEventListener("click", () => { void updateFixtureGroup(); });
  $("#cue-target-mode").addEventListener("change", () => {
    if (["guests", "all"].includes($("#cue-target-mode").value)) $("#cue-scale-effect").checked = true;
    setCueTargetControls();
  });
  setCueTargetControls();
  $("#record-cue").addEventListener("click", recordCue);
  $("#cue-copy-selected").addEventListener("click", copySelectedCues);
  $("#cue-paste-selected").addEventListener("click", () => { void pasteCueCopies(state.activeCueStackId); });
  $("#cue-duplicate-selected").addEventListener("click", () => { void duplicateSelectedCues(); });
  $("#cue-move-selected").addEventListener("click", () => { void moveSelectedCues(); });
  $("#cue-move-target").addEventListener("change", updateCueSelectionControls);
  $("#create-cue-stack").addEventListener("click", async () => {
    const name = $("#cue-stack-name").value.trim();
    if (!name) { notify("Enter a name for the new cue stack.", "error"); return; }
    try {
      const result = await api("/cue-stacks", { method: "POST", body: { name } });
      state.stacks.push(result.stack);
      state.activeCueStackId = result.stack.id;
      try { window.localStorage.setItem("webglow.active-cue-stack", state.activeCueStackId); } catch {}
      renderCueList();
      notify("Cue stack created. Record cues into it, then switch stacks from the cards.", "success");
    } catch (error) { handleError(error); }
  });
  $("#cue-go-next").addEventListener("click", () => runCueStep(1));
  $("#cue-back").addEventListener("click", () => runCueStep(-1));
  $("#refresh-lights").addEventListener("click", () => { void loadLights().catch(handleError); });
  function syncFixtureTypeForm() {
    const isWled = $("#new-light-kind").value === "wled";
    const isDmx = $("#new-light-kind").value === "dmx";
    const isArtNet = $("#new-light-kind").value === "artnet";
    $("#new-wled-url-field").hidden = !isWled;
    $("#new-wled-segment-field").hidden = !isWled;
    $("#new-dmx-profile-field").hidden = !(isDmx || isArtNet);
    $("#new-dmx-address-field").hidden = !(isDmx || isArtNet);
    $("#new-artnet-address-field").hidden = !isArtNet;
    $("#new-artnet-universe-field").hidden = !isArtNet;
    $("#new-wled-url").required = isWled;
    $("#new-dmx-profile").required = isDmx || isArtNet;
    $("#new-artnet-address").required = isArtNet;
    $("#create-fixture-button").textContent = isWled ? "Connect WLED fixture" : isDmx ? "Patch DMX fixture" : isArtNet ? "Patch Art-Net fixture" : "Create web display";
  }
  $("#new-light-kind").addEventListener("change", syncFixtureTypeForm);
  $("#toggle-dmx-patch").addEventListener("click", (event) => {
    const panel = $("#dmx-patch-panel");
    panel.hidden = !panel.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!panel.hidden));
    event.currentTarget.textContent = panel.hidden ? "Open patch table" : "Close patch table";
    if (!panel.hidden) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
  $("#dmx-patch-fixture").addEventListener("change", (event) => {
    state.dmxPatchFixtureId = event.currentTarget.value;
    const light = state.lights.find((candidate) => candidate.id === state.dmxPatchFixtureId);
    $("#dmx-patch-selection").textContent = light ? "Selected: " + light.name + " · tap or drop on a channel to set its start address." : "Select a fixture, then choose its start channel.";
    renderSetupLights();
  });
  $("#create-light-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = $("#new-light-id").value.trim();
    const name = $("#new-light-name").value.trim();
    const kind = $("#new-light-kind").value;
    try {
      const result = await api("/lights", {
        method: "POST",
        body: {
          ...(id ? { id } : {}),
          ...(name ? { name } : {}),
          kind,
          ...(kind === "wled"
            ? { wled: { url: $("#new-wled-url").value.trim(), segment: Number($("#new-wled-segment").value) } }
            : kind === "dmx"
              ? { dmx: { profileId: $("#new-dmx-profile").value, startAddress: Number($("#new-dmx-address").value) } }
              : kind === "artnet"
                ? { artnet: { address: $("#new-artnet-address").value.trim(), universe: Number($("#new-artnet-universe").value), profileId: $("#new-dmx-profile").value, startAddress: Number($("#new-dmx-address").value) } }
            : {}),
        },
      });
      state.lights.push(result.light);
      $("#new-light-id").value = ""; $("#new-light-name").value = "";
      if (kind === "wled") $("#new-wled-url").value = "";
      if (kind === "dmx" || kind === "artnet") {
        await loadDmxSetup();
        $("#new-dmx-address").value = "1";
        if (kind === "artnet") { $("#new-artnet-address").value = ""; $("#new-artnet-universe").value = "0"; }
      }
      renderFixtureGrid(); renderSetupLights();
      if (result.outputWarning) notify("Art-Net fixture saved, but output failed: " + result.outputWarning, "error");
      else notify(kind === "wled" ? "WLED fixture connected." : kind === "dmx" ? "DMX fixture patched and ready for the programmer." : kind === "artnet" ? "Art-Net fixture saved and ready for the programmer." : "Fixture created. Copy its display URL.", "success");
    } catch (error) { handleError(error); }
  });
  $("#add-dmx-channel").addEventListener("click", () => {
    if ($("#dmx-profile-channels").children.length >= 32) { notify("A profile can have at most 32 channels.", "error"); return; }
    addDmxChannelRow();
  });
  $("#cancel-dmx-profile-edit").addEventListener("click", resetDmxProfileForm);
  $("#dmx-profile-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const profile = profileFromEditor();
      if (profile.channels.length > 32) throw new Error("A DMX profile can have at most 32 channels.");
      const editingId = state.editingDmxProfile;
      const result = await api(editingId ? "/dmx/profiles/" + encodeURIComponent(editingId) : "/dmx/profiles", {
        method: editingId ? "PATCH" : "POST",
        body: profile,
      });
      if (editingId) state.dmxProfiles = state.dmxProfiles.map((item) => item.id === editingId ? result.profile : item);
      else state.dmxProfiles.push(result.profile);
      resetDmxProfileForm();
      renderDmxSetup();
      renderSetupLights();
      notify(editingId ? "DMX profile updated." : "Custom DMX profile created.", "success");
    } catch (error) { handleError(error); }
  });
  $("#refresh-dmx-status").addEventListener("click", () => { void loadDmxSetup().catch(handleError); });
  $("#public-url-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await api("/settings", { method: "PATCH", body: { publicBaseUrl: $("#public-base-url").value.trim() } });
      state.settings = { ...state.settings, ...result };
      $("#public-base-url").value = result.publicBaseUrl || "";
      renderSetupLights();
      renderGuestSharing();
      notify("Display address saved.", "success");
    } catch (error) { handleError(error); }
  });
  $("#use-current-url").addEventListener("click", () => { $("#public-base-url").value = window.location.origin; });
  $("#download-public-url-qr").addEventListener("click", async (event) => {
    const control = event.currentTarget;
    control.disabled = true;
    try {
      const response = await fetch(API + "/application-url/qr", { credentials: "same-origin", headers: { Accept: "image/svg+xml", "X-WebGlow-Console": "true" }, cache: "no-store" });
      if (!response.ok) {
        const body = await response.json().catch(() => undefined);
        throw new Error(body?.error?.message || "QR code generation failed.");
      }
      if (state.publicUrlQrObjectUrl) URL.revokeObjectURL(state.publicUrlQrObjectUrl);
      state.publicUrlQrObjectUrl = URL.createObjectURL(await response.blob());
      $("#public-url-qr-image").src = state.publicUrlQrObjectUrl;
      $("#public-url-qr-label").textContent = state.settings.publicBaseUrl || window.location.origin;
      $("#public-url-qr-preview").hidden = false;
      await downloadQrPng(state.publicUrlQrObjectUrl, "WebGlow-application-QR.png");
      notify("Public application QR code downloaded as a transparent PNG. Click its preview to enlarge or save it again.", "success");
    } catch (error) { handleError(error); }
    finally { control.disabled = false; }
  });
  $("#use-tunnel-hostname").addEventListener("click", () => {
    const hostname = $("#cloudflared-hostname").value.trim();
    if (hostname) $("#public-base-url").value = "https://" + hostname;
  });
  function bindSecretControls({ endpoint, inputId, revealId, copyId, generateId, clearId, formId, statusId, label, onConfigured }) {
    const input = $("#" + inputId);
    const reveal = $("#" + revealId);
    const copy = $("#" + copyId);
    const status = $("#" + statusId);
    input.addEventListener("input", () => { copy.disabled = !input.value; });
    reveal.addEventListener("click", async () => {
      if (input.type === "text") {
        input.type = "password";
        reveal.textContent = "Show current " + label;
        return;
      }
      try {
        if (!input.value) {
          const result = await api(endpoint);
          input.value = result.token || "";
        }
        input.type = "text";
        reveal.textContent = "Hide " + label;
        copy.disabled = !input.value;
      } catch (error) { handleError(error); }
    });
    copy.addEventListener("click", async () => {
      if (!input.value) return;
      if (await copyText(input.value)) notify(label[0].toUpperCase() + label.slice(1) + " copied.", "success");
    });
    $("#" + formId).addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        const result = await api(endpoint, { method: "PUT", body: { token: input.value } });
        onConfigured(result.configured);
        renderServerDetails(state.metrics);
        renderSecretStatus();
        notify(label[0].toUpperCase() + label.slice(1) + " saved.", "success");
      } catch (error) { handleError(error); }
    });
    $("#" + generateId).addEventListener("click", async () => {
      if (!window.confirm("Generate and save a new " + label + "? The previous value will stop working immediately.")) return;
      try {
        const result = await api(endpoint + "/generate", { method: "POST", body: {} });
        input.value = result.token;
        input.type = "text";
        reveal.textContent = "Hide " + label;
        copy.disabled = false;
        onConfigured(result.configured);
        renderServerDetails(state.metrics);
        renderSecretStatus();
        status.textContent = "New " + label + " generated. Copy it now and keep it somewhere safe.";
        notify("New " + label + " generated and saved.", "success");
      } catch (error) { handleError(error); }
    });
    $("#" + clearId).addEventListener("click", async () => {
      if (!window.confirm("Clear the saved " + label + "? An environment-configured value will remain active.")) return;
      try {
        const result = await api(endpoint, { method: "DELETE" });
        input.value = "";
        input.type = "password";
        reveal.textContent = "Show current " + label;
        copy.disabled = true;
        onConfigured(result.configured);
        renderServerDetails(state.metrics);
        renderSecretStatus();
        notify(result.source === "environment" ? "Saved value cleared; the environment value remains active." : label[0].toUpperCase() + label.slice(1) + " cleared.", "success");
      } catch (error) { handleError(error); }
    });
  }
  bindSecretControls({
    endpoint: "/settings/api-token",
    inputId: "api-token-input",
    revealId: "api-token-reveal",
    copyId: "api-token-copy",
    generateId: "api-token-generate",
    clearId: "api-token-clear",
    formId: "api-token-form",
    statusId: "api-token-status",
    label: "API token",
    onConfigured: (configured) => { state.settings.controllerBearerTokenConfigured = configured; },
  });
  bindSecretControls({
    endpoint: "/settings/recovery-token",
    inputId: "recovery-token-input",
    revealId: "recovery-token-reveal",
    copyId: "recovery-token-copy",
    generateId: "recovery-token-generate",
    clearId: "recovery-token-clear",
    formId: "recovery-token-form",
    statusId: "recovery-token-status",
    label: "recovery key",
    onConfigured: (configured) => {
      state.settings.passwordResetConfigured = configured;
      if (state.status) state.status.passwordResetConfigured = configured;
    },
  });
  $("#cloudflared-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const token = $("#cloudflared-token").value.trim();
    try {
      await api("/tunnel", {
        method: "PATCH",
        body: {
          hostname: $("#cloudflared-hostname").value.trim(),
          autoStart: $("#cloudflared-auto-start").checked,
          ...(token ? { token } : {}),
        },
      });
      $("#cloudflared-token").value = "";
      await loadCloudflared();
      notify("Cloudflare Tunnel settings saved.", "success");
    } catch (error) { handleError(error); }
  });
  $("#cloudflared-clear-token").addEventListener("click", async () => {
    if (!window.confirm("Clear the saved Cloudflare Tunnel token and disconnect the tunnel?")) return;
    try {
      await api("/tunnel", { method: "PATCH", body: { clearToken: true } });
      $("#cloudflared-token").value = "";
      await loadCloudflared();
      notify("Saved tunnel token cleared.", "success");
    } catch (error) { handleError(error); }
  });
  $("#cloudflared-connect").addEventListener("click", async () => {
    try {
      await api("/tunnel/start", { method: "POST", body: {} });
      await loadCloudflared();
      notify("Cloudflare Tunnel is starting.", "success");
    } catch (error) { handleError(error); }
  });
  $("#cloudflared-disconnect").addEventListener("click", async () => {
    try {
      await api("/tunnel/stop", { method: "POST", body: {} });
      await loadCloudflared();
      notify("Cloudflare Tunnel disconnected.", "success");
    } catch (error) { handleError(error); }
  });
  $("#refresh-monitor").addEventListener("click", () => { void Promise.all([loadMetrics(), loadGuests()]).catch(handleError); });
  $("#history-retention-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await api("/settings", { method: "PATCH", body: { historyRetention: $("#history-retention").value } });
      state.settings = { ...state.settings, ...result };
      await loadHistory();
      notify("History retention saved. Older entries were removed.", "success");
    } catch (error) { handleError(error); }
  });
  $("#guest-expiry-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await api("/settings", {
        method: "PATCH",
        body: { guestAutoRemoveEnabled: $("#guest-auto-remove-enabled").checked, guestInactivityHours: Number($("#guest-inactivity-hours").value), guestRememberHours: Number($("#guest-remember-hours").value) },
      });
      state.settings = { ...state.settings, ...result };
      notify("Guest cleanup and device memory settings saved.", "success");
    } catch (error) { handleError(error); }
  });
  $("#media-upload-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = $("#media-file");
    if (!input.files?.[0]) return;
    const form = new FormData();
    form.append("file", input.files[0]);
    try {
      const response = await fetch(API + "/media", { method: "POST", credentials: "same-origin", headers: { "X-WebGlow-Console": "true" }, body: form, cache: "no-store" });
      const result = await response.json().catch(() => undefined);
      if (!response.ok) throw new Error(result?.error?.message || "Upload failed (" + response.status + ").");
      input.value = "";
      state.selectedMediaId = result.asset.id;
      await loadMedia();
      $("#program-media-status").textContent = "Upload complete · choose Use selected media to add it";
      await loadHistory();
      notify("Media uploaded and ready to play.", "success");
    } catch (error) { handleError(error); }
  });
  async function applyMediaAsset(clear = false) {
    const asset = state.mediaAssets.find((candidate) => candidate.id === state.selectedMediaId);
    if (!clear && !asset) { notify("Choose an item from the media library first.", "error"); return; }
    state.programmer.mediaTouched = true;
    state.programmer.mediaUrl = clear ? null : asset.url;
    state.programmer.mediaKind = clear ? null : asset.kind;
    state.programmer.mediaOpacity = Number($("#program-media-opacity").value);
    if (clear) state.selectedMediaId = null;
    syncProgrammerFromInputs();
    renderMediaLibrary();
    scheduleProgrammerApply();
    notify(clear ? "Media layer cleared from the selected programmer targets." : "Media layer added to the live programmer look.", "success");
  }
  $("#apply-media").addEventListener("click", () => { void applyMediaAsset(); });
  $("#clear-media").addEventListener("click", () => { void applyMediaAsset(true); });
  $("#guest-registration-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await api("/settings", {
        method: "PATCH",
        body: { guestRegistrationEnabled: $("#guest-registration-enabled").checked },
      });
      state.settings = { ...state.settings, ...result };
      renderGuestSharing();
      await loadGuests();
      notify(state.settings.guestRegistrationEnabled ? "Guest registration is open." : "Guest registration is closed.", "success");
    } catch (error) { handleError(error); }
  });
  $("#copy-guest-url").addEventListener("click", async () => {
    if (!state.settings.guestRegistrationEnabled) {
      notify("Enable guest registration before sharing the join link.", "error");
      return;
    }
    if (await copyText(guestJoinUrl())) notify("Guest join URL copied.", "success");
  });
  $("#password-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/auth/change-password", { method: "POST", body: { currentPassword: $("#current-password").value, newPassword: $("#new-password").value } });
      $("#password-form").reset();
      state.status = await api("/auth/status");
      showAuth();
      notify("Password changed. Sign in again.", "success");
    } catch (error) { handleError(error); }
  });
  $("#logout").addEventListener("click", async () => {
    try {
      await api("/auth/logout", { method: "POST" });
      state.status = await api("/auth/status");
      showAuth();
      notify("Signed out.", "success");
    } catch (error) { handleError(error); }
  });
  $("#playback-fader-form").addEventListener("submit", assignPlaybackFader);
  $("#playback-fader-type").addEventListener("change", renderPlaybackFaderTargets);
  $("#refresh-playback-faders").addEventListener("click", () => { void refreshPlaybackFaders(); });
  $("#programmer-wled-presets").addEventListener("click", () => {
    const targets = selectedLights().filter((light) => light.kind === "wled");
    if (!targets.length) return;
    void openWledPresetDialog(targets[0].id, targets.map((light) => light.id));
  });
  $("#auth-form").addEventListener("submit", submitAuth);
  $("#show-reset").addEventListener("click", () => {
    $("#auth-dialog").hidden = true;
    $("#reset-dialog").hidden = false;
    $("#reset-username").value = $("#auth-username").value;
    $("#reset-username").focus();
  });
  $("#cancel-reset").addEventListener("click", () => { $("#reset-dialog").hidden = true; $("#auth-dialog").hidden = false; });
  $("#reset-form").addEventListener("submit", submitReset);

  restoreProgramFadePreference();
  restoreMasterPreferences();
  resetDmxProfileForm();
  renderPalettePickers(state.programmer.colors, state.programmer.colorTransitions);
  renderVisualLayers(state.programmer.layers);
  updateMultiChaseControls();
  syncFixtureTypeForm();
  registerPwa();
  bootstrap();
})();
