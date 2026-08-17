"use strict";
/* ============================================================
   bpm-detect.js
   簡易オンセット検出＋ヒストグラム法によるBPM自動解析。
   デコード済みのAudioBufferを受け取り、推定BPM(整数)または
   解析不能時はnullを返す。
   ============================================================ */

function estimateBPM(audioBuffer){
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const sr = audioBuffer.sampleRate;

  // 1) 短いブロック単位でエネルギー(RMS)包絡線を作る（キック等の低域が支配的なので全帯域で近似）
  const blockSize = 1024;
  const numBlocks = Math.floor(ch0.length / blockSize);
  const envelope = new Float32Array(numBlocks);
  for(let b = 0; b < numBlocks; b++){
    let sum = 0;
    const start = b * blockSize;
    for(let i = 0; i < blockSize; i++){
      const s = ch1 ? (ch0[start+i] + ch1[start+i]) * 0.5 : ch0[start+i];
      sum += s * s;
    }
    envelope[b] = Math.sqrt(sum / blockSize);
  }
  const blockSec = blockSize / sr;

  // 2) オンセット強度 = 包絡線 - その移動平均（局所的な立ち上がりだけを残す）
  const smoothWin = Math.max(4, Math.round(0.15 / blockSec)); // 約150msの移動平均
  const onset = new Float32Array(numBlocks);
  let runningSum = 0;
  const q = [];
  for(let i = 0; i < numBlocks; i++){
    q.push(envelope[i]);
    runningSum += envelope[i];
    if(q.length > smoothWin) runningSum -= q.shift();
    const localMean = runningSum / q.length;
    onset[i] = Math.max(0, envelope[i] - localMean);
  }

  // 3) 適応的しきい値でピーク（オンセット）位置を検出
  const peaks = [];
  const minGapSec = 0.24; // 250 BPM相当を上限として近すぎるピークを除外
  const minGapBlocks = Math.round(minGapSec / blockSec);
  let lastPeak = -minGapBlocks;
  for(let i = 1; i < numBlocks - 1; i++){
    if(onset[i] > onset[i-1] && onset[i] >= onset[i+1] && onset[i] > 0.015){
      if(i - lastPeak >= minGapBlocks){
        peaks.push(i);
        lastPeak = i;
      }
    }
  }
  if(peaks.length < 4) return null; // 解析に足る手がかりがない

  // 4) ピーク間隔をBPM候補に変換し、60-190 BPMへオクターブ折り畳み
  const votes = new Map(); // 1 BPM刻みのヒストグラム
  for(let i = 1; i < peaks.length; i++){
    let intervalSec = (peaks[i] - peaks[i-1]) * blockSec;
    if(intervalSec <= 0) continue;
    let bpm = 60 / intervalSec;
    while(bpm < 70) bpm *= 2;
    while(bpm > 180) bpm /= 2;
    const bucket = Math.round(bpm);
    votes.set(bucket, (votes.get(bucket) || 0) + 1);
  }
  if(votes.size === 0) return null;

  let bestBucket = null, bestCount = -1;
  votes.forEach((count, bucket) => {
    if(count > bestCount){ bestCount = count; bestBucket = bucket; }
  });
  return bestBucket;
}
