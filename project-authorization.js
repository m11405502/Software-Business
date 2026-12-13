const PROJECT_ROLE_CODES = Object.freeze({
  PROCUREMENT_OFFICER: 'PROCUREMENT_OFFICER',
  PROJECT_MANAGER: 'PROJECT_MANAGER'
});

const KNOWN_PROJECT_ROLE_CODES = Object.freeze(
  Object.values(PROJECT_ROLE_CODES)
);

async function hasAnyProjectRole(
  db,
  contractor,
  projectId,
  roleCodes,
  { forUpdate = false } = {}
) {
  if (!Array.isArray(roleCodes)) return false;
  const allowedCodes = [...new Set(roleCodes)]
    .filter(roleCode => KNOWN_PROJECT_ROLE_CODES.includes(roleCode));
  if (
    !contractor ||
    !Number.isSafeInteger(Number(projectId)) ||
    Number(projectId) < 1 ||
    !Number.isSafeInteger(Number(contractor.companyId)) ||
    Number(contractor.companyId) < 1 ||
    !Number.isSafeInteger(Number(contractor.membershipId)) ||
    Number(contractor.membershipId) < 1 ||
    !Number.isSafeInteger(Number(contractor.userId)) ||
    Number(contractor.userId) < 1 ||
    allowedCodes.length === 0
  ) {
    return false;
  }

  const placeholders = allowedCodes.map(() => '?').join(', ');
  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await db.execute(
    `SELECT p.project_id
     FROM projects p
     JOIN project_assignments pa ON pa.project_id = p.project_id
     JOIN company_memberships cm
       ON cm.membership_id = pa.membership_id
      AND cm.company_id = p.company_id
     JOIN roles r ON r.role_id = pa.role_id
     WHERE p.project_id = ?
       AND p.company_id = ?
       AND p.status = 'ACTIVE'
       AND cm.membership_id = ?
       AND cm.user_id = ?
       AND cm.status = 'ACTIVE'
       AND r.scope = 'PROJECT'
       AND r.role_code IN (${placeholders})
     LIMIT 1${lockClause}`,
    [
      Number(projectId),
      Number(contractor.companyId),
      Number(contractor.membershipId),
      Number(contractor.userId),
      ...allowedCodes
    ]
  );
  return rows.length === 1;
}

async function hasProjectRole(
  db,
  contractor,
  projectId,
  roleCode,
  options
) {
  return hasAnyProjectRole(db, contractor, projectId, [roleCode], options);
}

async function findProjectRoleAssignment(
  db,
  contractor,
  projectId,
  roleCode,
  { forUpdate = false } = {}
) {
  if (
    !KNOWN_PROJECT_ROLE_CODES.includes(roleCode) ||
    !contractor ||
    !Number.isSafeInteger(Number(projectId)) ||
    Number(projectId) < 1 ||
    !Number.isSafeInteger(Number(contractor.companyId)) ||
    Number(contractor.companyId) < 1 ||
    !Number.isSafeInteger(Number(contractor.membershipId)) ||
    Number(contractor.membershipId) < 1 ||
    !Number.isSafeInteger(Number(contractor.userId)) ||
    Number(contractor.userId) < 1
  ) {
    return null;
  }

  const lockClause = forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await db.execute(
    `SELECT pa.assignment_id, p.project_id
     FROM projects p
     JOIN project_assignments pa ON pa.project_id = p.project_id
     JOIN company_memberships cm
       ON cm.membership_id = pa.membership_id
      AND cm.company_id = p.company_id
     JOIN roles r ON r.role_id = pa.role_id
     WHERE p.project_id = ?
       AND p.company_id = ?
       AND p.status = 'ACTIVE'
       AND cm.membership_id = ?
       AND cm.user_id = ?
       AND cm.status = 'ACTIVE'
       AND r.scope = 'PROJECT'
       AND r.role_code = ?
     LIMIT 1${lockClause}`,
    [
      Number(projectId),
      Number(contractor.companyId),
      Number(contractor.membershipId),
      Number(contractor.userId),
      roleCode
    ]
  );
  return rows[0] || null;
}

async function hasAnyAssignedProjectRole(db, contractor, roleCodes) {
  if (!Array.isArray(roleCodes)) return false;
  const allowedCodes = [...new Set(roleCodes)]
    .filter(roleCode => KNOWN_PROJECT_ROLE_CODES.includes(roleCode));
  if (
    !contractor ||
    !Number.isSafeInteger(Number(contractor.companyId)) ||
    Number(contractor.companyId) < 1 ||
    !Number.isSafeInteger(Number(contractor.membershipId)) ||
    Number(contractor.membershipId) < 1 ||
    !Number.isSafeInteger(Number(contractor.userId)) ||
    Number(contractor.userId) < 1 ||
    allowedCodes.length === 0
  ) {
    return false;
  }

  const placeholders = allowedCodes.map(() => '?').join(', ');
  const [rows] = await db.execute(
    `SELECT p.project_id
     FROM projects p
     JOIN project_assignments pa ON pa.project_id = p.project_id
     JOIN company_memberships cm
       ON cm.membership_id = pa.membership_id
      AND cm.company_id = p.company_id
     JOIN roles r ON r.role_id = pa.role_id
     WHERE p.company_id = ?
       AND p.status = 'ACTIVE'
       AND cm.membership_id = ?
       AND cm.user_id = ?
       AND cm.status = 'ACTIVE'
       AND r.scope = 'PROJECT'
       AND r.role_code IN (${placeholders})
     LIMIT 1`,
    [
      Number(contractor.companyId),
      Number(contractor.membershipId),
      Number(contractor.userId),
      ...allowedCodes
    ]
  );
  return rows.length === 1;
}

module.exports = {
  PROJECT_ROLE_CODES,
  hasAnyProjectRole,
  hasAnyAssignedProjectRole,
  hasProjectRole,
  findProjectRoleAssignment
};
