import { deflateSync, inflateSync } from "node:zlib";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function readInputPng(file) {
  const buf = readFileSync(file);
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = new Uint8Array(width * height * 4);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const row = y * stride;
    const up = row - stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[row + x - 4] : 0;
      const above = y > 0 ? pixels[up + x] : 0;
      const upperLeft = y > 0 && x >= 4 ? pixels[up + x - 4] : 0;
      let v = raw[src++];
      if (filter === 1) v += left;
      else if (filter === 2) v += above;
      else if (filter === 3) v += (left + above) >> 1;
      else if (filter === 4) v += paeth(left, above, upperLeft);
      pixels[row + x] = v & 255;
    }
  }
  return { width, height, pixels };
}

function filterRowInto(raw, rawOff, prev, prevOff, out, outOff, len, bpp, mode) {
  for (let i = 0; i < len; i++) {
    const x = raw[rawOff + i];
    const left = i >= bpp ? raw[rawOff + i - bpp] : 0;
    const above = prev ? prev[prevOff + i] : 0;
    const upperLeft = prev && i >= bpp ? prev[prevOff + i - bpp] : 0;
    let pred = 0;
    if (mode === 1) pred = left;
    else if (mode === 2) pred = above;
    else if (mode === 3) pred = (left + above) >> 1;
    else if (mode === 4) pred = paeth(left, above, upperLeft);
    out[outOff + i] = (x - pred) & 255;
  }
}

const absByte = new Int16Array(256);
for (let i = 0; i < 256; i++) absByte[i] = i < 128 ? i : 256 - i;
const clogc = new Float64Array(8192);
for (let i = 1; i < clogc.length; i++) clogc[i] = i * Math.log(i);

function rowScore(buf, off, len, kind) {
  if (kind === 0) {
    let s = 0;
    for (let i = 0; i < len; i++) s += absByte[buf[off + i]];
    return s;
  }
  const counts = new Int32Array(256);
  for (let i = 0; i < len; i++) counts[buf[off + i]]++;
  let s = 0;
  for (let i = 0; i < 256; i++) if (counts[i]) s += clogc[counts[i]];
  return -s;
}

function makeFiltered(plane, width, height, bpp, style) {
  const rowLen = width * bpp;
  const out = Buffer.alloc(height * (rowLen + 1));
  if (style === "rowtrial") {
    let dst = 0;
    for (let y = 0; y < height; y++) {
      const rawOff = y * rowLen;
      let bestRow = null;
      let bestSize = Infinity;
      const dict = dst > 0 ? out.subarray(Math.max(0, dst - 8192), dst) : undefined;
      for (let mode = 0; mode <= 4; mode++) {
        const row = Buffer.alloc(rowLen + 1);
        row[0] = mode;
        filterRowInto(plane, rawOff, y > 0 ? plane : null, rawOff - rowLen, row, 1, rowLen, bpp, mode);
        const size = deflateSync(row, { level: 1, dictionary: dict }).length;
        if (size < bestSize) {
          bestSize = size;
          bestRow = row;
        }
      }
      bestRow.copy(out, dst);
      dst += rowLen + 1;
    }
    return out;
  }
  if (style === "band") {
    const bandRows = 8;
    let dst = 0;
    for (let bandStart = 0; bandStart < height; bandStart += bandRows) {
      const bandEnd = Math.min(height, bandStart + bandRows);
      let bestBand = null;
      let bestSize = Infinity;
      for (let mode = 0; mode <= 4; mode++) {
        const band = Buffer.alloc((bandEnd - bandStart) * (rowLen + 1));
        let bd = 0;
        for (let y = bandStart; y < bandEnd; y++) {
          const rawOff = y * rowLen;
          band[bd++] = mode;
          filterRowInto(plane, rawOff, y > 0 ? plane : null, rawOff - rowLen, band, bd, rowLen, bpp, mode);
          bd += rowLen;
        }
        const dict = dst > 0 ? out.subarray(Math.max(0, dst - 32768), dst) : undefined;
        const size = deflateSync(band, { level: 1, dictionary: dict }).length;
        if (size < bestSize) {
          bestSize = size;
          bestBand = band;
        }
      }
      bestBand.copy(out, dst);
      dst += bestBand.length;
    }
    return out;
  }
  const trial = new Uint8Array(rowLen);
  let dst = 0;
  for (let y = 0; y < height; y++) {
    const rawOff = y * rowLen;
    const prevOff = rawOff - rowLen;
    const prev = y > 0 ? plane : null;
    let chosen = 0;
    if (style === "none") chosen = 0;
    else if (style === "sub") chosen = 1;
    else if (style === "up") chosen = y === 0 ? 0 : 2;
    else if (style === "paeth") chosen = 4;
    else {
      const kind = style === "entropy" ? 1 : 0;
      let best = Infinity;
      for (let mode = 0; mode <= 4; mode++) {
        filterRowInto(plane, rawOff, prev, prevOff, trial, 0, rowLen, bpp, mode);
        const score = rowScore(trial, 0, rowLen, kind);
        if (score < best) {
          best = score;
          chosen = mode;
        }
      }
    }
    out[dst++] = chosen;
    filterRowInto(plane, rawOff, prev, prevOff, out, dst, rowLen, bpp, chosen);
    dst += rowLen;
  }
  return out;
}

