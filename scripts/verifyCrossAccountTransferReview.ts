import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TransactionEntity } from '../src/types';

// Minimal in-memory localStorage mock for Node test execution
const storageMap = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, String(value));
    },
    removeItem: (key: string) => {
      storageMap.delete(key);
    },
    clear: () => {
      storageMap.clear();
    }
  },
  configurable: true
});

import {
  addDismissedTransferPairIds,
  addDismissedTransferSuggestionIds,
  applyCrossAccountPairSelfTransferUpdates,
  findHistoricalTransferCandidates,
  findReviewableTransferPairs,
  getDismissedTransferPairIds,
  getTransferPairId
} from '../src/utils/historicalTransferReview';
import { getStoredTransactions, saveStoredTransactions } from '../src/utils/storage';
import { generateInsights } from '../src/utils/insightEngine';
import { TransactionsView } from '../src/components/TransactionsView';

function makeTx(
  overrides: Partial<TransactionEntity> &
    Pick<TransactionEntity, 'id' | 'amount' | 'type' | 'narration'>
): TransactionEntity {
  return {
    category: 'OTHER',
    bankName: 'GTBank',
    source: 'STATEMENT',
    timestamp: new Date('2026-03-10T10:15:00+01:00').getTime(),
    ...overrides
  };
}

function resetStorage() {
  storageMap.clear();
}

