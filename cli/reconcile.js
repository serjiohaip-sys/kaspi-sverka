#!/usr/bin/env node
/*
 * Автоматический режим сверки (без браузера).
 *
 *   node cli/reconcile.js --invoices реестр.xlsx --inbox ./inbox --out ./out [--own-bin 123456789012] [--watch] [--webhook URL]
 *
 * --inbox   папка, куда попадают выписки Kaspi Business (1С .txt / Excel / CSV): выгрузка из 1С,
 *           правило почты «сохранять вложения из рассылки выписок», сетевая папка бухгалтерии.
 * --out     сюда пишутся: reestr_so_statusami.csv (реестр со статусами оплаты), na_proverku.csv,
 *           postupleniya.csv, debitorka.csv, result.json и state.json (решения, связи, уже учтённые платежи).
 * --watch   следить за папкой и пересчитывать при появлении новых файлов.
 * --webhook POST JSON с итогами и новыми спорными платежами (например, в бот Telegram или в 1С через HTTP-сервис).
 *
 * Решения бухгалтера из веб-интерфейса переносятся через «Сохранить копию данных» → положить файл в --out как state.json
 * (поле decisions и aliases), и наоборот.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const S = require('../app/engine.js');

function args(argv) {
  const a = { watch: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--watch') a.watch = true;
    else if (k.startsWith('--')) a[k.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
  }
  return a;
}
const A = args(process.argv);
if (!A.invoices || !A.inbox) {
  console.log('Использование: node cli/reconcile.js --invoices <реестр.xlsx|csv> --inbox <папка выписок> [--out ./out] [--own-bin БИН] [--watch] [--webhook URL] [--today ГГГГ-ММ-ДД]');
  process.exit(2);
}
const OUT = path.resolve(A.out || './out');
fs.mkdirSync(OUT, { recursive: true });
const inflateRaw = async b => new Uint8Array(zlib.inflateRawSync(b));
const statePath = path.join(OUT, 'state.json');
const log = (...m) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...m);

function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch (e) { return { payments: [], decisions: {}, aliases: {}, settings: {}, files: [] }; }
}
function writeAtomic(file, data) { const tmp = file + '.tmp'; fs.writeFileSync(tmp, data); fs.renameSync(tmp, file); }

let running = false, again = false;
async function run() {
  if (running) { again = true; return; }
  running = true;
  try {
    const st = loadState();
    st.settings = Object.assign({}, S.DEFAULTS, st.settings, A.ownBin ? { ownBIN: A.ownBin } : {}, A.today ? { today: A.today } : {});
    const inv = await S.parseFile(A.invoices, fs.readFileSync(A.invoices), { expect: 'invoices', inflateRaw });
    st.files = st.files || [];
    const seenFiles = new Set(st.files.map(f => f.name + '|' + f.size + '|' + f.mtime));
    const have = new Set(st.payments.map(p => p.id));
    let newPays = 0;
    for (const name of fs.readdirSync(A.inbox).filter(n => /\.(txt|csv|xlsx)$/i.test(n)).sort()) {
      const full = path.join(A.inbox, name); const stt = fs.statSync(full);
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
    const prevReview = new Set((st.lastReview || []));
    const res = S.reconcile({ invoices: inv.invoices, payments: st.payments, decisions: st.decisions, aliases: st.aliases, settings: st.settings });
    const review = res.payments.filter(r => r.status === 'review');
    st.lastReview = review.map(r => r.payment.id);
    writeAtomic(statePath, JSON.stringify(st, null, 1));
    writeAtomic(path.join(OUT, 'reestr_so_statusami.csv'), S.toCSV(S.registryRows(res)));
    writeAtomic(path.join(OUT, 'postupleniya.csv'), S.toCSV(S.paymentRows(res)));
    const rv = S.paymentRows(res); writeAtomic(path.join(OUT, 'na_proverku.csv'), S.toCSV([rv[0]].concat(rv.slice(1).filter((_, i) => res.payments[i].status === 'review'))));
    writeAtomic(path.join(OUT, 'debitorka.csv'), S.toCSV([['Клиент', 'БИН/ИИН', 'Открытых счетов', 'Долг', 'Просрочено', 'Макс. просрочка, дн.']].concat(res.clients.map(c => [c.clientName, c.clientBIN, c.count, c.debt.toFixed(2), c.overdue.toFixed(2), c.maxOverdue]))));
    writeAtomic(path.join(OUT, 'result.json'), JSON.stringify(res, null, 1));
    const s = res.summary;
    log(`итог: поступлений ${s.payments}, автоматически ${s.auto} (${Math.round(s.autoRate * 100)}%), на проверке ${s.review}, счетов оплачено ${s.paid}/${s.invoices}, дебиторка ${s.receivable.toLocaleString('ru-RU')} ₸ (просрочено ${s.overdue.toLocaleString('ru-RU')} ₸)`);
    const fresh = review.filter(r => !prevReview.has(r.payment.id));
    if (A.webhook && (newPays || fresh.length)) {
      const body = { summary: s, newPayments: newPays, newReview: fresh.map(r => ({ date: r.payment.date, docNo: r.payment.docNo, amount: r.payment.amount, payer: r.payment.payerName, payerBIN: r.payment.payerBIN, purpose: r.payment.purpose, reason: r.ruleText, proposal: r.plan })) };
      try { const resp = await fetch(A.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); log('webhook:', resp.status); }
      catch (e) { log('webhook не доставлен:', e.message); }
    }
  } catch (e) { log('ошибка:', e.message); process.exitCode = 1; }
  running = false;
  if (again) { again = false; run(); }
}

run().then(() => {
  if (!A.watch) return;
  log(`слежу за папкой ${path.resolve(A.inbox)} и реестром ${path.resolve(A.invoices)}`);
  let t = null;
  const kick = () => { clearTimeout(t); t = setTimeout(run, 1500); };
  fs.watch(A.inbox, kick);
  fs.watchFile(A.invoices, { interval: 5000 }, kick);
});
