'use strict';
/*
 * Симуляция: три «телефона» с разной задержкой сети, джиттером и сбитыми часами.
 * Проверяем, что побеждает тот, кто реально нажал раньше, а не тот, у кого быстрее сеть.
 *   node test/sim.js
 */
const assert = require('assert');
const { performance } = require('perf_hooks');
const WebSocket = require('ws');
const { createApp } = require('../server');

const now = () => performance.timeOrigin + performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeClient(port, { role = 'player', teamId, key, delay = 10, jitter = 0, skew = 0 }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const local = () => now() + skew; // часы телефона сбиты на skew
  const d = () => delay + Math.random() * jitter;
  const samples = [];
  let offset = 0, rtt = 0;
  const c = { state: null, events: [], ws };
  c.send = (obj) => setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify(obj)), d());
  c.serverNow = () => local() + offset;
  ws.on('message', (raw) => setTimeout(() => {
    const m = JSON.parse(raw);
    if (m.type === 'pong') {
      const t1 = local();
      samples.push({ r: t1 - m.t0, off: m.ts - (m.t0 + t1) / 2 });
      if (samples.length > 15) samples.shift();
      const best = samples.reduce((a, b) => (b.r < a.r ? b : a));
      offset = best.off; rtt = best.r;
    } else if (m.type === 'you') c.id = m.id;
    else if (m.type === 'state') {
      // из-за джиттера сообщения в симуляции могут прийти не по порядку — старое состояние не принимаем
      if (!c.state || m.seq > c.state.seq) c.state = m;
    }
    else if (m.type === 'event') c.events.push(m);
  }, d()));
  c.ready = new Promise((res) => ws.on('open', () => {
    c.send({ type: 'hello', role, teamId, key });
    c.pinger = setInterval(() => c.send({ type: 'ping', t0: local() }), 100);
    res();
  }));
  // нажать через reactionMs после того, как кнопка «загорелась» у этого телефона
  c.pressAfterUnlock = async (reactionMs) => {
    const t0 = Date.now();
    // жать можно, пока кнопки открыты или сервер ещё собирает нажатия (как на настоящем телефоне);
    // armAt должен быть новым — не нажимаем дважды в одном открытии
    const ok = () => c.state && (c.state.phase === 'armed' || c.state.phase === 'judging') && c.state.armAt !== c.lastArmAt;
    while (!ok()) {
      if (Date.now() - t0 > 5000) throw new Error(`телефон ${teamId} не дождался открытия кнопок, phase=${c.state && c.state.phase}`);
      await sleep(1);
    }
    c.lastArmAt = c.state.armAt;
    const wait = c.state.armAt - c.serverNow();
    await sleep(Math.max(0, wait) + reactionMs);
    c.send({ type: 'press', est: c.serverNow(), rtt });
  };
  c.early = () => c.send({ type: 'early', est: c.serverNow() });
  c.close = () => { clearInterval(c.pinger); ws.close(); };
  return c;
}

async function waitFor(c, pred, timeout = 4000) {
  const t = Date.now();
  while (!(c.state && pred(c.state))) {
    if (Date.now() - t > timeout) throw new Error('timeout, state=' + JSON.stringify(c.state && { phase: c.state.phase, presses: c.state.presses }));
    await sleep(5);
  }
  return c.state;
}

