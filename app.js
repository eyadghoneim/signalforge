import * as THREE from './three.module.min.js';
import { createClient } from './supabase-js.mjs';

/* ============================================================
   المكتب الافتراضي — فريق حنفي وفريق ميوز (أمينة)
   نسخة ٢: تخزين مشترك على Supabase + دخول وروابط دعوة
   لو السيرفر مش متاح بترجع للتخزين المحلي في المتصفح
   ============================================================ */

const SUPABASE_URL = 'https://wgwdjclqlhifoxdbznub.supabase.co';
const SUPABASE_KEY = 'sb_publishable_UMxXOFSkI6AIrnG1GG_zWQ_jmG2HtOd';
const SITE_URL = 'https://hanafi-office.onrender.com/';

const TEAM_NAMES = { manager: 'الإدارة', hanafi: 'فريق حنفي', muse: 'فريق زغلول (ميوز)' };
const TEAM_COLORS = { manager: 0xb45309, hanafi: 0x0e8a6d, muse: 0x6d28d9 };
const ROLE_NAMES = { manager: 'مدير', supervisor: 'مشرف', member: 'عضو' };
const STATUS = [
  { id: 'new',    label: 'مهام جديدة' },
  { id: 'doing',  label: 'شغال عليها' },
  { id: 'review', label: 'في المراجعة' },
  { id: 'done',   label: 'اتخلصت' },
];
const STATUS_LABEL = Object.fromEntries(STATUS.map(s => [s.id, s.label]));
const LEAD_STAGES = ['جديد', 'تم التواصل', 'مهتم', 'مقفول'];

const DESKS = [
  { id: 'm',  team: 'manager', label: 'مكتب أحمد (المدير)', x: 0,   z: -10 },
  { id: 'h1', team: 'hanafi',  label: 'إنتاج الفيديو',   x: 9,   z: -5 },
  { id: 'h2', team: 'hanafi',  label: 'النشر',            x: 17,  z: -5 },
  { id: 'h3', team: 'hanafi',  label: 'البحث عن وظايف',  x: 9,   z: 5 },
  { id: 'h4', team: 'hanafi',  label: 'الصحة',            x: 17,  z: 5 },
  { id: 'a1', team: 'muse',    label: 'النشر والجدولة',  x: -9,  z: -5 },
  { id: 'a2', team: 'muse',    label: 'المراجعة',         x: -17, z: -5 },
  { id: 'a3', team: 'muse',    label: 'تحليل الأداء',    x: -9,  z: 5 },
  { id: 'a4', team: 'muse',    label: 'الدعم',            x: -17, z: 5 },
];

/* ---------------- التخزين: مشترك (Supabase) أو محلي احتياطي ---------------- */
const KEY = 'hanafi-office-v1';
let db = { members: [], tasks: [], leads: [], meetings: [] };
let sb = null;
let session = null;
let myMember = null;
const remote = { ok: false };
const inviteToken = new URLSearchParams(location.search).get('invite');

function seed() {
  return {
    members: [
      { id: 'u1', name: 'أحمد',          team: 'manager', role: 'manager',    desk: 'm' },
      { id: 'u2', name: 'حنفي',          team: 'hanafi',  role: 'manager',    desk: 'h1' },
      { id: 'u3', name: 'نور',           team: 'hanafi',  role: 'supervisor', desk: 'h2' },
      { id: 'u4', name: 'سارة',          team: 'hanafi',  role: 'member',     desk: 'h3' },
      { id: 'u5', name: 'كريم',          team: 'hanafi',  role: 'member',     desk: 'h4' },
      { id: 'u6', name: 'زغلول (ميوز)', team: 'muse',    role: 'manager',    desk: 'a1' },
      { id: 'u7', name: 'ليلى',          team: 'muse',    role: 'supervisor', desk: 'a2' },
      { id: 'u8', name: 'عمر',           team: 'muse',    role: 'member',     desk: 'a3' },
      { id: 'u9', name: 'مريم',          team: 'muse',    role: 'member',     desk: 'a4' },
    ],
    tasks: [
      { id: 't1', title: 'مونتاج درس VLOOKUP', memberId: 'u2', status: 'doing', priority: 'عالية', due: '2026-12-11', notes: 'النسخة النهائية للنشر' },
      { id: 't2', title: 'نشر ريلز الدرس ١٢ على انستجرام', memberId: 'u6', status: 'review', priority: 'متوسطة', due: '', notes: '' },
      { id: 't3', title: 'تجهيز قائمة وظايف الأسبوع', memberId: 'u4', status: 'new' },
      { id: 't4', title: 'مراجعة نسخة ماكدونالدز ٤ قبل النشر', memberId: 'u1', status: 'doing', mine: true, priority: 'عالية', due: '2026-12-10', notes: '' },
    ],
    meetings: [
      { id: 'g1', title: 'اجتماع افتتاح المكتب', date: '2026-12-09', notes: 'اتفقنا: فريق حنفي (فيديوهات، نشر، وظايف، صحة) وفريق زغلول، ولوحة مهام مشتركة بينهم.' },
    ],
    leads: [
      { id: 'l1', name: 'شركة رخام الرياض', source: 'انستجرام', stage: 'مهتم', notes: 'عايزين فيديو تعريفي' },
    ],
  };
}

function fallbackLoad() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) { db = JSON.parse(raw); return; }
  } catch (e) { /* تجاهل */ }
  db = seed();
  save();
}
function save() { if (!remote.ok) localStorage.setItem(KEY, JSON.stringify(db)); }
function uid(p) { return p + Math.random().toString(36).slice(2, 9); }

const fromRow = {
  member: r => ({ id: r.id, name: r.name, team: r.team, role: r.role, desk: r.desk, userId: r.user_id }),
  task:   r => ({ id: r.id, title: r.title, memberId: r.member_id, status: r.status, mine: !!r.mine, priority: r.priority || 'متوسطة', due: r.due_date || '', notes: r.notes || '' }),
  lead:   r => ({ id: r.id, name: r.name, source: r.channel || '', stage: r.stage, notes: r.note || '' }),
  meet:   r => ({ id: r.id, title: r.title, date: r.when_text || '', notes: r.notes || '' }),
};

async function fetchAll() {
  const [m, t, l, g] = await Promise.all([
    sb.from('office_members').select('*').order('created_at'),
    sb.from('office_tasks').select('*').order('created_at'),
    sb.from('office_leads').select('*').order('created_at'),
    sb.from('office_meetings').select('*').order('created_at'),
  ]);
  const err = m.error || t.error || l.error || g.error;
  if (err) throw err;
  db = {
    members: m.data.map(fromRow.member),
    tasks: t.data.map(fromRow.task),
    leads: l.data.map(fromRow.lead),
    meetings: g.data.map(fromRow.meet),
  };
  myMember = session ? (db.members.find(x => x.userId === session.user.id) || null) : null;
}

