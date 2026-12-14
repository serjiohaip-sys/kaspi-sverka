/**
 * Сверка оплат Kaspi — связь с реестром счетов в Google Таблице.
 *
 * Установка (5 минут, ключи Google API не нужны):
 *   1. В таблице с реестром: Расширения → Apps Script, вставить этот файл целиком, сохранить.
 *   2. Настройки проекта (⚙) → Свойства скрипта → добавить TOKEN = длинный случайный пароль.
 *      Необязательно: SHEET = название листа с реестром (по умолчанию — первый лист).
 *   3. Развернуть → Новое развертывание → тип «Веб-приложение»:
 *      «Выполнять от имени» — Я, «У кого есть доступ» — Все. Скопировать URL веб-приложения.
 *   4. URL и TOKEN указать в сервисе сверки (настройки веб-интерфейса или --sheet-url / --sheet-token).
 *
 * Что делает:
 *   GET  ?token=…            → реестр как таблица значений (даты в формате ДД.ММ.ГГГГ).
 *   POST {token, updates, journal} → проставляет «Статус», «Дата оплаты», «Оплачено», «Остаток»,
 *        «Платежи», «Как сопоставлено» и дописывает события на лист «Журнал оплат».
 * Сервис не трогает строки, где статус «Оплачен» поставлен человеком вручную (пустая колонка «Как сопоставлено»),
 * и никогда не удаляет строки.
 */

var OUT_COLS = [
  { key: 'status', title: 'Статус', re: /^статус( оплаты)?$/i },
  { key: 'paidDate', title: 'Дата оплаты', re: /^дата оплаты$/i },
  { key: 'paid', title: 'Оплачено', re: /^оплачено$/i },
  { key: 'remaining', title: 'Остаток', re: /^остаток( к оплате)?$/i },
  { key: 'payments', title: 'Платежи', re: /^платежи/i },
  { key: 'method', title: 'Как сопоставлено', re: /^как сопоставлено$/i },
];
var NUMBER_RE = /^(№|номер)( счета| счёта| сч\.?)?$|^(номер|№) (счета|счёта|документа)$|^сч[её]т( №)?$/i;

function props_() { return PropertiesService.getScriptProperties(); }
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function tz_() { return SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(); }
function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var name = props_().getProperty('SHEET');
  return (name && ss.getSheetByName(name)) || ss.getSheets()[0];
}
function checkToken_(t) {
  var tok = props_().getProperty('TOKEN');
  if (!tok || String(t) !== tok) throw new Error('Неверный или не заданный TOKEN');
}
function norm_(h) { return String(h).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').replace(/[:*]/g, '').trim(); }

// строка заголовков: первая из первых 20, где есть колонка номера счёта
function header_(values) {
  for (var i = 0; i < Math.min(values.length, 20); i++) {
    var heads = values[i].map(norm_);
    for (var j = 0; j < heads.length; j++) if (NUMBER_RE.test(heads[j]) && heads[j] !== '№') return { row: i, heads: heads };
  }
  for (var k = 0; k < Math.min(values.length, 20); k++) {
    var h2 = values[k].map(norm_);
    if (h2.indexOf('№') >= 0) return { row: k, heads: h2 };
  }
  throw new Error('Не найдена строка заголовков с колонкой «Номер счёта»');
}
function numberCol_(heads) {
  var best = -1;
  heads.forEach(function (h, j) { if (NUMBER_RE.test(h) && (best < 0 || h.length > heads[best].length)) best = j; });
  return best;
}

function doGet(e) {
  try {
    checkToken_(e && e.parameter && e.parameter.token);
    var sh = sheet_(); var tz = tz_();
    var values = sh.getDataRange().getValues().map(function (r) {
      return r.map(function (v) { return v instanceof Date ? Utilities.formatDate(v, tz, 'dd.MM.yyyy') : v; });
    });
    return json_({ ok: true, sheet: sh.getName(), values: values });
  } catch (err) { return json_({ ok: false, error: String(err.message || err) }); }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var body = JSON.parse(e.postData.contents);
    checkToken_(body.token);
    var res = applyUpdates_(sheet_(), body.updates || []);
    res.journal = appendJournal_(body.journal || []);
    res.ok = true;
    return json_(res);
  } catch (err) { return json_({ ok: false, error: String(err.message || err) }); }
  finally { lock.releaseLock(); }
}

function applyUpdates_(sh, updates) {
  var values = sh.getDataRange().getValues();
  var h = header_(values); var heads = h.heads;
  var nCol = numberCol_(heads);
  var cols = {}; var added = 0;
  OUT_COLS.forEach(function (c) {
    var j = -1; heads.forEach(function (x, k) { if (j < 0 && c.re.test(x)) j = k; });
    if (j < 0) { j = heads.length; heads.push(norm_(c.title)); sh.getRange(h.row + 1, j + 1).setValue(c.title); added++; }
    cols[c.key] = j;
  });
  var byNo = {};
  updates.forEach(function (u) { byNo[String(u.number).trim()] = u; });
  var width = heads.length; var changed = 0, skippedManual = 0;
  for (var i = h.row + 1; i < values.length; i++) {
    var no = String(values[i][nCol]).trim(); var u = byNo[no];
    if (!no || !u) continue;
    var row = values[i].slice(); while (row.length < width) row.push('');
    var curStatus = String(row[cols.status] || '').trim(); var curMethod = String(row[cols.method] || '').trim();
    // человек сам поставил «Оплачен» — не трогаем
    if (/^оплачен$/i.test(curStatus) && !curMethod && u.status !== 'Оплачен') { skippedManual++; continue; }
    // счёт не оплачен и сервис его раньше не отмечал — колонки не заполняем
    if (u.status === 'Не оплачен' && !curMethod && !curStatus) continue;
    var next = { status: u.status, paidDate: u.paidDate || '', paid: u.paid, remaining: u.remaining, payments: u.payments || '', method: u.method || '' };
    var diff = false;
    Object.keys(next).forEach(function (k) {
      var a = row[cols[k]];
      if (a instanceof Date) a = Utilities.formatDate(a, tz_(), 'dd.MM.yyyy');
      if (String(a) !== String(next[k])) diff = true;
    });
    if (!diff) continue;
    Object.keys(next).forEach(function (k) {
      var cell = sh.getRange(i + 1, cols[k] + 1);
      if (k === 'paidDate') cell.setNumberFormat('@'); // дата текстом ДД.ММ.ГГГГ, без сдвига часовых поясов
      cell.setValue(next[k]);
    });
    changed++;
  }
  return { updated: changed, addedColumns: added, skippedManual: skippedManual };
}

function appendJournal_(events) {
  if (!events.length) return 0;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName('Журнал оплат') || ss.insertSheet('Журнал оплат');
  if (sh.getLastRow() === 0) sh.appendRow(['Когда', 'Кто', 'Событие', 'Счёт', 'Клиент', 'Сумма', 'Платёж: дата', '№ п/п', 'Плательщик', 'Правило']);
  var rows = events.map(function (e) { return [e.at, e.by, e.event, e.number, e.client, e.amount, e.payDate, e.docNo, e.payer, e.rule]; });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  return rows.length;
}
