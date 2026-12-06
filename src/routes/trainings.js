const express = require('express');
const { body, validationResult } = require('express-validator');
const pool = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { attachScope } = require('../middleware/scope');
const { checkProjectChoice } = require('../middleware/projects');

const router = express.Router();
router.use(requireAuth, attachScope);

// Trainings are recorded by field officers (Super Agents).
// Program Officers and Admins keep access as a backup.
const TRAINING_ROLES = ['super_agent', 'program_officer', 'admin'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ------------------------------------------------------------
// FARMER GROUP TRAININGS
// ------------------------------------------------------------
router.get('/', async (req, res) => {
  try {
    const params = [];
    const conditions = [];

    if (!req.scope.unrestricted) {
      if (req.scope.groupIds.length === 0) return res.json([]);
      params.push(req.scope.groupIds);
      conditions.push(`t.farmer_group_id = ANY($${params.length})`);
    }
    if (req.query.project) {
      params.push(req.query.project);
      conditions.push(`g.project_name = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const { rows } = await pool.query(
      `SELECT t.*,
              to_char(t.activity_date, 'YYYY-MM-DD') AS activity_date,
              g.name AS group_name,
              g.project_name AS project_name,
              COALESCE(d.name, gd.name) AS district_name,
              COUNT(a.id)::int AS attendee_count,
              COUNT(a.id) FILTER (WHERE b.gender = 'female')::int AS female_count,
              COUNT(a.id) FILTER (WHERE b.gender = 'male')::int AS male_count
       FROM training_sessions t
       JOIN farmer_groups g ON t.farmer_group_id = g.id
       LEFT JOIN districts d ON d.id = t.district_id
       LEFT JOIN districts gd ON gd.id = g.district_id
       LEFT JOIN training_attendance a ON a.training_session_id = t.id
       LEFT JOIN beneficiaries b ON b.id = a.beneficiary_id
       ${where}
       GROUP BY t.id, g.name, g.project_name, d.name, gd.name
       ORDER BY t.activity_date DESC, t.created_at DESC
       LIMIT 1000`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching training sessions' });
  }
});

// Who attended one farmer-group training.
router.get('/:id/attendees', async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const session = await pool.query('SELECT farmer_group_id FROM training_sessions WHERE id = $1', [req.params.id]);
    if (!session.rows[0]) return res.status(404).json({ error: 'Training not found' });
    if (!req.scope.unrestricted && !req.scope.groupIds.includes(session.rows[0].farmer_group_id)) {
      return res.status(403).json({ error: 'You do not have access to this training' });
    }
    const { rows } = await pool.query(
      `SELECT b.id, b.full_name, b.gender, b.phone,
              a.is_pwd_snapshot AS is_pwd, a.is_refugee_snapshot AS is_refugee, a.signed
       FROM training_attendance a
       JOIN beneficiaries b ON b.id = a.beneficiary_id
       WHERE a.training_session_id = $1
       ORDER BY b.full_name`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching attendees' });
  }
});

// ------------------------------------------------------------
// VILLAGE AGENT TRAININGS (trainings given TO village agents)
// These routes are declared before the farmer POST so paths never collide.
// ------------------------------------------------------------

// Does the users table have a "status" column? (checked once, then remembered)
let usersHasStatusColumn = null;
async function usersHaveStatus() {
  if (usersHasStatusColumn === null) {
    const { rows } = await pool.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_name = 'users' AND column_name = 'status' LIMIT 1`
    );
    usersHasStatusColumn = rows.length > 0;
  }
  return usersHasStatusColumn;
}

// The register of village agents who have been trained (imported from the attendance register).
router.get('/agents-trained', requireRole(...TRAINING_ROLES), async (req, res) => {
  try {
    if (!req.scope.unrestricted && !(req.scope.projectNames || []).includes('GOAL')) {
      return res.json([]);
    }
    const { rows } = await pool.query(
      `SELECT ${AGENT_COLS}
       FROM village_agent_records
       ORDER BY district_name, full_name`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching trained village agents' });
  }
});

// Clean up and validate the fields of a trained-agent record (used by add and edit).
function cleanAgentRecord(b) {
  const text = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const out = {
    full_name: text(b.full_name),
    gender: text(b.gender) ? String(b.gender).trim().toLowerCase() : null,
    date_of_birth: text(b.date_of_birth),
    phone: text(b.phone),
    id_type: text(b.id_type),
    id_number: text(b.id_number) ? String(b.id_number).trim().toUpperCase() : null,
    district_name: text(b.district_name),
    subcounty: text(b.subcounty),
    parish: text(b.parish),
    village: text(b.village),
    is_pwd: b.is_pwd === true || b.is_pwd === 'true',
    venue: text(b.venue),
    facilitators: text(b.facilitators),
    training_dates: Array.isArray(b.training_dates)
      ? [...new Set(b.training_dates.map((d) => String(d).trim()).filter(Boolean))].sort()
      : [],
  };
  if (!out.full_name) return { error: 'Name is required' };
  if (out.gender && !['male', 'female'].includes(out.gender)) return { error: 'Gender must be male or female' };
  if (out.date_of_birth && !dateRe.test(out.date_of_birth)) return { error: 'Date of birth must look like 2001-03-26' };
  if (out.training_dates.some((d) => !dateRe.test(d))) return { error: 'Training dates must look like 2026-11-23' };
  return { value: out };
}

const AGENT_COLS = `id, full_name, gender, to_char(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
  phone, id_type, id_number, district_name, subcounty, parish, village, is_pwd, venue, facilitators,
  project_name,
  (SELECT COALESCE(array_agg(to_char(d, 'YYYY-MM-DD') ORDER BY d), '{}')
     FROM unnest(training_dates) AS d) AS training_dates`;

router.post('/agents-trained', requireRole(...TRAINING_ROLES), async (req, res) => {
  const { value, error } = cleanAgentRecord(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const { rows } = await pool.query(
      `INSERT INTO village_agent_records
         (full_name, gender, date_of_birth, phone, id_type, id_number, district_name, subcounty,
          parish, village, is_pwd, training_dates, venue, facilitators)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::date[],$13,$14)
       RETURNING ${AGENT_COLS}`,
      [value.full_name, value.gender, value.date_of_birth, value.phone, value.id_type, value.id_number,
       value.district_name, value.subcounty, value.parish, value.village, value.is_pwd,
       value.training_dates, value.venue, value.facilitators]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error adding the village agent' });
  }
});

router.patch('/agents-trained/:id', requireRole(...TRAINING_ROLES), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const { value, error } = cleanAgentRecord(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const { rows } = await pool.query(
      `UPDATE village_agent_records SET
         full_name=$1, gender=$2, date_of_birth=$3, phone=$4, id_type=$5, id_number=$6,
         district_name=$7, subcounty=$8, parish=$9, village=$10, is_pwd=$11,
         training_dates=$12::date[], venue=$13, facilitators=$14
       WHERE id=$15
       RETURNING ${AGENT_COLS}`,
      [value.full_name, value.gender, value.date_of_birth, value.phone, value.id_type, value.id_number,
       value.district_name, value.subcounty, value.parish, value.village, value.is_pwd,
       value.training_dates, value.venue, value.facilitators, req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Village agent not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error saving the village agent' });
  }
});

// The list of village agents a field officer can pick attendees from.
router.get('/agent-roster', requireRole(...TRAINING_ROLES), async (req, res) => {
  try {
    const params = [];
    const conditions = [`role = 'agent'`];

    if (await usersHaveStatus()) {
      conditions.push(`COALESCE(status::text, 'active') NOT IN ('removed', 'pending', 'rejected')`);
    } else {
      conditions.push('is_active = TRUE');
    }

    // A Super Agent only sees the village agents assigned to them.
    if (req.user.role === 'super_agent') {
      params.push(req.user.id);
      conditions.push(`supervisor_id = $${params.length}`);
    }

    const { rows } = await pool.query(
      `SELECT id, full_name, phone
       FROM users
       WHERE ${conditions.join(' AND ')}
       ORDER BY full_name`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching village agents' });
  }
});

router.get('/agent', requireRole(...TRAINING_ROLES), async (req, res) => {
  try {
    const params = [];
    const conditions = [];
    if (req.user.role === 'super_agent') {
      params.push(req.user.id);
      conditions.push(`s.recorded_by = $${params.length}`);
    }
    // Only trainings from the person's own project(s) (admins see all).
    if (req.user.projectNames !== null) {
      params.push(req.user.projectNames);
      conditions.push(`s.project_name = ANY($${params.length})`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT s.*,
              to_char(s.activity_date, 'YYYY-MM-DD') AS activity_date,
              (SELECT name FROM districts dd WHERE dd.id = s.district_id) AS district_name,
              u.full_name AS recorded_by_name,
              (SELECT COUNT(*) FROM agent_training_attendance a
                WHERE a.agent_training_session_id = s.id)::int AS attendee_count
       FROM agent_training_sessions s
       LEFT JOIN users u ON u.id = s.recorded_by
       ${where}
       ORDER BY s.activity_date DESC, s.created_at DESC`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching agent trainings' });
  }
});

// Which village agents attended one village-agent training.
router.get('/agent/:id/attendees', requireRole(...TRAINING_ROLES), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const session = await pool.query(
      'SELECT project_name, recorded_by FROM agent_training_sessions WHERE id = $1',
      [req.params.id]
    );
    const s = session.rows[0];
    if (!s) return res.status(404).json({ error: 'Training not found' });
    if (req.user.projectNames !== null && !req.user.projectNames.includes(s.project_name)) {
      return res.status(403).json({ error: 'You do not have access to this training' });
    }
    if (req.user.role === 'super_agent' && s.recorded_by !== req.user.id) {
      return res.status(403).json({ error: 'You do not have access to this training' });
    }
    const { rows } = await pool.query(
      `SELECT u.id, u.full_name, u.phone
       FROM agent_training_attendance a
       JOIN users u ON u.id = a.agent_id
       WHERE a.agent_training_session_id = $1
       ORDER BY u.full_name`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching attendees' });
  }
});

router.post(
  '/agent',
  requireRole(...TRAINING_ROLES),
  [body('activityDate').notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const t = req.body;
    const agentIds = Array.isArray(t.attendance)
      ? t.attendance.map((a) => a && a.agentId).filter(Boolean)
      : [];
    if (agentIds.some((id) => !UUID_RE.test(String(id)))) {
      return res.status(400).json({ error: 'One or more attendee ids are invalid' });
    }

    const projectProblem = await checkProjectChoice(req.user, t.projectName);
    if (projectProblem) return res.status(projectProblem.status).json({ error: projectProblem.error });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const sessionResult = await client.query(
        `INSERT INTO agent_training_sessions (
          activity_date, training_topics, activity_description, activity_venue,
          district_id, facilitator_name, hard_copy_photo_url, project_name,
          recorded_by, client_uuid, synced_at
        ) VALUES (
          $1, $2, $3, $4,
          (SELECT district_id FROM users WHERE id = $5),
          $6, $7, $8,
          $5, $9, now()
        )
        ON CONFLICT (client_uuid) WHERE client_uuid IS NOT NULL DO NOTHING
        RETURNING id`,
        [
          t.activityDate,
          t.trainingTopics || null,
          t.activityDescription || null,
          t.activityVenue || null,
          req.user.id,
          t.facilitatorName || null,
          t.hardCopyPhotoUrl || null,
          t.projectName.trim(),
          t.clientUuid || null,
        ]
      );

      // Same record sent twice (e.g. a retry after a dropped connection): already saved.
      if (sessionResult.rows.length === 0) {
        await client.query('ROLLBACK');
        const existing = await pool.query(
          'SELECT id FROM agent_training_sessions WHERE client_uuid = $1',
          [t.clientUuid]
        );
        return res.status(200).json({ id: existing.rows[0]?.id, duplicate: true });
      }

      const sessionId = sessionResult.rows[0].id;

      if (agentIds.length > 0) {
        await client.query(
          `INSERT INTO agent_training_attendance (agent_training_session_id, agent_id)
           SELECT $1, u.id FROM users u
           WHERE u.id = ANY($2::uuid[]) AND u.role = 'agent'
           ON CONFLICT (agent_training_session_id, agent_id) DO NOTHING`,
          [sessionId, agentIds]
        );
      }

      await client.query('COMMIT');
      res.status(201).json({ id: sessionId });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(err);
      res.status(500).json({ error: 'Server error creating agent training session' });
    } finally {
      client.release();
    }
  }
);

// ------------------------------------------------------------
// FARMER GROUP TRAININGS: create
// ------------------------------------------------------------
router.post(
  '/',
  requireRole(...TRAINING_ROLES),
  [body('farmerGroupId').notEmpty(), body('activityDate').notEmpty()],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const t = req.body;
    if (!req.scope.unrestricted && !req.scope.groupIds.includes(t.farmerGroupId)) {
      return res.status(403).json({ error: 'You cannot record training for a group you do not manage' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const sessionResult = await client.query(
        `INSERT INTO training_sessions (
          farmer_group_id, activity_date, activity_description, training_topics,
          activity_venue, district_id, subcounty_id, village_agent_id, village_agent_phone,
          facilitator_name, recorded_by, client_uuid,
          hard_copy_photo_url,
          synced_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, $13, now())
        RETURNING id`,
        [
          t.farmerGroupId, t.activityDate, t.activityDescription || null, t.trainingTopics || null,
          t.activityVenue || null, t.districtId || null, t.subcountyId || null,
          t.villageAgentId || null, t.villageAgentPhone || null, t.facilitatorName || null,
          req.user.id, t.clientUuid || null,
          t.hardCopyPhotoUrl || null,
        ]
      );
      const sessionId = sessionResult.rows[0].id;

      if (Array.isArray(t.attendance)) {
        for (const a of t.attendance) {
          await client.query(
            `INSERT INTO training_attendance (
              training_session_id, beneficiary_id, is_pwd_snapshot, is_refugee_snapshot,
              attestation_no, signed
            ) VALUES ($1,$2,$3,$4,$5,$6)
            ON CONFLICT (training_session_id, beneficiary_id) DO NOTHING`,
            [sessionId, a.beneficiaryId, a.isPwdSnapshot || false, a.isRefugeeSnapshot || false, a.attestationNo || null, a.signed || false]
          );
        }
      }

      await client.query('COMMIT');
      res.status(201).json({ id: sessionId });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(err);
      res.status(500).json({ error: 'Server error creating training session' });
    } finally {
      client.release();
    }
  }
);

module.exports = router;