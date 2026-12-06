import { toAmount, toQuantity } from './money';
import {
  StockMovement,
  cacheMatchesLedger,
  describeDrift,
  movementValue,
  onHand,
  onHandAsOn,
  onHandByProduct,
  onHandInBatch,
  onHandInWarehouse,
  quantitiesEqual,
  signedQuantity,
  sumQuantities,
  toMovement,
  weightedAverageCost,
} from './stock';

/**
 * Tests for the stock ledger's derivations. The point of F3 is that on-hand
 * stock is *derived*, so these assertions are the whole guarantee that the
 * derived figure is right -- including for the fractional quantities the
 * Decimal migration unlocked, which the old integer counter could not hold.
 */

const RICE = 'product-rice';
const SOAP = 'product-soap';

function movement(
  over: Partial<StockMovement> & Pick<StockMovement, 'quantity'>,
): StockMovement {
  return {
    productId: RICE,
    rate: toAmount(100),
    type: 'SALE',
    sourceType: 'INVOICE',
    sourceId: 'invoice-1',
    date: new Date('2026-12-01T00:00:00Z'),
    warehouseId: null,
    batchNumber: null,
    serialNumber: null,
    expiryDate: null,
    ...over,
  };
}

describe('signedQuantity', () => {
  it('makes an outward movement negative and an inward one positive', () => {
    expect(signedQuantity(5, 'OUT').toFixed(4)).toBe('-5.0000');
    expect(signedQuantity(5, 'IN').toFixed(4)).toBe('5.0000');
  });

  it('ignores the sign the caller passed in, so OUT is always out', () => {
    expect(signedQuantity(-5, 'OUT').toFixed(4)).toBe('-5.0000');
    expect(signedQuantity(-5, 'IN').toFixed(4)).toBe('5.0000');
  });

  it('keeps four decimal places', () => {
    expect(signedQuantity('1.5', 'OUT').toFixed(4)).toBe('-1.5000');
    expect(signedQuantity('0.0625', 'IN').toFixed(4)).toBe('0.0625');
  });

  it('treats an absent quantity as zero', () => {
    expect(signedQuantity(null, 'OUT').toFixed(4)).toBe('0.0000');
    expect(signedQuantity(undefined, 'IN').toFixed(4)).toBe('0.0000');
  });
});

describe('onHand', () => {
  it('is zero with no movements at all', () => {
    expect(onHand([]).toFixed(4)).toBe('0.0000');
  });

  it('is the sum of the signed movements', () => {
    const ledger = [
      movement({ quantity: toQuantity(100), type: 'PURCHASE' }),
      movement({ quantity: toQuantity(-30) }),
      movement({ quantity: toQuantity(-12) }),
    ];

    expect(onHand(ledger).toFixed(4)).toBe('58.0000');
  });

  it('goes negative rather than clamping, because that is a real condition', () => {
    const ledger = [
      movement({ quantity: toQuantity(2), type: 'PURCHASE' }),
      movement({ quantity: toQuantity(-5) }),
    ];

    // Billing more than was received is how a tenant discovers the receipt
    // was never entered. Hiding it at zero loses that.
    expect(onHand(ledger).toFixed(4)).toBe('-3.0000');
  });
});

describe('a sale and then a return', () => {
  const purchase = movement({
    quantity: toQuantity(10),
    type: 'PURCHASE',
    sourceType: 'PURCHASE_INVOICE',
    sourceId: 'purchase-1',
    date: new Date('2026-12-01T00:00:00Z'),
  });

  const sale = movement({
    quantity: toQuantity(-4),
    type: 'SALE',
    sourceId: 'invoice-7',
    date: new Date('2026-12-02T00:00:00Z'),
  });

  const salesReturn = movement({
    quantity: toQuantity(1),
    type: 'SALES_RETURN',
    sourceType: 'CREDIT_NOTE',
    sourceId: 'credit-note-3',
    date: new Date('2026-12-03T00:00:00Z'),
  });

  it('nets the return back into stock', () => {
    expect(onHand([purchase, sale, salesReturn]).toFixed(4)).toBe('7.0000');
  });

  it('leaves the original sale row untouched -- the return is a new row', () => {
    // Append-only: the correction does not edit history, so the sale is
    // still there to be found and reported on.
    expect(sale.quantity.toFixed(4)).toBe('-4.0000');
    expect([purchase, sale, salesReturn]).toHaveLength(3);
  });

  it('returns to exactly the pre-sale figure when the whole sale comes back', () => {
    const fullReturn = movement({
      quantity: toQuantity(4),
      type: 'SALES_RETURN',
      sourceType: 'CREDIT_NOTE',
      sourceId: 'credit-note-4',
    });

    expect(onHand([purchase, sale, fullReturn]).toFixed(4)).toBe(
      onHand([purchase]).toFixed(4),
    );
  });
});

