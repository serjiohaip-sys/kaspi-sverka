#!/usr/bin/env node
// Генератор демонстрационных данных: реестр счетов QrPay и выписка Kaspi Bank в формате 1С и CSV.
// Все компании, БИН и суммы вымышлены. Сценарии подобраны под реальные трудности ручной сверки.
const fs = require('fs');
const path = require('path');
const S = require('../app/engine.js');

const OWN = { name: 'ТОО «Демо Компания»', bin: '990000000001', iik: 'KZ00722S000000000001' };
let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

const names = ['Дастархан', 'Navat Express', 'Кофейня Арабика', 'Шашлычный двор', 'Burger Lab', 'Сушишоп Астана', 'Plov House', 'Caspian Grill',
  'Бешбармак Бар', 'Пиццерия Бруно', 'Daily Coffee', 'Самса №1', 'Green Bowl', 'Чайхана Алтын', 'Steak & Wine', 'Лагман Сити', 'Bakehouse',
  'Ramen Go', 'Кафе Юрта', 'Döner King', 'Хинкальная', 'Pho Saigon', 'Блинная Мама', 'Coffee Point'];
const cities = ['Астана', 'Алматы', 'Шымкент', 'Караганда', 'Актобе', 'Семей', 'Атырау', 'Павлодар'];
const clients = names.map((n, i) => {
  const ip = i % 4 === 3;
  return { name: ip ? `ИП «${n}»` : `ТОО «${n}»`, bin: (ip ? '8' : '1') + String(10000000000 + i * 7919 + 1234567).slice(-11), city: cities[i % cities.length], plan: [25000, 35000, 49000, 79000][i % 4] };
});

// счета за сентябрь–декабрь 2026: подписка QrPay + иногда разовые услуги
const invoices = []; let no = 401;
const months = [['2026-09-01', '2026-09-10'], ['2026-10-01', '2026-10-10'], ['2026-11-01', '2026-11-10'], ['2026-12-01', '2026-12-10']];
for (const [d, due] of months) for (const c of clients) {
  invoices.push({ number: `QP-${no++}`, date: d, clientBIN: c.bin, clientName: c.name, amount: c.plan, dueDate: due, note: `Подписка QrPay, ${d.slice(5, 7)}.2026` });
  if (rnd() < 0.18) invoices.push({ number: `QP-${no++}`, date: d.slice(0, 8) + '05', clientBIN: c.bin, clientName: c.name, amount: [12000, 18500, 30000][Math.floor(rnd() * 3)], dueDate: due.slice(0, 8) + '15', note: 'Печать QR-тейблтентов / настройка меню' });
}
const ofClient = (i, month) => invoices.filter(x => x.clientBIN === clients[i].bin && x.date.slice(5, 7) === month);

// платежи
const pays = []; let pp = 1000;
const pay = (date, c, amount, purpose, extra = {}) => pays.push(Object.assign({ date, docNo: String(pp++), amount, payerBIN: c ? c.bin : '', payerName: c ? c.name : '', purpose, knp: '859' }, extra));
const fmt = n => n.toLocaleString('ru-RU').replace(/ /g, ' ') + ',00';
const styles = [
  x => `Оплата по счету на оплату №${x.number} от ${x.date.split('-').reverse().join('.')} за услуги QrPay. Сумма ${fmt(x.amount)}, без НДС`,
  x => `Оплата сч.№ ${x.number.replace('-', ' ')} подписка`,
  x => `счет ${x.number.replace('QP-', '')} от ${x.date.split('-').reverse().join('.')} услуги сервиса`,
  x => `За услуги QR меню согласно счета ${x.number}`,
  x => `Оплата за ${x.note.toLowerCase()} по счёту №${x.number.replace('QP-', '')}`,
];

