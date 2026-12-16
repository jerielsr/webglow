import { ApiError } from './errors.js';
import { validateArtNetFixtureConfig, validateDmxFixtureConfig } from './dmx.js';
import {
  isPattern,
  TIMECODE_RATES,
  type CreateLightInput,
  type CreateSceneInput,
  type CueAttribute,
  type CueAttributeTiming,
  type ChaseDirection,
  type ChaseResource,
  type ColorTransition,
  type EffectDirection,
  type LightPatch,
  type HitResource,
  type HitRetriggerPolicy,
  type MacroResource,
  type SeekBehavior,
  type SceneFixturePatch,
  type SceneFixturePatchUpdate,
  type TimecodeLossBehavior,
  type TimelineDisplayMode,
  type TimelineSnapMode,
  type TimecodeEventType,
  type TimecodeProgram,
  type TimecodeRate,
  type TimecodeSequence,
  type TimecodeSegment,
  type TimecodeMarker,
  type UpdateSceneInput,
  type VisualEffectLayer,
  VISUAL_LAYER_PATTERNS,
  type WledFixtureConfig,
} from './types.js';

export interface BatchLightPatchInput {
  ids: 'all' | string[];
  state: LightPatch;
  direction?: EffectDirection;
}

export type SceneTargetIds = 'all' | 'guests' | string[];

export interface ChaseInput {
  ids: 'all' | string[];
  speed: number;
  fadeMs: number;
  color?: string;
  on?: boolean;
  direction?: EffectDirection;
}

const LIGHT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SCENE_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;
const EFFECT_DIRECTIONS = ['forward', 'reverse', 'front-to-back', 'back-to-front', 'diagonal-left', 'diagonal-right', 'center-out', 'edges-in', 'random'] as const;

function asRecord(value: unknown, subject: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError(400, 'invalid_request', `${subject} must be a JSON object.`);
  }

  return value as Record<string, unknown>;
}

function rejectUnknownKeys(record: Record<string, unknown>, allowedKeys: string[]): void {
  const unknownKeys = Object.keys(record).filter((key) => !allowedKeys.includes(key));

  if (unknownKeys.length > 0) {
    throw new ApiError(400, 'invalid_request', 'The request contains unsupported fields.', {
      fields: unknownKeys,
    });
  }
}

function validateNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new ApiError(400, 'invalid_request', `${field} must be a number from 0 to 100.`, {
      field,
    });
  }

  return value;
}

function validateBoundedNumber(value: unknown, field: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new ApiError(400, 'invalid_request', `${field} must be a number from ${minimum} to ${maximum}.`, {
      field,
    });
  }

  return value;
}

function validateTargetIds(value: unknown, allowEmpty = false): 'all' | string[] {
  if (value === 'all') {
    return value;
  }

  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || !value.every((id) => typeof id === 'string')) {
    throw new ApiError(400, 'invalid_request', 'ids must be "all" or an array of light IDs.', {
      field: 'ids',
    });
  }

  const ids = value.map((id) => validateLightId(id));
  if (new Set(ids).size !== ids.length) {
    throw new ApiError(400, 'invalid_request', 'ids must not contain duplicates.', { field: 'ids' });
  }

  return ids;
}

function validateSceneTargetIds(value: unknown, allowEmpty = false): SceneTargetIds {
  if (value === 'guests') return value;
  return validateTargetIds(value, allowEmpty);
}

function validateHitTargetIds(value: unknown): HitResource['ids'] {
  if (value === 'fixtures') return value;
  return validateSceneTargetIds(value);
}

export function validateLightId(value: string): string {
  if (!LIGHT_ID_PATTERN.test(value)) {
    throw new ApiError(
      400,
      'invalid_light_id',
      'Light IDs must be 1–64 characters using letters, numbers, underscores, or hyphens.',
      { value },
    );
  }

  return value;
}

export function validateSceneId(value: unknown): string {
  if (typeof value !== 'string' || !SCENE_ID_PATTERN.test(value.trim())) {
    throw new ApiError(
      400,
      'invalid_scene_id',
      'Cue IDs must be 1 to 64 letters, numbers, dots, underscores, or hyphens.',
      { field: 'id' },
    );
  }
  return value.trim();
}

export function validateCueStackId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new ApiError(400, 'invalid_cue_stack_id', 'Cue stack IDs must use 1–64 letters, numbers, underscores, or hyphens.', { field: 'stackId' });
  }
  return value;
}

export function validateName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid_request', 'name must be a string.', { field: 'name' });
  }

  const name = value.trim();
  if (name.length < 1 || name.length > 80) {
    throw new ApiError(400, 'invalid_request', 'name must contain 1–80 characters.', {
      field: 'name',
    });
  }

  return name;
}

export function normalizeColor(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length !== 3 || !value.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)) {
      throw new ApiError(400, 'invalid_request', 'color as RGB must be an array of three integers from 0 to 255.', { field: 'color' });
    }
    return `#${value.map((channel) => (channel as number).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }
  if (typeof value !== 'string') {
    throw new ApiError(400, 'invalid_request', 'color must be a CSS hex string or an RGB array [red, green, blue].', { field: 'color' });
  }

  const match = value.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) {
    throw new ApiError(400, 'invalid_request', 'color must be a three- or six-digit CSS hex color.', {
      field: 'color',
    });
  }

  const hex = match[1].toUpperCase();
  const expanded = hex.length === 3 ? [...hex].map((part) => `${part}${part}`).join('') : hex;
  return `#${expanded}`;
}

export interface DimmerActionInput {
  action: 'increase' | 'decrease' | 'toggle' | 'on' | 'off';
  percent: number;
  fadeMs: number;
}

export function validateDimmerAction(value: unknown): DimmerActionInput {
  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, ['action', 'percent', 'fadeMs']);
  if (!['increase', 'decrease', 'toggle', 'on', 'off'].includes(record.action as string)) {
    throw new ApiError(400, 'invalid_request', 'action must be increase, decrease, toggle, on, or off.', { field: 'action' });
  }
  return {
    action: record.action as DimmerActionInput['action'],
    percent: record.percent === undefined ? 10 : validateBoundedNumber(record.percent, 'percent', 0, 100),
    fadeMs: record.fadeMs === undefined ? 0 : validateBoundedNumber(record.fadeMs, 'fadeMs', 0, 60_000),
  };
}

export function validateCueFadeOverride(value: unknown): { fadeMs?: number } {
  const record = asRecord(value, 'The cue action request');
  rejectUnknownKeys(record, ['fadeMs']);
  return record.fadeMs === undefined
    ? {}
    : { fadeMs: validateBoundedNumber(record.fadeMs, 'fadeMs', 0, 60_000) };
}