describe('fractional quantities', () => {
  it('bills 1.5 kg out of 10 kg', () => {
    const ledger = [
      movement({ quantity: toQuantity(10), type: 'PURCHASE' }),
      movement({ quantity: toQuantity('-1.5') }),
    ];

    expect(onHand(ledger).toFixed(4)).toBe('8.5000');
  });

  it('survives repeated fractional sales without float drift', () => {
    // 0.1 is not representable in binary; ten of them in a double sum to
    // 0.9999999999999999. Decimal gets this exactly right.
    const ledger = [
      movement({ quantity: toQuantity(1), type: 'PURCHASE' }),
      ...Array.from({ length: 10 }, () =>
        movement({ quantity: toQuantity('-0.1') }),
      ),
    ];

    expect(onHand(ledger).toFixed(4)).toBe('0.0000');
    expect(onHand(ledger).isZero()).toBe(true);
  });

  it('holds quantities to the full four decimal places', () => {
    const ledger = [
      movement({ quantity: toQuantity('2.7500'), type: 'PURCHASE' }),
      movement({ quantity: toQuantity('-0.3333') }),
      movement({ quantity: toQuantity('-0.0001') }),
    ];

    expect(onHand(ledger).toFixed(4)).toBe('2.4166');
  });
});

describe('the derived figure versus the cache', () => {
  const ledger = [
    movement({ quantity: toQuantity('12.5'), type: 'PURCHASE' }),
    movement({ quantity: toQuantity('-1.5') }),
    movement({ quantity: toQuantity('-0.25') }),
  ];

  it('agrees with a cache that was kept in step', () => {
    expect(cacheMatchesLedger(toQuantity('10.75'), ledger)).toBe(true);
    expect(cacheMatchesLedger('10.7500', ledger)).toBe(true);
  });

  it('catches a cache that drifted', () => {
    expect(cacheMatchesLedger(toQuantity(11), ledger)).toBe(false);
  });

  it('catches drift finer than a paise, which money equality would miss', () => {
    // The old counter was an Int and this is the class of error it could not
    // even express. `money.equals` rounds to 2dp and would call these equal.
    expect(cacheMatchesLedger('10.7501', ledger)).toBe(false);
  });

  it('reports what it found, for a drift report', () => {
    const drift = describeDrift(toQuantity(11), ledger);

    expect(drift.derived.toFixed(4)).toBe('10.7500');
    expect(drift.cached.toFixed(4)).toBe('11.0000');
    expect(drift.matches).toBe(false);
  });

  it('treats the double-deduction bug as the drift it is', () => {
    // The challan-then-invoice case: the same dispatch counted twice.
    const doubled = [...ledger, movement({ quantity: toQuantity('-1.5') })];

    expect(cacheMatchesLedger(toQuantity('10.75'), doubled)).toBe(false);
    expect(onHand(doubled).toFixed(4)).toBe('9.2500');
  });
});

describe('onHandByProduct', () => {
  it('keeps the ledger of each product separate', () => {
    const ledger = [
      movement({ productId: RICE, quantity: toQuantity('5.5'), type: 'PURCHASE' }),
      movement({ productId: SOAP, quantity: toQuantity(20), type: 'PURCHASE' }),
      movement({ productId: RICE, quantity: toQuantity('-0.5') }),
      movement({ productId: SOAP, quantity: toQuantity(-3) }),
    ];

    const totals = onHandByProduct(ledger);

    expect(totals.get(RICE)?.toFixed(4)).toBe('5.0000');
    expect(totals.get(SOAP)?.toFixed(4)).toBe('17.0000');
  });

  it('has no entry for a product with no movements', () => {
    expect(onHandByProduct([]).get(RICE)).toBeUndefined();
  });
});

describe('onHandAsOn', () => {
  const ledger = [
    movement({
      quantity: toQuantity(100),
      type: 'PURCHASE',
      date: new Date('2026-03-15T00:00:00Z'),
    }),
    movement({ quantity: toQuantity(-40), date: new Date('2026-03-31T00:00:00Z') }),
    movement({ quantity: toQuantity(-10), date: new Date('2026-04-02T00:00:00Z') }),
  ];

  it('answers the question a counter cannot: stock at year end', () => {
    expect(
      onHandAsOn(ledger, new Date('2026-03-31T23:59:59Z')).toFixed(4),
    ).toBe('60.0000');
  });

  it('includes a movement dated exactly on the cut-off', () => {
    expect(
      onHandAsOn(ledger, new Date('2026-03-31T00:00:00Z')).toFixed(4),
    ).toBe('60.0000');
  });

  it('is zero before anything moved', () => {
    expect(onHandAsOn(ledger, new Date('2026-01-01T00:00:00Z')).toFixed(4)).toBe(
      '0.0000',
    );
  });

  it('matches the full on-hand once every movement is in range', () => {
    expect(onHandAsOn(ledger, new Date('2026-12-31T00:00:00Z')).toFixed(4)).toBe(
      onHand(ledger).toFixed(4),
    );
  });
});