function encodePng(width, height, colourType, plte, trns, stream) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [Buffer.from(PNG_SIG), chunk("IHDR", ihdr)];
  if (plte) parts.push(chunk("PLTE", plte));
  if (trns) parts.push(chunk("tRNS", trns));
  parts.push(chunk("IDAT", stream));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function compressStream(stream, strategy, memLevel) {
  return deflateSync(stream, { level: 9, memLevel, strategy });
}

function rankStream(stream) {
  return deflateSync(stream, { level: 6, memLevel: 9, strategy: 0 });
}

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const lenCodeOfLen = new Int16Array(259);
const lenExtraVal = new Int16Array(259);
const LEN_BOUNDARY = new Uint8Array(259);
for (let c = 0; c < LEN_BASE.length; c++) {
  LEN_BOUNDARY[LEN_BASE[c]] = 1;
  const from = LEN_BASE[c];
  const to = c + 1 < LEN_BASE.length ? LEN_BASE[c + 1] - 1 : 258;
  for (let len = from; len <= to; len++) {
    lenCodeOfLen[len] = 257 + c;
    lenExtraVal[len] = len - from;
  }
}
lenCodeOfLen[258] = 285;
lenExtraVal[258] = 0;
const distCodeOfDist = new Int16Array(32769);
const distExtraVal = new Int16Array(32769);
for (let c = 0; c < DIST_BASE.length; c++) {
  const from = DIST_BASE[c];
  const to = c + 1 < DIST_BASE.length ? DIST_BASE[c + 1] - 1 : 32768;
  for (let d = from; d <= to; d++) {
    distCodeOfDist[d] = c;
    distExtraVal[d] = d - from;
  }
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>= 1;
  }
  return r;
}

function packageMergeLengths(freq, maxLen) {
  const lengths = new Uint8Array(freq.length);
  const leaves = [];
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) leaves.push({ w: freq[s], syms: [s] });
  if (leaves.length === 0) return lengths;
  if (leaves.length === 1) {
    lengths[leaves[0].syms[0]] = 1;
    return lengths;
  }
  leaves.sort((a, b) => a.w - b.w || a.syms[0] - b.syms[0]);
  let cur = leaves;
  for (let depth = 1; depth < maxLen; depth++) {
    const packages = [];
    for (let i = 0; i + 1 < cur.length; i += 2) {
      packages.push({ w: cur[i].w + cur[i + 1].w, syms: cur[i].syms.concat(cur[i + 1].syms) });
    }
    const merged = [];
    let a = 0;
    let b = 0;
    while (a < packages.length || b < leaves.length) {
      if (b >= leaves.length || (a < packages.length && packages[a].w <= leaves[b].w)) merged.push(packages[a++]);
      else merged.push(leaves[b++]);
    }
    cur = merged;
  }
  const take = 2 * leaves.length - 2;
  for (let i = 0; i < take && i < cur.length; i++) {
    for (const s of cur[i].syms) lengths[s]++;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const blCount = new Int32Array(16);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const rev = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len) rev[s] = reverseBits(nextCode[len]++, len);
  }
  return rev;
}