function validateVisualLayers(value: unknown): VisualEffectLayer[] {
  if (!Array.isArray(value) || value.length > 8) {
    throw new ApiError(400, 'invalid_request', 'layers must be a list of up to 8 visual layers.', { field: 'layers' });
  }
  return value.map((entry, index) => {
    const record = asRecord(entry, `layers[${index}]`);
    rejectUnknownKeys(record, ['id', 'pattern', 'direction', 'color', 'opacity', 'density', 'size', 'speed']);
    if (typeof record.id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(record.id)) {
      throw new ApiError(400, 'invalid_request', `layers[${index}].id must be a short identifier.`, { field: 'layers' });
    }
    if (!VISUAL_LAYER_PATTERNS.includes(record.pattern as (typeof VISUAL_LAYER_PATTERNS)[number])) {
      throw new ApiError(400, 'invalid_request', `layers[${index}].pattern must be snowflakes, squares, orbit, or bar-sweep.`, { field: 'layers' });
    }
    if (record.direction !== undefined && !['top-to-bottom', 'bottom-to-top', 'left-to-right', 'right-to-left'].includes(record.direction as string)) {
      throw new ApiError(400, 'invalid_request', `layers[${index}].direction must be top-to-bottom, bottom-to-top, left-to-right, or right-to-left.`, { field: 'layers' });
    }
    if (!Number.isInteger(record.density)) {
      throw new ApiError(400, 'invalid_request', `layers[${index}].density must be an integer from 1 to 120.`, { field: 'layers' });
    }
    return {
      id: record.id,
      pattern: record.pattern as VisualEffectLayer['pattern'],
      ...(record.direction === undefined ? {} : { direction: record.direction as VisualEffectLayer['direction'] }),
      color: normalizeColor(record.color),
      opacity: validateNumber(record.opacity, `layers[${index}].opacity`),
      density: validateBoundedNumber(record.density, `layers[${index}].density`, 1, 120),
      size: validateBoundedNumber(record.size, `layers[${index}].size`, 8, 100),
      speed: validateNumber(record.speed, `layers[${index}].speed`),
    };
  });
}

function validateWledConfig(value: unknown): WledFixtureConfig {
  const record = asRecord(value, 'wled');
  rejectUnknownKeys(record, ['url', 'segment']);
  if (typeof record.url !== 'string') {
    throw new ApiError(400, 'invalid_request', 'wled.url must be an HTTP or HTTPS URL.', { field: 'wled.url' });
  }

  let url: URL;
  try {
    url = new URL(record.url.trim());
  } catch {
    throw new ApiError(400, 'invalid_request', 'wled.url must be an HTTP or HTTPS URL.', { field: 'wled.url' });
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
      'wled.url must be a plain HTTP or HTTPS address without credentials, query text, or a fragment.',
      { field: 'wled.url' },
    );
  }

  const segment = record.segment === undefined ? 0 : record.segment;
  if (!Number.isInteger(segment) || (segment as number) < 0 || (segment as number) > 255) {
    throw new ApiError(400, 'invalid_request', 'wled.segment must be an integer from 0 to 255.', {
      field: 'wled.segment',
    });
  }

  return { url: url.toString().replace(/\/$/, ''), segment: segment as number };
}

export function validateCreateLight(value: unknown): CreateLightInput {
  if (value === undefined || value === null) {
    return {};
  }

  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, ['id', 'name', 'fixtureNumber', 'kind', 'wled', 'dmx', 'artnet']);

  const input: CreateLightInput = {};
  if (record.id !== undefined) {
    if (typeof record.id !== 'string') {
      throw new ApiError(400, 'invalid_request', 'id must be a string.', { field: 'id' });
    }
    input.id = validateLightId(record.id);
  }
  if (record.name !== undefined) {
    input.name = validateName(record.name);
  }
  if (record.fixtureNumber !== undefined) {
    if (!Number.isInteger(record.fixtureNumber) || (record.fixtureNumber as number) < 1 || (record.fixtureNumber as number) > 9999) {
      throw new ApiError(400, 'invalid_request', 'fixtureNumber must be an integer from 1 to 9999.', { field: 'fixtureNumber' });
    }
    input.fixtureNumber = record.fixtureNumber as number;
  }
  if (record.kind !== undefined && record.kind !== 'display' && record.kind !== 'wled' && record.kind !== 'dmx' && record.kind !== 'artnet') {
    throw new ApiError(400, 'invalid_request', 'kind must be "display", "wled", "dmx", or "artnet".', { field: 'kind' });
  }
  const kind = record.kind ?? 'display';
  if (kind === 'wled') {
    if (record.wled === undefined) {
      throw new ApiError(400, 'invalid_request', 'wled is required when kind is "wled".', { field: 'wled' });
    }
    input.kind = 'wled';
    input.wled = validateWledConfig(record.wled);
  } else if (record.wled !== undefined) {
    throw new ApiError(400, 'invalid_request', 'wled can only be provided when kind is "wled".', { field: 'wled' });
  }
  if (kind === 'dmx') {
    if (record.dmx === undefined) throw new ApiError(400, 'invalid_request', 'dmx is required when kind is "dmx".', { field: 'dmx' });
    input.kind = 'dmx';
    input.dmx = validateDmxFixtureConfig(record.dmx);
  } else if (record.dmx !== undefined) {
    throw new ApiError(400, 'invalid_request', 'dmx can only be provided when kind is "dmx".', { field: 'dmx' });
  }
  if (kind === 'artnet') {
    if (record.artnet === undefined) throw new ApiError(400, 'invalid_request', 'artnet is required when kind is "artnet".', { field: 'artnet' });
    input.kind = 'artnet';
    input.artnet = validateArtNetFixtureConfig(record.artnet);
  } else if (record.artnet !== undefined) {
    throw new ApiError(400, 'invalid_request', 'artnet can only be provided when kind is "artnet".', { field: 'artnet' });
  }

  return input;
}

