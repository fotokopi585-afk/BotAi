import fs from 'fs';

// Минимальный загрузчик .env (без внешних зависимостей)
function loadEnv() {
  try {
    const text = fs.readFileSync(new URL('./.env', import.meta.url), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*#/.test(line)) continue;
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
      }
    }
  } catch {
    /* .env необязателен */
  }
}
loadEnv();

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const on = (k, d) => /^(1|on|true|yes|да)$/i.test(String(env(k, d)));

export default {
  // --- Minecraft ---
  host: env('MC_HOST', ''),
  port: Number(env('MC_PORT', 25565)),
  version: env('MC_VERSION', '1.20.1'),
  auth: env('MC_AUTH', 'offline'),
  botNames: list(env('BOT_NAMES', 'Craftsman')),
  autoReconnect: true,
  viewDistance: env('VIEW_DISTANCE', 'short'), // tiny | short | normal | far (или число чанков)

  // --- Необязательный вход на сервере с плагином авторизации ---
  server: {
    password: env('SERVER_PASSWORD', ''),
    autoAuth: on('AUTO_AUTH', 'on'),
  },
  aiEnabled: on('AI_ENABLED', 'off'), // off = ИИ полностью выключен: ни запросов, ни ключа, работают только команды

  // --- Поведение ---
  // Честное выживание по умолчанию: никаких /fill и /tp. ALLOW_CHEATS=on вернёт команды.
  allowCheats: on('ALLOW_CHEATS', 'off'),
  buildMode: env('BUILD_MODE', 'survival'), // survival | auto | command (command/auto работают только с ALLOW_CHEATS=on)
  respondTo: env('RESPOND_TO', 'all'), // all | name
  owners: ['LTTBoomza'], // единственный игрок, управляющий ботом
  aliases: list(env('BOT_ALIASES', 'бот,bot,craftsman')), // слова, на которые бот откликается в режиме RESPOND_TO=name
  debugChat: on('DEBUG_CHAT', 'off'),
  debugUnparsed: on('DEBUG_UNPARSED', 'off'), // показывать все серверные строки (забивает консоль, а консоль Windows медленная) // писать в консоль, что бот увидел в чате и почему проигнорировал
  maxSteps: 4, // сколько раз ИИ может исправлять код в рамках одной задачи
  codeTimeoutSec: 600, // максимум на выполнение одного куска кода
  historyLimit: 16, // сколько последних сообщений помнит ИИ (меньше = быстрее ответ)
  commandDelayMs: 60,
  chatDelayMs: 350, // пауза между сообщениями бота в чате
  consoleInput: on('CONSOLE_INPUT', 'off'), // off = бот читает только чат Minecraft

  // --- «Живое» поведение напарника ---
  companion: {
    defaultMode: env('MODE', 'follow'), // follow (ходит за тобой) | stay (стоит) | free (живёт своей жизнью)
    followDistance: Number(env('FOLLOW_DISTANCE', 3)),
    defend: on('DEFEND', 'on'), // сам дерётся с мобами рядом
    autoEat: on('AUTO_EAT', 'on'),
    autoSleep: on('AUTO_SLEEP', 'on'), // ночью ложится в кровать, если она рядом
    autonomy: on('AUTONOMY', 'on'), // в режиме free сам решает, чем заняться (дерево, еда, инструменты)
    autonomyIdleSec: Number(env('AUTONOMY_IDLE_SEC', 75)),
    // «Спокойное» движение: меньше рывков и откатов назад на серверах с античитом
    taskDig: on('TASK_DIG', 'on'), // добыча и проход при задачах; следование не ломает блоки
    pathThinkMs: Number(env('PATH_THINK_MS', 1000)), // максимум на поиск пути
    pathTickMs: Number(env('PATH_TICK_MS', 8)), // сколько мс за тик можно тратить на поиск пути
    parkour: on('PARKOUR', 'off'),
    sprint: on('SPRINT', 'on'),
    pickupItems: on('PICKUP_ITEMS', 'on'), // бегать за выпавшими предметами
    wander: on('WANDER', 'on'), // бродить без дела в режиме free
    idleLook: on('IDLE_LOOK', 'on'), // вертеть головой
    greet: on('GREET', 'off'), // приветствовать зашедших игроков
    tickMs: Number(env('TICK_MS', 700)), // как часто бот «думает» телом (больше = меньше нагрузка)
    chatter: on('CHATTER', 'off'), // иногда сам заговаривает
    chatterIntervalSec: Number(env('CHATTER_INTERVAL_SEC', 300)),
  },

  // --- ИИ ---
  llm: {
    baseURL: env('LLM_BASE_URL', 'https://api-cdn.deploy.com/api/v1'),
    apiKey: env('DEPLOY_API_KEY', ''),
    model: env('LLM_MODEL', 'deepseek-ai/deepseek-v4.1-flash-1017'),
    // none | low | high | max. high/max = очень долгие «раздумья» (именно из-за этого бот отвечал минутами)
    reasoningEffort: env('LLM_REASONING', 'low'),
    chatReasoningEffort: env('LLM_CHAT_REASONING', 'none'), // для болтовни и спонтанных фраз
    maxTokens: Number(env('LLM_MAX_TOKENS', 4000)),
    temperature: 0.7,
    timeoutMs: Number(env('LLM_TIMEOUT_MS', 60000)),
    retries: 2,
  },
};
