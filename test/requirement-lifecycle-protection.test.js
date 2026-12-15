const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Handlebars = require('handlebars');
const {
  canSetRequirementStatus,
  canUpdateRequirementHeader
} = require('../rfq-lifecycle');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
).replace(/\r\n/g, '\n');
const detailTemplate = Handlebars.compile(fs.readFileSync(
  path.join(__dirname, '..', 'views', 'requirement-detail.handlebars'),
  'utf8'
));
const editTemplate = Handlebars.compile(fs.readFileSync(
  path.join(__dirname, '..', 'views', 'requirement-edit.handlebars'),
  'utf8'
));

function routeHandler(route, globals, nextRouteMarker) {
  const marker = `app.post('${route}',`;
  const start = appSource.indexOf(marker);
  assert.notEqual(start, -1, `POST ${route} must be registered`);
  const callbackStart = appSource.indexOf('async (req, res) => {', start);
  const nextRouteStart = appSource.indexOf(nextRouteMarker, callbackStart);
  const callbackEnd = appSource.lastIndexOf('\n});', nextRouteStart);
  assert.ok(callbackStart > start);
  assert.ok(nextRouteStart > callbackStart);
  assert.notEqual(callbackEnd, -1);
  return vm.runInNewContext(
    `(${appSource.slice(callbackStart, callbackEnd + 2)})`,
    globals
  );
}

function renderDetail(requirement) {
  return detailTemplate({
    requirement: {
      requirement_id: 10,
      title: 'Concrete requirement',
      project_name: 'Project A',
      category_name: 'Materials',
      needed_by: '2026-04-10',
      status: 'READY',
      has_linked_rfq: false,
      header_locked: false,
      items_locked: false,
      fully_locked: false,
      ...requirement
    },
    items: [{
      line_no: 1,
      classification_name: 'Concrete',
      resource_name: 'Ready-mix concrete',
      item_description: 'Concrete',
      quantity_display: '10.00',
      unit_code: 'M3'
    }],
    matching: {
      requiredClassifications: [],
      supplierCount: 0,
      suppliers: [],
      messages: []
    }
  });
}

function renderEdit(requirement) {
  return editTemplate({
    requirement: {
      requirement_id: 10,
      project_id: 1,
      category_id: 5,
      title: 'Concrete requirement',
      needed_by: '2026-04-10',
      status: 'READY',
      has_linked_rfq: false,
      header_locked: false,
      items_locked: false,
      status_locked: false,
      fully_locked: false,
      ...requirement
    },
    projects: [{ project_id: 1, project_name: 'Project A', selected: true }],
    categories: [{ category_id: 5, category_name: 'Materials', selected: true }],
    items: [{
      item_id: 101,
      line_no: 1,
      item_description: 'Concrete',
      required_qty: '10.000',
      required_qty_display: '10.00',
      resource_id: null,
      unit_id: 2,
      unit_code: 'M3',
      resource_name: '',
      resource_active: false,
      classification_id: null,
      classification_name: '',
      classification_active: false,
      is_legacy: true,
      classifications: [],
      material_specification: 'Grade 30',
      delivery_destination: 'Site A'
    }],
    statuses: requirement.status_locked
      ? [{ value: 'READY', selected: true }]
      : [
          { value: 'DRAFT', selected: false },
          { value: 'READY', selected: true },
          { value: 'CANCELLED', selected: false }
        ]
  });
}

function makeResponse() {
  return {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    redirect(status, location) {
      this.statusCode = status;
      this.location = location;
      return this;
    }
  };
}

