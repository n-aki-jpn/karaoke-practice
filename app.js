(() => {
  const $ = (selector) => document.querySelector(selector);
  const canvas = $('#pitchChart');
  const ctx = canvas.getContext('2d');
  const state = {
    audioContext: null,
    micStream: null,
    micAnalyser: null,
    micBuffer: null,
    referenceStream: null,
    referenceAnalyser: null,
    referenceBuffer: null,
    history: [],
    running: false,
    demo: false,
    raf: 0,
    lastSample: 0,
    startedAt: 0,
    elapsedBefore: 0,
    scoreSamples: [],
    lastMic: null,
    lastReference: null,
    songData: null,
    songSyncAt: null,
    selectedTrackIndex: 0,
  };
  const DISPLAY_SECONDS = 20;
  const MIN_MIDI = 53;
  const MAX_MIDI = 78;
  const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  const SUBSCRIPT = ['₀', '₁', '₂', '₃', '₄', '₅', '₆', '₇', '₈', '₉'];
  const demoMelody = [60, 62, 64, 65, 67, 65, 64, 62, 60, 60, 62, 64, 67, 69, 67, 65];
  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function noteName(midi) {
    const rounded = Math.round(midi);
    const octave = Math.floor(rounded / 12) - 1;
    const octaveSub = String(octave).split('').map((digit) => SUBSCRIPT[Number(digit)] || digit).join('');
    return `${NOTE_NAMES[(rounded % 12 + 12) % 12]}${octaveSub}`;
  }

  const parseMidiFile = window.OtoiroMidi.parse;

  function songleApiUrl(path, params) {
    const query = new URLSearchParams(params);
    return `https://widget.songle.jp/api/v1/${path}.json?${query.toString()}`;
  }

  function safeWebUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch {
      return null;
    }
  }

  function selectedMidiTrack() {
    if (state.songData?.kind !== 'midi') return null;
    return state.songData.tracks[state.selectedTrackIndex] || null;
  }

  function midiNoteAt(songTime) {
    if (state.songData?.kind !== 'midi' || songTime === null) return null;
    const track = selectedMidiTrack();
    if (!track) return null;
    return track.notes.find((note) => note.start <= songTime && note.end > songTime) || null;
  }

  function showSongError(message) {
    const box = $('#songSourceError');
    box.textContent = message;
    box.hidden = false;
  }

  function clearSongError() {
    $('#songSourceError').hidden = true;
  }

  function resetScoreDisplay(caption = '曲頭で同期すると判定します') {
    $('#scoreValue').textContent = '—';
    $('#scoreBar').style.width = '0%';
    $('#scoreChange').textContent = '比較中';
    $('#scoreCaption').textContent = caption;
  }

  function renderSongResults(songs) {
    const list = $('#songResults');
    list.replaceChildren();
    if (!songs.length) {
      const empty = document.createElement('p');
      empty.className = 'song-empty';
      empty.textContent = '登録済みの曲が見つかりませんでした。別のキーワードか、手元のMIDIをお試しください。';
      list.append(empty);
      return;
    }
    songs.slice(0, 8).forEach((song) => {
      const row = document.createElement('div');
      row.className = 'song-result';
      const text = document.createElement('div');
      text.className = 'song-result-info';
      const title = document.createElement('strong');
      title.textContent = song.title || 'タイトル不明';
      const artist = document.createElement('small');
      artist.textContent = song.artist?.name || 'アーティスト不明';
      text.append(title, artist);
      const choose = document.createElement('button');
      choose.className = 'song-result-button';
      choose.type = 'button';
      choose.textContent = '選ぶ';
      choose.addEventListener('click', () => loadSongleSong(song));
      row.append(text);
      const sourceLink = safeWebUrl(song.permalink);
      if (sourceLink) {
        const open = document.createElement('a');
        open.className = 'song-result-open';
        open.href = sourceLink;
        open.target = '_blank';
        open.rel = 'noreferrer';
        open.textContent = '曲を開く';
        row.append(open);
      }
      row.append(choose);
      list.append(row);
    });
  }

  async function searchSongle(event) {
    event?.preventDefault();
    clearSongError();
    const query = $('#songSearchInput').value.trim();
    if (!query) {
      showSongError('曲名またはアーティスト名を入力してください。');
      return;
    }
    const button = $('#songSearchBtn');
    button.disabled = true;
    button.textContent = '検索中…';
    try {
      const response = await fetch(songleApiUrl('songs/search', { q: query }));
      if (!response.ok) throw new Error(`検索サービスから応答がありません (${response.status})`);
      const results = await response.json();
      renderSongResults(Array.isArray(results) ? results : []);
    } catch (error) {
      renderSongResults([]);
      showSongError('Songleに接続できませんでした。通信を確認してもう一度お試しください。');
    } finally {
      button.disabled = false;
      button.textContent = '検索';
    }
  }

  async function loadSongleSong(song) {
    clearSongError();
    const sourceUrl = safeWebUrl(song.permalink || song.url);
    if (!sourceUrl) {
      showSongError('この検索結果には元の曲URLがありません。');
      return;
    }
    $('#songSourceError').hidden = true;
    $('#selectedSongTitle').textContent = song.title || 'タイトル不明';
    $('#selectedSongMeta').textContent = `${song.artist?.name || 'アーティスト不明'} · Songle解析データを取得中…`;
    $('#selectedSong').hidden = false;
    $('#songSyncBtn').disabled = true;
    const params = { url: sourceUrl };
    try {
      const [metadataResponse, melodyResponse, beatResponse] = await Promise.all([
        fetch(songleApiUrl('song', params)),
        fetch(songleApiUrl('song/melody', params)),
        fetch(songleApiUrl('song/beat', params)),
      ]);
      if (!metadataResponse.ok) throw new Error('曲の解析データが見つかりませんでした');
      const [metadata, melodyPayload, beatPayload] = await Promise.all([
        metadataResponse.json(),
        melodyResponse.ok ? melodyResponse.json() : Promise.resolve({}),
        beatResponse.ok ? beatResponse.json() : Promise.resolve({}),
      ]);
      const melodyCues = Array.isArray(melodyPayload.notes) ? melodyPayload.notes : [];
      const beats = Array.isArray(beatPayload.beats) ? beatPayload.beats : [];
      if (!melodyCues.length && !beats.length) throw new Error('解析地図がありません');
      state.songData = {
        kind: 'songle',
        title: metadata.title || song.title || 'タイトル不明',
        artist: metadata.artist?.name || song.artist?.name || 'アーティスト不明',
        sourceUrl,
        durationMs: metadata.duration || song.duration || 0,
        melodyCues,
        beats,
        bpm: beats.find((beat) => Number.isFinite(beat.bpm))?.bpm || null,
      };
      state.songSyncAt = null;
      state.history = [];
      state.scoreSamples = [];
      state.lastReference = null;
      resetScoreDisplay();
      updateSongPanel();
      drawChart();
      $('#songSearchInput').value = '';
      $('#songResults').replaceChildren();
    } catch (error) {
      state.songData = null;
      state.songSyncAt = null;
      state.history = [];
      state.scoreSamples = [];
      resetScoreDisplay();
      $('#selectedSong').hidden = true;
      updateSongPanel();
      showSongError('この曲の音楽地図を取得できませんでした。別の結果を選ぶか、手元のMIDIを読み込んでください。');
    }
  }

  function updateSongPanel() {
    const data = state.songData;
    if (!data) {
      $('#selectedSong').hidden = true;
      $('#songSyncBtn').disabled = true;
      $('#midiTrackRow').hidden = true;
      return;
    }
    $('#selectedSong').hidden = false;
    $('#selectedSongTitle').textContent = data.title;
    const track = selectedMidiTrack();
    if (data.kind === 'midi') {
      $('#selectedSongMeta').textContent = `端末内のMIDI · ${track?.name || 'トラック未選択'}`;
      const trackSelect = $('#midiTrackSelect');
      trackSelect.replaceChildren();
      data.tracks.forEach((item, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = `${item.name} (${item.notes.length} 音)`;
        trackSelect.append(option);
      });
      trackSelect.value = String(state.selectedTrackIndex);
      $('#midiTrackRow').hidden = false;
      $('#songDataSummary').textContent = `${track?.notes.length || 0} 音符 · ${formatDuration(data.duration)} · 約${data.tempo} BPM`;
    } else {
      $('#selectedSongMeta').textContent = `${data.artist} · Songleの無料解析データ`;
      $('#midiTrackRow').hidden = true;
      $('#songDataSummary').textContent = `${data.melodyCues.length} メロディー時刻 · ${data.beats.length} 拍${data.bpm ? ` · ${data.bpm} BPM` : ''}`;
    }
    $('#songSyncBtn').disabled = !state.micStream;
    $('#songSyncBtn').textContent = state.songSyncAt === null ? '曲の頭で同期スタート' : '同期をやり直す';
    updateSongPlaybackStatus(state.songSyncAt === null ? null : (Date.now() - state.songSyncAt) / 1000);
  }

  function updateSongPlaybackStatus(songTime = null) {
    if (!state.songData) return;
    if (state.songSyncAt === null || songTime === null) {
      $('#songPlaybackStatus').textContent = state.micStream
        ? '曲を先頭から再生し、開始位置で「同期スタート」を押してください。'
        : 'マイク接続後、曲の先頭で同期できます。';
      return;
    }
    const elapsedMs = songTime * 1000;
    if (state.songData.kind === 'midi') {
      const note = midiNoteAt(songTime);
      $('#songPlaybackStatus').textContent = `同期中 · ${formatDuration(songTime)} · ${note ? `目標 ${noteName(note.pitch)}` : '休符'}`;
      return;
    }
    let beat = null;
    for (const item of state.songData.beats) {
      if (item.start > elapsedMs) break;
      beat = item;
    }
    const cue = state.songData.melodyCues.find((item) => item.start <= elapsedMs && item.start + item.duration > elapsedMs);
    const details = [];
    if (beat) details.push(`${beat.bpm || state.songData.bpm || '—'} BPM · 拍${beat.position || '—'}`);
    if (cue) details.push(`メロディー位置 ${cue.index + 1}`);
    $('#songPlaybackStatus').textContent = `同期中 · ${formatDuration(songTime)}${details.length ? ` · ${details.join(' · ')}` : ''}`;
  }

  function formatDuration(seconds) {
    const safe = Math.max(0, Math.floor(seconds || 0));
    return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
  }

  async function importMidiFile(file) {
    if (!file) return;
    clearSongError();
    if (!/\.midi?$/i.test(file.name)) {
      showSongError('Standard MIDIファイル（.mid / .midi）を選んでください。');
      return;
    }
    try {
      const parsed = parseMidiFile(await file.arrayBuffer(), file.name);
      if (!parsed.tracks.some((track) => track.notes.length)) throw new Error('ノートイベントがありません');
      state.songData = parsed;
      state.selectedTrackIndex = parsed.bestTrackIndex;
      state.songSyncAt = null;
      state.history = [];
      state.scoreSamples = [];
      updateSongPanel();
      $('#chartHint').textContent = '同期後、MIDIの目標音程とマイク入力を比較します';
    } catch (error) {
      showSongError(error instanceof Error ? `MIDIを読み込めませんでした: ${error.message}` : 'MIDIファイルを読み込めませんでした。');
    }
  }

  function syncSong() {
    clearError();
    if (!state.songData) return;
    if (!state.micStream) {
      showError('先にマイクを接続してください。');
      return;
    }
    state.songSyncAt = Date.now();
    state.scoreSamples = [];
    state.history = [];
    resetScoreDisplay('音程とタイミングを解析中');
    updateSongPanel();
    $('#chartHint').textContent = state.songData.kind === 'midi'
      ? 'MIDIのメロディーと歌声を時間軸で比較中'
      : 'Songleの拍・メロディー時刻と音源・歌声を同期中';
  }

  function switchSongSource(mode) {
    const songle = mode === 'songle';
    $('#songlePanel').hidden = !songle;
    $('#midiPanel').hidden = songle;
    $('#songleTab').classList.toggle('is-selected', songle);
    $('#midiTab').classList.toggle('is-selected', !songle);
    clearSongError();
  }

  function makePreview() {
    const points = [];
    for (let i = 0; i <= 100; i += 1) {
      const t = -DISPLAY_SECONDS + (i / 100) * DISPLAY_SECONDS;
      const index = Math.floor((t + DISPLAY_SECONDS) / 1.35) % demoMelody.length;
      const withinNote = ((t + DISPLAY_SECONDS) % 1.35) / 1.35;
      const target = demoMelody[index] + Math.sin(withinNote * Math.PI) * 0.04;
      const singer = target + Math.sin(i * 0.49) * 0.18 + Math.sin(i * 0.13) * 0.08;
      points.push({ time: t, reference: target, voice: singer });
    }
    state.history = points;
  }

  function drawChart() {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.round(rect.width * dpr);
    const height = Math.round(rect.height * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    const pad = { top: 12, right: 9, bottom: 25, left: 40 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    if (plotW <= 0 || plotH <= 0) return;
    const x = (time) => pad.left + ((time + DISPLAY_SECONDS) / DISPLAY_SECONDS) * plotW;
    const y = (midi) => pad.top + ((MAX_MIDI - midi) / (MAX_MIDI - MIN_MIDI)) * plotH;

    const axisMidis = [54, 58, 62, 66, 70, 74, 78];
    ctx.font = '9px "DM Sans", "Noto Sans JP", sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    axisMidis.forEach((midi) => {
      const yy = y(midi);
      ctx.beginPath();
      ctx.moveTo(pad.left, yy);
      ctx.lineTo(w - pad.right, yy);
      ctx.strokeStyle = midi === 66 ? '#34313e' : '#2a2c34';
      ctx.lineWidth = 1;
      ctx.setLineDash(midi === 66 ? [3, 4] : []);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#777a88';
      ctx.fillText(noteName(midi), pad.left - 8, yy);
    });

    [0, 5, 10, 15, 20].forEach((seconds) => {
      const xx = pad.left + (seconds / DISPLAY_SECONDS) * plotW;
      ctx.beginPath();
      ctx.moveTo(xx, pad.top);
      ctx.lineTo(xx, h - pad.bottom);
      ctx.strokeStyle = '#25272f';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = '#71737f';
      ctx.textAlign = seconds === 0 ? 'left' : (seconds === 20 ? 'right' : 'center');
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(seconds === 20 ? 'いま' : `-${20 - seconds}s`, xx, h - 7);
    });

    const now = performance.now();
    const visible = state.history.filter((point) => point.time >= -DISPLAY_SECONDS && point.time <= 0.2);
    drawSeries(visible, 'reference', x, y, '#ad91f4');
    drawSeries(visible, 'voice', x, y, '#f28da8');

    if (state.running && state.lastMic !== null) {
      const currentX = x(0);
      ctx.beginPath();
      ctx.moveTo(currentX, pad.top);
      ctx.lineTo(currentX, h - pad.bottom);
      ctx.strokeStyle = '#a890e2';
      ctx.globalAlpha = .28;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    // Keep the canvas responsive in browsers that do not repaint it after a resize.
    void now;
  }

  function drawSeries(points, key, x, y, color) {
    let started = false;
    ctx.beginPath();
    points.forEach((point) => {
      const value = point[key];
      if (value === null || value === undefined || !Number.isFinite(value) || value < MIN_MIDI || value > MAX_MIDI) {
        started = false;
        return;
      }
      const px = x(point.time);
      const py = y(value);
      if (!started) {
        ctx.moveTo(px, py);
        started = true;
      } else {
        ctx.lineTo(px, py);
      }
    });
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 7;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  function showError(message) {
    const box = $('#errorMessage');
    box.textContent = message;
    box.hidden = false;
  }
  function clearError() { $('#errorMessage').hidden = true; }

  async function getAudioContext() {
    if (!state.audioContext) state.audioContext = new (window.AudioContext || window.webkitAudioContext)();
    if (state.audioContext.state === 'suspended') await state.audioContext.resume();
    return state.audioContext;
  }

  function makeAnalyser(stream, context) {
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 4096;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    return { analyser, buffer: new Float32Array(analyser.fftSize) };
  }

  async function connectMic() {
    clearError();
    if (!navigator.mediaDevices?.getUserMedia) {
      showError('このブラウザーではマイクを利用できません。Chrome または Edge で localhost / HTTPS から開いてください。');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const context = await getAudioContext();
      const { analyser, buffer } = makeAnalyser(stream, context);
      state.micStream = stream;
      state.micAnalyser = analyser;
      state.micBuffer = buffer;
      stream.getAudioTracks()[0].addEventListener('ended', disconnectMic, { once: true });
      $('#micStatus').textContent = '接続中';
      $('#micStatus').classList.add('is-connected');
      $('#micBtnText').textContent = 'マイクを停止';
      $('#micBtn').classList.add('is-active');
      beginSession();
      updateSongPanel();
      ensureLoop();
    } catch (error) {
      showError(micErrorMessage(error));
    }
  }

  function micErrorMessage(error) {
    if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') return 'マイクが許可されていません。ブラウザーのアドレスバー横の設定からマイクを許可してください。';
    if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') return 'マイクが見つかりません。マイクを接続してからもう一度お試しください。';
    return 'マイクを開始できませんでした。ほかのアプリで使用中でないか確認してください。';
  }

  function disconnectMic() {
    if (state.micStream) state.micStream.getTracks().forEach((track) => track.stop());
    state.micStream = null;
    state.micAnalyser = null;
    state.micBuffer = null;
    state.lastMic = null;
    $('#micStatus').textContent = '未接続';
    $('#micStatus').classList.remove('is-connected');
    $('#micBtnText').textContent = 'マイクを接続';
    $('#micBtn').classList.remove('is-active');
    $('#levelBar').style.width = '0%';
    $('#levelText').textContent = '—';
    stopIfIdle();
    updateSongPanel();
  }

  async function shareReference() {
    clearError();
    if (state.referenceStream) {
      disconnectReference();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      showError('タブ音声の共有に対応していません。この機能は Chrome または Edge の HTTPS / localhost でお試しください。');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 5 },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const audioTrack = stream.getAudioTracks()[0];
      if (!audioTrack) {
        stream.getTracks().forEach((track) => track.stop());
        showError('共有した画面から音声を受け取れませんでした。共有ダイアログで曲のブラウザータブを選び、「タブの音声を共有」をオンにしてください。');
        return;
      }
      const audioOnly = new MediaStream([audioTrack]);
      const context = await getAudioContext();
      const { analyser, buffer } = makeAnalyser(audioOnly, context);
      state.referenceStream = stream;
      state.referenceAnalyser = analyser;
      state.referenceBuffer = buffer;
      stream.getTracks().forEach((track) => track.addEventListener('ended', disconnectReference, { once: true }));
      $('#sourceStatus').textContent = '共有中';
      $('#sourceStatus').classList.add('is-connected');
      $('#shareBtn').querySelector('strong').textContent = '音源共有を停止';
      $('#shareBtn').querySelector('small').textContent = 'ブラウザータブの音声を受信中';
      $('#shareBtn').querySelector('.button-arrow').textContent = '×';
      $('#shareBtn').classList.add('is-active');
      beginSession();
      ensureLoop();
    } catch (error) {
      if (error?.name === 'NotAllowedError') showError('画面共有がキャンセルされました。共有するブラウザータブを選んでください。');
      else showError('音源を共有できませんでした。ブラウザーの画面共有を許可してからお試しください。');
    }
  }

  function disconnectReference() {
    if (state.referenceStream) state.referenceStream.getTracks().forEach((track) => track.stop());
    state.referenceStream = null;
    state.referenceAnalyser = null;
    state.referenceBuffer = null;
    state.lastReference = null;
    $('#sourceStatus').textContent = '未接続';
    $('#sourceStatus').classList.remove('is-connected');
    $('#shareBtn').querySelector('strong').textContent = 'ブラウザー音源を共有';
    $('#shareBtn').querySelector('small').textContent = 'YouTube Music などのタブ';
    $('#shareBtn').querySelector('.button-arrow').textContent = '→';
    $('#shareBtn').classList.remove('is-active');
    stopIfIdle();
  }

  function beginSession() {
    if (!state.running) {
      state.running = true;
      state.demo = false;
      state.startedAt = Date.now();
      state.lastSample = 0;
      state.scoreSamples = [];
      $('#chartMode').classList.add('is-live');
      $('#chartMode').innerHTML = '<i></i>ライブ解析';
      $('#chartHint').textContent = 'マイクと音源の入力をリアルタイム表示中';
      $('#topStatus').textContent = '練習中';
      $('#demoBtn').classList.remove('is-running');
      $('#demoBtn').innerHTML = '<span>▷</span> デモで試してみる';
      state.songSyncAt = null;
    }
    state.history = [];
    updateSessionClock();
    updateSongPanel();
  }

  function stopIfIdle() {
    if (!state.micStream && !state.referenceStream && !state.demo) {
      state.running = false;
      state.lastMic = null;
      state.lastReference = null;
      state.songSyncAt = null;
      cancelAnimationFrame(state.raf);
      $('#topStatus').textContent = '準備完了';
      $('#chartMode').classList.remove('is-live');
      $('#chartMode').innerHTML = '<i></i>サンプル表示';
      $('#chartHint').textContent = 'マイクまたは音源を接続すると解析を開始します';
      $('#levelText').textContent = '—';
      $('#levelBar').style.width = '0%';
      drawChart();
      updateSongPanel();
    }
  }

  function toggleDemo() {
    clearError();
    if (state.demo) {
      state.demo = false;
      state.running = false;
      cancelAnimationFrame(state.raf);
      $('#demoBtn').classList.remove('is-running');
      $('#demoBtn').innerHTML = '<span>▷</span> デモで試してみる';
      $('#topStatus').textContent = '準備完了';
      $('#chartMode').classList.remove('is-live');
      $('#chartMode').innerHTML = '<i></i>サンプル表示';
      $('#chartHint').textContent = 'サンプル曲での表示イメージです';
      $('#sessionTime').textContent = '00:00';
      $('#scoreValue').textContent = '82';
      $('#scoreBar').style.width = '82%';
      $('#scoreChange').innerHTML = '+6% <small>前回比</small>';
      $('#scoreCaption').textContent = 'いい感じ！その調子';
      $('#currentNote').textContent = 'A₄';
      $('#noteCents').textContent = '+8 cents';
      $('#noteSub').textContent = '参照音源に近い音程です';
      makePreview();
      drawChart();
      return;
    }
    // Stop existing capture before entering a standalone, permission-free demo.
    disconnectMic();
    disconnectReference();
    state.demo = true;
    state.running = true;
    state.startedAt = Date.now();
    state.scoreSamples = [];
    state.history = [];
    state.lastSample = 0;
    $('#demoBtn').classList.add('is-running');
    $('#demoBtn').innerHTML = '<span>Ⅱ</span> デモを終了';
    $('#chartMode').classList.add('is-live');
    $('#chartMode').innerHTML = '<i></i>デモ再生中';
    $('#chartHint').textContent = 'サンプルの音程データを表示しています';
    $('#topStatus').textContent = 'デモ再生中';
    ensureLoop();
  }

  function ensureLoop() {
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = requestAnimationFrame(tick);
  }

  function tick(timestamp) {
    if (!state.running) return;
    if (timestamp - state.lastSample >= 100) {
      state.lastSample = timestamp;
      const now = Date.now();
      const elapsed = (now - state.startedAt) / 1000;
      const songTime = state.songSyncAt === null ? null : Math.max(0, (now - state.songSyncAt) / 1000);
      const midiTarget = midiNoteAt(songTime);
      let reference = null;
      let voice = null;
      let level = 0;

      if (state.demo) {
        const phase = elapsed % (demoMelody.length * 0.82);
        const index = Math.floor(phase / 0.82);
        const beat = (phase % 0.82) / 0.82;
        reference = demoMelody[index] + Math.sin(beat * Math.PI) * 0.035;
        voice = reference + Math.sin(elapsed * 7.3) * 0.14 + Math.sin(elapsed * 2.1) * 0.08;
        level = 0.32 + Math.sin(elapsed * 3) * 0.06;
      } else {
        if (state.songData?.kind === 'midi') {
          reference = midiTarget?.pitch ?? null;
        } else if (state.referenceAnalyser && state.referenceBuffer) {
          reference = detectPitch(state.referenceAnalyser, state.referenceBuffer, state.audioContext.sampleRate)?.midi ?? null;
        }
        if (state.micAnalyser && state.micBuffer) {
          const measured = detectPitch(state.micAnalyser, state.micBuffer, state.audioContext.sampleRate);
          voice = measured?.midi ?? null;
          level = measured?.rms ?? 0;
        }
      }

      state.lastMic = voice;
      state.lastReference = reference;
      state.history.push({ time: 0, reference, voice });
      state.history.forEach((point) => { point.time -= 0.1; });
      while (state.history.length && state.history[0].time < -DISPLAY_SECONDS) state.history.shift();
      if (voice !== null && reference !== null) {
        const differenceCents = (voice - reference) * 100;
        const instantaneousScore = Math.max(0, Math.round(100 - Math.abs(differenceCents) * 0.25));
        state.scoreSamples.push(instantaneousScore);
        if (state.scoreSamples.length > 120) state.scoreSamples.shift();
        updateScore();
      }
      updateNote(voice, reference);
      updateSongPlaybackStatus(songTime);
      $('#levelBar').style.width = `${Math.min(100, Math.round(level * 240))}%`;
      $('#levelText').textContent = level > 0.015 ? '入力あり' : (state.demo ? 'デモ' : '—');
      updateSessionClock();
      drawChart();
    }
    state.raf = requestAnimationFrame(tick);
  }

  // A compact YIN-style period detector works well for monophonic voice and note practice.
  function detectPitch(analyser, buffer, sampleRate) {
    analyser.getFloatTimeDomainData(buffer);
    let mean = 0;
    for (let i = 0; i < buffer.length; i += 1) mean += buffer[i];
    mean /= buffer.length;
    let energy = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const centered = buffer[i] - mean;
      energy += centered * centered;
    }
    const rms = Math.sqrt(energy / buffer.length);
    if (rms < 0.006) return { midi: null, rms };

    const minLag = Math.max(2, Math.floor(sampleRate / 1000));
    const maxLag = Math.min(Math.floor(sampleRate / 75), Math.floor(buffer.length / 2));
    const frameLength = buffer.length - maxLag;
    const differences = new Float32Array(maxLag + 1);
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let difference = 0;
      for (let i = 0; i < frameLength; i += 1) {
        const delta = (buffer[i] - mean) - (buffer[i + lag] - mean);
        difference += delta * delta;
      }
      differences[lag] = difference;
    }
    let runningSum = 0;
    const normalized = new Float32Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag += 1) {
      runningSum += differences[lag];
      normalized[lag] = runningSum ? (differences[lag] * lag) / runningSum : 1;
    }
    let candidate = -1;
    for (let lag = minLag; lag < maxLag; lag += 1) {
      if (normalized[lag] < 0.16) {
        while (lag + 1 <= maxLag && normalized[lag + 1] < normalized[lag]) lag += 1;
        candidate = lag;
        break;
      }
    }
    if (candidate < 0) {
      let best = 1;
      for (let lag = minLag; lag <= maxLag; lag += 1) {
        if (normalized[lag] < best) { best = normalized[lag]; candidate = lag; }
      }
      if (best > 0.28) return { midi: null, rms };
    }
    const left = normalized[candidate - 1] || normalized[candidate];
    const center = normalized[candidate];
    const right = normalized[candidate + 1] || center;
    const denominator = 2 * (2 * center - right - left);
    const offset = denominator ? (right - left) / denominator : 0;
    const frequency = sampleRate / (candidate + offset);
    if (!Number.isFinite(frequency) || frequency < 75 || frequency > 1000) return { midi: null, rms };
    return { midi: 69 + 12 * Math.log2(frequency / 440), rms };
  }

  function updateNote(voice, reference) {
    if (voice === null || voice === undefined) {
      if (!state.demo) {
        $('#currentNote').textContent = '—';
        $('#noteCents').textContent = '音を待っています';
        $('#noteCents').style.color = '#9a9ca8';
        if (state.songData?.kind === 'midi' && state.songSyncAt === null) {
          $('#noteSub').textContent = 'MIDIを読み込み、曲頭で同期してください';
        } else if (state.songData?.kind === 'midi' && reference === null) {
          $('#noteSub').textContent = '目標メロディーの休符です';
        } else {
          $('#noteSub').textContent = state.micStream ? 'マイクに向かって歌ってみましょう' : 'マイクを接続すると声の音程を表示します';
        }
      }
      return;
    }
    const rounded = Math.round(voice);
    const cents = reference !== null && reference !== undefined
      ? Math.round((voice - reference) * 100)
      : Math.round((voice - rounded) * 100);
    $('#currentNote').textContent = noteName(voice);
    $('#noteCents').textContent = `${cents > 0 ? '+' : ''}${cents} cents`;
    $('#noteSub').textContent = reference !== null && reference !== undefined
      ? (Math.abs(cents) <= 35
        ? (state.songData?.kind === 'midi' ? '目標メロディーに近い音程です' : '参照音源に近い音程です')
        : cents > 0
          ? (state.songData?.kind === 'midi' ? '目標メロディーより少し高めです' : '参照音源より少し高めです')
          : (state.songData?.kind === 'midi' ? '目標メロディーより少し低めです' : '参照音源より少し低めです'))
      : '最も近い音名からのズレ';
    $('#noteCents').style.color = Math.abs(cents) <= 35 ? '#72d9b1' : '#f0ad78';
  }

  function updateScore() {
    if (!state.scoreSamples.length) return;
    const average = Math.round(state.scoreSamples.reduce((sum, value) => sum + value, 0) / state.scoreSamples.length);
    $('#scoreValue').textContent = String(average);
    $('#scoreBar').style.width = `${average}%`;
    $('#scoreChange').innerHTML = '<small>今回の平均</small>';
    $('#scoreCaption').textContent = average >= 85 ? 'とてもよく合っています' : average >= 65 ? 'いい感じ！その調子' : '音程の変化を見ながら歌おう';
  }

  function updateSessionClock() {
    const elapsed = state.demo || state.running ? Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000)) : state.elapsedBefore;
    const minutes = String(Math.floor(elapsed / 60)).padStart(2, '0');
    const seconds = String(elapsed % 60).padStart(2, '0');
    $('#sessionTime').textContent = `${minutes}:${seconds}`;
  }

  function resetSession() {
    state.history = [];
    state.scoreSamples = [];
    state.startedAt = Date.now();
    state.songSyncAt = null;
    state.lastSample = 0;
    $('#sessionTime').textContent = '00:00';
    $('#scoreValue').textContent = '—';
    $('#scoreBar').style.width = '0%';
    $('#scoreChange').textContent = '比較中';
    $('#scoreCaption').textContent = '参照音源と歌声を比べます';
    $('#currentNote').textContent = '—';
    $('#noteCents').textContent = '音を待っています';
    $('#noteSub').textContent = 'マイクに向かって歌ってみましょう';
    if (!state.running) $('#chartHint').textContent = 'マイクまたは音源を接続すると解析を開始します';
    updateSongPanel();
    drawChart();
  }

  $('#micBtn').addEventListener('click', () => state.micStream ? disconnectMic() : connectMic());
  $('#shareBtn').addEventListener('click', shareReference);
  $('#demoBtn').addEventListener('click', toggleDemo);
  $('#clearBtn').addEventListener('click', resetSession);
  $('#songSearchForm').addEventListener('submit', searchSongle);
  $('#songleTab').addEventListener('click', () => switchSongSource('songle'));
  $('#midiTab').addEventListener('click', () => switchSongSource('midi'));
  $('#midiImportBtn').addEventListener('click', () => $('#midiFileInput').click());
  $('#midiFileInput').addEventListener('change', (event) => {
    importMidiFile(event.target.files?.[0]);
    event.target.value = '';
  });
  $('#midiTrackSelect').addEventListener('change', (event) => {
    state.selectedTrackIndex = Number(event.target.value) || 0;
    state.songSyncAt = null;
    state.history = [];
    state.scoreSamples = [];
    updateSongPanel();
  });
  $('#songSyncBtn').addEventListener('click', syncSong);
  document.querySelectorAll('[data-inert]').forEach((link) => link.addEventListener('click', (event) => event.preventDefault()));
  window.addEventListener('resize', drawChart);
  window.addEventListener('beforeunload', () => {
    if (state.micStream) state.micStream.getTracks().forEach((track) => track.stop());
    if (state.referenceStream) state.referenceStream.getTracks().forEach((track) => track.stop());
    if (state.audioContext) state.audioContext.close();
  });

  makePreview();
  drawChart();
  if (prefersReducedMotion) document.documentElement.classList.add('reduce-motion');
})();
