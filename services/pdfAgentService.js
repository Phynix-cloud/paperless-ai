const OpenAI = require('openai');
const config = require('../config/config');
const paperlessService = require('./paperlessService');
const googleDriveService = require('./googleDriveService');
const notionService = require('./notionService');

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'upload_to_google_drive',
      description: 'Upload the PDF document to Google Drive and return the shareable link. Call this after extracting document metadata.',
      parameters: {
        type: 'object',
        properties: {
          filename: {
            type: 'string',
            description: 'The filename to use for the uploaded PDF (e.g. "Invoice-2024-01-15.pdf")'
          }
        },
        required: ['filename']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'save_to_notion',
      description: 'Save the parsed document metadata to the Notion database. Call this last, after uploading to Google Drive.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Concise, meaningful document title' },
          correspondent: { type: 'string', description: 'Sender or institution name (shortest possible form)' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Up to 4 relevant thematic tags'
          },
          document_date: { type: 'string', description: 'Document date in YYYY-MM-DD format' },
          language: { type: 'string', description: 'Language code, e.g. "en" or "de"' },
          document_type: { type: 'string', description: 'Type of document, e.g. Invoice, Contract, Letter' },
          google_drive_link: { type: 'string', description: 'Shareable Google Drive link returned by upload_to_google_drive' }
        },
        required: ['title']
      }
    }
  }
];

const AGENT_SYSTEM_PROMPT = `You are a document processing agent for Paperless-AI.
Your job is to analyze the provided document content, extract structured metadata, and then:
1. Upload the document to Google Drive using the upload_to_google_drive tool
2. Save the parsed metadata to Notion using the save_to_notion tool

Extract the following from the document:
- title: Short, meaningful title (no addresses). Match the document's language.
- correspondent: The sender/institution (shortest possible form, e.g. "Amazon" not "Amazon EU SARL")
- tags: Up to 4 relevant thematic tags (match document language)
- document_date: The primary document date in YYYY-MM-DD format
- language: Language code ("en", "de", "fr", etc.)
- document_type: Invoice / Contract / Letter / Report / Receipt / etc.

Always call both tools. Call upload_to_google_drive first, then pass the returned link to save_to_notion.`;

class PdfAgentService {
  constructor() {
    this.client = null;
  }

  _initClient() {
    if (this.client) return;

    if (config.aiProvider === 'openai' && config.openai.apiKey) {
      this.client = new OpenAI({ apiKey: config.openai.apiKey });
    } else if (config.aiProvider === 'custom' && config.custom.apiUrl) {
      this.client = new OpenAI({
        baseURL: config.custom.apiUrl,
        apiKey: config.custom.apiKey || 'unused'
      });
    } else if (config.aiProvider === 'ollama') {
      this.client = new OpenAI({
        baseURL: (config.ollama.apiUrl || 'http://localhost:11434') + '/v1',
        apiKey: 'ollama'
      });
    } else {
      throw new Error('No supported AI provider configured for the agent');
    }
  }

  _getModel() {
    if (config.aiProvider === 'openai') return process.env.OPENAI_MODEL || 'gpt-4o-mini';
    if (config.aiProvider === 'custom') return config.custom.model || 'gpt-4o-mini';
    if (config.aiProvider === 'ollama') return config.ollama.model || 'llama3.2';
    return 'gpt-4o-mini';
  }