function makeUpdateDb({
  body,
  rfqStatuses = ['AWARDED'],
  allowWrites = false,
  existingItems = [{
    item_id: 101,
    line_no: 1,
    resource_id: null,
    unit_id: 2,
    item_description: 'Concrete',
    required_qty: '10.000',
    material_specification: 'Grade 30',
    delivery_destination: 'Site A',
    has_specification: 1
  }]
}) {
  const calls = [];
  const writes = [];
  const transaction = { began: 0, committed: 0, rolledBack: 0, released: 0 };
  const items = existingItems.map(item => ({ ...item }));
  const initialItems = items.map(item => ({ ...item }));
  const connection = {
    async beginTransaction() {
      transaction.began++;
    },
    async commit() {
      transaction.committed++;
    },
    async rollback() {
      transaction.rolledBack++;
    },
    release() {
      transaction.released++;
    },
    async execute(sql, params) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      calls.push(normalized);
      if (normalized.includes('FROM requirements r')) {
        return [[{
          requirement_id: 10,
          project_id: 1,
          category_id: 5,
          title: 'Concrete requirement',
          needed_by: '2026-04-10'
        }]];
      }
      if (normalized.startsWith('SELECT rfq_id, status')) {
        return [rfqStatuses.map((status, index) => ({
          rfq_id: index + 2,
          status
        }))];
      }
      if (normalized.startsWith('SELECT project_id FROM projects')) {
        return [[{ project_id: Number(params[0]) }]];
      }
      if (normalized.startsWith('SELECT category_id FROM resource_categories')) {
        return [[{ category_id: Number(params[0]) }]];
      }
      if (normalized.startsWith('SELECT ri.item_id')) {
        return [existingItems];
      }
      if (normalized.startsWith('SELECT r.resource_id, r.resource_name')) {
        return [[{
          resource_id: 44,
          resource_name: 'Ready-mix concrete',
          unit_id: 2,
          classification_id: 55,
          category_id: 5,
          resource_active: 1,
          classification_active: 1
        }]];
      }
      if (normalized.startsWith('UPDATE requirements')) {
        assert.ok(allowWrites, 'unexpected write in locked-field test');
        writes.push({ sql: normalized, params });
        return [{ affectedRows: 1 }];
      }
      if (normalized.startsWith('UPDATE requirement_items SET line_no = line_no + 1000')) {
        assert.ok(allowWrites, 'unexpected write in locked-field test');
        writes.push({ sql: normalized, params });
        items.forEach(item => {
          item.line_no += 1000;
        });
        return [{ affectedRows: items.length }];
      }
      if (normalized.startsWith('UPDATE requirement_items SET line_no = ?, resource_id = ?')) {
        assert.ok(allowWrites, 'unexpected write in locked-field test');
        writes.push({ sql: normalized, params });
        const [lineNo, resourceId, description, quantity, unitId, itemId] = params;
        const item = items.find(row => row.item_id === itemId);
        Object.assign(item, {
          line_no: lineNo,
          resource_id: resourceId,
          item_description: description,
          required_qty: quantity,
          unit_id: unitId
        });
        return [{ affectedRows: 1 }];
      }
      if (normalized.startsWith('INSERT INTO material_requirement_specs')) {
        assert.ok(allowWrites, 'unexpected write in locked-field test');
        writes.push({ sql: normalized, params });
        const [itemId, specification, destination] = params;
        const item = items.find(row => row.item_id === itemId);
        Object.assign(item, {
          material_specification: specification,
          delivery_destination: destination,
          has_specification: 1
        });
        return [{ affectedRows: 1 }];
      }
      assert.fail(`Unexpected SQL in direct requirement update test: ${normalized}`);
    }
  };
  return {
    calls,
    writes,
    transaction,
    items,
    initialItems,
    db: { getConnection: async () => connection },
    req: {
      params: { id: '10' },
      contractor: { companyId: 3, membershipId: 18 },
      body
    }
  };
}

function defaultUpdateBody(overrides = {}) {
  return {
    project_id: '1',
    category_id: '5',
    title: 'Concrete requirement',
    status: 'READY',
    needed_by: '2026-04-10',
    item_id: ['101'],
    item_description: ['Concrete'],
    required_qty: ['10.000'],
    classification_id: [''],
    resource_id: [''],
    unit_change_confirmed: [''],
    material_specification: ['Grade 30'],
    delivery_destination: ['Site A'],
    ...overrides
  };
}

