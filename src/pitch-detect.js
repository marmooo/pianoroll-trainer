// pitch-detect.js
// マイク入力から「どの音程が鳴っているか」を多音で検出するモジュール。
//
// 1音しか出せない自己相関法ではなく、FFT のスペクトルから
// 「基音とその倍音がそろっているか」(倍音の加算)を音程ごとに調べます。
// 楽器の種類に依存せず、和音や伴奏つきの音でも使えます。
//
// 使い方:
//   const detector = new PitchDetector({
//     onFrame: ({ time, rms, salience, present, primary, lag }) => { ... },
//   });
//   await detector.start();
//   ...
//   detector.stop();
//
// onFrame に渡される値 (毎フレーム):
//   time:     getTime() の値 (秒)
//   rms:      入力レベル (0-1)
//   salience: Float32Array(128) 音程(MIDIノート番号)ごとの根拠の強さ 0-1
//   present:  Uint8Array(128)   しきい値を超えた音程 (判定用。1 = 鳴っている)
//   primary:  number[]          present のうち、倍音で説明できない主な音程
//             (低い音の倍音だけで鳴っている上の音程は present には入るが
//             primary には入らない。表示用)
//   lag:      Float32Array(128) 音程ごとの検出の遅れ (秒)。音域ごとに窓の
//             長さが違うため、基準の窓 (約 0.17 秒) に対する差。
//             判定では、時刻 time の音程 n は (time - lag[n]) に鳴り始めた
//             ものとして扱う。
//
// 音域ごとに窓の長さを変えます (低い音は長い窓で周波数の分解能を、高い音は
// 短い窓で時間の精度を優先)。bands オプションで変えられます。

export const NOTE_MIN = 21; // A0
export const NOTE_MAX = 108; // C8

// 基音から見て第2〜第8倍音にあたる音程の差 (半音)
const HARMONIC_INTERVALS = new Set([12, 19, 24, 28, 31, 34, 36]);

const HARMONIC_WEIGHTS = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3];

function noteFrequency(noteNumber) {
  return 440 * Math.pow(2, (noteNumber - 69) / 12);
}

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

// 1つの窓の長さでスペクトルを求め、音程ごとの根拠を計算する
class BandAnalyzer {
  constructor(sampleRate, options = {}) {
    this.sampleRate = sampleRate;
    this.fftSize = options.fftSize;
    // これ未満の入力は無音として扱う
    this.silenceRms = options.silenceRms ?? 0.0005;
    // 局所ノイズ床からの突出 (dB): minProminence で 0、fullProminence で 1
    this.minProminence = options.minProminence ?? 12;
    this.fullProminence = options.fullProminence ?? 28;
    // 音程ごとの根拠 (0-1) がこれ以上なら「鳴っている」
    this.presenceThreshold = options.presenceThreshold ?? 0.5;
    // この音程以上では基音が必須 (c1 >= fundamentalMin)。これより低い音は、
    // マイクや小さなスピーカーで基音が弱くなりがちなので倍音だけでも認める。
    this.fundamentalFrom = options.fundamentalFrom ?? 52;
    this.fundamentalMin = options.fundamentalMin ?? 0.3;
    // 隣の半音がこれ以上強いとき、その隣の音は「漏れ込み」として除く
    this.neighborMargin = options.neighborMargin ?? 0.15;
    // 倍音の許容幅 (半音単位)
    this.toleranceSemitones = options.toleranceSemitones ?? 0.35;
    const maxFrequency = Math.min(
      options.maxFrequency ?? 5500,
      sampleRate * 0.45,
    );

    const n = this.fftSize;
    this.binHz = sampleRate / n;
    this.binCount = Math.floor(maxFrequency / this.binHz);

    // Hann 窓
    this.window = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    }
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.#initFFT();

    this.logPower = new Float32Array(this.binCount + 1);
    this.baseline = new Float32Array(this.binCount + 1);
    this.prominence = new Float32Array(this.binCount + 1);
    this.residual = new Float32Array(this.binCount + 1);
    // 局所ピークだけを残したスペクトル: peakProm[k] = 突出 (ピーク以外は 0)、
    // peakFreq[k] = 補間したピークの周波数 (Hz)
    this.peakProm = new Float32Array(this.binCount + 1);
    this.peakFreq = new Float32Array(this.binCount + 1);
    this.peakResidual = new Float32Array(this.binCount + 1);
    this.scratch = new Float32Array(2048);

