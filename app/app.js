/* Интерфейс сверки. Данные хранятся только в этом браузере (localStorage). */
(function () {
  'use strict';
  const S = window.Sverka;
  const PKEY = 'kaspi-sverka-profiles';
  const keyOf = id => id === 'main' ? 'kaspi-sverka-v1' : 'kaspi-sverka-v1:' + id; // 'main' — ключ первой версии, старые данные сохраняются
  let profiles = (() => { try { const p = JSON.parse(localStorage.getItem(PKEY)); if (p && p.list && p.list.length) return p; } catch (e) { /* нет профилей */ } return { current: 'main', list: [{ id: 'main', name: 'Моя компания' }] }; })();
  const KEY = () => keyOf(profiles.current);
  const saveProfiles = () => { try { localStorage.setItem(PKEY, JSON.stringify(profiles)); } catch (e) { /* хранилище недоступно */ } };
  let actor = 'автоматически'; // кто совершил последнее действие — для журнала
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => (Math.round(n * 100) / 100).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' ₸';
  const d = iso => iso ? iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4) : '—';
  const pct = x => Math.round(x * 100) + '%';

  let state = load();
  let res = null;
  const ui = { tab: 'review', payFilter: 'all', payQ: '', invFilter: 'all', invQ: '', extra: {} };

  function blank() { return { invoices: [], payments: [], decisions: {}, aliases: {}, settings: Object.assign({}, S.DEFAULTS, { today: null }), files: [], journal: [], marks: {} }; }
  function load() {
    try { const s = JSON.parse(localStorage.getItem(KEY())); if (s && s.invoices) return Object.assign(blank(), s); } catch (e) { /* повреждённые данные — начинаем заново */ }
    return blank();
  }
  function save() {
    try { localStorage.setItem(KEY(), JSON.stringify(state)); }
    catch (e) { toast('Не удалось сохранить в браузере: ' + e.message); }
  }
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 3200); }

  // ---------- загрузка файлов ----------
  const inflateRaw = async bytes => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  async function handleFiles(list) {
    const msgs = [];
    for (const f of list) {
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const r = await S.parseFile(f.name, bytes, { ownBIN: state.settings.ownBIN, inflateRaw });
        msgs.push(addParsed(r, f.name));
      } catch (e) { msgs.push(`${f.name}: ${e.message}`); }
    }
    save(); refresh(); toast(msgs.join(' · '));
  }
  function addParsed(r, name) {
    if (r.kind === 'invoices') {
      const byNo = new Map(state.invoices.map((x, i) => [x.number, i]));
      let added = 0, updated = 0;
      for (const x of r.invoices) { if (byNo.has(x.number)) { state.invoices[byNo.get(x.number)] = x; updated++; } else { state.invoices.push(x); added++; } }
      state.files.push({ name, kind: 'invoices', n: r.invoices.length, at: new Date().toISOString() });
      return `${name}: счетов новых ${added}, обновлено ${updated}`;
    }
    const have = new Set(state.payments.map(p => p.id));
    let added = 0;
    for (const p of r.payments) { p.id = S.paymentId(p); if (!have.has(p.id)) { state.payments.push(p); have.add(p.id); added++; } }
    if (r.header && r.header.ownBIN && !state.settings.ownBIN) state.settings.ownBIN = r.header.ownBIN;
    state.files.push({ name, kind: 'payments', n: r.payments.length, at: new Date().toISOString() });
    return `${name} (${r.format}): новых поступлений ${added} из ${r.payments.length}` + (r.skippedOut ? `, исходящих пропущено ${r.skippedOut}` : '');
  }
  async function loadDemo() {
    state = blank();
    state.settings.ownBIN = DEMO.ownBIN; state.settings.today = DEMO.today;
    const enc = new TextEncoder();
    addParsed(await S.parseFile('reestr_schetov.csv', enc.encode(DEMO.invoicesCSV)), 'Демо: реестр счетов');
    addParsed(await S.parseFile('vypiska.txt', enc.encode(DEMO.statement1C), { ownBIN: DEMO.ownBIN }), 'Демо: выписка 1С');
    save(); ui.tab = 'review'; refresh();
    toast('Загружены демо-данные: 110 счетов и 85 поступлений за сентябрь–декабрь 2026. Сегодня в демо — 14.12.2026');
  }

  // ---------- отрисовка ----------
  function refresh() {
    const hasData = state.invoices.length || state.payments.length;
    $('#empty').hidden = !!hasData; $('#dash').hidden = !hasData; $('#btnExport').disabled = !state.invoices.length; $('#btnDigest').disabled = !hasData;
    renderCompanies();
    if (!hasData) return;
    res = S.reconcile(state);
    const jd = S.journalDiff(state.marks || {}, res, nowLocal(), actor);
    if (jd.events.length) { state.journal = (state.journal || []).concat(jd.events).slice(-5000); state.marks = jd.marks; save(); }
    actor = 'автоматически';
    renderKpis(); renderAging();
    $('#cReview').textContent = res.summary.review || '';
    document.querySelectorAll('[role=tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === ui.tab)));
    ['review', 'payments', 'invoices', 'clients', 'journal'].forEach(t => { $('#p-' + t).hidden = t !== ui.tab; });
    ({ review: renderReview, payments: renderPayments, invoices: renderInvoices, clients: renderClients, journal: renderJournal })[ui.tab]();
  }

  function renderKpis() {
    const s = res.summary;
    const kp = (l, v, sub, cls = '') => `<div class="kpi card ${cls}"><div class="l">${l}</div><div class="v">${v}</div><div class="s">${sub}</div></div>`;
    $('#kpis').innerHTML =
      kp('Поступления', s.payments - s.ignored, money(s.paymentsSum) + (s.ignored ? ` · ещё ${s.ignored} не по счетам` : '')) +
      kp('Сопоставлено автоматически', pct(s.autoRate), `${s.auto} платежей${s.manual ? `, вручную ${s.manual}` : ''}`, 'ok') +
      kp('На проверке', s.review, s.review ? money(s.reviewSum) : 'всё разобрано', s.review ? 'warn' : 'ok') +
      kp('Счета оплачены', `${s.paid} из ${s.invoices}`, `частично ${s.partial}, не оплачено ${s.open}`) +
      kp('Дебиторская задолженность', money(s.receivable), `просрочено ${money(s.overdue)}`, s.overdue ? 'bad' : '');
  }
  function renderAging() {
    const a = res.summary.aging, total = Object.values(a).reduce((x, y) => x + y, 0);
    const keys = Object.keys(a);
    $('#aging').innerHTML = `<div class="head"><b>Структура задолженности по срокам</b><span class="muted">на ${d(res.summary.today)}</span></div>
      <div class="bar" role="img" aria-label="${keys.map(k => `${k}: ${money(a[k])}`).join('; ')}">${total ? keys.map((k, i) => a[k] ? `<span style="width:${(a[k] / total * 100).toFixed(2)}%;background:var(--a${i})" title="${k}: ${money(a[k])}"></span>` : '').join('') : ''}</div>
      <div class="legend">${keys.map((k, i) => `<span><i style="background:var(--a${i})"></i>${k} — <b class="num">${money(a[k])}</b></span>`).join('')}</div>`;
  }

  const ST = { auto: ['b-auto', 'Автоматически'], manual: ['b-manual', 'Вручную'], review: ['b-review', 'На проверке'], ignored: ['b-ignored', 'Не по счетам'] };
  const IST = { open: ['b-open', 'Не оплачен'], partial: ['b-partial', 'Частично'], paid: ['b-paid', 'Оплачен'], overpaid: ['b-overpaid', 'Переплата'] };
  const badge = ([c, t]) => `<span class="badge ${c}">${t}</span>`;
  const invByNo = () => new Map(res.invoices.map(x => [x.number, x]));

  function highlight(text, numbers) {
    const toks = [...new Set(numbers.flatMap(n => [n, n.replace(/^\D+[-\s]?/, '')]).filter(t => t && t.length >= 2))].sort((a, b) => b.length - a.length);
    if (!toks.length) return esc(text);
    const re = new RegExp('(' + toks.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/-/g, '[-\\s]?')).join('|') + ')(?!\\d)', 'g');
    let out = '', last = 0, m;
    while ((m = re.exec(text))) { out += esc(text.slice(last, m.index)) + '<mark>' + esc(m[0]) + '</mark>'; last = m.index + m[0].length; if (!m[0].length) re.lastIndex++; }
    return out + esc(text.slice(last));
  }

  // ---------- проверка ----------
  function renderReview() {
    const items = res.payments.filter(r => r.status === 'review');
    const box = $('#p-review');
    if (!items.length) { box.innerHTML = `<div class="card done"><div class="big">✓</div><h2>Все поступления разобраны</h2><p class="muted">Счета отмечены в реестре — выгрузите его кнопкой «Выгрузить реестр».</p></div>`; return; }
    const IN = invByNo();
    box.innerHTML = `<p class="muted">Здесь только спорные платежи. Отметьте счета, которые закрывает платёж, и подтвердите. Остаток, если он есть, учтётся как аванс клиента.</p>` +
      items.map(r => reviewCard(r, IN)).join('');
    box.querySelectorAll('.rv').forEach(card => wireCard(card, items.find(r => r.payment.id === card.dataset.id)));
  }
  function candidatesFor(r, IN) {
    const nums = new Set([...r.plan.map(a => a.number), ...(r.suggest || []), ...(r.alternatives || []).flat(), ...(ui.extra[r.payment.id] || [])]);
    const bins = new Set([r.payer && r.payer.bin, ...(r.mentioned || [])].filter(Boolean));
    r.plan.forEach(a => { const x = IN.get(a.number); if (x) bins.add(x.clientBIN); });
    for (const x of res.invoices) if (bins.has(x.clientBIN) && x.remaining > 0) nums.add(x.number);
    return [...nums].map(n => IN.get(n)).filter(Boolean).sort((a, b) => (a.clientBIN === b.clientBIN ? 0 : a.clientBIN < b.clientBIN ? -1 : 1) || (a.dueDate < b.dueDate ? -1 : 1));
  }
  function reviewCard(r, IN) {
    const p = r.payment, cands = candidatesFor(r, IN);
    const planned = new Map(r.plan.map(a => [a.number, a.amount]));
    // неизвестный плательщик: если первый предложенный счёт ровно на сумму платежа — отмечаем его
    if (!planned.size && r.suggest && r.suggest.length) { const f = IN.get(r.suggest[0]); if (f && Math.abs(f.remaining - p.amount) < 0.01) planned.set(f.number, f.remaining); }
    const sugg = new Set([...(r.suggest || [])]);
    const payerKnown = r.payer && r.payer.via === 'БИН';
    const rows = cands.map(x => {
      const on = planned.has(x.number);
      const val = on ? planned.get(x.number) : Math.min(x.remaining || x.amount, p.amount);
      return `<label class="${on ? 'sel' : ''}"><input type="checkbox" data-no="${esc(x.number)}" ${on ? 'checked' : ''}>
        <span><b>${esc(x.number)}</b> · ${esc(x.clientName)} ${sugg.has(x.number) && !on ? '<span class="sugg">предложено</span>' : ''}<br><small>от ${d(x.date)}, срок ${d(x.dueDate)} · ${badge(IST[x.status])}</small></span>
        <span class="num small">остаток<br>${money(x.remaining)}</span>
        <input type="number" min="0" step="0.01" value="${val}" aria-label="Сумма на счёт ${esc(x.number)}" data-amt="${esc(x.number)}"></label>`;
    }).join('') || '<p class="muted" style="padding:10px">Подходящих открытых счетов не найдено — найдите счёт по номеру или клиенту ниже.</p>';
    const refNos = cands.map(x => x.number);
    return `<article class="rv card" data-id="${p.id}">
      <div>
        <div class="reason">⚠ ${esc(r.ruleText)}</div>
        <div class="amt">${money(p.amount)}</div>
        <dl><dt>Дата, № п/п</dt><dd>${d(p.date)} · № ${esc(p.docNo || '—')}</dd>
          <dt>Плательщик</dt><dd>${esc(p.payerName || '—')}</dd>
          <dt>БИН/ИИН</dt><dd>${esc(p.payerBIN || 'не указан')}${r.payer ? ` <small>· клиент найден: ${esc(r.payer.via)}</small>` : ''}</dd>
          <dt>Назначение</dt><dd>${highlight(p.purpose || '—', refNos)}</dd>
          ${p.knp ? `<dt>КНП</dt><dd>${esc(p.knp)}</dd>` : ''}</dl>
      </div>
      <div>
        <div class="pick">${rows}</div>
        <div class="add"><input type="search" placeholder="Добавить счёт: номер, клиент или БИН" list="dl-${p.id}" data-add><datalist id="dl-${p.id}"></datalist></div>
        <div class="foot"><span class="left" data-left></span>
          ${!payerKnown && p.payerBIN || !payerKnown && p.payerName ? `<label class="chk"><input type="checkbox" data-remember ${r.rule === 'UNKNOWN_PAYER' && (r.mentioned || []).length ? 'checked' : ''}> запомнить: платежи от ${esc(/[«"]/.test(p.payerName) ? p.payerName : '«' + (p.payerName || p.payerBIN) + '»')} — за этого клиента</label>` : ''}
        </div>
        <div class="row wrap" style="margin-top:10px">
          <button class="btn primary" data-act="ok">Подтвердить</button>
          <button class="btn" data-act="ignore">Не относится к счетам</button>
          ${r.forced ? '<button class="btn" data-act="unforce">Вернуть автоматическое решение</button>' : ''}
        </div>
      </div></article>`;
  }
  function wireCard(card, r) {
    const p = r.payment;
    const update = () => {
      let sum = 0;
      card.querySelectorAll('.pick label').forEach(l => {
        const cb = l.querySelector('input[type=checkbox]'); if (!cb) return;
        l.classList.toggle('sel', cb.checked);
        if (cb.checked) sum += parseFloat(l.querySelector('[data-amt]').value) || 0;
      });
      sum = Math.round(sum * 100) / 100;
      const left = Math.round((p.amount - sum) * 100) / 100;
      card.querySelector('[data-left]').innerHTML = left < 0 ? `Распределено <b class="bad">${money(sum)}</b> — больше суммы платежа на ${money(-left)}`
        : left > 0 ? `Распределено ${money(sum)} · остаток <b>${money(left)}</b> учтётся как аванс` : `Распределено <b class="ok">${money(sum)}</b> — ровно сумма платежа`;
      card.querySelector('[data-act=ok]').disabled = left < -0.005;
    };
    card.addEventListener('input', update); update();
    const add = card.querySelector('[data-add]'), dl = card.querySelector('datalist');
    add.addEventListener('input', () => {
      const q = add.value.trim().toLowerCase();
      const hit = res.invoices.find(x => x.number.toLowerCase() === q);
      if (hit) { (ui.extra[p.id] = ui.extra[p.id] || []).push(hit.number); refresh(); return; }
      if (q.length < 2) { dl.innerHTML = ''; return; }
      dl.innerHTML = res.invoices.filter(x => x.remaining > 0 && (x.number.toLowerCase().includes(q) || x.clientName.toLowerCase().includes(q) || x.clientBIN.includes(q)))
        .slice(0, 12).map(x => `<option value="${esc(x.number)}">${esc(x.clientName)} · ${money(x.remaining)}</option>`).join('');
    });
    card.querySelector('[data-act=ok]').addEventListener('click', () => {
      const alloc = [];
      card.querySelectorAll('.pick label').forEach(l => { const cb = l.querySelector('input[type=checkbox]'); if (cb && cb.checked) { const a = parseFloat(l.querySelector('[data-amt]').value) || 0; if (a > 0) alloc.push({ number: cb.dataset.no, amount: a }); } });
      const btn = card.querySelector('[data-act=ok]');
      if (!alloc.length && !btn.dataset.sure) { btn.dataset.sure = '1'; btn.textContent = 'Учесть весь платёж как аванс?'; return; }
      state.decisions[p.id] = { type: 'allocate', alloc, at: new Date().toISOString() }; actor = 'бухгалтер';
      const rem = card.querySelector('[data-remember]');
      if (rem && rem.checked && alloc.length) {
        const IN = invByNo(); const bins = new Set(alloc.map(a => IN.get(a.number).clientBIN));
        if (bins.size === 1) { const key = p.payerBIN ? 'bin:' + p.payerBIN : 'name:' + S.normName(p.payerName); state.aliases[key] = [...bins][0]; }
      }
      save(); refresh(); toast(alloc.length ? `Подтверждено: ${alloc.map(a => a.number).join(', ')}` : 'Платёж учтён как аванс');
    });
    card.querySelector('[data-act=ignore]').addEventListener('click', () => { state.decisions[p.id] = { type: 'ignore', at: new Date().toISOString() }; actor = 'бухгалтер'; save(); refresh(); toast('Платёж отмечен как не относящийся к счетам'); });
    const un = card.querySelector('[data-act=unforce]');
    if (un) un.addEventListener('click', () => { delete state.decisions[p.id]; actor = 'бухгалтер'; save(); refresh(); });
  }

  // ---------- поступления ----------
  function renderPayments() {
    const f = ui.payFilter, q = ui.payQ.toLowerCase();
    const list = res.payments.filter(r => (f === 'all' || r.status === f) && (!q || [r.payment.payerName, r.payment.payerBIN, r.payment.purpose, r.payment.docNo, ...r.plan.map(a => a.number)].join(' ').toLowerCase().includes(q)))
      .slice().sort((a, b) => a.payment.date < b.payment.date ? 1 : -1);
    $('#p-payments').innerHTML = `<div class="toolbar">
        <input type="search" id="payQ" placeholder="Поиск: плательщик, БИН, назначение, счёт" value="${esc(ui.payQ)}">
        <select id="payF" aria-label="Статус"><option value="all">Все статусы</option>${Object.keys(ST).map(k => `<option value="${k}" ${f === k ? 'selected' : ''}>${ST[k][1]}</option>`).join('')}</select>
        <span class="muted">${list.length} из ${res.payments.length}</span><span style="flex:1"></span>
        <button class="btn sm" id="expPay">Выгрузить поступления</button></div>
      <div class="tablewrap card"><table><thead><tr><th>Дата</th><th>Плательщик</th><th class="num">Сумма</th><th>Назначение платежа</th><th>Статус</th><th>Счета</th><th></th></tr></thead><tbody>
      ${list.map(r => `<tr><td>${d(r.payment.date)}<br><small>№ ${esc(r.payment.docNo || '—')}</small></td>
        <td>${esc(r.payment.payerName || '—')}<br><small>${esc(r.payment.payerBIN || 'БИН не указан')}</small></td>
        <td class="num">${money(r.payment.amount)}</td><td class="purpose">${esc(r.payment.purpose)}</td>
        <td>${badge(ST[r.status])}<br><small title="${esc(r.ruleText)}">${esc(r.ruleText)}${r.status === 'auto' || r.status === 'review' ? ` · ${pct(r.confidence)}` : ''}</small></td>
        <td>${r.plan.map(a => `${esc(a.number)} <small>${money(a.amount)}</small>`).join('<br>') || '—'}${r.advance && r.status !== 'ignored' && r.status !== 'review' ? `<br><small>аванс ${money(r.advance)}</small>` : ''}</td>
        <td>${r.status === 'auto' ? `<button class="btn sm" data-recheck="${r.payment.id}">На проверку</button>` : r.status === 'manual' || r.status === 'ignored' && state.decisions[r.payment.id] ? `<button class="btn sm" data-undo="${r.payment.id}">Отменить решение</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>`;
    $('#payQ').addEventListener('input', e => { ui.payQ = e.target.value; renderPaymentsKeepFocus('#payQ'); });
    $('#payF').addEventListener('change', e => { ui.payFilter = e.target.value; renderPayments(); });
    $('#expPay').addEventListener('click', () => download('postupleniya_' + stamp() + '.csv', S.toCSV(S.paymentRows(res))));
    $('#p-payments').querySelectorAll('[data-undo]').forEach(b => b.addEventListener('click', () => { delete state.decisions[b.dataset.undo]; actor = 'бухгалтер'; save(); refresh(); toast('Решение отменено — платёж снова разобран автоматически'); }));
    $('#p-payments').querySelectorAll('[data-recheck]').forEach(b => b.addEventListener('click', () => { state.decisions[b.dataset.recheck] = { type: 'review' }; actor = 'бухгалтер'; save(); refresh(); toast('Платёж перенесён на проверку'); }));
  }
  function renderPaymentsKeepFocus(sel) { const el = $(sel), pos = el.selectionStart; renderPayments(); const n = $(sel); n.focus(); n.setSelectionRange(pos, pos); }

  // ---------- счета ----------
  function renderInvoices() {
    const f = ui.invFilter, q = ui.invQ.toLowerCase();
    const list = res.invoices.filter(x => (f === 'all' || (f === 'overdue' ? x.overdueDays > 0 : x.status === f)) && (!q || [x.number, x.clientName, x.clientBIN].join(' ').toLowerCase().includes(q)));
    $('#p-invoices').innerHTML = `<div class="toolbar">
        <input type="search" id="invQ" placeholder="Поиск: номер, клиент, БИН" value="${esc(ui.invQ)}">
        <select id="invF" aria-label="Статус"><option value="all">Все счета</option><option value="overdue" ${f === 'overdue' ? 'selected' : ''}>Просроченные</option>${Object.keys(IST).map(k => `<option value="${k}" ${f === k ? 'selected' : ''}>${IST[k][1]}</option>`).join('')}</select>
        <span class="muted">${list.length} из ${res.invoices.length}</span></div>
      <div class="tablewrap card"><table><thead><tr><th>Счёт</th><th>Клиент</th><th class="num">Сумма</th><th>Срок</th><th>Статус</th><th class="num">Оплачено</th><th class="num">Остаток</th><th>Оплаты</th></tr></thead><tbody>
      ${list.map(x => `<tr><td><b>${esc(x.number)}</b><br><small>от ${d(x.date)}</small></td><td>${esc(x.clientName)}<br><small>${esc(x.clientBIN)}</small></td>
        <td class="num">${money(x.amount)}</td><td>${d(x.dueDate)}${x.overdueDays ? `<br>${badge(['b-overdue', 'просрочка ' + x.overdueDays + ' дн.'])}` : ''}</td>
        <td>${badge(IST[x.status])}${x.paidDate ? `<br><small>${d(x.paidDate)}</small>` : ''}</td><td class="num">${money(x.paid)}</td><td class="num">${x.remaining ? money(x.remaining) : '—'}</td>
        <td><small>${x.allocs.map(a => `${d(a.date)} № ${esc(a.docNo || '—')}: ${money(a.amount)} ${a.status === 'manual' ? '(вручную)' : ''}`).join('<br>') || '—'}</small></td></tr>`).join('')}
      </tbody></table></div>`;
    $('#invQ').addEventListener('input', e => { ui.invQ = e.target.value; const pos = e.target.selectionStart; renderInvoices(); const n = $('#invQ'); n.focus(); n.setSelectionRange(pos, pos); });
    $('#invF').addEventListener('change', e => { ui.invFilter = e.target.value; renderInvoices(); });
  }

  // ---------- дебиторка ----------
  function renderClients() {
    const adv = new Map();
    res.advances.forEach(a => adv.set(a.clientBIN, (adv.get(a.clientBIN) || 0) + a.amount));
    $('#p-clients').innerHTML = `<div class="toolbar"><span class="muted">${res.clients.length} клиентов с задолженностью · сортировка по просрочке</span><span style="flex:1"></span><button class="btn sm" id="expCl">Выгрузить</button></div>
      <div class="tablewrap card"><table><thead><tr><th>Клиент</th><th class="num">Открытых счетов</th><th class="num">Долг</th><th class="num">Просрочено</th><th class="num">Макс. просрочка</th><th class="num">Аванс</th></tr></thead><tbody>
      ${res.clients.map(c => `<tr><td>${esc(c.clientName)}<br><small>${esc(c.clientBIN)}</small></td><td class="num">${c.count}</td><td class="num">${money(c.debt)}</td>
        <td class="num">${c.overdue ? `<b style="color:var(--bad)">${money(c.overdue)}</b>` : '—'}</td><td class="num">${c.maxOverdue ? c.maxOverdue + ' дн.' : '—'}</td><td class="num">${adv.get(c.clientBIN) ? money(adv.get(c.clientBIN)) : '—'}</td></tr>`).join('')}
      </tbody></table></div>`;
    $('#expCl').addEventListener('click', () => download('debitorka_' + stamp() + '.csv', S.toCSV([['Клиент', 'БИН/ИИН', 'Открытых счетов', 'Долг', 'Просрочено', 'Макс. просрочка, дн.', 'Аванс']]
      .concat(res.clients.map(c => [c.clientName, c.clientBIN, c.count, c.debt.toFixed(2), c.overdue.toFixed(2), c.maxOverdue, (adv.get(c.clientBIN) || 0).toFixed(2)])))));
  }

  // ---------- журнал ----------
  function renderJournal() {
    const q = (ui.jQ || '').toLowerCase();
    const all = (state.journal || []).slice().reverse();
    const list = all.filter(e => !q || [e.event, e.number, e.client, e.payer, e.by, e.docNo].join(' ').toLowerCase().includes(q)).slice(0, 500);
    $('#p-journal').innerHTML = `<div class="toolbar"><input type="search" id="jQ" placeholder="Поиск: счёт, клиент, плательщик, событие" value="${esc(ui.jQ || '')}">
        <span class="muted">${all.length} событий${list.length < all.length && !q ? ', показаны последние 500' : ''}</span><span style="flex:1"></span><button class="btn sm" id="expJ">Выгрузить журнал</button></div>
      <div class="tablewrap card"><table class="jt"><thead><tr><th>Когда</th><th>Кто</th><th>Событие</th><th>Счёт</th><th class="num">Сумма</th><th>Платёж</th></tr></thead><tbody>
      ${list.map(e => `<tr><td>${d(e.at.slice(0, 10))} ${esc(e.at.slice(11, 16))}</td><td>${esc(e.by)}</td><td>${esc(e.event)}<br><small>${esc(e.rule || '')}</small></td>
        <td>${esc(e.number || '—')}<br><small>${esc(e.client)}</small></td><td class="num">${money(e.amount)}</td><td><small>${d(e.payDate)} № ${esc(e.docNo || '—')}<br>${esc(e.payer)}</small></td></tr>`).join('') || '<tr><td colspan="6" class="muted">Событий пока нет</td></tr>'}
      </tbody></table></div>`;
    $('#jQ').addEventListener('input', e => { ui.jQ = e.target.value; const pos = e.target.selectionStart; renderJournal(); const n = $('#jQ'); n.focus(); n.setSelectionRange(pos, pos); });
    $('#expJ').addEventListener('click', () => download('zhurnal_' + stamp() + '.csv', S.toCSV(S.journalRows(state.journal || []))));
  }
  function nowLocal() { const t = new Date(); return new Date(t.getTime() - t.getTimezoneOffset() * 60000).toISOString().slice(0, 19); }

  // ---------- сводка за день ----------
  function showText(title, text, note, wrap) {
    const ta = $('#cpText'); ta.style.whiteSpace = wrap ? 'pre-wrap' : 'pre';
    $('#cpTitle').textContent = title; ta.value = text; $('#cpNote').textContent = note;
    if (!$('#dlgCopy').open) $('#dlgCopy').showModal();
    ta.scrollTop = 0; ta.scrollLeft = 0; ta.setSelectionRange(0, 0);
  }
  function openDigest() {
    const dg = S.digest(res, res.summary.today);
    showText('Сводка за ' + d(dg.day), dg.text, 'Её же автоматический режим присылает в Telegram или на webhook каждый день. Можно скопировать и отправить вручную.', true);
  }

  // ---------- компании ----------
  function renderCompanies() {
    const cur = profiles.list.find(p => p.id === profiles.current);
    if (cur && state.settings.companyName && cur.name !== state.settings.companyName) { cur.name = state.settings.companyName; saveProfiles(); }
    $('#company').innerHTML = profiles.list.map(p => `<option value="${esc(p.id)}" ${p.id === profiles.current ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  }
  function switchCompany(id) { profiles.current = id; saveProfiles(); state = load(); ui.tab = 'review'; refresh(); toast('Компания: ' + profiles.list.find(p => p.id === id).name); }
  function addCompany() {
    const id = 'c' + Date.now().toString(36); const name = 'Компания ' + (profiles.list.length + 1);
    profiles.list.push({ id, name }); saveProfiles(); switchCompany(id);
    state.settings.companyName = name; save(); $('#dlgSettings').close(); openSettings();
  }

  // ---------- Google Таблица ----------
  function sheetCfg() { const u = (state.settings.sheetUrl || '').trim(), t = state.settings.sheetToken || ''; if (!u) throw new Error('укажите адрес веб-приложения Apps Script'); return { u, t }; }
  async function sheetLoad() {
    try {
      saveSettings(); const { u, t } = sheetCfg();
      const r = await fetch(u + (u.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t));
      const j = await r.json(); if (!j.ok) throw new Error(j.error || r.status);
      const inv = S.invoicesFromRows(j.values).invoices;
      state.invoices = inv; save(); refresh(); toast(`Из таблицы «${j.sheet}» загружено счетов: ${inv.length}`);
    } catch (e) { toast('Google Таблица: ' + e.message); }
  }
  async function sheetSave() {
    try {
      saveSettings(); const { u, t } = sheetCfg(); if (!res) throw new Error('нет данных');
      const unsent = (state.journal || []).filter(e => !e.sent);
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ token: t, updates: S.registryUpdates(res), journal: unsent.map(e => Object.assign({}, e, { sent: undefined })) }) });
      const j = await r.json(); if (!j.ok) throw new Error(j.error || r.status);
      unsent.forEach(e => { e.sent = true; }); save();
      toast(`В таблицу записано: строк ${j.updated}, событий журнала ${j.journal}${j.skippedManual ? `; ручных отметок не тронуто ${j.skippedManual}` : ''}`);
    } catch (e) { toast('Google Таблица: ' + e.message); }
  }

  // ---------- выгрузка и настройки ----------
  const stamp = () => new Date().toISOString().slice(0, 10);
  const framed = (() => { try { return window.self !== window.top; } catch (e) { return true; } })();
  function download(name, text, type = 'text/csv;charset=utf-8') {
    if (framed) { // во встроенном окне скачивание заблокировано — показываем текст для копирования
      showText(name, text.replace(/^\uFEFF/, '').replace(/;/g, name.endsWith('.csv') ? '\t' : ';'), 'Скачивание файлов в этом окне недоступно. Скопируйте содержимое и вставьте в Excel или в пустой файл .csv.'); return;
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
    document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function openSettings() {
    const s = state.settings;
    $('#sOwn').value = s.ownBIN || ''; $('#sTol').value = s.tolerance; $('#sThr').value = s.autoThreshold; $('#sThrV').textContent = pct(s.autoThreshold);
    $('#sIgn').value = (s.ignoreBINs || []).join(', ');
    $('#sName').value = s.companyName || (profiles.list.find(p => p.id === profiles.current) || {}).name || '';
    $('#sUrl').value = s.sheetUrl || ''; $('#sTok').value = s.sheetToken || '';
    const names = new Map(state.invoices.map(x => [S.normBIN(x.clientBIN), x.clientName]));
    const al = Object.entries(state.aliases);
    $('#aliasList').innerHTML = al.length ? `<b>Запомненные плательщики</b><ul>${al.map(([k, v]) => `<li>${esc(k.replace(/^bin:/, 'БИН/ИИН ').replace(/^name:/, ''))} → ${esc(names.get(v) || v)} <button type="button" class="btn sm" data-unalias="${esc(k)}">забыть</button></li>`).join('')}</ul>` : '';
    $('#aliasList').querySelectorAll('[data-unalias]').forEach(b => b.addEventListener('click', () => { delete state.aliases[b.dataset.unalias]; save(); openSettings(); refresh(); }));
    if (!$('#dlgSettings').open) $('#dlgSettings').showModal();
  }
  function saveSettings() {
    const s = state.settings;
    s.ownBIN = S.normBIN($('#sOwn').value); s.tolerance = Math.max(0, +$('#sTol').value || 0); s.autoThreshold = +$('#sThr').value;
    s.ignoreBINs = $('#sIgn').value.split(/[,;\s]+/).map(S.normBIN).filter(Boolean);
    s.companyName = $('#sName').value.trim() || s.companyName; s.sheetUrl = $('#sUrl').value.trim(); s.sheetToken = $('#sTok').value;
    save(); refresh();
  }

  // ---------- события ----------
  $('#file').addEventListener('change', e => { handleFiles([...e.target.files]); e.target.value = ''; });
  $('#btnDemo').addEventListener('click', loadDemo); $('#btnDemo2').addEventListener('click', loadDemo);
  $('#btnExport').addEventListener('click', () => { download('reestr_schetov_' + stamp() + '.csv', S.toCSV(S.registryRows(res))); toast('Реестр со статусами оплаты выгружен (CSV открывается в Excel)'); });
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnDigest').addEventListener('click', openDigest);
  $('#company').addEventListener('change', e => switchCompany(e.target.value));
  $('#btnAddCo').addEventListener('click', addCompany);
  $('#btnSheetLoad').addEventListener('click', sheetLoad);
  $('#btnSheetSave').addEventListener('click', sheetSave);
  $('#sThr').addEventListener('input', e => { $('#sThrV').textContent = pct(+e.target.value); });
  $('#btnSave').addEventListener('click', saveSettings);
  $('#dlgSettings').addEventListener('close', saveSettings);
  $('#btnBackup').addEventListener('click', () => download('sverka_backup_' + stamp() + '.json', JSON.stringify(state, null, 1), 'application/json'));
  $('#restore').addEventListener('change', async e => {
    const f = e.target.files[0]; if (!f) return;
    try { const s = JSON.parse(await f.text()); if (!Array.isArray(s.invoices)) throw new Error('не тот файл'); state = Object.assign(blank(), s); save(); refresh(); openSettings(); toast('Данные восстановлены'); }
    catch (err) { toast('Не удалось восстановить: ' + err.message); }
    e.target.value = '';
  });
  $('#btnClear').addEventListener('click', e => {
    const b = e.currentTarget;
    if (!b.dataset.sure) { b.dataset.sure = '1'; b.textContent = 'Точно удалить все данные? Нажмите ещё раз'; setTimeout(() => { delete b.dataset.sure; b.textContent = 'Очистить всё'; }, 4000); return; }
    state = blank(); save(); $('#dlgSettings').close(); refresh();
  });
  $('#cpCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('#cpText').value); toast('Скопировано — вставьте в Excel'); }
    catch (e) { $('#cpText').select(); toast('Выделено — нажмите Ctrl+C'); }
  });
  $('#tabs').addEventListener('click', e => { const b = e.target.closest('[role=tab]'); if (b) { ui.tab = b.dataset.tab; refresh(); } });
  const drop = $('#drop');
  ['dragover', 'dragenter'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); if (ev === 'drop' || e.target === document.documentElement) drop.classList.remove('over'); }));
  document.addEventListener('drop', e => { if (e.dataTransfer && e.dataTransfer.files.length) handleFiles([...e.dataTransfer.files]); });

  refresh();
})();
