const {
  calculateStoredLineSubtotal,
  calculateStoredQuotationTotal,
  formatStoredMoney,
  parseOfferedQuantity,
  parseUnitPrice
} = require('./quotation-domain');
const { isValidCalendarDate } = require('./rfq-lifecycle');
const { PROJECT_ROLE_CODES } = require('./project-authorization');

const COMPARABLE_RFQ_STATUSES = Object.freeze({
  SENT: 'Preliminary comparison',
  CLOSED: 'Final comparison',
  AWARDED: 'Historical comparison'
});

function canonicalId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const id = BigInt(text);
  return id > 0n ? id.toString() : null;
}

function parseRequiredQuantity(value) {
  const match = /^(\d+)(?:\.(\d{1,3}))?$/.exec(String(value).trim());
  if (!match) return null;
  const integer = match[1].replace(/^0+(?=\d)/, '');
  if (integer.length > 11) return null;
  const milliUnits = BigInt(integer) * 1000n +
    BigInt((match[2] || '').padEnd(3, '0') || '0');
  return milliUnits > 0n && milliUnits <= 99999999999999n
    ? milliUnits
    : null;
}

function deliveryStatus(proposedDate, neededBy) {
  if (!proposedDate) {
    return { code: 'UNSPECIFIED', label: 'Unspecified' };
  }
  if (!isValidCalendarDate(String(proposedDate))) return null;
  if (!neededBy || !isValidCalendarDate(String(neededBy))) {
    return { code: 'UNSPECIFIED', label: 'No needed-by date' };
  }
  if (String(proposedDate) <= String(neededBy)) {
    return { code: 'ON_TIME', label: 'On time' };
  }
  return { code: 'LATE', label: 'Late' };
}

function formatComparisonMoney(value) {
  const formatted = formatStoredMoney(String(value));
  return formatted
    ? formatted.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    : null;
}

function groupQuotationRows(rows) {
  const quotations = new Map();
  const invalidRows = [];

  for (const row of rows) {
    const quotationId = canonicalId(row.quotation_id);
    if (!quotationId) {
      if (row.quotation_id !== null && row.quotation_id !== undefined) {
        invalidRows.push({
          quotationId: 'Unknown',
          supplierName: row.provider_name || 'Unknown supplier',
          issues: ['Quotation has an invalid identifier and was excluded.']
        });
      }
      continue;
    }

    if (!quotations.has(quotationId)) {
      quotations.set(quotationId, {
        quotationId,
        status: row.status,
        verificationStatus: row.verification_status,
        totalAmountTwd: row.total_amount_twd,
        supplierName: row.provider_name,
        items: []
      });
    }

    if (
      row.quotation_item_id !== null &&
      row.quotation_item_id !== undefined
    ) {
      quotations.get(quotationId).items.push(row);
    }
  }

  return {
    quotations: [...quotations.values()],
    invalidRows
  };
}

