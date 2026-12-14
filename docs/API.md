# API и форматы данных

## 1. Движок сверки `app/engine.js`

Один файл без зависимостей; работает в браузере (`window.KaspiSverka`) и в Node (`require('./app/engine.js')`).

| Функция | Назначение |
|---|---|
| `parseFile(name, bytes, {expect, ownBIN, inflateRaw})` | разбор файла: 1С (`1CClientBankExchange`), CSV, XLSX. `expect`: `'payments'` или `'invoices'`. Возвращает `{format, payments}` или `{format, invoices}` |
| `paymentsFromRows(rows, ownBIN)`, `invoicesFromRows(rows)` | то же из уже прочитанной таблицы (массив строк) |
| `reconcile(state)` | главный расчёт. `state = {invoices, payments, decisions, aliases, settings}` → `{payments, invoices, clients, summary}` |
| `registryRows(res)`, `paymentRows(res)` | таблицы для выгрузки в CSV/Excel |
| `registryUpdates(res)` | строки для записи в реестр: `{number, status, paidDate, paid, remaining, payments, method}` |
| `journalDiff(prevMarks, res, at, by)` | события журнала с прошлого расчёта → `{events, marks}` |
| `journalRows(events)` | журнал как таблица |
| `digest(res, day)` | сводка за день → `{day, paid, review, overdue, text}` |
| `toCSV(rows)` | CSV с `;`, UTF-8 с BOM (открывается в Excel) |

### Счёт (invoice)
```js
{ number: 'QP-401', date: '2026-09-01', clientName: 'ТОО «…»', clientBIN: '123456789012',
  amount: 150000, dueDate: '2026-09-10', paidBefore: 0 }
```
### Поступление (payment)
```js
{ id: 'f3a1…', date: '2026-09-06', docNo: '1053', amount: 150000, payerName: 'ТОО «…»',
  payerBIN: '123456789012', purpose: 'Оплата по счету QP-401 от 01.09.2026' }
```
`id` — хэш даты, номера, суммы, БИН и назначения (`paymentId(p)`): одна и та же операция из разных выписок не задваивается.

### Решения бухгалтера (`decisions[paymentId]`)
```js
{ type: 'allocate', alloc: [{ number: 'QP-401', amount: 100000 }, { number: 'QP-402', amount: 50000 }], at: ISO }
{ type: 'ignore', at: ISO }      // не относится к счетам
{ type: 'review' }               // вернуть на проверку, даже если было сопоставлено автоматически
```
`alloc: []` — весь платёж записывается авансом клиента.
`aliases['bin:<БИН плательщика>' | 'name:<название>'] = '<БИН клиента>'` — «этот плательщик платит за этого клиента».

### Настройки (`settings`)
| Поле | По умолчанию | Смысл |
|---|---|---|
| `ownBIN` | — | БИН своей компании: исходящие и свои переводы не сопоставляются |
| `autoThreshold` | 0.85 | уверенность, с которой счёт закрывается без человека |
| `tolerance` | 1 | допуск по сумме, ₸ |
| `ignoreBINs` | [] | плательщики, не относящиеся к счетам (возвраты, аренда и т. п.) |
| `maxSubset` | 16 | глубина подбора «один платёж за несколько счетов» |
| `today` | сегодня | дата расчёта просрочки |

### Правила сопоставления и уверенность
Каждому платежу присваивается правило (`rule`) и уверенность `confidence`; при `confidence ≥ autoThreshold` и отсутствии конфликтов счёт закрывается автоматически, иначе платёж уходит в очередь «На проверке» с предложенным вариантом (`plan`) и альтернативами.

| Правило | Уверенность | Когда |
|---|---|---|
| REF_EXACT | 0.99 | номер счёта в назначении, БИН и сумма совпали |
| REF_EXACT_NOBIN | 0.93 / 0.88 | номер и сумма совпали, БИН не указан (выше, если похоже название) |
| SUBSET_FIFO | 0.9 / 0.86 | один платёж = несколько самых ранних счетов клиента (ниже, если вариантов несколько) |
| AMT_UNIQUE | 0.88 | номера нет, у клиента один открытый счёт на эту сумму |
| REF_PARTIAL, REF_MULTI_PARTIAL, REF_OVER | ниже порога | частичная оплата / недостача / переплата |
| REF_ALREADY_PAID | ниже порога | счёт уже оплачен — возможна двойная оплата |
| REF_OTHER_PAYER, UNKNOWN_PAYER | ниже порога | платит другое лицо / плательщик не найден (подсказка — клиенты, упомянутые в назначении) |
| AMT_SAME, SUBSET_OTHER, FIFO_PARTIAL, OVER_TOTAL, NO_OPEN | ниже порога | неоднозначно |
| MANUAL, IGNORED | — | решение бухгалтера |