export function validateLightPatch(value: unknown): LightPatch {
  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, [
    'name',
    'fixtureNumber',
    'on',
    'brightness',
    'color',
    'colors',
    'colorTransition',
    'colorTransitions',
    'colorStepMs',
    'pattern',
    'speed',
    'fadeMs',
    'phaseOffset',
    'expectedRevision',
    'mediaUrl',
    'mediaKind',
    'mediaOpacity',
    'layers',
  ]);

  if (Object.keys(record).length === 0) {
    throw new ApiError(400, 'invalid_request', 'Provide at least one field to update.');
  }

  const patch: LightPatch = {};
  if (record.name !== undefined) {
    patch.name = validateName(record.name);
  }
  if (record.on !== undefined) {
    if (typeof record.on !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'on must be a boolean.', { field: 'on' });
    }
    patch.on = record.on;
  }
  if (record.brightness !== undefined) {
    patch.brightness = validateNumber(record.brightness, 'brightness');
  }
  if (record.color !== undefined) {
    patch.color = normalizeColor(record.color);
  }
  if (record.colors !== undefined) {
    if (record.colors === null) {
      patch.colors = null;
    } else if (!Array.isArray(record.colors) || record.colors.length < 2 || record.colors.length > 8) {
      throw new ApiError(400, 'invalid_request', 'colors must contain between 2 and 8 hex colours.', { field: 'colors' });
    } else {
      patch.colors = record.colors.map(normalizeColor);
    }
  }
  if (record.colorTransition !== undefined) {
    if (!['snap', 'fade', 'ramp-up', 'ramp-down', 'ramp'].includes(record.colorTransition as string)) {
      throw new ApiError(400, 'invalid_request', 'colorTransition must be snap, fade, ramp-up, or ramp-down.', { field: 'colorTransition' });
    }
    patch.colorTransition = (record.colorTransition === 'ramp' ? 'ramp-up' : record.colorTransition) as ColorTransition;
  }
  if (record.colorTransitions !== undefined) {
    if (record.colorTransitions === null) {
      patch.colorTransitions = null;
    } else if (!Array.isArray(record.colorTransitions) || record.colorTransitions.length < 2 || record.colorTransitions.length > 8) {
      throw new ApiError(400, 'invalid_request', 'colorTransitions must contain between 2 and 8 transition values.', { field: 'colorTransitions' });
    } else {
      patch.colorTransitions = record.colorTransitions.map((transition, index) => {
        if (!['snap', 'fade', 'ramp-up', 'ramp-down', 'ramp'].includes(transition as string)) {
          throw new ApiError(400, 'invalid_request', `colorTransitions[${index}] must be snap, fade, ramp-up, or ramp-down.`, { field: `colorTransitions[${index}]` });
        }
        return (transition === 'ramp' ? 'ramp-up' : transition) as ColorTransition;
      });
      if (record.colors !== undefined && Array.isArray(record.colors) && record.colorTransitions.length !== record.colors.length) {
        throw new ApiError(400, 'invalid_request', 'colorTransitions must contain one transition for each colour.', { field: 'colorTransitions' });
      }
    }
  }
  if (record.colorStepMs !== undefined) {
    if (!Number.isInteger(record.colorStepMs)) {
      throw new ApiError(400, 'invalid_request', 'colorStepMs must be an integer from 100 to 60000 milliseconds.', { field: 'colorStepMs' });
    }
    patch.colorStepMs = validateBoundedNumber(record.colorStepMs, 'colorStepMs', 100, 60_000);
  }
  if (record.fixtureNumber !== undefined) {
    if (!Number.isInteger(record.fixtureNumber) || (record.fixtureNumber as number) < 1 || (record.fixtureNumber as number) > 9999) {
      throw new ApiError(400, 'invalid_request', 'fixtureNumber must be an integer from 1 to 9999.', { field: 'fixtureNumber' });
    }
    patch.fixtureNumber = record.fixtureNumber as number;
  }
  if (record.pattern !== undefined) {
    if (!isPattern(record.pattern)) {
      throw new ApiError(
        400,
        'invalid_request',
        'pattern must be a supported WebGlow pattern.',
        {
        field: 'pattern',
        },
      );
    }
    patch.pattern = record.pattern;
  }
  if (record.speed !== undefined) {
    patch.speed = validateNumber(record.speed, 'speed');
  }
  if (record.fadeMs !== undefined) {
    patch.fadeMs = validateBoundedNumber(record.fadeMs, 'fadeMs', 0, 60_000);
  }
  if (record.phaseOffset !== undefined) {
    patch.phaseOffset = validateBoundedNumber(record.phaseOffset, 'phaseOffset', 0, 1);
  }
  if (record.mediaUrl !== undefined) {
    if (record.mediaUrl !== null && (typeof record.mediaUrl !== 'string' || !/^\/media\/[0-9a-f-]{36}\.(jpg|png|webp|gif|mp4|webm)$/i.test(record.mediaUrl))) {
      throw new ApiError(400, 'invalid_request', 'mediaUrl must be a WebGlow media asset path or null.', { field: 'mediaUrl' });
    }
    patch.mediaUrl = record.mediaUrl as string | null;
  }
  if (record.mediaKind !== undefined) {
    if (record.mediaKind !== null && record.mediaKind !== 'image' && record.mediaKind !== 'video') {
      throw new ApiError(400, 'invalid_request', 'mediaKind must be image, video, or null.', { field: 'mediaKind' });
    }
    patch.mediaKind = record.mediaKind as 'image' | 'video' | null;
  }
  if (record.mediaOpacity !== undefined) {
    patch.mediaOpacity = validateNumber(record.mediaOpacity, 'mediaOpacity');
  }
  if (record.layers !== undefined) {
    patch.layers = record.layers === null ? null : validateVisualLayers(record.layers);
  }
  if (record.expectedRevision !== undefined) {
    if (!Number.isInteger(record.expectedRevision) || (record.expectedRevision as number) < 0) {
      throw new ApiError(400, 'invalid_request', 'expectedRevision must be a non-negative integer.', {
        field: 'expectedRevision',
      });
    }
    patch.expectedRevision = record.expectedRevision as number;
  }

  return patch;
}

export function validateBatchLightPatch(value: unknown): BatchLightPatchInput {
  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, ['ids', 'state', 'direction']);
  const ids = validateTargetIds(record.ids);
  const state = validateLightPatch(record.state);
  if (state.name !== undefined || state.expectedRevision !== undefined) {
    throw new ApiError(400, 'invalid_request', 'Batch state can only change light output fields.', { field: 'state' });
  }
  if (record.direction !== undefined && !EFFECT_DIRECTIONS.includes(record.direction as (typeof EFFECT_DIRECTIONS)[number])) {
    throw new ApiError(400, 'invalid_request', 'direction must be a supported fixture or section direction.', { field: 'direction' });
  }
  if (state.fixtureNumber !== undefined) throw new ApiError(400, 'invalid_request', 'Batch state cannot change fixture numbers.', { field: 'state.fixtureNumber' });
  return { ids, state, ...(record.direction === undefined ? {} : { direction: record.direction as EffectDirection }) };
}

export function validateChase(value: unknown): ChaseInput {
  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, ['ids', 'speed', 'fadeMs', 'color', 'on', 'direction']);
  const ids = validateTargetIds(record.ids);
  const speed = validateNumber(record.speed, 'speed');
  const fadeMs =
    record.fadeMs === undefined ? 0 : validateBoundedNumber(record.fadeMs, 'fadeMs', 0, 60_000);
  const input: ChaseInput = { ids, speed, fadeMs };
  if (record.color !== undefined) {
    input.color = normalizeColor(record.color);
  }
  if (record.on !== undefined) {
    if (typeof record.on !== 'boolean') {
      throw new ApiError(400, 'invalid_request', 'on must be a boolean.', { field: 'on' });
    }
    input.on = record.on;
  }
  if (record.direction !== undefined) {
    if (!EFFECT_DIRECTIONS.includes(record.direction as (typeof EFFECT_DIRECTIONS)[number])) {
      throw new ApiError(400, 'invalid_request', 'direction must be a supported fixture or section direction.', { field: 'direction' });
    }
    input.direction = record.direction as EffectDirection;
  }
  return input;
}

