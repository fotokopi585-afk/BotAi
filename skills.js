import pf from 'mineflayer-pathfinder';
import { sleep, itemFor } from './util.js';
import { Vec3 } from './vec.js';

const { goals } = pf;

export const BAD_FOOD = new Set([
  'rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'suspicious_stew', 'chorus_fruit',
]);
const WEAPONS = [
  'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe',
];
const TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
const ARMOR_TIERS = ['netherite', 'diamond', 'iron', 'chainmail', 'turtle', 'golden', 'leather'];
const ARMOR_SLOTS = { _helmet: ['head', 5], _chestplate: ['torso', 6], _leggings: ['legs', 7], _boots: ['feet', 8] };
const FOOD_ANIMALS = new Set(['cow', 'pig', 'chicken', 'sheep', 'rabbit', 'mooshroom']);
const FUELS = ['coal', 'charcoal', 'coal_block', 'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks',
  'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks', 'oak_log', 'spruce_log', 'birch_log',
  'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log', 'stick'];
const KEEP_ON_DEPOSIT = /(_pickaxe|_axe|_sword|_shovel|_hoe|_helmet|_chestplate|_leggings|_boots|shield|torch)$/;

const solid = (b) => !!b && b.boundingBox === 'block';
const armorRank = (name) => {
  const i = ARMOR_TIERS.findIndex((t) => name.startsWith(t + '_'));
  return i < 0 ? -1 : ARMOR_TIERS.length - i;
};

/** Высокоуровневые действия, доступные коду, который пишет ИИ, и «живому» поведению. */
export class Skills {
  constructor(agent) {
    this.agent = agent;
  }
  get bot() {
    return this.agent.bot;
  }
  get mc() {
    return this.bot.registry;
  }

  // ---------- служебное ----------
  check() {
    if (this.agent.interrupted) throw new Error('INTERRUPTED');
  }
  say(text) {
    this.agent.say(String(text));
  }
  async wait(sec) {
    const end = Date.now() + sec * 1000;
    while (Date.now() < end) {
      this.check();
      await sleep(Math.min(250, end - Date.now()));
    }
  }
  hasCommands() {
    return this.agent.commandsOk;
  }
  async command(text) {
    if (!this.agent.commandsOk) throw new Error('Читы выключены: это честное выживание, делай всё руками');
    const t = String(text).startsWith('/') ? String(text) : '/' + text;
    await this.agent.sendRaw(t, undefined);
  }
  setMode(mode, player) {
    this.agent.setMode(mode, player);
  }

  // ---------- информация ----------
  inventory() {
    const out = {};
    for (const it of this.bot.inventory.items()) out[it.name] = (out[it.name] || 0) + it.count;
    return out;
  }
  count(name) {
    return this.inventory()[name] || 0;
  }
  playerPos(name) {
    const e = this.bot.players[name]?.entity;
    if (!e) return null;
    const p = e.position;
    return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
  }
  surfaceY(x, z, fromY) {
    const bot = this.bot;
    x = Math.floor(x);
    z = Math.floor(z);
    const minY = bot.game?.minY ?? -64;
    let y = Math.floor(fromY ?? bot.entity.position.y) + 6;
    for (; y > minY; y--) {
      const b = bot.blockAt(new Vec3(x, y, z));
      if (!b) continue;
      if (b.name.includes('leaves')) continue;
      if (solid(b)) return y + 1;
    }
    return Math.floor(bot.entity.position.y);
  }
  inFront(distance = 4) {
    const p = this.bot.entity.position;
    const yaw = this.bot.entity.yaw;
    const x = Math.floor(p.x - Math.sin(yaw) * distance);
    const z = Math.floor(p.z - Math.cos(yaw) * distance);
    return { x, y: this.surfaceY(x, z), z };
  }
  /** Имя или список имён (и спец-имена log / stone / ore:iron) -> массив id блоков */
  _blockIds(name) {
    const names = Array.isArray(name) ? name : [name];
    const all = Object.keys(this.mc.blocksByName);
    const ids = new Set();
    for (let n of names) {
      n = String(n).replace(/^minecraft:/, '');
      let match;
      if (n === 'log' || n === 'logs' || n === 'wood') match = all.filter((b) => /_log$/.test(b) && !b.startsWith('stripped_'));
      else if (n === 'stone') match = ['stone', 'cobblestone'];
      else if (n.startsWith('ore:')) {
        const o = n.slice(4);
        match = [`${o}_ore`, `deepslate_${o}_ore`];
      } else match = [n];
      for (const m of match) {
        const b = this.mc.blocksByName[m];
        if (b) ids.add(b.id);
      }
    }
    if (!ids.size) throw new Error(`Unknown block: ${names.join(', ')}`);
    return [...ids];
  }
  _blockId(name) {
    return this._blockIds(name)[0];
  }
  findBlocks(name, range = 64, count = 10) {
    return this.bot.findBlocks({ matching: this._blockIds(name), maxDistance: range, count });
  }
  nearestBlock(name, range = 64) {
    return this.bot.findBlock({ matching: this._blockIds(name), maxDistance: range });
  }

