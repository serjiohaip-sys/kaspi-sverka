#!/usr/bin/env node
/*
 * Автоматический режим сверки (без браузера). Подробно: docs/API.md, docs/DEPLOY.md.
 *
 *   node cli/reconcile.js --config companies/acme/config.json [--watch] [--digest]
 *   node cli/reconcile.js --invoices реестр.xlsx --inbox ./inbox --out ./out [--own-bin БИН] [--watch] [--digest]
 *
 * Источник счетов: файл (--invoices) или Google Таблица (--sheet-url + токен, см. integrations/google-sheets).
 * Каждый прогон:
 *   1) читает новые выписки из папки --inbox (1С .txt / Excel / CSV), повторные платежи отбрасывает;
 *   2) сопоставляет платежи со счетами, учитывает решения бухгалтера (out/state.json; решения из веб-интерфейса —
 *      файл «Сохранить копию данных» .json, положенный в inbox);
 *   3) пишет статусы в реестр: в Google Таблицу и/или out/reestr_so_statusami.csv;
 *   4) дописывает журнал всех автоматических и ручных отметок (out/journal.csv и лист «Журнал оплат»);
 *   5) шлёт на webhook новые спорные платежи; с --digest — сводку за день (webhook и Telegram).
 * Секреты (токен таблицы, токен Telegram) лучше задавать переменными окружения, их имена — в config.json.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const S = require('../app/engine.js');

function args(argv) {
  const a = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--watch' || k === '--digest') a[k.slice(2)] = true;
    else if (k.startsWith('--')) a[k.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return a;
}
const A = args(process.argv);
let C = {};
if (A.config) {
  const cfgPath = path.resolve(A.config);
  C = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const base = path.dirname(cfgPath);
  for (const k of ['invoices', 'inbox', 'out']) if (C[k]) C[k] = path.resolve(base, C[k]);
}
const secret = (obj, key) => obj && (obj[key + 'Env'] ? process.env[obj[key + 'Env']] : obj[key]);
const O = {
  name: A.name || C.name || '',
  invoices: A.invoices || C.invoices,
  sheetUrl: A.sheetUrl || (C.sheet && C.sheet.url),
  sheetToken: A.sheetToken || process.env.SHEET_TOKEN || secret(C.sheet, 'token'),
  inbox: A.inbox || C.inbox,
  out: path.resolve(A.out || C.out || './out'),
  ownBIN: A.ownBin || C.ownBIN,
  webhook: A.webhook || C.webhook,
  tgToken: A.telegramToken || process.env.TELEGRAM_BOT_TOKEN || secret(C.telegram, 'token'),
  tgChat: A.telegramChat || process.env.TELEGRAM_CHAT_ID || (C.telegram && C.telegram.chat),
  today: A.today || C.today,
  day: A.day,
  settings: C.settings || {},
};
if ((!O.invoices && !O.sheetUrl) || !O.inbox) {
  console.log('Использование: node cli/reconcile.js --config <config.json> | --invoices <реестр> --inbox <папка выписок> [--sheet-url URL --sheet-token T] [--out ./out] [--own-bin БИН] [--webhook URL] [--telegram-token T --telegram-chat ID] [--watch] [--digest] [--day ГГГГ-ММ-ДД]');
  process.exit(2);
}
fs.mkdirSync(O.out, { recursive: true });
const inflateRaw = async b => new Uint8Array(zlib.inflateRawSync(b));
const statePath = path.join(O.out, 'state.json');
const tag = O.name ? `[${O.name}] ` : '';
const log = (...m) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), tag + m.join(' '));
const nowLocal = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19); };

function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (e) { return { payments: [], decisions: {}, aliases: {}, settings: {}, files: [], marks: {} }; }
}
function writeAtomic(file, data) { const tmp = file + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); }
async function postJSON(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (e) { /* не JSON */ }
  return { status: r.status, json: j, text: t };
}

