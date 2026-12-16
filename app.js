const { engine } = require('express-handlebars');
const express = require('express');
const db = require('./db');
const { createContractorAuth } = require('./contractor-auth');
const {
  AwardLifecycleError,
  awardQuotation,
  authorizeRfqAward,
  readRfqAward
} = require('./award-lifecycle');
const {
  EvaluationLifecycleError,
  createProcurementInteractionEvaluation,
  getEvaluationContext,
  listSupplierEvaluationHistory,
  readEngagementEvaluation
} = require('./evaluation-lifecycle');
const {
  authorizeRfqComparison,
  readRfqComparison,
  formatComparisonMoney,
  COMPARABLE_RFQ_STATUSES
} = require('./quotation-comparison');
const {
  RfqLifecycleError,
  canSetRequirementStatus,
  canUpdateRequirementHeader,
  closeRfq,
  isValidCalendarDate,
  issueRfq,
  rfqDetailStatusFlags
} = require('./rfq-lifecycle');
const {
  calculateLegacyHeaderTotal,
  calculateStoredLineSubtotal,
  calculateStoredQuotationTotal,
  classifyCoverage
} = require('./quotation-domain');
const {
  QuotationLifecycleError,
  verifyQuotation
} = require('./quotation-lifecycle');
const {
  PROJECT_ROLE_CODES,
  hasAnyProjectRole
} = require('./project-authorization');

const app = express();
app.use(express.urlencoded({ extended: true }));
app.engine('handlebars', engine());
app.set('view engine', 'handlebars');
const host = '127.0.0.1';
const port = process.env.PORT === undefined ? 3001 : Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}
const contractorAuth = createContractorAuth(db);

const { verifyPassword: verifySupplierPassword } = require('./password-hash');
const { createSupplierAuth } = require('./supplier-auth');

const supplierSessionSecret = process.env.SUPPLIER_SESSION_SECRET;
if (!supplierSessionSecret) {
  throw new Error('SUPPLIER_SESSION_SECRET is required.');
}

const supplierAuth = createSupplierAuth({
  db,
  sessionSecret: supplierSessionSecret, 
  verifyPassword: verifySupplierPassword,
  cookieSecure: process.env.NODE_ENV === 'production'
});

app.use('/supplier', supplierAuth.attachSupplier);
supplierAuth.mountAuthRoutes(app);

app.use('/supplier', supplierAuth.attachSupplier, (req, res, next) => {
  res.locals.supplier = req.supplier || null;
  next();
});

const { createSupplierRouter } = require('./routes/supplier');
app.use('/supplier', createSupplierRouter({ db, requireSupplier: supplierAuth.requireSupplier }));

const MAX_REQUIRED_QUANTITY = 99999999999.99;
const REQUIRED_QUANTITY_PATTERN =
  /^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/;
const REQUIRED_QUANTITY_ERROR =
  'Required quantities must be at least 0.01, use no more than two decimal places, and not exceed 99999999999.99.';
const isValidRequiredQuantity = value =>
  typeof value === 'string' &&
  REQUIRED_QUANTITY_PATTERN.test(value) &&
  Number(value) >= 0.01 &&
  Number(value) <= MAX_REQUIRED_QUANTITY;
const rfqStatusBadgeClass = status => ({
  DRAFT: 'bg-secondary',
  SENT: 'bg-primary',
  CLOSED: 'bg-dark',
  AWARDED: 'bg-success',
  CANCELLED: 'bg-danger'
}[status] || 'bg-secondary');
const quotationAwardResult = (quotationId, awardedQuotationId, rfqStatus) => {
  if (rfqStatus === 'CANCELLED') {
    return {
      award_result_label: 'RFQ cancelled',
      award_result_badge_class: 'text-bg-secondary'
    };
  }
  if (awardedQuotationId === null || awardedQuotationId === undefined) {
    return {
      award_result_label: 'Pending decision',
      award_result_badge_class: 'text-bg-secondary'
    };
  }
  if (String(quotationId) === String(awardedQuotationId)) {
    return {
      award_result_label: 'Awarded',
      award_result_badge_class: 'text-bg-success'
    };
  }
  return {
    award_result_label: 'Not awarded',
    award_result_badge_class: 'text-bg-secondary'
  };
};
const positiveRouteId = value =>
  typeof value === 'string' && /^[1-9]\d*$/.test(value) &&
  Number.isSafeInteger(Number(value))
    ? Number(value) : null;

const supplierIds = value => {
  const values = value === undefined ? [] :
    Array.isArray(value) ? value : [value];

  if (values.some(item =>
    typeof item !== 'string' ||
    !/^[1-9]\d*$/.test(item) ||
    !Number.isSafeInteger(Number(item))
  )) {
    return null;
  }

  return [...new Set(values.map(Number))];
};

const groupSupplierClassifications = (
  categories,
  classifications,
  selectedCategoryIds = new Set()
) => {
  const grouped = new Map();

  for (const classification of classifications) {
    const categoryId = String(classification.category_id);
    if (!grouped.has(categoryId)) grouped.set(categoryId, []);
    grouped.get(categoryId).push({
      ...classification,
      selected: Boolean(Number(classification.assigned)),
      inactive: Number(classification.is_active) !== 1
    });
  }

  return categories.map(category => ({
    ...category,
    selected: selectedCategoryIds.has(String(category.category_id)),
    classifications: grouped.get(String(category.category_id)) || []
  }));
};

app.get('/', (req, res) => {
  res.render('landing', { landingPage: true });
});

app.get('/contractor/login', (req, res) => {
  res.render('contractor-login', {
    landingPage: true,
    showLandingSupplierLogin: true
  });
});

app.post('/contractor/login', contractorAuth.login);
app.post('/contractor/logout', contractorAuth.logout);

app.get(
  '/project-manager/dashboard',
  contractorAuth.requireContractor,
  async (req, res) => {
    try {
      if (!await contractorAuth.hasAnyAssignedProjectRole(
        req.contractor,
        [PROJECT_ROLE_CODES.PROJECT_MANAGER]
      )) {
        return res.status(403).send('Project access is not authorized.');
      }

      const [rows] = await db.execute(
        `WITH assigned_pm_projects AS (
           SELECT DISTINCT p.project_id, p.company_id
           FROM projects p
           JOIN project_assignments pa ON pa.project_id = p.project_id
           JOIN company_memberships cm
             ON cm.membership_id = pa.membership_id
            AND cm.company_id = p.company_id
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE p.company_id = ?
             AND p.status = 'ACTIVE'
             AND cm.membership_id = ?
             AND cm.user_id = ?
             AND cm.status = 'ACTIVE'
             AND assigned_role.role_code = ?
             AND assigned_role.scope = 'PROJECT'
         )
         SELECT
           (SELECT COUNT(*)
            FROM assigned_pm_projects) AS assignedProjects,
           (SELECT COUNT(DISTINCT q.quotation_id)
            FROM assigned_pm_projects pm
            JOIN requirements req ON req.project_id = pm.project_id
            JOIN rfqs r
              ON r.requirement_id = req.requirement_id
             AND r.company_id = pm.company_id
            JOIN rfq_invitations inv ON inv.rfq_id = r.rfq_id
            JOIN quotations q ON q.invitation_id = inv.invitation_id
            WHERE q.status = 'SUBMITTED'
              AND q.verification_status = 'PENDING_PM'
           ) AS quotationsPendingVerification,
           (SELECT COUNT(DISTINCT r.rfq_id)
            FROM assigned_pm_projects pm
            JOIN requirements req ON req.project_id = pm.project_id
            JOIN rfqs r
              ON r.requirement_id = req.requirement_id
             AND r.company_id = pm.company_id
            WHERE r.status IN ('SENT', 'CLOSED')
           ) AS rfqsForReview,
           (SELECT COUNT(DISTINCT r.rfq_id)
            FROM assigned_pm_projects pm
            JOIN requirements req ON req.project_id = pm.project_id
            JOIN rfqs r
              ON r.requirement_id = req.requirement_id
             AND r.company_id = pm.company_id
            WHERE r.status = 'AWARDED'
              AND EXISTS (
                SELECT 1
                FROM engagements e
                WHERE e.rfq_id = r.rfq_id
                  AND e.status = 'ACTIVE'
              )
           ) AS awardedRfqs`,
        [
          req.contractor.companyId,
          req.contractor.membershipId,
          req.contractor.userId,
          PROJECT_ROLE_CODES.PROJECT_MANAGER
        ]
      );
      return res.render('project-manager-dashboard', {
        company: { company_name: req.contractor.companyName },
        summaryCounts: rows[0]
      });
    } catch (error) {
      console.error('Project Manager dashboard error:',
        error.code || error.name);
      return res.status(500).send('Could not load Project Manager dashboard.');
    }
  }
);

app.get(
  '/contractor/dashboard',
  contractorAuth.requireContractor,
  async (req, res) => {
    try {
      if (!await contractorAuth.hasAnyAssignedProjectRole(
        req.contractor,
        [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER]
      )) {
        return res.status(403).send('Project access is not authorized.');
      }
      const companyId = req.contractor.companyId;
      const membershipId = req.contractor.membershipId;
      const [rows] = await db.execute(
        `SELECT
           (SELECT COUNT(*)
            FROM resources r
            JOIN resource_classifications rc
              ON rc.classification_id = r.classification_id
             AND rc.company_id = r.company_id
            WHERE r.company_id = ? AND r.is_active = 1
              AND rc.is_active = 1) AS activeResources,
           (SELECT COUNT(*)
            FROM providers p
            WHERE p.company_id = ?) AS registeredSuppliers,
           (SELECT COUNT(*)
            FROM requirements req
            JOIN projects p ON p.project_id = req.project_id
            WHERE p.company_id = ? AND p.status = 'ACTIVE'
              AND EXISTS (
                SELECT 1
                FROM project_assignments pa
                JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
                WHERE pa.project_id = p.project_id
                  AND pa.membership_id = ?
                  AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
                  AND assigned_role.scope = 'PROJECT'
              )) AS procurementRequirements,
           (SELECT COUNT(*)
            FROM rfqs q
            JOIN requirements req ON req.requirement_id = q.requirement_id
            JOIN projects p ON p.project_id = req.project_id
            WHERE q.company_id = ? AND p.status = 'ACTIVE'
              AND EXISTS (
                SELECT 1
                FROM project_assignments pa
                JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
                WHERE pa.project_id = p.project_id
                  AND pa.membership_id = ?
                  AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
                  AND assigned_role.scope = 'PROJECT'
              )) AS rfqs`,
        [
          companyId,
          companyId,
          companyId,
          membershipId,
          companyId,
          membershipId
        ]
      );
      return res.render('contractor-dashboard', {
        company: { company_name: req.contractor.companyName },
        summaryCounts: rows[0]
      });
    } catch (error) {
      console.error('Contractor dashboard error:', error.code || error.name);
      return res.status(500).send('Could not load contractor dashboard.');
    }
  }
);

app.use(
  ['/suppliers', '/requirements', '/rfqs', '/quotations', '/resources'],
  contractorAuth.requireContractor
);

app.use(['/suppliers', '/resources'], async (req, res, next) => {
  try {
    if (!await contractorAuth.hasAnyAssignedProjectRole(
      req.contractor,
      [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER]
    )) {
      return res.status(403).send('Project access is not authorized.');
    }
    return next();
  } catch (error) {
    console.error('Procurement authorization error:',
      error.code || error.name);
    return res.status(500).send('Could not verify project access.');
  }
});

app.use('/requirements', async (req, res, next) => {
  try {
    const path = req.path;
    if (path === '/resource-options' ||
        (path === '/new' && req.method === 'GET') ||
        (path === '/' && req.method === 'GET')) {
      return next();
    }

    if (path === '/' && req.method === 'POST') {
      const projectId = Number(req.body.project_id);
      if (!await contractorAuth.hasProjectAccess(req.contractor, projectId)) {
        return res.status(403).send('Project access is not authorized.');
      }
      return next();
    }

    const match = /^\/([^/]+)(?:\/.*)?$/.exec(path);
    if (!match) return next();
    const requirementId = Number(match[1]);
    if (!Number.isSafeInteger(requirementId) || requirementId < 1) {
      return res.status(400).send('Invalid procurement requirement ID.');
    }
    const [requirements] = await db.execute(
      `SELECT req.project_id
       FROM requirements req
       JOIN projects p ON p.project_id = req.project_id
       WHERE req.requirement_id = ?
         AND p.company_id = ?
         AND p.status = 'ACTIVE'
       LIMIT 1`,
      [requirementId, req.contractor.companyId]
    );
    if (!requirements.length) {
      return res.status(404).send('Procurement requirement not found.');
    }
    if (!await contractorAuth.hasProjectAccess(
      req.contractor,
      requirements[0].project_id
    )) {
      return res.status(403).send('Project access is not authorized.');
    }
    if (req.method === 'POST' && /\/update$/.test(path) &&
        req.body.project_id !== undefined &&
        !await contractorAuth.hasProjectAccess(
          req.contractor,
          Number(req.body.project_id)
        )) {
      return res.status(403).send('Project access is not authorized.');
    }
    return next();
  } catch (error) {
    console.error('Requirement authorization error:',
      error.code || error.name);
    return res.status(500).send('Could not verify project access.');
  }
});