function makeDeleteDb(rfqStatuses) {
  const calls = [];
  const transaction = { began: 0, committed: 0, rolledBack: 0, released: 0 };
  const connection = {
    async beginTransaction() {
      transaction.began++;
    },
    async commit() {
      transaction.committed++;
    },
    async rollback() {
      transaction.rolledBack++;
    },
    release() {
      transaction.released++;
    },
    async execute(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      calls.push(normalized);
      if (normalized.includes('FROM requirements r')) {
        return [[{ requirement_id: 10 }]];
      }
      if (normalized.startsWith('SELECT rfq_id, status')) {
        return [rfqStatuses.map((status, index) => ({
          rfq_id: index + 2,
          status
        }))];
      }
      if (normalized.startsWith('DELETE FROM requirements')) {
        return [{ affectedRows: 1 }];
      }
      assert.fail(`Unexpected SQL in direct requirement delete test: ${normalized}`);
    }
  };
  return { calls, transaction, db: { getConnection: async () => connection } };
}

test('requirement detail hides prohibited actions according to linked RFQ state', () => {
  const editableHtml = renderDetail({});
  assert.match(editableHtml, /Update Requirement/);
  assert.match(editableHtml, />Update<\/a>/);
  assert.match(editableHtml, /Delete Requirement/);

  const draftLinkedHtml = renderDetail({
    has_linked_rfq: true,
    items_locked: true
  });
  assert.match(draftLinkedHtml, /Update Requirement/);
  assert.doesNotMatch(draftLinkedHtml, />Update<\/a>/);
  assert.doesNotMatch(draftLinkedHtml, /Delete Requirement/);
  assert.match(draftLinkedHtml, /item details/);
  assert.match(draftLinkedHtml, /can still be updated until an RFQ is issued/);

  const awardedHtml = renderDetail({
    has_linked_rfq: true,
    header_locked: true,
    items_locked: true,
    fully_locked: true
  });
  assert.doesNotMatch(awardedHtml, /Update Requirement|>Update<\/a>/);
  assert.doesNotMatch(awardedHtml, /Delete Requirement/);
  assert.match(awardedHtml, /read-only because a linked RFQ is issued, closed, or awarded/);
});

test('requirement edit form preserves permitted fields and disables lifecycle-locked controls', () => {
  const editableHtml = renderEdit({});
  assert.match(editableHtml, /name="title"[^>]*required/);
  assert.match(editableHtml, /name="needed_by" class="form-control"/);
  assert.match(editableHtml, /id="addItem"/);
  assert.match(editableHtml, /class="btn btn-outline-danger btn-sm remove-item"/);
  assert.match(editableHtml, />Save Changes<\/button>/);

  const draftLinkedHtml = renderEdit({
    has_linked_rfq: true,
    items_locked: true
  });
  assert.match(draftLinkedHtml, /name="project_id" class="form-select" required\s+disabled/);
  assert.match(draftLinkedHtml, /name="project_id" value="1"/);
  assert.match(draftLinkedHtml, /name="category_id" value="5"/);
  assert.match(draftLinkedHtml, /name="title"[^>]*required/);
  assert.match(draftLinkedHtml, /name="needed_by" class="form-control"/);
  assert.match(draftLinkedHtml, /<fieldset disabled>/);
  assert.match(draftLinkedHtml, /id="addItem"[^>]*disabled/);
  assert.match(draftLinkedHtml, /class="btn btn-outline-danger btn-sm remove-item"\s+disabled/);
  assert.match(draftLinkedHtml, /name="item_id\[\]" value="101"/);
  assert.match(draftLinkedHtml, /name="required_qty\[\]" value="10\.000"/);
  assert.match(draftLinkedHtml, /name="unit_change_confirmed\[\]" value=""/);
  assert.match(draftLinkedHtml, /name="material_specification\[\]"\s+value="Grade 30"/);
  assert.match(draftLinkedHtml, /name="delivery_destination\[\]"\s+value="Site A"/);
  assert.match(draftLinkedHtml, />Save Changes<\/button>/);

  const awardedHtml = renderEdit({
    has_linked_rfq: true,
    header_locked: true,
    items_locked: true,
    status_locked: true,
    fully_locked: true
  });
  assert.match(awardedHtml, /name="title"[^>]*readonly/);
  assert.match(awardedHtml, /value="2026-04-10" disabled/);
  assert.match(awardedHtml, /name="needed_by"[\s\S]*value="2026-04-10"/);
  assert.match(awardedHtml, /name="status" value="READY"/);
  assert.match(awardedHtml, /<select class="form-select" disabled>/);
  assert.doesNotMatch(awardedHtml, /<option value="DRAFT"/);
  assert.doesNotMatch(awardedHtml, /<option value="CANCELLED"/);
  assert.match(
    awardedHtml,
    /<button type="submit" class="btn btn-primary"\s+disabled>Save Changes<\/button>/
  );
  assert.match(awardedHtml, /No editable fields remain/);
});