Полный список с текстами — `RULES` в движке.

## 2. Автоматический режим `cli/reconcile.js`

```bash
node cli/reconcile.js --config companies/<код>/config.json [--digest] [--watch]
node cli/reconcile.js --invoices реестр.xlsx --inbox ./inbox --out ./out [--own-bin БИН] [--digest]
```

| Параметр | config.json | Описание |
|---|---|---|
| `--invoices` | `invoices` | реестр файлом (XLSX/CSV) |
| `--sheet-url`, `--sheet-token` (или `SHEET_TOKEN`) | `sheet.url`, `sheet.token` / `sheet.tokenEnv` | реестр в Google Таблице |
| `--inbox` | `inbox` | папка выписок (.txt 1С, .csv, .xlsx) и копий данных веб-интерфейса (.json) |
| `--out` | `out` | папка результатов |
| `--own-bin` | `ownBIN` | БИН компании |
| `--webhook` | `webhook` | URL для уведомлений |
| `--telegram-token` (или `TELEGRAM_BOT_TOKEN`), `--telegram-chat` (или `TELEGRAM_CHAT_ID`) | `telegram.token` / `telegram.tokenEnv`, `telegram.chat` | сводка в Telegram |
| `--today`, `--day` | `today` | дата расчёта / день сводки |
| — | `settings` | настройки движка (см. выше) |
| `--digest` | — | сформировать и отправить сводку за день |
| `--watch` | — | следить за папкой и реестром, пересчитывать при изменениях |

Несколько компаний: `node cli/run-all.js companies [--digest]` — обрабатывает каждую подпапку с `config.json`; код выхода 1, если хоть одна не обработана.

### Файлы в `out/`
| Файл | Содержимое |
|---|---|
| `state.json` | накопленные поступления, решения бухгалтера, псевдонимы, обработанные файлы, последние отметки (для журнала) |
| `journal.csv` | журнал всех авто- и ручных отметок (дописывается) |
| `reestr_so_statusami.csv` | реестр с колонками статуса |
| `postupleniya.csv`, `na_proverku.csv` | все поступления / очередь на проверку |
| `debitorka.csv` | долг по клиентам, просрочка |
| `svodka_ГГГГ-ММ-ДД.txt` | сводка за день |
| `result.json` | полный результат `reconcile` |

### Перенос решений из веб-интерфейса
В веб-интерфейсе: ⚙ → «Сохранить копию данных». Положите полученный `.json` в `inbox`: при следующем запуске решения бухгалтера и псевдонимы плательщиков переносятся в `state.json` (более позднее решение по одному платежу побеждает), отметки попадают в журнал с подписью «бухгалтер».

### Webhook
`POST` JSON (content-type `text/plain`, чтобы его принимал и Apps Script):
```json
{
  "type": "update" | "digest",
  "company": "ТОО «Пример»",
  "summary": { "payments": 85, "auto": 78, "manual": 0, "review": 6, "ignored": 1, "autoRate": 0.93, "invoices": 110, "paid": 83, "receivable": 1111000, "overdue": 1038500, "aging": {…}, "today": "2026-12-14" },
  "newPayments": 12,
  "newReview": [{ "date": "2026-12-14", "docNo": "1053", "amount": 25000, "payer": "…", "payerBIN": "…", "purpose": "…", "reason": "…", "proposal": [{ "number": "QP-460", "amount": 25000 }] }],
  "digest": { "day": "2026-12-14", "paid": [...], "review": [...], "overdue": [...], "text": "…" }
}
```
Отправляется, если есть новые поступления, новые спорные платежи или запрошена сводка.

## 3. Google Таблица (Apps Script `integrations/google-sheets/Code.gs`)

| Запрос | Ответ |
|---|---|
| `GET <url>?token=T` | `{ok: true, sheet: 'Счета', values: [[заголовки], [строка], …]}` |
| `POST <url>` тело `{token, updates: registryUpdates(res), journal: events}` | `{ok: true, updated, addedColumns, skippedManual, journal}` |
| ошибка | `{ok: false, error: '…'}` |

Установка — `integrations/google-sheets/README.md`.

## 4. Журнал — поля события
`at` (локальное время), `by` («автоматически» / «бухгалтер»), `event` («Оплата отмечена автоматически», «Оплата подтверждена вручную», «Платёж отмечен как не относящийся к счетам», «Отметка изменена: A → B», «Отметка снята»), `number`, `client`, `amount`, `payDate`, `docNo`, `payer`, `rule`, `pid`.