app.use('/rfqs', async (req, res, next) => {
  try {
    const path = req.path;
    if (path === '/' && req.method === 'GET') return next();
    if (path === '/new' && req.method === 'GET') return next();

    const comparisonMatch = /^\/([^/]+)\/comparison\/?$/.exec(path);
    if (comparisonMatch) {
      const rfqId = Number(comparisonMatch[1]);
      if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
        return res.status(400).send('Invalid RFQ ID.');
      }
      const access = await authorizeRfqComparison(
        db,
        contractorAuth,
        req.contractor,
        rfqId
      );
      if (access.status === 404) {
        return res.status(404).send('RFQ not found.');
      }
      if (access.status !== 200) {
        return res.status(access.status).send(
          'Project access is not authorized.'
        );
      }
      return next();
    }

    const awardMatch = /^\/([^/]+)\/award\/?$/.exec(path);
    if (awardMatch && req.method === 'POST') {
      const rfqId = Number(awardMatch[1]);
      if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
        return res.status(400).send('Invalid RFQ ID.');
      }
      const access = await authorizeRfqAward(
        db,
        req.contractor,
        rfqId
      );
      if (access.status === 404) {
        return res.status(404).send('RFQ not found.');
      }
      if (access.status !== 200) {
        return res.status(access.status).send(
          'Only an assigned Project Manager may award this RFQ.'
        );
      }
      return next();
    }

    if (path === '/' && req.method === 'POST') {
      const requirementId = Number(req.body.requirement_id);
      const [requirements] = await db.execute(
        `SELECT req.project_id
         FROM requirements req
         JOIN projects p ON p.project_id = req.project_id
         WHERE req.requirement_id = ?
           AND p.company_id = ?
           AND p.status = 'ACTIVE'
         LIMIT 1`,
        [requirementId, req.contractor.companyId]
      );
      if (!requirements.length ||
          !await contractorAuth.hasProjectAccess(
            req.contractor,
            requirements[0].project_id
          )) {
        return res.status(403).send('Project access is not authorized.');
      }
      return next();
    }

    const match = /^\/([^/]+)(?:\/.*)?$/.exec(path);
    if (!match) return next();
    const rfqId = Number(match[1]);
    if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
      return res.status(400).send('Invalid RFQ ID.');
    }
    const [rfqs] = await db.execute(
      `SELECT p.project_id
       FROM rfqs q
       JOIN requirements req ON req.requirement_id = q.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       WHERE q.rfq_id = ? AND q.company_id = ?
         AND p.company_id = ? AND p.status = 'ACTIVE'
       LIMIT 1`,
      [rfqId, req.contractor.companyId, req.contractor.companyId]
    );
    if (!rfqs.length) return res.status(404).send('RFQ not found.');
    if (!await contractorAuth.hasProjectAccess(
      req.contractor,
      rfqs[0].project_id
    )) {
      return res.status(403).send('Project access is not authorized.');
    }
    return next();
  } catch (error) {
    console.error('RFQ authorization error:', error.code || error.name);
    return res.status(500).send('Could not verify project access.');
  }
});

app.use('/quotations', async (req, res, next) => {
  try {
    const path = req.path;
    if (path === '/' && req.method === 'GET') return next();
    if (path === '/new' && req.method === 'GET') {
      if (req.query.invitation_id === undefined) return next();
      const invitationId = Number(req.query.invitation_id);
      const [invitations] = await db.execute(
        `SELECT p.project_id
         FROM rfq_invitations inv
         JOIN rfqs q ON q.rfq_id = inv.rfq_id
         JOIN requirements req ON req.requirement_id = q.requirement_id
         JOIN projects p ON p.project_id = req.project_id
         WHERE inv.invitation_id = ? AND q.company_id = ?
           AND p.company_id = ? AND p.status = 'ACTIVE'
         LIMIT 1`,
        [
          invitationId,
          req.contractor.companyId,
          req.contractor.companyId
        ]
      );
      if (!invitations.length ||
          !await contractorAuth.hasProjectAccess(
            req.contractor,
            invitations[0].project_id
          )) {
        return res.status(404).send('Invitation not found.');
      }
      return next();
    }

    if (path === '/' && req.method === 'POST') {
      const invitationId = Number(req.body.invitation_id);
      const [invitations] = await db.execute(
        `SELECT p.project_id
         FROM rfq_invitations inv
         JOIN rfqs q ON q.rfq_id = inv.rfq_id
         JOIN requirements req ON req.requirement_id = q.requirement_id
         JOIN projects p ON p.project_id = req.project_id
         WHERE inv.invitation_id = ? AND q.company_id = ?
           AND p.company_id = ? AND p.status = 'ACTIVE'
         LIMIT 1`,
        [
          invitationId,
          req.contractor.companyId,
          req.contractor.companyId
        ]
      );
      if (!invitations.length ||
          !await contractorAuth.hasProjectAccess(
            req.contractor,
            invitations[0].project_id
          )) {
        return res.status(404).send('Invitation not found.');
      }
      return next();
    }

    const match = /^\/([^/]+)(?:\/.*)?$/.exec(path);
    if (!match) return next();
    const quotationId = Number(match[1]);
    if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
      return res.status(400).send('Invalid quotation ID.');
    }
    const [quotations] = await db.execute(
      `SELECT p.project_id
       FROM quotations quotation_row
       JOIN rfq_invitations inv
         ON inv.invitation_id = quotation_row.invitation_id
       JOIN rfqs q ON q.rfq_id = inv.rfq_id
       JOIN requirements req ON req.requirement_id = q.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       WHERE quotation_row.quotation_id = ? AND q.company_id = ?
         AND p.company_id = ? AND p.status = 'ACTIVE'
       LIMIT 1`,
      [
        quotationId,
        req.contractor.companyId,
        req.contractor.companyId
      ]
    );
    if (!quotations.length) return res.status(404).send('Quotation not found.');
    let roleCodes = [PROJECT_ROLE_CODES.PROCUREMENT_OFFICER];
    if (req.method === 'POST' && /^\/[^/]+\/verify$/.test(path)) {
      roleCodes = [PROJECT_ROLE_CODES.PROJECT_MANAGER];
    } else if (req.method === 'GET' && /^\/[^/]+\/edit$/.test(path)) {
      roleCodes = [
        PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
        PROJECT_ROLE_CODES.PROJECT_MANAGER
      ];
    }
    if (!await contractorAuth.hasAnyProjectRole(
      req.contractor,
      quotations[0].project_id,
      roleCodes
    )) {
      return res.status(403).send('Project access is not authorized.');
    }
    return next();
  } catch (error) {
    console.error('Quotation authorization error:',
      error.code || error.name);
    return res.status(500).send('Could not verify project access.');
  }
});


app.get('/categories', async (req, res) => {
  try {
    const [categories] = await db.execute(
      `SELECT category_id, category_code, category_name
       FROM resource_categories
       ORDER BY category_id`
    );
    res.json(categories);
  } catch (error) {
    console.error('Could not read supplier categories:', error.code || error.name);
    res.status(500).send('Could not load supplier categories.');
  }
});


app.get('/suppliers', async (req, res) => {
  try {
    const [rows] = await db.execute(
      `SELECT p.provider_id,
              p.provider_name,
              p.city_or_county,
              p.contact_email,
              p.contact_phone,
              rc.category_name
       FROM providers p
       LEFT JOIN provider_categories pc
         ON p.provider_id = pc.provider_id
       LEFT JOIN resource_categories rc
         ON pc.category_id = rc.category_id
       WHERE p.company_id = ?
       ORDER BY p.provider_name,
                p.provider_id,
                rc.category_name`,
      [req.contractor.companyId]
    );

    const providerMap = new Map();

    for (const row of rows) {
      if (!providerMap.has(row.provider_id)) {
        providerMap.set(row.provider_id, {
          provider_id: row.provider_id,
          provider_name: row.provider_name,
          city_or_county: row.city_or_county,
          contact_email: row.contact_email,
          contact_phone: row.contact_phone,
          categories: []
        });
      }

      const provider = providerMap.get(row.provider_id);

      if (
        row.category_name &&
        !provider.categories.includes(row.category_name)
      ) {
        provider.categories.push(row.category_name);
      }
    }

    const providers = Array.from(providerMap.values());

    res.render('suppliers', { providers });

  } catch (error) {
    console.error(
      'Supplier list error:',
      error.code || error.message
    );

    res.status(500).send('Could not load suppliers.');
  }
});

app.get('/suppliers/new', async (req, res) => {
  try {
    const [categories] = await db.execute(
      `SELECT category_id, category_code, category_name
       FROM resource_categories
       ORDER BY category_id`
    );

    const [classifications] = await db.execute(
      `SELECT classification_id, category_id, classification_name,
              is_active, 0 AS assigned
       FROM resource_classifications
       WHERE company_id = ? AND is_active = 1
       ORDER BY category_id, classification_name`,
      [req.contractor.companyId]
    );

    res.render('supplier-new', {
      categories: groupSupplierClassifications(
        categories,
        classifications
      )
    });
  } catch (error) {
    console.error('Add Supplier form error:', error.code);
    res.status(500).send('Could not load Add Supplier form.');
  }
});


app.post('/suppliers', async (req, res) => {
  // Support one or multiple selected values.
  const toArray = value =>
    value === undefined ? [] :
    Array.isArray(value) ? value : [value];

  const clean = value => String(value || '').trim();

  const providerName = clean(req.body.provider_name);
  const city = clean(req.body.city_or_county);
  const address = clean(req.body.address);
  const companyEmail = clean(req.body.contact_email);
  const companyPhone = clean(req.body.contact_phone);

  const categoryIds = supplierIds(req.body.category_ids);
  const classificationIds = supplierIds(req.body.classification_ids);

  const names = toArray(req.body.contact_name);
  const positions = toArray(req.body.position_title);
  const phones = toArray(req.body.person_phone);
  const emails = toArray(req.body.person_email);
  const lineIds = toArray(req.body.line_id);
  const primaryIndex = Number(req.body.primary_contact);

  // Validate essential data and field lengths.
  if (
    !providerName || providerName.length > 255 ||
    city.length > 100 || address.length > 500 ||
    companyEmail.length > 255 || companyPhone.length > 100 ||
    categoryIds === null || categoryIds.length === 0 ||
    classificationIds === null ||
    names.length === 0 || names.length > 30 ||
    !Number.isInteger(primaryIndex) ||
    primaryIndex < 0 || primaryIndex >= names.length
  ) {
    return res.status(400).send('Invalid supplier information.');
  }

  const contacts = names.map((name, i) => ({
    name: clean(name),
    position: clean(positions[i]),
    phone: clean(phones[i]),
    email: clean(emails[i]),
    lineId: clean(lineIds[i]),
    primary: i === primaryIndex ? 1 : 0
  }));

  if (contacts.some(c =>
    !c.name || c.name.length > 150 ||
    c.position.length > 100 || c.phone.length > 100 ||
    c.email.length > 255 || c.lineId.length > 100
  )) {
    return res.status(400).send('Invalid contact information.');
  }

  let connection;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    // Verify the category IDs exist.
    const placeholders = categoryIds.map(() => '?').join(',');
    const [validCategories] = await connection.execute(
      `SELECT category_id FROM resource_categories
       WHERE category_id IN (${placeholders})`,
      categoryIds
    );

    if (validCategories.length !== categoryIds.length) {
      await connection.rollback();
      return res.status(400).send('Invalid supplier category.');
    }

    let classifications = [];
    if (classificationIds.length) {
      const classificationPlaceholders =
        classificationIds.map(() => '?').join(',');
      const categoryPlaceholders = categoryIds.map(() => '?').join(',');
      [classifications] = await connection.execute(
        `SELECT classification_id, category_id
         FROM resource_classifications
         WHERE classification_id IN (${classificationPlaceholders})
           AND category_id IN (${categoryPlaceholders})
           AND company_id = ? AND is_active = 1`,
        [...classificationIds, ...categoryIds, req.contractor.companyId]
      );

      if (classifications.length !== classificationIds.length) {
        await connection.rollback();
        return res.status(400).send('Invalid supplier classification.');
      }
    }

    // Create supplier for the authenticated contractor company.
    const [result] = await connection.execute(
      `INSERT INTO providers
       (company_id, provider_name, city_or_county,
        address, contact_email, contact_phone)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.contractor.companyId, providerName, city || null, address || null,
       companyEmail || null, companyPhone || null]
    );

    const providerId = result.insertId;

    // Save supplier categories.
    for (const categoryId of categoryIds) {
      await connection.execute(
        `INSERT INTO provider_categories
         (provider_id, category_id) VALUES (?, ?)`,
        [providerId, categoryId]
      );
    }

    for (const classification of classifications) {
      await connection.execute(
        `INSERT INTO provider_classifications
         (provider_id, classification_id, company_id, category_id)
         VALUES (?, ?, ?, ?)`,
        [
          providerId,
          classification.classification_id,
          req.contractor.companyId,
          classification.category_id
        ]
      );
    }

    // Save each contact person.
    for (const contact of contacts) {
      await connection.execute(
        `INSERT INTO provider_contacts
         (provider_id, contact_name, position_title,
          contact_phone, contact_email, line_id, is_primary)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          providerId,
          contact.name,
          contact.position || null,
          contact.phone || null,
          contact.email || null,
          contact.lineId || null,
          contact.primary
        ]
      );
    }

    await connection.commit();
    res.redirect('/suppliers');

  } catch (error) {
    if (connection) await connection.rollback();
    console.error('Create Supplier error:', error.code || error.message);
    res.status(500).send('Could not save supplier.');
  } finally {
    if (connection) connection.release();
  }
});


