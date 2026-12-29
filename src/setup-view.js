const fs = require('node:fs');
const path = require('node:path');
const ui = require('./ui');

// The setup page stays self-contained on hospital networks with no CDN access.
const css = fs.readFileSync(path.join(__dirname, 'setup.css'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, 'setup-client.js'), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setupPage(c, everSync) {
  const locked = c.managed ? ' readonly aria-readonly="true"' : '';
  const step1Done = !!(c.hospitalCode && c.hasHubKey);
  const step2Done = !!(c.hasHosxpPwd && c.hosxp.host);
  const step4Done = !!(c.schedule.enabled && c.hospitalCode);
  const initial = step1Done && step2Done ? 'status' : 'settings';
  const tab = (id, icon, label) =>
    `<button id="tabbtn_${id}" role="tab" aria-controls="tab_${id}" aria-selected="${initial === id}"
       tabindex="${initial === id ? 0 : -1}" onclick="showTab('${id}')">${ui.icon(icon)}<span>${label}</span></button>`;
  const panel = id =>
    `<section id="tab_${id}" role="tabpanel" aria-labelledby="tabbtn_${id}" ${initial === id ? '' : 'hidden'}>`;
  const badge = (step, done, yes, no) =>
    `<span class="step-badge${done ? ' done' : ''}" id="step${step}_badge">
       <span class="tag ok">${ui.icon('check', 14)}${yes}</span><span class="tag mutedtag">${no}</span>
     </span>`;
  const secret = (label, id, stored, placeholder) =>
    `<label class="field">${label} <span id="${id}_hint" class="note" data-stored="${stored}">${stored ? '(ตั้งไว้แล้ว)' : '*'}</span>
      <input id="${id}" type="password"${locked} autocomplete="new-password" placeholder="${c.managed ? 'จัดการโดยผู้ดูแลเครื่อง' : stored ? 'เว้นว่างเพื่อใช้รหัสเดิม' : placeholder}">
    </label>`;
  const option = (value, label) => `<option value="${value}"${c.sync.mode === value ? ' selected' : ''}>${label}</option>`;
  const output = id => `<div id="st_${id}" class="status" role="status" aria-atomic="true"></div>`;

  return `<!DOCTYPE html>
<html lang="th"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Sync Agent · ${esc(c.hospitalName || 'MedReconcile')}</title>
${ui.head}<style>${ui.css}\n${css}</style></head>
<body>
<header class="app-header agent-header">
  <div class="logo">${ui.logo}MedReconcile</div>
  <span class="venue">Sync Agent</span>
  <nav class="tabs" aria-label="เมนูหลัก">
    <div class="tab-track" role="tablist" aria-label="Sync Agent" onkeydown="navigateTabs(event)">
      ${tab('status', 'activity', 'สถานะ')}
      ${tab('settings', 'settings', 'ตั้งค่า')}
    </div>
  </nav>
  <span class="network pending" id="network" role="status">กำลังเชื่อมต่อ</span>
  <div class="identity">${ui.icon('hospital', 18)}<span id="hospital" title="${esc(c.hospitalName)}">${esc(c.hospitalName || c.hospitalCode || 'โรงพยาบาล')}</span></div>
</header>
<main class="agent-page">
  ${panel('status')}
    <div class="view-title">
      <div><h1>สถานะการซิงก์</h1><p class="note" id="update_time">กำลังโหลดข้อมูล…</p></div>
      <button class="soft-action" onclick="refreshStatus()">${ui.icon('refresh', 16)}รีเฟรช</button>
    </div>
    <section class="agent-panel">
      <div id="status_body"></div>
      <div class="progress" id="progress" role="status" hidden>
        <span id="progress_text"></span>
        <div class="pbar" aria-hidden="true"><i id="progress_fill"></i></div>
      </div>
      <div id="sync_tools">
        <div class="action-row sync-actions">
          <label class="chk">
            <input type="checkbox" id="sync_full_chk">
            <span>ซิงก์เต็มรอบ<small>ดึงข้อมูลย้อนหลังตามจำนวนวันที่ตั้งไว้</small></span>
          </label>
          <button class="soft-action" id="btn_restart" onclick="restartAgent()">${ui.icon('refresh', 16)}รีสตาร์ท Agent</button>
          <button class="cta" id="btn_sync" onclick="syncNow()">${ui.icon('play', 16)}Sync ตอนนี้</button>
        </div>
        <p class="note" id="restart_hint">หลังบันทึกการตั้งค่า ให้รีสตาร์ท Agent เพื่อโหลดค่าใหม่ หากเปิดด้วย <b>npm start</b> โปรแกรมจะเริ่มใหม่ให้อัตโนมัติ</p>
      </div>
      ${output('sync')}
    </section>
    <section class="agent-panel">
      <div class="section-title">${ui.icon('terminal')}<h2>Log ล่าสุด</h2></div>
      <p class="note">อัปเดตทุก 3 วินาที เฉพาะช่วงที่เปิด Agent ครั้งนี้ · เวลา UTC</p>
      <pre id="logbox" class="logbox" tabindex="0" aria-label="บันทึกการทำงานของ Agent">—</pre>
    </section>
  </section>

  ${panel('settings')}
    <div class="view-title">
      <div><h1>ตั้งค่า Sync Agent</h1><p class="note">เชื่อมต่อ HOSxP กับ Hub ทดสอบการส่งข้อมูล และกำหนดเวลาซิงก์</p></div>
      <span class="note">* จำเป็นต้องกรอก</span>
    </div>
    <div class="connections">
      <section class="agent-panel">
        <div class="section-title">${ui.icon('hospital')}<h2>1. โรงพยาบาลและ Hub</h2>${badge(1, step1Done, 'พร้อมแล้ว', 'ยังไม่ครบ')}</div>
        <div class="fields">
          <div class="row">
            <label class="field">รหัสโรงพยาบาล *<input id="hospitalCode"${locked} value="${esc(c.hospitalCode)}" placeholder="เช่น 10681"></label>
            <label class="field">ชื่อโรงพยาบาล<input id="hospitalName" value="${esc(c.hospitalName)}" placeholder="ชื่อโรงพยาบาล"></label>
          </div>
          <label class="field">URL ของ Hub *<input id="hub_url"${locked} value="${esc(c.hub.url)}" placeholder="https://agent.example.test"></label>
          ${secret('API key', 'hub_apiKey', c.hasHubKey, 'วาง API key จากผู้ดูแล Hub')}
          <p class="note">ตรวจการลงทะเบียนเครื่อง ใบรับรอง และกุญแจกับผู้ดูแล Hub แล้วกดทดสอบการเชื่อมต่อ</p>
        </div>
        <button class="soft-action" onclick="testConn('hub')">${ui.icon('plug', 17)}ทดสอบเชื่อมต่อ Hub</button>
        ${output('hub')}
      </section>

      <section class="agent-panel">
        <div class="section-title">${ui.icon('database')}<h2>2. ฐานข้อมูล HOSxP</h2>${badge(2, step2Done, 'พร้อมแล้ว', 'ยังไม่ครบ')}</div>
        <div class="fields">
          <div class="row host">
            <label class="field">ชื่อเครื่องฐานข้อมูล *<input id="hosxp_host"${locked} value="${esc(c.hosxp.host)}" placeholder="replica.example.test"></label>
            <label class="field">Port<input id="hosxp_port"${locked} type="number" value="${esc(c.hosxp.port)}"></label>
          </div>
          <div class="row">
            <label class="field">User *<input id="hosxp_user"${locked} value="${esc(c.hosxp.user)}" placeholder="readonly"></label>
            <label class="field">Database<input id="hosxp_database"${locked} value="${esc(c.hosxp.database)}" placeholder="hos"></label>
          </div>
          ${secret('รหัสผ่าน', 'hosxp_password', c.hasHosxpPwd, 'รหัสผ่าน HOSxP')}
          <p class="note">แนะนำให้ใช้ฐานข้อมูลสำรอง (replica) และบัญชีที่มีสิทธิ์อ่านอย่างเดียว</p>
        </div>
        <button class="soft-action" onclick="testConn('hosxp')">${ui.icon('plug', 17)}ทดสอบเชื่อมต่อ HOSxP</button>
        ${output('hosxp')}
      </section>
    </div>

    <section class="agent-panel">
      <div class="section-title test-heading">${ui.icon('flask')}<h2>3. ทดสอบส่งข้อมูล</h2>
        ${badge(3, everSync, 'เคยส่งสำเร็จ', 'ยังไม่เคยส่ง')}
      </div>
      <p class="note">ดึงตัวอย่างจากข้อมูลจริงใน HOSxP เพื่อดูจำนวนแถวและขนาดข้อมูล ระบบจะ<strong>ไม่ส่งข้อมูลขึ้น Hub</strong> จนกว่าจะเลือกส่งจริงและกดยืนยัน</p>
      <div class="fields">
        <div class="row sample">
          <label class="field">จำนวนตัวอย่าง (คน)<input id="test_sample" type="number" value="20" min="1" max="200"></label>
          <label class="chk push">
            <input type="checkbox" id="test_push">
            <span>ส่งจริง 1 batch แรก<small>Hub จะบันทึกข้อมูลตัวอย่างเป็นข้อมูลจริง</small></span>
          </label>
          <div class="action-row"><button class="soft-action" id="btn_test" onclick="runTestSync()">${ui.icon('play', 16)}เริ่มทดสอบ</button></div>
        </div>
      </div>
      ${output('test')}
      <div id="test_result"></div>
    </section>

    <section class="agent-panel">
      <div class="section-title">${ui.icon('clock')}<h2>4. ตารางเวลาซิงก์</h2>${badge(4, step4Done, 'เปิดอัตโนมัติแล้ว', 'ยังไม่เปิดอัตโนมัติ')}</div>
      <div class="fields">
        <div class="row">
          <label class="chk">
            <input type="checkbox" role="switch" id="sched_enabled" ${c.schedule.enabled ? 'checked' : ''}>
            <span>ซิงก์อัตโนมัติตามเวลา<small>เมื่อปิด ให้ใช้ปุ่ม Sync ตอนนี้ หรือ npm run once</small></span>
          </label>
          <label class="field">Cron expression<input id="sched_cron" value="${esc(c.schedule.cron)}" placeholder="0 3 * * *"></label>
        </div>
        <p class="note">ค่าเริ่มต้นเป็นช่วงตี 3 ทุกวัน ระบบกำหนดนาทีตามรหัสโรงพยาบาลเพื่อลดการส่งพร้อมกัน</p>
      </div>
      <details class="advanced-settings">
        <summary>ตั้งค่าการซิงก์ขั้นสูง ${ui.icon('chevron-down', 17)}</summary>
        <div class="fields">
          <div class="row">
            <label class="field">โหมด<select id="sync_mode">${option('incremental', 'incremental (ส่งเฉพาะที่เปลี่ยน)')}${option('full', 'full (ดึงย้อนหลังทุกครั้ง)')}</select></label>
            <label class="field">ย้อนหลังรอบแรกหรือเต็มรอบ (วัน)<input id="sync_sinceDays" type="number" value="${esc(c.sync.sinceDays)}"></label>
          </div>
          <div class="row advanced">
            <label class="field">Overlap (วัน)<input id="sync_overlapDays" type="number" value="${esc(c.sync.overlapDays)}"></label>
            <label class="field">Batch size<input id="sync_batchSize" type="number" min="1" step="1" value="${esc(c.sync.batchSize)}"></label>
            <label class="field">Concurrency<input id="sync_concurrency" type="number" value="${esc(c.sync.concurrency)}"></label>
          </div>
        </div>
      </details>
    </section>
    <div class="save">
      ${output('save')}
      <span class="note feedback">${ui.icon('shield', 17)}${c.managed ? 'ข้อมูลประจำเครื่องและรหัสผ่านแก้ไขได้ผ่านผู้ดูแลระบบเท่านั้น' : 'โหมดพัฒนาเก็บรหัสผ่านและ API key แยกไว้ในไฟล์ .env'}</span>
      <button class="cta" id="btn_save" onclick="saveAll()">${ui.icon('save', 17)}บันทึกการตั้งค่า</button>
    </div>
  </section>
</main>
<script>${script}</script>
<script>${ui.script}</script>
</body></html>`;
}

module.exports = { setupPage };