function makeCosts(freq) {
  const scale = 128;
  let totalLit = 0;
  for (let i = 0; i < 286; i++) totalLit += freq.lit[i];
  let totalDist = 0;
  for (let i = 0; i < 30; i++) totalDist += freq.dist[i];
  const litSymCost = new Int32Array(286);
  for (let s = 0; s < 286; s++) {
    litSymCost[s] = Math.round(-Math.log2((freq.lit[s] + 1) / (totalLit + 286)) * scale);
  }
  const litCost = new Int32Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litSymCost[b];
  const lenCost = new Int32Array(259);
  for (let len = 3; len <= 258; len++) {
    const code = lenCodeOfLen[len];
    lenCost[len] = litSymCost[code] + LEN_EXTRA[code - 257] * scale;
  }
  const distSymCost = new Int32Array(30);
  for (let s = 0; s < 30; s++) {
    distSymCost[s] = Math.round(-Math.log2((freq.dist[s] + 1) / (totalDist + 30)) * scale);
  }
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const code = distCodeOfDist[d];
    distCost[d] = distSymCost[code] + DIST_EXTRA[code] * scale;
  }
  return { litCost, lenCost, distCost };
}

function computeMatches(data, stride, chainLimit) {
  const n = data.length;
  const mLen = new Uint16Array(n);
  const mDist = new Uint16Array(n);
  const aLen = new Uint16Array(n);
  const aDist = new Uint16Array(n);
  const nLen = new Uint16Array(n);
  const nDist = new Uint16Array(n);
  const cLen = new Uint16Array(n);
  const cDist = new Uint16Array(n);
  const head = new Int32Array(2097152).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const runHead = new Int32Array(256 * 259).fill(-1);
  const runPrev = new Int32Array(n).fill(-1);
  const rem = new Uint16Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    rem[i] = i + 1 < n && data[i] === data[i + 1] ? Math.min(rem[i + 1] + 1, 258) : 1;
  }
  function extendFrom(cand, i, startLen, maxLen) {
    let len = startLen;
    const firstPhase = Math.min(maxLen, Math.max(startLen, 16));
    while (len < firstPhase && data[cand + len] === data[i + len]) len++;
    if (len === firstPhase && len < maxLen) {
      while (len + 4 <= maxLen) {
        const a = data[cand + len] | (data[cand + len + 1] << 8) | (data[cand + len + 2] << 16) | (data[cand + len + 3] << 24);
        const b = data[i + len] | (data[i + len + 1] << 8) | (data[i + len + 2] << 16) | (data[i + len + 3] << 24);
        if (a !== b) break;
        len += 4;
      }
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
    }
    return len;
  }
  for (let i = 0; i < n - 2; i++) {
    let best = 0;
    let bestDist = 0;
    let nearDist = 0;
    const maxLen = Math.min(258, n - i);
    if (rem[i] >= 3 && i > 0 && data[i] === data[i - 1]) {
      best = Math.min(rem[i], maxLen);
      bestDist = 1;
      cLen[i] = best;
      cDist[i] = 1;
      nearDist = 1;
      nLen[i] = best;
      nDist[i] = 1;
    }
    if (i > 0 && mLen[i - 1] > 1) {
      const d = mDist[i - 1];
      if (d > 0 && data[i] === data[i - d] && data[i + 1] === data[i - d + 1] && data[i + 2] === data[i - d + 2]) {
        const len = extendFrom(i - d, i, 3, maxLen);
        if (len >= 3) {
          if (len > best || (len === best && d < bestDist)) { best = len; bestDist = d; }
          if (d <= 1024 && len > cLen[i]) { cLen[i] = len; cDist[i] = d; }
          if (nearDist === 0 || d < nearDist) { nearDist = d; nLen[i] = len; nDist[i] = d; }
        }
      }
    }
    if (stride > 0 && i >= stride) {
      const cand = i - stride;
      if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
        const len = extendFrom(cand, i, 3, maxLen);
        aLen[i] = len;
        aDist[i] = stride;
        if (len > best || (len === best && stride < bestDist)) { best = len; bestDist = stride; }
        if (nearDist === 0 || stride < nearDist) { nearDist = stride; nLen[i] = len; nDist[i] = stride; }
      }
    }
    if (rem[i] >= 3 && best < 258) {
      let cand = runHead[data[i] * 259 + rem[i]];
      let visits = 64;
      while (cand >= 0 && visits-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        const len = extendFrom(cand, i, rem[i], maxLen);
        if (len > best || (len === best && dist < bestDist)) { best = len; bestDist = dist; }
        if (dist <= 1024 && len > cLen[i]) { cLen[i] = len; cDist[i] = dist; }
        if (nearDist === 0 || dist < nearDist) { nearDist = dist; nLen[i] = len; nDist[i] = dist; }
        if (best >= 258) break;
        cand = runPrev[cand];
      }
    }
    const midRun = rem[i] >= 3 && i > 0 && data[i] === data[i - 1] && best >= rem[i];
    const x = (data[i] | (data[i + 1] << 8) | (data[i + 2] << 16)) >>> 0;
    const h = (Math.imul(x, 2654435761) >>> 11) & 2097151;
    if (!midRun && best < 258) {
      let limit = chainLimit;
      if (best >= 128) limit = Math.min(limit, 32);
      else if (best >= 64) limit = Math.min(limit, 64);
      else if (best >= 32) limit = Math.min(limit, 128);
      else if (best >= 16) limit = Math.min(limit, 256);
      let cand = head[h];
      while (cand >= 0 && limit-- > 0) {
        const dist = i - cand;
        if (dist > 32768) break;
        const need = dist > 1024 ? best : cLen[i];
        const tieUseless = dist > 1024 ? dist >= bestDist : dist >= cDist[i];
        if (tieUseless && need >= 3 && need < maxLen && data[cand + need] !== data[i + need]) {
          cand = prev[cand];
          continue;
        }
        if (data[cand] === data[i] && data[cand + 1] === data[i + 1] && data[cand + 2] === data[i + 2]) {
          const len = extendFrom(cand, i, 3, maxLen);
          if (len > best || (len === best && dist < bestDist)) { best = len; bestDist = dist; }
          if (dist <= 1024 && len > cLen[i]) { cLen[i] = len; cDist[i] = dist; }
          if (nearDist === 0 || dist < nearDist) { nearDist = dist; nLen[i] = len; nDist[i] = dist; }
          if (best >= 258) break;
        }
        cand = prev[cand];
      }
    }
    if (best >= 3) {
      mLen[i] = best;
      mDist[i] = bestDist;
    }
    prev[i] = head[h];
    head[h] = i;
    if (rem[i] >= 3) {
      const key = data[i] * 259 + rem[i];
      runPrev[i] = runHead[key];
      runHead[key] = i;
    }
  }
  return { mLen, mDist, aLen, aDist, nLen, nDist, cLen, cDist };
}

