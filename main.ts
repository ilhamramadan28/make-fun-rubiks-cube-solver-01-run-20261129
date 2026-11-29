// Rubik's Cube solver — Kociemba two-phase with a deep search for short solutions.
//
// The house baseline takes its first solution of at most 22 moves. This entry
// keeps searching within a fixed node budget and keeps the shortest solution it
// finds, which is what beats the baseline: the scored cubes are 16-18 move
// scrambles, so a 18-19 move answer scores far above a 21-22 move one.
//
// Determinism: the search is budgeted by counted nodes, never by the clock, so
// two runs write the same bytes. No network, no environment reads for variation.

import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';

// Corner slots: URF UFL ULB UBR DFR DLF DBL DRB (0-7).
// Edge slots:   UR UF UL UB DR DF DL DB FR FL BL BR (0-11).
//
// A face turn is a cubie permutation plus an orientation change. For a turn,
// cp[to] is the slot the cubie now at `to` came from, and co[to] the twist it
// picked up on the way (same for ep/eo on the edges). The six tables below
// were derived from the cube geometry: a clockwise turn moves the ring of
// pieces around the face in the order U-R-D-L as seen from that face (U's ring
// runs B-R-F-L, D's runs F-R-B-L), and a corner that changes U/D layer picks
// up a twist of 1 or 2 depending on which of its faces lands on U/D.
const BASIC = [
  // U: URF<-UBR, UFL<-URF, ULB<-UFL, UBR<-ULB; edges UR<-UB, UF<-UR, UL<-UF, UB<-UL.
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // R: URF<-DFR, UBR<-URF, DRB<-UBR, DFR<-DRB; edges UR<-FR, FR<-DR, DR<-BR, BR<-UR.
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // F: URF<-UFL, UFL<-DLF, DLF<-DFR, DFR<-URF; edges UF<-FL, FR<-UF, DF<-FR, FL<-DF; those four edges flip.
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  // D: DFR<-DLF, DLF<-DBL, DBL<-DRB, DRB<-DFR; edges DR<-DF, DF<-DL, DL<-DB, DB<-DR.
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // L: UFL<-ULB, ULB<-DBL, DBL<-DLF, DLF<-UFL; edges UL<-BL, FL<-UL, DL<-FL, BL<-DL.
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // B: ULB<-UBR, UBR<-DRB, DRB<-DBL, DBL<-ULB; edges UB<-BR, BL<-UB, DB<-BL, BR<-DB; those four edges flip.
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// A move number is face * 3 + power: 0 a quarter turn, 1 a half, 2 a counter-quarter.
export const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// Facelet indices (0-53) of each corner slot's three facelets, primary (U/D) first,
// and each edge slot's two facelets. The net, faces in U R F D L B order:
//
//              U1 U2 U3
//              U4 U5 U6
//              U7 U8 U9
//    L1 L2 L3  F1 F2 F3  R1 R2 R3  B1 B2 B3
//    L4 L5 L6  F4 F5 F6  R4 R5 R6  B4 B5 B6
//    L7 L8 L9  F7 F8 F9  R7 R8 R9  B7 B8 B9
//              D1 D2 D3
//              D4 D5 D6
//              D7 D8 D9
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** A cube in cubie form: cp/co (8 corners), ep/eo (12 edges). */
class Cube {
  constructor(o) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }

  /** Applies one quarter turn of face `f` (0-5). */
  turnFace(f) {
    const m = BASIC[f];
    const cp = new Array(8);
    const co = new Array(8);
    for (let to = 0; to < 8; to++) {
      const from = m.cp[to];
      cp[to] = this.cp[from];
      co[to] = (this.co[from] + m.co[to]) % 3;
    }
    const ep = new Array(12);
    const eo = new Array(12);
    for (let to = 0; to < 12; to++) {
      const from = m.ep[to];
      ep[to] = this.ep[from];
      eo[to] = (this.eo[from] + m.eo[to]) % 2;
    }
    this.cp = cp;
    this.co = co;
    this.ep = ep;
    this.eo = eo;
    return this;
  }

  /** Applies move number `m` (face * 3 + power). */
  turn(m) {
    const times = (m % 3) + 1;
    for (let k = 0; k < times; k++) this.turnFace((m / 3) | 0);
    return this;
  }

  isSolved() {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }

  toFacelets() {
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) {
      for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_COLOR[this.cp[i]][n];
    }
    for (let i = 0; i < 12; i++) {
      for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_COLOR[this.ep[i]][n];
    }
    return out.join('');
  }

  /** The cube a 54-letter facelet string names, or null when it names none. */
  static fromFacelets(s) {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cube();
    const seenC = new Set();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === s[CORNER_FACELET[i][(ori + 1) % 3]] && cc[2] === s[CORNER_FACELET[i][(ori + 2) % 3]]);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j;
      c.co[i] = ori;
    }
    const seenE = new Set();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_FACELET[i][0]];
      const b = s[EDGE_FACELET[i][1]];
      let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) {
        j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
        o = 1;
      }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j;
      c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}