export function validateCreateScene(value: unknown, allowEmptyIds = false): CreateSceneInput {
  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, ['id', 'name', 'label', 'notes', 'stackId', 'ids', 'state', 'fixtureStates', 'attributeTimings', 'delayMs', 'fadeOutMs', 'followCueId', 'followDelayMs', 'scaleEffect', 'effectDirection']);
  const id = validateSceneId(record.id);
  const ids = validateSceneTargetIds(record.ids, allowEmptyIds);
  const state = validateLightPatch(record.state);
  if (state.name !== undefined || state.fixtureNumber !== undefined || state.expectedRevision !== undefined || state.phaseOffset !== undefined) {
    throw new ApiError(400, 'invalid_request', 'Cue state can only include output fields.', { field: 'state' });
  }
  if (record.scaleEffect !== undefined && typeof record.scaleEffect !== 'boolean') {
    throw new ApiError(400, 'invalid_request', 'scaleEffect must be a boolean.', { field: 'scaleEffect' });
  }
  if (record.effectDirection !== undefined && !EFFECT_DIRECTIONS.includes(record.effectDirection as (typeof EFFECT_DIRECTIONS)[number])) {
    throw new ApiError(400, 'invalid_request', 'effectDirection must be a supported fixture or section direction.', { field: 'effectDirection' });
  }
  const input: CreateSceneInput = {
    id,
    ids,
    state,
    ...(record.fixtureStates === undefined ? {} : { fixtureStates: validateSceneFixtureStates(record.fixtureStates) as Record<string, SceneFixturePatch> }),
    ...(record.scaleEffect === undefined ? {} : { scaleEffect: record.scaleEffect as boolean }),
    ...(record.effectDirection === undefined ? {} : { effectDirection: record.effectDirection as EffectDirection }),
  };
  if (record.name !== undefined) {
    input.name = validateName(record.name);
  }
  if (record.label !== undefined) input.label = validateName(record.label);
  if (record.notes !== undefined) input.notes = validateText(record.notes, 'notes', 2_000);
  if (record.stackId !== undefined) input.stackId = validateCueStackId(record.stackId);
  if (record.attributeTimings !== undefined) input.attributeTimings = validateCueAttributeTimings(record.attributeTimings);
  if (record.delayMs !== undefined) input.delayMs = validateBoundedNumber(record.delayMs, 'delayMs', 0, 60_000);
  if (record.fadeOutMs !== undefined) input.fadeOutMs = validateBoundedNumber(record.fadeOutMs, 'fadeOutMs', 0, 60_000);
  if (record.followCueId !== undefined) input.followCueId = validateSceneId(record.followCueId);
  if (record.followDelayMs !== undefined) input.followDelayMs = validateBoundedNumber(record.followDelayMs, 'followDelayMs', 0, 600_000);
  return input;
}

export function validateUpdateScene(value: unknown): UpdateSceneInput {
  const record = asRecord(value, 'The request body');
  rejectUnknownKeys(record, ['name', 'label', 'notes', 'stackId', 'ids', 'state', 'fixtureStates', 'stateMode', 'attributeTimings', 'delayMs', 'fadeOutMs', 'followCueId', 'followDelayMs', 'scaleEffect', 'effectDirection']);
  const input: UpdateSceneInput = {};
  if (record.name !== undefined) input.name = validateName(record.name);
  if (record.label !== undefined) input.label = validateName(record.label);
  if (record.notes !== undefined) input.notes = validateText(record.notes, 'notes', 2_000);
  if (record.stackId !== undefined) input.stackId = validateCueStackId(record.stackId);
  if (record.ids !== undefined) input.ids = validateSceneTargetIds(record.ids, true);
  if (record.stateMode !== undefined) {
    if (record.stateMode !== 'merge' && record.stateMode !== 'replace') {
      throw new ApiError(400, 'invalid_request', 'stateMode must be "merge" or "replace".', { field: 'stateMode' });
    }
    if (record.state === undefined && record.fixtureStates === undefined) throw new ApiError(400, 'invalid_request', 'stateMode can only be provided when state or fixtureStates is included.', { field: 'stateMode' });
    input.stateMode = record.stateMode;
  }
  if (record.state !== undefined) {
    const rawState = asRecord(record.state, 'state');
    const clearColor = Object.hasOwn(rawState, 'color') && rawState.color === null;
    const state = validateLightPatch(clearColor ? { ...rawState, color: undefined } : rawState);
    if (state.name !== undefined || state.fixtureNumber !== undefined || state.expectedRevision !== undefined || state.phaseOffset !== undefined) {
      throw new ApiError(400, 'invalid_request', 'Cue state can only include output fields.', { field: 'state' });
    }
    input.state = { ...state, ...(clearColor ? { color: null } : {}) };
  }
  if (record.fixtureStates !== undefined) input.fixtureStates = validateSceneFixtureStates(record.fixtureStates, true);
  if (record.scaleEffect !== undefined) {
    if (typeof record.scaleEffect !== 'boolean') throw new ApiError(400, 'invalid_request', 'scaleEffect must be a boolean.', { field: 'scaleEffect' });
    input.scaleEffect = record.scaleEffect;
  }
  if (record.effectDirection !== undefined) {
    if (!EFFECT_DIRECTIONS.includes(record.effectDirection as (typeof EFFECT_DIRECTIONS)[number])) throw new ApiError(400, 'invalid_request', 'effectDirection must be a supported fixture or section direction.', { field: 'effectDirection' });
    input.effectDirection = record.effectDirection as CreateSceneInput['effectDirection'];
  }
  if (record.attributeTimings !== undefined) input.attributeTimings = validateCueAttributeTimings(record.attributeTimings);
  if (record.delayMs !== undefined) input.delayMs = validateBoundedNumber(record.delayMs, 'delayMs', 0, 60_000);
  if (record.fadeOutMs !== undefined) input.fadeOutMs = validateBoundedNumber(record.fadeOutMs, 'fadeOutMs', 0, 60_000);
  if (record.followCueId === null) input.followCueId = null;
  else if (record.followCueId !== undefined) input.followCueId = validateSceneId(record.followCueId);
  if (record.followDelayMs !== undefined) input.followDelayMs = validateBoundedNumber(record.followDelayMs, 'followDelayMs', 0, 600_000);
  if (!Object.keys(input).length) throw new ApiError(400, 'invalid_request', 'Provide at least one cue field to update.');
  return input;
}

function validateSceneFixtureStates(value: unknown, allowClearColor = false): Record<string, SceneFixturePatchUpdate> {
  const record = asRecord(value, 'fixtureStates');
  const entries = Object.entries(record);
  if (!entries.length || entries.length > 512) {
    throw new ApiError(400, 'invalid_request', 'fixtureStates must contain patches for between 1 and 512 fixtures.', { field: 'fixtureStates' });
  }
  const fixtureStates: Record<string, SceneFixturePatchUpdate> = {};
  for (const [rawId, value] of entries) {
    const id = validateLightId(rawId);
    const rawPatch = asRecord(value, `fixtureStates.${id}`);
    const clearColor = allowClearColor && Object.hasOwn(rawPatch, 'color') && rawPatch.color === null;
    const patch = validateLightPatch(clearColor ? { ...rawPatch, color: undefined } : rawPatch);
    if (patch.name !== undefined || patch.fixtureNumber !== undefined || patch.expectedRevision !== undefined || patch.phaseOffset !== undefined) {
      throw new ApiError(400, 'invalid_request', 'Fixture cue patches can only include output fields.', { field: `fixtureStates.${id}` });
    }
    fixtureStates[id] = { ...patch, ...(clearColor ? { color: null } : {}) };
  }
  return fixtureStates;
}

function validateText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) throw new ApiError(400, 'invalid_request', `${field} must be text up to ${maximum} characters.`, { field });
  return value.trim();
}

function validateCueAttributeTimings(value: unknown): Partial<Record<CueAttribute, CueAttributeTiming>> {
  const record = asRecord(value, 'attributeTimings');
  rejectUnknownKeys(record, ['intensity', 'colour', 'effect', 'media']);
  const result: Partial<Record<CueAttribute, CueAttributeTiming>> = {};
  for (const key of ['intensity', 'colour', 'effect', 'media'] as const) {
    if (record[key] === undefined) continue;
    const timing = asRecord(record[key], `attributeTimings.${key}`);
    rejectUnknownKeys(timing, ['fadeMs', 'delayMs']);
    result[key] = {
      fadeMs: validateBoundedNumber(timing.fadeMs ?? 0, `attributeTimings.${key}.fadeMs`, 0, 60_000),
      delayMs: validateBoundedNumber(timing.delayMs ?? 0, `attributeTimings.${key}.delayMs`, 0, 600_000),
    };
  }
  return result;
}

