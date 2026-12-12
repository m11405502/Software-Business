const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DECIMAL_COLUMNS,
  buildQuotationLineItems,
  calculateLegacyHeaderTotal,
  calculateSubtotalCents,
  calculateStoredLineSubtotal,
  calculateStoredQuotationTotal,
  classifyCoverage,
  maximumDecimalValue,
  parseOfferedQuantity,
  parseUnitPrice
} = require('../quotation-domain');

function makeBody(lines) {
  return {
    requirement_item_id: lines.map(line => String(line.id)),
    offered_quantity: lines.map(line => line.quantity || ''),
    unit_price_twd: lines.map(line => line.price || ''),
    proposed_delivery_date: lines.map(line => line.date || ''),
    item_note: lines.map(line => line.note || '')
  };
}

test('new quantities and TWD prices enforce independent precision and bounds', () => {
  assert.equal(
    maximumDecimalValue(DECIMAL_COLUMNS.lineQuantity, 2),
    '9999999999.99'
  );
  assert.equal(
    maximumDecimalValue(DECIMAL_COLUMNS.lineUnitPrice, 2),
    '9999999999.99'
  );
  assert.equal(parseOfferedQuantity('1.25').databaseValue, '1.250');
  assert.equal(parseOfferedQuantity('1.234'), null);
  assert.equal(parseOfferedQuantity('0'), null);
  assert.equal(parseOfferedQuantity('-1.00'), null);
  assert.equal(parseOfferedQuantity('9999999999.99').databaseValue, '9999999999.990');
  assert.equal(parseOfferedQuantity('10000000000.00'), null);

  assert.equal(parseUnitPrice('0.00').databaseValue, '0.00');
  assert.equal(parseUnitPrice('1.23').databaseValue, '1.23');
  assert.equal(parseUnitPrice('1.234'), null);
  assert.equal(parseUnitPrice('-0.01'), null);
  assert.equal(parseUnitPrice('9999999999.99').databaseValue, '9999999999.99');
  assert.equal(parseUnitPrice('10000000000.00'), null);
});

test('calculates each subtotal and grand total with exact decimal rounding', () => {
  const body = makeBody([
    { id: 1, quantity: '1.01', price: '0.55' },
    { id: 2, quantity: '1.01', price: '0.55' }
  ]);
  body.total_amount_twd = '0.01';
  const built = buildQuotationLineItems(
    body,
    new Set([1, 2])
  );

  assert.equal(built.items[0].subtotalTwd, '0.56');
  assert.equal(built.totalAmountTwd, '1.12');
  assert.equal(built.coverageStatus, 'COMPLETE');
  assert.equal(calculateSubtotalCents(1010n, 50n), 51n);
  assert.equal(calculateStoredLineSubtotal('1.234', '0.55'), '0.68');
  assert.equal(
    calculateStoredQuotationTotal([
      { offered_quantity: '1.01', unit_price_twd: '0.55' },
      { offered_quantity: '1.01', unit_price_twd: '0.55' }
    ]),
    '1.12'
  );
});

test('rejects line subtotal and grand-total overflow before writes', () => {
  const subtotalOverflow = buildQuotationLineItems(
    makeBody([{ id: 1, quantity: '9999999999.99', price: '9999999999.99' }]),
    new Set([1])
  );
  assert.match(subtotalOverflow.error, /Subtotal.*database limit/);

  const totalOverflow = buildQuotationLineItems(
    makeBody([
      { id: 1, quantity: '9999999999.99', price: '100.00' },
      { id: 2, quantity: '9999999999.99', price: '100.00' }
    ]),
    new Set([1, 2])
  );
  assert.match(totalOverflow.error, /Quotation total.*database limit/);
});

test('rejects invalid and duplicate item references and permits partial coverage', () => {
  const partial = buildQuotationLineItems(
    makeBody([
      { id: 1, quantity: '2.00', price: '4.50' },
      { id: 2 }
    ]),
    new Set([1, 2])
  );
  assert.equal(partial.coverageStatus, 'PARTIAL');
  assert.equal(partial.completeCoverage, false);

  assert.match(
    buildQuotationLineItems(
      makeBody([{ id: 3, quantity: '1.00', price: '2.00' }]),
      new Set([1, 2])
    ).error,
    /does not belong/
  );
  assert.match(
    buildQuotationLineItems(
      makeBody([
        { id: 1, quantity: '1.00', price: '2.00' },
        { id: 1 }
      ]),
      new Set([1, 2])
    ).error,
    /duplicate/
  );
  assert.match(
    buildQuotationLineItems(makeBody([{ id: 1 }]), new Set([1])).error,
    /at least one/
  );
});

test('validates proposed dates and keeps historical three-decimal quantities unchanged', () => {
  assert.match(
    buildQuotationLineItems(
      makeBody([{ id: 1, quantity: '1.00', price: '0.00', date: '2026-02-30' }]),
      new Set([1])
    ).error,
    /delivery date/
  );

  const existingQuantities = new Map([[1, '1.234']]);
  const unchanged = buildQuotationLineItems(
    makeBody([{ id: 1, quantity: '1.234', price: '0.50' }]),
    new Set([1]),
    { existingQuantities }
  );
  assert.equal(unchanged.items[0].offeredQuantity, '1.234');

  const changed = buildQuotationLineItems(
    makeBody([{ id: 1, quantity: '1.235', price: '0.50' }]),
    new Set([1]),
    { existingQuantities }
  );
  assert.match(changed.error, /two decimal places/);
  assert.equal(
    buildQuotationLineItems(
      makeBody([{ id: 1, quantity: '1.234', price: '0.50' }]),
      new Set([1])
    ).error !== undefined,
    true
  );
});

test('classifies coverage and computes historical header amounts without rewriting them', () => {
  assert.equal(classifyCoverage(0, 0, 3), 'NO_LINE_ITEMS');
  assert.equal(classifyCoverage(2, 1, 3), 'INVALID');
  assert.equal(classifyCoverage(1, 1, 3), 'PARTIAL');
  assert.equal(classifyCoverage(3, 3, 3), 'COMPLETE');
  assert.equal(calculateLegacyHeaderTotal('1.234', '0.50'), '0.62');
});