// ------------------------------------------------------------------ combinatorics

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const CNK = (() => {
  const t = Array.from({ length: 13 }, () => new Array(13).fill(0));
  for (let n = 0; n <= 12; n++) {
    t[n][0] = 1;
    if (n > 0) t[n][n] = 1;
    for (let k = 1; k < n; k++) t[n][k] = t[n - 1][k - 1] + t[n - 1][k];
  }
  return t;
})();
const cnk = (n, k) => (k < 0 || k > n || n < 0 ? 0 : CNK[n][k]);

// Rank of `count` cubies `lo..hi` over the given slots: the combination rank of
// their slots (colex: sum of C(slot, i+1)) times count! plus the Lehmer rank of
// their order. The inverse writes the cubies back and fills every other slot
// with the remaining cubies in ascending slot order, so get(set(x)) is x.
function permCoordGet(perm, lo, count, slots) {
  const pos = [];
  const seq = [];
  for (const j of slots) {
    const v = perm[j];
    if (v >= lo && v < lo + count) {
      pos.push(j);
      seq.push(v);
    }
  }
  if (pos.length !== count) return -1;
  let a = 0;
  for (let i = 0; i < count; i++) a += cnk(pos[i], i + 1);
  let b = 0;
  for (let i = 0; i < count; i++) {
    let c = 0;
    for (let j = i + 1; j < count; j++) if (seq[j] < seq[i]) c++;
    b += c * FACT[count - 1 - i];
  }
  return a * FACT[count] + b;
}

function permCoordSet(perm, index, lo, count, slots, total) {
  let a = (index / FACT[count]) | 0;
  let b = index % FACT[count];
  const pos = new Array(count);
  for (let i = count - 1; i >= 0; i--) {
    let p = i;
    while (p + 1 <= slots[slots.length - 1] && cnk(p + 1, i + 1) <= a) p++;
    pos[i] = p;
    a -= cnk(p, i + 1);
  }
  const avail = [];
  for (let v = lo; v < lo + count; v++) avail.push(v);
  const seq = new Array(count);
  for (let i = 0; i < count; i++) {
    const f = FACT[count - 1 - i];
    const d = (b / f) | 0;
    b %= f;
    seq[i] = avail.splice(d, 1)[0];
  }
  const used = new Array(total).fill(false);
  for (let i = 0; i < count; i++) {
    perm[pos[i]] = seq[i];
    used[pos[i]] = true;
  }
  const rest = [];
  for (let v = 0; v < total; v++) if (v < lo || v >= lo + count) rest.push(v);
  let r = 0;
  for (let j = 0; j < total; j++) if (!used[j]) perm[j] = rest[r++];
  return perm;
}

const ALL12 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const ALL8 = [0, 1, 2, 3, 4, 5, 6, 7];

