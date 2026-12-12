const { isValidCalendarDate } = require('./rfq-lifecycle');

// These precision/scale pairs mirror the persisted quotation columns.
const DECIMAL_COLUMNS = Object.freeze({
  lineQuantity: Object.freeze({ precision: 13, scale: 3 }),
  lineUnitPrice: Object.freeze({ precision: 12, scale: 2 }),
  lineSubtotal: Object.freeze({ precision: 14, scale: 2 }),
  quotationTotal: Object.freeze({ precision: 14, scale: 2 }),
  legacyQuantity: Object.freeze({ precision: 14, scale: 3 }),
  legacyUnitPrice: Object.freeze({ precision: 14, scale: 2 })
});

function powerOfTen(scale) {
  return 10n ** BigInt(scale);
}

function maximumScaledValue(column, scale = column.scale) {
  return (powerOfTen(column.precision) - 1n) /
    powerOfTen(column.scale - scale);
}

function maximumDecimalValue(column, scale = column.scale) {
  return formatDecimal(maximumScaledValue(column, scale), scale, scale);
}

function parseDecimal(value, column, scale, maxFractionDigits, allowZero) {
  if (scale > column.scale || maxFractionDigits > scale) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;

  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!match) return null;
  const fraction = match[2] || '';
  if (fraction.length > maxFractionDigits) return null;

  const integer = match[1].replace(/^0+(?=\d)/, '');
  if (integer.length > column.precision - column.scale) return null;

  const scaled = BigInt(integer) * powerOfTen(scale) +
    BigInt(fraction.padEnd(scale, '0') || '0');
  const maxScaled = maximumScaledValue(column, scale);
  if (scaled > maxScaled || (!allowZero && scaled === 0n)) return null;
  return scaled;
}

function formatDecimal(scaled, scale, outputScale = scale) {
  const outputValue = scaled * powerOfTen(outputScale - scale);
  const divisor = powerOfTen(outputScale);
  const integer = outputValue / divisor;
  const fraction = String(outputValue % divisor).padStart(outputScale, '0');
  return outputScale ? `${integer}.${fraction}` : String(integer);
}

function formatMoney(cents) {
  return formatDecimal(cents, 2, 2);
}

function parseOfferedQuantity(value, existingValue) {
  const newInput = parseDecimal(
    value,
    DECIMAL_COLUMNS.lineQuantity,
    2,
    2,
    false
  );
  if (newInput !== null) {
    return {
      milliUnits: newInput * 10n,
      databaseValue: formatDecimal(newInput * 10n, 3, 3)
    };
  }

  if (existingValue === undefined || existingValue === null) return null;
  const historicalInput = parseDecimal(
    value,
    DECIMAL_COLUMNS.lineQuantity,
    3,
    3,
    false
  );
  const historicalValue = parseDecimal(
    String(existingValue),
    DECIMAL_COLUMNS.lineQuantity,
    3,
    3,
    false
  );
  if (historicalInput === null || historicalInput !== historicalValue) {
    return null;
  }
  return {
    milliUnits: historicalInput,
    databaseValue: formatDecimal(historicalInput, 3, 3)
  };
}

function parseUnitPrice(value) {
  const cents = parseDecimal(
    value,
    DECIMAL_COLUMNS.lineUnitPrice,
    2,
    2,
    true
  );
  return cents === null
    ? null
    : { cents, databaseValue: formatMoney(cents) };
}

function calculateSubtotalCents(quantityMilliUnits, priceCents) {
  const product = quantityMilliUnits * priceCents;
  const cents = (product + 500n) / 1000n;
  const maxCents = maximumScaledValue(DECIMAL_COLUMNS.lineSubtotal, 2);
  return cents <= maxCents ? cents : null;
}

function formatStoredMoney(value) {
  const cents = parseDecimal(
    value,
    DECIMAL_COLUMNS.quotationTotal,
    2,
    2,
    true
  );
  return cents === null ? null : formatMoney(cents);
}

function calculateLegacyHeaderTotal(quantity, unitPrice) {
  const quantityMilliUnits = parseDecimal(
    String(quantity),
    DECIMAL_COLUMNS.legacyQuantity,
    3,
    3,
    true
  );
  const priceCents = parseDecimal(
    String(unitPrice),
    DECIMAL_COLUMNS.legacyUnitPrice,
    2,
    2,
    true
  );
  if (quantityMilliUnits === null || priceCents === null) return null;
  return formatMoney((quantityMilliUnits * priceCents + 500n) / 1000n);
}

function calculateStoredLineSubtotal(quantityValue, unitPriceValue) {
  const quantity = parseOfferedQuantity(
    String(quantityValue),
    String(quantityValue)
  );
  const price = parseUnitPrice(String(unitPriceValue));
  if (!quantity || !price) return null;
  const subtotalCents = calculateSubtotalCents(
    quantity.milliUnits,
    price.cents
  );
  return subtotalCents === null ? null : formatMoney(subtotalCents);
}

function calculateStoredQuotationTotal(items) {
  let totalCents = 0n;
  for (const item of items) {
    const quantity = parseOfferedQuantity(
      String(item.offered_quantity),
      String(item.offered_quantity)
    );
    const price = parseUnitPrice(String(item.unit_price_twd));
    if (!quantity || !price) return null;
    const subtotalCents = calculateSubtotalCents(
      quantity.milliUnits,
      price.cents
    );
    if (subtotalCents === null) return null;
    totalCents += subtotalCents;
    if (totalCents > maximumScaledValue(DECIMAL_COLUMNS.quotationTotal, 2)) {
      return null;
    }
  }
  return items.length > 0 ? formatMoney(totalCents) : null;
}