function timecodeDayFrames(rate: TimecodeRate): number {
  const nominal = rate === '23.976' || rate === '24' ? 24 : rate === '25' ? 25 : 30;
  const drop = rate === '29.97df' ? 2 : 0;
  return nominal * 86_400 - drop * (1_440 - 144);
}

function validateTimelineId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new ApiError(400, 'invalid_timecode_program', `${field} must be 1–64 letters, numbers, underscores, or hyphens.`, { field });
  }
  return value;
}

function validateTimelineFrame(value: unknown, field: string, maximum: number, allowEnd = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (allowEnd ? value > maximum : value >= maximum)) {
    throw new ApiError(400, 'invalid_timecode_program', `${field} must be a position within the 24-hour timecode day.`, { field });
  }
  return Math.round(value * 1_000) / 1_000;
}

function validateTimelineTime(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 86_400_000) {
    throw new ApiError(400, 'invalid_timecode_program', `${field} must be milliseconds within the 24-hour timecode day.`, { field });
  }
  return Math.round(value * 1_000) / 1_000;
}

function validateMarker(value: unknown, field: string, maximum: number): TimecodeMarker {
  const marker = asRecord(value, field);
  rejectUnknownKeys(marker, ['id', 'frame', 'timeMs', 'name']);
  return {
    id: validateTimelineId(marker.id, `${field}.id`),
    frame: validateTimelineFrame(marker.frame, `${field}.frame`, maximum),
    ...(marker.timeMs === undefined ? {} : { timeMs: validateTimelineTime(marker.timeMs, `${field}.timeMs`) }),
    name: validateName(marker.name),
  };
}

function validateTimelineEvents(value: unknown, field: string, maximum: number): TimecodeSequence['events'] {
  if (!Array.isArray(value) || value.length > 4_000) {
    throw new ApiError(400, 'invalid_timecode_program', `${field} must contain no more than 4,000 timeline events.`, { field });
  }
  const seen = new Set<string>();
  return value.map((entry, eventIndex) => {
    const eventField = `${field}[${eventIndex}]`;
    const event = asRecord(entry, eventField);
    rejectUnknownKeys(event, ['id', 'frame', 'timeMs', 'type', 'cueId', 'stackId', 'chaseId', 'hitId', 'ids', 'state', 'label', 'durationMs']);
    const id = validateTimelineId(event.id, `${eventField}.id`);
    if (seen.has(id)) throw new ApiError(400, 'invalid_timecode_program', 'Timeline event IDs must be unique within each track.', { field });
    seen.add(id);
    const type = (event.type ?? 'cue') as TimecodeEventType;
    if (!['cue', 'stack', 'chase', 'hit', 'blackout', 'flash', 'snapshot'].includes(type)) throw new ApiError(400, 'invalid_timecode_program', `${eventField}.type is unsupported.`, { field: `${eventField}.type` });
    const eventTarget: Record<string, unknown> = {};
    if (type === 'cue') eventTarget.cueId = validateSceneId(event.cueId);
    if (type === 'stack') eventTarget.stackId = validateCueStackId(event.stackId);
    if (type === 'chase') eventTarget.chaseId = validateTimelineId(event.chaseId, `${eventField}.chaseId`);
    if (type === 'hit') eventTarget.hitId = validateTimelineId(event.hitId, `${eventField}.hitId`);
    if (type === 'snapshot') {
      const ids = validateSceneTargetIds(event.ids);
      const state = validateLightPatch(event.state);
      if (state.name !== undefined || state.fixtureNumber !== undefined || state.expectedRevision !== undefined) {
        throw new ApiError(400, 'invalid_timecode_program', `${eventField}.state can only contain lighting output fields.`, { field: `${eventField}.state` });
      }
      eventTarget.ids = ids;
      eventTarget.state = state;
    } else if (event.ids !== undefined || event.state !== undefined) {
      throw new ApiError(400, 'invalid_timecode_program', `${eventField}.ids and state are only valid for snapshot events.`, { field: eventField });
    }
    const frame = validateTimelineFrame(event.frame, `${eventField}.frame`, maximum);
    return {
      id,
      frame,
      ...(event.timeMs === undefined ? {} : { timeMs: validateTimelineTime(event.timeMs, `${eventField}.timeMs`) }),
      type,
      ...eventTarget,
      ...(event.label === undefined ? {} : { label: validateText(event.label, `${eventField}.label`, 80) }),
      ...(event.durationMs === undefined ? {} : { durationMs: validateBoundedNumber(event.durationMs, `${eventField}.durationMs`, 0, 86_400_000) }),
    };
  }).sort((left, right) => (left.timeMs ?? left.frame) - (right.timeMs ?? right.frame));
}

function validateSequence(value: unknown, field: string, maximum: number): TimecodeSequence {
  const sequence = asRecord(value, field);
  rejectUnknownKeys(sequence, ['id', 'name', 'sourceStartFrame', 'stackIds', 'triggerMode', 'loop', 'loopCount', 'endFrame', 'durationMs', 'markers', 'events']);
  const id = validateTimelineId(sequence.id, `${field}.id`);
  const name = validateName(sequence.name);
  const sourceStartFrame = sequence.sourceStartFrame === undefined ? undefined : validateTimelineFrame(sequence.sourceStartFrame, `${field}.sourceStartFrame`, maximum);
  let stackIds: string[] | undefined;
  if (sequence.stackIds !== undefined) {
    if (!Array.isArray(sequence.stackIds) || sequence.stackIds.length > 128) throw new ApiError(400, 'invalid_timecode_program', `${field}.stackIds must be a list of up to 128 cue stacks.`, { field: `${field}.stackIds` });
    stackIds = sequence.stackIds.map((stackId) => validateCueStackId(stackId));
    if (new Set(stackIds).size !== stackIds.length) throw new ApiError(400, 'invalid_timecode_program', `${field}.stackIds must be unique.`, { field: `${field}.stackIds` });
  }
  const triggerMode = sequence.triggerMode ?? 'manual';
  if (triggerMode !== 'manual' && triggerMode !== 'automatic') throw new ApiError(400, 'invalid_timecode_program', `${field}.triggerMode must be manual or automatic.`, { field: `${field}.triggerMode` });
  if (sequence.loop !== undefined && typeof sequence.loop !== 'boolean') throw new ApiError(400, 'invalid_timecode_program', `${field}.loop must be a boolean.`, { field: `${field}.loop` });
  const loopCount = sequence.loopCount === undefined ? undefined : validateBoundedNumber(sequence.loopCount, `${field}.loopCount`, 0, 1_000);
  if (loopCount !== undefined && !Number.isInteger(loopCount)) throw new ApiError(400, 'invalid_timecode_program', `${field}.loopCount must be a whole number.`, { field: `${field}.loopCount` });
  const endFrame = sequence.endFrame === undefined ? undefined : validateTimelineFrame(sequence.endFrame, `${field}.endFrame`, maximum, true);
  const durationMs = sequence.durationMs === undefined ? undefined : validateTimelineTime(sequence.durationMs, `${field}.durationMs`);
  const events = validateTimelineEvents(sequence.events, `${field}.events`, maximum);
  let markers: TimecodeMarker[] | undefined;
  if (sequence.markers !== undefined) {
    if (!Array.isArray(sequence.markers) || sequence.markers.length > 256) throw new ApiError(400, 'invalid_timecode_program', `${field}.markers must contain no more than 256 markers.`, { field: `${field}.markers` });
    markers = sequence.markers.map((marker, index) => validateMarker(marker, `${field}.markers[${index}]`, maximum));
    if (new Set(markers.map((marker) => marker.id)).size !== markers.length) throw new ApiError(400, 'invalid_timecode_program', `${field}.markers IDs must be unique.`, { field: `${field}.markers` });
  }
  return {
    id,
    name,
    ...(sourceStartFrame === undefined ? {} : { sourceStartFrame }),
    ...(stackIds === undefined ? {} : { stackIds }),
    triggerMode,
    ...(sequence.loop === undefined ? {} : { loop: sequence.loop }),
    ...(loopCount === undefined ? {} : { loopCount }),
    ...(endFrame === undefined ? {} : { endFrame }),
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(markers === undefined ? {} : { markers }),
    events,
  };
}

