import mineflayer from 'mineflayer';
import pf from 'mineflayer-pathfinder';
import settings from './settings.js';
import { chat } from './llm.js';
import { sleep } from './util.js';
import { Skills } from './skills.js';
import { Builder } from './builder.js';
import { buildSystemPrompt } from './prompts.js';
import { runCode } from './coder.js';
import { Life, HOSTILE } from './life.js';
import { ServerAuth } from './serverauth.js';

const { pathfinder, Movements } = pf;

// Быстрые команды: выполняются мгновенно, БЕЗ запроса к ИИ
const END = '\\s*[!.)]*\\s*$';
const rx = (s) => new RegExp('^\\s*(?:\\S+[,:]\\s*)?(' + s + ')' + END, 'i');
const STOP_RE = rx('стоп|stop|хватит|отмена|cancel|прекрати|брось');
const FOLLOW_RE = rx('за мной|иди за мной|иди следом|го за мной|следуй( за мной)?|следуй за мною|топай за мной|беги за мной|пошли|погнали|ходи за мной|follow( me)?');
const COME_RE = rx('иди сюда|иди ко мне|ко мне|сюда|беги сюда|come( here)?');
const STAY_RE = rx('стой( тут| здесь)?|стоять|жди( тут| здесь)?|ожидай|останься( тут| здесь)?|stay|wait');
const GUARD_RE = rx('охраняй( остров| тут| здесь| местность| меня)?|охрана|guard');
const FREE_RE = rx('гуляй|свободен|делай что хочешь|займись своими делами|живи сам|free');

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

