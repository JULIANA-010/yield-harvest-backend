const express = require('express');
const multer = require('multer');
const cloudinary = require('../config/cloudinary');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new Error('Only image files are allowed'));
    }
    cb(null, true);
  },
});

// Radio show recordings can be large (a 30 minute show is roughly 15-30 MB as mp3/m4a).
const AUDIO_EXTENSIONS = /\.(mp3|m4a|aac|wav|ogg|opus|amr|3gp|mp4|wma|flac)$/i;
const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 40 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const looksLikeAudio =
      file.mimetype.startsWith('audio/') ||
      file.mimetype === 'video/mp4' ||
      file.mimetype === 'application/octet-stream' ||
      AUDIO_EXTENSIONS.test(file.originalname || '');
    if (!looksLikeAudio) {
      return cb(new Error('Only audio files are allowed'));
    }
    cb(null, true);
  },
});

router.post('/photo', requireAuth, upload.single('photo'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No photo file was received' });
  }

  try {
    const base64 = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

    // ?folder=radio keeps radio show photos apart from beneficiary photos in Cloudinary
    const folder = req.query.folder === 'radio' ? 'yield-harvest/radio' : 'yield-harvest/beneficiaries';

    const result = await cloudinary.uploader.upload(base64, {
      folder,
      resource_type: 'image',
      transformation: [{ width: 1000, height: 1000, crop: 'limit', quality: 'auto' }],
    });

    res.json({ url: result.secure_url, publicId: result.public_id });
  } catch (err) {
    console.error('Cloudinary upload error:', err);
    res.status(500).json({ error: 'Failed to upload photo' });
  }
});

// Cloudinary stores audio under resource_type "video".
router.post('/audio', requireAuth, uploadAudio.single('audio'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file was received' });
  }

  const stream = cloudinary.uploader.upload_stream(
    { folder: 'yield-harvest/radio-audio', resource_type: 'video' },
    (err, result) => {
      if (err) {
        console.error('Cloudinary audio upload error:', err);
        return res.status(500).json({ error: 'Failed to upload audio' });
      }
      res.json({
        url: result.secure_url,
        publicId: result.public_id,
        durationSeconds: result.duration ? Math.round(result.duration) : null,
      });
    }
  );
  stream.end(req.file.buffer);
});

router.use((err, req, res, next) => {
  if (
    err instanceof multer.MulterError ||
    err.message === 'Only image files are allowed' ||
    err.message === 'Only audio files are allowed'
  ) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large' : err.message;
    return res.status(400).json({ error: message });
  }
  next(err);
});

module.exports = router;