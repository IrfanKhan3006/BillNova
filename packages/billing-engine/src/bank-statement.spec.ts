import {
  fingerprintRow,
  parseStatementAmount,
  parseStatementCsv,
  parseStatementDate,
  splitCsvLine,
} from './bank-statement';

describe('parseStatementAmount', () => {
  it('reads Indian lakh grouping', () => {
    // 1,23,456.78 is one lakh twenty-three thousand. A parser assuming a
    // separator every three digits reads a different number, not an error.
    expect(parseStatementAmount('1,23,456.78')).toBe(123456.78);
    expect(parseStatementAmount('12,34,56,789')).toBe(123456789);
  });

  it('reads ordinary thousands grouping too', () => {
    expect(parseStatementAmount('1,234.56')).toBe(1234.56);
  });

  it('treats a bare dash as nothing, not zero', () => {
    // Statements put a dash in the column that does not apply. Zero would be a
    // transaction of no value; nothing is the absence of one.
    expect(parseStatementAmount('-')).toBeNull();
    expect(parseStatementAmount('')).toBeNull();
    expect(parseStatementAmount(null)).toBeNull();
  });

  it('reads Dr and Cr markers, Dr being money out', () => {
    expect(parseStatementAmount('5,000.00 Dr')).toBe(-5000);
    expect(parseStatementAmount('5,000.00 Cr')).toBe(5000);
    expect(parseStatementAmount('Dr 250')).toBe(-250);
  });

  it('reads parenthesised negatives and currency marks', () => {
    expect(parseStatementAmount('(1,500.00)')).toBe(-1500);
    expect(parseStatementAmount('₹2,000')).toBe(2000);
  });

  it('refuses something that is not a number', () => {
    expect(parseStatementAmount('TOTAL')).toBeNull();
    expect(parseStatementAmount('1.2.3')).toBeNull();
  });
});

describe('parseStatementDate', () => {
  it('reads day first, always', () => {
    // 03/04/2026 is 3 April. Read as American it silently moves a
    // transaction a month, into the wrong return period.
    const d = parseStatementDate('03/04/2026')!;
    expect(d.toISOString().slice(0, 10)).toBe('2026-04-03');
  });

  it('does not switch rules per row', () => {
    // The row that would tempt a heuristic. Both must read day-first, or one
    // file is parsed under two rules and nobody can tell.
    expect(parseStatementDate('13/04/2026')!.toISOString().slice(0, 10)).toBe(
      '2026-04-13',
    );
    expect(parseStatementDate('04/13/2026')).toBeNull();
  });

  it('reads named months and two-digit years', () => {
    expect(parseStatementDate('01-Apr-2026')!.toISOString().slice(0, 10)).toBe(
      '2026-04-01',
    );
    expect(parseStatementDate('01 Apr 26')!.toISOString().slice(0, 10)).toBe(
      '2026-04-01',
    );
  });

  it('reads ISO year-first, which is unambiguous', () => {
    expect(parseStatementDate('2026-04-03')!.toISOString().slice(0, 10)).toBe(
      '2026-04-03',
    );
  });

  it('refuses a date that does not exist', () => {
    // Rolling 31 February into March would move money to a month it never
    // moved in.
    expect(parseStatementDate('31/02/2026')).toBeNull();
    expect(parseStatementDate('32/01/2026')).toBeNull();
  });
});

describe('splitCsvLine', () => {
  it('keeps commas inside quotes', () => {
    expect(splitCsvLine('03/04/2026,"NEFT, ACME LTD",1,000.00')).toEqual([
      '03/04/2026',
      'NEFT, ACME LTD',
      '1',
      '000.00',
    ]);
  });

  it('unescapes doubled quotes', () => {
    expect(splitCsvLine('a,"say ""hi""",b')).toEqual(['a', 'say "hi"', 'b']);
  });
});