    this.#initNoteTables();
    // 最後に計算した、この帯域の音程ごとの根拠
    this.salienceCache = new Float32Array(128);
    this.ready = false;
  }

  #initFFT() {
    const n = this.fftSize;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = -Math.sin((2 * Math.PI * i) / n);
    }
    this.reverse = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.reverse[i] = r;
    }
  }

  #fft() {
    const n = this.fftSize;
    const re = this.re;
    const im = this.im;
    const reverse = this.reverse;
    for (let i = 0; i < n; i++) {
      const j = reverse[i];
      if (i < j) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    for (let size = 2; size <= n; size *= 2) {
      const half = size / 2;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let k = 0, t = 0; k < half; k++, t += step) {
          const a = start + k;
          const b = a + half;
          const wr = this.cos[t];
          const wi = this.sin[t];
          const xr = re[b] * wr - im[b] * wi;
          const xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
  }

  // 音程ごとに「第 h 倍音が入るビン範囲」を前もって求めておく
  #initNoteTables() {
    this.noteHarmonics = new Array(128).fill(null);
    const tolerance = Math.pow(2, this.toleranceSemitones / 12);
    for (let note = NOTE_MIN; note <= NOTE_MAX; note++) {
      const f0 = noteFrequency(note);
      const harmonics = [];
      for (let h = 1; h <= HARMONIC_WEIGHTS.length; h++) {
        const bin = (f0 * h) / this.binHz;
        if (bin > this.binCount - 2) break;
        const center = Math.round(bin);
        const lo = Math.max(
          1,
          Math.min(Math.floor(bin / tolerance), center - 1),
        );
        const hi = Math.min(
          this.binCount,
          Math.max(Math.ceil(bin * tolerance), center + 1),
        );
        harmonics.push({
          h,
          lo,
          hi,
          weight: HARMONIC_WEIGHTS[h - 1],
          // 倍音の周波数と、許容する幅 (Hz)
          target: f0 * h,
          width: f0 * h * (tolerance - 1),
        });
      }
      this.noteHarmonics[note] = harmonics;
    }
  }

  // 各ビンの「局所ノイズ床からの突出 (dB)」を求める
  #computeProminence() {
    const count = this.binCount;
    const logPower = this.logPower;
    for (let k = 0; k <= count; k++) {
      const re = this.re[k];
      const im = this.im[k];
      logPower[k] = 10 * Math.log10(re * re + im * im + 1e-12);
    }
    // ノイズ床 = 周辺ビンの下位 25% の値。8 ビンおきに求めて間を補間する。
    const stride = 8;
    const baseline = this.baseline;
    let prevK = 0;
    let prevValue = 0;
    for (let k = 0; k <= count + stride; k += stride) {
      const kk = Math.min(k, count);
      const half = Math.max(8, Math.round(kk * 0.12));
      const lo = Math.max(0, kk - half);
      const hi = Math.min(count, kk + half);
      const length = hi - lo + 1;
      const scratch = length <= this.scratch.length
        ? this.scratch.subarray(0, length)
        : new Float32Array(length);
      for (let i = 0; i < length; i++) scratch[i] = logPower[lo + i];
      scratch.sort();
      const value = scratch[length >> 2];
      if (k === 0) {
        baseline[0] = value;
      } else {
        for (let i = prevK + 1; i <= kk; i++) {
          baseline[i] = prevValue +
            ((value - prevValue) * (i - prevK)) / (kk - prevK);
        }
      }
      prevK = kk;
      prevValue = value;
      if (kk === count) break;
    }
    const peakProm = this.peakProm;
    const peakFreq = this.peakFreq;
    peakProm.fill(0);
    for (let k = 0; k <= count; k++) {
      const p = logPower[k] - baseline[k];
      this.prominence[k] = p > 0 ? p : 0;
    }
    // 局所ピークの周波数を放物線補間 (dB 領域) で精密化する。
    // 低い音は半音の幅がビン 1〜2 個ぶんしかないため、隣の音への
    // 漏れ込みと区別するのに必要。
    for (let k = 1; k < count; k++) {
      const b = logPower[k];
      if (this.prominence[k] <= 0) continue;
      const a = logPower[k - 1];
      const c = logPower[k + 1];
      if (b < a || b < c) continue;
      const denominator = a - 2 * b + c;
      const delta = denominator < 0 ? (0.5 * (a - c)) / denominator : 0;
      peakProm[k] = this.prominence[k];
      peakFreq[k] = (k + delta) * this.binHz;
    }
  }

  // 音程 note の根拠の強さ (0-1)。prominence は使うスペクトル。
  salienceOf(note, peaks) {
    const harmonics = this.noteHarmonics[note];
    const span = this.fullProminence - this.minProminence;
    let sum = 0;
    let weightSum = 0;
    let c1 = 0;
    let c2 = 0;
    let c3 = 0;
    for (let i = 0; i < harmonics.length; i++) {
      const { h, lo, hi, weight, target, width } = harmonics[i];
      let peak = 0;
      for (let k = lo; k <= hi; k++) {
        if (peaks[k] > peak && Math.abs(this.peakFreq[k] - target) <= width) {
          peak = peaks[k];
        }
      }
      let c = (peak - this.minProminence) / span;
      c = c < 0 ? 0 : c > 1 ? 1 : c;
      sum += weight * c;
      weightSum += weight;
      if (h === 1) c1 = c;
      else if (h === 2) c2 = c;
      else if (h === 3) c3 = c;
    }
    if (weightSum === 0) return 0;
    if (note >= this.fundamentalFrom && c1 < this.fundamentalMin) return 0;
    // 基音がない (弱い) のに成り立つ候補は、低い音の偶数倍音などの
    // 見かけ上のもの。基音の代わりに第2・第3倍音がそろっていることを求める。
    if (c1 < 0.3) {
      const needs2 = harmonics.length >= 2;
      const needs3 = harmonics.length >= 3;
      if (needs2 && c2 < 0.3) return 0;
      if (needs3 && c3 < 0.3) return 0;
      if (!needs2) return 0;
    }
    // 高い音は FFT の範囲に入る倍音が少なく、偶然の一致で誤検出しやすい。
    // 倍音が2つ以下のときは根拠を割り引く。
    const coverage = harmonics.length >= 3
      ? 1
      : harmonics.length === 2
      ? 0.85
      : 0.6;
    return (sum / weightSum) * coverage;
  }

  // 音程 note の基音ビン付近の突出 (dB)
  fundamentalProminence(note) {
    const { lo, hi, target, width } = this.noteHarmonics[note][0];
    let peak = 0;
    for (let k = lo; k <= hi; k++) {
      if (
        this.peakProm[k] > peak && Math.abs(this.peakFreq[k] - target) <= width
      ) {
        peak = this.peakProm[k];
      }
    }
    return peak;
  }

  // samples の最後の fftSize 個で、スペクトルとピークを求める
  compute(samples) {
    const n = this.fftSize;
    const start = samples.length - n;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += samples[start + i];
    mean /= n;
    for (let i = 0; i < n; i++) {
      this.re[i] = (samples[start + i] - mean) * this.window[i];
      this.im[i] = 0;
    }
    this.#fft();
    this.#computeProminence();
  }

  resetResidual() {
    this.residual.set(this.peakProm);
  }

  // 音程 note の倍音のスペクトルを残り (residual) から取り除く
  consume(note) {
    for (const { lo, hi } of this.noteHarmonics[note]) {
      for (let k = lo; k <= hi; k++) this.residual[k] = 0;
    }
  }
}

