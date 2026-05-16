const express = require('express');
const router = express.Router();
const { isAuthenticated, authenticateJWT } = require('./auth');
const pdfAgentService = require('../services/pdfAgentService');
const paperlessService = require('../services/paperlessService');
const config = require('../config/config');

router.get('/agent', isAuthenticated, async (req, res) => {
  try {
    paperlessService.initialize();
    let recentDocuments = [];
    try {
      const docs = await paperlessService.getAllDocuments();
      recentDocuments = docs.slice(0, 20).map(d => ({ id: d.id, title: d.title }));
    } catch (err) {
      console.warn('[AGENT] Could not fetch recent documents:', err.message);
    }

    res.render('agent', {
      version: config.PAPERLESS_AI_VERSION,
      recentDocuments,
      googleDriveConfigured: !!(process.env.GOOGLE_SERVICE_ACCOUNT_JSON && process.env.GOOGLE_DRIVE_FOLDER_ID),
      notionConfigured: !!(process.env.NOTION_API_KEY && process.env.NOTION_DATABASE_ID)
    });
  } catch (error) {
    console.error('[AGENT] Error rendering agent view:', error);
    res.status(500).send('Error loading PDF Agent');
  }
});

router.post('/api/agent/process', authenticateJWT, async (req, res) => {
  const { document_id } = req.body;

  if (!document_id || isNaN(parseInt(document_id, 10))) {
    return res.status(400).json({ error: 'Valid document_id is required' });
  }

  try {
    const result = await pdfAgentService.processDocument(parseInt(document_id, 10));
    res.json({ success: true, result });
  } catch (error) {
    console.error('[AGENT] Processing error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
