import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import settings from '../settings.js';
import { Agent } from '../agent.js';
import { ServerAuth } from '../serverauth.js';
import { Vec3 } from '../vec.js';

// Проверки поведения не должны зависеть от личного .env или окружения IDE.
settings.aiEnabled = false;
settings.companion.defaultMode = 'follow';
settings.debugChat = false;
function agent() {
  const a = new Agent('Craftsman');
  a.bot = {
    username: 'Craftsman', players: {}, entities: {},
    entity: { position: new Vec3(0, 64, 0) }, health: 20, food: 20,
    time: { timeOfDay: 1000 },
    pathfinder: { setGoal() {}, stop() {}, isMoving() { return false; } },
    stopDigging() {}, clearControlStates() {}, setControlState() {}, nearestEntity() { return null; },
  };
  a.say = () => {};
  return a;
}

test('управление закреплено за LTTBoomza', () => {
  assert.deepEqual(settings.owners, ['LTTBoomza']);
  const a = agent();
  a.onMessage('Stranger', 'стой');
  assert.equal(a.mode, 'follow');
  a.onMessage('LTTBoomza', 'стой');
  assert.equal(a.mode, 'stay');
  a.onMessage('LTTBoomza', 'за мной');
  assert.equal(a.mode, 'follow');
  a.onMessage('LTTBoomza', 'гуляй');
  assert.equal(a.mode, 'free');
  a.onMessage('LTTBoomza', 'стоп');
  assert.equal(a.mode, 'stay');
  assert.equal(a.interrupted, true);
});

test('регистр владельца не влияет на проверку доступа', () => {
  const a = agent();
  a.onMessage('lttboomza', 'стой');
  assert.equal(a.mode, 'stay');
  const entity = { id: 42 };
  a.bot.players.LTTBoomza = { username: 'LTTBoomza', entity };
  assert.equal(a.life.leaderEntity(), entity);
  a.onMessage('LTTBoomza2', 'гуляй');
  assert.equal(a.mode, 'stay');
});

test('обычный сервер: жизненный цикл работает без команд перехода', async () => {
  const a = agent();
  a.spawned = true;
  a.skills.equipBestArmor = async () => {};
  let follows = 0;
  a.life.doFollow = () => follows++;
  a.life.idleLook = () => {};
  await a.life._tick();
  assert.equal(follows, 1);
  assert.equal(a.serverAuth.awaitingLogin, false);
});

test('авторизация ждёт подтверждения, сбрасывается при переподключении', () => {
  const old = { ...settings.server };
  try {
    settings.server.password = 'test-only-password';
    settings.server.autoAuth = true;
    const sent = [];
    const auth = new ServerAuth({ name: 'Test', sendRaw: (s) => sent.push(s) });
    auth.onSpawn();
    assert.deepEqual(sent, []);
    auth.onServerMessage('Войдите: /login пароль');
    assert.equal(sent.length, 1);
    assert.equal(auth.awaitingLogin, true);
    auth.onServerMessage('Вы успешно вошли');
    assert.equal(auth.awaitingLogin, false);
    auth.reset();
    assert.equal(auth.loggedIn, false);
    auth.onServerMessage('<Stranger> /login пароль');
    assert.equal(sent.length, 1);
  } finally { Object.assign(settings.server, old); }
});

test('старые настройки не разрешают случайным игрокам управление', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', "import s from './settings.js'; console.log(JSON.stringify(s.owners))"], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, OWNERS: 'Stranger' },
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), ['LTTBoomza']);
});

test('синтаксис всех рабочих модулей', () => {
  for (const file of fs.readdirSync(new URL('..', import.meta.url)).filter(f => f.endsWith('.js'))) {
    const result = spawnSync(process.execPath, ['--check', file], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  }
});
