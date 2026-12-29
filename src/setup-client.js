// Inline setup client. Use textContent for all API messages and logs.
const $ = id => document.getElementById(id);
function navigateTabs(event) {
  let next;
  switch (event.key) {
    case 'Home': next = 'status'; break;
    case 'End': next = 'settings'; break;
    case 'ArrowLeft':
    case 'ArrowRight': next = event.target === $('tabbtn_status') ? 'settings' : 'status'; break;
    default: return;
  }
  event.preventDefault();
  $('tabbtn_' + next).focus();
  showTab(next);
}

function showTab(tab) {
  for (const id of ['status', 'settings']) {
    const selected = id === tab;
    $('tab_' + id).hidden = !selected;
    const button = $('tabbtn_' + id);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  window.scrollTo(0, 0);
}

function collect() {
  return {
    hospitalCode: $('hospitalCode').value, hospitalName: $('hospitalName').value,
    hub: { url: $('hub_url').value, apiKey: $('hub_apiKey').value || '__KEEP__' },
    hosxp: { host: $('hosxp_host').value, port: $('hosxp_port').value, user: $('hosxp_user').value,
             database: $('hosxp_database').value, password: $('hosxp_password').value || '__KEEP__' },
    sync: { mode: $('sync_mode').value, sinceDays: $('sync_sinceDays').value, overlapDays: $('sync_overlapDays').value,
            batchSize: $('sync_batchSize').value, concurrency: $('sync_concurrency').value },
    schedule: { enabled: $('sched_enabled').checked, cron: $('sched_cron').value },
  };
}

function show(el, cls, msg) {
  el.className = 'status show ' + cls;
  el.textContent = msg;
}

async function post(action, payload) {
  const response = await fetch('/api/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  return response.json();
}

function esch(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtBytes(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return Math.round(Number(n) || 0) + ' B';
}

function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'เมื่อครู่';
  if (s < 3600) return Math.floor(s / 60) + ' นาทีที่แล้ว';
  if (s < 86400) return Math.floor(s / 3600) + ' ชม.ที่แล้ว';
  return Math.floor(s / 86400) + ' วันที่แล้ว';
}

async function testConn(which) {
  const el = $('st_' + which);
  show(el, 'run', 'กำลังทดสอบการเชื่อมต่อ…');
  const d = collect();
  const payload = which === 'hosxp' ? d.hosxp : { ...d.hub, hospitalCode: d.hospitalCode };
  try {
    const j = await post('test-' + which, payload);
    show(el, j.ok ? 'ok' : 'bad', j.message);
  } catch (e) { show(el, 'bad', 'เรียกทดสอบไม่ได้ · ' + e.message); }
}

function updateBadge(step, done) {
  $('step' + step + '_badge').className = done ? 'step-badge done' : 'step-badge';
}

function savedSecret(id, submitted) {
  const hint = $(id + '_hint');
  if (submitted !== '__KEEP__') {
    hint.dataset.stored = 'true';
    hint.textContent = '(ตั้งไว้แล้ว)';
    if ($(id).value === submitted) $(id).value = '';
    $(id).placeholder = 'เว้นว่างเพื่อใช้รหัสเดิม';
  }
  return hint.dataset.stored === 'true';
}

async function saveAll() {
  const el = $('st_save');
  show(el, 'run', 'กำลังบันทึก…');
  $('btn_save').disabled = true;
  try {
    const saved = collect();
    const j = await post('save', saved);
    if (!j.ok) return show(el, 'bad', j.message || 'บันทึกไม่สำเร็จ');
    show(el, 'ok', 'บันทึกแล้ว ไปที่แท็บสถานะแล้วกดรีสตาร์ท Agent เพื่อใช้ค่าใหม่');
    updateBadge(1, savedSecret('hub_apiKey', saved.hub.apiKey));
    updateBadge(2, savedSecret('hosxp_password', saved.hosxp.password) && !!saved.hosxp.host.trim());
    updateBadge(4, saved.schedule.enabled);
    refreshStatus();
  } catch (e) { show(el, 'bad', 'บันทึกไม่ได้ · ' + e.message); }
  finally { $('btn_save').disabled = false; }
}

function metric(label, value, cls = '') {
  const text = typeof value === 'number' ? value.toLocaleString('th-TH') : value;
  return `<div><dt>${esch(label)}</dt><dd class="${cls}">${esch(text ?? '—')}</dd></div>`;
}

function renderTestJob(r) {
  const rows = Object.entries(r.datasets || {}).map(([name, count]) =>
    `<tr><td>${esch(name)}</td><td>${esch(count.toLocaleString())}</td><td>${r.built ? (count / r.built).toFixed(1) : '—'}</td></tr>`
  ).join('') || '<tr><td colspan="3" class="note">ไม่มีข้อมูลในตัวอย่างนี้</td></tr>';
  let pushHtml = '';
  if (r.push) {
    const p = r.push;
    const label = p.ok ? 'ส่งตัวอย่างสำเร็จ' : p.status === 'partial' ? 'Hub รับตัวอย่างไม่ครบ' : 'ส่งตัวอย่างไม่สำเร็จ';
    let detail = p.message || `Hub รับ ${p.ingested} จาก ${p.sent} คน`;
    if (p.errorCount) detail += ` · เกิดข้อผิดพลาด ${p.errorCount} รายการ`;
    pushHtml = `<div class="status show ${p.ok ? 'ok' : 'bad'}">${label} · ${esch(detail)}</div>`;
  }
  return `<div class="testjob">
    <h3>งาน ${esch(r.job)}${r.version == null ? '' : ' v' + esch(r.version)}</h3>
    <p class="note">โหมด ${esch(r.mode)} ตั้งแต่ ${esch(r.since)} · ทดสอบใน ${(r.elapsedMs / 1000).toFixed(1)} วินาที</p>
    <dl class="kpis">
      ${metric('เข้าเกณฑ์รอบถัดไป (คน)', r.driverTotal)}
      ${metric('ขนาดประมาณทั้งรอบ', fmtBytes(r.estBytes))}
      ${metric('จำนวน batch', r.estBatches, 'highlight')}
      ${metric('ขนาดเฉลี่ยต่อคน', fmtBytes(r.built ? r.sampleBytes / r.built : 0))}
    </dl>
    <div class="note">ตัวอย่าง ${esch(r.sampled)} คน · สร้างข้อมูลได้ ${esch(r.built)} · ข้าม ${esch(r.skipped)}
      · ผิดพลาด ${esch(r.buildErrors)} · ขนาดตัวอย่างรวม ${fmtBytes(r.sampleBytes)}</div>
    <table class="tbl"><thead><tr><th>ชุดข้อมูล</th><th>จำนวนแถวในตัวอย่าง</th><th>เฉลี่ยแถวต่อคน</th></tr></thead>
      <tbody>${rows}</tbody></table>${pushHtml}
  </div>`;
}

async function runTestSync() {
  const el = $('st_test'), out = $('test_result');
  const d = collect();
  d.sample = Number($('test_sample').value) || 20;
  d.pushOne = $('test_push').checked;
  if (d.pushOne && !confirm('จะส่งข้อมูลจริง 1 batch แรกขึ้น Hub (Hub บันทึกเป็นข้อมูลจริง) — ยืนยัน?')) return;
  out.innerHTML = '';
  $('btn_test').disabled = true;
  show(el, 'run', `กำลังดึงข้อมูลตัวอย่าง ${d.sample} คนจาก HOSxP อาจใช้เวลาหลายสิบวินาที…`);
  try {
    const j = await post('test-sync', d);
    if (j.jobs) out.innerHTML = j.jobs.map(renderTestJob).join('');
    if (!j.ok) return show(el, 'bad', j.message);
    show(el, 'ok', `ทดสอบเสร็จใน ${(j.totalElapsedMs / 1000).toFixed(1)} วินาที · นิยามงานจาก ${j.source}`);
    if (j.jobs.some(x => x.push && x.push.ok)) {
      updateBadge(3, true);
    }
  } catch (e) { show(el, 'bad', e.message); }
  finally { $('btn_test').disabled = false; }
}

function renderJob(name, job) {
  const run = job.lastRun;
  const last = job.lastSuccessAt;
  const label = run && (run.sample ? 'ส่งตัวอย่าง' : 'รอบล่าสุด') +
    (run.ok ? 'สำเร็จ' : run.status === 'partial' ? 'สำเร็จบางส่วน' : 'ไม่สำเร็จ');
  return `<div class="jobrow">
    <div class="section-title"><h3>งาน ${esch(name)}</h3>
      ${run ? `<span class="tag ${run.ok ? 'ok' : 'bad'}">${label}</span>` : ''}
    </div>
    <p class="note">ซิงก์สำเร็จล่าสุด ${last ? new Date(last).toLocaleString('th-TH') + ' (' + ago(last) + ')' : '—'}</p>
    ${run && run.keys != null ? `<dl class="kpis">
      ${metric(run.sample ? 'ตัวอย่างจาก ' + run.driverTotal + ' คน' : 'เข้าเกณฑ์ (คน)', run.keys)}
      ${metric('ส่งแล้ว (คน)', run.pushed)}
      ${metric('Hub รับเข้า (คน)', run.ingested, run.ok ? 'highlight' : 'warning')}
      ${metric('เวลา (วินาที)', Math.round(run.tookMs / 1000))}
    </dl>
    <p class="note">ข้าม ${esch(run.skipped)} · ผิดพลาด ${esch(run.buildErrors)}
      · โหมด ${esch(run.mode)} ตั้งแต่ ${esch(run.since)}</p>` : ''}
  </div>`;
}

// Keep the progress bar node between polls so the fill can transition from the last real value.
function showProgress(progress) {
  $('progress').hidden = !progress;
  if (!progress) return;
  const { phase, done, total } = progress;
  const pct = total ? Math.floor(done / total * 100) : 0;
  const label = phase === 'push' ? 'ส่งขึ้น Hub' : 'ดึงข้อมูลจาก HOSxP';
  $('progress_text').textContent = label + (total ?
    ` · ${done.toLocaleString()} / ${total.toLocaleString()} คน (${pct}%)` : ' · กำลังหารายชื่อ…');
  $('progress_fill').style.width = pct + '%';
}

function renderStatus(s) {
  const el = $('status_body');
  const hospital = s.hospitalName || s.hospitalCode || 'โรงพยาบาล';
  $('hospital').textContent = hospital;
  $('hospital').title = hospital;
  showProgress(s.running && s.progress);
  if (!s.hasConfig) {
    el.innerHTML = '<div class="empty">ยังไม่ได้ตั้งค่า Agent ไปที่แท็บ <strong>ตั้งค่า</strong> เพื่อเริ่มติดตั้ง</div>';
    return;
  }
  const q = s.queue;
  const blocked = q && (q.rejected || q.expired);
  const state = s.running ? '<span class="tag run">กำลังซิงก์…</span>' :
    blocked ? '<span class="tag bad">ตรวจสอบคิวกัก</span>' :
    q?.pending ? '<span class="tag run">รอส่ง</span>' : '<span class="tag ok">พร้อม</span>';
  const backlog = q ? '<p class="note">คิวเข้ารหัส · รอส่ง ' + Number(q.pending) +
    ' · ถูกปฏิเสธ ' + Number(q.rejected) + ' · หมดอายุ ' + Number(q.expired) +
    ' · เก่าสุด ' + Math.ceil(Number(q.oldestAgeMs || 0)/60000) + ' นาที</p>' : '';
  const schedule = s.schedule?.enabled ? `ตั้งเวลาอัตโนมัติ (${esch(s.schedule.cron)})` : 'ปิดซิงก์อัตโนมัติ';
  const jobs = Object.entries(s.jobs || {}).map(([name, job]) => renderJob(name, job || {})).join('');
  el.innerHTML = `<div class="section-title"><h2>${esch(s.hospitalName || 'โรงพยาบาล')} (${esch(s.hospitalCode)})</h2>${state}</div>
    <p class="note">${schedule}${s.cronActive || !s.schedule?.enabled ? '' : ' · <strong>โหมดตั้งค่า</strong> ตารางเวลาจะเริ่มทำงานเมื่อเปิดบริการ Agent'}</p>
    ${backlog}
    ${jobs || '<div class="empty">ยังไม่มีประวัติซิงก์ กด Sync ตอนนี้ หรือทดสอบในแท็บตั้งค่า</div>'}`;
}

async function refreshStatus() {
  const network = $('network');
  try {
    const s = await (await fetch('/api/status')).json();
    if (!s.ok) throw new Error();
    renderStatus(s);
    $('btn_sync').disabled = !!s.running;
    $('update_time').textContent = 'อัปเดตล่าสุด ' + new Date().toLocaleTimeString('th-TH');
    if (network.className !== 'network') {
      network.className = 'network';
      network.textContent = 'Agent ออนไลน์';
    }
  } catch {
    network.className = 'network offline';
    network.textContent = 'Agent ออฟไลน์';
    $('update_time').textContent = 'เชื่อมต่อ Agent ไม่ได้ ข้อมูลอาจไม่เป็นปัจจุบัน';
    return;
  }
  const box = $('logbox');
  try {
    const logs = await (await fetch('/api/logs')).json();
    const text = (logs.lines || []).map(x => `[${x.ts.slice(11, 19)}] ${x.text}`).join('\n') || 'ยังไม่มีบันทึกการทำงาน';
    if (text === box.textContent) return;
    const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.textContent = text;
    if (atBottom) box.scrollTop = box.scrollHeight;
  } catch { box.textContent = 'โหลด Log ไม่สำเร็จ'; }
}

async function syncNow() {
  const el = $('st_sync');
  show(el, 'run', 'กำลังเริ่มซิงก์…');
  try {
    const j = await post('sync-now', { full: $('sync_full_chk').checked });
    show(el, j.ok ? 'ok' : 'bad', j.message);
    refreshStatus();
  } catch (e) { show(el, 'bad', e.message); }
}

async function restartAgent() {
  const el = $('st_sync');
  if (!confirm('รีสตาร์ท Agent เพื่อโหลดการตั้งค่าใหม่?')) return;
  show(el, 'run', 'กำลังรีสตาร์ท Agent…');
  try { await post('restart', {}); } catch {}  // The process can exit before sending the response.
  let tries = 0;
  const poll = setInterval(async () => {
    tries++;
    try {
      const s = await (await fetch('/api/status')).json();
      if (s && s.ok) {
        clearInterval(poll);
        show(el, 'ok', 'Agent เริ่มทำงานด้วยการตั้งค่าใหม่แล้ว');
        refreshStatus();
        return;
      }
    } catch {}
    if (tries > 20) {
      clearInterval(poll);
      show(el, 'bad', 'ยังไม่พบ Agent หลังรอ 20 วินาที หากไม่ได้เปิดด้วย npm start ให้เปิด Agent อีกครั้ง');
    }
  }, 1000);
}

refreshStatus();
setInterval(refreshStatus, 3000);