app.get('/suppliers/:id', async (req, res) => {
  const providerId = Number(req.params.id);

  if (!Number.isSafeInteger(providerId) || providerId < 1) {
    return res.status(400).send('Invalid supplier ID.');
  }

  try {
    const [providers] = await db.execute(
      `SELECT provider_id, provider_name, city_or_county,
              address, contact_email, contact_phone
       FROM providers
       WHERE provider_id = ? AND company_id = ?`,
      [providerId, req.contractor.companyId]
    );

    if (providers.length === 0) {
      return res.status(404).send('Supplier not found.');
    }

    const [categories] = await db.execute(
      `SELECT rc.category_name
       FROM provider_categories pc
       JOIN resource_categories rc
         ON pc.category_id = rc.category_id
       WHERE pc.provider_id = ?
       ORDER BY rc.category_name`,
      [providerId]
    );

    const [classificationRows] = await db.execute(
      `SELECT rc.category_id, rc.category_name,
              c.classification_id, c.classification_name, c.is_active
       FROM provider_classifications pc
       JOIN resource_classifications c
         ON c.classification_id = pc.classification_id
        AND c.company_id = pc.company_id
        AND c.category_id = pc.category_id
       JOIN resource_categories rc
         ON rc.category_id = pc.category_id
       WHERE pc.provider_id = ? AND pc.company_id = ?
       ORDER BY rc.category_name, c.classification_name`,
      [providerId, req.contractor.companyId]
    );

    const suppliedResourceMap = new Map();
    for (const row of classificationRows) {
      const key = String(row.category_id);
      if (!suppliedResourceMap.has(key)) {
        suppliedResourceMap.set(key, {
          category_name: row.category_name,
          classifications: []
        });
      }
      suppliedResourceMap.get(key).classifications.push({
        ...row,
        inactive: Number(row.is_active) !== 1
      });
    }

    const [contacts] = await db.execute(
      `SELECT contact_name, position_title,
              contact_phone, contact_email,
              line_id, is_primary
       FROM provider_contacts
       WHERE provider_id = ?
       ORDER BY is_primary DESC, contact_id`,
      [providerId]
    );

    const evaluationHistory = await listSupplierEvaluationHistory(db, {
      providerId,
      companyId: req.contractor.companyId
    });

    res.render('supplier-detail', {
      provider: { ...providers[0] },
      categories: categories.map(row => ({ ...row })),
      suppliedResources: Array.from(suppliedResourceMap.values()),
      contacts: contacts.map(row => ({ ...row })),
      evaluationHistory
    });

  } catch (error) {
    console.error('Supplier detail error:', error.code || error.message);
    res.status(500).send('Could not load supplier details.');
  }
});

app.get('/suppliers/:id/edit', async (req, res) => {
  const providerId = Number(req.params.id);

  if (!Number.isSafeInteger(providerId) || providerId < 1) {
    return res.status(400).send('Invalid supplier ID.');
  }

  try {
    const [providers] = await db.execute(
      `SELECT provider_id, provider_name, city_or_county,
              address, contact_email, contact_phone
       FROM providers
       WHERE provider_id = ? AND company_id = ?`,
      [providerId, req.contractor.companyId]
    );

    if (providers.length === 0) {
      return res.status(404).send('Supplier not found.');
    }

    const [selectedCategories] = await db.execute(
      `SELECT category_id FROM provider_categories
       WHERE provider_id = ?`,
      [providerId]
    );

    const selectedIds = new Set(
      selectedCategories.map(row => String(row.category_id))
    );

    const [categories] = await db.execute(
      `SELECT category_id, category_name
       FROM resource_categories
       ORDER BY category_id`
    );

    const [classifications] = await db.execute(
      `SELECT c.classification_id, c.category_id,
              c.classification_name, c.is_active,
              (pc.classification_id IS NOT NULL) AS assigned
       FROM resource_classifications c
       LEFT JOIN provider_classifications pc
         ON pc.classification_id = c.classification_id
        AND pc.company_id = c.company_id
        AND pc.category_id = c.category_id
        AND pc.provider_id = ?
       WHERE c.company_id = ?
         AND (c.is_active = 1 OR pc.classification_id IS NOT NULL)
       ORDER BY c.category_id, c.classification_name`,
      [providerId, req.contractor.companyId]
    );

    const [contacts] = await db.execute(
      `SELECT contact_id, contact_name, position_title,
              contact_phone, contact_email, line_id, is_primary
       FROM provider_contacts
       WHERE provider_id = ?
       ORDER BY contact_id`,
      [providerId]
    );

    res.render('supplier-edit', {
      provider: { ...providers[0] },
      categories: groupSupplierClassifications(
        categories,
        classifications,
        selectedIds
      ),
      contacts: contacts.map(contact => ({ ...contact }))
    });

  } catch (error) {
    console.error('Update Supplier form error:', error.code || error.message);
    res.status(500).send('Could not load Update Supplier form.');
  }
});


