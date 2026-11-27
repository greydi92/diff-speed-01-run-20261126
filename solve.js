// A faster drop-in for makefun-diff 1.0.0, written from the rule in RULES.txt
// (and the header comment of the house baseline's vendor/makefun-diff/index.js).
//
// The rule, in short: split each text into lines after every "\n" (a last line
// with no "\n" is a line too); keep the common prefix, then the common suffix of
// what is left; between them run Myers's greedy search from the first lines,
// keeping on each diagonal the path reaching furthest into the old text, ties
// (a deletion and an insertion reaching the same point) going to the deletion,
// never past either text's end, no edge-diagonal pruning, following every run of
// equal lines as far as it goes; the first path to reach both ends is the script.
// The patch is "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then
// per hunk "@ os ol ns nl" and one line per covered line ("=" kept, "-" deleted,
// "+" inserted); each run of changes lists deletions before insertions and shows
// up to 3 kept lines before/after; runs at most 6 kept lines apart share a hunk.
// A line ending its text with no newline is written with one and followed by "%".
// Identical texts are the header line alone.
//
// Speed strategy: the reference spends its time allocating a path object per
// (d, k) step and comparing line strings in its snakes. This implementation
// instead (1) strips the common prefix/suffix on the raw lines, then interns
// every distinct line part of the middle region to a small integer id once, so
// every comparison in the search is one Int32Array compare, (2) runs the same
// greedy search over Int32Arrays with no allocation in the hot loop, storing
// each level's V array (as x+1, 0 meaning no path, so no fill is needed) in a
// reusable segmented trace store so the exact path is recovered by
// backtracking, with the two edge diagonals hoisted out of the inner loop, the
// inner loop on running pointers and unrolled x4, and snakes terminated by
// sentinel ids instead of bounds checks, and (3) builds the patch with plain pushes and one join.

const FORMAT = 'makefun-diff/1';
// Reusable segmented trace store for editRuns (see there). The trace is a
// list of typed-array segments, retained between calls; a level never
// straddles a segment, so growing the trace never copies earlier levels and
// never allocates one giant array.
let traceSegs = null;
let traceSegsType = null;
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * Myers's greedy search over the id arrays a[0..n), b[0..m) (each carrying a
 * sentinel just past its end: a[n] = -1, b[m] = -2, so a snake stops by the
 * compare alone). Returns the runs of the edit script, [[kind, count]] in
 * order, exactly as the reference's editRuns returns them (same furthest-point
 * rule, same deletion-preferred tie-break).
 *
 * V values are stored as x+1 (old lines consumed, plus one), 0 meaning no path
 * reached that diagonal, so a fresh Int32Array needs no fill.
 */
