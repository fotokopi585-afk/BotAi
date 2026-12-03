import pf from 'mineflayer-pathfinder';
import settings from './settings.js';
import { AUTONOMY_PROMPT, CHATTER_PROMPT } from './prompts.js';

const { goals } = pf;

// Только те, кто точно атакует сам (эндермена и зомби-пиглинов не трогаем)
export const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'wither_skeleton', 'creeper',
  'spider', 'cave_spider', 'witch', 'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator',
  'evoker', 'ravager', 'vex', 'silverfish', 'endermite', 'blaze', 'ghast', 'hoglin', 'zoglin',
  'piglin_brute', 'guardian', 'elder_guardian', 'shulker', 'warden',
]);
const NEVER_FIGHT = new Set(['warden', 'ravager', 'elder_guardian']); // от этих только убегаем
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const rand = (a, b) => a + Math.random() * (b - a);

/**
 * «Жизнь» бота: рефлексы и фоновое поведение БЕЗ запросов к ИИ (поэтому мгновенно).
 * Ходит за другом, дерётся, ест, подбирает лут, надевает броню, спит, осматривается.
 */
export class Life {
  constructor(agent) {
    this.agent = agent;
    this.timer = null;
    this.ticking = false;
    this.goalKey = null;
    this.idleSince = Date.now();
    this.t = {}; // таймеры-кулдауны
    this.eating = false;
    this.target = null;
    this.spawnAt = 0;
    this.nightSaid = false;
    this.jumping = false;
  }
  get bot() {
    return this.agent.bot;
  }
  get cfg() {
    return settings.companion;
  }
  /** прошло ли ms с прошлого раза (и если да — запоминаем) */
  every(key, ms) {
    const now = Date.now();
    if (now - (this.t[key] || 0) < ms) return false;
    this.t[key] = now;
    return true;
  }