function validateChaseResource(value: unknown, field: string): ChaseResource {
  const chase = asRecord(value, field);
  rejectUnknownKeys(chase, ['id', 'name', 'fixtureIds', 'fixtureGroupId', 'fixtureOrder', 'steps', 'direction', 'bpm', 'rateMultiplier', 'repetitions', 'infinite', 'width', 'phase', 'updatedAt']);
  const id = validateTimelineId(chase.id, `${field}.id`);
  const name = validateName(chase.name);
  const fixtureIds = validateTargetIds(chase.fixtureIds);
  let fixtureOrder: string[] | undefined;
  if (chase.fixtureOrder !== undefined) {
    if (!Array.isArray(chase.fixtureOrder) || chase.fixtureOrder.length > 512 || !chase.fixtureOrder.every((id) => typeof id === 'string')) throw new ApiError(400, 'invalid_timecode_program', `${field}.fixtureOrder must be a list of up to 512 fixture IDs.`, { field: `${field}.fixtureOrder` });
    fixtureOrder = chase.fixtureOrder.map((id) => validateLightId(id as string));
    if (new Set(fixtureOrder).size !== fixtureOrder.length) throw new ApiError(400, 'invalid_timecode_program', `${field}.fixtureOrder must not contain duplicates.`, { field: `${field}.fixtureOrder` });
    if (fixtureIds !== 'all' && fixtureOrder.some((id) => !fixtureIds.includes(id))) throw new ApiError(400, 'invalid_timecode_program', `${field}.fixtureOrder must only contain fixtures in fixtureIds.`, { field: `${field}.fixtureOrder` });
  }
  const direction = chase.direction as ChaseDirection;
  if (!['forward', 'reverse', 'bounce', 'random'].includes(direction)) throw new ApiError(400, 'invalid_timecode_program', `${field}.direction is unsupported.`, { field: `${field}.direction` });
  if (!Array.isArray(chase.steps) || chase.steps.length < 1 || chase.steps.length > 256) throw new ApiError(400, 'invalid_timecode_program', `${field}.steps must contain 1–256 steps.`, { field: `${field}.steps` });
  const steps = chase.steps.map((entry, index) => {
    const stepField = `${field}.steps[${index}]`;
    const step = asRecord(entry, stepField);
    rejectUnknownKeys(step, ['id', 'state', 'durationMs', 'transitionMs']);
    const state = validateLightPatch(step.state);
    if (state.name !== undefined || state.fixtureNumber !== undefined || state.expectedRevision !== undefined || state.phaseOffset !== undefined) throw new ApiError(400, 'invalid_timecode_program', `${stepField}.state can only include output fields.`, { field: `${stepField}.state` });
    return {
      id: validateTimelineId(step.id, `${stepField}.id`),
      state,
      ...(step.durationMs === undefined ? {} : { durationMs: validateBoundedNumber(step.durationMs, `${stepField}.durationMs`, 50, 60_000) }),
      ...(step.transitionMs === undefined ? {} : { transitionMs: validateBoundedNumber(step.transitionMs, `${stepField}.transitionMs`, 0, 60_000) }),
    };
  });
  const bpm = chase.bpm === undefined ? undefined : validateBoundedNumber(chase.bpm, `${field}.bpm`, 20, 300);
  const rateMultiplier = chase.rateMultiplier === undefined ? 1 : validateBoundedNumber(chase.rateMultiplier, `${field}.rateMultiplier`, 0.1, 8);
  const repetitions = chase.repetitions === undefined ? 1 : validateBoundedNumber(chase.repetitions, `${field}.repetitions`, 1, 1_000);
  const width = chase.width === undefined ? 1 : validateBoundedNumber(chase.width, `${field}.width`, 1, 512);
  const phase = chase.phase === undefined ? 0 : validateBoundedNumber(chase.phase, `${field}.phase`, 0, 1);
  if (!Number.isInteger(repetitions) || !Number.isInteger(width)) throw new ApiError(400, 'invalid_timecode_program', `${field}.repetitions and width must be whole numbers.`, { field });
  if (chase.infinite !== undefined && typeof chase.infinite !== 'boolean') throw new ApiError(400, 'invalid_timecode_program', `${field}.infinite must be a boolean.`, { field: `${field}.infinite` });
  if (chase.fixtureGroupId !== undefined) validateTimelineId(chase.fixtureGroupId, `${field}.fixtureGroupId`);
  return {
    id,
    name,
    fixtureIds,
    ...(chase.fixtureGroupId === undefined ? {} : { fixtureGroupId: chase.fixtureGroupId as string }),
    ...(fixtureOrder === undefined ? {} : { fixtureOrder }),
    steps,
    direction,
    ...(bpm === undefined ? {} : { bpm }),
    rateMultiplier,
    repetitions,
    infinite: chase.infinite === true,
    width,
    phase,
    updatedAt: typeof chase.updatedAt === 'string' ? chase.updatedAt : new Date().toISOString(),
  };
}

