import assert from 'node:assert/strict';
import test from 'node:test';

import { TimecodeConsole, selectableAudioInputs, strongestAudioChannel } from '../src/public/timecode-console.js';

test('only audio inputs with unique, non-empty device IDs are selectable', () => {
  const defaultDevice = { kind: 'audioinput', deviceId: 'default', label: 'Default - Built-in Microphone' };
  const hiddenDevice = { kind: 'audioinput', deviceId: '', label: '' };
  const input = { kind: 'audioinput', deviceId: 'input-1', label: 'USB Audio Interface' };

  assert.deepEqual(
    selectableAudioInputs([
      defaultDevice,
      hiddenDevice,
      input,
      { ...input, label: 'Duplicate descriptor' },
      { kind: 'audiooutput', deviceId: 'speaker-1', label: 'Speakers' },
    ]),
    [input],
  );
});

test('LTC capture selects the channel with the strongest AC signal, not DC bias', () => {
  const weakSignal = Float32Array.from([0.4, 0.41, 0.39, 0.4]);
  const ltcSignal = Float32Array.from([-0.5, 0.5, -0.5, 0.5]);
  assert.equal(strongestAudioChannel([weakSignal, ltcSignal]), ltcSignal);
});

test('dragging a sequence onto the project timeline defaults to automatic playback', async () => {
  const previousDocument = globalThis.document;
  const segmentSequenceInput = { value: '' };
  const segmentStartInput = { value: '' };
  const timelineRoot = {
    querySelector() { return null; },
    getBoundingClientRect() { return { left: 0, width: 100 }; },
  };

  globalThis.document = {
    querySelector(selector) {
      if (selector === '#timecode-project-timeline') return timelineRoot;
      if (selector === '#timecode-segment-sequence') return segmentSequenceInput;
      if (selector === '#timecode-segment-start') return segmentStartInput;
      throw new Error(`Unexpected selector: ${selector}`);
    },
  };

  const consoleLike = {
    program: {
      frameRate: '25',
      sequences: [{ id: 'show-1', name: 'Opening show', events: [], triggerMode: 'manual', loop: false, loopCount: 0 }],
      segments: [],
    },
    projectPlayheadRange: { minimum: 0, span: 100 },
    snapFrame: (frame) => Math.round(frame),
    frameToMilliseconds: (frame) => frame * 40,
    formatPosition: (frame) => `frame-${frame}`,
    persistProgram: async () => undefined,
  };

  try {
    await TimecodeConsole.prototype.addSequenceToProjectAt.call(consoleLike, 'show-1', 50);
  } finally {
    globalThis.document = previousDocument;
  }

  assert.equal(consoleLike.program.segments.length, 1);
  assert.equal(consoleLike.program.segments[0].sequenceId, 'show-1');
  assert.equal(consoleLike.program.segments[0].triggerMode, 'automatic');
  assert.equal(segmentSequenceInput.value, 'show-1');
  assert.equal(segmentStartInput.value, 'frame-50');
});