function classifyCoverage(itemCount, validItemCount, requiredItemCount) {
  if (itemCount === 0) return 'NO_LINE_ITEMS';
  if (validItemCount !== itemCount || validItemCount > requiredItemCount) {
    return 'INVALID';
  }
  if (requiredItemCount > 0 && validItemCount === requiredItemCount) {
    return 'COMPLETE';
  }
  return 'PARTIAL';
}

function toFieldArray(body, key) {
  const raw = body[key] ?? body[`${key}[]`];
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function buildQuotationLineItems(
  body,
  allowedRequirementItemIds,
  { existingQuantities = new Map() } = {}
) {
  const requirementItemIds = toFieldArray(body, 'requirement_item_id');
  const quantities = toFieldArray(body, 'offered_quantity');
  const prices = toFieldArray(body, 'unit_price_twd');
  const dates = toFieldArray(body, 'proposed_delivery_date');
  const notes = toFieldArray(body, 'item_note');

  if (
    requirementItemIds.length === 0 ||
    requirementItemIds.length !== quantities.length ||
    requirementItemIds.length !== prices.length ||
    (dates.length > 0 && dates.length !== requirementItemIds.length) ||
    (notes.length > 0 && notes.length !== requirementItemIds.length)
  ) {
    return { error: 'Provide valid quotation fields for each selected item.' };
  }

  const seen = new Set();
  const items = [];
  let totalCents = 0n;

  for (let index = 0; index < requirementItemIds.length; index++) {
    const rawId = String(requirementItemIds[index]).trim();
    const requirementItemId = /^\d+$/.test(rawId) ? Number(rawId) : NaN;
    if (
      !Number.isSafeInteger(requirementItemId) ||
      requirementItemId < 1 ||
      seen.has(requirementItemId)
    ) {
      return { error: `Invalid or duplicate requirement item on line ${index + 1}.` };
    }
    if (!allowedRequirementItemIds.has(requirementItemId)) {
      return { error: `Requirement item #${requirementItemId} does not belong to this RFQ.` };
    }
    seen.add(requirementItemId);

    const quantityText = String(quantities[index] ?? '').trim();
    const priceText = String(prices[index] ?? '').trim();
    const deliveryText = String(dates[index] ?? '').trim();
    const itemNote = notes[index] === undefined
      ? ''
      : String(notes[index]).trim();

    if (!quantityText && !priceText) {
      if (deliveryText || itemNote) {
        return { error: `Leave all fields blank or provide a complete line ${index + 1}.` };
      }
      continue;
    }
    if (!quantityText || !priceText) {
      return { error: `Provide both quantity and unit price on line ${index + 1}.` };
    }

    const existingQuantity = existingQuantities.get(requirementItemId);
    const quantity = parseOfferedQuantity(quantityText, existingQuantity);
    if (!quantity) {
      return {
        error: `Offered quantity on line ${index + 1} must be positive and use at most two decimal places.`
      };
    }
    const price = parseUnitPrice(priceText);
    if (!price) {
      return {
        error: `TWD unit price on line ${index + 1} must be nonnegative and use at most two decimal places.`
      };
    }
    if (deliveryText && !isValidCalendarDate(deliveryText)) {
      return { error: `Invalid proposed delivery date on line ${index + 1}.` };
    }
    if (itemNote.length > 300) {
      return { error: `Item note is too long on line ${index + 1}.` };
    }

    const subtotalCents = calculateSubtotalCents(
      quantity.milliUnits,
      price.cents
    );
    if (subtotalCents === null) {
      return { error: `Subtotal on line ${index + 1} exceeds the database limit.` };
    }
    totalCents += subtotalCents;
    if (totalCents > maximumScaledValue(DECIMAL_COLUMNS.quotationTotal, 2)) {
      return { error: 'Quotation total exceeds the database limit.' };
    }

    items.push({
      requirementItemId,
      offeredQuantity: quantity.databaseValue,
      unitPriceTwd: price.databaseValue,
      subtotalTwd: formatMoney(subtotalCents),
      subtotalCents,
      proposedDeliveryDate: deliveryText || null,
      itemNote: itemNote || null
    });
  }

  if (items.length === 0) {
    return { error: 'A quotation must offer at least one RFQ item.' };
  }

  const completeCoverage =
    allowedRequirementItemIds.size > 0 &&
    items.length === allowedRequirementItemIds.size;
  return {
    items,
    totalAmountTwd: formatMoney(totalCents),
    coverageStatus: completeCoverage ? 'COMPLETE' : 'PARTIAL',
    completeCoverage
  };
}

module.exports = {
  DECIMAL_COLUMNS,
  buildQuotationLineItems,
  calculateLegacyHeaderTotal,
  calculateStoredLineSubtotal,
  calculateStoredQuotationTotal,
  calculateSubtotalCents,
  classifyCoverage,
  formatMoney,
  formatStoredMoney,
  maximumDecimalValue,
  maximumScaledValue,
  parseOfferedQuantity,
  parseUnitPrice
};