app.post('/suppliers/:id/update', async (req, res) => {
  const providerId = Number(req.params.id);
  const companyId = req.contractor.companyId;

  const toArray = value =>
    value === undefined ? [] :
    Array.isArray(value) ? value : [value];

  const clean = value =>
    typeof value === 'string' ? value.trim() : '';

  if (!Number.isSafeInteger(providerId) || providerId < 1) {
    return res.status(400).send('Invalid supplier ID.');
  }

  const name = clean(req.body.provider_name);
  const city = clean(req.body.city_or_county);
  const address = clean(req.body.address);
  const email = clean(req.body.contact_email);
  const phone = clean(req.body.contact_phone);

  const categoryIds = supplierIds(req.body.category_ids);
  const classificationIds = supplierIds(req.body.classification_ids);

  const ids = toArray(req.body.contact_id);
  const names = toArray(req.body.contact_name);
  const positions = toArray(req.body.position_title);
  const phones = toArray(req.body.person_phone);
  const emails = toArray(req.body.person_email);
  const lines = toArray(req.body.line_id);
  const primaryIndex = Number(req.body.primary_contact);

  // Validate company and category information.
  if (
    !name || name.length > 255 ||
    city.length > 100 || address.length > 500 ||
    email.length > 255 || phone.length > 100 ||
    categoryIds === null || categoryIds.length === 0 ||
    classificationIds === null
  ) {
    return res.status(400).send('Invalid supplier information.');
  }

  // All contact fields must have matching row counts.
  const count = names.length;

  if (
    count < 1 || count > 30 ||
    [ids, positions, phones, emails, lines]
      .some(values => values.length !== count) ||
    !Number.isInteger(primaryIndex) ||
    primaryIndex < 0 || primaryIndex >= count
  ) {
    return res.status(400).send('Invalid contact list.');
  }

  const contacts = names.map((value, i) => {
    const rawId = clean(ids[i]);
    const contactId = rawId === '' ? null : Number(rawId);

    return {
      id: contactId,
      name: clean(value),
      position: clean(positions[i]),
      phone: clean(phones[i]),
      email: clean(emails[i]),
      line: clean(lines[i]),
      primary: i === primaryIndex ? 1 : 0
    };
  });

  if (contacts.some(c =>
    (c.id !== null &&
      (!Number.isSafeInteger(c.id) || c.id < 1)) ||
    !c.name || c.name.length > 150 ||
    c.position.length > 100 ||
    c.phone.length > 100 ||
    c.email.length > 255 ||
    c.line.length > 100
  )) {
    return res.status(400).send('Invalid contact information.');
  }

  let connection;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    // Ensure the supplier belongs to the demo company.
    const [providers] = await connection.execute(
      `SELECT provider_id FROM providers
       WHERE provider_id = ? AND company_id = ?
       FOR UPDATE`,
      [providerId, companyId]
    );

    if (providers.length === 0) {
      await connection.rollback();
      return res.status(404).send('Supplier not found.');
    }

    // Validate category IDs.
    const placeholders = categoryIds.map(() => '?').join(',');
    const [validCategories] = await connection.execute(
      `SELECT category_id FROM resource_categories
       WHERE category_id IN (${placeholders})`,
      categoryIds
    );

    if (validCategories.length !== categoryIds.length) {
      await connection.rollback();
      return res.status(400).send('Invalid supplier category.');
    }

    let classifications = [];
    if (classificationIds.length) {
      const classificationPlaceholders =
        classificationIds.map(() => '?').join(',');
      const categoryPlaceholders = categoryIds.map(() => '?').join(',');
      [classifications] = await connection.execute(
        `SELECT c.classification_id, c.category_id
         FROM resource_classifications c
         LEFT JOIN provider_classifications pc
           ON pc.classification_id = c.classification_id
          AND pc.company_id = c.company_id
          AND pc.category_id = c.category_id
          AND pc.provider_id = ?
         WHERE c.classification_id IN (${classificationPlaceholders})
           AND c.category_id IN (${categoryPlaceholders})
           AND c.company_id = ?
           AND (c.is_active = 1 OR pc.classification_id IS NOT NULL)`,
        [
          providerId,
          ...classificationIds,
          ...categoryIds,
          companyId
        ]
      );

      if (classifications.length !== classificationIds.length) {
        await connection.rollback();
        return res.status(400).send('Invalid supplier classification.');
      }
    }

    // Verify submitted contact IDs belong to this supplier.
    const [existingContacts] = await connection.execute(
      `SELECT contact_id FROM provider_contacts
       WHERE provider_id = ? FOR UPDATE`,
      [providerId]
    );

    const existingIds = new Set(
      existingContacts.map(row => Number(row.contact_id))
    );

    const submittedIds = contacts
      .filter(c => c.id !== null)
      .map(c => c.id);

    if (
      new Set(submittedIds).size !== submittedIds.length ||
      submittedIds.some(id => !existingIds.has(id))
    ) {
      await connection.rollback();
      return res.status(400).send('Invalid contact ID.');
    }

    // Update company details.
    await connection.execute(
      `UPDATE providers
       SET provider_name = ?, city_or_county = ?,
           address = ?, contact_email = ?, contact_phone = ?
       WHERE provider_id = ? AND company_id = ?`,
      [
        name, city || null, address || null,
        email || null, phone || null,
        providerId, companyId
      ]
    );

    // Classification links must be removed before their category links.
    await connection.execute(
      `DELETE FROM provider_classifications WHERE provider_id = ?`,
      [providerId]
    );

    // Replace category associations.
    await connection.execute(
      `DELETE FROM provider_categories WHERE provider_id = ?`,
      [providerId]
    );

    for (const categoryId of categoryIds) {
      await connection.execute(
        `INSERT INTO provider_categories
         (provider_id, category_id) VALUES (?, ?)`,
        [providerId, categoryId]
      );
    }

    for (const classification of classifications) {
      await connection.execute(
        `INSERT INTO provider_classifications
         (provider_id, classification_id, company_id, category_id)
         VALUES (?, ?, ?, ?)`,
        [
          providerId,
          classification.classification_id,
          companyId,
          classification.category_id
        ]
      );
    }

    // Remove contacts deleted from the form.
    const keepIds = new Set(submittedIds);
    for (const oldId of existingIds) {
      if (!keepIds.has(oldId)) {
        await connection.execute(
          `DELETE FROM provider_contacts
           WHERE contact_id = ? AND provider_id = ?`,
          [oldId, providerId]
        );
      }
    }

    // Update existing contacts or insert new contacts.
    for (const c of contacts) {
      const values = [
        c.name, c.position || null, c.phone || null,
        c.email || null, c.line || null, c.primary
      ];

      if (c.id !== null) {
        await connection.execute(
          `UPDATE provider_contacts
           SET contact_name = ?, position_title = ?,
               contact_phone = ?, contact_email = ?,
               line_id = ?, is_primary = ?
           WHERE contact_id = ? AND provider_id = ?`,
          [...values, c.id, providerId]
        );
      } else {
        await connection.execute(
          `INSERT INTO provider_contacts
           (provider_id, contact_name, position_title,
            contact_phone, contact_email, line_id, is_primary)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [providerId, ...values]
        );
      }
    }

    await connection.commit();
    res.redirect(303, `/suppliers/${providerId}`);

  } catch (error) {
    if (connection) await connection.rollback();
    console.error('Update Supplier error:', error.code || error.message);
    res.status(500).send('Could not update supplier.');
  } finally {
    if (connection) connection.release();
  }
});


app.post('/suppliers/:id/delete', async (req, res) => {
  const providerId = Number(req.params.id);
  const companyId = req.contractor.companyId;

  if (!Number.isSafeInteger(providerId) || providerId < 1) {
    return res.status(400).send('Invalid supplier ID.');
  }

  let connection;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    // Verify supplier ownership.
    const [providers] = await connection.execute(
      `SELECT provider_id
       FROM providers
       WHERE provider_id = ? AND company_id = ?
       FOR UPDATE`,
      [providerId, companyId]
    );

    if (providers.length === 0) {
      await connection.rollback();
      return res.status(404).send('Supplier not found.');
    }

    // Remove supplier classifications before category links (RESTRICT FKs).
    await connection.execute(
      `DELETE FROM provider_classifications
       WHERE provider_id = ? AND company_id = ?`,
      [providerId, companyId]
    );

    // Remove related contact persons.
    await connection.execute(
      `DELETE FROM provider_contacts
       WHERE provider_id = ?`,
      [providerId]
    );

    // Remove supplier category associations.
    await connection.execute(
      `DELETE FROM provider_categories
       WHERE provider_id = ?`,
      [providerId]
    );

    // Delete the supplier.
    await connection.execute(
      `DELETE FROM providers
       WHERE provider_id = ? AND company_id = ?`,
      [providerId, companyId]
    );

    await connection.commit();
    res.redirect(303, '/suppliers');

  } catch (error) {
    if (connection) await connection.rollback();

    console.error('Delete Supplier error:',
      error.code || error.message);

    if (error.code === 'ER_ROW_IS_REFERENCED_2' ||
        error.code === 'ER_ROW_IS_REFERENCED') {
      return res.status(409).send(
        'Cannot delete a supplier linked to other records.'
      );
    }

    res.status(500).send('Could not delete supplier.');
  } finally {
    if (connection) connection.release();
  }
});

app.get('/requirements', async (req, res) => {
  try {
    const [requirements] = await db.execute(
      `SELECT
         r.requirement_id,
         r.title,
         p.project_name,
         rc.category_name,
         DATE_FORMAT(r.needed_by, '%Y-%m-%d') AS needed_by,
         r.status
       FROM requirements r
       JOIN projects p
         ON r.project_id = p.project_id
       JOIN resource_categories rc
         ON r.category_id = rc.category_id
       WHERE p.company_id = ? AND p.status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = p.project_id
             AND pa.membership_id = ?
             AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
             AND assigned_role.scope = 'PROJECT'
         )
       ORDER BY r.requirement_id DESC`,
      [req.contractor.companyId, req.contractor.membershipId]
    );

    res.render('requirements', {
      requirements: requirements.map(row => ({
        ...row,
        needed_by: row.needed_by || 'Not specified'
      }))
    });

  } catch (error) {
    console.error('Requirements list error:',
      error.code || error.message);

    res.status(500).send(
      'Could not load procurement requirements.'
    );
  }
});

app.get('/requirements/new', async (req, res) => {
  try {
    const [projects] = await db.execute(
      `SELECT project_id, project_name
       FROM projects
       WHERE company_id = ? AND status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = projects.project_id
             AND pa.membership_id = ?
             AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
             AND assigned_role.scope = 'PROJECT'
         )
       ORDER BY project_name`,
      [req.contractor.companyId, req.contractor.membershipId]
    );

    const [categories] = await db.execute(
      `SELECT category_id, category_name
       FROM resource_categories
       ORDER BY category_id`
    );

    res.render('requirement-new', {
      projects: projects.map(row => ({ ...row })),
      categories: categories.map(row => ({ ...row }))
    });

  } catch (error) {
    console.error('Add Requirement form error:',
      error.code || error.message);

    res.status(500).send(
      'Could not load Add Requirement form.'
    );
  }
});

app.get('/requirements/resource-options', async (req, res) => {
  const categoryId = Number(req.query.category_id);
  const classificationId = req.query.classification_id === undefined
    ? null
    : Number(req.query.classification_id);

  if (!Number.isSafeInteger(categoryId) || categoryId < 1 ||
      (classificationId !== null &&
       (!Number.isSafeInteger(classificationId) || classificationId < 1))) {
    return res.status(400).json({ error: 'Invalid category or classification.' });
  }

  try {
    const [classifications] = await db.execute(
      `SELECT classification_id, classification_name
       FROM resource_classifications
       WHERE company_id = ? AND category_id = ? AND is_active = 1
       ORDER BY classification_name, classification_id`,
      [req.contractor.companyId, categoryId]
    );

    let resources = [];
    if (classificationId !== null) {
      const [matches] = await db.execute(
        `SELECT r.resource_id, r.resource_name, r.unit_id,
                u.unit_code, u.unit_name
         FROM resources r
         JOIN resource_classifications c
           ON c.classification_id = r.classification_id
          AND c.company_id = r.company_id
         JOIN units u ON u.unit_id = r.unit_id
         WHERE r.company_id = ?
           AND c.category_id = ?
           AND c.classification_id = ?
           AND c.is_active = 1
           AND r.is_active = 1
         ORDER BY r.resource_name, r.resource_id`,
        [req.contractor.companyId, categoryId, classificationId]
      );
      resources = matches.map(row => ({ ...row }));
    }

    return res.json({
      classifications: classifications.map(row => ({ ...row })),
      resources
    });
  } catch (error) {
    console.error('Requirement resource options error:',
      error.code || error.message);
    return res.status(500).json({ error: 'Could not load Resource Master options.' });
  }
});


app.post('/requirements', async (req, res) => {
  const companyId = req.contractor.companyId;

  const toArray = name => {
    const value = req.body[name] ?? req.body[`${name}[]`];
    return value === undefined ? [] : Array.isArray(value) ? value : [value];
  };

  const clean = value =>
    typeof value === 'string' ? value.trim() : '';

  const projectId = Number(req.body.project_id);
  const categoryId = Number(req.body.category_id);
  const title = clean(req.body.title);
  const neededBy = clean(req.body.needed_by);

  const descriptions = toArray('item_description');
  const quantities = toArray('required_qty');
  const classificationIds = toArray('classification_id');
  const resourceIds = toArray('resource_id');
  const specifications = toArray('material_specification');
  const destinations = toArray('delivery_destination');

  // Validate requirement information.
  if (
    !Number.isSafeInteger(projectId) || projectId < 1 ||
    !Number.isSafeInteger(categoryId) || categoryId < 1 ||
    !title || title.length > 255
  ) {
    return res.status(400).send(
      'Invalid procurement requirement information.'
    );
  }

  // Validate optional date.
  if (neededBy) {
    const date = new Date(neededBy + 'T00:00:00Z');

    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(neededBy) ||
      !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== neededBy
    ) {
      return res.status(400).send('Invalid needed-by date.');
    }
  }

  // Validate item counts.
  if (
    descriptions.length < 1 ||
    descriptions.length > 30 ||
    quantities.length !== descriptions.length ||
    classificationIds.length !== descriptions.length ||
    resourceIds.length !== descriptions.length ||
    specifications.length !== descriptions.length ||
    destinations.length !== descriptions.length
  ) {
    return res.status(400).send('Invalid requirement items.');
  }

  const items = descriptions.map((description, index) => ({
    description: clean(description),
    quantity: clean(quantities[index]),
    classificationId: Number(classificationIds[index]),
    resourceId: Number(resourceIds[index]),
    specification: typeof specifications[index] === 'string'
      ? specifications[index] : '',
    destination: typeof destinations[index] === 'string'
      ? destinations[index] : ''
  }));

  if (items.some(item => !isValidRequiredQuantity(item.quantity))) {
    return res.status(400).send(REQUIRED_QUANTITY_ERROR);
  }

  // The Resource Master selection is required for every new item.
  if (items.some(item =>
    item.description.length > 500 ||
    !Number.isSafeInteger(item.classificationId) ||
    item.classificationId < 1 ||
    !Number.isSafeInteger(item.resourceId) ||
    item.resourceId < 1 ||
    Buffer.byteLength(item.specification, 'utf8') > 65535 ||
    item.destination.length > 500
  )) {
    return res.status(400).send(
      'Select a Resource Master item and enter a valid description, quantity and specification.'
    );
  }

  let connection;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    // Verify the project belongs to the authenticated contractor.
    const [projects] = await connection.execute(
      `SELECT project_id FROM projects
       WHERE project_id = ?
         AND company_id = ?
         AND status = 'ACTIVE'`,
      [projectId, companyId]
    );

    if (projects.length === 0) {
      await connection.rollback();
      return res.status(400).send('Invalid project.');
    }

    // Verify the resource category.
    const [categories] = await connection.execute(
      `SELECT category_id FROM resource_categories
       WHERE category_id = ?`,
      [categoryId]
    );

    if (categories.length === 0) {
      await connection.rollback();
      return res.status(400).send('Invalid category.');
    }

    // Find the authenticated member's assignment to this project.
    const [assignments] = await connection.execute(
      `SELECT pa.assignment_id
       FROM project_assignments pa
       JOIN company_memberships cm
         ON pa.membership_id = cm.membership_id
       JOIN roles r
         ON pa.role_id = r.role_id
       WHERE pa.project_id = ?
         AND cm.company_id = ?
         AND cm.membership_id = ?
         AND cm.status = 'ACTIVE'
         AND r.role_code = 'PROCUREMENT_OFFICER'
         AND r.scope = 'PROJECT'
       LIMIT 1`,
      [projectId, companyId, req.contractor.membershipId]
    );

    if (assignments.length === 0) {
      await connection.rollback();
      return res.status(400).send(
        'No valid project assignment found.'
      );
    }

    // Create procurement requirement.
    const [result] = await connection.execute(
      `INSERT INTO requirements
       (project_id, category_id,
        created_by_assignment_id, title,
        needed_by, status)
       VALUES (?, ?, ?, ?, ?, 'DRAFT')`,
      [
        projectId,
        categoryId,
        assignments[0].assignment_id,
        title,
        neededBy || null
      ]
    );

    const requirementId = result.insertId;

    // Save requirement items.
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      const [resources] = await connection.execute(
        `SELECT r.resource_id, r.resource_name, r.unit_id,
                r.classification_id, r.is_active AS resource_active,
                c.category_id, c.is_active AS classification_active
         FROM resources r
         JOIN resource_classifications c
           ON c.classification_id = r.classification_id
          AND c.company_id = r.company_id
         WHERE r.resource_id = ?
           AND r.company_id = ?
         FOR UPDATE`,
        [item.resourceId, companyId]
      );

      if (resources.length === 0 ||
          Number(resources[0].classification_id) !== item.classificationId ||
          Number(resources[0].category_id) !== categoryId ||
          Number(resources[0].resource_active) !== 1 ||
          Number(resources[0].classification_active) !== 1) {
        await connection.rollback();
        return res.status(400).send(
          `Select an active Resource Master item in the requirement category (line ${index + 1}).`
        );
      }

      const resource = resources[0];
      const description = item.description || resource.resource_name;

      const [insertedItem] = await connection.execute(
        `INSERT INTO requirement_items
         (requirement_id, line_no, resource_id,
          item_description, required_qty, unit_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          requirementId,
          index + 1,
          resource.resource_id,
          description,
          item.quantity,
          resource.unit_id
        ]
      );

      if (item.specification || item.destination) {
        await connection.execute(
          `INSERT INTO material_requirement_specs
           (item_id, material_specification, delivery_destination)
           VALUES (?, ?, ?)`,
          [
            insertedItem.insertId,
            item.specification || null,
            item.destination || null
          ]
        );
      }
    }

    await connection.commit();

    res.redirect(303, '/requirements');

  } catch (error) {
    if (connection) {
      await connection.rollback();
    }

    console.error(
      'Create Requirement error:',
      error.code || error.message
    );

    res.status(500).send(
      'Could not save procurement requirement.'
    );

  } finally {
    if (connection) {
      connection.release();
    }
  }
});


app.get('/requirements/:id', async (req, res) => {
  const requirementId = Number(req.params.id);

  if (!Number.isSafeInteger(requirementId) || requirementId < 1) {
    return res.status(400).send('Invalid requirement ID.');
  }

  try {
    
const [requirements] = await db.execute(
  `SELECT
     r.requirement_id,
     r.category_id,
     r.title,
     p.project_name,
     rc.category_name,
     DATE_FORMAT(r.needed_by, '%Y-%m-%d') AS needed_by,
     r.status,
     EXISTS (
       SELECT 1
       FROM rfqs linked_rfq
       WHERE linked_rfq.requirement_id = r.requirement_id
     ) AS has_linked_rfq,
     EXISTS (
       SELECT 1
       FROM rfqs locked_rfq
       WHERE locked_rfq.requirement_id = r.requirement_id
         AND locked_rfq.status IN ('SENT', 'CLOSED', 'AWARDED')
     ) AS header_locked,
     DATE_FORMAT(
       DATE_ADD(r.created_at, INTERVAL 8 HOUR),
       '%Y-%m-%d %H:%i'
     ) AS created_at
   FROM requirements r
   JOIN projects p
     ON r.project_id = p.project_id
   JOIN resource_categories rc
     ON r.category_id = rc.category_id
   WHERE r.requirement_id = ?
     AND p.company_id = ?`,
  [requirementId, req.contractor.companyId]
);

    if (requirements.length === 0) {
      return res.status(404).send('Requirement not found.');
    }
    const hasLinkedRfq = Number(requirements[0].has_linked_rfq) === 1;
    const headerLocked = Number(requirements[0].header_locked) === 1;
    const fullyLocked = hasLinkedRfq &&
      headerLocked &&
      requirements[0].status === 'READY';

    const [items] = await db.execute(
      `SELECT ri.line_no, ri.resource_id, ri.item_description,
              FORMAT(ri.required_qty, 2) AS quantity_display,
              u.unit_code, c.classification_id, c.classification_name,
              c.company_id AS classification_company_id,
              c.category_id AS classification_category_id,
              c.is_active AS classification_active,
              r.resource_id AS matched_resource_id,
              r.company_id AS resource_company_id,
              r.is_active AS resource_active,
              r.resource_name, (ri.resource_id IS NULL) AS is_legacy,
              m.material_specification, m.delivery_destination
       FROM requirement_items ri
       JOIN units u ON ri.unit_id = u.unit_id
       LEFT JOIN resources r ON r.resource_id = ri.resource_id
       LEFT JOIN resource_classifications c
         ON c.classification_id = r.classification_id
        AND c.company_id = r.company_id
       LEFT JOIN material_requirement_specs m ON m.item_id = ri.item_id
       WHERE ri.requirement_id = ?
       ORDER BY ri.line_no`,
      [requirementId]
    );

    const hasUnlinkedItems = items.some(item => item.resource_id === null);
    const isValidActiveItem = item =>
      item.resource_id !== null &&
      Boolean(item.matched_resource_id) &&
      Number(item.resource_company_id) === Number(req.contractor.companyId) &&
      Boolean(item.classification_id) &&
      Number(item.classification_company_id) === Number(req.contractor.companyId) &&
      Number(item.classification_category_id) ===
        Number(requirements[0].category_id) &&
      Number(item.resource_active) === 1 &&
      Number(item.classification_active) === 1;
    const hasInvalidOrInactiveItems = items.some(item =>
      item.resource_id !== null && !isValidActiveItem(item)
    );
    const requiredClassifications = new Map(
      items
        .filter(item =>
          item.resource_id !== null &&
          Boolean(item.classification_id) &&
          Number(item.classification_company_id) === Number(req.contractor.companyId) &&
          Number(item.classification_category_id) ===
            Number(requirements[0].category_id)
        )
        .map(item => [
          String(item.classification_id),
          {
            classification_name: item.classification_name,
            active: Number(item.classification_active) === 1
          }
        ])
    );
    const requiredClassificationIds = [...new Set(
      items
        .filter(isValidActiveItem)
        .map(item => String(item.classification_id))
    )];
    const matchingMessages = [];
    let matchingSuppliers = [];

    if (items.length === 0) {
      matchingMessages.push(
        'Supplier matching is unavailable because this requirement has no items.'
      );
    } else {
      if (hasUnlinkedItems) {
        matchingMessages.push(
          'Supplier matching is unavailable because one or more items are not linked to Resource Master.'
        );
      }
      if (hasInvalidOrInactiveItems) {
        matchingMessages.push(
          'Supplier matching is unavailable because one or more resources or classifications are invalid or inactive.'
        );
      }

      const eligibleForMatching =
        !hasUnlinkedItems &&
        !hasInvalidOrInactiveItems &&
        requiredClassificationIds.length > 0;

      if (eligibleForMatching) {
        const classificationPlaceholders = requiredClassificationIds
          .map(() => '?')
          .join(', ');
        const [suppliers] = await db.execute(
          `SELECT p.provider_id, p.provider_name,
                  p.city_or_county, p.contact_email, p.contact_phone
           FROM providers p
           JOIN provider_classifications pc
             ON pc.provider_id = p.provider_id
            AND pc.company_id = p.company_id
           WHERE p.company_id = ?
             AND pc.company_id = ?
             AND pc.category_id = ?
             AND pc.classification_id IN (${classificationPlaceholders})
           GROUP BY p.provider_id, p.provider_name, p.city_or_county,
                    p.contact_email, p.contact_phone
           HAVING COUNT(DISTINCT pc.classification_id) = ?
           ORDER BY p.provider_name, p.provider_id`,
          [
            req.contractor.companyId,
            req.contractor.companyId,
            requirements[0].category_id,
            ...requiredClassificationIds,
            requiredClassificationIds.length
          ]
        );
        matchingSuppliers = suppliers.map(row => ({ ...row }));
        if (matchingSuppliers.length === 0) {
          matchingMessages.push(
            'No supplier matches all required classifications.'
          );
        }
      }
    }

    res.render('requirement-detail', {
      requirement: {
        ...requirements[0],
        needed_by: requirements[0].needed_by || 'Not specified',
        has_linked_rfq: hasLinkedRfq,
        header_locked: headerLocked,
        items_locked: hasLinkedRfq,
        fully_locked: fullyLocked
      },
      items: items.map(item => ({ ...item })),
      matching: {
        requiredClassifications: [...requiredClassifications.entries()]
          .map(([classification_id, classification]) => ({
            classification_id,
            classification_name: classification.classification_name ||
              'Unknown classification',
            classification_active: classification.active
          }))
          .sort((a, b) =>
            a.classification_name.localeCompare(b.classification_name)
          ),
        supplierCount: matchingSuppliers.length,
        suppliers: matchingSuppliers,
        messages: matchingMessages
      }
    });

  } catch (error) {
    console.error('Requirement detail error:', error);
    res.status(500).send('Could not load requirement details.');
  }
});