describe('warehouse and batch', () => {
  const ledger = [
    movement({ quantity: toQuantity(10), type: 'PURCHASE', warehouseId: 'wh-1', batchNumber: 'B1' }),
    movement({ quantity: toQuantity(4), type: 'PURCHASE', warehouseId: 'wh-2', batchNumber: 'B2' }),
    movement({ quantity: toQuantity('-2.5'), warehouseId: 'wh-1', batchNumber: 'B1' }),
  ];

  it('splits on-hand by warehouse', () => {
    expect(onHandInWarehouse(ledger, 'wh-1').toFixed(4)).toBe('7.5000');
    expect(onHandInWarehouse(ledger, 'wh-2').toFixed(4)).toBe('4.0000');
  });

  it('treats unlocated stock as its own bucket', () => {
    expect(onHandInWarehouse(ledger, null).toFixed(4)).toBe('0.0000');
    expect(
      onHandInWarehouse(
        [...ledger, movement({ quantity: toQuantity(1), type: 'PURCHASE' })],
        null,
      ).toFixed(4),
    ).toBe('1.0000');
  });

  it('still totals to the product on-hand across warehouses', () => {
    expect(
      sumQuantities([
        onHandInWarehouse(ledger, 'wh-1'),
        onHandInWarehouse(ledger, 'wh-2'),
      ]).toFixed(4),
    ).toBe(onHand(ledger).toFixed(4));
  });

  it('splits on-hand by batch', () => {
    expect(onHandInBatch(ledger, 'B1').toFixed(4)).toBe('7.5000');
    expect(onHandInBatch(ledger, 'B2').toFixed(4)).toBe('4.0000');
  });
});

describe('toMovement', () => {
  it('signs the quantity and keeps the rate positive', () => {
    const recorded = toMovement({
      productId: RICE,
      quantity: '1.5',
      direction: 'OUT',
      rate: toAmount(-80),
      type: 'SALE',
      sourceType: 'INVOICE',
      sourceId: 'invoice-9',
      date: new Date('2026-12-04T00:00:00Z'),
    });

    expect(recorded.quantity.toFixed(4)).toBe('-1.5000');
    expect(recorded.rate.toFixed(2)).toBe('80.00');
  });

  it('carries the attribution through untouched', () => {
    const recorded = toMovement({
      productId: RICE,
      quantity: 3,
      direction: 'IN',
      rate: toAmount(50),
      type: 'PURCHASE',
      sourceType: 'PURCHASE_INVOICE',
      sourceId: 'purchase-42',
      date: new Date('2026-12-04T00:00:00Z'),
    });

    expect(recorded.sourceType).toBe('PURCHASE_INVOICE');
    expect(recorded.sourceId).toBe('purchase-42');
    expect(recorded.type).toBe('PURCHASE');
  });
});

describe('valuation', () => {
  it('values one movement at quantity times rate', () => {
    expect(
      movementValue({
        quantity: toQuantity('1.5'),
        rate: toAmount('99.99'),
      }).toFixed(2),
    ).toBe('149.99');
  });

  it('takes a weighted average of what came in', () => {
    const ledger = [
      movement({ quantity: toQuantity(10), rate: toAmount(100), type: 'PURCHASE' }),
      movement({ quantity: toQuantity(10), rate: toAmount(120), type: 'PURCHASE' }),
      movement({ quantity: toQuantity(-5), rate: toAmount(200) }),
    ];

    // Outward movements carry the selling price and must not pull the cost.
    expect(weightedAverageCost(ledger).toFixed(2)).toBe('110.00');
  });

  it('is zero when nothing has come in', () => {
    expect(weightedAverageCost([]).toFixed(2)).toBe('0.00');
  });
});

describe('quantitiesEqual', () => {
  it('compares at quantity scale, not by identity', () => {
    expect(quantitiesEqual(toQuantity('1.5'), '1.5000')).toBe(true);
    expect(quantitiesEqual('1.5000', '1.5001')).toBe(false);
    expect(quantitiesEqual(null, 0)).toBe(true);
  });
});