function greedyTokens(data, start, end, matches) {
  const starts = [];
  const lens = [];
  const dists = [];
  let i = start;
  while (i < end) {
    const L = Math.min(matches.mLen[i] || 0, end - i);
    if (L >= 3) {
      const nextL = i + 1 < end ? Math.min(matches.mLen[i + 1] || 0, end - i - 1) : 0;
      if (nextL > L + 1) {
        starts.push(i);
        lens.push(1);
        dists.push(0);
        i++;
      } else {
        starts.push(i);
        lens.push(L);
        dists.push(matches.mDist[i]);
        i += L;
      }
    } else {
      starts.push(i);
      lens.push(1);
      dists.push(0);
      i++;
    }
  }
  return { starts, lens, dists, count: starts.length };
}

function optimalTokens(data, start, end, matches, costs, scratch) {
  const segLen = end - start;
  const dp = scratch.dp;
  const fromLen = scratch.fromLen;
  const fromDist = scratch.fromDist;
  dp.fill(0x3fffffff, 0, segLen + 1);
  dp[0] = 0;
  const { mLen, mDist, aLen, aDist, nLen, nDist, cLen, cDist } = matches;
  const { litCost, lenCost, distCost } = costs;
  for (let pos = 0; pos < segLen; pos++) {
    const cur = dp[pos];
    if (cur >= 0x3fffffff) continue;
    const i = start + pos;
    const litNext = cur + litCost[data[i]];
    if (litNext < dp[pos + 1]) {
      dp[pos + 1] = litNext;
      fromLen[pos + 1] = 1;
      fromDist[pos + 1] = 0;
    }
    for (let k = 0; k < 4; k++) {
      const rawLen = k === 0 ? mLen[i] : k === 1 ? aLen[i] : k === 2 ? nLen[i] : cLen[i];
      if (rawLen < 3) continue;
      const d = k === 0 ? mDist[i] : k === 1 ? aDist[i] : k === 2 ? nDist[i] : cDist[i];
      if (k > 0 && d === mDist[i]) continue;
      if (k >= 2 && d === aDist[i]) continue;
      if (k === 3 && d === nDist[i]) continue;
      const L = Math.min(rawLen, end - i);
      if (L < 3) continue;
      const base = cur + distCost[d];
      const shortL = Math.min(L, 32);
      for (let len = 3; len <= shortL; len++) {
        const nd = base + lenCost[len];
        const np = pos + len;
        if (nd < dp[np]) {
          dp[np] = nd;
          fromLen[np] = len;
          fromDist[np] = d;
        }
      }
      if (L > 32) {
        for (let c = 0; c < LEN_BASE.length; c++) {
          const endC = c + 1 < LEN_BASE.length ? LEN_BASE[c + 1] - 1 : 258;
          if (endC <= 32) continue;
          const len = Math.min(endC, L);
          const nd = base + lenCost[len];
          const np = pos + len;
          if (nd < dp[np]) {
            dp[np] = nd;
            fromLen[np] = len;
            fromDist[np] = d;
          }
          if (endC >= L) break;
        }
      }
    }
  }
  const starts = [];
  const lens = [];
  const dists = [];
  let p = segLen;
  while (p > 0) {
    const len = fromLen[p] || 1;
    starts.push(start + p - len);
    lens.push(len);
    dists.push(fromDist[p]);
    p -= len;
  }
  starts.reverse();
  lens.reverse();
  dists.reverse();
  return { starts, lens, dists, count: starts.length };
}

