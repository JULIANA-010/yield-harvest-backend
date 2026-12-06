const express = require('express');
const pool = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { checkProjectChoice } = require('../middleware/projects');

const router = express.Router();

// Field activities (trainings, demo establishment, etc.) are recorded by field officers (Super Agents).
// Program Officers and Admins can see and manage everything.
router.use(requireAuth, requireRole('super_agent', 'program_officer', 'admin'));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const COLUMNS = `
  a.id, a.activity_type, a.activity_name, to_char(a.activity_date, 'YYYY-MM-DD') AS activity_date,
  a.district_name, a.subcounty, a.parish, a.village, a.venue, a.group_name, a.facilitator,
  a.females, a.males, a.female_pwds, a.male_pwds, a.refugees_female, a.refugees_male,
  a.total_participants, a.notes, a.project_name, a.source, a.recorded_by,
  u.full_name AS recorded_by_name
`;

// Only the person's own project(s); admins see everything.
function projectFilter(req, params, alias = 'a') {
  const conditions = [];
  if (req.query.project) {
    params.push(req.query.project);
    conditions.push(`${alias}.project_name = $${params.length}`);
  }
  if (req.user.projectNames !== null) {
    params.push(req.user.projectNames);
    conditions.push(`${alias}.project_name = ANY($${params.length})`);
  }
  return conditions;
}

