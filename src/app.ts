import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest } from 'fastify';
import QRCode from 'qrcode';

import { CommandHistoryStore, HISTORY_RETENTIONS, type HistoryFixtureState, type HistoryRetention } from './command-history-store.js';
import { CloudflaredTunnel } from './cloudflared-tunnel.js';
import { getConfig, type WebglowConfig } from './config.js';
import { DmxProfileStore, UdmxOutput, validateDmxFixtureConfig, validateDmxFixtureProfile, validateDmxPatch } from './dmx.js';
import { ApiError } from './errors.js';
import { LightStore } from './light-store.js';
import { Metrics } from './metrics.js';
import { PortalAuth } from './portal-auth.js';
import { SceneStore } from './scene-store.js';
import { SettingsStore } from './settings-store.js';
import { SHOWFILE_FORMAT, SHOWFILE_MAX_MEDIA_BYTES, mediaContentType, validateShowPackage, validateShowfile } from './showfile.js';
import { getRateInfo, TimecodeStore } from './timecode-store.js';
import { DEFAULT_LIGHT_STATE, PATTERNS, type ChaseResource, type HitResource, type LightPatch, type LightResource, type SceneResource, type TimedCueEvent, type TimecodeProgram } from './types.js';
import { WledClient } from './wled-client.js';
import {
  validateBatchLightPatch,
  validateChase,
  validateCreateScene,
  validateCueStackId,
  validateCreateLight,
  validateDimmerAction,
  validateLightId,
  validateLightPatch,
  validateName,
  validateSceneId,
  validateTimecodeProgram,
  validateUpdateScene,
} from './validation.js';

const SESSION_COOKIE = 'webglow_portal_session';
const MEDIA_TYPES: Record<string, { extension: string; kind: 'image' | 'video' }> = {
  'image/jpeg': { extension: '.jpg', kind: 'image' },
  'image/png': { extension: '.png', kind: 'image' },
  'image/webp': { extension: '.webp', kind: 'image' },
  'image/gif': { extension: '.gif', kind: 'image' },
  'video/mp4': { extension: '.mp4', kind: 'video' },
  'video/webm': { extension: '.webm', kind: 'video' },
};
const MEDIA_CONTENT_TYPES: Record<string, string> = Object.fromEntries(
  Object.entries(MEDIA_TYPES).map(([contentType, value]) => [value.extension, contentType]),
);

export interface BuildAppOptions {
  config?: Partial<WebglowConfig>;
  logger?: boolean | FastifyBaseLogger;
  store?: LightStore;
  settingsStore?: SettingsStore;
  sceneStore?: SceneStore;
  timecodeStore?: TimecodeStore;
  historyStore?: CommandHistoryStore;
  wledClient?: WledClient;
  dmxProfileStore?: DmxProfileStore;
  dmxOutput?: UdmxOutput;
}

function mergeConfig(overrides: Partial<WebglowConfig> = {}): WebglowConfig {
  const config = { ...getConfig(), ...overrides };
  if (overrides.dataFile && !overrides.settingsFile) {
    config.settingsFile = join(dirname(overrides.dataFile), 'settings.json');
  }
  if (overrides.dataFile && !overrides.scenesFile) {
    config.scenesFile = join(dirname(overrides.dataFile), 'scenes.json');
  }
  if (overrides.dataFile && !overrides.dmxProfilesFile) {
    config.dmxProfilesFile = join(dirname(overrides.dataFile), 'dmx-profiles.json');
  }
  if (overrides.dataFile && !overrides.timecodeFile) config.timecodeFile = join(dirname(overrides.dataFile), 'timecode.json');
  if (overrides.dataFile && !overrides.historyFile) config.historyFile = join(dirname(overrides.dataFile), 'history.json');
  if (overrides.dataFile && !overrides.mediaDirectory) config.mediaDirectory = join(dirname(overrides.dataFile), 'media');
  return config;
}

function hasValidToken(value: string | undefined, expected: string): boolean {
  if (!value) {
    return false;
  }
  const received = Buffer.from(value);
  const configured = Buffer.from(expected);
  return received.length === configured.length && timingSafeEqual(received, configured);
}

function validateManagedToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(value)) {
    throw new ApiError(400, 'invalid_request', `${field} must be 32 to 256 URL-safe characters.`, { field });
  }
  return value;
}

function displayPath(lightId: string): string {
  return `/display/${encodeURIComponent(lightId)}`;
}

function websocketMessage(type: 'state.snapshot' | 'state.changed', light: LightResource): string {
  if (!light.guest?.sessionTokenHash) return JSON.stringify({ type, light });
  const { sessionTokenHash: _sessionTokenHash, ...guest } = light.guest;
  return JSON.stringify({ type, light: { ...light, guest } });
}

function guestSessionHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function guestHasSession(light: LightResource, token: string): boolean {
  const savedHash = light.guest?.sessionTokenHash;
  if (!savedHash || !/^[a-f0-9]{64}$/i.test(token)) return false;
  const candidate = Buffer.from(guestSessionHash(token), 'hex');
  const expected = Buffer.from(savedHash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

function publicGuestLight(light: LightResource): LightResource {
  if (!light.guest?.sessionTokenHash) return light;
  const { sessionTokenHash: _sessionTokenHash, ...guest } = light.guest;
  return { ...light, guest };
}

function deletedWebsocketMessage(lightId: string): string {
  return JSON.stringify({ type: 'light.deleted', lightId });
}

function byteLength(payload: unknown): number {
  if (typeof payload === 'string') return Buffer.byteLength(payload);
  if (Buffer.isBuffer(payload)) return payload.length;
  if (payload instanceof Uint8Array) return payload.byteLength;
  return 0;
}

function asRecord(value: unknown, subject: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_request', `${subject} must be a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function rejectKeys(record: Record<string, unknown>, allowed: string[]): void {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new ApiError(400, 'invalid_request', 'The request contains unsupported fields.', { fields: unknown });
  }
}

function validateUsername(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{3,64}$/.test(value)) {
    throw new ApiError(
      400,
      'invalid_request',
      'username must contain 3–64 letters, numbers, periods, underscores, or hyphens.',
      { field: 'username' },
    );
  }
  return value;
}

function validatePassword(value: unknown, field = 'password'): string {
  if (typeof value !== 'string' || value.length < 12 || value.length > 256) {
    throw new ApiError(400, 'invalid_request', `${field} must contain 12–256 characters.`, { field });
  }
  return value;
}

function validatePublicBaseUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid_request', 'publicBaseUrl must be an HTTP or HTTPS URL.', {
      field: 'publicBaseUrl',
    });
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ApiError(400, 'invalid_request', 'publicBaseUrl must be an HTTP or HTTPS URL.', {
      field: 'publicBaseUrl',
    });
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new ApiError(
      400,
      'invalid_request',
      'publicBaseUrl must be a plain HTTP or HTTPS base URL without credentials, query text, or a fragment.',
      { field: 'publicBaseUrl' },
    );
  }
  return url.toString().replace(/\/$/, '');
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = mergeConfig(options.config);
  const store = options.store ?? new LightStore(config.dataFile);
  const settings = options.settingsStore ?? new SettingsStore(config.settingsFile);
  const scenes = options.sceneStore ?? new SceneStore(config.scenesFile);
  const timecode = options.timecodeStore ?? new TimecodeStore(config.timecodeFile);
  const history = options.historyStore ?? new CommandHistoryStore(config.historyFile);
  const wled = options.wledClient ?? new WledClient();
  const dmxProfiles = options.dmxProfileStore ?? new DmxProfileStore(config.dmxProfilesFile);
  const dmxOutput = options.dmxOutput ?? new UdmxOutput();
  await Promise.all([store.initialize(), settings.initialize(), scenes.initialize(), timecode.initialize(), dmxProfiles.initialize()]);
  await history.initialize(settings.getPublicSettings().historyRetention);
  await mkdir(config.mediaDirectory, { recursive: true });
  const portalAuth = new PortalAuth(settings, config.passwordResetToken);
  const cloudflared = new CloudflaredTunnel(settings, config.port);
  const metrics = new Metrics();
  const guestConnections = new Map<string, number>();
  const guestRegistrationAttempts = new Map<string, { count: number; resetAt: number }>();
  let lastDmxOutputWarning: string | undefined;
  let guestOutboundWebsocketBytes = 0;
  let guestExpiryTimer: NodeJS.Timeout | undefined;
  let activeScalableCueId: string | null = scenes.getActiveScalableCue() ?? null;
  const activeCueByStack = new Map<string, string>();
  let cueApplyGeneration = 0;
  const followCueTimers = new Map<string, NodeJS.Timeout>();
  const chasePlayback = new Map<string, {
    timer: NodeJS.Timeout | null;
    stepIndex: number;
    iteration: number;
    direction: 1 | -1;
    fixtureIndex: number;
    activeFixtureIds: string[];
    fixtureIds: string[];
    baseline: Array<{ id: string; patch: LightPatch }>;
    paused: boolean;
    bpm: number;
  }>();
  const chaseTapTimes = new Map<string, number>();
  const hitPlayback = new Map<string, {
    timer: NodeJS.Timeout | null;
    activeUntil: number;
    baseline: Array<{ id: string; patch: LightPatch }>;
    queue: number;
  }>();
  const timecodeTransientRuns = new Map<string, { timer: NodeJS.Timeout | null; baseline: Array<{ id: string; patch: LightPatch }> }>();
  let historyBaseline = new Map((await store.list()).map((light) => [light.id, historyLightState(light)]));
  const undoTransitions: Array<{ beforeState: HistoryFixtureState[]; afterState: HistoryFixtureState[] }> = [];
  const redoTransitions: Array<{ beforeState: HistoryFixtureState[]; afterState: HistoryFixtureState[] }> = [];

  const app = Fastify({ logger: options.logger ?? true, trustProxy: true });

  function logOptionalDmxFailure(error: unknown, context: string): string {
    const message = error instanceof Error ? error.message : 'The DMX output could not be refreshed.';
    if (message !== lastDmxOutputWarning) app.log.warn({ err: error }, context);
    lastDmxOutputWarning = message;
    return message;
  }

  function sessionFor(request: FastifyRequest): { username: string } | undefined {
    return portalAuth.getSession(request.cookies[SESSION_COOKIE]);
  }

  function requirePortalSession(request: FastifyRequest): void {
    if (!sessionFor(request)) {
      throw new ApiError(401, 'portal_login_required', 'Sign in to the portal to manage security settings.');
    }
  }

  function configuredApiToken(): string | undefined {
    return settings.getApiToken() ?? config.apiToken;
  }

  function hasControllerAccess(request: FastifyRequest): boolean {
    if (sessionFor(request)) return true;
    const token = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    const expectedToken = configuredApiToken();
    return Boolean(expectedToken && hasValidToken(token, expectedToken));
  }

  function requireControllerAccess(request: FastifyRequest): void {
    if (hasControllerAccess(request)) return;
    const expectedToken = configuredApiToken();
    if (settings.hasPortalAccount() || expectedToken) {
      throw new ApiError(401, 'unauthorized', 'Sign in to the portal or provide a valid Bearer token.');
    }
  }

  function historyLightState(light: LightResource): HistoryFixtureState {
    return {
      id: light.id,
      state: {
        on: light.state.on,
        brightness: light.state.brightness,
        color: light.state.color,
        ...(light.state.colors ? { colors: [...light.state.colors] } : {}),
        ...(light.state.colorTransition ? { colorTransition: light.state.colorTransition } : {}),
        ...(light.state.colorTransitions ? { colorTransitions: [...light.state.colorTransitions] } : {}),
        ...(light.state.colorStepMs === undefined ? {} : { colorStepMs: light.state.colorStepMs }),
        pattern: light.state.pattern,
        speed: light.state.speed,
        fadeMs: light.state.fadeMs,
        phaseOffset: light.state.phaseOffset,
        mediaUrl: light.state.mediaUrl ?? null,
        mediaKind: light.state.mediaKind ?? null,
        mediaOpacity: light.state.mediaOpacity ?? 100,
        layers: light.state.layers?.map((layer) => ({ ...layer })) ?? [],
      },
    };
  }

  async function captureHistoryStates(ids: string[]): Promise<HistoryFixtureState[]> {
    const requested = new Set(ids);
    return (await store.list()).filter((light) => requested.has(light.id)).map(historyLightState);
  }

  async function recordHistory(input: { action: string; summary: string; fixtureIds: string[]; detail?: string }): Promise<void> {
    const fixtureIds = [...new Set(input.fixtureIds)];
    const beforeState = fixtureIds.flatMap((id) => historyBaseline.has(id) ? [historyBaseline.get(id)!] : []);
    const afterState = await captureHistoryStates(fixtureIds);
    const undoable = ['Programmer update', 'Batch programmer', 'Chase', 'Cue GO'].includes(input.action) &&
      beforeState.length > 0 && beforeState.length === afterState.length;
    await history.record({
      ...input,
      fixtureIds,
      ...(undoable ? { beforeState, checkpoint: afterState } : {}),
    });
    if (undoable) {
      undoTransitions.push({ beforeState, afterState });
      redoTransitions.length = 0;
    }
    const afterById = new Map(afterState.map((state) => [state.id, state]));
    fixtureIds.forEach((id) => {
      const current = afterById.get(id);
      if (current) historyBaseline.set(id, current);
      else historyBaseline.delete(id);
    });
  }

  async function applyHistoryStates(states: HistoryFixtureState[]): Promise<LightResource[]> {
    const available = await Promise.all(states.map((state) => store.get(state.id)));
    const updates = states.flatMap((state, index) => available[index] ? [{ id: state.id, patch: state.state }] : []);
    if (!updates.length) throw new ApiError(409, 'history_state_unavailable', 'The fixtures from this history point are no longer available.');
    const changed = await updateLights(updates);
    const updatedById = new Map(changed.map((light) => [light.id, historyLightState(light)]));
    states.forEach((state) => {
      const current = updatedById.get(state.id);
      if (current) historyBaseline.set(state.id, current);
    });
    return changed;
  }

  function setSessionCookie(reply: { setCookie: Function }, request: FastifyRequest, sessionId: string): void {
    reply.setCookie(SESSION_COOKIE, sessionId, {
      httpOnly: true,
      sameSite: 'strict',
      secure: request.protocol === 'https',
      path: '/',
      maxAge: 7 * 24 * 60 * 60,
    });
  }

  function clearSessionCookie(reply: { clearCookie: Function }): void {
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  function publicBaseUrl(request: FastifyRequest): string {
    const configured = settings.getPublicSettings().publicBaseUrl ?? config.publicBaseUrl;
    let base = configured;
    if (base && config.httpsEnabled) {
      const url = new URL(base);
      if (url.protocol === 'http:') {
        const oldPort = url.port;
        url.protocol = 'https:';
        if (!oldPort || oldPort === String(config.port) || oldPort === '80') {
          url.port = config.httpsPublicPort === 443 ? '' : String(config.httpsPublicPort);
        }
        base = url.toString().replace(/\/$/, '');
      }
    }
    if (!base) {
      const url = new URL((config.httpsEnabled ? 'https://' : request.protocol + '://') + (request.headers.host ?? 'localhost'));
      if (config.httpsEnabled) url.port = config.httpsPublicPort === 443 ? '' : String(config.httpsPublicPort);
      base = url.origin;
    }
    return base.replace(/\/$/, '');
  }

  function guestJoinUrl(request: FastifyRequest): string {
    const base = publicBaseUrl(request);
    return new URL('join', base.replace(/\/$/, '') + '/').toString();
  }

  function noteGuestRegistration(request: FastifyRequest): void {
    const now = Date.now();
    const key = request.ip;
    const current = guestRegistrationAttempts.get(key);
    const windowState = !current || current.resetAt <= now ? { count: 0, resetAt: now + 10 * 60_000 } : current;
    if (windowState.count >= 12) {
      throw new ApiError(429, 'guest_registration_rate_limited', 'Too many guest registrations from this network. Try again in a few minutes.');
    }
    windowState.count += 1;
    guestRegistrationAttempts.set(key, windowState);
  }

  async function guestSnapshot(request: FastifyRequest) {
    const guests = (await store.list()).filter((light) => light.guest);
    const active = guests.filter((light) => (guestConnections.get(light.id) ?? 0) > 0);
    const guestState = guests.map((light) => ({
      id: light.id,
      name: light.guest?.displayName ?? light.name,
      connected: (guestConnections.get(light.id) ?? 0) > 0,
      registeredAt: light.guest?.registeredAt,
      lastSeenAt: light.guest?.lastSeenAt ?? light.guest?.registeredAt,
    }));
    return {
      registrationEnabled: settings.getPublicSettings().guestRegistrationEnabled,
      joinUrl: guestJoinUrl(request),
      registered: guests.length,
      active: active.length,
      activeSockets: active.reduce((total, light) => total + (guestConnections.get(light.id) ?? 0), 0),
      resources: {
        persistedStateBytes: Buffer.byteLength(JSON.stringify(guests)),
        outboundWebsocketBytes: guestOutboundWebsocketBytes,
      },
      guests: guestState,
    };
  }

  async function expireInactiveGuests(): Promise<number> {
    const options = settings.getPublicSettings();
    if (!options.guestAutoRemoveEnabled) return 0;
    const retentionHours = Math.max(options.guestInactivityHours, options.guestRememberHours);
    const cutoff = Date.now() - retentionHours * 60 * 60_000;
    const guests = (await store.list()).filter((light) => light.guest);
    const expired = guests.filter((light) => {
      if ((guestConnections.get(light.id) ?? 0) > 0) return false;
      const lastSeen = Date.parse(light.guest?.lastSeenAt ?? light.guest?.registeredAt ?? '');
      return Number.isFinite(lastSeen) && lastSeen < cutoff;
    });
    for (const light of expired) {
      await store.remove(light.id);
      await scenes.removeFixture(light.id);
      await settings.removeFixtureFromGroups(light.id);
      await recordHistory({ action: 'Guest expiry', summary: 'Removed inactive guest ' + (light.guest?.displayName ?? light.name), fixtureIds: [light.id] });
    }
    if (expired.length) await applyActiveScalableCue();
    return expired.length;
  }

  function hasOutputPatch(patch: LightPatch): boolean {
    return (
      patch.on !== undefined ||
      patch.brightness !== undefined ||
      patch.color !== undefined ||
      patch.colors !== undefined ||
      patch.colorTransition !== undefined ||
      patch.colorTransitions !== undefined ||
      patch.colorStepMs !== undefined ||
      patch.pattern !== undefined ||
      patch.speed !== undefined ||
      patch.fadeMs !== undefined ||
      patch.phaseOffset !== undefined ||
      patch.mediaUrl !== undefined ||
      patch.mediaKind !== undefined ||
      patch.mediaOpacity !== undefined ||
      patch.layers !== undefined
    );
  }

  function hasDmxOutputPatch(patch: LightPatch): boolean {
    return patch.on !== undefined || patch.brightness !== undefined || patch.color !== undefined ||
      patch.colors !== undefined || patch.colorTransitions !== undefined || patch.colorStepMs !== undefined ||
      patch.pattern !== undefined || patch.speed !== undefined;
  }

  function effectClockChanges(light: LightResource, patch: LightPatch): boolean {
    const current = light.state;
    return (patch.pattern !== undefined && patch.pattern !== current.pattern) ||
      (patch.colors !== undefined && JSON.stringify(patch.colors) !== JSON.stringify(current.colors)) ||
      (patch.colorTransition !== undefined && patch.colorTransition !== current.colorTransition) ||
      (patch.colorTransitions !== undefined && JSON.stringify(patch.colorTransitions) !== JSON.stringify(current.colorTransitions)) ||
      (patch.colorStepMs !== undefined && patch.colorStepMs !== current.colorStepMs) ||
      (patch.speed !== undefined && patch.speed !== current.speed) ||
      (patch.phaseOffset !== undefined && patch.phaseOffset !== current.phaseOffset) ||
      (patch.layers !== undefined && JSON.stringify(patch.layers) !== JSON.stringify(current.layers));
  }

  function previewLight(light: LightResource, patch: LightPatch): LightResource {
    return {
      ...light,
      ...(patch.name === undefined ? {} : { name: patch.name }),
      state: {
        ...light.state,
        ...(patch.on === undefined ? {} : { on: patch.on }),
        ...(patch.brightness === undefined ? {} : { brightness: patch.brightness }),
        ...(patch.color === undefined ? {} : { color: patch.color }),
        ...(patch.colors === undefined ? {} : { colors: [...patch.colors] }),
        ...(patch.colorTransition === undefined ? {} : { colorTransition: patch.colorTransition }),
        ...(patch.colorTransitions === undefined ? {} : { colorTransitions: [...patch.colorTransitions] }),
        ...(patch.colorStepMs === undefined ? {} : { colorStepMs: patch.colorStepMs }),
        ...(patch.pattern === undefined ? {} : { pattern: patch.pattern }),
        ...(patch.speed === undefined ? {} : { speed: patch.speed }),
        ...(patch.fadeMs === undefined ? {} : { fadeMs: patch.fadeMs }),
        ...(patch.phaseOffset === undefined ? {} : { phaseOffset: patch.phaseOffset }),
        ...(patch.mediaUrl === undefined ? {} : { mediaUrl: patch.mediaUrl || undefined }),
        ...(patch.mediaKind === undefined ? {} : { mediaKind: patch.mediaKind || undefined }),
        ...(patch.mediaOpacity === undefined ? {} : { mediaOpacity: patch.mediaOpacity }),
        ...(patch.layers === undefined ? {} : { layers: patch.layers ? patch.layers.map((layer) => ({ ...layer })) : [] }),
      },
    };
  }

  /**
   * WLED is driven before its persisted state changes. uDMX is deliberately
   * fail-soft: it is optional hardware, so state and browser lights still
   * update when no adapter is attached; its output error stays in DMX status.
   */
  async function updateLights(updates: Array<{ id: string; patch: LightPatch }>): Promise<LightResource[]> {
    const current = await Promise.all(updates.map((update) => store.get(update.id)));
    if (current.some((light) => !light)) return [];

    const existing = current as LightResource[];
    for (let index = 0; index < updates.length; index += 1) {
      const expected = updates[index].patch.expectedRevision;
      if (expected !== undefined && expected !== existing[index].revision) {
        throw new ApiError(409, 'revision_conflict', 'The light changed since the revision supplied with this request.', {
          expectedRevision: expected,
          currentRevision: existing[index].revision,
        });
      }
    }

    // One clock value is shared by all browser renderers and WLED commands.
    // Calls are dispatched together; WLED's timebase then removes visible
    // phase drift caused by small per-device HTTP timing differences.
    const synchronizedAt = Date.now();
    await Promise.all(
      updates.map(async (update, index) => {
        const light = existing[index];
        if (light.kind === 'wled' && hasOutputPatch(update.patch)) {
          await wled.apply(previewLight(light, update.patch), synchronizedAt);
        }
      }),
    );

    const dmxUpdates = updates.some((update, index) => existing[index].kind === 'dmx' && hasDmxOutputPatch(update.patch));
    if (dmxUpdates) {
      const allLights = await store.list();
      const previewById = new Map(updates.map((update, index) => {
        const preview = previewLight(existing[index], update.patch);
        if (effectClockChanges(existing[index], update.patch)) preview.state.patternStartedAt = synchronizedAt;
        return [update.id, preview] as const;
      }));
      try {
        await dmxOutput.apply(allLights.map((light) => previewById.get(light.id) ?? light), dmxProfiles.list(), allLights);
        lastDmxOutputWarning = undefined;
      } catch (error) {
        // DMX is an optional output. Keep the logical programmer and browser
        // fixtures usable even when no adapter is connected or it is busy.
        logOptionalDmxFailure(error, 'Optional uDMX output failed; WebGlow state was still applied.');
      }
    }

    return store.updateMany(
      updates.map((update, index) => ({
        id: update.id,
        patch: update.patch.expectedRevision === undefined
          ? { ...update.patch, expectedRevision: existing[index].revision }
          : update.patch,
      })),
      synchronizedAt,
    );
  }

  async function applyDimmerAction(targetIds: 'all' | string[], input: ReturnType<typeof validateDimmerAction>): Promise<{ lights: LightResource[]; count: number }> {
    const available = targetIds === 'all'
      ? await store.list()
      : await Promise.all(targetIds.map((id) => store.get(id)));
    const missing = targetIds === 'all' ? [] : targetIds.filter((_, index) => !available[index]);
    if (missing.length) throw new ApiError(404, 'light_not_found', 'One or more selected lights do not exist.', { ids: missing });
    const lights = (targetIds === 'all' ? available : available as LightResource[]).filter((light): light is LightResource => Boolean(light));
    const updates = lights.map((light) => {
      const patch: LightPatch = { fadeMs: input.fadeMs };
      if (input.action === 'increase') patch.brightness = Math.min(100, light.state.brightness + input.percent);
      else if (input.action === 'decrease') patch.brightness = Math.max(0, light.state.brightness - input.percent);
      else if (input.action === 'toggle') patch.on = !light.state.on;
      else patch.on = input.action === 'on';
      return { id: light.id, patch };
    });
    const updated = updates.length ? await updateLights(updates) : [];
    await recordHistory({
      action: 'Dimmer control',
      summary: input.action === 'increase' || input.action === 'decrease'
        ? `${input.action === 'increase' ? 'Raised' : 'Lowered'} ${updated.length} dimmer${updated.length === 1 ? '' : 's'} by ${input.percent}%`
        : `${input.action === 'toggle' ? 'Toggled' : input.action === 'on' ? 'Turned on' : 'Turned off'} ${updated.length} fixture${updated.length === 1 ? '' : 's'}`,
      fixtureIds: updated.map((light) => light.id),
    });
    return { lights: updated, count: updated.length };
  }

  async function applyActiveScalableCue(): Promise<void> {
    if (!activeScalableCueId) return;
    const scene = await scenes.get(activeScalableCueId);
    if (!scene || (scene.ids !== 'all' && scene.ids !== 'guests') || !scene.scaleEffect) {
      activeScalableCueId = null;
      await scenes.setActiveScalableCue(undefined);
      return;
    }
    const allLights = await store.list();
    const lights = scene.ids === 'guests' ? allLights.filter((light) => light.guest) : allLights;
    const count = Math.max(1, lights.length);
    const ordered = await arrangeFixtureIds(lights.map((light) => light.id), scene.effectDirection ?? 'forward');
    await updateLights(ordered.map((id, index) => ({
      id,
      patch: { ...scene.state, phaseOffset: index / count },
    })));
  }

  async function applyCueOutput(scene: SceneResource): Promise<{ lights: LightResource[]; targetIds: string[] }> {
    const allLights = await store.list();
    const candidateIds = scene.ids === 'all'
      ? allLights.map((light) => light.id)
      : scene.ids === 'guests'
        ? allLights.filter((light) => light.guest).map((light) => light.id)
        : scene.ids;
    const orderedTargetIds = await arrangeFixtureIds(candidateIds, scene.effectDirection ?? 'forward');
    const existing = await Promise.all(orderedTargetIds.map((lightId) => store.get(lightId)));
    const missing = orderedTargetIds.filter((_, index) => !existing[index]);
    if (missing.length) throw new ApiError(409, 'cue_targets_missing', 'This cue includes lights that no longer exist.', { ids: missing });

    const groups = {
      intensity: ['on', 'brightness'],
      colour: ['color', 'colors', 'colorTransition', 'colorTransitions', 'colorStepMs'],
      effect: ['pattern', 'speed', 'layers'],
      media: ['mediaUrl', 'mediaKind', 'mediaOpacity'],
    } as const;
    const basePatch: LightPatch = { ...scene.state };
    const delayed: Array<{ patch: LightPatch; delayMs: number }> = [];
    for (const [groupName, fields] of Object.entries(groups) as Array<[keyof typeof groups, readonly string[]]>) {
      const timing = scene.attributeTimings?.[groupName];
      if (!timing) continue;
      const patch: LightPatch = { fadeMs: timing.fadeMs };
      for (const field of fields) {
        if (Object.prototype.hasOwnProperty.call(scene.state, field)) {
          (patch as Record<string, unknown>)[field] = (scene.state as Record<string, unknown>)[field];
          delete (basePatch as Record<string, unknown>)[field];
        }
      }
      if (Object.keys(patch).some((key) => key !== 'fadeMs')) delayed.push({ patch, delayMs: (scene.delayMs ?? 0) + timing.delayMs });
    }
    const baseFade = basePatch.fadeMs ?? 0;
    delete basePatch.fadeMs;
    const actions = [...(Object.keys(basePatch).length ? [{ patch: { ...basePatch, fadeMs: baseFade }, delayMs: scene.delayMs ?? 0 }] : []), ...delayed];
    const generation = ++cueApplyGeneration;
    const run = async (patch: LightPatch) => {
      const hasEffect = patch.pattern !== undefined && patch.pattern !== 'solid';
      await updateLights(orderedTargetIds.map((lightId, index) => ({
        id: lightId,
        patch: { ...patch, ...(hasEffect ? { phaseOffset: index / Math.max(1, orderedTargetIds.length) } : {}) },
      })));
    };
    const immediate = actions.filter((action) => action.delayMs === 0);
    const later = actions.filter((action) => action.delayMs > 0);
    await Promise.all(immediate.map((action) => run(action.patch)));
    for (const action of later) {
      const timer = setTimeout(() => {
        if (generation !== cueApplyGeneration) return;
        void run(action.patch).catch((error) => app.log.error({ err: error, cueId: scene.id }, 'Delayed cue attribute could not be applied.'));
      }, action.delayMs);
      timer.unref?.();
    }
    return { lights: await store.list(), targetIds: orderedTargetIds };
  }

  async function executeCue(scene: SceneResource, source: 'manual' | 'follow' | 'timecode' = 'manual'): Promise<LightResource[]> {
    const previousFollow = followCueTimers.get(scene.stackId);
    if (previousFollow) clearTimeout(previousFollow);
    followCueTimers.delete(scene.stackId);
    const { lights, targetIds } = await applyCueOutput(scene);
    activeCueByStack.set(scene.stackId, scene.id);
    activeScalableCueId = (scene.ids === 'all' || scene.ids === 'guests') && scene.scaleEffect ? scene.id : null;
    await scenes.setActiveScalableCue(activeScalableCueId ?? undefined);
    await recordHistory({ action: source === 'follow' ? 'Cue follow' : 'Cue GO', summary: 'Ran Cue ' + scene.id + ' · ' + scene.name, fixtureIds: targetIds });

    if (scene.followCueId) {
      const followId = scene.followCueId;
      const timer = setTimeout(() => {
        followCueTimers.delete(scene.stackId);
        void scenes.get(followId).then((followCue) => followCue ? executeCue(followCue, 'follow') : undefined)
          .catch((error) => app.log.error({ err: error, cueId: followId }, 'Cue follow could not be triggered.'));
      }, scene.followDelayMs ?? 0);
      timer.unref?.();
      followCueTimers.set(scene.stackId, timer);
    }
    return lights;
  }

  async function stepCueStack(stackIdValue: unknown, direction: 1 | -1) {
    const stackId = validateCueStackId(stackIdValue);
    const stack = (await scenes.listStacks()).find((candidate) => candidate.id === stackId);
    if (!stack) throw new ApiError(404, 'cue_stack_not_found', 'The cue stack was not found.');
    const cues = (await scenes.list()).filter((scene) => scene.stackId === stackId);
    if (!cues.length) throw new ApiError(409, 'cue_stack_empty', 'Record or move a cue into this stack before using GO or Back.');
    const cueById = new Map(cues.map((scene) => [scene.id, scene]));
    const ordered = [
      ...stack.cueOrder.flatMap((id) => cueById.has(id) ? [cueById.get(id)!] : []),
      ...cues.filter((scene) => !stack.cueOrder.includes(scene.id)),
    ];
    const activeId = activeCueByStack.get(stackId);
    const activeIndex = ordered.findIndex((scene) => scene.id === activeId);
    const targetIndex = activeIndex < 0
      ? direction > 0 ? 0 : ordered.length - 1
      : Math.max(0, Math.min(ordered.length - 1, activeIndex + direction));
    const scene = ordered[targetIndex];
    const lights = await executeCue(scene);
    return { scene, lights, count: lights.length, index: targetIndex, total: ordered.length };
  }

  async function ensureValidCueFollow(cueId: string, followCueId?: string): Promise<void> {
    if (!followCueId) return;
    if (cueId === followCueId) throw new ApiError(400, 'invalid_cue_follow', 'A cue cannot follow itself.');
    const known = new Map((await scenes.list()).map((cue) => [cue.id, cue.followCueId]));
    const visited = new Set([cueId]);
    let current: string | undefined = followCueId;
    while (current) {
      if (visited.has(current)) throw new ApiError(400, 'invalid_cue_follow', 'Cue follow-on links cannot form a loop.', { cueId, followCueId });
      visited.add(current);
      current = known.get(current);
      if (visited.size > 1_000) break;
    }
  }

  function statePatchFromLight(light: LightResource): LightPatch {
    return {
      on: light.state.on,
      brightness: light.state.brightness,
      color: light.state.color,
      ...(light.state.colors ? { colors: [...light.state.colors] } : {}),
      ...(light.state.colorTransition ? { colorTransition: light.state.colorTransition } : {}),
      ...(light.state.colorTransitions ? { colorTransitions: [...light.state.colorTransitions] } : {}),
      ...(light.state.colorStepMs === undefined ? {} : { colorStepMs: light.state.colorStepMs }),
      pattern: light.state.pattern,
      speed: light.state.speed,
      fadeMs: light.state.fadeMs,
      phaseOffset: light.state.phaseOffset,
      ...(light.state.mediaUrl ? { mediaUrl: light.state.mediaUrl } : { mediaUrl: null }),
      ...(light.state.mediaKind ? { mediaKind: light.state.mediaKind } : { mediaKind: null }),
      ...(light.state.mediaOpacity === undefined ? {} : { mediaOpacity: light.state.mediaOpacity }),
      ...(light.state.layers ? { layers: structuredClone(light.state.layers) } : {}),
    };
  }

  async function chaseFixtureIds(chase: ChaseResource): Promise<string[]> {
    let ids = chase.fixtureIds === 'all' ? (await store.list()).map((light) => light.id) : [...chase.fixtureIds];
    if (chase.fixtureGroupId) {
      const group = settings.getPublicSettings().fixtureGroups?.find((candidate) => candidate.id === chase.fixtureGroupId);
      if (!group) throw new ApiError(404, 'chase_group_not_found', 'The chase fixture group no longer exists.', { fixtureGroupId: chase.fixtureGroupId });
      ids = [...group.fixtureIds];
    }
    const known = new Set((await store.list()).map((light) => light.id));
    ids = ids.filter((id) => known.has(id));
    if (chase.fixtureOrder?.length) {
      const explicit = chase.fixtureOrder.filter((id) => ids.includes(id));
      const ordered = [...explicit, ...ids.filter((id) => !explicit.includes(id))];
      if (chase.direction === 'random') return ordered.sort(() => Math.random() - 0.5);
      return ordered;
    }
    const direction = chase.direction === 'random' ? 'random' : 'forward';
    return arrangeFixtureIds(ids, direction);
  }

  async function applyChaseStep(chaseId: string): Promise<void> {
    const chase = (timecode.get().chases ?? []).find((candidate) => candidate.id === chaseId);
    const playback = chasePlayback.get(chaseId);
    if (!chase || !playback || playback.paused) return;
    if (!chase.infinite && playback.iteration >= playback.fixtureIds.length * chase.steps.length * chase.repetitions) {
      await stopChase(chaseId, true);
      return;
    }
    const stepIndex = (playback.stepIndex + 1) % chase.steps.length;
    playback.stepIndex = stepIndex;
    const step = chase.steps[stepIndex];
    const count = Math.max(1, Math.min(chase.width, playback.fixtureIds.length));
    const nextActive = Array.from({ length: count }, (_, offset) => playback.fixtureIds[(playback.fixtureIndex + offset) % playback.fixtureIds.length]);
    const nextSet = new Set(nextActive);
    const leaving = playback.activeFixtureIds.filter((id) => !nextSet.has(id));
    await Promise.all([
      ...(leaving.length ? [updateLights(leaving.map((id) => ({ id, patch: { on: false, fadeMs: step.transitionMs ?? 0 } })))] : []),
      updateLights(nextActive.map((id) => ({ id, patch: { on: true, ...step.state, fadeMs: step.transitionMs ?? step.state.fadeMs ?? 0 } }))),
    ]);
    playback.activeFixtureIds = nextActive;
    playback.iteration += 1;
    const fixtureCount = playback.fixtureIds.length;
    if (fixtureCount > 1) {
      const direction = playback.direction;
      let nextIndex = playback.fixtureIndex + direction;
      if (chase.direction === 'bounce' && (nextIndex < 0 || nextIndex >= fixtureCount)) {
        playback.direction = direction === 1 ? -1 : 1;
        nextIndex = playback.fixtureIndex + playback.direction;
      }
      playback.fixtureIndex = (nextIndex + fixtureCount) % fixtureCount;
    }
    const baseBpm = chase.bpm ?? playback.bpm;
    const stepMs = step.durationMs ?? (60_000 / baseBpm);
    const interval = Math.max(20, Math.round(stepMs * baseBpm / playback.bpm / chase.rateMultiplier));
    playback.timer = setTimeout(() => { void applyChaseStep(chaseId).catch((error) => app.log.error({ err: error, chaseId }, 'Chase step failed.')); }, interval);
    playback.timer.unref?.();
  }

  async function startChase(chase: ChaseResource, seekOffsetMs = 0): Promise<void> {
    const current = chasePlayback.get(chase.id);
    if (current) {
      if (current.paused) {
        current.paused = false;
        await applyChaseStep(chase.id);
      }
      return;
    }
    const fixtureIds = await chaseFixtureIds(chase);
    if (!fixtureIds.length) throw new ApiError(409, 'chase_empty', 'The chase has no connected fixtures to control.');
    const fixtures = await Promise.all(fixtureIds.map((id) => store.get(id)));
    const baseline = fixtures.filter((light): light is LightResource => Boolean(light)).map((light) => ({ id: light.id, patch: statePatchFromLight(light) }));
    const phase = Math.min(fixtureIds.length - 1, Math.round(chase.phase * fixtureIds.length));
    let actionCount = 0;
    let elapsedMs = 0;
    const baseBpm = chase.bpm ?? (timecode.get().bpm ?? 120);
    const maximumActions = chase.infinite ? 1_000_000 : fixtureIds.length * chase.steps.length * chase.repetitions;
    while (actionCount < maximumActions) {
      const step = chase.steps[actionCount % chase.steps.length];
      const actionDuration = (step.durationMs ?? 60_000 / baseBpm) / chase.rateMultiplier;
      if (elapsedMs + actionDuration > seekOffsetMs) break;
      elapsedMs += actionDuration;
      actionCount += 1;
    }
    if (!chase.infinite && actionCount >= maximumActions) return;
    let fixtureIndex = phase;
    let direction: 1 | -1 = chase.direction === 'reverse' ? -1 : 1;
    for (let step = 0; step < actionCount && fixtureIds.length > 1; step += 1) {
      let next = fixtureIndex + direction;
      if (chase.direction === 'bounce' && (next < 0 || next >= fixtureIds.length)) {
        direction = direction === 1 ? -1 : 1;
        next = fixtureIndex + direction;
      }
      fixtureIndex = (next + fixtureIds.length) % fixtureIds.length;
    }
    chasePlayback.set(chase.id, {
      timer: null,
      stepIndex: (actionCount - 1 + chase.steps.length) % chase.steps.length,
      iteration: actionCount,
      direction,
      fixtureIndex,
      activeFixtureIds: [],
      fixtureIds,
      baseline,
      paused: false,
      bpm: baseBpm,
    });
    await applyChaseStep(chase.id);
  }

  async function stopChase(chaseId: string, restore: boolean): Promise<void> {
    const playback = chasePlayback.get(chaseId);
    if (!playback) return;
    if (playback.timer) clearTimeout(playback.timer);
    chasePlayback.delete(chaseId);
    if (restore && playback.baseline.length) {
      const existing = new Set((await store.list()).map((light) => light.id));
      await updateLights(playback.baseline.filter((item) => existing.has(item.id)).map((item) => ({ id: item.id, patch: item.patch })));
    }
  }

  async function triggerHit(hit: HitResource): Promise<{ active: boolean; policy: string }> {
    const existingRun = hitPlayback.get(hit.id);
    const now = Date.now();
    if (existingRun) {
      if (hit.retriggerPolicy === 'ignore') return { active: true, policy: hit.retriggerPolicy };
      if (hit.retriggerPolicy === 'queue') {
        existingRun.queue += 1;
        return { active: true, policy: hit.retriggerPolicy };
      }
      if (hit.retriggerPolicy === 'extend') {
        existingRun.activeUntil += hit.durationMs;
        if (existingRun.timer) clearTimeout(existingRun.timer);
        existingRun.timer = setTimeout(() => { void releaseHit(hit.id).catch((error) => app.log.error({ err: error, hitId: hit.id }, 'Hit release failed.')); }, Math.max(0, existingRun.activeUntil - now));
        existingRun.timer.unref?.();
        return { active: true, policy: hit.retriggerPolicy };
      }
      if (hit.retriggerPolicy === 'overlap') existingRun.activeUntil = Math.max(existingRun.activeUntil, now + hit.durationMs);
      if (existingRun.timer) clearTimeout(existingRun.timer);
    }
    const allLights = await store.list();
    const selected = hit.ids === 'all' ? allLights : hit.ids === 'guests' ? allLights.filter((light) => light.guest) : allLights.filter((light) => hit.ids.includes(light.id));
    if (!selected.length) throw new ApiError(409, 'hit_empty', 'The hit has no connected fixtures to control.');
    const baseline = existingRun?.baseline ?? selected.map((light) => ({ id: light.id, patch: statePatchFromLight(light) }));
    const run = existingRun ?? { timer: null, activeUntil: 0, baseline, queue: 0 };
    run.activeUntil = hit.retriggerPolicy === 'overlap' ? Math.max(run.activeUntil, now + hit.durationMs) : now + hit.durationMs;
    run.baseline = baseline;
    hitPlayback.set(hit.id, run);
    await updateLights(selected.map((light) => ({ id: light.id, patch: { on: true, ...hit.state, fadeMs: hit.state.fadeMs ?? 0 } })));
    run.timer = setTimeout(() => { void releaseHit(hit.id).catch((error) => app.log.error({ err: error, hitId: hit.id }, 'Hit release failed.')); }, Math.max(0, run.activeUntil - now));
    run.timer.unref?.();
    return { active: true, policy: hit.retriggerPolicy };
  }

  async function releaseHit(hitId: string): Promise<void> {
    const run = hitPlayback.get(hitId);
    if (!run) return;
    const remaining = Math.max(0, run.activeUntil - Date.now());
    if (remaining > 0) {
      run.timer = setTimeout(() => { void releaseHit(hitId).catch((error) => app.log.error({ err: error, hitId }, 'Hit release failed.')); }, remaining);
      run.timer.unref?.();
      return;
    }
    const existing = new Set((await store.list()).map((light) => light.id));
    await updateLights(run.baseline.filter((item) => existing.has(item.id)).map((item) => ({ id: item.id, patch: item.patch })));
    hitPlayback.delete(hitId);
    if (run.queue > 0) {
      const hit = (timecode.get().hits ?? []).find((candidate) => candidate.id === hitId);
      if (hit) {
        const queuedRemaining = run.queue - 1;
        await triggerHit(hit);
        const nextRun = hitPlayback.get(hitId);
        if (nextRun) nextRun.queue = queuedRemaining;
        return;
      }
    }
  }

  async function applyTimecodeTransient(key: string, patch: LightPatch, durationMs: number, elapsedMs = 0, targetIds: 'all' | 'guests' | string[] = 'all'): Promise<void> {
    const existingRun = timecodeTransientRuns.get(key);
    const lights = await store.list();
    const selectedLights = targetIds === 'all' ? lights : targetIds === 'guests' ? lights.filter((light) => light.guest) : lights.filter((light) => targetIds.includes(light.id));
    const baseline = existingRun?.baseline ?? selectedLights.map((light) => ({ id: light.id, patch: statePatchFromLight(light) }));
    if (existingRun?.timer) clearTimeout(existingRun.timer);
    if (existingRun) timecodeTransientRuns.delete(key);
    const remainingMs = Math.max(0, durationMs - elapsedMs);
    if (durationMs > 0 && remainingMs <= 0) return;
    await updateLights(selectedLights.map((light) => ({ id: light.id, patch: { on: true, ...patch, fadeMs: patch.fadeMs ?? 0 } })));
    if (durationMs <= 0) return;
    const run = { timer: null as NodeJS.Timeout | null, baseline };
    run.timer = setTimeout(() => {
      timecodeTransientRuns.delete(key);
      void store.list().then((current) => {
        const ids = new Set(current.map((light) => light.id));
        return updateLights(run.baseline.filter((item) => ids.has(item.id)).map((item) => ({ id: item.id, patch: item.patch })));
      }).catch((error) => app.log.error({ err: error, eventId: key }, 'Timecode transient effect could not be released.'));
    }, remainingMs);
    run.timer.unref?.();
    timecodeTransientRuns.set(key, run);
  }

  async function reconstructTimecodeState(frame: number, selectedSequenceId?: string, selectedLocalFrame?: number): Promise<LightResource[]> {
    const program: TimecodeProgram = timecode.get();
    const rate = getRateInfo(program.frameRate);
    const fps = rate.actual;
    const dayFrames = rate.nominal * 86_400 - rate.drop * (1_440 - 144);
    const targetFrame = ((frame % dayFrames) + dayFrames) % dayFrames;
    const targetMs = targetFrame * 1_000 / fps;
    const sequenceById = new Map(program.sequences.map((sequence) => [sequence.id, sequence]));
    const sceneById = new Map((await scenes.list()).map((scene) => [scene.id, scene]));
    const stackById = new Map((await scenes.listStacks()).map((stack) => [stack.id, stack]));
    type ScheduledAction = { atMs: number; event: TimedCueEvent; sequenceName: string };
    const actions: ScheduledAction[] = [];
    const durationOf = (sequence: TimecodeProgram['sequences'][number]) => sequence.durationMs
      ?? (Number.isFinite(sequence.endFrame) ? sequence.endFrame! * 1_000 / fps : Math.max(1_000, ...sequence.events.map((event) => (event.timeMs ?? event.frame * 1_000 / fps) + 1_000)));
    const addEvent = (event: TimedCueEvent, atMs: number, elapsedMs: number, sequenceName: string, depth = 0) => {
      if (event.type !== 'stack') {
        actions.push({ atMs, event, sequenceName });
        return;
      }
      if (depth >= 16 || !event.stackId || elapsedMs < 0) return;
      const stack = stackById.get(event.stackId);
      if (!stack) return;
      const stackEvents: TimedCueEvent[] = stack.timelineEvents?.length
        ? stack.timelineEvents
        : (stack.cueOrder ?? []).map((cueId, index) => ({ id: `${stack.id}-cue-${index}`, frame: 0, timeMs: index * 1_000, type: 'cue', cueId }));
      const lastEventMs = Math.max(0, ...stackEvents.map((stackEvent) => stackEvent.timeMs ?? stackEvent.frame * 1_000 / fps));
      const durationMs = Math.max(1, Number(stack.timelineDurationMs) || lastEventMs + 1_000);
      const loops = stack.loop ? (stack.loopCount ? Math.min(stack.loopCount, 1_000) : Number.POSITIVE_INFINITY) : 1;
      const currentLoop = Number.isFinite(loops) ? Math.min(Math.floor(elapsedMs / durationMs), loops - 1) : Math.floor(elapsedMs / durationMs);
      const lastLoop = Math.max(0, currentLoop);
      const firstLoop = Math.max(0, lastLoop - 999);
      for (let loopIndex = firstLoop; loopIndex <= lastLoop; loopIndex += 1) {
        const localInLoop = loopIndex < currentLoop ? durationMs : Math.min(durationMs, elapsedMs - loopIndex * durationMs);
        for (const stackEvent of stackEvents) {
          const offsetMs = stackEvent.timeMs ?? stackEvent.frame * 1_000 / fps;
          if (offsetMs > localInLoop) continue;
          const childEvent = { ...stackEvent, type: stackEvent.type ?? 'cue', id: `${event.id}:${stack.id}:${loopIndex}:${stackEvent.id}` };
          addEvent(childEvent, atMs + loopIndex * durationMs + offsetMs, targetMs - (atMs + loopIndex * durationMs + offsetMs), `${sequenceName} · ${stack.name}`, depth + 1);
        }
      }
      if (Number.isFinite(loops) && stack.followStackId && elapsedMs >= durationMs * loops) {
        const followAtMs = atMs + durationMs * loops;
        addEvent({ id: `${event.id}:${stack.id}:follow`, frame: 0, type: 'stack', stackId: stack.followStackId }, followAtMs, targetMs - followAtMs, `${sequenceName} · ${stack.name}`, depth + 1);
      }
    };
    const collectSequence = (sequence: TimecodeProgram['sequences'][number], localMs: number, baseMs: number, sequenceName: string, requestedLoops: number | undefined) => {
      const durationMs = Math.max(1, durationOf(sequence));
      const shouldLoop = sequence.loop === true || (requestedLoops !== undefined && requestedLoops > 1);
      const configuredLoops = requestedLoops ?? sequence.loopCount ?? 0;
      const totalLoops = shouldLoop ? (configuredLoops > 0 ? Math.min(configuredLoops, 1_000) : Number.POSITIVE_INFINITY) : 1;
      const currentLoop = shouldLoop ? Math.floor(localMs / durationMs) : 0;
      const boundedLoop = Number.isFinite(totalLoops) ? Math.min(currentLoop, Math.max(0, totalLoops - 1)) : currentLoop;
      const boundedLocalMs = Number.isFinite(totalLoops) && localMs >= durationMs * totalLoops ? durationMs : localMs;
      const firstLoop = shouldLoop ? Math.max(0, boundedLoop - 1) : 0;
      const lastLoop = shouldLoop ? boundedLoop : 0;
      for (let loopIndex = firstLoop; loopIndex <= lastLoop; loopIndex += 1) {
        const localInLoop = loopIndex < boundedLoop ? durationMs : Math.max(0, boundedLocalMs - loopIndex * durationMs);
        for (const event of sequence.events) {
          const eventMs = event.timeMs ?? event.frame * 1_000 / fps;
          if (eventMs > localInLoop) continue;
          const atMs = baseMs + loopIndex * durationMs + eventMs;
          addEvent({ ...event, type: event.type ?? 'cue' }, atMs, targetMs - atMs, sequenceName);
        }
      }
    };

    if (selectedSequenceId) {
      const sequence = sequenceById.get(selectedSequenceId);
      if (!sequence) throw new ApiError(404, 'timecode_sequence_not_found', 'The selected show does not exist.');
      const localFrame = Math.max(0, selectedLocalFrame ?? targetFrame);
      const localMs = localFrame * 1_000 / fps;
      collectSequence(sequence, localMs, targetMs - localMs, sequence.name, undefined);
    } else {
      for (const segment of program.segments) {
        const sequence = sequenceById.get(segment.sequenceId);
        if (!sequence || segment.triggerMode === 'manual') continue;
        const startFrame = segment.startMs === undefined ? segment.startFrame : segment.startMs * fps / 1_000;
        let localFrame = targetFrame - startFrame;
        if (localFrame < -dayFrames / 2) localFrame += dayFrames;
        if (localFrame < 0) continue;
        if (segment.endMs !== undefined) localFrame = Math.min(localFrame, (segment.endMs - (segment.startMs ?? startFrame * 1_000 / fps)) * fps / 1_000);
        else if (segment.endFrame !== undefined) localFrame = Math.min(localFrame, segment.endFrame - startFrame);
        const localMs = Math.max(0, localFrame * 1_000 / fps);
        const baseMs = targetMs - localMs;
        collectSequence(sequence, localMs, baseMs, sequence.name, segment.loopCount);
      }
    }
    actions.sort((left, right) => left.atMs - right.atMs);

    for (const [key, run] of timecodeTransientRuns) {
      if (run.timer) clearTimeout(run.timer);
      await updateLights(run.baseline.map((item) => ({ id: item.id, patch: item.patch })));
      timecodeTransientRuns.delete(key);
    }
    for (const chaseId of [...chasePlayback.keys()]) await stopChase(chaseId, true);
    for (const [hitId, run] of hitPlayback) {
      if (run.timer) clearTimeout(run.timer);
      await updateLights(run.baseline.map((item) => ({ id: item.id, patch: item.patch })));
      hitPlayback.delete(hitId);
    }

    const lights = await store.list();
    const patches = new Map<string, LightPatch>();
    const activeEffects: Array<{ key: string; atMs: number; patch: LightPatch; durationMs: number; elapsedMs: number; ids: 'all' | 'guests' | string[] }> = [];
    const activeChases: Array<{ chase: ChaseResource; elapsedMs: number; atMs: number }> = [];
    const knownLightIds = new Set(lights.map((light) => light.id));
    const targetIds = (ids: SceneResource['ids']): string[] => ids === 'all' ? lights.map((light) => light.id) : ids === 'guests' ? lights.filter((light) => light.guest).map((light) => light.id) : ids.filter((id) => knownLightIds.has(id));
    for (const action of actions) {
      const event = action.event;
      const type = event.type ?? 'cue';
      const elapsedMs = Math.max(0, targetMs - action.atMs);
      if (type === 'cue' && event.cueId) {
        const scene = sceneById.get(event.cueId);
        if (!scene) continue;
        for (const id of targetIds(scene.ids)) patches.set(id, { ...(patches.get(id) ?? {}), ...scene.state, fadeMs: 0 });
      } else if (type === 'snapshot' && event.state && event.ids) {
        for (const id of targetIds(event.ids)) patches.set(id, { ...(patches.get(id) ?? {}), ...event.state, fadeMs: 0 });
      } else if (type === 'blackout') {
        const durationMs = Number(event.durationMs) || 0;
        if (durationMs > 0) activeEffects.push({ key: `timecode:${event.id}`, atMs: action.atMs, patch: { on: false, fadeMs: 0 }, durationMs, elapsedMs, ids: 'all' });
        else for (const light of lights) patches.set(light.id, { ...(patches.get(light.id) ?? {}), on: false, fadeMs: 0 });
      } else if (type === 'flash') {
        activeEffects.push({ key: `timecode:${event.id}`, atMs: action.atMs, patch: { on: true, brightness: 100, color: '#FFFFFF', pattern: 'solid', fadeMs: 0 }, durationMs: Number(event.durationMs) || 1_000, elapsedMs, ids: 'all' });
      } else if (type === 'hit' && event.hitId) {
        const hit = (program.hits ?? []).find((candidate) => candidate.id === event.hitId);
        if (hit) activeEffects.push({ key: `timecode-hit:${event.id}`, atMs: action.atMs, patch: hit.state, durationMs: hit.durationMs, elapsedMs, ids: hit.ids });
      } else if (type === 'chase' && event.chaseId) {
        const chase = (program.chases ?? []).find((candidate) => candidate.id === event.chaseId);
        if (!chase) continue;
        const fixtureIds = await chaseFixtureIds(chase);
        const baseBpm = chase.bpm ?? (program.bpm ?? 120);
        const totalDurationMs = chase.steps.reduce((sum, step) => sum + (step.durationMs ?? 60_000 / baseBpm) / chase.rateMultiplier, 0) * fixtureIds.length * chase.repetitions;
        if (chase.infinite || elapsedMs < totalDurationMs) activeChases.push({ chase, elapsedMs, atMs: action.atMs });
      }
    }
    const updated = await updateLights([...patches.entries()].map(([id, patch]) => ({ id, patch })));
    for (const chase of activeChases) await startChase(chase.chase, chase.elapsedMs);
    for (const effect of activeEffects.sort((left, right) => left.atMs - right.atMs)) {
      await applyTimecodeTransient(effect.key, effect.patch, effect.durationMs, effect.elapsedMs, effect.ids);
    }
    return updated.length ? await store.list() : [];
  }

  async function arrangeFixtureIds(ids: string[], direction: 'forward' | 'reverse' | 'front-to-back' | 'back-to-front' | 'diagonal-left' | 'diagonal-right' | 'center-out' | 'edges-in' | 'random' = 'forward'): Promise<string[]> {
    const lights = await store.list();
    const byId = new Map(lights.map((light) => [light.id, light]));
    const publicSettings = settings.getPublicSettings();
    const sections = [...publicSettings.seatSections];
    const subsectionCount = publicSettings.virtualSubsectionsEnabled ? publicSettings.virtualSubsectionsCount : 1;
    const virtualSections = sections.flatMap((section) => Array.from({ length: subsectionCount }, (_, index) => ({
      section,
      subsection: index,
      key: `${section.toLocaleLowerCase()}\u0000${index}`,
    })));
    const orderedVirtualSections = [...virtualSections];
    if (direction === 'diagonal-left' || direction === 'diagonal-right') {
      const evenSections = orderedVirtualSections.filter((_, index) => index % 2 === 0);
      const oddSections = orderedVirtualSections.filter((_, index) => index % 2 === 1);
      orderedVirtualSections.splice(0, orderedVirtualSections.length, ...evenSections, ...oddSections);
      if (direction === 'diagonal-right') orderedVirtualSections.reverse();
    }
    if (direction === 'center-out' || direction === 'edges-in') {
      const center = (orderedVirtualSections.length - 1) / 2;
      orderedVirtualSections.sort((left, right) => {
        const leftDistance = Math.abs(virtualSections.findIndex((item) => item.key === left.key) - center);
        const rightDistance = Math.abs(virtualSections.findIndex((item) => item.key === right.key) - center);
        return direction === 'center-out' ? leftDistance - rightDistance : rightDistance - leftDistance;
      });
    }
    const sectionOrder = new Map(orderedVirtualSections.map((item, index) => [item.key, index]));
    const guestRanks = new Map<string, number>();
    if (subsectionCount > 1) {
      const guestsBySection = new Map<string, LightResource[]>();
      for (const light of lights) {
        const sectionKey = light.guest?.section?.toLocaleLowerCase();
        if (!sectionKey) continue;
        const members = guestsBySection.get(sectionKey) ?? [];
        members.push(light);
        guestsBySection.set(sectionKey, members);
      }
      for (const members of guestsBySection.values()) {
        members.sort((left, right) => (left.guest?.registeredAt ?? '').localeCompare(right.guest?.registeredAt ?? '') || (left.fixtureNumber ?? Number.MAX_SAFE_INTEGER) - (right.fixtureNumber ?? Number.MAX_SAFE_INTEGER) || left.id.localeCompare(right.id, undefined, { numeric: true }));
        members.forEach((light, index) => guestRanks.set(light.id, index));
      }
    }
    const customOrder = new Map(publicSettings.fixtureOrder.map((id, index) => [id, index]));
    const ordered = [...ids].sort((leftId, rightId) => {
      const left = byId.get(leftId);
      const right = byId.get(rightId);
      const leftSection = left?.guest?.section?.toLocaleLowerCase();
      const rightSection = right?.guest?.section?.toLocaleLowerCase();
      const leftGuestRank = guestRanks.get(leftId);
      const rightGuestRank = guestRanks.get(rightId);
      const leftSubsection = leftGuestRank === undefined ? 0 : leftGuestRank % subsectionCount;
      const rightSubsection = rightGuestRank === undefined ? 0 : rightGuestRank % subsectionCount;
      const leftKey = leftSection === undefined ? undefined : `${leftSection}\u0000${leftSubsection}`;
      const rightKey = rightSection === undefined ? undefined : `${rightSection}\u0000${rightSubsection}`;
      const leftRank = leftKey === undefined ? Number.MAX_SAFE_INTEGER : sectionOrder.get(leftKey) ?? Number.MAX_SAFE_INTEGER;
      const rightRank = rightKey === undefined ? Number.MAX_SAFE_INTEGER : sectionOrder.get(rightKey) ?? Number.MAX_SAFE_INTEGER;
      const sectionDifference = leftRank - rightRank;
      if (sectionDifference) return sectionDifference;
      if (subsectionCount > 1 && leftGuestRank !== undefined && rightGuestRank !== undefined && leftGuestRank !== rightGuestRank) {
        return Math.floor(leftGuestRank / subsectionCount) - Math.floor(rightGuestRank / subsectionCount);
      }
      if (publicSettings.fixtureSortMode === 'custom') {
        const leftCustomRank = customOrder.get(leftId) ?? Number.MAX_SAFE_INTEGER;
        const rightCustomRank = customOrder.get(rightId) ?? Number.MAX_SAFE_INTEGER;
        if (leftCustomRank !== rightCustomRank) return leftCustomRank - rightCustomRank;
      }
      return (left?.fixtureNumber ?? Number.MAX_SAFE_INTEGER) - (right?.fixtureNumber ?? Number.MAX_SAFE_INTEGER) || leftId.localeCompare(rightId, undefined, { numeric: true, sensitivity: 'base' });
    });
    if (direction === 'reverse' || direction === 'back-to-front') ordered.reverse();
    if (direction === 'random') {
      for (let index = ordered.length - 1; index > 0; index -= 1) {
        const other = randomInt(index + 1);
        [ordered[index], ordered[other]] = [ordered[other], ordered[index]];
      }
    }
    return ordered;
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      if (error.statusCode === 401) reply.header('WWW-Authenticate', 'Bearer');
      void reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      });
      return;
    }
    if ((error as { code?: string; statusCode?: number }).code === 'FST_REQ_FILE_TOO_LARGE' || (error as { statusCode?: number }).statusCode === 413) {
      void reply.status(413).send({ error: { code: 'media_too_large', message: 'Media files must be 40 MB or smaller.' } });
      return;
    }
    request.log.error(error);
    void reply.status(500).send({
      error: { code: 'internal_error', message: 'The server could not complete this request.' },
    });
  });

  app.addHook('onRequest', async (request) => {
    metrics.recordRequest(Number(request.headers['content-length']) || 0);
  });
  app.addHook('onSend', async (_request, _reply, payload) => {
    metrics.recordResponse(byteLength(payload));
    return payload;
  });
  app.addHook('onClose', async () => {
    if (guestExpiryTimer) clearInterval(guestExpiryTimer);
    await cloudflared.stop();
    await Promise.all([store.close(), settings.close(), scenes.close(), history.close(), timecode.close(), dmxOutput.close()]);
  });
  app.addHook('onListen', async () => cloudflared.autoStart());

  await app.register(multipart, { limits: { files: 1, fileSize: 40 * 1024 * 1024, fields: 2 } });
  await app.register(cookie);
  await app.register(cors, {
    origin: config.corsOrigin,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: config.corsOrigin !== '*',
  });
  await app.register(websocket);
  await app.register(fastifyStatic, { root: config.staticRoot, prefix: '/', index: false });

  app.get('/', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('app.html'));
  app.get('/setup', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('app.html'));
  app.get('/playback', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('app.html'));
  app.get('/monitor', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('app.html'));
  app.get('/timelines', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('app.html'));
  app.get('/settings', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('app.html'));
  app.get('/join', async (_request, reply) => reply.type('text/html; charset=utf-8').sendFile('join.html'));
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/api/v1/info', async () => ({
    name: 'webglow',
    apiVersion: 'v1',
    portalPath: '/',
    setupPath: '/setup',
    portalAuthentication: 'username-password-session',
    controllerBearerTokenConfigured: Boolean(configuredApiToken()),
    capabilities: {
      patterns: [...PATTERNS],
      effectDirections: ['forward', 'reverse', 'front-to-back', 'back-to-front', 'diagonal-left', 'diagonal-right', 'center-out', 'edges-in', 'random'],
      fixtureKinds: ['display', 'wled', 'dmx'],
      dmx: { adapter: 'uDMX USB', universeChannels: 512, fixtureProfiles: '/api/v1/dmx/profiles', patchAddresses: '1-512' },
      media: ['jpeg', 'png', 'webp', 'gif', 'mp4', 'webm'],
      commandHistory: [...HISTORY_RETENTIONS],
      scalableCueEffects: true,
      timecodeRates: ['23.976', '24', '25', '29.97df', '29.97ndf', '30'],
      timecodeInput: 'microphone LTC',
      brightness: { minimum: 0, maximum: 100, unit: 'rendered-percent' },
      dimmerActions: ['increase', 'decrease', 'toggle', 'on', 'off'],
      colorInputs: ['hex', 'rgb-array'],
      cueStackTransport: ['go', 'back'],
      savedChaseTransport: ['go', 'pause', 'stop', 'reverse', 'next', 'previous', 'speed-up', 'slow-down', 'tap', 'flash', 'release'],
      savedOneShotHits: true,
      fadeMs: { minimum: 0, maximum: 60_000 },
      synchronizedEffects: 'shared effect clock and WLED timebase',
      realtime: 'websocket',
      persistence: 'file',
    },
  }));

  app.get('/api/v1/auth/status', async (request) => {
    const session = sessionFor(request);
    return {
      setupRequired: portalAuth.setupRequired(),
      authenticated: Boolean(session),
      ...(session ? { username: session.username } : {}),
      passwordResetConfigured: portalAuth.passwordResetConfigured(),
    };
  });

  app.post<{ Body: unknown }>('/api/v1/auth/setup', async (request, reply) => {
    if (!portalAuth.setupRequired()) {
      throw new ApiError(409, 'account_already_configured', 'A portal account is already configured.');
    }
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['username', 'password']);
    const result = await portalAuth.setup(validateUsername(body.username), validatePassword(body.password));
    setSessionCookie(reply, request, result.sessionId);
    return reply.status(201).send({ username: result.username });
  });

  app.post<{ Body: unknown }>('/api/v1/auth/login', async (request, reply) => {
    if (portalAuth.setupRequired()) {
      throw new ApiError(409, 'portal_setup_required', 'Create the first portal account before signing in.');
    }
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['username', 'password']);
    const result = await portalAuth.login(validateUsername(body.username), validatePassword(body.password));
    setSessionCookie(reply, request, result.sessionId);
    return { username: result.username };
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    portalAuth.logout(request.cookies[SESSION_COOKIE]);
    clearSessionCookie(reply);
    return reply.status(204).send();
  });

  app.post<{ Body: unknown }>('/api/v1/auth/change-password', async (request, reply) => {
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['currentPassword', 'newPassword']);
    await portalAuth.changePassword(
      request.cookies[SESSION_COOKIE],
      validatePassword(body.currentPassword, 'currentPassword'),
      validatePassword(body.newPassword, 'newPassword'),
    );
    clearSessionCookie(reply);
    return reply.status(204).send();
  });

  app.post<{ Body: unknown }>('/api/v1/auth/reset-password', async (request, reply) => {
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['username', 'resetToken', 'newPassword']);
    if (typeof body.resetToken !== 'string' || body.resetToken.length === 0) {
      throw new ApiError(400, 'invalid_request', 'resetToken must be a non-empty string.', { field: 'resetToken' });
    }
    await portalAuth.resetPassword(
      validateUsername(body.username),
      body.resetToken,
      validatePassword(body.newPassword, 'newPassword'),
    );
    clearSessionCookie(reply);
    return reply.status(204).send();
  });

  app.get('/api/v1/settings/api-token', async (request, reply) => {
    requirePortalSession(request);
    const savedToken = settings.getApiToken();
    const token = savedToken ?? config.apiToken;
    return reply.header('Cache-Control', 'no-store').send({
      configured: Boolean(token),
      token: token ?? '',
      source: savedToken ? 'settings' : config.apiToken ? 'environment' : 'none',
    });
  });

  app.put<{ Body: unknown }>('/api/v1/settings/api-token', async (request, reply) => {
    requirePortalSession(request);
    const body = asRecord(request.body, 'The API token settings');
    rejectKeys(body, ['token']);
    await settings.setApiToken(validateManagedToken(body.token, 'token'));
    return reply.header('Cache-Control', 'no-store').send({ configured: true, source: 'settings' });
  });

  app.post('/api/v1/settings/api-token/generate', async (request, reply) => {
    requirePortalSession(request);
    const token = randomBytes(32).toString('hex');
    await settings.setApiToken(token);
    return reply.header('Cache-Control', 'no-store').send({ configured: true, token, source: 'settings' });
  });

  app.delete('/api/v1/settings/api-token', async (request, reply) => {
    requirePortalSession(request);
    await settings.setApiToken(undefined);
    return reply.header('Cache-Control', 'no-store').send({
      configured: Boolean(config.apiToken),
      source: config.apiToken ? 'environment' : 'none',
    });
  });

  app.get('/api/v1/settings/recovery-token', async (request, reply) => {
    requirePortalSession(request);
    const savedToken = settings.getPasswordResetToken();
    const token = savedToken ?? config.passwordResetToken;
    return reply.header('Cache-Control', 'no-store').send({
      configured: Boolean(token),
      token: token ?? '',
      source: savedToken ? 'settings' : config.passwordResetToken ? 'environment' : 'none',
    });
  });

  app.put<{ Body: unknown }>('/api/v1/settings/recovery-token', async (request, reply) => {
    requirePortalSession(request);
    const body = asRecord(request.body, 'The password recovery settings');
    rejectKeys(body, ['token']);
    await settings.setPasswordResetToken(validateManagedToken(body.token, 'token'));
    return reply.header('Cache-Control', 'no-store').send({ configured: true, source: 'settings' });
  });

  app.post('/api/v1/settings/recovery-token/generate', async (request, reply) => {
    requirePortalSession(request);
    const token = randomBytes(32).toString('hex');
    await settings.setPasswordResetToken(token);
    return reply.header('Cache-Control', 'no-store').send({ configured: true, token, source: 'settings' });
  });

  app.delete('/api/v1/settings/recovery-token', async (request, reply) => {
    requirePortalSession(request);
    await settings.setPasswordResetToken(undefined);
    const configured = portalAuth.passwordResetConfigured();
    return reply.header('Cache-Control', 'no-store').send({
      configured,
      source: config.passwordResetToken ? 'environment' : 'none',
    });
  });

  app.get('/api/v1/settings', async (request) => {
    requireControllerAccess(request);
    const publicSettings = settings.getPublicSettings();
    let localCaFingerprint: string | undefined;
    if (config.httpsEnabled && !config.tlsCertFile) {
      try {
        const ca = await readFile(join(dirname(config.dataFile), 'tls', 'ca.crt'));
        localCaFingerprint = new X509Certificate(ca).fingerprint256;
      } catch {
        localCaFingerprint = undefined;
      }
    }
    return {
      ...publicSettings,
      publicBaseUrl: publicBaseUrl(request),
      controllerBearerTokenConfigured: Boolean(configuredApiToken()),
      passwordResetConfigured: portalAuth.passwordResetConfigured(),
      server: {
        port: config.port,
        https: {
          enabled: config.httpsEnabled,
          port: config.httpsPort,
          publicPort: config.httpsPublicPort,
          certificateMode: !config.httpsEnabled ? 'disabled' : config.tlsCertFile ? 'custom' : 'local-ca',
          configuredHosts: config.tlsHosts,
          ...(localCaFingerprint ? { localCaFingerprint } : {}),
        },
        corsOrigin: config.corsOrigin,
        persistence: 'DATA_DIR',
      },
    };
  });

  app.get('/api/v1/https/ca', async (request, reply) => {
    requireControllerAccess(request);
    if (!config.httpsEnabled || config.tlsCertFile) {
      throw new ApiError(404, 'https_ca_unavailable', 'A WebGlow-generated HTTPS certificate authority is not available.');
    }
    const caFile = join(dirname(config.dataFile), 'tls', 'ca.crt');
    let certificate: Buffer;
    try {
      certificate = await readFile(caFile);
    } catch {
      throw new ApiError(503, 'https_ca_unavailable', 'The HTTPS certificate authority has not been generated yet.');
    }
    return reply.header('Content-Disposition', 'attachment; filename="webglow-local-ca.crt"')
      .type('application/x-pem-file').send(certificate);
  });

  app.get('/api/v1/tunnel', async (request) => {
    requireControllerAccess(request);
    return cloudflared.status();
  });

  app.patch<{ Body: unknown }>('/api/v1/tunnel', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['token', 'clearToken', 'hostname', 'autoStart']);
    if (!Object.keys(body).length) throw new ApiError(400, 'invalid_request', 'Provide a tunnel setting to update.');
    if (body.token !== undefined && (typeof body.token !== 'string' || body.token.trim().length < 20 || body.token.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(body.token))) {
      throw new ApiError(400, 'invalid_request', 'token must be a Cloudflare Tunnel token between 20 and 4096 characters.', { field: 'token' });
    }
    if (body.clearToken !== undefined && typeof body.clearToken !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'clearToken must be true or false.', { field: 'clearToken' });
    }
    if (body.clearToken === true && body.token !== undefined) {
      throw new ApiError(400, 'invalid_request', 'Set a new token or clear the saved token, not both.');
    }
    if (body.autoStart !== undefined && typeof body.autoStart !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'autoStart must be true or false.', { field: 'autoStart' });
    }
    let hostname: string | undefined;
    if (body.hostname !== undefined) {
      if (typeof body.hostname !== 'string' || body.hostname.length > 253) {
        throw new ApiError(400, 'invalid_request', 'hostname must be a domain name without a scheme or port.', { field: 'hostname' });
      }
      hostname = body.hostname.trim().toLocaleLowerCase();
      if (hostname && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(hostname)) {
        throw new ApiError(400, 'invalid_request', 'hostname must be a domain name without a scheme or port.', { field: 'hostname' });
      }
    }
    await settings.updateCloudflaredSettings({
      ...(body.token === undefined ? {} : { token: (body.token as string).trim() }),
      ...(body.clearToken === undefined ? {} : { clearToken: body.clearToken as boolean }),
      ...(body.hostname === undefined ? {} : { hostname }),
      ...(body.autoStart === undefined ? {} : { autoStart: body.autoStart as boolean }),
    });
    if (body.clearToken === true) await cloudflared.stop();
    return cloudflared.status();
  });

  app.post('/api/v1/tunnel/start', async (request) => {
    requireControllerAccess(request);
    return cloudflared.start();
  });

  app.post('/api/v1/tunnel/stop', async (request) => {
    requireControllerAccess(request);
    return cloudflared.stop();
  });

  app.patch<{ Body: unknown }>('/api/v1/settings', async (request) => {
    requireControllerAccess(request);
    const previousRetention = settings.getPublicSettings().historyRetention;
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['publicBaseUrl', 'guestRegistrationEnabled', 'historyRetention', 'guestAutoRemoveEnabled', 'guestInactivityHours', 'guestRememberHours', 'autoRefreshDevices', 'seatSections', 'virtualSubsectionsEnabled', 'virtualSubsectionsCount', 'fixtureSortMode', 'fixtureOrder']);
    if (!Object.keys(body).length) {
      throw new ApiError(400, 'invalid_request', 'Provide a setting to update.');
    }
    if (body.guestRegistrationEnabled !== undefined && typeof body.guestRegistrationEnabled !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'guestRegistrationEnabled must be true or false.', {
        field: 'guestRegistrationEnabled',
      });
    }
    if (body.historyRetention !== undefined && !HISTORY_RETENTIONS.includes(body.historyRetention as HistoryRetention)) {
      throw new ApiError(400, 'invalid_request', 'historyRetention must be all, year, month, week, or day.', { field: 'historyRetention' });
    }
    if (body.guestAutoRemoveEnabled !== undefined && typeof body.guestAutoRemoveEnabled !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'guestAutoRemoveEnabled must be true or false.', { field: 'guestAutoRemoveEnabled' });
    }
    if (body.guestInactivityHours !== undefined && ![1, 6, 12, 24, 72, 168].includes(body.guestInactivityHours as number)) {
      throw new ApiError(400, 'invalid_request', 'guestInactivityHours must be 1, 6, 12, 24, 72, or 168.', { field: 'guestInactivityHours' });
    }
    if (body.guestRememberHours !== undefined && ![1, 6, 12, 24, 72, 168, 336].includes(body.guestRememberHours as number)) {
      throw new ApiError(400, 'invalid_request', 'guestRememberHours must be 1, 6, 12, 24, 72, 168, or 336.', { field: 'guestRememberHours' });
    }
    if (body.autoRefreshDevices !== undefined && typeof body.autoRefreshDevices !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'autoRefreshDevices must be true or false.', { field: 'autoRefreshDevices' });
    }
    if (body.virtualSubsectionsEnabled !== undefined && typeof body.virtualSubsectionsEnabled !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'virtualSubsectionsEnabled must be true or false.', { field: 'virtualSubsectionsEnabled' });
    }
    if (body.virtualSubsectionsCount !== undefined && (!Number.isInteger(body.virtualSubsectionsCount) || (body.virtualSubsectionsCount as number) < 2 || (body.virtualSubsectionsCount as number) > 12)) {
      throw new ApiError(400, 'invalid_request', 'virtualSubsectionsCount must be an integer from 2 to 12.', { field: 'virtualSubsectionsCount' });
    }
    let seatSections: string[] | undefined;
    if (body.seatSections !== undefined) {
      if (!Array.isArray(body.seatSections) || body.seatSections.length < 1 || body.seatSections.length > 12 || !body.seatSections.every((item) => typeof item === 'string')) {
        throw new ApiError(400, 'invalid_request', 'seatSections must contain between 1 and 12 section names.', { field: 'seatSections' });
      }
      seatSections = body.seatSections.map((name) => name.trim());
      if (seatSections.some((name) => name.length < 1 || name.length > 80) || new Set(seatSections.map((name) => name.toLocaleLowerCase())).size !== seatSections.length) {
        throw new ApiError(400, 'invalid_request', 'Section names must be unique and between 1 and 80 characters.', { field: 'seatSections' });
      }
    }
    if (body.fixtureSortMode !== undefined && !['id', 'seat', 'custom'].includes(body.fixtureSortMode as string)) {
      throw new ApiError(400, 'invalid_request', 'fixtureSortMode must be id, seat, or custom.', { field: 'fixtureSortMode' });
    }
    if (body.fixtureOrder !== undefined && (!Array.isArray(body.fixtureOrder) || body.fixtureOrder.length > 512 || !body.fixtureOrder.every((id) => typeof id === 'string' && id.length <= 64) || new Set(body.fixtureOrder as string[]).size !== body.fixtureOrder.length)) {
      throw new ApiError(400, 'invalid_request', 'fixtureOrder must be an array of fixture IDs.', { field: 'fixtureOrder' });
    }
    const updated = await settings.updatePublicSettings({
      ...(Object.hasOwn(body, 'publicBaseUrl') ? { publicBaseUrl: validatePublicBaseUrl(body.publicBaseUrl) } : {}),
      ...(Object.hasOwn(body, 'guestRegistrationEnabled') ? { guestRegistrationEnabled: body.guestRegistrationEnabled as boolean } : {}),
      ...(Object.hasOwn(body, 'historyRetention') ? { historyRetention: body.historyRetention as HistoryRetention } : {}),
      ...(Object.hasOwn(body, 'guestAutoRemoveEnabled') ? { guestAutoRemoveEnabled: body.guestAutoRemoveEnabled as boolean } : {}),
      ...(Object.hasOwn(body, 'guestInactivityHours') ? { guestInactivityHours: body.guestInactivityHours as number } : {}),
      ...(Object.hasOwn(body, 'guestRememberHours') ? { guestRememberHours: body.guestRememberHours as number } : {}),
      ...(body.autoRefreshDevices === undefined ? {} : { autoRefreshDevices: body.autoRefreshDevices as boolean }),
      ...(seatSections === undefined ? {} : { seatSections }),
      ...(body.virtualSubsectionsEnabled === undefined ? {} : { virtualSubsectionsEnabled: body.virtualSubsectionsEnabled as boolean }),
      ...(body.virtualSubsectionsCount === undefined ? {} : { virtualSubsectionsCount: body.virtualSubsectionsCount as number }),
      ...(body.fixtureSortMode === undefined ? {} : { fixtureSortMode: body.fixtureSortMode as 'id' | 'seat' | 'custom' }),
      ...(body.fixtureOrder === undefined ? {} : { fixtureOrder: body.fixtureOrder as string[] }),
    });
    if (updated.historyRetention !== previousRetention) await history.setRetention(updated.historyRetention);
    return { ...updated, publicBaseUrl: publicBaseUrl(request) };
  });

  app.get('/api/v1/metrics', async (request) => {
    requireControllerAccess(request);
    return metrics.snapshot();
  });

  app.get('/api/v1/history', async (request) => {
    requireControllerAccess(request);
    const query = new URL(request.raw.url ?? '/api/v1/history', 'http://webglow.local').searchParams;
    if (query.get('includeEvents') !== 'true') return { ...(await history.summary()), undoAvailable: undoTransitions.length > 0, redoAvailable: redoTransitions.length > 0 };
    const offset = Number(query.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ApiError(400, 'invalid_history_offset', 'History offset must be a non-negative integer.');
    }
    const result = await history.list(offset, 200);
    return {
      ...result,
      undoAvailable: undoTransitions.length > 0,
      redoAvailable: redoTransitions.length > 0,
      events: result.events.map(({ checkpoint, beforeState: _beforeState, ...event }) => ({ ...event, canRestore: Boolean(checkpoint?.length) })),
    };
  });

  app.post<{ Params: { eventId: string } }>('/api/v1/history/:eventId/restore', async (request) => {
    requireControllerAccess(request);
    const event = await history.get(request.params.eventId);
    if (!event?.checkpoint?.length) throw new ApiError(409, 'history_point_not_restorable', 'This history point has no saved output snapshot.');
    const beforeState = await captureHistoryStates(event.checkpoint.map((state) => state.id));
    const lights = await applyHistoryStates(event.checkpoint);
    if (beforeState.length) undoTransitions.push({ beforeState, afterState: event.checkpoint });
    redoTransitions.length = 0;
    await history.record({ action: 'History restore', summary: 'Restored output to “' + event.summary + '”', fixtureIds: event.checkpoint.map((state) => state.id) });
    return { lights, undoAvailable: undoTransitions.length > 0, redoAvailable: redoTransitions.length > 0 };
  });

  app.post('/api/v1/history/undo', async (request) => {
    requireControllerAccess(request);
    const transition = undoTransitions.pop();
    if (!transition) throw new ApiError(409, 'nothing_to_undo', 'There is no recorded output change to undo.');
    const lights = await applyHistoryStates(transition.beforeState);
    redoTransitions.push(transition);
    await history.record({ action: 'Undo', summary: 'Undid the previous output change', fixtureIds: transition.beforeState.map((state) => state.id) });
    return { lights, undoAvailable: undoTransitions.length > 0, redoAvailable: redoTransitions.length > 0 };
  });

  app.post('/api/v1/history/redo', async (request) => {
    requireControllerAccess(request);
    const transition = redoTransitions.pop();
    if (!transition) throw new ApiError(409, 'nothing_to_redo', 'There is no output change to redo.');
    const lights = await applyHistoryStates(transition.afterState);
    undoTransitions.push(transition);
    await history.record({ action: 'Redo', summary: 'Redid the previous output change', fixtureIds: transition.afterState.map((state) => state.id) });
    return { lights, undoAvailable: undoTransitions.length > 0, redoAvailable: redoTransitions.length > 0 };
  });

  app.get('/api/v1/timecode/program', async (request) => {
    requireControllerAccess(request);
    return { program: timecode.get() };
  });

  app.put<{ Body: unknown }>('/api/v1/timecode/program', async (request) => {
    requireControllerAccess(request);
    const program = validateTimecodeProgram(request.body);
    const cueList = await scenes.list();
    const stackList = await scenes.listStacks();
    const availableCues = new Set(cueList.map((scene) => scene.id));
    const availableStacks = new Set(stackList.map((stack) => stack.id));
    const availableChases = new Set((program.chases ?? []).map((chase) => chase.id));
    const availableHits = new Set((program.hits ?? []).map((hit) => hit.id));
    const events = [...program.sequences, ...(program.templates ?? [])].flatMap((sequence) => sequence.events);
    const stackTimelineEvents = stackList.flatMap((stack) => stack.timelineEvents ?? []);
    const missingCueIds = [...new Set(events.filter((event) => event.type === undefined || event.type === 'cue').map((event) => event.cueId).filter((cueId): cueId is string => typeof cueId === 'string' && !availableCues.has(cueId)))];
    if (missingCueIds.length) {
      throw new ApiError(404, 'timecode_cue_not_found', 'The timecode program refers to cues that no longer exist.', { cueIds: missingCueIds });
    }
    const missingStackIds = [...new Set([
      ...program.sequences.flatMap((sequence) => sequence.stackIds ?? []),
      ...(program.templates ?? []).flatMap((sequence) => sequence.stackIds ?? []),
      ...events.filter((event) => event.type === 'stack').map((event) => event.stackId!).filter((stackId) => !availableStacks.has(stackId)),
      ...(program.hits ?? []).flatMap((hit) => hit.stackId ? [hit.stackId] : []),
    ].filter((stackId) => !availableStacks.has(stackId)))];
    if (missingStackIds.length) throw new ApiError(404, 'timecode_stack_not_found', 'The timecode program refers to cue stacks that no longer exist.', { stackIds: missingStackIds });
    const missingChaseIds = [...new Set([...events, ...stackTimelineEvents].filter((event) => event.type === 'chase').map((event) => event.chaseId!).filter((id) => !availableChases.has(id)))];
    if (missingChaseIds.length) throw new ApiError(404, 'timecode_chase_not_found', 'The timecode program refers to chases that no longer exist.', { chaseIds: missingChaseIds });
    const missingHitIds = [...new Set([...events, ...stackTimelineEvents].filter((event) => event.type === 'hit').map((event) => event.hitId!).filter((id) => !availableHits.has(id)))];
    if (missingHitIds.length) throw new ApiError(404, 'timecode_hit_not_found', 'The timecode program refers to one-shot effects that no longer exist.', { hitIds: missingHitIds });
    const saved = await timecode.replace(program);
    await recordHistory({ action: 'Timecode edit', summary: 'Updated timecode timelines', fixtureIds: [] });
    return { program: saved };
  });

  app.get('/api/v1/chases', async (request) => {
    requireControllerAccess(request);
    return { chases: timecode.get().chases ?? [] };
  });

  app.post<{ Body: unknown }>('/api/v1/chases', async (request, reply) => {
    requireControllerAccess(request);
    const current = timecode.get();
    const next = validateTimecodeProgram({ ...current, chases: [...(current.chases ?? []), request.body] });
    const chase = next.chases!.at(-1)!;
    if (current.chases?.some((item) => item.id === chase.id)) throw new ApiError(409, 'chase_already_exists', 'A chase with this ID already exists.');
    await timecode.replace(next);
    await recordHistory({ action: 'Chase create', summary: 'Created chase ' + chase.name, fixtureIds: chase.fixtureIds === 'all' ? [] : chase.fixtureIds });
    return reply.status(201).send({ chase });
  });

  app.patch<{ Params: { chaseId: string }; Body: unknown }>('/api/v1/chases/:chaseId', async (request) => {
    requireControllerAccess(request);
    const chaseId = request.params.chaseId;
    const current = timecode.get();
    const existing = (current.chases ?? []).find((chase) => chase.id === chaseId);
    if (!existing) throw new ApiError(404, 'chase_not_found', 'The chase was not found.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name', 'fixtureIds', 'fixtureGroupId', 'fixtureOrder', 'steps', 'direction', 'bpm', 'rateMultiplier', 'repetitions', 'infinite', 'width', 'phase']);
    await stopChase(chaseId, true);
    const updated = validateTimecodeProgram({ ...current, chases: current.chases!.map((chase) => chase.id === chaseId ? { ...chase, ...body, updatedAt: new Date().toISOString() } : chase) });
    await timecode.replace(updated);
    return { chase: updated.chases!.find((chase) => chase.id === chaseId) };
  });

  app.delete<{ Params: { chaseId: string } }>('/api/v1/chases/:chaseId', async (request, reply) => {
    requireControllerAccess(request);
    const chaseId = request.params.chaseId;
    const chase = (timecode.get().chases ?? []).find((item) => item.id === chaseId);
    if (!chase) throw new ApiError(404, 'chase_not_found', 'The chase was not found.');
    await stopChase(chaseId, true);
    await timecode.removeChase(chaseId);
    await scenes.pruneStackTimelineEvents((event) => event.type !== 'chase' || event.chaseId !== chaseId);
    await recordHistory({ action: 'Chase delete', summary: 'Deleted chase ' + chase.name, fixtureIds: chase.fixtureIds === 'all' ? [] : chase.fixtureIds });
    return reply.status(204).send();
  });

  app.post<{ Params: { chaseId: string }; Body: unknown }>('/api/v1/chases/:chaseId/control', async (request) => {
    requireControllerAccess(request);
    const chaseId = request.params.chaseId;
    const chase = (timecode.get().chases ?? []).find((item) => item.id === chaseId);
    if (!chase) throw new ApiError(404, 'chase_not_found', 'The chase was not found.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['action']);
    const action = body.action;
    if (!['go', 'pause', 'stop', 'reverse', 'next', 'previous', 'speed-up', 'slow-down', 'tap', 'flash', 'release'].includes(action as string)) throw new ApiError(400, 'invalid_chase_action', 'Choose a supported chase playback action.');
    if (action === 'stop' || action === 'release') await stopChase(chaseId, true);
    else if (action === 'pause') {
      const playback = chasePlayback.get(chaseId);
      if (playback) {
        if (playback.timer) clearTimeout(playback.timer);
        playback.timer = null;
        playback.paused = true;
      }
    } else {
      await startChase(chase);
      const playback = chasePlayback.get(chaseId)!;
      if (action === 'reverse') playback.direction = playback.direction === 1 ? -1 : 1;
      if (action === 'speed-up') playback.bpm = Math.min(300, playback.bpm * 1.1);
      if (action === 'slow-down') playback.bpm = Math.max(20, playback.bpm / 1.1);
      if (action === 'tap') {
        const now = Date.now();
        const previous = chaseTapTimes.get(chaseId);
        if (previous && now - previous >= 200 && now - previous <= 3_000) playback.bpm = Math.max(20, Math.min(300, 60_000 / (now - previous)));
        chaseTapTimes.set(chaseId, now);
      }
      if (action === 'previous') playback.stepIndex = (playback.stepIndex - 2 + chase.steps.length) % chase.steps.length;
      if (action === 'flash') {
        const active = playback.activeFixtureIds;
        await updateLights(active.map((id) => ({ id, patch: { on: true, brightness: 100, color: '#FFFFFF', fadeMs: 0 } })));
      }
      if (action === 'next' || action === 'previous' || action === 'reverse' || action === 'speed-up' || action === 'slow-down' || action === 'tap') {
        if (playback.timer) clearTimeout(playback.timer);
        playback.timer = null;
        if (action === 'reverse' || action === 'speed-up' || action === 'slow-down' || action === 'tap') await applyChaseStep(chaseId);
        else await applyChaseStep(chaseId);
      }
    }
    return { playback: chasePlayback.has(chaseId) ? (chasePlayback.get(chaseId)!.paused ? 'paused' : 'playing') : 'stopped' };
  });

  app.get('/api/v1/hits', async (request) => {
    requireControllerAccess(request);
    return { hits: timecode.get().hits ?? [] };
  });

  app.post<{ Body: unknown }>('/api/v1/hits', async (request, reply) => {
    requireControllerAccess(request);
    const current = timecode.get();
    const next = validateTimecodeProgram({ ...current, hits: [...(current.hits ?? []), request.body] });
    const hit = next.hits!.at(-1)!;
    if (current.hits?.some((item) => item.id === hit.id)) throw new ApiError(409, 'hit_already_exists', 'A hit with this ID already exists.');
    await timecode.replace(next);
    await recordHistory({ action: 'Hit create', summary: 'Created hit ' + hit.name, fixtureIds: hit.ids === 'all' || hit.ids === 'guests' ? [] : hit.ids });
    return reply.status(201).send({ hit });
  });

  app.patch<{ Params: { hitId: string }; Body: unknown }>('/api/v1/hits/:hitId', async (request) => {
    requireControllerAccess(request);
    const hitId = request.params.hitId;
    const current = timecode.get();
    const existing = (current.hits ?? []).find((hit) => hit.id === hitId);
    if (!existing) throw new ApiError(404, 'hit_not_found', 'The one-shot effect was not found.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name', 'stackId', 'sourceCueId', 'ids', 'state', 'durationMs', 'retriggerPolicy', 'shortcut', 'notes']);
    const next = validateTimecodeProgram({ ...current, hits: current.hits!.map((hit) => hit.id === hitId ? { ...hit, ...body, updatedAt: new Date().toISOString() } : hit) });
    await timecode.replace(next);
    return { hit: next.hits!.find((hit) => hit.id === hitId) };
  });

  app.delete<{ Params: { hitId: string } }>('/api/v1/hits/:hitId', async (request, reply) => {
    requireControllerAccess(request);
    const hitId = request.params.hitId;
    const hit = (timecode.get().hits ?? []).find((item) => item.id === hitId);
    if (!hit) throw new ApiError(404, 'hit_not_found', 'The one-shot effect was not found.');
    const run = hitPlayback.get(hitId);
    if (run?.timer) clearTimeout(run.timer);
    hitPlayback.delete(hitId);
    await timecode.removeHit(hitId);
    await scenes.pruneStackTimelineEvents((event) => event.type !== 'hit' || event.hitId !== hitId);
    await recordHistory({ action: 'Hit delete', summary: 'Deleted hit ' + hit.name, fixtureIds: hit.ids === 'all' || hit.ids === 'guests' ? [] : hit.ids });
    return reply.status(204).send();
  });

  app.post<{ Params: { hitId: string } }>('/api/v1/hits/:hitId/trigger', async (request) => {
    requireControllerAccess(request);
    const hit = (timecode.get().hits ?? []).find((item) => item.id === request.params.hitId);
    if (!hit) throw new ApiError(404, 'hit_not_found', 'The one-shot effect was not found.');
    const result = await triggerHit(hit);
    await recordHistory({ action: 'Hit trigger', summary: 'Triggered hit ' + hit.name, fixtureIds: hit.ids === 'all' || hit.ids === 'guests' ? [] : hit.ids });
    return result;
  });

  app.get('/api/v1/macros', async (request) => {
    requireControllerAccess(request);
    return { macros: timecode.get().macros ?? [] };
  });

  app.post<{ Body: unknown }>('/api/v1/macros', async (request, reply) => {
    requireControllerAccess(request);
    const current = timecode.get();
    const next = validateTimecodeProgram({ ...current, macros: [...(current.macros ?? []), request.body] });
    const macro = next.macros!.at(-1)!;
    if (current.macros?.some((item) => item.id === macro.id)) throw new ApiError(409, 'macro_already_exists', 'A lighting macro with this ID already exists.');
    await timecode.replace(next);
    await recordHistory({ action: 'Macro create', summary: 'Created macro ' + macro.name, fixtureIds: macro.ids === 'all' || macro.ids === 'guests' ? [] : macro.ids });
    return reply.status(201).send({ macro });
  });

  app.patch<{ Params: { macroId: string }; Body: unknown }>('/api/v1/macros/:macroId', async (request) => {
    requireControllerAccess(request);
    const macroId = request.params.macroId;
    const current = timecode.get();
    const existing = (current.macros ?? []).find((macro) => macro.id === macroId);
    if (!existing) throw new ApiError(404, 'macro_not_found', 'The lighting macro was not found.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name', 'ids', 'state', 'shortcut', 'notes']);
    const next = validateTimecodeProgram({ ...current, macros: current.macros!.map((macro) => macro.id === macroId ? { ...macro, ...body, updatedAt: new Date().toISOString() } : macro) });
    await timecode.replace(next);
    return { macro: next.macros!.find((macro) => macro.id === macroId) };
  });

  app.delete<{ Params: { macroId: string } }>('/api/v1/macros/:macroId', async (request, reply) => {
    requireControllerAccess(request);
    const macroId = request.params.macroId;
    const current = timecode.get();
    const macro = (current.macros ?? []).find((item) => item.id === macroId);
    if (!macro) throw new ApiError(404, 'macro_not_found', 'The lighting macro was not found.');
    await timecode.replace({ ...current, macros: (current.macros ?? []).filter((item) => item.id !== macroId) });
    await recordHistory({ action: 'Macro delete', summary: 'Deleted macro ' + macro.name, fixtureIds: macro.ids === 'all' || macro.ids === 'guests' ? [] : macro.ids });
    return reply.status(204).send();
  });

  app.post<{ Params: { macroId: string } }>('/api/v1/macros/:macroId/trigger', async (request) => {
    requireControllerAccess(request);
    const macro = (timecode.get().macros ?? []).find((item) => item.id === request.params.macroId);
    if (!macro) throw new ApiError(404, 'macro_not_found', 'The lighting macro was not found.');
    const lights = await store.list();
    const targets = macro.ids === 'all' ? lights : macro.ids === 'guests' ? lights.filter((light) => light.guest) : lights.filter((light) => macro.ids.includes(light.id));
    if (!targets.length) throw new ApiError(409, 'macro_empty', 'The macro has no connected fixtures to control.');
    const updated = await updateLights(targets.map((light) => ({ id: light.id, patch: macro.state })));
    await recordHistory({ action: 'Macro trigger', summary: 'Triggered macro ' + macro.name, fixtureIds: targets.map((light) => light.id) });
    return { macro, lights: updated, count: updated.length };
  });

  app.post<{ Body: unknown }>('/api/v1/timecode/events/trigger', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The timecode event');
    rejectKeys(body, ['type', 'eventId', 'cueId', 'stackId', 'chaseId', 'hitId', 'ids', 'state', 'durationMs', 'label']);
    const type = body.type;
    if (type === 'cue') {
      const scene = await scenes.get(validateSceneId(body.cueId));
      if (!scene) throw new ApiError(404, 'cue_not_found', 'The timecode event cue was not found.');
      const lights = await executeCue(scene, 'timecode');
      return { type, scene, lights };
    }
    if (type === 'stack') {
      const stackId = validateCueStackId(body.stackId);
      const stack = (await scenes.listStacks()).find((candidate) => candidate.id === stackId);
      if (!stack) throw new ApiError(404, 'cue_stack_not_found', 'The timecode event cue stack was not found.');
      const firstCueId = stack.timelineEvents?.find((event) => event.cueId)?.cueId ?? stack.cueOrder[0];
      const scene = firstCueId ? await scenes.get(firstCueId) : undefined;
      if (!scene) throw new ApiError(409, 'cue_stack_empty', 'The cue stack has no cues to trigger.');
      return { type, scene, lights: await executeCue(scene, 'timecode') };
    }
    if (type === 'chase') {
      const chase = (timecode.get().chases ?? []).find((item) => item.id === body.chaseId);
      if (!chase) throw new ApiError(404, 'chase_not_found', 'The timecode event chase was not found.');
      await startChase(chase);
      return { type, playback: 'playing' };
    }
    if (type === 'hit') {
      const hit = (timecode.get().hits ?? []).find((item) => item.id === body.hitId);
      if (!hit) throw new ApiError(404, 'hit_not_found', 'The timecode event hit was not found.');
      return { type, ...(await triggerHit(hit)) };
    }
    if (type === 'snapshot') {
      const snapshot = validateBatchLightPatch({ ids: body.ids, state: body.state });
      const lights = await store.list();
      const targets = snapshot.ids === 'all' ? lights : lights.filter((light) => snapshot.ids.includes(light.id));
      const updated = await updateLights(targets.map((light) => ({ id: light.id, patch: snapshot.state })));
      return { type, lights: updated, count: updated.length };
    }
    if (type === 'blackout' || type === 'flash') {
      const eventId = typeof body.eventId === 'string' ? body.eventId.slice(0, 96) : randomUUID();
      const durationMs = body.durationMs === undefined ? (type === 'flash' ? 1_000 : 0) : Number(body.durationMs);
      if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86_400_000) throw new ApiError(400, 'invalid_timecode_event', 'durationMs must be a non-negative duration within one day.');
      const state: LightPatch = type === 'blackout'
        ? { on: false, fadeMs: 0 }
        : { on: true, brightness: 100, color: '#FFFFFF', pattern: 'solid', fadeMs: 0 };
      if (durationMs > 0) await applyTimecodeTransient(`timecode:${eventId}`, state, durationMs);
      else await updateLights((await store.list()).map((light) => ({ id: light.id, patch: state })));
      return { type, active: true, durationMs };
    }
    throw new ApiError(400, 'invalid_timecode_event', 'Choose a cue, stack, chase, hit, blackout, flash, or output snapshot event.');
  });

  app.post<{ Body: unknown }>('/api/v1/timecode/reconstruct', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The timecode reconstruction request');
    rejectKeys(body, ['frame', 'sequenceId', 'localFrame']);
    const frame = Number(body.frame);
    if (!Number.isFinite(frame) || frame < 0) throw new ApiError(400, 'invalid_timecode_position', 'frame must be a non-negative SMPTE frame position.');
    const sequenceId = body.sequenceId === undefined ? undefined : String(body.sequenceId);
    const localFrame = body.localFrame === undefined ? undefined : Number(body.localFrame);
    if (localFrame !== undefined && (!Number.isFinite(localFrame) || localFrame < 0)) throw new ApiError(400, 'invalid_timecode_position', 'localFrame must be a non-negative position within the selected show.');
    const lights = await reconstructTimecodeState(frame, sequenceId, localFrame);
    return { frame, sequenceId, lights };
  });

  app.get('/api/v1/editor/snapshot', async (request) => {
    requireControllerAccess(request);
    return { scenes: await scenes.list(), stacks: await scenes.listStacks(), timecode: timecode.get() };
  });

  app.put<{ Body: unknown }>('/api/v1/editor/snapshot', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The editor snapshot');
    rejectKeys(body, ['scenes', 'stacks', 'timecode']);
    if (!Array.isArray(body.scenes) || !Array.isArray(body.stacks) || !body.timecode) throw new ApiError(400, 'invalid_editor_snapshot', 'The editor snapshot needs scenes, stacks, and timecode data.');
    const imported = validateShowfile({
      format: SHOWFILE_FORMAT,
      version: 1,
      fixtures: [],
      dmxProfiles: [],
      cues: body.scenes.map((scene) => {
        const cue = asRecord(scene, 'editor snapshot cue');
        return {
          id: cue.id, name: cue.name, label: cue.label, notes: cue.notes, stackId: cue.stackId, ids: cue.ids, state: cue.state,
          attributeTimings: cue.attributeTimings, delayMs: cue.delayMs, fadeOutMs: cue.fadeOutMs, followCueId: cue.followCueId, followDelayMs: cue.followDelayMs,
          scaleEffect: cue.scaleEffect, effectDirection: cue.effectDirection,
        };
      }),
      cueStacks: body.stacks,
      timecode: body.timecode,
      settings: { seatSections: ['Left', 'Center', 'Right'], virtualSubsectionsEnabled: false, virtualSubsectionsCount: 3, fixtureSortMode: 'id', fixtureOrder: [] },
    });
    const previousScenes = await scenes.list();
    const previousStacks = await scenes.listStacks();
    const previousTimecode = timecode.get();
    try {
      await scenes.replaceAll(imported.scenes, imported.stacks);
      await timecode.replace(imported.timecode);
    } catch (error) {
      await scenes.replaceAll(previousScenes, previousStacks).catch(() => undefined);
      await timecode.replace(previousTimecode).catch(() => undefined);
      throw error;
    }
    activeScalableCueId = null;
    await scenes.setActiveScalableCue(undefined);
    return { scenes: imported.scenes, stacks: imported.stacks, timecode: imported.timecode };
  });

  app.get<{ Params: { showId: string } }>('/api/v1/shows/:showId/export', async (request, reply) => {
    requireControllerAccess(request);
    const program = timecode.get();
    const sequence = program.sequences.find((show) => show.id === request.params.showId);
    if (!sequence) throw new ApiError(404, 'show_not_found', 'The requested show timeline was not found.');
    const allScenes = await scenes.list();
    const allStacks = await scenes.listStacks();
    const sceneById = new Map(allScenes.map((scene) => [scene.id, scene]));
    const stackById = new Map(allStacks.map((stack) => [stack.id, stack]));
    const cueIds = new Set(sequence.events.filter((event) => event.type === undefined || event.type === 'cue').map((event) => event.cueId).filter((id): id is string => Boolean(id)));
    const stackIds = new Set([...(sequence.stackIds ?? []), ...sequence.events.filter((event) => event.type === 'stack').map((event) => event.stackId!).filter(Boolean)]);
    for (const cueId of cueIds) {
      const cue = sceneById.get(cueId);
      if (cue) stackIds.add(cue.stackId);
    }
    const chaseIds = new Set(sequence.events.filter((event) => event.type === 'chase').map((event) => event.chaseId!).filter(Boolean));
    const hitIds = new Set(sequence.events.filter((event) => event.type === 'hit').map((event) => event.hitId!).filter(Boolean));
    let changed = true;
    while (changed) {
      changed = false;
      for (const stackId of [...stackIds]) {
        const stack = stackById.get(stackId);
        if (!stack) continue;
        for (const cueId of stack.cueOrder) if (!cueIds.has(cueId)) { cueIds.add(cueId); changed = true; }
        for (const event of stack.timelineEvents ?? []) {
          if ((event.type === undefined || event.type === 'cue') && event.cueId && !cueIds.has(event.cueId)) { cueIds.add(event.cueId); changed = true; }
          if (event.type === 'stack' && event.stackId && !stackIds.has(event.stackId)) { stackIds.add(event.stackId); changed = true; }
          if (event.type === 'chase' && event.chaseId && !chaseIds.has(event.chaseId)) { chaseIds.add(event.chaseId); changed = true; }
          if (event.type === 'hit' && event.hitId && !hitIds.has(event.hitId)) { hitIds.add(event.hitId); changed = true; }
        }
        if (stack.followStackId && !stackIds.has(stack.followStackId)) { stackIds.add(stack.followStackId); changed = true; }
      }
      for (const cueId of [...cueIds]) {
        const cue = sceneById.get(cueId);
        if (cue?.followCueId && !cueIds.has(cue.followCueId)) { cueIds.add(cue.followCueId); changed = true; }
        if (cue && !stackIds.has(cue.stackId)) { stackIds.add(cue.stackId); changed = true; }
      }
    }
    const referencedStacks = allStacks.filter((stack) => stackIds.has(stack.id));
    const stackEvents = referencedStacks.flatMap((stack) => stack.timelineEvents ?? []);
    for (const event of stackEvents) {
      if (event.type === 'chase' && event.chaseId) chaseIds.add(event.chaseId);
      if (event.type === 'hit' && event.hitId) hitIds.add(event.hitId);
    }
    const macroNames = new Set([...sequence.events, ...stackEvents]
      .filter((event) => event.type === 'snapshot' && event.label?.startsWith('Macro · '))
      .map((event) => event.label!.slice('Macro · '.length)));
    const showPackage = {
      format: 'webglow.show',
      version: 1,
      exportedAt: new Date().toISOString(),
      cues: allScenes.filter((cue) => cueIds.has(cue.id)).map(({ id, name, label, notes, stackId, ids, state, attributeTimings, delayMs, fadeOutMs, followCueId, followDelayMs, scaleEffect, effectDirection }) => ({
        id, name, stackId, ids, state,
        ...(label === undefined ? {} : { label }), ...(notes === undefined ? {} : { notes }),
        ...(attributeTimings === undefined ? {} : { attributeTimings }), ...(delayMs === undefined ? {} : { delayMs }),
        ...(fadeOutMs === undefined ? {} : { fadeOutMs }), ...(followCueId === undefined ? {} : { followCueId }),
        ...(followDelayMs === undefined ? {} : { followDelayMs }), ...(scaleEffect === undefined ? {} : { scaleEffect }),
        ...(effectDirection === undefined ? {} : { effectDirection }),
      })),
      cueStacks: referencedStacks.map(({ id, name, cueOrder, timelineEvents, timelineDurationMs, loop, loopCount, followStackId }) => ({
        id, name, cueOrder: cueOrder.filter((cueId) => cueIds.has(cueId)),
        ...(timelineEvents === undefined ? {} : { timelineEvents }), ...(timelineDurationMs === undefined ? {} : { timelineDurationMs }),
        ...(loop === undefined ? {} : { loop }), ...(loopCount === undefined ? {} : { loopCount }), ...(followStackId === undefined ? {} : { followStackId }),
      })),
      timecode: {
        ...program,
        sequences: [sequence],
        segments: program.segments.filter((segment) => segment.sequenceId === sequence.id),
        markers: [],
        templates: [],
        chases: (program.chases ?? []).filter((chase) => chaseIds.has(chase.id)),
        hits: (program.hits ?? []).filter((hit) => hitIds.has(hit.id) || Boolean(hit.sourceCueId && cueIds.has(hit.sourceCueId))),
        macros: (program.macros ?? []).filter((macro) => macroNames.has(macro.name)),
      },
    };
    return reply.type('application/json').header('Content-Disposition', `attachment; filename="webglow-${sequence.name.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-') || 'show'}.wgshow"`).send(showPackage);
  });

  app.post<{ Body: unknown }>('/api/v1/shows/import', async (request) => {
    requireControllerAccess(request);
    const imported = validateShowPackage(request.body);
    const importedShow = imported.timecode.sequences[0];
    const previousTimecode = timecode.get();
    const addedCueIds: string[] = [];
    const addedStackIds: string[] = [];
    const cueMap = new Map<string, string>();
    const stackMap = new Map<string, string>();
    const chaseMap = new Map((imported.timecode.chases ?? []).map((chase) => [chase.id, 'chase-' + randomUUID().slice(0, 8)]));
    const hitMap = new Map((imported.timecode.hits ?? []).map((hit) => [hit.id, 'hit-' + randomUUID().slice(0, 8)]));
    const macroMap = new Map((imported.timecode.macros ?? []).map((macro) => [macro.id, 'macro-' + randomUUID().slice(0, 8)]));
    const availableCueIds = new Set((await scenes.list()).map((scene) => scene.id));
    const usedStackNames = new Set((await scenes.listStacks()).map((stack) => stack.name.toLocaleLowerCase()));
    let nextCueNumber = 1;
    const uniqueStackName = (name: string) => {
      let candidate = name;
      let suffix = 2;
      while (usedStackNames.has(candidate.toLocaleLowerCase())) candidate = `${name} (${suffix++})`;
      usedStackNames.add(candidate.toLocaleLowerCase());
      return candidate;
    };
    try {
      for (const stack of imported.stacks) {
        const created = await scenes.createStack(uniqueStackName(stack.id === 'main' ? `${importedShow.name} · ${stack.name}` : stack.name));
        addedStackIds.push(created.id);
        stackMap.set(stack.id, created.id);
      }
      for (const cue of imported.scenes) {
        while (availableCueIds.has(String(nextCueNumber)) && nextCueNumber <= 999) nextCueNumber += 1;
        if (nextCueNumber > 999) throw new ApiError(409, 'cue_numbers_full', 'No free cue numbers remain for the imported show.');
        const id = String(nextCueNumber++);
        availableCueIds.add(id);
        cueMap.set(cue.id, id);
      }
      for (const cue of imported.scenes) {
        const id = cueMap.get(cue.id)!;
        const stackId = stackMap.get(cue.stackId);
        if (!stackId) throw new ApiError(400, 'invalid_show', `Cue ${cue.id} references a stack missing from the package.`);
        await scenes.create({
          id,
          name: cue.name,
          ...(cue.label === undefined ? {} : { label: cue.label }),
          ...(cue.notes === undefined ? {} : { notes: cue.notes }),
          stackId,
          ids: cue.ids,
          state: cue.state,
          ...(cue.attributeTimings === undefined ? {} : { attributeTimings: cue.attributeTimings }),
          ...(cue.delayMs === undefined ? {} : { delayMs: cue.delayMs }),
          ...(cue.fadeOutMs === undefined ? {} : { fadeOutMs: cue.fadeOutMs }),
          ...(cue.followCueId === undefined ? {} : { followCueId: cueMap.get(cue.followCueId) ?? cue.followCueId }),
          ...(cue.followDelayMs === undefined ? {} : { followDelayMs: cue.followDelayMs }),
          ...(cue.scaleEffect === undefined ? {} : { scaleEffect: cue.scaleEffect }),
          ...(cue.effectDirection === undefined ? {} : { effectDirection: cue.effectDirection }),
        });
        addedCueIds.push(id);
      }
      for (const stack of imported.stacks) {
        const mappedStackId = stackMap.get(stack.id)!;
        const cueOrder = stack.cueOrder.map((cueId) => cueMap.get(cueId)).filter((cueId): cueId is string => Boolean(cueId));
        await scenes.reorderCues(mappedStackId, cueOrder);
        await scenes.updateStack(mappedStackId, {
          ...(stack.timelineEvents ? { timelineEvents: stack.timelineEvents.map((event) => ({
            ...event,
            ...(event.cueId ? { cueId: cueMap.get(event.cueId) ?? event.cueId } : {}),
            ...(event.stackId ? { stackId: stackMap.get(event.stackId) ?? event.stackId } : {}),
            ...(event.chaseId ? { chaseId: chaseMap.get(event.chaseId) ?? event.chaseId } : {}),
            ...(event.hitId ? { hitId: hitMap.get(event.hitId) ?? event.hitId } : {}),
          })) } : {}),
          ...(stack.timelineDurationMs === undefined ? {} : { timelineDurationMs: stack.timelineDurationMs }),
          ...(stack.loop === undefined ? {} : { loop: stack.loop }),
          ...(stack.loopCount === undefined ? {} : { loopCount: stack.loopCount }),
          ...(stack.followStackId ? { followStackId: stackMap.get(stack.followStackId) ?? stack.followStackId } : {}),
        });
      }
      const oldRate = getRateInfo(imported.timecode.frameRate).actual;
      const newRate = getRateInfo(previousTimecode.frameRate).actual;
      const convertPosition = (frame: number, timeMs?: number) => {
        const milliseconds = timeMs ?? frame * 1_000 / oldRate;
        return { frame: milliseconds * newRate / 1_000, timeMs: milliseconds };
      };
      const remapEvent = (event: (typeof importedShow.events)[number]) => ({
        ...event,
        ...convertPosition(event.frame, event.timeMs),
        id: randomUUID(),
        ...(event.cueId ? { cueId: cueMap.get(event.cueId) ?? event.cueId } : {}),
        ...(event.stackId ? { stackId: stackMap.get(event.stackId) ?? event.stackId } : {}),
        ...(event.chaseId ? { chaseId: chaseMap.get(event.chaseId) ?? event.chaseId } : {}),
        ...(event.hitId ? { hitId: hitMap.get(event.hitId) ?? event.hitId } : {}),
      });
      const showId = randomUUID();
      const sequence = {
        ...importedShow,
        id: showId,
        stackIds: (importedShow.stackIds ?? []).map((id) => stackMap.get(id) ?? id),
        ...(importedShow.markers ? { markers: importedShow.markers.map((marker) => ({ ...marker, id: randomUUID(), ...convertPosition(marker.frame, marker.timeMs) })) } : {}),
        events: importedShow.events.map(remapEvent),
      };
      const segments = imported.timecode.segments.map((segment) => ({
        ...segment,
        id: randomUUID(),
        sequenceId: showId,
        startFrame: convertPosition(segment.startFrame, segment.startMs).frame,
        startMs: convertPosition(segment.startFrame, segment.startMs).timeMs,
        ...(segment.endFrame === undefined ? {} : { endFrame: convertPosition(segment.endFrame, segment.endMs).frame }),
        ...(segment.endMs === undefined ? {} : { endMs: segment.endMs }),
      }));
      const chases = [...(previousTimecode.chases ?? []), ...(imported.timecode.chases ?? []).map((chase) => ({ ...chase, id: chaseMap.get(chase.id)!, updatedAt: new Date().toISOString() }))];
      const hits = [...(previousTimecode.hits ?? []), ...(imported.timecode.hits ?? []).map((hit) => ({
        ...hit,
        id: hitMap.get(hit.id)!,
        ...(hit.stackId ? { stackId: stackMap.get(hit.stackId) ?? hit.stackId } : {}),
        ...(hit.sourceCueId ? { sourceCueId: cueMap.get(hit.sourceCueId) ?? hit.sourceCueId } : {}),
        updatedAt: new Date().toISOString(),
      }))];
      const macros = [...(previousTimecode.macros ?? []), ...(imported.timecode.macros ?? []).map((macro) => ({
        ...macro,
        id: macroMap.get(macro.id)!,
        updatedAt: new Date().toISOString(),
      }))];
      const program = validateTimecodeProgram({
        ...previousTimecode,
        sequences: [...previousTimecode.sequences, sequence],
        segments: [...previousTimecode.segments, ...segments],
        chases,
        hits,
        macros,
      });
      await timecode.replace(program);
      await recordHistory({ action: 'Show import', summary: 'Imported show ' + importedShow.name, fixtureIds: [] });
      return { showId, name: importedShow.name, cues: addedCueIds.length, cueStacks: addedStackIds.length, placements: segments.length };
    } catch (error) {
      for (const id of addedCueIds) await scenes.remove(id).catch(() => undefined);
      for (const id of addedStackIds) await scenes.removeStack(id).catch(() => undefined);
      await timecode.replace(previousTimecode).catch(() => undefined);
      throw error;
    }
  });

  app.get('/api/v1/showfile', async (request, reply) => {
    requireControllerAccess(request);
    const query = new URL(request.raw.url ?? '/api/v1/showfile', 'http://webglow.local').searchParams;
    const includeMedia = query.get('includeMedia') === 'true';
    const fixtures = (await store.list()).filter((light) => !light.guest);
    const cueScenes = await scenes.list();
    const showfile = {
      format: SHOWFILE_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      fixtures: fixtures.map(({ id, name, fixtureNumber, kind, wled, dmx, state }) => ({
        id, name, ...(fixtureNumber === undefined ? {} : { fixtureNumber }), kind,
        ...(wled ? { wled } : {}),
        ...(dmx ? { dmx } : {}),
        state: {
          on: state.on,
          brightness: state.brightness,
          color: state.color,
          ...(state.colors ? { colors: state.colors } : {}),
          ...(state.colorTransition ? { colorTransition: state.colorTransition } : {}),
          ...(state.colorTransitions ? { colorTransitions: state.colorTransitions } : {}),
          ...(state.colorStepMs === undefined ? {} : { colorStepMs: state.colorStepMs }),
          pattern: state.pattern,
          speed: state.speed,
          fadeMs: state.fadeMs,
          phaseOffset: state.phaseOffset,
          ...(state.mediaUrl ? { mediaUrl: state.mediaUrl } : {}),
          ...(state.mediaKind ? { mediaKind: state.mediaKind } : {}),
          ...(state.mediaOpacity === undefined ? {} : { mediaOpacity: state.mediaOpacity }),
          ...(state.layers?.length ? { layers: state.layers } : {}),
        },
      })),
      dmxProfiles: dmxProfiles.listCustom(),
      cues: cueScenes.map(({ id, name, label, notes, stackId, ids, state, attributeTimings, delayMs, fadeOutMs, followCueId, followDelayMs, scaleEffect, effectDirection }) => ({
        id, name, stackId, ids, state,
        ...(label === undefined ? {} : { label }),
        ...(notes === undefined ? {} : { notes }),
        ...(attributeTimings === undefined ? {} : { attributeTimings }),
        ...(delayMs === undefined ? {} : { delayMs }),
        ...(fadeOutMs === undefined ? {} : { fadeOutMs }),
        ...(followCueId === undefined ? {} : { followCueId }),
        ...(followDelayMs === undefined ? {} : { followDelayMs }),
        ...(scaleEffect === undefined ? {} : { scaleEffect }),
        ...(effectDirection === undefined ? {} : { effectDirection }),
      })),
      cueStacks: (await scenes.listStacks()).map(({ id, name, cueOrder, timelineEvents, timelineDurationMs, loop, loopCount, followStackId }) => ({
        id, name, cueOrder,
        ...(timelineEvents === undefined ? {} : { timelineEvents }),
        ...(timelineDurationMs === undefined ? {} : { timelineDurationMs }),
        ...(loop === undefined ? {} : { loop }),
        ...(loopCount === undefined ? {} : { loopCount }),
        ...(followStackId === undefined ? {} : { followStackId }),
      })),
      timecode: timecode.get(),
      settings: (({ seatSections, virtualSubsectionsEnabled, virtualSubsectionsCount, fixtureSortMode, fixtureOrder }) => ({
        seatSections,
        virtualSubsectionsEnabled,
        virtualSubsectionsCount,
        fixtureSortMode,
        fixtureOrder: fixtureOrder.filter((id) => fixtures.some((light) => light.id === id)),
      }))(settings.getPublicSettings()),
    };
    if (includeMedia) {
      const referencedIds = new Set<string>();
      for (const light of fixtures) {
        const id = light.state.mediaUrl?.match(/^\/media\/([0-9a-f-]{36}\.(?:jpg|png|webp|gif|mp4|webm))$/i)?.[1];
        if (id) referencedIds.add(id);
      }
      for (const scene of cueScenes) {
        const id = scene.state.mediaUrl?.match(/^\/media\/([0-9a-f-]{36}\.(?:jpg|png|webp|gif|mp4|webm))$/i)?.[1];
        if (id) referencedIds.add(id);
      }
      let bundledBytes = 0;
      const media = [] as Array<{ id: string; contentType: string; dataBase64: string }>;
      for (const id of referencedIds) {
        const contentType = mediaContentType(id);
        if (!contentType) continue;
        let info;
        try { info = await stat(join(config.mediaDirectory, id)); } catch { continue; }
        if (!info.isFile()) continue;
        bundledBytes += info.size;
        if (bundledBytes > SHOWFILE_MAX_MEDIA_BYTES) {
          throw new ApiError(413, 'showfile_media_too_large', 'Referenced media exceeds the 200 MB showfile bundle limit. Export without media or reduce the media used by this show.');
        }
        media.push({ id, contentType, dataBase64: (await readFile(join(config.mediaDirectory, id))).toString('base64') });
      }
      Object.assign(showfile, { media });
    }
    return reply.type('application/json').header('Content-Disposition', 'attachment; filename="webglow-showfile.wgshow"').send(showfile);
  });

  app.put('/api/v1/showfile', { bodyLimit: 280 * 1024 * 1024 }, async (request) => {
    requireControllerAccess(request);
    const imported = validateShowfile(request.body);
    const guestIds = new Set((await store.list()).filter((light) => light.guest).map((light) => light.id));
    if (imported.fixtures.some((light) => guestIds.has(light.id))) {
      throw new ApiError(409, 'fixture_id_conflicts_with_guest', 'A showfile fixture ID conflicts with a currently registered guest light.');
    }
    for (const asset of imported.media) {
      const destination = join(config.mediaDirectory, asset.id);
      const temporary = destination + '.' + process.pid + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, asset.bytes, { flag: 'wx' });
        await rename(temporary, destination);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
    }

    const mediaEntries = await readdir(config.mediaDirectory, { withFileTypes: true });
    const availableMedia = new Set(mediaEntries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    const unavailableMedia = new Set<string>();
    const resolveMediaUrl = (url: string | null | undefined): string | undefined => {
      if (!url) return undefined;
      const id = url.match(/^\/media\/([0-9a-f-]{36}\.(?:jpg|png|webp|gif|mp4|webm))$/i)?.[1];
      if (!id || !availableMedia.has(id)) {
        if (id) unavailableMedia.add(id);
        return undefined;
      }
      return '/media/' + encodeURIComponent(id);
    };
    const fixtures = imported.fixtures.map((light) => {
      const mediaUrl = resolveMediaUrl(light.state.mediaUrl);
      return {
        ...light,
        state: {
          ...light.state,
          ...(mediaUrl ? { mediaUrl } : { mediaUrl: undefined, mediaKind: undefined, mediaStartedAt: undefined }),
        },
      };
    });
    const importedScenes = imported.scenes.map((scene) => {
      const mediaUrl = resolveMediaUrl(scene.state.mediaUrl);
      return {
        ...scene,
        state: {
          ...scene.state,
          ...(mediaUrl ? { mediaUrl } : { mediaUrl: null, mediaKind: null }),
        },
      };
    });

    const previousFixtures = (await store.list()).filter((light) => !light.guest);
    const previousScenes = await scenes.list();
    const previousStacks = await scenes.listStacks();
    const previousTimecode = timecode.get();
    const previousSettings = settings.getPublicSettings();
    const previousDmxProfiles = dmxProfiles.listCustom();
    const applyImport = async (): Promise<void> => {
      const results = await Promise.allSettled([
        store.replaceConfiguredLights(fixtures),
        scenes.replaceAll(importedScenes, imported.stacks),
        timecode.replace(imported.timecode),
        settings.updatePublicSettings(imported.settings),
        dmxProfiles.replaceCustom(imported.dmxProfiles),
      ]);
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) throw failed.reason;
    };
    try {
      await applyImport();
    } catch (error) {
      await Promise.allSettled([
        store.replaceConfiguredLights(previousFixtures),
        scenes.replaceAll(previousScenes, previousStacks),
        timecode.replace(previousTimecode),
        settings.updatePublicSettings({
          seatSections: previousSettings.seatSections,
          virtualSubsectionsEnabled: previousSettings.virtualSubsectionsEnabled,
          virtualSubsectionsCount: previousSettings.virtualSubsectionsCount,
          fixtureSortMode: previousSettings.fixtureSortMode,
          fixtureOrder: previousSettings.fixtureOrder,
        }),
        dmxProfiles.replaceCustom(previousDmxProfiles),
      ]);
      throw error;
    }

    activeScalableCueId = null;
    historyBaseline = new Map((await store.list()).map((light) => [light.id, historyLightState(light)]));
    undoTransitions.length = 0;
    redoTransitions.length = 0;
    const timestamp = Date.now();
    const wledResults = await Promise.allSettled(fixtures.filter((light) => light.kind === 'wled').map((light) => wled.apply(light, timestamp)));
    const wledFailures = wledResults.filter((result) => result.status === 'rejected').length;
    const dmxResults = await Promise.allSettled([dmxOutput.apply(fixtures, dmxProfiles.list())]);
    const dmxFailures = dmxResults.filter((result) => result.status === 'rejected').length;
    await recordHistory({ action: 'Showfile load', summary: 'Loaded showfile with ' + importedScenes.length + ' cues', fixtureIds: fixtures.map((light) => light.id) });
    return {
      loaded: true,
      fixtures: fixtures.length,
      cues: importedScenes.length,
      cueStacks: imported.stacks.length,
      timelines: imported.timecode.sequences.length,
      media: imported.media.length,
      missingMedia: unavailableMedia.size,
      wledFailures,
      dmxFailures,
    };
  });

  app.get('/api/v1/guests', async (request) => {
    requireControllerAccess(request);
    return guestSnapshot(request);
  });

  app.get('/api/v1/media', async (request) => {
    requireControllerAccess(request);
    const entries = await readdir(config.mediaDirectory, { withFileTypes: true });
    const assets = await Promise.all(entries.filter((entry) => entry.isFile() && Object.hasOwn(MEDIA_CONTENT_TYPES, extname(entry.name).toLowerCase())).map(async (entry) => {
      const info = await stat(join(config.mediaDirectory, entry.name));
      return {
        id: entry.name,
        url: '/media/' + encodeURIComponent(entry.name),
        kind: MEDIA_TYPES[MEDIA_CONTENT_TYPES[extname(entry.name).toLowerCase()]].kind,
        sizeBytes: info.size,
        updatedAt: info.mtime.toISOString(),
      };
    }));
    return { assets: assets.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) };
  });

  app.post('/api/v1/media', { bodyLimit: 42 * 1024 * 1024 }, async (request, reply) => {
    requireControllerAccess(request);
    const upload = await request.file();
    if (!upload) throw new ApiError(400, 'media_file_required', 'Choose one image, GIF, MP4, or WebM file to upload.');
    const type = MEDIA_TYPES[upload.mimetype.toLowerCase()];
    if (!type) {
      upload.file.resume();
      throw new ApiError(415, 'unsupported_media_type', 'Supported media: JPEG, PNG, WebP, GIF, MP4, and WebM.');
    }
    const id = randomUUID() + type.extension;
    const destination = join(config.mediaDirectory, id);
    try { await pipeline(upload.file, createWriteStream(destination, { flags: 'wx' })); } catch (error) {
      await unlink(destination).catch(() => undefined);
      throw error;
    }
    if (upload.file.truncated) {
      await unlink(destination).catch(() => undefined);
      throw new ApiError(413, 'media_too_large', 'Media files must be 40 MB or smaller.');
    }
    const info = await stat(destination);
    await recordHistory({ action: 'Media upload', summary: 'Uploaded ' + upload.filename, fixtureIds: [], detail: Math.round(info.size / 1024) + ' KB' });
    return reply.status(201).send({
      asset: { id, url: '/media/' + encodeURIComponent(id), kind: type.kind, sizeBytes: info.size, updatedAt: info.mtime.toISOString() },
    });
  });

  app.delete<{ Params: { assetId: string } }>('/api/v1/media/:assetId', async (request, reply) => {
    requireControllerAccess(request);
    const id = request.params.assetId;
    if (!/^[0-9a-f-]{36}\.(jpg|png|webp|gif|mp4|webm)$/i.test(id)) {
      throw new ApiError(400, 'invalid_media_id', 'The media ID is invalid.');
    }
    try { await stat(join(config.mediaDirectory, id)); } catch {
      throw new ApiError(404, 'media_not_found', 'The requested media file does not exist.');
    }
    const assetUrl = '/media/' + encodeURIComponent(id);
    const affected = (await store.list()).filter((light) => light.kind === 'display' && light.state.mediaUrl === assetUrl);
    if (affected.length) await updateLights(affected.map((light) => ({ id: light.id, patch: { mediaUrl: null, mediaKind: null } })));
    const cuesUpdated = await scenes.clearMedia(assetUrl);
    await unlink(join(config.mediaDirectory, id));
    await recordHistory({ action: 'Media delete', summary: 'Deleted media ' + id, fixtureIds: affected.map((light) => light.id), detail: cuesUpdated ? 'Cleared from ' + cuesUpdated + ' cue(s)' : undefined });
    return reply.status(204).send();
  });

  app.get<{ Params: { assetId: string } }>('/media/:assetId', async (request, reply) => {
    const id = request.params.assetId;
    const extension = extname(id).toLowerCase();
    if (!/^[0-9a-f-]{36}\.(jpg|png|webp|gif|mp4|webm)$/i.test(id) || !MEDIA_CONTENT_TYPES[extension]) {
      throw new ApiError(404, 'media_not_found', 'The requested media file does not exist.');
    }
    let info;
    try { info = await stat(join(config.mediaDirectory, id)); } catch {
      throw new ApiError(404, 'media_not_found', 'The requested media file does not exist.');
    }
    const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    const mediaStream = (start?: number, end?: number) => {
      const stream = createReadStream(join(config.mediaDirectory, id), { ...(start === undefined ? {} : { start }), ...(end === undefined ? {} : { end }) });
      stream.on('data', (chunk: Buffer) => metrics.recordResponse(chunk.length));
      return stream;
    };
    if (range && (range[1] || range[2])) {
      const suffix = Number(range[2]);
      const start = range[1] ? Number(range[1]) : Math.max(0, info.size - suffix);
      const end = Math.min(info.size - 1, range[2] ? Number(range[2]) : info.size - 1);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !range[1] && suffix <= 0 || start >= info.size || start > end) {
        return reply.status(416).header('Content-Range', 'bytes */' + info.size).send();
      }
      return reply.status(206).header('Accept-Ranges', 'bytes').header('Content-Range', 'bytes ' + start + '-' + end + '/' + info.size)
        .header('Content-Length', String(end - start + 1)).header('Cache-Control', 'public, max-age=31536000, immutable')
        .header('X-Content-Type-Options', 'nosniff').type(MEDIA_CONTENT_TYPES[extension]).send(mediaStream(start, end));
    }
    return reply.header('Accept-Ranges', 'bytes').header('Content-Length', String(info.size))
      .header('Cache-Control', 'public, max-age=31536000, immutable').header('X-Content-Type-Options', 'nosniff')
      .type(MEDIA_CONTENT_TYPES[extension]).send(mediaStream());
  });

  app.get('/api/v1/guest-registration', async () => ({
    enabled: settings.getPublicSettings().guestRegistrationEnabled,
    seatSections: settings.getPublicSettings().seatSections,
  }));

  app.get('/api/v1/guest-registration/qr', async (request, reply) => {
    requireControllerAccess(request);
    if (!settings.getPublicSettings().guestRegistrationEnabled) {
      throw new ApiError(409, 'guest_registration_disabled', 'Enable guest registration before sharing a QR code.');
    }
    const svg = await QRCode.toString(guestJoinUrl(request), { type: 'svg', width: 360, margin: 1, color: { dark: '#000000ff', light: '#00000000' } });
    return reply.header('Cache-Control', 'no-store').type('image/svg+xml').send(svg);
  });

  app.get('/api/v1/application-url/qr', async (request, reply) => {
    requireControllerAccess(request);
    const svg = await QRCode.toString(publicBaseUrl(request), { type: 'svg', width: 480, margin: 2, color: { dark: '#000000ff', light: '#00000000' } });
    return reply.header('Cache-Control', 'no-store').header('Content-Disposition', 'inline; filename="webglow-application-url.svg"')
      .type('image/svg+xml').send(svg);
  });

  app.post<{ Body: unknown }>('/api/v1/guest-registration', async (request, reply) => {
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name', 'section', 'keepAwake', 'resumeToken']);
    if (body.keepAwake !== undefined && typeof body.keepAwake !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'keepAwake must be a boolean.', { field: 'keepAwake' });
    }
    if (body.resumeToken !== undefined && (typeof body.resumeToken !== 'string' || !/^[a-f0-9]{64}$/i.test(body.resumeToken))) {
      throw new ApiError(400, 'invalid_request', 'resumeToken is invalid.', { field: 'resumeToken' });
    }

    // A returning guest can reconnect during the configured grace period even
    // if the operator has since closed registration for new devices.
    if (typeof body.resumeToken === 'string') {
      const candidate = (await store.list()).find((light) => light.guest && guestHasSession(light, body.resumeToken as string));
      if (candidate?.guest) {
        const lastSeen = Date.parse(candidate.guest.lastSeenAt ?? candidate.guest.registeredAt);
        const graceMs = settings.getPublicSettings().guestRememberHours * 60 * 60_000;
        if (Number.isFinite(lastSeen) && Date.now() - lastSeen <= graceMs) {
          const light = await store.touchGuest(candidate.id, Date.now(), true) ?? candidate;
          return reply.send({ light: publicGuestLight(light), displayPath: displayPath(light.id), resumed: true });
        }
      }
      throw new ApiError(410, 'guest_session_expired', 'This device can no longer resume its previous light. Please register again.');
    }

    if (!settings.getPublicSettings().guestRegistrationEnabled) {
      throw new ApiError(403, 'guest_registration_disabled', 'Guest registration is not currently enabled.');
    }
    noteGuestRegistration(request);
    const displayName = validateName(body.name);
    const seatSections = settings.getPublicSettings().seatSections;
    const section = typeof body.section === 'string' && seatSections.includes(body.section) ? body.section : seatSections[0];
    const guestSessionToken = randomBytes(32).toString('hex');
    const light = await store.create({
      id: 'guest-' + randomUUID().slice(0, 8),
      name: displayName,
      kind: 'display',
      guest: { displayName, registeredAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), section, keepAwake: body.keepAwake !== false, sessionTokenHash: guestSessionHash(guestSessionToken) },
    });
    await recordHistory({ action: 'Guest join', summary: displayName + ' registered a light', fixtureIds: [light.id] });
    await applyActiveScalableCue().catch((error: unknown) => app.log.warn({ err: error }, 'Guest registration succeeded but the active scalable cue could not be refreshed.'));
    return reply.status(201).send({ light: publicGuestLight((await store.get(light.id)) ?? light), displayPath: displayPath(light.id), guestSessionToken });
  });

  app.post<{ Body: unknown }>('/api/v1/guest-registration/leave', async (request, reply) => {
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['resumeToken']);
    if (typeof body.resumeToken !== 'string' || !/^[a-f0-9]{64}$/i.test(body.resumeToken)) {
      throw new ApiError(400, 'invalid_request', 'A valid guest session is required.');
    }
    const guest = (await store.list()).find((light) => light.guest && guestHasSession(light, body.resumeToken as string));
    if (!guest) return reply.status(204).send();
    await store.remove(guest.id);
    await scenes.removeFixture(guest.id);
    await settings.removeFixtureFromGroups(guest.id);
    await applyActiveScalableCue().catch((error: unknown) => app.log.warn({ err: error }, 'Guest left, but the active scalable cue could not be refreshed.'));
    await recordHistory({ action: 'Guest leave', summary: (guest.guest?.displayName ?? guest.name) + ' left the audience lights', fixtureIds: [guest.id] });
    return reply.status(204).send();
  });

  app.get('/api/v1/dmx/status', async (request) => {
    requireControllerAccess(request);
    const status = await dmxOutput.status();
    const fixtures = (await store.list()).filter((light) => light.kind === 'dmx');
    return { ...status, patchedFixtures: fixtures.length, channelCount: 512 };
  });

  app.get('/api/v1/dmx/profiles', async (request) => {
    requireControllerAccess(request);
    return { profiles: dmxProfiles.list() };
  });

  app.patch<{ Params: { lightId: string }; Body: unknown }>('/api/v1/lights/:lightId/dmx-patch', async (request) => {
    requireControllerAccess(request);
    const id = validateLightId(request.params.lightId);
    const current = await store.get(id);
    if (!current) throw new ApiError(404, 'light_not_found', `No light exists with ID "${id}".`);
    if (current.kind !== 'dmx') throw new ApiError(409, 'not_a_dmx_fixture', 'Only DMX fixtures can be patched to the universe.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['profileId', 'startAddress']);
    const dmx = validateDmxFixtureConfig(body);
    const existing = await store.list();
    validateDmxPatch(existing.map((light) => light.id === id ? { ...light, dmx } : light), dmxProfiles.list());
    const light = await store.updateDmxPatch(id, dmx);
    if (!light) throw new ApiError(404, 'light_not_found', `No light exists with ID "${id}".`);
    const outputWarning = await dmxOutput.apply(await store.list(), dmxProfiles.list()).then(() => {
      lastDmxOutputWarning = undefined;
      return undefined;
    }, (error: unknown) => logOptionalDmxFailure(error, 'DMX patch saved but the optional uDMX output did not refresh.'));
    await recordHistory({ action: 'DMX patch', summary: 'Repatched ' + light.name + ' to address ' + dmx.startAddress, fixtureIds: [id] });
    return { light, ...(outputWarning ? { outputWarning } : {}) };
  });

  app.post<{ Body: unknown }>('/api/v1/dmx/profiles', async (request, reply) => {
    requireControllerAccess(request);
    return reply.status(201).send({ profile: await dmxProfiles.create(request.body) });
  });

  app.patch<{ Params: { profileId: string }; Body: unknown }>('/api/v1/dmx/profiles/:profileId', async (request) => {
    requireControllerAccess(request);
    const profileId = request.params.profileId;
    const body = asRecord(request.body, 'The request body');
    const updated = validateDmxFixtureProfile({ ...body, id: profileId }, { allowId: true });
    const candidateProfiles = dmxProfiles.list().map((profile) => profile.id === profileId ? updated : profile);
    validateDmxPatch(await store.list(), candidateProfiles);
    const profile = await dmxProfiles.update(profileId, updated);
    const outputWarning = await dmxOutput.apply(await store.list(), dmxProfiles.list()).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : 'The DMX output could not be refreshed.');
    return { profile, ...(outputWarning ? { outputWarning } : {}) };
  });

  app.delete<{ Params: { profileId: string } }>('/api/v1/dmx/profiles/:profileId', async (request, reply) => {
    requireControllerAccess(request);
    const profileId = request.params.profileId;
    if ((await store.list()).some((light) => light.kind === 'dmx' && light.dmx?.profileId === profileId)) {
      throw new ApiError(409, 'dmx_profile_in_use', 'Repatch or delete DMX fixtures using this profile before deleting it.');
    }
    await dmxProfiles.remove(profileId);
    return reply.status(204).send();
  });

  app.get('/api/v1/lights', async (request) => {
    requireControllerAccess(request);
    return { lights: await store.list() };
  });

  app.post<{ Body: unknown }>('/api/v1/lights', async (request, reply) => {
    requireControllerAccess(request);
    const input = validateCreateLight(request.body);
    if (input.fixtureNumber !== undefined && (await store.list()).some((light) => light.fixtureNumber === input.fixtureNumber)) {
      throw new ApiError(409, 'fixture_number_already_exists', `Fixture number ${input.fixtureNumber} is already in use.`);
    }
    if (input.kind === 'wled' && input.wled) {
      const inspected = await wled.inspect(input.wled);
      const created = await store.create({
        ...input,
        ...(input.name === undefined && inspected.name ? { name: inspected.name } : {}),
        wled: { ...input.wled, effectMap: inspected.effectMap },
      });
      const light = (await store.update(created.id, {
        on: inspected.state.on,
        brightness: inspected.state.brightness,
        color: inspected.state.color,
        pattern: inspected.state.pattern,
        speed: inspected.state.speed,
        fadeMs: inspected.state.fadeMs,
        phaseOffset: inspected.state.phaseOffset,
      })) as LightResource;
      await recordHistory({ action: 'Fixture create', summary: 'Connected WLED ' + light.name, fixtureIds: [light.id] });
      await applyActiveScalableCue();
      return reply.status(201).send({ light: (await store.get(light.id)) ?? light });
    }
    if (input.kind === 'dmx' && input.dmx) {
      const existing = await store.list();
      const candidate: LightResource = {
        id: input.id ?? 'pending-dmx-fixture', name: input.name ?? input.id ?? 'DMX fixture',
        ...(input.fixtureNumber === undefined ? {} : { fixtureNumber: input.fixtureNumber }),
        kind: 'dmx', dmx: input.dmx,
        state: { ...DEFAULT_LIGHT_STATE, patternStartedAt: Date.now() }, revision: 0, updatedAt: new Date().toISOString(),
      };
      validateDmxPatch([...existing, candidate], dmxProfiles.list());
      const light = await store.create(input);
      await recordHistory({ action: 'Fixture create', summary: 'Patched DMX ' + light.name, fixtureIds: [light.id] });
      await applyActiveScalableCue();
      return reply.status(201).send({ light: (await store.get(light.id)) ?? light });
    }
    const light = await store.create(input);
    await recordHistory({ action: 'Fixture create', summary: 'Created ' + light.name, fixtureIds: [light.id] });
    await applyActiveScalableCue();
    return reply.status(201).send({ light: (await store.get(light.id)) ?? light, displayPath: displayPath(light.id) });
  });

  app.get<{ Params: { lightId: string } }>('/api/v1/lights/:lightId', async (request) => {
    const id = validateLightId(request.params.lightId);
    const light = await store.get(id);
    if (!light) throw new ApiError(404, 'light_not_found', `No light exists with ID "${id}".`);
    if (light.kind !== 'display') requireControllerAccess(request);
    if (light.guest) return publicGuestLight((await store.touchGuest(id)) ?? light);
    return light;
  });

  app.patch<{ Params: { lightId: string }; Body: unknown }>('/api/v1/lights/:lightId', async (request) => {
    requireControllerAccess(request);
    const id = validateLightId(request.params.lightId);
    const patch = validateLightPatch(request.body);
    if (patch.fixtureNumber !== undefined && (await store.list()).some((candidate) => candidate.id !== id && candidate.fixtureNumber === patch.fixtureNumber)) {
      throw new ApiError(409, 'fixture_number_already_exists', `Fixture number ${patch.fixtureNumber} is already in use.`);
    }
    const light = (await updateLights([{ id, patch }]))[0];
    if (!light) throw new ApiError(404, 'light_not_found', `No light exists with ID "${id}".`);
    await recordHistory({ action: 'Programmer update', summary: 'Updated ' + light.name, fixtureIds: [id] });
    return light;
  });

  app.post<{ Params: { lightId: string }; Body: unknown }>('/api/v1/lights/:lightId/dimmer', async (request) => {
    requireControllerAccess(request);
    const id = validateLightId(request.params.lightId);
    const input = validateDimmerAction(request.body);
    const result = await applyDimmerAction([id], input);
    return { light: result.lights[0], count: result.count };
  });

  app.post<{ Params: { lightId: string } }>('/api/v1/lights/:lightId/wled/refresh', async (request) => {
    requireControllerAccess(request);
    const id = validateLightId(request.params.lightId);
    const light = await store.get(id);
    if (!light) throw new ApiError(404, 'light_not_found', 'No light exists with ID "' + id + '".');
    if (light.kind !== 'wled' || !light.wled) {
      throw new ApiError(409, 'not_a_wled_fixture', 'This fixture is not connected to WLED.');
    }
    const inspected = await wled.inspect(light.wled);
    const refreshed = await store.update(id, {
      on: inspected.state.on,
      brightness: inspected.state.brightness,
      color: inspected.state.color,
      pattern: inspected.state.pattern,
      speed: inspected.state.speed,
      fadeMs: inspected.state.fadeMs,
      phaseOffset: inspected.state.phaseOffset,
    });
    return { light: refreshed };
  });

  app.post<{ Body: unknown }>('/api/v1/lights/batch', async (request) => {
    requireControllerAccess(request);
    const input = validateBatchLightPatch(request.body);
    const targetIds = input.ids === 'all' ? (await store.list()).map((light) => light.id) : input.ids;
    const effectPattern = input.state.pattern !== undefined && input.state.pattern !== 'solid';
    const orderedTargetIds = effectPattern
      ? await arrangeFixtureIds(targetIds, input.direction ?? 'forward')
      : targetIds;
    const existing = await Promise.all(orderedTargetIds.map((id) => store.get(id)));
    const missing = orderedTargetIds.filter((_, index) => !existing[index]);
    if (missing.length > 0) {
      throw new ApiError(404, 'light_not_found', 'One or more selected lights do not exist.', { ids: missing });
    }
    const denominator = Math.max(1, orderedTargetIds.length);
    const lights = await updateLights(orderedTargetIds.map((id, index) => ({
      id,
      patch: effectPattern
        ? { ...input.state, phaseOffset: index / denominator }
        : input.state,
    })));
    await recordHistory({ action: 'Batch programmer', summary: 'Updated ' + lights.length + ' fixture' + (lights.length === 1 ? '' : 's'), fixtureIds: orderedTargetIds, detail: Object.keys(input.state).filter((key) => key !== 'expectedRevision').join(', ') });
    return { lights, count: lights.length };
  });

  app.post<{ Body: unknown }>('/api/v1/lights/dimmer', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['ids', 'action', 'percent', 'fadeMs']);
    const input = validateDimmerAction({ action: body.action, percent: body.percent, fadeMs: body.fadeMs });
    const ids = body.ids === undefined ? 'all' : validateBatchLightPatch({ ids: body.ids, state: { on: true } }).ids;
    return applyDimmerAction(ids, input);
  });

  app.get('/api/v1/fixture-groups', async (request) => {
    requireControllerAccess(request);
    return { groups: settings.listFixtureGroups() };
  });

  app.post<{ Body: unknown }>('/api/v1/fixture-groups', async (request, reply) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name', 'fixtureIds']);
    const name = validateName(body.name);
    if (!Array.isArray(body.fixtureIds) || body.fixtureIds.length < 1 || body.fixtureIds.length > 512 || !body.fixtureIds.every((id) => typeof id === 'string')) {
      throw new ApiError(400, 'invalid_request', 'fixtureIds must contain 1–512 fixture IDs.', { field: 'fixtureIds' });
    }
    const fixtureIds = body.fixtureIds.map((id) => validateLightId(id as string));
    if (new Set(fixtureIds).size !== fixtureIds.length) throw new ApiError(400, 'invalid_request', 'fixtureIds must not contain duplicates.', { field: 'fixtureIds' });
    const knownIds = new Set((await store.list()).map((light) => light.id));
    const missing = fixtureIds.filter((id) => !knownIds.has(id));
    if (missing.length) throw new ApiError(404, 'light_not_found', 'One or more group fixtures do not exist.', { ids: missing });
    const group = await settings.createFixtureGroup(name, fixtureIds);
    await recordHistory({ action: 'Fixture group create', summary: 'Created fixture group ' + group.name, fixtureIds });
    return reply.status(201).send({ group });
  });

  app.patch<{ Params: { groupId: string }; Body: unknown }>('/api/v1/fixture-groups/:groupId', async (request) => {
    requireControllerAccess(request);
    const groupId = request.params.groupId;
    if (!/^group-[a-f0-9]{8}$/i.test(groupId)) throw new ApiError(400, 'invalid_fixture_group_id', 'The fixture group ID is invalid.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name', 'fixtureIds']);
    if (!Object.keys(body).length) throw new ApiError(400, 'invalid_request', 'Provide a group name or fixtureIds to update.');
    const input: { name?: string; fixtureIds?: string[] } = {};
    if (body.name !== undefined) input.name = validateName(body.name);
    if (body.fixtureIds !== undefined) {
      if (!Array.isArray(body.fixtureIds) || body.fixtureIds.length > 512 || !body.fixtureIds.every((id) => typeof id === 'string')) {
        throw new ApiError(400, 'invalid_request', 'fixtureIds must be a list of up to 512 fixture IDs.', { field: 'fixtureIds' });
      }
      input.fixtureIds = body.fixtureIds.map((id) => validateLightId(id as string));
      if (new Set(input.fixtureIds).size !== input.fixtureIds.length) throw new ApiError(400, 'invalid_request', 'fixtureIds must not contain duplicates.', { field: 'fixtureIds' });
      const knownIds = new Set((await store.list()).map((light) => light.id));
      const missing = input.fixtureIds.filter((id) => !knownIds.has(id));
      if (missing.length) throw new ApiError(404, 'light_not_found', 'One or more group fixtures do not exist.', { ids: missing });
    }
    const group = await settings.updateFixtureGroup(groupId, input);
    if (!group) throw new ApiError(404, 'fixture_group_not_found', 'The fixture group was not found.');
    await recordHistory({ action: 'Fixture group update', summary: 'Updated fixture group ' + group.name, fixtureIds: group.fixtureIds });
    return { group };
  });

  app.delete<{ Params: { groupId: string } }>('/api/v1/fixture-groups/:groupId', async (request, reply) => {
    requireControllerAccess(request);
    const groupId = request.params.groupId;
    if (!/^group-[a-f0-9]{8}$/i.test(groupId)) throw new ApiError(400, 'invalid_fixture_group_id', 'The fixture group ID is invalid.');
    const group = await settings.removeFixtureGroup(groupId);
    if (!group) throw new ApiError(404, 'fixture_group_not_found', 'The fixture group was not found.');
    await recordHistory({ action: 'Fixture group delete', summary: 'Deleted fixture group ' + group.name, fixtureIds: group.fixtureIds });
    return reply.status(204).send();
  });

  app.post<{ Params: { groupId: string }; Body: unknown }>('/api/v1/fixture-groups/:groupId/go', async (request) => {
    requireControllerAccess(request);
    const groupId = request.params.groupId;
    if (!/^group-[a-f0-9]{8}$/i.test(groupId)) throw new ApiError(400, 'invalid_fixture_group_id', 'The fixture group ID is invalid.');
    const group = settings.listFixtureGroups().find((candidate) => candidate.id === groupId);
    if (!group) throw new ApiError(404, 'fixture_group_not_found', 'The fixture group was not found.');
    if (!group.fixtureIds.length) throw new ApiError(409, 'fixture_group_empty', 'This fixture group has no remaining fixtures.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['state', 'direction']);
    const input = validateBatchLightPatch({ ids: group.fixtureIds, state: body.state, ...(body.direction === undefined ? {} : { direction: body.direction }) });
    const targetIds = input.ids as string[];
    const effectPattern = input.state.pattern !== undefined && input.state.pattern !== 'solid';
    const orderedTargetIds = effectPattern ? await arrangeFixtureIds(targetIds, input.direction ?? 'forward') : targetIds;
    const existing = await Promise.all(orderedTargetIds.map((id) => store.get(id)));
    const missing = orderedTargetIds.filter((_, index) => !existing[index]);
    if (missing.length) throw new ApiError(404, 'light_not_found', 'One or more group fixtures do not exist.', { ids: missing });
    const denominator = Math.max(1, orderedTargetIds.length);
    const lights = await updateLights(orderedTargetIds.map((id, index) => ({
      id,
      patch: effectPattern ? { ...input.state, phaseOffset: index / denominator } : input.state,
    })));
    await recordHistory({ action: 'Fixture group GO', summary: 'Ran fixture group ' + group.name, fixtureIds: orderedTargetIds });
    return { group, lights, count: lights.length };
  });

  app.post<{ Params: { groupId: string }; Body: unknown }>('/api/v1/fixture-groups/:groupId/dimmer', async (request) => {
    requireControllerAccess(request);
    const groupId = request.params.groupId;
    if (!/^group-[a-f0-9]{8}$/i.test(groupId)) throw new ApiError(400, 'invalid_fixture_group_id', 'The fixture group ID is invalid.');
    const group = settings.listFixtureGroups().find((candidate) => candidate.id === groupId);
    if (!group) throw new ApiError(404, 'fixture_group_not_found', 'The fixture group was not found.');
    if (!group.fixtureIds.length) throw new ApiError(409, 'fixture_group_empty', 'This fixture group has no remaining fixtures.');
    return { group, ...await applyDimmerAction(group.fixtureIds, validateDimmerAction(request.body)) };
  });

  app.post<{ Body: unknown }>('/api/v1/lights/chase', async (request) => {
    requireControllerAccess(request);
    const input = validateChase(request.body);
    const targetIds = input.ids === 'all' ? (await store.list()).map((light) => light.id) : input.ids;
    const orderedTargetIds = await arrangeFixtureIds(targetIds, input.direction ?? 'forward');
    const existing = await Promise.all(orderedTargetIds.map((id) => store.get(id)));
    const missing = orderedTargetIds.filter((_, index) => !existing[index]);
    if (missing.length > 0) {
      throw new ApiError(404, 'light_not_found', 'One or more selected lights do not exist.', { ids: missing });
    }
    const denominator = Math.max(1, orderedTargetIds.length);
    const lights = await updateLights(
      orderedTargetIds.map((id, index) => ({
        id,
        patch: {
          pattern: 'chase',
          speed: input.speed,
          fadeMs: input.fadeMs,
          phaseOffset: index / denominator,
          ...(input.color === undefined ? {} : { color: input.color }),
          ...(input.on === undefined ? { on: true } : { on: input.on }),
        } satisfies LightPatch,
      })),
    );
    await recordHistory({ action: 'Chase', summary: 'Programmed ' + (input.direction ?? 'forward') + ' chase across ' + lights.length + ' fixtures', fixtureIds: orderedTargetIds });
    return { lights, count: lights.length };
  });

  app.get('/api/v1/scenes', async (request) => {
    requireControllerAccess(request);
    return { scenes: await scenes.list(), stacks: await scenes.listStacks() };
  });

  app.post<{ Body: unknown }>('/api/v1/cue-stacks', async (request, reply) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name']);
    const stack = await scenes.createStack(validateName(body.name));
    await recordHistory({ action: 'Cue stack create', summary: 'Created cue stack ' + stack.name, fixtureIds: [] });
    return reply.status(201).send({ stack });
  });

  app.put<{ Body: unknown }>('/api/v1/cue-stacks/order', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['stackIds']);
    if (!Array.isArray(body.stackIds) || !body.stackIds.every((id) => typeof id === 'string')) throw new ApiError(400, 'invalid_request', 'stackIds must be an array of cue stack IDs.');
    const ids = body.stackIds.map(validateCueStackId);
    if (new Set(ids).size !== ids.length) throw new ApiError(400, 'invalid_request', 'stackIds must not contain duplicates.');
    const current = await scenes.listStacks();
    if (ids.some((id) => !current.some((stack) => stack.id === id))) throw new ApiError(404, 'cue_stack_not_found', 'One or more cue stacks do not exist.');
    await scenes.reorderStacks(ids);
    return { stacks: await scenes.listStacks() };
  });

  app.patch<{ Params: { stackId: string }; Body: unknown }>('/api/v1/cue-stacks/:stackId', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['name']);
    const stack = await scenes.renameStack(validateCueStackId(request.params.stackId), validateName(body.name));
    if (!stack) throw new ApiError(404, 'cue_stack_not_found', 'The cue stack was not found.');
    await recordHistory({ action: 'Cue stack rename', summary: 'Renamed cue stack to ' + stack.name, fixtureIds: [] });
    return { stack };
  });

  app.delete<{ Params: { stackId: string } }>('/api/v1/cue-stacks/:stackId', async (request, reply) => {
    requireControllerAccess(request);
    const stack = await scenes.removeStack(validateCueStackId(request.params.stackId));
    if (!stack) throw new ApiError(404, 'cue_stack_not_found', 'The cue stack was not found.');
    activeCueByStack.delete(stack.id);
    await timecode.removeStack(stack.id);
    await scenes.pruneStackTimelineEvents((event) => event.type !== 'stack' || event.stackId !== stack.id, stack.id);
    await recordHistory({ action: 'Cue stack delete', summary: 'Deleted cue stack ' + stack.name, fixtureIds: [] });
    return reply.status(204).send();
  });

  app.put<{ Params: { stackId: string }; Body: unknown }>('/api/v1/cue-stacks/:stackId/cues/order', async (request) => {
    requireControllerAccess(request);
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['cueOrder']);
    if (!Array.isArray(body.cueOrder) || !body.cueOrder.every((id) => typeof id === 'string')) throw new ApiError(400, 'invalid_request', 'cueOrder must be an array of cue numbers.');
    const ids = body.cueOrder.map(validateSceneId);
    if (new Set(ids).size !== ids.length) throw new ApiError(400, 'invalid_request', 'cueOrder must not contain duplicates.');
    const stackId = validateCueStackId(request.params.stackId);
    const stack = await scenes.reorderCues(stackId, ids);
    if (!stack) throw new ApiError(404, 'cue_stack_not_found', 'The cue stack was not found.');
    return { stack };
  });

  app.post<{ Params: { stackId: string } }>('/api/v1/cue-stacks/:stackId/go', async (request) => {
    requireControllerAccess(request);
    return stepCueStack(request.params.stackId, 1);
  });

  app.post<{ Params: { stackId: string } }>('/api/v1/cue-stacks/:stackId/back', async (request) => {
    requireControllerAccess(request);
    return stepCueStack(request.params.stackId, -1);
  });

  app.put<{ Params: { stackId: string }; Body: unknown }>('/api/v1/cue-stacks/:stackId/timeline', async (request) => {
    requireControllerAccess(request);
    const stackId = validateCueStackId(request.params.stackId);
    const existing = (await scenes.listStacks()).find((stack) => stack.id === stackId);
    if (!existing) throw new ApiError(404, 'cue_stack_not_found', 'The cue stack was not found.');
    const body = asRecord(request.body, 'The request body');
    rejectKeys(body, ['events', 'durationMs', 'loop', 'loopCount', 'followStackId']);
    if (!Object.keys(body).length) throw new ApiError(400, 'invalid_request', 'Provide stack timeline events or playback settings.');
    const timeline = body.events === undefined ? existing.timelineEvents ?? [] : validateTimecodeProgram({
      frameRate: timecode.get().frameRate,
      sequences: [{ id: 'stack-timeline', name: existing.name, events: body.events }],
      segments: [],
    }).sequences[0].events;
    const cueIds = new Set((await scenes.list()).map((cue) => cue.id));
    const missing = timeline.filter((event) => (event.type === undefined || event.type === 'cue') && (!event.cueId || !cueIds.has(event.cueId))).map((event) => event.cueId).filter(Boolean);
    if (missing.length) throw new ApiError(404, 'timecode_cue_not_found', 'The cue stack timeline refers to a cue that does not exist.', { cueIds: missing });
    const input: { timelineEvents?: typeof timeline; timelineDurationMs?: number; loop?: boolean; loopCount?: number; followStackId?: string | null } = {};
    if (body.events !== undefined) input.timelineEvents = timeline;
    if (body.durationMs !== undefined) {
      if (typeof body.durationMs !== 'number' || !Number.isFinite(body.durationMs) || body.durationMs < 0 || body.durationMs > 86_400_000) throw new ApiError(400, 'invalid_request', 'durationMs must be a number from 0 to one day.');
      input.timelineDurationMs = body.durationMs;
    }
    if (body.loop !== undefined) {
      if (typeof body.loop !== 'boolean') throw new ApiError(400, 'invalid_request', 'loop must be true or false.');
      input.loop = body.loop;
    }
    if (body.loopCount !== undefined) {
      if (!Number.isInteger(body.loopCount) || (body.loopCount as number) < 0 || (body.loopCount as number) > 1_000) throw new ApiError(400, 'invalid_request', 'loopCount must be a whole number from 0 to 1,000.');
      input.loopCount = body.loopCount as number;
    }
    if (body.followStackId !== undefined) {
      if (body.followStackId === null || body.followStackId === '') input.followStackId = null;
      else {
        const followStackId = validateCueStackId(body.followStackId);
        if (followStackId !== stackId && !(await scenes.listStacks()).some((stack) => stack.id === followStackId)) throw new ApiError(404, 'cue_stack_not_found', 'The selected follow-on cue stack does not exist.');
        input.followStackId = followStackId;
      }
    }
    const currentProgram = timecode.get();
    const existingStacks = await scenes.listStacks();
    const candidateStackMap = new Map(existingStacks.map((stack) => [stack.id, stack.id === stackId ? {
      ...stack,
      ...(input.timelineEvents === undefined ? {} : { timelineEvents: input.timelineEvents }),
      ...(input.followStackId === undefined ? {} : { followStackId: input.followStackId ?? undefined }),
    } : stack]));
    for (const event of timeline) {
      if (event.type === 'stack' && !candidateStackMap.has(event.stackId!)) throw new ApiError(404, 'cue_stack_not_found', 'The cue-stack timeline refers to a cue stack that does not exist.', { stackId: event.stackId });
      if (event.type === 'chase' && !(currentProgram.chases ?? []).some((chase) => chase.id === event.chaseId)) throw new ApiError(404, 'chase_not_found', 'The cue-stack timeline refers to a chase that does not exist.', { chaseId: event.chaseId });
      if (event.type === 'hit' && !(currentProgram.hits ?? []).some((hit) => hit.id === event.hitId)) throw new ApiError(404, 'hit_not_found', 'The cue-stack timeline refers to a hit that does not exist.', { hitId: event.hitId });
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visitStack = (currentId: string): void => {
      if (visiting.has(currentId)) throw new ApiError(400, 'invalid_cue_stack_timeline', 'Cue-stack playback links cannot form a loop.', { stackId: currentId });
      if (visited.has(currentId)) return;
      const current = candidateStackMap.get(currentId);
      if (!current) return;
      visiting.add(currentId);
      const linkedIds = [current.followStackId, ...(current.timelineEvents ?? []).filter((event) => event.type === 'stack').map((event) => event.stackId)].filter((id): id is string => Boolean(id));
      for (const linkedId of linkedIds) visitStack(linkedId);
      visiting.delete(currentId);
      visited.add(currentId);
    };
    for (const id of candidateStackMap.keys()) visitStack(id);
    const stack = await scenes.updateStack(stackId, input);
    await recordHistory({ action: 'Cue stack timeline', summary: 'Updated the ' + existing.name + ' cue-stack timeline', fixtureIds: [] });
    return { stack };
  });

  app.post<{ Body: unknown }>('/api/v1/scenes', async (request, reply) => {
    requireControllerAccess(request);
    const input = validateCreateScene(request.body);
    await ensureValidCueFollow(input.id, input.followCueId);
    const scene = await scenes.create(input);
    const currentLights = await store.list();
    const targetIds = scene.ids === 'all' ? currentLights.map((light) => light.id) : scene.ids === 'guests' ? currentLights.filter((light) => light.guest).map((light) => light.id) : scene.ids;
    await recordHistory({ action: 'Cue record', summary: 'Recorded Cue ' + scene.id + ' · ' + scene.name, fixtureIds: targetIds });
    return reply.status(201).send({ scene });
  });

  app.get<{ Params: { sceneId: string } }>('/api/v1/scenes/:sceneId/trigger-token', async (request, reply) => {
    requirePortalSession(request);
    const id = validateSceneId(request.params.sceneId);
    if (!await scenes.get(id)) throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    const token = settings.getCueTriggerToken(id);
    return reply.header('Cache-Control', 'no-store').send({ configured: Boolean(token), token: token ?? '' });
  });

  app.post<{ Params: { sceneId: string } }>('/api/v1/scenes/:sceneId/trigger-token', async (request, reply) => {
    requirePortalSession(request);
    const id = validateSceneId(request.params.sceneId);
    if (!await scenes.get(id)) throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    const token = randomBytes(32).toString('hex');
    await settings.setCueTriggerToken(id, token);
    return reply.header('Cache-Control', 'no-store').send({ configured: true, token });
  });

  app.delete<{ Params: { sceneId: string } }>('/api/v1/scenes/:sceneId/trigger-token', async (request, reply) => {
    requirePortalSession(request);
    const id = validateSceneId(request.params.sceneId);
    if (!await scenes.get(id)) throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    await settings.setCueTriggerToken(id, undefined);
    return reply.status(204).header('Cache-Control', 'no-store').send();
  });

  app.patch<{ Params: { sceneId: string }; Body: unknown }>('/api/v1/scenes/:sceneId', async (request) => {
    requireControllerAccess(request);
    const id = validateSceneId(request.params.sceneId);
    const input = validateUpdateScene(request.body);
    const current = await scenes.get(id);
    if (!current) throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    const followCueId = input.followCueId === null ? undefined : input.followCueId ?? current.followCueId;
    if (followCueId && !await scenes.get(followCueId)) throw new ApiError(404, 'cue_follow_not_found', 'The selected follow-on cue does not exist.', { followCueId });
    await ensureValidCueFollow(id, followCueId);
    const scene = await scenes.update(id, input);
    if (!scene) throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    const currentLights = await store.list();
    const targetIds = scene.ids === 'all' ? currentLights.map((light) => light.id) : scene.ids === 'guests' ? currentLights.filter((light) => light.guest).map((light) => light.id) : scene.ids;
    await recordHistory({ action: 'Cue update', summary: 'Updated Cue ' + scene.id + ' · ' + scene.name, fixtureIds: targetIds });
    return { scene };
  });

  app.post<{ Params: { sceneId: string }; Body: unknown }>('/api/v1/scenes/:sceneId/go', async (request) => {
    const id = validateSceneId(request.params.sceneId);
    const controllerAuthorized = hasControllerAccess(request);
    if (!controllerAuthorized && (settings.hasPortalAccount() || configuredApiToken())) {
      const body = request.body === undefined ? {} : asRecord(request.body, 'The cue trigger request');
      rejectKeys(body, ['triggerToken']);
      const triggerToken = body.triggerToken === undefined ? undefined : validateManagedToken(body.triggerToken, 'triggerToken');
      const expectedToken = settings.getCueTriggerToken(id);
      if (!expectedToken || !triggerToken || !hasValidToken(triggerToken, expectedToken)) {
        throw new ApiError(401, 'unauthorized', 'Sign in, provide a valid Bearer token, or provide this cue’s FreeShow trigger key.');
      }
    }
    const scene = await scenes.get(id);
    if (!scene) {
      throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    }
    const lights = await executeCue(scene);
    return { scene, lights, count: lights.length };
  });

  app.post<{ Params: { sceneId: string } }>('/api/v1/scenes/:sceneId/release', async (request) => {
    requireControllerAccess(request);
    const scene = await scenes.get(validateSceneId(request.params.sceneId));
    if (!scene) throw new ApiError(404, 'cue_not_found', 'The requested cue does not exist.');
    const allLights = await store.list();
    const targets = scene.ids === 'all' ? allLights : scene.ids === 'guests' ? allLights.filter((light) => light.guest) : allLights.filter((light) => scene.ids.includes(light.id));
    const lights = await updateLights(targets.map((light) => ({ id: light.id, patch: { on: false, fadeMs: scene.fadeOutMs ?? scene.state.fadeMs ?? 0 } })));
    await recordHistory({ action: 'Cue release', summary: 'Released Cue ' + scene.id + ' · ' + scene.name, fixtureIds: targets.map((light) => light.id) });
    return { scene, lights, count: lights.length };
  });

  app.delete<{ Params: { sceneId: string } }>('/api/v1/scenes/:sceneId', async (request, reply) => {
    requireControllerAccess(request);
    const id = validateSceneId(request.params.sceneId);
    const scene = await scenes.remove(id);
    if (!scene) {
      throw new ApiError(404, 'cue_not_found', 'No cue exists with number "' + id + '".');
    }
    if (activeScalableCueId === scene.id) activeScalableCueId = null;
    if (activeCueByStack.get(scene.stackId) === scene.id) activeCueByStack.delete(scene.stackId);
    await settings.setCueTriggerToken(id, undefined);
    await timecode.removeCue(scene.id);
    await recordHistory({ action: 'Cue delete', summary: 'Deleted Cue ' + scene.id, fixtureIds: typeof scene.ids === 'string' ? [] : scene.ids });
    return reply.status(204).send();
  });

  app.delete<{ Params: { lightId: string } }>('/api/v1/lights/:lightId', async (request, reply) => {
    requireControllerAccess(request);
    const id = validateLightId(request.params.lightId);
    const light = await store.remove(id);
    if (!light) throw new ApiError(404, 'light_not_found', `No light exists with ID "${id}".`);
    if (light.kind === 'dmx') await dmxOutput.apply(await store.list(), dmxProfiles.list()).catch(() => undefined);
    await scenes.removeFixture(id);
    await settings.removeFixtureFromGroups(id);
    await applyActiveScalableCue();
    await recordHistory({ action: 'Fixture delete', summary: 'Deleted ' + light.name, fixtureIds: [id] });
    return reply.status(204).send();
  });

  app.get<{ Params: { lightId: string } }>('/display/:lightId', async (request, reply) => {
    const id = validateLightId(request.params.lightId);
    const light = await store.get(id);
    if (!light) throw new ApiError(404, 'light_not_found', 'No light exists with ID "' + id + '".');
    if (light.kind !== 'display') {
      throw new ApiError(409, 'not_a_web_display', 'This fixture is a physical output, not a browser display.');
    }
    return reply.type('text/html; charset=utf-8').sendFile('display.html');
  });

  app.get('/api/v1/ws', { websocket: true }, (socket, request) => {
    const requestUrl = new URL(request.raw.url ?? '/api/v1/ws', 'http://webglow.local');
    const lightId = requestUrl.searchParams.get('lightId');
    const role = requestUrl.searchParams.get('role');
    if (role !== 'display' || !lightId) {
      socket.close(1008, 'A display role and lightId are required.');
      return;
    }
    try {
      validateLightId(lightId);
    } catch {
      socket.close(1008, 'Invalid light ID.');
      return;
    }

    let unsubscribe: (() => void) | undefined;
    let closed = false;
    let guestConnection = false;
    metrics.websocketOpened();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      metrics.websocketClosed();
      if (guestConnection) {
        const remaining = Math.max(0, (guestConnections.get(lightId) ?? 1) - 1);
        if (remaining === 0) guestConnections.delete(lightId);
        else guestConnections.set(lightId, remaining);
        void store.touchGuest(lightId).catch((error: unknown) => app.log.error(error, 'Unable to persist guest last-seen time.'));
        guestConnection = false;
      }
      unsubscribe?.();
      unsubscribe = undefined;
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    const send = (message: string) => {
      if (!closed && socket.readyState === 1) {
        socket.send(message);
        const size = Buffer.byteLength(message);
        metrics.recordResponse(size);
        if (guestConnection) guestOutboundWebsocketBytes += size;
      }
    };

    void store
      .get(lightId)
      .then(async (light) => {
        if (closed) return;
        if (!light) {
          socket.close(1008, 'The requested light does not exist.');
          return;
        }
        if (light.kind !== 'display') {
          socket.close(1008, 'The requested fixture is not a web display.');
          return;
        }
        if (light.guest) {
          guestConnection = true;
          guestConnections.set(lightId, (guestConnections.get(lightId) ?? 0) + 1);
          light = (await store.touchGuest(lightId)) ?? light;
        }
        send(websocketMessage('state.snapshot', light));
        const unsubscribeChanged = store.onChange((changedLight) => {
          if (changedLight.id === lightId) send(websocketMessage('state.changed', changedLight));
        });
        const unsubscribeDeleted = store.onDelete((deletedLight) => {
          if (deletedLight.id === lightId) {
            send(deletedWebsocketMessage(lightId));
            socket.close(1000, 'Light deleted.');
          }
        });
        unsubscribe = () => {
          unsubscribeChanged();
          unsubscribeDeleted();
        };
      })
      .catch((error: unknown) => {
        app.log.error(error, 'Unable to initialize display websocket.');
        socket.close(1011, 'Unable to load light state.');
      });
  });

  guestExpiryTimer = setInterval(() => {
    void expireInactiveGuests().catch((error: unknown) => app.log.error(error, 'Unable to expire inactive guest lights.'));
  }, 60_000);
  guestExpiryTimer.unref();
  void expireInactiveGuests().catch((error: unknown) => app.log.error(error, 'Unable to expire inactive guest lights.'));

  return app;
}
