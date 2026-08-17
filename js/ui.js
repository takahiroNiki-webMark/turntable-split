"use strict";
/* ============================================================
   ui.js
   DOM要素の取得、ポインター操作、回転/波形描画ループ、
   スライダー、ホットキューを担当する。実際の音声処理は行わず、
   すべて window.AudioEngine 経由で操作する。
   依存：audio-engine.js（先に読み込むこと）
   ============================================================ */

const UI = (function(){

  const $ = (id) => document.getElementById(id);

  const CUE_COLORS = ["#E0A458", "#7FD1B9", "#D96E6E", "#B98CE0"];
  const LONG_PRESS_MS = 500;
  const MARKER_HIT_PX = 9;

  let platterWrap, platter, cueLight, touchHint, labelText;
  let loadBtn, playBtn, playIcon, fileInput, statusEl;
  let bpmSlider, bpmValue, bpmReset, warmthSlider, warmthValue;
  let waveformWrap, waveformBase, waveformOverlay, cueButtons;

  let rotationAngle = 0;   // degrees, pause/resumeをまたいで保持する
  let dragStartX = 0;
  let dragAngleAtStart = 0;
  let rafId = null;

  function cacheDom(){
    platterWrap = $("platterWrap");
    platter = $("platter");
    cueLight = $("cueLight");
    touchHint = $("touchHint");
    labelText = $("labelText");
    loadBtn = $("loadBtn");
    playBtn = $("playBtn");
    playIcon = $("playIcon");
    fileInput = $("fileInput");
    statusEl = $("status");
    bpmSlider = $("bpmSlider");
    bpmValue = $("bpmValue");
    bpmReset = $("bpmReset");
    warmthSlider = $("warmthSlider");
    warmthValue = $("warmthValue");
    waveformWrap = $("waveformWrap");
    waveformBase = $("waveformBase");
    waveformOverlay = $("waveformOverlay");
    cueButtons = [$("cue0"), $("cue1"), $("cue2"), $("cue3")];
  }

  /* ---------------- 再生アイコン / ステータス表示 ---------------- */
  function setPlayIcon(playing){
    playIcon.innerHTML = playing
      ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>'
      : '<path d="M8 5l12 7-12 7V5z"/>';
    playBtn.lastChild.textContent = playing ? " Pause" : " Play";
  }

  function refreshTransportUI(){
    setPlayIcon(AudioEngine.isPlaying);
    cueLight.classList.toggle("on", AudioEngine.isPlaying);
    statusEl.textContent = AudioEngine.isPlaying ? "Playing" : "Paused";
  }

  /* ---------------- 回転描画ループ ---------------- */
  function renderLoop(){
    rafId = requestAnimationFrame(renderLoop);

    if(!AudioEngine.hasTrack){
      platter.style.transform = `rotate(${rotationAngle}deg)`;
      return;
    }
    if(!AudioEngine.isHeld){
      const pos = AudioEngine.currentPosition();
      const rps = (AudioEngine.RPM / 60) * AudioEngine.rate;
      rotationAngle = (pos * rps * 360) % 360;
    }
    platter.style.transform = `rotate(${rotationAngle}deg)`;

    drawWaveformOverlay();
  }

  /* ---------------- ポインター操作（レコード：ホールド/ドラッグ） ---------------- */
  function wirePointerEvents(){
    platterWrap.addEventListener("pointerdown", (e) => {
      if(!AudioEngine.hasTrack) return;
      platterWrap.setPointerCapture(e.pointerId);
      dragStartX = e.clientX;
      dragAngleAtStart = rotationAngle;
      AudioEngine.engageHold();
    });

    platterWrap.addEventListener("pointermove", (e) => {
      if(!AudioEngine.isHeld) return;
      const dx = e.clientX - dragStartX;
      rotationAngle = dragAngleAtStart + dx * 0.6;
    });

    function endHold(){
      if(!AudioEngine.isHeld) return;
      AudioEngine.releaseHold();
    }
    platterWrap.addEventListener("pointerup", endHold);
    platterWrap.addEventListener("pointercancel", endHold);
    platterWrap.addEventListener("pointerleave", (e) => {
      if(e.buttons === 0) endHold();
    });
  }

  /* ---------------- ファイル読み込み ---------------- */
  function wireFileLoading(){
    loadBtn.addEventListener("click", () => fileInput.click());

    fileInput.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if(!file) return;

      statusEl.textContent = "Loading…";
      playBtn.disabled = true;
      try{
        const name = file.name.replace(/\.[^.]+$/, "");
        labelText.innerHTML = name.length > 22 ? name.slice(0, 20) + "…" : name;
        statusEl.textContent = `Loaded: ${file.name} / Analyzing…`;
        playBtn.disabled = false;
        rotationAngle = 0;
        touchHint.classList.add("show");
        setTimeout(() => touchHint.classList.remove("show"), 2600);

        // 解析は少し重いので、上のステータス表示を描画してから実行する
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const { baseBPM } = await AudioEngine.loadFile(file);
        updateBpmReadout();
        updateCueButtons();
        drawWaveformBase();
        statusEl.textContent = baseBPM
          ? `Loaded: ${file.name} / Estimated ${baseBPM} BPM`
          : `Loaded: ${file.name} / BPM analysis unavailable`;
      }catch(err){
        console.error(err);
        statusEl.textContent = "Failed to load. Please try a different MP3 file.";
      }
    });
  }

  /* ---------------- トランスポート（再生/一時停止ボタン） ---------------- */
  function wireTransport(){
    playBtn.addEventListener("click", () => {
      if(!AudioEngine.hasTrack) return;
      if(AudioEngine.isPlaying) AudioEngine.pauseTransport();
      else AudioEngine.play();
      refreshTransportUI();
    });
  }

  /* ---------------- スライダー ---------------- */
  function updateSliderFill(slider, bipolar){
    const min = parseFloat(slider.min), max = parseFloat(slider.max), val = parseFloat(slider.value);
    const pct = ((val - min) / (max - min)) * 100;
    if(bipolar){
      const zeroPct = ((0 - min) / (max - min)) * 100;
      const lo = Math.min(zeroPct, pct), hi = Math.max(zeroPct, pct);
      slider.style.background = `linear-gradient(90deg,
        #3A2818 0%, #3A2818 ${lo}%,
        var(--amber) ${lo}%, var(--amber) ${hi}%,
        #3A2818 ${hi}%, #3A2818 100%)`;
    } else {
      slider.style.background = `linear-gradient(90deg,
        var(--amber) 0%, var(--amber) ${pct}%,
        #3A2818 ${pct}%, #3A2818 100%)`;
    }
  }

  function updateBpmReadout(){
    const pct = parseFloat(bpmSlider.value);
    if(AudioEngine.baseBPM){
      bpmValue.textContent = `${(AudioEngine.baseBPM * AudioEngine.rate).toFixed(1)} BPM`;
    } else {
      bpmValue.textContent = `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
    }
  }

  function wireSliders(){
    bpmSlider.addEventListener("input", () => {
      const pct = parseFloat(bpmSlider.value);
      AudioEngine.setBpmPercent(pct);
      updateBpmReadout();
      updateSliderFill(bpmSlider, true);
    });

    bpmReset.addEventListener("click", () => {
      bpmSlider.value = "0";
      AudioEngine.setBpmPercent(0);
      updateBpmReadout();
      updateSliderFill(bpmSlider, true);
    });

    warmthSlider.addEventListener("input", () => {
      const pct = parseFloat(warmthSlider.value);
      warmthValue.textContent = `${pct.toFixed(0)}%`;
      updateSliderFill(warmthSlider, false);
      AudioEngine.applyWarmth(pct / 100);
    });

    // 初期表示
    updateBpmReadout();
    warmthValue.textContent = "0%";
    updateSliderFill(bpmSlider, true);
    updateSliderFill(warmthSlider, false);
  }

  /* ---------------- 波形 + ホットキュー ---------------- */
  function sizeCanvas(canvas){
    const rect = waveformWrap.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    const ctx2d = canvas.getContext("2d");
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width: rect.width, height: rect.height, ctx: ctx2d };
  }

  function timeAtClientX(clientX){
    const rect = waveformWrap.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * AudioEngine.duration;
  }

  function xForTime(time, width){
    const duration = AudioEngine.duration;
    if(!duration) return 0;
    return (time / duration) * width;
  }

  function drawWaveformBase(){
    const { width, height, ctx: c } = sizeCanvas(waveformBase);
    c.clearRect(0, 0, width, height);
    const peaks = AudioEngine.waveformPeaks;
    if(!peaks || !peaks.length) return;

    const mid = height / 2;
    const barW = width / peaks.length;
    c.fillStyle = "#8A6636";
    for(let i = 0; i < peaks.length; i++){
      const [min, max] = peaks[i];
      const x = i * barW;
      const yTop = mid - max * mid * 0.92;
      const yBot = mid - min * mid * 0.92;
      c.fillRect(x, yTop, Math.max(1, barW - 0.4), Math.max(1, yBot - yTop));
    }
  }

  function drawWaveformOverlay(){
    if(!waveformOverlay.width) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = waveformOverlay.width / dpr;
    const height = waveformOverlay.height / dpr;
    const c = waveformOverlay.getContext("2d");
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, width, height);
    if(!AudioEngine.hasTrack) return;

    // ホットキュー マーカー
    const cues = AudioEngine.hotCues;
    cues.forEach((t, slot) => {
      if(t == null) return;
      const x = xForTime(t, width);
      c.fillStyle = CUE_COLORS[slot];
      c.fillRect(x - 1, 0, 2, height);
      c.beginPath();
      c.moveTo(x - 4, 0);
      c.lineTo(x + 4, 0);
      c.lineTo(x, 7);
      c.closePath();
      c.fill();
    });

    // 再生ヘッド
    const pos = AudioEngine.currentPosition();
    const px = xForTime(pos, width);
    c.strokeStyle = "#F2E9DD";
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(px, 0);
    c.lineTo(px, height);
    c.stroke();
  }

  function nearestCueSlot(clientX){
    const rect = waveformWrap.getBoundingClientRect();
    const cues = AudioEngine.hotCues;
    for(let slot = 0; slot < cues.length; slot++){
      if(cues[slot] == null) continue;
      const x = rect.left + xForTime(cues[slot], rect.width);
      if(Math.abs(clientX - x) <= MARKER_HIT_PX) return slot;
    }
    return -1;
  }

  function updateCueButtons(){
    const cues = AudioEngine.hotCues;
    cueButtons.forEach((btn, slot) => {
      btn.classList.toggle("set", cues[slot] != null);
    });
  }

  function wireWaveformInteraction(){
    let longPressTimer = null;
    let longPressFired = false;
    let downX = 0, downY = 0;

    waveformWrap.addEventListener("pointerdown", (e) => {
      if(!AudioEngine.hasTrack) return;
      downX = e.clientX; downY = e.clientY;
      longPressFired = false;
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        handleWaveformLongPress(e.clientX);
      }, LONG_PRESS_MS);
    });

    function cancelTimer(){
      if(longPressTimer){ clearTimeout(longPressTimer); longPressTimer = null; }
    }

    waveformWrap.addEventListener("pointermove", (e) => {
      if(!longPressTimer) return;
      if(Math.abs(e.clientX - downX) > 6 || Math.abs(e.clientY - downY) > 6){
        cancelTimer(); // ドラッグとみなし、タップ/長押しは発生させない
      }
    });

    waveformWrap.addEventListener("pointerup", (e) => {
      const wasLong = longPressFired;
      cancelTimer();
      if(!AudioEngine.hasTrack || wasLong) return;
      handleWaveformTap(e.clientX);
    });

    waveformWrap.addEventListener("pointerleave", cancelTimer);
    waveformWrap.addEventListener("pointercancel", cancelTimer);
  }

  function handleWaveformTap(clientX){
    const slot = nearestCueSlot(clientX);
    if(slot >= 0){
      AudioEngine.jumpToHotCue(slot);
    } else {
      AudioEngine.seekTo(timeAtClientX(clientX));
    }
  }

  function handleWaveformLongPress(clientX){
    const slot = nearestCueSlot(clientX);
    if(slot >= 0){
      AudioEngine.clearHotCue(slot);
    } else {
      const time = timeAtClientX(clientX);
      let target = AudioEngine.nextEmptyCueSlot();
      if(target < 0) target = 0; // 全埋まっている場合は先頭スロットを上書き
      AudioEngine.setHotCueAt(target, time);
    }
    updateCueButtons();
  }

  function wireCueButtons(){
    cueButtons.forEach((btn, slot) => {
      let timer = null;
      let fired = false;

      btn.addEventListener("pointerdown", () => {
        fired = false;
        timer = setTimeout(() => {
          fired = true;
          AudioEngine.clearHotCue(slot);
          updateCueButtons();
        }, LONG_PRESS_MS);
      });

      btn.addEventListener("pointerup", () => {
        if(timer){ clearTimeout(timer); timer = null; }
        if(fired || !AudioEngine.hasTrack) return;
        const cues = AudioEngine.hotCues;
        if(cues[slot] == null){
          AudioEngine.setHotCueAt(slot, AudioEngine.currentPosition());
        } else {
          AudioEngine.jumpToHotCue(slot);
        }
        updateCueButtons();
      });

      btn.addEventListener("pointerleave", () => {
        if(timer){ clearTimeout(timer); timer = null; }
      });
    });
  }

  function wireResize(){
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      if(resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if(AudioEngine.hasTrack) drawWaveformBase();
      }, 150);
    });
  }

  /* ---------------- init ---------------- */
  function init(){
    cacheDom();
    wirePointerEvents();
    wireFileLoading();
    wireTransport();
    wireSliders();
    wireWaveformInteraction();
    wireCueButtons();
    wireResize();
    sizeCanvas(waveformBase);
    sizeCanvas(waveformOverlay);

    // 曲が最後まで再生され自然終了した場合、トランスポートUIを一時停止状態に更新する
    AudioEngine.onTrackEnded(() => {
      refreshTransportUI();
    });

    rafId = requestAnimationFrame(renderLoop);
  }

  return { init };
})();

window.UI = UI;
