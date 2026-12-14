/*
 * Движок сверки поступлений Kaspi Bank со счетами на оплату.
 * Работает одинаково в браузере (window.Sverka) и в Node.js (require).
 * Без внешних зависимостей.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Sverka = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VERSION = '1.1.0';

  const DEFAULTS = {
    ownBIN: '',              // БИН вашей компании: исходящие и свои переводы не сопоставляются
    tolerance: 1,            // допуск по сумме, ₸ (округления)
    autoThreshold: 0.85,     // уверенность, с которой счёт закрывается без человека
    ignoreBINs: [],          // плательщики, чьи поступления не относятся к счетам
    maxSubset: 16,           // сколько старых счетов клиента перебирать при «одним платежом за несколько»
    today: null,             // 'YYYY-MM-DD'; по умолчанию — сегодняшняя дата
  };

  // ---------- базовые утилиты ----------
  const round2 = x => Math.round(x * 100) / 100;
  const digits = s => String(s == null ? '' : s).replace(/\D/g, '');
  const normBIN = s => { const d = digits(s); return d.length === 12 ? d : (d.length > 12 ? d.slice(-12) : (d.length >= 10 ? d.padStart(12, '0') : '')); };

  function parseAmount(v) {
    if (typeof v === 'number') return round2(v);
    let s = String(v == null ? '' : v).replace(/[\s ₸]|KZT|тг\.?/gi, '');
    if (!s) return 0;
    if (/,\d{1,2}$/.test(s) && s.indexOf('.') >= 0) s = s.replace(/\./g, '');
    s = s.replace(/,(?=\d{1,2}$)/, '.').replace(/,/g, '');
    const n = parseFloat(s);
    return isFinite(n) ? round2(n) : 0;
  }

  function parseDate(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'number' && v > 20000 && v < 80000) { // серийная дата Excel
      const d = new Date(Date.UTC(1899, 11, 30) + v * 86400000);
      return d.toISOString().slice(0, 10);
    }
    const s = String(v).trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
    if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
    return '';
  }

  const dayNum = iso => iso ? Math.floor(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000) : NaN;
  function todayISO() { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }

  // Номер счёта в сравнимом виде: верхний регистр, латиница/кириллица-двойники, без разделителей
  const LOOK = { 'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'У': 'Y' };
  function normNo(s) {
    return String(s == null ? '' : s).toUpperCase().replace(/[АВЕКМНОРСТХУ]/g, c => LOOK[c]).replace(/[^A-Z0-9А-ЯЁ]/g, '');
  }
  function numTail(s) { const m = String(s).match(/(\d+)\D*$/); return m ? String(+m[1]) : ''; }

  function normName(s) {
    return String(s || '').toLowerCase().replace(/ё/g, 'е')
      .replace(/товарищество с ограниченной ответственностью|индивидуальный предприниматель|акционерное общество/g, ' ')
      .replace(/(^|[\s"«“'(])(тоо|ип|ао|too|llp|ltd|кх|чп)(?=[\s"»”').,]|$)/g, ' ')
      .replace(/[^a-zа-я0-9әғқңөұүһі]+/g, ' ').trim();
  }
  function nameSim(a, b) {
    a = normName(a); b = normName(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    const ta = new Set(a.split(' ')), tb = new Set(b.split(' '));
    let inter = 0; ta.forEach(t => { if (tb.has(t)) inter++; });
    return inter / Math.max(ta.size, tb.size);
  }

  function hash(s) { // FNV-1a 32 бит → base36: стабильный id операции
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36);
  }

  // ---------- текст: кодировка ----------
  function decodeBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let start = 0;
    if (u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) start = 3;
    const body = u8.subarray(start);
    const utf = new TextDecoder('utf-8').decode(body);
    if (utf.indexOf('�') === -1) return utf;
    try { return new TextDecoder('windows-1251').decode(body); } catch (e) { return utf; }
  }

  // ---------- формат 1С «Клиент банка» (1CClientBankExchange) ----------
  function parse1C(text, opts = {}) {
    const lines = String(text).split(/\r?\n/);
    const head = {}; const docs = []; let cur = null;
    for (const raw of lines) {
      const line = raw.trim(); if (!line) continue;
      const i = line.indexOf('=');
      const k = i >= 0 ? line.slice(0, i).trim() : line;
      const v = i >= 0 ? line.slice(i + 1).trim() : '';
      if (k === 'СекцияДокумент') { cur = { _type: v }; continue; }
      if (k === 'КонецДокумента') { if (cur) docs.push(cur); cur = null; continue; }
      if (k === 'СекцияРасчСчет' || k === 'КонецРасчСчет') continue;
      if (cur) cur[k] = v; else if (!(k in head)) head[k] = v;
    }
    const ownAcc = (head['РасчСчет'] || '').replace(/\s/g, '');
    const ownBIN = normBIN(opts.ownBIN || head['БИН'] || head['ИИН_БИН'] || head['БИНИИН'] || '');
    const pick = (d, re) => { for (const k in d) if (re.test(k)) return d[k]; return ''; };
    const out = [];
    for (const d of docs) {
      const payerAcc = (d['ПлательщикИИК'] || d['ПлательщикСчет'] || d['ПлательщикРасчСчет'] || '').replace(/\s/g, '');
      const rcvAcc = (d['ПолучательИИК'] || d['ПолучательСчет'] || d['ПолучательРасчСчет'] || '').replace(/\s/g, '');
      const payerBIN = normBIN(pick(d, /^Плательщик(БИН|ИИН|БИН_?ИИН|ИИН_?БИН|ИНН|РНН)$/));
      const rcvBIN = normBIN(pick(d, /^Получатель(БИН|ИИН|БИН_?ИИН|ИИН_?БИН|ИНН|РНН)$/));
      let dir = 'in';
      if (ownAcc && payerAcc === ownAcc && rcvAcc !== ownAcc) dir = 'out';
      else if (ownAcc && rcvAcc === ownAcc) dir = 'in';
      else if (ownBIN && payerBIN === ownBIN && rcvBIN !== ownBIN) dir = 'out';
      else if (d['ДатаСписано'] && !d['ДатаПоступило']) dir = 'out';
      out.push({
        date: parseDate(d['ДатаПоступило'] || d['Дата']),
        docNo: d['Номер'] || '',
        amount: parseAmount(d['Сумма']),
        payerBIN, payerName: d['Плательщик1'] || d['Плательщик'] || d['ПлательщикНаименование'] || '',
        payerAcc, purpose: [d['НазначениеПлатежа'], d['НазначениеПлатежа1'], d['НазначениеПлатежа2']].filter(Boolean).join(' '),
        knp: d['КНП'] || d['КодНазначенияПлатежа'] || '', dir, source: '1С',
      });
    }
    return { payments: out.filter(p => p.dir === 'in'), skippedOut: out.filter(p => p.dir === 'out').length, header: { ownAcc, ownBIN, from: parseDate(head['ДатаНачала']), to: parseDate(head['ДатаКонца']) } };
  }

  // ---------- таблицы (CSV / XLSX) ----------
  function parseCSV(text) {
    text = String(text).replace(/^﻿/, '');
    const firstLines = text.split(/\r?\n/).slice(0, 15).join('\n');
    const cnt = c => (firstLines.match(new RegExp('\\' + c, 'g')) || []).length;
    const delim = [';', ',', '\t', '|'].sort((a, b) => cnt(b) - cnt(a))[0];
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim() !== ''));
  }

  function toCSV(rows) {
    const esc = v => { const s = v == null ? '' : String(v); return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    return '﻿' + rows.map(r => r.map(esc).join(';')).join('\r\n');
  }

  // Минимальный читатель XLSX: zip → sharedStrings + первый лист. inflateRaw(bytes) → Promise<Uint8Array>
  async function readXLSX(bytes, inflateRaw) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Файл не похож на XLSX');
    const n = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true);
    const files = {};
    for (let k = 0; k < n; k++) {
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
      files[name] = { method, csize, off };
      p += 46 + nl + xl + cl;
    }
    async function get(name) {
      const f = files[name]; if (!f) return null;
      const lnl = dv.getUint16(f.off + 26, true), lxl = dv.getUint16(f.off + 28, true);
      const data = u8.subarray(f.off + 30 + lnl + lxl, f.off + 30 + lnl + lxl + f.csize);
      const raw = f.method === 0 ? data : await inflateRaw(data);
      return new TextDecoder().decode(raw);
    }
    const unx = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&');
    const ss = [];
    const sst = await get('xl/sharedStrings.xml');
    if (sst) for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push(unx([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
    let sheetName = 'xl/worksheets/sheet1.xml';
    if (!files[sheetName]) sheetName = Object.keys(files).filter(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()[0];
    const xml = await get(sheetName);
    if (!xml) throw new Error('В книге нет листов');
    const rows = [];
    const colIdx = ref => { let c = 0; for (const ch of ref.replace(/\d+/g, '')) c = c * 26 + ch.charCodeAt(0) - 64; return c - 1; };
    for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const r = [];
      for (const cm of rm[1].matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1], inner = cm[2] || '';
        const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1];
        const t = (attrs.match(/t="(\w+)"/) || [])[1];
        let v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        if (t === 's') v = ss[+v];
        else if (t === 'inlineStr') v = unx([...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join(''));
        else if (v != null) { v = unx(v); if (t !== 'str' && /^-?\d+(\.\d+)?(E-?\d+)?$/i.test(v)) v = +v; }
        r[ref ? colIdx(ref) : r.length] = v == null ? '' : v;
      }
      for (let i = 0; i < r.length; i++) if (r[i] === undefined) r[i] = '';
      rows.push(r);
    }
    return rows.filter(r => r.some(x => String(x).trim() !== ''));
  }

  // Синонимы заголовков: выписки разных выгрузок Kaspi Business / 1С / Excel и реестры счетов
  const PAY_COLS = {
    date: /^(дата( (операции|документа|поступления|проводки|валютирования))?|date)$/,
    docNo: /^(№|номер)( (документа|док\.?|п\/п|платежного поручения))?$|^номер документа$/,
    credit: /^(кредит|приход|поступлени[ея]|сумма (по )?кредит[уа]?|зачислени[ея]|credit)$/,
    debit: /^(дебет|расход|списани[ея]|сумма (по )?дебет[уа]?|debit)$/,
    amount: /^(сумма( операции| платежа)?|amount)$/,
    payerBIN: /(бин|иин).*(плательщик|отправител|контрагент|корреспондент)|(плательщик|отправител|контрагент|корреспондент).*(бин|иин)|^(бин|иин|бин\s*\/\s*иин|иин\s*\/\s*бин)$/,
    payerName: /^(плательщик|отправитель|контрагент|корреспондент|наименование( (плательщика|отправителя|контрагента|корреспондента))?)$/,
    purpose: /назначени|детали( платежа)?|описание|комментари/,
    knp: /^кнп$|код назначения/,
    payerAcc: /(иик|счет|счёт).*(плательщик|отправител|контрагент|корреспондент)/,
  };
  const INV_COLS = {
    number: /^(№|номер)( счета| сч\.?)?$|^(номер|№) (счета|счёта|документа)$|^сч[её]т( №)?$/,
    date: /^дата( счета| счёта| выставления| документа)?$/,
    clientBIN: /бин|иин/,
    clientName: /^(клиент|покупатель|контрагент|заказчик|наименование( клиента| покупателя)?|организация)$/,
    amount: /^(сумма( счета| счёта| к оплате| с ндс)?|итого|к оплате)$/,
    dueDate: /срок( оплаты)?|оплатить до|дата оплаты по договору/,
    paidBefore: /^(оплачено( ранее)?)$/,
    status: /^статус( оплаты)?$/,
    method: /^как сопоставлено$/,
    note: /примечани|комментари/,
  };

  function mapHeader(rows, spec, required) {
    const lim = Math.min(rows.length, 40);
    let best = { score: 0 };
    for (let i = 0; i < lim; i++) {
      const map = {}; let score = 0; const used = new Set();
      const heads = rows[i].map(h => String(h).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').replace(/[:*]/g, '').trim());
      // для каждого поля берём самый подробный подходящий заголовок («Номер счёта» важнее «№»)
      for (const k in spec) {
        let bj = -1;
        heads.forEach((t, j) => { if (t && !used.has(j) && spec[k].test(t) && (bj < 0 || t.length > heads[bj].length)) bj = j; });
        if (bj >= 0) { map[k] = bj; used.add(bj); score++; }
      }
      if (score > best.score && required.every(r => (Array.isArray(r) ? r.some(x => x in map) : r in map))) best = { score, row: i, map };
    }
    return best.score ? best : null;
  }

  function paymentsFromRows(rows, opts = {}) {
    const h = mapHeader(rows, PAY_COLS, ['date', ['credit', 'amount']]);
    if (!h) throw new Error('Не найдена строка заголовков выписки (нужны колонки «Дата» и «Кредит»/«Сумма»)');
    const m = h.map, ownBIN = normBIN(opts.ownBIN || '');
    const out = []; let skippedOut = 0;
    for (let i = h.row + 1; i < rows.length; i++) {
      const r = rows[i]; const g = k => (k in m ? r[m[k]] : '');
      const date = parseDate(g('date'));
      if (!date) continue; // итоги, пустые и служебные строки
      let amount = 0;
      if ('credit' in m) amount = parseAmount(g('credit'));
      else amount = parseAmount(g('amount'));
      if ('debit' in m && parseAmount(g('debit')) > 0 && !(amount > 0)) { skippedOut++; continue; }
      if (!(amount > 0)) { skippedOut++; continue; }
      const payerBIN = normBIN(g('payerBIN'));
      if (ownBIN && payerBIN === ownBIN && 'credit' in m === false) { skippedOut++; continue; }
      out.push({ date, docNo: String(g('docNo') || ''), amount, payerBIN, payerName: String(g('payerName') || ''), payerAcc: String(g('payerAcc') || ''), purpose: String(g('purpose') || ''), knp: String(g('knp') || ''), dir: 'in', source: opts.source || 'таблица' });
    }
    return { payments: out, skippedOut, mapped: Object.keys(m) };
  }

  function invoicesFromRows(rows) {
    const h = mapHeader(rows, INV_COLS, ['number', 'amount']);
    if (!h) throw new Error('Не найдена строка заголовков реестра счетов (нужны колонки «Номер счёта» и «Сумма»)');
    const m = h.map; const out = [];
    for (let i = h.row + 1; i < rows.length; i++) {
      const r = rows[i]; const g = k => (k in m ? r[m[k]] : '');
      const number = String(g('number') || '').trim(); const amount = parseAmount(g('amount'));
      if (!number || !(amount > 0)) continue;
      // колонки, которые заполняет сам сервис («Как сопоставлено» не пусто), при чтении игнорируются — иначе оплата задвоится.
      // Если человек сам поставил «Оплачен» или вписал «Оплачено» — считаем это оплатой вне выписки.
      const byService = String(g('method') || '').trim() !== '';
      let paidBefore = byService ? 0 : parseAmount(g('paidBefore'));
      if (!byService && /^оплачен$/i.test(String(g('status') || '').trim())) paidBefore = amount;
      out.push({ number, date: parseDate(g('date')), clientBIN: normBIN(g('clientBIN')), clientName: String(g('clientName') || ''), amount, dueDate: parseDate(g('dueDate')), paidBefore, note: String(g('note') || '') });
    }
    return { invoices: out, mapped: Object.keys(m) };
  }

  // Универсальный вход: { name, bytes } → { kind: 'payments'|'invoices', ... }
  async function parseFile(name, bytes, opts = {}) {
    const lower = name.toLowerCase();
    let rows = null, text = null;
    if (lower.endsWith('.xlsx') || (bytes[0] === 0x50 && bytes[1] === 0x4B)) rows = await readXLSX(bytes, opts.inflateRaw);
    else {
      text = decodeBytes(bytes);
      if (/1CClientBankExchange/.test(text.slice(0, 300))) return Object.assign({ kind: 'payments', format: '1С (1CClientBankExchange)' }, parse1C(text, opts));
      rows = parseCSV(text);
    }
    const asInv = mapHeader(rows, INV_COLS, ['number', 'amount']);
    const asPay = mapHeader(rows, PAY_COLS, ['date', ['credit', 'amount']]);
    const looksInv = asInv && (!asPay || ('clientName' in asInv.map || 'dueDate' in asInv.map) && !('purpose' in asPay.map) && !('credit' in asPay.map));
    if (opts.expect === 'invoices' || (opts.expect !== 'payments' && looksInv)) return Object.assign({ kind: 'invoices', format: text ? 'CSV' : 'XLSX' }, invoicesFromRows(rows));
    return Object.assign({ kind: 'payments', format: text ? 'CSV' : 'XLSX' }, paymentsFromRows(rows, Object.assign({ source: text ? 'CSV' : 'Excel' }, opts)));
  }

  function paymentId(p) { return 'p' + hash([p.date, p.docNo, p.amount.toFixed(2), p.payerBIN, normName(p.payerName), p.purpose].join('|')); }

  // ---------- ссылки на счета в назначении платежа ----------
  const KW = /(сч[её]т\p{L}*|сч\.|сч(?=\s*[№N#\d])|инвойс\p{L}*|invoice|inv\.?)/giu;
  function findRefs(purpose, invoices, payerBIN) {
    const txt = String(purpose || '');
    if (!txt) return { strong: [], weak: [] };
    const nt = normNo(txt);
    const strong = new Set(), weak = new Set();
    // 1) сильная ссылка: полный номер счёта (не короче 4 знаков, с буквами) найден в тексте
    for (const inv of invoices) {
      const key = inv._key;
      if (key.length < 4 || !/\D/.test(key)) continue;
      // граница справа: «QP-014» не должен находиться внутри «QP-0145»
      for (let at = nt.indexOf(key); at >= 0; at = nt.indexOf(key, at + 1)) {
        const next = nt[at + key.length] || '';
        if (!(/\d/.test(key[key.length - 1]) && /\d/.test(next))) { strong.add(inv.number); break; }
      }
    }
    // 2) слабая: числа после слова «счёт», только среди счетов этого плательщика
    const cleaned = txt.replace(/\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/g, ' ')        // даты
      .replace(/\d{1,3}(?:[  ]\d{3})+(?:[.,]\d{1,2})?|\d+[.,]\d{2}\b/g, ' ')  // суммы
      .replace(/(бин|иин|иик|kz)\s*[:№]?\s*[\dA-Z]+/giu, ' ');
    const nums = new Set();
    KW.lastIndex = 0; let m;
    while ((m = KW.exec(cleaned))) {
      const tail = cleaned.slice(m.index + m[0].length, m.index + m[0].length + 90);
      for (const t of tail.matchAll(/[A-ZА-ЯЁa-zа-яё]{0,4}[-\/]?\d[\d\-\/]*/gu)) {
        const nn = numTail(t[0]); if (nn) nums.add(nn);
      }
    }
    if (nums.size && payerBIN) {
      for (const inv of invoices) if (inv.clientBIN === payerBIN && nums.has(inv._tail) && !strong.has(inv.number)) weak.add(inv.number);
    }
    return { strong: [...strong], weak: [...weak] };
  }

  // ---------- подбор набора счетов на сумму ----------
  function subsets(items, target, tol, limit = 3, maxN = 16) {
    const list = items.slice(0, maxN); const res = [];
    const T = Math.round(target * 100), TOL = Math.round(tol * 100);
    const vals = list.map(x => Math.round(x.rem * 100));
    const suffix = vals.map((_, i) => vals.slice(i).reduce((a, b) => a + b, 0));
    let steps = 0;
    (function go(i, sum, pick) {
      if (res.length >= limit || ++steps > 200000) return;
      if (Math.abs(sum - T) <= TOL && pick.length) { res.push(pick.slice()); return; }
      if (i >= vals.length || sum > T + TOL || sum + suffix[i] < T - TOL) return;
      pick.push(i); go(i + 1, sum + vals[i], pick); pick.pop();
      go(i + 1, sum, pick);
    })(0, 0, []);
    return res.map(ix => ix.map(i => list[i]));
  }

  const RULES = {
    MANUAL: 'Решение бухгалтера',
    REF_EXACT: 'Номер счёта в назначении, БИН и сумма совпали',
    REF_EXACT_NOBIN: 'Номер счёта и сумма совпали, БИН плательщика не указан',
    REF_OTHER_PAYER: 'Номер и сумма совпали, но платит другое лицо',
    REF_PARTIAL: 'Частичная оплата указанного счёта',
    REF_MULTI_PARTIAL: 'Указано несколько счетов, суммы не хватает на все',
    REF_OVER: 'Переплата сверх указанных счетов',
    REF_ALREADY_PAID: 'Указанный счёт уже оплачен — возможна двойная оплата',
    AMT_UNIQUE: 'Номер не указан; у клиента один открытый счёт на эту сумму',
    AMT_SAME: 'Номер не указан; несколько счетов на эту сумму — взят самый ранний',
    SUBSET_FIFO: 'Одним платежом за несколько самых ранних счетов',
    SUBSET_OTHER: 'Одним платежом за несколько счетов (не по порядку)',
    FIFO_PARTIAL: 'Сумма не совпала ни с одним набором счетов — частично в счёт ранних',
    OVER_TOTAL: 'Сумма больше всего долга клиента — остаток авансом',
    NO_OPEN: 'У клиента нет открытых счетов — аванс или ошибка',
    UNKNOWN_PAYER: 'Плательщик не найден среди клиентов',
    IGNORED: 'Не относится к счетам',
  };

  // ---------- главный расчёт ----------
  // state: { invoices, payments, decisions: {paymentId: {...}}, aliases: {payerKey: clientBIN}, settings }
  function reconcile(state) {
    const S = Object.assign({}, DEFAULTS, state.settings || {});
    const tol = +S.tolerance || 0, thr = +S.autoThreshold;
    const today = S.today || todayISO();
    const ownBIN = normBIN(S.ownBIN), ignore = new Set((S.ignoreBINs || []).map(normBIN).filter(Boolean));
    const aliases = state.aliases || {}, decisions = state.decisions || {};

    const invoices = (state.invoices || []).map((x, i) => Object.assign({}, x, {
      _i: i, _key: normNo(x.number), _tail: numTail(x.number), clientBIN: normBIN(x.clientBIN),
      paid: round2(x.paidBefore || 0), allocs: [],
    }));
    const byNo = new Map(invoices.map(x => [x.number, x]));
    const clients = new Map();
    for (const x of invoices) if (x.clientBIN && !clients.has(x.clientBIN)) clients.set(x.clientBIN, x.clientName);
    const rem = inv => round2(inv.amount - inv.paid);
    const isOpen = inv => rem(inv) > tol;
    const orderKey = inv => (inv.dueDate || inv.date || '9999') + '|' + inv._key;
    const clientOpen = bin => invoices.filter(x => x.clientBIN === bin && isOpen(x)).sort((a, b) => orderKey(a) < orderKey(b) ? -1 : 1).map(x => Object.assign(x, { rem: rem(x) }));

    // уникальные платежи (повторная загрузка той же выписки не задваивает)
    const seen = new Set(); const payments = [];
    for (const p0 of state.payments || []) {
      const p = Object.assign({}, p0); p.id = p.id || paymentId(p);
      if (seen.has(p.id)) continue; seen.add(p.id); payments.push(p);
    }
    payments.sort((a, b) => (a.date + a.docNo < b.date + b.docNo ? -1 : 1));

    const resolvePayer = p => {
      const keyB = p.payerBIN && ('bin:' + p.payerBIN), keyN = 'name:' + normName(p.payerName);
      if (p.payerBIN && clients.has(p.payerBIN)) return { bin: p.payerBIN, via: 'БИН' };
      if (keyB && aliases[keyB]) return { bin: aliases[keyB], via: 'запомненная связь' };
      if (p.payerName && aliases[keyN]) return { bin: aliases[keyN], via: 'запомненная связь' };
      if (!p.payerBIN && p.payerName) { // без БИН: по наименованию
        let best = null, bs = 0;
        clients.forEach((name, bin) => { const s = nameSim(p.payerName, name); if (s > bs) { bs = s; best = bin; } });
        if (bs >= 0.99) return { bin: best, via: 'наименование', weak: true };
      }
      return null;
    };

    const result = [];
    const apply = (p, plan, rule, conf, extra = {}) => {
      const r = Object.assign({ payment: p, rule, ruleText: RULES[rule], confidence: round2(conf), plan, advance: 0 }, extra);
      const allocated = round2(plan.reduce((a, x) => a + x.amount, 0));
      r.advance = round2(Math.max(0, p.amount - allocated));
      r.auto = rule === 'MANUAL' || rule === 'IGNORED' ? null : (conf >= thr && !p._force);
      if (p._force) r.forced = true;
      r.status = rule === 'IGNORED' ? 'ignored' : rule === 'MANUAL' ? 'manual' : r.auto ? 'auto' : 'review';
      if (r.status === 'auto' || r.status === 'manual') {
        for (const a of plan) { const inv = byNo.get(a.number); inv.paid = round2(inv.paid + a.amount); inv.allocs.push({ pid: p.id, amount: a.amount, date: p.date, docNo: p.docNo, rule, status: r.status }); }
      }
      result.push(r); return r;
    };
    const fifoPlan = (list, amount) => { const plan = []; let left = amount; for (const inv of list) { if (left <= tol) break; const a = round2(Math.min(left, rem(inv))); if (a > 0) { plan.push({ number: inv.number, amount: a }); left = round2(left - a); } } return plan; };

    // 1) ручные решения — первыми; 2) платежи с номерами счетов; 3) остальные
    const manual = [], withRef = [], rest = [];
    for (const p of payments) {
      p._payer = resolvePayer(p);
      if (decisions[p.id] && decisions[p.id].type !== 'review') { manual.push(p); continue; }
      if (decisions[p.id]) p._force = true; // бухгалтер вернул автоматическое решение на проверку
      p._refs = findRefs(p.purpose, invoices, p._payer && p._payer.bin);
      (p._refs.strong.length || p._refs.weak.length ? withRef : rest).push(p);
    }
    for (const p of manual) {
      const d = decisions[p.id];
      if (d.type === 'ignore') { apply(p, [], 'IGNORED', 1, { note: d.note || 'отмечено вручную', byHand: true }); continue; }
      const plan = (d.alloc || []).filter(a => byNo.has(a.number) && a.amount > 0).map(a => ({ number: a.number, amount: round2(a.amount) }));
      apply(p, plan, 'MANUAL', 1, { note: d.note || '' });
    }

    const handle = p => {
      if (!(p.amount > 0)) return apply(p, [], 'IGNORED', 1, { note: 'нулевая сумма' });
      if (ownBIN && p.payerBIN === ownBIN) return apply(p, [], 'IGNORED', 1, { note: 'перевод между своими счетами' });
      if (p.payerBIN && ignore.has(p.payerBIN)) return apply(p, [], 'IGNORED', 1, { note: 'плательщик в списке исключений' });
      const payer = p._payer; const refs = p._refs || { strong: [], weak: [] };
      const refNos = [...new Set([...refs.strong, ...refs.weak])];
      const aliasK = payer && payer.via === 'запомненная связь' ? 0.97 : payer && payer.weak ? 0.92 : 1;

      if (refNos.length) {
        const refInv = refNos.map(n => byNo.get(n)).sort((a, b) => orderKey(a) < orderKey(b) ? -1 : 1);
        const owners = new Set(refInv.map(x => x.clientBIN));
        const ownerMatch = payer && owners.size === 1 && owners.has(payer.bin);
        const open = refInv.filter(isOpen);
        const sumRem = round2(open.reduce((a, x) => a + rem(x), 0));
        const strongOnly = refs.weak.length === 0;
        if (!open.length) return apply(p, [], 'REF_ALREADY_PAID', 0.3, { suggest: payer ? clientOpen(payer.bin).slice(0, 5).map(x => x.number) : [] });
        if (Math.abs(sumRem - p.amount) <= tol) {
          const plan = open.map(x => ({ number: x.number, amount: rem(x) }));
          if (ownerMatch) return apply(p, plan, 'REF_EXACT', 0.99 * aliasK);
          if (!p.payerBIN && strongOnly) return apply(p, plan, 'REF_EXACT_NOBIN', (nameSim(p.payerName, refInv[0].clientName) >= 0.5 ? 0.93 : 0.88));
          return apply(p, plan, 'REF_OTHER_PAYER', strongOnly ? 0.7 : 0.5);
        }
        if (p.amount < sumRem) {
          const plan = fifoPlan(open, p.amount);
          if (open.length === 1 && (ownerMatch || (!p.payerBIN && strongOnly))) return apply(p, plan, 'REF_PARTIAL', ownerMatch ? 0.9 * aliasK : 0.8);
          return apply(p, plan, 'REF_MULTI_PARTIAL', ownerMatch ? 0.75 : 0.5);
        }
        // переплата: закрываем указанные, остаток — предложение на следующие счета клиента или аванс
        const plan = open.map(x => ({ number: x.number, amount: rem(x) }));
        let left = round2(p.amount - sumRem);
        if (payer) for (const a of fifoPlan(clientOpen(payer.bin).filter(x => !refNos.includes(x.number)), left)) { plan.push(a); left = round2(left - a.amount); }
        return apply(p, plan, 'REF_OVER', ownerMatch ? 0.6 : 0.4);
      }

      if (!payer) {
        // клиент упомянут в назначении («оплата за ИП Шашлычный двор»)?
        const np = ' ' + normName(p.purpose) + ' ';
        const mentioned = new Set();
        clients.forEach((name, bin) => { const nn = normName(name); if (nn.length >= 4 && np.includes(' ' + nn + ' ')) mentioned.add(bin); });
        const cand = invoices.filter(x => isOpen(x) && (Math.abs(rem(x) - p.amount) <= tol || mentioned.has(x.clientBIN)))
          .map(x => ({ number: x.number, score: (mentioned.has(x.clientBIN) ? 2 : 0) + (Math.abs(rem(x) - p.amount) <= tol ? 1 : 0) + 0.5 * nameSim(p.payerName, x.clientName) - (x.dueDate ? dayNum(x.dueDate) / 1e6 : 0) }))
          .sort((a, b) => b.score - a.score).slice(0, 5);
        return apply(p, [], 'UNKNOWN_PAYER', 0.2, { suggest: cand.map(c => c.number), mentioned: [...mentioned] });
      }
      const list = clientOpen(payer.bin);
      if (!list.length) return apply(p, [], 'NO_OPEN', 0.4, { clientBIN: payer.bin });
      const same = list.filter(x => Math.abs(x.rem - p.amount) <= tol);
      if (same.length === 1) return apply(p, [{ number: same[0].number, amount: same[0].rem }], 'AMT_UNIQUE', 0.88 * aliasK);
      if (same.length > 1) return apply(p, [{ number: same[0].number, amount: same[0].rem }], 'AMT_SAME', 0.7, { suggest: same.map(x => x.number) });
      const total = round2(list.reduce((a, x) => a + x.rem, 0));
      if (p.amount > total + tol) return apply(p, list.map(x => ({ number: x.number, amount: x.rem })), 'OVER_TOTAL', 0.6);
      const subs = subsets(list, p.amount, tol, 3, S.maxSubset);
      if (subs.length) {
        const prefix = subs.find(s => s.every((x, i) => x === list[i]));
        if (prefix) return apply(p, prefix.map(x => ({ number: x.number, amount: x.rem })), 'SUBSET_FIFO', (subs.length === 1 ? 0.9 : 0.86) * aliasK);
        return apply(p, subs[0].map(x => ({ number: x.number, amount: x.rem })), 'SUBSET_OTHER', subs.length === 1 ? 0.8 : 0.6, { alternatives: subs.slice(1).map(s => s.map(x => x.number)) });
      }
      return apply(p, fifoPlan(list, p.amount), 'FIFO_PARTIAL', 0.6);
    };
    withRef.forEach(handle); rest.forEach(handle);

    // ---------- итоги по счетам ----------
    const invOut = invoices.map(x => {
      const r = rem(x); let status;
      if (x.paid > x.amount + tol) status = 'overpaid';
      else if (r <= tol) status = 'paid';
      else if (x.paid > 0) status = 'partial';
      else status = 'open';
      const overdueDays = (status === 'open' || status === 'partial') && x.dueDate ? Math.max(0, dayNum(today) - dayNum(x.dueDate)) : 0;
      const paidDate = (status === 'paid' || status === 'overpaid') && x.allocs.length ? x.allocs.map(a => a.date).sort().pop() : '';
      return { number: x.number, date: x.date, clientBIN: x.clientBIN, clientName: x.clientName, amount: x.amount, dueDate: x.dueDate,
        paid: x.paid, remaining: Math.max(0, r), status, paidDate, overdueDays, allocs: x.allocs, note: x.note || '' };
    });

    const bucket = d => d <= 0 ? 'В срок' : d <= 30 ? '1–30 дн.' : d <= 60 ? '31–60 дн.' : d <= 90 ? '61–90 дн.' : '90+ дн.';
    const aging = { 'В срок': 0, '1–30 дн.': 0, '31–60 дн.': 0, '61–90 дн.': 0, '90+ дн.': 0 };
    const byClient = new Map();
    for (const x of invOut) if (x.remaining > tol) {
      aging[bucket(x.overdueDays)] = round2(aging[bucket(x.overdueDays)] + x.remaining);
      const c = byClient.get(x.clientBIN) || { clientBIN: x.clientBIN, clientName: x.clientName, debt: 0, overdue: 0, count: 0, maxOverdue: 0 };
      c.debt = round2(c.debt + x.remaining); c.count++;
      if (x.overdueDays > 0) { c.overdue = round2(c.overdue + x.remaining); c.maxOverdue = Math.max(c.maxOverdue, x.overdueDays); }
      byClient.set(x.clientBIN, c);
    }
    const advances = result.filter(r => (r.status === 'auto' || r.status === 'manual') && r.advance > tol)
      .map(r => ({ pid: r.payment.id, clientBIN: r.payment._payer ? r.payment._payer.bin : r.payment.payerBIN, amount: r.advance, date: r.payment.date }));

    const st = k => result.filter(r => r.status === k);
    const sum = a => round2(a.reduce((s, r) => s + r.payment.amount, 0));
    const summary = {
      payments: result.length, paymentsSum: sum(result),
      auto: st('auto').length, autoSum: sum(st('auto')), manual: st('manual').length, review: st('review').length, reviewSum: sum(st('review')),
      ignored: st('ignored').length,
      invoices: invOut.length, paid: invOut.filter(x => x.status === 'paid' || x.status === 'overpaid').length,
      partial: invOut.filter(x => x.status === 'partial').length, open: invOut.filter(x => x.status === 'open').length,
      receivable: round2(invOut.reduce((a, x) => a + x.remaining, 0)), overdue: round2(invOut.filter(x => x.overdueDays > 0).reduce((a, x) => a + x.remaining, 0)),
      autoRate: result.length ? round2(st('auto').length / Math.max(1, result.length - st('ignored').length)) : 0,
      aging, today,
    };
    const clean = r => { const p = Object.assign({}, r.payment); const payer = p._payer; delete p._payer; delete p._refs; delete p._force; return Object.assign({}, r, { payment: p, payer }); };
    return { version: VERSION, summary, payments: result.map(clean), invoices: invOut, clients: [...byClient.values()].sort((a, b) => b.overdue - a.overdue || b.debt - a.debt), advances };
  }

  // ---------- выгрузки ----------
  const STATUS_RU = { open: 'Не оплачен', partial: 'Оплачен частично', paid: 'Оплачен', overpaid: 'Переплата' };
  // для Excel с русской локалью: даты ДД.ММ.ГГГГ, дробная часть через запятую
  const rd = iso => iso ? iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4) : '';
  const ru = n => (+n).toFixed(2).replace('.', ',');
  function registryRows(res) {
    return [['Номер счёта', 'Дата счёта', 'БИН/ИИН', 'Клиент', 'Сумма', 'Срок оплаты', 'Статус', 'Оплачено', 'Остаток', 'Дата оплаты', 'Просрочка, дн.', 'Платежи (№ п/п от даты)', 'Как сопоставлено']]
      .concat(res.invoices.map(x => [x.number, rd(x.date), x.clientBIN, x.clientName, ru(x.amount), rd(x.dueDate), STATUS_RU[x.status], ru(x.paid), ru(x.remaining), rd(x.paidDate), x.overdueDays || '',
        x.allocs.map(a => `№${a.docNo || '—'} от ${rd(a.date)}: ${ru(a.amount)}`).join('; '), [...new Set(x.allocs.map(a => a.status === 'manual' ? 'вручную' : 'автоматически'))].join(', ')]));
  }
  function paymentRows(res) {
    const ST = { auto: 'Сопоставлен автоматически', manual: 'Подтверждён вручную', review: 'На проверке', ignored: 'Не относится к счетам' };
    return [['Дата', '№ п/п', 'Сумма', 'БИН/ИИН плательщика', 'Плательщик', 'Назначение платежа', 'КНП', 'Статус', 'Правило', 'Уверенность', 'Счета', 'Аванс/остаток']]
      .concat(res.payments.map(r => [rd(r.payment.date), r.payment.docNo, ru(r.payment.amount), r.payment.payerBIN, r.payment.payerName, r.payment.purpose, r.payment.knp, ST[r.status], r.ruleText, Math.round(r.confidence * 100) + '%',
        r.plan.map(a => `${a.number} (${ru(a.amount)})`).join('; '), r.advance ? ru(r.advance) : '']));
  }


  // ---------- журнал отметок ----------
  // marks: снимок «платёж → счёт» прошлого расчёта. Возвращает события и новый снимок.
  function currentMarks(res) {
    const m = {};
    for (const x of res.invoices) for (const a of x.allocs) m[a.pid + '|' + x.number] = { amount: a.amount, status: a.status, date: a.date, docNo: a.docNo, rule: a.rule };
    for (const r of res.payments) if (r.status === 'ignored') m[r.payment.id + '|—'] = { amount: r.payment.amount, status: 'ignored', date: r.payment.date, docNo: r.payment.docNo, rule: 'IGNORED', note: r.note || '', byHand: !!r.byHand };
    return m;
  }
  function journalDiff(prev, res, at, by) {
    const cur = currentMarks(res), ev = [];
    const pay = new Map(res.payments.map(r => [r.payment.id, r.payment]));
    const inv = new Map(res.invoices.map(x => [x.number, x]));
    const base = (key, m) => { const [pid, number] = key.split('|'); const p = pay.get(pid) || {}; const x = inv.get(number) || {};
      return { at, by: m.status === 'manual' || m.byHand ? (by && by !== 'автоматически' ? by : 'бухгалтер') : 'автоматически', pid, number: number === '—' ? '' : number, client: x.clientName || p.payerName || '',
        amount: m.amount, payDate: m.date, docNo: m.docNo, payer: p.payerName || '', rule: RULES[m.rule] || m.rule }; };
    for (const k in cur) {
      const o = prev && prev[k];
      if (!o) ev.push(Object.assign(base(k, cur[k]), { event: cur[k].status === 'ignored' ? (cur[k].byHand ? 'Платёж отмечен как не относящийся к счетам' : 'Платёж пропущен: ' + (cur[k].note || 'не относится к счетам')) : cur[k].status === 'manual' ? 'Оплата подтверждена вручную' : 'Оплата отмечена автоматически' }));
      else if (o.amount !== cur[k].amount || o.status !== cur[k].status) ev.push(Object.assign(base(k, cur[k]), { event: 'Отметка изменена: ' + o.amount + ' → ' + cur[k].amount }));
    }
    for (const k in prev || {}) if (!cur[k]) ev.push(Object.assign(base(k, prev[k]), { by, event: 'Отметка снята' }));
    return { events: ev, marks: cur };
  }
  function journalRows(journal) {
    return [['Когда', 'Кто', 'Событие', 'Счёт', 'Клиент', 'Сумма', 'Платёж: дата', '№ п/п', 'Плательщик', 'Правило']]
      .concat(journal.map(e => [e.at.replace('T', ' ').slice(0, 19), e.by, e.event, e.number, e.client, ru(e.amount), rd(e.payDate), e.docNo, e.payer, e.rule]));
  }

  // ---------- сводка за день ----------
  function digest(res, day) {
    day = day || res.summary.today;
    const paid = [];
    for (const x of res.invoices) for (const a of x.allocs) if (a.date === day) paid.push({ number: x.number, client: x.clientName, amount: a.amount, full: x.status === 'paid' || x.status === 'overpaid', how: a.status === 'manual' ? 'вручную' : 'авто' });
    const review = res.payments.filter(r => r.status === 'review');
    const overdue = res.invoices.filter(x => x.overdueDays > 0).sort((a, b) => b.overdueDays - a.overdueDays);
    const m = n => (Math.round(n * 100) / 100).toLocaleString('ru-RU') + ' ₸';
    const L = [`Сверка оплат Kaspi — сводка за ${rd(day)}`, ''];
    L.push(`✅ Оплачено за день: ${paid.length} ${paid.length ? '— ' + m(paid.reduce((s, x) => s + x.amount, 0)) : ''}`.trim());
    paid.slice(0, 20).forEach(x => L.push(`  • ${x.number} ${x.client}: ${m(x.amount)}${x.full ? '' : ' (частично)'}${x.how === 'вручную' ? ', вручную' : ''}`));
    if (paid.length > 20) L.push(`  … и ещё ${paid.length - 20}`);
    L.push('', `⚠️ Не распознано / на проверке: ${review.length}${review.length ? ' — ' + m(review.reduce((s, r) => s + r.payment.amount, 0)) : ''}`);
    review.slice(0, 15).forEach(r => L.push(`  • ${rd(r.payment.date)} ${r.payment.payerName || r.payment.payerBIN || 'без плательщика'}: ${m(r.payment.amount)} — ${r.ruleText}`));
    if (review.length > 15) L.push(`  … и ещё ${review.length - 15}`);
    L.push('', `⏰ Просроченные счета: ${overdue.length}${overdue.length ? ' — ' + m(overdue.reduce((s, x) => s + x.remaining, 0)) : ''}`);
    overdue.slice(0, 15).forEach(x => L.push(`  • ${x.number} ${x.clientName}: ${m(x.remaining)}, ${x.overdueDays} дн.`));
    if (overdue.length > 15) L.push(`  … и ещё ${overdue.length - 15}`);
    L.push('', `Дебиторка всего: ${m(res.summary.receivable)}, автоматически сопоставлено ${Math.round(res.summary.autoRate * 100)}% поступлений.`);
    return { day, paid, review: review.map(r => ({ date: r.payment.date, docNo: r.payment.docNo, amount: r.payment.amount, payer: r.payment.payerName, payerBIN: r.payment.payerBIN, purpose: r.payment.purpose, reason: r.ruleText, proposal: r.plan })),
      overdue: overdue.map(x => ({ number: x.number, client: x.clientName, remaining: x.remaining, overdueDays: x.overdueDays })), text: L.join('\n') };
  }

  // ---------- запись статусов в реестр (Google Таблица и др.) ----------
  function registryUpdates(res) {
    return res.invoices.map(x => ({ number: x.number, status: STATUS_RU[x.status], paidDate: rd(x.paidDate), paid: x.paid, remaining: x.remaining,
      payments: x.allocs.map(a => `№${a.docNo || '—'} от ${rd(a.date)}: ${ru(a.amount)}`).join('; '),
      method: [...new Set(x.allocs.map(a => a.status === 'manual' ? 'вручную' : 'автоматически'))].join(', ') }));
  }

  return { currentMarks, journalDiff, journalRows, digest, registryUpdates, VERSION, DEFAULTS, RULES, STATUS_RU, parseAmount, parseDate, normBIN, normNo, normName, nameSim, decodeBytes, parse1C, parseCSV, toCSV, readXLSX,
    paymentsFromRows, invoicesFromRows, parseFile, paymentId, findRefs, subsets, reconcile, registryRows, paymentRows, todayISO };
});
