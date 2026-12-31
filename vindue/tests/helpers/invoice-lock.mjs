// Efterligning af låsefunktionerne i schema.sql (invoice_reserve, invoice_done, invoice_release_begin/end) til node-testene.
// At den svarer som den rigtige PostgreSQL, kontrolleres af vindue/supabase/test/lock_parity.mjs (kører i CI via run.sh).
export const LEASE = 600e3;
export function invoiceLock({ now = () => Date.now() } = {}) {
  const refs = new Map(), visits = new Map(); let seq = 0; const K = (a, x) => a + '|' + x;
  const busy = (x) => x?.until > now();
  return { refs, visits,
    invoice_reserve({ a, r, visits: ids }) {
      const v = [...new Set(ids.filter(Boolean))].sort(); if (!v.length || !r) throw new Error('Ugyldig reservation');
      const x = refs.get(K(a, r));
      if (x?.state === 'frigivet') return { state: 'released', reason: x.reason };
      if (busy(x)) return { state: 'busy' };
      if (x?.visits.length && x.visits.join() !== v.join()) return { state: 'mismatch' };
      const c = [...new Set(v.map((id) => visits.get(K(a, id))).filter((o) => o && o !== r))].sort(); if (c.length) return { state: 'conflict', refs: c };
      const lease = 'l' + ++seq; refs.set(K(a, r), { state: 'aktiv', visits: v, lease, until: now() + LEASE }); v.forEach((id) => visits.set(K(a, id), r));
      return { state: 'ok', lease };
    },
    invoice_done({ a, r, l }) { const x = refs.get(K(a, r)); if (x && x.lease === l) x.lease = x.until = null; return null; },
    invoice_release_begin({ a, r }) {
      const x = refs.get(K(a, r)); if (x?.state === 'frigivet') return { state: 'released', reason: x.reason };
      if (busy(x)) return { state: 'busy' };
      const lease = 'l' + ++seq; refs.set(K(a, r), { visits: [], ...x, state: 'frigives', lease, until: now() + LEASE }); return { state: 'ok', lease };
    },
    invoice_release_end({ a, r, l, why }) {
      const x = refs.get(K(a, r)); if (!x || x.lease !== l || x.state !== 'frigives' || (why && !busy(x))) return false;
      Object.assign(x, { state: why ? 'frigivet' : 'aktiv', reason: why, lease: null, until: null });
      if (why) for (const [k, ref] of visits) if (ref === r && k.startsWith(a + '|')) visits.delete(k);
      return true;
    },
  };
}