  // ---------- движение ----------
  async _goto(goal, timeoutMs = 120000) {
    const bot = this.bot;
    this.check();
    this.agent.useMoves('task');
    const p = bot.pathfinder.goto(goal);
    p.catch(() => {});
    let timer;
    const to = new Promise((_, rej) => {
      timer = setTimeout(() => {
        bot.pathfinder.stop();
        rej(new Error('Pathfinding timeout (цель недостижима или слишком далеко)'));
      }, timeoutMs);
    });
    const watcher = setInterval(() => {
      if (this.agent.interrupted) bot.pathfinder.stop();
    }, 200);
    try {
      await Promise.race([p, to]);
    } catch (e) {
      this.check();
      throw e;
    } finally {
      clearTimeout(timer);
      clearInterval(watcher);
    }
    this.check();
  }
  async goTo(x, y, z, range = 1) {
    await this._goto(new goals.GoalNear(x, y, z, range));
  }
  async goToPlayer(name, range = 3) {
    const e = this.bot.players[name]?.entity;
    if (!e) throw new Error(`Player ${name} is not visible/nearby`);
    await this._goto(new goals.GoalNear(e.position.x, e.position.y, e.position.z, range));
  }
  /** Следование всегда ведёт «тело» (life.js) — один владелец цели пути, без конфликтов с кодом ИИ */
  async followPlayer(name) {
    this.agent.setMode('follow', name);
  }
  async explore(distance = 40) {
    const p = this.bot.entity.position;
    const a = Math.random() * Math.PI * 2;
    const x = Math.floor(p.x + Math.cos(a) * distance);
    const z = Math.floor(p.z + Math.sin(a) * distance);
    try {
      await this._goto(new goals.GoalNearXZ(x, z, 3), 90000);
    } catch (e) {
      if (e.message === 'INTERRUPTED') throw e;
    }
    const q = this.bot.entity.position;
    return { x: Math.floor(q.x), y: Math.floor(q.y), z: Math.floor(q.z) };
  }

