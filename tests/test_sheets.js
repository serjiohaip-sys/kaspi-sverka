// Проверка скрипта Google Таблицы (integrations/google-sheets/Code.gs) на эмуляции SpreadsheetApp.
// node tests/test_sheets.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const S = require('../app/engine.js');

let pass = 0, fail = 0;
const ok = (c, n, info) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (info !== undefined ? '  → ' + JSON.stringify(info) : '')); } };

// ---- эмуляция таблицы ----
function makeSheet(name, values) {
  const sh = {
    name, values: values.map(r => r.slice()),
    getName: () => name,
    getDataRange: () => ({ getValues: () => { const w = Math.max(1, ...sh.values.map(r => r.length)); return sh.values.map(r => { const x = r.slice(); while (x.length < w) x.push(''); return x; }); } }),
    getRange: (r, c) => ({
      setValue: v => { while (sh.values.length < r) sh.values.push([]); const row = sh.values[r - 1]; while (row.length < c) row.push(''); row[c - 1] = v; },
      setNumberFormat: () => {},
      setValues: rows => rows.forEach((rr, i) => rr.forEach((v, j) => { while (sh.values.length < r + i) sh.values.push([]); const row = sh.values[r - 1 + i]; while (row.length < c + j) row.push(''); row[c - 1 + j] = v; })),
    }),
    getLastRow: () => sh.values.filter(r => r.some(v => v !== '')).length,
    appendRow: r => sh.values.push(r.slice()),
  };
  return sh;
}
function load(values) {
  const sheets = [makeSheet('Счета', values)];
  const props = { TOKEN: 'secret-123' };
  const ss = {
    getSheets: () => sheets, getSheetByName: n => sheets.find(s => s.name === n) || null,
    insertSheet: n => { const s = makeSheet(n, []); sheets.push(s); return s; }, getSpreadsheetTimeZone: () => 'Asia/Almaty',
  };
  const ctx = {
    SpreadsheetApp: { getActiveSpreadsheet: () => ss },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: t => ({ setMimeType: () => ({ text: t }) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { formatDate: d => d.toISOString().slice(8, 10) + '.' + d.toISOString().slice(5, 7) + '.' + d.toISOString().slice(0, 4) },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'integrations', 'google-sheets', 'Code.gs'), 'utf8'), ctx);
  const get = token => JSON.parse(ctx.doGet({ parameter: { token } }).text);
  const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).text);
  return { sheets, get, post };
}

(async () => {
  const D = path.join(__dirname, '..', 'samples');
  const SET = { ownBIN: '990000000001', today: '2026-12-14' };
  // реестр как в Google Таблице: заголовок во 2-й строке, колонка «Статус» уже есть; один счёт человек отметил вручную
  const csv = S.parseCSV(fs.readFileSync(path.join(D, 'reestr_schetov.csv'), 'utf8'));
  const values = [['Реестр счетов QrPay'], csv[0].concat(['Статус'])].concat(csv.slice(1).map(r => r.concat([''])));
  const manualRow = values.findIndex(r => r[1] === 'QP-470'); // например, оплата наличными
  values[manualRow][8] = 'Оплачен';
  const G = load(values);

  console.log('Чтение реестра');
  ok(G.get('wrong').ok === false, 'без верного TOKEN доступ закрыт');
  const g1 = G.get('secret-123');
  ok(g1.ok && g1.values.length === 112, 'GET отдаёт всю таблицу', g1.values && g1.values.length);
  const inv = S.invoicesFromRows(g1.values).invoices;
  const q470 = inv.find(x => x.number === 'QP-470');
  ok(inv.length === 110 && q470.paidBefore === q470.amount, 'счёт, отмеченный человеком «Оплачен», считается оплаченным вне выписки', q470);

  console.log('Запись статусов');
  const pays = (await S.parseFile('v.txt', fs.readFileSync(path.join(D, 'vypiski', 'vypiska_kaspi_1c.txt')), SET)).payments;
  const res = S.reconcile({ invoices: inv, payments: pays, settings: SET });
  const j = S.journalDiff({}, res, '2026-12-14T09:00:00', 'автоматически');
  const p1 = G.post({ token: 'secret-123', updates: S.registryUpdates(res), journal: j.events });
  ok(p1.ok && p1.addedColumns === 5, 'недостающие колонки добавлены (статус уже был)', p1);
  const sh = G.sheets[0].values, head = sh[1];
  const col = t => head.indexOf(t), row = no => sh.find(r => r[1] === no);
  ok(row('QP-401')[col('Статус')] === 'Оплачен' && row('QP-401')[col('Дата оплаты')] === '06.09.2026' && row('QP-401')[col('Как сопоставлено')] === 'автоматически', 'оплаченный счёт: статус, дата, способ', row('QP-401'));
  const unpaid = res.invoices.find(x => x.status === 'open' && x.number !== 'QP-470');
  ok(row(unpaid.number)[col('Статус')] === '', 'неоплаченный счёт не заполняется лишним');
  ok(row('QP-470')[col('Статус')] === 'Оплачен' && (row('QP-470')[col('Как сопоставлено')] || '') === '', 'ручная отметка человека не перезаписана', row('QP-470'));
  ok(p1.journal === j.events.length && G.sheets.find(s => s.name === 'Журнал оплат').values.length === j.events.length + 1, 'журнал дописан на отдельный лист', p1.journal);

  console.log('Повторный прогон');
  const p2 = G.post({ token: 'secret-123', updates: S.registryUpdates(res), journal: [] });
  ok(p2.updated === 0, 'без изменений — ни одной записи', p2);
  const inv2 = S.invoicesFromRows(G.get('secret-123').values).invoices;
  const res2 = S.reconcile({ invoices: inv2, payments: pays, settings: SET });
  ok(JSON.stringify(res2.summary) === JSON.stringify(res.summary), 'записанные сервисом колонки при чтении не задваивают оплату', [res.summary.paid, res2.summary.paid]);
  ok(S.journalDiff(j.marks, res2, 'x', 'автоматически').events.length === 0, 'журнал не дублирует события');

  console.log(`\nИтого: ${pass} пройдено, ${fail} не пройдено`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