app.get('/requirements/:id/edit', async (req, res) => {
  const requirementId = Number(req.params.id);
  const companyId = req.contractor.companyId;

  if (!Number.isSafeInteger(requirementId) || requirementId < 1) {
    return res.status(400).send('Invalid requirement ID.');
  }

  try {
    const [requirements] = await db.execute(
      `SELECT
         r.requirement_id,
         r.project_id,
         r.category_id,
         r.title,
         DATE_FORMAT(r.needed_by, '%Y-%m-%d') AS needed_by,
         r.status,
         EXISTS (
           SELECT 1
           FROM rfqs linked_rfq
           WHERE linked_rfq.requirement_id = r.requirement_id
         ) AS has_linked_rfq,
         EXISTS (
           SELECT 1
           FROM rfqs locked_rfq
           WHERE locked_rfq.requirement_id = r.requirement_id
             AND locked_rfq.status IN ('SENT', 'CLOSED', 'AWARDED')
         ) AS header_locked
       FROM requirements r
       JOIN projects p ON r.project_id = p.project_id
       WHERE r.requirement_id = ?
         AND p.company_id = ?`,
      [requirementId, companyId]
    );

    if (requirements.length === 0) {
      return res.status(404).send('Requirement not found.');
    }

    const requirement = requirements[0];
    requirement.has_linked_rfq =
      Number(requirement.has_linked_rfq) === 1;
    requirement.header_locked =
      Number(requirement.header_locked) === 1;
    requirement.items_locked = requirement.has_linked_rfq;
    requirement.status_locked = requirement.header_locked &&
      requirement.status === 'READY';
    requirement.fully_locked = requirement.status_locked;

    const [projects] = await db.execute(
      `SELECT project_id, project_name
       FROM projects
       WHERE company_id = ?
         AND status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = projects.project_id
             AND pa.membership_id = ?
             AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
             AND assigned_role.scope = 'PROJECT'
         )
       ORDER BY project_name`,
      [companyId, req.contractor.membershipId]
    );

    const [categories] = await db.execute(
      `SELECT category_id, category_name
       FROM resource_categories
       ORDER BY category_id`
    );

    const [classifications] = await db.execute(
      `SELECT c.classification_id, c.category_id,
              c.classification_name, c.is_active
       FROM resource_classifications c
       WHERE c.company_id = ?
         AND (c.is_active = 1 OR EXISTS (
           SELECT 1
           FROM requirement_items ri
           JOIN resources r ON r.resource_id = ri.resource_id
           WHERE ri.requirement_id = ?
             AND r.classification_id = c.classification_id
         ))
       ORDER BY c.category_id, c.classification_name`,
      [companyId, requirementId]
    );

    const [items] = await db.execute(
      `SELECT ri.item_id, ri.line_no, ri.item_description,
              CAST(ri.required_qty AS CHAR) AS required_qty,
              CAST(ROUND(ri.required_qty, 2) AS CHAR) AS required_qty_display,
              ri.resource_id, ri.unit_id, u.unit_code,
              r.resource_name, r.is_active AS resource_active,
              c.classification_id, c.classification_name,
              c.category_id AS resource_category_id,
              c.is_active AS classification_active,
              m.material_specification, m.delivery_destination,
              (m.item_id IS NOT NULL) AS has_specification
       FROM requirement_items ri
       JOIN units u ON u.unit_id = ri.unit_id
       LEFT JOIN resources r ON r.resource_id = ri.resource_id
       LEFT JOIN resource_classifications c
         ON c.classification_id = r.classification_id
       LEFT JOIN material_requirement_specs m ON m.item_id = ri.item_id
       WHERE ri.requirement_id = ?
       ORDER BY ri.line_no`,
      [requirementId]
    );

    res.render('requirement-edit', {
      requirement: {
        ...requirement
      },
      projects: projects.map(p => ({
        ...p,
        selected: Number(p.project_id) ===
          Number(requirement.project_id)
      })),
      categories: categories.map(c => ({
        ...c,
        selected: Number(c.category_id) ===
          Number(requirement.category_id)
      })),
      classifications: classifications.map(c => ({
        ...c,
        inactive: Number(c.is_active) !== 1
      })),
      items: items.map(item => ({
        ...item,
        is_legacy: item.resource_id === null,
        resource_active: Number(item.resource_active) === 1,
        classification_active: Number(item.classification_active) === 1,
        unit_change_confirmed: false,
        classifications: classifications
          .filter(c => Number(c.category_id) === Number(requirement.category_id) ||
          Number(c.classification_id) === Number(item.classification_id))
          .map(c => ({
          ...c,
          selected: Number(c.classification_id) ===
            Number(item.classification_id),
          inactive: Number(c.is_active) !== 1
          }))
      })),
      statuses: (requirement.header_locked
        ? ['READY']
        : ['DRAFT', 'READY', 'CANCELLED']).map(status => ({
        value: status,
        selected: requirement.status === status
      }))
    });

  } catch (error) {
    console.error('Requirement edit error:',
      error.code || error.message);

    res.status(500).send(
      'Could not load requirement edit form.'
    );
  }
});

