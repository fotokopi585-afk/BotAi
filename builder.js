import { itemFor, sleep } from './util.js';

const MAX_FILL = 32768; // лимит блоков для одной команды /fill
const MAX_BLOCKS = 250000; // лимит для режима выживания
const lo = (a, b) => Math.min(a, b);
const hi = (a, b) => Math.max(a, b);

// ---------- геометрия: слияние точек в кубоиды ----------
function mergeRuns(nums) {
  nums.sort((a, b) => a - b);
  const out = [];
  let s = nums[0];
  let p = nums[0];
  for (let i = 1; i < nums.length; i++) {
    const n = nums[i];
    if (n === p) continue;
    if (n === p + 1) {
      p = n;
      continue;
    }
    out.push([s, p]);
    s = p = n;
  }
  out.push([s, p]);
  return out;
}

function groupBy(arr, keyFn) {
  const m = new Map();
  for (const a of arr) {
    const k = keyFn(a);
    let l = m.get(k);
    if (!l) m.set(k, (l = []));
    l.push(a);
  }
  return m;
}

/** points: [[x,y,z],...] -> [[x1,y1,z1,x2,y2,z2],...] */
function mergeToBoxes(points) {
  const boxes = [];
  if (!points.length) return boxes;
  const runs = [];
  for (const [k, list] of groupBy(points, (p) => p[1] + ',' + p[2])) {
    const [y, z] = k.split(',').map(Number);
    for (const [a, b] of mergeRuns(list.map((p) => p[0]))) runs.push({ y, z, a, b });
  }
  const slabs = [];
  for (const [k, list] of groupBy(runs, (r) => `${r.y},${r.a},${r.b}`)) {
    const [y, a, b] = k.split(',').map(Number);
    for (const [z1, z2] of mergeRuns(list.map((r) => r.z))) slabs.push({ y, a, b, z1, z2 });
  }
  for (const [k, list] of groupBy(slabs, (s) => `${s.a},${s.b},${s.z1},${s.z2}`)) {
    const [a, b, z1, z2] = k.split(',').map(Number);
    for (const [y1, y2] of mergeRuns(list.map((s) => s.y))) boxes.push([a, y1, z1, b, y2, z2]);
  }
  return boxes;
}

function splitBox(b, max = MAX_FILL) {
  const dx = b.x2 - b.x1 + 1;
  const dy = b.y2 - b.y1 + 1;
  const dz = b.z2 - b.z1 + 1;
  if (dx * dy * dz <= max) return [b];
  if (dx >= dy && dx >= dz) {
    const m = b.x1 + Math.floor(dx / 2) - 1;
    return [...splitBox({ ...b, x2: m }, max), ...splitBox({ ...b, x1: m + 1 }, max)];
  }
  if (dy >= dz) {
    const m = b.y1 + Math.floor(dy / 2) - 1;
    return [...splitBox({ ...b, y2: m }, max), ...splitBox({ ...b, y1: m + 1 }, max)];
  }
  const m = b.z1 + Math.floor(dz / 2) - 1;
  return [...splitBox({ ...b, z2: m }, max), ...splitBox({ ...b, z1: m + 1 }, max)];
}

export class Builder {
  constructor(agent) {
    this.agent = agent;
    this.ops = [];
    this.o = { x: 0, y: 0, z: 0 };
  }
  get bot() {
    return this.agent.bot;
  }
  get mc() {
    return this.bot.registry;
  }