function buildRfqComparison({ rfq, requiredItems, quotationRows }) {
  const requiredById = new Map();
  const requiredDisplayItems = [];
  const comparisonIssues = [];
  let requiredDataValid = true;

  for (const item of requiredItems) {
    const id = canonicalId(item.item_id);
    const requiredMilliUnits = parseRequiredQuantity(item.required_qty);
    if (!id || requiredById.has(id) || requiredMilliUnits === null) {
      requiredDataValid = false;
      comparisonIssues.push({
        quotationId: null,
        supplierName: null,
        issues: ['A requirement item has invalid comparison data.']
      });
      requiredDisplayItems.push({
        id: null,
        lineNo: item.line_no,
        description: item.item_description,
        requiredQuantity: String(item.required_qty),
        unitCode: item.unit_code
      });
      continue;
    }
    const requiredItem = {
      id,
      lineNo: item.line_no,
      description: item.item_description,
      requiredQuantity: String(item.required_qty),
      requiredMilliUnits,
      unitCode: item.unit_code
    };
    requiredById.set(id, requiredItem);
    requiredDisplayItems.push(requiredItem);
  }

  if (rfq.needed_by && !isValidCalendarDate(String(rfq.needed_by))) {
    comparisonIssues.push({
      quotationId: null,
      supplierName: null,
      issues: ['The requirement needed-by date is invalid.']
    });
  }
  if (
    rfq.response_deadline &&
    !isValidCalendarDate(String(rfq.response_deadline))
  ) {
    comparisonIssues.push({
      quotationId: null,
      supplierName: null,
      issues: ['The RFQ response deadline is invalid.']
    });
  }

  const { quotations: groupedQuotations, invalidRows } =
    groupQuotationRows(quotationRows);
  comparisonIssues.push(...invalidRows);

  const verifiedQuotations = [];
  for (const quotation of groupedQuotations) {
    if (
      quotation.status !== 'SUBMITTED' ||
      quotation.verificationStatus !== 'VERIFIED'
    ) {
      continue;
    }

    const issues = [];
    if (!requiredDataValid) {
      issues.push(
        'Requirement data is invalid; quotation was excluded from comparison.'
      );
    }
    if (!quotation.supplierName) {
      issues.push('Supplier identity is unavailable for this RFQ company.');
    }
    if (quotation.items.length === 0) {
      issues.push(
        'Legacy header-only quotation has no itemized offers and was excluded.'
      );
    }

    const offersByItem = new Map();
    for (const line of quotation.items) {
      const itemId = canonicalId(line.requirement_item_id);
      if (!itemId || !requiredById.has(itemId)) {
        issues.push(
          'A quotation line references an item outside this RFQ and was excluded.'
        );
        continue;
      }
      if (offersByItem.has(itemId)) {
        issues.push(
          'A quotation contains duplicate requirement item lines and was excluded.'
        );
        continue;
      }

      const quantityText = String(line.offered_quantity);
      const quantity = parseOfferedQuantity(quantityText, quantityText);
      const priceText = String(line.unit_price_twd);
      const price = parseUnitPrice(priceText);
      const calculatedSubtotal = calculateStoredLineSubtotal(
        quantityText,
        priceText
      );
      const storedSubtotal = formatStoredMoney(String(line.subtotal_twd));
      if (
        !quantity ||
        !price ||
        !calculatedSubtotal ||
        !storedSubtotal ||
        calculatedSubtotal !== storedSubtotal
      ) {
        issues.push(
          'A quotation line contains invalid or inconsistent quantity, price, or subtotal data.'
        );
        continue;
      }

      const proposedDeliveryDate = line.proposed_delivery_date
        ? String(line.proposed_delivery_date)
        : null;
      const dateStatus = deliveryStatus(
        proposedDeliveryDate,
        rfq.needed_by
      );
      if (!dateStatus) {
        issues.push(
          'A quotation line contains an invalid proposed delivery date.'
        );
        continue;
      }

      const requirementItem = requiredById.get(itemId);
      let quantityStatus;
      if (quantity.milliUnits < requirementItem.requiredMilliUnits) {
        quantityStatus = { code: 'INSUFFICIENT', label: 'Insufficient' };
      } else if (quantity.milliUnits > requirementItem.requiredMilliUnits) {
        quantityStatus = { code: 'EXCESS', label: 'Excess' };
      } else {
        quantityStatus = { code: 'EXACT', label: 'Exact quantity' };
      }

      offersByItem.set(itemId, {
        offered: true,
        offeredQuantity: quantityText,
        unitCode: requirementItem.unitCode,
        unitPriceTwd: price.databaseValue,
        displayUnitPriceTwd: formatComparisonMoney(price.databaseValue),
        subtotalTwd: storedSubtotal,
        displaySubtotalTwd: formatComparisonMoney(storedSubtotal),
        quantityStatus: quantityStatus.code,
        quantityStatusLabel: quantityStatus.label,
        proposedDeliveryDate,
        deliveryStatus: dateStatus.code,
        deliveryStatusLabel: dateStatus.label,
        itemNote: line.item_note === null || line.item_note === undefined
          ? ''
          : String(line.item_note),
        quantityMilliUnits: quantity.milliUnits
      });
    }

    if (issues.length === 0) {
      const calculatedTotal = calculateStoredQuotationTotal(
        quotation.items
      );
      const actualTotal = formatStoredMoney(
        String(quotation.totalAmountTwd)
      );
      if (!calculatedTotal || !actualTotal || calculatedTotal !== actualTotal) {
        issues.push(
          'The quotation header total does not match its itemized total.'
        );
      }
    }

    if (issues.length > 0) {
      comparisonIssues.push({
        quotationId: quotation.quotationId,
        supplierName: quotation.supplierName || 'Unknown supplier',
        issues: [...new Set(issues)]
      });
      continue;
    }

    const completeCoverage =
      requiredById.size > 0 && offersByItem.size === requiredById.size;
    const quantityMismatch = [...offersByItem.entries()].some(
      ([itemId, offer]) =>
        offer.quantityMilliUnits !== requiredById.get(itemId).requiredMilliUnits
    );
    const scopeKey = [...requiredById.keys()]
      .map(itemId => {
        const offer = offersByItem.get(itemId);
        return `${itemId}=${offer ? offer.quantityMilliUnits : 'missing'}`;
      })
      .join('|');
    const coverageLabel = completeCoverage
      ? 'Complete item coverage'
      : `Partial item coverage (${requiredById.size - offersByItem.size} missing)`;
    const quantityLabel = quantityMismatch
      ? 'Quantities differ from requirements'
      : completeCoverage
        ? 'Required quantities met'
        : 'Quantities match where offered';

    verifiedQuotations.push({
      quotationId: quotation.quotationId,
      supplierName: quotation.supplierName,
      actualTotalTwd: formatStoredMoney(String(quotation.totalAmountTwd)),
      displayTotalTwd: formatComparisonMoney(quotation.totalAmountTwd),
      coverageLabel,
      quantityLabel,
      scopeKey,
      offersByItem
    });
  }

  const scopeGroups = new Map();
  for (const quotation of verifiedQuotations) {
    if (!scopeGroups.has(quotation.scopeKey)) {
      scopeGroups.set(quotation.scopeKey, scopeGroups.size + 1);
    }
    quotation.scopeGroup = scopeGroups.get(quotation.scopeKey);
    quotation.scopeLabel = `Offer scope ${quotation.scopeGroup}`;
  }

  const matrixItems = requiredDisplayItems.map(item => ({
    lineNo: item.lineNo,
    description: item.description,
    requiredQuantity: item.requiredQuantity,
    unitCode: item.unitCode,
    offers: verifiedQuotations.map(quotation => {
      const offer = quotation.offersByItem.get(item.id);
      return {
        supplierName: quotation.supplierName,
        quotationId: quotation.quotationId,
        ...(offer || {
          offered: false,
          quantityStatusLabel: 'Not offered',
          deliveryStatus: 'NOT_OFFERED',
          deliveryStatusLabel: 'Not offered'
        })
      };
    })
  }));

  return {
    rfq,
    modeLabel: COMPARABLE_RFQ_STATUSES[rfq.status],
    supportedStatus: Boolean(COMPARABLE_RFQ_STATUSES[rfq.status]),
    neededBySpecified: Boolean(rfq.needed_by),
    responseDeadlineSpecified: Boolean(rfq.response_deadline),
    is_preliminary: rfq.status === 'SENT',
    is_historical: rfq.status === 'AWARDED',
    quotations: verifiedQuotations,
    matrixItems,
    comparisonIssues,
    verifiedQuotationCount: verifiedQuotations.length,
    hasQuotations: verifiedQuotations.length > 0,
    requiredItemCount: requiredDisplayItems.length
  };
}