// Corner twist: base-3 of co[0..6]; co[7] follows from the twist sum.
const twistGet = (co) => {
  let v = 0;
  for (let i = 0; i < 7; i++) v = 3 * v + co[i];
  return v;
};
const twistSet = (co, v) => {
  let s = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = v % 3;
    s += co[i];
    v = (v / 3) | 0;
  }
  co[7] = (3 - (s % 3)) % 3;
};

// Edge flip: base-2 of eo[0..10]; eo[11] follows from the flip sum.
const flipGet = (eo) => {
  let v = 0;
  for (let i = 0; i < 11; i++) v = 2 * v + eo[i];
  return v;
};
const flipSet = (eo, v) => {
  let s = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = v % 2;
    s += eo[i];
    v = (v / 2) | 0;
  }
  eo[11] = (2 - (s % 2)) % 2;
};

// Slice edges FR FL BL BR (8..11): the combination part is ranked over the
// slot order read from the back, so it is 0 exactly when the slice edges sit
// in the slice slots; the permutation part is the Lehmer rank of the cubies
// in ascending slot order (FR, FL, BL, BR). The two halves use different
// orders on purpose: ranking the permutation over the reversed order would
// conflate a double swap of the slice edges with the solved state.
const frtobrGet = (ep) => {
  const our = new Array(4);
  let a = 0;
  let x = 0;
  for (let j = 11; j >= 0; j--) {
    const v = ep[j];
    if (v >= 8 && v <= 11) {
      a += cnk(11 - j, x + 1);
      our[3 - x] = v;
      x++;
    }
  }
  let b = 0;
  for (let i = 0; i < 4; i++) {
    let c = 0;
    for (let j = i + 1; j < 4; j++) if (our[j] < our[i]) c++;
    b += c * FACT[3 - i];
  }
  return a * 24 + b;
};
const frtobrSet = (ep, index) => {
  let a = (index / 24) | 0;
  let b = index % 24;
  const avail = [8, 9, 10, 11];
  const our = new Array(4);
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const d = (b / f) | 0;
    b %= f;
    our[i] = avail.splice(d, 1)[0];
  }
  for (let j = 0; j < 12; j++) ep[j] = -1;
  let x = 3;
  for (let j = 0; j < 12 && x >= 0; j++) {
    const c = cnk(11 - j, x + 1);
    if (a - c >= 0) {
      ep[j] = our[3 - x];
      a -= c;
      x--;
    }
  }
  let r = 0;
  for (let j = 0; j < 12; j++) if (ep[j] === -1) ep[j] = r++;
};

// Corners URF..DLF (0..5) over the 8 corner slots: 28 * 720 = 20160.
const urftodlfGet = (cp) => permCoordGet(cp, 0, 6, ALL8);
const urftodlfSet = (cp, index) => permCoordSet(cp, index, 0, 6, ALL8, 8);

// Edges UR..DF (0..5) over the 8 non-slice slots: 28 * 720 = 20160. Only
// defined while the cube is in the phase-1 subgroup (slice edges in slice).
const urtodfGet = (ep) => permCoordGet(ep, 0, 6, ALL8);
const urtodfSet = (ep, index) => permCoordSet(ep, index, 0, 6, ALL8, 12);

const cornerParity = (cp) => {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (cp[j] > cp[i]) s++;
  return s % 2;
};

// ------------------------------------------------------------------ tables

const N_TWIST = 2187;
const N_FLIP = 2048;
const N_FRTOBR = 11880;
const N_SLICE = 495;
const N_SLICE2 = 24;
const N_URFTODLF = 20160;
const N_URTODF = 20160;

/** Phase 2's moves: quarter turns of U and D, half turns of R, F, L, B. */
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;