router.get('/', async (req, res) => {
  try {
    const params = [];
    const conditions = projectFilter(req, params);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT ${COLUMNS}
       FROM field_activities a LEFT JOIN users u ON u.id = a.recorded_by
       ${where}
       ORDER BY a.activity_date DESC, a.created_at DESC
       LIMIT 2000`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching activities' });
  }
});

// Totals: overall, per activity (with a district breakdown) and per district.
router.get('/summary', async (req, res) => {
  try {
    const params = [];
    const conditions = projectFilter(req, params);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const overall = await pool.query(
      `SELECT COUNT(*)::int AS sessions,
              COALESCE(SUM(a.total_participants), 0)::int AS total,
              COALESCE(SUM(a.females), 0)::int AS females,
              COALESCE(SUM(a.males), 0)::int AS males
       FROM field_activities a ${where}`,
      params
    );
    const byActivity = await pool.query(
      `SELECT a.activity_type, a.activity_name,
              COUNT(*)::int AS sessions,
              COALESCE(SUM(a.total_participants), 0)::int AS total,
              COALESCE(SUM(a.females), 0)::int AS females,
              COALESCE(SUM(a.males), 0)::int AS males,
              to_char(MIN(a.activity_date), 'YYYY-MM-DD') AS first_date,
              to_char(MAX(a.activity_date), 'YYYY-MM-DD') AS last_date
       FROM field_activities a ${where}
       GROUP BY a.activity_type, a.activity_name
       ORDER BY sessions DESC, a.activity_name`,
      params
    );
    const byActivityDistrict = await pool.query(
      `SELECT a.activity_name, COALESCE(a.district_name, 'Not stated') AS district_name,
              COUNT(*)::int AS sessions,
              COALESCE(SUM(a.total_participants), 0)::int AS total
       FROM field_activities a ${where}
       GROUP BY a.activity_name, COALESCE(a.district_name, 'Not stated')
       ORDER BY a.activity_name, district_name`,
      params
    );
    const byDistrict = await pool.query(
      `SELECT COALESCE(a.district_name, 'Not stated') AS district_name,
              COUNT(*)::int AS sessions,
              COALESCE(SUM(a.total_participants), 0)::int AS total,
              COALESCE(SUM(a.females), 0)::int AS females,
              COALESCE(SUM(a.males), 0)::int AS males
       FROM field_activities a ${where}
       GROUP BY COALESCE(a.district_name, 'Not stated')
       ORDER BY total DESC`,
      params
    );

    const districtsByActivity = {};
    byActivityDistrict.rows.forEach((r) => {
      (districtsByActivity[r.activity_name] = districtsByActivity[r.activity_name] || []).push({
        district_name: r.district_name,
        sessions: r.sessions,
        total: r.total,
      });
    });

    res.json({
      overall: overall.rows[0],
      byActivity: byActivity.rows.map((r) => ({ ...r, districts: districtsByActivity[r.activity_name] || [] })),
      byDistrict: byDistrict.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error building the activity totals' });
  }
});

// Clean up and validate one activity submitted from the form.
function cleanActivity(b) {
  const text = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
  const count = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const out = {
    activity_type: text(b.activityType) || 'Training',
    activity_name: text(b.activityName),
    activity_date: text(b.activityDate),
    district_name: text(b.districtName),
    subcounty: text(b.subcounty),
    parish: text(b.parish),
    village: text(b.village),
    venue: text(b.venue),
    group_name: text(b.groupName),
    facilitator: text(b.facilitator),
    females: count(b.females),
    males: count(b.males),
    female_pwds: count(b.femalePwds),
    male_pwds: count(b.malePwds),
    refugees_female: count(b.refugeesFemale),
    refugees_male: count(b.refugeesMale),
    notes: text(b.notes),
    project_name: text(b.projectName),
  };
  if (!out.activity_name) return { error: 'Please choose or type the activity' };
  if (!out.activity_date || !DATE_RE.test(out.activity_date)) return { error: 'Date must look like 2026-11-23' };
  if (!out.district_name) return { error: 'Please choose the district' };
  out.total_participants = out.females + out.males;
  return { value: out };
}

const PARAMS = (v) => [
  v.activity_type, v.activity_name, v.activity_date, v.district_name, v.subcounty, v.parish, v.village,
  v.venue, v.group_name, v.facilitator, v.females, v.males, v.female_pwds, v.male_pwds,
  v.refugees_female, v.refugees_male, v.total_participants, v.notes, v.project_name,
];

router.post('/', async (req, res) => {
  const { value, error } = cleanActivity(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const problem = await checkProjectChoice(req.user, value.project_name);
    if (problem) return res.status(problem.status).json({ error: problem.error });

    const { rows } = await pool.query(
      `INSERT INTO field_activities
         (activity_type, activity_name, activity_date, district_name, subcounty, parish, village,
          venue, group_name, facilitator, females, males, female_pwds, male_pwds,
          refugees_female, refugees_male, total_participants, notes, project_name, recorded_by, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'app')
       RETURNING id`,
      [...PARAMS(value), req.user.id]
    );
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error saving the activity' });
  }
});

router.patch('/:id', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const { value, error } = cleanActivity(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const existing = await pool.query(
      'SELECT recorded_by, project_name FROM field_activities WHERE id = $1',
      [req.params.id]
    );
    const row = existing.rows[0];
    if (!row) return res.status(404).json({ error: 'Activity not found' });
    // Field officers can change their own records; officers and admins can change any.
    if (req.user.role === 'super_agent' && row.recorded_by !== req.user.id) {
      return res.status(403).json({ error: 'You can only edit activities you recorded yourself' });
    }
    if (req.user.projectNames !== null && !req.user.projectNames.includes(row.project_name)) {
      return res.status(403).json({ error: 'You do not have access to this activity' });
    }
    const problem = await checkProjectChoice(req.user, value.project_name);
    if (problem) return res.status(problem.status).json({ error: problem.error });

    await pool.query(
      `UPDATE field_activities SET
         activity_type=$1, activity_name=$2, activity_date=$3, district_name=$4, subcounty=$5,
         parish=$6, village=$7, venue=$8, group_name=$9, facilitator=$10, females=$11, males=$12,
         female_pwds=$13, male_pwds=$14, refugees_female=$15, refugees_male=$16,
         total_participants=$17, notes=$18, project_name=$19
       WHERE id=$20`,
      [...PARAMS(value), req.params.id]
    );
    res.json({ id: req.params.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error saving the activity' });
  }
});

router.delete('/:id', requireRole('program_officer', 'admin'), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const { rowCount } = await pool.query('DELETE FROM field_activities WHERE id = $1', [req.params.id]);
    if (rowCount === 0) return res.status(404).json({ error: 'Activity not found' });
    res.json({ deleted: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error deleting the activity' });
  }
});

module.exports = router;