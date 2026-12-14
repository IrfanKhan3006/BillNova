/**
 * Reading a bank statement file.
 *
 * Pure: text in, rows out, no I/O and no database. The service decides what to
 * store; everything that can be got wrong about a bank file is got wrong here
 * where it can be tested.
 *
 * FOUR THINGS THAT GO WRONG WITH INDIAN BANK STATEMENTS
 *
 * 1. The sign is from the bank's point of view, not ours. A statement's
 *    "Debit" column is money leaving our account -- the bank debiting us --
 *    which in our books is a *credit* to the bank ledger. Reading the columns
 *    straight across is the single most common way a reconciliation ends up
 *    exactly twice the real difference. So this module converts once, here,
 *    into a signed amount from the account holder's point of view: positive is
 *    money in. Nothing downstream has to remember the inversion.
 *
 * 2. Indian digit grouping. `1,23,456.78` is one lakh twenty-three thousand,
 *    not a malformed `1.23`. Groups are of two after the first three, so any
 *    parser that assumes thousands separators every three digits gets a
 *    different number rather than an error.
 *
 * 3. Dates are day-first. `03/04/2026` is 3 April, not 3 March. Parsing it as
 *    American would silently move a transaction a month and put it in the
 *    wrong return period, which nothing downstream could detect.
 *
 * 4. Banks pad their files. Header preamble, blank rows, a trailing
 *    "Statement generated on..." line, and footer totals that look exactly
 *    like transactions. A row that cannot be read is reported, never skipped
 *    silently -- a statement import that quietly drops three rows reconciles
 *    to a difference nobody can explain.
 */

/** One row, already converted to our point of view. */
export interface StatementRow {
  date: Date;
  description: string;
  reference: string | null;
  /**
   * Signed, from the account holder's point of view: positive is money into
   * the account. Never zero -- a zero-value row is reported as a problem.
   */
  amount: number;
  /** The closing balance the statement shows, where it gives one. */
  balance: number | null;
  /** The original line, kept so a disputed row can be shown as it arrived. */
  raw: string;
  /** Stable identity of this row, for refusing a re-import. */
  fingerprint: string;
}

export interface StatementProblem {
  line: number;
  raw: string;
  reason: string;
}

export interface ParsedStatement {
  rows: StatementRow[];
  problems: StatementProblem[];
  /** Columns as they were understood, so a caller can show its working. */
  columns: Record<string, number>;
}

const HEADER_ALIASES: Record<string, string[]> = {
  date: ['date', 'txn date', 'transaction date', 'value date', 'tran date', 'posting date'],
  description: ['description', 'narration', 'particulars', 'remarks', 'transaction remarks', 'details'],
  reference: ['reference', 'ref no', 'ref no.', 'cheque no', 'cheque no.', 'chq no', 'utr', 'reference no', 'reference no.', 'transaction id'],
  debit: ['debit', 'withdrawal', 'withdrawal amt', 'withdrawal amt.', 'dr', 'debit amount', 'paid out'],
  credit: ['credit', 'deposit', 'deposit amt', 'deposit amt.', 'cr', 'credit amount', 'paid in'],
  amount: ['amount', 'txn amount', 'transaction amount'],
  balance: ['balance', 'closing balance', 'running balance', 'balance amt', 'balance amt.'],
};

/** Splits one CSV line, honouring double quotes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  out.push(field);
  return out.map((f) => f.trim());
}

/**
 * A number as an Indian bank writes it.
 *
 * Handles lakh grouping, a trailing or leading Dr/Cr, parentheses for
 * negatives, and a bare dash meaning "nothing in this column".
 */
export function parseStatementAmount(text: string | undefined | null): number | null {
  if (text === undefined || text === null) return null;
  let t = String(text).trim();
  if (t === '' || t === '-' || t === '--') return null;

  let negative = false;

  // (1,234.00) is how some exports write a negative.
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1);
  }

  // A Dr/Cr marker on the amount itself. Dr is money out of our account.
  const marker = t.match(/\b(dr|cr)\b\.?$/i) ?? t.match(/^\b(dr|cr)\b\.?/i);
  if (marker) {
    if (marker[1].toLowerCase() === 'dr') negative = true;
    t = t.replace(marker[0], '').trim();
  }

  if (t.startsWith('-')) {
    negative = true;
    t = t.slice(1).trim();
  }

  // Commas are grouping, whether every three digits or Indian lakh grouping.
  // Removing them all is correct for both and wrong for neither.
  t = t.replace(/,/g, '').replace(/\s/g, '').replace(/^₹|^rs\.?/i, '');

  if (!/^\d+(\.\d+)?$/.test(t)) return null;

  const value = Number(t);
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * A date as an Indian bank writes it: day first, always.
 *
 * `03/04/2026` is 3 April. There is no heuristic here and deliberately so --
 * guessing per row from whether the first number exceeds 12 would read
 * `03/04` and `13/04` in the same file under different rules, which is worse
 * than being consistently wrong because it cannot be spotted.
 */