export function parseReply(reply) {
  const closed = reply.match(/```(?:js|javascript)?[ \t]*\r?\n([\s\S]*?)```/i);
  if (closed) {
    return { code: closed[1].trim(), text: reply.replace(/```[\s\S]*?```/g, '').trim(), truncated: false };
  }
  if (/```/.test(reply)) return { code: null, text: reply.split('```')[0].trim(), truncated: true };
  return { code: null, text: reply.trim(), truncated: false };
}

function taskLabel(code) {
  const m = code.match(/\/\/\s*задача\s*:\s*(.+)/i) || code.match(/\/\/\s*task\s*:\s*(.+)/i);
  return (m ? m[1] : 'задача').trim().slice(0, 60);
}

export class Agent {
  constructor(name) {
    this.name = name;
    this.bot = null;
    this.history = [];
    this.interrupted = false;
    this.stopped = false;
    this.firstSpawn = true;
    this.spawned = false;
    this.commandsOk = false;
    this.buildMode = 'survival';

    // напарник
    this.mode = ['follow', 'stay', 'free'].includes(settings.companion.defaultMode) ? settings.companion.defaultMode : 'follow';
    this.leader = settings.owners[0] || null;
    this.stayPos = null;

    // задачи и «мышление»
    this.task = null; // { id, label, startedAt, promise }
    this.taskSeq = 0;
    this.thinking = false;
    this._thinkPending = false;
    this._llmChain = Promise.resolve();
    this.lastActivity = Date.now();

    this._lastSend = 0;
    this._sendChain = Promise.resolve();
    this.skills = new Skills(this);
    this.build = new Builder(this);
    this.life = new Life(this);
    this.serverAuth = new ServerAuth(this);
  }

  get busy() {
    return !!this.task || this._starting;
  }

  // ---------- подключение ----------
  start() {
    const bot = mineflayer.createBot({
      host: settings.host,
      port: settings.port,
      username: this.name,
      version: settings.version,
      auth: settings.auth,
      viewDistance: settings.viewDistance, // маленькая дальность прорисовки = меньше лагов
      checkTimeoutInterval: 60000,
      hideErrors: true,
    });
    this.bot = bot;
    this.spawned = false;
    this.serverAuth.reset();
    bot.loadPlugin(pathfinder);

    bot.once('spawn', () => this.onSpawn().catch((e) => console.error(`[${this.name}] spawn:`, e)));
    bot.on('chat', (u, m) => this.onMessage(u, m));
    bot.on('whisper', (u, m) => this.onMessage(u, m));
    bot.on('messagestr', (m) => {
      this.readChatLine(m);
      try {
        this.serverAuth.onServerMessage(m);
      } catch (e) {
        console.error(`[${this.name}] serverAuth:`, e.message);
      }
      if (settings.allowCheats && m.includes(this.name) && /made|opped/i.test(m) && /operator/i.test(m)) {
        setTimeout(() => this.detectCommands(), 800);
      }
    });
    bot.on('death', () => {
      this.interrupt();
      this.say(pick(['Ааа, я помер...', 'Ну вот, умер. Ща вернусь', 'Упс, сдох. Вещи там остались(']));
      this.note('[СИСТЕМА] Ты погиб и возродился. Инвентарь мог быть потерян.');
    });
    bot.on('kicked', (r) => console.log(`[${this.name}] кикнут:`, typeof r === 'string' ? r : JSON.stringify(r)));
    bot.on('error', (e) => console.error(`[${this.name}] ошибка:`, e.message));
    bot.on('end', (reason) => {
      console.log(`[${this.name}] отключён (${reason})`);
      this.spawned = false;
      this.life.stop();
      this.interrupt();
      if (settings.autoReconnect && !this.stopped) setTimeout(() => this.start(), 5000);
    });
  }

  async onSpawn() {
    const bot = this.bot;
    // для задач: можно копать и строить столбы
    const task = new Movements(bot);
    task.canDig = settings.companion.taskDig;
    task.allow1by1towers = settings.companion.taskDig;
    task.allowParkour = settings.companion.parkour;
    task.allowSprinting = settings.companion.sprint;
    // для прогулок и следования: НИЧЕГО не ломает (чтобы не разнести твой дом)
    const walk = new Movements(bot);
    walk.canDig = false;
    walk.allow1by1towers = false;
    walk.allowParkour = settings.companion.parkour;
    walk.allowSprinting = settings.companion.sprint;
    walk.scafoldingBlocks = [];
    // поиск пути в основном потоке: ограничиваем, иначе на больших картах бот «замирает» на сотни мс
    bot.pathfinder.thinkTimeout = settings.companion.pathThinkMs;
    bot.pathfinder.tickTimeout = settings.companion.pathTickMs;
    bot.on('path_update', (r) => {
      if (settings.debugChat && r.time > 80) console.log(`[perf] путь считался ${Math.round(r.time)} мс (${r.status}, узлов ${r.visitedNodes})`);
    });
    this.moves = { task, walk };
    this._movesKind = null;
    this.useMoves('walk');
    this.spawned = true;
    console.log(`[${this.name}] зашёл на сервер ${settings.host}:${settings.port} (v${settings.version})`);

    this.serverAuth.onSpawn();
    await sleep(1200);
    await this.detectCommands();
    this.life.start();
    if (this.firstSpawn) {
      this.firstSpawn = false;
      if (settings.companion.greet) this.say(pick(['Здарова! Я тут. Че делаем?', 'Йо! Я зашёл. Куда идём?', 'Привет! Готов выживать']));
    }
  }

  useMoves(kind) {
    if (!this.moves || this._movesKind === kind) return;
    this._movesKind = kind;
    try {
      this.bot.pathfinder.setMovements(this.moves[kind]);
    } catch {
      /* ignore */
    }
  }

  /** Команды (/fill, /tp) только если явно разрешены читы. */
  async detectCommands() {
    if (!settings.allowCheats || settings.buildMode === 'survival') {
      this.commandsOk = false;
      this.buildMode = 'survival';
      return;
    }
    if (settings.buildMode === 'command') {
      this.commandsOk = true;
      this.buildMode = 'command';
      return;
    }
    const bot = this.bot;
    const ok = await new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        bot.off('messagestr', handler);
        resolve(v);
      };
      const handler = (msg) => {
        if (/doDaylightCycle/i.test(msg) && /currently set to/i.test(msg)) done(true);
        else if (/unknown or incomplete|permission|unknown command/i.test(msg)) done(false);
      };
      const timer = setTimeout(() => done(false), 3000);
      bot.on('messagestr', handler);
      bot.chat('/gamerule doDaylightCycle');
    });
    this.commandsOk = ok;
    this.buildMode = ok ? 'command' : 'survival';
    console.log(`[${this.name}] режим строительства: ${this.buildMode}`);
  }

  // ---------- чат ----------
  sendRaw(text, delay = settings.commandDelayMs) {
    const p = this._sendChain.then(async () => {
      const wait = Math.max(0, this._lastSend + (delay ?? settings.commandDelayMs) - Date.now());
      if (wait) await sleep(wait);
      this._lastSend = Date.now();
      try {
        this.bot.chat(text);
      } catch (e) {
        console.error(`[${this.name}] не удалось отправить сообщение:`, e.message);
      }
    });
    this._sendChain = p.catch(() => {});
    return p;
  }

  say(msg) {
    msg = String(msg ?? '').trim();
    if (!msg || /^\.{2,}$/.test(msg) || msg === '…') return;
    console.log(`[${this.name}] ${msg}`);
    if (!this.bot) return;
    for (const line of msg.split('\n')) {
      for (let i = 0; i < line.length; i += 240) {
        const part = line.slice(i, i + 240).trim();
        if (part) this.sendRaw(part, settings.chatDelayMs);
      }
    }
  }

  /** Записать служебную заметку в историю (ИИ увидит её при следующем ответе) */
  note(text) {
    this.history.push({ role: 'user', content: text });
    this.trimHistory();
  }

  /** Чат майнкрафта на кастомных серверах: «[Ранг] Ник: текст», «Ник » текст», «<Ник> текст» */
  readChatLine(line) {
    const m = String(line).match(/^(?:\s*(?:\[[^\]]{1,24}\]|\([^)]{1,24}\)|\{[^}]{1,24}\})\s*)*<?([A-Za-z0-9_]{3,16})>?\s*(?::|»|>>|›|→|⇒|➤|>)\s*(.+)$/);
    if (!m) {
      if (settings.debugUnparsed) console.log(`[чат?] не распознано: ${String(line).slice(0, 120)}`);
      return;
    }
    const [, name, text] = m;
    if (!this.bot?.players?.[name]) {
      if (settings.debugUnparsed) console.log(`[чат?] «${name}» нет в списке игроков: ${String(line).slice(0, 120)}`);
      return; // это не игрок, а системное сообщение сервера
    }
    this.onMessage(name, text.trim());
  }

  onMessage(username, message) {
    if (!this.bot || username === this.bot.username) return;
    // событие chat и разбор строки могут дать одно и то же сообщение дважды
    const key = username + '\u0000' + message;
    const now = Date.now();
    if (this._lastMsgKey === key && now - this._lastMsgAt < 1500) return;
    this._lastMsgKey = key;
    this._lastMsgAt = now;
    const isOwner = settings.owners.some((o) => o.toLowerCase() === username.toLowerCase());
    if (settings.owners.length && !isOwner) return;
    // хозяин (OWNERS) может писать боту без обращения по имени
    if (settings.respondTo === 'name' && !isOwner) {
      const low = message.toLowerCase();
      const words = [this.name, ...settings.aliases].map((w) => w.toLowerCase());
      if (!words.some((w) => low.includes(w))) {
        if (settings.debugChat) console.log(`[чат] ${username}: ${message}  (игнор: нет обращения к боту)`);
        return;
      }
    }
    if (settings.debugChat) console.log(`[чат] ${username}: ${message}  (принято)`);
    this.receive(username, message);
  }

  setMode(mode, player) {
    if (!['follow', 'stay', 'free'].includes(mode)) throw new Error(`Unknown mode ${mode}`);
    this.mode = mode;
    if (player) this.leader = player;
    if (mode === 'stay') {
      const p = this.bot?.entity?.position;
      this.stayPos = p ? p.floored() : null;
    }
    this.life.resetGoal();
    this.life.idleSince = Date.now();
  }

  receive(username, message) {
    this.lastActivity = Date.now();
    const raw = message;
    const names = [this.name, ...settings.aliases].filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    message = message.replace(new RegExp('^\\s*(?:' + names.join('|') + ')(?=[\\s,:;!-]|$)[\\s,:;!-]*', 'i'), '').trim() || raw;
    if (username !== 'Console' && (!this.leader || !settings.owners.length)) {
      // без OWNERS — «другом» считается тот, кто последним с ним говорил
      this.leader = username;
    }
    this.life.lookAtPlayer(username);
    const who = username === 'Console' ? this.leader || username : username;

    if (STOP_RE.test(message)) {
      this.interrupt();
      this.setMode('stay', who);
      this.say(pick(['Ок, стою', 'Всё, бросил', 'Ладно, стоп']));
      this.note(`${username}: ${message}\n[СИСТЕМА] Все задачи остановлены, режим stay.`);
      return;
    }
    if (GUARD_RE.test(message)) {
      if (this.task) this.interrupt();
      this.setMode('stay', who);
      this.say('Жду здесь и отбиваюсь от мобов');
      return;
    }
    const quick = [
      [FOLLOW_RE, 'follow', ['Иду!', 'Го, я за тобой', 'Погнали']],
      [COME_RE, 'follow', ['Бегу!', 'Уже иду', 'Ща']],
      [STAY_RE, 'stay', ['Ок, жду тут', 'Стою', 'Ладно, подожду']],
      [FREE_RE, 'free', ['О, свобода! Пойду позанимаюсь делами', 'Ок, погуляю тут рядом']],
    ];
    for (const [re, mode, lines] of quick) {
      if (!re.test(message)) continue;
      if (this.task) this.interrupt();
      this.setMode(mode, who);
      this.say(pick(lines));
      this.note(`${username}: ${message}\n[СИСТЕМА] Режим тела: ${mode}. Уже выполнено, отвечать не нужно.`);
      return;
    }

    if (!settings.aiEnabled) return; // без ИИ: только команды
    this.note(`${username}: ${message}`);
    this.think();
  }

  interrupt() {
    this.interrupted = true;
    this.life?.resetGoal();
    try {
      this.bot.pathfinder.setGoal(null);
      this.bot.pathfinder.stop();
      this.bot.stopDigging();
      this.bot.clearControlStates();
    } catch {
      /* бот мог отключиться */
    }
  }

  // ---------- ИИ ----------
  trimHistory() {
    const lim = settings.historyLimit;
    if (this.history.length > lim) this.history = this.history.slice(-lim);
    while (this.history.length && this.history[0].role !== 'user') this.history.shift();
  }

  /** Все запросы к ИИ идут по одному, но НЕ ждут завершения задач в игре. */
  _llm(fn) {
    const p = this._llmChain.then(fn);
    this._llmChain = p.catch(() => {});
    return p;
  }

  async _ask(effort) {
    this.trimHistory();
    this.thinking = true;
    try {
      const reply = await chat([{ role: 'system', content: buildSystemPrompt(this) }, ...this.history], { effort });
      this.history.push({ role: 'assistant', content: reply });
      return reply;
    } finally {
      this.thinking = false;
    }
  }

  /** Ответить на новые сообщения. Несколько быстрых сообщений подряд = один ответ. */
  think({ effort, chatOnly = false } = {}) {
    if (!settings.aiEnabled) return; // ИИ выключен
    if (this._thinkPending) return;
    this._thinkPending = true;
    return this._llm(async () => {
      this._thinkPending = false;
      let reply;
      try {
        reply = await this._ask(effort);
      } catch (e) {
        console.error(`[${this.name}] ИИ недоступен:`, e.message);
        if (!chatOnly) this.say('Чёт я завис на секунду... повтори?');
        return;
      }
      const { text, code, truncated } = parseReply(reply);
      this.say(text);
      if (truncated) {
        this.note('[СИСТЕМА] Ответ обрезан: напиши код короче (циклы, функции, несколько шагов).');
        this.think({ effort });
        return;
      }
      if (code && !chatOnly) this.startTask(code); // НЕ ждём: ИИ свободен для следующего сообщения
    });
  }

  // ---------- задачи ----------
  async startTask(code) {
    const id = ++this.taskSeq;
    this._starting = true;
    try {
      if (this.task) {
        const old = this.task;
        this.interrupt();
        this.note(`[СИСТЕМА] Задача "${old.label}" отменена ради новой.`);
        await old.promise.catch(() => {});
      }
    } finally {
      if (id === this.taskSeq) this._starting = false;
    }
    if (id !== this.taskSeq) return; // уже пришла ещё более новая задача
    this.interrupted = false;
    const task = { id, label: taskLabel(code), startedAt: Date.now() };
    this.task = task;
    task.promise = this._runTask(task, code)
      .catch((e) => console.error(`[${this.name}] задача упала:`, e))
      .finally(() => {
        if (this.task === task) this.task = null;
        this.life.idleSince = Date.now();
        this.useMoves('walk');
      });
  }

  async _runTask(task, code) {
    const alive = () => !this.interrupted && this.task === task;
    for (let step = 0; step < settings.maxSteps; step++) {
      if (!alive()) return;
      console.log(`[${this.name}] задача "${task.label}": выполняю код (${code.split('\n').length} строк)`);
      const res = await runCode(this, code);
      const logs = res.logs.length ? `\nЛоги:\n${res.logs.slice(-20).join('\n')}` : '';

      if (res.interrupted || !alive()) {
        if (this.task === task) this.note(`[СИСТЕМА] Задача "${task.label}" прервана.`);
        return;
      }
      let wantMore = false;
      if (res.ok) {
        this.note(`[СИСТЕМА] Код задачи "${task.label}" выполнен успешно.${logs}`);
        wantMore = /^\s*(\/\/.*\n\s*)?\/\/\s*@continue/.test(code);
        if (!wantMore) return;
      } else {
        console.log(`[${this.name}] ошибка кода: ${res.error}`);
        this.note(`[СИСТЕМА] Ошибка в задаче "${task.label}": ${res.error}${logs}\nИсправь код. Если невыполнимо — просто скажи другу почему, без кода.`);
      }

      // спрашиваем ИИ, что дальше (через общую очередь запросов)
      let reply;
      try {
        reply = await this._llm(() => (alive() ? this._ask() : null));
      } catch (e) {
        this.say('Не могу сообразить, что дальше: ' + e.message);
        return;
      }
      if (!reply || !alive()) return;
      const parsed = parseReply(reply);
      this.say(parsed.text);
      if (!parsed.code) return;
      code = parsed.code;
    }
    this.say('Что-то не выходит, бросаю это.');
  }

  // ---------- состояние для промпта ----------
  getState() {
    const b = this.bot;
    if (!b?.entity) return 'Bot is not spawned yet.';
    const me = b.entity.position;
    const f = (v) => `${Math.floor(v.x)},${Math.floor(v.y)},${Math.floor(v.z)}`;
    const inv = Object.entries(this.skills.inventory()).map(([k, v]) => `${k} x${v}`).join(', ') || 'пусто';
    const players = Object.values(b.players)
      .filter((p) => p.username !== b.username)
      .map((p) => (p.entity ? `${p.username} (${f(p.entity.position)}, ${Math.round(p.entity.position.distanceTo(me))} бл.)` : `${p.username} (далеко)`))
      .join(', ') || 'никого';
    const near = (filter, r) => {
      const c = {};
      for (const e of Object.values(b.entities)) if (e !== b.entity && filter(e) && e.position.distanceTo(me) < r) c[e.name] = (c[e.name] || 0) + 1;
      return Object.entries(c).map(([k, v]) => (v > 1 ? `${k} x${v}` : k)).join(', ') || 'нет';
    };
    const blocks = [];
    for (const n of ['crafting_table', 'furnace', 'chest', 'log', 'ore:coal', 'ore:iron', 'water']) {
      try {
        const p = this.skills.nearestBlock(n, 24);
        if (p) blocks.push(`${n} (${f(p.position)})`);
      } catch {
        /* ignore */
      }
    }
    const bed = (() => {
      try {
        return b.findBlock({ matching: (bl) => b.isABed(bl), maxDistance: 24 });
      } catch {
        return null;
      }
    })();
    if (bed) blocks.push(`bed (${f(bed.position)})`);
    const below = b.blockAt(me.offset(0, -1, 0));
    const tod = b.time?.timeOfDay ?? 0;
    const modeText = { follow: `ходишь за ${this.leader || '(никем)'}`, stay: 'стоишь на месте', free: 'свободен, живёшь своей жизнью' }[this.mode];
    return [
      `Твой друг: ${this.leader || 'пока неизвестен'}. Режим тела: ${this.mode} (${modeText}).`,
      `Текущая задача: ${this.task ? `"${this.task.label}" (идёт ${Math.round((Date.now() - this.task.startedAt) / 1000)} с)` : 'нет'}.`,
      `Позиция: ${f(me)}, под ногами ${below?.name ?? '?'}. Измерение: ${b.game?.dimension}. Режим игры: ${b.game?.gameMode}.`,
      `Здоровье ${Math.round(b.health)}/20, еда ${Math.round(b.food)}/20. Время: ${tod} (${b.time?.isDay ? 'день' : 'ночь'})${b.isRaining ? ', дождь' : ''}.`,
      `Инвентарь: ${inv}`,
      `Игроки: ${players}`,
      `Враждебные мобы рядом: ${near((e) => HOSTILE.has(e.name), 24)}. Животные: ${near((e) => e.type === 'animal' || e.type === 'passive', 24)}.`,
      `Рядом есть: ${blocks.join(', ') || 'ничего особенного'}.`,
      this.commandsOk ? 'Команды (читы) РАЗРЕШЕНЫ владельцем: skills.command("/...").' : 'Честное выживание, команд нет.',
    ].join('\n');
  }
}
