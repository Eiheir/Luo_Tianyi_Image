'use strict';
/**
 * 查重 worker：只负责"逐对打分"，不做归组。
 * 主线程把条目快照、遍历顺序与配对区间传进来，worker 用与主线程完全相同的
 * dedup.pairMatch 判定每一个 i<j，只回传命中的对（稀疏结果）。
 *
 * 为什么只回传命中：全库完整矩阵里 99% 以上是不相似对，把每个负样本都回传
 * 会让消息体积翻几个数量级；缺失即视为不相似，主线程据此重放贪心即可。
 */

const { parentPort, workerData } = require('worker_threads');
const dedup = require('./dedup');

const {
  items, order, cfg, threshold, cropThreshold,
  rowStarts, addStart, addedIdx, isAdded, start, end
} = workerData;

const n = order.length;
const decorated = new Map();
const itemOf = (rel) => {
  let it = decorated.get(rel);
  if (!it) {
    it = { rel, ...(items[rel] || {}) };
    decorated.set(rel, it);
  }
  return it;
};

const nccCache = new Map();
const positives = [];

/** 行内第 off 个配对对应的 j（与主线程 buildPairPlan/pairJOf 保持一致） */
function pairJOf(i, off) {
  if (!addedIdx || isAdded[i]) return i + 1 + off;
  return addedIdx[addStart[i] + off];
}

for (let i = 0; i < n; i += 1) {
  const rs = rowStarts[i];
  const re = rowStarts[i + 1];
  if (re <= start || rs >= end) continue;
  const from = Math.max(start, rs) - rs;
  const to = Math.min(end, re) - rs;
  if (to <= from) continue;
  const pivot = itemOf(order[i]);
  for (let k = from; k < to; k += 1) {
    const j = pairJOf(i, k);
    const hit = dedup.pairMatch(pivot, itemOf(order[j]), nccCache, cfg, threshold, cropThreshold);
    if (hit) positives.push([i, j, hit.distance, hit.via, hit.score]);
  }
}

parentPort.postMessage({ positives });
