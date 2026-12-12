import { reducer } from '../state/reducer';
import { at, card, cardPayment, debit, expense, legacyCardPayment, stateWith } from './helpers/factories';

describe('reducer: pares de pago de TDC (cero huérfanos)', () => {
  const deb = debit({ initial: 1_000_000 });
  const cc = card();
  const date = at(2026, 5, 10);

  it('ADD_TXS agrega ambos lados de forma atómica', () => {
    const pair = cardPayment(deb.id, cc.id, 25_000, date);
    const s = reducer(stateWith({ accounts: [deb, cc] }), { type: 'ADD_TXS', txs: pair });
    expect(s.transactions.map(t => t.id).sort()).toEqual(pair.map(t => t.id).sort());
  });

  it.each([0, 1])('DELETE_TX de cualquier lado (%i) borra el par completo por transferPairId', (side) => {
    const pair = cardPayment(deb.id, cc.id, 25_000, date);
    const keep = expense(deb.id, 100, date);
    const s = reducer(stateWith({ accounts: [deb, cc], transactions: [...pair, keep] }), { type: 'DELETE_TX', id: pair[side].id });
    expect(s.transactions).toEqual([keep]);
  });

  it.each([0, 1])('fallback de pares antiguos t-exp-X ↔ t-inc-X+1 (lado %i)', (side) => {
    const pair = legacyCardPayment(deb.id, cc.id, 25_000, date);
    const s = reducer(stateWith({ accounts: [deb, cc], transactions: pair }), { type: 'DELETE_TX', id: pair[side].id });
    expect(s.transactions).toHaveLength(0);
  });

  it('el fallback no borra un movimiento con id parecido pero distinto monto', () => {
    const [e, i] = legacyCardPayment(deb.id, cc.id, 25_000, date);
    const other = { ...i, amount: 999 };
    const s = reducer(stateWith({ accounts: [deb, cc], transactions: [e, other] }), { type: 'DELETE_TX', id: e.id });
    expect(s.transactions).toEqual([other]);
  });

  it('borrar el pago revierte la liquidación anticipada que disparó', () => {
    const [pe, pi] = cardPayment(deb.id, cc.id, 60_000, date);
    const msi = expense(cc.id, 60_000, date - 1000, { msiMonths: 6, isEarlySettled: true, settledByTxId: pi.id });
    const s = reducer(stateWith({ accounts: [deb, cc], transactions: [msi, pe, pi] }), { type: 'DELETE_TX', id: pe.id });
    expect(s.transactions).toHaveLength(1);
    expect(s.transactions[0].isEarlySettled).toBeUndefined();
  });

  it('UPDATE_TX de un lado sincroniza monto y fecha del otro', () => {
    const [e, i] = cardPayment(deb.id, cc.id, 25_000, date);
    const s = reducer(
      stateWith({ accounts: [deb, cc], transactions: [e, i] }),
      { type: 'UPDATE_TX', tx: { ...e, amount: 30_000, date: date + 60_000 } },
    );
    const partner = s.transactions.find(t => t.id === i.id)!;
    expect(partner.amount).toBe(30_000);
    expect(partner.date).toBe(i.date + 60_000);
  });

  it('IMPORT_STATE asigna transferPairId a pares antiguos', () => {
    const pair = legacyCardPayment(deb.id, cc.id, 25_000, date);
    const s = reducer(stateWith({}), { type: 'IMPORT_STATE', state: stateWith({ accounts: [deb, cc], transactions: pair }) });
    expect(s.transactions[0].transferPairId).toBeDefined();
    expect(s.transactions[0].transferPairId).toBe(s.transactions[1].transferPairId);
  });
});