// 音域ごとの窓の長さ (maxNote 以下の音程にその窓を使う)。
// every: 何フレームに1回計算するか (長い窓は重いので間引く。窓が長く、
// 連続するフレームはほとんど同じ波形を見ているので精度はほぼ変わらない)
//
// 低い音は半音の間隔がせまく (E3 あたりでビン 1〜2 個ぶん)、長い窓のほうが
// 分離しやすい。検証 (8音色 × 約 2400 音) では、E3 より低い音の取りこぼしが
// 3.8% → 2.9% に減った。高い音まで短い窓にする 3 帯域は、高い音の取りこぼしが
// 増えたので既定にしていない。
export const DEFAULT_BANDS = [
  { maxNote: 51, windowSeconds: 0.34, every: 3 }, // A0-D#3
  { maxNote: NOTE_MAX, windowSeconds: 0.17, every: 1 }, // E3-C8
];

// 同じ長さの入力をくり返し解析するための FFT 解析器 (DOM に依存しない)
export class PitchAnalyzer {
  constructor(sampleRate, options = {}) {
    this.sampleRate = sampleRate;
    // これ未満の入力は無音として扱う
    this.silenceRms = options.silenceRms ?? 0.0005;
    // 局所ノイズ床からの突出 (dB): minProminence で 0、fullProminence で 1
    this.minProminence = options.minProminence ?? 12;
    // 音程ごとの根拠 (0-1) がこれ以上なら「鳴っている」
    this.presenceThreshold = options.presenceThreshold ?? 0.5;
    // 隣の半音がこれ以上強いとき、その隣の音は「漏れ込み」として除く
    this.neighborMargin = options.neighborMargin ?? 0.15;
    // primary (表示用) を計算するか。判定には要らないので、使わないなら false
    this.computePrimary = options.computePrimary ?? true;
    // 低い音の倍音にあたる上の音は、基音が下の音の基音より
    // この dB 以上弱ければ「倍音にすぎない」として除く。
    // 既定では無効 (Infinity)。検証では誤得点がほとんど減らないのに、
    // 実際に鳴っている音 (特に高音域) の取りこぼしが 1〜2% 増えた。
    this.harmonicMarginDb = options.harmonicMarginDb ?? Infinity;

    // fftSize を直接指定すると 1 帯域だけで動く (検証用)
    const specs = options.fftSize
      ? [{ maxNote: NOTE_MAX, fftSize: options.fftSize, every: 1 }]
      : options.bands ?? DEFAULT_BANDS;
    // 遅れの基準にする窓 (約 0.17 秒)
    const referenceSize = options.fftSize ??
      nextPowerOfTwo(Math.round(sampleRate * 0.17));
    this.bands = [];
    this.bandOfNote = new Uint8Array(128);
    this.lag = new Float32Array(128);
    let note = NOTE_MIN;
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      const fftSize = spec.fftSize ??
        nextPowerOfTwo(Math.round(sampleRate * spec.windowSeconds));
      const band = new BandAnalyzer(sampleRate, { ...options, fftSize });
      band.every = spec.every ?? 1;
      // 窓が倍になると、周期的な成分 (音) の突出は約 3 dB 大きくなる。
      // 帯域をまたいで突出を比べるときのために、基準の窓との差を持っておく。
      band.prominenceOffsetDb = 10 * Math.log10(fftSize / referenceSize);
      this.bands.push(band);
      for (; note <= Math.min(spec.maxNote, NOTE_MAX); note++) {
        this.bandOfNote[note] = i;
        this.lag[note] = (fftSize - referenceSize) / 2 / sampleRate;
      }
    }
    // 入力として必要な長さ (最も長い窓)
    this.fftSize = Math.max(...this.bands.map((band) => band.fftSize));
    this.rmsSize = Math.min(referenceSize, this.fftSize);
    this.frame = 0;
    this.salience = new Float32Array(128);
    this.present = new Uint8Array(128);
  }

  // samples: 時間波形 (-1..1)。最後の fftSize 個以上を渡す。
  // 結果は使い回しの配列で返す。
  analyze(samples) {
    let power = 0;
    for (let i = samples.length - this.rmsSize; i < samples.length; i++) {
      power += samples[i] * samples[i];
    }
    const rms = Math.sqrt(power / this.rmsSize);
    this.salience.fill(0);
    this.present.fill(0);
    const result = {
      rms,
      salience: this.salience,
      present: this.present,
      primary: [],
      lag: this.lag,
    };
    if (rms < this.silenceRms) {
      for (const band of this.bands) band.ready = false;
      return result;
    }

    const salience = this.salience;
    for (let i = 0; i < this.bands.length; i++) {
      const band = this.bands[i];
      if (!band.ready || this.frame % band.every === 0) {
        band.compute(samples);
        for (let note = NOTE_MIN; note <= NOTE_MAX; note++) {
          if (this.bandOfNote[note] !== i) continue;
          band.salienceCache[note] = band.salienceOf(note, band.peakProm);
        }
        band.ready = true;
      }
    }
    this.frame++;
    for (let note = NOTE_MIN; note <= NOTE_MAX; note++) {
      salience[note] = this.bands[this.bandOfNote[note]].salienceCache[note];
    }

    // 判定用: しきい値以上で、隣の半音より極端に弱くないもの
    const threshold = this.presenceThreshold;
    const margin = this.neighborMargin;
    const candidates = [];
    for (let note = NOTE_MIN; note <= NOTE_MAX; note++) {
      const s = salience[note];
      if (s < threshold) continue;
      const below = note > NOTE_MIN ? salience[note - 1] : 0;
      const above = note < NOTE_MAX ? salience[note + 1] : 0;
      if (s < Math.max(below, above) - margin) continue;
      candidates.push(note);
    }

    // 低い音 (基音がある) の倍音にあたるだけの上の音を除く。
    // 低い方から順に、残った音との関係を見る。
    const kept = [];
    for (let i = 0; i < candidates.length; i++) {
      const note = candidates[i];
      const band = this.bands[this.bandOfNote[note]];
      let explained = false;
      for (let j = 0; j < kept.length && !explained; j++) {
        if (!HARMONIC_INTERVALS.has(note - kept[j])) continue;
        const lowerBand = this.bands[this.bandOfNote[kept[j]]];
        const lowerProminence = lowerBand.fundamentalProminence(kept[j]) -
          lowerBand.prominenceOffsetDb;
        if (lowerProminence < this.minProminence) continue;
        explained = band.fundamentalProminence(note) - band.prominenceOffsetDb <
          lowerProminence - this.harmonicMarginDb;
      }
      if (!explained) {
        kept.push(note);
        this.present[note] = 1;
      }
    }

    if (!this.computePrimary) return result;

    // 表示用: 強い順に選び、選んだ音の倍音のスペクトルを取り除いて、
    // 残りで根拠が足りる音だけを主な音程とする (倍音だけの上の音を除く)
    for (const band of this.bands) band.resetResidual();
    const primaryThreshold = threshold * 0.9;
    for (let round = 0; round < 10 && kept.length > 0; round++) {
      let best = -1;
      let bestSalience = 0;
      for (let i = 0; i < kept.length; i++) {
        const note = kept[i];
        const band = this.bands[this.bandOfNote[note]];
        const s = band.salienceOf(note, band.residual);
        if (s > bestSalience) {
          bestSalience = s;
          best = i;
        }
      }
      if (best < 0 || bestSalience < primaryThreshold) break;
      const note = kept[best];
      kept.splice(best, 1);
      result.primary.push(note);
      for (const band of this.bands) band.consume(note);
    }
    result.primary.sort((a, b) => a - b);
    return result;
  }
}