  // ---------- добыча ----------
  async equipBestTool(block) {
    const bot = this.bot;
    let best = null;
    let bestTime = block.digTime(null, false, false, false);
    for (const it of bot.inventory.items()) {
      let t;
      try {
        t = block.digTime(it.type, false, false, false);
      } catch {
        continue;
      }
      if (t < bestTime) {
        best = it;
        bestTime = t;
      }
    }
    if (best) await bot.equip(best, 'hand');
  }
  async mineAt(x, y, z) {
    const bot = this.bot;
    this.check();
    const block = bot.blockAt(new Vec3(x, y, z));
    if (!block || block.boundingBox === 'empty') return false;
    if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.5) {
      await this._goto(new goals.GoalGetToBlock(x, y, z));
    }
    await this.equipBestTool(block);
    if (!bot.canDigBlock(block)) throw new Error(`Cannot dig ${block.name} at ${x},${y},${z}`);
    // без нужного инструмента дропа не будет (камень руками, алмаз деревянной киркой)
    if (block.harvestTools && !Object.keys(block.harvestTools).some((id) => bot.heldItem?.type === Number(id))) {
      throw new Error(`Нужен инструмент получше, чтобы добыть ${block.name} (сначала skills.ensureTool('pickaxe'))`);
    }
    await bot.dig(block);
    return true;
  }
  async pickupItems(radius = 10) {
    const bot = this.bot;
    for (let i = 0; i < 12; i++) {
      this.check();
      const e = bot.nearestEntity(
        (en) => en.name === 'item' && en.position.distanceTo(bot.entity.position) <= radius
      );
      if (!e) break;
      try {
        await this._goto(new goals.GoalNear(e.position.x, e.position.y, e.position.z, 1), 10000);
      } catch (err) {
        if (err.message === 'INTERRUPTED') throw err;
        break;
      }
      await sleep(150);
    }
  }
  async collectBlock(name, count = 1, range = 64) {
    const bot = this.bot;
    const ids = this._blockIds(name);
    const bad = new Set();
    let got = 0;
    let fails = 0;
    let lastErr = null;
    while (got < count) {
      this.check();
      const me = bot.entity.position;
      const found = bot
        .findBlocks({ matching: ids, maxDistance: range, count: 24 })
        .filter((p) => !bad.has(`${p.x},${p.y},${p.z}`))
        .sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
      if (!found.length) {
        if (got === 0) throw new Error(`No ${name} found within ${range} blocks (попробуй skills.explore() и искать снова)`);
        break;
      }
      const p = found[0];
      try {
        if (await this.mineAt(p.x, p.y, p.z)) got++;
        else bad.add(`${p.x},${p.y},${p.z}`);
        if (got % 4 === 0) await this.pickupItems(6);
      } catch (e) {
        if (e.message === 'INTERRUPTED') throw e;
        if (/инструмент/.test(e.message)) throw e;
        lastErr = e;
        bad.add(`${p.x},${p.y},${p.z}`);
        if (++fails > 8) throw lastErr;
      }
    }
    await sleep(300);
    await this.pickupItems();
    return got;
  }

  // ---------- предметы ----------
  async equip(name, dest = 'hand') {
    const it = this.bot.inventory.items().find((i) => i.name === name);
    if (!it) throw new Error(`No ${name} in inventory`);
    await this.bot.equip(it, dest);
  }
  bestFood() {
    const foods = this.mc.foods;
    return this.bot.inventory
      .items()
      .filter((i) => foods[i.type] && !BAD_FOOD.has(i.name))
      .sort((a, b) => foods[b.type].foodPoints - foods[a.type].foodPoints)[0];
  }
  async eat() {
    const food = this.bestFood();
    if (!food) throw new Error('No food in inventory (можно skills.hunt())');
    await this.bot.equip(food, 'hand');
    await this.bot.consume();
  }
  async equipBestArmor() {
    const bot = this.bot;
    let changed = 0;
    for (const [suffix, [dest, slot]] of Object.entries(ARMOR_SLOTS)) {
      const cur = bot.inventory.slots[slot];
      const curRank = cur ? armorRank(cur.name) : -1;
      const best = bot.inventory
        .items()
        .filter((i) => i.name.endsWith(suffix))
        .sort((a, b) => armorRank(b.name) - armorRank(a.name))[0];
      if (best && armorRank(best.name) > curRank) {
        await bot.equip(best, dest);
        changed++;
      }
    }
    return changed;
  }
  async dropItem(name, count = 1) {
    const it = this.bot.inventory.items().find((i) => i.name === name);
    if (!it) throw new Error(`No ${name} in inventory`);
    await this.bot.toss(it.type, null, Math.min(count, this.count(name)));
  }
  async giveItem(player, name, count = 1) {
    await this.goToPlayer(player, 2);
    const e = this.bot.players[player]?.entity;
    if (e) await this.bot.lookAt(e.position.offset(0, 1.5, 0));
    await this.dropItem(name, count);
  }

  // ---------- крафт ----------
  async placeNear(name) {
    const bot = this.bot;
    const item = bot.inventory.items().find((i) => i.name === name);
    if (!item) throw new Error(`No ${name} in inventory`);
    const base = bot.entity.position.floored();
    const offs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [-2, 0], [0, 2], [0, -2]];
    for (const [dx, dz] of offs) {
      const target = base.offset(dx, 0, dz);
      const here = bot.blockAt(target);
      const below = bot.blockAt(target.offset(0, -1, 0));
      if (here && here.boundingBox === 'empty' && solid(below)) {
        await bot.equip(item, 'hand');
        await bot.lookAt(target.offset(0.5, 0.5, 0.5));
        await bot.placeBlock(below, new Vec3(0, 1, 0));
        return { x: target.x, y: target.y, z: target.z };
      }
    }
    throw new Error(`No free space to place ${name}`);
  }
  async _getStation(blockName, range = 32) {
    const bot = this.bot;
    const id = this._blockId(blockName);
    let t = bot.findBlock({ matching: id, maxDistance: range });
    if (!t) {
      if (!this.count(blockName)) await this.craftItem(blockName, 1);
      await this.placeNear(blockName);
      await sleep(300);
      t = bot.findBlock({ matching: id, maxDistance: 8 });
      if (!t) throw new Error(`Could not place ${blockName}`);
    }
    if (t.position.distanceTo(bot.entity.position) > 4) {
      await this._goto(new goals.GoalNear(t.position.x, t.position.y, t.position.z, 3));
    }
    return bot.blockAt(t.position);
  }
  async _getTable() {
    return this._getStation('crafting_table');
  }
  /** Доски из любых брёвен в инвентаре */
  async _ensurePlanks(n) {
    const planks = () => this.bot.inventory.items().filter((i) => i.name.endsWith('_planks')).reduce((s, i) => s + i.count, 0);
    while (planks() < n) {
      this.check();
      const log = this.bot.inventory.items().find((i) => /_log$|_stem$/.test(i.name) && !i.name.startsWith('stripped_'));
      if (!log) {
        await this.collectBlock('log', Math.ceil((n - planks()) / 4));
        continue;
      }
      const plank = log.name.replace(/_log$|_stem$/, '_planks');
      await this.craftItem(this.mc.itemsByName[plank] ? plank : 'oak_planks', 4);
    }
  }
  async craftItem(name, count = 1) {
    const bot = this.bot;
    this.check();
    const item = this.mc.itemsByName[name];
    if (!item) throw new Error(`Unknown item: ${name}`);
    let table = null;
    let recipes = bot.recipesFor(item.id, null, 1, null);
    if (!recipes.length && name !== 'crafting_table') {
      const any = bot.recipesAll ? bot.recipesAll(item.id, null, true) : [true];
      if (any.length) {
        table = await this._getTable();
        recipes = bot.recipesFor(item.id, null, 1, table);
      }
    }
    if (!recipes.length) throw new Error(`Cannot craft ${name}: no recipe or missing materials (have: ${JSON.stringify(this.inventory())})`);
    const recipe = recipes[0];
    const times = Math.max(1, Math.ceil(count / recipe.result.count));
    await bot.craft(recipe, times, table || undefined);
    return true;
  }
  /** Скрафтить лучший доступный инструмент (если нет никакого — деревянный из свежего дерева). */
  async ensureTool(kind = 'pickaxe') {
    const has = (t) => this.count(`${t}_${kind}`) > 0;
    const owned = TIERS.find(has);
    const mats = { iron: 'iron_ingot', diamond: 'diamond', stone: 'cobblestone' };
    const heads = { pickaxe: 3, axe: 3, sword: 2, shovel: 1, hoe: 2 }[kind] ?? 3;
    for (const t of ['diamond', 'iron', 'stone']) {
      if (owned && TIERS.indexOf(owned) <= TIERS.indexOf(t)) return `${owned}_${kind}`;
      if (this.count(mats[t]) >= heads) {
        if (this.count('stick') < 2) {
          await this._ensurePlanks(2);
          await this.craftItem('stick', 4);
        }
        await this.craftItem(`${t}_${kind}`, 1);
        return `${t}_${kind}`;
      }
    }
    if (owned) return `${owned}_${kind}`;
    await this._ensurePlanks(heads + 2 + (bot_hasTable(this) ? 0 : 4));
    if (this.count('stick') < 2) await this.craftItem('stick', 4);
    await this.craftItem(`wooden_${kind}`, 1);
    return `wooden_${kind}`;
  }
  /** Переплавка: skills.smelt('raw_iron', 5) */
  async smelt(itemName, count = 1) {
    const bot = this.bot;
    const input = this.mc.itemsByName[itemName];
    if (!input) throw new Error(`Unknown item: ${itemName}`);
    if (this.count(itemName) < count) throw new Error(`Need ${count} ${itemName}, have ${this.count(itemName)}`);
    if (!bot.findBlock({ matching: this._blockId('furnace'), maxDistance: 32 }) && !this.count('furnace')) {
      if (this.count('cobblestone') < 8) {
        await this.ensureTool('pickaxe');
        await this.collectBlock('stone', 8 - this.count('cobblestone'));
      }
      await this.craftItem('furnace', 1);
    }
    const block = await this._getStation('furnace');
    const fuel = FUELS.map((f) => bot.inventory.items().find((i) => i.name === f)).find(Boolean);
    if (!fuel) throw new Error('Нет топлива (уголь, доски или брёвна)');
    const furnace = await bot.openFurnace(block);
    try {
      const perFuel = /coal|charcoal/.test(fuel.name) ? 8 : fuel.name === 'stick' ? 0.5 : 1.5;
      const fuelNeed = Math.min(fuel.count, Math.max(1, Math.ceil(count / perFuel)));
      if (!furnace.fuelItem()) await furnace.putFuel(fuel.type, null, fuelNeed);
      await furnace.putInput(input.id, null, count);
      let taken = 0;
      const end = Date.now() + count * 11000 + 15000;
      while (taken < count && Date.now() < end) {
        this.check();
        await sleep(1000);
        if (furnace.outputItem()) {
          const out = await furnace.takeOutput();
          taken += out?.count || 0;
        }
      }
      return taken;
    } finally {
      furnace.close();
    }
  }

  // ---------- сундуки ----------
  async _openChest() {
    const bot = this.bot;
    const chest = bot.findBlock({ matching: this._blockIds(['chest', 'barrel', 'trapped_chest']), maxDistance: 32 });
    if (!chest) throw new Error('Рядом нет сундука');
    await this._goto(new goals.GoalGetToBlock(chest.position.x, chest.position.y, chest.position.z));
    return bot.openContainer(bot.blockAt(chest.position));
  }
  async putInChest(name = null, count) {
    const c = await this._openChest();
    try {
      const items = this.bot.inventory.items().filter((i) => (name ? i.name === name : !KEEP_ON_DEPOSIT.test(i.name) && !this.mc.foods[i.type]));
      for (const it of items) {
        this.check();
        await c.deposit(it.type, null, name && count ? Math.min(count, it.count) : it.count);
      }
    } finally {
      c.close();
    }
  }
  async takeFromChest(name, count = 1) {
    const c = await this._openChest();
    try {
      const it = c.containerItems().find((i) => i.name === name);
      if (!it) throw new Error(`В сундуке нет ${name}`);
      await c.withdraw(it.type, null, Math.min(count, it.count));
    } finally {
      c.close();
    }
  }

  // ---------- сон ----------
  async sleepInBed() {
    const bot = this.bot;
    const bed = bot.findBlock({ matching: (b) => bot.isABed(b), maxDistance: 32 });
    if (!bed) throw new Error('Рядом нет кровати');
    await this._goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2));
    await bot.sleep(bot.blockAt(bed.position));
  }

  // ---------- строительство вручную ----------
  async placeBlockAt(x, y, z, blockName) {
    const bot = this.bot;
    this.check();
    blockName = String(blockName).replace(/\[.*$/, '').replace(/^minecraft:/, '');
    const pos = new Vec3(x, y, z);
    const existing = bot.blockAt(pos);
    if (!existing) throw new Error(`Chunk not loaded at ${x},${y},${z}`);

    if (blockName === 'air' || blockName === 'cave_air') {
      if (existing.boundingBox !== 'empty') await this.mineAt(x, y, z);
      return true;
    }
    if (existing.name === blockName) return true;

    const itemName = itemFor(blockName);
    const item = bot.inventory.items().find((i) => i.name === itemName);
    if (!item) throw new Error(`No ${itemName} in inventory`);

    if (existing.boundingBox !== 'empty') await this.mineAt(x, y, z);

    const dirs = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
    let ref = null;
    let face = null;
    for (const d of dirs) {
      const nb = bot.blockAt(pos.offset(d[0], d[1], d[2]));
      if (solid(nb)) {
        ref = nb;
        face = new Vec3(-d[0], -d[1], -d[2]);
        break;
      }
    }
    if (!ref) throw new Error('NO_SUPPORT');

    const center = pos.offset(0.5, 0.5, 0.5);
    if (bot.entity.position.offset(0, 1.6, 0).distanceTo(center) > 4.3) {
      await this._goto(new goals.GoalNear(x, y, z, 3));
    }
    const feet = bot.entity.position.floored();
    if (feet.equals(pos) || feet.offset(0, 1, 0).equals(pos)) {
      await this._goto(new goals.GoalInvert(new goals.GoalNear(x, y, z, 1.5)));
    }

    await bot.equip(item, 'hand');
    await bot.lookAt(center);
    try {
      await bot.placeBlock(ref, face);
    } catch (e) {
      await sleep(150);
      const nb = bot.blockAt(pos);
      if (!nb || nb.boundingBox === 'empty') throw e;
    }
    return true;
  }

  // ---------- бой ----------
  async equipBestWeapon() {
    for (const w of WEAPONS) {
      const it = this.bot.inventory.items().find((i) => i.name === w);
      if (it) {
        if (this.bot.heldItem?.name !== w) await this.bot.equip(it, 'hand');
        return w;
      }
    }
    return null;
  }
  async attack(entityName, timeoutSec = 30) {
    const bot = this.bot;
    const match = (e) =>
      (e.name === entityName || e.username === entityName || e.displayName === entityName) &&
      e.position.distanceTo(bot.entity.position) < 48;
    let target = bot.nearestEntity(match);
    if (!target) throw new Error(`No ${entityName} nearby`);
    return this._fight(target, timeoutSec);
  }
  async _fight(target, timeoutSec = 30) {
    const bot = this.bot;
    await this.equipBestWeapon();
    this.agent.useMoves('walk');
    const end = Date.now() + timeoutSec * 1000;
    let killed = false;
    try {
      while (Date.now() < end) {
        this.check();
        target = bot.entities[target.id];
        if (!target || target.isValid === false) {
          killed = true;
          break;
        }
        const d = target.position.distanceTo(bot.entity.position);
        if (d > 3) {
          bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
          await sleep(250);
        } else {
          bot.pathfinder.setGoal(null);
          await bot.lookAt(target.position.offset(0, target.height * 0.8, 0));
          bot.attack(target);
          await sleep(620);
        }
      }
    } finally {
      bot.pathfinder.setGoal(null);
    }
    return killed;
  }
  /** Охота ради еды */
  async hunt(count = 1, range = 48) {
    const bot = this.bot;
    let killed = 0;
    for (let i = 0; i < count; i++) {
      this.check();
      const t = bot.nearestEntity((e) => FOOD_ANIMALS.has(e.name) && e.position.distanceTo(bot.entity.position) < range);
      if (!t) {
        if (!killed) throw new Error('Поблизости нет животных (попробуй skills.explore())');
        break;
      }
      if (await this._fight(t, 40)) killed++;
      await sleep(400);
      await this.pickupItems(6);
    }
    return killed;
  }
}

function bot_hasTable(skills) {
  try {
    return !!skills.bot.findBlock({ matching: skills._blockId('crafting_table'), maxDistance: 32 }) || skills.count('crafting_table') > 0;
  } catch {
    return false;
  }
}
