const express = require('express');
const { body, validationResult } = require('express-validator');
const pool = require('../config/db');
const { requireAuth, requireRole } = require('../middleware/auth');
const { checkProjectChoice } = require('../middleware/projects');

const router = express.Router();

// Radio talk shows are recorded by field officers (Super Agents); officers and admins keep access too.
router.use(requireAuth, requireRole('super_agent', 'program_officer', 'admin'));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMNS = `
  r.id, r.title, r.station, to_char(r.show_date, 'YYYY-MM-DD') AS show_date, r.project_name,
  r.district_name, r.topics, r.guests, r.description, r.audio_urls, r.photo_urls,
  r.created_at, u.full_name AS recorded_by_name, r.recorded_by
`;

// keep only {url, name?, durationSeconds?} entries with a real https URL
function cleanList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && typeof x.url === 'string' && /^https:\/\//.test(x.url))
    .map((x) => ({
      url: x.url,
      name: x.name ? String(x.name).slice(0, 200) : null,
      durationSeconds: Number.isFinite(Number(x.durationSeconds)) ? Number(x.durationSeconds) : null,
    }));
}

const validators = [
  body('title').trim().notEmpty().withMessage('Show title is required'),
  body('showDate').matches(/^\d{4}-\d{2}-\d{2}$/).withMessage('Date must be YYYY-MM-DD'),
];

router.get('/', async (req, res) => {
  try {
    const params = [];
    const conditions = [];
    if (req.query.project) {
      params.push(req.query.project);
      conditions.push(`r.project_name = $${params.length}`);
    }
    if (req.user.projectNames !== null) {
      params.push(req.user.projectNames);
      conditions.push(`r.project_name = ANY($${params.length})`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await pool.query(
      `SELECT ${COLUMNS}
       FROM radio_shows r LEFT JOIN users u ON u.id = r.recorded_by
       ${where}
       ORDER BY r.show_date DESC, r.created_at DESC
       LIMIT 500`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error fetching radio shows' });
  }
});

router.post('/', validators, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

  const b = req.body;
  const problem = await checkProjectChoice(req.user, b.projectName);
  if (problem) return res.status(problem.status).json({ error: problem.error });

  try {
    const { rows } = await pool.query(
      `INSERT INTO radio_shows
        (title, station, show_date, project_name, district_name, topics, guests, description,
         audio_urls, photo_urls, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11)
       RETURNING id`,
      [
        b.title.trim(), b.station || null, b.showDate, b.projectName.trim(), b.districtName || null,
        b.topics || null, b.guests || null, b.description || null,
        JSON.stringify(cleanList(b.audioFiles)), JSON.stringify(cleanList(b.photoFiles)),
        req.user.id,
      ]
    );
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error saving radio show' });
  }
});

// Edit a show (add more audio/photos later, fix details). Only the person who recorded it,
// or an officer/admin, may change it.
router.patch('/:id', validators, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });

  const b = req.body;
  try {
    const existing = await pool.query('SELECT project_name, recorded_by FROM radio_shows WHERE id = $1', [req.params.id]);
    const show = existing.rows[0];
    if (!show) return res.status(404).json({ error: 'Radio show not found' });
    if (req.user.projectNames !== null && !req.user.projectNames.includes(show.project_name)) {
      return res.status(403).json({ error: 'You do not have access to this radio show' });
    }
    if (req.user.role === 'super_agent' && show.recorded_by !== req.user.id) {
      return res.status(403).json({ error: 'Only the person who recorded this show can edit it' });
    }

    const problem = await checkProjectChoice(req.user, b.projectName);
    if (problem) return res.status(problem.status).json({ error: problem.error });

    await pool.query(
      `UPDATE radio_shows SET title=$1, station=$2, show_date=$3, project_name=$4, district_name=$5,
         topics=$6, guests=$7, description=$8, audio_urls=$9::jsonb, photo_urls=$10::jsonb
       WHERE id=$11`,
      [
        b.title.trim(), b.station || null, b.showDate, b.projectName.trim(), b.districtName || null,
        b.topics || null, b.guests || null, b.description || null,
        JSON.stringify(cleanList(b.audioFiles)), JSON.stringify(cleanList(b.photoFiles)),
        req.params.id,
      ]
    );
    res.json({ message: 'Saved' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error updating radio show' });
  }
});

router.delete('/:id', requireRole('program_officer', 'admin'), async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  try {
    const r = await pool.query('SELECT project_name FROM radio_shows WHERE id = $1', [req.params.id]);
    if (!r.rows[0]) return res.status(404).json({ error: 'Radio show not found' });
    if (req.user.projectNames !== null && !req.user.projectNames.includes(r.rows[0].project_name)) {
      return res.status(403).json({ error: 'You do not have access to this radio show' });
    }
    await pool.query('DELETE FROM radio_shows WHERE id = $1', [req.params.id]);
    res.json({ message: 'Deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error deleting radio show' });
  }
});

module.exports = router;