const axios = require('axios');
const jwt = require('jsonwebtoken');
const config = require('../config/config');

class GoogleDriveService {
  constructor() {
    this.accessToken = null;
    this.tokenExpiry = null;
  }

  isConfigured() {
    return !!(config.googleDrive && config.googleDrive.serviceAccount && config.googleDrive.serviceAccount.client_email);
  }

  async getAccessToken() {
    if (this.accessToken && this.tokenExpiry && Date.now() < this.tokenExpiry) {
      return this.accessToken;
    }

    const serviceAccount = config.googleDrive.serviceAccount;
    if (!serviceAccount || !serviceAccount.client_email || !serviceAccount.private_key) {
      throw new Error('Google Drive service account credentials not configured');
    }

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/drive.file',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now
    };

    const signedJwt = jwt.sign(payload, serviceAccount.private_key, { algorithm: 'RS256' });

    const response = await axios.post('https://oauth2.googleapis.com/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signedJwt
    });

    this.accessToken = response.data.access_token;
    this.tokenExpiry = Date.now() + (response.data.expires_in - 60) * 1000;
    return this.accessToken;
  }

  async uploadFile(fileBuffer, fileName, mimeType = 'application/pdf') {
    const token = await this.getAccessToken();
    const folderId = config.googleDrive.folderId;

    const metadata = JSON.stringify({
      name: fileName,
      ...(folderId ? { parents: [folderId] } : {})
    });

    const boundary = '-------PAPERLESSAI314159265';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelimiter = `\r\n--${boundary}--`;

    const body = Buffer.concat([
      Buffer.from(`${delimiter}Content-Type: application/json\r\n\r\n${metadata}`),
      Buffer.from(`${delimiter}Content-Type: ${mimeType}\r\n\r\n`),
      fileBuffer,
      Buffer.from(closeDelimiter)
    ]);

    const response = await axios.post(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
      body,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': body.length
        },
        maxContentLength: Infinity,
        maxBodyLength: Infinity
      }
    );

    // Make the file publicly readable so the link works without sign-in
    if (response.data.id) {
      await this._setPublicPermission(token, response.data.id);
    }

    return response.data;
  }

  async _setPublicPermission(token, fileId) {
    await axios.post(
      `https://www.googleapis.com/drive/v3/files/${fileId}/permissions`,
      { role: 'reader', type: 'anyone' },
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    ).catch(() => {
      // Non-fatal: file uploaded but link may require sign-in
    });
  }
}

module.exports = new GoogleDriveService();