app.post('/requirements/:id/update', async (req, res) => {
  const companyId = req.contractor.companyId;
  const requirementId = Number(req.params.id);

  const fail = (message, status = 400) => {
    const error = new Error(message);
    error.status = status;
    return error;
  };

  const asArray = (name) => {
    const value = req.body[name] ?? req.body[`${name}[]`];
    if (value === undefined) return [];
    return Array.isArray(value) ? value : [value];
  };
  const text = value => typeof value === 'string' ? value.trim() : '';
  const optionalId = value => {
    const raw = text(value);
    if (!raw) return null;
    const id = Number(raw);
    return Number.isSafeInteger(id) && id > 0 ? id : NaN;
  };
  const normalizeQuantity = value => {
    const [whole, fraction = ''] = String(value).split('.');
    return `${whole.replace(/^0+(?=\d)/, '')}.${fraction.replace(/0+$/, '')}`;
  };

  let connection;

  try {
    if (!Number.isSafeInteger(requirementId) ||
        requirementId < 1) {
      throw fail('Invalid requirement ID.');
    }

    const projectId = Number(req.body.project_id);
    const categoryId = Number(req.body.category_id);
    const title = String(req.body.title || '').trim();
    const status = req.body.status;
    const neededBy = String(req.body.needed_by || '').trim();

    if (!Number.isSafeInteger(projectId) || projectId < 1 ||
        !Number.isSafeInteger(categoryId) || categoryId < 1) {
      throw fail('Invalid project or category.');
    }

    if (!title || title.length > 255) {
      throw fail('Requirement title must contain 1–255 characters.');
    }

    if (!['DRAFT', 'READY', 'CANCELLED'].includes(status)) {
      throw fail('Invalid requirement status.');
    }

    if (neededBy) {
      const date = new Date(`${neededBy}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(neededBy) ||
          Number.isNaN(date.getTime()) ||
          date.toISOString().slice(0, 10) !== neededBy) {
        throw fail('Invalid required date.');
      }
    }

    const itemIds = asArray('item_id');
    const descriptions = asArray('item_description');
    const quantities = asArray('required_qty');
    const classificationIds = asArray('classification_id');
    const resourceIds = asArray('resource_id');
    const unitConfirmations = asArray('unit_change_confirmed');
    const specifications = asArray('material_specification');
    const destinations = asArray('delivery_destination');

    if (descriptions.length < 1 || descriptions.length > 30 ||
        itemIds.length !== descriptions.length ||
        quantities.length !== descriptions.length ||
        classificationIds.length !== descriptions.length ||
        resourceIds.length !== descriptions.length ||
        (specifications.length &&
         specifications.length !== descriptions.length) ||
        (destinations.length && destinations.length !== descriptions.length)) {
      throw fail('A requirement must contain 1–30 complete items.');
    }

    const items = descriptions.map((description, index) => {
      const itemId = optionalId(itemIds[index]);
      const classificationId = optionalId(classificationIds[index]);
      const resourceId = optionalId(resourceIds[index]);
      const itemDescription = typeof description === 'string'
        ? description
        : '';
      const quantity = text(quantities[index]);
      const specification = specifications.length
        ? (typeof specifications[index] === 'string'
          ? specifications[index] : '')
        : null;
      const destination = destinations.length
        ? (typeof destinations[index] === 'string'
          ? destinations[index] : '')
        : null;

      if (Number.isNaN(itemId)) {
        throw fail(`Invalid item ID at line ${index + 1}.`);
      }

      if (Number.isNaN(classificationId) || Number.isNaN(resourceId)) {
        throw fail(`Invalid Resource Master selection at line ${index + 1}.`);
      }

      if ((!itemDescription.trim() && itemId !== null) ||
          itemDescription.length > 500) {
        throw fail(`Invalid description at line ${index + 1}.`);
      }

      if (!/^-?(?:0|[1-9]\d{0,10})(?:\.\d{1,3})?$/.test(quantity)) {
        throw fail(
          `${REQUIRED_QUANTITY_ERROR} (line ${index + 1})`
        );
      }

      if (specification !== null &&
          Buffer.byteLength(specification, 'utf8') > 65535) {
        throw fail(`Specification is too long at line ${index + 1}.`);
      }

      if (destination !== null && destination.length > 500) {
        throw fail(`Delivery destination is too long at line ${index + 1}.`);
      }

      if ((resourceId === null) !== (classificationId === null)) {
        throw fail(`Select both a classification and Resource Master item at line ${index + 1}.`);
      }

      return {
        itemId,
        lineNo: index + 1,
        itemDescription,
        quantity,
        classificationId,
        resourceId,
        unitChangeConfirmed: text(unitConfirmations[index]) === 'yes',
        specification,
        destination
      };
    });

    const submittedIds = items
      .filter(item => item.itemId !== null)
      .map(item => item.itemId);

    if (new Set(submittedIds).size !== submittedIds.length) {
      throw fail('Duplicate item IDs are not allowed.');
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    const [existingRequirements] = await connection.execute(
      `SELECT r.requirement_id, r.project_id, r.category_id, r.title,
              DATE_FORMAT(r.needed_by, '%Y-%m-%d') AS needed_by
       FROM requirements r
       JOIN projects p ON r.project_id = p.project_id
       WHERE r.requirement_id = ?
         AND p.company_id = ?
       FOR UPDATE`,
      [requirementId, companyId]
    );

    if (existingRequirements.length === 0) {
      throw fail('Requirement not found.', 404);
    }
    const existingRequirement = existingRequirements[0];
    const [linkedRfqs] = await connection.execute(
      `SELECT rfq_id, status
       FROM rfqs
       WHERE requirement_id = ?
       ORDER BY rfq_id
       FOR UPDATE`,
      [requirementId]
    );
    if (!canSetRequirementStatus(
      status,
      linkedRfqs.map(rfq => rfq.status)
    )) {
      throw fail(
        'A requirement linked to a sent, closed, or awarded RFQ cannot be changed to DRAFT or CANCELLED.',
        409
      );
    }
    if (!canUpdateRequirementHeader(
      linkedRfqs.map(rfq => rfq.status),
      existingRequirement,
      { title, needed_by: neededBy || null }
    )) {
      throw fail(
        'Requirement title and Needed By cannot be changed while a linked RFQ is SENT, CLOSED, or AWARDED.',
        409
      );
    }
    const hasDownstreamRfq = linkedRfqs.length > 0;

    const [projects] = await connection.execute(
      `SELECT project_id
       FROM projects
       WHERE project_id = ? AND company_id = ?
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = projects.project_id
             AND pa.membership_id = ?
             AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
             AND assigned_role.scope = 'PROJECT'
         )`,
      [projectId, companyId, req.contractor.membershipId]
    );

    if (projects.length === 0) {
      throw fail('Project does not belong to this company.');
    }

    const [categories] = await connection.execute(
      `SELECT category_id
       FROM resource_categories
       WHERE category_id = ?`,
      [categoryId]
    );

    if (categories.length === 0) {
      throw fail('Resource category not found.');
    }

    const [existingItems] = await connection.execute(
      `SELECT ri.item_id, ri.line_no, ri.resource_id, ri.unit_id,
              ri.item_description,
              CAST(ri.required_qty AS CHAR) AS required_qty,
              m.material_specification, m.delivery_destination,
              (m.item_id IS NOT NULL) AS has_specification
       FROM requirement_items ri
       LEFT JOIN material_requirement_specs m ON m.item_id = ri.item_id
       WHERE ri.requirement_id = ?
       FOR UPDATE`,
      [requirementId]
    );

    const existingById = new Map(
      existingItems.map(row => [Number(row.item_id), row])
    );

    for (const itemId of submittedIds) {
      if (!existingById.has(itemId)) {
        throw fail('An item does not belong to this requirement.');
      }
    }

    for (const item of items) {
      if (isValidRequiredQuantity(item.quantity)) continue;
      const existing = item.itemId === null
        ? null
        : existingById.get(item.itemId);
      if (!existing ||
          normalizeQuantity(existing.required_qty) !==
            normalizeQuantity(item.quantity)) {
        throw fail(
          `${REQUIRED_QUANTITY_ERROR} (line ${item.lineNo})`
        );
      }
    }

    if (hasDownstreamRfq &&
        (Number(existingRequirement.project_id) !== projectId ||
         Number(existingRequirement.category_id) !== categoryId)) {
      throw fail('Project or category cannot be changed after an RFQ has been created.');
    }

    for (const item of items) {
      const existing = item.itemId === null
        ? null
        : existingById.get(item.itemId);

      if (item.resourceId === null) {
        if (!existing) {
          throw fail(`Select an active Resource Master item for new line ${item.lineNo}.`);
        }
        if (existing.resource_id !== null) {
          throw fail(`Keep or replace the linked Resource Master item on line ${item.lineNo}.`);
        }
        item.unitId = Number(existing.unit_id);
      } else {
        const [resources] = await connection.execute(
          `SELECT r.resource_id, r.resource_name, r.unit_id,
                  r.classification_id, r.is_active AS resource_active,
                  c.category_id, c.is_active AS classification_active
           FROM resources r
           JOIN resource_classifications c
             ON c.classification_id = r.classification_id
            AND c.company_id = r.company_id
           WHERE r.resource_id = ? AND r.company_id = ?
           FOR UPDATE`,
          [item.resourceId, companyId]
        );
        const resource = resources[0];
        const unchanged = existing &&
          Number(existing.resource_id) === item.resourceId;

        if (!resource ||
            Number(resource.classification_id) !== item.classificationId ||
            Number(resource.category_id) !== categoryId) {
          throw fail(`Resource Master selection is incompatible with the requirement category on line ${item.lineNo}.`);
        }

        if (!unchanged &&
            (Number(resource.resource_active) !== 1 ||
             Number(resource.classification_active) !== 1)) {
          throw fail(`New selections must use an active resource and classification (line ${item.lineNo}).`);
        }

        item.unitId = Number(resource.unit_id);
        if (existing && Number(existing.unit_id) !== item.unitId &&
            !item.unitChangeConfirmed) {
          throw fail(
            `Review the unit change on line ${item.lineNo} and confirm it explicitly. No quantity conversion is performed.`
          );
        }

        if (item.itemId === null && !item.itemDescription) {
          item.itemDescription = resource.resource_name;
        }
      }
    }

    if (hasDownstreamRfq) {
      if (items.length !== existingItems.length ||
          items.some(item => item.itemId === null)) {
        throw fail('Requirement items cannot be added or removed after an RFQ has been created.');
      }
      for (const item of items) {
        const existing = existingById.get(item.itemId);
        const sameSpecs = (item.specification === null ||
          item.specification === String(existing.material_specification || '')) &&
          (item.destination === null ||
          item.destination === String(existing.delivery_destination || ''));
        if (Number(existing.line_no) !== item.lineNo ||
            existing.item_description !== item.itemDescription ||
            normalizeQuantity(existing.required_qty) !== normalizeQuantity(item.quantity) ||
            Number(existing.unit_id) !== item.unitId ||
            Number(existing.resource_id || 0) !== Number(item.resourceId || 0) ||
            !sameSpecs) {
          throw fail('Requirement items cannot be changed after an RFQ has been created.');
        }
      }
    }

    // Update the requirement header.
    await connection.execute(
      `UPDATE requirements
       SET project_id = ?,
           category_id = ?,
           title = ?,
           needed_by = ?,
           status = ?
       WHERE requirement_id = ?`,
      [
        projectId,
        categoryId,
        title,
        neededBy || null,
        status,
        requirementId
      ]
    );

    const submittedIdSet = new Set(submittedIds);
    for (const existingId of existingById.keys()) {
      if (!submittedIdSet.has(existingId)) {
        await connection.execute(
          `DELETE FROM requirement_items
           WHERE item_id = ? AND requirement_id = ?`,
          [existingId, requirementId]
        );
      }
    }

    await connection.execute(
      `UPDATE requirement_items
       SET line_no = line_no + 1000
       WHERE requirement_id = ?`,
      [requirementId]
    );

    for (const item of items) {
      let savedItemId = item.itemId;
      if (item.itemId !== null) {
        await connection.execute(
          `UPDATE requirement_items
           SET line_no = ?, resource_id = ?,
               item_description = ?,
               required_qty = ?,
               unit_id = ?
           WHERE item_id = ? AND requirement_id = ?`,
          [
            item.lineNo,
            item.resourceId,
            item.itemDescription,
            item.quantity,
            item.unitId,
            item.itemId,
            requirementId
          ]
        );
      } else {
        const [insertedItem] = await connection.execute(
          `INSERT INTO requirement_items
             (requirement_id, line_no, resource_id,
              item_description, required_qty, unit_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            requirementId,
            item.lineNo,
            item.resourceId,
            item.itemDescription,
            item.quantity,
            item.unitId
          ]
        );
        savedItemId = insertedItem.insertId;
      }

      const existing = item.itemId === null
        ? null
        : existingById.get(item.itemId);
      const previousSpecification = existing
        ? existing.material_specification
        : null;
      const previousDestination = existing
        ? existing.delivery_destination
        : null;
      const specification = item.specification === null
        ? previousSpecification
        : item.specification === '' && previousSpecification === null
          ? null
          : item.specification;
      const destination = item.destination === null
        ? previousDestination
        : item.destination === '' && previousDestination === null
          ? null
          : item.destination;
      if (specification || destination ||
          (existing && Number(existing.has_specification) === 1)) {
        await connection.execute(
          `INSERT INTO material_requirement_specs
           (item_id, material_specification, delivery_destination)
           VALUES (?, ?, ?)
           ON DUPLICATE KEY UPDATE
             material_specification = VALUES(material_specification),
             delivery_destination = VALUES(delivery_destination)`,
          [savedItemId, specification, destination]
        );
      }
    }

    await connection.commit();

    return res.redirect(303, `/requirements/${requirementId}`);

  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Rollback error:', rollbackError);
      }
    }

    console.error('Requirement update error:', error);

    return res.status(error.status || 500).send(
      error.status
        ? error.message
        : 'Could not update procurement requirement.'
    );

  } finally {
    if (connection) {
      connection.release();
    }
  }
});


app.post('/requirements/:id/delete', async (req, res) => {
  const requirementId = Number(req.params.id);
  const companyId = req.contractor.companyId;

  if (!Number.isSafeInteger(requirementId) || requirementId < 1) {
    return res.status(400).send('Invalid requirement ID.');
  }

  let connection;

  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    // Verify requirement ownership.
    const [requirements] = await connection.execute(
      `SELECT r.requirement_id
       FROM requirements r
       JOIN projects p ON r.project_id = p.project_id
       WHERE r.requirement_id = ?
         AND p.company_id = ?
       FOR UPDATE`,
      [requirementId, companyId]
    );

    if (requirements.length === 0) {
      await connection.rollback();
      return res.status(404).send('Requirement not found.');
    }

    const [linkedRfqs] = await connection.execute(
      `SELECT rfq_id, status
       FROM rfqs
       WHERE requirement_id = ?
       ORDER BY rfq_id
       FOR UPDATE`,
      [requirementId]
    );
    if (linkedRfqs.length > 0) {
      await connection.rollback();
      const hasIssuedRfq = linkedRfqs.some(rfq =>
        ['SENT', 'CLOSED', 'AWARDED'].includes(rfq.status)
      );
      return res.status(409).send(
        hasIssuedRfq
          ? 'A requirement linked to a sent, closed, or awarded RFQ cannot be deleted.'
          : 'A requirement linked to an RFQ cannot be deleted.'
      );
    }

    // Delete requirement and its associated items.
    // Related items are removed by ON DELETE CASCADE.
    await connection.execute(
      `DELETE FROM requirements
       WHERE requirement_id = ?`,
      [requirementId]
    );

    await connection.commit();

    return res.redirect(303, '/requirements');

  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Rollback error:', rollbackError);
      }
    }

    console.error(
      'Requirement delete error:',
      error.code || error.message
    );

    if (error.code === 'ER_ROW_IS_REFERENCED_2') {
      return res.status(409).send(
        'This requirement is referenced by other records.'
      );
    }

    return res.status(500).send(
      'Could not delete procurement requirement.'
    );

  } finally {
    if (connection) {
      connection.release();
    }
  }
});

const toIdArray = (value) => {
  const arr = value === undefined ? [] : (Array.isArray(value) ? value : [value]);
  return [...new Set(arr.map(Number).filter(id => Number.isSafeInteger(id) && id >= 1))];
};

// --- DRAFT RFQs ---

app.get('/rfqs', async (req, res) => {
  try {
    const [rfqs] = await db.execute(
      `SELECT r.rfq_id, r.title,
              DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
              r.status, req.title AS requirement_title
       FROM rfqs r
       JOIN requirements req ON r.requirement_id = req.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       WHERE r.company_id = ? AND p.status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = p.project_id
             AND pa.membership_id = ?
             AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
             AND assigned_role.scope = 'PROJECT'
         )
       ORDER BY r.rfq_id DESC`,
      [req.contractor.companyId, req.contractor.membershipId]
    );
    res.render('rfqs', {
      rfqs: rfqs.map(row => ({
        ...row,
        is_draft: row.status === 'DRAFT',
        is_sent: row.status === 'SENT',
        status_class: rfqStatusBadgeClass(row.status)
      }))
    });
  } catch (err) {
    console.error('RFQ list error:', err.code || err.message);
    res.status(500).send('Could not load RFQs.');
  }
});

app.get('/rfqs/new', async (req, res) => {
  try {
    const [requirements] = await db.execute(
      `SELECT req.requirement_id, req.title, p.project_name
       FROM requirements req
       JOIN projects p ON req.project_id = p.project_id
       WHERE p.company_id = ? AND p.status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = p.project_id
             AND pa.membership_id = ?
             AND assigned_role.role_code = 'PROCUREMENT_OFFICER'
             AND assigned_role.scope = 'PROJECT'
         )
       ORDER BY req.requirement_id DESC`,
      [req.contractor.companyId, req.contractor.membershipId]
    );
    const [providers] = await db.execute(
      `SELECT provider_id, provider_name
       FROM providers
       WHERE company_id = ?
       ORDER BY provider_name`,
      [req.contractor.companyId]
    );
    res.render('rfq-new', {
      requirements: requirements.map(r => ({ ...r })),
      providers: providers.map(p => ({ ...p }))
    });
  } catch (err) {
    console.error('New RFQ form error:', err.code || err.message);
    res.status(500).send('Could not load RFQ form.');
  }
});