test('direct requirement update POST attempts cannot bypass issued-RFQ field locks', async () => {
  const attempts = [
    ['title', defaultUpdateBody({ title: 'Changed title' }), 409],
    ['needed-by date', defaultUpdateBody({ needed_by: '2026-04-11' }), 409],
    ['project', defaultUpdateBody({ project_id: '2' }), 400],
    ['category', defaultUpdateBody({ category_id: '6' }), 400],
    ['resource item description', defaultUpdateBody({
      item_description: ['Changed item']
    }), 400],
    ['item quantity', defaultUpdateBody({ required_qty: ['11.000'] }), 400],
    ['material specification', defaultUpdateBody({
      material_specification: ['Changed specification']
    }), 400],
    ['delivery destination', defaultUpdateBody({
      delivery_destination: ['Different site']
    }), 400],
    ['resource selection', defaultUpdateBody({
      classification_id: ['55'],
      resource_id: ['44']
    }), 400],
    ['status rollback', defaultUpdateBody({ status: 'DRAFT' }), 409],
    ['item addition', defaultUpdateBody({
      item_id: ['101', ''],
      item_description: ['Concrete', 'Additional concrete'],
      required_qty: ['10.000', '1.000'],
      classification_id: ['', '55'],
      resource_id: ['', '44'],
      unit_change_confirmed: ['', ''],
      material_specification: ['Grade 30', ''],
      delivery_destination: ['Site A', '']
    }), 400, [{
      item_id: 101,
      line_no: 1,
      resource_id: null,
      unit_id: 2,
      item_description: 'Concrete',
      required_qty: '10.000',
      material_specification: 'Grade 30',
      delivery_destination: 'Site A',
      has_specification: 1
    }]],
    ['item removal', defaultUpdateBody({
      item_id: ['101'],
      item_description: ['Concrete']
    }), 400, [
      {
        item_id: 101,
        line_no: 1,
        resource_id: null,
        unit_id: 2,
        item_description: 'Concrete',
        required_qty: '10.000',
        material_specification: 'Grade 30',
        delivery_destination: 'Site A',
        has_specification: 1
      },
      {
        item_id: 102,
        line_no: 2,
        resource_id: null,
        unit_id: 2,
        item_description: 'Sand',
        required_qty: '2.000',
        material_specification: null,
        delivery_destination: null,
        has_specification: 0
      }
    ]]
  ];

  for (const [field, body, expectedStatus, existingItems] of attempts) {
    const setup = makeUpdateDb({ body, existingItems });
    const res = makeResponse();
    const requestHandler = routeHandler('/requirements/:id/update', {
      db: setup.db,
      canSetRequirementStatus,
      canUpdateRequirementHeader,
      isValidRequiredQuantity: () => true,
      REQUIRED_QUANTITY_ERROR: 'Invalid required quantity.',
      Buffer,
      console: { error() {} }
    }, "app.post('/requirements/:id/delete'");
    await requestHandler(setup.req, res);
    assert.equal(res.statusCode, expectedStatus, `${field} POST must be rejected`);
    assert.equal(setup.transaction.committed, 0);
    assert.equal(setup.transaction.rolledBack, 1);
    assert.equal(
      setup.calls.some(sql => /^(UPDATE|INSERT|DELETE)\b/.test(sql)),
      false,
      `${field} POST must not write`
    );
    assert.equal(setup.transaction.released, 1);
  }
});