function tokenFreq(data, tokens) {
  const lit = new Int32Array(286);
  const dist = new Int32Array(30);
  lit[256] = 1;
  for (let t = 0; t < tokens.count; t++) {
    const d = tokens.dists[t];
    if (d === 0) lit[data[tokens.starts[t]]]++;
    else {
      lit[lenCodeOfLen[tokens.lens[t]]]++;
      dist[distCodeOfDist[d]]++;
    }
  }
  return { lit, dist };
}

function makeBitWriter() {
  const bytes = [];
  let bitbuf = 0;
  let bitcnt = 0;
  return {
    writeBits(value, count) {
      bitbuf |= value << bitcnt;
      bitcnt += count;
      while (bitcnt >= 8) {
        bytes.push(bitbuf & 255);
        bitbuf >>>= 8;
        bitcnt -= 8;
      }
    },
    finish() {
      if (bitcnt > 0) bytes.push(bitbuf & 255);
      return Buffer.from(bytes);
    },
  };
}

function encodeBlock(writer, data, tokens, finalBlock) {
  const freq = tokenFreq(data, tokens);
  const litLen = packageMergeLengths(freq.lit, 15);
  const distLen = packageMergeLengths(freq.dist, 15);
  let distUsed = 0;
  let distUsedIdx = -1;
  for (let i = 0; i < 30; i++) if (distLen[i]) {
    distUsed++;
    distUsedIdx = i;
  }
  if (distUsed === 1) distLen[distUsedIdx === 0 ? 1 : 0] = 1;
  const litRev = canonicalCodes(litLen);
  const distRev = canonicalCodes(distLen);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const rle = [];
  let idx = 0;
  while (idx < seq.length) {
    const v = seq[idx];
    let run = 1;
    while (idx + run < seq.length && seq[idx + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(138, r);
        rle.push({ sym: 18, extra: take - 11, bits: 7 });
        r -= take;
      }
      if (r >= 3) {
        rle.push({ sym: 17, extra: r - 3, bits: 3 });
        r = 0;
      }
      while (r-- > 0) rle.push({ sym: 0, extra: 0, bits: 0 });
    } else {
      rle.push({ sym: v, extra: 0, bits: 0 });
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(6, r);
        rle.push({ sym: 16, extra: take - 3, bits: 2 });
        r -= take;
      }
      while (r-- > 0) rle.push({ sym: v, extra: 0, bits: 0 });
    }
    idx += run;
  }
  const clFreq = new Int32Array(19);
  for (const r of rle) clFreq[r.sym]++;
  const clLen = packageMergeLengths(clFreq, 7);
  const clRev = canonicalCodes(clLen);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  writer.writeBits(finalBlock ? 1 : 0, 1);
  writer.writeBits(2, 2);
  writer.writeBits(hlit - 257, 5);
  writer.writeBits(hdist - 1, 5);
  writer.writeBits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) writer.writeBits(clLen[order[i]], 3);
  for (const r of rle) {
    writer.writeBits(clRev[r.sym], clLen[r.sym]);
    if (r.bits) writer.writeBits(r.extra, r.bits);
  }
  for (let t = 0; t < tokens.count; t++) {
    const pos = tokens.starts[t];
    const d = tokens.dists[t];
    if (d === 0) {
      const b = data[pos];
      writer.writeBits(litRev[b], litLen[b]);
    } else {
      const len = tokens.lens[t];
      const code = lenCodeOfLen[len];
      writer.writeBits(litRev[code], litLen[code]);
      const eb = LEN_EXTRA[code - 257];
      if (eb) writer.writeBits(lenExtraVal[len], eb);
      const dc = distCodeOfDist[d];
      writer.writeBits(distRev[dc], distLen[dc]);
      const deb = DIST_EXTRA[dc];
      if (deb) writer.writeBits(distExtraVal[d], deb);
    }
  }
  writer.writeBits(litRev[256], litLen[256]);
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function blockByteCount(data, tokens) {
  const w = makeBitWriter();
  encodeBlock(w, data, tokens, false);
  return w.finish().length;
}

