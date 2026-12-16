import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { ApiError } from './errors.js';
import { LEGACY_DEFAULT_PROGRAMMER_COLOR, type CreateSceneInput, type CueStackResource, type LightPatch, type SceneResource, type TimedCueEvent, type UpdateSceneInput } from './types.js';

interface PersistedScenes {
  version: 1;
  scenes: SceneResource[];
  stacks?: CueStackResource[];
  activeScalableCueId?: string;
}

function cloneLightPatch(patch: LightPatch): LightPatch {
  const legacyTransition = (patch.colorTransition as string | undefined) === 'ramp' ? 'ramp-up' : patch.colorTransition;
  return {
    ...patch,
    ...(patch.colors && Array.isArray(patch.colors) ? { colors: [...patch.colors] } : {}),
    ...(patch.layers && Array.isArray(patch.layers) ? { layers: patch.layers.map((layer) => ({ ...layer })) } : {}),
    ...(legacyTransition ? { colorTransition: legacyTransition } : {}),
    ...(patch.colorTransitions ? { colorTransitions: patch.colorTransitions.map((transition) => (transition as string) === 'ramp' ? 'ramp-up' : transition) } : {}),
  };
}

function cloneScene(scene: SceneResource): SceneResource {
  return {
    ...scene,
    stackId: scene.stackId || 'main',
    ids: typeof scene.ids === 'string' ? scene.ids : [...scene.ids],
    state: cloneLightPatch(scene.state),
    ...(scene.fixtureStates === undefined ? {} : {
      fixtureStates: Object.fromEntries(Object.entries(scene.fixtureStates).map(([id, patch]) => [id, cloneLightPatch(patch)])),
    }),
    ...(scene.scaleEffect === undefined ? {} : { scaleEffect: scene.scaleEffect }),
    ...(scene.attributeTimings === undefined ? {} : { attributeTimings: structuredClone(scene.attributeTimings) }),
  };
}

function mergeFixtureStates(current: SceneResource, input: UpdateSceneInput): SceneResource['fixtureStates'] {
  const mode = input.stateMode ?? 'merge';
  const result: NonNullable<SceneResource['fixtureStates']> = mode === 'replace'
    ? {}
    : Object.fromEntries(Object.entries(current.fixtureStates ?? {}).map(([id, patch]) => [id, cloneLightPatch(patch)]));

  // A shared-state merge is intended to affect every cue target. Remove stale
  // fixture overrides for those incoming fields so they do not mask the new base.
  if (input.state && mode === 'merge') {
    const targets = input.ids ?? current.ids;
    const targetSet = Array.isArray(targets) ? new Set(targets) : undefined;
    const fields = Object.keys(input.state);
    for (const [id, patch] of Object.entries(result)) {
      if (targetSet && !targetSet.has(id)) continue;
      for (const field of fields) delete (patch as Record<string, unknown>)[field];
      if (!Object.keys(patch).length) delete result[id];
    }
  }

  for (const [id, incoming] of Object.entries(input.fixtureStates ?? {})) {
    const patch: LightPatch = mode === 'replace' ? {} : { ...(result[id] ?? {}) };
    for (const [field, value] of Object.entries(incoming)) {
      if (field === 'color' && value === null) delete (patch as Record<string, unknown>)[field];
      else (patch as Record<string, unknown>)[field] = value;
    }
    if (Object.keys(patch).length) result[id] = patch;
    else delete result[id];
  }

  return Object.keys(result).length ? result : undefined;
}

function stripLegacyDefaultBlue(state: LightPatch): boolean {
  if (state.color?.toUpperCase() !== LEGACY_DEFAULT_PROGRAMMER_COLOR || (state.pattern !== undefined && state.pattern !== 'solid')) return false;
  delete state.color;
  delete state.colors;
  delete state.colorTransition;
  delete state.colorTransitions;
  delete state.colorStepMs;
  return true;
}

function cloneStack(stack: CueStackResource): CueStackResource {
  return {
    ...stack,
    cueOrder: [...stack.cueOrder],
    ...(stack.timelineEvents === undefined ? {} : { timelineEvents: structuredClone(stack.timelineEvents) }),
  };
}

