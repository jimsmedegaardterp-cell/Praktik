// Syntetisk testdatasæt (opdigtede adresser, ingen kundedata) (Vendsyssel): 20 SkvizBiz-lignende 4-ugers ruter, ~450 kunder, 8-ugers kunder stablet på samme omgang.
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
export const START = '2027-01-06'; export const ST = { lat: 57.4705, lng: 10.2005 };
const TOWNS = [['Hjørring', 57.464, 9.982, 70], ['Sindal', 57.470, 10.205, 45], ['Hirtshals', 57.588, 9.958, 40], ['Frederikshavn', 57.441, 10.535, 35], ['Bindslev', 57.541, 10.198, 25],
  ['Tversted', 57.584, 10.186, 25], ['Horne', 57.519, 10.115, 15], ['Tornby', 57.547, 9.930, 15], ['Mygdal', 57.535, 9.990, 15], ['Bjergby', 57.497, 9.952, 15], ['Astrup', 57.438, 10.245, 15],
  ['Tårs', 57.383, 10.117, 25], ['Vrå', 57.354, 9.942, 25], ['Lønstrup', 57.478, 9.795, 20], ['Ålbæk', 57.592, 10.420, 15], ['Hjallerup', 57.165, 10.150, 0], ['Sæby', 57.333, 10.520, 20], ['Hundelev', 57.420, 9.890, 10], ['Ugilt', 57.427, 10.060, 10], ['Lendum', 57.395, 10.360, 10]];
export function gen({ seed = 7, mode = 'random', scale = 1, durMul = 0.8, mix = 0.25, season = 0, until = '2028-03-31' } = {}) { const mixArg = mix;
  let s = seed; const R = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const db = S.emptyDb(); let n = 0;
  // 20 ruter (dag k i 4-ugers cyklus), hver dækker 1–2 byer
  const pts = []; for (const [name, lat, lng, cnt] of TOWNS) for (let i = 0; i < Math.round(cnt * scale); i++) { const big = /Hjørring|Frederikshavn/.test(name) ? 2.2 : 1; pts.push({ town: name, lat: lat + (R() - 0.5) * 0.025 * big, lng: lng + (R() - 0.5) * 0.045 * big }); }
  // SkvizBiz-lignende: sorter efter vinkel fra depot → 20 sammenhængende ruter (ca. lige mange kunder)
  pts.sort((a, b) => Math.atan2(a.lat - ST.lat, a.lng - ST.lng) - Math.atan2(b.lat - ST.lat, b.lng - ST.lng));
  const per = Math.ceil(pts.length / 20); const MIXED = {};
  // historik: en del kunder ligger på en "forkert" rute (sat ind hvor der var plads) – 1–4 ruter væk
  if (mix) { const keep = []; pts.forEach((p, i) => { const k = Math.min(19, Math.floor(i / per)); if (R() < mix) { const t = (k + (R() < 0.5 ? -1 : 1) * (1 + Math.floor(R() * 4)) + 20) % 20; (MIXED[t] ||= []).push(p); keep.push(null); } else keep.push(p); });
    const byK = {}; keep.forEach((p, i) => { if (p) (byK[Math.min(19, Math.floor(i / per))] ||= []).push(p); }); pts.length = 0; for (let k = 0; k < 20; k++) { const arr = byK[k] || []; while (arr.length < per) arr.push(null); pts.push(...arr.slice(0, per)); } }
  for (let k = 0; k < 20; k++) {
    const w = Math.floor(k / 5), wd = k % 5; const anchor = D.addDays('2027-01-04', w * 7 + wd); // man 4/1 …
    const mine = pts.slice(k * per, (k + 1) * per).concat(MIXED[k] || []); const r = { id: 'R' + k, name: (mine.find(Boolean) || {}).town + ' ' + k, intervalWeeks: 4, anchorDate: anchor, order: [] }; db.routes.push(r);
    for (const p of mine) { if (!p) continue; const i = n++; const x = R(); const iv = x < 0.58 ? 4 : x < 0.93 ? 8 : x < 0.97 ? 12 : 16;
      const dur = Math.max(5, Math.round((8 + (-Math.log(R() || 1e-9)) * 13) * durMul)); // gns ~21 min
      const ph = iv === 8 ? (mode === 'aligned' ? 0 : (R() < 0.5 ? 0 : 28)) : iv > 8 ? Math.floor(R() * iv / 4) * 28 : 0;
      db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: p.town + ' vej ' + i, lat: p.lat, lng: p.lng }); db.customers.push({ id: 'c' + i, name: 'K' + i });
      db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: r.id, service: 'Vinduesvask', price: 300, intervalWeeks: iv, durationMin: dur, anchorDate: D.addDays(anchor, ph), seasonMonths: season && (i * 7919) % 1000 < season * 1000 ? [3, 4, 5, 6, 7, 8, 9, 10, 11] : [], active: true });
      r.order.push('a' + i); }
  }
  db.routes.push({ id: 'RT', name: 'Tagrenderens', intervalWeeks: 52, anchorDate: '2027-09-01', order: [] });
  S.planAhead(db, until, '2026-12-01');
  return db;
}
