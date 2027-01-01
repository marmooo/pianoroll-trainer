// scripts/eval-pitch.ts
// src/pitch-detect.js (PitchAnalyzer) の精度を、MIDI を正解として測る検証スクリプト。
//
// 使い方 (リポジトリのルートで):
//   # MIDI を fluidsynth でレンダリングして解析 (fluidsynth と SoundFont が必要)
//   deno task eval-pitch --midi song.mid --soundfont GeneralUser.sf2
//
//   # メロディだけ (トラック1) を別の音色 (40: バイオリン) で鳴らしたときに、
//   # 弾いていないノーツまで得点になる割合も見る
//   deno task eval-pitch --midi song.mid --soundfont font.sf2 --program 40 \
//     --played-tracks 1
//
//   # すでにある録音 (16bit PCM / 32bit float の WAV) を使う
//   deno task eval-pitch --midi song.mid --wav recording.wav
//
//   # 合成音 (単音・和音・雑音) の確認。ファイルは要らない
//   deno task eval-pitch --synth
//
// 測るもの:
//   取りこぼし: 弾いたノーツ (--played-tracks のトラック) のうち、前後 --window 秒に
//               その音程が検出されなかった割合。音域別・音名別も出す。
//   誤得点:     --played-tracks を指定したとき、弾いていないノーツのうち、
//               音程が検出されて得点になってしまう割合 (倍音の関係にある音など)。
//   処理時間:   1 フレームあたりの解析時間。
//
// オプション:
//   --duration 40     先頭から何秒を解析するか
//   --latency 0.1     基準のマイク遅延 (秒)。窓の長さの違いは lag で補正される
//   --window 0.25     判定の窓 (秒、前後)
//   --hop 800         フレームの間隔 (サンプル数)
//   --options '{"presenceThreshold":0.5}'   PitchAnalyzer に渡すオプション (JSON)
//   --gain 1 --noise 0 --highpass 0   音を劣化させて悪い環境を再現する
//                     (音量の倍率 / 白色雑音の比率 / 小さなスピーカーの低音カット Hz)
//   --misses 10       取りこぼした音を先頭から N 個表示
//   --program 40      レンダリング時の GM 音色 (0-127)

import { parseMidi, writeMidi } from "midi-file";
import { PitchAnalyzer } from "../src/pitch-detect.js";

const NOTE_MIN = 21;
const NOTE_MAX = 108;
const NOTE_NAMES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
];
const RENDER_RATE = 48000;

interface Note {
  start: number;
  end: number;
  note: number;
  channel: number;
  track: number;
}

interface Frame {
  time: number;
  present: Uint8Array;
  salience: Float32Array;
}

interface Args {
  midi: string | null;
  wav: string | null;
  soundfont: string | null;
  program: number | null;
  playedTracks: number[] | null;
  duration: number;
  latency: number;
  window: number;
  hop: number;
  options: Record<string, unknown>;
  gain: number;
  noise: number;
  highpass: number;
  misses: number;
  synth: boolean;
}

// ---- arguments -------------------------------------------------------------

