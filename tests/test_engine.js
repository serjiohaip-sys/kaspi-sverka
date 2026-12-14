// Тесты движка сверки: node tests/test_engine.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const S = require('../app/engine.js');

const D = path.join(__dirname, '..', 'samples');
const inflateRaw = async b => new Uint8Array(zlib.inflateRawSync(b));
let pass = 0, fail = 0;
function ok(cond, name, info) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + (info !== undefined ? '  → ' + JSON.stringify(info) : '')); } }
const SET = { ownBIN: '990000000001', today: '2026-12-14' };
const find = (res, pred) => res.payments.find(pred);

(async () => {
  console.log('Разбор файлов');
  const inv = await S.parseFile('reestr_schetov.csv', fs.readFileSync(path.join(D, 'reestr_schetov.csv')));
  const invX = await S.parseFile('reestr_schetov.xlsx', fs.readFileSync(path.join(D, 'reestr_schetov.xlsx')), { inflateRaw });
  const p1c = await S.parseFile('vypiska_kaspi_1c.txt', fs.readFileSync(path.join(D, 'vypiski', 'vypiska_kaspi_1c.txt')), SET);
  const pcsv = await S.parseFile('vypiska_kaspi.csv', fs.readFileSync(path.join(D, 'vypiski', 'vypiska_kaspi.csv')), SET);
  ok(inv.kind === 'invoices' && inv.invoices.length === 110, 'реестр CSV: 110 счетов', inv.invoices.length);
  ok(inv.invoices[0].number === 'QP-401', 'номер счёта берётся из «Номер счёта», а не из «№»', inv.invoices[0].number);
  ok(invX.kind === 'invoices' && JSON.stringify(invX.invoices) === JSON.stringify(inv.invoices), 'реестр XLSX совпадает с CSV (даты Excel, заголовок не в первой строке)');
  ok(p1c.kind === 'payments' && p1c.payments.length === 85 && p1c.skippedOut === 1, 'выписка 1С: 85 поступлений, исходящий пропущен', [p1c.payments.length, p1c.skippedOut]);
  ok(pcsv.payments.length === 85 && pcsv.skippedOut === 1, 'выписка CSV: шапка, итоги и дебет пропущены', [pcsv.payments.length, pcsv.skippedOut]);

  // кодировка Windows-1251 (так 1С обычно сохраняет файл обмена)
  const cp = s => Uint8Array.from([...s].map(ch => { const c = ch.charCodeAt(0); if (c < 128) return c; if (c >= 0x410 && c <= 0x44F) return c - 0x410 + 0xC0; if (ch === 'Ё') return 0xA8; if (ch === 'ё') return 0xB8; if (ch === '№') return 0xB9; return 63; }));
  const txt1251 = fs.readFileSync(path.join(D, 'vypiski', 'vypiska_kaspi_1c.txt'), 'utf8').replace(/[«»]/g, '"').replace(/[^\x00-\x7FЁА-яё№]/g, '?');
  const p1251 = await S.parseFile('v.txt', cp(txt1251), SET);
  ok(p1251.payments.length === 85 && /Оплата/.test(p1251.payments[0].purpose), 'выписка 1С в Windows-1251 читается');

  console.log('Суммы и даты');
  ok(S.parseAmount('1 234 567,89') === 1234567.89 && S.parseAmount('1,234,567.89') === 1234567.89 && S.parseAmount('49000') === 49000 && S.parseAmount('25 000,00 ₸') === 25000, 'форматы сумм');
  ok(S.parseDate('05.11.2026') === '2026-11-05' && S.parseDate(46331) === '2026-11-05' && S.parseDate('2026-11-05T00:00') === '2026-11-05', 'форматы дат, включая серийные даты Excel');

  console.log('Сверка демо-данных');
  const res = S.reconcile({ invoices: inv.invoices, payments: p1c.payments, settings: SET });
  const resCsv = S.reconcile({ invoices: inv.invoices, payments: pcsv.payments, settings: SET });
  ok(JSON.stringify(res.summary) === JSON.stringify(resCsv.summary), 'выписка 1С и CSV дают одинаковый результат');
  ok(res.summary.autoRate >= 0.9, 'не менее 90% поступлений сопоставлены автоматически', res.summary.autoRate);
  ok(res.payments.filter(r => r.status === 'auto').every(r => r.confidence >= 0.85), 'автоматически — только при уверенности ≥ 85%');
  const sumAlloc = res.invoices.reduce((a, x) => a + x.paid, 0) + res.advances.reduce((a, x) => a + x.amount, 0);
  const sumIn = res.payments.filter(r => r.status === 'auto').reduce((a, r) => a + r.payment.amount, 0);
  ok(Math.abs(sumAlloc - sumIn) < 0.01, 'баланс: разнесено + авансы = сумма принятых поступлений', [sumAlloc, sumIn]);
  ok(res.invoices.every(x => x.paid <= x.amount + 1), 'ни один счёт не переплачен автоматически');

  const r = pred => find(res, pred);
  ok(r(x => x.payment.purpose.startsWith('Частичная')).rule === 'REF_PARTIAL' && r(x => x.payment.purpose.startsWith('Доплата')).rule === 'REF_EXACT', 'оплата частями: аванс + доплата закрывают счёт');
  const navat = res.invoices.find(x => x.number === 'QP-456');
  ok(navat.status === 'paid' && navat.allocs.length === 2 && navat.paidDate === '2026-11-20', 'дата оплаты — дата последнего платежа', navat);
  ok(r(x => x.payment.purpose.includes('ноябрь-декабрь')).rule === 'SUBSET_FIFO', 'один платёж без номеров за несколько счетов');
  const multi = r(x => /по счетам №QP-\d+, №QP-\d+/.test(x.payment.purpose));
  ok(multi && multi.rule === 'REF_EXACT' && multi.plan.length >= 2, 'один платёж с перечнем номеров', multi && multi.rule);
  ok(r(x => x.payment.purpose === 'Оплата за услуги').rule === 'AMT_UNIQUE', 'без номера, но сумма однозначна');
  ok(r(x => !x.payment.payerBIN && x.payment.purpose.startsWith('Оплата счета')).status === 'auto', 'в выписке нет БИН — помогает номер и наименование');
  ok(r(x => x.payment.payerName.includes('Food Group')).rule === 'REF_OTHER_PAYER', 'платит третье лицо — на проверку');
  ok(r(x => x.payment.date === '2026-11-13' && x.payment.payerName.includes('Caspian')).rule === 'REF_ALREADY_PAID', 'двойная оплата — на проверку');
  ok(r(x => x.payment.amount === 30000 && x.payment.purpose.includes('QP-464')).rule === 'REF_OVER', 'переплата — на проверку');
  const erl = r(x => x.payment.payerName.startsWith('Ерланов'));
  ok(erl.rule === 'UNKNOWN_PAYER' && erl.suggest[0] === 'QP-459', 'неизвестный плательщик: первым предложен счёт клиента из назначения', erl.suggest);
  ok(r(x => x.payment.payerBIN === '990000000001').status === 'ignored', 'перевод между своими счетами не трогает счета');

  console.log('Ручные решения и обучение');
  const sh = inv.invoices.find(x => x.clientName.includes('Шашлычный'));
  const shash = Object.assign({}, sh, { number: 'QP-900', date: '2026-12-12', dueDate: '2026-12-20', amount: 79000 });
  const decisions = { [erl.payment.id]: { type: 'allocate', alloc: [{ number: 'QP-459', amount: 79000 }] } };
  const later = Object.assign({}, erl.payment, { id: undefined, date: '2026-12-13', docNo: '9001', purpose: 'оплата QR меню декабрь' });
  const res2 = S.reconcile({ invoices: inv.invoices.concat([shash]), payments: p1c.payments.concat([later]), decisions, aliases: { 'bin:870101300123': shash.clientBIN }, settings: SET });
  ok(find(res2, x => x.payment.id === erl.payment.id).status === 'manual' && res2.invoices.find(x => x.number === 'QP-459').status === 'paid', 'подтверждение бухгалтера закрывает счёт');
  const l2 = find(res2, x => x.payment.docNo === '9001');
  ok(l2.status === 'auto' && l2.plan[0].number === shash.number && l2.payer.via === 'запомненная связь', 'запомненная связь ИИН → клиент: следующий платёж проходит сам', l2 && [l2.rule, l2.status, l2.plan]);

  const res3 = S.reconcile({ invoices: inv.invoices, payments: p1c.payments.concat(p1c.payments), settings: SET });
  ok(res3.summary.payments === res.summary.payments, 'повторная загрузка той же выписки не задваивает платежи');

  console.log('Распознавание номеров');
  const mk = list => list.map(x => Object.assign({ _key: S.normNo(x.number), _tail: String(+x.number.match(/(\d+)\D*$/)[1]) }, x));
  const I = mk([{ number: 'QP-14', clientBIN: '111111111111' }, { number: 'QP-145', clientBIN: '111111111111' }, { number: '77', clientBIN: '222222222222' }]);
  ok(JSON.stringify(S.findRefs('оплата QP-145', I, '').strong) === '["QP-145"]', '«QP-14» не находится внутри «QP-145»');
  ok(S.findRefs('Оплата по сч. № QР 14 от 01.11.2026', I, '111111111111').strong[0] === 'QP-14', 'кириллическая «Р» в номере и пробел');
  ok(S.findRefs('счет 77 от 05.11.2026', I, '111111111111').weak.length === 0, 'короткий номер чужого клиента не берётся');
  ok(S.findRefs('счет 77 от 05.11.2026 на 120 000,00', I, '222222222222').weak[0] === '77', 'короткий номер своего клиента берётся');
  ok(S.findRefs('оплата 05.11.2026 сумма 77,00', I, '222222222222').weak.length === 0, 'даты и суммы не принимаются за номера');

  console.log('Подбор набора счетов');
  const items = [{ rem: 10000 }, { rem: 25000 }, { rem: 7000 }, { rem: 18000 }];
  const subs = S.subsets(items, 25000, 0).map(s => s.map(x => x.rem).sort((a, b) => a - b).join('+')).sort();
  ok(JSON.stringify(subs) === '["25000","7000+18000"]', 'находит все варианты на сумму', subs);

  console.log(`\nИтого: ${pass} пройдено, ${fail} не пройдено`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
