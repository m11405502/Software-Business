const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Handlebars = require('handlebars');

const appSource = fs.readFileSync(
  path.join(__dirname, '..', 'app.js'),
  'utf8'
);
const authSource = fs.readFileSync(
  path.join(__dirname, '..', 'contractor-auth.js'),
  'utf8'
);
const detailTemplate = Handlebars.compile(fs.readFileSync(
  path.join(__dirname, '..', 'views', 'rfq-detail.handlebars'),
  'utf8'
));
const newTemplate = Handlebars.compile(fs.readFileSync(
  path.join(__dirname, '..', 'views', 'rfq-new.handlebars'),
  'utf8'
));

test('RFQ detail traces the source requirement and only renders its link for authorized users', () => {
  const rfq = {
    rfq_id: 42,
    title: 'Bridge concrete',
    requirement_id: 7,
    requirement_title: 'Original concrete scope',
    project_name: 'Bridge Project',
    response_deadline: '2026-12-30',
    status: 'DRAFT',
    status_class: 'bg-secondary'
  };
  const authorizedHtml = detailTemplate({
    rfq: { ...rfq, can_view_requirement: true },
    items: [],
    invitations: []
  });

  assert.match(authorizedHtml, /<h2 class="h4 mb-0">Bridge concrete<\/h2>/);
  assert.match(authorizedHtml, /RFQ #42/);
  assert.match(authorizedHtml, /Original Procurement Requirement/);
  assert.match(
    authorizedHtml,
    /<a href="\/requirements\/7">[\s\S]*?#7 - Original concrete scope[\s\S]*?<\/a>/
  );
  assert.doesNotMatch(authorizedHtml, /RFQ #42: Bridge concrete/);

  const unauthorizedHtml = detailTemplate({
    rfq: { ...rfq, can_view_requirement: false },
    items: [],
    invitations: []
  });
  assert.doesNotMatch(unauthorizedHtml, /href="\/requirements\/7"/);
  assert.match(unauthorizedHtml, /#7 - Original concrete scope/);
});

test('RFQ detail link is supplied only behind existing Procurement Officer project authorization', () => {
  const middlewareStart = appSource.indexOf("app.use('/rfqs',");
  const detailRouteStart = appSource.indexOf("app.get('/rfqs/:id',");
  const detailRouteEnd = appSource.indexOf(
    "app.get('/rfqs/:id/comparison',",
    detailRouteStart
  );
  assert.ok(middlewareStart >= 0);
  assert.ok(detailRouteStart > middlewareStart);

  const authorizationMiddleware = appSource.slice(
    middlewareStart,
    detailRouteStart
  );
  const detailRoute = appSource.slice(detailRouteStart, detailRouteEnd);
  assert.match(authorizationMiddleware, /contractorAuth\.hasProjectAccess/);
  assert.match(authSource, /PROJECT_ROLE_CODES\.PROCUREMENT_OFFICER/);
  assert.match(detailRoute, /r\.requirement_id, r\.title/);
  assert.match(detailRoute, /req\.title AS requirement_title/);
  assert.match(detailRoute, /can_view_requirement: true/);
});

test('new RFQ title defaults to the selected requirement and preserves customization', () => {
  const html = newTemplate({
    requirements: [{
      requirement_id: 7,
      title: 'Original concrete scope',
      project_name: 'Bridge Project'
    }],
    providers: []
  });
  assert.match(html, /data-title="Original concrete scope"/);
  assert.match(html, /id="rfqTitle"[^>]*required/);

  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'new RFQ form must render its title-default behavior');

  const listeners = {};
  const requirementSelect = {
    selectedOptions: [{ dataset: { title: '' } }],
    addEventListener(eventName, listener) {
      listeners[eventName] = listener;
    }
  };
  const titleInput = { value: '' };
  const document = {
    getElementById(id) {
      return id === 'sourceRequirement' ? requirementSelect : titleInput;
    }
  };
  vm.runInNewContext(script[1], { document });

  requirementSelect.selectedOptions = [
    { dataset: { title: 'Original concrete scope' } }
  ];
  listeners.change();
  assert.equal(titleInput.value, 'Original concrete scope');

  requirementSelect.selectedOptions = [
    { dataset: { title: 'Updated foundation scope' } }
  ];
  listeners.change();
  assert.equal(titleInput.value, 'Updated foundation scope');

  titleInput.value = 'Custom RFQ title';
  requirementSelect.selectedOptions = [
    { dataset: { title: 'Another requirement' } }
  ];
  listeners.change();
  assert.equal(titleInput.value, 'Custom RFQ title');
});
