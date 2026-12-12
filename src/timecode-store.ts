import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { validateTimecodeProgram } from './validation.js';
import { LEGACY_DEFAULT_PROGRAMMER_COLOR, type LightPatch, type TimecodeProgram, type TimecodeRate } from './types.js';

interface PersistedTimecode { version: 1; program: TimecodeProgram }

export function stripLegacyDefaultBlueFromHits(program: TimecodeProgram, hitIds?: ReadonlySet<string>): boolean {
  let changed = false;
  program.hits = (program.hits ?? []).map((hit) => {
    if (hitIds && !hitIds.has(hit.id)) return hit;
    if (hit.colorEnabled === true) return hit;
    if (hit.state.color?.toUpperCase() !== LEGACY_DEFAULT_PROGRAMMER_COLOR || (hit.state.pattern !== undefined && hit.state.pattern !== 'solid')) return hit;
    const state: LightPatch = { ...hit.state };
    delete state.color;
    delete state.colors;
    delete state.colorTransition;
    delete state.colorTransitions;
    delete state.colorStepMs;
    changed = true;
    return { ...hit, state };
  });
  return changed;
}

export const DEFAULT_TIMECODE_PROGRAM: TimecodeProgram = {
  frameRate: '25',
  sequences: [],
  segments: [],
  displayMode: 'timecode',
  snapMode: 'off',
  gridMs: 100,
  bpm: 120,
  beatsPerBar: 4,
  seekBehavior: 'reconstruct-state',
  timecodeLossBehavior: 'hold',
  timecodeOffsetFrames: 0,
  autoStart: false,
  markers: [],
  templates: [],
  chases: [],
  hits: [],
  macros: [],
};

const RATE_INFO: Record<TimecodeRate, { nominal: number; actual: number; drop: number }> = {
  '23.976': { nominal: 24, actual: 24_000 / 1_001, drop: 0 },
  '24': { nominal: 24, actual: 24, drop: 0 },
  '25': { nominal: 25, actual: 25, drop: 0 },
  '29.97df': { nominal: 30, actual: 30_000 / 1_001, drop: 2 },
  '29.97ndf': { nominal: 30, actual: 30_000 / 1_001, drop: 0 },
  '30': { nominal: 30, actual: 30, drop: 0 },
};

export function getRateInfo(rate: TimecodeRate): { nominal: number; actual: number; drop: number } {
  return RATE_INFO[rate];
}

export class TimecodeStore {
  private program: TimecodeProgram = structuredClone(DEFAULT_TIMECODE_PROGRAM);
  private pendingWrite: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(private readonly dataFile: string) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    try {
      const parsed = JSON.parse(await readFile(this.dataFile, 'utf8')) as Partial<PersistedTimecode>;
      if (parsed.version !== 1 || !parsed.program) throw new Error('The saved timecode program does not match the expected format.');
      this.program = validateTimecodeProgram(parsed.program);
      if (stripLegacyDefaultBlueFromHits(this.program)) await this.persist();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Unable to load timecode program from ' + this.dataFile + ': ' + String(error));
      }
    }
    this.initialized = true;
  }

  get(): TimecodeProgram { return structuredClone(this.program); }

  async replace(program: TimecodeProgram): Promise<TimecodeProgram> {
    const previous = this.program;
    this.program = structuredClone(program);
    try { await this.persist(); } catch (error) { this.program = previous; throw error; }
    return this.get();
  }

  async removeCue(cueId: string): Promise<number> {
    const previous = this.program;
    let removed = 0;
    let changed = false;
    const removeFromSequences = (sequences: TimecodeProgram['sequences']) => sequences.map((sequence) => {
      const events = sequence.events.filter((event) => !(event.type === undefined || event.type === 'cue') || event.cueId !== cueId);
      removed += sequence.events.length - events.length;
      if (events.length !== sequence.events.length) changed = true;
      return { ...sequence, events };
    });
    const hits = (this.program.hits ?? []).map((hit) => {
      if (hit.sourceCueId !== cueId) return hit;
      changed = true;
      return { ...hit, sourceCueId: undefined };
    });
    this.program = {
      ...this.program,
      sequences: removeFromSequences(this.program.sequences),
      templates: removeFromSequences(this.program.templates ?? []),
      hits,
    };
    if (!changed) return 0;
    try { await this.persist(); } catch (error) { this.program = previous; throw error; }
    return removed;
  }

  async removeStack(stackId: string): Promise<number> {
    const previous = this.program;
    let removed = 0;
    let changed = false;
    const removeFromSequences = (sequences: TimecodeProgram['sequences']) => sequences.map((sequence) => {
      const events = sequence.events.filter((event) => event.type !== 'stack' || event.stackId !== stackId);
      const stackIds = (sequence.stackIds ?? []).filter((id) => id !== stackId);
      removed += sequence.events.length - events.length;
      if (events.length !== sequence.events.length || stackIds.length !== (sequence.stackIds ?? []).length) changed = true;
      return { ...sequence, events, stackIds };
    });
    const hits = (this.program.hits ?? []).map((hit) => {
      if (hit.stackId !== stackId) return hit;
      changed = true;
      return { ...hit, stackId: undefined };
    });
    this.program = {
      ...this.program,
      sequences: removeFromSequences(this.program.sequences),
      templates: removeFromSequences(this.program.templates ?? []),
      hits,
    };
    if (!changed) return 0;
    try { await this.persist(); } catch (error) { this.program = previous; throw error; }
    return removed;
  }

  async removeChase(chaseId: string): Promise<number> {
    const previous = this.program;
    let removed = 0;
    const removeFromSequences = (sequences: TimecodeProgram['sequences']) => sequences.map((sequence) => {
      const events = sequence.events.filter((event) => event.type !== 'chase' || event.chaseId !== chaseId);
      removed += sequence.events.length - events.length;
      return { ...sequence, events };
    });
    this.program = {
      ...this.program,
      chases: (this.program.chases ?? []).filter((chase) => chase.id !== chaseId),
      sequences: removeFromSequences(this.program.sequences),
      templates: removeFromSequences(this.program.templates ?? []),
    };
    if (!removed && (previous.chases ?? []).every((chase) => chase.id !== chaseId)) return 0;
    try { await this.persist(); } catch (error) { this.program = previous; throw error; }
    return removed;
  }

  async removeHit(hitId: string): Promise<number> {
    const previous = this.program;
    let removed = 0;
    const removeFromSequences = (sequences: TimecodeProgram['sequences']) => sequences.map((sequence) => {
      const events = sequence.events.filter((event) => event.type !== 'hit' || event.hitId !== hitId);
      removed += sequence.events.length - events.length;
      return { ...sequence, events };
    });
    this.program = {
      ...this.program,
      hits: (this.program.hits ?? []).filter((hit) => hit.id !== hitId),
      sequences: removeFromSequences(this.program.sequences),
      templates: removeFromSequences(this.program.templates ?? []),
    };
    if (!removed && (previous.hits ?? []).every((hit) => hit.id !== hitId)) return 0;
    try { await this.persist(); } catch (error) { this.program = previous; throw error; }
    return removed;
  }

  async close(): Promise<void> { await this.pendingWrite; }

  private async persist(): Promise<void> {
    const serialized = `${JSON.stringify({ version: 1, program: this.program } satisfies PersistedTimecode, null, 2)}\n`;
    const write = this.pendingWrite.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.dataFile), { recursive: true });
      const temporary = this.dataFile + '.' + process.pid + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, serialized, 'utf8');
      await rename(temporary, this.dataFile);
    });
    this.pendingWrite = write;
    await write;
  }
}
