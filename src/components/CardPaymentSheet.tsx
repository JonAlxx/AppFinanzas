import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, Text, TextInput, View } from 'react-native';

import { buildCardPaymentPair, cardPaymentSourceAccounts } from '../data/cardPayments';
import { fmtMXN } from '../data/format';
import { computeAccountBalance, getCreditCardSummary } from '../data/selectors';
import { Recurring } from '../data/types';
import { useAppState } from '../state/AppStateContext';
import { useTheme } from '../theme/ThemeContext';
import { softFor } from '../theme/theme';
import { Sheet } from './Sheet';

export interface CardPaymentOccurrence {
  rule: Recurring;
  date: number;
}

export interface CardPaymentSheetProps {
  open: boolean;
  onClose: () => void;
  /** TDC a pagar. */
  cardId: string | null;
  /** Ocurrencia de la regla automática que queda marcada como pagada. */
  occurrence?: CardPaymentOccurrence | null;
}

const toCents = (v: string) => Math.round((parseFloat(v.replace(',', '.')) || 0) * 100);
const toInput = (cents: number) => (cents > 0 ? (cents / 100).toFixed(2) : '');

/**
 * Confirma el pago de una TDC desde una cuenta origen (débito, efectivo, ahorro).
 * Registra el par EXPENSE (origen) + INCOME (TDC) con `cat-debt` y `transferPairId`.
 * Nunca registra un gasto sobre la propia tarjeta.
 */
