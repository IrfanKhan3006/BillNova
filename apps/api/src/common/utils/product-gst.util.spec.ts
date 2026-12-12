import { BadRequestException } from '@nestjs/common';
import {
  resolveProductGst,
  resolveProductGstPatch,
} from './product-gst.util';

describe('resolveProductGst, on create', () => {
  it('accepts and normalises a well-formed HSN', () => {
    expect(resolveProductGst({ hsnCode: ' 6109.10 ' }).hsnCode).toBe('610910');
  });

  it('allows an absent HSN, because every live product had none', () => {
    // Making it mandatory would break every product edit on day one for
    // tenants who have not asked their CA yet.
    expect(resolveProductGst({}).hsnCode).toBeNull();
    expect(resolveProductGst({ hsnCode: '' }).hsnCode).toBeNull();
    expect(resolveProductGst({ hsnCode: '   ' }).hsnCode).toBeNull();
  });

  it('refuses a malformed HSN rather than storing it', () => {
    // "61" and "6109abc" used to be stored and surfaced eight months later
    // as a rejected return with no clue why.
    expect(() => resolveProductGst({ hsnCode: '61' })).toThrow(
      BadRequestException,
    );
    expect(() => resolveProductGst({ hsnCode: '6109abc' })).toThrow(
      BadRequestException,
    );
    expect(() => resolveProductGst({ hsnCode: '61091' })).toThrow(
      /4, 6 or 8 digits/,
    );
  });

  it('does not enforce the digit obligation at the product form', () => {
    // A 4-digit code is wrong for a tenant over 5 crore, but refusing it here
    // blocks them from saving a product they can legally sell today. The
    // return is where it is actionable.
    expect(resolveProductGst({ hsnCode: '6109' }).hsnCode).toBe('6109');
  });

  it('warns, without refusing, when a service carries a goods code', () => {
    const result = resolveProductGst({ hsnCode: '6109', isService: true });
    expect(result.hsnCode).toBe('6109');
    expect(result.warning).toMatch(/SAC/);
  });

  it('warns when goods carry a SAC', () => {
    const result = resolveProductGst({ hsnCode: '996511', isService: false });
    expect(result.hsnCode).toBe('996511');
    expect(result.warning).toMatch(/services/);
  });

  it('does not warn when the code and the flag agree', () => {
    expect(
      resolveProductGst({ hsnCode: '996511', isService: true }).warning,
    ).toBeUndefined();
    expect(
      resolveProductGst({ hsnCode: '6109', isService: false }).warning,
    ).toBeUndefined();
  });
});

describe('resolveProductGst, on the unit', () => {
  it('keeps the unit as the user wrote it', () => {
    // It is their vocabulary and it prints on the invoice. Only the derived
    // UQC has to be statutory.
    expect(resolveProductGst({ unit: 'KG' }).unit).toBe('KG');
    expect(resolveProductGst({ unit: 'pcs' }).unit).toBe('pcs');
  });

  it('warns about a unit with no UQC, but still saves it', () => {
    // An earlier version threw here, which would have made SQIN, RFT and RMTR
    // -- units the product form itself offers -- unsaveable. No statutory UQC
    // exists for square inches or feet-based length, and mapping them to the
    // nearest code would misstate quantity on a return. The refusal happens
    // downstream instead: the line's UQC is null and the HSN summary flags it.
    const result = resolveProductGst({ unit: 'RFT' });
    expect(result.unit).toBe('RFT');
    expect(result.warning).toMatch(/no GST unit code/);
  });

  it('maps the units the form offers that do have a code', () => {
    expect(resolveProductGst({ unit: 'SQFT' }).warning).toBeUndefined();
    expect(resolveProductGst({ unit: 'SQMTR' }).warning).toBeUndefined();
    expect(resolveProductGst({ unit: 'KG' }).warning).toBeUndefined();
  });

  it('allows an absent unit, which defaults to PCS downstream', () => {
    expect(resolveProductGst({}).unit).toBeNull();
  });
});

describe('resolveProductGstPatch', () => {
  it('returns nothing when neither field was sent', () => {
    expect(resolveProductGstPatch({})).toEqual({});
  });

  it('clears the HSN when sent empty', () => {
    expect(resolveProductGstPatch({ hsnCode: '' })).toEqual({
      hsnCode: null,
    });
  });

  it('sets only the unit when only that was sent', () => {
    expect(resolveProductGstPatch({ unit: 'LTR' })).toEqual({ unit: 'LTR' });
  });

  it('refuses to clear the unit, because the column is not nullable', () => {
    expect(() => resolveProductGstPatch({ unit: '' })).toThrow(
      /needs a unit/,
    );
  });

  it('still validates on a patch', () => {
    expect(() => resolveProductGstPatch({ hsnCode: '61' })).toThrow(
      BadRequestException,
    );
    // The unit no longer throws; it warns. See above.
    expect(resolveProductGstPatch({ unit: 'bora' }).warning).toMatch(
      /no GST unit code/,
    );
  });
});
