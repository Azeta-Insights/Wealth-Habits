import assert from 'node:assert/strict';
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

import { findCrossAccountTransferPairs } from '../src/utils/crossAccountTransferPairing';
import { saveLearnedRules } from '../src/utils/categoryRules';
import { saveCustomCategories } from '../src/utils/customCategories';

function makeTx(overrides: Partial<TransactionEntity> & Pick<TransactionEntity, 'id' | 'amount' | 'type' | 'narration'>): TransactionEntity {
  return {
    category: 'OTHER',
    bankName: 'GTBank',
    source: 'STATEMENT',
    timestamp: new Date('2026-03-10T10:15:00+01:00').getTime(),
    ...overrides
  };
}

function resetLocalStorage() {
  storageMap.clear();
}

function runTests() {
  let passed = 0;

  // 1. Matching NIP debit and credit transactions with the same sessionId
  {
    resetLocalStorage();
    const debit = makeTx({
      id: 101,
      amount: 50000.25,
      type: 'DEBIT',
      bankName: 'GTBank',
      accountIdentifier: '0123456789',
      sessionId: '000013260310101500123456789012',
      narration: 'NIP OUTWARD TRF TO TUNDE ADEYEMI',
      category: 'OTHER',
      timestamp: new Date('2026-03-10T10:15:00+01:00').getTime()
    });
    const credit = makeTx({
      id: 102,
      amount: 50000.25,
      type: 'CREDIT',
      bankName: 'OPay',
      accountIdentifier: '8123459999',
      narration: 'Inward Transfer NIP Session ID: 000013260310101500123456789012',
      category: 'OTHER',
      timestamp: new Date('2026-03-10T10:15:35+01:00').getTime()
    });
    // Kobo mismatch must NOT match
    const offByOneKobo = makeTx({
      id: 103,
      amount: 50000.24,
      type: 'CREDIT',
      bankName: 'Kuda',
      sessionId: '000013260310101500123456789012',
      narration: 'Inward Transfer',
      timestamp: new Date('2026-03-10T10:15:35+01:00').getTime()
    });

    const pairs = findCrossAccountTransferPairs([debit, credit, offByOneKobo]);
    assert.equal(pairs.length, 1, 'Case 1: Expected 1 NIP sessionId pair');
    assert.equal(pairs[0].debitTransactionId, 101);
    assert.equal(pairs[0].creditTransactionId, 102);
    assert.equal(pairs[0].confidence, 'high');
    assert.equal(pairs[0].debitCategory, 'OTHER');
    assert.equal(pairs[0].creditCategory, 'OTHER');
    assert.match(pairs[0].reason, /session ID/i);

    // Conflicting sessionIds must be rejected
    const conflictingCredit = makeTx({
      id: 104,
      amount: 50000.25,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260310101500999999999999',
      narration: 'Transfer from my GTBank account',
      timestamp: new Date('2026-03-10T10:15:35+01:00').getTime()
    });
    const conflictPairs = findCrossAccountTransferPairs([debit, conflictingCredit]);
    assert.equal(conflictPairs.length, 0, 'Case 1b: Conflicting sessionIds must not pair');
    passed++;
  }

  // 2. Matching a bank transfer to a corresponding PiggyVest deposit (and withdrawal back)
  {
    resetLocalStorage();
    const bankDebit = makeTx({
      id: 201,
      amount: 25000,
      type: 'DEBIT',
      bankName: 'Access Bank',
      narration: 'TRANSFER TO PIGGYVEST AUTOSAVE',
      category: 'SAVINGS_INVEST',
      timestamp: new Date('2026-03-12T09:00:00+01:00').getTime()
    });
    const piggyDeposit = makeTx({
      id: 202,
      amount: 25000,
      type: 'CREDIT',
      bankName: 'PiggyVest',
      narration: 'Deposit',
      category: 'SAVINGS_INVEST',
      timestamp: new Date('2026-03-12T09:02:00+01:00').getTime()
    });

    const depositPairs = findCrossAccountTransferPairs([bankDebit, piggyDeposit]);
    assert.equal(depositPairs.length, 1, 'Case 2a: Bank transfer to PiggyVest deposit should match');
    assert.equal(depositPairs[0].debitTransactionId, 201);
    assert.equal(depositPairs[0].creditTransactionId, 202);
    assert.equal(depositPairs[0].confidence, 'high');

    // PiggyVest withdrawal to GTBank credit
    const piggyWithdrawal = makeTx({
      id: 203,
      amount: 40000,
      type: 'DEBIT',
      bankName: 'PiggyVest',
      narration: 'Flex Naira Withdrawal',
      category: 'SAVINGS_INVEST',
      timestamp: new Date('2026-03-13T14:00:00+01:00').getTime()
    });
    const gtCredit = makeTx({
      id: 204,
      amount: 40000,
      type: 'CREDIT',
      bankName: 'GTBank',
      narration: 'NIP CR FROM PIGGYVEST',
      category: 'SAVINGS_INVEST',
      timestamp: new Date('2026-03-13T14:03:00+01:00').getTime()
    });
    const withdrawalPairs = findCrossAccountTransferPairs([piggyWithdrawal, gtCredit]);
    assert.equal(withdrawalPairs.length, 1, 'Case 2b: PiggyVest withdrawal to bank credit should match');
    passed++;
  }

  // 3. Rejecting ordinary payments to other people
  {
    resetLocalStorage();
    const paidFriendOpay = makeTx({
      id: 301,
      amount: 15000,
      type: 'DEBIT',
      bankName: 'GTBank',
      narration: 'NIP TRF TO CHINEDU OKAFOR OPAY',
      category: 'OTHER'
    });
    const receivedFromCustomer = makeTx({
      id: 302,
      amount: 15000,
      type: 'CREDIT',
      bankName: 'OPay',
      narration: 'NIP CR FROM ADEOLA BALOGUN',
      category: 'OTHER'
    });

    const slashFormatToFriend = makeTx({
      id: 303,
      amount: 18500,
      type: 'DEBIT',
      bankName: 'Zenith Bank',
      narration: 'NIP/EMEKA NWOSU/KUDA',
      category: 'OTHER'
    });
    const sameDayKudaCredit = makeTx({
      id: 304,
      amount: 18500,
      type: 'CREDIT',
      bankName: 'Kuda',
      narration: 'Inward Transfer from Bisi Adebayo',
      category: 'OTHER'
    });

    const pairs = findCrossAccountTransferPairs(
      [paidFriendOpay, receivedFromCustomer, slashFormatToFriend, sameDayKudaCredit],
      'Tunde Adeyemi'
    );
    assert.equal(pairs.length, 0, 'Case 3: Ordinary payments to/from other people must be rejected');
    passed++;
  }

  // 4. Rejecting same-amount transactions with no corroborating evidence
  {
    resetLocalStorage();
    const debitNoEvidence = makeTx({
      id: 401,
      amount: 10000,
      type: 'DEBIT',
      bankName: 'GTBank',
      narration: 'Transfer debit',
      category: 'OTHER'
    });
    const creditNoEvidence = makeTx({
      id: 402,
      amount: 10000,
      type: 'CREDIT',
      bankName: 'Kuda',
      narration: 'Inward transfer',
      category: 'OTHER'
    });

    const pairs = findCrossAccountTransferPairs([debitNoEvidence, creditNoEvidence]);
    assert.equal(pairs.length, 0, 'Case 4: Same amount + same date alone must never match');
    passed++;
  }

  // 5. Rejecting transactions from the same account
  {
    resetLocalStorage();
    const sameAcctDebit = makeTx({
      id: 501,
      amount: 30000,
      type: 'DEBIT',
      bankName: 'GTBank',
      accountIdentifier: '012****789',
      sessionId: '000013260310111111111111111111',
      narration: 'TRF TO MY GTBANK ACCOUNT'
    });
    const sameAcctCredit = makeTx({
      id: 502,
      amount: 30000,
      type: 'CREDIT',
      bankName: 'Guaranty Trust Bank',
      accountIdentifier: '0123456789',
      sessionId: '000013260310111111111111111111',
      narration: 'TRF FROM MY GTBANK ACCOUNT'
    });

    const sameBankNoAcctIdDebit = makeTx({
      id: 503,
      amount: 12000,
      type: 'DEBIT',
      bankName: 'OPay',
      narration: 'Transfer to my OPay account'
    });
    const sameBankNoAcctIdCredit = makeTx({
      id: 504,
      amount: 12000,
      type: 'CREDIT',
      bankName: 'OPay Digital',
      narration: 'Transfer from my OPay account'
    });

    const genericBankDebit = makeTx({
      id: 505,
      amount: 22000,
      type: 'DEBIT',
      bankName: 'Bank Alert',
      sessionId: '000013260310222222222222222222',
      narration: 'Own account transfer'
    });
    const genericBankCredit = makeTx({
      id: 506,
      amount: 22000,
      type: 'CREDIT',
      bankName: 'Bank Statement',
      sessionId: '000013260310222222222222222222',
      narration: 'Own account transfer'
    });

    const pairs = findCrossAccountTransferPairs([
      sameAcctDebit,
      sameAcctCredit,
      sameBankNoAcctIdDebit,
      sameBankNoAcctIdCredit,
      genericBankDebit,
      genericBankCredit
    ]);
    assert.equal(pairs.length, 0, 'Case 5: Transactions from the same or unidentifiable account must not pair');

    // Distinct sub-accounts at the same bank WITH distinct account identifiers SHOULD be allowed
    const subAcctADebit = makeTx({
      id: 507,
      amount: 30000,
      type: 'DEBIT',
      bankName: 'GTBank',
      accountIdentifier: '0123451111',
      sessionId: '000013260310333333333333333333',
      narration: 'Own account transfer'
    });
    const subAcctBCredit = makeTx({
      id: 508,
      amount: 30000,
      type: 'CREDIT',
      bankName: 'GTBank',
      accountIdentifier: '0123452222',
      sessionId: '000013260310333333333333333333',
      narration: 'Own account transfer'
    });
    const distinctSubAcctPairs = findCrossAccountTransferPairs([subAcctADebit, subAcctBCredit]);
    assert.equal(distinctSubAcctPairs.length, 1, 'Case 5b: Distinct account IDs at same bank should pair');
    passed++;
  }

  // 6. Preventing one transaction from appearing in multiple pairs
  {
    resetLocalStorage();
    const singleDebit = makeTx({
      id: 601,
      amount: 20000,
      type: 'DEBIT',
      bankName: 'GTBank',
      sessionId: '000013260315120000123456789000',
      narration: 'Transfer to my OPay account',
      timestamp: new Date('2026-03-15T12:00:00+01:00').getTime()
    });
    const opayCreditSessionMatch = makeTx({
      id: 602,
      amount: 20000,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260315120000123456789000',
      narration: 'Inward Transfer from GTBank',
      timestamp: new Date('2026-03-15T12:00:20+01:00').getTime()
    });
    const kudaCreditAlsoLooksSelf = makeTx({
      id: 603,
      amount: 20000,
      type: 'CREDIT',
      bankName: 'Kuda',
      narration: 'Transfer from my GTBank account',
      timestamp: new Date('2026-03-15T12:05:00+01:00').getTime()
    });

    const pairs = findCrossAccountTransferPairs([
      singleDebit,
      kudaCreditAlsoLooksSelf,
      opayCreditSessionMatch
    ]);
    assert.equal(pairs.length, 1, 'Case 6: Each transaction may appear in at most one pair');
    assert.equal(pairs[0].debitTransactionId, 601);
    assert.equal(
      pairs[0].creditTransactionId,
      602,
      'Case 6: Session ID match should outrank heuristic match'
    );
    passed++;
  }

  // 7. Respecting manual entries, custom categories, user-created learned rules, SELF_TRANSFER protection, and exclusions
  {
    resetLocalStorage();
    saveCustomCategories([
      {
        id: 'cat-1',
        key: 'CUSTOM_SIDE_HUSTLE',
        displayName: 'Side Hustle',
        emoji: '💼',
        keywords: ['hustle'],
        createdAt: Date.now()
      }
    ]);
    saveLearnedRules([
      {
        id: 'rule-user-1',
        merchantPattern: 'chinedu consultancy',
        category: 'BUSINESS',
        createdAt: Date.now(),
        usageCount: 2
      }
    ]);

    // 7a: Manual entry excluded
    const manualDebit = makeTx({
      id: 701,
      amount: 5000,
      type: 'DEBIT',
      source: 'MANUAL',
      bankName: 'GTBank',
      sessionId: '000013260316090000111111111111',
      narration: 'Transfer to my OPay account'
    });
    const stmtCredit = makeTx({
      id: 702,
      amount: 5000,
      type: 'CREDIT',
      source: 'STATEMENT',
      bankName: 'OPay',
      sessionId: '000013260316090000111111111111',
      narration: 'Transfer from my GTBank account'
    });
    assert.equal(
      findCrossAccountTransferPairs([manualDebit, stmtCredit]).length,
      0,
      'Case 7a: MANUAL entries must be excluded'
    );

    // 7b: Custom category excluded
    const customCatDebit = makeTx({
      id: 703,
      amount: 6000,
      type: 'DEBIT',
      bankName: 'GTBank',
      category: 'CUSTOM_SIDE_HUSTLE',
      sessionId: '000013260316090000222222222222',
      narration: 'Transfer to my OPay account'
    });
    const customPartnerCredit = makeTx({
      id: 704,
      amount: 6000,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260316090000222222222222',
      narration: 'Inward Transfer'
    });
    assert.equal(
      findCrossAccountTransferPairs([customCatDebit, customPartnerCredit]).length,
      0,
      'Case 7b: Custom categories must be excluded'
    );

    // 7c: User-created learned rule assigning another category respected
    const ruleMatchedDebit = makeTx({
      id: 705,
      amount: 7000,
      type: 'DEBIT',
      bankName: 'GTBank',
      sessionId: '000013260316090000333333333333',
      narration: 'CHINEDU CONSULTANCY OWN ACCOUNT TRANSFER'
    });
    const rulePartnerCredit = makeTx({
      id: 706,
      amount: 7000,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260316090000333333333333',
      narration: 'Inward Transfer'
    });
    assert.equal(
      findCrossAccountTransferPairs([ruleMatchedDebit, rulePartnerCredit]).length,
      0,
      'Case 7c: User-created learned rule assigning another category must exclude transaction'
    );

    // 7d: Both already SELF_TRANSFER -> skip; one SELF_TRANSFER + one OTHER -> pair without mutating
    const alreadySelfDebit = makeTx({
      id: 707,
      amount: 8000,
      type: 'DEBIT',
      bankName: 'GTBank',
      category: 'SELF_TRANSFER',
      sessionId: '000013260316090000444444444444',
      narration: 'Transfer to my OPay account'
    });
    const alreadySelfCredit = makeTx({
      id: 708,
      amount: 8000,
      type: 'CREDIT',
      bankName: 'OPay',
      category: 'SELF_TRANSFER',
      sessionId: '000013260316090000444444444444',
      narration: 'Transfer from my GTBank account'
    });
    assert.equal(
      findCrossAccountTransferPairs([alreadySelfDebit, alreadySelfCredit]).length,
      0,
      'Case 7d-1: Pair already SELF_TRANSFER on both sides should not be proposed'
    );

    const otherSideCredit = makeTx({
      id: 709,
      amount: 8000,
      type: 'CREDIT',
      bankName: 'OPay',
      category: 'OTHER',
      sessionId: '000013260316090000444444444444',
      narration: 'NIP Credit'
    });
    const oneSidedSelfPairs = findCrossAccountTransferPairs([alreadySelfDebit, otherSideCredit]);
    assert.equal(oneSidedSelfPairs.length, 1, 'Case 7d-2: One SELF_TRANSFER leg + uncategorized leg should pair');
    assert.equal(alreadySelfDebit.category, 'SELF_TRANSFER', 'Input SELF_TRANSFER must not be mutated');
    assert.equal(otherSideCredit.category, 'OTHER', 'Input OTHER category must not be mutated');
    assert.equal(oneSidedSelfPairs[0].debitCategory, 'SELF_TRANSFER');
    assert.equal(oneSidedSelfPairs[0].creditCategory, 'OTHER');

    // 7e: Excluded non-transfer channels (POS, ATM, airtime/data, bank fee, salary)
    const posDebit = makeTx({
      id: 710,
      amount: 9500,
      type: 'DEBIT',
      bankName: 'GTBank',
      sessionId: '000013260316090000555555555555',
      narration: 'POS PURCHASE SHOPRITE LEKKI'
    });
    const posCredit = makeTx({
      id: 711,
      amount: 9500,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260316090000555555555555',
      narration: 'Inward Transfer'
    });
    const salaryCredit = makeTx({
      id: 712,
      amount: 250000,
      type: 'CREDIT',
      bankName: 'Access Bank',
      sessionId: '000013260316090000666666666666',
      narration: 'MARCH SALARY PAYMENT'
    });
    const salaryDebit = makeTx({
      id: 713,
      amount: 250000,
      type: 'DEBIT',
      bankName: 'Zenith Bank',
      sessionId: '000013260316090000666666666666',
      narration: 'Payroll Disbursement'
    });
    const atmDebit = makeTx({
      id: 714,
      amount: 20000,
      type: 'DEBIT',
      bankName: 'UBA',
      sessionId: '000013260316090000777777777777',
      narration: 'ATM WDL VICTORIA ISLAND'
    });
    const atmCredit = makeTx({
      id: 715,
      amount: 20000,
      type: 'CREDIT',
      bankName: 'Kuda',
      sessionId: '000013260316090000777777777777',
      narration: 'Deposit'
    });
    const feeDebit = makeTx({
      id: 716,
      amount: 50,
      type: 'DEBIT',
      bankName: 'GTBank',
      category: 'BANK_CHARGES',
      sessionId: '000013260316090000888888888888',
      narration: 'Electronic Money Transfer Levy'
    });
    const feeCredit = makeTx({
      id: 717,
      amount: 50,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260316090000888888888888',
      narration: 'Inward Transfer'
    });
    const airtimeDebit = makeTx({
      id: 718,
      amount: 2000,
      type: 'DEBIT',
      bankName: 'GTBank',
      category: 'DATA_AIRTIME',
      sessionId: '000013260316090000999999999999',
      narration: 'MTN VTU AIRTIME RECHARGE'
    });
    const airtimeCredit = makeTx({
      id: 719,
      amount: 2000,
      type: 'CREDIT',
      bankName: 'OPay',
      sessionId: '000013260316090000999999999999',
      narration: 'Inward Transfer'
    });

    assert.equal(
      findCrossAccountTransferPairs([
        posDebit,
        posCredit,
        salaryCredit,
        salaryDebit,
        atmDebit,
        atmCredit,
        feeDebit,
        feeCredit,
        airtimeDebit,
        airtimeCredit
      ]).length,
      0,
      'Case 7e: POS, ATM, airtime/data, bank fees, and salaries must be excluded'
    );
    passed++;
  }

  // 8. Bonus verification: Account identifier cross-reference & full user display name
  {
    resetLocalStorage();
    const debitByAcct = makeTx({
      id: 801,
      amount: 65000,
      type: 'DEBIT',
      bankName: 'First Bank',
      narration: 'NIP TRF TO ACCT 8123456789'
    });
    const creditByAcct = makeTx({
      id: 802,
      amount: 65000,
      type: 'CREDIT',
      bankName: 'OPay',
      accountIdentifier: '8123456789',
      narration: 'Inward Wallet Transfer'
    });
    const acctPairs = findCrossAccountTransferPairs([debitByAcct, creditByAcct]);
    assert.equal(acctPairs.length, 1, 'Case 8a: Account identifier cross-reference should pair');
    assert.equal(acctPairs[0].confidence, 'high');

    const debitFullName = makeTx({
      id: 803,
      amount: 75000,
      type: 'DEBIT',
      bankName: 'Stanbic IBTC',
      narration: 'NIP TRANSFER TO TUNDE ADEYEMI'
    });
    const creditFullName = makeTx({
      id: 804,
      amount: 75000,
      type: 'CREDIT',
      bankName: 'Moniepoint',
      narration: 'Inward Transfer from Tunde Adeyemi'
    });
    const namePairsWithoutProfile = findCrossAccountTransferPairs([debitFullName, creditFullName]);
    assert.equal(
      namePairsWithoutProfile.length,
      0,
      'Case 8b-1: Without userDisplayName, named person transfer must be rejected'
    );
    const namePairsWithProfile = findCrossAccountTransferPairs(
      [debitFullName, creditFullName],
      'Tunde Adeyemi'
    );
    assert.equal(
      namePairsWithProfile.length,
      1,
      'Case 8b-2: With matching userDisplayName + explicit transfer wording, pair should match'
    );
    passed++;
  }

  console.log(`All ${passed} cross-account transfer pairing test suites passed.`);
}

runTests();
