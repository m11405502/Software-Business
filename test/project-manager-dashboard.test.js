const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Handlebars = require('handlebars');
const { PROJECT_ROLE_CODES } = require('../project-authorization');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
).replace(/\r\n/g, '\n');
const dashboardTemplate = Handlebars.compile(fs.readFileSync(
  path.join(__dirname, '..', 'views', 'project-manager-dashboard.handlebars'),
  'utf8'
));

function dashboardHandler(globals) {
  const routeStart = appSource.indexOf(
    "app.get(\n  '/project-manager/dashboard'"
  );
  const callbackStart = appSource.indexOf(
    'async (req, res) => {',
    routeStart
  );
  const nextRoute = appSource.indexOf(
    "\napp.get(\n  '/contractor/dashboard'",
    callbackStart
  );
  const callbackEnd = appSource.lastIndexOf('\n  }\n);', nextRoute);

  assert.ok(routeStart >= 0);
  assert.ok(callbackStart > routeStart);
  assert.ok(nextRoute > callbackStart);
  assert.ok(callbackEnd > callbackStart);

  return vm.runInNewContext(
    `(${appSource.slice(callbackStart, callbackEnd + '\n  }'.length)})`,
    globals
  );
}

function responseStub() {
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
    render(view, context) {
      this.rendered = { view, context };
      return this;
    }
  };
}

test('Project Manager dashboard requires an active assigned PM project', async () => {
  let queryCount = 0;
  const roleCalls = [];
  const handler = dashboardHandler({
    db: {
      async execute() {
        queryCount++;
        return [[{}]];
      }
    },
    contractorAuth: {
      async hasAnyAssignedProjectRole(contractor, roles) {
        roleCalls.push({ contractor, roles });
        return false;
      }
    },
    PROJECT_ROLE_CODES,
    console: { error() {} }
  });
  const response = responseStub();

  await handler({
    contractor: {
      companyId: 5,
      membershipId: 8,
      userId: 13,
      companyName: 'Authorized Company'
    }
  }, response);

  assert.equal(response.statusCode, 403);
  assert.equal(response.body, 'Project access is not authorized.');
  assert.equal(queryCount, 0);
  assert.deepEqual(Array.from(roleCalls[0].roles), [
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  ]);
});

test('dashboard counts use distinct records only within active PM assignments', async () => {
  const queries = [];
  const summaryCounts = {
    assignedProjects: 2,
    quotationsPendingVerification: 3,
    rfqsForReview: 4,
    awardedRfqs: 1
  };
  const handler = dashboardHandler({
    db: {
      async execute(sql, params) {
        queries.push({
          sql: sql.replace(/\s+/g, ' ').trim(),
          params
        });
        return [[summaryCounts]];
      }
    },
    contractorAuth: {
      async hasAnyAssignedProjectRole(contractor, roles) {
        assert.deepEqual(
          Array.from(roles),
          [PROJECT_ROLE_CODES.PROJECT_MANAGER]
        );
        return true;
      }
    },
    PROJECT_ROLE_CODES,
    console: { error() {} }
  });
  const response = responseStub();

  await handler({
    contractor: {
      companyId: 5,
      membershipId: 8,
      userId: 13,
      companyName: 'Authorized Company'
    }
  }, response);

  assert.equal(response.rendered.view, 'project-manager-dashboard');
  assert.equal(response.rendered.context.company.company_name, 'Authorized Company');
  for (const [key, count] of Object.entries(summaryCounts)) {
    assert.equal(response.rendered.context.summaryCounts[key], count);
  }
  assert.deepEqual(Array.from(queries[0].params), [
    5,
    8,
    13,
    PROJECT_ROLE_CODES.PROJECT_MANAGER
  ]);

  const sql = queries[0].sql;
  assert.match(sql, /SELECT DISTINCT p\.project_id, p\.company_id/);
  assert.match(sql, /p\.company_id = \?/);
  assert.match(sql, /cm\.membership_id = \?/);
  assert.match(sql, /cm\.user_id = \?/);
  assert.match(sql, /cm\.status = 'ACTIVE'/);
  assert.match(sql, /p\.status = 'ACTIVE'/);
  assert.match(sql, /assigned_role\.role_code = \?/);
  assert.match(sql, /assigned_role\.scope = 'PROJECT'/);
  assert.equal((sql.match(/FROM assigned_pm_projects/g) || []).length, 4);
  assert.match(sql, /COUNT\(DISTINCT q\.quotation_id\)/);
  assert.match(sql, /q\.status = 'SUBMITTED'/);
  assert.match(sql, /q\.verification_status = 'PENDING_PM'/);
  assert.match(sql, /COUNT\(DISTINCT r\.rfq_id\)[\s\S]*r\.status IN \('SENT', 'CLOSED'\)/);
  assert.match(sql, /r\.status = 'AWARDED'[\s\S]*e\.status = 'ACTIVE'/);

  const html = dashboardTemplate(response.rendered.context);
  assert.match(html, /Project Manager Dashboard/);
  assert.match(html, /Authorized Company/);
  assert.match(html, /Project Manager/);
  for (const [label, count] of [
    ['Assigned Projects', '2'],
    ['Quotations Pending Verification', '3'],
    ['RFQs for Review', '4'],
    ['Awarded RFQs', '1']
  ]) {
    assert.match(html, new RegExp(`${label}[\\s\\S]*?${count}`));
  }
  for (const responsibility of [
    'Quotation Verification',
    'Quotation Comparison',
    'Supplier Award',
    'Procurement Interaction Evaluation'
  ]) {
    assert.match(html, new RegExp(responsibility));
  }
  assert.equal(
    (html.match(/<span class="badge text-bg-success mb-2">Project Manager<\/span>/g) || []).length,
    0
  );
  assert.equal(
    (html.match(/class="dashboard-workflow-step is-current h-100"/g) || []).length,
    4
  );
  assert.equal((html.match(/class="h6 fw-bold mb-2"/g) || []).length, 4);
  assert.match(html, /href="\/quotations">Quotations<\/a>/);
  assert.match(
    html,
    /RFQs for Review includes SENT and CLOSED RFQs; only CLOSED RFQs are eligible for supplier award\./
  );
});

test('Project Manager dashboard route has contractor authentication middleware', () => {
  const routeStart = appSource.indexOf(
    "app.get(\n  '/project-manager/dashboard'"
  );
  const routeEnd = appSource.indexOf(
    "\napp.get(\n  '/contractor/dashboard'",
    routeStart
  );
  const route = appSource.slice(routeStart, routeEnd);

  assert.equal(
    (appSource.match(/['"]\/project-manager\/dashboard['"]/g) || []).length,
    1
  );
  assert.match(route, /contractorAuth\.requireContractor/);
  assert.match(route, /hasAnyAssignedProjectRole/);
});

test('Procurement Officer dashboard remains separate and role-scoped', () => {
  const routeStart = appSource.indexOf(
    "app.get(\n  '/contractor/dashboard'"
  );
  const routeEnd = appSource.indexOf('\napp.use(', routeStart);
  const route = appSource.slice(routeStart, routeEnd);

  assert.ok(routeStart >= 0);
  assert.ok(routeEnd > routeStart);
  assert.match(route, /contractorAuth\.requireContractor/);
  assert.match(route, /PROJECT_ROLE_CODES\.PROCUREMENT_OFFICER/);
  assert.match(route, /res\.render\('contractor-dashboard'/);
  assert.match(route, /activeResources/);
  assert.match(route, /registeredSuppliers/);
  assert.match(route, /procurementRequirements/);
});