function splitBlock(data, tokens, spanStart, spanEnd, depth) {
  const span = spanEnd - spanStart;
  if (depth >= 3 || span < 32768 || tokens.count < 8) return [tokens];
  const mid = spanStart + (span >> 1);
  let idx = 0;
  while (idx < tokens.count && tokens.starts[idx] < mid) idx++;
  if (idx <= 0 || idx >= tokens.count) return [tokens];
  const left = { starts: tokens.starts.slice(0, idx), lens: tokens.lens.slice(0, idx), dists: tokens.dists.slice(0, idx), count: idx };
  const right = { starts: tokens.starts.slice(idx), lens: tokens.lens.slice(idx), dists: tokens.dists.slice(idx), count: tokens.count - idx };
  const whole = blockByteCount(data, tokens);
  const parts = blockByteCount(data, left) + blockByteCount(data, right);
  if (parts >= whole) return [tokens];
  return splitBlock(data, left, spanStart, tokens.starts[idx], depth + 1).concat(splitBlock(data, right, tokens.starts[idx], spanEnd, depth + 1));
}

function parseSegments(data, matches, iterations, segSize) {
  const scratch = { dp: new Int32Array(segSize + 1), fromLen: new Uint16Array(segSize + 1), fromDist: new Uint16Array(segSize + 1) };
  let blocks = [];
  for (let start = 0; start < data.length; start += segSize) {
    const end = Math.min(data.length, start + segSize);
    let tokens = greedyTokens(data, start, end, matches);
    let freq = tokenFreq(data, tokens);
    let costs = makeCosts(freq);
    for (let iter = 0; iter < iterations; iter++) {
      tokens = optimalTokens(data, start, end, matches, costs, scratch);
      freq = tokenFreq(data, tokens);
      costs = makeCosts(freq);
    }
    blocks = blocks.concat(splitBlock(data, tokens, start, end, 0));
  }
  const counts = blocks.map((b) => blockByteCount(data, b));
  let merged = true;
  while (merged && blocks.length > 1) {
    merged = false;
    for (let b = 0; b + 1 < blocks.length; b++) {
      const joined = {
        starts: blocks[b].starts.concat(blocks[b + 1].starts),
        lens: blocks[b].lens.concat(blocks[b + 1].lens),
        dists: blocks[b].dists.concat(blocks[b + 1].dists),
        count: blocks[b].count + blocks[b + 1].count,
      };
      const joinedCount = blockByteCount(data, joined);
      if (joinedCount < counts[b] + counts[b + 1]) {
        blocks.splice(b, 2, joined);
        counts.splice(b, 2, joinedCount);
        merged = true;
        break;
      }
    }
  }
  const writer = makeBitWriter();
  for (let b = 0; b < blocks.length; b++) {
    encodeBlock(writer, data, blocks[b], b === blocks.length - 1);
  }
  const deflate = writer.finish();
  const out = Buffer.alloc(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  deflate.copy(out, 2);
  out.writeUInt32BE(adler32(data), deflate.length + 2);
  return out;
}

function deflateOptimal(data, stride, chainLimit, iterations) {
  const matches = computeMatches(data, stride, chainLimit);
  return parseSegments(data, matches, iterations, 262144);
}

function buildRepresentations(width, height, px) {
  const n = width * height;
  const reps = [];
  const colourInfo = new Map();
  let allOpaque = true;
  let allGrey = true;
  let alphaOnly01 = true;
  const transparentRgb = new Set();
  const opaqueRgb = new Set();
  const transparentGrey = new Set();
  const opaqueGrey = new Set();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = px[o];
    const g = px[o + 1];
    const b = px[o + 2];
    const a = px[o + 3];
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    let info = colourInfo.get(key);
    if (!info) {
      info = { key, r, g, b, a, count: 0, first: i };
      colourInfo.set(key, info);
    }
    info.count++;
    if (a !== 255) allOpaque = false;
    if (a !== 0 && a !== 255) alphaOnly01 = false;
    if (r !== g || g !== b) allGrey = false;
    const rgb = (r << 16) | (g << 8) | b;
    if (a === 0) {
      transparentRgb.add(rgb);
      transparentGrey.add(r);
    } else if (a === 255) {
      opaqueRgb.add(rgb);
      opaqueGrey.add(r);
    }
  }

  if (colourInfo.size <= 256 && !(allGrey && allOpaque)) {
    const colours = [...colourInfo.values()];
    const orders = [
      [...colours].sort((x, y) => x.first - y.first),
      [...colours].sort((x, y) => y.count - x.count || x.first - y.first),
    ];
    for (const order of orders) {
      const indexOf = new Map();
      const plte = Buffer.alloc(order.length * 3);
      let lastAlpha = -1;
      order.forEach((c, idx) => {
        indexOf.set(c.key, idx);
        plte[idx * 3] = c.r;
        plte[idx * 3 + 1] = c.g;
        plte[idx * 3 + 2] = c.b;
        if (c.a !== 255) lastAlpha = idx;
      });
      let trns = null;
      if (lastAlpha >= 0) {
        trns = Buffer.alloc(lastAlpha + 1);
        order.forEach((c, idx) => {
          if (idx <= lastAlpha) trns[idx] = c.a;
        });
      }
      const plane = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        const key = ((px[o] << 24) | (px[o + 1] << 16) | (px[o + 2] << 8) | px[o + 3]) >>> 0;
        plane[i] = indexOf.get(key);
      }
      reps.push({ type: 3, bpp: 1, plane, plte, trns, styles: ["none", "up", "sub", "paeth", "entropy"], strategies: [0, 1] });
    }
  }

  if (allGrey) {
    const grey = new Uint8Array(n);
    for (let i = 0; i < n; i++) grey[i] = px[i * 4];
    if (allOpaque) {
      reps.push({ type: 0, bpp: 1, plane: grey, plte: null, trns: null, styles: ["none", "sub", "up", "paeth", "entropy", "band"], strategies: [0] });
    } else if (alphaOnly01 && transparentGrey.size === 1) {
      const tg = [...transparentGrey][0];
      if (!opaqueGrey.has(tg)) {
        const trns = Buffer.alloc(2);
        trns.writeUInt16BE(tg, 0);
        reps.push({ type: 0, bpp: 1, plane: grey, plte: null, trns, styles: ["none", "sub", "up", "paeth", "entropy", "band"], strategies: [0] });
      }
    }
    if (!allOpaque) {
      const ga = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        ga[i * 2] = px[i * 4];
        ga[i * 2 + 1] = px[i * 4 + 3];
      }
      reps.push({ type: 4, bpp: 2, plane: ga, plte: null, trns: null, styles: ["none", "sub", "up", "paeth", "entropy", "rowtrial"], strategies: [0] });
    }
  }

  if (allOpaque || (alphaOnly01 && transparentRgb.size === 1)) {
    let trns = null;
    let usable = allOpaque;
    if (!allOpaque) {
      const trgb = [...transparentRgb][0];
      if (!opaqueRgb.has(trgb)) {
        usable = true;
        trns = Buffer.alloc(6);
        trns.writeUInt16BE((trgb >> 16) & 255, 0);
        trns.writeUInt16BE((trgb >> 8) & 255, 2);
        trns.writeUInt16BE(trgb & 255, 4);
      }
    }
    if (usable && !allGrey && colourInfo.size > 256) {
      const rgb = new Uint8Array(n * 3);
      for (let i = 0; i < n; i++) {
        rgb[i * 3] = px[i * 4];
        rgb[i * 3 + 1] = px[i * 4 + 1];
        rgb[i * 3 + 2] = px[i * 4 + 2];
      }
      reps.push({ type: 2, bpp: 3, plane: rgb, plte: null, trns, styles: ["none", "sub", "up", "paeth", "entropy", "rowtrial"], strategies: [0] });
    }
  }

  if (reps.length === 0) {
    reps.push({ type: 6, bpp: 4, plane: px, plte: null, trns: null, styles: ["none", "sub", "up", "paeth", "entropy", "rowtrial"], strategies: [0] });
  }
  return reps;
}