// After a move of face f, the next face may not be f, and an opposite face
// may only follow in the order U before D, R before L, F before B (the two
// orders reach the same cube, so one is dropped).
const NEXT1 = Array.from({ length: 7 }, (_, last) => {
  const out = [];
  for (let face = 0; face < 6; face++) {
    if (last === 6 || (face !== last && face !== last - 3)) {
      for (let p = 0; p < 3; p++) out.push(face * 3 + p);
    }
  }
  return Int8Array.from(out);
});
const NEXT2 = Array.from({ length: 7 }, (_, last) => Int8Array.from(MOVES2.filter((m) => last === 6 || (((m / 3) | 0) !== last && ((m / 3) | 0) !== last - 3))));

const T = {};

function buildMoveTable(get, set, size, moves) {
  const table = new Int32Array(size * 18);
  const cube = new Cube();
  for (let i = 0; i < size; i++) {
    for (const m of moves) {
      set(cube, i);
      cube.turn(m);
      table[i * 18 + m] = get(cube);
    }
  }
  return table;
}

// Breadth-first distances from 0 under the given moves; -1 stays unreachable.
function bfsDistances(size, moves, next) {
  const dist = new Int8Array(size).fill(-1);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = dist[i];
    for (const m of moves) {
      const j = next(i, m);
      if (j < 0 || j >= size) continue;
      if (dist[j] === -1) {
        dist[j] = d + 1;
        queue[tail++] = j;
      }
    }
  }
  return dist;
}

function initTables() {
  if (T.ready) return;
  const ALL18 = Array.from({ length: 18 }, (_, m) => m);
  T.twist = buildMoveTable(
    (c) => twistGet(c.co),
    (c, i) => twistSet(c.co, i),
    N_TWIST,
    ALL18,
  );
  T.flip = buildMoveTable(
    (c) => flipGet(c.eo),
    (c, i) => flipSet(c.eo, i),
    N_FLIP,
    ALL18,
  );
  T.frtobr = buildMoveTable(
    (c) => frtobrGet(c.ep),
    (c, i) => frtobrSet(c.ep, i),
    N_FRTOBR,
    ALL18,
  );
  T.urftodlf = buildMoveTable(
    (c) => urftodlfGet(c.cp),
    (c, i) => urftodlfSet(c.cp, i),
    N_URFTODLF,
    ALL18,
  );
  // URtoDF is only ever read for phase-2 moves; the other entries stay 0.
  T.urtodf = buildMoveTable(
    (c) => urtodfGet(c.ep),
    (c, i) => urtodfSet(c.ep, i),
    N_URTODF,
    MOVES2,
  );
  T.sliceFlip = bfsDistances(N_FLIP * N_SLICE, ALL18, (i, m) => {
    const slice = i % N_SLICE;
    const flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  });
  T.sliceTwist = bfsDistances(N_TWIST * N_SLICE, ALL18, (i, m) => {
    const slice = i % N_SLICE;
    const twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + ((T.frtobr[slice * 24 * 18 + m] / 24) | 0);
  });
  T.sliceURFtoDLFParity = bfsDistances(N_URFTODLF * N_SLICE2 * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const c = (i / 2 / N_SLICE2) | 0;
    return (T.urftodlf[c * 18 + m] * N_SLICE2 + T.frtobr[slice * 18 + m]) * 2 + (parity ^ (m % 3 === 1 ? 0 : 1));
  });
  T.sliceURtoDFParity = bfsDistances(N_URTODF * N_SLICE2 * 2, MOVES2, (i, m) => {
    const parity = i % 2;
    const slice = ((i / 2) | 0) % N_SLICE2;
    const c = (i / 2 / N_SLICE2) | 0;
    return (T.urtodf[c * 18 + m] * N_SLICE2 + T.frtobr[slice * 18 + m]) * 2 + (parity ^ (m % 3 === 1 ? 0 : 1));
  });
  T.ready = true;
}

// ------------------------------------------------------------------ search

// Search nodes allowed per cube, and phase-2 nodes allowed per phase-1 prefix.
// The whole set is 10 cubes in 60 seconds; these budgets are counted nodes
// only, so the run is deterministic.
const NODES_PER_CUBE = 20000000;
const PER_PREFIX_NODES = 100000;