app.post('/rfqs', async (req, res) => {
  const companyId = req.contractor.companyId;
  const requirementId = Number(req.body.requirement_id);
  const title = String(req.body.title || '').trim();
  const deadline = String(req.body.response_deadline || '').trim();
  const providerIds = toIdArray(req.body.provider_ids);

  if (!Number.isSafeInteger(requirementId) || requirementId < 1 || !title || title.length > 255 || !isValidCalendarDate(deadline)) {
    return res.status(400).send('Invalid RFQ input.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [reqs] = await connection.execute(
      `SELECT req.requirement_id
       FROM requirements req
       JOIN projects p ON req.project_id = p.project_id
       WHERE req.requirement_id = ? AND p.company_id = ?`,
      [requirementId, companyId]
    );
    if (reqs.length === 0) {
      await connection.rollback();
      return res.status(400).send('Invalid requirement.');
    }

    const [rfqResult] = await connection.execute(
      `INSERT INTO rfqs (company_id, requirement_id, title, response_deadline, status)
       VALUES (?, ?, ?, ?, 'DRAFT')`,
      [companyId, requirementId, title, deadline]
    );
    const rfqId = rfqResult.insertId;

    for (const providerId of providerIds) {
      const [provs] = await connection.execute(
        `SELECT provider_id FROM providers WHERE provider_id = ? AND company_id = ?`,
        [providerId, companyId]
      );
      if (provs.length === 0) {
        await connection.rollback();
        return res.status(400).send('Invalid supplier selected.');
      }
      await connection.execute(
        `INSERT INTO rfq_invitations (rfq_id, provider_id) VALUES (?, ?)`,
        [rfqId, providerId]
      );
    }

    await connection.commit();
    return res.redirect(303, `/rfqs/${rfqId}`);
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Create RFQ error:', err.code || err.message);
    return res.status(500).send('Could not create draft RFQ.');
  } finally {
    if (connection) connection.release();
  }
});

app.get('/rfqs/:id', async (req, res) => {
  const rfqId = Number(req.params.id);
  if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
    return res.status(400).send('Invalid RFQ ID.');
  }
  try {
    const [rfqs] = await db.execute(
      `SELECT r.rfq_id, r.requirement_id, r.title,
              DATE_FORMAT(r.response_deadline, '%Y-%m-%d') AS response_deadline,
              r.status, req.title AS requirement_title, p.project_name
       FROM rfqs r
       JOIN requirements req ON r.requirement_id = req.requirement_id
       JOIN projects p ON req.project_id = p.project_id
       WHERE r.rfq_id = ? AND r.company_id = ?`,
      [rfqId, req.contractor.companyId]
    );
    if (rfqs.length === 0) return res.status(404).send('RFQ not found.');

    const [items] = await db.execute(
      `SELECT ri.line_no, ri.item_description, ri.required_qty, u.unit_code
       FROM requirement_items ri
       JOIN units u ON ri.unit_id = u.unit_id
       WHERE ri.requirement_id = ?
       ORDER BY ri.line_no`,
      [rfqs[0].requirement_id]
    );

    const [invitations] = await db.execute(
      `SELECT inv.invitation_id, pr.provider_name
       FROM rfq_invitations inv
       JOIN providers pr ON inv.provider_id = pr.provider_id
       WHERE inv.rfq_id = ?
       ORDER BY inv.invitation_id`,
      [rfqId]
    );

    res.render('rfq-detail', {
      rfq: {
        ...rfqs[0],
        can_view_requirement: true,
        ...rfqDetailStatusFlags(rfqs[0].status),
        can_compare: Boolean(COMPARABLE_RFQ_STATUSES[rfqs[0].status]),
        status_class: rfqStatusBadgeClass(rfqs[0].status)
      },
      items: items.map(i => ({ ...i })),
      invitations: invitations.map(inv => ({ ...inv }))
    });
  } catch (err) {
    console.error('RFQ detail error:', err.code || err.message);
    res.status(500).send('Could not load RFQ detail.');
  }
});

app.get('/rfqs/:id/comparison', async (req, res) => {
  const rfqId = positiveRouteId(req.params.id);
  if (!rfqId) {
    return res.status(400).send('Invalid RFQ ID.');
  }
  try {
    const comparison = await readRfqComparison(db, {
      rfqId,
      companyId: req.contractor.companyId
    });
    if (!comparison) return res.status(404).send('RFQ not found.');
    if (!comparison.supportedStatus) {
      return res.status(409).send(
        'Only SENT, CLOSED, or AWARDED RFQs can be compared.'
      );
    }
    const assignedProjectManager = await contractorAuth.hasProjectRole(
      req.contractor,
      comparison.rfq.project_id,
      PROJECT_ROLE_CODES.PROJECT_MANAGER
    );
    const canAward = comparison.rfq.status === 'CLOSED' &&
      assignedProjectManager;
    const award = comparison.rfq.status === 'AWARDED'
      ? await readRfqAward(db, {
        rfqId,
        companyId: req.contractor.companyId
      })
      : null;
    const evaluation = award
      ? await readEngagementEvaluation(db, {
        engagementId: award.engagement_id,
        companyId: req.contractor.companyId
      })
      : null;
    const canEvaluate = Boolean(
      award && !evaluation && assignedProjectManager
    );
    const awardedQuotationId = award ? String(award.quotation_id) : null;
    const quotationSummaries = comparison.quotations.map(quotation => ({
      ...quotation,
      isAwarded: awardedQuotationId !== null &&
        quotation.quotationId === awardedQuotationId
    }));
    const awardQuotationIncluded = Boolean(
      awardedQuotationId &&
      quotationSummaries.some(
        quotation => quotation.isAwarded
      )
    );
    const awardCandidates = comparison.quotations
      .filter(quotation =>
        quotation.coverageLabel === 'Complete item coverage' &&
        quotation.quantityLabel === 'Required quantities met' &&
        [...quotation.offersByItem.values()].every(
          offer => offer.quantityStatus === 'EXACT'
        )
      )
      .map(quotation => ({
        quotationId: quotation.quotationId,
        supplierName: quotation.supplierName,
        actualTotalTwd: quotation.actualTotalTwd,
        displayTotalTwd: quotation.displayTotalTwd,
        hasDeliveryDelay: [...quotation.offersByItem.values()].some(
          offer => offer.deliveryStatus === 'LATE'
        )
      }));
    return res.render('rfq-comparison', {
      comparison,
      quotationSummaries,
      awardQuotationIncluded,
      returnToRfq: res.locals.contractorIsProcurementOfficer,
      canAward,
      canEvaluate,
      award,
      evaluation,
      awardRecordMissing: comparison.rfq.status === 'AWARDED' && !award,
      awardCandidates
    });
  } catch (error) {
    console.error('RFQ comparison error:', error.code || error.name);
    return res.status(500).send('Could not load RFQ comparison.');
  }
});

app.get(
  '/engagements/:engagementId/evaluation/new',
  contractorAuth.requireContractor,
  async (req, res) => {
    const engagementId = positiveRouteId(req.params.engagementId);
    if (!engagementId) {
      return res.status(400).send('Invalid engagement ID.');
    }

    try {
      const engagement = await getEvaluationContext(db, {
        engagementId,
        contractor: req.contractor
      });
      const existing = await readEngagementEvaluation(db, {
        engagementId,
        companyId: req.contractor.companyId
      });
      if (existing) {
        return res.redirect(303, `/rfqs/${engagement.rfq_id}/comparison`);
      }
      return res.render('evaluation-new', { engagement });
    } catch (error) {
      if (error instanceof EvaluationLifecycleError) {
        return res.status(error.status).send(error.message);
      }
      console.error('Evaluation form error:', error.code || error.name);
      return res.status(500).send('Could not load the evaluation form.');
    }
  }
);

app.post(
  '/engagements/:engagementId/evaluation',
  contractorAuth.requireContractor,
  async (req, res) => {
    const engagementId = positiveRouteId(req.params.engagementId);
    if (!engagementId) {
      return res.status(400).send('Invalid engagement ID.');
    }

    try {
      const body = req.body || {};
      const evaluation = await createProcurementInteractionEvaluation(db, {
        engagementId,
        contractor: req.contractor,
        evaluationType: body.evaluation_type,
        scores: [
          {
            criterionCode: 'RESPONSIVENESS',
            score: body.RESPONSIVENESS
          },
          {
            criterionCode: 'QUOTATION_QUALITY',
            score: body.QUOTATION_QUALITY
          },
          {
            criterionCode: 'COMMUNICATION',
            score: body.COMMUNICATION
          }
        ],
        comments: body.comments
      });
      return res.redirect(
        303, `/rfqs/${evaluation.rfqId}/comparison`
      );
    } catch (error) {
      if (error instanceof EvaluationLifecycleError) {
        return res.status(error.status).send(error.message);
      }
      console.error('Evaluation submission error:', error.code || error.name);
      return res.status(500).send('Could not save the evaluation.');
    }
  }
);

app.post('/rfqs/:id/award', async (req, res) => {
  const rfqId = positiveRouteId(req.params.id);
  const quotationId = positiveRouteId(req.body.quotation_id);
  if (!rfqId || !quotationId) {
    return res.status(400).send('Invalid RFQ or quotation ID.');
  }
  try {
    await awardQuotation(db, {
      rfqId,
      quotationId,
      contractor: req.contractor,
      confirmAward: req.body.confirm_award === 'yes'
    });
    return res.redirect(303, `/rfqs/${rfqId}/comparison`);
  } catch (error) {
    if (error instanceof AwardLifecycleError) {
      return res.status(error.status).send(error.message);
    }
    console.error('Award supplier error:', error.code || error.name);
    return res.status(500).send('Could not record this supplier award.');
  }
});

app.post('/rfqs/:id/send', async (req, res) => {
  const rfqId = positiveRouteId(req.params.id);
  if (!rfqId) {
    return res.status(400).send('Invalid RFQ ID.');
  }
  try {
    await issueRfq(db, {
      rfqId,
      companyId: req.contractor.companyId
    });
    return res.redirect(303, `/rfqs/${rfqId}?issued=1`);
  } catch (error) {
    if (error instanceof RfqLifecycleError) {
      return res.status(error.status).send(error.message);
    }
    console.error('Issue RFQ error:', error.code || error.name);
    return res.status(500).send('Could not issue this RFQ.');
  }
});

app.post('/rfqs/:id/close', async (req, res) => {
  const rfqId = positiveRouteId(req.params.id);
  if (!rfqId) {
    return res.status(400).send('Invalid RFQ ID.');
  }
  try {
    await closeRfq(db, {
      rfqId,
      companyId: req.contractor.companyId
    });
    return res.redirect(303, `/rfqs/${rfqId}?closed=1`);
  } catch (error) {
    if (error instanceof RfqLifecycleError) {
      return res.status(error.status).send(error.message);
    }
    console.error('Close RFQ error:', error.code || error.name);
    return res.status(500).send('Could not close this RFQ.');
  }
});

app.get('/rfqs/:id/edit', async (req, res) => {
  const rfqId = Number(req.params.id);
  if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
    return res.status(400).send('Invalid RFQ ID.');
  }
  try {
    const [rfqs] = await db.execute(
      `SELECT rfq_id, title, DATE_FORMAT(response_deadline, '%Y-%m-%d') AS response_deadline, status
       FROM rfqs WHERE rfq_id = ? AND company_id = ?`,
      [rfqId, req.contractor.companyId]
    );
    if (rfqs.length === 0) return res.status(404).send('RFQ not found.');
    if (rfqs[0].status !== 'DRAFT') {
      return res.status(403).send('Issued RFQs cannot be edited.');
    }

    const [invited] = await db.execute(
      `SELECT provider_id FROM rfq_invitations WHERE rfq_id = ?`,
      [rfqId]
    );
    const invitedSet = new Set(invited.map(row => Number(row.provider_id)));

    const [providers] = await db.execute(
      `SELECT provider_id, provider_name FROM providers WHERE company_id = ? ORDER BY provider_name`,
      [req.contractor.companyId]
    );

    res.render('rfq-edit', {
      rfq: { ...rfqs[0] },
      providers: providers.map(p => ({ ...p, selected: invitedSet.has(Number(p.provider_id)) }))
    });
  } catch (err) {
    console.error('Edit RFQ error:', err.code || err.message);
    res.status(500).send('Could not load edit RFQ form.');
  }
});

app.post('/rfqs/:id/update', async (req, res) => {
  const rfqId = Number(req.params.id);
  const companyId = req.contractor.companyId;
  const title = String(req.body.title || '').trim();
  const deadline = String(req.body.response_deadline || '').trim();
  const providerIds = toIdArray(req.body.provider_ids);

  if (!Number.isSafeInteger(rfqId) || rfqId < 1 || !title || title.length > 255 || !isValidCalendarDate(deadline)) {
    return res.status(400).send('Invalid RFQ update input.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rfqs] = await connection.execute(
      `SELECT rfq_id, status FROM rfqs WHERE rfq_id = ? AND company_id = ? FOR UPDATE`,
      [rfqId, companyId]
    );
    if (rfqs.length === 0) {
      await connection.rollback();
      return res.status(404).send('RFQ not found.');
    }
    if (rfqs[0].status !== 'DRAFT') {
      await connection.rollback();
      return res.status(403).send('Issued RFQs cannot be edited.');
    }

    await connection.execute(
      `UPDATE rfqs SET title = ?, response_deadline = ? WHERE rfq_id = ? AND company_id = ?`,
      [title, deadline, rfqId, companyId]
    );

    const [existingInvs] = await connection.execute(
      `SELECT invitation_id, provider_id FROM rfq_invitations WHERE rfq_id = ?`,
      [rfqId]
    );
    const existingByProvider = new Map(
      existingInvs.map(row => [Number(row.provider_id), Number(row.invitation_id)])
    );
    const nextProviderSet = new Set(providerIds);

    for (const providerId of providerIds) {
      const [provs] = await connection.execute(
        `SELECT provider_id FROM providers WHERE provider_id = ? AND company_id = ?`,
        [providerId, companyId]
      );
      if (provs.length === 0) {
        await connection.rollback();
        return res.status(400).send('Invalid supplier selected.');
      }
      if (!existingByProvider.has(providerId)) {
        await connection.execute(
          `INSERT INTO rfq_invitations (rfq_id, provider_id) VALUES (?, ?)`,
          [rfqId, providerId]
        );
      }
    }

    for (const [oldProviderId, invitationId] of existingByProvider.entries()) {
      if (!nextProviderSet.has(oldProviderId)) {
        await connection.execute(
          `DELETE FROM rfq_invitations WHERE invitation_id = ? AND rfq_id = ?`,
          [invitationId, rfqId]
        );
      }
    }

    await connection.commit();
    return res.redirect(303, `/rfqs/${rfqId}`);
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Update RFQ error:', err.code || err.message);
    return res.status(500).send('Could not update draft RFQ.');
  } finally {
    if (connection) connection.release();
  }
});

