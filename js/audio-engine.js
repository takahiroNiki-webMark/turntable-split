"use strict";
/* ============================================================
   audio-engine.js
   再生・一時停止・ホールド・BPM/Warmthのパラメータ制御・
   波形データ生成・ホットキュー・音声グラフ構築を担当する。
   UI側(ui.js)は window.AudioEngine 経由でのみ操作する。
   依存：bpm-detect.js（先に読み込むこと）

   ※ ポーズ／ホールド時の効果音は廃止（無音）。
   ============================================================ */

const AudioEngine = (function(){

  let ctx = null;
  let buffer = null;

  let source = null;
  let wowLfo = null, flutterLfo = null, wowGain = null, flutterGain = null, lfoSum = null;
  let shaper = null, hiShelf = null, loShelf = null, masterGain = null;

  let rate = 1.0;    // playbackRate multiplier (1.0 = 0%)
  let warmth = 0.0;  // 0..1, デフォルトはエフェクトなし(フラット)
  let baseBPM = null; // 自動解析されたBPM(未解析ならnull)

  let isPlaying = false; // 論理的な再生状態（ホールド中の一時停止は含まない）
  let isHeld = false;    // タッチ/ドラッグでホールド中かどうか
  let startCtxTime = 0;  // 現在のsourceを開始したときのctx.currentTime
  let startOffset = 0;   // 現在のsourceを開始したときのバッファ内オフセット(秒)
  let heldOffset = 0;    // ホールド開始時／シーク時に確定させた再生位置(秒)

  let waveformPeaks = null; // [[min,max], ...]（DB化しない・都度計算）
  const WAVEFORM_BUCKETS = 1000;

  let hotCues = [null, null, null, null]; // 各スロット：秒数 または null（セッション限定、保存しない）

  let trackEndedCallback = null; // 曲が最後まで自然再生された時にUI側へ通知するためのコールバック

  const RPM = 33 + 1/3;

  /* ---------------- 音声グラフの構築 ---------------- */
  function ensureContext(){
    if(ctx) return;
    ctx = new (window.AudioContext || window.webkitAudioContext)();

    shaper = ctx.createWaveShaper();
    hiShelf = ctx.createBiquadFilter();
    hiShelf.type = "highshelf";
    hiShelf.frequency.value = 7500;
    loShelf = ctx.createBiquadFilter();
    loShelf.type = "lowshelf";
    loShelf.frequency.value = 160;
    masterGain = ctx.createGain();
    masterGain.gain.value = 0.9;

    shaper.connect(hiShelf);
    hiShelf.connect(loShelf);
    loShelf.connect(masterGain);
    masterGain.connect(ctx.destination);

    wowLfo = ctx.createOscillator();
    wowLfo.frequency.value = 0.65;
    flutterLfo = ctx.createOscillator();
    flutterLfo.frequency.value = 7.5;
    wowGain = ctx.createGain();
    flutterGain = ctx.createGain();
    lfoSum = ctx.createGain();
    wowLfo.connect(wowGain);
    flutterLfo.connect(flutterGain);
    wowGain.connect(lfoSum);
    flutterGain.connect(lfoSum);
    wowLfo.start();
    flutterLfo.start();
    applyWarmth(warmth);
  }

  function makeSaturationCurve(amount){
    const k = Math.max(amount * 4, 0.0001);
    const n = 1024;
    const curve = new Float32Array(n);
    const norm = Math.tanh(k);
    for(let i = 0; i < n; i++){
      const x = (i / (n - 1)) * 2 - 1;
      curve[i] = Math.tanh(k * x) / norm;
    }
    return curve;
  }

  function applyWarmth(w){
    warmth = w;
    if(!ctx) return;
    shaper.curve = makeSaturationCurve(w);
    hiShelf.gain.setTargetAtTime(-5 * w, ctx.currentTime, 0.05);
    loShelf.gain.setTargetAtTime(1.5 * w, ctx.currentTime, 0.05);
    wowGain.gain.setTargetAtTime(0.003 * w, ctx.currentTime, 0.05);
    flutterGain.gain.setTargetAtTime(0.0012 * w, ctx.currentTime, 0.05);
  }

  /* ---------------- 再生エンジン ---------------- */
  function currentPosition(){
    if(!buffer) return 0;
    if(isPlaying && !isHeld && source){
      const elapsed = (ctx.currentTime - startCtxTime) * rate;
      return (startOffset + elapsed) % buffer.duration;
    }
    return heldOffset % buffer.duration;
  }

  function handleSourceEnded(){
    // 手動での停止（一時停止・ホールド・シーク等）ではなく、
    // 曲を最後まで自然再生し終えた場合のみここに到達する
    isPlaying = false;
    heldOffset = 0; // 曲冒頭に戻す
    source = null;
    if(trackEndedCallback) trackEndedCallback();
  }

  function startSourceAt(offset){
    if(source){
      source.onended = null; // 差し替え時に「自然終了」と誤検知しないよう、先に無効化する
      try{ source.stop(); }catch(e){}
      source.disconnect();
    }
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    lfoSum.connect(source.playbackRate);
    source.connect(shaper);
    source.onended = handleSourceEnded;
    source.start(0, offset);
    startCtxTime = ctx.currentTime;
    startOffset = offset;
  }

  function play(){
    if(!buffer) return;
    ensureContext();
    if(ctx.state === "suspended") ctx.resume();
    isPlaying = true;
    startSourceAt(heldOffset % buffer.duration);
  }

  function pauseTransport(){
    if(!isPlaying) return;
    heldOffset = currentPosition();
    if(source){
      source.onended = null; // 手動停止のため、自然終了扱いにしない
      try{ source.stop(); }catch(e){}
      source.disconnect();
      source = null;
    }
    isPlaying = false;
  }

  /* ---------------- シーク（波形クリック／ホットキュー共通） ---------------- */
  function seekTo(time){
    if(!buffer) return;
    const clamped = Math.max(0, Math.min(time, buffer.duration - 0.001));
    heldOffset = clamped;
    if(isHeld) return; // ホールド中は解放されるまで音・見た目とも静止のまま
    if(isPlaying){
      startSourceAt(clamped);
    }
    // 再生していない場合は heldOffset の更新だけで反映される（currentPosition経由）
  }

  /* ---------------- ホールド（レコードを押さえる操作、無音） ---------------- */
  function engageHold(){
    if(!buffer || isHeld) return;
    heldOffset = currentPosition(); // isHeldをtrueにする前に、実際の再生位置を確定させる
    isHeld = true;
    if(source){
      source.onended = null; // 手動停止のため、自然終了扱いにしない
      try{ source.stop(); }catch(e){}
      source.disconnect();
      source = null;
    }
  }

  function releaseHold(){
    if(!isHeld) return;
    isHeld = false;
    if(isPlaying){
      startSourceAt(heldOffset % buffer.duration);
    }
  }

  /* ---------------- BPM / Warmth 制御 ---------------- */
  function setBpmPercent(pct){
    rate = 1 + pct / 100;
    if(source){
      // レート変更で再生位置がズレないよう、現在位置を再アンカーする
      heldOffset = currentPosition();
      startSourceAt(heldOffset);
    }
    if(ctx && source) source.playbackRate.setTargetAtTime(rate, ctx.currentTime, 0.05);
  }

  /* ---------------- 波形データ生成（都度計算、保存しない） ---------------- */
  function computeWaveformPeaks(audioBuffer, buckets){
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
    const len = ch0.length;
    const bucketSize = Math.max(1, Math.floor(len / buckets));
    const peaks = new Array(buckets);
    for(let b = 0; b < buckets; b++){
      let min = 1, max = -1;
      const start = b * bucketSize;
      const end = Math.min(len, start + bucketSize);
      for(let i = start; i < end; i++){
        const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
        if(s < min) min = s;
        if(s > max) max = s;
      }
      if(end <= start){ min = 0; max = 0; }
      peaks[b] = [min, max];
    }
    return peaks;
  }

  /* ---------------- ホットキュー（セッション限定、DB保存なし） ---------------- */
  function setHotCueAt(slot, time){
    if(slot < 0 || slot > 3 || !buffer) return;
    hotCues[slot] = Math.max(0, Math.min(time, buffer.duration - 0.001));
  }
  function clearHotCue(slot){
    if(slot < 0 || slot > 3) return;
    hotCues[slot] = null;
  }
  function jumpToHotCue(slot){
    if(slot < 0 || slot > 3 || hotCues[slot] == null) return;
    seekTo(hotCues[slot]);
  }
  function nextEmptyCueSlot(){
    return hotCues.findIndex((v) => v == null);
  }

  function onTrackEnded(callback){
    trackEndedCallback = callback;
  }

  /* ---------------- ファイル読み込み ---------------- */
  async function loadFile(file){
    ensureContext();
    if(ctx.state === "suspended") await ctx.resume();

    const arrayBuffer = await file.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    buffer = decoded;
    heldOffset = 0;
    isPlaying = false;
    isHeld = false;
    hotCues = [null, null, null, null];

    // 解析は少し重いので、呼び出し側で描画を挟んでから実行させる
    baseBPM = estimateBPM(decoded);
    waveformPeaks = computeWaveformPeaks(decoded, WAVEFORM_BUCKETS);
    return { duration: decoded.duration, baseBPM };
  }

  return {
    ensureContext,
    loadFile,
    play,
    pauseTransport,
    engageHold,
    releaseHold,
    setBpmPercent,
    applyWarmth,
    currentPosition,
    seekTo,
    setHotCueAt,
    clearHotCue,
    jumpToHotCue,
    nextEmptyCueSlot,
    onTrackEnded,
    get isPlaying(){ return isPlaying; },
    get isHeld(){ return isHeld; },
    get rate(){ return rate; },
    get baseBPM(){ return baseBPM; },
    get hasTrack(){ return !!buffer; },
    get duration(){ return buffer ? buffer.duration : 0; },
    get RPM(){ return RPM; },
    get waveformPeaks(){ return waveformPeaks; },
    get hotCues(){ return hotCues.slice(); },
  };
})();

window.AudioEngine = AudioEngine;