// 1) сентябрь–октябрь: почти все оплачено, разными формулировками
for (const m of ['09', '10']) clients.forEach((c, i) => {
  const list = ofClient(i, m);
  if (m === '10' && i === 5) return; // этот клиент задолжал за октябрь
  if (list.length > 1 && i % 2 === 0) { pay(`2026-${m}-${String(6 + i % 9).padStart(2, '0')}`, c, list.reduce((a, x) => a + x.amount, 0), `Оплата по счетам ${list.map(x => '№' + x.number).join(', ')}`); return; }
  list.forEach((x, k) => pay(`2026-${m}-${String(4 + (i + k) % 10).padStart(2, '0')}`, c, x.amount, styles[(i + k) % styles.length](x)));
});

// 2) ноябрь: сложные случаи
const N = (i) => ofClient(i, '11');
clients.forEach((c, i) => {
  const list = N(i);
  switch (i) {
    case 0: pay('2026-11-05', c, list[0].amount, `Оплата по счету №${list[0].number} за ноябрь`); break;                    // всё ясно
    case 1: pay('2026-11-06', c, 20000, `Частичная оплата по счету ${list[0].number}`);                                     // частями
      pay('2026-11-20', c, list[0].amount - 20000, `Доплата по счету ${list[0].number}`); break;
    case 2: pay('2026-11-07', c, list.reduce((a, x) => a + x.amount, 0) + ofClient(i, '12').reduce((a, x) => a + x.amount, 0), 'Оплата за услуги QrPay ноябрь-декабрь'); break; // сразу за 2 месяца, без номеров
    case 3: pay('2026-11-08', { name: 'Ерланов Арман Серикович', bin: '870101300123' }, list[0].amount, `оплата за ${c.name.replace(/[«»]/g, '')} QR меню`); break; // платит владелец ИП с личного ИИН
    case 4: pay('2026-11-09', { name: 'ТОО «Food Group Holding»', bin: '150540011111' }, list[0].amount, `Оплата по счету ${list[0].number} за ${c.name}`); break; // платит головная компания
    case 6: pay('2026-11-10', c, list[0].amount, 'Оплата за услуги'); break;                                                   // без номера, сумма уникальна
    case 7: pay('2026-11-12', c, list[0].amount, `Оплата по счету №${list[0].number}`);
      pay('2026-11-13', c, list[0].amount, `Оплата по счету №${list[0].number}`); break;                                       // двойная оплата
    case 8: pay('2026-11-14', c, list[0].amount + 5000, `Оплата сч ${list[0].number}`); break;                                 // переплата
    case 9: pay('2026-11-11', { name: c.name, bin: '' }, list[0].amount, `Оплата счета ${list[0].number} QrPay`); break;      // в выписке нет БИН
    case 10: pay('2026-11-15', c, 17000, 'оплата QrPay'); break;                                                               // сумма ни с чем не сходится
    case 11: break; case 12: break;                                                                                            // не заплатили
    default: list.forEach((x, k) => pay(`2026-11-${String(4 + (i + k) % 12).padStart(2, '0')}`, c, x.amount, styles[(i + 2 * k) % styles.length](x)));
  }
});
// 3) декабрь: часть оплатили к 14.12
clients.forEach((c, i) => { if (i % 3 === 0 && i !== 2) ofClient(i, '12').forEach(x => pay(`2026-12-${String(3 + i % 9).padStart(2, '0')}`, c, x.amount, styles[i % styles.length](x))); });
// прочие поступления
pay('2026-11-30', { name: OWN.name, bin: OWN.bin }, 1500000, 'Перевод собственных средств с текущего счета', { knp: '342' });
pay('2026-12-02', { name: 'Кенжебаев Нурлан', bin: '910505350777' }, 49000, 'Оплата за подписку', { knp: '859' });

