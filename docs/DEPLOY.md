# Развёртывание

Сервис состоит из двух частей, обе без внешних зависимостей (нужен только Node.js 18+):

| Часть | Для чего | Где работает |
|---|---|---|
| Веб-интерфейс `app/` | разбор спорных платежей, отчёты, ручная сверка | браузер бухгалтера; статические файлы на любом веб-сервере |
| Автоматический режим `cli/` | ежедневная сверка, запись в реестр, сводка в Telegram | сервер компании или ПК бухгалтерии |

## 1. Размещение данных в РК

Сервис не отправляет данные третьим лицам, кроме выбранных вами каналов (Google Таблица, Telegram, ваш webhook).
- **Сервер.** Виртуальная машина в казахстанском ЦОД (например, PS Cloud, Kazteleport, облако «Казахтелеком») или сервер в офисе. Выписки, `state.json`, журнал и отчёты хранятся только на нём.
- **Веб-интерфейс.** Можно открывать с GitHub Pages: данные при этом всё равно не покидают компьютер, всё считается в браузере и хранится в его памяти (localStorage). Если по политике компании не допускается и загрузка самой страницы с зарубежного хостинга, разместите папку `app/` на внутреннем веб-сервере (nginx, IIS) — сборка не нужна.
- **Google Таблица** хранится у Google. Если реестр должен быть только в РК, используйте реестр файлом (XLSX/CSV) на сервере или выгрузку из 1С вместо Google Таблицы.

## 2. Доступ к банку: только чтение

Сервису нужна только **выписка**. Платежи он не создаёт и доступа на подпись не требует.
- Сейчас: бухгалтер выгружает выписку из Kaspi Pay / Kaspi Business («Выписка» → формат 1С или Excel) и кладёт в папку `inbox` (вручную или через общую папку). Ключи ЭЦП и пароли от банка сервису не передаются.
- При подключении банковского API (см. `docs/KANALY_VYPISOK.md`) используйте отдельного пользователя/ключ с ролью «просмотр выписки», без права подписи платежей. Ключ хранится в переменной окружения или менеджере секретов, не в `config.json` и не в git.

## 3. Установка на сервер (Linux)

```bash
sudo useradd -m -s /bin/bash sverka
sudo -u sverka git clone https://github.com/serjiohaip-sys/kaspi-sverka.git /home/sverka/kaspi-sverka
cd /home/sverka/kaspi-sverka && npm test
```

Компании описываются папками `companies/<код>/config.json` (образец — `companies/config.example.json`):

```json
{
  "name": "ТОО «Пример»",
  "ownBIN": "123456789012",
  "sheet": { "url": "https://script.google.com/macros/s/…/exec", "tokenEnv": "PRIMER_SHEET_TOKEN" },
  "inbox": "./inbox",
  "out": "./out",
  "telegram": { "tokenEnv": "PRIMER_TELEGRAM_TOKEN", "chat": "-1001234567890" },
  "settings": { "autoThreshold": 0.85 }
}
```

Пути считаются от папки компании. Вместо `sheet` можно указать `"invoices": "./reestr.xlsx"`.

Секреты — в файл `/etc/kaspi-sverka.env` (права 600, владелец root):

```
PRIMER_SHEET_TOKEN=…
PRIMER_TELEGRAM_TOKEN=…
```

### Ежедневный запуск (systemd timer)

`/etc/systemd/system/kaspi-sverka.service`:
```ini
[Unit]
Description=Сверка оплат Kaspi
[Service]
Type=oneshot
User=sverka
WorkingDirectory=/home/sverka/kaspi-sverka
EnvironmentFile=/etc/kaspi-sverka.env
ExecStart=/usr/bin/node cli/run-all.js companies --digest
```

`/etc/systemd/system/kaspi-sverka.timer`:
```ini
[Unit]
Description=Сверка оплат Kaspi каждый будний день
[Timer]
OnCalendar=Mon..Fri 09:00,13:00,18:00 Asia/Almaty
Persistent=true
[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now kaspi-sverka.timer
```

Сводка в Telegram уходит при каждом запуске с `--digest`; если нужна одна в день, сделайте второй таймер: днём без `--digest`, вечером с ним.

Для мгновенной реакции на новые выписки можно вместо таймера держать постоянный процесс на одну компанию: `node cli/reconcile.js --config companies/<код>/config.json --watch` (как `Type=simple`, `Restart=always`).

### Windows (ПК бухгалтерии)

Планировщик заданий → Создать задачу → Триггер «Ежедневно 18:00» → Действие: `node.exe`, аргументы `cli\run-all.js companies --digest`, рабочая папка — папка сервиса. Секреты — в переменных среды пользователя.

## 4. Telegram

1. Создайте бота у @BotFather, получите токен.
2. Добавьте бота в чат бухгалтерии; узнайте `chat_id` (например, через @getidsbot).
3. Токен — в переменную окружения, имя переменной — в `telegram.tokenEnv`, `chat_id` — в `telegram.chat`.

## 5. Резервные копии

На сервере сохраняйте ежедневно папки `companies/*/` (в них `state.json`, `journal.csv`, `out/`, `inbox/`). Например:
```bash
tar czf /backup/sverka-$(date +%F).tgz -C /home/sverka/kaspi-sverka companies
```
В веб-интерфейсе — ⚙ → «Сохранить копию данных» (JSON-файл) и «Восстановить».

## 6. Обновление

```bash
cd /home/sverka/kaspi-sverka && git pull && npm test
```
Форматы `state.json`, `journal.csv` и колонки реестра совместимы между версиями 1.x.

## 7. Мониторинг

`run-all.js` завершается с кодом 1, если хоть одна компания не обработана, и пишет причину в stdout — это видно в `journalctl -u kaspi-sverka`. Для оповещения о сбоях используйте `OnFailure=` в systemd или webhook.
