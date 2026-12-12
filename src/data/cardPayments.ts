import { Account, AccountType, Transaction } from './types';
import { DEBT_CATEGORY_ID } from './cashflow';
import { createId } from '../utils/id';

/** Tipos de cuenta desde los que se puede pagar una TDC. */
export const CARD_PAYMENT_SOURCE_TYPES: AccountType[] = ['BANK', 'DEBIT_CARD', 'CASH', 'SAVINGS'];

/** Cuentas válidas como origen de pago de la TDC `cardId` (nunca la propia tarjeta ni otra TDC). */
export function cardPaymentSourceAccounts(accounts: Account[], cardId: string): Account[] {
  return accounts.filter(a => a.id !== cardId && CARD_PAYMENT_SOURCE_TYPES.includes(a.type));
}

export interface CardPaymentInput {
  sourceAccountId: string;
  card: Pick<Account, 'id' | 'name'>;
  amount: number;
  date: number;
  note?: string | null;
  /** Ids opcionales (p. ej. para ligar el pago a una ocurrencia recurrente). */
  expenseId?: string;
  incomeId?: string;
  pairId?: string;
}

/**
 * Par contable de un pago de TDC: EXPENSE en la cuenta origen + INCOME en la TDC,
 * ambos `cat-debt` y con el mismo `transferPairId`.
 */
export function buildCardPaymentPair(input: CardPaymentInput): [Transaction, Transaction] {
  const pairId = input.pairId ?? createId('pair');
  const expense: Transaction = {
    id: input.expenseId ?? createId('t-exp'),
    type: 'EXPENSE',
    amount: input.amount,
    date: input.date,
    accountId: input.sourceAccountId,
    categoryId: DEBT_CATEGORY_ID,
    note: input.note || `Pago de tarjeta: ${input.card.name}`,
    destinationAccountId: null,
    destinationGoalId: null,
    transferPairId: pairId,
  };
  const income: Transaction = {
    id: input.incomeId ?? createId('t-inc'),
    type: 'INCOME',
    amount: input.amount,
    date: input.date + 1,
    accountId: input.card.id,
    categoryId: DEBT_CATEGORY_ID,
    note: 'Abono por pago recibido',
    destinationAccountId: null,
    destinationGoalId: null,
    transferPairId: pairId,
  };
  return [expense, income];
}
