const pool = require('../config/db');

/**
 * Visibility rules:
 *  - admin: sees everything, every project.
 *  - program_officer: sees every farmer group in the project(s) they are assigned to.
 *  - super_agent: sees the farmer groups they manage, in their assigned projects. They also see
 *    groups that were imported by an administrator (including the "Ungrouped" holding groups)
 *    when the group is in their own district.
 *  - agent: inherits the groups of the super agent they report to, in their assigned projects,
 *    plus administrator-imported groups in their own district.
 *
 * A person assigned to no project sees nothing.
 *
 * Attaches req.scope = { groupIds: [...] | null, unrestricted, projectNames: [...] | null }
 * where groupIds null / unrestricted true means "no restriction" (admin only).
 */
async function attachScope(req, res, next) {
  try {
    const { id, role, supervisorId, projectNames } = req.user;

    if (role === 'admin') {
      req.scope = { groupIds: null, unrestricted: true, projectNames: null };
      return next();
    }

    const projects = projectNames || [];
    if (projects.length === 0) {
      req.scope = { groupIds: [], unrestricted: false, projectNames: [] };
      return next();
    }

    let rows;
    if (role === 'program_officer') {
      ({ rows } = await pool.query(
        'SELECT id FROM farmer_groups WHERE project_name = ANY($1)',
        [projects]
      ));
    } else if (role === 'super_agent' || role === 'agent') {
      // regular agents inherit their supervising super agent's groups
      const ownerId = role === 'agent' ? supervisorId || id : id;
      const me = await pool.query('SELECT district_id FROM users WHERE id = $1', [id]);
      const myDistrict = me.rows[0] ? me.rows[0].district_id : null;
      ({ rows } = await pool.query(
        `SELECT g.id FROM farmer_groups g
         WHERE g.project_name = ANY($2)
           AND (
             g.managed_by = $1
             OR ($3::int IS NOT NULL AND g.district_id = $3
                 AND g.managed_by IN (SELECT id FROM users WHERE role = 'admin'))
           )`,
        [ownerId, projects, myDistrict]
      ));
    } else {
      rows = [];
    }

    req.scope = { groupIds: rows.map((r) => r.id), unrestricted: false, projectNames: projects };
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { attachScope };