export function CardPaymentSheet({ open, onClose, cardId, occurrence }: CardPaymentSheetProps) {
  const { t } = useTheme();
  const { state, dispatch } = useAppState();
  const card = state.accounts.find(a => a.id === cardId && a.type === 'CREDIT_CARD');

  const summary = useMemo(
    () => (card ? getCreditCardSummary(card, state.transactions) : null),
    [card, state.transactions],
  );
  const sources = useMemo(() => {
    if (!card) return [];
    return cardPaymentSourceAccounts(state.accounts, card.id).map(a => ({
      account: a,
      balance: computeAccountBalance(a, state.transactions),
    }));
  }, [card, state.accounts, state.transactions]);

  const [sourceId, setSourceId] = useState<string>('');
  const [amount, setAmount] = useState('');

  // Reinicia el formulario cada vez que se abre.
  useEffect(() => {
    if (!open || !summary) return;
    setAmount(toInput(summary.payToAvoidInterest));
    const funded = sources.filter(s => s.balance > 0);
    setSourceId(funded.length === 1 ? funded[0].account.id : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, cardId]);

  if (!card || !summary) {
    return <Sheet open={open} onClose={onClose} height="40%"><View /></Sheet>;
  }

  const amountCents = toCents(amount);
  const source = sources.find(s => s.account.id === sourceId);
  const error =
    amountCents <= 0 ? 'Ingresa un monto mayor a $0.'
      : amountCents > summary.totalDebt ? `El monto excede la deuda total (${fmtMXN(summary.totalDebt)}).`
        : !source ? 'Selecciona la cuenta desde la que pagas.'
          : source.balance < amountCents ? `Saldo insuficiente en ${source.account.name} (${fmtMXN(source.balance)}).`
            : null;

  function confirm() {
    if (error || !source || !card) return;
    const now = new Date();
    let date = now.getTime();
    if (occurrence) {
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      if (occurrence.date < todayStart) {
        const scheduled = new Date(occurrence.date);
        scheduled.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
        date = scheduled.getTime();
      }
    }

    const occurrenceId = occurrence ? `tx-rec-${occurrence.rule.id}-${occurrence.date}` : undefined;
    const pair = buildCardPaymentPair({
      sourceAccountId: source.account.id,
      card,
      amount: amountCents,
      date,
      expenseId: occurrenceId,
      incomeId: occurrenceId ? `${occurrenceId}-abono` : undefined,
    });

    if (occurrence) {
      const updatedRules = state.recurring.map(r =>
        r.id === occurrence.rule.id ? { ...r, lastGenerated: occurrence.date } : r,
      );
      dispatch({ type: 'APPLY_MATERIALIZATION', newTxs: pair, updatedRules });
    } else {
      dispatch({ type: 'ADD_TXS', txs: pair });
    }
    onClose();
    Alert.alert('Pago registrado', `Pagaste ${fmtMXN(amountCents)} a ${card.name} desde ${source.account.name}.`);
  }

  const quick = [
    { label: 'Pago para no generar intereses', cents: summary.payToAvoidInterest },
    { label: 'Deuda total', cents: summary.totalDebt },
  ].filter(q => q.cents > 0);

  return (
    <Sheet open={open} onClose={onClose} height="78%">
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 28 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Text style={{ fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 18, color: t.text, marginBottom: 4 }}>
          Pagar {card.name}
        </Text>
        <Text style={{ fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, color: t.textMuted, marginBottom: 16 }}>
          El pago se descuenta de la cuenta origen y reduce la deuda de la tarjeta. No cuenta como gasto nuevo.
        </Text>

        <View style={{ flexDirection: 'row', gap: 10, marginBottom: 16 }}>
          <SummaryBox label="PAGO PARA NO GENERAR INTERESES" value={fmtMXN(summary.payToAvoidInterest)} color={t.indigo} />
          <SummaryBox label="DEUDA TOTAL" value={fmtMXN(summary.totalDebt)} color={t.rose} />
        </View>

        <Text style={{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 11, color: t.textMuted, marginBottom: 8 }}>
          MONTO A PAGAR
        </Text>
        <TextInput
          value={amount}
          onChangeText={v => setAmount(v.replace(/[^0-9.,]/g, ''))}
          placeholder="0.00"
          placeholderTextColor={t.textMuted}
          keyboardType="decimal-pad"
          accessibilityLabel="Monto a pagar"
          style={{
            paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12,
            borderWidth: 1, borderColor: t.border, backgroundColor: t.surfaceAlt,
            color: t.text, fontSize: 18, fontFamily: 'PlusJakartaSans_700Bold',
            fontVariant: ['tabular-nums'],
          }}
        />
        {quick.length > 0 && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
            {quick.map(q => (
              <Pressable
                key={q.label}
                onPress={() => setAmount(toInput(q.cents))}
                accessibilityRole="button"
                accessibilityLabel={`Usar ${q.label}: ${fmtMXN(q.cents)}`}
                style={({ pressed }) => [{
                  paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10,
                  backgroundColor: softFor(t, 'indigo'), opacity: pressed ? 0.8 : 1,
                }]}
              >
                <Text style={{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 11, color: t.indigo }}>
                  {q.label}: {fmtMXN(q.cents)}
                </Text>
              </Pressable>
            ))}
          </View>
        )}

        <Text style={{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 11, color: t.textMuted, marginTop: 18, marginBottom: 8 }}>
          PAGAR DESDE CUENTA
        </Text>
        {sources.length === 0 ? (
          <Text style={{ fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12, color: t.rose }}>
            No tienes cuentas de débito, efectivo o ahorro para pagar la tarjeta.
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            {sources.map(({ account, balance }) => {
              const selected = account.id === sourceId;
              return (
                <Pressable
                  key={account.id}
                  onPress={() => setSourceId(account.id)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${account.name}, saldo ${fmtMXN(balance)}`}
                  style={{
                    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
                    padding: 12, borderRadius: 12,
                    borderWidth: selected ? 2 : 1,
                    borderColor: selected ? t.indigo : t.border,
                    backgroundColor: selected ? softFor(t, 'indigo') : t.surfaceAlt,
                  }}
                >
                  <Text style={{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13, color: t.text }}>{account.name}</Text>
                  <Text style={{
                    fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13,
                    color: balance >= amountCents ? t.textMuted : t.rose, fontVariant: ['tabular-nums'],
                  }}>{fmtMXN(balance)}</Text>
                </Pressable>
              );
            })}
          </View>
        )}

        {error && amount !== '' ? (
          <Text style={{ fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12, color: t.rose, marginTop: 12 }}>
            {error}
          </Text>
        ) : null}

        <Pressable
          onPress={confirm}
          disabled={!!error}
          accessibilityRole="button"
          accessibilityState={{ disabled: !!error }}
          style={({ pressed }) => [{
            marginTop: 18, paddingVertical: 14, borderRadius: 16, alignItems: 'center',
            backgroundColor: error ? t.border : t.indigo,
            opacity: pressed ? 0.85 : 1,
          }]}
        >
          <Text style={{ fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 14, color: '#fff' }}>
            {amountCents > 0 ? `Confirmar pago de ${fmtMXN(amountCents)}` : 'Confirmar pago'}
          </Text>
        </Pressable>
      </ScrollView>
    </Sheet>
  );
}

function SummaryBox({ label, value, color }: { label: string; value: string; color: string }) {
  const { t } = useTheme();
  return (
    <View style={{
      flex: 1, padding: 12, borderRadius: 12, backgroundColor: t.surfaceAlt,
      borderWidth: 1, borderColor: t.border,
    }}>
      <Text style={{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9, color: t.textMuted, letterSpacing: 0.3 }}>{label}</Text>
      <Text style={{ fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 15, color, marginTop: 4, fontVariant: ['tabular-nums'] }}>{value}</Text>
    </View>
  );
}
