import { BadRequestException } from '@nestjs/common';
import {
  resolvePartyGst,
  resolvePartyGstPatch,
} from './party-gst.util';

describe('resolvePartyGst, on create', () => {
  it('derives the state code from a GSTIN', () => {
    expect(resolvePartyGst({ gstin: '27AAPFU0939F1ZV' })).toEqual({
      gstin: '27AAPFU0939F1ZV',
      stateCode: '27',
    });
  });

  it('upper-cases and trims a pasted GSTIN', () => {
    expect(resolvePartyGst({ gstin: '  27aapfu0939f1zv ' }).gstin).toBe(
      '27AAPFU0939F1ZV',
    );
  });

  it('lets an explicit state code win over the GSTIN', () => {
    // Legitimate: the place of supply is where the goods go, which is not
    // always the state the recipient is registered in.
    expect(
      resolvePartyGst({ gstin: '27AAPFU0939F1ZV', stateCode: '07' }),
    ).toEqual({ gstin: '27AAPFU0939F1ZV', stateCode: '07' });
  });

  it('accepts a state code with no GSTIN, for an unregistered customer', () => {
    expect(resolvePartyGst({ stateCode: '29' })).toEqual({
      gstin: null,
      stateCode: '29',
    });
  });

  it('pads a single-digit state code', () => {
    expect(resolvePartyGst({ stateCode: '7' }).stateCode).toBe('07');
  });

  it('leaves both null for a walk-in with neither', () => {
    expect(resolvePartyGst({})).toEqual({ gstin: null, stateCode: null });
    expect(resolvePartyGst({ gstin: '', stateCode: '  ' })).toEqual({
      gstin: null,
      stateCode: null,
    });
  });

  it('rejects a malformed GSTIN instead of storing two characters of it', () => {
    // The old derivation was `gstin.slice(0, 2)`, which stored "AB" here.
    expect(() => resolvePartyGst({ gstin: 'ABCDE1234F' })).toThrow(
      BadRequestException,
    );
  });

  it('rejects a GSTIN whose state code is not allotted', () => {
    expect(() => resolvePartyGst({ gstin: '40AAPFU0939F1ZV' })).toThrow(
      /valid GST state code/,
    );
  });

  it('rejects a state code that is not a GST state', () => {
    expect(() => resolvePartyGst({ stateCode: 'MH' })).toThrow(
      BadRequestException,
    );
    expect(() => resolvePartyGst({ stateCode: '40' })).toThrow(
      /not a GST state code/,
    );
  });

  it('rejects 25, the retired Daman & Diu code', () => {
    expect(() => resolvePartyGst({ stateCode: '25' })).toThrow(
      BadRequestException,
    );
  });

  it('rejects Centre Jurisdiction, which no tenant supplies to', () => {
    expect(() => resolvePartyGst({ stateCode: '99' })).toThrow(
      BadRequestException,
    );
  });

  it('names the problem in the message, so the user can fix it', () => {
    expect(() => resolvePartyGst({ gstin: '27AAPFU0939F1Z' })).toThrow(
      /15 characters/,
    );
  });
});

describe('resolvePartyGstPatch, on update', () => {
  it('returns nothing when neither field was sent', () => {
    // A PATCH of a phone number must not blank a state code.
    expect(resolvePartyGstPatch({})).toEqual({});
    expect(resolvePartyGstPatch({ gstin: undefined })).toEqual({});
  });

  it('re-derives the state when a new GSTIN arrives without one', () => {
    // Otherwise a party's GSTIN says Maharashtra and its place of supply
    // still says Delhi.
    expect(resolvePartyGstPatch({ gstin: '27AAPFU0939F1ZV' })).toEqual({
      gstin: '27AAPFU0939F1ZV',
      stateCode: '27',
    });
  });

  it('sets only the state code when only that was sent', () => {
    expect(resolvePartyGstPatch({ stateCode: '33' })).toEqual({
      stateCode: '33',
    });
  });

  it('clears the GSTIN when sent empty, without touching the state', () => {
    expect(resolvePartyGstPatch({ gstin: '' })).toEqual({ gstin: null });
  });

  it('clears the state code when sent empty', () => {
    expect(resolvePartyGstPatch({ stateCode: '' })).toEqual({
      stateCode: null,
    });
  });

  it('takes both when both are sent, explicit state winning', () => {
    expect(
      resolvePartyGstPatch({ gstin: '27AAPFU0939F1ZV', stateCode: '07' }),
    ).toEqual({ gstin: '27AAPFU0939F1ZV', stateCode: '07' });
  });

  it('still rejects bad input on a patch', () => {
    expect(() => resolvePartyGstPatch({ stateCode: '40' })).toThrow(
      BadRequestException,
    );
  });
});