test('authorized header update with a DRAFT RFQ preserves all requirement item values', async () => {
  const setup = makeUpdateDb({
    body: defaultUpdateBody({
      title: 'Updated concrete requirement',
      needed_by: '2026-04-15'
    }),
    rfqStatuses: ['DRAFT'],
    allowWrites: true
  });
  const requestHandler = routeHandler('/requirements/:id/update', {
    db: setup.db,
    canSetRequirementStatus,
    canUpdateRequirementHeader,
    isValidRequiredQuantity: () => true,
    REQUIRED_QUANTITY_ERROR: 'Invalid required quantity.',
    Buffer,
    console
  }, "app.post('/requirements/:id/delete'");
  const res = makeResponse();

  await requestHandler(setup.req, res);

  assert.equal(res.statusCode, 303);
  assert.equal(res.location, '/requirements/10');
  assert.equal(setup.transaction.committed, 1);
  assert.equal(setup.transaction.rolledBack, 0);
  assert.deepEqual(setup.items, setup.initialItems);
  assert.ok(setup.calls.some(sql =>
    sql.includes("assigned_role.role_code = 'PROCUREMENT_OFFICER'") &&
    sql.includes('assigned_role.scope = \'PROJECT\'')
  ));

  const headerWrite = setup.writes.find(write =>
    write.sql.startsWith('UPDATE requirements')
  );
  assert.deepEqual(Array.from(headerWrite.params), [
    1,
    5,
    'Updated concrete requirement',
    '2026-04-15',
    'READY',
    10
  ]);
  const itemWrite = setup.writes.find(write =>
    write.sql.startsWith('UPDATE requirement_items SET line_no = ?, resource_id = ?')
  );
  assert.deepEqual(Array.from(itemWrite.params).slice(1, 5), [
    null,
    'Concrete',
    '10.000',
    2
  ]);
  const specsWrite = setup.writes.find(write =>
    write.sql.startsWith('INSERT INTO material_requirement_specs')
  );
  assert.deepEqual(Array.from(specsWrite.params), [101, 'Grade 30', 'Site A']);
});

test('direct requirement delete POST rejects linked RFQs inside its transaction', async t => {
  for (const status of ['DRAFT', 'SENT', 'CLOSED', 'AWARDED', 'CANCELLED']) {
    await t.test(status, async () => {
      const setup = makeDeleteDb([status]);
      const requestHandler = routeHandler('/requirements/:id/delete', {
        db: setup.db,
        console
      }, '// --- DRAFT RFQs ---');
      const res = makeResponse();
      await requestHandler({
        params: { id: '10' },
        contractor: { companyId: 3 }
      }, res);

      assert.equal(res.statusCode, 409);
      assert.match(res.body, /requirement linked to an RFQ cannot be deleted|sent, closed, or awarded RFQ cannot be deleted/);
      assert.equal(setup.transaction.committed, 0);
      assert.equal(setup.transaction.rolledBack, 1);
      assert.equal(setup.transaction.released, 1);
      assert.ok(setup.calls.some(sql =>
        sql.startsWith('SELECT rfq_id, status') && sql.endsWith('FOR UPDATE')
      ));
      const requirementLockIndex = setup.calls.findIndex(sql =>
        sql.includes('FROM requirements r') && sql.endsWith('FOR UPDATE')
      );
      const rfqLockIndex = setup.calls.findIndex(sql =>
        sql.startsWith('SELECT rfq_id, status')
      );
      assert.ok(requirementLockIndex >= 0);
      assert.ok(rfqLockIndex > requirementLockIndex);
      assert.equal(
        setup.calls.some(sql => sql.startsWith('DELETE FROM requirements')),
        false
      );
    });
  }
});

test('unlinked requirement can still be deleted', async () => {
  const setup = makeDeleteDb([]);
  const requestHandler = routeHandler('/requirements/:id/delete', {
    db: setup.db,
    console
  }, '// --- DRAFT RFQs ---');
  const res = makeResponse();
  await requestHandler({
    params: { id: '10' },
    contractor: { companyId: 3 }
  }, res);

  assert.equal(res.statusCode, 303);
  assert.equal(res.location, '/requirements');
  assert.equal(setup.transaction.committed, 1);
  assert.equal(setup.transaction.rolledBack, 0);
  assert.ok(setup.calls.some(sql => sql.startsWith('DELETE FROM requirements')));
});