function editRuns(a, b, n, m) {
  // trace[d] is the V array of level d, held in the segmented store: segOf[d]
  // is the segment holding level d, offs[d] its offset there; kept whole so
  // the exact path is recovered by backtracking. Values are x+1, 0 meaning
  // no path. The segments are reused across run() calls (the trace is dead
  // once this returns), so after warmup there is no per-level allocation or
  // zero-fill, and growing the trace never copies: a level that does not fit
  // in the current segment starts a new one. Every slot the loop visits is
  // written explicitly, including the both-candidates-invalid and edge slots
  // (written 0), so stale values from an earlier call can never leak into a
  // later backtrack.
  const VArray = n <= 65533 && m <= 65533 ? Uint16Array : Int32Array;
  if (traceSegs === null || traceSegsType !== VArray) { traceSegs = []; traceSegsType = VArray; }
  const segs = traceSegs;
  if (segs.length === 0) segs.push(new VArray(1024));
  const segOf = [0];
  const offs = [0];
  let curSeg = 0;
  let curOff = 1; // level 0 occupies slot 0 of segment 0
  let x = 0;
  while (a[x] === b[x]) x++;
  segs[0][0] = x + 1;
  if (x === n && x === m) return x === 0 ? [] : [[KEEP, x]];

  let D = -1;
  // Only the diagonal kF = n - m can reach both ends (there x = n and
  // y = x - kF = m), so the search is over when that diagonal's V reads n + 1;
  // checking once per level, after it, is the same as checking every step.
  const kF = n - m;
  const maxD = n + m;
  for (let d = 1; d <= maxD; d++) {
    // Make room for level d (2d+1 slots): advance to the next segment when
    // the current one is full, allocating a new segment (twice the previous
    // one's size) when the retained ones run out.
    if (curOff + 2 * d + 1 > segs[curSeg].length) {
      curSeg++;
      curOff = 0;
      if (curSeg >= segs.length) segs.push(new VArray(Math.max(2 * d + 1, segs[curSeg - 1].length * 2)));
    }
    segOf[d] = curSeg;
    offs[d] = curOff;
    const basePrev = offs[d - 1];
    const baseCur = curOff;
    const bufCur = segs[curSeg];
    // The previous and current levels share a segment except on the rare
    // level where a new segment starts; in the common case bufPrev IS bufCur
    // (same value, assigned directly), so the compiler shares the load.
    let bufPrev = bufCur;
    if (segOf[d - 1] !== curSeg) bufPrev = segs[segOf[d - 1]];
    curOff += 2 * d + 1;
    // One diagonal's step, from its two stored predecessor values (0 = no
    // path). R/A are the candidates clamped to -1 when they cannot move:
    // a deletion needs rem < n, an insertion needs add <= m + k. The
    // deletion wins when R >= A - 1, which is the reference's tie-break
    // (byDeletion = rem, byInsertion = add - 1, deletion on a tie).
    // k = -d: only the insertion candidate (diagonal -(d-1), vp[0]).
    {
      const k = -d;
      const add0 = bufPrev[basePrev];
      const A = add0 !== 0 && add0 <= m + k + 1 ? add0 : -1;
      if (A !== -1) {
        let xx = A - 1;
        let yy = xx - k;
        while (a[xx] === b[yy]) { xx++; yy++; }
        bufCur[baseCur] = xx + 1;
      } else {
        bufCur[baseCur] = 0;
      }
    }
    // k = -d+2 .. d-2: both candidates, vp[j] and vp[j+2] with j stepping by 2.
    // p/q are running pointers into the previous/current level (p steps by 2,
    // so the two reads are bufPrev[p] and bufPrev[p+2] with no index arithmetic).
    // Unrolled x4 (then x2, then a tail): four independent diagonals per
    // loop pass, minimising loop-control overhead.
    let p = basePrev;
    let q = baseCur + 2;
    let mk = m - d + 3;
    let k = -d + 2;
    const kEnd = d - 2;
    // Threaded V loads: the insertion candidate of diagonal k (bufPrev[p+2])
    // is the deletion candidate of diagonal k+2, so one load serves two
    // diagonals; the loads at the top of each unrolled pass sit in registers
    // before any store to the current level, whose range starts above the
    // previous level's, so no store can touch a loaded value.
    let r0 = bufPrev[p];
    for (; k + 6 <= kEnd; k += 8, p += 8, q += 8, mk += 8) {
      const a0 = bufPrev[p + 2];
      const a1 = bufPrev[p + 4];
      const a2 = bufPrev[p + 6];
      const a3 = bufPrev[p + 8];
      {
        const R = r0 !== 0 && r0 <= n ? r0 : -1;
        const A = a0 !== 0 && a0 <= mk ? a0 : -1;
        if (R + A < 0) { bufCur[q] = 0; }
        else {
          let xx;
          if (R >= A - 1) xx = R;
          else xx = A - 1;
          let yy = xx - k;
          while (a[xx] === b[yy]) { xx++; yy++; }
          bufCur[q] = xx + 1;
        }
      }
      {
        const R = a0 !== 0 && a0 <= n ? a0 : -1;
        const A = a1 !== 0 && a1 <= mk + 2 ? a1 : -1;
        if (R + A < 0) { bufCur[q + 2] = 0; }
        else {
          let xx;
          if (R >= A - 1) xx = R;
          else xx = A - 1;
          let yy = xx - (k + 2);
          while (a[xx] === b[yy]) { xx++; yy++; }
          bufCur[q + 2] = xx + 1;
        }
      }
      {
        const R = a1 !== 0 && a1 <= n ? a1 : -1;
        const A = a2 !== 0 && a2 <= mk + 4 ? a2 : -1;
        if (R + A < 0) { bufCur[q + 4] = 0; }
        else {
          let xx;
          if (R >= A - 1) xx = R;
          else xx = A - 1;
          let yy = xx - (k + 4);
          while (a[xx] === b[yy]) { xx++; yy++; }
          bufCur[q + 4] = xx + 1;
        }
      }
      {
        const R = a2 !== 0 && a2 <= n ? a2 : -1;
        const A = a3 !== 0 && a3 <= mk + 6 ? a3 : -1;
        if (R + A < 0) { bufCur[q + 6] = 0; }
        else {
          let xx;
          if (R >= A - 1) xx = R;
          else xx = A - 1;
          let yy = xx - (k + 6);
          while (a[xx] === b[yy]) { xx++; yy++; }
          bufCur[q + 6] = xx + 1;
        }
      }
      r0 = a3;
    }
    for (; k + 2 <= kEnd; k += 4, p += 4, q += 4, mk += 4) {
      const a0 = bufPrev[p + 2];
      const a1 = bufPrev[p + 4];
      {
        const R = r0 !== 0 && r0 <= n ? r0 : -1;
        const A = a0 !== 0 && a0 <= mk ? a0 : -1;
        if (R + A < 0) { bufCur[q] = 0; }
        else {
          let xx;
          if (R >= A - 1) xx = R;
          else xx = A - 1;
          let yy = xx - k;
          while (a[xx] === b[yy]) { xx++; yy++; }
          bufCur[q] = xx + 1;
        }
      }
      {
        const R = a0 !== 0 && a0 <= n ? a0 : -1;
        const A = a1 !== 0 && a1 <= mk + 2 ? a1 : -1;
        if (R + A < 0) { bufCur[q + 2] = 0; }
        else {
          let xx;
          if (R >= A - 1) xx = R;
          else xx = A - 1;
          let yy = xx - (k + 2);
          while (a[xx] === b[yy]) { xx++; yy++; }
          bufCur[q + 2] = xx + 1;
        }
      }
      r0 = a1;
    }
    if (k <= kEnd) {
      const a0 = bufPrev[p + 2];
      const R = r0 !== 0 && r0 <= n ? r0 : -1;
      const A = a0 !== 0 && a0 <= mk ? a0 : -1;
      if (R + A < 0) { bufCur[q] = 0; }
      else {
        let xx;
        if (R >= A - 1) xx = R;
        else xx = A - 1;
        let yy = xx - k;
        while (a[xx] === b[yy]) { xx++; yy++; }
        bufCur[q] = xx + 1;
      }
    }
    // k = d: only the deletion candidate (diagonal d-1, vp[2d-2]).
    {
      const k = d;
      const rem0 = bufPrev[basePrev + 2 * d - 2];
      const R = rem0 !== 0 && rem0 <= n ? rem0 : -1;
      if (R !== -1) {
        let xx = R;
        let yy = xx - k;
        while (a[xx] === b[yy]) { xx++; yy++; }
        bufCur[baseCur + 2 * d] = xx + 1;
      } else {
        bufCur[baseCur + 2 * d] = 0;
      }
    }
    if (kF >= -d && kF <= d && ((d - kF) & 1) === 0 && bufCur[baseCur + kF + d] === n + 1) { D = d; break; }
  }
  if (D === -1) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack: the same choices, read backwards. At level d the path is the
  // level d-1 path plus one edit plus its snake; in reverse that is the snake,
  // then the edit, then the level below.
  const rev = [];
  let k = kF;
  x = n;
  for (let d = D; d >= 1; d--) {
    const bufPrev = segs[segOf[d - 1]];
    const basePrev = offs[d - 1];
    const rem0 = k === -d ? 0 : bufPrev[basePrev + k + d - 2];
    const add0 = k === d ? 0 : bufPrev[basePrev + k + d];
    const R = rem0 !== 0 && rem0 <= n ? rem0 : -1;
    const A = add0 !== 0 && add0 <= m + k + 1 ? add0 : -1;
    if (R === -1 && A === -1) throw new Error('makefun-diff: backtrack lost the path');
    let xPre;
    let kind;
    if (R >= A - 1) {
      xPre = R;
      kind = DELETE;
      k = k - 1;
    } else {
      xPre = A - 1;
      kind = INSERT;
      k = k + 1;
    }
    const snake = x - xPre;
    if (snake > 0) rev.push([KEEP, snake]);
    rev.push([kind, 1]);
    // A deletion consumed one old line before its snake; an insertion none.
    x = kind === DELETE ? xPre - 1 : xPre;
  }
  if (x > 0) rev.push([KEEP, x]);
  // Reverse into forward order, merging runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs.length === 0 ? undefined : runs[runs.length - 1];
    if (last !== undefined && last[0] === r[0]) last[1] += r[1];
    else runs.push([r[0], r[1]]);
  }
  return runs;
}