function runTests() {
  let passed = 0;

  // 1 & 2. Detected transfer pair appears in review experience and both legs render cleanly
  {
    resetStorage();
    const debitLeg = makeTx({
      id: 101,
      amount: 50000.5,
      type: 'DEBIT',
      bankName: 'GTBank',
      accountIdentifier: '0123456789',
      sessionId: '000013260310101500123456789012',
      narration: 'NIP OUTWARD TRF TO MY OPAY',
      category: 'OTHER',
      timestamp: new Date('2026-03-10T10:15:00+01:00').getTime()
    });
    const creditLeg = makeTx({
      id: 102,
      amount: 50000.5,
      type: 'CREDIT',
      bankName: 'OPay',
      accountIdentifier: '8123459999',
      sessionId: '000013260310101500123456789012',
      narration: 'Inward Transfer from GTBank',
      category: 'OTHER',
      timestamp: new Date('2026-03-10T10:15:30+01:00').getTime()
    });
    const standaloneIndividual = makeTx({
      id: 103,
      amount: 12000,
      type: 'DEBIT',
      bankName: 'Access Bank',
      narration: 'TRF TO MY KUDA ACCOUNT',
      category: 'OTHER',
      timestamp: new Date('2026-03-11T12:00:00+01:00').getTime()
    });

    const pairs = findReviewableTransferPairs([debitLeg, creditLeg, standaloneIndividual]);
    assert.equal(pairs.length, 1, 'Expected 1 reviewable cross-account transfer pair');

    // Paired transactions must NOT appear as separate individual suggestions
    const excludedIds = pairs.flatMap((p) => [p.debitTransactionId, p.creditTransactionId]);
    const individuals = findHistoricalTransferCandidates(
      [debitLeg, creditLeg, standaloneIndividual],
      null,
      [],
      excludedIds
    );
    assert.equal(individuals.length, 1, 'Only standalone transfer should remain in individual suggestions');
    assert.equal(individuals[0].id, 103);

    // Verify TransactionsView renders the banner with combined count = 2 (1 pair + 1 individual)
    const html = renderToStaticMarkup(
      React.createElement(TransactionsView, {
        transactions: [debitLeg, creditLeg, standaloneIndividual],
        onToggleReflection: () => {},
        onUpdateCategory: () => {},
        onDeleteTransaction: () => {},
        onConfirmHistoricalTransfers: () => {},
        onConfirmCrossAccountPairs: () => {}
      })
    );
    assert.match(html, /Review Suggested Internal Transfers/);
    assert.match(html, /1 matched transfer pair and 1 individual transfer to review/);
    assert.match(html, />2<\/span>/);
    // Both transactions remain visible in the ledger
    assert.match(html, /NIP OUTWARD TRF TO MY OPAY/);
    assert.match(html, /Inward Transfer from GTBank/);
    passed++;
  }

  // 3, 6, 7, 9. Selecting and confirming a pair updates both categories atomically, preserves fields,
  // keeps both in ledger, excludes both from income/expense, and prepares both for Firestore sync
  {
    resetStorage();
    const debitLeg = makeTx({
      id: 201,
      amount: 45000,
      type: 'DEBIT',
      bankName: 'Access Bank',
      accountIdentifier: '0011223344',
      narration: 'TRANSFER TO PIGGYVEST AUTOSAVE',
      category: 'SAVINGS_INVEST',
      timestamp: new Date('2026-03-12T09:00:00+01:00').getTime()
    });
    const creditLeg = makeTx({
      id: 202,
      amount: 45000,
      type: 'CREDIT',
      bankName: 'PiggyVest',
      narration: 'Deposit',
      category: 'SAVINGS_INVEST',
      timestamp: new Date('2026-03-12T09:02:00+01:00').getTime()
    });
    const salaryCredit = makeTx({
      id: 203,
      amount: 300000,
      type: 'CREDIT',
      bankName: 'GTBank',
      narration: 'ACME LTD MARCH SALARY',
      category: 'OTHER',
      timestamp: new Date('2026-03-12T08:00:00+01:00').getTime()
    });
    const foodDebit = makeTx({
      id: 204,
      amount: 8500,
      type: 'DEBIT',
      bankName: 'GTBank',
      narration: 'CHICKEN REPUBLIC LEKKI',
      category: 'FOOD',
      timestamp: new Date('2026-03-12T13:00:00+01:00').getTime()
    });

    const initialTxs = [debitLeg, creditLeg, salaryCredit, foodDebit];

    // Before confirmation, debitLeg & creditLeg are still counted in totals
    const inflowBefore = initialTxs
      .filter((t) => t.type === 'CREDIT' && t.category !== 'SELF_TRANSFER')
      .reduce((s, t) => s + t.amount, 0);
    const outflowBefore = initialTxs
      .filter((t) => t.type === 'DEBIT' && t.category !== 'SELF_TRANSFER')
      .reduce((s, t) => s + t.amount, 0);
    assert.equal(inflowBefore, 345000);
    assert.equal(outflowBefore, 53500);

    // Explicit user confirmation of the pair
    const { updatedTransactions, changedTransactions, appliedPairIds, skippedPairIds } =
      applyCrossAccountPairSelfTransferUpdates(initialTxs, [
        { debitTransactionId: 201, creditTransactionId: 202 }
      ]);

    assert.equal(appliedPairIds.length, 1);
    assert.equal(skippedPairIds.length, 0);
    assert.equal(changedTransactions.length, 2, 'Both legs must be marked changed for Firestore sync');
    assert.equal(updatedTransactions.length, initialTxs.length, 'Both transactions must remain in ledger');

    const updatedDebit = updatedTransactions.find((t) => t.id === 201)!;
    const updatedCredit = updatedTransactions.find((t) => t.id === 202)!;
    assert.equal(updatedDebit.category, 'SELF_TRANSFER');
    assert.equal(updatedCredit.category, 'SELF_TRANSFER');
    // All non-category fields remain identical
    assert.equal(updatedDebit.amount, debitLeg.amount);
    assert.equal(updatedDebit.timestamp, debitLeg.timestamp);
    assert.equal(updatedDebit.narration, debitLeg.narration);
    assert.equal(updatedDebit.accountIdentifier, debitLeg.accountIdentifier);
    assert.equal(updatedCredit.amount, creditLeg.amount);
    assert.equal(updatedCredit.timestamp, creditLeg.timestamp);
    assert.equal(updatedCredit.narration, creditLeg.narration);

    // Persist through localStorage storage helper
    saveStoredTransactions(updatedTransactions);
    const reloaded = getStoredTransactions();
    assert.equal(reloaded.length, 4);
    assert.equal(reloaded.find((t) => t.id === 201)?.category, 'SELF_TRANSFER');
    assert.equal(reloaded.find((t) => t.id === 202)?.category, 'SELF_TRANSFER');

    // Verify income and expense totals exclude both confirmed legs
    const inflowAfter = reloaded
      .filter((t) => t.type === 'CREDIT' && t.category !== 'SELF_TRANSFER')
      .reduce((s, t) => s + t.amount, 0);
    const outflowAfter = reloaded
      .filter((t) => t.type === 'DEBIT' && t.category !== 'SELF_TRANSFER')
      .reduce((s, t) => s + t.amount, 0);
    assert.equal(inflowAfter, 300000);
    assert.equal(outflowAfter, 8500);

    // Insights engine also excludes SELF_TRANSFER
    const insights = generateInsights(reloaded);
    assert.ok(!insights.some((ins) => ins.relatedTransactionId === 201 || ins.relatedTransactionId === 202));

    // Confirm pair no longer appears as reviewable once both legs are SELF_TRANSFER
    assert.equal(findReviewableTransferPairs(reloaded).length, 0);
    passed++;
  }

  // 4 & 5. Dismissing a pair leaves both transactions unchanged and dismissed pairs do not reappear
  {
    resetStorage();
    const debitLeg = makeTx({
      id: 301,
      amount: 20000,
      type: 'DEBIT',
      bankName: 'GTBank',
      sessionId: '000013260315120000123456789000',
      narration: 'Transfer to OPay',
      category: 'OTHER'
    });
    const creditLeg = makeTx({
      id: 302,
      amount: 20000,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260315120000123456789000',
      narration: 'Inward Transfer',
      category: 'OTHER'
    });

    const initialPairs = findReviewableTransferPairs([debitLeg, creditLeg]);
    assert.equal(initialPairs.length, 1);

    const pairId = getTransferPairId(301, 302);
    addDismissedTransferPairIds([pairId]);
    assert.deepEqual(getDismissedTransferPairIds(), [pairId]);

    // Both transactions remain completely unchanged
    assert.equal(debitLeg.category, 'OTHER');
    assert.equal(creditLeg.category, 'OTHER');

    // Dismissed pair does not reappear
    const afterDismiss = findReviewableTransferPairs([debitLeg, creditLeg]);
    assert.equal(afterDismiss.length, 0, 'Dismissed pair must not reappear');

    // Banner no longer renders the dismissed pair
    const html = renderToStaticMarkup(
      React.createElement(TransactionsView, {
        transactions: [debitLeg, creditLeg],
        onToggleReflection: () => {},
        onUpdateCategory: () => {},
        onDeleteTransaction: () => {},
        onConfirmHistoricalTransfers: () => {},
        onConfirmCrossAccountPairs: () => {}
      })
    );
    assert.doesNotMatch(html, /Review Suggested Internal Transfers/);
    passed++;
  }

  // 8 & Atomic Safeguard: If a pair becomes invalid before confirmation (e.g. one leg becomes MANUAL
  // or deleted or custom category), neither leg updates; individual historical transfer review still works
  {
    resetStorage();
    const debitChangedToManual = makeTx({
      id: 401,
      amount: 35000,
      type: 'DEBIT',
      source: 'MANUAL',
      bankName: 'GTBank',
      sessionId: '000013260318140000123456789000',
      narration: 'Transfer to my OPay account',
      category: 'FAMILY'
    });
    const creditLeg = makeTx({
      id: 402,
      amount: 35000,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260318140000123456789000',
      narration: 'Inward Transfer',
      category: 'OTHER'
    });

    const invalidResult = applyCrossAccountPairSelfTransferUpdates(
      [debitChangedToManual, creditLeg],
      [{ debitTransactionId: 401, creditTransactionId: 402 }]
    );
    assert.equal(invalidResult.appliedPairIds.length, 0);
    assert.equal(invalidResult.skippedPairIds.length, 1);
    assert.equal(invalidResult.changedTransactions.length, 0);
    assert.equal(creditLeg.category, 'OTHER', 'Neither leg may update if pair is invalid');

    // Also test missing leg (e.g. deleted before confirmation)
    const missingLegResult = applyCrossAccountPairSelfTransferUpdates(
      [creditLeg],
      [{ debitTransactionId: 401, creditTransactionId: 402 }]
    );
    assert.equal(missingLegResult.changedTransactions.length, 0);
    assert.equal(creditLeg.category, 'OTHER');

    // Individual historical suggestion workflow still works alongside dismissed pairs
    const individualTx = makeTx({
      id: 403,
      amount: 15000,
      type: 'DEBIT',
      bankName: 'Zenith Bank',
      narration: 'TRANSFER TO MY MONIEPOINT ACCOUNT',
      category: 'OTHER'
    });
    const indCandidates = findHistoricalTransferCandidates([creditLeg, individualTx]);
    assert.equal(indCandidates.length, 1);
    assert.equal(indCandidates[0].id, 403);
    addDismissedTransferSuggestionIds([403]);
    assert.equal(findHistoricalTransferCandidates([creditLeg, individualTx]).length, 0);
    passed++;
  }

  console.log(`All ${passed} Stage 2B cross-account transfer review test suites passed.`);
}

runTests();