async function readInvoices() {
  if (O.sheetUrl) {
    const u = O.sheetUrl + (O.sheetUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(O.sheetToken || '');
    const r = await fetch(u, { redirect: 'follow' });
    const j = await r.json();
    if (!j.ok) throw new Error('Google Таблица: ' + (j.error || r.status));
    return S.invoicesFromRows(j.values).invoices;
  }
  return (await S.parseFile(O.invoices, fs.readFileSync(O.invoices), { expect: 'invoices', inflateRaw })).invoices;
}

async function sendTelegram(text) {
  if (!O.tgToken || !O.tgChat) return;
  for (let i = 0; i < text.length; i += 3900) { // ограничение Telegram — 4096 символов на сообщение
    const r = await fetch(`https://api.telegram.org/bot${O.tgToken}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: O.tgChat, text: text.slice(i, i + 3900) }) });
    log('Telegram:', r.status);
  }
}

let running = false, again = false;
async function run(withDigest) {
  if (running) { again = true; return; }
  running = true;
  try {
    const st = loadState();
    st.settings = Object.assign({}, S.DEFAULTS, st.settings, O.settings, O.ownBIN ? { ownBIN: O.ownBIN } : {}, O.today ? { today: O.today } : {});
    const invoices = await readInvoices();
    st.files = st.files || [];
    const seenFiles = new Set(st.files.map(f => f.name + '|' + f.size + '|' + f.mtime));
    const have = new Set(st.payments.map(p => p.id));
    let newPays = 0;
    for (const name of fs.readdirSync(O.inbox).filter(n => /\.(txt|csv|xlsx)$/i.test(n)).sort()) {
      const full = path.join(O.inbox, name); const stt = fs.statSync(full);
      const sig = name + '|' + stt.size + '|' + stt.mtimeMs;
      if (seenFiles.has(sig)) continue;
      try {
        const r = await S.parseFile(name, fs.readFileSync(full), { ownBIN: st.settings.ownBIN, inflateRaw, expect: 'payments' });
        let added = 0;
        for (const p of r.payments) { p.id = S.paymentId(p); if (!have.has(p.id)) { st.payments.push(p); have.add(p.id); added++; } }
        if (r.header && r.header.ownBIN && !st.settings.ownBIN) st.settings.ownBIN = r.header.ownBIN;
        st.files.push({ name, size: stt.size, mtime: stt.mtimeMs, n: r.payments.length, added, at: new Date().toISOString() });
        newPays += added; log(`${name}: ${r.format}, поступлений ${r.payments.length}, новых ${added}`);
      } catch (e) { log(`${name}: не удалось разобрать — ${e.message}`); }
    }
    // решения бухгалтера из веб-интерфейса: файл «Сохранить копию данных» (.json), положенный в inbox
    for (const name of fs.readdirSync(O.inbox).filter(n => /\.json$/i.test(n)).sort()) {
      const full = path.join(O.inbox, name); const stt = fs.statSync(full);
      const sig = name + '|' + stt.size + '|' + stt.mtimeMs;
      if (seenFiles.has(sig)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!j || typeof j.decisions !== 'object') throw new Error('нет решений бухгалтера');
        st.decisions = st.decisions || {}; st.aliases = Object.assign(st.aliases || {}, j.aliases || {});
        let n = 0;
        for (const [id, dcs] of Object.entries(j.decisions)) {
          const cur = st.decisions[id];
          if (!cur || String(dcs.at || '') >= String(cur.at || '')) { st.decisions[id] = dcs; n++; }
        }
        // платежи, загруженные только в браузере, тоже переносим
        const extra = (j.payments || []).filter(p => p && p.id && !have.has(p.id));
        for (const p of extra) { st.payments.push(p); have.add(p.id); }
        st.files.push({ name, size: stt.size, mtime: stt.mtimeMs, n, added: extra.length, at: new Date().toISOString() });
        newPays += extra.length; log(`${name}: решений бухгалтера ${n}, новых поступлений ${extra.length}`);
      } catch (e) { log(`${name}: не удалось прочитать — ${e.message}`); }
    }
    const prevReview = new Set(st.lastReview || []);
    const res = S.reconcile({ invoices, payments: st.payments, decisions: st.decisions, aliases: st.aliases, settings: st.settings });
    const review = res.payments.filter(r => r.status === 'review');
    st.lastReview = review.map(r => r.payment.id);

    // журнал: что изменилось с прошлого прогона
    const jd = S.journalDiff(st.marks || {}, res, nowLocal(), 'автоматически');
    st.marks = jd.marks;
    const jPath = path.join(O.out, 'journal.csv');
    if (jd.events.length) {
      const rows = S.journalRows(jd.events);
      if (fs.existsSync(jPath)) fs.appendFileSync(jPath, '\r\n' + S.toCSV(rows.slice(1)).replace(/^﻿/, ''));
      else fs.writeFileSync(jPath, S.toCSV(rows));
    }

    writeAtomic(statePath, JSON.stringify(st, null, 1));
    writeAtomic(path.join(O.out, 'reestr_so_statusami.csv'), S.toCSV(S.registryRows(res)));
    const pr = S.paymentRows(res);
    writeAtomic(path.join(O.out, 'postupleniya.csv'), S.toCSV(pr));
    writeAtomic(path.join(O.out, 'na_proverku.csv'), S.toCSV([pr[0]].concat(pr.slice(1).filter((_, i) => res.payments[i].status === 'review'))));
    writeAtomic(path.join(O.out, 'debitorka.csv'), S.toCSV([['Клиент', 'БИН/ИИН', 'Открытых счетов', 'Долг', 'Просрочено', 'Макс. просрочка, дн.']].concat(res.clients.map(c => [c.clientName, c.clientBIN, c.count, String(c.debt).replace('.', ','), String(c.overdue).replace('.', ','), c.maxOverdue]))));
    writeAtomic(path.join(O.out, 'result.json'), JSON.stringify(res, null, 1));
    const s = res.summary;
    log(`итог: поступлений ${s.payments}, автоматически ${s.auto} (${Math.round(s.autoRate * 100)}%), на проверке ${s.review}, счетов оплачено ${s.paid}/${s.invoices}, дебиторка ${s.receivable.toLocaleString('ru-RU')} ₸; событий в журнале +${jd.events.length}`);

    // запись в Google Таблицу
    if (O.sheetUrl) {
      try {
        const r = await postJSON(O.sheetUrl, { token: O.sheetToken, updates: S.registryUpdates(res), journal: jd.events });
        if (r.json && r.json.ok) log(`Google Таблица: обновлено строк ${r.json.updated}, добавлено колонок ${r.json.addedColumns}, записей в журнал ${r.json.journal}${r.json.skippedManual ? `, ручных отметок не тронуто ${r.json.skippedManual}` : ''}`);
        else log('Google Таблица: ошибка записи —', r.json ? r.json.error : r.status);
      } catch (e) { log('Google Таблица недоступна:', e.message); }
    }

    // уведомления
    const fresh = review.filter(r => !prevReview.has(r.payment.id));
    const dg = withDigest ? S.digest(res, O.day || s.today) : null;
    if (dg) { writeAtomic(path.join(O.out, `svodka_${dg.day}.txt`), dg.text); console.log('\n' + dg.text + '\n'); await sendTelegram((O.name ? O.name + '\n' : '') + dg.text); }
    if (O.webhook && (newPays || fresh.length || dg)) {
      const body = { type: dg ? 'digest' : 'update', company: O.name, summary: s, newPayments: newPays,
        newReview: fresh.map(r => ({ date: r.payment.date, docNo: r.payment.docNo, amount: r.payment.amount, payer: r.payment.payerName, payerBIN: r.payment.payerBIN, purpose: r.payment.purpose, reason: r.ruleText, proposal: r.plan })),
        digest: dg || undefined };
      try { const r = await postJSON(O.webhook, body); log('webhook:', r.status); } catch (e) { log('webhook не доставлен:', e.message); }
    }
  } catch (e) { log('ошибка:', e.message); process.exitCode = 1; }
  running = false;
  if (again) { again = false; run(false); }
}

run(!!A.digest).then(() => {
  if (!A.watch) return;
  log(`слежу за папкой ${O.inbox}`);
  let t = null;
  const kick = () => { clearTimeout(t); t = setTimeout(() => run(false), 1500); };
  fs.watch(O.inbox, kick);
  if (O.invoices) fs.watchFile(O.invoices, { interval: 5000 }, kick);
  if (O.sheetUrl) setInterval(kick, 15 * 60 * 1000); // таблицу перечитываем раз в 15 минут
});