function parseArgs(argv: string[]): Args {
  const args: Args = {
    midi: null,
    wav: null,
    soundfont: null,
    program: null,
    playedTracks: null,
    duration: 40,
    latency: 0.1,
    window: 0.25,
    hop: 800,
    options: {},
    gain: 1,
    noise: 0,
    highpass: 0,
    misses: 0,
    synth: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--synth") {
      args.synth = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${key} needs a value`);
    switch (key) {
      case "--midi":
        args.midi = value;
        break;
      case "--wav":
        args.wav = value;
        break;
      case "--soundfont":
        args.soundfont = value;
        break;
      case "--program":
        args.program = Number(value);
        break;
      case "--played-tracks": {
        const tracks: number[] = [];
        for (const part of value.split(",")) tracks.push(Number(part));
        args.playedTracks = tracks;
        break;
      }
      case "--duration":
        args.duration = Number(value);
        break;
      case "--latency":
        args.latency = Number(value);
        break;
      case "--window":
        args.window = Number(value);
        break;
      case "--hop":
        args.hop = Number(value);
        break;
      case "--options":
        args.options = JSON.parse(value) as Record<string, unknown>;
        break;
      case "--gain":
        args.gain = Number(value);
        break;
      case "--noise":
        args.noise = Number(value);
        break;
      case "--highpass":
        args.highpass = Number(value);
        break;
      case "--misses":
        args.misses = Number(value);
        break;
      default:
        throw new Error(`unknown option: ${key}`);
    }
  }
  return args;
}

// ---- MIDI ------------------------------------------------------------------

type MidiData = ReturnType<typeof parseMidi>;
type MidiEvent = MidiData["tracks"][number][number];

// ticks -> seconds with the tempo map of all tracks
function buildTempoMap(midi: MidiData): (tick: number) => number {
  const changes: { tick: number; microsecondsPerBeat: number }[] = [];
  for (const track of midi.tracks) {
    let tick = 0;
    for (const event of track) {
      tick += event.deltaTime;
      if (event.type === "setTempo") {
        changes.push({ tick, microsecondsPerBeat: event.microsecondsPerBeat });
      }
    }
  }
  changes.sort((a, b) => a.tick - b.tick);
  const ticksPerBeat = midi.header.ticksPerBeat ?? 480;
  return (target: number): number => {
    let seconds = 0;
    let lastTick = 0;
    let tempo = 500000;
    for (let i = 0; i < changes.length; i++) {
      if (changes[i].tick >= target) break;
      seconds += ((changes[i].tick - lastTick) * tempo) / ticksPerBeat / 1e6;
      lastTick = changes[i].tick;
      tempo = changes[i].microsecondsPerBeat;
    }
    return seconds + ((target - lastTick) * tempo) / ticksPerBeat / 1e6;
  };
}

// Pitched notes (the drum channel is ignored, like in the game).
function extractNotes(midi: MidiData): Note[] {
  const toSeconds = buildTempoMap(midi);
  const notes: Note[] = [];
  for (let t = 0; t < midi.tracks.length; t++) {
    const active = new Map<number, { start: number }[]>();
    let tick = 0;
    for (const event of midi.tracks[t]) {
      tick += event.deltaTime;
      if (event.type !== "noteOn" && event.type !== "noteOff") continue;
      if (event.channel === 9) continue;
      const key = event.channel * 128 + event.noteNumber;
      const isOn = event.type === "noteOn" && event.velocity > 0;
      if (isOn) {
        const list = active.get(key) ?? [];
        list.push({ start: toSeconds(tick) });
        active.set(key, list);
      } else {
        const list = active.get(key);
        const started = list?.shift();
        if (started) {
          notes.push({
            start: started.start,
            end: toSeconds(tick),
            note: event.noteNumber,
            channel: event.channel,
            track: t,
          });
        }
      }
    }
  }
  notes.sort((a, b) => a.start - b.start);
  return notes;
}

// A copy of the MIDI with only some tracks sounding, and optionally one GM
// program for every channel (to hear the same notes with another timbre).
function filterMidi(
  midi: MidiData,
  tracks: number[] | null,
  program: number | null,
): MidiData {
  const keep = new Set(tracks ?? midi.tracks.map((_, i) => i));
  const channels = new Set<number>();
  const outTracks: MidiEvent[][] = [];
  for (let t = 0; t < midi.tracks.length; t++) {
    const out: MidiEvent[] = [];
    let carry = 0; // deltaTime of removed events is kept so timing is unchanged
    for (const event of midi.tracks[t]) {
      const isNote = event.type === "noteOn" || event.type === "noteOff";
      const remove = (isNote && !keep.has(t)) ||
        (program !== null && event.type === "programChange" &&
          event.channel !== 9);
      if (remove) {
        carry += event.deltaTime;
        continue;
      }
      if (isNote && event.channel !== 9) channels.add(event.channel);
      out.push({ ...event, deltaTime: event.deltaTime + carry });
      carry = 0;
    }
    outTracks.push(out);
  }
  if (program !== null && outTracks.length > 0) {
    const changes: MidiEvent[] = [];
    for (const channel of channels) {
      changes.push({
        deltaTime: 0,
        type: "programChange",
        channel,
        programNumber: program,
      } as MidiEvent);
    }
    outTracks[0] = [...changes, ...outTracks[0]];
  }
  return { header: midi.header, tracks: outTracks };
}

// ---- audio -----------------------------------------------------------------

interface Audio {
  sampleRate: number;
  samples: Float32Array;
}

// RIFF WAV: 16-bit PCM or 32-bit float, mixed down to mono.
function readWav(bytes: Uint8Array, maxSeconds: number): Audio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number): string =>
    String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    );
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let format = 1;
  let channels = 1;
  let sampleRate = 44100;
  let bits = 16;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (tag(offset) === "fmt ") {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (tag(offset) === "data") {
      const bytesPerSample = bits / 8;
      const frames = Math.min(
        Math.floor(
          Math.min(size, bytes.length - body) /
            (bytesPerSample * channels),
        ),
        Math.floor(maxSeconds * sampleRate),
      );
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const position = body + (i * channels + c) * bytesPerSample;
          if (format === 3 && bits === 32) {
            sum += view.getFloat32(position, true);
          } else if (bits === 16) sum += view.getInt16(position, true) / 32768;
          else throw new Error(`unsupported WAV format ${format}/${bits}bit`);
        }
        samples[i] = sum / channels;
      }
      return { sampleRate, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("no data chunk in WAV");
}

async function renderWithFluidsynth(
  midiBytes: Uint8Array,
  soundfont: string,
): Promise<Uint8Array> {
  const dir = await Deno.makeTempDir({ prefix: "eval-pitch-" });
  try {
    const midiPath = `${dir}/in.mid`;
    const wavPath = `${dir}/out.wav`;
    await Deno.writeFile(midiPath, midiBytes);
    const command = new Deno.Command("fluidsynth", {
      args: [
        "-ni",
        "-g",
        "1.0",
        "-r",
        String(RENDER_RATE),
        "-F",
        wavPath,
        soundfont,
        midiPath,
      ],
      stdout: "null",
      stderr: "piped",
    });
    const { code, stderr } = await command.output();
    if (code !== 0) {
      throw new Error(`fluidsynth failed: ${new TextDecoder().decode(stderr)}`);
    }
    return await Deno.readFile(wavPath);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

// Simulate a poor acoustic path: low cut (small speaker), noise, level.
function degrade(
  samples: Float32Array,
  sampleRate: number,
  gain: number,
  noise: number,
  highpass: number,
): void {
  let power = 0;
  for (let i = 0; i < samples.length; i++) power += samples[i] * samples[i];
  const rms = Math.sqrt(power / samples.length);
  if (highpass > 0) {
    const a = Math.exp((-2 * Math.PI * highpass) / sampleRate);
    for (let pass = 0; pass < 2; pass++) {
      let prevIn = 0;
      let prevOut = 0;
      for (let i = 0; i < samples.length; i++) {
        const out = a * (prevOut + samples[i] - prevIn);
        prevIn = samples[i];
        prevOut = out;
        samples[i] = out;
      }
    }
  }
  let seed = 12345;
  for (let i = 0; i < samples.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = seed / 4294967296 - 0.5;
    samples[i] = samples[i] * gain + noise * rms * 3.46 * white;
  }
}

// ---- analysis --------------------------------------------------------------

function analyzeAudio(audio: Audio, args: Args): {
  frames: Frame[];
  lag: Float32Array;
  averageMs: number;
  worstMs: number;
} {
  const analyzer = new PitchAnalyzer(audio.sampleRate, args.options);
  const size: number = analyzer.fftSize;
  const frames: Frame[] = [];
  let total = 0;
  let worst = 0;
  for (let end = size; end <= audio.samples.length; end += args.hop) {
    const started = performance.now();
    const result = analyzer.analyze(audio.samples.subarray(end - size, end));
    const elapsed = performance.now() - started;
    total += elapsed;
    if (elapsed > worst) worst = elapsed;
    frames.push({
      time: end / audio.sampleRate,
      present: Uint8Array.from(result.present),
      salience: Float32Array.from(result.salience),
    });
  }
  return {
    frames,
    lag: Float32Array.from(analyzer.lag),
    averageMs: frames.length > 0 ? total / frames.length : 0,
    worstMs: worst,
  };
}

// Whether `note` is detected near `start` (frames are in time order).
function isDetected(
  frames: Frame[],
  lag: Float32Array,
  args: Args,
  note: Note,
): { hit: boolean; best: number } {
  const center = note.start + args.latency + lag[note.note];
  let lo = 0;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (frames[mid].time < center - args.window) lo = mid + 1;
    else hi = mid;
  }
  let best = 0;
  for (let i = lo; i < frames.length; i++) {
    if (frames[i].time > center + args.window) break;
    if (frames[i].present[note.note]) return { hit: true, best: 1 };
    if (frames[i].salience[note.note] > best) {
      best = frames[i].salience[note.note];
    }
  }
  return { hit: false, best };
}

function noteName(note: number): string {
  return NOTE_NAMES[note % 12] + (Math.floor(note / 12) - 1);
}

function percent(count: number, total: number): string {
  return total === 0 ? "-" : `${((100 * count) / total).toFixed(1)}%`;
}

function register(note: number): "low" | "mid" | "high" {
  if (note < 52) return "low"; // below E3
  if (note < 72) return "mid"; // E3-B4
  return "high"; // C5-
}

function evaluate(audio: Audio, expected: Note[], played: Note[], args: Args) {
  if (args.gain !== 1 || args.noise > 0 || args.highpass > 0) {
    degrade(
      audio.samples,
      audio.sampleRate,
      args.gain,
      args.noise,
      args.highpass,
    );
  }
  const { frames, lag, averageMs, worstMs } = analyzeAudio(audio, args);
  const inRange = (n: Note): boolean =>
    n.note >= NOTE_MIN && n.note <= NOTE_MAX && n.start > 0.3 &&
    n.start < audio.samples.length / audio.sampleRate - 0.5;

  const byRegister = {
    low: { hit: 0, total: 0 },
    mid: { hit: 0, total: 0 },
    high: { hit: 0, total: 0 },
  };
  const byPitchClass: { hit: number; total: number }[] = [];
  for (let i = 0; i < 12; i++) byPitchClass.push({ hit: 0, total: 0 });
  let playedHit = 0;
  let playedTotal = 0;
  const misses: string[] = [];
  for (const note of played) {
    if (!inRange(note)) continue;
    const { hit, best } = isDetected(frames, lag, args, note);
    playedTotal++;
    byRegister[register(note.note)].total++;
    byPitchClass[note.note % 12].total++;
    if (hit) {
      playedHit++;
      byRegister[register(note.note)].hit++;
      byPitchClass[note.note % 12].hit++;
    } else if (misses.length < args.misses) {
      misses.push(
        `  ${note.start.toFixed(2)}s ${noteName(note.note)} (${note.note})` +
          ` track ${note.track}  best salience ${best.toFixed(2)}`,
      );
    }
  }

  // expected notes that were not played (same pitch not sounding near it)
  let creditCount = 0;
  let creditTotal = 0;
  if (played !== expected) {
    for (const note of expected) {
      if (!inRange(note)) continue;
      let wasPlayed = false;
      for (const p of played) {
        if (
          p.note === note.note && p.start <= note.start + 0.75 &&
          p.end + 0.1 >= note.start - 0.5
        ) {
          wasPlayed = true;
          break;
        }
      }
      if (wasPlayed) continue;
      creditTotal++;
      if (isDetected(frames, lag, args, note).hit) creditCount++;
    }
  }

  console.log(
    `frames: ${frames.length}, ${audio.sampleRate} Hz, ` +
      `${averageMs.toFixed(2)} ms/frame (worst ${worstMs.toFixed(1)} ms)`,
  );
  console.log(
    `played notes detected: ${percent(playedHit, playedTotal)} ` +
      `(${playedHit}/${playedTotal})`,
  );
  if (played !== expected) {
    console.log(
      `unplayed notes credited: ${percent(creditCount, creditTotal)} ` +
        `(${creditCount}/${creditTotal})`,
    );
  }
  console.log(
    "by register: " +
      (["low", "mid", "high"] as const).map((k) =>
        `${k} ${percent(byRegister[k].hit, byRegister[k].total)}`
      ).join("  "),
  );
  console.log(
    "by pitch class: " +
      byPitchClass.map((v, i) => `${NOTE_NAMES[i]}:${percent(v.hit, v.total)}`)
        .join(" "),
  );
  if (misses.length > 0) console.log("missed notes:\n" + misses.join("\n"));
}

// ---- synthetic checks (no files) ---------------------------------------------

function harmonicTone(
  size: number,
  sampleRate: number,
  notes: number[],
  cents = 0,
  amplitude = 0.2,
): Float32Array {
  const buffer = new Float32Array(size);
  for (const note of notes) {
    const f0 = 440 * Math.pow(2, (note + cents / 100 - 69) / 12);
    for (let h = 1; h <= 8 && f0 * h < sampleRate / 2; h++) {
      const gain = amplitude / notes.length / h;
      for (let i = 0; i < size; i++) {
        buffer[i] += gain *
          Math.sin((2 * Math.PI * f0 * h * i) / sampleRate + note * h);
      }
    }
  }
  return buffer;
}

function runSynth(args: Args): void {
  const sampleRate = RENDER_RATE;
  const size: number = new PitchAnalyzer(sampleRate, args.options).fftSize;
  const fresh = (): InstanceType<typeof PitchAnalyzer> =>
    new PitchAnalyzer(sampleRate, args.options);

  let found = 0;
  let total = 0;
  const missed: string[] = [];
  for (let note = 30; note <= 100; note++) {
    for (const cents of [0, -30, 30]) {
      const result = fresh().analyze(
        harmonicTone(size, sampleRate, [note], cents),
      );
      total++;
      if (result.present[note]) found++;
      else {missed.push(
          `${note}${cents === 0 ? "" : (cents > 0 ? "+" : "") + cents}`,
        );}
    }
  }
  console.log(
    `single tones (notes 30-100, 0/±30 cents): ${found}/${total}` +
      (missed.length > 0 ? `  missed: ${missed.join(" ")}` : ""),
  );

  for (
    const chord of [[48, 55, 64], [60, 64, 67], [60, 67, 72, 76], [
      40,
      52,
      59,
      64,
    ]]
  ) {
    const result = fresh().analyze(harmonicTone(size, sampleRate, chord));
    let count = 0;
    for (const note of chord) if (result.present[note]) count++;
    console.log(`chord ${chord.join(",")}: ${count}/${chord.length} detected`);
  }

  let seed = 7;
  const noise = (level: number): Float32Array => {
    const buffer = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      buffer[i] = (seed / 4294967296 - 0.5) * 3.46 * level;
    }
    return buffer;
  };
  for (const level of [0.001, 0.01, 0.1]) {
    const result = fresh().analyze(noise(level));
    let count = 0;
    for (let n = NOTE_MIN; n <= NOTE_MAX; n++) count += result.present[n];
    console.log(
      `white noise rms ${level}: ${count} notes detected (should be 0)`,
    );
  }
}

// ---- main ------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(Deno.args);
  if (args.synth) {
    runSynth(args);
    return;
  }
  if (args.midi === null) {
    console.error(
      "usage: deno task eval-pitch --midi song.mid " +
        "(--soundfont font.sf2 | --wav audio.wav) [options]  /  --synth",
    );
    Deno.exit(1);
  }
  const midi = parseMidi(await Deno.readFile(args.midi));
  const all = extractNotes(midi).filter((n) => n.start < args.duration);
  let played = all;
  if (args.playedTracks !== null) {
    const tracks = new Set(args.playedTracks);
    played = all.filter((n) => tracks.has(n.track));
  }

  let wav: Uint8Array;
  if (args.wav !== null) {
    wav = await Deno.readFile(args.wav);
  } else if (args.soundfont !== null) {
    const filtered = filterMidi(midi, args.playedTracks, args.program);
    wav = await renderWithFluidsynth(
      Uint8Array.from(writeMidi(filtered)),
      args.soundfont,
    );
  } else {
    console.error("give --wav or --soundfont (fluidsynth) for the audio");
    Deno.exit(1);
  }
  const audio = readWav(wav, args.duration);
  console.log(
    `${args.midi}: ${all.length} notes, ` +
      `${played.length} played, ${
        audio.samples.length / audio.sampleRate
      } s audio`,
  );
  evaluate(audio, all, played, args);
}

await main();