function hasPatchShape(value: unknown): value is LightPatch {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasSceneShape(value: unknown): value is SceneResource {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const scene = value as Partial<SceneResource>;
  return (
    typeof scene.id === 'string' &&
    typeof scene.name === 'string' &&
    (scene.ids === 'all' || scene.ids === 'guests' || (Array.isArray(scene.ids) && scene.ids.every((id) => typeof id === 'string'))) &&
    hasPatchShape(scene.state) &&
    (scene.fixtureStates === undefined || (typeof scene.fixtureStates === 'object' && scene.fixtureStates !== null && !Array.isArray(scene.fixtureStates) && Object.values(scene.fixtureStates).every(hasPatchShape))) &&
    typeof scene.revision === 'number' &&
    typeof scene.createdAt === 'string' &&
    typeof scene.updatedAt === 'string' &&
    (scene.scaleEffect === undefined || typeof scene.scaleEffect === 'boolean') &&
    (scene.effectDirection === undefined || ['forward', 'reverse', 'front-to-back', 'back-to-front', 'diagonal-left', 'diagonal-right', 'center-out', 'edges-in', 'random'].includes(scene.effectDirection)) &&
    (scene.stackId === undefined || typeof scene.stackId === 'string')
  );
}

function hasStackShape(value: unknown): value is CueStackResource {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const stack = value as Partial<CueStackResource>;
  return typeof stack.id === 'string' && typeof stack.name === 'string' && typeof stack.updatedAt === 'string' &&
    Array.isArray(stack.cueOrder) && stack.cueOrder.every((id) => typeof id === 'string') &&
    (stack.timelineEvents === undefined || Array.isArray(stack.timelineEvents)) &&
    (stack.timelineDurationMs === undefined || typeof stack.timelineDurationMs === 'number') &&
    (stack.mixMode === undefined || stack.mixMode === 'ltp' || stack.mixMode === 'htp') &&
    (stack.master === undefined || (typeof stack.master === 'number' && Number.isFinite(stack.master) && stack.master >= 0 && stack.master <= 100)) &&
    (stack.loop === undefined || typeof stack.loop === 'boolean') &&
    (stack.loopCount === undefined || typeof stack.loopCount === 'number') &&
    (stack.followStackId === undefined || typeof stack.followStackId === 'string');
}

function sortScenes(left: SceneResource, right: SceneResource): number {
  const numericCueId = /^\d{1,3}(?:\.\d{1,3})?$/;
  const leftIsNumeric = numericCueId.test(left.id);
  const rightIsNumeric = numericCueId.test(right.id);
  if (leftIsNumeric && rightIsNumeric) return Number(left.id) - Number(right.id) || left.id.localeCompare(right.id);
  if (leftIsNumeric !== rightIsNumeric) return leftIsNumeric ? -1 : 1;
  return left.id.localeCompare(right.id, undefined, { numeric: true, sensitivity: 'base' });
}

export class SceneStore {
  private readonly scenes = new Map<string, SceneResource>();
  private readonly stacks = new Map<string, CueStackResource>();
  private pendingWrite: Promise<void> = Promise.resolve();
  private initialized = false;
  private activeScalableCueId?: string;

  constructor(private readonly dataFile: string) {}

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    let loadedPersistedData = false;
    try {
      const raw = await readFile(this.dataFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedScenes>;
      if (parsed.version !== 1 || !Array.isArray(parsed.scenes) || !parsed.scenes.every(hasSceneShape) ||
        (parsed.stacks !== undefined && (!Array.isArray(parsed.stacks) || !parsed.stacks.every(hasStackShape))) ||
        (parsed.activeScalableCueId !== undefined && typeof parsed.activeScalableCueId !== 'string')) {
        throw new Error('The saved cue data does not match the expected format.');
      }
      loadedPersistedData = true;
      this.activeScalableCueId = parsed.activeScalableCueId;
      for (const stack of parsed.stacks ?? [{ id: 'main', name: 'Main', cueOrder: [], updatedAt: new Date().toISOString() }]) {
        this.stacks.set(stack.id, { ...stack, cueOrder: [...stack.cueOrder] });
      }
      if (this.stacks.size === 0 && parsed.scenes.length > 0) {
        this.stacks.set('main', { id: 'main', name: 'Main', cueOrder: [], updatedAt: new Date().toISOString() });
      }
      let migratedLegacyBlue = false;
      for (const scene of parsed.scenes) {
        const normalized = cloneScene(scene);
        if (!this.stacks.has(normalized.stackId)) normalized.stackId = this.stacks.has('main') ? 'main' : this.stacks.keys().next().value ?? 'main';
        if (normalized.ids === 'all' && stripLegacyDefaultBlue(normalized.state)) migratedLegacyBlue = true;
        this.scenes.set(scene.id, normalized);
      }
      for (const [id, stack] of this.stacks) {
        const validOrder = stack.cueOrder.filter((cueId) => this.scenes.get(cueId)?.stackId === id);
        const missing = [...this.scenes.values()].filter((scene) => scene.stackId === id && !validOrder.includes(scene.id)).sort(sortScenes).map((scene) => scene.id);
        this.stacks.set(id, { ...stack, cueOrder: [...validOrder, ...missing] });
      }
      if (migratedLegacyBlue) await this.persist();
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Unable to load saved cues from ' + this.dataFile + ': ' + String(error));
      }
    }
    if (!loadedPersistedData && !this.stacks.has('main')) this.stacks.set('main', { id: 'main', name: 'Main', cueOrder: [], updatedAt: new Date().toISOString() });
    this.initialized = true;
  }

  async list(): Promise<SceneResource[]> {
    return [...this.scenes.values()].map(cloneScene).sort(sortScenes);
  }

  async listStacks(): Promise<CueStackResource[]> {
    return [...this.stacks.values()].map(cloneStack);
  }

  /** Atomically replace cues and stacks as one persisted showfile snapshot. */
  async replaceAll(scenes: SceneResource[], stacks: CueStackResource[], options: { stripLegacyDefaultBlue?: boolean } = {}): Promise<void> {
    const previousScenes = new Map([...this.scenes].map(([id, scene]) => [id, cloneScene(scene)]));
    const previousStacks = new Map([...this.stacks].map(([id, stack]) => [id, { ...stack, cueOrder: [...stack.cueOrder] }]));
    const previousActiveCue = this.activeScalableCueId;
    const nextScenes = new Map(scenes.map((scene) => [scene.id, cloneScene(scene)]));
    const nextStacks = new Map(stacks.map((stack) => [stack.id, cloneStack(stack)]));
    if (options.stripLegacyDefaultBlue) for (const scene of nextScenes.values()) {
      if (scene.ids === 'all') stripLegacyDefaultBlue(scene.state);
    }
    if (nextStacks.size === 0 && nextScenes.size > 0 && [...nextScenes.values()].every((scene) => scene.stackId === 'main')) {
      nextStacks.set('main', { id: 'main', name: 'Main', cueOrder: [], updatedAt: new Date().toISOString() });
    }
    if (nextScenes.size !== scenes.length || nextStacks.size !== stacks.length + (nextStacks.has('main') && !stacks.some((stack) => stack.id === 'main') ? 1 : 0)) {
      throw new ApiError(400, 'invalid_showfile', 'Showfile cue and stack IDs must be unique.');
    }
    for (const scene of nextScenes.values()) {
      if (!nextStacks.has(scene.stackId)) throw new ApiError(400, 'invalid_showfile', `Cue ${scene.id} references a missing cue stack.`);
    }
    for (const [stackId, stack] of nextStacks) {
      const validOrder = stack.cueOrder.filter((cueId) => nextScenes.get(cueId)?.stackId === stackId);
      const missing = [...nextScenes.values()].filter((scene) => scene.stackId === stackId && !validOrder.includes(scene.id)).sort(sortScenes).map((scene) => scene.id);
      nextStacks.set(stackId, { ...stack, cueOrder: [...validOrder, ...missing] });
    }

    this.scenes.clear();
    nextScenes.forEach((scene, id) => this.scenes.set(id, scene));
    this.stacks.clear();
    nextStacks.forEach((stack, id) => this.stacks.set(id, stack));
    this.activeScalableCueId = undefined;
    try {
      await this.persist();
    } catch (error) {
      this.scenes.clear();
      previousScenes.forEach((scene, id) => this.scenes.set(id, scene));
      this.stacks.clear();
      previousStacks.forEach((stack, id) => this.stacks.set(id, stack));
      this.activeScalableCueId = previousActiveCue;
      throw error;
    }
  }

  async createStack(name: string): Promise<CueStackResource> {
    const normalized = name.trim();
    if ([...this.stacks.values()].some((stack) => stack.name.toLocaleLowerCase() === normalized.toLocaleLowerCase())) {
      throw new ApiError(409, 'cue_stack_already_exists', 'A cue stack with this name already exists.');
    }
    const stack: CueStackResource = { id: 'stack-' + randomUUID().slice(0, 8), name: normalized, cueOrder: [], mixMode: 'ltp', master: 100, updatedAt: new Date().toISOString() };
    this.stacks.set(stack.id, stack);
    try { await this.persist(); } catch (error) { this.stacks.delete(stack.id); throw error; }
    return { ...stack, cueOrder: [] };
  }

  async renameStack(id: string, name: string): Promise<CueStackResource | undefined> {
    const stack = this.stacks.get(id);
    if (!stack) return undefined;
    const normalized = name.trim();
    if ([...this.stacks.values()].some((candidate) => candidate.id !== id && candidate.name.toLocaleLowerCase() === normalized.toLocaleLowerCase())) {
      throw new ApiError(409, 'cue_stack_already_exists', 'A cue stack with this name already exists.');
    }
    const previous = { ...stack, cueOrder: [...stack.cueOrder] };
    const updated = { ...stack, name: normalized, updatedAt: new Date().toISOString() };
    this.stacks.set(id, updated);
    try { await this.persist(); } catch (error) { this.stacks.set(id, previous); throw error; }
    return { ...updated, cueOrder: [...updated.cueOrder] };
  }

  async updateStack(id: string, input: Partial<Omit<CueStackResource, 'id' | 'name' | 'cueOrder' | 'updatedAt' | 'followStackId'>> & { followStackId?: string | null }): Promise<CueStackResource | undefined> {
    const current = this.stacks.get(id);
    if (!current) return undefined;
    const updated = cloneStack({
      ...current,
      ...(input.timelineEvents === undefined ? {} : { timelineEvents: structuredClone(input.timelineEvents) }),
      ...(input.timelineDurationMs === undefined ? {} : { timelineDurationMs: input.timelineDurationMs }),
      ...(input.mixMode === undefined ? {} : { mixMode: input.mixMode }),
      ...(input.master === undefined ? {} : { master: input.master }),
      ...(input.loop === undefined ? {} : { loop: input.loop }),
      ...(input.loopCount === undefined ? {} : { loopCount: input.loopCount }),
      ...(input.followStackId === undefined ? {} : input.followStackId === null ? { followStackId: undefined } : { followStackId: input.followStackId }),
      updatedAt: new Date().toISOString(),
    });
    if (updated.followStackId === id) throw new ApiError(400, 'invalid_cue_stack', 'A cue stack cannot follow itself.');
    const previous = cloneStack(current);
    this.stacks.set(id, updated);
    try { await this.persist(); } catch (error) { this.stacks.set(id, previous); throw error; }
    return cloneStack(updated);
  }

  async reorderStacks(ids: string[]): Promise<void> {
    const existing = [...this.stacks.values()];
    const rank = new Map(ids.map((id, index) => [id, index]));
    const ordered = [...existing].sort((left, right) => (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER));
    this.stacks.clear();
    ordered.forEach((stack) => this.stacks.set(stack.id, { ...stack, updatedAt: new Date().toISOString() }));
    try { await this.persist(); } catch (error) { this.stacks.clear(); existing.forEach((stack) => this.stacks.set(stack.id, stack)); throw error; }
  }

  async reorderCues(stackId: string, ids: string[]): Promise<CueStackResource | undefined> {
    const stack = this.stacks.get(stackId);
    if (!stack) return undefined;
    const available = new Set([...this.scenes.values()].filter((scene) => scene.stackId === stackId).map((scene) => scene.id));
    const order = [...ids.filter((id) => available.has(id)), ...stack.cueOrder.filter((id) => available.has(id) && !ids.includes(id)), ...[...available].filter((id) => !ids.includes(id) && !stack.cueOrder.includes(id))];
    const previous = { ...stack, cueOrder: [...stack.cueOrder] };
    const updated = { ...stack, cueOrder: order, updatedAt: new Date().toISOString() };
    this.stacks.set(stackId, updated);
    try { await this.persist(); } catch (error) { this.stacks.set(stackId, previous); throw error; }
    return { ...updated, cueOrder: [...updated.cueOrder] };
  }

  async removeStack(id: string): Promise<CueStackResource | undefined> {
    const stack = this.stacks.get(id);
    if (!stack) return undefined;
    const moved = [...this.scenes.values()].filter((scene) => scene.stackId === id);
    const movedById = new Map(moved.map((scene) => [scene.id, scene]));
    const orderedMovedIds = [...stack.cueOrder.filter((cueId) => movedById.has(cueId)), ...moved.filter((scene) => !stack.cueOrder.includes(scene.id)).sort(sortScenes).map((scene) => scene.id)];
    const previousStacks = new Map([...this.stacks].map(([stackId, item]) => [stackId, cloneStack(item)]));
    const previousScenes = new Map([...this.scenes].map(([cueId, scene]) => [cueId, cloneScene(scene)]));
    const timestamp = new Date().toISOString();
    const remainingStacks = [...this.stacks.values()].filter((candidate) => candidate.id !== id);
    let destination = id === 'main' ? undefined : this.stacks.get('main') ?? remainingStacks[0];
    if (moved.length && !destination) {
      let preservedId = 'stack-' + randomUUID().slice(0, 8);
      while (this.stacks.has(preservedId)) preservedId = 'stack-' + randomUUID().slice(0, 8);
      const occupied = new Set([...this.stacks.values()].filter((candidate) => candidate.id !== id).map((candidate) => candidate.name.toLocaleLowerCase()));
      const baseName = `${stack.name} · preserved cues`;
      let preservedName = baseName;
      let suffix = 2;
      while (occupied.has(preservedName.toLocaleLowerCase())) preservedName = `${baseName} ${suffix++}`;
      destination = { id: preservedId, name: preservedName, cueOrder: [...orderedMovedIds], updatedAt: timestamp };
      this.stacks.set(preservedId, destination);
    } else if (moved.length && destination) {
      destination = {
        ...destination,
        cueOrder: [...destination.cueOrder.filter((cueId) => !movedById.has(cueId)), ...orderedMovedIds],
        updatedAt: timestamp,
      };
      this.stacks.set(destination.id, destination);
    }
    if (moved.length && destination) {
      for (const scene of moved) this.scenes.set(scene.id, { ...scene, stackId: destination.id, revision: scene.revision + 1, updatedAt: timestamp });
    }
    this.stacks.delete(id);
    try { await this.persist(); } catch (error) {
      this.stacks.clear();
      previousStacks.forEach((item, stackId) => this.stacks.set(stackId, item));
      this.scenes.clear();
      previousScenes.forEach((scene, cueId) => this.scenes.set(cueId, scene));
      throw error;
    }
    return { ...stack, cueOrder: [...stack.cueOrder] };
  }

  async pruneStackTimelineEvents(keep: (event: TimedCueEvent) => boolean, clearFollowStackId?: string): Promise<number> {
    const previous = new Map([...this.stacks].map(([id, stack]) => [id, cloneStack(stack)]));
    let removed = 0;
    let changed = false;
    for (const [id, stack] of this.stacks) {
      const events = (stack.timelineEvents ?? []).filter((event) => {
        const retain = keep(event);
        if (!retain) removed += 1;
        return retain;
      });
      const clearFollow = clearFollowStackId !== undefined && stack.followStackId === clearFollowStackId;
      if (events.length !== (stack.timelineEvents ?? []).length || clearFollow) {
        changed = true;
        this.stacks.set(id, {
          ...stack,
          timelineEvents: events,
          ...(clearFollow ? { followStackId: undefined } : {}),
          updatedAt: new Date().toISOString(),
        });
      }
    }
    if (!changed) return 0;
    try { await this.persist(); } catch (error) {
      this.stacks.clear();
      for (const [id, stack] of previous) this.stacks.set(id, stack);
      throw error;
    }
    return removed;
  }

  async update(id: string, input: UpdateSceneInput): Promise<SceneResource | undefined> {
    const current = this.scenes.get(id);
    if (!current) return undefined;
    const targetStackId = input.stackId ?? current.stackId;
    const targetStack = this.stacks.get(targetStackId);
    if (!targetStack) throw new ApiError(404, 'cue_stack_not_found', 'The selected cue stack does not exist.');
    const previous = cloneScene(current);
    const sourceStack = this.stacks.get(current.stackId);
    const previousSourceOrder = sourceStack?.cueOrder.slice();
    const previousTargetOrder = targetStack.cueOrder.slice();
    const updated: SceneResource = {
      ...current,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
      stackId: targetStackId,
      ...(input.ids === undefined ? {} : { ids: typeof input.ids === 'string' ? input.ids : [...input.ids] }),
      ...(input.state === undefined ? {} : { state: (() => {
        const { color, ...patch } = input.state!;
        const state: LightPatch = {
          ...(input.stateMode === 'replace' ? {} : current.state),
          ...patch,
          ...(color === undefined || color === null ? {} : { color }),
        };
        if (color === null) delete state.color;
        return state;
      })() }),
      ...(input.fixtureStates === undefined && input.state === undefined && input.stateMode !== 'replace' ? {} : { fixtureStates: mergeFixtureStates(current, input) }),
      ...(input.scaleEffect === undefined ? {} : { scaleEffect: input.scaleEffect }),
      ...(input.effectDirection === undefined ? {} : { effectDirection: input.effectDirection }),
      ...(input.attributeTimings === undefined ? {} : { attributeTimings: structuredClone(input.attributeTimings) }),
      ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
      ...(input.fadeOutMs === undefined ? {} : { fadeOutMs: input.fadeOutMs }),
      ...(input.followCueId === undefined ? {} : input.followCueId === null ? { followCueId: undefined } : { followCueId: input.followCueId }),
      ...(input.followDelayMs === undefined ? {} : { followDelayMs: input.followDelayMs }),
      revision: current.revision + 1,
      updatedAt: new Date().toISOString(),
    };
    if (sourceStack && current.stackId !== targetStackId) {
      sourceStack.cueOrder = sourceStack.cueOrder.filter((cueId) => cueId !== id);
      sourceStack.updatedAt = updated.updatedAt;
      if (!targetStack.cueOrder.includes(id)) targetStack.cueOrder.push(id);
      targetStack.updatedAt = updated.updatedAt;
    }
    this.scenes.set(id, updated);
    try { await this.persist(); } catch (error) {
      this.scenes.set(id, previous);
      if (sourceStack && previousSourceOrder) sourceStack.cueOrder = previousSourceOrder;
      targetStack.cueOrder = previousTargetOrder;
      throw error;
    }
    return cloneScene(updated);
  }

  async get(id: string): Promise<SceneResource | undefined> {
    const scene = this.scenes.get(id);
    return scene ? cloneScene(scene) : undefined;
  }

  getActiveScalableCue(): string | undefined { return this.activeScalableCueId; }

  async setActiveScalableCue(id: string | undefined): Promise<void> {
    const previous = this.activeScalableCueId;
    this.activeScalableCueId = id;
    try { await this.persist(); } catch (error) { this.activeScalableCueId = previous; throw error; }
  }

  async create(input: CreateSceneInput): Promise<SceneResource> {
    if (this.scenes.has(input.id)) {
      throw new ApiError(409, 'cue_already_exists', 'A cue with number "' + input.id + '" already exists.');
    }
    const defaultStackId = this.stacks.has('main') ? 'main' : this.stacks.keys().next().value;
    const stackId = input.stackId ?? defaultStackId;
    if (!stackId) throw new ApiError(409, 'cue_stack_required', 'Create a cue stack before recording a cue.');
    const now = new Date().toISOString();
    const scene: SceneResource = {
      id: input.id,
      name: input.name ?? 'Cue ' + input.id,
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
      stackId,
      ids: typeof input.ids === 'string' ? input.ids : [...input.ids],
      state: { ...input.state },
      ...(input.fixtureStates === undefined ? {} : { fixtureStates: Object.fromEntries(Object.entries(input.fixtureStates).map(([id, patch]) => [id, cloneLightPatch(patch)])) }),
      ...(input.attributeTimings === undefined ? {} : { attributeTimings: structuredClone(input.attributeTimings) }),
      ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
      ...(input.fadeOutMs === undefined ? {} : { fadeOutMs: input.fadeOutMs }),
      ...(input.followCueId === undefined ? {} : { followCueId: input.followCueId }),
      ...(input.followDelayMs === undefined ? {} : { followDelayMs: input.followDelayMs }),
      ...(input.scaleEffect === undefined ? {} : { scaleEffect: input.scaleEffect }),
      ...(input.effectDirection === undefined ? {} : { effectDirection: input.effectDirection }),
      revision: 0,
      createdAt: now,
      updatedAt: now,
    };
    if (!this.stacks.has(scene.stackId)) throw new ApiError(404, 'cue_stack_not_found', 'The selected cue stack does not exist.');
    this.scenes.set(scene.id, scene);
    const stack = this.stacks.get(scene.stackId)!;
    stack.cueOrder.push(scene.id);
    stack.updatedAt = now;
    try {
      await this.persist();
    } catch (error) {
      this.scenes.delete(scene.id);
      stack.cueOrder = stack.cueOrder.filter((id) => id !== scene.id);
      throw error;
    }
    return cloneScene(scene);
  }

  async remove(id: string): Promise<SceneResource | undefined> {
    const scene = this.scenes.get(id);
    if (!scene) {
      return undefined;
    }
    this.scenes.delete(id);
    const stack = this.stacks.get(scene.stackId);
    const previousOrder = stack ? [...stack.cueOrder] : [];
    const previousTimeline = stack?.timelineEvents ? structuredClone(stack.timelineEvents) : undefined;
    if (stack) stack.cueOrder = stack.cueOrder.filter((cueId) => cueId !== id);
    if (stack?.timelineEvents) stack.timelineEvents = stack.timelineEvents.filter((event) => (event.type ?? 'cue') !== 'cue' || event.cueId !== id);
    const previousActive = this.activeScalableCueId;
    if (this.activeScalableCueId === id) this.activeScalableCueId = undefined;
    try {
      await this.persist();
    } catch (error) {
      this.scenes.set(id, scene);
      if (stack) {
        stack.cueOrder = previousOrder;
        if (previousTimeline) stack.timelineEvents = previousTimeline;
      }
      this.activeScalableCueId = previousActive;
      throw error;
    }
    return cloneScene(scene);
  }

  async removeFixture(fixtureId: string): Promise<number> {
    const previous = new Map([...this.scenes].map(([id, scene]) => [id, cloneScene(scene)]));
    let changed = 0;
    for (const [id, scene] of this.scenes) {
      if (typeof scene.ids === 'string' || !scene.ids.includes(fixtureId)) continue;
      this.scenes.set(id, { ...scene, ids: scene.ids.filter((target) => target !== fixtureId), revision: scene.revision + 1, updatedAt: new Date().toISOString() });
      changed += 1;
    }
    if (!changed) return 0;
    try { await this.persist(); } catch (error) {
      this.scenes.clear();
      for (const [id, scene] of previous) this.scenes.set(id, scene);
      throw error;
    }
    return changed;
  }

  async clearMedia(mediaUrl: string): Promise<number> {
    const previous = new Map([...this.scenes].map(([id, scene]) => [id, cloneScene(scene)]));
    let changed = 0;
    for (const [id, scene] of this.scenes) {
      const stateMatches = scene.state.mediaUrl === mediaUrl;
      const fixtureStates = scene.fixtureStates === undefined ? undefined : Object.fromEntries(Object.entries(scene.fixtureStates).map(([fixtureId, patch]) => [
        fixtureId,
        patch.mediaUrl === mediaUrl ? { ...patch, mediaUrl: null, mediaKind: null } : patch,
      ]));
      const fixtureStatesChanged = Object.entries(scene.fixtureStates ?? {}).some(([, patch]) => patch.mediaUrl === mediaUrl);
      if (!stateMatches && !fixtureStatesChanged) continue;
      this.scenes.set(id, {
        ...scene,
        ...(stateMatches ? { state: { ...scene.state, mediaUrl: null, mediaKind: null } } : {}),
        ...(fixtureStates === undefined ? {} : { fixtureStates }),
        revision: scene.revision + 1,
        updatedAt: new Date().toISOString(),
      });
      changed += 1;
    }
    if (!changed) return 0;
    try { await this.persist(); } catch (error) {
      this.scenes.clear();
      for (const [id, scene] of previous) this.scenes.set(id, scene);
      throw error;
    }
    return changed;
  }

  async close(): Promise<void> {
    await this.pendingWrite;
  }

  private async persist(): Promise<void> {
    const snapshot: PersistedScenes = {
      version: 1,
      scenes: await this.list(),
      stacks: await this.listStacks(),
      ...(this.activeScalableCueId ? { activeScalableCueId: this.activeScalableCueId } : {}),
    };
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
    const write = this.pendingWrite.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.dataFile), { recursive: true });
      const temporaryFile = this.dataFile + '.' + process.pid + '.' + randomUUID() + '.tmp';
      await writeFile(temporaryFile, serialized, 'utf8');
      await rename(temporaryFile, this.dataFile);
    });
    this.pendingWrite = write;
    await write;
  }
}