  // ---------- служебное ----------
  _n(v) {
    const n = Math.floor(Number(v));
    if (!Number.isFinite(n)) throw new Error(`Invalid coordinate/number: ${v}`);
    return n;
  }
  _b(block) {
    const s = String(block ?? '').trim().replace(/^minecraft:/, '');
    const m = s.match(/^([a-z0-9_]+)(\[[^\]]*\])?$/);
    if (!m) throw new Error(`Bad block spec "${block}". Use e.g. "oak_planks" or "oak_stairs[facing=north,half=bottom]"`);
    if (!this.mc.blocksByName[m[1]]) {
      throw new Error(`Unknown block "${m[1]}" in Minecraft 1.20.1. Use exact IDs (oak_planks, stone_bricks, glass_pane...)`);
    }
    return s;
  }
  _push(x1, y1, z1, x2, y2, z2, b) {
    const o = this.o;
    this.ops.push({
      x1: lo(x1, x2) + o.x, y1: lo(y1, y2) + o.y, z1: lo(z1, z2) + o.z,
      x2: hi(x1, x2) + o.x, y2: hi(y1, y2) + o.y, z2: hi(z1, z2) + o.z,
      block: b,
    });
  }
  _ints(arr) {
    return arr.map((v) => this._n(v));
  }
  _addPoints(points, bl) {
    for (const bx of mergeToBoxes(points)) this._push(...bx, bl);
  }
  _shapePoints([x1, x2, y1, y2, z1, z2], inShape, inFull, hollow) {
    if ((x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1) > 8e6) throw new Error('Shape is too large');
    const pts = [];
    for (let x = x1; x <= x2; x++) {
      for (let y = y1; y <= y2; y++) {
        for (let z = z1; z <= z2; z++) {
          if (!inShape(x, y, z)) continue;
          if (
            hollow &&
            inFull(x + 1, y, z) && inFull(x - 1, y, z) &&
            inFull(x, y + 1, z) && inFull(x, y - 1, z) &&
            inFull(x, y, z + 1) && inFull(x, y, z - 1)
          ) continue;
          pts.push([x, y, z]);
        }
      }
    }
    return pts;
  }

  // ---------- публичный API ----------
  /** Задать начало координат: дальше все координаты относительные */
  at(x, y, z) {
    this.o = { x: this._n(x), y: this._n(y), z: this._n(z) };
    return this;
  }
  reset() {
    this.ops = [];
    return this;
  }
  count() {
    let t = 0;
    for (const o of this.ops) t += (o.x2 - o.x1 + 1) * (o.y2 - o.y1 + 1) * (o.z2 - o.z1 + 1);
    return t;
  }

  set(x, y, z, block) {
    const b = this._b(block);
    const [a, c, d] = this._ints([x, y, z]);
    this._push(a, c, d, a, c, d, b);
  }
  box(x1, y1, z1, x2, y2, z2, block) {
    const b = this._b(block);
    this._push(...this._ints([x1, y1, z1, x2, y2, z2]), b);
  }
  clearArea(x1, y1, z1, x2, y2, z2) {
    this.box(x1, y1, z1, x2, y2, z2, 'air');
  }
  floor(x1, z1, x2, z2, y, block) {
    this.box(x1, y, z1, x2, y, z2, block);
  }
  /** Полая коробка: стены (+ крыша/пол), внутри воздух. opts: {top, bottom, clearInside} */
  hollowBox(x1, y1, z1, x2, y2, z2, block, opts = {}) {
    const b = this._b(block);
    const c = this._ints([x1, y1, z1, x2, y2, z2]);
    const [ax, bx] = [lo(c[0], c[3]), hi(c[0], c[3])];
    const [ay, by] = [lo(c[1], c[4]), hi(c[1], c[4])];
    const [az, bz] = [lo(c[2], c[5]), hi(c[2], c[5])];
    const top = opts.top !== false;
    const bottom = opts.bottom !== false;
    if (bx - ax < 2 || bz - az < 2 || by - ay < 1) {
      this._push(ax, ay, az, bx, by, bz, b);
      return;
    }
    if (opts.clearInside !== false) {
      const iy1 = bottom ? ay + 1 : ay;
      const iy2 = top ? by - 1 : by;
      if (iy2 >= iy1) this._push(ax + 1, iy1, az + 1, bx - 1, iy2, bz - 1, 'air');
    }
    if (bottom) this._push(ax, ay, az, bx, ay, bz, b);
    if (top) this._push(ax, by, az, bx, by, bz, b);
    this._push(ax, ay, az, bx, by, az, b);
    this._push(ax, ay, bz, bx, by, bz, b);
    this._push(ax, ay, az + 1, ax, by, bz - 1, b);
    this._push(bx, ay, az + 1, bx, by, bz - 1, b);
  }
  /** Кольцо стен по прямоугольнику без пола и крыши */
  walls(x1, z1, x2, z2, y1, y2, block) {
    const b = this._b(block);
    const c = this._ints([x1, z1, x2, z2, y1, y2]);
    const [ax, bx] = [lo(c[0], c[2]), hi(c[0], c[2])];
    const [az, bz] = [lo(c[1], c[3]), hi(c[1], c[3])];
    const [ay, by] = [lo(c[4], c[5]), hi(c[4], c[5])];
    this._push(ax, ay, az, bx, by, az, b);
    this._push(ax, ay, bz, bx, by, bz, b);
    if (bz - az >= 2) {
      this._push(ax, ay, az + 1, ax, by, bz - 1, b);
      this._push(bx, ay, az + 1, bx, by, bz - 1, b);
    }
  }
  line(x1, y1, z1, x2, y2, z2, block) {
    const b = this._b(block);
    const [a, c, d, e, f, g] = this._ints([x1, y1, z1, x2, y2, z2]);
    const steps = Math.max(Math.abs(e - a), Math.abs(f - c), Math.abs(g - d), 1);
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      pts.push([
        Math.round(a + ((e - a) * i) / steps),
        Math.round(c + ((f - c) * i) / steps),
        Math.round(d + ((g - d) * i) / steps),
      ]);
    }
    this._addPoints(pts, b);
  }
  cylinder(cx, y, cz, r, h, block, opts = {}) {
    const b = this._b(block);
    const [X, Y, Z, R, H] = this._ints([cx, y, cz, r, h]);
    const rr = (R + 0.3) ** 2;
    const horiz = (x, z) => (x - X) ** 2 + (z - Z) ** 2 <= rr;
    const inShape = (x, yy, z) => yy >= Y && yy <= Y + H - 1 && horiz(x, z);
    const caps = opts.caps !== false;
    const inFull = caps ? inShape : (x, yy, z) => horiz(x, z);
    const pts = this._shapePoints([X - R, X + R, Y, Y + H - 1, Z - R, Z + R], inShape, inFull, !!opts.hollow);
    this._addPoints(pts, b);
  }
  circle(cx, y, cz, r, block, opts = {}) {
    this.cylinder(cx, y, cz, r, 1, block, { hollow: opts.filled === false, caps: false });
  }
  sphere(cx, cy, cz, r, block, opts = {}) {
    const b = this._b(block);
    const [X, Y, Z, R] = this._ints([cx, cy, cz, r]);
    const rr = (R + 0.3) ** 2;
    const inS = (x, y, z) => (x - X) ** 2 + (y - Y) ** 2 + (z - Z) ** 2 <= rr;
    const pts = this._shapePoints([X - R, X + R, Y - R, Y + R, Z - R, Z + R], inS, inS, !!opts.hollow);
    this._addPoints(pts, b);
  }
  /** Верхняя половина сферы (купол). Центр cx,cy,cz лежит на основании купола. */
  dome(cx, cy, cz, r, block, opts = {}) {
    const b = this._b(block);
    const [X, Y, Z, R] = this._ints([cx, cy, cz, r]);
    const rr = (R + 0.3) ** 2;
    const inFull = (x, y, z) => (x - X) ** 2 + (y - Y) ** 2 + (z - Z) ** 2 <= rr;
    const inShape = (x, y, z) => y >= Y && inFull(x, y, z);
    const pts = this._shapePoints([X - R, X + R, Y, Y + R, Z - R, Z + R], inShape, inFull, !!opts.hollow);
    this._addPoints(pts, b);
  }
  /** Ступенчатая пирамида. half - полуширина основания. */
  pyramid(cx, y, cz, half, block, opts = {}) {
    const b = this._b(block);
    const [X, Y, Z, H] = this._ints([cx, y, cz, half]);
    for (let i = 0; i <= H; i++) {
      const h = H - i;
      const yy = Y + i;
      if (opts.hollow && h > 1) {
        this._push(X - h, yy, Z - h, X + h, yy, Z - h, b);
        this._push(X - h, yy, Z + h, X + h, yy, Z + h, b);
        this._push(X - h, yy, Z - h + 1, X - h, yy, Z + h - 1, b);
        this._push(X + h, yy, Z - h + 1, X + h, yy, Z + h - 1, b);
      } else {
        this._push(X - h, yy, Z - h, X + h, yy, Z + h, b);
      }
    }
  }
  /**
   * Двускатная крыша из ступенек по прямоугольнику (x1,z1)-(x2,z2), нижний ряд на высоте y.
   * opts: {ridge:'x'|'z' (по умолчанию вдоль длинной стороны), overhang:n, slab:'oak_slab'}
   */
  gableRoof(x1, z1, x2, z2, y, stair, opts = {}) {
    const st = this._b(stair);
    const name = st.replace(/\[.*$/, '');
    if (!name.endsWith('_stairs')) throw new Error('gableRoof needs a *_stairs block, e.g. "oak_stairs"');
    const c = this._ints([x1, z1, x2, z2, y]);
    const o = this._n(opts.overhang || 0);
    const ax = lo(c[0], c[2]) - o;
    const bx = hi(c[0], c[2]) + o;
    const az = lo(c[1], c[3]) - o;
    const bz = hi(c[1], c[3]) + o;
    const Y = c[4];
    const ridge = opts.ridge || (bx - ax >= bz - az ? 'x' : 'z');
    const slab = this._b((opts.slab || name.replace('_stairs', '_slab')) + '[type=bottom]');
    const L = ridge === 'x' ? az : ax;
    const H = ridge === 'x' ? bz : bx;
    const faceLo = ridge === 'x' ? 'south' : 'east'; // ступенька на «нижней» стороне поднимается к коньку
    const faceHi = ridge === 'x' ? 'north' : 'west';
    const put = (side, yy, s) => {
      if (ridge === 'x') this._push(ax, yy, side, bx, yy, side, s);
      else this._push(side, yy, az, side, yy, bz, s);
    };
    for (let i = 0; ; i++) {
      const l = L + i;
      const h = H - i;
      if (l > h) break;
      const yy = Y + i;
      if (l === h) {
        put(l, yy, slab);
      } else {
        put(l, yy, this._b(`${name}[facing=${faceLo},half=bottom]`));
        put(h, yy, this._b(`${name}[facing=${faceHi},half=bottom]`));
      }
    }
  }
  /**
   * Постройка по слоям. layersArr[слой(y вверх)][строка(z)] = строка символов (x).
   * legend: { '#': 'stone_bricks', 'g': 'glass_pane', ' ': null }
   */
  layers(x, y, z, layersArr, legend) {
    const [X, Y, Z] = this._ints([x, y, z]);
    const byBlock = new Map();
    layersArr.forEach((layer, ly) => {
      layer.forEach((row, lz) => {
        for (let lx = 0; lx < row.length; lx++) {
          const spec = legend[row[lx]];
          if (spec === undefined || spec === null) continue;
          if (!byBlock.has(spec)) byBlock.set(spec, []);
          byBlock.get(spec).push([X + lx, Y + ly, Z + lz]);
        }
      });
    });
    for (const [spec, pts] of byBlock) this._addPoints(pts, this._b(spec));
  }

  // ---------- материалы ----------
  _flatten() {
    const m = new Map();
    let total = 0;
    for (const op of this.ops) {
      total += (op.x2 - op.x1 + 1) * (op.y2 - op.y1 + 1) * (op.z2 - op.z1 + 1);
      if (total > MAX_BLOCKS) {
        throw new Error(`Too many blocks for survival placement (>${MAX_BLOCKS}). Use command mode (give the bot /op) or a smaller build.`);
      }
      for (let x = op.x1; x <= op.x2; x++)
        for (let y = op.y1; y <= op.y2; y++)
          for (let z = op.z1; z <= op.z2; z++) m.set(`${x},${y},${z}`, op.block);
    }
    return m;
  }
  /** Сколько каких предметов нужно для текущего плана: { oak_planks: 120, ... } */
  materials() {
    const need = {};
    for (const b of this._flatten().values()) {
      const n = b.replace(/\[.*$/, '');
      if (n === 'air' || n === 'cave_air') continue;
      const it = itemFor(n);
      need[it] = (need[it] || 0) + 1;
    }
    return need;
  }

  // ---------- исполнение ----------
  /**
   * Строит всё, что накоплено. opts: {mode:'command'|'survival', partial:true}
   * command - мгновенно через /fill (нужен op); survival - ставит блоки из инвентаря.
   */
  async commit(opts = {}) {
    if (!this.ops.length) throw new Error('Nothing to build: queue some blocks first');
    const mode = opts.mode || this.agent.buildMode;
    const ops = this.ops;
    this.ops = [];
    try {
      return mode === 'command' ? await this._commitCommands(ops) : await this._commitSurvival(ops, opts);
    } catch (e) {
      throw e;
    }
  }

  async _commitCommands(ops) {
    const bot = this.bot;
    const agent = this.agent;
    if (!agent.commandsOk && this.agent.buildMode !== 'command') {
      throw new Error('Bot has no permission for commands. Ask the player to /op the bot, or use survival mode: build.commit({mode:"survival"})');
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let blocks = 0;
    for (const o of ops) {
      minX = lo(minX, o.x1); maxX = hi(maxX, o.x2);
      minY = lo(minY, o.y1); maxY = hi(maxY, o.y2);
      minZ = lo(minZ, o.z1); maxZ = hi(maxZ, o.z2);
      blocks += (o.x2 - o.x1 + 1) * (o.y2 - o.y1 + 1) * (o.z2 - o.z1 + 1);
    }

    // команды работают только в загруженных чанках: подлетаем ближе, если далеко
    const bp = bot.entity.position;
    const far = [minX, maxX].some((x) => Math.abs(x - bp.x) > 60) || [minZ, maxZ].some((z) => Math.abs(z - bp.z) > 60);
    if (far) {
      const cx = Math.round((minX + maxX) / 2);
      const cz = Math.round((minZ + maxZ) / 2);
      await agent.sendRaw(`/tp @s ${cx} ${maxY + 2} ${cz}`);
      try {
        await Promise.race([bot.waitForChunksToLoad(), sleep(8000)]);
      } catch {
        /* ignore */
      }
      await sleep(1500);
    }

    const errors = [];
    const onMsg = (msg) => {
      if (/not loaded|unknown block|unknown or incomplete|incorrect argument|expected|permission|invalid|cannot be|unknown (?:option|property)/i.test(msg)) {
        if (errors.length < 8 && !errors.includes(msg)) errors.push(msg);
      }
    };
    bot.on('messagestr', onMsg);
    let commands = 0;
    try {
      for (const op of ops) {
        for (const p of splitBox(op)) {
          if (agent.interrupted) throw new Error('INTERRUPTED');
          await agent.sendRaw(`/fill ${p.x1} ${p.y1} ${p.z1} ${p.x2} ${p.y2} ${p.z2} minecraft:${op.block}`);
          commands++;
        }
      }
      await sleep(900);
    } finally {
      bot.off('messagestr', onMsg);
    }
    if (errors.length) {
      throw new Error(`Server reported problems while building: ${errors.join(' | ')}`);
    }
    return { mode: 'command', commands, blocks, area: { x: [minX, maxX], y: [minY, maxY], z: [minZ, maxZ] } };
  }

  async _commitSurvival(ops, opts) {
    const skills = this.agent.skills;
    this.ops = ops;
    const target = this._flatten();
    const need = this.materials();
    this.ops = [];

    const have = skills.inventory();
    const missing = Object.entries(need)
      .filter(([k, v]) => (have[k] || 0) < v)
      .map(([k, v]) => `${k}: need ${v}, have ${have[k] || 0}`);
    if (missing.length && !opts.partial) {
      throw new Error(`Missing materials for survival build -> ${missing.join('; ')}. Gather/craft them first, or ask a player for them.`);
    }

    let list = [...target.entries()].map(([k, block]) => {
      const [x, y, z] = k.split(',').map(Number);
      return { x, y, z, block };
    });
    list.sort((a, b) => a.y - b.y || a.z - b.z || ((a.z & 1) ? b.x - a.x : a.x - b.x));

    let placed = 0;
    let lastErr = '';
    for (let pass = 0; pass < 3 && list.length; pass++) {
      const retry = [];
      for (const t of list) {
        skills.check();
        try {
          await skills.placeBlockAt(t.x, t.y, t.z, t.block);
          placed++;
        } catch (e) {
          if (e.message === 'INTERRUPTED') throw e;
          lastErr = e.message;
          retry.push(t);
        }
      }
      list = retry;
    }
    if (list.length) {
      throw new Error(`Placed ${placed} blocks, ${list.length} failed (last error: ${lastErr}). First failed at ${list[0].x},${list[0].y},${list[0].z}.`);
    }
    return { mode: 'survival', placed };
  }
}
