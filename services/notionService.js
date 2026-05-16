const axios = require('axios');
const config = require('../config/config');

class NotionService {
  constructor() {
    this.client = null;
  }

  isConfigured() {
    return !!(config.notion && config.notion.apiKey && config.notion.databaseId);
  }

  _init() {
    if (!config.notion.apiKey) throw new Error('Notion API key not configured');
    this.client = axios.create({
      baseURL: 'https://api.notion.com/v1',
      headers: {
        Authorization: `Bearer ${config.notion.apiKey}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json'
      }
    });
  }

  async createDocumentPage(parsedData, driveFileInfo) {
    if (!this.client) this._init();
    const databaseId = config.notion.databaseId;
    if (!databaseId) throw new Error('Notion database ID not configured');

    const driveLink = driveFileInfo && driveFileInfo.webViewLink ? driveFileInfo.webViewLink : null;

    const properties = {};

    properties['Name'] = {
      title: [{ text: { content: parsedData.title || 'Untitled Document' } }]
    };

    if (parsedData.correspondent) {
      properties['Correspondent'] = {
        rich_text: [{ text: { content: parsedData.correspondent } }]
      };
    }

    if (parsedData.tags && parsedData.tags.length > 0) {
      properties['Tags'] = {
        multi_select: parsedData.tags.map(tag => ({ name: tag }))
      };
    }

    if (parsedData.document_date) {
      properties['Document Date'] = {
        date: { start: parsedData.document_date }
      };
    }

    if (parsedData.language) {
      properties['Language'] = {
        rich_text: [{ text: { content: parsedData.language } }]
      };
    }

    if (parsedData.document_type) {
      properties['Document Type'] = {
        rich_text: [{ text: { content: parsedData.document_type } }]
      };
    }

    if (driveLink) {
      properties['Google Drive'] = { url: driveLink };
    }

    if (parsedData.paperless_id) {
      properties['Paperless ID'] = {
        number: parseInt(parsedData.paperless_id, 10)
      };
    }

    const response = await this.client.post('/pages', {
      parent: { database_id: databaseId },
      properties
    });

    return response.data;
  }
}

module.exports = new NotionService();
