import {
  AUDITED_OPERATIONS,
  REDACTED,
  UNAUDITED_MODELS,
  buildAuditRecord,
  isAuditedModel,
  isAuditedOperation,
} from './audit-record';

/**
 * The audit trail copies rows into a table that people read. These tests exist
 * because the redaction is the only thing standing between that table and a
 * password hash, and it had no test coverage when it landed.
 */

const ctx = {
  tenantId: 't1',
  userId: 'u1',
  requestId: 'r1',
  method: 'POST',
  route: '/invoices',
  ipAddress: '1.2.3.4',
  userAgent: 'jest',
};

const build = (model: string, result: unknown, before: unknown = null) =>
  buildAuditRecord({ model, operation: 'update', args: {}, result, before, context: ctx });

describe('secrets never reach the audit table', () => {
  it('redacts a password hash', () => {
    const rec = build('User', { id: 'u1', email: 'a@b.c', passwordHash: '$argon2id$REAL' });
    expect(JSON.stringify(rec)).not.toContain('$argon2id$REAL');
    expect((rec.after as any).passwordHash).toBe(REDACTED);
  });

  it('keeps the non-secret fields alongside it, so the row is still useful', () => {
    const rec = build('User', { id: 'u1', email: 'a@b.c', passwordHash: 'x' });
    expect((rec.after as any).email).toBe('a@b.c');
    expect((rec.after as any).id).toBe('u1');
  });

  it('redacts a bill share token, which is the secret in a public bill link', () => {
    const rec = build('Invoice', { id: 'i1', invoiceNumber: 'INV-1', shareToken: 'SECRETLINK' });
    expect(JSON.stringify(rec)).not.toContain('SECRETLINK');
    expect((rec.after as any).shareToken).toBe(REDACTED);
  });

  it('redacts on substring, so new secret-ish fields are caught by default', () => {
    const rec = build('Thing', {
      id: 'x',
      resetToken: 'A',
      clientSecret: 'B',
      otpCode: 'C',
      codeHash: 'D',
      apiPassword: 'E',
    });
    const json = JSON.stringify(rec);
    for (const leak of ['"A"', '"B"', '"C"', '"D"', '"E"']) {
      expect(json).not.toContain(leak);
    }
  });

  it('redacts in the before snapshot too, not just after', () => {
    const rec = build('User', { id: 'u1' }, { id: 'u1', passwordHash: 'OLDHASH' });
    expect(JSON.stringify(rec)).not.toContain('OLDHASH');
    expect((rec.before as any).passwordHash).toBe(REDACTED);
  });

  it('does not leak a secret through the changes diff', () => {
    const rec = build(
      'User',
      { id: 'u1', passwordHash: 'NEWHASH' },
      { id: 'u1', passwordHash: 'OLDHASH' },
    );
    const json = JSON.stringify(rec.changes ?? {});
    expect(json).not.toContain('OLDHASH');
    expect(json).not.toContain('NEWHASH');
  });
});

describe('models that are never audited', () => {
  it('excludes the credential and one-time-code tables wholesale', () => {
    for (const m of ['RefreshToken', 'PasswordResetToken', 'EmailOtp']) {
      expect(UNAUDITED_MODELS.has(m)).toBe(true);
      expect(isAuditedModel(m)).toBe(false);
    }
  });

  it('excludes AuditLog itself, so logging cannot recurse', () => {
    expect(isAuditedModel('AuditLog')).toBe(false);
  });

  it('audits an ordinary business model', () => {
    for (const m of ['Invoice', 'Payment', 'Customer', 'StockMovement']) {
      expect(isAuditedModel(m)).toBe(true);
    }
  });

  it('does not audit a raw query, which has no model', () => {
    expect(isAuditedModel(undefined)).toBe(false);
  });
});

describe('only writes are audited', () => {
  it('ignores reads, so the trail is not buried and reads are not slowed', () => {
    for (const op of ['findMany', 'findFirst', 'findUnique', 'count', 'aggregate', 'groupBy']) {
      expect(isAuditedOperation(op)).toBe(false);
    }
  });

  it('covers every write operation Prisma offers', () => {
    for (const op of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']) {
      expect(AUDITED_OPERATIONS).toContain(op);
      expect(isAuditedOperation(op)).toBe(true);
    }
  });
});

describe('attribution', () => {
  it('carries the request context onto the row', () => {
    const rec = build('Invoice', { id: 'i1' });
    expect(rec.userId).toBe('u1');
    expect(rec.requestId).toBe('r1');
    expect(rec.route).toBe('/invoices');
    expect(rec.ipAddress).toBe('1.2.3.4');
  });

  it('records the entity it changed', () => {
    const rec = build('Invoice', { id: 'i1' });
    expect(rec.entityType).toBe('Invoice');
    expect(rec.entityId).toBe('i1');
  });
});
