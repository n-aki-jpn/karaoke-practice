import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = { window: {}, TextDecoder };
vm.runInNewContext(fs.readFileSync(new URL('../midi-parser.js', import.meta.url), 'utf8'), context);
const parse = context.window.OtoiroMidi.parse;

function variableLength(value) {
  let buffer = value & 0x7f;
  while ((value >>= 7)) buffer = (buffer << 8) | ((value & 0x7f) | 0x80);
  const bytes = [];
  while (true) {
    bytes.push(buffer & 0xff);
    if (buffer & 0x80) buffer >>= 8;
    else break;
  }
  return bytes;
}

function chunk(tag, payload) {
  const length = payload.length;
  return [...tag].map((char) => char.charCodeAt(0)).concat([
    (length >>> 24) & 255,
    (length >>> 16) & 255,
    (length >>> 8) & 255,
    length & 255,
  ], payload);
}

const track = [
  0x00, 0xff, 0x03, 0x05, 0x56, 0x6f, 0x63, 0x61, 0x6c, // track name
  0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // 500,000 us/beat
  0x00, 0x90, 0x3c, 0x64, // C4 on at tick 0
  ...variableLength(480), 0x80, 0x3c, 0x00, // C4 off at tick 480
  0x00, 0xff, 0x51, 0x03, 0x0f, 0x42, 0x40, // 1,000,000 us/beat at tick 480
  ...variableLength(480), 0x90, 0x3e, 0x64, // D4 on at tick 960
  ...variableLength(480), 0x80, 0x3e, 0x00, // D4 off at tick 1440
  0x00, 0xff, 0x2f, 0x00,
];
const fileBytes = [
  ...chunk('MThd', [0x00, 0x00, 0x00, 0x01, 0x01, 0xe0]), // type 0, one track, 480 PPQ
  ...chunk('MTrk', track),
];
const parsed = parse(Uint8Array.from(fileBytes).buffer, 'practice.mid');
assert.equal(parsed.title, 'practice');
assert.equal(parsed.tracks[0].name, 'Vocal');
assert.equal(parsed.tempo, 120);
assert.equal(parsed.tracks[0].notes.length, 2);
assert.equal(parsed.tracks[0].notes[0].pitch, 60);
assert.equal(parsed.tracks[0].notes[0].start, 0);
assert.equal(parsed.tracks[0].notes[0].end, 0.5);
assert.equal(parsed.tracks[0].notes[1].pitch, 62);
assert.equal(parsed.tracks[0].notes[1].start, 1.5);
assert.equal(parsed.tracks[0].notes[1].end, 2.5);
assert.equal(parsed.duration, 2.5);
assert.throws(() => parse(new Uint8Array([1, 2, 3]).buffer, 'bad.mid'), /SMF/);
console.log('MIDI parser tests passed');