/** Split a text into its lines' bodies (without the "\n"), dropping the empty tail a trailing "\n" leaves. */
function splitParts(text) {
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.length--;
  return parts;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aParts = splitParts(input.old);
  const bParts = splitParts(input.new);
  const n = aParts.length;
  const m = bParts.length;
  const aEndsNL = input.old.length > 0 && input.old.charCodeAt(input.old.length - 1) === 10;
  const bEndsNL = input.new.length > 0 && input.new.charCodeAt(input.new.length - 1) === 10;

  // The common prefix, then the common suffix of what is left, compared on
  // the raw line bodies: two lines are equal exactly when their bodies match
  // and their newline flags match (a line ends with "\n" unless it is the
  // last line of a text that does not end with one) — the same equality the
  // ids below encode. Stripping first means only the middle region is
  // interned, so near-identical huge texts pay almost no interning.
  let prefix = 0;
  while (prefix < n && prefix < m && aParts[prefix] === bParts[prefix]
    && (prefix < n - 1 || aEndsNL) === (prefix < m - 1 || bEndsNL)) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix
    && aParts[n - 1 - suffix] === bParts[m - 1 - suffix]
    && (suffix > 0 || aEndsNL) === (suffix > 0 || bEndsNL)) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const nm = n - prefix - suffix;
  const mm = m - prefix - suffix;
  if (nm === 0 && mm > 0) {
    // No old lines in the middle: the only script is all insertions.
    runs.push([INSERT, mm]);
  } else if (mm === 0 && nm > 0) {
    // No new lines in the middle: the only script is all deletions.
    runs.push([DELETE, nm]);
  } else if (nm > 0 || mm > 0) {
    // Intern the middle region's distinct line bodies to integer ids; a
    // line's id is its body's id times two plus one when the line ends with
    // "\n" (so a line with and without its newline are different lines, as
    // the rule requires), and equal lines in the two texts share one id. The
    // search then compares ints. Sentinels just past each end (-1, -2) stop
    // the snakes by the compare alone.
    const intern = new Map();
    let nextId = 0;
    const am = new Int32Array(nm + 1);
    // Every middle line but the last ends with "\n" (its full-text index is
    // below n-1); only the last middle line's flag depends on the suffix.
    const aLastFlag = (suffix > 0 || aEndsNL) ? 1 : 0;
    for (let i = 0; i < nm - 1; i++) {
      const s = aParts[prefix + i];
      let id = intern.get(s);
      if (id === undefined) { id = nextId; nextId += 2; intern.set(s, id); }
      am[i] = id + 1;
    }
    if (nm > 0) {
      const s = aParts[prefix + nm - 1];
      let id = intern.get(s);
      if (id === undefined) { id = nextId; nextId += 2; intern.set(s, id); }
      am[nm - 1] = id + aLastFlag;
    }
    am[nm] = -1;
    const bm = new Int32Array(mm + 1);
    const bLastFlag = (suffix > 0 || bEndsNL) ? 1 : 0;
    for (let i = 0; i < mm - 1; i++) {
      const s = bParts[prefix + i];
      let id = intern.get(s);
      if (id === undefined) { id = nextId; nextId += 2; intern.set(s, id); }
      bm[i] = id + 1;
    }
    if (mm > 0) {
      const s = bParts[prefix + mm - 1];
      let id = intern.get(s);
      if (id === undefined) { id = nextId; nextId += 2; intern.set(s, id); }
      bm[mm - 1] = id + bLastFlag;
    }
    bm[mm] = -2;
    const mid = editRuns(am, bm, nm, mm);
    for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  }
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) {
        out.push('=', aParts[at], at < n - 1 || aEndsNL ? '\n' : '\n%\n');
      }
      for (let i = 0; i < c.dels; i++) {
        const li = c.o + i;
        out.push('-', aParts[li], li < n - 1 || aEndsNL ? '\n' : '\n%\n');
      }
      for (let i = 0; i < c.ins; i++) {
        const li = c.p + i;
        out.push('+', bParts[li], li < m - 1 || bEndsNL ? '\n' : '\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      out.push('=', aParts[at], at < n - 1 || aEndsNL ? '\n' : '\n%\n');
    }
  }
  return out.join('');
}
