// QR labels on A4 sticker sheets: 21 per sheet (3 × 7), each 63.5 × 38.1 mm. One laptop = one label.
// The QR holds only the sticker code (what the Scan screen reads). The code is also printed under it, so it can be typed.
// Opens a print preview page: start position (to use up a part-used sheet), calibration and a test print of the borders.
import { $, esc } from './dom.js';
import { toast } from './feedback.js';
import { cachedLaptop } from '../api/store.js';
import { stickerName, printStickers } from './print.js';

// Sheet measurements in mm. Change these after measuring the real sticker sheet.
export const LABEL_SHEET = {
  cols: 3, rows: 7,
  labelW: 63.5, labelH: 38.1,
  top: 15.15, left: 7.2,        // page edge to the first label
  colGap: 2.5, rowGap: 0,
  qr: 25                        // QR size
};
const PER = LABEL_SHEET.cols * LABEL_SHEET.rows;
const CAL = 'fcl_label_cal';    // this phone's printer offset {x, y} in mm
const mm = n => `${Math.round(n * 100) / 100}mm`;

let codes = [], start = 1, test = false, cal = { x: 0, y: 0 };
const qrCache = new Map();

function qrUrl(code) {
  if (!qrCache.has(code)) {
    const box = document.createElement('div');
    new QRCode(box, { text: code, width: 320, height: 320, correctLevel: QRCode.CorrectLevel.M });   // ~325 dpi at 25 mm
    qrCache.set(code, box.querySelector('canvas').toDataURL('image/png'));
  }
  return qrCache.get(code);
}

function label(code) {
  const l = cachedLaptop(code);
  return `<div class="lbq"><img src="${qrUrl(code)}" alt=""><div class="lbc">${esc(code)}</div></div>
    <div class="lbt"><b>${esc(stickerName(l))}</b>${l?.shorthand ? `<span class="lbs">${esc(l.shorthand)}</span>` : ''}
    ${l?.serial ? `<span>S/N ${esc(l.serial)}</span>` : ''}</div>`;
}

// The A4 pages: positions before `start` stay blank on the first sheet. Test print: one sheet of borders only.
function sheets() {
  const C = LABEL_SHEET, cells = test ? Array(PER).fill('') : [...Array(start - 1).fill(null), ...codes];
  const pages = [];
  for (let p = 0; p < cells.length; p += PER) pages.push(cells.slice(p, p + PER));
  return pages.map(page => `<div class="lsheet">${page.map((c, i) => {
    const r = Math.floor(i / C.cols), k = i % C.cols;
    const pos = `left:${mm(C.left + cal.x + k * (C.labelW + C.colGap))};top:${mm(C.top + cal.y + r * (C.labelH + C.rowGap))};width:${mm(C.labelW)};height:${mm(C.labelH)}`;
    return c === null ? '' : `<div class="lbl${test ? ' test' : ''}" style="${pos}">${test ? '' : label(c)}</div>`;
  }).join('')}</div>`).join('');
}

function render() {
  const pv = $('lblprev'); if (!pv) return;
  const n = codes.length, pages = test ? 1 : Math.ceil((start - 1 + n) / PER);
  $('lblsum').textContent = test ? 'Test print: label borders only, 1 sheet' : `${n} label${n === 1 ? '' : 's'} on ${pages} sheet${pages === 1 ? '' : 's'}`;
  pv.innerHTML = sheets();
}

export function openLabels(list) {
  if (typeof QRCode === 'undefined') return toast('The QR maker did not load. Reload the app and try again.');
  codes = [...new Set(list)]; start = 1; test = false;
  if (!codes.length) return toast('Choose at least one laptop');
  try { cal = { x: 0, y: 0, ...JSON.parse(localStorage.getItem(CAL)) }; } catch (e) { cal = { x: 0, y: 0 }; }
  $('lblpage')?.remove();
  const d = document.createElement('div');
  d.id = 'lblpage'; d.className = 'lblpage';
  d.innerHTML = `<div class="lbltop"><h2>Print labels</h2><button class="ghost sm" onclick="A.lblClose()" aria-label="Close">✕</button></div>
  <div class="lblbody">
    <p class="lblnote">Print at <b>100% / Actual size</b>, not "Fit to page". Margins: <b>None</b>.</p>
    <div class="row nw">
      <div><label for="lblstart">Start from label</label><select id="lblstart" onchange="A.lblSet('start',this.value)">${Array.from({ length: PER }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('')}</select></div>
      <div><label for="lblx">Move right (mm)</label><input id="lblx" type="number" step="0.1" inputmode="decimal" value="${cal.x}" onchange="A.lblSet('x',this.value)"></div>
      <div><label for="lbly">Move down (mm)</label><input id="lbly" type="number" step="0.1" inputmode="decimal" value="${cal.y}" onchange="A.lblSet('y',this.value)"></div>
    </div>
    <p class="muted" style="margin-top:6px">Start from label: labels 1, 2, 3 run across the first row. Move right / down: use minus numbers to move left / up. This phone remembers them.</p>
    <label class="tog"><input type="checkbox" id="lbltest" onchange="A.lblSet('test',this.checked)">Test print: borders only, on plain paper, to hold against the sticker sheet</label>
    <div class="row" style="margin-top:14px"><button onclick="A.lblPrint()">Print</button><button class="ghost" onclick="A.lblOld()">Old stickers (4 per row)</button></div>
    <p class="muted" id="lblsum" style="margin-top:10px"></p>
    <div class="lblprev" id="lblprev"></div>
  </div>`;
  document.body.appendChild(d);
  render();
}

export const actions = {
  printLabels: openLabels,
  lblClose() { $('lblpage')?.remove(); $('lblpagecss')?.remove(); },
  lblSet(k, v) {
    if (k === 'start') start = Math.min(PER, Math.max(1, +v || 1));
    else if (k === 'test') test = !!v;
    else {
      cal[k] = Math.max(-20, Math.min(20, Number(v) || 0));
      try { localStorage.setItem(CAL, JSON.stringify(cal)); } catch (e) { /* private mode: only for now */ }
    }
    render();
  },
  lblPrint() {
    const pa = $('printArea');
    pa.innerHTML = sheets();
    // margin 0 only while labels print (bills keep their 8 mm); also removed when this page closes,
    // for phones that never send afterprint
    $('lblpagecss')?.remove();
    const st = document.createElement('style'); st.id = 'lblpagecss'; st.textContent = '@page{size:A4;margin:0}';
    document.head.appendChild(st);
    addEventListener('afterprint', () => st.remove(), { once: true });
    setTimeout(() => window.print(), 300);
  },
  lblOld() { const c = codes; actions.lblClose(); printStickers(c); }
};