  async processDocument(documentId) {
    this._initClient();
    paperlessService.initialize();

    const log = [];
    const addLog = (step, message, data = null) => {
      const entry = { step, message, ts: new Date().toISOString() };
      if (data !== null) entry.data = data;
      log.push(entry);
      console.log(`[PDF-AGENT] [${step}] ${message}`);
    };

    addLog('init', `Starting agent for document #${documentId}`);

    // 1. Fetch document content and PDF from Paperless
    const [content, docMeta] = await Promise.all([
      paperlessService.getDocumentContent(documentId),
      paperlessService.getDocument(documentId)
    ]);

    if (!content || content.length < 10) {
      throw new Error(`Document #${documentId} has no extractable text content`);
    }

    const truncatedContent = content.length > 40000 ? content.substring(0, 40000) + '\n[Content truncated]' : content;
    addLog('fetch', `Fetched document "${docMeta.title}", content length: ${content.length}`);

    // Download the actual PDF binary for upload
    let pdfBuffer = null;
    try {
      const pdfResponse = await paperlessService.client.get(`/documents/${documentId}/download/`, {
        responseType: 'arraybuffer'
      });
      pdfBuffer = Buffer.from(pdfResponse.data);
      addLog('download', `Downloaded PDF, size: ${pdfBuffer.length} bytes`);
    } catch (err) {
      addLog('download', `Could not download PDF binary: ${err.message}. Will skip Drive upload.`);
    }

    // 2. Run the agentic loop
    const messages = [
      { role: 'system', content: AGENT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Process this document (Paperless ID: ${documentId}):\n\nTitle in Paperless: ${docMeta.title}\n\nDocument content:\n${truncatedContent}`
      }
    ];

    let driveFileInfo = null;
    let notionPage = null;
    let iterations = 0;
    const MAX_ITERATIONS = 8;

    while (iterations < MAX_ITERATIONS) {
      iterations++;
      addLog('llm', `LLM call #${iterations}`);

      const availableTools = this._buildToolList(pdfBuffer, driveFileInfo);

      const response = await this.client.chat.completions.create({
        model: this._getModel(),
        messages,
        tools: AGENT_TOOLS,
        tool_choice: 'auto'
      });

      const message = response.choices[0].message;
      messages.push(message);

      if (!message.tool_calls || message.tool_calls.length === 0) {
        addLog('llm', 'Agent finished (no more tool calls)');
        break;
      }

      // Execute tool calls
      for (const toolCall of message.tool_calls) {
        const toolName = toolCall.function.name;
        let toolArgs;
        try {
          toolArgs = JSON.parse(toolCall.function.arguments);
        } catch {
          toolArgs = {};
        }

        addLog('tool', `Calling tool: ${toolName}`, toolArgs);
        let toolResult;

        try {
          if (toolName === 'upload_to_google_drive') {
            toolResult = await this._toolUploadDrive(pdfBuffer, toolArgs, documentId, docMeta);
            driveFileInfo = toolResult;
            addLog('drive', `Uploaded to Drive: ${toolResult.webViewLink || toolResult.id}`);
          } else if (toolName === 'save_to_notion') {
            const pageData = { ...toolArgs, paperless_id: documentId };
            toolResult = await this._toolSaveNotion(pageData, driveFileInfo);
            notionPage = toolResult;
            addLog('notion', `Saved to Notion page: ${toolResult.id}`);
          } else {
            toolResult = { error: `Unknown tool: ${toolName}` };
          }
        } catch (err) {
          addLog('tool-error', `Tool ${toolName} failed: ${err.message}`);
          toolResult = { error: err.message };
        }

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify(toolResult)
        });
      }
    }

    return {
      documentId,
      documentTitle: docMeta.title,
      driveFileInfo,
      notionPage: notionPage ? { id: notionPage.id, url: notionPage.url } : null,
      log
    };
  }

  _buildToolList(pdfBuffer, driveFileInfo) {
    // Return same tools; actual availability checked at execution time
    return AGENT_TOOLS;
  }

  async _toolUploadDrive(pdfBuffer, args, documentId, docMeta) {
    if (!googleDriveService.isConfigured()) {
      return {
        skipped: true,
        reason: 'Google Drive not configured',
        webViewLink: null
      };
    }
    if (!pdfBuffer) {
      return {
        skipped: true,
        reason: 'PDF binary not available',
        webViewLink: null
      };
    }

    const filename = args.filename || `document-${documentId}.pdf`;
    const safeFilename = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
    return await googleDriveService.uploadFile(pdfBuffer, safeFilename);
  }

  async _toolSaveNotion(parsedData, driveFileInfo) {
    if (!notionService.isConfigured()) {
      return {
        skipped: true,
        reason: 'Notion not configured',
        id: null,
        url: null
      };
    }
    return await notionService.createDocumentPage(parsedData, driveFileInfo);
  }
}

module.exports = new PdfAgentService();
