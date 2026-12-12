const express = require('express');

const PAGE_SIZE = 20;
const positiveId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const text = value => typeof value === 'string' ? value.trim() : '';

module.exports = function resourceRoutes(db) {
  const router = express.Router();

  async function options(req) {
    const [[categories], [classifications], [units]] = await Promise.all([
      db.execute('SELECT category_id, category_name FROM resource_categories ORDER BY category_id'),
      db.execute(`SELECT classification_id, category_id, classification_name
        FROM resource_classifications WHERE company_id = ? AND is_active = 1
        ORDER BY classification_name, classification_id`,
        [req.contractor.companyId]),
      db.execute('SELECT unit_id, unit_code, unit_name FROM units ORDER BY unit_code')
    ]);
    return { categories, classifications, units };
  }

  function marked(rows, key, selected) {
    return rows.map(row => ({ ...row, selected: String(row[key]) === String(selected) }));
  }

  async function renderNew(
    res, req, values = {}, error = '', status = 200, quickAdd = false
  ) {
    const data = await options(req);
    return res.status(status).render('resource-new', {
      categories: marked(data.categories, 'category_id', values.category_id),
      classifications: marked(data.classifications, 'classification_id', values.classification_id),
      units: marked(data.units, 'unit_id', values.unit_id),
      values, error, quickAdd
    });
  }

  router.get('/', async (req, res) => {
    try {
      const q = text(req.query.q).slice(0, 500);
      const categoryId = positiveId(req.query.category);
      const classificationId = positiveId(req.query.classification);
      const status = ['active', 'inactive', 'all'].includes(req.query.status) ? req.query.status : 'active';
      const requestedPage = positiveId(req.query.page) || 1;
      const data = await options(req);
      const where = ['r.company_id = ?'];
      const params = [req.contractor.companyId];
      if (q) { where.push('(LOCATE(?, r.resource_name) > 0 OR LOCATE(?, COALESCE(r.source_material_id, \'\')) > 0)'); params.push(q, q); }
      if (categoryId) { where.push('c.category_id = ?'); params.push(categoryId); }
      if (classificationId) { where.push('c.classification_id = ?'); params.push(classificationId); }
      if (status === 'active') where.push('r.is_active = 1 AND c.is_active = 1');
      if (status === 'inactive') where.push('(r.is_active = 0 OR c.is_active = 0)');
      const from = `FROM resources r
        JOIN resource_classifications c ON c.classification_id = r.classification_id AND c.company_id = r.company_id
        JOIN resource_categories rc ON rc.category_id = c.category_id
        JOIN units u ON u.unit_id = r.unit_id WHERE ${where.join(' AND ')}`;
      const [[count]] = await db.execute(`SELECT COUNT(*) AS total ${from}`, params);
      const total = Number(count.total);
      const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * PAGE_SIZE;
      const [resources] = await db.execute(`SELECT r.resource_id, r.resource_name, r.source_material_id,
        rc.category_name, c.classification_name, u.unit_code,
        r.is_active AS resource_active, c.is_active AS classification_active,
        (r.is_active = 1 AND c.is_active = 1) AS active
        ${from} ORDER BY rc.category_id, c.classification_name, r.resource_name, r.resource_id LIMIT ? OFFSET ?`,
        [...params, PAGE_SIZE, offset]);
      const [summary] = await db.execute(`SELECT rc.category_name, COUNT(r.resource_id) AS total
        FROM resource_categories rc LEFT JOIN resource_classifications c
        ON c.category_id = rc.category_id AND c.company_id = ? AND c.is_active = 1
        LEFT JOIN resources r ON r.classification_id = c.classification_id AND r.company_id = c.company_id AND r.is_active = 1
        GROUP BY rc.category_id, rc.category_name ORDER BY rc.category_id`,
        [req.contractor.companyId]);
      function pageUrl(p) {
        const query = new URLSearchParams({ q, status, page: String(p) });
        if (categoryId) query.set('category', String(categoryId));
        if (classificationId) query.set('classification', String(classificationId));
        return '/resources?' + query.toString();
      }
      res.render('resources', {
        resources, summary, total, page, totalPages, q,
        categories: marked(data.categories, 'category_id', categoryId),
        classifications: marked(data.classifications, 'classification_id', classificationId),
        statuses: marked([{value:'active',label:'Active'}, {value:'inactive',label:'Inactive'}, {value:'all',label:'All statuses'}], 'value', status),
        first: total ? offset + 1 : 0, last: Math.min(offset + PAGE_SIZE, total),
        previousUrl: page > 1 ? pageUrl(page - 1) : '', nextUrl: page < totalPages ? pageUrl(page + 1) : '',
        saved: req.query.saved === '1',
        updated: req.query.updated === '1',
        deactivated: req.query.deactivated === '1',
        reactivated: req.query.reactivated === '1',
        actionError: req.query.actionError === '1'
      });
    } catch (error) {
      console.error('Resource list error:', error.code || error.name);
      res.status(500).send('Could not load Resource Master.');
    }
  });

  router.get('/new', async (req, res) => {
    const quickAdd = req.query.quick_add === '1';
    try {
      if (!quickAdd) return await renderNew(res, req);

      const categoryId = positiveId(req.query.category_id);
      const classificationId = positiveId(req.query.classification_id);
      if (!categoryId || !classificationId) {
        return res.status(400).send('Invalid Quick Add category or classification.');
      }

      const [classifications] = await db.execute(
        `SELECT classification_id
         FROM resource_classifications
         WHERE classification_id = ? AND company_id = ?
           AND category_id = ? AND is_active = 1`,
        [classificationId, req.contractor.companyId, categoryId]
      );
      if (classifications.length === 0) {
        return res.status(400).send(
          'Quick Add requires an active classification in the selected category.'
        );
      }

      const values = {
        category_id: String(categoryId),
        classification_id: String(classificationId),
        quick_add: '1',
        quick_add_category_id: String(categoryId),
        quick_add_classification_id: String(classificationId)
      };
      return await renderNew(res, req, values, '', 200, true);
    } catch (error) {
      console.error('Resource form error:', error.code || error.name);
      return res.status(500).send('Could not load resource form.');
    }
  });

  router.post('/', async (req, res) => {
    const body = req.body || {};
    const values = Object.fromEntries([
      'category_id', 'classification_id', 'new_classification', 'unit_id',
      'resource_name', 'description', 'quick_add',
      'quick_add_category_id', 'quick_add_classification_id'
    ].map(key => [key, text(body[key])]));
    const categoryId = positiveId(values.category_id);
    const classificationId = positiveId(values.classification_id);
    const unitId = positiveId(values.unit_id);
    const quickAdd = values.quick_add === '1';
    const quickAddCategoryId = positiveId(values.quick_add_category_id);
    const quickAddClassificationId =
      positiveId(values.quick_add_classification_id);
    const length = str => Array.from(str).length;
    let connection;
    let formError = '';
    let status = 400;
    try {
      if (!categoryId || !unitId || !values.resource_name || length(values.resource_name) > 500 || length(values.description) > 2000 || length(values.new_classification) > 150 || (values.classification_id && !classificationId) || Boolean(classificationId) === Boolean(values.new_classification)) {
        return await renderNew(
          res, req, values,
          'Select a category and unit, enter a resource name, and choose either an existing or a new classification.',
          400, quickAdd
        );
      }
      if (quickAdd &&
          (!quickAddCategoryId || !quickAddClassificationId ||
           categoryId !== quickAddCategoryId ||
           classificationId !== quickAddClassificationId ||
           values.new_classification)) {
        return await renderNew(
          res, req, values,
          'Quick Add must use the category and classification selected in the requirement.',
          400, true
        );
      }
      connection = await db.getConnection();
      await connection.beginTransaction();
      const [categories] = await connection.execute('SELECT category_id FROM resource_categories WHERE category_id = ?', [categoryId]);
      const [units] = await connection.execute('SELECT unit_id FROM units WHERE unit_id = ?', [unitId]);
      let chosenId = classificationId;
      if (!categories.length || !units.length) {
        formError = 'Category or unit is not available.';
      } else if (classificationId) {
        const [rows] = await connection.execute(`SELECT classification_id FROM resource_classifications
          WHERE classification_id = ? AND company_id = ? AND category_id = ? AND is_active = 1 FOR UPDATE`,
          [classificationId, req.contractor.companyId, categoryId]);
        if (!rows.length) formError = 'Choose an active classification in the selected category.';
      } else {
        const [rows] = await connection.execute(`SELECT classification_id, is_active FROM resource_classifications
          WHERE company_id = ? AND category_id = ? AND classification_name = ? FOR UPDATE`,
          [req.contractor.companyId, categoryId, values.new_classification]);
        if (rows.length) {
          if (Number(rows[0].is_active) !== 1) formError = 'That classification is inactive. Contact the catalogue administrator.';
          else chosenId = rows[0].classification_id;
        } else {
          const [result] = await connection.execute(`INSERT INTO resource_classifications
            (company_id, category_id, classification_name) VALUES (?, ?, ?)`,
            [req.contractor.companyId, categoryId, values.new_classification]);
          chosenId = result.insertId;
        }
      }
      if (!formError) {
        // source_material_id is NULL for manually created records.
        await connection.execute(`INSERT INTO resources
          (company_id, classification_id, unit_id, resource_name, description)
          VALUES (?, ?, ?, ?, ?)`,
          [req.contractor.companyId, chosenId, unitId, values.resource_name, values.description || null]);
        await connection.commit();
        return res.redirect(303, '/resources?saved=1');
      }
      await connection.rollback();
    } catch (error) {
      if (connection) { try { await connection.rollback(); } catch (rollbackError) { console.error('Resource rollback error:', rollbackError.code || rollbackError.name); } }
      if (error.code === 'ER_DUP_ENTRY') {
        formError = 'A resource with this name, classification and unit already exists, or the classification was just created. Search the catalogue and try again.';
        status = 409;
      } else {
        console.error('Resource create error:', error.code || error.name);
        formError = 'Could not save the resource. Please try again.';
        status = 500;
      }
    } finally {
      if (connection) connection.release();
    }
    try { return await renderNew(res, req, values, formError, status, quickAdd); }
    catch (error) { console.error('Resource form error:', error.code || error.name); return res.status(500).send('Could not load resource form.'); }
  });


  async function findResource(id, req, connection = db, lock = false) {
    const [rows] = await connection.execute(`SELECT r.resource_id, r.resource_name,
      r.description, r.source_material_id, r.unit_id, r.classification_id,
      c.category_id, r.is_active, c.is_active AS classification_active
      FROM resources r JOIN resource_classifications c
        ON c.classification_id = r.classification_id AND c.company_id = r.company_id
      WHERE r.resource_id = ? AND r.company_id = ?${lock ? ' FOR UPDATE' : ''}`,
      [id, req.contractor.companyId]);
    return rows[0];
  }

  async function isReferenced(id, connection = db) {
    const [rows] = await connection.execute(
      'SELECT 1 FROM requirement_items WHERE resource_id = ? LIMIT 1', [id]);
    return rows.length > 0;
  }

  async function renderEdit(
    res, req, resource, values, error = '', status = 200
  ) {
    const data = await options(req);
    const referenced = await isReferenced(resource.resource_id);
    if (referenced) values = { ...resource, description: values.description };
    // Preserve the current classification in the form even if it is inactive.
    if (!data.classifications.some(c => String(c.classification_id) === String(resource.classification_id))) {
      const [rows] = await db.execute(`SELECT classification_id, category_id,
        CONCAT(classification_name, ' (inactive)') AS classification_name
        FROM resource_classifications WHERE classification_id = ? AND company_id = ?`,
        [resource.classification_id, req.contractor.companyId]);
      data.classifications.push(...rows);
    }
    return res.status(status).render('resource-edit', {
      resource, values, error, referenced,
      categories: marked(data.categories, 'category_id', values.category_id),
      classifications: marked(data.classifications, 'classification_id', values.classification_id),
      units: marked(data.units, 'unit_id', values.unit_id)
    });
  }

  router.get('/:id/edit', async (req, res) => {
    try {
      const id = positiveId(req.params.id);
      const resource = id && await findResource(id, req);
      if (!resource) return res.status(404).send('Resource not found.');
      return await renderEdit(res, req, resource, resource);
    } catch (error) {
      console.error('Resource edit error:', error.code || error.name);
      return res.status(500).send('Could not load resource.');
    }
  });

  router.post('/:id/update', async (req, res) => {
    const id = positiveId(req.params.id);
    if (!id) return res.status(404).send('Resource not found.');
    const body = req.body || {};
    const values = Object.fromEntries(['category_id','classification_id','unit_id','resource_name','description'].map(key => [key, text(body[key])]));
    const categoryId = positiveId(values.category_id);
    const classificationId = positiveId(values.classification_id);
    const unitId = positiveId(values.unit_id);
    let connection, resource, formError, status = 400;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();
      resource = await findResource(id, req, connection, true);
      if (!resource) { await connection.rollback(); return res.status(404).send('Resource not found.'); }
      const referenced = await isReferenced(id, connection);
      const changed = String(resource.category_id) !== String(categoryId) ||
        String(resource.classification_id) !== String(classificationId) ||
        String(resource.unit_id) !== String(unitId) || resource.resource_name !== values.resource_name;
      if (!categoryId || !classificationId || !unitId || !values.resource_name ||
          Array.from(values.resource_name).length > 500 || Array.from(values.description).length > 2000) {
        formError = 'Enter a valid name, category, classification and unit.';
      } else if (referenced && changed) {
        formError = 'This resource is used in procurement requirements. Only its description may be changed.';
        status = 409;
      } else {
        const [classes] = await connection.execute(`SELECT classification_id, is_active
          FROM resource_classifications WHERE company_id = ? AND classification_id = ? AND category_id = ? FOR UPDATE`,
          [req.contractor.companyId, classificationId, categoryId]);
        const [units] = await connection.execute('SELECT unit_id FROM units WHERE unit_id = ?', [unitId]);
        if (!classes.length || !units.length || (Number(classes[0].is_active) !== 1 && changed)) {
          formError = 'Choose a valid classification in the selected category and a valid unit.';
        } else {
          await connection.execute(`UPDATE resources SET classification_id = ?, unit_id = ?,
            resource_name = ?, description = ? WHERE resource_id = ? AND company_id = ?`,
            [classificationId, unitId, values.resource_name, values.description || null, id, req.contractor.companyId]);
          await connection.commit();
          return res.redirect(303, '/resources?updated=1');
        }
      }
      await connection.rollback();
    } catch (error) {
      if (connection) { try { await connection.rollback(); } catch (rollbackError) { console.error('Resource rollback error:', rollbackError.code || rollbackError.name); } }
      if (error.code === 'ER_DUP_ENTRY' || error.code === 'ER_ROW_IS_REFERENCED_2') {
        formError = 'Duplicate resource or existing procurement references prevent this update.'; status = 409;
      } else {
        console.error('Resource update error:', error.code || error.name);
        formError = 'Could not update the resource. Please try again.'; status = 500;
      }
    } finally { if (connection) connection.release(); }
    if (!resource) return res.status(500).send('Could not load resource.');
    try { return await renderEdit(res, req, resource, values, formError, status); }
    catch (error) { console.error('Resource edit form error:', error.code || error.name); return res.status(500).send('Could not load resource form.'); }
  });

  async function changeStatus(req, res, active) {
    const id = positiveId(req.params.id);
    if (!id) return res.status(404).send('Resource not found.');
    try {
      const [result] = await db.execute(`UPDATE resources r JOIN resource_classifications c
        ON c.classification_id = r.classification_id AND c.company_id = r.company_id
        SET r.is_active = ? WHERE r.resource_id = ? AND r.company_id = ?
        ${active ? 'AND c.is_active = 1' : ''}`,
        [active, id, req.contractor.companyId]);
      if (!result.affectedRows) return res.redirect(303, '/resources?status=all&actionError=1');
      return res.redirect(303, active ? '/resources?reactivated=1' : '/resources?status=inactive&deactivated=1');
    } catch (error) {
      console.error('Resource status error:', error.code || error.name);
      return res.status(500).send('Could not change resource status.');
    }
  }
  router.post('/:id/deactivate', (req, res) => changeStatus(req, res, 0));
  router.post('/:id/activate', (req, res) => changeStatus(req, res, 1));

  return router;
};