describe('parseStatementCsv', () => {
  const hdfcish = [
    'Statement of account',
    'Account No: 000111222333',
    '',
    'Date,Narration,Chq No.,Withdrawal Amt.,Deposit Amt.,Closing Balance',
    '01/04/2026,OPENING,,,,"50,000.00"',
    '03/04/2026,NEFT ACME LTD,N123,,"1,23,456.78","1,73,456.78"',
    '05/04/2026,RENT PAID,CHQ001,"11,800.00",,"1,61,656.78"',
    '',
    'Statement generated on 30/04/2026',
  ].join('\n');

  it('finds the header below the bank’s preamble', () => {
    const out = parseStatementCsv(hdfcish);
    expect(out.columns.date).toBe(0);
    expect(out.columns.debit).toBe(3);
    expect(out.columns.credit).toBe(4);
  });

  it('inverts the bank’s point of view exactly once', () => {
    // The bank's "Withdrawal" is money out of our account, so it is negative
    // to us. Reading the columns straight across is how a reconciliation ends
    // up exactly twice the real difference.
    const out = parseStatementCsv(hdfcish);
    const amounts = out.rows.map((r) => r.amount);
    expect(amounts).toEqual([123456.78, -11800]);
  });

  it('reports every row it cannot read instead of dropping them', () => {
    // Two different reasons, and both matter.
    //
    // The OPENING row has a perfectly good date and no amount -- it is the
    // statement's brought-forward balance, not a transaction. It is reported
    // rather than silently skipped because that is also what a real
    // transaction with a missing amount looks like.
    //
    // The footer ("Statement generated on...") has no readable date. A genuine
    // transaction whose date is malformed looks identical, so neither may
    // vanish quietly -- a statement import that drops rows reconciles to a
    // difference nobody can explain.
    const out = parseStatementCsv(hdfcish);
    expect(out.problems.map((p) => `${p.line}: ${p.reason}`)).toEqual([
      '5: No amount on this row.',
      expect.stringContaining('Could not read a date'),
    ]);
  });

  it('keeps the original line for every row it accepts', () => {
    const out = parseStatementCsv(hdfcish);
    expect(out.rows[1].raw).toContain('RENT PAID');
  });

  it('says so clearly when there is no header at all', () => {
    const out = parseStatementCsv('some,random\nfile,content');
    expect(out.rows).toEqual([]);
    expect(out.problems[0].reason).toMatch(/No header row found/);
  });

  it('handles a single signed amount column', () => {
    const out = parseStatementCsv(
      ['Date,Description,Amount', '03/04/2026,IN,1000', '04/04/2026,OUT,-250'].join('\n'),
    );
    expect(out.rows.map((r) => r.amount)).toEqual([1000, -250]);
  });
});

describe('fingerprintRow', () => {
  const row = {
    date: new Date(Date.UTC(2026, 3, 3)),
    amount: -11800,
    reference: 'CHQ001',
    description: 'RENT PAID',
  };

  it('is stable across re-exports of the same transaction', () => {
    // Statements are re-downloaded with overlapping periods. A row the import
    // cannot recognise doubles every transaction in the overlap -- and the
    // balance still looks plausible, being a sum of real numbers.
    expect(fingerprintRow(row)).toBe(
      fingerprintRow({ ...row, description: '  rent   paid  ' }),
    );
    expect(fingerprintRow(row)).toBe(
      fingerprintRow({ ...row, reference: ' chq001 ' }),
    );
  });

  it('ignores the running balance', () => {
    // The same transaction carries a different balance in two exports if
    // anything was back-dated, so including it would defeat the purpose.
    const { amount, date, reference, description } = row;
    expect(fingerprintRow({ amount, date, reference, description })).toBe(
      fingerprintRow(row),
    );
  });

  it('separates two genuinely different transactions', () => {
    expect(fingerprintRow(row)).not.toBe(
      fingerprintRow({ ...row, amount: -11801 }),
    );
    expect(fingerprintRow(row)).not.toBe(
      fingerprintRow({ ...row, date: new Date(Date.UTC(2026, 3, 4)) }),
    );
  });

  it('separates a payment in from a payment out of the same size', () => {
    expect(fingerprintRow(row)).not.toBe(
      fingerprintRow({ ...row, amount: 11800 }),
    );
  });
});
