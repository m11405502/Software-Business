const { engine } = require('express-handlebars');
const express = require('express');
const db = require('./db');
const { createContractorAuth } = require('./contractor-auth');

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
  res.render('contractor-login', { landingPage: true });
});

app.post('/contractor/login', contractorAuth.login);
app.post('/contractor/logout', contractorAuth.logout);

app.get(
  '/contractor/dashboard',
  contractorAuth.requireContractor,
  async (req, res) => {
    try {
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
    if (!await contractorAuth.hasProjectAccess(
      req.contractor,
      quotations[0].project_id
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

    res.render('supplier-detail', {
      provider: { ...providers[0] },
      categories: categories.map(row => ({ ...row })),
      suppliedResources: Array.from(suppliedResourceMap.values()),
      contacts: contacts.map(row => ({ ...row }))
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
        needed_by: requirements[0].needed_by || 'Not specified'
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
         r.status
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
      requirement,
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
      statuses: ['DRAFT', 'READY', 'CANCELLED'].map(status => ({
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
      `SELECT r.requirement_id, r.project_id, r.category_id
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

    const [rfqs] = await connection.execute(
      'SELECT rfq_id FROM rfqs WHERE requirement_id = ? LIMIT 1',
      [requirementId]
    );
    const hasDownstreamRfq = rfqs.length > 0;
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

const isValidDateStr = (str) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(`${str}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === str;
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
      rfqs: rfqs.map(row => ({ ...row, is_draft: row.status === 'DRAFT' }))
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

  if (!Number.isSafeInteger(requirementId) || requirementId < 1 || !title || title.length > 255 || !isValidDateStr(deadline)) {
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
      rfq: { ...rfqs[0], is_draft: rfqs[0].status === 'DRAFT' },
      items: items.map(i => ({ ...i })),
      invitations: invitations.map(inv => ({ ...inv }))
    });
  } catch (err) {
    console.error('RFQ detail error:', err.code || err.message);
    res.status(500).send('Could not load RFQ detail.');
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

  if (!Number.isSafeInteger(rfqId) || rfqId < 1 || !title || title.length > 255 || !isValidDateStr(deadline)) {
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

app.post('/rfqs/:id/send', async (req, res) => {
  const rfqId = Number(req.params.id);
  const companyId = req.contractor.companyId;

  if (!Number.isSafeInteger(rfqId) || rfqId < 1) {
    return res.status(400).send('Invalid RFQ ID.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rfqs] = await connection.execute(
      `SELECT rfq_id, status
       FROM rfqs
       WHERE rfq_id = ? AND company_id = ?
       FOR UPDATE`,
      [rfqId, companyId]
    );

    if (rfqs.length === 0) {
      await connection.rollback();
      return res.status(404).send('RFQ not found.');
    }

    if (rfqs[0].status !== 'DRAFT') {
      await connection.rollback();
      return res.status(409).send('Only DRAFT RFQs can be sent.');
    }

    const [invitations] = await connection.execute(
      `SELECT invitation_id
       FROM rfq_invitations
       WHERE rfq_id = ?
       LIMIT 1`,
      [rfqId]
    );

    if (invitations.length === 0) {
      await connection.rollback();
      return res.status(400).send('Invite at least one supplier before sending an RFQ.');
    }

    await connection.execute(
      `UPDATE rfqs
       SET status = 'SENT'
       WHERE rfq_id = ? AND company_id = ? AND status = 'DRAFT'`,
      [rfqId, companyId]
    );

    await connection.commit();
    return res.redirect(303, `/rfqs/${rfqId}`);
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Send RFQ error:', err.code || err.message);
    return res.status(500).send('Could not send RFQ.');
  } finally {
    if (connection) connection.release();
  }
});

// --- QUOTATIONS (MULTI-ITEM) ---

const parsePositiveNumber = (val, { allowZero = false, max = 999999999999 } = {}) => {
  const num = Number(val);
  if (!Number.isFinite(num) || num > max) return null;
  if (allowZero ? num < 0 : num <= 0) return null;
  return Math.round(num * 1000) / 1000;
};

const roundMoney = (val) => Math.round(Number(val) * 100) / 100;

const parseOptionalDate = (val) => {
  const clean = typeof val === 'string' ? val.trim() : '';
  if (!clean) return null;
  return isValidDateStr(clean) ? clean : NaN;
};

const toFieldArray = (body, key) => {
  const raw = body[key] ?? body[`${key}[]`];
  if (raw === undefined) return [];
  return Array.isArray(raw) ? raw : [raw];
};

function buildQuotationLineItems(body, allowedRequirementItemIds) {
  const reqItemIds = toFieldArray(body, 'requirement_item_id');
  const qtys = toFieldArray(body, 'offered_quantity');
  const prices = toFieldArray(body, 'unit_price_twd');
  const dates = toFieldArray(body, 'proposed_delivery_date');
  const notes = toFieldArray(body, 'item_note');

  if (
    reqItemIds.length === 0 ||
    reqItemIds.length !== qtys.length ||
    reqItemIds.length !== prices.length
  ) {
    return { error: 'Please provide quotation line items for the RFQ items.' };
  }

  const seen = new Set();
  const parsed = [];
  let totalAmountTwd = 0;

  for (let i = 0; i < reqItemIds.length; i++) {
    const reqItemId = Number(reqItemIds[i]);
    const qty = parsePositiveNumber(qtys[i], { allowZero: false });
    const unitPriceTwd = parsePositiveNumber(prices[i], { allowZero: true });
    const deliveryDate = parseOptionalDate(dates[i] ?? '');
    const itemNote = typeof notes[i] === 'string' ? notes[i].trim() : '';

    if (!Number.isSafeInteger(reqItemId) || reqItemId < 1 || seen.has(reqItemId)) {
      return { error: `Invalid requirement item on line ${i + 1}.` };
    }
    if (!allowedRequirementItemIds.has(reqItemId)) {
      return { error: `Requirement item #${reqItemId} does not belong to this RFQ.` };
    }
    if (qty === null) {
      return { error: `Invalid offered quantity on line ${i + 1}.` };
    }
    if (unitPriceTwd === null) {
      return { error: `Invalid TWD unit price on line ${i + 1}.` };
    }
    if (Number.isNaN(deliveryDate)) {
      return { error: `Invalid proposed delivery date on line ${i + 1}.` };
    }
    if (itemNote.length > 300) {
      return { error: `Item note is too long on line ${i + 1}.` };
    }

    seen.add(reqItemId);
    const subtotalTwd = roundMoney(qty * unitPriceTwd);
    totalAmountTwd = roundMoney(totalAmountTwd + subtotalTwd);

    parsed.push({
      requirementItemId: reqItemId,
      offeredQuantity: qty,
      unitPriceTwd,
      subtotalTwd,
      proposedDeliveryDate: deliveryDate,
      itemNote: itemNote || null
    });
  }

  if (parsed.length !== allowedRequirementItemIds.size) {
    return { error: 'All RFQ items must be quoted.' };
  }

  return { items: parsed, totalAmountTwd };
}

app.get('/quotations', async (req, res) => {
  try {
    const [quotations] = await db.execute(
      `SELECT q.quotation_id,
              q.total_amount_twd,
              q.offered_quantity,
              q.unit_price,
              q.status,
              q.verification_status,
              r.rfq_id,
              r.title AS rfq_title,
              pr.provider_name,
              COUNT(qi.quotation_item_id) AS item_count
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       JOIN requirements req ON req.requirement_id = r.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       JOIN providers pr ON inv.provider_id = pr.provider_id
       LEFT JOIN quotation_items qi ON qi.quotation_id = q.quotation_id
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
       GROUP BY q.quotation_id, q.total_amount_twd, q.offered_quantity,
                q.unit_price, q.status, q.verification_status,
                r.rfq_id, r.title, pr.provider_name
       ORDER BY q.quotation_id DESC`,
      [req.contractor.companyId, req.contractor.membershipId]
    );

    res.render('quotations', {
      quotations: quotations.map(row => ({
        ...row,
        is_draft: row.status === 'DRAFT',
        is_pending_pm: row.status === 'SUBMITTED' && row.verification_status === 'PENDING_PM',
        is_rejected: row.status === 'SUBMITTED' && row.verification_status === 'REJECTED',
        display_total_twd: Number(row.item_count) > 0
          ? Number(row.total_amount_twd).toFixed(2)
          : roundMoney(Number(row.offered_quantity || 0) * Number(row.unit_price || 0)).toFixed(2)
      }))
    });
  } catch (err) {
    console.error('Quotations list error:', err.code || err.message);
    res.status(500).send('Could not load quotations.');
  }
});

app.get('/quotations/new', async (req, res) => {
  const preselectedId = Number(req.query.invitation_id);
  try {
    const [invitations] = await db.execute(
      `SELECT inv.invitation_id, r.rfq_id, r.requirement_id, r.title AS rfq_title, pr.provider_name
       FROM rfq_invitations inv
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       JOIN requirements req ON req.requirement_id = r.requirement_id
       JOIN projects p ON p.project_id = req.project_id
       JOIN providers pr ON inv.provider_id = pr.provider_id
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
       ORDER BY inv.invitation_id DESC`,
      [req.contractor.companyId, req.contractor.membershipId]
    );

    const activeInvId = Number.isSafeInteger(preselectedId) && preselectedId >= 1
      ? preselectedId
      : (invitations[0] ? Number(invitations[0].invitation_id) : null);

    let lineItems = [];
    if (activeInvId) {
      const matchedInv = invitations.find(i => Number(i.invitation_id) === activeInvId);
      if (matchedInv) {
        const [items] = await db.execute(
          `SELECT ri.item_id AS requirement_item_id, ri.line_no,
                  ri.item_description, ri.required_qty, u.unit_code
           FROM requirement_items ri
           JOIN units u ON ri.unit_id = u.unit_id
           WHERE ri.requirement_id = ?
           ORDER BY ri.line_no`,
          [matchedInv.requirement_id]
        );
        lineItems = items.map(item => ({ ...item }));
      }
    }

    res.render('quotation-new', {
      invitations: invitations.map(inv => ({
        ...inv,
        selected: Number(inv.invitation_id) === activeInvId
      })),
      lineItems
    });
  } catch (err) {
    console.error('New quotation form error:', err.code || err.message);
    res.status(500).send('Could not load quotation form.');
  }
});

app.post('/quotations', async (req, res) => {
  const invitationId = Number(req.body.invitation_id);
  const notes = String(req.body.notes || '').trim();

  if (!Number.isSafeInteger(invitationId) || invitationId < 1 || notes.length > 500) {
    return res.status(400).send('Invalid quotation input.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [invRows] = await connection.execute(
      `SELECT inv.invitation_id, r.requirement_id
       FROM rfq_invitations inv
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       WHERE inv.invitation_id = ? AND r.company_id = ?`,
      [invitationId, req.contractor.companyId]
    );
    if (invRows.length === 0) {
      await connection.rollback();
      return res.status(404).send('Invitation not found.');
    }

    const [reqItems] = await connection.execute(
      `SELECT item_id FROM requirement_items WHERE requirement_id = ?`,
      [invRows[0].requirement_id]
    );
    const allowedIds = new Set(reqItems.map(row => Number(row.item_id)));
    const built = buildQuotationLineItems(req.body, allowedIds);
    if (built.error) {
      await connection.rollback();
      return res.status(400).send(built.error);
    }

    const firstItem = built.items[0];
    const [qResult] = await connection.execute(
      `INSERT INTO quotations
         (invitation_id, offered_quantity, unit_price, total_amount_twd, notes, status, verification_status)
       VALUES (?, ?, ?, ?, ?, 'DRAFT', 'UNVERIFIED')`,
      [
        invitationId,
        firstItem.offeredQuantity,
        firstItem.unitPriceTwd,
        built.totalAmountTwd,
        notes || null
      ]
    );
    const quotationId = qResult.insertId;

    for (const item of built.items) {
      await connection.execute(
        `INSERT INTO quotation_items
           (quotation_id, requirement_item_id, offered_quantity,
            unit_price_twd, subtotal_twd, proposed_delivery_date, item_note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          quotationId,
          item.requirementItemId,
          item.offeredQuantity,
          item.unitPriceTwd,
          item.subtotalTwd,
          item.proposedDeliveryDate,
          item.itemNote
        ]
      );
    }

    await connection.commit();
    return res.redirect(303, '/quotations');
  } catch (err) {
    if (connection) await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).send('A quotation already exists for this invitation.');
    }
    console.error('Create quotation error:', err.code || err.message);
    return res.status(500).send('Could not create draft quotation.');
  } finally {
    if (connection) connection.release();
  }
});

app.get('/quotations/:id/edit', async (req, res) => {
  const quotationId = Number(req.params.id);
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    return res.status(400).send('Invalid quotation ID.');
  }
  try {
    const [rows] = await db.execute(
      `SELECT q.quotation_id, q.total_amount_twd, q.notes, q.status, q.verification_status,
              r.rfq_id, r.requirement_id, r.title AS rfq_title, pr.provider_name
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       JOIN providers pr ON inv.provider_id = pr.provider_id
       WHERE q.quotation_id = ? AND r.company_id = ?`,
      [quotationId, req.contractor.companyId]
    );
    if (rows.length === 0) return res.status(404).send('Quotation not found.');
    if (rows[0].status !== 'DRAFT') {
      return res.status(403).send('Submitted quotations cannot be edited.');
    }

    const [items] = await db.execute(
      `SELECT ri.item_id AS requirement_item_id, ri.line_no, ri.item_description,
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

    res.render('quotation-edit', {
      quotation: {
        ...rows[0],
        total_amount_twd: Number(rows[0].total_amount_twd).toFixed(2)
      },
      lineItems: items.map(item => ({
        ...item,
        subtotal_twd: item.subtotal_twd !== null && item.subtotal_twd !== undefined
          ? Number(item.subtotal_twd).toFixed(2)
          : '0.00'
      }))
    });
  } catch (err) {
    console.error('Edit quotation error:', err.code || err.message);
    res.status(500).send('Could not load quotation edit form.');
  }
});

app.post('/quotations/:id/update', async (req, res) => {
  const quotationId = Number(req.params.id);
  const notes = String(req.body.notes || '').trim();

  if (!Number.isSafeInteger(quotationId) || quotationId < 1 || notes.length > 500) {
    return res.status(400).send('Invalid quotation update input.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT q.quotation_id, q.status, r.requirement_id
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       WHERE q.quotation_id = ? AND r.company_id = ?
       FOR UPDATE`,
      [quotationId, req.contractor.companyId]
    );
    if (rows.length === 0) {
      await connection.rollback();
      return res.status(404).send('Quotation not found.');
    }
    if (rows[0].status !== 'DRAFT') {
      await connection.rollback();
      return res.status(403).send('Submitted quotations cannot be edited.');
    }

    const [reqItems] = await connection.execute(
      `SELECT item_id FROM requirement_items WHERE requirement_id = ?`,
      [rows[0].requirement_id]
    );
    const allowedIds = new Set(reqItems.map(row => Number(row.item_id)));
    const built = buildQuotationLineItems(req.body, allowedIds);
    if (built.error) {
      await connection.rollback();
      return res.status(400).send(built.error);
    }

    const firstItem = built.items[0];
    await connection.execute(
      `UPDATE quotations
       SET offered_quantity = ?, unit_price = ?, total_amount_twd = ?, notes = ?
       WHERE quotation_id = ?`,
      [firstItem.offeredQuantity, firstItem.unitPriceTwd, built.totalAmountTwd, notes || null, quotationId]
    );

    await connection.execute(`DELETE FROM quotation_items WHERE quotation_id = ?`, [quotationId]);
    for (const item of built.items) {
      await connection.execute(
        `INSERT INTO quotation_items
           (quotation_id, requirement_item_id, offered_quantity,
            unit_price_twd, subtotal_twd, proposed_delivery_date, item_note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          quotationId,
          item.requirementItemId,
          item.offeredQuantity,
          item.unitPriceTwd,
          item.subtotalTwd,
          item.proposedDeliveryDate,
          item.itemNote
        ]
      );
    }

    await connection.commit();
    return res.redirect(303, '/quotations');
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Update quotation error:', err.code || err.message);
    return res.status(500).send('Could not update draft quotation.');
  } finally {
    if (connection) connection.release();
  }
});

app.post('/quotations/:id/delete', async (req, res) => {
  const quotationId = Number(req.params.id);
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    return res.status(400).send('Invalid quotation ID.');
  }

  try {
    const [rows] = await db.execute(
      `SELECT q.quotation_id, q.status
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       WHERE q.quotation_id = ? AND r.company_id = ?`,
      [quotationId, req.contractor.companyId]
    );
    if (rows.length === 0) return res.status(404).send('Quotation not found.');
    if (rows[0].status !== 'DRAFT') {
      return res.status(403).send('Submitted quotations cannot be deleted.');
    }

    await db.execute(`DELETE FROM quotations WHERE quotation_id = ?`, [quotationId]);
    return res.redirect(303, '/quotations');
  } catch (err) {
    console.error('Delete quotation error:', err.code || err.message);
    return res.status(500).send('Could not delete draft quotation.');
  }
});

// Submit draft (or rejected) quotation -> SUBMITTED + PENDING_PM
app.post('/quotations/:id/submit', async (req, res) => {
  const quotationId = Number(req.params.id);
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    return res.status(400).send('Invalid quotation ID.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT q.quotation_id, q.status, q.verification_status, q.total_amount_twd
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       WHERE q.quotation_id = ? AND r.company_id = ?
       FOR UPDATE`,
      [quotationId, req.contractor.companyId]
    );

    if (rows.length === 0) {
      await connection.rollback();
      return res.status(404).send('Quotation not found.');
    }

    const quote = rows[0];
    if (quote.status !== 'DRAFT') {
      await connection.rollback();
      return res.status(409).send('Only DRAFT quotations can be submitted.');
    }

    const [items] = await connection.execute(
      `SELECT COUNT(*) AS cnt FROM quotation_items WHERE quotation_id = ?`,
      [quotationId]
    );
    if (Number(items[0].cnt) < 1) {
      await connection.rollback();
      return res.status(400).send('Quotation must have at least one line item before submitting.');
    }

    await connection.execute(
      `UPDATE quotations
       SET status = 'SUBMITTED',
           submitted_at = CURRENT_TIMESTAMP,
           verification_status = 'PENDING_PM',
           verified_at = NULL
       WHERE quotation_id = ?`,
      [quotationId]
    );

    await connection.commit();
    return res.redirect(303, '/quotations');
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Submit quotation error:', err.code || err.message);
    return res.status(500).send('Could not submit quotation.');
  } finally {
    if (connection) connection.release();
  }
});

// PM verify or reject a submitted quotation
app.post('/quotations/:id/verify', async (req, res) => {
  const quotationId = Number(req.params.id);
  const decision = String(req.body.decision || '').trim().toUpperCase();
  const note = String(req.body.verified_note || '').trim();

  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    return res.status(400).send('Invalid quotation ID.');
  }
  if (!['VERIFIED', 'REJECTED'].includes(decision)) {
    return res.status(400).send('Decision must be VERIFIED or REJECTED.');
  }
  if (decision === 'REJECTED' && !note) {
    return res.status(400).send('Please provide a reason when rejecting a quotation.');
  }
  if (note.length > 500) {
    return res.status(400).send('Verification note is too long.');
  }

  let connection;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [rows] = await connection.execute(
      `SELECT q.quotation_id, q.status, q.verification_status
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       WHERE q.quotation_id = ? AND r.company_id = ?
       FOR UPDATE`,
      [quotationId, req.contractor.companyId]
    );

    if (rows.length === 0) {
      await connection.rollback();
      return res.status(404).send('Quotation not found.');
    }
    if (rows[0].status !== 'SUBMITTED') {
      await connection.rollback();
      return res.status(409).send('Only SUBMITTED quotations can be verified by PM.');
    }
    if (rows[0].verification_status === 'VERIFIED') {
      await connection.rollback();
      return res.status(409).send('Quotation is already VERIFIED.');
    }

    await connection.execute(
      `UPDATE quotations
       SET verification_status = ?,
           verified_note = ?,
           verified_at = CURRENT_TIMESTAMP
       WHERE quotation_id = ?`,
      [decision, note || null, quotationId]
    );

    await connection.commit();
    return res.redirect(303, '/quotations');
  } catch (err) {
    if (connection) await connection.rollback();
    console.error('Verify quotation error:', err.code || err.message);
    return res.status(500).send('Could not verify quotation.');
  } finally {
    if (connection) connection.release();
  }
});

// Return a REJECTED quotation back to DRAFT so procurement can revise items
app.post('/quotations/:id/reopen-draft', async (req, res) => {
  const quotationId = Number(req.params.id);
  if (!Number.isSafeInteger(quotationId) || quotationId < 1) {
    return res.status(400).send('Invalid quotation ID.');
  }

  try {
    const [rows] = await db.execute(
      `SELECT q.quotation_id, q.status, q.verification_status
       FROM quotations q
       JOIN rfq_invitations inv ON q.invitation_id = inv.invitation_id
       JOIN rfqs r ON inv.rfq_id = r.rfq_id
       WHERE q.quotation_id = ? AND r.company_id = ?`,
      [quotationId, req.contractor.companyId]
    );

    if (rows.length === 0) return res.status(404).send('Quotation not found.');
    if (rows[0].status !== 'SUBMITTED' || rows[0].verification_status !== 'REJECTED') {
      return res.status(409).send('Only REJECTED submitted quotations can be reopened as DRAFT.');
    }

    await db.execute(
      `UPDATE quotations
       SET status = 'DRAFT',
           verification_status = 'UNVERIFIED',
           verified_at = NULL
       WHERE quotation_id = ?`,
      [quotationId]
    );

    return res.redirect(303, `/quotations/${quotationId}/edit`);
  } catch (err) {
    console.error('Reopen quotation draft error:', err.code || err.message);
    return res.status(500).send('Could not reopen quotation as draft.');
  }
});

app.use('/resources', require('./routes/resources')(db));

app.listen(port, host, () => {
  console.log(`Server running at http://${host}:${port}`);
});