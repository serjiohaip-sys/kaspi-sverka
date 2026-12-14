#!/usr/bin/env node
/*
 * Несколько компаний на одном сервере (мультитенантность).
 * Каждая компания — своя папка с config.json, своими выписками и результатами; данные компаний не пересекаются.
 *
 *   companies/
 *     item-technology/config.json   (inbox: ./inbox, out: ./out, sheet: {...}, telegram: {...})
 *     other-company/config.json
 *
 *   node cli/run-all.js companies            — прогон всех компаний (для cron / Планировщика)
 *   node cli/run-all.js companies --digest   — то же + сводка за день каждой компании
 * Компании обрабатываются по очереди в отдельных процессах: ошибка одной не останавливает остальные.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const extra = process.argv.slice(3).filter(a => a === '--digest');
if (!dir) { console.log('Использование: node cli/run-all.js <папка компаний> [--digest]'); process.exit(2); }
const root = path.resolve(dir);
const list = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'config.json'))).map(d => d.name).sort();
if (!list.length) { console.log('В папке нет компаний с config.json'); process.exit(1); }
let failed = 0;
for (const name of list) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'reconcile.js'), '--config', path.join(root, name, 'config.json'), ...extra], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; console.log(`[${name}] завершилось с ошибкой (код ${r.status})`); }
}
console.log(`Компаний: ${list.length}, с ошибками: ${failed}`);
process.exit(failed ? 1 : 0);