// ---------- выгрузка в 1С ----------
function to1C(list) {
  const L = ['1CClientBankExchange', 'ВерсияФормата=1.02', 'Кодировка=Windows', 'Отправитель=Kaspi Business (демо)', 'Получатель=Бухгалтерия для Казахстана',
    'ДатаСоздания=14.12.2026', 'ДатаНачала=01.09.2026', 'ДатаКонца=14.12.2026', `РасчСчет=${OWN.iik}`, 'СекцияРасчСчет', 'ДатаНачала=01.09.2026', 'ДатаКонца=14.12.2026', `РасчСчет=${OWN.iik}`, 'КонецРасчСчет'];
  const d = s => s.split('-').reverse().join('.');
  for (const p of list) {
    L.push('СекцияДокумент=Платежное поручение', `Номер=${p.docNo}`, `Дата=${d(p.date)}`, `Сумма=${p.amount.toFixed(2)}`,
      `ПлательщикИИК=KZ${String(100000000000000000 + Number(p.docNo) * 7777).slice(0, 18)}`, `Плательщик1=${p.payerName}`, `ПлательщикБИН_ИИН=${p.payerBIN}`, 'ПлательщикБанк1=АО «Kaspi Bank»',
      `ПолучательИИК=${OWN.iik}`, `Получатель1=${OWN.name}`, `ПолучательБИН_ИИН=${OWN.bin}`, `ДатаПоступило=${d(p.date)}`, `КНП=${p.knp}`, 'КОд=17', 'КБе=17',
      `НазначениеПлатежа=${p.purpose}`, 'КонецДокумента');
  }
  // исходящий платёж — должен быть пропущен
  L.push('СекцияДокумент=Платежное поручение', 'Номер=77', 'Дата=10.12.2026', 'Сумма=250000.00', `ПлательщикИИК=${OWN.iik}`, `Плательщик1=${OWN.name}`, `ПлательщикБИН_ИИН=${OWN.bin}`,
    'ПолучательИИК=KZ11111111111111111', 'Получатель1=ТОО «Хостинг»', 'ПолучательБИН_ИИН=120000000777', 'ДатаСписано=10.12.2026', 'НазначениеПлатежа=Оплата хостинга', 'КонецДокумента');
  L.push('КонецФайла');
  return L.join('\r\n');
}

const out = path.join(__dirname, '..', 'samples');
fs.mkdirSync(path.join(out, 'vypiski'), { recursive: true });
const invRows = [['№', 'Номер счёта', 'Дата счёта', 'Клиент', 'БИН/ИИН', 'Сумма к оплате', 'Срок оплаты', 'Примечание']]
  .concat(invoices.map((x, i) => [i + 1, x.number, x.date.split('-').reverse().join('.'), x.clientName, x.clientBIN, x.amount.toFixed(2).replace('.', ','), x.dueDate.split('-').reverse().join('.'), x.note]));
fs.writeFileSync(path.join(out, 'reestr_schetov.csv'), S.toCSV(invRows));
const txt = to1C(pays);
fs.writeFileSync(path.join(out, 'vypiski', 'vypiska_kaspi_1c.txt'), txt);
const payRows = [['Выписка по счету ' + OWN.iik], ['Период: 01.09.2026 — 14.12.2026'], [],
  ['Дата операции', '№ документа', 'Отправитель', 'БИН/ИИН отправителя', 'Дебет', 'Кредит', 'Назначение платежа', 'КНП']]
  .concat(pays.map(p => [p.date.split('-').reverse().join('.'), p.docNo, p.payerName, p.payerBIN, '', p.amount.toFixed(2).replace('.', ','), p.purpose, p.knp]))
  .concat([['10.12.2026', '77', OWN.name, OWN.bin, '250000,00', '', 'Оплата хостинга', '859'], [], ['', '', '', '', 'Итого', pays.reduce((a, p) => a + p.amount, 0).toFixed(2).replace('.', ',')]]);
fs.writeFileSync(path.join(out, 'vypiski', 'vypiska_kaspi.csv'), S.toCSV(payRows));
fs.writeFileSync(path.join(__dirname, '..', 'app', 'demo.js'),
  '// Демонстрационные данные (вымышленные компании). Сгенерировано cli/make_demo.js\n' +
  'window.DEMO = ' + JSON.stringify({ ownBIN: OWN.bin, today: '2026-12-14', invoicesCSV: S.toCSV(invRows), statement1C: txt }) + ';\n');
console.log(`счетов: ${invoices.length}, поступлений: ${pays.length}`);