(async () => {
  const app = createApp({ port: 0, hostKey: 'test', dataFile: null, quiet: true, armDelayMs: 600, judgeWindowMs: 500 });
  const port = await app.listen();

  const host = makeClient(port, { role: 'host', key: 'test', delay: 1 });
  // A: плохая сеть (300 мс в одну сторону, джиттер 80) и часы спешат на 5 с
  const A = makeClient(port, { teamId: 't1', delay: 300, jitter: 80, skew: 5000 });
  // B: отличная сеть, часы отстают на 3 с
  const B = makeClient(port, { teamId: 't2', delay: 5, jitter: 5, skew: -3000 });
  // C: средняя сеть
  const C = makeClient(port, { teamId: 't3', delay: 60, jitter: 40, skew: 1234 });
  await Promise.all([host.ready, A.ready, B.ready, C.ready]);
  await sleep(2500); // даём синхронизироваться
  const name = (id) => host.state.teams.find((t) => t.id === id).name;
  let failed = 0;
  const check = (title, fn) => { try { fn(); console.log('  ✓', title); } catch (e) { failed++; console.log('  ✗', title, '\n   ', e.message); } };

  // --- 1. медленная сеть, но нажал раньше — должен победить
  console.log('Сценарий 1: A (пинг ~600 мс) жмёт через 80 мс, B (пинг ~10 мс) через 150 мс, C через 200 мс');
  host.send({ type: 'arm' });
  await Promise.all([A.pressAfterUnlock(80), B.pressAfterUnlock(150), C.pressAfterUnlock(200)]);
  let s = await waitFor(host, (s) => s.phase === 'answering');
  console.log('   порядок:', s.presses.map((p) => `${name(p.teamId)} ${p.reaction}мс`).join(', '));
  check('первой отвечает A', () => assert.strictEqual(s.winner, 't1'));
  check('порядок A, B, C', () => assert.deepStrictEqual(s.presses.map((p) => p.teamId), ['t1', 't2', 't3']));
  check('реакции измерены с точностью ±40 мс', () => {
    const exp = { t1: 80, t2: 150, t3: 200 };
    for (const p of s.presses) assert.ok(Math.abs(p.reaction - exp[p.teamId]) < 40, `${p.teamId}: ${p.reaction} vs ${exp[p.teamId]}`);
  });

  // --- 2. неверный ответ: A исключена, кнопки открываются для остальных
  console.log('Сценарий 2: A ответила неверно → жмут B и C');
  host.send({ type: 'wrong' });
  await waitFor(host, (s) => s.phase === 'armed' && s.excluded.includes('t1'));
  await Promise.all([B.pressAfterUnlock(300), C.pressAfterUnlock(100), A.pressAfterUnlock(10)]);
  s = await waitFor(host, (s) => s.phase === 'answering');
  check('A не может жать после ошибки', () => assert.ok(!s.presses.some((p) => p.teamId === 't1')));
  check('отвечает C', () => assert.strictEqual(s.winner, 't3'));
  check('A получила минус', () => assert.strictEqual(s.teams.find((t) => t.id === 't1').score, -100));
  host.send({ type: 'correct' });
  s = await waitFor(host, (s) => s.phase === 'idle' && s.excluded.length === 0);
  check('C получила плюс', () => assert.strictEqual(s.teams.find((t) => t.id === 't3').score, 100));

  // --- 3. фальстарт
  console.log('Сценарий 3: B жмёт до открытия кнопок → штраф 2 с');
  B.early();
  s = await waitFor(host, (s) => !!s.penalties.t2);
  check('B получила штраф', () => assert.ok(s.penalties.t2));
  host.send({ type: 'arm' });
  await Promise.all([B.pressAfterUnlock(20), C.pressAfterUnlock(250)]);
  s = await waitFor(host, (s) => s.phase === 'answering');
  check('нажатие B во время штрафа не засчитано', () => assert.strictEqual(s.winner, 't3'));

  // --- 4. повтор сценария 1 много раз со случайным джиттером
  console.log('Сценарий 4: 15 раундов, разница реакций 25 мс, сеть A хуже на ~600 мс');
  host.send({ type: 'reset' });
  await waitFor(host, (s) => s.phase === 'idle' && !s.penalties.t2);
  await sleep(2100);
  let wins = 0;
  for (let i = 0; i < 15; i++) {
    host.send({ type: 'reset' });
    await waitFor(host, (s) => s.phase === 'idle');
    host.send({ type: 'arm' });
    await Promise.all([A.pressAfterUnlock(100), B.pressAfterUnlock(125)]);
    s = await waitFor(host, (s) => s.phase === 'answering');
    if (s.winner === 't1') wins++;
    if (process.env.DEBUG) console.log('    раунд', i + 1, s.presses.map((p) => `${p.teamId}:${p.reaction}`).join(' '));
  }
  // при джиттере до 80 мс погрешность синхронизации ~10–20 мс, так что при разнице 25 мс редкий промах допустим
  check(`A побеждает почти всегда (${wins}/15)`, () => assert.ok(wins >= 14));

  // --- 5. «кнопка у одного»: засчитывается только телефон-держатель
  console.log('Сценарий 5: кнопка у одного — в команде A два телефона');
  const A2 = makeClient(port, { teamId: 't1', delay: 20, skew: 777 });
  await A2.ready;
  await sleep(1500);
  host.send({ type: 'reset' });
  await waitFor(host, (s) => s.phase === 'idle' && (s.online.t1 || 0) === 2);
  host.send({ type: 'oneHolder' });
  s = await waitFor(host, (s) => s.oneMode && s.holders.t1);
  const holder = s.holders.t1 === A.id ? A : A2;
  const other = holder === A ? A2 : A;
  check('у каждой команды выбран держатель', () => assert.ok(s.holders.t1 && s.holders.t2 && s.holders.t3));
  host.send({ type: 'arm' });
  // не-держатель жмёт раньше всех, держатель — позже B
  await Promise.all([other.pressAfterUnlock(30), B.pressAfterUnlock(120), holder.pressAfterUnlock(250)]);
  s = await waitFor(host, (s) => s.phase === 'answering');
  check('нажатие не-держателя не засчитано, первой B', () => assert.strictEqual(s.winner, 't2'));
  const pA = s.presses.find((p) => p.teamId === 't1');
  check('у A засчитано нажатие держателя (~250 мс)', () => assert.ok(pA && Math.abs(pA.reaction - 250) < 40, JSON.stringify(pA)));
  A2.close();
  await sleep(300);
  host.send({ type: 'reset' });
  s = await waitFor(host, (s) => s.phase === 'idle' && !s.oneMode);
  check('новый вопрос выключает режим', () => assert.ok(!s.oneMode));

  // --- 6. прикол выбирается ведущим и одинаков для всех
  console.log('Сценарий 6: прикол «двойной свайп» на следующее открытие');
  host.send({ type: 'nextGimmick', value: 'swipe2' });
  await waitFor(host, (s) => s.nextGimmick === 'swipe2');
  host.send({ type: 'arm' });
  s = await waitFor(host, (s) => s.phase === 'armed' && s.gimmick);
  await waitFor(B, (st) => st.phase === 'armed' && st.gimmick);
  check('выпал двойной свайп с двумя направлениями', () => assert.ok(s.gimmick.type === 'swipe2' && s.gimmick.dirs.length === 2));
  check('после использования снова «без прикола»', () => assert.strictEqual(s.nextGimmick, 'none'));
  check('у телефона тот же прикол', () => assert.deepStrictEqual(B.state.gimmick, s.gimmick));

  // --- 7. капчи и вероятности
  console.log('Сценарий 7: капчи; приколы только по выбору ведущего');
  // новый вопрос + (опционально) прикол + открыть кнопки; ждём именно свежее состояние
  async function freshArm(next) {
    const q = host.state.question;
    host.send({ type: 'reset' });
    if (next) host.send({ type: 'nextGimmick', value: next });
    host.send({ type: 'arm' });
    return waitFor(host, (s) => s.question > q && s.phase === 'armed');
  }
  s = await freshArm('sad');
  check('«самый грустный»: 6 смайлов, правильный — самый грустный из них', () => {
    const L = ['😀', '🙂', '😐', '😕', '🙁', '😟', '😔', '😞', '😢', '😭'];
    const g = s.gimmick;
    assert.strictEqual(g.type, 'sad');
    assert.strictEqual(g.emojis.length, 6);
    const best = Math.max(...g.emojis.map((e) => L.indexOf(e)));
    assert.strictEqual(L.indexOf(g.emojis[g.answer]), best);
  });
  for (const [type, n] of [['odd5', 5], ['odd10', 10]]) {
    s = await freshArm(type);
    check(`«найди лишний» ${n}×${n}: пара 🙂/🙃 или 🐱/🐶`, () => {
      const g = s.gimmick;
      assert.ok(g.type === type && g.n === n && g.idx === undefined);
      assert.ok([['🙂', '🙃'], ['🐱', '🐶']].some((p) => p.includes(g.base) && p.includes(g.odd) && g.base !== g.odd));
    });
  }
  let any = 0;
  for (let i = 0; i < 15; i++) { s = await freshArm(); if (s.gimmick) any++; }
  check('без выбора ведущего приколов не бывает (15 открытий)', () => assert.strictEqual(any, 0));
  s = await freshArm('any');
  check('«случайный прикол» срабатывает', () => assert.ok(s.gimmick));
  s = await freshArm('anyCaptcha');
  check('«любая капча» даёт капчу', () => assert.ok(['sad', 'odd5', 'odd10'].includes(s.gimmick.type)));

  // --- 8. команды и значки
  console.log('Сценарий 8: 4 команды, значки, добавление и удаление команд');
  host.send({ type: 'reset' });
  s = await waitFor(host, (s) => s.phase === 'idle');
  check('по умолчанию 4 команды со значками', () => assert.ok(s.teams.length === 4 && s.teams.every((t) => t.emoji)));
  const D = makeClient(port, { teamId: 't4', delay: 5 });
  await D.ready;
  await sleep(200);
  D.send({ type: 'setEmoji', emoji: '🦖' });
  s = await waitFor(host, (s) => s.teams.find((t) => t.id === 't4').emoji === '🦖');
  check('игрок меняет значок своей команды', () => assert.ok(s));
  const before = JSON.stringify(s.teams.map((t) => t.emoji));
  D.send({ type: 'setEmoji', emoji: s.teams[0].emoji }); // занят командой 1
  D.send({ type: 'setEmoji', emoji: '<b>x</b>' });       // не из списка
  await waitFor(D, (st) => D.events.some((e) => e.name === 'emojiTaken'));
  await sleep(200);
  check('чужой и левый значок не ставятся', () => assert.strictEqual(JSON.stringify(host.state.teams.map((t) => t.emoji)), before));
  host.send({ type: 'teamEmoji', teamId: 't1', emoji: '👑' });
  s = await waitFor(host, (s) => s.teams[0].emoji === '👑');
  check('ведущий меняет значок любой команды', () => assert.ok(s));
  host.send({ type: 'addTeam' });
  s = await waitFor(host, (s) => s.teams.length === 5);
  const t5 = s.teams[4];
  check('добавлена 5-я команда с уникальными цветом и значком', () => {
    assert.strictEqual(new Set(s.teams.map((t) => t.emoji)).size, 5);
    assert.strictEqual(new Set(s.teams.map((t) => t.color)).size, 5);
  });
  host.send({ type: 'renameTeam', teamId: t5.id, name: '  Котики  ' });
  s = await waitFor(host, (s) => s.teams[4].name === 'Котики');
  check('переименование', () => assert.ok(s));
  host.send({ type: 'removeTeam', teamId: 't4' });
  s = await waitFor(host, (s) => s.teams.length === 4 && !s.teams.some((t) => t.id === 't4'));
  check('удаление команды: игроки этой команды отвязаны', () => assert.ok(!s.online.t4));
  D.close();

  // --- 9. цена вопроса
  console.log('Сценарий 9: цена вопроса меняется без сброса раунда');
  host.send({ type: 'reset' });
  await waitFor(host, (s) => s.phase === 'idle');
  host.send({ type: 'arm' });
  await waitFor(host, (s) => s.phase === 'armed');
  const scoreB = host.state.teams.find((t) => t.id === 't2').score;
  host.send({ type: 'setCost', cost: 400 });
  s = await waitFor(host, (s) => s.cost === 400);
  check('смена цены не сбрасывает открытые кнопки', () => assert.strictEqual(s.phase, 'armed'));
  await B.pressAfterUnlock(50);
  await waitFor(host, (s) => s.phase === 'answering');
  host.send({ type: 'correct' });
  s = await waitFor(host, (s) => s.phase === 'idle');
  check('«верно» начисляет новую цену (+400)', () => assert.strictEqual(s.teams.find((t) => t.id === 't2').score, scoreB + 400));
  host.send({ type: 'setCost', cost: 750 });
  s = await waitFor(host, (s) => s.cost === 750);
  check('своя сумма (750)', () => assert.ok(s));
  host.send({ type: 'setCost', cost: -5 });
  await sleep(200);
  check('отрицательная цена игнорируется', () => assert.strictEqual(host.state.cost, 750));

  [host, A, B, C].forEach((c) => c.close());
  app.close();
  console.log(failed ? `\nПровалено: ${failed}` : '\nВсе проверки пройдены');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