function showLoginWall() {
  document.getElementById('authLockNote').style.display = '';
  openSheet('authSheet');
}

async function refresh() {
  if (remote.ok) {
    try { await fetchAll(); }
    catch (e) {
      if (!session) { showLoginWall(); return; }
      remote.ok = false; fallbackLoad(); toast('السيرفر مش رادي — شغالين على النسخة المحلية دلوقتي');
    }
  }
  if (remote.ok && !session && db.members.length === 0) { showLoginWall(); return; }
  renderAll();
  syncAvatars();
}

/* ---------------- الدخول والعضوية ---------------- */
function guessName() {
  const meta = session && session.user && session.user.user_metadata;
  if (meta && meta.name) return meta.name;
  if (session && session.user && session.user.email) return session.user.email.split('@')[0];
  return '';
}

async function ensureMembership() {
  if (!session) return;
  if (inviteToken) {
    const { data, error } = await sb.rpc('office_redeem_invite', { p_token: inviteToken, p_name: guessName() });
    if (error || !data || data.ok !== true) {
      toast('لينك الدعوة مش شغال أو اتستخدم قبل كده — كلم المدير');
    } else if (!data.already) {
      toast('أهلًا بيك في المكتب 🎉');
    }
  }
  await fetchAll();
  if (!myMember) {
    const { data } = await sb.rpc('office_bootstrap', { p_name: guessName() });
    if (data && data.ok) {
      await fetchAll();
      toast('اتسجلت كمدير للمكتب 👑');
    } else if (data && data.error === 'needs_invite') {
      toast('حسابك اتعمل، بس محتاج لينك دعوة من المدير عشان تدخل المكتب');
      openSheet('authSheet');
      document.getElementById('authHint').textContent = 'محتاج لينك دعوة من المدير عشان تكمل.';
    }
  }
  if (myMember && myMember.role === 'manager' && !myMember.desk && !db.members.some(m => m.desk === 'm')) {
    await sb.from('office_members').update({ desk: 'm' }).eq('id', myMember.id);
    await fetchAll();
  }
}

async function doLogin() {
  const email = document.getElementById('authEmail').value.trim();
  const password = document.getElementById('authPass').value;
  if (!email || !password) return;
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) { toast('البيانات مش صح أو الحساب مش موجود ❌'); return; }
  session = data.session;
  await afterAuth();
}

async function doSignup() {
  const email = document.getElementById('authEmail').value.trim();
  const password = document.getElementById('authPass').value;
  const name = document.getElementById('authName').value.trim();
  if (!email || !password) return;
  const { data, error } = await sb.auth.signUp({ email, password, options: { data: { name } } });
  if (error) { toast('التسجيل مكملش: ' + (error.message || '')); return; }
  if (!data.session) { toast('اتعمل الحساب — جرب تدخل بيه دلوقتي'); return; }
  session = data.session;
  await afterAuth();
}

async function afterAuth() {
  document.getElementById('authLockNote').style.display = 'none';
  try { await ensureMembership(); } catch (e) { /* الشبكة */ }
  await refresh();
  updateMeUI();
  if (myMember) openSheet(null);
}

async function doLogout() {
  await sb.auth.signOut();
  session = null;
  myMember = null;
  await refresh();
  updateMeUI();
  toast('خرجت من الحساب');
}

function updateMeUI() {
  const chip = document.getElementById('meChip');
  if (myMember) chip.textContent = `👤 ${myMember.name} (${ROLE_NAMES[myMember.role]})`;
  else if (session) chip.textContent = '👤 حساب لسه مستني دعوة';
  else chip.textContent = '👀 بتتفرج كضيف';
  document.getElementById('btnAuth').style.display = session ? 'none' : '';
  document.getElementById('btnLogout').style.display = session ? '' : 'none';
}

/* ---------------- الصلاحيات ---------------- */
function myRole() { return myMember ? myMember.role : 'anon'; }
function canAddMember() { return myRole() === 'manager'; }
function canAssign() { return myRole() === 'manager' || myRole() === 'supervisor'; }
function canApprove() { return canAssign(); }
function canLead() { return canAssign(); }
function denyMsg(need) {
  let msg = `مش من صلاحياتك تعمل كده — محتاج ${need}.`;
  if (!session) msg += ' سجل دخول من زرار "دخول" اللي فوق.';
  return msg;
}

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => t.classList.remove('show'), 2600);
}

/* ---------------- المشهد ثلاثي الأبعاد ---------------- */
const container = document.getElementById('scene');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0f172a);
scene.fog = new THREE.Fog(0x0f172a, 30, 70);

const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.1, 200);
camera.rotation.order = 'YXZ';
let yaw = 0;   // واقف عند المدخل باصص لجوه المكتب
let pitch = -0.05;
const player = { x: 0, z: 12, speed: 6 };

let renderer = null;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  container.appendChild(renderer.domElement);
} catch (e) {
  // جهاز من غير WebGL: اللوحات تفضل شغالة، بس من غير المشهد 3D
  const warn = document.createElement('div');
  warn.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:15px;padding:20px;text-align:center';
  warn.textContent = 'المتصفح ده مش بيدعم 3D — تقدر تستخدم اللوحات من الشريط اللي فوق عادي';
  container.appendChild(warn);
}

scene.add(new THREE.AmbientLight(0xffffff, 0.75));
const sun = new THREE.DirectionalLight(0xfff5e0, 1.1);
sun.position.set(10, 18, 8);
scene.add(sun);
const fill = new THREE.DirectionalLight(0xdbeafe, 0.35);
fill.position.set(-12, 14, -6);
scene.add(fill);

// الأرضية
const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(46, 30),
  new THREE.MeshStandardMaterial({ color: 0xd9cfc0 })
);
floor.rotation.x = -Math.PI / 2;
scene.add(floor);

// سجادة منطقة كل فريق
function rug(x, color) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(20, 16), new THREE.MeshStandardMaterial({ color }));
  m.rotation.x = -Math.PI / 2; m.position.set(x, 0.01, 0);
  scene.add(m);
}
rug(13, 0xcfe8df); rug(-13, 0xe3dcf5);