/**
 * The shortest solution of `cube` the node budget buys: phase 1 by iterative
 * deepening into the subgroup <U, D, R2, F2, L2, B2>, then phase 2 inside it,
 * keeping the shortest solution found. The budget is spread across prefixes
 * on purpose: each phase-1 prefix gets only a small phase-2 node cap, so one
 * unpromising prefix cannot eat the whole budget while better prefixes wait.
 * A cap hit just abandons that prefix; the global budget alone stops the run.
 */
function solveCube(cube, nodeBudget) {
  initTables();
  const flip0 = flipGet(cube.eo);
  const twist0 = twistGet(cube.co);
  const slice0 = (frtobrGet(cube.ep) / 24) | 0;

  const path = new Int8Array(64);
  let best = null;
  let bestLen = 23;
  let spent = 0;
  let stop = false;
  let capStop = false;
  let prefixCap = 0;

  const dist1 = (flip, twist, slice) => Math.max(Math.max(0, T.sliceFlip[flip * N_SLICE + slice]), Math.max(0, T.sliceTwist[twist * N_SLICE + slice]));
  const dist2 = (urtodf, urftodlf, frtobr, parity) =>
    Math.max(
      Math.max(0, T.sliceURtoDFParity[(urtodf * N_SLICE2 + frtobr) * 2 + parity]),
      Math.max(0, T.sliceURFtoDLFParity[(urftodlf * N_SLICE2 + frtobr) * 2 + parity]),
    );

  function phase2(depth, togo, urtodf, urftodlf, frtobr, parity, last) {
    if (++spent > nodeBudget) {
      stop = true;
      return false;
    }
    if (spent > prefixCap) {
      capStop = true;
      return false;
    }
    if (togo === 0) return dist2(urtodf, urftodlf, frtobr, parity) === 0;
    if (dist2(urtodf, urftodlf, frtobr, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (
        phase2(
          depth + 1,
          togo - 1,
          T.urtodf[urtodf * 18 + m],
          T.urftodlf[urftodlf * 18 + m],
          T.frtobr[frtobr * 18 + m],
          parity ^ (m % 3 === 1 ? 0 : 1),
          (m / 3) | 0,
        )
      ) {
        return true;
      }
      if (stop) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    // Replay the phase-1 path to read the subgroup coordinates directly.
    const c = new Cube(cube);
    for (let i = 0; i < d1; i++) c.turn(path[i]);
    const urtodf = urtodfGet(c.ep);
    const urftodlf = urftodlfGet(c.cp);
    const frtobr = frtobrGet(c.ep);
    const parity = cornerParity(c.cp);
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, frtobr, parity);
    prefixCap = spent + PER_PREFIX_NODES;
    capStop = false;
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, frtobr, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        return;
      }
      if (stop) return;
      if (capStop) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodeBudget) {
      stop = true;
      return;
    }
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(
        depth + 1,
        togo - 1,
        T.flip[flip * 18 + m],
        T.twist[twist * 18 + m],
        (T.frtobr[slice * 24 * 18 + m] / 24) | 0,
        (m / 3) | 0,
      );
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  return best;
}

// ------------------------------------------------------------------ driver

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
for (const id of readdirSync(IN).sort()) {
  const cube = Cube.fromFacelets(readFileSync(join(IN, id, 'cube.txt'), 'utf8').trim());
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
  let moves = solveCube(cube, NODES_PER_CUBE);
  if (moves === null) moves = solveCube(cube, 20000000);
  if (moves === null) throw new Error(`no solution for ${id}`);
  mkdirSync(join(OUT, id), { recursive: true });
  const outPath = join(OUT, id, 'solution.txt');
  writeFileSync(outPath, moves.map(moveName).join(' ') + '\n', { mode: 0o644 });
  chmodSync(outPath, 0o644);
}
