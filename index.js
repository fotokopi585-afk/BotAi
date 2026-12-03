import readline from 'readline';
import settings from './settings.js';
import { Agent } from './agent.js';
import { sleep } from './util.js';

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

if (settings.aiEnabled && !settings.llm.apiKey) {
  console.error('Не задан DEPLOY_API_KEY. Впиши ключ в файл .env');
  process.exit(1);
}

if (!settings.host || !Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) {
  console.error('Заполни MC_HOST и корректный MC_PORT (1–65535) в .env. Пример: .env.example');
  process.exit(1);
}
console.log('Бот принимает команды только от LTTBoomza.');

// --- Монитор лагов: показывает, если тормозит сам бот (а не сервер) ---
{
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const lag = now - last - 500;
    last = now;
    if (lag > 300) console.log(`[perf] бот подвис на ${lag} мс (нагрузка на процессор/путь/чанки)`);
  }, 500);
}

const agents = [];
for (const name of settings.botNames) {
  const agent = new Agent(name);
  agents.push(agent);
  agent.start();
  await sleep(2500); // небольшая пауза между подключениями нескольких ботов
}

if (settings.consoleInput && agents.length) {
  const rl = readline.createInterface({ input: process.stdin });
  console.log('Можно писать боту прямо здесь, в консоли (первый бот отвечает в игре).');
  rl.on('line', (line) => {
    const text = line.trim();
    if (text) agents[0].receive('Console', text);
  });
}

process.on('SIGINT', () => {
  for (const a of agents) {
    a.stopped = true;
    try {
      a.bot?.quit();
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(0), 300);
});
