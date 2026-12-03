import settings from './settings.js';

// Только необязательная авторизация. Команды перехода и приглашения не обрабатываются.
export class ServerAuth {
  constructor(agent) {
    this.agent = agent;
    this.reset();
  }

  reset() {
    this.registered = false;
    this.loggedIn = false;
    this.awaitingLogin = false;
    this.loginTries = 0;
    this.warned = false;
  }

  get cfg() { return settings.server; }

  onSpawn() {} // обычный сервер готов сразу после появления

  cmd(text) {
    console.log(`[${this.agent.name}] отправлена команда авторизации`);
    this.agent.sendRaw(text, 700);
  }

  onServerMessage(raw) {
    const msg = String(raw || '');
    // Не реагируем на команды авторизации, процитированные в чате игроков.
    if (/^\s*(?:<|\[|[A-Za-z0-9_]{3,16}\s*[:»>])/.test(msg)) return;
    this.handleAuth(msg);
  }

  handleAuth(msg) {
    const { password, autoAuth } = this.cfg;
    if (!autoAuth) return;
    const lower = msg.toLowerCase();
    if (/успешн|successfully|logged in|welcome back|добро пожаловать/.test(lower) && /(авториз|вход|вошли|login|logged|регистрац|register)/.test(lower)) {
      this.loggedIn = true;
      this.awaitingLogin = false;
      return;
    }
    if (this.loggedIn) return;
    const register = /\/reg(ister)?\b|зарегистрируйтесь|для регистрации/i.test(msg);
    const login = /\/login\b|\/l\s|войдите|авторизуйтесь|авторизируйтесь|введите пароль|please log ?in/i.test(msg);
    if (!register && !login) return;
    this.awaitingLogin = true;
    if (!password) {
      if (!this.warned) console.error('Сервер требует вход: заполните SERVER_PASSWORD в .env и перезапустите бота.');
      this.warned = true;
      return;
    }
    if (/\s/.test(password)) return; // пароль должен быть одним аргументом команды
    if (register && !this.registered) {
      this.registered = true;
      this.cmd(`/register ${password} ${password}`);
    } else if (login && !register && this.loginTries < 3) {
      this.loginTries++;
      this.cmd(`/login ${password}`);
    }
  }
}