// マイクを開いて PitchAnalyzer で解析し続ける
export class PitchDetector {
  #audioContext = null;
  #analyser = null;
  #source = null;
  #stream = null;
  #analyzer = null;
  #buffer = null;
  #rafId = null;
  #onFrame;
  #getTime;
  #analyzerOptions;

  constructor(options = {}) {
    this.#onFrame = options.onFrame ?? (() => {});
    this.#getTime = options.getTime ?? (() => performance.now() / 1000);
    this.#analyzerOptions = options.analyzer ?? {};
  }

  async start() {
    this.#audioContext = new (window.AudioContext ||
      window.webkitAudioContext)();
    this.#stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    this.#source = this.#audioContext.createMediaStreamSource(this.#stream);
    this.#analyzer = new PitchAnalyzer(
      this.#audioContext.sampleRate,
      this.#analyzerOptions,
    );
    this.#analyser = this.#audioContext.createAnalyser();
    this.#analyser.fftSize = this.#analyzer.fftSize;
    this.#source.connect(this.#analyser);
    this.#buffer = new Float32Array(this.#analyser.fftSize);
    this.#loop();
  }

  stop() {
    if (this.#rafId) cancelAnimationFrame(this.#rafId);
    this.#rafId = null;
    if (this.#stream) {
      for (const track of this.#stream.getTracks()) track.stop();
    }
    this.#stream = null;
    if (this.#audioContext) this.#audioContext.close();
    this.#audioContext = null;
  }

  #loop() {
    this.#rafId = requestAnimationFrame(() => this.#loop());
    this.#analyser.getFloatTimeDomainData(this.#buffer);
    const result = this.#analyzer.analyze(this.#buffer);
    this.#onFrame({ time: this.#getTime(), ...result });
  }
}