async function authorizeRfqComparison(
  db,
  contractorAuth,
  contractor,
  rfqId
) {
  if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
    return { status: 400 };
  }

  const [rfqs] = await db.execute(
    `SELECT p.project_id
     FROM rfqs r
     JOIN requirements req ON req.requirement_id = r.requirement_id
     JOIN projects p ON p.project_id = req.project_id
                    AND p.company_id = r.company_id
     WHERE r.rfq_id = ? AND r.company_id = ?
       AND p.status = 'ACTIVE'
     LIMIT 1`,
    [rfqId, contractor.companyId]
  );
  if (rfqs.length !== 1) return { status: 404 };

  const authorized = await contractorAuth.hasAnyProjectRole(
    contractor,
    rfqs[0].project_id,
    [
      PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
      PROJECT_ROLE_CODES.PROJECT_MANAGER
    ]
  );
  return authorized ? { status: 200 } : { status: 403 };
}

async function readRfqComparison(db, { rfqId, companyId }) {
  let connection;
  let transactionStarted = false;
  try {
    connection = await db.getConnection();
    await connection.query(
      'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'
    );
    transactionStarted = true;

    const [rfqs] = await connection.execute(
      `SELECT r.rfq_id, r.requirement_id, r.title, r.status,
              DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
              req.title AS requirement_title,
              DATE_FORMAT(req.needed_by, '%Y-%m-%d') AS needed_by,
              p.project_id, p.project_name
       FROM rfqs r
       JOIN requirements req ON req.requirement_id = r.requirement_id
       JOIN projects p ON p.project_id = req.project_id
                      AND p.company_id = r.company_id
       WHERE r.rfq_id = ? AND r.company_id = ?
         AND p.status = 'ACTIVE'
       LIMIT 1`,
      [rfqId, companyId]
    );
    if (rfqs.length !== 1) {
      await connection.commit();
      transactionStarted = false;
      return null;
    }

    const rfq = rfqs[0];
    if (!COMPARABLE_RFQ_STATUSES[rfq.status]) {
      await connection.commit();
      transactionStarted = false;
      return {
        rfq,
        supportedStatus: false
      };
    }

    const [requiredItems] = await connection.execute(
      `SELECT ri.item_id, ri.line_no, ri.item_description,
              ri.required_qty, u.unit_code
       FROM requirement_items ri
       JOIN units u ON u.unit_id = ri.unit_id
       WHERE ri.requirement_id = ?
       ORDER BY ri.line_no, ri.item_id`,
      [rfq.requirement_id]
    );
    const [quotationRows] = await connection.execute(
      `SELECT q.quotation_id, q.status, q.verification_status,
              q.total_amount_twd, pr.provider_name,
              qi.quotation_item_id, qi.requirement_item_id,
              qi.offered_quantity, qi.unit_price_twd, qi.subtotal_twd,
              DATE_FORMAT(qi.proposed_delivery_date, '%Y-%m-%d')
                AS proposed_delivery_date,
              qi.item_note
       FROM rfq_invitations inv
       JOIN rfqs r ON r.rfq_id = inv.rfq_id
       LEFT JOIN providers pr
         ON pr.provider_id = inv.provider_id
        AND pr.company_id = r.company_id
       LEFT JOIN quotations q ON q.invitation_id = inv.invitation_id
       LEFT JOIN quotation_items qi ON qi.quotation_id = q.quotation_id
       WHERE inv.rfq_id = ? AND r.company_id = ?
       ORDER BY inv.invitation_id, q.quotation_id,
                qi.requirement_item_id`,
      [rfqId, companyId]
    );

    await connection.commit();
    transactionStarted = false;
    return buildRfqComparison({
      rfq,
      requiredItems,
      quotationRows
    });
  } catch (error) {
    if (connection && transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Quotation comparison rollback error:',
          rollbackError.code || rollbackError.name);
      }
    }
    throw error;
  } finally {
    if (connection) connection.release();
  }
}

module.exports = {
  COMPARABLE_RFQ_STATUSES,
  authorizeRfqComparison,
  buildRfqComparison,
  formatComparisonMoney,
  parseRequiredQuantity,
  readRfqComparison
};