function validateHitResource(value: unknown, field: string): HitResource {
  const hit = asRecord(value, field);
  rejectUnknownKeys(hit, ['id', 'name', 'stackId', 'sourceCueId', 'ids', 'guestTarget', 'excludedIds', 'colorEnabled', 'state', 'durationMs', 'sweepInMs', 'sweepInDirection', 'sweepOutMs', 'sweepOutDirection', 'retriggerPolicy', 'shortcut', 'notes', 'updatedAt']);
  if (hit.colorEnabled !== undefined && typeof hit.colorEnabled !== 'boolean') throw new ApiError(400, 'invalid_timecode_program', `${field}.colorEnabled must be a boolean.`, { field: `${field}.colorEnabled` });
  const retriggerPolicy = hit.retriggerPolicy as HitRetriggerPolicy;
  if (!['restart', 'ignore', 'queue', 'extend', 'overlap'].includes(retriggerPolicy)) throw new ApiError(400, 'invalid_timecode_program', `${field}.retriggerPolicy is unsupported.`, { field: `${field}.retriggerPolicy` });
  const state = validateLightPatch(hit.state);
  if (state.name !== undefined || state.fixtureNumber !== undefined || state.expectedRevision !== undefined || state.phaseOffset !== undefined) throw new ApiError(400, 'invalid_timecode_program', `${field}.state can only include output fields.`, { field: `${field}.state` });
  let guestTarget: HitResource['guestTarget'];
  if (hit.guestTarget === 'all') guestTarget = 'all';
  else if (hit.guestTarget !== undefined) {
    const target = asRecord(hit.guestTarget, `${field}.guestTarget`);
    rejectUnknownKeys(target, ['section']);
    guestTarget = { section: validateName(target.section) };
  }
  const ids = guestTarget && Array.isArray(hit.ids) && hit.ids.length === 0 ? [] : validateHitTargetIds(hit.ids);
  const excludedIds = hit.excludedIds === undefined ? undefined : (() => {
    if (!Array.isArray(hit.excludedIds)) throw new ApiError(400, 'invalid_timecode_program', `${field}.excludedIds must be an array of light IDs.`, { field: `${field}.excludedIds` });
    return validateTargetIds(hit.excludedIds, true) as string[];
  })();
  if (Array.isArray(ids) && ids.length === 0 && !guestTarget) {
    throw new ApiError(400, 'invalid_timecode_program', `${field}.ids must contain a target when guestTarget is not set.`, { field: `${field}.ids` });
  }
  for (const directionField of ['sweepInDirection', 'sweepOutDirection'] as const) {
    const direction = hit[directionField];
    if (direction !== undefined && !EFFECT_DIRECTIONS.includes(direction as (typeof EFFECT_DIRECTIONS)[number])) {
      throw new ApiError(400, 'invalid_timecode_program', `${field}.${directionField} is unsupported.`, { field: `${field}.${directionField}` });
    }
  }
  return {
    id: validateTimelineId(hit.id, `${field}.id`),
    name: validateName(hit.name),
    ...(hit.stackId === undefined ? {} : { stackId: validateCueStackId(hit.stackId) }),
    ...(hit.sourceCueId === undefined ? {} : { sourceCueId: validateSceneId(hit.sourceCueId) }),
    ids,
    ...(guestTarget === undefined ? {} : { guestTarget }),
    ...(excludedIds === undefined ? {} : { excludedIds }),
    ...(hit.colorEnabled === undefined ? {} : { colorEnabled: hit.colorEnabled }),
    state,
    durationMs: validateBoundedNumber(hit.durationMs, `${field}.durationMs`, 1, 300_000),
    ...(hit.sweepInMs === undefined ? {} : { sweepInMs: validateBoundedNumber(hit.sweepInMs, `${field}.sweepInMs`, 0, 60_000) }),
    ...(hit.sweepInDirection === undefined ? {} : { sweepInDirection: hit.sweepInDirection as EffectDirection }),
    ...(hit.sweepOutMs === undefined ? {} : { sweepOutMs: validateBoundedNumber(hit.sweepOutMs, `${field}.sweepOutMs`, 0, 60_000) }),
    ...(hit.sweepOutDirection === undefined ? {} : { sweepOutDirection: hit.sweepOutDirection as EffectDirection }),
    retriggerPolicy,
    ...(hit.shortcut === undefined ? {} : { shortcut: validateText(hit.shortcut, `${field}.shortcut`, 32) }),
    ...(hit.notes === undefined ? {} : { notes: validateText(hit.notes, `${field}.notes`, 2_000) }),
    updatedAt: typeof hit.updatedAt === 'string' ? hit.updatedAt : new Date().toISOString(),
  };
}

function validateMacroResource(value: unknown, field: string): MacroResource {
  const macro = asRecord(value, field);
  rejectUnknownKeys(macro, ['id', 'name', 'ids', 'state', 'shortcut', 'notes', 'updatedAt']);
  const state = validateLightPatch(macro.state);
  if (state.name !== undefined || state.fixtureNumber !== undefined || state.expectedRevision !== undefined || state.phaseOffset !== undefined) {
    throw new ApiError(400, 'invalid_timecode_program', `${field}.state can only contain lighting output fields.`, { field: `${field}.state` });
  }
  return {
    id: validateTimelineId(macro.id, `${field}.id`),
    name: validateName(macro.name),
    ids: validateSceneTargetIds(macro.ids),
    state,
    ...(macro.shortcut === undefined ? {} : { shortcut: validateText(macro.shortcut, `${field}.shortcut`, 32) }),
    ...(macro.notes === undefined ? {} : { notes: validateText(macro.notes, `${field}.notes`, 2_000) }),
    updatedAt: typeof macro.updatedAt === 'string' ? macro.updatedAt : new Date().toISOString(),
  };
}