function squeezeOne(width, height, px) {
  const reps = buildRepresentations(width, height, px);
  const ranked = [];
  for (const rep of reps) {
    for (const style of rep.styles) {
      const stream = makeFiltered(rep.plane, width, height, rep.bpp, style);
      const packed = rankStream(stream);
      const pngLen = encodePng(width, height, rep.type, rep.plte, rep.trns, packed).length;
      ranked.push({ rep, stream, pngLen, style });
    }
  }
  ranked.sort((a, b) => a.pngLen - b.pngLen);
  const finalists = [ranked[0]];
  let best = null;
  for (const cand of finalists) {
    const rep = cand.rep;
    const stride = width * rep.bpp + 1;
    const chain = rep.bpp === 1 ? 768 : rep.bpp === 2 ? 384 : rep.bpp === 3 ? 320 : 256;
    const packedCustom = deflateOptimal(cand.stream, stride, chain, 3);
    const pngCustom = encodePng(width, height, rep.type, rep.plte, rep.trns, packedCustom);
    if (!best || pngCustom.length < best.length) best = pngCustom;
    for (const memLevel of [9]) {
      for (const strategy of [0, 1]) {
        const packedZlib = compressStream(cand.stream, strategy, memLevel);
        const pngZlib = encodePng(width, height, rep.type, rep.plte, rep.trns, packedZlib);
        if (pngZlib.length < best.length) best = pngZlib;
      }
    }
  }
  return best;
}

function main() {
  const inputRoot = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputRoot = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let ids = [];
  try {
    ids = readdirSync(inputRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    ids = [];
  }
  if (ids.length === 0) ids = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];
  for (const id of ids) {
    const img = readInputPng(join(inputRoot, id, "image.png"));
    const outDir = join(outputRoot, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "image.png"), squeezeOne(img.width, img.height, img.pixels));
  }
}

main();
