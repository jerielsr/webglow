import { ApiError } from './errors.js';
import { DEFAULT_LIGHT_STATE, type LightResource, type LightState, type Pattern, type WledFixtureConfig, type WledPresetResource } from './types.js';

export interface WledInspection {
  name?: string;
  state: LightState;
  effectMap: Partial<Record<Pattern, number>>;
  presetId?: number;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
const WLED_REQUEST_TIMEOUT_MS = 5_000;

const PATTERN_NAMES: Record<Pattern, string[]> = {
  solid: ['solid'],
  breathe: ['breathe'],
  pulse: ['pulse', 'blink'],
  strobe: ['strobe'],
  rainbow: ['rainbow'],
  chase: ['chase'],
  // WLED's Sparkle effect lights transient pixels; Twinkle can leave a slower
  // fade tail that reads as a permanently-lit pixel on some installations.
  twinkle: ['sparkle', 'twinkle'],
  'ramp-up': ['wipe', 'sweep'],
  'ramp-down': ['fade'],
  'multi-chase': ['tri chase', 'colorful chase', 'chase'],
  'color-chase': ['color chase', 'colorwaves', 'colorful'],
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function numberInRange(value: unknown, minimum: number, maximum: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum ? value : fallback;
}

function wledUrl(base: string, path: string): string {
  return new URL(path.replace(/^\//, ''), base.replace(/\/$/, '') + '/').toString();
}

function hexFromRgb(value: unknown): string | undefined {
  if (typeof value === 'string' && /^#?[0-9A-F]{6}(?:[0-9A-F]{2})?$/i.test(value)) {
    return '#' + value.replace(/^#/, '').slice(0, 6).toUpperCase();
  }
  if (!Array.isArray(value) || value.length < 3 || !value.slice(0, 3).every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
    return undefined;
  }
  return '#' + value.slice(0, 3).map((part) => (part as number).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function selectedSegment(state: Record<string, unknown>, segmentId: number): Record<string, unknown> | undefined {
  const raw = state.seg;
  const segments = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  for (const [index, value] of segments.entries()) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const segment = asRecord(value);
    // WLED omits `id` when it can infer the ID from array order.
    const id = Number.isInteger(segment.id) ? segment.id : index;
    if (id === segmentId) return segment;
  }
  return undefined;
}

function effectMapFrom(effects: unknown): Partial<Record<Pattern, number>> {
  if (!Array.isArray(effects)) return {};
  const names = effects.map((effect) => (typeof effect === 'string' ? effect.trim().toLowerCase() : ''));
  const map: Partial<Record<Pattern, number>> = {};
  for (const [pattern, candidates] of Object.entries(PATTERN_NAMES) as Array<[Pattern, string[]]>) {
    // Prefer the exact, more specific effect name before matching a generic
    // prefix such as "chase". This lets multi-chase select WLED's 3-colour
    // Tri Chase when the firmware provides it.
    const exactMatch = candidates.map((candidate) => names.indexOf(candidate)).find((index) => index >= 0);
    const effectIndex = exactMatch ?? names.findIndex((name) => candidates.some((candidate) => name.startsWith(candidate + ' ')));
    if (effectIndex >= 0) map[pattern] = effectIndex;
  }
  return map;
}

function patternForEffect(effectMap: Partial<Record<Pattern, number>>, effect: unknown): Pattern {
  if (typeof effect === 'number') {
    const found = (Object.entries(effectMap) as Array<[Pattern, number]>).find(([, value]) => value === effect);
    if (found) return found[0];
  }
  return 'solid';
}

function stateFromWled(response: Record<string, unknown>, segmentId: number, effectMap: Partial<Record<Pattern, number>>): LightState {
  const state = asRecord(response.state ?? response);
  const segment = selectedSegment(state, segmentId) ?? {};
  const brightness = numberInRange(state.bri, 0, 255, 255);
  const segmentBrightness = numberInRange(segment.bri, 0, 255, brightness);
  const effect = segment.fx;
  const speed = numberInRange(segment.sx, 0, 255, 128);
  const transition = numberInRange(state.transition, 0, 65535, 0);
  return {
    ...DEFAULT_LIGHT_STATE,
    on: typeof segment.on === 'boolean' ? segment.on : typeof state.on === 'boolean' ? state.on : true,
    brightness: Math.round((segmentBrightness / 255) * 100),
    color: hexFromRgb(Array.isArray(segment.col) ? segment.col[0] : undefined) ?? DEFAULT_LIGHT_STATE.color,
    pattern: patternForEffect(effectMap, effect),
    speed: Math.round((speed / 255) * 100),
    fadeMs: Math.round(transition * 100),
    patternStartedAt: Date.now(),
  };
}

function rgbFromHex(color: string): [number, number, number] {
  const normalized = color.replace('#', '');
  return [
    Number.parseInt(normalized.slice(0, 2), 16),
    Number.parseInt(normalized.slice(2, 4), 16),
    Number.parseInt(normalized.slice(4, 6), 16),
  ];
}

/**
 * Small adapter for WLED's documented HTTP JSON API. A new fixture is probed
 * before it is persisted, which both verifies reachability and learns the
 * effect IDs offered by that particular firmware/build.
 */
export class WledClient {
  constructor(private readonly request: FetchLike = fetch) {}

  async inspect(config: Pick<WledFixtureConfig, 'url' | 'segment'>): Promise<WledInspection> {
    const response = await this.fetchJson(wledUrl(config.url, '/json'));
    const info = asRecord(response.info);
    const effectMap = effectMapFrom(response.effects);
    const wledState = asRecord(response.state ?? response);
    if (!selectedSegment(wledState, config.segment)) {
      throw new ApiError(
        502,
        'wled_invalid_response',
        `WLED at ${new URL(config.url).host} did not report segment ${config.segment}. Check the segment number in WLED and try again.`,
        { segment: config.segment },
      );
    }
    const preset = Number(wledState.ps);
    return {
      ...(typeof info.name === 'string' && info.name.trim() ? { name: info.name.trim() } : {}),
      state: stateFromWled(response, config.segment, effectMap),
      effectMap,
      ...(Number.isInteger(preset) && preset > 0 && preset <= 250 ? { presetId: preset } : {}),
    };
  }

  async listPresets(config: Pick<WledFixtureConfig, 'url'>): Promise<WledPresetResource[]> {
    const raw = await this.fetchJson(wledUrl(config.url, '/presets.json'));
    return Object.entries(raw).flatMap(([key, value]) => {
      const id = Number(key);
      if (!Number.isInteger(id) || id < 1 || id > 250) return [];
      const preset = asRecord(value);
      const name = typeof preset.n === 'string' ? preset.n.trim() : typeof preset.name === 'string' ? preset.name.trim() : '';
      return [{ id, name: name || `Preset ${id}` }];
    }).sort((left, right) => left.id - right.id);
  }

  async triggerPreset(config: Pick<WledFixtureConfig, 'url'>, presetId: number): Promise<void> {
    await this.fetchJson(wledUrl(config.url, '/json/state'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ps: presetId }),
    });
  }

  async clearPreset(light: LightResource): Promise<void> {
    const cleared = { ...light, wledPreset: undefined, state: { ...light.state, pattern: 'solid' as const } };
    await this.apply(cleared, Date.now(), true);
  }

  async apply(light: LightResource, synchronizedAt: number, clearPreset = false): Promise<void> {
    if (light.kind !== 'wled' || !light.wled) return;
    const effect = light.wled.effectMap?.[light.state.pattern];
    const multiColorEffect = light.state.pattern === 'multi-chase' || light.state.pattern === 'color-chase';
    const configuredColors = (light.state.colors ?? []).filter((color) => /^#[0-9A-F]{6}$/i.test(color));
    const palette = configuredColors.length ? configuredColors : [light.state.color];
    const activePalette = multiColorEffect
      ? [palette[0], palette[1] ?? palette[0], palette[2] ?? palette[0]]
      : [light.state.color, '#000000', '#000000'];
    const sparkle = light.state.pattern === 'twinkle';
    const payload: Record<string, unknown> = {
      ...(clearPreset || light.wledPreset ? { ps: -1 } : {}),
      tt: Math.min(65535, Math.round(light.state.fadeMs / 100)),
      // WLED uses this uint32 timebase to calculate the phase of an effect.
      // Every fixture receives the identical value, keeping compatible
      // WLED effects aligned even when HTTP requests arrive a few ms apart.
      tb: synchronizedAt >>> 0,
      seg: [
        {
          id: light.wled.segment,
          // Keep the command segment-scoped. WLED's top-level `on` changes
          // every segment on the controller, which is wrong when WebGlow has
          // more than one fixture patched to a single WLED device.
          on: light.state.on,
          bri: Math.round((light.state.brightness / 100) * 255),
          col: activePalette.map(rgbFromHex),
          sx: Math.round((light.state.speed / 100) * 255),
          ix: multiColorEffect ? 224 : sparkle ? 220 : 128,
          // WLED groups adjacent LEDs into the same colour. Four-pixel groups
          // make chase bands and sparkle points clearly visible on LED strips.
          grp: multiColorEffect || sparkle ? 4 : 1,
          spc: 0,
          // Explicitly fall back to Solid when the connected firmware has no
          // matching effect; omitting `fx` would leave a stale WLED effect on.
          fx: effect ?? 0,
        },
      ],
    };
    await this.fetchJson(wledUrl(light.wled.url, '/json/state'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  private async fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const endpoint = new URL(url);
    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, WLED_REQUEST_TIMEOUT_MS);
    try {
      const response = await this.request(url, {
        ...init,
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        const reason = response.status === 401 || response.status === 403
          ? `WLED rejected access with HTTP ${response.status}; check the device's security settings.`
          : `WLED returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`;
        throw new ApiError(502, 'wled_unreachable', `${reason} (${endpoint.host}${endpoint.pathname})`, {
          host: endpoint.host,
          endpoint: endpoint.pathname,
          status: response.status,
        });
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (timedOut) throw error;
        throw new ApiError(502, 'wled_invalid_response', `WLED at ${endpoint.host}${endpoint.pathname} did not return valid JSON.`);
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw new ApiError(502, 'wled_invalid_response', 'The WLED fixture did not return a valid JSON response.');
      }
      if ((body as Record<string, unknown>).success === false) {
        throw new ApiError(502, 'wled_unreachable', `WLED at ${endpoint.host}${endpoint.pathname} rejected the command.`);
      }
      return body as Record<string, unknown>;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const failure = typeof error === 'object' && error !== null
        ? error as { name?: unknown; message?: unknown; cause?: unknown; code?: unknown }
        : {};
      const cause = typeof failure.cause === 'object' && failure.cause !== null
        ? failure.cause as { code?: unknown; message?: unknown }
        : undefined;
      const socketCode = typeof cause?.code === 'string' ? cause.code : typeof failure.code === 'string' ? failure.code : undefined;
      const reason = timedOut || failure.name === 'TimeoutError'
        ? `timed out after ${WLED_REQUEST_TIMEOUT_MS / 1_000} seconds`
        : socketCode === 'ECONNREFUSED' ? `connection was refused (${socketCode})`
          : socketCode === 'EHOSTUNREACH' || socketCode === 'ENETUNREACH' ? `the network path is unreachable (${socketCode})`
            : socketCode === 'EACCES' || socketCode === 'EPERM' ? `the operating system or a network policy blocked the connection (${socketCode})`
              : socketCode ? `connection failed (${socketCode})`
                : typeof cause?.message === 'string' ? cause.message
                  : typeof failure.message === 'string' ? failure.message : 'connection failed';
      const macLocalNetworkGuidance = process.platform === 'darwin'
        && (socketCode === 'EHOSTUNREACH' || socketCode === 'ENETUNREACH' || socketCode === 'EACCES' || socketCode === 'EPERM')
        ? ' On macOS, local-network access is per app: enable this exact WebGlow copy in System Settings → Privacy & Security → Local Network. Terminal/curl success does not prove WebGlow is allowed; unsigned or duplicate app copies can make permission tracking unreliable.'
        : '';
      throw new ApiError(
        502,
        'wled_unreachable',
        `WebGlow's service could not reach WLED at ${endpoint.host}${endpoint.pathname}: ${reason}. Requests run from the computer hosting WebGlow, not the browser; confirm this exact API URL works, then check the host firewall and network VLAN/client isolation.${macLocalNetworkGuidance}`,
        { host: endpoint.host, endpoint: endpoint.pathname, reason },
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
