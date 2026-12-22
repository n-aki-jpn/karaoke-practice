(() => {
  function readVarLen(bytes, cursor, end) {
    let value = 0;
    let count = 0;
    let byte;
    do {
      if (cursor.position >= end || count >= 4) throw new Error('MIDIの可変長データを読み取れません');
      byte = bytes[cursor.position++];
      value = (value << 7) | (byte & 0x7f);
      count += 1;
    } while (byte & 0x80);
    return value;
  }

  function parse(arrayBuffer, fileName = 'MIDI') {
    const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    if (bytes.length > 20 * 1024 * 1024) throw new Error('MIDIファイルのサイズが対応範囲外です（20MB以下）');
    if (bytes.length < 14) throw new Error('Standard MIDIファイル（SMF）ではありません');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ascii = (at, length) => String.fromCharCode(...bytes.subarray(at, at + length));
    if (ascii(0, 4) !== 'MThd') throw new Error('Standard MIDIファイル（SMF）ではありません');
    const headerLength = view.getUint32(4, false);
    if (headerLength < 6 || 8 + headerLength > bytes.length) throw new Error('MIDIヘッダーが壊れています');
    const format = view.getUint16(8, false);
    const trackCount = view.getUint16(10, false);
    const division = view.getUint16(12, false);
    if (format > 1) throw new Error('複数シーケンス形式（MIDI format 2）には未対応です');
    if (division & 0x8000) throw new Error('SMPTEタイムコード形式のMIDIには未対応です');
    if (!division || !trackCount) throw new Error('MIDIにトラックまたはテンポ情報がありません');

    const tracks = [];
    const tempoEvents = [{ tick: 0, microsecondsPerBeat: 500000 }];
    let offset = 8 + headerLength;
    for (let trackIndex = 0; trackIndex < trackCount; trackIndex += 1) {
      if (offset + 8 > bytes.length || ascii(offset, 4) !== 'MTrk') throw new Error(`MIDIトラック ${trackIndex + 1} を読み取れません`);
      const length = view.getUint32(offset + 4, false);
      const start = offset + 8;
      const end = start + length;
      if (end > bytes.length) throw new Error('MIDIトラックの終端が壊れています');
      const cursor = { position: start };
      let tick = 0;
      let runningStatus = 0;
      let name = `トラック ${trackIndex + 1}`;
      const activeNotes = new Map();
      const notes = [];

      while (cursor.position < end) {
        tick += readVarLen(bytes, cursor, end);
        if (cursor.position >= end) break;
        const first = bytes[cursor.position++];
        let status;
        let firstData = null;
        if (first & 0x80) {
          status = first;
          if (status < 0xf0) runningStatus = status;
        } else {
          if (!runningStatus) throw new Error('MIDIのランニングステータスが不正です');
          status = runningStatus;
          firstData = first;
        }

        if (status === 0xff) {
          if (cursor.position >= end) break;
          const metaType = bytes[cursor.position++];
          const metaLength = readVarLen(bytes, cursor, end);
          if (cursor.position + metaLength > end) throw new Error('MIDIメタイベントが壊れています');
          if (metaType === 0x03 && metaLength) {
            name = new TextDecoder().decode(bytes.subarray(cursor.position, cursor.position + metaLength));
          } else if (metaType === 0x51 && metaLength === 3) {
            const microsecondsPerBeat = (bytes[cursor.position] << 16) | (bytes[cursor.position + 1] << 8) | bytes[cursor.position + 2];
            if (microsecondsPerBeat > 0) tempoEvents.push({ tick, microsecondsPerBeat });
          }
          cursor.position += metaLength;
          if (metaType === 0x2f) break;
          continue;
        }
        if (status === 0xf0 || status === 0xf7) {
          const sysexLength = readVarLen(bytes, cursor, end);
          cursor.position += sysexLength;
          if (cursor.position > end) throw new Error('MIDIのシステム専用イベントが壊れています');
          runningStatus = 0;
          continue;
        }

        const eventType = status & 0xf0;
        const channel = status & 0x0f;
        const firstByte = firstData === null ? bytes[cursor.position++] : firstData;
        const oneByteEvent = eventType === 0xc0 || eventType === 0xd0;
        const secondByte = oneByteEvent ? 0 : bytes[cursor.position++];
        if (cursor.position > end || firstByte === undefined || secondByte === undefined) throw new Error('MIDIイベントがトラック終端を超えています');

        const key = `${channel}:${firstByte}`;
        if (eventType === 0x90 && secondByte > 0) {
          const stack = activeNotes.get(key) || [];
          stack.push({ pitch: firstByte, velocity: secondByte, startTick: tick });
          activeNotes.set(key, stack);
        } else if (eventType === 0x80 || (eventType === 0x90 && secondByte === 0)) {
          const stack = activeNotes.get(key);
          if (stack?.length) {
            const started = stack.pop();
            notes.push({ ...started, endTick: Math.max(tick, started.startTick + 1) });
          }
        }
      }
      activeNotes.forEach((stack) => stack.forEach((started) => {
        notes.push({ ...started, endTick: Math.max(tick, started.startTick + 1) });
      }));
      tracks.push({ name, notes });
      offset = end;
    }

    tempoEvents.sort((a, b) => a.tick - b.tick);
    function ticksToSeconds(targetTick) {
      let seconds = 0;
      let previousTick = 0;
      let tempo = 500000;
      for (const event of tempoEvents) {
        if (event.tick > targetTick) break;
        seconds += ((event.tick - previousTick) * tempo) / division / 1_000_000;
        previousTick = event.tick;
        tempo = event.microsecondsPerBeat;
      }
      return seconds + ((targetTick - previousTick) * tempo) / division / 1_000_000;
    }
    tracks.forEach((track) => {
      track.notes = track.notes
        .map((note) => ({
          pitch: note.pitch,
          velocity: note.velocity,
          start: ticksToSeconds(note.startTick),
          end: ticksToSeconds(note.endTick),
        }))
        .filter((note) => note.end > note.start)
        .sort((a, b) => a.start - b.start);
    });
    const noteCount = tracks.reduce((total, track) => total + track.notes.length, 0);
    if (noteCount > 50000) throw new Error('ノート数が多すぎます（50,000音まで）');
    const bestTrackIndex = tracks.reduce((best, track, index) => {
      const vocalNotes = track.notes.filter((note) => note.pitch >= 48 && note.pitch <= 84).length;
      const bestVocalNotes = tracks[best]?.notes.filter((note) => note.pitch >= 48 && note.pitch <= 84).length || 0;
      return vocalNotes > bestVocalNotes ? index : best;
    }, 0);
    const duration = tracks.reduce((maximum, track) => track.notes.reduce((end, note) => Math.max(end, note.end), maximum), 0);
    const initialTempo = tempoEvents.filter((event) => event.tick === 0).at(-1)?.microsecondsPerBeat || 500000;
    return {
      kind: 'midi',
      title: fileName.replace(/\.midi?$/i, ''),
      tracks,
      division,
      bestTrackIndex,
      duration,
      tempo: Math.round(60_000_000 / initialTempo),
    };
  }

  window.OtoiroMidi = Object.freeze({ parse });
})();