export function parseStatementDate(text: string | undefined | null): Date | null {
  if (!text) return null;
  const t = String(text).trim();
  if (!t) return null;

  // 01-Apr-2026 / 01 Apr 26
  const named = t.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,})[-/\s](\d{2,4})$/);
  if (named) {
    const month = MONTHS[named[2].slice(0, 3).toLowerCase()];
    if (month === undefined) return null;
    return build(Number(named[1]), month, Number(named[3]));
  }

  // 2026-04-03, which is unambiguous and so is read year-first.
  const iso = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return build(Number(iso[3]), Number(iso[2]) - 1, Number(iso[1]));

  // 03/04/2026, 03-04-2026, 03.04.26 -- day first.
  const dmy = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmy) return build(Number(dmy[1]), Number(dmy[2]) - 1, Number(dmy[3]));

  return null;
}

function build(day: number, month: number, year: number): Date | null {
  const y = year < 100 ? 2000 + year : year;
  if (month < 0 || month > 11 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(y, month, day));
  // Rejects 31 February rather than letting it roll into March.
  if (d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
  return d;
}

/**
 * A row's identity, for refusing a re-import.
 *
 * Built from the date, the signed amount and the reference, plus a squeezed
 * description. Statements are routinely re-downloaded with an overlapping
 * period, so an import that cannot recognise a row it already has will double
 * every transaction in the overlap -- and the balance will look plausible,
 * because it is the sum of real numbers.
 *
 * Deliberately NOT including the running balance: the same transaction can
 * carry a different balance in two exports if a later entry was back-dated, so
 * including it would defeat the purpose.
 */
export function fingerprintRow(input: {
  date: Date;
  amount: number;
  reference?: string | null;
  description?: string | null;
}): string {
  const day = input.date.toISOString().slice(0, 10);
  const amount = input.amount.toFixed(2);
  const ref = (input.reference ?? '').replace(/\s+/g, '').toUpperCase();
  const desc = (input.description ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .slice(0, 60);
  return `${day}|${amount}|${ref}|${desc}`;
}

function findHeader(cells: string[]): Record<string, number> | null {
  const lower = cells.map((c) => c.toLowerCase().replace(/\.$/, '').trim());
  const columns: Record<string, number> = {};

  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const index = lower.findIndex((c) => aliases.includes(c));
    if (index >= 0) columns[field] = index;
  }

  // A header is only a header if it names a date and some notion of value.
  const hasValue =
    columns.debit !== undefined ||
    columns.credit !== undefined ||
    columns.amount !== undefined;

  return columns.date !== undefined && hasValue ? columns : null;
}

/**
 * Parses a bank statement CSV.
 *
 * Finds the header row rather than assuming it is first, because banks put a
 * preamble above it. Everything before the header is ignored without
 * complaint; everything after it that cannot be read is reported.
 */
export function parseStatementCsv(text: string): ParsedStatement {
  const lines = String(text ?? '').split(/\r?\n/);
  const problems: StatementProblem[] = [];
  const rows: StatementRow[] = [];

  let columns: Record<string, number> | null = null;
  let headerAt = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const found = findHeader(splitCsvLine(lines[i]));
    if (found) {
      columns = found;
      headerAt = i;
      break;
    }
  }

  if (!columns) {
    return {
      rows: [],
      problems: [
        {
          line: 0,
          raw: '',
          reason:
            'No header row found. The file needs a row naming at least a date ' +
            'column and a debit, credit or amount column.',
        },
      ],
      columns: {},
    };
  }

  const at = (cells: string[], key: string) =>
    columns![key] !== undefined ? cells[columns![key]] : undefined;

  for (let i = headerAt + 1; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw || !raw.trim()) continue;

    const cells = splitCsvLine(raw);
    // A row with nothing in any mapped column is padding, not an error.
    if (cells.every((c) => c === '')) continue;

    const date = parseStatementDate(at(cells, 'date'));
    if (!date) {
      // Footer lines ("Statement generated on...", totals) land here. They are
      // reported rather than dropped, because a real transaction with an
      // unreadable date looks identical and must not vanish.
      problems.push({
        line: i + 1,
        raw,
        reason: `Could not read a date from "${at(cells, 'date') ?? ''}".`,
      });
      continue;
    }

    const debit = parseStatementAmount(at(cells, 'debit'));
    const credit = parseStatementAmount(at(cells, 'credit'));
    const plain = parseStatementAmount(at(cells, 'amount'));

    // THE INVERSION, DONE ONCE. The bank's "debit" is money out of our
    // account, so it is negative from our point of view.
    let amount: number | null = null;
    if (debit !== null && debit !== 0) amount = -Math.abs(debit);
    else if (credit !== null && credit !== 0) amount = Math.abs(credit);
    else if (plain !== null && plain !== 0) amount = plain;

    if (amount === null || amount === 0) {
      problems.push({
        line: i + 1,
        raw,
        reason: 'No amount on this row.',
      });
      continue;
    }

    const description = (at(cells, 'description') ?? '').trim();
    const referenceRaw = (at(cells, 'reference') ?? '').trim();
    const reference = referenceRaw === '' || referenceRaw === '-' ? null : referenceRaw;

    rows.push({
      date,
      description,
      reference,
      amount,
      balance: parseStatementAmount(at(cells, 'balance')),
      raw,
      fingerprint: fingerprintRow({ date, amount, reference, description }),
    });
  }

  return { rows, problems, columns };
}