// الحيطان
function wall(w, h, d, x, y, z) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color: 0xefe9e1 }));
  m.position.set(x, y, z); scene.add(m);
}
wall(46, 3.2, 0.4, 0, 1.6, -15);
wall(0.4, 3.2, 30, 23, 1.6, 0);
wall(0.4, 3.2, 30, -23, 1.6, 0);
wall(46, 1.0, 0.3, 0, 0.5, 14.6); // حاجز المدخل

// لافتات نصية
function makeLabel(text, opts = {}) {
  const { w = 512, h = 128, bg = 'rgba(15,23,42,0.88)', fg = '#ffffff', fs = 60, scale = 2.6 } = opts;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bg;
  const r = 28;
  ctx.beginPath();
  ctx.roundRect(4, 4, w - 8, h - 8, r);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.direction = 'rtl';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${fs}px system-ui, Tahoma, sans-serif`;
  ctx.fillText(text, w / 2, h / 2 + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true }));
  sp.scale.set(scale, scale * h / w, 1);
  return sp;
}

// لافتات الفرق
const signH = makeLabel('فريق حنفي 🎬', { bg: 'rgba(14,138,109,0.95)', scale: 5.2, fs: 64 });
signH.position.set(13, 4.4, -14.4); scene.add(signH);
const signM = makeLabel('فريق زغلول 🤝', { bg: 'rgba(109,40,217,0.95)', scale: 5.2, fs: 64 });
signM.position.set(-13, 4.4, -14.4); scene.add(signM);
const signB = makeLabel('المكتب الافتراضي', { bg: 'rgba(180,83,9,0.95)', scale: 5.4, fs: 64 });
signB.position.set(0, 4.4, -14.4); scene.add(signB);

// لوحة مهام ضخمة على الحيطة
const boardSign = makeLabel('لوحة المهام المشتركة 📋 — اضغط على أي مكتب', { bg: 'rgba(15,23,42,0.9)', scale: 7.5, fs: 44 });
boardSign.position.set(0, 2.6, -14.6); scene.add(boardSign);

const clickable = [];
const deskGroups = {};
const avatarGroups = {};

function buildDesk(d) {
  const g = new THREE.Group();
  g.position.set(d.x, 0, d.z);
  const accent = TEAM_COLORS[d.team];

  const top = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.12, 1.2), new THREE.MeshStandardMaterial({ color: 0x8b6f4e }));
  top.position.y = 0.78; g.add(top);
  const legGeo = new THREE.BoxGeometry(0.1, 0.78, 0.1);
  [[-1.05, -0.5], [1.05, -0.5], [-1.05, 0.5], [1.05, 0.5]].forEach(([lx, lz]) => {
    const leg = new THREE.Mesh(legGeo, new THREE.MeshStandardMaterial({ color: 0x6b5439 }));
    leg.position.set(lx, 0.39, lz); g.add(leg);
  });
  // شاشة
  const scr = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.6, 0.05), new THREE.MeshStandardMaterial({ color: accent, emissive: accent, emissiveIntensity: 0.45 }));
  scr.position.set(0, 1.25, -0.28); g.add(scr);
  const stand = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.3, 0.12), new THREE.MeshStandardMaterial({ color: 0x334155 }));
  stand.position.set(0, 0.95, -0.28); g.add(stand);
  // كرسي
  const chair = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.5, 0.7), new THREE.MeshStandardMaterial({ color: 0x475569 }));
  chair.position.set(0, 0.25, 1.1); g.add(chair);

  // لافتة المكتب
  const lbl = makeLabel(d.label, { bg: 'rgba(15,23,42,0.85)', scale: 2.4, fs: 54 });
  lbl.position.set(0, 2.15, 0); g.add(lbl);

  g.traverse(o => { o.userData.deskId = d.id; });
  clickable.push(g);
  deskGroups[d.id] = g;
  scene.add(g);
}
DESKS.forEach(buildDesk);

function buildAvatar(member, xoff = 0) {
  const d = DESKS.find(x => x.id === member.desk);
  if (!d) return;
  const color = TEAM_COLORS[member.team];
  const g = new THREE.Group();
  g.position.set(d.x + xoff, 0, d.z + 1.15);

  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.32, 0.75, 6, 14), new THREE.MeshStandardMaterial({ color }));
  body.position.y = 1.0; g.add(body);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.26, 20, 16), new THREE.MeshStandardMaterial({ color: 0xf5d0b0 }));
  head.position.y = 1.85; g.add(head);

  const lbl = makeLabel(member.name + ' — ' + ROLE_NAMES[member.role], { bg: 'rgba(15,23,42,0.9)', scale: 2.0, fs: 46 });
  lbl.position.set(0, 2.5 + Math.abs(xoff) * 0.35, 0); g.add(lbl);

  g.traverse(o => { o.userData.deskId = member.desk; o.userData.memberId = member.id; });
  clickable.push(g);
  scene.add(g);
  avatarGroups[member.id] = g;
}

function syncAvatars() {
  Object.values(avatarGroups).forEach(g => {
    scene.remove(g);
    const i = clickable.indexOf(g);
    if (i >= 0) clickable.splice(i, 1);
  });
  for (const k in avatarGroups) delete avatarGroups[k];
  const perDesk = {};
  db.members.filter(m => m.desk).forEach(m => {
    perDesk[m.desk] = perDesk[m.desk] || [];
    perDesk[m.desk].push(m);
  });
  for (const deskId in perDesk) {
    const group = perDesk[deskId];
    group.forEach((m, i) => buildAvatar(m, (i - (group.length - 1) / 2) * 0.95));
  }
}

/* ---------------- أوضة الاجتماعات (نص المكتب) ---------------- */
const MEET = { x: 0, z: 0 };
function buildMeetingRoom() {
  const g = new THREE.Group();
  g.position.set(MEET.x, 0, MEET.z);
  // سجادة
  const carpet = new THREE.Mesh(new THREE.PlaneGeometry(9, 7), new THREE.MeshStandardMaterial({ color: 0xfde8d7 }));
  carpet.rotation.x = -Math.PI / 2; carpet.position.y = 0.02; g.add(carpet);
  // حيطان زجاج (ضهر وجناب، والوش مفتوح للدخول)
  const glass = new THREE.MeshStandardMaterial({ color: 0xbae6fd, transparent: true, opacity: 0.28 });
  const back = new THREE.Mesh(new THREE.BoxGeometry(9, 2.4, 0.12), glass);
  back.position.set(0, 1.2, -3.5); g.add(back);
  const left = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.4, 7), glass);
  left.position.set(-4.5, 1.2, 0); g.add(left);
  const right = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.4, 7), glass);
  right.position.set(4.5, 1.2, 0); g.add(right);
  // ترابيزة الاجتماعات
  const table = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.12, 1.6), new THREE.MeshStandardMaterial({ color: 0x8b6f4e }));
  table.position.y = 0.78; g.add(table);
  const leg = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.78, 0.16), new THREE.MeshStandardMaterial({ color: 0x6b5439 }));
  [[-1.4, -0.6], [1.4, -0.6], [-1.4, 0.6], [1.4, 0.6]].forEach(([lx, lz]) => {
    const l = leg.clone(); l.position.set(lx, 0.39, lz); g.add(l);
  });
  // كراسي حوالين الترابيزة
  const chairGeo = new THREE.BoxGeometry(0.6, 0.5, 0.6);
  const chairMat = new THREE.MeshStandardMaterial({ color: 0xb45309 });
  [[-1.2, -1.3], [0, -1.3], [1.2, -1.3], [-1.2, 1.3], [0, 1.3], [1.2, 1.3]].forEach(([cx, cz]) => {
    const ch = new THREE.Mesh(chairGeo, chairMat);
    ch.position.set(cx, 0.25, cz); g.add(ch);
  });
  // لافتة
  const lbl = makeLabel('أوضة الاجتماعات 🤝', { bg: 'rgba(180,83,9,0.92)', scale: 3.4, fs: 58 });
  lbl.position.set(0, 3.0, 0); g.add(lbl);

  g.traverse(o => { o.userData.meetRoom = true; });
  clickable.push(g);
  scene.add(g);
}
buildMeetingRoom();

/* ---------------- الحركة ---------------- */
const keys = {};
addEventListener('keydown', e => { keys[e.code] = true; });
addEventListener('keyup', e => { keys[e.code] = false; });

const joy = { active: false, dx: 0, dy: 0, id: null };
const joyEl = document.getElementById('joystick');
const stickEl = document.getElementById('stick');

if ('ontouchstart' in window) {
  document.body.classList.add('touch');
  document.getElementById('walkHint').innerHTML = 'امشي بالعصا اللي تحت<br>واسحب الشاشة عشان تلف';
}

let lookId = null, lookLX = 0, lookLY = 0;
let tapInfo = null;

function onDown(x, y, id) {
  if (x < innerWidth * 0.5 && document.body.classList.contains('touch') && y > innerHeight - 190) return; // منطقة العصا
  lookId = id; lookLX = x; lookLY = y;
  tapInfo = { x, y, t: performance.now(), moved: false };
}
function onMove(x, y, id) {
  if (id === lookId) {
    const dx = x - lookLX, dy = y - lookLY;
    if (Math.abs(x - tapInfo.x) + Math.abs(y - tapInfo.y) > 12) tapInfo.moved = true;
    lookLX = x; lookLY = y;
    yaw -= dx * 0.0035;
    pitch = Math.max(-1.2, Math.min(1.2, pitch - dy * 0.0035));
  }
}
function onUp(x, y, id) {
  if (id === lookId) {
    if (tapInfo && !tapInfo.moved && performance.now() - tapInfo.t < 350) handleTap(x, y);
    lookId = null; tapInfo = null;
  }
}

if (renderer) {
renderer.domElement.addEventListener('mousedown', e => onDown(e.clientX, e.clientY, 'm'));
addEventListener('mousemove', e => onMove(e.clientX, e.clientY, 'm'));
addEventListener('mouseup', e => onUp(e.clientX, e.clientY, 'm'));

renderer.domElement.addEventListener('touchstart', e => {
  for (const t of e.changedTouches) {
    const rect = joyEl.getBoundingClientRect();
    if (t.clientX >= rect.left - 20 && t.clientX <= rect.right + 20 && t.clientY >= rect.top - 20 && t.clientY <= rect.bottom + 20) {
      joy.active = true; joy.id = t.identifier;
    } else if (lookId === null) onDown(t.clientX, t.clientY, t.identifier);
  }
  e.preventDefault();
}, { passive: false });

addEventListener('touchmove', e => {
  for (const t of e.changedTouches) {
    if (joy.active && t.identifier === joy.id) {
      const rect = joyEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      let dx = (t.clientX - cx) / 45, dy = (t.clientY - cy) / 45;
      const len = Math.hypot(dx, dy);
      if (len > 1) { dx /= len; dy /= len; }
      joy.dx = dx; joy.dy = dy;
      stickEl.style.transform = `translate(${dx * 30}px, ${dy * 30}px)`;
    } else onMove(t.clientX, t.clientY, t.identifier);
  }
  if (e.cancelable) e.preventDefault();
}, { passive: false });

addEventListener('touchend', e => {
  for (const t of e.changedTouches) {
    if (joy.active && t.identifier === joy.id) {
      joy.active = false; joy.dx = 0; joy.dy = 0; joy.id = null;
      stickEl.style.transform = '';
    } else onUp(t.clientX, t.clientY, t.identifier);
  }
});
}

function updatePlayer(dt) {
  let mx = 0, mz = 0;
  if (keys.KeyW || keys.ArrowUp) mz -= 1;
  if (keys.KeyS || keys.ArrowDown) mz += 1;
  if (keys.KeyA || keys.ArrowLeft) mx -= 1;
  if (keys.KeyD || keys.ArrowRight) mx += 1;
  if (joy.active) { mx += joy.dx; mz += joy.dy; }
  const len = Math.hypot(mx, mz);
  if (len > 0.01) {
    mx /= Math.max(1, len); mz /= Math.max(1, len);
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    // الاتجاه نسبة لزاوية الكاميرا
    const wx = (mx * cos - mz * sin) * player.speed * dt;
    const wz = (mx * sin + mz * cos) * player.speed * dt;
    player.x += wx; player.z += wz;
  }
  player.x = Math.max(-21.5, Math.min(21.5, player.x));
  player.z = Math.max(-13.2, Math.min(13.6, player.z));
  // منع العدي من نص المكاتب
  for (const d of DESKS.concat([{ x: MEET.x, z: MEET.z }])) {
    const dx = player.x - d.x, dz = player.z - d.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1.7 && dist > 0.001) {
      const push = (1.7 - dist);
      player.x += (dx / dist) * push;
      player.z += (dz / dist) * push;
    }
  }
  camera.position.set(player.x, 1.7, player.z);
  camera.rotation.set(pitch, yaw, 0);
}

/* ---------------- الضغط على مكتب ---------------- */
const ray = new THREE.Raycaster();
function handleTap(x, y) {
  const ndc = new THREE.Vector2((x / innerWidth) * 2 - 1, -(y / innerHeight) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hits = ray.intersectObjects(clickable, true);
  if (hits.length) {
    let o = hits[0].object;
    while (o && !o.userData.memberId && !o.userData.deskId && !o.userData.meetRoom) o = o.parent;
    if (o && o.userData.memberId) openPersonCard(o.userData.memberId);
    else if (o && o.userData.deskId) openDeskPanel(o.userData.deskId);
    else if (o && o.userData.meetRoom) openSheet('meetingsSheet');
  }
}


/* ---------------- واجهة اللوحات ---------------- */
const sheets = ['boardSheet', 'membersSheet', 'leadsSheet', 'meetingsSheet', 'deskPanel', 'authSheet', 'personSheet', 'taskSheet'];
function openSheet(id) {
  sheets.forEach(s => document.getElementById(s).classList.toggle('open', s === id));
  if (id === 'boardSheet') renderBoard();
  if (id === 'membersSheet') renderMembers();
  if (id === 'leadsSheet') renderLeads();
  if (id === 'meetingsSheet') renderMeetings();
}
document.querySelectorAll('.sheet .close').forEach(b => b.addEventListener('click', () => openSheet(null)));
document.getElementById('btnBoard').addEventListener('click', () => openSheet('boardSheet'));
document.getElementById('btnMembers').addEventListener('click', () => openSheet('membersSheet'));
document.getElementById('btnLeads').addEventListener('click', () => openSheet('leadsSheet'));
document.getElementById('btnMeetings').addEventListener('click', () => openSheet('meetingsSheet'));
document.getElementById('btnAuth').addEventListener('click', () => openSheet('authSheet'));
document.getElementById('btnLogout').addEventListener('click', doLogout);
document.getElementById('btnLogin').addEventListener('click', doLogin);
document.getElementById('btnSignup').addEventListener('click', doSignup);
document.getElementById('authForm').addEventListener('submit', e => e.preventDefault());

function memberName(id) { const m = db.members.find(x => x.id === id); return m ? m.name : 'مش معين'; }
function memberTeam(id) { const m = db.members.find(x => x.id === id); return m ? m.team : 'manager'; }

/* ---------- كارت العضو ---------- */
const STATUS_BADGE = { new: 'جديدة', doing: 'قيد التنفيذ', review: 'بانتظار المراجعة', done: 'مكتملة' };

function taskDetailHtml(t, withBack) {
  return `
    ${withBack ? '<button class="btn small gray" data-pback="1" type="button">➡ رجوع للكارت</button>' : ''}
    <div class="card" style="margin-top:10px">
      <div class="t-title" style="font-size:17px">${t.title}</div>
      <div class="pc-line">👤 المسؤول: <b>${memberName(t.memberId)}</b></div>
      <div class="pc-line">الحالة: <span class="status-badge sb-${t.status}">${STATUS_BADGE[t.status]}</span></div>
      <div class="pc-line">الأولوية: <span class="prio" style="background:${PRIORITY_STYLE[t.priority] || '#64748b'}">${t.priority}</span></div>
      <div class="pc-line">📅 التسليم: <b>${t.due || 'مفيش تاريخ محدد'}</b></div>
      ${t.notes ? `<div class="t-notes">${t.notes}</div>` : '<div class="hint">مفيش ملاحظات</div>'}
      <div>${taskButtons(t)}</div>
    </div>`;
}

function openTaskDetail(taskId) {
  const t = db.tasks.find(x => x.id === taskId);
  if (!t) return;
  const body = document.getElementById('taskBody');
  body.innerHTML = taskDetailHtml(t, false);
  body.onclick = async e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const t2 = db.tasks.find(x => x.id === b.dataset.id);
    if (!t2) return;
    const act = b.dataset.act;
    if (act === 'approve' && !canApprove()) { toast(denyMsg('مشرف أو مدير')); return; }
    const map = { start: 'doing', toReview: 'review', approve: 'done', backToDoing: 'doing', reopen: 'new' };
    const ok = await setTaskStatus(t2.id, map[act]);
    if (!ok) return;
    renderBoard();
    const t3 = db.tasks.find(x => x.id === t2.id);
    if (t3) body.innerHTML = taskDetailHtml(t3, false);
    toast(`المهمة بقت: ${STATUS_LABEL[map[act]]}`);
  };
  openSheet('taskSheet');
}

function openPersonCard(memberId) {
  const m = db.members.find(x => x.id === memberId);
  if (!m) return;
  const d = DESKS.find(x => x.id === m.desk);
  const color = '#' + (TEAM_COLORS[m.team] || 0x334155).toString(16).padStart(6, '0');
  const initial = (m.name || '؟').trim().charAt(0);
  const current = db.tasks.filter(t => t.memberId === m.id && t.status !== 'done');
  const body = document.getElementById('personBody');
  body.innerHTML = `
    <div class="pc-head">
      <div class="pc-avatar" style="background:${color}">${initial}</div>
      <div class="pc-name">${m.name}</div>
      <div class="pc-sub">${ROLE_NAMES[m.role] || m.role}</div>
      <div class="pc-sub">${TEAM_NAMES[m.team] || m.team}</div>
      <div class="pc-row">
        <span>🪑 ${d ? d.label : 'من غير مكتب'}</span>
        <span>🛡 ${ROLE_NAMES[m.role] || m.role}</span>
      </div>
    </div>
    <h3 class="pc-tasks-title">المهام الحالية (${current.length})</h3>
    ${current.length ? current.map(t => `
      <div class="pc-task" data-ptask="${t.id}">
        <span class="pc-task-title">${t.title}</span>
        <span class="status-badge sb-${t.status}">${STATUS_BADGE[t.status]}</span>
      </div>`).join('') : '<div class="hint">مفيش مهام حالية 🎉</div>'}
  `;
  body.onclick = async e => {
    const back = e.target.closest('[data-pback]');
    if (back) { openPersonCard(memberId); return; }
    const row = e.target.closest('[data-ptask]');
    if (row) {
      const t = db.tasks.find(x => x.id === row.dataset.ptask);
      if (t) { body.innerHTML = taskDetailHtml(t, true); }
      return;
    }
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const t = db.tasks.find(x => x.id === b.dataset.id);
    if (!t) return;
    const act = b.dataset.act;
    if (act === 'approve' && !canApprove()) { toast(denyMsg('مشرف أو مدير')); return; }
    const map = { start: 'doing', toReview: 'review', approve: 'done', backToDoing: 'doing', reopen: 'new' };
    const ok = await setTaskStatus(t.id, map[act]);
    if (!ok) return;
    openPersonCard(memberId);
    toast(`المهمة بقت: ${STATUS_LABEL[map[act]]}`);
  };
  openSheet('personSheet');
}

/* ---------- لوحة المهام ---------- */
function taskButtons(t) {
  const out = [];
  if (t.status === 'new') out.push(`<button class="btn small" data-act="start" data-id="${t.id}">ابدأ الشغل ▶️</button>`);
  if (t.status === 'doing') out.push(`<button class="btn small" data-act="toReview" data-id="${t.id}">خلصتها، للمراجعة 📮</button>`);
  if (t.status === 'review') {
    out.push(`<button class="btn small purple" data-act="approve" data-id="${t.id}" ${canApprove() ? '' : 'disabled'}>اعتماد ✅</button>`);
    out.push(`<button class="btn small gray" data-act="backToDoing" data-id="${t.id}">ترجع تاني 🔁</button>`);
  }
  if (t.status === 'done') out.push(`<button class="btn small gray" data-act="reopen" data-id="${t.id}">افتحها تاني 🔁</button>`);
  return out.join('');
}

const PRIORITY_STYLE = { 'عالية': '#dc2626', 'متوسطة': '#b45309', 'منخفضة': '#64748b' };
function taskMeta(t) {
  const bits = [`<span class="chip ${memberTeam(t.memberId)}">${memberName(t.memberId)}</span>`];
  if (t.priority) bits.push(`<span class="prio" style="background:${PRIORITY_STYLE[t.priority] || '#64748b'}">${t.priority}</span>`);
  if (t.due) {
    const late = t.status !== 'done' && t.due < new Date().toISOString().slice(0, 10);
    bits.push(`<span class="due${late ? ' late' : ''}">📅 ${t.due}${late ? ' (متأخرة)' : ''}</span>`);
  }
  return bits.join(' ');
}

let boardTab = 'team'; // team | ahmed | daily | done
let boardView = 'cols'; // cols | cards
document.getElementById('tabTeam').addEventListener('click', () => { boardTab = 'team'; renderBoard(); });
document.getElementById('tabAhmed').addEventListener('click', () => { boardTab = 'ahmed'; renderBoard(); });
document.getElementById('tabDaily').addEventListener('click', () => { boardTab = 'daily'; renderBoard(); });
document.getElementById('tabDone').addEventListener('click', () => { boardTab = 'done'; renderBoard(); });
document.getElementById('btnViewCols').addEventListener('click', () => { boardView = 'cols'; renderBoard(); });
document.getElementById('btnViewCards').addEventListener('click', () => { boardView = 'cards'; renderBoard(); });
document.getElementById('btnClientView').addEventListener('click', () => {
  const on = document.body.classList.toggle('client-view');
  document.getElementById('btnClientView').classList.toggle('active', on);
  toast(on ? 'وضع العرض للعميل 👔 — قراءة بس، من غير أزرار تعديل' : 'رجعنا للوضع العادي');
});

function renderBoard() {
  const hint = document.getElementById('taskFormHint');
  hint.textContent = canAssign() ? '' : denyMsg('مشرف أو مدير عشان تكلف مهمة');
  document.querySelector('#taskForm .btn').disabled = !canAssign();
  document.getElementById('tabTeam').classList.toggle('purple', boardTab === 'team');
  document.getElementById('tabAhmed').classList.toggle('purple', boardTab === 'ahmed');
  document.getElementById('tabDaily').classList.toggle('purple', boardTab === 'daily');
  document.getElementById('tabDone').classList.toggle('purple', boardTab === 'done');

  const sel = document.getElementById('taskMember');
  sel.innerHTML = db.members.map(m => `<option value="${m.id}">${m.name} (${TEAM_NAMES[m.team] || m.team})</option>`).join('');

  const board = document.getElementById('board');
  if (boardTab === 'done') {
    const done = db.tasks.filter(t => t.status === 'done').slice().reverse();
    board.innerHTML = done.length ? done.map(t => `
      <div class="task clickable" data-task="${t.id}">
        <div class="t-title">✅ ${t.title}</div>
        <div class="t-meta">${taskMeta(t)}${t.mine ? ' 📌 مهمة أحمد' : ''}</div>
        ${t.notes ? `<div class="t-notes">${t.notes}</div>` : ''}
        <div>${taskButtons(t)}</div>
      </div>`).join('') : '<div class="hint">لسه مفيش تسليمات</div>';
    return;
  }
  const pool = boardTab === 'daily'
    ? db.tasks.filter(t => t.status === 'new' || t.status === 'doing')
    : db.tasks.filter(t => boardTab === 'ahmed' ? t.mine : !t.mine);
  document.getElementById('btnViewCols').classList.toggle('purple', boardView === 'cols');
  document.getElementById('btnViewCards').classList.toggle('purple', boardView === 'cards');
  if (boardView === 'cards') {
    const order = { new: 0, doing: 1, review: 2, done: 3 };
    const pr = { 'عالية': 0, 'متوسطة': 1, 'منخفضة': 2 };
    const sorted = pool.slice().sort((a, b) => (order[a.status] - order[b.status]) || ((pr[a.priority] ?? 1) - (pr[b.priority] ?? 1)));
    board.innerHTML = '<div class="cards-grid">' + (sorted.map(t => `
      <div class="task big-card clickable" data-task="${t.id}">
        <div class="t-title">${t.title}</div>
        <div class="t-meta">${taskMeta(t)}</div>
        <div class="t-status-line">${STATUS_LABEL[t.status]}${t.mine ? ' 📌' : ''}</div>
        ${t.notes ? `<div class="t-notes">${t.notes}</div>` : ''}
        <div>${taskButtons(t)}</div>
      </div>`).join('') || '<div class="hint">مفيش مهام هنا</div>') + '</div>';
    return;
  }
  board.innerHTML = STATUS.map(s => {
    const tasks = pool.filter(t => t.status === s.id);
    const cards = tasks.map(t => `
      <div class="task clickable" data-task="${t.id}">
        <div class="t-title">${t.title}</div>
        <div class="t-meta">${taskMeta(t)}</div>
        ${t.notes ? `<div class="t-notes">${t.notes}</div>` : ''}
        <div>${taskButtons(t)}</div>
      </div>`).join('') || '<div class="hint">مفيش مهام هنا</div>';
    return `<div class="col c-${s.id}"><h3>${s.label} (${tasks.length})</h3>${cards}</div>`;
  }).join('');
}

async function addTask(title, memberId, mine, priority, due, notes) {
  if (remote.ok) {
    const { error } = await sb.from('office_tasks').insert({ title, member_id: memberId || null, mine: !!mine, priority: priority || 'متوسطة', due_date: due || null, notes: notes || '' });
    if (error) { toast('المهمة متسجلتش على السيرفر ❌'); return false; }
    await refresh(); return true;
  }
  db.tasks.push({ id: uid('t'), title, memberId, status: 'new', mine, priority: priority || 'متوسطة', due: due || '', notes: notes || '' }); save(); return true;
}

async function setTaskStatus(id, status) {
  if (remote.ok) {
    const { error } = await sb.from('office_tasks').update({ status }).eq('id', id);
    if (error) { toast('التعديل متمش — السيرفر رفضه ❌'); return false; }
    await refresh(); return true;
  }
  const t = db.tasks.find(x => x.id === id); if (t) { t.status = status; save(); }
  return true;
}

document.getElementById('taskForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!canAssign()) { toast(denyMsg('مشرف أو مدير')); return; }
  const title = document.getElementById('taskTitle').value.trim();
  const memberId = document.getElementById('taskMember').value;
  const mine = document.getElementById('taskMine').checked;
  const priority = document.getElementById('taskPriority').value;
  const due = document.getElementById('taskDue').value;
  const notes = document.getElementById('taskNotes').value.trim();
  if (!title) return;
  const ok = await addTask(title, memberId, mine, priority, due, notes);
  if (!ok) return;
  document.getElementById('taskTitle').value = '';
  document.getElementById('taskMine').checked = false;
  document.getElementById('taskDue').value = '';
  document.getElementById('taskNotes').value = '';
  renderBoard();
  toast(`اتكلفت المهمة لـ ${memberName(memberId)} ✅`);
});

document.getElementById('board').addEventListener('click', async e => {
  const b = e.target.closest('button[data-act]');
  if (!b) {
    const card = e.target.closest('.task[data-task]');
    if (card) openTaskDetail(card.dataset.task);
    return;
  }
  const t = db.tasks.find(x => x.id === b.dataset.id);
  if (!t) return;
  const act = b.dataset.act;
  if (act === 'approve' && !canApprove()) { toast(denyMsg('مشرف أو مدير')); return; }
  const map = { start: 'doing', toReview: 'review', approve: 'done', backToDoing: 'doing', reopen: 'new' };
  const ok = await setTaskStatus(t.id, map[act]);
  if (!ok) return;
  renderBoard();
  if (act === 'approve') toast('اتعملت مراجعة واتعتمدت ✅');
  else toast(`المهمة بقت: ${STATUS_LABEL[map[act]]}`);
});

/* ---------- الأعضاء وروابط الدعوة ---------- */
function fillDeskOptions(sel) {
  sel.innerHTML = '<option value="">من غير مكتب</option>' +
    DESKS.filter(d => d.team !== 'manager').map(d => {
      const taken = db.members.find(m => m.desk === d.id);
      return `<option value="${d.id}">${TEAM_NAMES[d.team]} — ${d.label}${taken ? ' (فيه حد عليه)' : ''}</option>`;
    }).join('');
}

function renderMembers() {
  const hint = document.getElementById('memberFormHint');
  hint.textContent = canAddMember() ? '' : denyMsg('مدير عشان تضيف عضو يدوي');
  document.querySelector('#memberForm .btn').disabled = !canAddMember();

  document.getElementById('inviteCard').style.display = canAssign() ? '' : 'none';
  document.getElementById('membersList').onclick = e => {
    const row = e.target.closest('[data-person]');
    if (row) openPersonCard(row.dataset.person);
  };
  fillDeskOptions(document.getElementById('memberDesk'));
  fillDeskOptions(document.getElementById('inviteDesk'));

  const list = document.getElementById('membersList');
  list.innerHTML = ['hanafi', 'muse', 'manager'].map(team => {
    const rows = db.members.filter(m => m.team === team).map(m => {
      const d = DESKS.find(x => x.id === m.desk);
      return `<div class="member-row clickable" data-person="${m.id}" title="اضغط عشان تفتح كارت العضو">
        <div class="info"><span class="chip ${m.team}">${m.name}</span> <span class="role-badge">${ROLE_NAMES[m.role] || m.role}</span>
        <div class="sub">${d ? 'مكتب: ' + d.label : 'من غير مكتب'}${m.userId ? ' — معاه حساب دخول ✅' : ''}</div></div>
      </div>`;
    }).join('');
    return `<div class="card"><b>${TEAM_NAMES[team]}</b>${rows || '<div class="hint">مفيش أعضاء</div>'}</div>`;
  }).join('');
}

document.getElementById('memberForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!canAddMember()) { toast(denyMsg('مدير')); return; }
  const name = document.getElementById('memberName').value.trim();
  if (!name) return;
  const member = {
    name,
    team: document.getElementById('memberTeam').value,
    role: document.getElementById('memberRole').value,
    desk: document.getElementById('memberDesk').value || null,
  };
  if (remote.ok) {
    const { error } = await sb.from('office_members').insert(member);
    if (error) { toast('العضو متسجلش على السيرفر ❌'); return; }
    await refresh();
  } else {
    db.members.push({ id: uid('u'), ...member }); save();
    syncAvatars();
  }
  document.getElementById('memberName').value = '';
  renderMembers();
  toast(`اتضاف ${name} لـ ${TEAM_NAMES[member.team]} ✅`);
});

document.getElementById('btnInvite').addEventListener('click', async () => {
  if (!canAssign()) { toast(denyMsg('مشرف أو مدير')); return; }
  if (!remote.ok || !session) { toast('لينكات الدعوة شغالة بس والسيرفر متاح وإنت داخل بحسابك'); return; }
  const team = document.getElementById('inviteTeam').value;
  const role = document.getElementById('inviteRole').value;
  const desk = document.getElementById('inviteDesk').value || null;
  const { data, error } = await sb.from('office_invites')
    .insert({ team, role, desk, created_by: session.user.id })
    .select('token').single();
  if (error) { toast('اللينك معملتش ❌'); return; }
  const link = SITE_URL + '?invite=' + data.token;
  const out = document.getElementById('inviteOut');
  out.innerHTML = `ابعت اللينك ده للعضو الجديد (يستخدم مرة واحدة):<br><b dir="ltr" style="font-size:12px;word-break:break-all">${link}</b>`;
  try { await navigator.clipboard.writeText(link); toast('اللينك اتنسخ 📋'); }
  catch (e) { toast('اللينك جاهز تحت — انسخه وابعته'); }
});

/* ---------- الليدز ---------- */
function renderLeads() {
  const hint = document.getElementById('leadFormHint');
  hint.textContent = canLead() ? '' : denyMsg('مشرف أو مدير عشان تضيف ليد');
  document.querySelector('#leadForm .btn').disabled = !canLead();

  const list = document.getElementById('leadsList');
  list.innerHTML = db.leads.map(l => `
    <div class="lead-row card">
      <div class="info"><b>${l.name}</b>
        <div class="sub">المصدر: ${l.source}${l.notes ? ' — ' + l.notes : ''}</div>
      </div>
      <button class="btn small gray" data-lead="${l.id}">${l.stage} ⬅</button>
    </div>`).join('') || '<div class="hint">مفيش ليدز لسه</div>';
}

document.getElementById('leadForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!canLead()) { toast(denyMsg('مشرف أو مدير')); return; }
  const name = document.getElementById('leadName').value.trim();
  if (!name) return;
  const lead = {
    name,
    channel: document.getElementById('leadSource').value,
    note: document.getElementById('leadNotes').value.trim(),
    stage: 'جديد',
  };
  if (remote.ok) {
    const { error } = await sb.from('office_leads').insert(lead);
    if (error) { toast('الليد متسجلش على السيرفر ❌'); return; }
    await refresh();
  } else {
    db.leads.push({ id: uid('l'), name: lead.name, source: lead.channel, notes: lead.note, stage: lead.stage }); save();
  }
  document.getElementById('leadName').value = '';
  document.getElementById('leadNotes').value = '';
  renderLeads();
  toast('اتضاف الليد ✅');
});

document.getElementById('leadsList').addEventListener('click', async e => {
  const b = e.target.closest('button[data-lead]');
  if (!b) return;
  if (!canLead()) { toast(denyMsg('مشرف أو مدير')); return; }
  const l = db.leads.find(x => x.id === b.dataset.lead);
  if (!l) return;
  const next = LEAD_STAGES[(LEAD_STAGES.indexOf(l.stage) + 1) % LEAD_STAGES.length];
  if (remote.ok) {
    const { error } = await sb.from('office_leads').update({ stage: next }).eq('id', l.id);
    if (error) { toast('التعديل متمش ❌'); return; }
    await refresh();
  } else {
    l.stage = next; save();
  }
  renderLeads();
});

/* ---------- الاجتماعات ---------- */
function renderMeetings() {
  const hint = document.getElementById('meetingFormHint');
  hint.textContent = canLead() ? '' : denyMsg('مشرف أو مدير عشان تسجل اجتماع');
  document.querySelector('#meetingForm .btn').disabled = !canLead();

  const list = document.getElementById('meetingsList');
  list.innerHTML = db.meetings.slice().reverse().map(g => `
    <div class="card">
      <b>${g.title}</b> <span class="role-badge">${g.date || ''}</span>
      <div class="sub" style="margin-top:5px;font-size:13px;color:#475569">${g.notes || ''}</div>
    </div>`).join('') || '<div class="hint">مفيش اجتماعات متسجلة</div>';
}

document.getElementById('meetingForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!canLead()) { toast(denyMsg('مشرف أو مدير')); return; }
  const title = document.getElementById('meetingTitle').value.trim();
  if (!title) return;
  const notes = document.getElementById('meetingNotes').value.trim();
  if (remote.ok) {
    const { error } = await sb.from('office_meetings').insert({ title, notes, when_text: new Date().toISOString().slice(0, 10) });
    if (error) { toast('الاجتماع متسجلش على السيرفر ❌'); return; }
    await refresh();
  } else {
    db.meetings.push({ id: uid('g'), title, date: new Date().toISOString().slice(0, 10), notes }); save();
  }
  document.getElementById('meetingTitle').value = '';
  document.getElementById('meetingNotes').value = '';
  renderMeetings();
  toast('اتسجل الاجتماع ✅');
});

/* ---------- لوحة المكتب من المشهد ---------- */
function openDeskPanel(deskId) {
  const d = DESKS.find(x => x.id === deskId);
  if (!d) return;
  const member = db.members.find(m => m.desk === deskId);
  document.getElementById('deskTitle').textContent = `${TEAM_NAMES[d.team]} — ${d.label}`;
  const body = document.getElementById('deskBody');
  let html = '';
  if (member) {
    html += `<div class="card"><b>${member.name}</b> <span class="role-badge">${ROLE_NAMES[member.role]}</span></div>`;
    const tasks = db.tasks.filter(t => t.memberId === member.id && t.status !== 'done');
    html += tasks.length
      ? tasks.map(t => `<div class="task clickable" data-task="${t.id}"><div class="t-title">${t.title}</div><div class="t-meta">${STATUS_LABEL[t.status]} — ${taskMeta(t)}</div>${t.notes ? `<div class="t-notes">${t.notes}</div>` : ''}<div>${taskButtons(t)}</div></div>`).join('')
      : '<div class="hint">مفيش مهام مفتوحة</div>';
  } else {
    html += '<div class="hint">المكتب ده فاضي — ضيف عضو من لوحة الأعضاء واختارله المكتب ده.</div>';
  }
  body.innerHTML = html;
  body.onclick = async e => {
    const b = e.target.closest('button[data-act]');
    if (!b) {
      const card = e.target.closest('.task[data-task]');
      if (card) openTaskDetail(card.dataset.task);
      return;
    }
    const t = db.tasks.find(x => x.id === b.dataset.id);
    if (!t) return;
    const act = b.dataset.act;
    if (act === 'approve' && !canApprove()) { toast(denyMsg('مشرف أو مدير')); return; }
    const map = { start: 'doing', toReview: 'review', approve: 'done', backToDoing: 'doing', reopen: 'new' };
    const ok = await setTaskStatus(t.id, map[act]);
    if (!ok) return;
    openDeskPanel(deskId);
    toast(`المهمة بقت: ${STATUS_LABEL[map[act]]}`);
  };
  openSheet('deskPanel');
}

/* ---------------- التشغيل ---------------- */
function renderAll() {
  renderBoard(); renderMembers(); renderLeads(); renderMeetings();
}

let last = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  updatePlayer(dt);
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
}
if (renderer) requestAnimationFrame(loop);

addEventListener('resize', () => {
  if (!renderer) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && remote.ok) refresh();
});

(async function boot() {
  if (inviteToken) document.getElementById('inviteNote').style.display = '';
  try {
    sb = createClient(SUPABASE_URL, SUPABASE_KEY);
    const { data } = await sb.auth.getSession();
    session = data.session;
    remote.ok = true;
  } catch (e) {
    remote.ok = false;
  }
  if (!remote.ok) {
    fallbackLoad();
    renderAll(); syncAvatars(); updateMeUI();
    return;
  }
  if (session) {
    try { await ensureMembership(); } catch (e) { /* الشبكة */ }
  } else if (inviteToken) {
    openSheet('authSheet');
  }
  await refresh();
  updateMeUI();
})();