app.post('/rfqs/:id/delete', async (req, res) => {
  const rfqId = Number(req.params.id);
  if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
    return res.status(400).send('Invalid RFQ ID.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rfqs] = await connection.execute(
      `SELECT rfq_id, status FROM rfqs WHERE rfq_id = ? AND company_id = ? FOR UPDATE`,
      [rfqId, req.contractor.companyId]
    );
    if (rfqs.length === 0) {
      await connection.rollback();
      return res.status(404).send('RFQ not found.');
    }
    if (rfqs[0].status !== 'DRAFT') {
      await connection.rollback();
      return res.status(403).send('Issued RFQs cannot be deleted.');
    }

    await connection.execute(
      `DELETE FROM rfqs WHERE rfq_id = ? AND company_id = ?`,
      [rfqId, req.contractor.companyId]
    );
    await connection.commit();
    return res.redirect(303, '/rfqs');
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Delete RFQ error:', err.code || err.message);
    return res.status(500).send('Could not delete draft RFQ.');
  } finally {
    if (connection) connection.release();
  }
});

// --- QUOTATIONS (MULTI-ITEM) ---

app.get('/quotations', async (req, res) => {
  try {
    const [quotations] = await db.execute(
      `SELECT q.quotation_id,
              q.offered_quantity,
              q.unit_price,
              q.status,
              q.verification_status,
              r.rfq_id,
              r.title AS rfq_title,
              r.status AS rfq_status,
              award.quotation_id AS awarded_quotation_id,
              pr.provider_name,
              COUNT(DISTINCT qi.quotation_item_id) AS item_count,
              COUNT(DISTINCT valid_item.item_id) AS valid_item_count,
              COUNT(DISTINCT required_item.item_id) AS required_item_count,
              EXISTS (
                SELECT 1
                FROM project_assignments pm_assignment
                JOIN company_memberships pm_membership
                  ON pm_membership.membership_id = pm_assignment.membership_id
                 AND pm_membership.company_id = p.company_id
                JOIN roles pm_role ON pm_role.role_id = pm_assignment.role_id
                WHERE pm_assignment.project_id = p.project_id
                  AND pm_assignment.membership_id = ?
                  AND pm_membership.user_id = ?
                  AND pm_membership.status = 'ACTIVE'
                  AND pm_role.role_code = ?
                  AND pm_role.scope = 'PROJECT'
              ) AS can_verify,
              (SELECT SUM(ROUND(item_total.offered_quantity * item_total.unit_price_twd, 2))
               FROM quotation_items item_total
               WHERE item_total.quotation_id = q.quotation_id) AS calculated_item_total
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       JOIN requirements req ON req.requirement_id = r.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       JOIN providers pr ON inv.provider_id = pr.provider_id
       LEFT JOIN engagements award
         ON award.rfq_id = r.rfq_id AND award.status = 'ACTIVE'
       LEFT JOIN quotation_items qi ON qi.quotation_id = q.quotation_id
       LEFT JOIN requirement_items valid_item
         ON valid_item.item_id = qi.requirement_item_id
        AND valid_item.requirement_id = req.requirement_id
       LEFT JOIN requirement_items required_item
         ON required_item.requirement_id = req.requirement_id
       WHERE r.company_id = ? AND p.status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM project_assignments pa
           JOIN company_memberships assigned_membership
             ON assigned_membership.membership_id = pa.membership_id
            AND assigned_membership.company_id = p.company_id
           JOIN roles assigned_role ON assigned_role.role_id = pa.role_id
           WHERE pa.project_id = p.project_id
             AND pa.membership_id = ?
             AND assigned_membership.user_id = ?
             AND assigned_membership.status = 'ACTIVE'
             AND assigned_role.role_code IN (?, ?)
             AND assigned_role.scope = 'PROJECT'
         )
       GROUP BY q.quotation_id, q.offered_quantity,
                q.unit_price, q.status, q.verification_status,
                r.rfq_id, r.title, r.status, award.quotation_id,
                pr.provider_name,
                req.requirement_id,
                p.project_id
       ORDER BY q.quotation_id DESC`,
      [
        req.contractor.membershipId,
        req.contractor.userId,
        PROJECT_ROLE_CODES.PROJECT_MANAGER,
        req.contractor.companyId,
        req.contractor.membershipId,
        req.contractor.userId,
        PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
        PROJECT_ROLE_CODES.PROJECT_MANAGER
      ]
    );

    const mappedQuotations = quotations.map(row => {
      const rawTotalTwd = Number(row.item_count) > 0
        ? row.calculated_item_total
        : calculateLegacyHeaderTotal(
          row.offered_quantity || 0,
          row.unit_price || 0
        );
      return {
        ...row,
        ...quotationAwardResult(
          row.quotation_id,
          row.awarded_quotation_id,
          row.rfq_status
        ),
        is_draft: row.status === 'DRAFT',
        is_pending_pm: row.status === 'SUBMITTED' &&
          row.verification_status === 'PENDING_PM',
        can_verify: Number(row.can_verify) === 1 &&
          row.status === 'SUBMITTED' &&
          row.verification_status === 'PENDING_PM',
        coverage_label: ({
          NO_LINE_ITEMS: 'No line items (legacy/incomplete)',
          INVALID: 'Invalid item references',
          COMPLETE: 'Complete coverage (not an award decision)',
          PARTIAL: 'Partial offer'
        })[classifyCoverage(
          Number(row.item_count),
          Number(row.valid_item_count),
          Number(row.required_item_count)
        )],
        display_total_twd: formatComparisonMoney(rawTotalTwd) ||
          (Number(row.item_count) > 0
            ? 'Invalid amount'
            : 'Invalid historical amount'),
        status_badge_class: ({
          DRAFT: 'bg-secondary',
          SUBMITTED: 'bg-primary'
        })[row.status] || 'bg-secondary',
        verification_badge_class: ({
          UNVERIFIED: 'bg-secondary',
          PENDING_PM: 'bg-warning text-dark',
          VERIFIED: 'bg-success',
          REJECTED: 'bg-danger'
        })[row.verification_status] || 'bg-secondary'
      };
    });

    const quotationGroups = [];
    const groupsByRfqId = new Map();
    for (const quotation of mappedQuotations) {
      const rfqId = String(quotation.rfq_id);
      let group = groupsByRfqId.get(rfqId);
      if (!group) {
        group = {
          rfq_id: quotation.rfq_id,
          rfq_title: quotation.rfq_title,
          show_comparison_link: Boolean(
            COMPARABLE_RFQ_STATUSES[quotation.rfq_status]
          ),
          quotations: []
        };
        groupsByRfqId.set(rfqId, group);
        quotationGroups.push(group);
      }
      group.quotations.push(quotation);
    }

    res.render('quotations', {
      quotationGroups
    });
  } catch (err) {
    console.error('Quotations list error:', err.code || err.message);
    res.status(500).send('Could not load quotations.');
  }
});

app.get('/quotations/new', (req, res) => {
  return res.status(403).send(
    'Contractor quotation changes are disabled until record ownership is verifiable.'
  );
});

app.post('/quotations', (req, res) => {
  return res.status(403).send(
    'Contractor quotation changes are disabled until record ownership is verifiable.'
  );
});

app.get('/quotations/:id/edit', async (req, res) => {
  const quotationId = Number(req.params.id);
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    return res.status(400).send('Invalid quotation ID.');
  }
  try {
    const [rows] = await db.execute(
      `SELECT q.quotation_id, q.offered_quantity,
              q.unit_price, q.notes, q.status, q.verification_status,
              r.rfq_id, r.requirement_id, r.status AS rfq_status,
              r.title AS rfq_title, award.quotation_id AS awarded_quotation_id,
              pr.provider_name,
              p.project_id
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       JOIN requirements req ON req.requirement_id = r.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       JOIN providers pr ON inv.provider_id = pr.provider_id
       LEFT JOIN engagements award
         ON award.rfq_id = r.rfq_id AND award.status = 'ACTIVE'
       WHERE q.quotation_id = ? AND r.company_id = ?
         AND p.company_id = ? AND p.status = 'ACTIVE'`,
      [
        quotationId,
        req.contractor.companyId,
        req.contractor.companyId
      ]
    );
    if (rows.length === 0) return res.status(404).send('Quotation not found.');
    if (!await hasAnyProjectRole(
      db,
      req.contractor,
      rows[0].project_id,
      [
        PROJECT_ROLE_CODES.PROCUREMENT_OFFICER,
        PROJECT_ROLE_CODES.PROJECT_MANAGER
      ]
    )) {
      return res.status(403).send('Project access is not authorized.');
    }

    const [items] = await db.execute(
      `SELECT qi.quotation_item_id,
              ri.item_id AS requirement_item_id, ri.line_no, ri.item_description,
              ri.required_qty, u.unit_code,
              qi.offered_quantity, qi.unit_price_twd, qi.subtotal_twd,
              DATE_FORMAT(qi.proposed_delivery_date, '%Y-%m-%d') AS proposed_delivery_date,
              qi.item_note
       FROM requirement_items ri
       JOIN units u ON ri.unit_id = u.unit_id
       LEFT JOIN quotation_items qi
         ON qi.requirement_item_id = ri.item_id AND qi.quotation_id = ?
       WHERE ri.requirement_id = ?
       ORDER BY ri.line_no`,
      [quotationId, rows[0].requirement_id]
    );
    const hasLineItems = items.some(item =>
      item.quotation_item_id !== null
    );
    const storedLineItems = items.filter(item =>
      item.quotation_item_id !== null
    );
    const rawTotalTwd = hasLineItems
      ? calculateStoredQuotationTotal(storedLineItems) || 'Invalid amount'
      : calculateLegacyHeaderTotal(
        rows[0].offered_quantity || 0,
        rows[0].unit_price || 0
      ) || 'Invalid historical amount';

    res.render('quotation-edit', {
      quotation: {
        ...rows[0],
        ...quotationAwardResult(
          rows[0].quotation_id,
          rows[0].awarded_quotation_id,
          rows[0].rfq_status
        ),
        read_only: true,
        status_badge_class: ({
          DRAFT: 'bg-secondary',
          SUBMITTED: 'bg-primary'
        })[rows[0].status] || 'bg-secondary',
        verification_badge_class: ({
          UNVERIFIED: 'bg-secondary',
          PENDING_PM: 'bg-warning text-dark',
          VERIFIED: 'bg-success',
          REJECTED: 'bg-danger'
        })[rows[0].verification_status] || 'bg-secondary',
        total_amount_twd: rawTotalTwd,
        display_total_amount_twd:
          formatComparisonMoney(rawTotalTwd) || rawTotalTwd,
        is_legacy: !hasLineItems
      },
      lineItems: items.map(item => {
        const subtotalTwd = item.quotation_item_id === null
          ? ''
          : calculateStoredLineSubtotal(
            item.offered_quantity,
            item.unit_price_twd
          ) || 'Invalid amount';
        return {
          ...item,
          has_legacy_precision: typeof item.offered_quantity === 'string' &&
            /^\d+\.\d{3}$/.test(item.offered_quantity),
          subtotal_twd: subtotalTwd,
          display_unit_price_twd: item.quotation_item_id === null
            ? ''
            : formatComparisonMoney(item.unit_price_twd) || 'Invalid amount',
          display_subtotal_twd: subtotalTwd
            ? formatComparisonMoney(subtotalTwd) || 'Invalid amount'
            : ''
        };
      })
    });
  } catch (err) {
    console.error('Quotation view error:', err.code || err.message);
    res.status(500).send('Could not load quotation.');
  }
});

app.post('/quotations/:id/update', (req, res) => {
  return res.status(403).send(
    'Contractor quotation changes are disabled until record ownership is verifiable.'
  );
});

app.post('/quotations/:id/delete', (req, res) => {
  return res.status(403).send(
    'Contractor quotation changes are disabled until record ownership is verifiable.'
  );
});

app.post('/quotations/:id/submit', async (req, res) => {
  return res.status(403).send(
    'Supplier submission is not available in Contractor Workspace.'
  );
});

// PM verify or reject a submitted quotation
app.post('/quotations/:id/verify', async (req, res) => {
  const quotationId = Number(req.params.id);
  const decision = String(req.body.decision || '').trim().toUpperCase();
  const note = String(req.body.verified_note || '').trim();

  try {
    await verifyQuotation(db, {
      quotationId,
      contractor: req.contractor,
      decision,
      note
    });
    return res.redirect(303, '/quotations');
  } catch (err) {
    if (err instanceof QuotationLifecycleError) {
      return res.status(err.status).send(err.message);
    }
    console.error('Verify quotation error:', err.code || err.message);
    return res.status(500).send('Could not verify quotation.');
  }
});

app.post('/quotations/:id/reopen-draft', (req, res) => {
  return res.status(403).send(
    'Contractor quotation changes are disabled until record ownership is verifiable.'
  );
});

app.use('/resources', require('./routes/resources')(db));

app.listen(port, host, () => {
  console.log(`Server running at http://${host}:${port}`);
});