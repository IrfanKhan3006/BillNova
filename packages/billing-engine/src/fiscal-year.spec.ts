import {
  containsDate,
  endOfUtcDay,
  fiscalYearName,
  indianFiscalYearBounds,
  periodClosedMessage,
  periodLockStatus,
  resolveFiscalYear,
  startOfUtcDay,
} from './fiscal-year';

/** 1 Apr 2026 - 31 Mar 2027, as the service would load it. */
const fy2026 = {
  id: 'fy-2026',
  name: '2026-27',
  startDate: new Date(Date.UTC(2026, 3, 1)),
  endDate: new Date(Date.UTC(2027, 2, 31)),
  isClosed: false,
};

/** 1 Apr 2027 - 31 Mar 2028. */
const fy2027 = {
  id: 'fy-2027',
  name: '2027-28',
  startDate: new Date(Date.UTC(2027, 3, 1)),
  endDate: new Date(Date.UTC(2028, 2, 31)),
  isClosed: false,
};

const utc = (y: number, m: number, d: number, h = 0) =>
  new Date(Date.UTC(y, m - 1, d, h));

describe('indianFiscalYearBounds', () => {
  it('runs April to March', () => {
    const fy = indianFiscalYearBounds(utc(2026, 7, 15));

    expect(fy.name).toBe('2026-27');
    expect(fy.startDate.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(fy.endDate.toISOString()).toBe('2027-03-31T00:00:00.000Z');
  });

  it('puts January to March in the year that started the previous April', () => {
    expect(indianFiscalYearBounds(utc(2027, 2, 15)).name).toBe('2026-27');
    expect(indianFiscalYearBounds(utc(2027, 1, 1)).name).toBe('2026-27');
  });

  // The boundary this whole model turns on.
  it('splits 31 March from 1 April', () => {
    expect(indianFiscalYearBounds(utc(2027, 3, 31)).name).toBe('2026-27');
    expect(indianFiscalYearBounds(utc(2027, 4, 1)).name).toBe('2027-28');
  });

  it('names a year that crosses a century boundary', () => {
    expect(fiscalYearName(2099)).toBe('2099-00');
    expect(fiscalYearName(2026)).toBe('2026-27');
  });
});

describe('containsDate', () => {
  it('includes both ends of the period', () => {
    expect(containsDate(fy2026, utc(2026, 4, 1))).toBe(true);
    expect(containsDate(fy2026, utc(2027, 3, 31))).toBe(true);
  });

  it('excludes the day either side', () => {
    expect(containsDate(fy2026, utc(2026, 3, 31))).toBe(false);
    expect(containsDate(fy2026, utc(2027, 4, 1))).toBe(false);
  });

  // Invoice.date defaults to now(), so it carries a time of day. Without
  // day-flattening, a bill stamped 31 Mar 18:00 would fall outside its own year.
  it('ignores the time of day on the last day of the year', () => {
    expect(containsDate(fy2026, utc(2027, 3, 31, 18))).toBe(true);
    expect(containsDate(fy2026, utc(2027, 3, 31, 23))).toBe(true);
  });

  it('ignores the time of day on the first day of the year', () => {
    expect(containsDate(fy2026, utc(2026, 4, 1, 23))).toBe(true);
    expect(containsDate(fy2026, utc(2026, 3, 31, 23))).toBe(false);
  });
});

describe('startOfUtcDay', () => {
  it('flattens a timestamp to midnight UTC', () => {
    expect(startOfUtcDay(utc(2027, 3, 31, 18)).toISOString()).toBe(
      '2027-03-31T00:00:00.000Z',
    );
  });
});

describe('resolveFiscalYear', () => {
  it('picks the year containing the date', () => {
    expect(resolveFiscalYear([fy2026, fy2027], utc(2027, 3, 31))?.id).toBe(
      'fy-2026',
    );
    expect(resolveFiscalYear([fy2026, fy2027], utc(2027, 4, 1))?.id).toBe(
      'fy-2027',
    );
  });

  it('does not depend on row order', () => {
    expect(resolveFiscalYear([fy2027, fy2026], utc(2026, 5, 1))?.id).toBe(
      'fy-2026',
    );
  });

  it('returns null when no year covers the date', () => {
    expect(resolveFiscalYear([fy2026, fy2027], utc(2025, 1, 1))).toBeNull();
    expect(resolveFiscalYear([], utc(2026, 5, 1))).toBeNull();
  });
});

describe('periodLockStatus', () => {
  it('allows a write in an open year', () => {
    const status = periodLockStatus([fy2026], utc(2026, 5, 1));

    expect(status.locked).toBe(false);
    expect(status.reason).toBe('OPEN');
    expect(status.fiscalYear?.id).toBe('fy-2026');
  });

  it('refuses a write in a closed year', () => {
    const closed = { ...fy2026, isClosed: true };
    const status = periodLockStatus([closed], utc(2026, 5, 1));

    expect(status.locked).toBe(true);
    expect(status.reason).toBe('CLOSED');
  });

  // The boundary case that matters operationally: close 2026-27 after filing,
  // and 1 April must still be writable.
  it('locks 31 March but not 1 April when 2026-27 is closed', () => {
    const periods = [{ ...fy2026, isClosed: true }, fy2027];

    expect(periodLockStatus(periods, utc(2027, 3, 31)).locked).toBe(true);
    expect(periodLockStatus(periods, utc(2027, 4, 1)).locked).toBe(false);
  });

  it('locks a closed year regardless of time of day', () => {
    const periods = [{ ...fy2026, isClosed: true }];

    expect(periodLockStatus(periods, utc(2027, 3, 31, 23)).locked).toBe(true);
  });

  // 17 live tenants have no fiscal years. A lock that defaulted to closed would
  // stop all of them billing the day this ships.
  it('does not lock when the tenant has no fiscal years', () => {
    const status = periodLockStatus([], utc(2026, 5, 1));

    expect(status.locked).toBe(false);
    expect(status.reason).toBe('NO_FISCAL_YEAR');
    expect(status.fiscalYear).toBeNull();
  });
});

describe('periodClosedMessage', () => {
  it('names the period, the date used, and both ways out', () => {
    const message = periodClosedMessage(
      'invoice',
      utc(2027, 3, 31, 18),
      '2026-27',
      new Date(Date.UTC(2027, 2, 31)),
    );

    expect(message).toContain('2026-27');
    expect(message).toContain('2027-03-31');
    expect(message).toContain('Reopen');
    expect(message).toContain('open period');
  });
});

describe('endOfUtcDay', () => {
  it('is the last instant of the day, not its midnight', () => {
    const end = endOfUtcDay(new Date('2027-03-31T00:00:00.000Z'));
    expect(end.toISOString()).toBe('2027-03-31T23:59:59.999Z');
  });

  it('includes something stamped late on the same day', () => {
    // The defect R9 found in the stock valuation: a cut-off of plain midnight
    // dropped the day's own purchases, so closing stock as at 15 December
    // left out everything bought on 15 December. Every figure still tied,
    // which is what made it invisible.
    const cutoff = endOfUtcDay(new Date('2026-12-15T00:00:00.000Z'));
    const invoice = new Date('2026-12-15T18:00:00.000Z');
    expect(invoice.getTime() <= cutoff.getTime()).toBe(true);
  });

  it('excludes the next day', () => {
    const cutoff = endOfUtcDay(new Date('2026-12-15T00:00:00.000Z'));
    expect(
      new Date('2026-12-16T00:00:00.000Z').getTime() <= cutoff.getTime(),
    ).toBe(false);
  });

  it('does not care what time of day it is handed', () => {
    expect(endOfUtcDay(new Date('2026-12-15T11:22:33.444Z')).toISOString()).toBe(
      endOfUtcDay(new Date('2026-12-15T00:00:00.000Z')).toISOString(),
    );
  });
});
