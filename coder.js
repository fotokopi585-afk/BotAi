import pf from 'mineflayer-pathfinder';
import settings from './settings.js';
import { sleep } from './util.js';
import { Vec3 } from './vec.js';

const { goals } = pf;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

// Базовая защита: код от ИИ не должен лезть в систему.
// Это НЕ полноценная песочница, а фильтр от очевидных ошибок/злоупотреблений.
const FORBIDDEN =
  /(\brequire\s*\(|\bimport\s*\(|\bprocess\s*[.\[]|child_process|\beval\s*\(|new\s+Function|\bFunction\s*\(|globalThis|\.constructor\b|\bfs\s*\.|\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b)/;

/**
 * Выполняет код, сгенерированный ИИ.
 * Доступные переменные: bot, skills, build, Vec3, goals, log, sleep
 */
export async function runCode(agent, code) {
  const logs = [];
  const log = (...args) => {
    logs.push(
      args
        .map((a) => {
          if (typeof a === 'string') return a;
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        })
        .join(' ')
    );
  };

  const bad = code.match(FORBIDDEN);
  if (bad) return { ok: false, error: `Запрещённая конструкция в коде: "${bad[0]}"`, logs };

  let fn;
  try {
    fn = new AsyncFunction('bot', 'skills', 'build', 'Vec3', 'goals', 'log', 'sleep', code);
  } catch (e) {
    return { ok: false, error: `SyntaxError: ${e.message}`, logs };
  }

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      agent.interrupt();
      reject(new Error('Превышено время выполнения кода'));
    }, settings.codeTimeoutSec * 1000);
  });

  try {
    const run = fn(agent.bot, agent.skills, agent.build, Vec3, goals, log, sleep);
    run.catch(() => {}); // чтобы зависший после таймаута код не ронял процесс
    await Promise.race([run, timeout]);
    return { ok: true, logs };
  } catch (e) {
    if (agent.interrupted || e?.message === 'INTERRUPTED') return { ok: false, interrupted: true, logs };
    return { ok: false, error: e?.message || String(e), logs };
  } finally {
    clearTimeout(timer);
  }
}