  start() {
    this.stop();
    const bot = this.bot;
    this.spawnAt = Date.now();
    this.idleSince = Date.now();
    this.t.chatter = Date.now();
    this._onHurt = (e) => {
      if (e === bot.entity) this.onHurt();
    };
    this._onJoin = (p) => {
      if (!this.cfg.greet || Date.now() - this.spawnAt < 6000 || p.username === bot.username) return;
      if (this.every('greet:' + p.username, 120000)) {
        setTimeout(() => this.agent.say(pick([`О, ${p.username}, привет!`, `Йо, ${p.username}!`, `${p.username}, здарова`])), 1500);
      }
    };
    this._onWake = () => {
      if (this.cfg.chatter && this.every('morning', 60000)) this.agent.say(pick(['Доброе утро!', 'Выспался', 'Утро! Че делаем сегодня?']));
    };
    bot.on('entityHurt', this._onHurt);
    if (this.cfg.greet) bot.on('playerJoined', this._onJoin);
    bot.on('wake', this._onWake);
    this.timer = setInterval(() => this.tick(), this.cfg.tickMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const bot = this.bot;
    if (bot && this._onHurt) {
      bot.off('entityHurt', this._onHurt);
      bot.off('playerJoined', this._onJoin);
      bot.off('wake', this._onWake);
    }
  }

  resetGoal() {
    this.goalKey = null;
    this.target = null;
  }

  setGoal(key, goal, dynamic = false) {
    if (this.goalKey === key) return;
    this.goalKey = key;
    this.agent.useMoves('walk');
    try {
      this.bot.pathfinder.setGoal(goal, dynamic);
    } catch {
      /* ignore */
    }
  }
  clearGoal() {
    if (this.goalKey === null) return;
    this.goalKey = null;
    try {
      this.bot.pathfinder.setGoal(null);
    } catch {
      /* ignore */
    }
  }

  lookAtPlayer(name) {
    const e = this.bot?.players?.[name]?.entity;
    if (!e || this.agent.busy) return;
    this.bot.lookAt(e.position.offset(0, e.height ?? 1.62, 0)).catch(() => {});
    this.t.look = Date.now();
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    const t0 = Date.now();
    try {
      await this._tick();
    } catch (e) {
      if (!/INTERRUPTED|goal was changed|No path/i.test(e?.message || '')) console.error('[life]', e?.message || e);
    } finally {
      this.ticking = false;
      const dt = Date.now() - t0;
      if (dt > 250 && settings.debugChat) console.log(`[perf] life-тик занял ${dt} мс`);
    }
  }

  nearestHostile(range) {
    const bot = this.bot;
    const me = bot.entity.position;
    let best = null;
    let bestD = range;
    for (const e of Object.values(bot.entities)) {
      if (!HOSTILE.has(e.name)) continue;
      const d = e.position.distanceTo(me);
      if (d < bestD) {
        best = e;
        bestD = d;
      }
    }
    return best;
  }

  onHurt() {
    const bot = this.bot;
    this.t.hurt = Date.now();
    const mob = this.nearestHostile(7);
    if (mob) {
      this.target = mob;
      return;
    }
    // ударил игрок?
    const p = bot.nearestEntity((e) => e.type === 'player' && e.position.distanceTo(bot.entity.position) < 4);
    if (p && this.every('ouch', 8000)) this.agent.say(pick(['Эй, больно!', 'Ай! За что?', 'Хорош бить(']));
  }

  async _tick() {
    const bot = this.bot;
    const agent = this.agent;
    if (!bot?.entity || !agent.spawned || bot.health <= 0) return;
    const busy = agent.busy;
    const me = bot.entity.position;
    if (agent.serverAuth.awaitingLogin) return; // ждём подтверждения входа, если сервер требует пароль

    // ---------- 1. рефлексы (работают всегда) ----------
    if (this.cfg.autoEat && !this.eating && !bot.targetDigBlock && (bot.food <= 14 || (bot.health < 12 && bot.food < 20))) {
      const food = agent.skills.bestFood();
      if (food && this.every('eat', 3000)) {
        this.eating = true;
        try {
          await bot.equip(food, 'hand');
          await bot.consume();
        } catch {
          /* перебили — не страшно */
        } finally {
          this.eating = false;
        }
        return;
      } else if (!food && bot.food <= 6 && this.every('hungry', 120000)) {
        agent.say(pick(['Я жесть голодный, есть пожрать?', 'Еда кончилась, надо бы поохотиться']));
      }
    }

    if (this.cfg.defend) {
      const threat = this.nearestHostile(busy ? 4 : 9);
      if (threat && (NEVER_FIGHT.has(threat.name) || bot.health <= 6)) {
        if (!busy) {
          if (this.every('flee', 15000)) agent.say(bot.health <= 6 ? 'Мало хп, отхожу!' : `Там ${threat.name}, валим!`);
          this.setGoal('flee:' + threat.id, new goals.GoalInvert(new goals.GoalFollow(threat, 16)), true);
          return;
        }
      } else if (threat || (this.target && bot.entities[this.target.id])) {
        const t = threat || bot.entities[this.target.id];
        if (await this.fightStep(t, busy)) return;
      } else this.target = null;
    }

    // ---------- 2. дальше только когда свободен ----------
    if (busy) {
      this.goalKey = null; // движением управляет задача
      this.idleSince = Date.now();
      return;
    }
    if (bot.isSleeping) {
      const leader = this.leaderEntity();
      if (agent.mode === 'follow' && leader && leader.position.distanceTo(me) > 10) await bot.wake().catch(() => {});
      return;
    }

    // в воде — всплываем
    const inWater = bot.entity.isInWater;
    if (inWater !== this.jumping) {
      this.jumping = inWater;
      bot.setControlState('jump', inWater);
    }

    if (this.every('armor', 5000)) await agent.skills.equipBestArmor().catch(() => {});

    // подобрать лут рядом
    if (this.cfg.pickupItems && agent.mode !== 'stay') {
      const item = bot.nearestEntity((e) => e.name === 'item' && e.position.distanceTo(me) < 6 && Math.abs(e.position.y - me.y) < 3);
      if (item) {
        this.setGoal('item:' + item.id, new goals.GoalNear(item.position.x, item.position.y, item.position.z, 0.5));
        return;
      }
    }

    // ночь
    const tod = bot.time?.timeOfDay ?? 0;
    const night = tod >= 12542 && tod <= 23460;
    if (!night) this.nightSaid = false;
    if (night && !this.nightSaid && tod < 14000) {
      this.nightSaid = true;
      if (this.cfg.chatter && bot.game?.dimension?.includes('overworld')) agent.say(pick(['Темнеет, сейчас мобы попрут', 'Ночь идёт, может спать?', 'Уже темно, аккуратнее']));
    }
    if (night && this.cfg.autoSleep && this.every('sleep', 20000)) {
      const bed = bot.findBlock({ matching: (b) => bot.isABed(b), maxDistance: 14 });
      const leader = this.leaderEntity();
      const leaderNear = !leader || leader.position.distanceTo(me) < 14;
      if (bed && (agent.mode !== 'follow' || leaderNear)) {
        try {
          this.clearGoal();
          agent.useMoves('walk');
          await bot.pathfinder.goto(new goals.GoalNear(bed.position.x, bed.position.y, bed.position.z, 2));
          await bot.sleep(bot.blockAt(bed.position));
          if (this.every('gn', 60000)) agent.say(pick(['Споки', 'Лёг спать, давай тоже', 'zzz']));
          return;
        } catch {
          /* кровать занята / монстры рядом */
        }
      }
    }

    // ---------- 3. режимы ----------
    if (agent.mode === 'follow') this.doFollow();
    else if (agent.mode === 'stay') this.doStay();
    else this.doFree();

    this.idleLook();
    this.maybeChatter();
  }


  leaderEntity() {
    const name = this.agent.leader;
    return name ? Object.values(this.bot.players).find(p => p.username?.toLowerCase() === name.toLowerCase())?.entity : null;
  }

  async fightStep(t, busy) {
    const bot = this.bot;
    if (!t) return false;
    const d = t.position.distanceTo(bot.entity.position);
    if (t.name === 'creeper' && !busy && d < 5) {
      // крипер: ударить и отскочить
      if (d < 3 && this.every('hit', 550)) {
        await bot.lookAt(t.position.offset(0, t.height * 0.8, 0), true);
        bot.attack(t);
      }
      this.setGoal('away:' + t.id, new goals.GoalInvert(new goals.GoalFollow(t, 7)), true);
      if (this.every('creeper', 20000)) this.agent.say(pick(['КРИПЕР!', 'Тссс... беги!']));
      return true;
    }
    if (!this.target || this.target.id !== t.id) {
      this.target = t;
      if (!busy) await this.agent.skills.equipBestWeapon().catch(() => {});
    }
    if (d > 3.2) {
      if (busy) return false; // во время задачи не гоняемся, бьём только вплотную
      this.setGoal('fight:' + t.id, new goals.GoalFollow(t, 2), true);
      return true;
    }
    if (!busy) this.clearGoal();
    if (this.every('hit', 620)) {
      await bot.lookAt(t.position.offset(0, t.height * 0.8, 0), true);
      bot.attack(t);
    }
    return true;
  }

  doFollow() {
    const bot = this.bot;
    const leader = this.leaderEntity();
    if (!leader) {
      this.clearGoal();
      if (this.agent.leader && bot.players[this.agent.leader] && this.every('lost', 90000)) {
        this.agent.say(pick(['Ты где? Я тебя потерял', 'Эй, ты куда делся?']));
      }
      return;
    }
    const d = leader.position.distanceTo(bot.entity.position);
    const fd = this.cfg.followDistance;
    if (d > fd + 1.5) this.setGoal('follow:' + leader.id, new goals.GoalFollow(leader, fd), true);
    else if (d < fd - 0.5 && this.goalKey?.startsWith('follow')) {
      // дошли — не долбимся в спину
      this.clearGoal();
    }
    this.idleSince = Date.now();
  }

  doStay() {
    const p = this.agent.stayPos;
    if (!p) return;
    if (p.distanceTo(this.bot.entity.position) > 3) this.setGoal(`stay:${p.x},${p.y},${p.z}`, new goals.GoalNear(p.x, p.y, p.z, 1));
    else if (this.goalKey?.startsWith('stay') && !this.bot.pathfinder.isMoving()) this.goalKey = null;
  }

  doFree() {
    const bot = this.bot;
    const agent = this.agent;
    const idleFor = (Date.now() - this.idleSince) / 1000;

    if (settings.aiEnabled && this.cfg.autonomy && idleFor > this.cfg.autonomyIdleSec && !agent.thinking && this.every('autonomy', this.cfg.autonomyIdleSec * 1000)) {
      agent.note(AUTONOMY_PROMPT);
      agent.think();
      this.idleSince = Date.now();
      return;
    }
    // просто бродим поблизости
    if (this.cfg.wander && !bot.pathfinder.isMoving() && this.every('wander', rand(15000, 40000))) {
      const p = bot.entity.position;
      const a = Math.random() * Math.PI * 2;
      const r = rand(5, 14);
      const x = Math.floor(p.x + Math.cos(a) * r);
      const z = Math.floor(p.z + Math.sin(a) * r);
      this.goalKey = null;
      this.setGoal(`wander:${x},${z}`, new goals.GoalNearXZ(x, z, 2));
    }
  }

  /** Голова живая: смотрит на игроков рядом или осматривается */
  idleLook() {
    if (!this.cfg.idleLook) return;
    const bot = this.bot;
    if (bot.pathfinder.isMoving() || !this.every('look', rand(2500, 6000))) return;
    const me = bot.entity.position;
    const player = bot.nearestEntity((e) => e.type === 'player' && e.position.distanceTo(me) < 10);
    if (player && Math.random() < 0.75) {
      bot.lookAt(player.position.offset(0, player.height ?? 1.62, 0)).catch(() => {});
    } else {
      bot.look(bot.entity.yaw + rand(-1.2, 1.2), rand(-0.4, 0.3)).catch(() => {});
    }
  }

  maybeChatter() {
    const agent = this.agent;
    if (!this.cfg.chatter || agent.thinking) return;
    const quietMs = Date.now() - agent.lastActivity;
    const period = this.cfg.chatterIntervalSec * 1000;
    if (quietMs < period) return;
    const someone = this.bot.nearestEntity((e) => e.type === 'player' && e.position.distanceTo(this.bot.entity.position) < 20);
    if (!someone || !this.every('chatter', period)) return;
    agent.lastActivity = Date.now();
    agent.note(CHATTER_PROMPT);
    agent.think({ effort: settings.llm.chatReasoningEffort, chatOnly: true });
  }
}