export function validateTimecodeProgram(value: unknown): TimecodeProgram {
  const record = asRecord(value, 'The timecode program');
  rejectUnknownKeys(record, ['frameRate', 'sequences', 'segments', 'displayMode', 'snapMode', 'gridMs', 'bpm', 'beatsPerBar', 'seekBehavior', 'timecodeLossBehavior', 'timecodeOffsetFrames', 'autoStart', 'markers', 'templates', 'chases', 'hits', 'macros']);
  if (typeof record.frameRate !== 'string' || !TIMECODE_RATES.includes(record.frameRate as TimecodeRate)) {
    throw new ApiError(400, 'invalid_timecode_program', 'frameRate must be 23.976, 24, 25, 29.97 drop-frame, 29.97 non-drop-frame, or 30.', { field: 'frameRate' });
  }
  const frameRate = record.frameRate as TimecodeRate;
  const maximum = timecodeDayFrames(frameRate);
  if (!Array.isArray(record.sequences) || record.sequences.length > 128) throw new ApiError(400, 'invalid_timecode_program', 'sequences must contain no more than 128 shows or cue-stack timelines.', { field: 'sequences' });
  if (!Array.isArray(record.segments) || record.segments.length > 256) throw new ApiError(400, 'invalid_timecode_program', 'segments must contain no more than 256 master-timeline show placements.', { field: 'segments' });
  const sequences = record.sequences.map((sequence, index) => validateSequence(sequence, `sequences[${index}]`, maximum));
  if (new Set(sequences.map((sequence) => sequence.id)).size !== sequences.length) throw new ApiError(400, 'invalid_timecode_program', 'Show IDs must be unique.', { field: 'sequences' });
  const sequenceIds = new Set(sequences.map((sequence) => sequence.id));
  const segmentIds = new Set<string>();
  const segments = record.segments.map((value, segmentIndex) => {
    const field = `segments[${segmentIndex}]`;
    const segment = asRecord(value, field);
    rejectUnknownKeys(segment, ['id', 'sequenceId', 'startFrame', 'startMs', 'endFrame', 'endMs', 'startMode', 'gapFrames', 'loopCount', 'triggerMode']);
    const id = validateTimelineId(segment.id, `${field}.id`);
    if (segmentIds.has(id)) throw new ApiError(400, 'invalid_timecode_program', 'Show placement IDs must be unique.', { field: 'segments' });
    segmentIds.add(id);
    const sequenceId = validateTimelineId(segment.sequenceId, `${field}.sequenceId`);
    if (!sequenceIds.has(sequenceId)) throw new ApiError(400, 'invalid_timecode_program', 'Every show placement must reference an existing show timeline.', { field: `${field}.sequenceId` });
    const startFrame = validateTimelineFrame(segment.startFrame, `${field}.startFrame`, maximum);
    const startMs = segment.startMs === undefined ? undefined : validateTimelineTime(segment.startMs, `${field}.startMs`);
    const endFrame = segment.endFrame === undefined ? undefined : validateTimelineFrame(segment.endFrame, `${field}.endFrame`, maximum, true);
    const endMs = segment.endMs === undefined ? undefined : validateTimelineTime(segment.endMs, `${field}.endMs`);
    if (endFrame !== undefined && endFrame < startFrame || endMs !== undefined && startMs !== undefined && endMs < startMs) throw new ApiError(400, 'invalid_timecode_program', `${field}.end must follow its start.`, { field });
    const startMode = segment.startMode ?? 'absolute';
    if (startMode !== 'absolute' && startMode !== 'after-previous') throw new ApiError(400, 'invalid_timecode_program', `${field}.startMode must be absolute or after-previous.`, { field: `${field}.startMode` });
    const triggerMode = segment.triggerMode ?? 'automatic';
    if (triggerMode !== 'manual' && triggerMode !== 'automatic') throw new ApiError(400, 'invalid_timecode_program', `${field}.triggerMode must be manual or automatic.`, { field: `${field}.triggerMode` });
    const gapFrames = segment.gapFrames === undefined ? undefined : validateTimelineFrame(segment.gapFrames, `${field}.gapFrames`, maximum, true);
    const loopCount = segment.loopCount === undefined ? undefined : validateBoundedNumber(segment.loopCount, `${field}.loopCount`, 0, 1_000);
    if (loopCount !== undefined && !Number.isInteger(loopCount)) throw new ApiError(400, 'invalid_timecode_program', `${field}.loopCount must be a whole number.`, { field: `${field}.loopCount` });
    return { id, sequenceId, startFrame, ...(startMs === undefined ? {} : { startMs }), ...(endFrame === undefined ? {} : { endFrame }), ...(endMs === undefined ? {} : { endMs }), startMode, ...(gapFrames === undefined ? {} : { gapFrames }), ...(loopCount === undefined ? {} : { loopCount }), triggerMode } satisfies TimecodeSegment;
  }).sort((left, right) => (left.startMs ?? left.startFrame) - (right.startMs ?? right.startFrame));

  const displayMode = (record.displayMode ?? 'timecode') as TimelineDisplayMode;
  if (!['timecode', 'minutes-seconds', 'milliseconds', 'bars-beats', 'beat-relative'].includes(displayMode)) throw new ApiError(400, 'invalid_timecode_program', 'displayMode is unsupported.', { field: 'displayMode' });
  const snapMode = (record.snapMode ?? 'off') as TimelineSnapMode;
  if (!['off', 'grid', 'frame', 'beat', 'bar', 'marker'].includes(snapMode)) throw new ApiError(400, 'invalid_timecode_program', 'snapMode is unsupported.', { field: 'snapMode' });
  const gridMs = record.gridMs === undefined ? 100 : validateBoundedNumber(record.gridMs, 'gridMs', 1, 60_000);
  const bpm = record.bpm === undefined ? 120 : validateBoundedNumber(record.bpm, 'bpm', 20, 300);
  const beatsPerBar = record.beatsPerBar === undefined ? 4 : validateBoundedNumber(record.beatsPerBar, 'beatsPerBar', 1, 16);
  if (!Number.isInteger(beatsPerBar)) throw new ApiError(400, 'invalid_timecode_program', 'beatsPerBar must be a whole number from 1 to 16.', { field: 'beatsPerBar' });
  const seekBehavior = (record.seekBehavior ?? 'reconstruct-state') as SeekBehavior;
  if (!['catch-up', 'position-only', 'reconstruct-state', 'restart-show'].includes(seekBehavior)) throw new ApiError(400, 'invalid_timecode_program', 'seekBehavior is unsupported.', { field: 'seekBehavior' });
  const timecodeLossBehavior = (record.timecodeLossBehavior ?? 'hold') as TimecodeLossBehavior;
  if (!['hold', 'stop', 'blackout', 'reconstruct-state'].includes(timecodeLossBehavior)) throw new ApiError(400, 'invalid_timecode_program', 'timecodeLossBehavior is unsupported.', { field: 'timecodeLossBehavior' });
  const timecodeOffsetFrames = record.timecodeOffsetFrames === undefined ? 0 : Number(record.timecodeOffsetFrames);
  if (!Number.isFinite(timecodeOffsetFrames) || Math.abs(timecodeOffsetFrames) > maximum) throw new ApiError(400, 'invalid_timecode_program', 'timecodeOffsetFrames must be within one timecode day.', { field: 'timecodeOffsetFrames' });
  if (record.autoStart !== undefined && typeof record.autoStart !== 'boolean') throw new ApiError(400, 'invalid_timecode_program', 'autoStart must be a boolean.', { field: 'autoStart' });
  const markers = record.markers === undefined ? [] : (() => {
    if (!Array.isArray(record.markers) || record.markers.length > 512) throw new ApiError(400, 'invalid_timecode_program', 'markers must contain no more than 512 project markers.', { field: 'markers' });
    const result = record.markers.map((marker, index) => validateMarker(marker, `markers[${index}]`, maximum));
    if (new Set(result.map((marker) => marker.id)).size !== result.length) throw new ApiError(400, 'invalid_timecode_program', 'Project marker IDs must be unique.', { field: 'markers' });
    return result;
  })();
  const templates = record.templates === undefined ? [] : (() => {
    if (!Array.isArray(record.templates) || record.templates.length > 128) throw new ApiError(400, 'invalid_timecode_program', 'templates must contain no more than 128 saved shows.', { field: 'templates' });
    const result = record.templates.map((template, index) => validateSequence(template, `templates[${index}]`, maximum));
    if (new Set(result.map((template) => template.id)).size !== result.length) throw new ApiError(400, 'invalid_timecode_program', 'Show template IDs must be unique.', { field: 'templates' });
    return result;
  })();
  const chases = record.chases === undefined ? [] : (() => {
    if (!Array.isArray(record.chases) || record.chases.length > 256) throw new ApiError(400, 'invalid_timecode_program', 'chases must contain no more than 256 programs.', { field: 'chases' });
    const result = record.chases.map((chase, index) => validateChaseResource(chase, `chases[${index}]`));
    if (new Set(result.map((chase) => chase.id)).size !== result.length) throw new ApiError(400, 'invalid_timecode_program', 'Chase IDs must be unique.', { field: 'chases' });
    return result;
  })();
  const hits = record.hits === undefined ? [] : (() => {
    if (!Array.isArray(record.hits) || record.hits.length > 512) throw new ApiError(400, 'invalid_timecode_program', 'hits must contain no more than 512 one-shot effects.', { field: 'hits' });
    const result = record.hits.map((hit, index) => validateHitResource(hit, `hits[${index}]`));
    if (new Set(result.map((hit) => hit.id)).size !== result.length) throw new ApiError(400, 'invalid_timecode_program', 'Hit IDs must be unique.', { field: 'hits' });
    return result;
  })();
  const macros = record.macros === undefined ? [] : (() => {
    if (!Array.isArray(record.macros) || record.macros.length > 512) throw new ApiError(400, 'invalid_timecode_program', 'macros must contain no more than 512 reusable actions.', { field: 'macros' });
    const result = record.macros.map((macro, index) => validateMacroResource(macro, `macros[${index}]`));
    if (new Set(result.map((macro) => macro.id)).size !== result.length) throw new ApiError(400, 'invalid_timecode_program', 'Macro IDs must be unique.', { field: 'macros' });
    return result;
  })();

  return { frameRate, sequences, segments, displayMode, snapMode, gridMs, bpm, beatsPerBar, seekBehavior, timecodeLossBehavior, timecodeOffsetFrames, autoStart: record.autoStart === true, markers, templates, chases, hits, macros };
}
