import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { db } from "./db";
import { accountGroupMembers, accountGroups, accountGroupAdmins, businessAccounts, productCategories as productCategoriesTable, sessions, products, productJewelryEmbeddings, users, categories, faqs, trainingDocuments, conversationJourneys, journeySteps, journeyResponses, journeySessions, widgetSettings, scheduleTemplates, trainedUrls, chatMenuConfigs, chatMenuItems, chatMenuItemDetails, whatsappLeads, whatsappLeadAttachments, whatsappFlowSteps, instagramFlowSteps, conversations, leads } from "@shared/schema";
import bcrypt from "bcrypt";
import { eq, and, isNotNull, isNull, sql, inArray, desc, ilike, asc, gte, lte, count } from "drizzle-orm";
import OpenAI from "openai";
import {
  hashPassword,
  verifyPassword,
  createSession,
  validateSession,
  deleteSession,
  requireAuth,
  requireRole,
  requireBusinessAccount,
  updateSessionActiveAccount,
  requireGroupAdmin,
  getGroupAdminAssignments,
  getGroupAdminPermissions,
  getGroupAdminAccountIdsForGroup,
} from "./auth";
import { 
  insertProductSchema,
  insertFaqSchema,
  insertLeadSchema,
  insertUserSchema,
  insertCategorySchema,
  insertTagSchema,
  insertProductRelationshipSchema,
  insertScheduleTemplateSchema,
  insertSlotOverrideSchema,
  insertAppointmentSchema,
  insertTrainingDocumentSchema,
  insertSupportTicketSchema,
  insertTicketMessageSchema,
  insertTicketAttachmentSchema,
  insertCannedResponseSchema,
  insertTicketInsightSchema,
  insertConversationJourneySchema,
  insertJourneyStepSchema,
  insertAccountGroupJourneySchema,
  insertAccountGroupJourneyStepSchema,
  insertDiscountRuleSchema,
  insertExitIntentSettingsSchema,
  insertIdleTimeoutSettingsSchema,
} from "@shared/schema";
import { z } from "zod";
import { chatService } from "./chatService";
import { llamaService } from "./llamaService";
import { conversationMemory } from "./conversationMemory";
import { businessContextCache, BusinessContextCache } from "./services/businessContextCache";
import { journeyService } from "./services/journeyService";
import { pdfProcessingService } from "./services/pdfProcessingService";
import { ticketIntelligenceService } from "./services/ticketIntelligenceService";
import { conversationAnalyzer } from "./services/conversationAnalyzer";
import { aiUsageLogger } from "./services/aiUsageLogger";
import { updateIntentScore } from "./services/intentScoringService";
import multer from "multer";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID, randomBytes } from "crypto";
import fs from "fs";
import { exec } from "child_process";
import { promisify } from "util";
import { WebSocketServer } from "ws";
import { realtimeVoiceService } from "./realtimeVoiceService";
import { r2Storage } from "./services/r2StorageService";
import { databaseBackupService } from "./services/databaseBackupService";
import { backupJobManager } from "./services/backupJobManager";
import { embeddingService } from "./services/embeddingService";
import { visionWarehouseSyncService, SyncProgress } from "./services/visionWarehouseSyncService";
import { visionWarehouseService } from "./services/visionWarehouseService";
import { unifiedVisualSearchService } from "./services/unifiedVisualSearchService";
import { getCategoryBreakdown, batchCategorizeUncategorized } from "./services/conversationCategorizationService";
import erpRoutes from "./routes/erpRoutes";

const execAsync = promisify(exec);

// Track active embedding processing jobs per business account
interface ProcessingJob {
  startedAt: Date;
  totalProducts: number;
  type: 'jewelry-detection' | 'embeddings';
}
const activeProcessingJobs = new Map<string, ProcessingJob>();

// Helper function to escape HTML special characters
function escapeHtml(text: string): string {
  const htmlEntities: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return text.replace(/[&<>"']/g, (char) => htmlEntities[char]);
}

// ES module equivalent of __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Validation schema for lead training configuration
const leadConfigFieldSchema = z.object({
  id: z.enum(['name', 'mobile', 'whatsapp', 'email']),
  enabled: z.boolean(),
  required: z.boolean(),
  priority: z.number().int().min(1).max(4),
  captureStrategy: z.enum(['smart', 'custom', 'start', 'end', 'keyword', 'intent']), // Per-field timing strategy ('smart'→'custom', 'end'→'keyword' are legacy aliases)
  customAskAfter: z.number().int().min(1).max(20).optional(), // For 'custom' strategy: ask after Nth response
  intentIntensity: z.enum(['low', 'medium', 'high']).optional(), // For 'intent' strategy: sensitivity threshold
  captureKeywords: z.array(z.string()).optional(), // For 'keyword' strategy: list of trigger keywords
  phoneValidation: z.enum(['10', '12', '8-12', 'any']).optional(), // Phone number digit validation for mobile/whatsapp
}).refine(
  (field) => !(!field.enabled && field.required),
  { message: "Field cannot be required while disabled" }
).transform((field) => ({
  ...field,
  captureStrategy: field.captureStrategy === 'end' ? 'keyword' as const : field.captureStrategy,
  captureKeywords: (field.captureStrategy === 'end' || field.captureStrategy === 'keyword') ? (field.captureKeywords || []) : field.captureKeywords,
}));

const leadTrainingConfigSchema = z.object({
  fields: z.array(leadConfigFieldSchema).min(1).length(4),
  captureStrategy: z.enum(['smart', 'custom', 'start', 'end', 'keyword', 'intent']),
}).refine(
  (config) => {
    const enabledFields = config.fields.filter(f => f.enabled);
    const priorities = enabledFields.map(f => f.priority);
    const uniquePriorities = new Set(priorities);
    return uniquePriorities.size === priorities.length;
  },
  { message: "Enabled fields must have unique priorities" }
);

// Validation schema for website analysis content update
// All fields are optional and nullable to support legacy data with missing/null values
const updateWebsiteAnalysisSchema = z.object({
  businessName: z.string().optional().nullable().transform(val => val ?? ''),
  businessDescription: z.string().optional().nullable().transform(val => val ?? ''),
  targetAudience: z.string().optional().nullable().transform(val => val ?? ''),
  mainProducts: z.array(z.string()).optional().nullable().transform(val => val ?? []),
  mainServices: z.array(z.string()).optional().nullable().transform(val => val ?? []),
  keyFeatures: z.array(z.string()).optional().nullable().transform(val => val ?? []),
  uniqueSellingPoints: z.array(z.string()).optional().nullable().transform(val => val ?? []),
  contactInfo: z.object({
    email: z.string().optional().nullable(),
    phone: z.string().optional().nullable(),
    address: z.string().optional().nullable(),
  }).optional().nullable().transform(val => val ?? {}),
  businessHours: z.string().optional().nullable().transform(val => val ?? ''),
  pricingInfo: z.string().optional().nullable().transform(val => val ?? ''),
  additionalInfo: z.string().optional().nullable().transform(val => val ?? ''),
});

// Helper function to generate intro messages for public chat
async function generateIntroMessage(businessAccountId: string): Promise<string> {
  try {
    const settings = await storage.getWidgetSettings(businessAccountId);
    const businessAccount = await storage.getBusinessAccount(businessAccountId);
    
    // Return custom welcome message if configured
    if (settings?.welcomeMessageType === 'custom' && settings.welcomeMessage) {
      return settings.welcomeMessage;
    }
    
    // Generate a dynamic intro message
    const businessName = businessAccount?.name || "our business";
    const intros = [
      `Hey there! Welcome to ${businessName}—happy to help you find exactly what you're looking for.`,
      `Hi! I'm Chroney, ${businessName}'s AI assistant. How can I help you today?`,
      `Welcome! Need help with anything at ${businessName}? I'm here to assist!`,
      `Hello! Thanks for visiting ${businessName}. What can I help you with?`,
      `Hey! Looking for something specific at ${businessName}? I'm here to help!`,
    ];
    
    return intros[Math.floor(Math.random() * intros.length)];
  } catch (error) {
    console.error('[Public Chat] Error generating intro:', error);
    return "Hey there! How can I help you today?";
  }
}

// Helper function to process public chat messages
async function processPublicChatMessage(
  message: string,
  businessAccountId: string,
  userId: string
): Promise<{ message: string; products?: any[] }> {
  try {
    // Get settings, API key, and business account
    const settings = await storage.getWidgetSettings(businessAccountId);
    const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
    const businessAccount = await storage.getBusinessAccount(businessAccountId);
    
    if (!openaiApiKey) {
      return {
        message: "I'm currently offline. Please try again later or contact us directly."
      };
    }

    if (!businessAccount) {
      return {
        message: "This chatbot is currently unavailable."
      };
    }
    
    // Process message using chat service
    // Note: Journey conversational guidelines are automatically injected in ChatService.processMessage
    const context = {
      userId,
      businessAccountId,
      openaiApiKey,
      personality: settings?.personality || 'friendly',
      responseLength: settings?.responseLength || 'balanced',
      companyDescription: businessAccount.description || '',
      currency: settings?.currency || 'USD',
      currencySymbol: settings?.currency === 'USD' ? '$' : '€',
      customInstructions: settings?.customInstructions || undefined,
    };

    const response = await chatService.processMessage(message, context);
    
    // Check if response contains product data
    if (typeof response === 'object' && 'products' in response) {
      return response as { message: string; products?: any[] };
    }
    
    return { message: response as string };
  } catch (error: any) {
    console.error('[Public Chat] Error processing message:', error);
    return {
      message: "Sorry, I'm having trouble connecting right now. Please try again."
    };
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  // ERP Integration routes
  app.use(erpRoutes);
  
  // Widget routes (must be before authentication routes)
  // Serve minified widget.js for better performance (138KB vs 229KB original)
  app.get("/widget.js", (req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour to reduce bandwidth
    res.sendFile(path.join(__dirname, '../public/widget.min.js'));
  });
  
  // Widget loader with visitor tracking (shorter embed code)
  app.get("/widget-loader.js", (req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour
    res.sendFile(path.join(__dirname, '../public/widget-loader.js'));
  });

  // Widget test page route
  app.get("/widget-test", (req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, '../public/widget-test.html'));
  });

  // Public product share page with Open Graph meta tags for WhatsApp preview
  app.get("/product/share/:productId", async (req, res) => {
    try {
      const { productId } = req.params;
      
      // Get product details
      const product = await storage.getProduct(productId);
      
      if (!product) {
        return res.status(404).send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Product Not Found</title>
  <style>
    body { font-family: system-ui, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f5f5f5; }
    .container { text-align: center; padding: 40px; }
    h1 { color: #333; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Product Not Found</h1>
    <p>This product is no longer available.</p>
  </div>
</body>
</html>`);
      }
      
      // Get widget settings for currency
      const widgetSettings = await storage.getWidgetSettings(product.businessAccountId);
      const currency = widgetSettings?.currency || 'INR';
      const currencySymbols: Record<string, string> = {
        USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "¥", INR: "₹", AUD: "A$",
        CAD: "C$", CHF: "CHF", SEK: "kr", NZD: "NZ$", SGD: "S$", HKD: "HK$",
        NOK: "kr", MXN: "$", BRL: "R$", ZAR: "R", KRW: "₩", TRY: "₺",
        RUB: "₽", IDR: "Rp", THB: "฿", MYR: "RM"
      };
      const currencySymbol = currencySymbols[currency] || "₹";
      
      const priceText = product.price 
        ? `${currencySymbol}${parseFloat(product.price).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
        : 'Price on request';
      
      const host = req.get('host');
      const protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
      const pageUrl = `${protocol}://${host}/product/share/${productId}`;
      
      // Sanitize and validate imageUrl to prevent XSS
      let imageUrl = '';
      if (product.imageUrl) {
        // Only allow valid http/https URLs
        try {
          const url = new URL(product.imageUrl);
          if (url.protocol === 'http:' || url.protocol === 'https:') {
            imageUrl = escapeHtml(product.imageUrl);
          }
        } catch {
          // Invalid URL, leave imageUrl empty
        }
      }
      
      // Serve HTML with Open Graph meta tags
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(product.name)} - ${priceText}</title>
  
  <!-- Open Graph Meta Tags for WhatsApp Preview -->
  <meta property="og:title" content="${escapeHtml(product.name)}" />
  <meta property="og:description" content="${priceText}${product.description ? ' - ' + escapeHtml(product.description.substring(0, 150)) : ''}" />
  <meta property="og:image" content="${imageUrl}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="${pageUrl}" />
  <meta property="og:type" content="product" />
  
  <!-- Twitter Card -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(product.name)}" />
  <meta name="twitter:description" content="${priceText}" />
  <meta name="twitter:image" content="${imageUrl}" />
  
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { 
      font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; 
      background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
      min-height: 100vh;
      color: #fff;
    }
    .container { 
      max-width: 600px; 
      margin: 0 auto; 
      padding: 20px;
    }
    .product-card {
      background: rgba(255, 255, 255, 0.05);
      border-radius: 24px;
      overflow: hidden;
      backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.1);
      box-shadow: 0 25px 50px rgba(0, 0, 0, 0.3);
    }
    .product-image {
      width: 100%;
      aspect-ratio: 1;
      object-fit: contain;
      background: rgba(255, 255, 255, 0.02);
      padding: 20px;
    }
    .product-details {
      padding: 24px;
    }
    .product-name {
      font-size: 24px;
      font-weight: 700;
      margin-bottom: 12px;
      line-height: 1.3;
    }
    .product-price {
      font-size: 32px;
      font-weight: 700;
      color: #d4af37;
      margin-bottom: 16px;
    }
    .product-description {
      font-size: 16px;
      line-height: 1.6;
      color: rgba(255, 255, 255, 0.7);
    }
    .badge {
      display: inline-block;
      background: linear-gradient(135deg, #d4af37, #c9a227);
      color: #1a1a2e;
      padding: 6px 16px;
      border-radius: 20px;
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 16px;
    }
    .no-image {
      width: 100%;
      aspect-ratio: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(255, 255, 255, 0.02);
      color: rgba(255, 255, 255, 0.3);
      font-size: 80px;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="product-card">
      ${imageUrl 
        ? `<img src="${imageUrl}" alt="${escapeHtml(product.name)}" class="product-image" />`
        : `<div class="no-image">💎</div>`
      }
      <div class="product-details">
        <div class="badge">Exclusive Design</div>
        <h1 class="product-name">${escapeHtml(product.name)}</h1>
        <p class="product-price">${priceText}</p>
        ${product.description ? `<p class="product-description">${escapeHtml(product.description)}</p>` : ''}
      </div>
    </div>
  </div>
</body>
</html>`);
    } catch (error: any) {
      console.error('[Product Share] Error:', error);
      res.status(500).send('Something went wrong');
    }
  });

  app.get("/widget/chat", async (req, res) => {
    const businessAccountId = req.query.businessAccountId as string;
    
    if (!businessAccountId) {
      return res.status(400).send('Missing businessAccountId parameter');
    }

    // Check if business account is active
    const businessAccount = await storage.getBusinessAccount(businessAccountId);
    if (!businessAccount) {
      return res.status(404).send('Business account not found');
    }
    if (businessAccount.status === 'suspended') {
      return res.status(403).send('This chatbot is currently unavailable');
    }

    // Use dynamic host from request, ensuring proper protocol
    const host = req.get('host');
    const protocol = req.get('x-forwarded-proto') || req.protocol || 'https';
    const embedUrl = `${protocol}://${host}/embed/chat?businessAccountId=${encodeURIComponent(businessAccountId)}`;
    
    console.log('[Widget] Generated embed URL:', embedUrl);
    
    // Serve a simple iframe loader
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Hi Chroney Widget</title>
  <style>
    * {
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }
    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    iframe {
      width: 100%;
      height: 100%;
      border: none;
      display: block;
    }
  </style>
</head>
<body>
  <iframe src="${embedUrl}" allow="clipboard-write" sandbox="allow-same-origin allow-scripts allow-forms allow-popups"></iframe>
  <script>
    // Listen for messages from the embed chat iframe and forward to parent widget
    window.addEventListener('message', function(event) {
      if (event.data === 'CLOSE_WIDGET') {
        console.log('[Widget Relay] Forwarding CLOSE_WIDGET message to parent');
        // Forward the message to the parent (widget.js)
        if (window.parent && window.parent !== window) {
          window.parent.postMessage('CLOSE_WIDGET', '*');
        }
      }
    });
  </script>
</body>
</html>`);
  });

  // DEBUG: Test endpoint to check widget settings
  app.get("/api/debug/widget-settings/:businessAccountId", async (req, res) => {
    const { businessAccountId } = req.params;
    const settings = await storage.getWidgetSettings(businessAccountId);
    res.json({
      hasSettings: !!settings,
      hasCustomInstructions: !!settings?.customInstructions,
      customInstructionsLength: settings?.customInstructions?.length || 0,
      allKeys: settings ? Object.keys(settings) : []
    });
  });

  // Widget API routes (no authentication required for public widgets)
  app.post("/api/chat/widget", async (req, res) => {
    try {
      const { message, businessAccountId } = req.body;
      
      if (!message || !businessAccountId) {
        return res.status(400).json({ error: "Message and businessAccountId required" });
      }

      // Use a generic widget user ID based on business account
      const widgetUserId = `widget_${businessAccountId}`;
      
      // Get widget settings and business account info
      const settings = await storage.getWidgetSettings(businessAccountId);
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Check if business account is active
      if (businessAccount.status === 'suspended') {
        return res.status(403).json({ error: "This chatbot is currently unavailable" });
      }

      // Get the API key for this business account
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      
      if (!openaiApiKey) {
        console.warn('[Widget Chat] No OpenAI API key found for business:', businessAccountId);
        return res.status(400).json({ error: "OpenAI API key not configured for this business account" });
      }

      // Process the message
      const result = await chatService.processMessage(message, {
        userId: widgetUserId,
        businessAccountId,
        personality: settings?.personality || 'friendly',
        responseLength: settings?.responseLength || 'balanced',
        companyDescription: businessAccount.description || '',
        openaiApiKey,
        currency: settings?.currency || 'USD',
        currencySymbol: settings?.currency === 'USD' ? '$' : '€',
        customInstructions: settings?.customInstructions || undefined,
      });

      // Return both response text and products if available
      if (typeof result === 'string') {
        res.json({ response: result });
      } else if (result && typeof result === 'object') {
        res.json({ 
          response: (result as any).response,
          products: (result as any).products || undefined
        });
      } else {
        res.json({ response: String(result) });
      }
    } catch (error: any) {
      console.error('[Widget Chat] Error:', error);
      res.status(500).json({ error: error.message || "Failed to process message" });
    }
  });

  // Get conversation history for embed widget (for persistence across page refreshes)
  app.get("/api/chat/widget/history", async (req, res) => {
    try {
      const { businessAccountId, sessionId, conversationId: directConversationId } = req.query;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      let conversationId: string | null = null;

      // First try direct conversationId if provided
      if (directConversationId) {
        // Verify the conversation exists and belongs to this business
        const conversation = await storage.getConversation(
          directConversationId as string,
          businessAccountId as string
        );
        if (conversation) {
          conversationId = directConversationId as string;
        }
      }
      
      // Fallback to looking up by sessionId in active conversations cache
      if (!conversationId && sessionId) {
        conversationId = await chatService.getActiveConversationId(
          `widget_session_${sessionId}`,
          businessAccountId as string
        );
      }

      if (!conversationId) {
        // No conversation found - return empty
        return res.json({ messages: [], conversationId: null });
      }

      // Get messages from the conversation
      const dbMessages = await storage.getMessagesByConversation(
        conversationId,
        businessAccountId as string
      );

      // Transform messages to the format expected by the widget
      const messages = dbMessages.map(msg => ({
        id: msg.id,
        role: msg.role,
        content: msg.content,
        timestamp: msg.createdAt
      }));

      res.json({ messages, conversationId });
    } catch (error: any) {
      console.error('[Widget History] Error:', error);
      res.status(500).json({ error: error.message || "Failed to get conversation history" });
    }
  });

  // Get list of conversations for embed widget (for conversation history panel)
  app.get("/api/chat/widget/conversations", async (req, res) => {
    try {
      const { businessAccountId, visitorToken } = req.query;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      if (!visitorToken) {
        return res.status(400).json({ error: "visitorToken required" });
      }

      // Get recent conversations for this visitor only
      const conversations = await storage.getRecentWidgetConversations(
        businessAccountId as string,
        visitorToken as string,
        20 // Limit to last 20 conversations
      );

      // Transform to the format expected by the widget
      const formattedConversations = conversations.map(conv => ({
        id: conv.id,
        title: conv.title || 'Conversation',
        updatedAt: conv.updatedAt,
        messageCount: conv.messageCount || 0
      }));

      res.json({ conversations: formattedConversations });
    } catch (error: any) {
      console.error('[Widget Conversations] Error:', error);
      res.status(500).json({ error: error.message || "Failed to get conversations" });
    }
  });

  // API endpoint to load more products for widget "Show More" button
  app.post("/api/chat/widget/products/more", async (req, res) => {
    try {
      const { businessAccountId, search, offset = 0, minPrice, maxPrice } = req.body;
      
      console.log('[Products More] Request received:', { businessAccountId, search, offset, minPrice, maxPrice });
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }
      
      // Get all products for this business with categories/tags
      const allProducts = await storage.getAllProducts(businessAccountId);
      const productsWithMeta = await Promise.all(
        allProducts.map(async (p) => {
          const categories = await storage.getProductCategories(p.id);
          const tags = await storage.getProductTags(p.id);
          return { ...p, categories, tags };
        })
      );
      
      // Filter by search query if provided (same logic as toolExecutionService)
      // Uses intelligent word-based matching with category-aware logic
      let filteredProducts = productsWithMeta;
      if (search) {
        const searchWords = search.toLowerCase().split(/\s+/).filter((w: string) => w.length > 0);
        
        // Helper: Normalize singular/plural (ring <-> rings, earring <-> earrings)
        const normalizeWord = (word: string): string[] => {
          const variants = [word];
          if (word.endsWith('s') && word.length > 2) {
            variants.push(word.slice(0, -1)); // rings -> ring
          } else {
            variants.push(word + 's'); // ring -> rings
          }
          return variants;
        };
        
        // Helper: Check if word matches using word boundary (prevents 'ring' matching 'earring')
        const matchesWithBoundary = (text: string, word: string): boolean => {
          const variants = normalizeWord(word);
          return variants.some(variant => {
            const regex = new RegExp(`\\b${variant}\\b`, 'i');
            return regex.test(text);
          });
        };
        
        filteredProducts = productsWithMeta.filter(p => {
          // For each search word, check if it matches using word boundary matching
          // This prevents 'ring' from matching 'earring' in any field
          
          const categoryTagText = [...p.categories.map(c => c.name), ...p.tags.map(t => t.name)].join(' ');
          const nameDescText = [p.name || '', p.description || ''].join(' ');
          
          const allWordsMatch = searchWords.every((word: string) => {
            // Check category/tag names with word boundaries
            const matchesCategory = matchesWithBoundary(categoryTagText, word);
            if (matchesCategory) return true;
            
            // Check name/description with word boundaries as well
            // This ensures "ring" doesn't match "earring" in product names
            const matchesNameDesc = matchesWithBoundary(nameDescText, word);
            
            return matchesNameDesc;
          });
          
          return allWordsMatch;
        });
      }
      
      // Apply price filters if provided
      if (minPrice !== undefined || maxPrice !== undefined) {
        filteredProducts = filteredProducts.filter(p => {
          if (p.price === null || p.price === undefined) {
            return false;
          }
          
          const price = parseFloat(p.price.toString());
          
          if (minPrice !== undefined && price < minPrice) {
            return false;
          }
          
          if (maxPrice !== undefined && price > maxPrice) {
            return false;
          }
          
          return true;
        });
      }
      
      // Apply pagination
      const limit = 5;
      const totalCount = filteredProducts.length;
      const paginatedProducts = filteredProducts.slice(offset, offset + limit);
      const hasMore = (offset + limit) < totalCount;
      const nextOffset = hasMore ? offset + limit : null;
      
      res.json({
        success: true,
        data: paginatedProducts,
        pagination: {
          total: totalCount,
          offset: offset,
          limit: limit,
          hasMore: hasMore,
          nextOffset: nextOffset,
          showing: paginatedProducts.length,
          filters: {
            search: search || null,
            minPrice: minPrice !== undefined ? minPrice : null,
            maxPrice: maxPrice !== undefined ? maxPrice : null,
          }
        }
      });
    } catch (error: any) {
      console.error('[Widget Products More] Error:', error);
      res.status(500).json({ error: error.message || "Failed to load products" });
    }
  });

  app.post("/api/chat/widget/stream", async (req, res) => {
    try {
      const { message, businessAccountId, sessionId, language, visitorSessionId, sessionToken, isGuidanceChat, starterQAContext } = req.body;
      
      // Debug logging for language parameter
      console.log('[Widget Stream] Language debug:', {
        languageParam: language || 'NOT_SET',
        languageType: typeof language,
        isAuto: language === 'auto',
        message: message?.substring(0, 50)
      });
      
      if (!message || !businessAccountId) {
        return res.status(400).json({ error: "Message and businessAccountId required" });
      }

      // Use unique session ID for each widget visit (resets on page refresh)
      const widgetUserId = sessionId ? `widget_session_${sessionId}` : `widget_${businessAccountId}`;
      
      // Get widget settings and business account info
      const settings = await storage.getWidgetSettings(businessAccountId);
      console.log('[Widget Stream] Settings loaded:', { 
        hasSettings: !!settings, 
        customInstructions: settings?.customInstructions?.substring(0, 50) || 'NONE',
        responseLength: settings?.responseLength || 'balanced (default)'
      });
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Check if business account is active
      if (businessAccount.status === 'suspended') {
        return res.status(403).json({ error: "This chatbot is currently unavailable" });
      }

      // Get the API key for this business account
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      
      if (!openaiApiKey) {
        console.warn('[Widget Stream] No OpenAI API key found for business:', businessAccountId);
        return res.status(400).json({ error: "OpenAI API key not configured for this business account" });
      }

      const personality = settings?.personality || 'friendly';
      const responseLength = settings?.responseLength || 'balanced';
      const currency = settings?.currency || 'USD';
      const currencySymbols: Record<string, string> = {
        USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "¥", INR: "₹", AUD: "A$",
        CAD: "C$", CHF: "CHF", SEK: "kr", NZD: "NZ$", SGD: "S$", HKD: "HK$",
        NOK: "kr", MXN: "$", BRL: "R$", ZAR: "R", KRW: "₩", TRY: "₺",
        RUB: "₽", IDR: "Rp", THB: "฿", MYR: "RM"
      };
      const currencySymbol = currencySymbols[currency] || "$";

      // Get visitor city from IP geolocation
      let visitorCity: string | undefined;
      try {
        const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || 
                        req.socket.remoteAddress || 
                        'unknown';
        
        // Skip geolocation for localhost/private IPs
        if (clientIp && clientIp !== 'unknown' && !clientIp.startsWith('127.') && !clientIp.startsWith('192.168.') && !clientIp.startsWith('10.') && !clientIp.startsWith('::1')) {
          // Use free ip-api.com service (no API key required)
          const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,city`);
          if (geoResponse.ok) {
            const geoData = await geoResponse.json();
            if (geoData.status === 'success' && geoData.city) {
              visitorCity = geoData.city;
              console.log(`[Widget Stream] Geo-located visitor: ${visitorCity}`);
            }
          }
        }
      } catch (error) {
        console.warn('[Widget Stream] Geolocation failed:', error);
      }

      // Set up SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('Access-Control-Allow-Origin', '*');

      // Build starter Q&A context string if provided
      let starterQAContextString: string | undefined;
      if (Array.isArray(starterQAContext) && starterQAContext.length > 0) {
        const qaFormatted = starterQAContext
          .filter((qa: { question: string; answer: string }) => qa.question && qa.answer)
          .map((qa: { question: string; answer: string }) => `Q: ${qa.question}\nA: ${qa.answer}`)
          .join('\n\n');
        if (qaFormatted) {
          starterQAContextString = `
=== CRITICAL: PREDEFINED GUIDANCE ANSWERS ===
You MUST follow this strict answer priority:

PRIORITY 1 - PREDEFINED ANSWERS (USE FIRST):
When the user's question matches or is similar to any of these predefined questions, you MUST use the exact predefined answer. Do NOT paraphrase, add to, or ignore these answers:

${qaFormatted}

PRIORITY 2 - BUSINESS KNOWLEDGE (FALLBACK):
If no predefined answer matches, use FAQs, product information, or training data from this business.

PRIORITY 3 - ADMIT UNCERTAINTY:
If the question cannot be answered from predefined answers OR business knowledge, respond with: "I don't have specific information about that. Is there something else I can help you with?"

NEVER use general world knowledge. You are a guidance assistant for this specific context only.
=== END GUIDANCE INSTRUCTIONS ===
`;
        }
      }

      // Stream the response
      for await (const chunk of chatService.streamMessage(message, {
        userId: widgetUserId,
        businessAccountId,
        personality,
        responseLength,
        companyDescription: businessAccount.description || '',
        openaiApiKey,
        currency,
        currencySymbol,
        customInstructions: settings?.customInstructions || undefined,
        preferredLanguage: language || undefined,
        visitorSessionId: visitorSessionId || undefined,
        visitorCity: visitorCity || undefined,
        visitorToken: sessionToken || undefined,
        skipLeadTraining: isGuidanceChat === true,
        starterQAContext: starterQAContextString,
        supportsCalendarUI: true // Widget/embed chat supports visual calendar for appointment slots
      })) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }

      res.end();
    } catch (error: any) {
      console.error('[Widget Stream] Error:', error);
      res.write(`data: ${JSON.stringify({ type: 'error', data: error.message })}\n\n`);
      res.end();
    }
  });

  app.get("/api/chat/widget/intro", async (req, res) => {
    try {
      const { businessAccountId, language, welcomeBack } = req.query;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      const settings = await storage.getWidgetSettings(businessAccountId as string);
      const businessAccount = await storage.getBusinessAccount(businessAccountId as string);
      
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Check if business account is active
      if (businessAccount.status === 'suspended') {
        return res.status(403).json({ error: "This chatbot is currently unavailable" });
      }

      // Handle Welcome Back greeting for returning visitors (after 30+ minutes)
      if (welcomeBack === 'true' && businessAccount.openaiApiKey) {
        try {
          console.log('[Intro API] Generating welcome back message for returning visitor');
          
          const businessName = businessAccount.businessName || businessAccount.name || 'us';
          const systemContext = businessAccount.description ? 
            `You are representing: ${businessAccount.description}` : 
            '';
          
          const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
          const completion = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              { 
                role: 'system', 
                content: `${systemContext}\n\nYou are a friendly AI assistant. Generate a warm, welcoming message for a returning visitor. Keep it brief (1-2 sentences). Don't use emojis. Make it feel personal and inviting.`
              },
              { 
                role: 'user', 
                content: `Generate a welcome back greeting for a visitor returning to ${businessName}. Ask what they'd like to know or how you can help today.`
              }
            ],
            temperature: 0.7,
            max_tokens: 100
          });
          
          let intro = completion.choices[0]?.message?.content?.trim() || "Welcome back! How can I help you today?";
          
          // Translate if needed
          if (language && language !== 'auto' && language !== 'en') {
            const LANGUAGE_NAMES: Record<string, string> = {
              'en': 'English', 'hi': 'Hindi', 'hinglish': 'Hinglish', 'ta': 'Tamil', 'te': 'Telugu',
              'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali', 'gu': 'Gujarati', 'ml': 'Malayalam',
              'pa': 'Punjabi', 'or': 'Odia', 'as': 'Assamese', 'ur': 'Urdu', 'ne': 'Nepali',
              'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese', 'it': 'Italian',
              'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic', 'ru': 'Russian',
              'th': 'Thai', 'vi': 'Vietnamese', 'id': 'Indonesian', 'ms': 'Malay', 'tr': 'Turkish'
            };
            const langName = LANGUAGE_NAMES[language as string];
            if (langName) {
              const translateCompletion = await openai.chat.completions.create({
                model: 'gpt-4o-mini',
                messages: [
                  { role: 'system', content: `Translate the following text to ${langName}. Return ONLY the translated text, nothing else. Keep the tone and meaning intact.` },
                  { role: 'user', content: intro }
                ],
                temperature: 0.3,
                max_tokens: 200
              });
              intro = translateCompletion.choices[0]?.message?.content?.trim() || intro;
            }
          }
          
          console.log('[Intro API] Welcome back message:', intro);
          return res.json({ intro, isWelcomeBack: true });
        } catch (error) {
          console.error('[Intro API] Welcome back generation failed:', error);
          // Fall through to normal intro
        }
      }

      // Language name mapping for translation
      const LANGUAGE_NAMES: Record<string, string> = {
        'en': 'English', 'hi': 'Hindi', 'hinglish': 'Hinglish', 'ta': 'Tamil', 'te': 'Telugu',
        'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali', 'gu': 'Gujarati', 'ml': 'Malayalam',
        'pa': 'Punjabi', 'or': 'Odia', 'as': 'Assamese', 'ur': 'Urdu', 'ne': 'Nepali',
        'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese', 'it': 'Italian',
        'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic', 'ru': 'Russian',
        'th': 'Thai', 'vi': 'Vietnamese', 'id': 'Indonesian', 'ms': 'Malay', 'tr': 'Turkish'
      };

      // Helper function to translate text using OpenAI
      const translateText = async (text: string, targetLang: string): Promise<string> => {
        if (!targetLang || targetLang === 'auto' || targetLang === 'en') return text;
        if (!businessAccount.openaiApiKey) return text;
        
        const langName = LANGUAGE_NAMES[targetLang] || targetLang;
        try {
          const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
          const completion = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              { role: 'system', content: `Translate the following text to ${langName}. Return ONLY the translated text, nothing else. Keep the tone and meaning intact.` },
              { role: 'user', content: text }
            ],
            temperature: 0.3,
            max_tokens: 200
          });
          return completion.choices[0]?.message?.content?.trim() || text;
        } catch (error) {
          console.error('[Translation] Failed:', error);
          return text;
        }
      };

      // Check for startFromScratch journey first - if enabled, use first step as greeting
      const journeys = await storage.getAllJourneys(businessAccountId as string);
      const startFromScratchJourney = journeys.find(j => 
        j.status === 'active' && j.startFromScratch === 'true'
      );
      
      if (startFromScratchJourney) {
        const steps = await storage.getJourneySteps(startFromScratchJourney.id);
        if (steps.length > 0) {
          const sortedSteps = steps.sort((a, b) => Number(a.stepOrder) - Number(b.stepOrder));
          const firstStep = sortedSteps[0];
          console.log(`[Widget Intro] Using journey first step as greeting: ${firstStep.questionText.substring(0, 50)}...`);
          
          // Translate if needed
          let introText = firstStep.questionText;
          if (language && language !== 'auto' && language !== 'en') {
            introText = await translateText(introText, language as string);
          }
          
          const response: any = { 
            intro: introText,
            journeyId: startFromScratchJourney.id,
            startFromScratch: true
          };
          
          // For form journeys, include form step data for visual UI
          if (startFromScratchJourney.journeyType === 'form') {
            let options: string[] | undefined;
            if ((firstStep.questionType === 'radio' || firstStep.questionType === 'dropdown') && firstStep.multipleChoiceOptions) {
              try {
                options = JSON.parse(firstStep.multipleChoiceOptions);
              } catch (e) {
                console.error('[Widget Intro] Failed to parse choice options:', e);
              }
            }
            
            response.formStep = {
              stepId: firstStep.id,
              questionText: introText, // Use translated text for formStep too
              questionType: firstStep.questionType || 'text',
              isRequired: firstStep.isRequired === 'true',
              options,
              placeholder: firstStep.placeholderText || undefined,
              stepType: firstStep.toolTrigger || undefined,
            };
            console.log(`[Widget Intro] Form journey - including form step data for visual UI`);
          }
          
          return res.json(response);
        }
      }
      
      // Check welcome message type
      if (settings?.welcomeMessageType === 'custom' && settings?.welcomeMessage) {
        const intro = language && language !== 'auto' 
          ? await translateText(settings.welcomeMessage, language as string)
          : settings.welcomeMessage;
        return res.json({ intro });
      }

      // Generate AI intro if needed and API key is available
      if (businessAccount.openaiApiKey) {
        try {
          const systemContext = businessAccount.description ? 
            `You are representing: ${businessAccount.description}` : 
            '';

          const introResponse = await llamaService.generateToolAwareResponse(
            "Generate a brief, friendly welcome message (1-2 sentences) for a customer visiting our website.",
            [],
            [],
            systemContext,
            settings?.personality || 'friendly',
            businessAccount.openaiApiKey
          );

          const intro = introResponse.content || "Hi! How can I help you today?";
          
          // Cache the intro in widget settings
          if (settings) {
            await storage.upsertWidgetSettings(businessAccountId as string, { cachedIntro: intro });
          }

          return res.json({ intro });
        } catch (error) {
          console.error('[Widget Intro] AI generation failed:', error);
        }
      }

      // Fallback to default message - translate if needed
      const defaultMsg = "Hi! How can I help you today?";
      const intro = language && language !== 'auto' 
        ? await translateText(defaultMsg, language as string)
        : defaultMsg;
      res.json({ intro });
    } catch (error: any) {
      console.error('[Widget Intro] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Widget appointment slots endpoint - returns available appointment slots
  app.get("/api/chat/widget/appointment-slots", async (req, res) => {
    try {
      const { businessAccountId } = req.query;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }
      
      // Check if appointment booking is enabled
      const widgetSettings = await storage.getWidgetSettings(businessAccountId as string);
      if (widgetSettings?.appointmentBookingEnabled === 'false') {
        return res.json({ 
          slots: {}, 
          total: 0, 
          message: 'Appointment booking is currently unavailable.' 
        });
      }
      
      // Use toolExecutionService to get slots for next 30 days (for calendar view)
      const { ToolExecutionService } = await import('./services/toolExecutionService');
      const today = new Date();
      const endDate = new Date(today);
      endDate.setDate(endDate.getDate() + 30);
      
      const result = await ToolExecutionService.executeTool(
        'list_available_slots',
        { 
          duration_minutes: 30,
          start_date: today.toISOString().split('T')[0],
          end_date: endDate.toISOString().split('T')[0]
        },
        {
          businessAccountId: businessAccountId as string,
          userId: 'widget-user',
          conversationId: '',
          conversationHistory: []
        }
      );
      
      if (result.success && result.data) {
        return res.json(result.data);
      }
      
      return res.json({ slots: {}, total: 0 });
    } catch (error: any) {
      console.error('[Widget Appointment Slots] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Widget book appointment endpoint - creates a pending appointment without requiring name/phone
  // Name and phone will be collected in subsequent form steps
  app.post("/api/chat/widget/book-appointment", async (req, res) => {
    try {
      const { businessAccountId, date, time, conversationId } = req.body;
      
      if (!businessAccountId || !date || !time) {
        return res.status(400).json({ error: "businessAccountId, date, and time required" });
      }
      
      // Check if appointments are enabled on the business account
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.appointmentsEnabled !== 'true') {
        return res.status(400).json({ 
          success: false, 
          error: 'Appointments are not enabled' 
        });
      }
      
      // Validate the date/time slot is available
      const appointmentDate = new Date(date + 'T00:00:00');
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      
      // Check for past dates
      if (appointmentDate < today) {
        return res.status(400).json({ 
          success: false, 
          error: 'Cannot book appointments in the past' 
        });
      }
      
      // Check for conflicting appointments
      const existingAppointments = await storage.getAppointmentsForRange(
        businessAccountId, 
        appointmentDate, 
        appointmentDate
      );
      const conflictingAppointments = existingAppointments.filter(
        (appt: any) => appt.status !== 'cancelled' && appt.appointmentTime === time
      );
      
      if (conflictingAppointments.length > 0) {
        return res.status(400).json({ 
          success: false, 
          error: 'This time slot is no longer available. Please select another time.' 
        });
      }
      
      // Check schedule availability
      const dayOfWeek = appointmentDate.getDay();
      const [scheduleTemplates, overrides] = await Promise.all([
        storage.getScheduleTemplates(businessAccountId),
        storage.getSlotOverridesForRange(businessAccountId, appointmentDate, appointmentDate)
      ]);
      
      // Check if slot is blocked by override
      const dateKey = date;
      const relevantOverrides = overrides.filter((o: any) => {
        const overrideDateKey = new Date(o.slotDate).toISOString().split('T')[0];
        return overrideDateKey === dateKey && o.slotTime === time;
      });
      
      const isBlockedByOverride = relevantOverrides.some((o: any) => o.isAvailable === 'false');
      if (isBlockedByOverride) {
        return res.status(400).json({ 
          success: false, 
          error: 'This time slot is not available' 
        });
      }
      
      // Check if slot is added by override or is within schedule template
      const isAddedByOverride = relevantOverrides.some((o: any) => o.isAvailable === 'true');
      
      // Get schedule templates for this day
      const dayTemplates = scheduleTemplates.filter(
        (t: any) => parseInt(t.dayOfWeek.toString()) === dayOfWeek && t.isActive === 'true'
      );
      
      if (!isAddedByOverride) {
        // Validate against schedule templates
        if (dayTemplates.length === 0) {
          return res.status(400).json({ 
            success: false, 
            error: 'No appointments available on this day' 
          });
        }
        
        // Check if the time falls within any active schedule template
        const isWithinSchedule = dayTemplates.some((template: any) => {
          const startTime = template.startTime;
          const endTime = template.endTime;
          return time >= startTime && time < endTime;
        });
        
        if (!isWithinSchedule) {
          return res.status(400).json({ 
            success: false, 
            error: 'This time slot is outside business hours' 
          });
        }
      }
      
      // Also check if the specific time slot is in the past (for today's date)
      if (appointmentDate.getTime() === today.getTime()) {
        const now = new Date();
        const [slotHours, slotMinutes] = time.split(':').map(Number);
        const slotDateTime = new Date(appointmentDate);
        slotDateTime.setHours(slotHours, slotMinutes, 0, 0);
        
        if (slotDateTime <= now) {
          return res.status(400).json({ 
            success: false, 
            error: 'This time slot has already passed' 
          });
        }
      }
      
      // Get duration from schedule template for this day
      const activeTemplate = dayTemplates.find((t: any) => t.isActive === 'true');
      const durationMinutes = activeTemplate?.slotDuration ? parseInt(activeTemplate.slotDuration) : 30;
      
      // Create appointment with pending status (name/phone to be collected later)
      const appointment = await storage.createAppointment({
        businessAccountId: businessAccountId as string,
        appointmentDate: appointmentDate,
        appointmentTime: time,
        durationMinutes,
        patientName: 'Pending',
        patientPhone: '',
        patientEmail: null,
        status: 'pending',
        conversationId: conversationId || null,
        notes: 'Booked via widget - awaiting contact details'
      });
      
      // Format the date/time for user display
      const formattedDate = appointmentDate.toLocaleDateString('en-US', { 
        weekday: 'long', 
        month: 'long', 
        day: 'numeric' 
      });
      
      const [hours, minutes] = time.split(':').map(Number);
      const period = hours >= 12 ? 'PM' : 'AM';
      const displayHours = hours % 12 || 12;
      const formattedTime = `${displayHours}:${minutes.toString().padStart(2, '0')} ${period}`;
      
      return res.json({ 
        success: true, 
        appointmentId: appointment.id,
        message: `Appointment reserved for ${formattedDate} at ${formattedTime}` 
      });
    } catch (error: any) {
      console.error('[Widget Book Appointment] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Widget update pending appointment with name/phone
  app.post("/api/chat/widget/update-appointment", async (req, res) => {
    try {
      const { appointmentId, conversationId, businessAccountId, name, phone, email } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }
      
      if (!appointmentId && !conversationId) {
        return res.status(400).json({ error: "appointmentId or conversationId required" });
      }
      
      let appointment;
      
      if (appointmentId) {
        appointment = await storage.getAppointment(appointmentId);
      } else if (conversationId) {
        // Find appointment by conversationId
        const appointments = await storage.getAppointmentsByConversationId(conversationId);
        appointment = appointments.find((a: any) => a.status === 'pending');
      }
      
      if (!appointment) {
        return res.status(404).json({ error: "Appointment not found" });
      }
      
      // Verify appointment belongs to the correct business account
      if (appointment.businessAccountId !== businessAccountId) {
        return res.status(403).json({ error: "Not authorized to update this appointment" });
      }
      
      // Only allow updates on pending appointments
      if (appointment.status !== 'pending') {
        return res.status(400).json({ error: "Can only update pending appointments" });
      }
      
      // Update the appointment with provided details
      const updates: any = {};
      if (name) updates.patientName = name;
      if (phone) updates.patientPhone = phone;
      if (email) updates.patientEmail = email;
      
      // If we have both name and phone, mark as confirmed
      const finalName = name || appointment.patientName;
      const finalPhone = phone || appointment.patientPhone;
      let wasConfirmed = false;
      if (finalName !== 'Pending' && finalPhone) {
        updates.status = 'confirmed';
        updates.notes = 'Booked via widget';
        wasConfirmed = true;
      }
      
      await storage.updateAppointment(appointment.id, updates);
      
      // Save appointment confirmation as message in conversation
      // Use conversationId from request or fall back to appointment's conversationId
      const msgConversationId = conversationId || appointment.conversationId;
      if (wasConfirmed && msgConversationId) {
        try {
          // Reload appointment to get fresh data after update
          const updatedAppointment = await storage.getAppointment(appointment.id);
          if (updatedAppointment) {
            const aptDate = new Date(updatedAppointment.appointmentDate);
            const formattedDate = aptDate.toLocaleDateString('en-US', { 
              weekday: 'short', 
              month: 'short', 
              day: 'numeric' 
            });
            const [hours, minutes] = (updatedAppointment.appointmentTime || '00:00').split(':').map(Number);
            const period = hours >= 12 ? 'PM' : 'AM';
            const displayHours = hours % 12 || 12;
            const formattedTime = `${displayHours}:${minutes.toString().padStart(2, '0')} ${period}`;
            
            await storage.createMessage({
              conversationId: msgConversationId,
              role: 'assistant',
              content: `Appointment confirmed for ${formattedDate} at ${formattedTime}. Name: ${updatedAppointment.patientName}, Phone: ${updatedAppointment.patientPhone}`
            });
          }
        } catch (msgError) {
          console.error('[Widget Update Appointment] Error saving message:', msgError);
          // Non-blocking - don't fail the appointment update
        }
      }
      
      return res.json({ success: true, message: 'Appointment updated' });
    } catch (error: any) {
      console.error('[Widget Update Appointment] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Widget featured products endpoint - returns products for welcome carousel
  app.get("/api/chat/widget/featured-products", async (req, res) => {
    try {
      const { businessAccountId } = req.query;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      const settings = await storage.getWidgetSettings(businessAccountId as string);
      
      // Check if carousel is enabled
      if (settings?.productCarouselEnabled !== 'true') {
        return res.json({ products: [], enabled: false });
      }

      let products: any[] = [];
      
      // Check if specific featured products are configured
      const featuredIds = settings.featuredProductIds as string[] | null;
      
      if (featuredIds && Array.isArray(featuredIds) && featuredIds.length > 0) {
        // Fetch specific featured products
        const allProducts = await storage.getAllProducts(businessAccountId as string);
        products = allProducts.filter(p => featuredIds.includes(p.id));
      } else {
        // Auto-select: Get most recent products with images
        const allProducts = await storage.getAllProducts(businessAccountId as string);
        products = allProducts
          .filter(p => p.imageUrl)
          .slice(0, 6);
      }

      res.json({
        products,
        enabled: true,
        title: settings.productCarouselTitle || 'Featured Products'
      });
    } catch (error: any) {
      console.error('[Featured Products] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Translation endpoint for widget messages (nudges, etc.)
  app.post("/api/chat/widget/translate", async (req, res) => {
    try {
      const { businessAccountId, text, targetLanguage } = req.body;
      
      if (!businessAccountId || !text) {
        return res.status(400).json({ error: "businessAccountId and text required" });
      }

      // If no language or auto/english, return original
      if (!targetLanguage || targetLanguage === 'auto' || targetLanguage === 'en') {
        return res.json({ translatedText: text });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || !businessAccount.openaiApiKey) {
        return res.json({ translatedText: text });
      }

      // Language name mapping
      const LANGUAGE_NAMES: Record<string, string> = {
        'en': 'English', 'hi': 'Hindi', 'hinglish': 'Hinglish', 'ta': 'Tamil', 'te': 'Telugu',
        'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali', 'gu': 'Gujarati', 'ml': 'Malayalam',
        'pa': 'Punjabi', 'or': 'Odia', 'as': 'Assamese', 'ur': 'Urdu', 'ne': 'Nepali',
        'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese', 'it': 'Italian',
        'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic', 'ru': 'Russian',
        'th': 'Thai', 'vi': 'Vietnamese', 'id': 'Indonesian', 'ms': 'Malay', 'tr': 'Turkish'
      };

      const langName = LANGUAGE_NAMES[targetLanguage];
      if (!langName) {
        // Unknown language code, return original text
        return res.json({ translatedText: text });
      }
      
      try {
        const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
        const completion = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: `Translate the following text to ${langName}. Return ONLY the translated text, nothing else. Keep the tone and meaning intact.` },
            { role: 'user', content: text }
          ],
          temperature: 0.3,
          max_tokens: 200
        });
        const translatedText = completion.choices[0]?.message?.content?.trim() || text;
        return res.json({ translatedText });
      } catch (error) {
        console.error('[Translation] Failed:', error);
        return res.json({ translatedText: text });
      }
    } catch (error: any) {
      console.error('[Widget Translate] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Batch translation endpoint for menu content
  app.post("/api/chat/widget/translate-batch", async (req, res) => {
    try {
      const { businessAccountId, texts, targetLanguage } = req.body;
      
      if (!businessAccountId || !texts || !Array.isArray(texts)) {
        return res.status(400).json({ error: "businessAccountId and texts array required" });
      }

      // If no language or auto/english, return original texts
      if (!targetLanguage || targetLanguage === 'auto' || targetLanguage === 'en') {
        return res.json({ translatedTexts: texts });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || !businessAccount.openaiApiKey) {
        return res.json({ translatedTexts: texts });
      }

      // Language name mapping
      const LANGUAGE_NAMES: Record<string, string> = {
        'en': 'English', 'hi': 'Hindi', 'hinglish': 'Hinglish', 'ta': 'Tamil', 'te': 'Telugu',
        'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali', 'gu': 'Gujarati', 'ml': 'Malayalam',
        'pa': 'Punjabi', 'or': 'Odia', 'as': 'Assamese', 'ur': 'Urdu', 'ne': 'Nepali',
        'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese', 'it': 'Italian',
        'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic', 'ru': 'Russian',
        'th': 'Thai', 'vi': 'Vietnamese', 'id': 'Indonesian', 'ms': 'Malay', 'tr': 'Turkish'
      };

      const langName = LANGUAGE_NAMES[targetLanguage];
      if (!langName) {
        return res.json({ translatedTexts: texts });
      }
      
      try {
        const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
        
        // Create a numbered list for batch translation
        const numberedTexts = texts.map((t: string, i: number) => `${i + 1}. ${t}`).join('\n');
        
        const completion = await openai.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [
            { 
              role: 'system', 
              content: `Translate each numbered line to ${langName}. Return ONLY the translated lines in the same numbered format. Keep the tone and meaning intact. Example format:
1. Translated text 1
2. Translated text 2` 
            },
            { role: 'user', content: numberedTexts }
          ],
          temperature: 0.3,
          max_tokens: 1000
        });
        
        const response = completion.choices[0]?.message?.content?.trim() || '';
        
        // Parse the numbered response back into an array
        const translatedTexts = texts.map((original: string, index: number) => {
          const pattern = new RegExp(`^${index + 1}\\.\\s*(.+)$`, 'm');
          const match = response.match(pattern);
          return match ? match[1].trim() : original;
        });
        
        return res.json({ translatedTexts });
      } catch (error) {
        console.error('[Batch Translation] Failed:', error);
        return res.json({ translatedTexts: texts });
      }
    } catch (error: any) {
      console.error('[Widget Translate Batch] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public widget lead capture endpoint (no auth required)
  app.post("/api/chat/widget/capture-lead", async (req, res) => {
    try {
      const { businessAccountId, name, phone, email, source } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      // Verify business account exists
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(400).json({ error: "Invalid business account" });
      }

      // Require at least one contact field
      if (!name && !phone && !email) {
        return res.status(400).json({ error: "At least one contact field is required" });
      }

      // Normalize phone/email for consistent duplicate detection
      const normalizedPhone = phone ? phone.replace(/\D/g, '').slice(-10) : null;
      const normalizedEmail = email ? email.trim().toLowerCase() : null;

      // Check for duplicate lead within last 24 hours (same phone or email for this business)
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const conditions = [
        eq(leads.businessAccountId, businessAccountId),
        gte(leads.createdAt, twentyFourHoursAgo)
      ];

      let existingLead = null;
      if (normalizedPhone) {
        const recentLeads = await db
          .select()
          .from(leads)
          .where(and(...conditions, isNotNull(leads.phone)))
          .limit(50);
        existingLead = recentLeads.find(l => l.phone && l.phone.replace(/\D/g, '').slice(-10) === normalizedPhone) || null;
      }
      if (!existingLead && normalizedEmail) {
        const [found] = await db
          .select()
          .from(leads)
          .where(and(...conditions, sql`LOWER(TRIM(${leads.email})) = ${normalizedEmail}`))
          .limit(1);
        existingLead = found || null;
      }

      if (existingLead) {
        console.log('[Widget Lead Capture] Duplicate lead detected within 24h, returning existing:', existingLead.id);
        return res.json({ success: true, leadId: existingLead.id, duplicate: true });
      }

      // Get visitor city from IP geolocation
      let visitorCity: string | undefined;
      try {
        const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || 
                        req.socket.remoteAddress || 
                        'unknown';
        
        if (clientIp && clientIp !== 'unknown' && !clientIp.startsWith('127.') && !clientIp.startsWith('192.168.') && !clientIp.startsWith('10.') && !clientIp.startsWith('::1')) {
          const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,city`);
          if (geoResponse.ok) {
            const geoData = await geoResponse.json();
            if (geoData.status === 'success' && geoData.city) {
              visitorCity = geoData.city;
              console.log(`[Widget Lead Capture] Geo-located visitor: ${visitorCity}`);
            }
          }
        }
      } catch (error) {
        console.warn('[Widget Lead Capture] Geolocation failed:', error);
      }

      // Create the lead
      const lead = await storage.createLead({
        businessAccountId,
        name: name || null,
        phone: phone || null,
        email: email || null,
        source: source || 'menu_lead_form',
        notes: 'Captured via Menu CTA Lead Form',
        status: 'new',
        topicsOfInterest: ['Via Form'],
        city: visitorCity || null,
      });

      console.log('[Widget Lead Capture] Lead created:', lead.id);

      // Auto-sync to LeadSquared if enabled (background task)
      (async () => {
        try {
          const settings = await storage.getWidgetSettings(businessAccountId);
          if (settings?.leadsquaredEnabled === 'true' && 
              settings.leadsquaredAccessKey && 
              settings.leadsquaredSecretKey) {
            
            const { decrypt } = await import('./services/encryptionService');
            const decryptedSecretKey = decrypt(settings.leadsquaredSecretKey);
            
            const { createLeadSquaredService } = await import('./services/leadsquaredService');
            const leadsquaredService = await createLeadSquaredService({
              accessKey: settings.leadsquaredAccessKey,
              secretKey: decryptedSecretKey,
              region: settings.leadsquaredRegion as 'india' | 'us' | 'other',
              customHost: settings.leadsquaredCustomHost || undefined,
            });

            const fieldMappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
            const leadContext = {
              lead: {
                name: lead.name || undefined,
                email: lead.email || undefined,
                phone: lead.phone || undefined,
                createdAt: lead.createdAt || undefined,
              },
              session: {},
              business: {
                name: businessAccount.name || undefined,
                website: businessAccount.website || undefined,
              },
            };
            
            const syncResult = await leadsquaredService.createLeadWithMappings(fieldMappings, leadContext);
            if (syncResult.success) {
              await storage.updateLead(lead.id, businessAccountId, {
                leadsquaredSyncStatus: 'synced',
                leadsquaredSyncedAt: new Date(),
                leadsquaredLeadId: syncResult.leadId,
              });
              console.log('[Widget Lead Capture] Synced to LeadSquared, ID:', syncResult.leadId);
            } else {
              await storage.updateLead(lead.id, businessAccountId, {
                leadsquaredSyncStatus: 'failed',
              });
              console.error('[Widget Lead Capture] LeadSquared sync failed:', syncResult.message);
            }
          }
        } catch (syncError) {
          console.error('[Widget Lead Capture] LeadSquared sync failed:', syncError);
        }
      })();

      return res.json({ success: true, leadId: lead.id });
    } catch (error: any) {
      console.error('[Widget Lead Capture] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Smart Nudge endpoint - generates contextual follow-up questions using AI
  app.post("/api/chat/widget/smart-nudge", async (req, res) => {
    try {
      const { businessAccountId, conversationHistory, productsViewed, targetLanguage, visitorSessionId } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      // Check if smart nudge is enabled for this business
      const settings = await storage.getWidgetSettings(businessAccountId);
      if (!settings?.smartNudgeEnabled || settings.smartNudgeEnabled !== 'true') {
        // Return static fallback message (with translation if needed)
        let fallbackMessage = settings?.inactivityNudgeMessage || "Still there? Let me know if you need any help!";
        
        // Translate fallback message if needed
        if (targetLanguage && targetLanguage !== 'auto' && targetLanguage !== 'en') {
          try {
            const businessAccount = await storage.getBusinessAccount(businessAccountId);
            if (businessAccount?.openaiApiKey) {
              const LANGUAGE_NAMES: Record<string, string> = {
                'hi': 'Hindi', 'hinglish': 'Hinglish', 'ta': 'Tamil', 'te': 'Telugu',
                'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali', 'gu': 'Gujarati',
                'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese',
                'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic'
              };
              const langName = LANGUAGE_NAMES[targetLanguage];
              if (langName) {
                const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
                const translation = await openai.chat.completions.create({
                  model: 'gpt-4o-mini',
                  messages: [
                    { role: 'system', content: `Translate to ${langName}. Return ONLY the translated text.` },
                    { role: 'user', content: fallbackMessage }
                  ],
                  temperature: 0.3,
                  max_tokens: 200
                });
                fallbackMessage = translation.choices[0]?.message?.content?.trim() || fallbackMessage;
              }
            }
          } catch (error) {
            console.error('[SmartNudge] Fallback translation failed:', error);
          }
        }
        
        return res.json({ 
          nudgeMessage: fallbackMessage, 
          isSmartNudge: false,
          context: { lastTopic: "unknown", detectedIntent: "unknown" }
        });
      }

      // Import the smart nudge service
      const { smartNudgeService } = await import('./services/smartNudgeService');
      const { checkDiscountEligibility } = await import('./services/nudgeOrchestrationService');

      // Check for discount eligibility if visitorSessionId is provided
      let discountAvailable = false;
      let discountMessage: string | undefined = undefined;
      
      if (visitorSessionId) {
        try {
          const discountNudge = await checkDiscountEligibility(businessAccountId, visitorSessionId);
          if (discountNudge) {
            discountAvailable = true;
            discountMessage = `Special offer: ${discountNudge.discountPercentage}% off with code ${discountNudge.discountCode}`;
            console.log('[SmartNudge] Discount available:', discountMessage);
          }
        } catch (err) {
          console.error('[SmartNudge] Discount check failed:', err);
        }
      }
      
      // Generate smart nudge
      const result = await smartNudgeService.generateSmartNudge({
        businessAccountId,
        conversationHistory: conversationHistory || [],
        productsViewed,
        discountAvailable,
        discountMessage
      });

      // Translate if needed
      let finalMessage = result.nudgeMessage;
      if (targetLanguage && targetLanguage !== 'auto' && targetLanguage !== 'en') {
        try {
          const businessAccount = await storage.getBusinessAccount(businessAccountId);
          if (businessAccount?.openaiApiKey) {
            const LANGUAGE_NAMES: Record<string, string> = {
              'hi': 'Hindi', 'hinglish': 'Hinglish', 'ta': 'Tamil', 'te': 'Telugu',
              'kn': 'Kannada', 'mr': 'Marathi', 'bn': 'Bengali', 'gu': 'Gujarati',
              'es': 'Spanish', 'fr': 'French', 'de': 'German', 'pt': 'Portuguese',
              'ja': 'Japanese', 'ko': 'Korean', 'zh': 'Chinese', 'ar': 'Arabic'
            };
            const langName = LANGUAGE_NAMES[targetLanguage];
            if (langName) {
              const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
              const translation = await openai.chat.completions.create({
                model: 'gpt-4o-mini',
                messages: [
                  { role: 'system', content: `Translate to ${langName}. Return ONLY the translated text.` },
                  { role: 'user', content: result.nudgeMessage }
                ],
                temperature: 0.3,
                max_tokens: 200
              });
              finalMessage = translation.choices[0]?.message?.content?.trim() || result.nudgeMessage;
            }
          }
        } catch (error) {
          console.error('[SmartNudge] Translation failed:', error);
        }
      }

      console.log(`[SmartNudge] Generated for ${businessAccountId}: "${finalMessage.slice(0, 50)}..."`);

      res.json({
        nudgeMessage: finalMessage,
        isSmartNudge: true,
        includesDiscount: result.includesDiscount,
        context: result.context
      });

    } catch (error: any) {
      console.error('[SmartNudge] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Save nudge message to conversation history
  app.post("/api/chat/widget/save-nudge", async (req, res) => {
    try {
      const { conversationId, message } = req.body;
      
      if (!conversationId || !message) {
        return res.status(400).json({ error: "conversationId and message required" });
      }
      
      // Save the nudge as an assistant message
      await storage.createMessage({
        conversationId,
        role: 'assistant',
        content: message
      });
      
      // Update conversation timestamp
      await storage.updateConversationTimestamp(conversationId);
      
      console.log(`[SaveNudge] Saved nudge to conversation ${conversationId}`);
      
      res.json({ success: true });
    } catch (error: any) {
      console.error('[SaveNudge] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Configure multer for chat image uploads (memory storage for R2 support)
  const chatImagesDir = path.join(process.cwd(), "uploads", "business-photos");
  
  // Ensure business-photos directory exists (fallback for local storage)
  if (!fs.existsSync(chatImagesDir)) {
    fs.mkdirSync(chatImagesDir, { recursive: true });
  }

  const chatImageUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 10 * 1024 * 1024, // 10MB limit
    },
    fileFilter: (req, file, cb) => {
      // Accept only image files
      const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only JPEG, PNG, GIF, and WebP images are allowed.'));
      }
    },
  });

  // Chat image upload endpoint for visual product search
  app.post("/api/chat/widget/upload-image", chatImageUpload.single('image'), async (req, res) => {
    try {
      const { businessAccountId, conversationId } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No image file uploaded" });
      }

      let imageUrl: string;

      // Ensure R2 is initialized (checks database config if not already loaded)
      await r2Storage.ensureInitialized();

      // Try R2 storage first, fall back to local storage
      if (r2Storage.isEnabled()) {
        const result = await r2Storage.uploadFile(
          req.file.buffer,
          req.file.originalname,
          "chat-images",
          req.file.mimetype,
          businessAccountId
        );

        if (result.success && result.url) {
          imageUrl = result.url;
          console.log('[Chat Image Upload] Uploaded to R2:', imageUrl);
        } else {
          console.error('[Chat Image Upload] R2 upload failed:', result.error);
          return res.status(500).json({ error: "Failed to upload image" });
        }
      } else {
        // Fallback to local storage
        const correctDir = path.join(chatImagesDir, businessAccountId);
        
        if (!fs.existsSync(correctDir)) {
          fs.mkdirSync(correctDir, { recursive: true });
        }
        
        const timestamp = Date.now();
        const uniqueName = `${timestamp}-${randomUUID()}${path.extname(req.file.originalname)}`;
        const correctPath = path.join(correctDir, uniqueName);
        
        fs.writeFileSync(correctPath, req.file.buffer);
        
        imageUrl = `/uploads/business-photos/${businessAccountId}/${uniqueName}`;
        console.log('[Chat Image Upload] Saved locally:', imageUrl);
      }

      // Track the uploaded image in database for management
      const r2Key = imageUrl.startsWith('https://') ? r2Storage.extractKeyFromUrl(imageUrl) : null;
      try {
        await storage.createUploadedImage({
          businessAccountId,
          imageUrl,
          r2Key: r2Key || undefined,
          originalFilename: req.file.originalname,
          fileSize: req.file.size,
          source: 'visual_search'
        });
      } catch (trackError) {
        console.error('[Chat Image Upload] Failed to track image in database:', trackError);
      }

      res.json({ 
        success: true, 
        imageUrl,
        filename: path.basename(imageUrl)
      });
    } catch (error: any) {
      console.error('[Chat Image Upload] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Visual product matching endpoint - Two-stage approach for accurate matching
  // Stage 1: Vector similarity pre-filter to find top 6 candidates (optimized for speed)
  // Stage 2: GPT-4o-mini visual comparison with actual product images
  app.post("/api/chat/widget/match-products", async (req, res) => {
    try {
      const { businessAccountId, imageUrl, conversationId } = req.body;
      
      if (!businessAccountId || !imageUrl) {
        return res.status(400).json({ error: "businessAccountId and imageUrl required" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (!businessAccount.openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured" });
      }

      // Read the uploaded image and convert to base64
      let imageBuffer: Buffer;
      let mimeType: string;

      if (imageUrl.startsWith('https://')) {
        try {
          const response = await fetch(imageUrl);
          if (!response.ok) {
            return res.status(404).json({ error: "Image file not found" });
          }
          const arrayBuffer = await response.arrayBuffer();
          imageBuffer = Buffer.from(arrayBuffer);
          mimeType = response.headers.get('content-type') || 'image/jpeg';
        } catch (error) {
          console.error('[Visual Match] Failed to fetch image:', error);
          return res.status(404).json({ error: "Image file not found" });
        }
      } else {
        const imagePath = path.join(process.cwd(), imageUrl.replace(/^\//, ''));
        if (!fs.existsSync(imagePath)) {
          return res.status(404).json({ error: "Image file not found" });
        }
        imageBuffer = fs.readFileSync(imagePath);
        const ext = path.extname(imagePath).toLowerCase();
        const mimeTypes: Record<string, string> = {
          '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
          '.gif': 'image/gif', '.webp': 'image/webp'
        };
        mimeType = mimeTypes[ext] || 'image/jpeg';
      }

      const base64Image = imageBuffer.toString('base64');
      const dataUrl = `data:${mimeType};base64,${base64Image}`;

      // Category detection: Identify which category the uploaded image belongs to
      let detectedCategory: { id: string; name: string } | null = null;
      let matchingCategoryIds: string[] = [];
      
      // Get all available categories for this business
      const allCategories = await storage.getAllCategories(businessAccountId);
      
      if (businessAccount.openaiApiKey && allCategories.length > 0) {
        console.log('[Visual Match] Detecting category from', allCategories.length, 'available categories');
        
        try {
          const openai = new OpenAI({ apiKey: businessAccount.openaiApiKey });
          
          // Build category list for GPT
          const categoryNames = allCategories.map(c => c.name);
          
          const categoryDetectionResponse = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
              {
                role: 'system',
                content: `You are a jewelry classification expert. Look at the image and identify which category it belongs to.

Available categories:
${categoryNames.map((name, i) => `${i + 1}. ${name}`).join('\n')}

Respond with ONLY the exact category name from the list above. Nothing else.
If you cannot determine the category or the image doesn't match any category, respond with: NONE`
              },
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: dataUrl, detail: 'low' } },
                  { type: 'text', text: 'Which category does this jewelry belong to?' }
                ]
              }
            ],
            max_tokens: 50,
            temperature: 0
          });
          
          const rawResponse = categoryDetectionResponse.choices[0]?.message?.content?.trim() || '';
          console.log('[Visual Match] GPT category response:', rawResponse);
          
          // Log AI usage
          aiUsageLogger.logImageSearchUsage(businessAccountId, 'gpt-4o-mini', categoryDetectionResponse).catch(err =>
            console.error('[Usage] Failed to log:', err)
          );
          
          // Validate response - find matching category (case-insensitive)
          if (rawResponse && rawResponse.toUpperCase() !== 'NONE') {
            const matchedCategory = allCategories.find(c => 
              c.name.toLowerCase() === rawResponse.toLowerCase()
            );
            
            if (matchedCategory) {
              detectedCategory = { id: matchedCategory.id, name: matchedCategory.name };
              matchingCategoryIds = [matchedCategory.id];
              console.log('[Visual Match] Detected category:', detectedCategory.name, '(ID:', detectedCategory.id, ')');
            } else {
              console.log('[Visual Match] GPT response did not match any category:', rawResponse);
            }
          } else {
            console.log('[Visual Match] No category detected from image');
          }
        } catch (categoryError) {
          console.error('[Visual Match] Category detection failed:', categoryError);
          // Continue without category filtering if detection fails
        }
      } else if (!businessAccount.openaiApiKey) {
        console.log('[Visual Match] No OpenAI key configured - skipping category detection');
      } else {
        console.log('[Visual Match] No categories available - skipping category detection');
      }

      // Import the product image embedding service and jewelry detection
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      const { imageCroppingService } = await import('./services/imageCroppingService');
      const { imageHashService } = await import('./services/imageHashService');
      
      // Check if we have any products with embeddings
      const stats = await productImageEmbeddingService.getEmbeddingStats(businessAccountId);
      
      let candidateProducts: any[];
      let detectedJewelryItems: any[] = [];
      let exactMatch: any = null; // Declare at outer scope so it's accessible in response
      
      // Structure for grouped results by jewelry type
      let groupedResults: { [key: string]: any[] } = {};
      
      if (stats.withEmbedding > 0) {
        // PARALLEL PROCESSING: Run Stage 0 (pHash) and Stage 1 detection concurrently
        console.log('[Visual Match] Starting parallel processing: pHash and jewelry detection');
        const parallelStartTime = Date.now();
        
        // Launch all independent operations in parallel
        const [pHashResult, clipEmbeddingResult, detectionResult] = await Promise.all([
          // 1. Generate pHash (local, fast)
          (async () => {
            try {
              const hash = await imageHashService.generateHash(dataUrl);
              console.log(`[Visual Match] pHash generated: ${hash.substring(0, 8)}...`);
              return hash;
            } catch (e) {
              console.error('[Visual Match] pHash generation failed:', e);
              return null;
            }
          })(),
          // 2. Generate full image embedding (Vision Warehouse)
          (async () => {
            try {
              const { embedding } = await productImageEmbeddingService.embedUploadedImage(dataUrl, businessAccountId);
              console.log('[Visual Match] Full image embedding generated');
              return embedding;
            } catch (e) {
              console.error('[Visual Match] Embedding failed:', e);
              return null;
            }
          })(),
          // 3. Detect jewelry items (GPT-4o Vision API) - starts concurrently!
          (async () => {
            try {
              const detection = await jewelryDetectionService.detectJewelry(imageUrl, businessAccountId);
              console.log(`[Visual Match] Jewelry detection complete: ${detection.detectedItems?.length || 0} items`);
              return detection;
            } catch (e) {
              console.error('[Visual Match] Jewelry detection failed:', e);
              return { success: false, detectedItems: [] };
            }
          })()
        ]);
        
        console.log(`[Visual Match] Parallel processing completed in ${Date.now() - parallelStartTime}ms`);
        
        const uploadedImageHash = pHashResult;
        const fullUploadEmbedding = clipEmbeddingResult;
        
        // STAGE 0: Process exact match check with results from parallel operations
        console.log('[Visual Match] Stage 0: Checking for exact product match');
        try {
          if (fullUploadEmbedding) {
            // Search for exact matches against fullImageEmbedding column
            const exactMatchResults = await db
              .select({
                id: products.id,
                name: products.name,
                description: products.description,
                price: products.price,
                imageUrl: products.imageUrl,
                imageHash: products.imageHash,
                distance: sql<number>`${products.fullImageEmbedding} <=> ${JSON.stringify(fullUploadEmbedding)}::vector`,
              })
              .from(products)
              .where(
                and(
                  eq(products.businessAccountId, businessAccountId),
                  sql`${products.fullImageEmbedding} IS NOT NULL`
                )
              )
              .orderBy(sql`${products.fullImageEmbedding} <=> ${JSON.stringify(fullUploadEmbedding)}::vector`)
              .limit(1);
            
            if (exactMatchResults.length > 0) {
              const topMatch = exactMatchResults[0];
              const similarity = Math.max(0, 1 - topMatch.distance);
              
              console.log(`[Visual Match] Stage 0 best match: ${topMatch.name} (cosine similarity: ${(similarity * 100).toFixed(2)}%)`);
              
              // Check pHash match for TRUE exact image verification
              let pHashMatches = false;
              let pHashDistance = -1;
              
              if (uploadedImageHash && topMatch.imageHash) {
                pHashDistance = imageHashService.calculateHammingDistance(uploadedImageHash, topMatch.imageHash);
                pHashMatches = pHashDistance <= 10; // 0-10 bits = same image (stricter threshold to reduce false positives)
                console.log(`[Visual Match] pHash comparison: distance=${pHashDistance}, matches=${pHashMatches}`);
              } else {
                console.log(`[Visual Match] pHash not available for comparison (uploaded: ${!!uploadedImageHash}, product: ${!!topMatch.imageHash})`);
              }
              
              // Perfect Match requires BOTH: pHash match AND similarity ≥96%
              // Visual fingerprint match is required for "Perfect Match"
              if (pHashMatches && similarity >= 0.96) {
                console.log(`[Visual Match] EXACT MATCH FOUND! Product: ${topMatch.name} (pHash + similarity: ${(similarity * 100).toFixed(1)}%)`);
                
                // Get full product details
                const fullProduct = await storage.getProduct(topMatch.id, businessAccountId);
                if (fullProduct) {
                  exactMatch = {
                    ...fullProduct,
                    similarity: Math.round(similarity * 100),
                    matchQuality: 'perfect_match',
                    matchQualityLabel: 'Perfect Match',
                    rawVectorSimilarity: similarity,
                    pHashDistance: pHashDistance,
                    isExactMatch: true
                  };
                }
              } else {
                console.log(`[Visual Match] No exact match found (similarity: ${(similarity * 100).toFixed(1)}%, pHash match: ${pHashMatches}, distance: ${pHashDistance})`);
              }
            }
          }
        } catch (exactMatchError) {
          console.error('[Visual Match] Exact match check failed:', exactMatchError);
        }
        
        // STAGE 1: Process jewelry detection results (already completed in parallel)
        console.log('[Visual Match] Stage 1: Processing jewelry detection results');
        
        let imagesToProcess: { type: string; dataUrl: string; confidence: number; description: string; detectionIndex: number; attributes?: any }[] = [];
        let collapsedIndices = new Set<number>(); // Track which detection indices are collapsed (duplicates)
        
        // Use detection result from parallel processing
        const detection = detectionResult;
        try {
          if (detection.success && detection.detectedItems.length > 0) {
            console.log(`[Visual Match] Detected ${detection.detectedItems.length} jewelry item(s)`);
            
            // Crop ALL detected jewelry items
            const croppedImages = await imageCroppingService.cropJewelryFromUrl(imageUrl, detection.detectedItems);
            
            // Build list of images to process WITH detection index for dedup tracking
            detection.detectedItems.forEach((item, idx) => {
              const croppedDataUrl = croppedImages[idx]?.croppedDataUrl;
              if (croppedDataUrl) {
                imagesToProcess.push({
                  type: item.type,
                  dataUrl: croppedDataUrl,
                  confidence: item.confidence,
                  description: item.description,
                  detectionIndex: idx,
                  attributes: item.attributes || null
                });
              }
            });
            
            // Store ALL detected items for UI display initially (includes items with failed crops)
            // Will be filtered later to remove collapsed duplicates
            detectedJewelryItems = detection.detectedItems.map((item, idx) => ({
              type: item.type,
              category: jewelryDetectionService.mapTypeToCategory(item.type),
              confidence: item.confidence,
              description: item.description,
              croppedDataUrl: croppedImages[idx]?.croppedDataUrl || null,
              detectionIndex: idx,
              attributes: item.attributes || null
            }));
            
            console.log(`[Visual Match] Processing ${imagesToProcess.length} cropped jewelry items in parallel`);
          }
        } catch (detectionError) {
          console.log('[Visual Match] Jewelry detection failed, using original image:', detectionError);
        }
        
        // If no items detected, use original image as single item
        if (imagesToProcess.length === 0) {
          imagesToProcess.push({
            type: 'unknown',
            dataUrl: dataUrl,
            confidence: 1.0,
            description: 'Original image',
            detectionIndex: -1 // Special index for fallback image
          });
          console.log('[Visual Match] No jewelry detected, using original image');
        }
        
        // STEP 1: Generate embeddings for all detected items in parallel
        const embeddingPromises = imagesToProcess.map(async (item) => {
          try {
            const { embedding } = await productImageEmbeddingService.embedUploadedImage(item.dataUrl, businessAccountId);
            return { ...item, embedding };
          } catch (error) {
            console.error(`[Visual Match] Error embedding ${item.type}:`, error);
            return null;
          }
        });
        
        const embeddedItems = (await Promise.all(embeddingPromises)).filter((item): item is NonNullable<typeof item> => item !== null);
        console.log(`[Visual Match] Generated embeddings for ${embeddedItems.length} items`);
        
        // STEP 2: De-duplicate same-type items with high similarity (>95%)
        // This prevents duplicate earring-pair embeddings
        const cosineSimilarity = (a: number[], b: number[]): number => {
          if (a.length !== b.length) return 0;
          let dot = 0, normA = 0, normB = 0;
          for (let i = 0; i < a.length; i++) {
            dot += a[i] * b[i];
            normA += a[i] * a[i];
            normB += b[i] * b[i];
          }
          const denom = Math.sqrt(normA) * Math.sqrt(normB);
          return denom === 0 ? 0 : dot / denom;
        };
        
        const deduplicatedItems: typeof embeddedItems = [];
        for (const item of embeddedItems) {
          let isDuplicate = false;
          for (const kept of deduplicatedItems) {
            // Only compare items of same type
            if (kept.type === item.type) {
              const similarity = cosineSimilarity(item.embedding, kept.embedding);
              if (similarity >= 0.95) {
                // Keep the one with higher confidence, mark the other as collapsed
                if (item.confidence > kept.confidence) {
                  // Replace kept with item, mark kept's index as collapsed
                  collapsedIndices.add(kept.detectionIndex);
                  const idx = deduplicatedItems.indexOf(kept);
                  deduplicatedItems[idx] = item;
                } else {
                  // Mark current item's index as collapsed
                  collapsedIndices.add(item.detectionIndex);
                }
                isDuplicate = true;
                break;
              }
            }
          }
          if (!isDuplicate) {
            deduplicatedItems.push(item);
          }
        }
        
        if (collapsedIndices.size > 0) {
          console.log(`[Visual Match] De-duplicated ${collapsedIndices.size} similar items`);
          
          // Filter UI items to remove collapsed duplicates (preserves items with failed crops)
          detectedJewelryItems = detectedJewelryItems.filter(
            (item: any) => !collapsedIndices.has(item.detectionIndex)
          );
        }
        
        // STEP 3: Search for similar products using de-duplicated embeddings
        const searchPromises = deduplicatedItems.map(async (item) => {
          try {
            // Normalize type to match database format (e.g., "necklace" -> "necklaces")
            const normalizedType = jewelryDetectionService.mapTypeToCategory(item.type);
            
            // Only filter by type if it's a known jewelry category (not "others" or "unknown")
            // This prevents hiding legitimate results for unrecognized or legacy types
            const shouldFilterByType = normalizedType !== 'others' && normalizedType !== 'unknown';
            const typeFilter = shouldFilterByType ? normalizedType : undefined;
            
            if (!shouldFilterByType) {
              console.log(`[Visual Match] Skipping type filter for "${item.type}" (normalized: "${normalizedType}")`);
            }
            
            const similarProducts = await productImageEmbeddingService.searchSimilarProducts(
              item.embedding,
              businessAccountId,
              6, // Top 6 per jewelry type
              0.85, // 85% similarity threshold
              typeFilter // Filter by normalized jewelry type to avoid cross-category matches
            );
            
            return {
              type: item.type, // Keep original label for UI tabs (e.g., "Necklace", "Earring-Pair")
              confidence: item.confidence,
              description: item.description,
              croppedDataUrl: item.dataUrl,
              candidates: similarProducts.map(p => ({
                id: p.id,
                name: p.name,
                description: p.description,
                price: p.price,
                imageUrl: p.imageUrl,
                vectorSimilarity: p.similarity
              }))
            };
          } catch (error) {
            console.error(`[Visual Match] Error searching ${item.type}:`, error);
            return { type: item.type, confidence: item.confidence, candidates: [] };
          }
        });
        
        const searchResults = await Promise.all(searchPromises);
        console.log(`[Visual Match] Parallel search completed for ${searchResults.length} unique items`);
        
        // Combine all candidates (will be filtered and grouped later)
        candidateProducts = [];
        searchResults.forEach(result => {
          if (result.candidates.length > 0) {
            // Add jewelry type to each candidate for grouping
            result.candidates.forEach((p: any) => {
              candidateProducts.push({
                ...p,
                jewelryType: result.type
              });
            });
          }
        });
        
        console.log('[Visual Match] Stage 1 found', candidateProducts.length, 'total candidates across all types');
      } else {
        // No embeddings - fall back to all products (limited to 6)
        console.log('[Visual Match] No embeddings found, using all products (limited)');
        const allProducts = await storage.getAllProducts(businessAccountId);
        candidateProducts = allProducts.slice(0, 6).map((p: any) => ({
          id: p.id,
          name: p.name,
          description: p.description,
          price: p.price,
          imageUrl: p.imageUrl,
          vectorSimilarity: null
        }));
      }

      if (candidateProducts.length === 0) {
        return res.json({ 
          matches: [], 
          message: "No products found in catalog" 
        });
      }

      // Vision Warehouse with description re-ranking for improved accuracy
      console.log('[Visual Match] Using Vision Warehouse + description re-ranking');
      
      // Fixed similarity threshold - 80% minimum to show results
      // Match quality labels: Perfect Match (96%+ with pHash, Stage 0 only), Very Similar (90-96%), Somewhat Similar (80-90%)
      const similarityThreshold = 80;
      
      // DESCRIPTION & ATTRIBUTE RE-RANKING: Filter false positives using text + attribute similarity
      // Visual search groups by category (gold necklace), descriptions distinguish designs (jali work Om pendant vs plain chain)
      // Attributes provide structured comparison (complexity, dangles, motifs)
      const { attributeMatchingService } = await import('./services/attributeMatchingService');
      
      let uploadedDescriptions: Map<string, { description: string; embedding: number[] }> = new Map();
      let uploadedAttributes: Map<string, any> = new Map();
      const detectedWithDescriptions = detectedJewelryItems.filter((item: any) => item.description);
      
      // Store uploaded item attributes for matching
      detectedJewelryItems.forEach((item: any) => {
        if (item.attributes) {
          uploadedAttributes.set(item.type, item.attributes);
          console.log(`[Visual Match] Stored attributes for ${item.type}:`, JSON.stringify(item.attributes));
        }
      });
      
      if (detectedWithDescriptions.length > 0) {
        console.log(`[Visual Match] Generating description embeddings for ${detectedWithDescriptions.length} detected items IN PARALLEL`);
        try {
          // Generate text embeddings for uploaded jewelry descriptions IN PARALLEL
          const descEmbeddingPromises = detectedWithDescriptions.map(async (item: any) => {
            try {
              const descEmbedding = await embeddingService.generateEmbedding(item.description, businessAccountId);
              return { type: item.type, description: item.description, embedding: descEmbedding };
            } catch (err) {
              console.error(`[Visual Match] Failed to embed description for ${item.type}:`, err);
              return null;
            }
          });
          const descResults = await Promise.all(descEmbeddingPromises);
          descResults.filter((r): r is NonNullable<typeof r> => r !== null).forEach(r => {
            uploadedDescriptions.set(r.type, { description: r.description, embedding: r.embedding });
          });
          console.log(`[Visual Match] Generated ${uploadedDescriptions.size} description embeddings for re-ranking (parallel)`);
        } catch (descError: any) {
          console.error('[Visual Match] Description embedding failed, continuing with visual search only:', descError.message);
        }
      }
      
      // Fetch product description embeddings AND attributes for candidates
      let productDescriptionEmbeddings: Map<string, { description: string; embedding: number[] }> = new Map();
      let productAttributes: Map<string, any> = new Map();
      if (candidateProducts.length > 0) {
        const productIds = candidateProducts.map((p: any) => p.id);
        try {
          const descEmbeddingRows = await db.select({
            productId: productJewelryEmbeddings.productId,
            description: productJewelryEmbeddings.description,
            descriptionEmbedding: productJewelryEmbeddings.descriptionEmbedding,
            jewelryType: productJewelryEmbeddings.jewelryType,
            attributes: productJewelryEmbeddings.attributes
          })
          .from(productJewelryEmbeddings)
          .where(sql`${productJewelryEmbeddings.productId} = ANY(${productIds})`);
          
          for (const row of descEmbeddingRows) {
            if (row.descriptionEmbedding && row.description) {
              productDescriptionEmbeddings.set(row.productId, { 
                description: row.description, 
                embedding: row.descriptionEmbedding as number[] 
              });
            }
            if (row.attributes) {
              productAttributes.set(row.productId, row.attributes);
            }
          }
          console.log(`[Visual Match] Found ${productDescriptionEmbeddings.size} products with description embeddings, ${productAttributes.size} with attributes`);
        } catch (fetchError: any) {
          console.error('[Visual Match] Failed to fetch product descriptions/attributes:', fetchError.message);
        }
      }
      
      // Helper: Compute cosine similarity between two vectors
      const cosineSimilarity = (a: number[], b: number[]): number => {
        if (a.length !== b.length) return 0;
        let dot = 0, normA = 0, normB = 0;
        for (let i = 0; i < a.length; i++) {
          dot += a[i] * b[i];
          normA += a[i] * a[i];
          normB += b[i] * b[i];
        }
        return dot / (Math.sqrt(normA) * Math.sqrt(normB));
      };
      
      // Score scaling function for jewelry matching:
      // - 0.98+ → 100% (exact match)
      // - 0.96-0.98 → 96-99% (Perfect Match range - only shown if pHash matches in Stage 0)
      // - 0.92-0.96 → 90-96% (Very Similar)
      // - 0.88-0.92 → 80-90% (Somewhat Similar)
      // - Below 0.88 → under 80% (filtered out)
      const scaleSimilarity = (rawSimilarity: number): number => {
        if (rawSimilarity >= 0.98) return 100; // Exact/near-exact match
        if (rawSimilarity >= 0.96) {
          // 0.96-0.98 → 96-99%
          return Math.round(96 + (rawSimilarity - 0.96) * 150);
        }
        if (rawSimilarity >= 0.92) {
          // 0.92-0.96 → 90-96%
          return Math.round(90 + (rawSimilarity - 0.92) * 150);
        }
        if (rawSimilarity >= 0.88) {
          // 0.88-0.92 → 80-90%
          return Math.round(80 + (rawSimilarity - 0.88) * 250);
        }
        // Below 0.88 → capped at 79% to ensure filtering
        return Math.min(79, Math.round(rawSimilarity * 90));
      };
      
      // HARD FILTER: Products must pass similarity threshold AND attribute similarity
      // Step 1: Get similarity scores for all candidates
      // Step 2: Filter by attribute match (description no longer used as filter)
      // Step 3: Apply attribute penalties to adjust final ranking
      const ATTRIBUTE_SCORE_THRESHOLD = 0.50; // 50% minimum attribute match required
      
      const productsWithScores = candidateProducts
        .filter((p: any) => p.vectorSimilarity !== null)
        .map((p: any) => {
          const clipScore = scaleSimilarity(p.vectorSimilarity);
          let descriptionSimilarity = 0;
          let hasDescriptionMatch = false;
          let passesDescriptionFilter = false;
          let attributeScore = 0;
          let hasAttributeMatch = false;
          let attributeMatchResult: any = null;
          
          // Description similarity is kept for display/logging but NOT used as a filter
          const uploadedDesc = uploadedDescriptions.get(p.jewelryType);
          const productDesc = productDescriptionEmbeddings.get(p.id);
          
          if (uploadedDesc && productDesc) {
            descriptionSimilarity = cosineSimilarity(uploadedDesc.embedding, productDesc.embedding);
            hasDescriptionMatch = true;
          }
          
          // Check attribute matching (if both uploaded and product have attributes)
          const uploadedAttr = uploadedAttributes.get(p.jewelryType);
          const productAttr = productAttributes.get(p.id);
          
          if (uploadedAttr && productAttr) {
            // Check for hard disqualification - pass RAW similarity score (not scaled) to prevent inflated scores from bypassing checks
            // p.vectorSimilarity is the raw cosine similarity (0-1 range) before sigmoid scaling
            const rawClipScore = p.vectorSimilarity;
            const disqualifyCheck = attributeMatchingService.shouldDisqualify(uploadedAttr, productAttr, undefined, rawClipScore, p.name);
            if (disqualifyCheck.disqualify) {
              console.log(`[Visual Match] DISQUALIFIED ${p.name}: ${disqualifyCheck.reason}`);
              return {
                ...p,
                scaledSimilarity: clipScore,
                rawSimilarity: p.vectorSimilarity,
                descriptionSimilarity,
                hasDescriptionMatch,
                passesDescriptionFilter: false,
                attributeScore: 0,
                hasAttributeMatch: true,
                disqualified: true,
                disqualifyReason: disqualifyCheck.reason
              };
            }
            
            // Calculate attribute match score
            attributeMatchResult = attributeMatchingService.calculateAttributeScore(uploadedAttr, productAttr);
            attributeScore = attributeMatchResult.score;
            hasAttributeMatch = true;
            
            console.log(`[Visual Match] ${p.name} attribute score: ${(attributeScore * 100).toFixed(1)}%, matched: [${attributeMatchResult.matchedAttributes.join(', ')}], mismatched: [${attributeMatchResult.mismatchedAttributes.join(', ')}]`);
          }
          
          // Pass filter if:
          // 1. Attribute score is acceptable (50%+), OR
          // 2. No attributes available (legacy products - allow through with visual similarity only)
          const noDataAvailable = !hasAttributeMatch;
          const passesFilter = (hasAttributeMatch && attributeScore >= ATTRIBUTE_SCORE_THRESHOLD) ||
                               noDataAvailable; // Allow legacy products through
          
          if (!passesFilter) {
            if (hasAttributeMatch && attributeScore < ATTRIBUTE_SCORE_THRESHOLD) {
              console.log(`[Visual Match] FILTERED OUT ${p.name}: raw ${(p.vectorSimilarity * 100).toFixed(1)}%, scaled ${clipScore.toFixed(1)}%, attr ${(attributeScore * 100).toFixed(1)}% < ${ATTRIBUTE_SCORE_THRESHOLD * 100}%`);
            }
          } else {
            const reason = noDataAvailable ? '(legacy - similarity only)' : '';
            console.log(`[Visual Match] PASSED ${p.name}: raw ${(p.vectorSimilarity * 100).toFixed(1)}%, scaled ${clipScore.toFixed(1)}%, attr ${(attributeScore * 100).toFixed(1)}% ${reason}`);
          }
          
          // Calculate combined score for ranking (visual similarity 70%, Attributes 30%)
          const combinedScore = hasAttributeMatch
            ? (clipScore * 0.70) + (attributeScore * 100 * 0.30)
            : clipScore; // Fallback to pure visual similarity if no attributes
          
          return {
            ...p,
            scaledSimilarity: clipScore,
            rawSimilarity: p.vectorSimilarity,
            descriptionSimilarity,
            hasDescriptionMatch,
            passesDescriptionFilter: passesFilter,
            attributeScore,
            hasAttributeMatch,
            attributeMatchResult,
            combinedScore
          };
        })
        // Apply filters: Use RAW CLIP threshold (not sigmoid-scaled) AND attribute pass
        // Raw similarity is 0-1, threshold is percentage, so divide threshold by 100
        .filter((p: any) => (p.rawSimilarity * 100) >= similarityThreshold && p.passesDescriptionFilter && !p.disqualified)
        .sort((a: any, b: any) => {
          // Sort by combined score (considers CLIP, attributes, and description)
          return b.combinedScore - a.combinedScore;
        });
      
      console.log('[Visual Match] Found', productsWithScores.length, 'products passing all filters');
      
      // Fetch complete product data with categories and tags
      const allMatchedProducts = await Promise.all(
        productsWithScores.map(async (product: any) => {
          const fullProduct = await storage.getProduct(product.id, businessAccountId);
          if (!fullProduct) return null;
          
          const [categories, tags] = await Promise.all([
            storage.getProductCategories(product.id),
            storage.getProductTags(product.id)
          ]);
          
          // Determine match quality label based on scaled similarity percentage
          // Stage 1 (similarity-based) matches should NOT show "Perfect Match"
          // Perfect Match is reserved for Stage 0 exact matches (pHash + CLIP verification)
          // Very Similar: 90-96%, Somewhat Similar: 80-90%
          let matchQuality = 'somewhat_similar';
          let matchQualityLabel = 'Somewhat Similar';
          if (product.scaledSimilarity >= 96) {
            // Stage 1 max is "Very Similar" - Perfect Match requires pHash (Stage 0)
            matchQuality = 'very_similar';
            matchQualityLabel = 'Very Similar';
          } else if (product.scaledSimilarity >= 90) {
            matchQuality = 'very_similar';
            matchQualityLabel = 'Very Similar';
          }
          
          return {
            ...fullProduct,
            categories,
            tags,
            similarity: product.scaledSimilarity,
            matchQuality,
            matchQualityLabel,
            rawVectorSimilarity: product.rawSimilarity,
            descriptionSimilarity: product.descriptionSimilarity || 0,
            hasDescriptionMatch: product.hasDescriptionMatch || false,
            attributeScore: product.attributeScore || 0,
            hasAttributeMatch: product.hasAttributeMatch || false,
            combinedScore: product.combinedScore || product.scaledSimilarity,
            jewelryType: product.jewelryType || 'unknown'
          };
        })
      ).then(results => results.filter((p: any) => p !== null));
      
      // STEP 3: Group results by jewelry type
      const matchesByType: { [key: string]: any[] } = {};
      allMatchedProducts.forEach((product: any) => {
        const type = product.jewelryType || 'unknown';
        if (!matchesByType[type]) {
          matchesByType[type] = [];
        }
        // Avoid duplicates (same product might match multiple searches)
        if (!matchesByType[type].some((p: any) => p.id === product.id)) {
          matchesByType[type].push(product);
        }
      });
      
      // Sort each group by match quality first (Very Similar before Somewhat Similar), then by combined score
      const qualityOrder: Record<string, number> = { 'perfect_match': 0, 'very_similar': 1, 'somewhat_similar': 2, 'related': 3 };
      const sortByQualityThenScore = (a: any, b: any) => {
        const qualityDiff = (qualityOrder[a.matchQuality] || 3) - (qualityOrder[b.matchQuality] || 3);
        if (qualityDiff !== 0) return qualityDiff;
        return b.combinedScore - a.combinedScore;
      };
      
      Object.keys(matchesByType).forEach(type => {
        matchesByType[type] = matchesByType[type]
          .sort(sortByQualityThenScore)
          .slice(0, 6);
      });
      
      console.log('[Visual Match] Grouped results:', Object.keys(matchesByType).map(t => `${t}: ${matchesByType[t].length}`).join(', '));
      
      // Also create flat list for backwards compatibility (limit to top 10 after re-ranking)
      const flatMatches = Object.values(matchesByType).flat().sort(sortByQualityThenScore).slice(0, 10);

      // Save matched products to the uploaded image record for history
      try {
        await storage.updateUploadedImageMatchedProducts(imageUrl, businessAccountId, flatMatches);
        console.log('[Visual Match] Saved matched products to history');
      } catch (saveError) {
        console.error('[Visual Match] Failed to save matched products:', saveError);
      }

      res.json({
        success: true,
        imageDescription: 'No similar products found in your collection. Try uploading a different image.',
        detectedCategory: detectedCategory?.name || null,
        exactMatch: exactMatch || null, // Exact product match (≥95% full image similarity)
        matches: flatMatches,
        matchesByType,
        croppedJewelry: detectedJewelryItems.length > 0 ? {
          detected: true,
          primaryImage: detectedJewelryItems[0]?.croppedDataUrl || null,
          type: detectedJewelryItems[0]?.type || null,
          description: detectedJewelryItems[0]?.description || null,
          confidence: detectedJewelryItems[0]?.confidence || null,
          allItems: detectedJewelryItems
        } : { detected: false },
        stats: { 
          candidatesEvaluated: candidateProducts.length,
          embeddingsAvailable: stats.withEmbedding,
          totalProducts: stats.total,
          matchMethod: 'jina_clip_only',
          jewelryTypesDetected: Object.keys(matchesByType).length,
          hasExactMatch: !!exactMatch
        }
      });
    } catch (error: any) {
      console.error('[Visual Match] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // OPTIMIZED: Combined upload + detection SSE endpoint
  // Uploads to R2 in parallel with detection to eliminate wait time
  app.post("/api/chat/widget/detect-stream", chatImageUpload.single('image'), async (req, res) => {
    try {
      const { businessAccountId } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No image file uploaded" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || !businessAccount.openaiApiKey) {
        return res.status(400).json({ error: "Business account or OpenAI API key not found" });
      }

      // Set up SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.flushHeaders();

      const sendEvent = (eventType: string, data: any) => {
        res.write(`event: ${eventType}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      // Start R2 upload in background immediately (non-blocking)
      sendEvent('status', { stage: 'starting', message: 'Processing image...' });
      
      let imageUrlPromise: Promise<string>;
      
      // Ensure R2 is initialized and start upload in background
      await r2Storage.ensureInitialized();
      if (r2Storage.isEnabled()) {
        imageUrlPromise = (async () => {
          const result = await r2Storage.uploadFile(
            req.file!.buffer,
            req.file!.originalname,
            "chat-images",
            req.file!.mimetype,
            businessAccountId
          );
          if (result.success && result.url) {
            console.log('[Detect Stream] R2 upload completed:', result.url);
            // Track the uploaded image in database
            const r2Key = r2Storage.extractKeyFromUrl(result.url);
            try {
              await storage.createUploadedImage({
                businessAccountId,
                imageUrl: result.url,
                r2Key: r2Key || undefined,
                originalFilename: req.file!.originalname,
                fileSize: req.file!.size,
                source: 'visual_search'
              });
            } catch (trackError) {
              console.error('[Detect Stream] Failed to track image:', trackError);
            }
            return result.url;
          }
          throw new Error('R2 upload failed');
        })();
      } else {
        // Fallback to local storage (blocking since it's fast)
        const correctDir = path.join(process.cwd(), "uploads", "business-photos", businessAccountId);
        if (!fs.existsSync(correctDir)) {
          fs.mkdirSync(correctDir, { recursive: true });
        }
        const timestamp = Date.now();
        const uniqueName = `${timestamp}-${randomUUID()}${path.extname(req.file.originalname)}`;
        const correctPath = path.join(correctDir, uniqueName);
        fs.writeFileSync(correctPath, req.file.buffer);
        const localUrl = `/uploads/business-photos/${businessAccountId}/${uniqueName}`;
        imageUrlPromise = Promise.resolve(localUrl);
        console.log('[Detect Stream] Saved locally:', localUrl);
      }

      // Convert buffer to base64 for detection (immediate, no network)
      const imageBuffer = req.file.buffer;
      const mimeType = req.file.mimetype;
      const base64Image = imageBuffer.toString('base64');
      const dataUrl = `data:${mimeType};base64,${base64Image}`;

      // Import services
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      const { imageCroppingService } = await import('./services/imageCroppingService');
      const { imageHashService } = await import('./services/imageHashService');
      const { attributeMatchingService } = await import('./services/attributeMatchingService');

      // PARALLEL PROCESSING: Run Stage 0 (pHash + CLIP) AND jewelry detection concurrently
      // This cuts processing time roughly in half by not waiting for one to finish before starting the other
      sendEvent('status', { stage: 'stage0', message: 'Analyzing image...' });
      
      const parallelStartTime = Date.now();
      const [pHashResult, clipEmbeddingResult, detectionResult] = await Promise.all([
        // 1. pHash for exact match (local, fast)
        imageHashService.generateHash(dataUrl).catch(() => null),
        // 2. CLIP embedding for similarity search (Jina API - ~30-40s)
        productImageEmbeddingService.embedUploadedImage(dataUrl, businessAccountId as string).catch(() => ({ embedding: null })),
        // 3. Jewelry detection with attribute extraction (OpenAI Vision - ~30-60s) - runs concurrently!
        // Use dataUrl directly since we have the image in memory
        jewelryDetectionService.detectJewelry(dataUrl, businessAccountId as string).catch((e) => {
          console.error('[Detect Stream] Jewelry detection failed:', e);
          return { success: false, detectedItems: [] };
        })
      ]);
      console.log(`[Detect Stream] Parallel processing completed in ${Date.now() - parallelStartTime}ms`);
      
      // Wait for R2 upload to complete for history tracking (should be done by now since detection takes longer)
      const imgUrl = await imageUrlPromise;

      let exactMatch = null;
      if (clipEmbeddingResult.embedding) {
        const exactMatchResults = await db
          .select({
            id: products.id,
            name: products.name,
            description: products.description,
            price: products.price,
            imageUrl: products.imageUrl,
            imageHash: products.imageHash,
            distance: sql<number>`${products.fullImageEmbedding} <=> ${JSON.stringify(clipEmbeddingResult.embedding)}::vector`,
          })
          .from(products)
          .where(
            and(
              eq(products.businessAccountId, businessAccountId as string),
              sql`${products.fullImageEmbedding} IS NOT NULL`
            )
          )
          .orderBy(sql`${products.fullImageEmbedding} <=> ${JSON.stringify(clipEmbeddingResult.embedding)}::vector`)
          .limit(1);

        if (exactMatchResults.length > 0) {
          const topMatch = exactMatchResults[0];
          const similarity = Math.max(0, 1 - topMatch.distance);
          
          let pHashMatches = false;
          let pHashDistance = -1;
          
          if (pHashResult && topMatch.imageHash) {
            pHashDistance = imageHashService.calculateHammingDistance(pHashResult, topMatch.imageHash);
            pHashMatches = pHashDistance <= 10;
          }

          if (pHashMatches && similarity >= 0.96) {
            const fullProduct = await storage.getProduct(topMatch.id, businessAccountId as string);
            if (fullProduct) {
              exactMatch = {
                ...fullProduct,
                similarity: Math.round(similarity * 100),
                matchQuality: 'perfect_match',
                matchQualityLabel: 'Perfect Match',
                isExactMatch: true
              };
              
              // Send exact match immediately!
              sendEvent('exactMatch', { match: exactMatch });
            }
          }
        }
      }

      // STAGE 1: Process jewelry detection results (already completed in parallel)
      sendEvent('status', { stage: 'stage1', message: 'Processing detected jewelry...' });

      let hasSentResults = false;
      const allMatchedProducts: any[] = []; // Collect all matched products for history
      
      // Add exact match to collection if found
      if (exactMatch) {
        allMatchedProducts.push({
          id: exactMatch.id,
          name: exactMatch.name,
          description: exactMatch.description,
          price: exactMatch.price,
          imageUrl: exactMatch.imageUrl,
          similarity: exactMatch.similarity,
          matchQuality: exactMatch.matchQuality,
          isExactMatch: true
        });
      }
      
      try {
        // Use detection result from parallel processing (no need to call again!)
        const detection = detectionResult;
        
        if (detection.success && detection.detectedItems.length > 0) {
          // Crop and embed in parallel
          const croppedImages = await imageCroppingService.cropJewelryFromUrl(imgUrl, detection.detectedItems);
          
          // Check if background removal is enabled
          const widgetSettings = await storage.getWidgetSettings(businessAccountId as string);
          const BACKGROUND_REMOVAL_ENABLED = true; // Always enabled for best matching accuracy
          
          // OPTIMIZATION: Skip heavy background removal during initial upload (~30 sec saved)
          // If BG removal is enabled, save raw cropped images as placeholders (replaced when user clicks "Find Similar")
          // If BG removal is disabled, save cropped images directly (no replacement needed)
          try {
            await storage.clearProcessedImages(imgUrl, businessAccountId as string);
            
            for (let i = 0; i < croppedImages.length; i++) {
              const crop = croppedImages[i];
              const itemType = detection.detectedItems[i]?.type || `Item ${i + 1}`;
              await storage.addProcessedImageToUpload(imgUrl, businessAccountId as string, itemType, crop.croppedDataUrl);
              console.log(`[Visual Match Stream] Saved cropped image for ${itemType} (BG removal: ${BACKGROUND_REMOVAL_ENABLED ? 'deferred' : 'disabled'})`);
            }
          } catch (saveError: any) {
            console.warn('[Visual Match Stream] Failed to save cropped images:', saveError.message);
          }
          
          // Send detection event WITH cropped images, attributes, and bounding boxes
          sendEvent('detection', { 
            detected: true, 
            itemCount: detection.detectedItems.length,
            imageWidth: detection.imageWidth,
            imageHeight: detection.imageHeight,
            items: croppedImages.map((crop, idx) => ({ 
              type: detection.detectedItems[idx].type, 
              description: detection.detectedItems[idx].description,
              croppedDataUrl: crop.croppedDataUrl,
              confidence: detection.detectedItems[idx].confidence || 1.0,
              attributes: detection.detectedItems[idx].attributes || null,
              boundingBox: detection.detectedItems[idx].boundingBox || null
            }))
          });
          
          const embeddingPromises = croppedImages.map(async (crop, idx) => {
            try {
              const { embedding } = await productImageEmbeddingService.embedUploadedImage(crop.croppedDataUrl, businessAccountId as string);
              return { ...detection.detectedItems[idx], embedding, croppedDataUrl: crop.croppedDataUrl };
            } catch {
              return null;
            }
          });

          const embeddedItems = (await Promise.all(embeddingPromises)).filter(Boolean);

          // Search for each item and stream results
          for (const item of embeddedItems) {
            if (!item || !item.embedding) continue;
            
            const normalizedType = jewelryDetectionService.mapTypeToCategory(item.type);
            const typeFilter = normalizedType !== 'others' && normalizedType !== 'unknown' ? normalizedType : undefined;

            let similarProducts = await productImageEmbeddingService.searchSimilarProducts(
              item.embedding,
              businessAccountId as string,
              12, // Get more initially for description filtering
              0.85, // 85% similarity threshold
              typeFilter
            );

            // FINAL STAGE: Filter by description similarity AND attribute matching
            if (similarProducts.length > 0 && item.description) {
              try {
                // Generate text embedding for the detected item's description
                const queryDescriptionEmbedding = await embeddingService.generateEmbedding(
                  item.description,
                  businessAccountId as string
                );
                
                // Batch-load all description embeddings AND attributes in one query (avoid N+1)
                const productIds = similarProducts.map(p => p.id);
                const productJewelryData = await db
                  .select({ 
                    productId: productJewelryEmbeddings.productId,
                    descriptionEmbedding: productJewelryEmbeddings.descriptionEmbedding,
                    attributes: productJewelryEmbeddings.attributes
                  })
                  .from(productJewelryEmbeddings)
                  .where(inArray(productJewelryEmbeddings.productId, productIds));
                
                // Create maps for quick lookup
                const descEmbeddingMap = new Map<string, number[]>();
                const attributesMap = new Map<string, any>();
                for (const row of productJewelryData) {
                  if (row.descriptionEmbedding) {
                    descEmbeddingMap.set(row.productId, row.descriptionEmbedding as number[]);
                  }
                  if (row.attributes) {
                    attributesMap.set(row.productId, row.attributes);
                  }
                }
                
                // Get uploaded item attributes (if available from detection)
                const uploadedAttributes = (item as any).attributes || null;
                if (uploadedAttributes) {
                  console.log(`[Visual Match] Using uploaded attributes for ${(item as any).type}:`, JSON.stringify(uploadedAttributes));
                } else {
                  console.log(`[Visual Match] No uploaded attributes available for ${(item as any).type}, using description-only filtering`);
                }
                
                // Thresholds for filtering
                const DESCRIPTION_SIMILARITY_THRESHOLD = 0.50; // 50% description match
                const ATTRIBUTE_SCORE_THRESHOLD = 0.70; // 70% attribute match as fallback (lowered to allow similar patterns with different colors)
                
                // Filter products by description similarity OR attribute matching
                const filteredProducts = [];
                for (const product of similarProducts) {
                  const productDescEmb = descEmbeddingMap.get(product.id);
                  const productAttributes = attributesMap.get(product.id);
                  
                  let descSimilarity = 0;
                  let hasDescriptionMatch = false;
                  let passesDescriptionFilter = false;
                  let attributeScore = 0;
                  let hasAttributeMatch = false;
                  let isDisqualified = false;
                  let disqualifyReason = '';
                  
                  // Calculate description similarity
                  if (productDescEmb && productDescEmb.length > 0) {
                    let dotProduct = 0;
                    let normA = 0;
                    let normB = 0;
                    for (let i = 0; i < queryDescriptionEmbedding.length; i++) {
                      dotProduct += queryDescriptionEmbedding[i] * productDescEmb[i];
                      normA += queryDescriptionEmbedding[i] * queryDescriptionEmbedding[i];
                      normB += productDescEmb[i] * productDescEmb[i];
                    }
                    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
                    descSimilarity = denominator > 0 ? dotProduct / denominator : 0;
                    hasDescriptionMatch = true;
                    passesDescriptionFilter = descSimilarity >= DESCRIPTION_SIMILARITY_THRESHOLD;
                  }
                  
                  // Calculate attribute matching (if both uploaded and product have attributes)
                  if (uploadedAttributes && productAttributes) {
                    // Check for hard disqualification (e.g., minimal vs intricate complexity)
                    // Pass RAW CLIP score (product.similarity is 0-1 raw cosine similarity, not scaled)
                    const rawClipScore = product.similarity;
                    const disqualifyCheck = attributeMatchingService.shouldDisqualify(uploadedAttributes, productAttributes, undefined, rawClipScore, product.name);
                    if (disqualifyCheck.disqualify) {
                      isDisqualified = true;
                      disqualifyReason = disqualifyCheck.reason;
                      console.log(`[Visual Match] DISQUALIFIED "${product.name}": ${disqualifyReason}`);
                    } else {
                      // Calculate attribute match score
                      const matchResult = attributeMatchingService.calculateAttributeScore(uploadedAttributes, productAttributes);
                      attributeScore = matchResult.score;
                      hasAttributeMatch = true;
                      console.log(`[Visual Match] ${product.name} attribute score: ${(attributeScore * 100).toFixed(1)}%, matched: [${matchResult.matchedAttributes.join(', ')}], mismatched: [${matchResult.mismatchedAttributes.join(', ')}]`);
                    }
                  }
                  
                  // Pass filter if:
                  // 1. Not disqualified by attributes, AND
                  // 2. Attribute score >= threshold OR no data available (description no longer used as filter)
                  const noDataAvailable = !hasAttributeMatch;
                  const passesFilter = !isDisqualified && (
                    (hasAttributeMatch && attributeScore >= ATTRIBUTE_SCORE_THRESHOLD) ||
                    noDataAvailable
                  );
                  
                  if (passesFilter) {
                    // Calculate combined score for ranking (CLIP 70%, Attributes 30% - description removed)
                    const clipScore = product.similarity * 100;
                    const combinedScore = hasAttributeMatch
                      ? (clipScore * 0.70) + (attributeScore * 100 * 0.30)
                      : clipScore;
                    
                    filteredProducts.push({
                      ...product,
                      descriptionSimilarity: descSimilarity,
                      attributeScore: attributeScore,
                      combinedScore: combinedScore
                    });
                    console.log(`[Visual Match] PASSED "${product.name}": similarity ${clipScore.toFixed(1)}%, attr ${(attributeScore * 100).toFixed(1)}%`);
                  } else if (!isDisqualified) {
                    console.log(`[Visual Match] Filtered out "${product.name}" - attr: ${(attributeScore * 100).toFixed(1)}%`);
                  }
                }
                
                // Sort by combined score
                filteredProducts.sort((a, b) => (b.combinedScore || b.similarity * 100) - (a.combinedScore || a.similarity * 100));
                
                similarProducts = filteredProducts;
                console.log(`[Visual Match] After description+attribute filter: ${similarProducts.length} products remain`);
              } catch (descFilterError) {
                console.error('[Visual Match] Description/attribute filtering failed:', descFilterError);
                // Continue with unfiltered results if filtering fails
              }
            }

            if (similarProducts.length > 0) {
              hasSentResults = true;
              // Stream partial results as they come in
              const productsToSend = similarProducts.slice(0, 6).map(p => ({
                id: p.id,
                name: p.name,
                description: p.description,
                price: p.price,
                imageUrl: p.imageUrl,
                similarity: Math.round(p.similarity * 100)
              }));
              
              sendEvent('similarProducts', {
                jewelryType: item.type,
                products: productsToSend
              });
              
              // Add to collection for history (avoid duplicates)
              for (const prod of productsToSend) {
                if (!allMatchedProducts.some(p => p.id === prod.id)) {
                  allMatchedProducts.push(prod);
                }
              }
            }
          }
        }
      } catch (detectionError) {
        console.error('[Visual Match Stream] Jewelry detection failed:', detectionError);
      }

      // Save matched products to history before completing
      if (allMatchedProducts.length > 0) {
        try {
          await storage.updateUploadedImageMatchedProducts(imgUrl, businessAccountId as string, allMatchedProducts);
          console.log(`[Visual Match Stream] Saved ${allMatchedProducts.length} matched products to history`);
        } catch (saveError) {
          console.error('[Visual Match Stream] Failed to save matched products:', saveError);
        }
      }

      // Complete - include imageUrl so client knows the R2 URL for manual crop functionality
      sendEvent('complete', { 
        success: true, 
        hasExactMatch: !!exactMatch,
        hasResults: hasSentResults || !!exactMatch,
        message: exactMatch ? 'Perfect match found!' : (hasSentResults ? 'Search complete' : 'No matches found'),
        imageUrl: imgUrl
      });
      
      res.end();
    } catch (error: any) {
      console.error('[Detect Stream] Error:', error);
      res.write(`event: error\ndata: ${JSON.stringify({ message: error.message })}\n\n`);
      res.end();
    }
  });

  // Legacy GET-based SSE endpoint for backward compatibility (used by EmbedChat widget and external callers)
  // The new POST /api/chat/widget/detect-stream is preferred for internal use
  app.get("/api/chat/widget/match-products-stream", async (req, res) => {
    try {
      const { businessAccountId, imageUrl } = req.query;
      
      if (!businessAccountId || !imageUrl) {
        return res.status(400).json({ error: "businessAccountId and imageUrl required" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId as string);
      if (!businessAccount || !businessAccount.openaiApiKey) {
        return res.status(400).json({ error: "Business account or OpenAI API key not found" });
      }

      // Set up SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.flushHeaders();

      const sendEvent = (eventType: string, data: any) => {
        res.write(`event: ${eventType}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent('status', { stage: 'starting', message: 'Processing image...' });

      // Import services
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      const { imageCroppingService } = await import('./services/imageCroppingService');
      const { imageHashService } = await import('./services/imageHashService');
      const { attributeMatchingService } = await import('./services/attributeMatchingService');

      // Read image from URL
      let imageBuffer: Buffer;
      let mimeType: string;
      const imgUrl = imageUrl as string;

      if (imgUrl.startsWith('https://')) {
        const response = await fetch(imgUrl);
        if (!response.ok) {
          sendEvent('error', { message: 'Image file not found' });
          return res.end();
        }
        imageBuffer = Buffer.from(await response.arrayBuffer());
        mimeType = response.headers.get('content-type') || 'image/jpeg';
      } else {
        const imagePath = path.join(process.cwd(), imgUrl.replace(/^\//, ''));
        if (!fs.existsSync(imagePath)) {
          sendEvent('error', { message: 'Image file not found' });
          return res.end();
        }
        imageBuffer = fs.readFileSync(imagePath);
        mimeType = 'image/jpeg';
      }

      const base64Image = imageBuffer.toString('base64');
      const dataUrl = `data:${mimeType};base64,${base64Image}`;

      // Parallel processing
      sendEvent('status', { stage: 'stage0', message: 'Analyzing image...' });
      
      const [pHashResult, clipEmbeddingResult, detectionResult] = await Promise.all([
        imageHashService.generateHash(dataUrl).catch(() => null),
        productImageEmbeddingService.embedUploadedImage(dataUrl, businessAccountId as string).catch(() => ({ embedding: null })),
        jewelryDetectionService.detectJewelry(imgUrl, businessAccountId as string).catch((e) => {
          console.error('[GET Stream] Jewelry detection failed:', e);
          return { success: false, detectedItems: [] };
        })
      ]);

      // Check for exact match
      let exactMatch = null;
      if (clipEmbeddingResult.embedding) {
        const exactMatchResults = await db
          .select({
            id: products.id,
            name: products.name,
            description: products.description,
            price: products.price,
            imageUrl: products.imageUrl,
            imageHash: products.imageHash,
            distance: sql<number>`${products.fullImageEmbedding} <=> ${JSON.stringify(clipEmbeddingResult.embedding)}::vector`,
          })
          .from(products)
          .where(
            and(
              eq(products.businessAccountId, businessAccountId as string),
              sql`${products.fullImageEmbedding} IS NOT NULL`
            )
          )
          .orderBy(sql`${products.fullImageEmbedding} <=> ${JSON.stringify(clipEmbeddingResult.embedding)}::vector`)
          .limit(1);

        if (exactMatchResults.length > 0) {
          const topMatch = exactMatchResults[0];
          const similarity = Math.max(0, 1 - topMatch.distance);
          
          if (similarity >= 0.96) {
            const fullProduct = await storage.getProduct(topMatch.id, businessAccountId as string);
            if (fullProduct) {
              exactMatch = {
                ...fullProduct,
                similarity: Math.round(similarity * 100),
                matchQuality: 'perfect_match',
              };
              sendEvent('exactMatch', { match: exactMatch });
            }
          }
        }
      }

      // Send detection results
      if (detectionResult.success && 'detectedItems' in detectionResult && detectionResult.detectedItems.length > 0) {
        sendEvent('detection', {
          detected: true,
          itemCount: detectionResult.detectedItems.length,
          items: detectionResult.detectedItems.map(item => ({
            type: item.type,
            confidence: item.confidence,
            description: item.description,
            croppedDataUrl: item.croppedDataUrl,
            boundingBox: item.boundingBox
          })),
          imageWidth: 'imageWidth' in detectionResult ? detectionResult.imageWidth : 100,
          imageHeight: 'imageHeight' in detectionResult ? detectionResult.imageHeight : 100
        });
      }

      // Complete
      sendEvent('complete', { 
        success: true, 
        hasExactMatch: !!exactMatch,
        hasResults: !!exactMatch || (detectionResult.success && 'detectedItems' in detectionResult && detectionResult.detectedItems.length > 0),
        message: exactMatch ? 'Perfect match found!' : 'Search complete',
        imageUrl: imgUrl
      });
      
      res.end();
    } catch (error: any) {
      console.error('[GET Stream] Error:', error);
      res.write(`event: error\ndata: ${JSON.stringify({ message: error.message })}\n\n`);
      res.end();
    }
  });

  // Chat widget visual search using Vision Warehouse (with crop support)
  app.post("/api/chat/widget/visual-search", async (req, res) => {
    try {
      const { businessAccountId, imageUrl, boundingBox } = req.body;
      
      if (!businessAccountId || !imageUrl) {
        return res.status(400).json({ error: "businessAccountId and imageUrl required" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Check if Vision Warehouse is configured
      const visualSearchModel = businessAccount.visualSearchModel || 'google_vision_warehouse';
      const useVisionWarehouse = visualSearchModel === 'google_vision_warehouse' &&
        businessAccount.googleVisionWarehouseEndpointId &&
        businessAccount.googleVisionWarehouseCredentials;

      if (!useVisionWarehouse) {
        return res.status(400).json({ 
          error: "Visual search is not configured. Please configure Google Vision Warehouse in settings." 
        });
      }

      // Get widget settings for thresholds and display mode
      const widgetSettings = await storage.getWidgetSettings(businessAccountId);
      const perfectMatchThreshold = (widgetSettings?.perfectMatchThreshold ? parseFloat(widgetSettings.perfectMatchThreshold) : 96) / 100;
      const verySimilarThreshold = (widgetSettings?.verySimilarThreshold ? parseFloat(widgetSettings.verySimilarThreshold) : 85) / 100;
      const somewhatSimilarThreshold = (widgetSettings?.somewhatSimilarThreshold ? parseFloat(widgetSettings.somewhatSimilarThreshold) : 70) / 100;
      const showMatchPercentage = widgetSettings?.showMatchPercentage === 'true';

      console.log('[Chat Visual Search] Starting Vision Warehouse search');

      // Fetch image with security validation
      const sharp = (await import('sharp')).default;
      let imageBuffer: Buffer;
      
      let fetchUrl = imageUrl as string;
      
      // Security: Reject path traversal attempts
      if (fetchUrl.includes('..') || fetchUrl.includes('%2e%2e') || fetchUrl.includes('%2E%2E')) {
        return res.status(400).json({ error: 'Invalid image URL' });
      }
      
      // For local paths, only allow uploads directory
      if (fetchUrl.startsWith('/')) {
        // Restrict to uploads directory only
        if (!fetchUrl.startsWith('/uploads/')) {
          return res.status(400).json({ error: 'Invalid image path' });
        }
        
        if (process.env.NODE_ENV === 'development') {
          const domain = process.env.REPLIT_DEV_DOMAIN || 'localhost:5000';
          const protocol = domain.includes('localhost') ? 'http' : 'https';
          fetchUrl = `${protocol}://${domain}${fetchUrl}`;
          console.log('[Chat Visual Search] Mapped relative URL to absolute:', fetchUrl);
        } else {
          // In production, use local file system (only uploads dir)
          const imagePath = path.join(process.cwd(), 'uploads', fetchUrl.replace(/^\/uploads\//, ''));
          // Verify resolved path is still within uploads
          const uploadsDir = path.join(process.cwd(), 'uploads');
          if (!imagePath.startsWith(uploadsDir)) {
            return res.status(400).json({ error: 'Invalid image path' });
          }
          if (!fs.existsSync(imagePath)) {
            return res.status(404).json({ error: "Image file not found" });
          }
          imageBuffer = fs.readFileSync(imagePath);
        }
      }

      if (!imageBuffer!) {
        // Security: For remote URLs, validate against allowed domains
        try {
          const urlObj = new URL(fetchUrl);
          const allowedDomains = [
            'replit.dev',
            'replit.co',
            'r2.cloudflarestorage.com',
            'r2.dev',
            'cloudflare-ipfs.com',
            'cdn.shopify.com',
            'localhost'
          ];
          const isAllowed = allowedDomains.some(domain => 
            urlObj.hostname === domain || urlObj.hostname.endsWith('.' + domain)
          );
          if (!isAllowed) {
            console.log('[Chat Visual Search] Blocked URL from untrusted domain:', urlObj.hostname);
            return res.status(400).json({ error: 'Image URL not from trusted domain' });
          }
          
          const response = await fetch(fetchUrl);
          if (!response.ok) {
            return res.status(404).json({ error: 'Image file not found' });
          }
          imageBuffer = Buffer.from(await response.arrayBuffer());
        } catch (fetchError: any) {
          console.error('[Chat Visual Search] Failed to fetch image:', fetchError);
          return res.status(400).json({ error: 'Failed to fetch image from URL' });
        }
      }

      // Process image (crop if bounding box provided)
      let processedBuffer: Buffer;
      if (boundingBox && typeof boundingBox.x === 'number') {
        const { x, y, width, height } = boundingBox;
        
        const metadata = await sharp(imageBuffer).metadata();
        const imgWidth = metadata.width || 0;
        const imgHeight = metadata.height || 0;
        
        // Convert percentage to pixel coordinates
        const pixelX = Math.round((x / 100) * imgWidth);
        const pixelY = Math.round((y / 100) * imgHeight);
        const pixelWidth = Math.round((width / 100) * imgWidth);
        const pixelHeight = Math.round((height / 100) * imgHeight);
        
        // Clamp to valid bounds
        const clampedX = Math.max(0, Math.min(pixelX, imgWidth - 1));
        const clampedY = Math.max(0, Math.min(pixelY, imgHeight - 1));
        const clampedWidth = Math.max(1, Math.min(pixelWidth, imgWidth - clampedX));
        const clampedHeight = Math.max(1, Math.min(pixelHeight, imgHeight - clampedY));
        
        console.log(`[Chat Visual Search] Cropping: ${clampedX},${clampedY} -> ${clampedWidth}x${clampedHeight}`);
        
        processedBuffer = await sharp(imageBuffer)
          .extract({ left: clampedX, top: clampedY, width: clampedWidth, height: clampedHeight })
          .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
      } else {
        // Resize full image for Vision Warehouse
        processedBuffer = await sharp(imageBuffer)
          .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
      }

      const base64Image = processedBuffer.toString('base64');

      // Search using Vision Warehouse
      const { visionWarehouseService } = await import('./services/visionWarehouseService');
      
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;
      if (!projectNumber) {
        return res.status(400).json({ error: 'Google Vision Warehouse project number not configured' });
      }

      console.log('[Chat Visual Search] Calling Vision Warehouse API');
      
      const vwResults = await visionWarehouseService.searchByImage(
        businessAccount.googleVisionWarehouseCredentials!,
        businessAccount.googleVisionWarehouseEndpointId!,
        base64Image,
        10,
        undefined,
        projectNumber
      );

      // Filter by minimum threshold
      const filteredResults = vwResults.filter(r => r.score >= somewhatSimilarThreshold);
      
      console.log(`[Chat Visual Search] Vision Warehouse returned ${vwResults.length} total, ${filteredResults.length} above ${somewhatSimilarThreshold * 100}% threshold`);

      if (filteredResults.length === 0) {
        return res.json({
          products: [],
          matchCount: 0,
          message: "No similar products found",
          showMatchPercentage
        });
      }

      // Create score map and fetch products
      const vwScoreMap = new Map(filteredResults.map(r => [r.assetId.replace('p-', ''), r.score]));
      const productIds = filteredResults.map(r => r.assetId.replace('p-', ''));

      const vwProducts = await db
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
          price: products.price,
          imageUrl: products.imageUrl,
        })
        .from(products)
        .where(inArray(products.id, productIds));

      // Map to result format with match quality
      const results = vwProducts.map(p => {
        const similarity = vwScoreMap.get(p.id) || 0.7;
        
        let matchLabel: string;
        let matchQuality: string;
        if (similarity >= perfectMatchThreshold) {
          matchLabel = 'Perfect Match';
          matchQuality = 'perfect_match';
        } else if (similarity >= verySimilarThreshold) {
          matchLabel = 'Very Similar';
          matchQuality = 'very_similar';
        } else {
          matchLabel = 'Somewhat Similar';
          matchQuality = 'somewhat_similar';
        }
        
        return {
          id: p.id,
          name: p.name,
          description: p.description,
          price: p.price,
          imageUrl: p.imageUrl,
          similarity: Math.round(similarity * 100),
          matchScore: Math.round(similarity * 100),
          matchLabel,
          matchQuality,
          displayLabel: showMatchPercentage ? `${Math.round(similarity * 100)}% match` : matchLabel,
        };
      });

      // Sort by similarity descending
      results.sort((a, b) => b.similarity - a.similarity);

      console.log(`[Chat Visual Search] Returning ${results.length} products`);

      return res.json({
        products: results,
        matchCount: results.length,
        searchType: 'vision_warehouse',
        showMatchPercentage,
        message: `Found ${results.length} similar products`
      });

    } catch (error: any) {
      console.error('[Chat Visual Search] Error:', error);
      return res.status(500).json({ error: error.message || 'Visual search failed' });
    }
  });

  // Adjusted boundary search - user modified the AI-detected bounding box
  app.post("/api/visual-search/adjusted-boundary", async (req, res) => {
    try {
      const { businessAccountId, imageUrl, boundingBox, jewelryType, description, clearFirst, originalAttributes } = req.body;
      
      if (!businessAccountId || !imageUrl || !boundingBox) {
        return res.status(400).json({ error: "businessAccountId, imageUrl, and boundingBox required" });
      }

      const { x, y, width, height } = boundingBox;
      if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') {
        return res.status(400).json({ error: "boundingBox must include x, y, width, and height as percentage numbers" });
      }

      console.log(`[Adjusted Boundary Search] Processing box: x=${x.toFixed(1)}%, y=${y.toFixed(1)}%, w=${width.toFixed(1)}%, h=${height.toFixed(1)}%`);

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || !businessAccount.openaiApiKey) {
        return res.status(400).json({ error: "Business account or OpenAI API key not found" });
      }

      // Check if Google Vision Warehouse or Product Search is configured and selected
      const visualSearchModel = businessAccount.visualSearchModel || 'google_vision_warehouse';
      const useVisionWarehouse = visualSearchModel === 'google_vision_warehouse' &&
        businessAccount.googleVisionWarehouseEndpointId &&
        businessAccount.googleVisionWarehouseCredentials;
      const useProductSearch = visualSearchModel === 'google_product_search' &&
        businessAccount.googleProductSearchProductSetId &&
        businessAccount.googleProductSearchCredentials;

      if (useProductSearch) {
        console.log('[Adjusted Boundary Search] Using Google Product Search for search');
      } else if (useVisionWarehouse) {
        console.log('[Adjusted Boundary Search] Using Google Vision Warehouse for search');
      } else {
        console.log('[Adjusted Boundary Search] No visual search model configured');
        return res.status(400).json({ 
          error: "Visual search is not configured. Please configure Google Vision Warehouse or Google Product Search in the API Keys settings." 
        });
      }

      // Fetch configurable thresholds from widget settings
      // NOTE: Default set to 80% for quality matches - users can lower if needed
      const widgetSettings = await storage.getWidgetSettings(businessAccountId);
      const SIMILARITY_THRESHOLD = (widgetSettings?.clipSimilarityThreshold ? parseFloat(widgetSettings.clipSimilarityThreshold) : 80) / 100;
      const DESCRIPTION_THRESHOLD = (widgetSettings?.descriptionSimilarityThreshold ? parseFloat(widgetSettings.descriptionSimilarityThreshold) : 60) / 100;
      const ATTRIBUTE_THRESHOLD = (widgetSettings?.attributeSimilarityThreshold ? parseFloat(widgetSettings.attributeSimilarityThreshold) : 60) / 100;
      const PERFECT_MATCH_THRESHOLD = (widgetSettings?.perfectMatchThreshold ? parseFloat(widgetSettings.perfectMatchThreshold) : 96) / 100;
      const VERY_SIMILAR_THRESHOLD = (widgetSettings?.verySimilarThreshold ? parseFloat(widgetSettings.verySimilarThreshold) : 85) / 100;
      const SOMEWHAT_SIMILAR_THRESHOLD = (widgetSettings?.somewhatSimilarThreshold ? parseFloat(widgetSettings.somewhatSimilarThreshold) : 70) / 100;
      // Skip background removal when using Vision Warehouse or Product Search - they have built-in preprocessing
      const BACKGROUND_REMOVAL_ENABLED = !useVisionWarehouse && !useProductSearch;

      // Import services for visual search
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const { attributeMatchingService } = await import('./services/attributeMatchingService');
      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      const sharp = (await import('sharp')).default;

      // Fetch image
      let imageBuffer: Buffer;
      const imgUrl = imageUrl as string;

      // In development, convert relative URLs to absolute URLs for fetch
      let fetchUrl = imgUrl;
      if (imgUrl.startsWith('/') && process.env.NODE_ENV === 'development') {
        const domain = process.env.REPLIT_DEV_DOMAIN || 'localhost:5000';
        const protocol = domain.includes('localhost') ? 'http' : 'https';
        fetchUrl = `${protocol}://${domain}${imgUrl}`;
        console.log('[Adjusted Boundary Search] Mapped relative URL to absolute:', fetchUrl);
      } else if (!imgUrl.startsWith('https://') && !imgUrl.startsWith('/')) {
        return res.status(400).json({ error: 'Only HTTPS URLs are allowed' });
      }

      try {
        const response = await fetch(fetchUrl);
        if (!response.ok) {
          return res.status(404).json({ error: 'Image file not found' });
        }
        imageBuffer = Buffer.from(await response.arrayBuffer());
      } catch (fetchError: any) {
        console.error('[Adjusted Boundary Search] Failed to fetch image:', fetchError);
        return res.status(400).json({ error: 'Failed to fetch image from URL' });
      }

      // Get image dimensions
      let metadata;
      try {
        metadata = await sharp(imageBuffer).metadata();
      } catch (metadataError: any) {
        console.error('[Adjusted Boundary Search] Failed to read image metadata:', metadataError);
        return res.status(400).json({ error: 'Invalid image format' });
      }
      
      const imgWidth = metadata.width || 0;
      const imgHeight = metadata.height || 0;
      
      if (imgWidth === 0 || imgHeight === 0) {
        return res.status(400).json({ error: 'Invalid image dimensions' });
      }

      // Convert percentage to pixel coordinates
      const pixelX = Math.round((x / 100) * imgWidth);
      const pixelY = Math.round((y / 100) * imgHeight);
      const pixelWidth = Math.round((width / 100) * imgWidth);
      const pixelHeight = Math.round((height / 100) * imgHeight);

      // Clamp to valid bounds
      const clampedX = Math.max(0, Math.min(pixelX, imgWidth - 1));
      const clampedY = Math.max(0, Math.min(pixelY, imgHeight - 1));
      const clampedWidth = Math.max(1, Math.min(pixelWidth, imgWidth - clampedX));
      const clampedHeight = Math.max(1, Math.min(pixelHeight, imgHeight - clampedY));

      console.log(`[Adjusted Boundary Search] Crop pixels: ${clampedX},${clampedY} -> ${clampedWidth}x${clampedHeight}`);

      // Crop the image
      let croppedBuffer: Buffer;
      try {
        croppedBuffer = await sharp(imageBuffer)
          .extract({ left: clampedX, top: clampedY, width: clampedWidth, height: clampedHeight })
          .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 85 })
          .toBuffer();
      } catch (cropError: any) {
        console.error('[Adjusted Boundary Search] Crop failed:', cropError);
        return res.status(400).json({ error: 'Failed to crop image' });
      }

      // Apply background removal if enabled
      let processedBuffer = croppedBuffer;
      if (BACKGROUND_REMOVAL_ENABLED) {
        try {
          const { backgroundRemovalService } = await import('./services/backgroundRemovalService');
          console.log('[Adjusted Boundary Search] Background removal enabled, processing...');
          const bgRemovedBuffer = await backgroundRemovalService.removeBackground(croppedBuffer);
          processedBuffer = bgRemovedBuffer;
          console.log('[Adjusted Boundary Search] Background removal completed');
        } catch (bgError: any) {
          console.warn('[Adjusted Boundary Search] Background removal failed, using original:', bgError.message);
        }
      }

      // Convert to data URL for embedding (use processed buffer which may have bg removed)
      const croppedDataUrl = BACKGROUND_REMOVAL_ENABLED && processedBuffer !== croppedBuffer
        ? `data:image/png;base64,${processedBuffer.toString('base64')}`
        : `data:image/jpeg;base64,${croppedBuffer.toString('base64')}`;
      
      // Save the processed image URL for Match History display (append to array)
      if (BACKGROUND_REMOVAL_ENABLED && processedBuffer !== croppedBuffer) {
        try {
          // Clear previous processed images if this is the first item in a batch
          if (clearFirst) {
            await storage.clearProcessedImages(imgUrl, businessAccountId);
            console.log('[Adjusted Boundary Search] Cleared previous processed images');
          }
          const processedBase64 = processedBuffer.toString('base64');
          const processedDataUrl = `data:image/png;base64,${processedBase64}`;
          const itemLabel = jewelryType || 'Processed';
          await storage.addProcessedImageToUpload(imgUrl, businessAccountId, itemLabel, processedDataUrl);
          console.log(`[Adjusted Boundary Search] Saved processed image (${itemLabel}) to database`);
        } catch (saveError) {
          console.error('[Adjusted Boundary Search] Failed to save processed image URL:', saveError);
        }
      }
      
      // Create full image data URL for pHash comparison (Stage 0 needs full image, not cropped)
      const fullImageDataUrl = `data:image/jpeg;base64,${imageBuffer.toString('base64')}`;

      // Import image hash service for Stage 0 exact match
      const { imageHashService } = await import('./services/imageHashService');

      // When using Vision Warehouse, skip CLIP embeddings (VW handles visual search)
      // Only generate pHash for exact match detection (free, local)
      let croppedEmbeddingResult = { description: '', embedding: null as number[] | null };
      let fullImageEmbeddingResult = { description: '', embedding: null as number[] | null };
      let pHashResult: string | null = null;
      let attributeResult = { success: true, attributes: originalAttributes || null, description: description || '', type: jewelryType || 'unknown' };

      // Generate pHash for exact match detection (always, it's free)
      try {
        pHashResult = await imageHashService.generateHash(fullImageDataUrl);
        console.log(`[Adjusted Boundary Search] pHash generated from FULL image: ${pHashResult.substring(0, 8)}...`);
      } catch (e) {
        console.warn('[Adjusted Boundary Search] pHash generation failed:', e);
      }

      // Skip CLIP embeddings and attribute extraction when using Vision Warehouse or Product Search
      if (!useVisionWarehouse && !useProductSearch) {
        // Legacy CLIP mode - generate embeddings and attributes
        const [croppedEmb, fullEmb, attrRes] = await Promise.all([
          productImageEmbeddingService.embedUploadedImage(croppedDataUrl, businessAccountId),
          productImageEmbeddingService.embedUploadedImage(fullImageDataUrl, businessAccountId),
          originalAttributes 
            ? Promise.resolve({ success: true, attributes: originalAttributes, description: description || '', type: jewelryType || 'unknown' })
            : jewelryDetectionService.extractAttributesFromCroppedImage(croppedDataUrl, businessAccountId)
        ]);
        croppedEmbeddingResult = croppedEmb;
        fullImageEmbeddingResult = fullEmb;
        attributeResult = attrRes;
        
        if (originalAttributes) {
          console.log(`[Adjusted Boundary Search] Using original attributes from detect-stream (type: ${jewelryType}, skipped API call)`);
        }
        console.log(`[Adjusted Boundary Search] Embedding generated, attributes: ${attributeResult.success ? 'success' : 'failed'}`);
      } else {
        console.log('[Adjusted Boundary Search] Google Cloud mode - using Vision Warehouse');
      }
      
      // Use cropped embedding for Stage 1 (if available)
      const embeddingResult = croppedEmbeddingResult;

      // STAGE 0: Check for exact product match using pHash (CLIP removed for VW/Product Search mode)
      let exactMatch: any = null;
      console.log('[Adjusted Boundary Search] Stage 0: Checking for exact product match');
      
      // Skip Stage 0 CLIP matching when using Vision Warehouse/Product Search or if no embedding
      if (useVisionWarehouse || useProductSearch || !fullImageEmbeddingResult.embedding || fullImageEmbeddingResult.embedding.length === 0) {
        console.log('[Adjusted Boundary Search] Stage 0: Using pHash-only matching (Google Cloud mode)');
        
        // For Vision Warehouse mode, use pHash-only exact matching
        if (pHashResult) {
          try {
            // Find products with similar pHash
            const pHashCandidates = await db
              .select({
                id: products.id,
                name: products.name,
                description: products.description,
                price: products.price,
                imageUrl: products.imageUrl,
                imageHash: products.imageHash,
              })
              .from(products)
              .where(
                and(
                  eq(products.businessAccountId, businessAccountId),
                  sql`${products.imageHash} IS NOT NULL`
                )
              )
              .limit(100);
            
            for (const candidate of pHashCandidates) {
              if (!candidate.imageHash) continue;
              const pHashDistance = imageHashService.calculateHammingDistance(pHashResult, candidate.imageHash);
              if (pHashDistance <= 10) { // Exact match threshold
                console.log(`[Adjusted Boundary Search] EXACT MATCH FOUND via pHash! ${candidate.name} (distance: ${pHashDistance})`);
                const fullProduct = await storage.getProduct(candidate.id, businessAccountId);
                if (fullProduct) {
                  exactMatch = {
                    ...fullProduct,
                    similarity: 100, // pHash match = 100%
                    matchQuality: 'perfect_match',
                    matchLabel: 'Perfect Match',
                    isExactMatch: true,
                    pHashDistance,
                    pHashMatch: true,
                  };
                  break;
                }
              }
            }
          } catch (e) {
            console.warn('[Adjusted Boundary Search] pHash exact match search failed:', e);
          }
        }
      } else {
      try {
        // Search against fullImageEmbedding using FULL uploaded image embedding (not cropped)
        const exactMatchResults = await db
          .select({
            id: products.id,
            name: products.name,
            description: products.description,
            price: products.price,
            imageUrl: products.imageUrl,
            imageHash: products.imageHash,
            distance: sql<number>`${products.fullImageEmbedding} <=> ${JSON.stringify(fullImageEmbeddingResult.embedding)}::vector`,
          })
          .from(products)
          .where(
            and(
              eq(products.businessAccountId, businessAccountId),
              sql`${products.fullImageEmbedding} IS NOT NULL`
            )
          )
          .orderBy(sql`${products.fullImageEmbedding} <=> ${JSON.stringify(fullImageEmbeddingResult.embedding)}::vector`)
          .limit(3);

        if (exactMatchResults.length > 0) {
          for (const topMatch of exactMatchResults) {
            const similarity = Math.max(0, 1 - topMatch.distance);
            
            console.log(`[Adjusted Boundary Search] Stage 0 candidate: ${topMatch.name} (similarity: ${(similarity * 100).toFixed(2)}%)`);
            
            // Check pHash match
            let pHashMatches = false;
            let pHashDistance = -1;
            
            if (pHashResult && topMatch.imageHash) {
              pHashDistance = imageHashService.calculateHammingDistance(pHashResult, topMatch.imageHash);
              pHashMatches = pHashDistance <= 10; // 0-10 bits = same image (stricter threshold to reduce false positives)
              console.log(`[Adjusted Boundary Search] pHash comparison: distance=${pHashDistance}, matches=${pHashMatches}`);
            }
            
            // Perfect Match requires BOTH: pHash match AND similarity ≥96%
            // Visual fingerprint match is required for "Perfect Match"
            if (pHashMatches && similarity >= 0.96) {
              console.log(`[Adjusted Boundary Search] EXACT MATCH FOUND! ${topMatch.name} (pHash + similarity: ${(similarity * 100).toFixed(1)}%)`);
              
              const fullProduct = await storage.getProduct(topMatch.id, businessAccountId);
              if (fullProduct) {
                exactMatch = {
                  ...fullProduct,
                  similarity: Math.round(similarity * 100),
                  matchQuality: 'perfect_match',
                  matchQualityLabel: 'Perfect Match',
                  rawVectorSimilarity: similarity,
                  pHashDistance: pHashDistance,
                  isExactMatch: true
                };
                break;
              }
            } else {
              console.log(`[Adjusted Boundary Search] Stage 0 no exact match (similarity: ${(similarity * 100).toFixed(1)}%, pHash match: ${pHashMatches}, distance: ${pHashDistance})`);
            }
          }
        }
      } catch (exactMatchError) {
        console.error('[Adjusted Boundary Search] Stage 0 exact match check failed:', exactMatchError);
      }
      } // End of Stage 0 if block

      console.log('[Adjusted Boundary Search] Stage 1: Searching for similar products');

      // Generate description embedding for the 15% weight contribution
      // Use OpenAI text-embedding-3-small (1536-dim) to match stored description embeddings
      let queryDescriptionEmbedding: number[] | null = null;
      const descText = attributeResult.description || description;
      if (descText) {
        try {
          queryDescriptionEmbedding = await embeddingService.generateEmbedding(descText, businessAccountId);
          console.log(`[Adjusted Boundary Search] Generated description embedding (OpenAI 1536-dim)`);
        } catch (descError) {
          console.warn('[Adjusted Boundary Search] Description embedding failed:', descError);
        }
      }

      // Search for similar products using configurable threshold
      
      // Helper function to normalize jewelry type to canonical singular form
      const normalizeJewelryType = (type: string): string => {
        if (!type) return type;
        let normalized = type.toLowerCase().replace(/\s+/g, '-');
        // Handle special plural cases first
        const pluralMappings: Record<string, string> = {
          'brooches': 'brooch',
          'watches': 'watch',
        };
        if (pluralMappings[normalized]) {
          return pluralMappings[normalized];
        }
        // Remove trailing 's' for simple plurals (earrings -> earring, rings -> ring)
        if (normalized.endsWith('s') && !normalized.endsWith('ss')) {
          normalized = normalized.slice(0, -1);
        }
        return normalized;
      };
      
      // Helper function to extract base category from hyphenated types
      // e.g., "pendant-necklace" -> "necklace", "drop-earring" -> "earring"
      const getBaseCategory = (type: string): string | null => {
        if (!type || !type.includes('-')) return null;
        const parts = type.split('-');
        // Return the last part as the base category (usually the main type)
        const lastPart = parts[parts.length - 1];
        return normalizeJewelryType(lastPart);
      };
      
      // Jewelry type compatibility map - uses SINGULAR forms as canonical
      // Both detected types and catalog types are normalized before lookup
      // Includes hyphenated variants that map to base categories
      const typeCompatibilityMap: Record<string, string[]> = {
        'ring': ['ring', 'rings', 'band', 'bands', 'engagement-ring', 'wedding-ring', 'cocktail-ring', 'statement-ring'],
        'band': ['ring', 'rings', 'band', 'bands'],
        'necklace': ['necklace', 'necklaces', 'choker', 'chokers', 'pendant-necklace', 'pendant-necklaces', 'chain-necklace'],
        'choker': ['necklace', 'necklaces', 'choker', 'chokers'],
        'pendant': ['pendant', 'pendants', 'locket', 'lockets', 'pendant-necklace', 'necklace', 'necklaces'],
        'pendant-necklace': ['pendant', 'pendants', 'necklace', 'necklaces', 'pendant-necklace', 'pendant-necklaces'],
        'earring': ['earring', 'earrings', 'earring-pair', 'earring-pairs', 'stud', 'studs', 'hoop', 'hoops', 'drop-earring', 'drop-earrings', 'jhumka', 'jhumkas', 'chandbali', 'chandbalis'],
        'earring-pair': ['earring', 'earrings', 'earring-pair', 'earring-pairs', 'stud', 'studs', 'hoop', 'hoops', 'drop-earring', 'drop-earrings', 'jhumka', 'jhumkas'],
        'drop-earring': ['earring', 'earrings', 'earring-pair', 'drop-earring', 'drop-earrings', 'jhumka', 'jhumkas'],
        'stud': ['earring', 'earrings', 'earring-pair', 'stud', 'studs'],
        'hoop': ['earring', 'earrings', 'earring-pair', 'hoop', 'hoops'],
        'jhumka': ['earring', 'earrings', 'earring-pair', 'jhumka', 'jhumkas', 'drop-earring'],
        'bracelet': ['bracelet', 'bracelets', 'bangle', 'bangles', 'cuff', 'cuffs', 'kada', 'kadas'],
        'bangle': ['bangle', 'bangles', 'bracelet', 'bracelets', 'kada', 'kadas'],
        'kada': ['bangle', 'bangles', 'kada', 'kadas', 'bracelet', 'bracelets'],
        'anklet': ['anklet', 'anklets', 'payal', 'payals'],
        'payal': ['anklet', 'anklets', 'payal', 'payals'],
        'maang-tikka': ['maang-tikka', 'tikka', 'maangtika', 'maang-tikkas'],
        'tikka': ['maang-tikka', 'tikka', 'maangtika'],
        'nose-ring': ['nose-ring', 'nose-rings', 'nath', 'naths'],
        'nath': ['nose-ring', 'nose-rings', 'nath', 'naths'],
        'chain': ['chain', 'chains'],
        'brooch': ['brooch', 'brooches', 'pin', 'pins'],
        'mangalsutra': ['mangalsutra', 'mangalsutras', 'necklace', 'necklaces'],
        'other': ['other', 'others'],
      };
      
      // Get jewelry type - prioritize the original type from UI (jewelryType) over re-detected type (attributeResult.type)
      // This prevents misdetection when cropping changes the AI's interpretation
      const rawDetectedType = (jewelryType || attributeResult.type || '').toLowerCase().replace(/\s+/g, '-');
      const detectedType = normalizeJewelryType(rawDetectedType);
      console.log(`[Adjusted Boundary Search] Using type: "${detectedType}" (from UI: "${jewelryType}", re-detected: "${attributeResult.type || 'none'}")`);
      
      // Get compatible types - first try exact match, then try base category
      let compatibleTypes = typeCompatibilityMap[detectedType];
      if (!compatibleTypes && detectedType) {
        // Try extracting base category from hyphenated type
        const baseCategory = getBaseCategory(rawDetectedType);
        if (baseCategory && typeCompatibilityMap[baseCategory]) {
          console.log(`[Adjusted Boundary Search] Using base category "${baseCategory}" for "${detectedType}"`);
          compatibleTypes = typeCompatibilityMap[baseCategory];
        } else {
          // Fallback: include both detected type and its plural form
          compatibleTypes = [detectedType, detectedType + 's', rawDetectedType, rawDetectedType + 's'];
        }
      } else if (!compatibleTypes) {
        compatibleTypes = [];
      }
      
      console.log(`[Adjusted Boundary Search] Detected type: "${detectedType}", compatible types: [${compatibleTypes.join(', ')}]`);
      
      // Stage 1: Query from productJewelryEmbeddings table for cropped jewelry comparison
      // This compares the cropped uploaded jewelry against cropped catalog jewelry (jewelry-to-jewelry)
      
      // Get Vision Warehouse candidate IDs if configured (for pre-filtering)
      let visionWarehouseCandidateIds: string[] | null = null;
      if (useVisionWarehouse) {
        // Vision Warehouse is configured - use it exclusively (no Jina CLIP fallback)
        const { visionWarehouseService } = await import('./services/visionWarehouseService');
        
        // Use the cropped image for Vision Warehouse search
        const croppedBase64 = croppedDataUrl.replace(/^data:image\/\w+;base64,/, '');
        
        // Pass the configured project number (required for Vision Warehouse API)
        const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;
        if (!projectNumber) {
          return res.status(400).json({ error: 'Google Vision Warehouse project number not configured' });
        }
        
        // Vision Warehouse returns top 10 results sorted by relevance
        // We filter client-side using configurable threshold from widget settings
        const VISION_WAREHOUSE_RELEVANCE_THRESHOLD = SOMEWHAT_SIMILAR_THRESHOLD;
        
        const vwResults = await visionWarehouseService.searchByImage(
          businessAccount.googleVisionWarehouseCredentials!,
          businessAccount.googleVisionWarehouseEndpointId!,
          croppedBase64,
          10, // Top 10 results (already sorted by relevance by Google)
          undefined, // no filters
          projectNumber // Use configured project number
        );

        // Filter client-side by relevance threshold (≥70%)
        const filteredVwResults = vwResults.filter(r => r.score >= VISION_WAREHOUSE_RELEVANCE_THRESHOLD);
        
        console.log(`[Adjusted Boundary Search] Vision Warehouse returned ${vwResults.length} total, ${filteredVwResults.length} above ${VISION_WAREHOUSE_RELEVANCE_THRESHOLD * 100}% threshold`);
        
        // Log individual scores for debugging
        vwResults.forEach(r => {
          const passed = r.score >= VISION_WAREHOUSE_RELEVANCE_THRESHOLD;
          console.log(`[VisionWarehouse] ${r.assetId}: ${(r.score * 100).toFixed(1)}% relevance ${passed ? '✓' : '✗'}`);
        });
        
        // Extract product IDs from filtered Vision Warehouse results
        visionWarehouseCandidateIds = filteredVwResults.map(r => r.assetId.replace('p-', ''));
        
        // VISION WAREHOUSE DIRECT MODE: Skip local CLIP filtering entirely
        // VW products may not have local embeddings, so fetch directly from products table
        if (visionWarehouseCandidateIds.length > 0) {
          console.log(`[Adjusted Boundary Search] Vision Warehouse direct mode - fetching ${visionWarehouseCandidateIds.length} products directly`);
          
          // Create a map of VW scores by product ID
          const vwScoreMap = new Map(filteredVwResults.map(r => [r.assetId.replace('p-', ''), r.score]));
          
          // Fetch products directly from products table (no CLIP embedding requirement)
          const vwProducts = await db
            .select({
              id: products.id,
              name: products.name,
              description: products.description,
              price: products.price,
              imageUrl: products.imageUrl,
              detectedJewelryType: products.detectedJewelryType,
            })
            .from(products)
            .where(inArray(products.id, visionWarehouseCandidateIds));
          
          // Map to result format with VW scores
          const results = vwProducts.map(p => {
            const vwScore = vwScoreMap.get(p.id) || 0.7;
            const matchLabel = vwScore >= 0.95 ? 'Perfect Match' : vwScore >= 0.85 ? 'Very Similar' : 'Somewhat Similar';
            return {
              id: p.id,
              name: p.name,
              description: p.description,
              price: p.price,
              imageUrl: p.imageUrl,
              similarity: vwScore,
              matchScore: Math.round(vwScore * 100),
              matchLabel,
              detectedJewelryType: p.detectedJewelryType || detectedType || 'jewelry',
            };
          });
          
          // Sort by VW score descending
          results.sort((a, b) => b.similarity - a.similarity);
          
          console.log(`[Adjusted Boundary Search] Vision Warehouse direct mode - returning ${results.length} products`);
          
          return res.json({
            products: results,
            matchCount: results.length,
            searchType: 'vision_warehouse_direct',
            message: `Found ${results.length} similar products via Vision Warehouse`
          });
        }
      }
      
      // Google Product Search integration (pay-per-use alternative to Vision Warehouse)
      if (useProductSearch) {
        console.log('[Adjusted Boundary Search] Using Google Product Search for visual search');
        const { productSearchService } = await import('./services/productSearchService');
        
        // Use the cropped image for Product Search
        const croppedBase64 = croppedDataUrl.replace(/^data:image\/\w+;base64,/, '');
        
        // Validate required configuration
        if (!businessAccount.googleProductSearchProjectId || !businessAccount.googleProductSearchLocation) {
          return res.status(400).json({ error: 'Google Product Search project ID or location not configured' });
        }
        
        // Product Search returns top 10 results sorted by relevance
        // Using configurable threshold from widget settings
        const PRODUCT_SEARCH_RELEVANCE_THRESHOLD = SOMEWHAT_SIMILAR_THRESHOLD;
        
        try {
          const psResults = await productSearchService.searchByImage(
            businessAccount.googleProductSearchProjectId,
            businessAccount.googleProductSearchLocation,
            businessAccount.googleProductSearchProductSetId!,
            croppedBase64,
            businessAccount.googleProductSearchCredentials!,
            10 // Top 10 results
          );
          
          // Filter client-side by relevance threshold (≥70%)
          const filteredPsResults = psResults.filter(r => r.score >= PRODUCT_SEARCH_RELEVANCE_THRESHOLD);
          
          console.log(`[Adjusted Boundary Search] Product Search returned ${psResults.length} total, ${filteredPsResults.length} above ${PRODUCT_SEARCH_RELEVANCE_THRESHOLD * 100}% threshold`);
          
          // Log individual scores for debugging
          psResults.forEach(r => {
            const passed = r.score >= PRODUCT_SEARCH_RELEVANCE_THRESHOLD;
            console.log(`[ProductSearch] ${r.productId}: ${(r.score * 100).toFixed(1)}% relevance ${passed ? '✓' : '✗'}`);
          });
          
          // Extract product IDs from filtered Product Search results
          const productSearchCandidateIds = filteredPsResults.map(r => r.productId);
          
          // PRODUCT SEARCH DIRECT MODE: Skip local CLIP filtering entirely
          if (productSearchCandidateIds.length > 0) {
            console.log(`[Adjusted Boundary Search] Product Search direct mode - fetching ${productSearchCandidateIds.length} products directly`);
            
            // Create a map of PS scores by product ID
            const psScoreMap = new Map(filteredPsResults.map(r => [r.productId, r.score]));
            
            // Fetch products directly from products table (no CLIP embedding requirement)
            const psProducts = await db
              .select({
                id: products.id,
                name: products.name,
                description: products.description,
                price: products.price,
                imageUrl: products.imageUrl,
                detectedJewelryType: products.detectedJewelryType,
              })
              .from(products)
              .where(inArray(products.id, productSearchCandidateIds));
            
            // Map to result format with PS scores
            const results = psProducts.map(p => {
              const psScore = psScoreMap.get(p.id) || 0.7;
              const matchLabel = psScore >= 0.95 ? 'Perfect Match' : psScore >= 0.85 ? 'Very Similar' : 'Somewhat Similar';
              return {
                id: p.id,
                name: p.name,
                description: p.description,
                price: p.price,
                imageUrl: p.imageUrl,
                similarity: psScore,
                matchScore: Math.round(psScore * 100),
                matchLabel,
                detectedJewelryType: p.detectedJewelryType || detectedType || 'jewelry',
              };
            });
            
            // Sort by PS score descending
            results.sort((a, b) => b.similarity - a.similarity);
            
            console.log(`[Adjusted Boundary Search] Product Search direct mode - returning ${results.length} products`);
            
            return res.json({
              products: results,
              matchCount: results.length,
              searchType: 'product_search_direct',
              message: `Found ${results.length} similar products via Product Search`
            });
          } else {
            // No results from Product Search
            console.log('[Adjusted Boundary Search] Product Search returned 0 results above threshold');
            const results = exactMatch ? [exactMatch] : [];
            return res.json({
              products: results,
              matchCount: results.length,
              searchType: 'product_search_only',
              message: results.length > 0 ? 'Found exact match' : 'No similar products found in Product Search'
            });
          }
        } catch (psError: any) {
          console.error('[Adjusted Boundary Search] Product Search failed:', psError);
          return res.status(500).json({ 
            error: 'Product Search failed', 
            details: psError.message 
          });
        }
      }
      
      // Build type filter condition for productJewelryEmbeddings.jewelryType
      let jewelryTypeFilterConditions;
      if (compatibleTypes.length > 0 && detectedType) {
        // Filter by compatible jewelry types in the embeddings table
        // Also include "others" type products - these may be misclassified but could still match visually
        jewelryTypeFilterConditions = sql`(LOWER(REPLACE(${productJewelryEmbeddings.jewelryType}, ' ', '-')) IN (${sql.join(compatibleTypes.map(t => sql`${t}`), sql`, `)}) OR LOWER(${productJewelryEmbeddings.jewelryType}) = 'others')`;
      } else {
        // No type detected - fall back to broad search
        console.log('[Adjusted Boundary Search] No type detected, using broad search');
        jewelryTypeFilterConditions = sql`1=1`;
      }
      
      // Build the query conditions
      const baseConditions = and(
        eq(productJewelryEmbeddings.businessAccountId, businessAccountId),
        sql`${productJewelryEmbeddings.embedding} IS NOT NULL`,
        jewelryTypeFilterConditions
      );
      
      // If Vision Warehouse is configured, use ONLY Vision Warehouse results (no CLIP fallback)
      // If VW returns 0 candidates, we return empty results instead of falling back to local search
      if (useVisionWarehouse && (!visionWarehouseCandidateIds || visionWarehouseCandidateIds.length === 0)) {
        console.log('[Adjusted Boundary Search] Vision Warehouse returned 0 results');
        
        // Return exact match if found, otherwise empty results
        const results = exactMatch ? [exactMatch] : [];
        return res.json({
          products: results,
          matchCount: results.length,
          searchType: 'vision_warehouse_only',
          message: results.length > 0 ? 'Found exact match' : 'No similar products found in Vision Warehouse'
        });
      }
      
      // If Vision Warehouse provided candidates, filter to those product IDs
      const queryConditions = visionWarehouseCandidateIds && visionWarehouseCandidateIds.length > 0
        ? and(baseConditions, inArray(products.id, visionWarehouseCandidateIds))
        : baseConditions;
      
      // Query productJewelryEmbeddings with JOIN to products (like Visual Match does)
      // This compares cropped jewelry embeddings, not full image embeddings
      // Uses pgvector distances for proper calibrated scoring
      let candidateProducts = await db
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
          price: products.price,
          imageUrl: products.imageUrl,
          detectedJewelryType: productJewelryEmbeddings.jewelryType,
          distance: sql<number>`${productJewelryEmbeddings.embedding} <=> ${JSON.stringify(embeddingResult.embedding)}::vector`,
        })
        .from(productJewelryEmbeddings)
        .innerJoin(products, eq(productJewelryEmbeddings.productId, products.id))
        .where(queryConditions)
        .orderBy(sql`${productJewelryEmbeddings.embedding} <=> ${JSON.stringify(embeddingResult.embedding)}::vector`)
        .limit(30);
      
      if (visionWarehouseCandidateIds) {
        console.log(`[Adjusted Boundary Search] Vision Warehouse pre-filtered to ${visionWarehouseCandidateIds.length} candidates, found ${candidateProducts.length} with embeddings matching type filter`);
      } else {
        console.log(`[Adjusted Boundary Search] Found ${candidateProducts.length} candidates matching type filter (from cropped jewelry embeddings)`);
      }
      
      // NO BROAD FALLBACK: If no type matches found, only return exact match (if any)
      // This prevents showing unrelated jewelry types (e.g., rings when searching for earrings)
      if (candidateProducts.length === 0 && detectedType) {
        console.log(`[Adjusted Boundary Search] No type-filtered matches found for "${detectedType}" - returning exact match only (no broad fallback)`);
      }

      // Sigmoid-based scaling for jewelry matching
      // Better handles orientation/angle variations than linear scaling
      // Raw 66.5% → ~47% instead of 4.7% (linear was too aggressive)
      const scaleSimilarity = (distance: number): number => {
        let rawSimilarity = Math.max(0, 1 - distance);
        
        // Hard safety bounds for jewelry matching
        // Upper bound raised from 0.85 to 0.95 for better differentiation of high-similarity matches
        rawSimilarity = Math.max(0.55, Math.min(rawSimilarity, 0.95));
        
        // Sigmoid calibration (jewelry-tuned)
        const k = 28;      // steepness
        const x0 = 0.67;   // midpoint for "looks similar"
        
        const score = 1 / (1 + Math.exp(-k * (rawSimilarity - x0)));
        return score;
      };

      // Get product jewelry embeddings for hybrid scoring
      const productIds = candidateProducts.map(p => p.id);
      let productJewelryData: { productId: string; jewelryType: string | null; descriptionEmbedding: number[] | null; attributes: any }[] = [];
      
      if (productIds.length > 0) {
        productJewelryData = await db
          .select({ 
            productId: productJewelryEmbeddings.productId,
            jewelryType: productJewelryEmbeddings.jewelryType,
            descriptionEmbedding: productJewelryEmbeddings.descriptionEmbedding,
            attributes: productJewelryEmbeddings.attributes
          })
          .from(productJewelryEmbeddings)
          .where(inArray(productJewelryEmbeddings.productId, productIds));
      }

      const descEmbeddingMap = new Map<string, number[]>();
      const attributesMap = new Map<string, any>();
      const attributeTypeMap = new Map<string, string>(); // Track which type was used for each product
      
      // CRITICAL FIX: Prioritize matching jewelry type when building attributesMap
      // For products with multiple embeddings (e.g., necklace + earrings), we need the correct one
      // Use compatibleTypes which is already computed above for consistent type matching
      
      for (const pje of productJewelryData) {
        if (pje.descriptionEmbedding) descEmbeddingMap.set(pje.productId, pje.descriptionEmbedding);
        
        if (!pje.attributes) continue;
        
        // Check if this row's jewelry type is compatible with the query type
        const rawRowType = (pje.jewelryType || '').toLowerCase().replace(/\s+/g, '-');
        const normalizedRowType = normalizeJewelryType(rawRowType);
        
        // Row matches if its type (raw or normalized) is in the compatible types list
        const typeMatches = detectedType && compatibleTypes && (
          compatibleTypes.includes(rawRowType) || 
          compatibleTypes.includes(normalizedRowType)
        );
        
        const existingAttrs = attributesMap.get(pje.productId);
        const existingType = attributeTypeMap.get(pje.productId);
        const existingNormalized = existingType ? normalizeJewelryType(existingType) : '';
        const existingMatches = existingType && compatibleTypes && (
          compatibleTypes.includes(existingType) ||
          compatibleTypes.includes(existingNormalized)
        );
        
        // Set attributes if:
        // 1. We don't have attributes for this product yet, OR
        // 2. This row matches query type but existing doesn't
        if (!existingAttrs) {
          attributesMap.set(pje.productId, pje.attributes);
          attributeTypeMap.set(pje.productId, rawRowType);
        } else if (typeMatches && !existingMatches) {
          // Upgrade to the matching type
          attributesMap.set(pje.productId, pje.attributes);
          attributeTypeMap.set(pje.productId, rawRowType);
          console.log(`[Adjusted Boundary Search] Upgraded ${pje.productId} attributes from "${existingType}" to "${rawRowType}" (matches query type "${detectedType}")`);
        }
      }
      console.log(`[Adjusted Boundary Search] Stage 1 attribute map built for ${attributesMap.size} products (query type: "${detectedType}", compatible: [${compatibleTypes?.slice(0,3).join(', ')}...])`);



      const cosineSimilarity = (a: number[], b: number[]): number => {
        if (a.length !== b.length) return 0;
        let dotProduct = 0, normA = 0, normB = 0;
        for (let i = 0; i < a.length; i++) {
          dotProduct += a[i] * b[i];
          normA += a[i] * a[i];
          normB += b[i] * b[i];
        }
        return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
      };

      // Using configurable thresholds from widget settings

      const productsWithScores = candidateProducts
        .map(p => {
          const scaledSimilarity = scaleSimilarity(p.distance);
          const clipScore = scaledSimilarity * 100;
          
          // IMPORTANT: Calculate raw CLIP similarity (before sigmoid) for disqualification checks
          // The sigmoid scaling inflates scores to 99%+, which would bypass all disqualification checks
          // Use the UNCLAMPED raw value for shouldDisqualify so the 95% bypass threshold is meaningful
          const rawClipSimilarity = Math.max(0, 1 - p.distance);
          
          // Description similarity kept for display only - no longer used as filter
          let descriptionSimilarity = 0;
          if (queryDescriptionEmbedding && descEmbeddingMap.has(p.id)) {
            descriptionSimilarity = cosineSimilarity(queryDescriptionEmbedding, descEmbeddingMap.get(p.id)!);
          }

          let attributeScore = 0;
          let hasAttributeMatch = false;
          let attributeMatchResult = null;
          const catalogAttrs = attributesMap.get(p.id);
          if (attributeResult.attributes && catalogAttrs) {
            attributeMatchResult = attributeMatchingService.calculateAttributeScore(
              attributeResult.attributes,
              catalogAttrs
            );
            attributeScore = attributeMatchResult.score;
            hasAttributeMatch = attributeScore >= ATTRIBUTE_THRESHOLD;
          }

          let disqualified = false;
          let disqualifyReason = '';
          
          // Check for jewelry type mismatch - hard disqualify incompatible types
          // Normalize product type to singular form for comparison
          const rawProductType = (p.detectedJewelryType || '').toLowerCase().replace(/\s+/g, '-');
          const productType = normalizeJewelryType(rawProductType);
          if (productType && detectedType && productType !== detectedType) {
            // Check if product type (or its raw plural form) is in compatible types
            // Also allow "others" type products - these may be misclassified but could still match visually
            const isCompatible = compatibleTypes.includes(productType) || compatibleTypes.includes(rawProductType) || rawProductType === 'others' || productType === 'others';
            if (!isCompatible) {
              disqualifyReason = `type mismatch (${rawProductType} vs ${detectedType})`;
              disqualified = true;
            }
          }
          
          // Use centralized shouldDisqualify for design complexity, dangle, style, motif, centerpiece, and silhouette mismatches
          // Also checks minimum design attribute match requirement when attributeMatchResult is provided
          // Pass RAW CLIP score (before sigmoid) to prevent inflated scores from bypassing disqualification
          if (!disqualified && attributeResult.attributes && catalogAttrs) {
            const disqualifyResult = attributeMatchingService.shouldDisqualify(
              attributeResult.attributes,
              catalogAttrs,
              attributeMatchResult || undefined,
              rawClipSimilarity,
              p.name
            );
            if (disqualifyResult.disqualify) {
              disqualified = true;
              disqualifyReason = disqualifyResult.reason || 'attribute mismatch';
            }
          }
          
          if (disqualified) {
            console.log(`[Adjusted Boundary Search] Disqualifying "${p.name}": ${disqualifyReason}`);
          }

          // Product must pass CLIP threshold AND Attribute threshold (description no longer used as filter)
          // - CLIP threshold is always required
          // - Attribute match is required when attribute data is available
          // Check that attributes actually have meaningful data (not empty objects)
          const queryHasAttributes = attributeResult.attributes && Object.keys(attributeResult.attributes).length > 0;
          const catalogHasAttributes = catalogAttrs && Object.keys(catalogAttrs).length > 0;
          const hasAttributeData = queryHasAttributes && catalogHasAttributes;
          
          // MATCHING: Use RAW similarity threshold (not sigmoid-scaled) AND attribute match required
          // Similarity threshold is strictly enforced as configured by the user
          let passesFilter = !disqualified && rawClipSimilarity >= SIMILARITY_THRESHOLD;
          if (passesFilter && hasAttributeData && !hasAttributeMatch) {
            passesFilter = false;
          }

          // Updated scoring weights - CLIP 70%, Attribute 30% (description removed from scoring)
          let combinedScore = clipScore * 0.70;
          if (attributeResult.attributes && catalogAttrs) {
            combinedScore += attributeScore * 100 * 0.30;
          } else {
            combinedScore += clipScore * 0.30;
          }

          // Log individual candidate scores
          const rawClipPct = (rawClipSimilarity * 100).toFixed(1);
          const clipPct = (clipScore).toFixed(1);
          const attrPct = (attributeScore * 100).toFixed(1);
          const status = passesFilter ? 'PASSED' : 'FILTERED';
          const reason = disqualified ? '(disqualified)' : 
                        (!passesFilter && rawClipSimilarity < SIMILARITY_THRESHOLD) ? `(similarity < ${(SIMILARITY_THRESHOLD * 100).toFixed(0)}%)` :
                        (!passesFilter && hasAttributeData && !hasAttributeMatch) ? `(attr < ${ATTRIBUTE_THRESHOLD * 100}%)` : '';
          console.log(`[Adjusted Boundary Search] Stage 1 ${status} "${p.name}": raw ${rawClipPct}%, scaled ${clipPct}%, attr ${attrPct}% ${reason}`);

          return {
            ...p,
            similarity: scaledSimilarity,
            clipScore,
            descriptionSimilarity,
            attributeScore,
            passesFilter,
            combinedScore
          };
        })
        .filter(p => p.passesFilter)
        .sort((a, b) => b.combinedScore - a.combinedScore);
      
      // CRITICAL: Deduplicate by product ID - same product may have multiple jewelry embeddings
      // Keep only the highest-scoring entry per product
      const seenProductIds = new Set<string>();
      const deduplicatedProducts = productsWithScores.filter(p => {
        if (seenProductIds.has(p.id)) {
          return false; // Skip duplicate
        }
        seenProductIds.add(p.id);
        return true;
      }).slice(0, 12);

      console.log(`[Adjusted Boundary Search] Found ${deduplicatedProducts.length} Stage 1 products (deduplicated from ${productsWithScores.length})`);

      // Use configurable thresholds for match quality labels
      const getMatchQuality = (similarity: number): string => {
        if (similarity >= VERY_SIMILAR_THRESHOLD) return 'very_similar';
        if (similarity >= SOMEWHAT_SIMILAR_THRESHOLD) return 'somewhat_similar';
        return 'related';
      };

      const getMatchQualityLabel = (quality: string): string => {
        switch (quality) {
          case 'perfect_match': return 'Perfect Match';
          case 'very_similar': return 'Very Similar';
          case 'somewhat_similar': return 'Somewhat Similar';
          default: return 'Related';
        }
      };

      // Remove exact match from Stage 1 results to avoid duplicates
      const exactMatchId = exactMatch?.id;
      const stage1Results = deduplicatedProducts
        .filter(p => p.id !== exactMatchId)
        .map(p => {
          const quality = getMatchQuality(p.similarity);
          return {
            id: p.id,
            name: p.name,
            description: p.description,
            price: p.price,
            imageUrl: p.imageUrl,
            category: p.detectedJewelryType || attributeResult.type || jewelryType,
            similarity: Math.round(p.similarity * 100),
            matchQuality: quality,
            matchQualityLabel: getMatchQualityLabel(quality),
            matchSource: 'stage1_similarity',
            combinedScore: Math.round(p.combinedScore),
            attributeScore: Math.round(p.attributeScore * 100),
            descriptionSimilarity: Math.round(p.descriptionSimilarity * 100)
          };
        })
        // Sort by match quality first (Very Similar before Somewhat Similar), then by combinedScore within each tier
        .sort((a, b) => {
          const qualityOrder: Record<string, number> = { 'very_similar': 0, 'somewhat_similar': 1, 'related': 2 };
          const qualityDiff = (qualityOrder[a.matchQuality] || 2) - (qualityOrder[b.matchQuality] || 2);
          if (qualityDiff !== 0) return qualityDiff;
          return b.combinedScore - a.combinedScore;
        });

      // Combine Stage 0 (exact match) + Stage 1 (similarity) results
      const results: any[] = [];
      
      if (exactMatch) {
        console.log(`[Adjusted Boundary Search] Including Stage 0 exact match: ${exactMatch.name}`);
        results.push({
          id: exactMatch.id,
          name: exactMatch.name,
          description: exactMatch.description,
          price: exactMatch.price,
          imageUrl: exactMatch.imageUrl,
          // Use product's actual stored category, fallback to query type only if not available
          category: exactMatch.detectedJewelryType || attributeResult.type || jewelryType,
          similarity: exactMatch.similarity,
          matchQuality: 'perfect_match',
          matchQualityLabel: 'Perfect Match',
          matchSource: 'stage0_exact',
          isExactMatch: true,
          pHashDistance: exactMatch.pHashDistance
        });
      }
      
      results.push(...stage1Results);
      
      console.log(`[Adjusted Boundary Search] Final results: ${exactMatch ? '1 exact + ' : ''}${stage1Results.length} similar = ${results.length} total`);

      // Save to history
      if (results.length > 0) {
        try {
          await storage.updateUploadedImageMatchedProducts(imgUrl, businessAccountId, results);
        } catch (saveError) {
          console.error('[Adjusted Boundary Search] Failed to save to history:', saveError);
        }
      }

      res.json({
        products: results,
        matchSource: visionWarehouseCandidateIds && visionWarehouseCandidateIds.length > 0 ? 'vision_warehouse' : 'adjusted_boundary',
        hasExactMatch: !!exactMatch,
        stage0Results: exactMatch ? 1 : 0,
        stage1Results: stage1Results.length,
        extractedInfo: {
          type: attributeResult.type || jewelryType,
          description: attributeResult.description || description,
          attributes: attributeResult.attributes
        }
      });

    } catch (error: any) {
      console.error('[Adjusted Boundary Search] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Fast Visual Search - Direct image → Vision Warehouse → results (no GPT Vision, no cropping, no BG removal)
  app.post("/api/visual-search/fast", chatImageUpload.single('image'), async (req, res) => {
    try {
      const startTime = Date.now();
      const businessAccountId = req.body.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId required" });
      }

      console.log(`[Fast Visual Search] Starting search for business ${businessAccountId}`);

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Check if Vision Warehouse is configured
      if (!businessAccount.googleVisionWarehouseEndpointId || 
          !businessAccount.googleVisionWarehouseCredentials ||
          !businessAccount.googleVisionWarehouseProjectNumber) {
        return res.status(400).json({ error: "Google Vision Warehouse not configured for this account" });
      }

      // Get image data - either from file upload or base64 in body
      let imageBase64: string;
      
      if (req.file) {
        imageBase64 = req.file.buffer.toString('base64');
      } else if (req.body.image) {
        // Handle base64 data URL or raw base64
        imageBase64 = req.body.image.replace(/^data:image\/\w+;base64,/, '');
      } else {
        return res.status(400).json({ error: "Image required (file upload or base64)" });
      }

      console.log(`[Fast Visual Search] Image received, sending to Vision Warehouse...`);

      // Fetch configurable threshold from widget settings
      const widgetSettings = await storage.getWidgetSettings(businessAccountId);
      const VISION_WAREHOUSE_RELEVANCE_THRESHOLD = (widgetSettings?.somewhatSimilarThreshold ? parseFloat(widgetSettings.somewhatSimilarThreshold) : 70) / 100;

      // Send directly to Vision Warehouse - it handles preprocessing internally
      const { visionWarehouseService } = await import('./services/visionWarehouseService');
      
      const vwResults = await visionWarehouseService.searchByImage(
        businessAccount.googleVisionWarehouseCredentials,
        businessAccount.googleVisionWarehouseEndpointId,
        imageBase64,
        10, // Top 10 results
        undefined,
        businessAccount.googleVisionWarehouseProjectNumber
      );

      // Filter by relevance threshold
      const filteredResults = vwResults.filter(r => r.score >= VISION_WAREHOUSE_RELEVANCE_THRESHOLD);
      
      console.log(`[Fast Visual Search] Vision Warehouse returned ${vwResults.length} total, ${filteredResults.length} above ${VISION_WAREHOUSE_RELEVANCE_THRESHOLD * 100}% threshold`);
      
      // Log scores
      vwResults.forEach(r => {
        const passed = r.score >= VISION_WAREHOUSE_RELEVANCE_THRESHOLD;
        console.log(`[Fast Visual Search] ${r.assetId}: ${(r.score * 100).toFixed(1)}% ${passed ? '✓' : '✗'}`);
      });

      if (filteredResults.length === 0) {
        const elapsed = Date.now() - startTime;
        console.log(`[Fast Visual Search] No matches above threshold (${elapsed}ms)`);
        return res.json({
          products: [],
          matchCount: 0,
          searchTime: elapsed,
          message: 'No similar products found'
        });
      }

      // Get product IDs from Vision Warehouse results
      const productIds = filteredResults.map(r => r.assetId.replace('p-', '')).filter(Boolean);
      
      if (productIds.length === 0) {
        const elapsed = Date.now() - startTime;
        console.log(`[Fast Visual Search] No valid product IDs found (${elapsed}ms)`);
        return res.json({
          products: [],
          matchCount: 0,
          searchTime: elapsed,
          message: 'No similar products found'
        });
      }
      
      // Fetch product details from database
      const matchedProducts = await db
        .select({
          id: products.id,
          name: products.name,
          description: products.description,
          price: products.price,
          imageUrl: products.imageUrl,
          detectedJewelryType: products.detectedJewelryType
        })
        .from(products)
        .where(and(
          eq(products.businessAccountId, businessAccountId),
          inArray(products.id, productIds)
        ));

      // Create a map for quick lookup and merge with VW scores
      const productMap = new Map(matchedProducts.map(p => [p.id, p]));
      
      // Build results with scores, maintaining VW order (highest relevance first)
      const results = filteredResults
        .map(vwResult => {
          const productId = vwResult.assetId.replace('p-', '');
          const product = productMap.get(productId);
          if (!product) return null;
          
          const similarity = Math.round(vwResult.score * 100);
          const matchQuality = similarity >= 85 ? 'very_similar' : 
                              similarity >= 70 ? 'somewhat_similar' : 'related';
          const matchQualityLabel = matchQuality === 'very_similar' ? 'Very Similar' :
                                   matchQuality === 'somewhat_similar' ? 'Somewhat Similar' : 'Related';
          
          return {
            id: product.id,
            name: product.name,
            description: product.description,
            price: product.price,
            imageUrl: product.imageUrl,
            category: product.detectedJewelryType || 'jewelry',
            similarity,
            matchQuality,
            matchQualityLabel,
            matchSource: 'vision_warehouse_fast'
          };
        })
        .filter(Boolean);

      const elapsed = Date.now() - startTime;
      console.log(`[Fast Visual Search] Returning ${results.length} products (${elapsed}ms)`);

      res.json({
        products: results,
        matchCount: results.length,
        searchTime: elapsed,
        matchSource: 'vision_warehouse_fast'
      });

    } catch (error: any) {
      console.error('[Fast Visual Search] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Jewelry Image Generator (Vista Studio) - Generate product photography from jewelry images using DALL-E
  app.post("/api/jewelry-image-generator/generate", requireAuth, requireBusinessAccount, chatImageUpload.single('image'), async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get OpenAI API key for DALL-E image generation
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key is required for Vista Studio. Please configure it in your account settings." });
      }

      const { template, cropBox, customPrompt } = req.body;
      
      if (!template) {
        return res.status(400).json({ error: "Template is required" });
      }

      const validTemplates = ['matte-black-mannequin', 'ivory-mannequin', 'charcoal-grey', 'model-neck'];
      if (!validTemplates.includes(template)) {
        return res.status(400).json({ error: "Invalid template. Valid options: " + validTemplates.join(', ') });
      }

      let imageBuffer: Buffer;

      // Handle file upload or base64 data URL
      if (req.file) {
        imageBuffer = req.file.buffer;
      } else if (req.body.imageDataUrl) {
        const base64Data = req.body.imageDataUrl.replace(/^data:image\/\w+;base64,/, '');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else if (req.body.imageUrl) {
        // Fetch from URL
        const imgUrl = req.body.imageUrl;
        let fetchUrl = imgUrl;
        if (imgUrl.startsWith('/') && process.env.NODE_ENV === 'development') {
          const domain = process.env.REPLIT_DEV_DOMAIN || 'localhost:5000';
          const protocol = domain.includes('localhost') ? 'http' : 'https';
          fetchUrl = `${protocol}://${domain}${imgUrl}`;
        }
        const response = await fetch(fetchUrl);
        if (!response.ok) {
          return res.status(404).json({ error: 'Image file not found' });
        }
        imageBuffer = Buffer.from(await response.arrayBuffer());
      } else {
        return res.status(400).json({ error: "Image is required (file, imageDataUrl, or imageUrl)" });
      }

      // Parse cropBox if provided as string
      let parsedCropBox = cropBox;
      if (typeof cropBox === 'string') {
        try {
          parsedCropBox = JSON.parse(cropBox);
        } catch (e) {
          parsedCropBox = undefined;
        }
      }

      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      
      const result = await jewelryImageGeneratorService.generateProductImage(
        imageBuffer,
        template,
        parsedCropBox,
        openaiApiKey,
        customPrompt
      );

      res.json({
        success: true,
        imageDataUrl: result.dataUrl,
        template
      });

    } catch (error: any) {
      console.error('[Vista Studio] DALL-E generation error:', error);
      res.status(500).json({ error: error.message || 'Failed to generate image' });
    }
  });

  // Get available templates for jewelry image generation (categories and styles)
  app.get("/api/jewelry-image-generator/templates", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      const { categories, styles } = jewelryImageGeneratorService.getAvailableTemplates();
      res.json({ categories, styles });
    } catch (error: any) {
      console.error('[Jewelry Image Generator] Error getting templates:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // Get prompt for a specific category and style combination
  app.get("/api/jewelry-image-generator/prompt", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { category, style } = req.query;
      if (!category || !style) {
        return res.status(400).json({ error: "Category and style are required" });
      }
      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      const prompt = jewelryImageGeneratorService.getTemplatePrompt(
        category as 'necklaces' | 'rings' | 'bangles' | 'earrings',
        style as 'matte-black-mannequin' | 'ivory-mannequin' | 'charcoal-grey' | 'model-neck'
      );
      res.json({ prompt });
    } catch (error: any) {
      console.error('[Jewelry Image Generator] Error getting prompt:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Studio - Get settings
  app.get("/api/jewelry-image-generator/settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const account = await storage.getBusinessAccount(businessAccountId);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      res.json({
        provider: account.vistaImageProvider || 'openai',
        hasGoogleApiKey: !!account.googleNanoBananaApiKey,
        hasOpenaiApiKey: !!account.openaiApiKey,
      });
    } catch (error: any) {
      console.error('[Vista Studio] Error getting settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Studio - Save settings
  app.put("/api/jewelry-image-generator/settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { provider, googleApiKey } = req.body;

      if (provider && !['openai', 'google'].includes(provider)) {
        return res.status(400).json({ error: "Invalid provider. Must be 'openai' or 'google'" });
      }

      const updateData: any = {};
      
      if (provider) {
        updateData.vistaImageProvider = provider;
      }

      if (googleApiKey !== undefined) {
        if (googleApiKey === null || googleApiKey === '') {
          updateData.googleNanoBananaApiKey = null;
        } else {
          const { encrypt } = await import('./services/encryptionService');
          updateData.googleNanoBananaApiKey = encrypt(googleApiKey);
        }
      }

      if (Object.keys(updateData).length > 0) {
        await db.update(businessAccounts)
          .set(updateData)
          .where(eq(businessAccounts.id, businessAccountId));
      }

      const account = await storage.getBusinessAccount(businessAccountId);
      
      res.json({
        success: true,
        provider: account?.vistaImageProvider || 'openai',
        hasGoogleApiKey: !!account?.googleNanoBananaApiKey,
      });
    } catch (error: any) {
      console.error('[Vista Studio] Error saving settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Studio - Test Google API key
  app.post("/api/jewelry-image-generator/test-google-key", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { apiKey } = req.body;
      
      if (!apiKey) {
        return res.status(400).json({ error: "API key is required" });
      }

      const { GoogleGenAI } = await import('@google/genai');
      const client = new GoogleGenAI({ apiKey });
      
      // Test by listing models (lightweight call)
      await client.models.list();
      
      res.json({ success: true, message: "API key is valid" });
    } catch (error: any) {
      console.error('[Vista Studio] Google API key test failed:', error);
      res.status(400).json({ 
        success: false, 
        error: "Invalid API key or connection failed. Please check your Google AI API key."
      });
    }
  });

  // Vista Studio - Create background generation job
  app.post("/api/jewelry-image-generator/jobs", requireAuth, requireBusinessAccount, chatImageUpload.single('image'), async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get account to check provider configuration
      const account = await storage.getBusinessAccount(businessAccountId);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const provider = (account.vistaImageProvider as 'openai' | 'google') || 'openai';

      // Validate API key based on provider
      if (provider === 'google') {
        if (!account.googleNanoBananaApiKey) {
          return res.status(400).json({ error: "Google Nano Banana Pro API key is required. Please configure it in Settings → Vista Studio." });
        }
      } else {
        if (!account.openaiApiKey) {
          return res.status(400).json({ error: "OpenAI API key is required for Vista Studio. Please configure it in your account settings." });
        }
      }

      const { template, cropBox, customPrompt } = req.body;
      
      if (!template) {
        return res.status(400).json({ error: "Template is required" });
      }

      // Template format: category-style (e.g., "necklaces-matte-black-mannequin")
      const validCategories = ['necklaces', 'rings', 'bangles', 'bracelets', 'earrings'];
      const validStyles = ['matte-black-mannequin', 'ivory-mannequin', 'charcoal-grey', 'model-neck'];
      const templateParts = template.split('-');
      const category = templateParts[0];
      const style = templateParts.slice(1).join('-');
      
      if (!validCategories.includes(category) || !validStyles.includes(style)) {
        return res.status(400).json({ error: "Invalid template. Format: category-style" });
      }

      let imageBuffer: Buffer;

      if (req.file) {
        imageBuffer = req.file.buffer;
      } else if (req.body.imageDataUrl) {
        const base64Data = req.body.imageDataUrl.replace(/^data:image\/\w+;base64,/, '');
        imageBuffer = Buffer.from(base64Data, 'base64');
      } else if (req.body.imageUrl) {
        const imgUrl = req.body.imageUrl;
        let fetchUrl = imgUrl;
        if (imgUrl.startsWith('/') && process.env.NODE_ENV === 'development') {
          const domain = process.env.REPLIT_DEV_DOMAIN || 'localhost:5000';
          const protocol = domain.includes('localhost') ? 'http' : 'https';
          fetchUrl = `${protocol}://${domain}${imgUrl}`;
        }
        const response = await fetch(fetchUrl);
        if (!response.ok) {
          return res.status(404).json({ error: 'Image file not found' });
        }
        imageBuffer = Buffer.from(await response.arrayBuffer());
      } else {
        return res.status(400).json({ error: "Image is required" });
      }

      // Apply crop if provided
      let processedBuffer = imageBuffer;
      let parsedCropBox = cropBox;
      if (typeof cropBox === 'string') {
        try {
          parsedCropBox = JSON.parse(cropBox);
        } catch (e) {
          parsedCropBox = undefined;
        }
      }

      if (parsedCropBox) {
        const sharp = (await import('sharp')).default;
        const metadata = await sharp(imageBuffer).metadata();
        const imgWidth = metadata.width || 0;
        const imgHeight = metadata.height || 0;

        const pixelX = Math.round((parsedCropBox.x / 100) * imgWidth);
        const pixelY = Math.round((parsedCropBox.y / 100) * imgHeight);
        const pixelWidth = Math.round((parsedCropBox.width / 100) * imgWidth);
        const pixelHeight = Math.round((parsedCropBox.height / 100) * imgHeight);

        const clampedX = Math.max(0, Math.min(pixelX, imgWidth - 1));
        const clampedY = Math.max(0, Math.min(pixelY, imgHeight - 1));
        const clampedWidth = Math.max(1, Math.min(pixelWidth, imgWidth - clampedX));
        const clampedHeight = Math.max(1, Math.min(pixelHeight, imgHeight - clampedY));

        processedBuffer = await sharp(imageBuffer)
          .extract({ left: clampedX, top: clampedY, width: clampedWidth, height: clampedHeight })
          .png()
          .toBuffer();
      }

      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      
      // Get the prompt to use - template format is category-style (e.g., "necklaces-matte-black-mannequin")
      let prompt = '';
      if (customPrompt && customPrompt.trim().length > 0) {
        prompt = customPrompt.slice(0, 1000);
      } else {
        // Generate default prompt from category and style
        const defaultPrompt = jewelryImageGeneratorService.getTemplatePrompt(
          category as 'necklaces' | 'rings' | 'bangles' | 'earrings',
          style as 'matte-black-mannequin' | 'ivory-mannequin' | 'charcoal-grey' | 'model-neck'
        );
        prompt = defaultPrompt;
      }

      // Create job and start background processing
      const jobId = await jewelryImageGeneratorService.createJob(
        businessAccountId,
        template,
        prompt,
        processedBuffer,
        provider
      );

      // Start processing in background (don't await)
      jewelryImageGeneratorService.processJob(jobId).catch(err => {
        console.error('[Vista Studio] Background job error:', err);
      });

      res.json({
        success: true,
        jobId,
        status: 'pending'
      });

    } catch (error: any) {
      console.error('[Vista Studio] Job creation error:', error);
      res.status(500).json({ error: error.message || 'Failed to create job' });
    }
  });

  // Vista Studio - Get all jobs (history)
  app.get("/api/jewelry-image-generator/jobs", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      const jobs = await jewelryImageGeneratorService.getJobs(businessAccountId, 50);

      res.json({ jobs });
    } catch (error: any) {
      console.error('[Vista Studio] Error getting jobs:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Studio - Get single job status
  app.get("/api/jewelry-image-generator/jobs/:jobId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { jobId } = req.params;
      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      const job = await jewelryImageGeneratorService.getJob(jobId, businessAccountId);

      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }

      res.json({ job });
    } catch (error: any) {
      console.error('[Vista Studio] Error getting job:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Studio - Delete job
  app.delete("/api/jewelry-image-generator/jobs/:jobId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { jobId } = req.params;
      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      await jewelryImageGeneratorService.deleteJob(jobId, businessAccountId);

      res.json({ success: true });
    } catch (error: any) {
      console.error('[Vista Studio] Error deleting job:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Studio - Retry failed job
  app.post("/api/jewelry-image-generator/jobs/:jobId/retry", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { jobId } = req.params;
      const { jewelryImageGeneratorService } = await import('./services/jewelryImageGeneratorService');
      
      // Get the original job
      const originalJob = await jewelryImageGeneratorService.getJob(jobId, businessAccountId);
      if (!originalJob) {
        return res.status(404).json({ error: "Job not found" });
      }

      if (originalJob.status !== 'failed') {
        return res.status(400).json({ error: "Only failed jobs can be retried" });
      }

      // Use the original job's provider for consistency
      const provider = (originalJob.provider as 'openai' | 'google') || 'openai';

      // Get account to validate API key
      const account = await storage.getBusinessAccount(businessAccountId);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Validate API key based on the original job's provider
      if (provider === 'google') {
        if (!account.googleNanoBananaApiKey) {
          return res.status(400).json({ error: "Google Nano Banana Pro API key is required. Please configure it in Settings → Vista Studio." });
        }
      } else {
        if (!account.openaiApiKey) {
          return res.status(400).json({ error: "OpenAI API key is required for Vista Studio. Please configure it in your account settings." });
        }
      }

      // Create a new job with the same settings and provider
      const newJob = await jewelryImageGeneratorService.createJobFromUrl(
        businessAccountId,
        originalJob.templateId,
        originalJob.prompt,
        originalJob.originalImageUrl,
        provider
      );

      // Process the job in the background
      jewelryImageGeneratorService.processJob(newJob.id).catch(err => {
        console.error('[Vista Studio] Background job processing failed:', err);
      });

      res.json({ success: true, jobId: newJob.id });
    } catch (error: any) {
      console.error('[Vista Studio] Error retrying job:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Behavioral discount system - Track visitor events
  // NOTE: This is an MVP implementation with known limitations:
  // 1. Rate limiting is in-memory (per-instance) - for production scale, use Redis/Upstash
  // 2. For horizontal scaling, implement shared state for rate limits
  // 3. Consider adding request signing/authentication for additional security
  app.post("/api/behavior-events", async (req, res) => {
    try {
      const { events } = req.body;
      
      // Validate request has events array
      if (!events || !Array.isArray(events)) {
        return res.status(400).json({ error: "Events array required" });
      }
      
      // Limit batch size to prevent abuse
      if (events.length > 50) {
        return res.status(400).json({ error: "Maximum 50 events per request" });
      }
      
      // Total payload size check (prevent large payloads)
      const payloadSize = JSON.stringify(req.body).length;
      if (payloadSize > 100000) { // 100KB max
        return res.status(413).json({ error: "Payload too large" });
      }
      
      // Multi-layer rate limiting: IP + BusinessAccount
      // Note: For production scale, consider Redis-backed throttling
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const businessId = events[0]?.businessAccountId;
      const now = Date.now();
      const windowMs = 60 * 1000; // 1 minute
      
      // Initialize rate limit tracker if needed
      if (!(global as any).behaviorEventRateLimits) {
        (global as any).behaviorEventRateLimits = new Map();
      }
      
      const rateLimits = (global as any).behaviorEventRateLimits as Map<string, number[]>;
      
      // Rate limit by IP (100 requests/minute per IP)
      const ipKey = `behavior_events_ip_${clientIp}`;
      const ipRequests = rateLimits.get(ipKey) || [];
      const recentIpRequests = ipRequests.filter((time: number) => now - time < windowMs);
      
      if (recentIpRequests.length >= 100) {
        return res.status(429).json({ error: "Rate limit exceeded" });
      }
      
      recentIpRequests.push(now);
      rateLimits.set(ipKey, recentIpRequests);
      
      // Rate limit by business account (200 requests/minute per business)
      if (businessId && typeof businessId === 'string') {
        const bizKey = `behavior_events_biz_${businessId}`;
        const bizRequests = rateLimits.get(bizKey) || [];
        const recentBizRequests = bizRequests.filter((time: number) => now - time < windowMs);
        
        if (recentBizRequests.length >= 200) {
          return res.status(429).json({ error: "Rate limit exceeded for this business" });
        }
        
        recentBizRequests.push(now);
        rateLimits.set(bizKey, recentBizRequests);
      }
      
      // Cleanup old entries periodically
      if (rateLimits.size > 10000) {
        const cutoff = now - windowMs * 2;
        for (const [key, times] of rateLimits.entries()) {
          const validTimes = times.filter((t: number) => t > cutoff);
          if (validTimes.length === 0) {
            rateLimits.delete(key);
          } else {
            rateLimits.set(key, validTimes);
          }
        }
      }
      
      // Validate and sanitize each event with strict type checking and whitelisting
      const validEvents = [];
      const validEventTypes = ['page_view', 'product_view', 'scroll', 'click', 'add_to_cart', 'discount_view', 'return_visit', 'page_exit', 'dwell_time'];
      
      for (const event of events) {
        try {
          // Strict type validation for required fields
          if (typeof event.businessAccountId !== 'string' || event.businessAccountId.length < 10 || event.businessAccountId.length > 100) {
            console.warn('[Behavior Events] Invalid businessAccountId, skipping');
            continue;
          }
          
          if (typeof event.visitorSessionId !== 'string' || event.visitorSessionId.length < 10 || event.visitorSessionId.length > 100) {
            console.warn('[Behavior Events] Invalid visitorSessionId, skipping');
            continue;
          }
          
          if (typeof event.eventType !== 'string' || !validEventTypes.includes(event.eventType)) {
            console.warn('[Behavior Events] Invalid eventType, skipping:', event.eventType);
            continue;
          }
          
          // Validate productId if provided
          if (event.productId && (typeof event.productId !== 'string' || event.productId.length > 100)) {
            console.warn('[Behavior Events] Invalid productId, skipping');
            continue;
          }
          
          // STRICT WHITELIST for metadata - only allowed fields
          const metadata = event.metadata || {};
          const sanitizedMetadata: Record<string, any> = {};
          
          // Whitelist specific fields with type, length validation, and normalization
          // Reject complex types (arrays/objects) to prevent unexpected data
          if (typeof metadata.timestamp === 'string' && metadata.timestamp.length <= 50 && !Array.isArray(metadata.timestamp)) {
            sanitizedMetadata.timestamp = metadata.timestamp.trim();
          } else {
            sanitizedMetadata.timestamp = new Date().toISOString();
          }
          
          if (typeof metadata.url === 'string' && metadata.url.length <= 500 && !Array.isArray(metadata.url)) {
            sanitizedMetadata.url = metadata.url.trim();
          }
          
          if (typeof metadata.referrer === 'string' && metadata.referrer.length <= 500 && !Array.isArray(metadata.referrer)) {
            sanitizedMetadata.referrer = metadata.referrer.trim();
          }
          
          if (typeof metadata.pageTitle === 'string' && metadata.pageTitle.length <= 200 && !Array.isArray(metadata.pageTitle)) {
            sanitizedMetadata.pageTitle = metadata.pageTitle.trim();
          }
          
          if (typeof metadata.productName === 'string' && metadata.productName.length <= 200 && !Array.isArray(metadata.productName)) {
            sanitizedMetadata.productName = metadata.productName.trim();
          }
          
          if (typeof metadata.productPrice === 'number' || typeof metadata.productPrice === 'string') {
            sanitizedMetadata.productPrice = metadata.productPrice;
          }
          
          if (typeof metadata.platform === 'string' && metadata.platform.length <= 50) {
            sanitizedMetadata.platform = metadata.platform;
          }
          
          if (typeof metadata.userAgent === 'string' && metadata.userAgent.length <= 500) {
            sanitizedMetadata.userAgent = metadata.userAgent;
          }
          
          if (typeof metadata.screenWidth === 'number' && metadata.screenWidth > 0 && metadata.screenWidth < 10000) {
            sanitizedMetadata.screenWidth = metadata.screenWidth;
          }
          
          if (typeof metadata.screenHeight === 'number' && metadata.screenHeight > 0 && metadata.screenHeight < 10000) {
            sanitizedMetadata.screenHeight = metadata.screenHeight;
          }
          
          // Event-specific metadata
          if (typeof metadata.depth === 'number' && metadata.depth >= 0 && metadata.depth <= 100) {
            sanitizedMetadata.depth = metadata.depth; // For scroll milestone events
          }
          
          if (typeof metadata.seconds === 'number' && metadata.seconds >= 0 && metadata.seconds < 86400) {
            sanitizedMetadata.seconds = metadata.seconds; // For legacy dwell time events
          }
          
          if (typeof metadata.timeOnPage === 'number' && metadata.timeOnPage >= 0 && metadata.timeOnPage < 86400) {
            sanitizedMetadata.timeOnPage = metadata.timeOnPage;
          }
          
          if (typeof metadata.maxScrollDepth === 'number' && metadata.maxScrollDepth >= 0 && metadata.maxScrollDepth <= 100) {
            sanitizedMetadata.maxScrollDepth = metadata.maxScrollDepth;
          }
          
          if (typeof metadata.daysSinceLastVisit === 'number' && metadata.daysSinceLastVisit >= 0) {
            sanitizedMetadata.daysSinceLastVisit = Math.min(metadata.daysSinceLastVisit, 365);
          }
          
          // Validate occurredAt timestamp
          let occurredAt = new Date().toISOString();
          if (typeof event.occurredAt === 'string' && event.occurredAt.length <= 50) {
            try {
              const parsedDate = new Date(event.occurredAt);
              if (!isNaN(parsedDate.getTime())) {
                occurredAt = parsedDate.toISOString();
              }
            } catch {
              // Use default
            }
          }
          
          validEvents.push({
            businessAccountId: event.businessAccountId,
            visitorSessionId: event.visitorSessionId,
            eventType: event.eventType,
            productId: event.productId || null,
            metadata: sanitizedMetadata,
            occurredAt: new Date(occurredAt)
          });
        } catch (err) {
          console.warn('[Behavior Events] Error validating event:', err);
        }
      }
      
      // Insert valid events into database
      if (validEvents.length > 0) {
        try {
          await storage.insertBehaviorEvents(validEvents);
          console.log(`[Behavior Events] Inserted ${validEvents.length} events`);
        } catch (dbError: any) {
          // Handle foreign key violations (stale session IDs from browser storage)
          if (dbError?.code === '23503') {
            console.log(`[Behavior Events] Skipped - session no longer exists (stale browser session)`);
            return res.json({ success: true, inserted: 0, skipped: validEvents.length });
          }
          throw dbError;
        }
        
        // Trigger intent score recalculation asynchronously (non-blocking)
        // Group events by visitor session to avoid duplicate calculations
        const uniqueSessions = new Map<string, { businessAccountId: string; visitorSessionId: string }>();
        validEvents.forEach(e => {
          const key = `${e.businessAccountId}:${e.visitorSessionId}`;
          if (!uniqueSessions.has(key)) {
            uniqueSessions.set(key, { 
              businessAccountId: e.businessAccountId, 
              visitorSessionId: e.visitorSessionId 
            });
          }
        });
        
        // Fire and forget - update scores in background
        uniqueSessions.forEach(({ businessAccountId, visitorSessionId }) => {
          updateIntentScore(businessAccountId, visitorSessionId)
            .then(result => {
              console.log(`[Intent Scoring] Updated score for session ${visitorSessionId}: ${result.score} (${result.level})`);
            })
            .catch(err => {
              console.error('[Intent Scoring] Error updating score:', err);
            });
        });
      }
      
      res.json({ 
        success: true, 
        inserted: validEvents.length,
        skipped: events.length - validEvents.length
      });
    } catch (error: any) {
      console.error('[Behavior Events] Error:', error);
      res.status(500).json({ error: "Failed to process events" });
    }
  });

  // Discount Rules API (Smart Behavioral Discounts)
  // Get all discount rules for business
  app.get("/api/discount-rules", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const rules = await storage.getDiscountRules(businessAccountId);
      res.json(rules);
    } catch (error: any) {
      console.error('[Discount Rules] Error fetching rules:', error);
      res.status(500).json({ error: "Failed to fetch discount rules" });
    }
  });

  // Get single discount rule
  app.get("/api/discount-rules/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { id } = req.params;
      
      const rule = await storage.getDiscountRule(id, businessAccountId);
      if (!rule) {
        return res.status(404).json({ error: "Discount rule not found" });
      }
      
      res.json(rule);
    } catch (error: any) {
      console.error('[Discount Rules] Error fetching rule:', error);
      res.status(500).json({ error: "Failed to fetch discount rule" });
    }
  });

  // Create new discount rule
  app.post("/api/discount-rules", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      
      // Validate input - omit server-controlled fields
      const validatedData = insertDiscountRuleSchema.omit({ 
        businessAccountId: true, 
        id: true, 
        createdAt: true, 
        updatedAt: true 
      }).parse(req.body);
      
      // Create rule with server-assigned business account ID
      const newRule = await storage.createDiscountRule({
        ...validatedData,
        businessAccountId
      });
      
      console.log(`[Discount Rules] Created rule ${newRule.id} for business ${businessAccountId}`);
      res.status(201).json(newRule);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Invalid discount rule data", details: error.errors });
      }
      console.error('[Discount Rules] Error creating rule:', error);
      res.status(500).json({ error: "Failed to create discount rule" });
    }
  });

  // Update discount rule
  app.put("/api/discount-rules/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { id } = req.params;
      
      // Verify rule exists and belongs to business
      const existingRule = await storage.getDiscountRule(id, businessAccountId);
      if (!existingRule) {
        return res.status(404).json({ error: "Discount rule not found" });
      }
      
      // Validate update data - strip server-controlled and security-critical fields
      const validatedData = insertDiscountRuleSchema.omit({ 
        businessAccountId: true,  // CRITICAL: Prevent cross-tenant reassignment
        id: true, 
        createdAt: true, 
        updatedAt: true 
      }).partial().parse(req.body);
      
      // Update rule (businessAccountId is already verified via existingRule check)
      const updated = await storage.updateDiscountRule(id, businessAccountId, validatedData);
      
      console.log(`[Discount Rules] Updated rule ${id} for business ${businessAccountId}`);
      res.json(updated);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Invalid discount rule data", details: error.errors });
      }
      console.error('[Discount Rules] Error updating rule:', error);
      res.status(500).json({ error: "Failed to update discount rule" });
    }
  });

  // Delete discount rule
  app.delete("/api/discount-rules/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { id } = req.params;
      
      // Verify rule exists and belongs to business
      const existingRule = await storage.getDiscountRule(id, businessAccountId);
      if (!existingRule) {
        return res.status(404).json({ error: "Discount rule not found" });
      }
      
      await storage.deleteDiscountRule(id, businessAccountId);
      
      console.log(`[Discount Rules] Deleted rule ${id} for business ${businessAccountId}`);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Discount Rules] Error deleting rule:', error);
      res.status(500).json({ error: "Failed to delete discount rule" });
    }
  });

  // Get discount analytics
  app.get("/api/discount-analytics", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { startDate, endDate } = req.query;
      
      // Parse date range (default to last 30 days)
      const end = endDate ? new Date(endDate as string) : new Date();
      const start = startDate ? new Date(startDate as string) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      
      // Get all discount offers in date range
      const offers = await storage.getDiscountOffersByDateRange(businessAccountId, start, end);
      
      // Calculate aggregate metrics
      const totalOffers = offers.length;
      const redeemedOffers = offers.filter(o => o.redeemed).length;
      const redemptionRate = totalOffers > 0 ? (redeemedOffers / totalOffers) * 100 : 0;
      const totalRevenue = offers.reduce((sum, o) => sum + parseFloat(o.revenueImpact || '0'), 0);
      
      // Group by product
      const byProduct = offers.reduce((acc, offer) => {
        const productId = offer.productId || 'site-wide';
        if (!acc[productId]) {
          acc[productId] = {
            productId,
            productName: offer.productName || 'Site-Wide',
            totalOffers: 0,
            redeemed: 0,
            revenue: 0,
          };
        }
        acc[productId].totalOffers++;
        if (offer.redeemed) acc[productId].redeemed++;
        acc[productId].revenue += parseFloat(offer.revenueImpact || '0');
        return acc;
      }, {} as Record<string, any>);
      
      // Group by date for time series
      const byDate = offers.reduce((acc, offer) => {
        const date = new Date(offer.offeredAt).toISOString().split('T')[0];
        if (!acc[date]) {
          acc[date] = { date, offers: 0, redeemed: 0, revenue: 0 };
        }
        acc[date].offers++;
        if (offer.redeemed) acc[date].redeemed++;
        acc[date].revenue += parseFloat(offer.revenueImpact || '0');
        return acc;
      }, {} as Record<string, any>);
      
      res.json({
        summary: {
          totalOffers,
          redeemedOffers,
          redemptionRate: Math.round(redemptionRate * 10) / 10,
          totalRevenue: Math.round(totalRevenue * 100) / 100,
          avgOrderValue: redeemedOffers > 0 ? Math.round((totalRevenue / redeemedOffers) * 100) / 100 : 0,
        },
        byProduct: Object.values(byProduct),
        timeSeries: Object.values(byDate).sort((a: any, b: any) => a.date.localeCompare(b.date)),
      });
    } catch (error: any) {
      console.error('[Discount Analytics] Error fetching analytics:', error);
      res.status(500).json({ error: "Failed to fetch discount analytics" });
    }
  });

  // Exit Intent Settings API
  app.get("/api/exit-intent-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const settings = await storage.getExitIntentSettings(businessAccountId);
      
      // Return default settings if none exist
      if (!settings) {
        return res.json({
          id: null,
          businessAccountId,
          isEnabled: false,
          requireCartItems: true,
          discountPercentage: 10,
          discountMessage: "Wait! Before you go, here's a special {discount}% discount just for you!",
          cooldownMinutes: 1440,
          expiryMinutes: 30,
          maxUsesPerVisitor: 1,
          createdAt: null,
          updatedAt: null,
        });
      }
      
      res.json(settings);
    } catch (error: any) {
      console.error('[Exit Intent Settings] Error fetching settings:', error);
      res.status(500).json({ error: "Failed to fetch exit intent settings" });
    }
  });

  app.put("/api/exit-intent-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      
      // Validate input - omit server-controlled fields
      const validatedData = insertExitIntentSettingsSchema.omit({
        id: true,
        businessAccountId: true,
        createdAt: true,
        updatedAt: true,
      }).partial().parse(req.body);
      
      // SECURITY: Explicitly remove any id or businessAccountId that might have been injected
      const { id: _id, businessAccountId: _bid, ...sanitizedData } = validatedData as any;
      
      const settings = await storage.upsertExitIntentSettings(businessAccountId, sanitizedData);
      
      console.log(`[Exit Intent Settings] Updated settings for business ${businessAccountId}`);
      res.json(settings);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Invalid exit intent settings data", details: error.errors });
      }
      console.error('[Exit Intent Settings] Error updating settings:', error);
      res.status(500).json({ error: "Failed to update exit intent settings" });
    }
  });

  // Idle Timeout Settings API
  app.get("/api/idle-timeout-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const settings = await storage.getIdleTimeoutSettings(businessAccountId);
      
      // Return default settings if none exist
      if (!settings) {
        return res.json({
          id: null,
          businessAccountId,
          isEnabled: false,
          requireCartItems: true,
          idleTimeoutSeconds: 120,
          discountPercentage: 10,
          discountMessage: "Still thinking it over? Here's {discount}% off to help you decide!",
          cooldownMinutes: 1440,
          expiryMinutes: 30,
          maxUsesPerVisitor: 1,
          createdAt: null,
          updatedAt: null,
        });
      }
      
      res.json(settings);
    } catch (error: any) {
      console.error('[Idle Timeout Settings] Error fetching settings:', error);
      res.status(500).json({ error: "Failed to fetch idle timeout settings" });
    }
  });

  app.put("/api/idle-timeout-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      
      // Validate input - omit server-controlled fields
      const validatedData = insertIdleTimeoutSettingsSchema.omit({
        id: true,
        businessAccountId: true,
        createdAt: true,
        updatedAt: true,
      }).partial().parse(req.body);
      
      // SECURITY: Explicitly remove any id or businessAccountId that might have been injected
      const { id: _id, businessAccountId: _bid, ...sanitizedData } = validatedData as any;
      
      const settings = await storage.upsertIdleTimeoutSettings(businessAccountId, sanitizedData);
      
      console.log(`[Idle Timeout Settings] Updated settings for business ${businessAccountId}`);
      res.json(settings);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Invalid idle timeout settings data", details: error.errors });
      }
      console.error('[Idle Timeout Settings] Error updating settings:', error);
      res.status(500).json({ error: "Failed to update idle timeout settings" });
    }
  });

  // Public endpoints for widget to fetch exit intent and idle timeout settings
  app.get("/api/exit-intent-settings/public", async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId is required" });
      }
      
      const settings = await storage.getExitIntentSettings(businessAccountId);
      
      if (!settings) {
        // Return default settings if none exist
        return res.json({
          isEnabled: false,
          requireCartItems: true,
          mobileExitEnabled: true,
          discountPercentage: 10,
          discountMessage: "Wait! Before you go, here's a special {discount}% discount just for you!",
          cooldownMinutes: 1440,
          expiryMinutes: 30,
          maxUsesPerVisitor: 1
        });
      }
      
      // Return only the necessary fields (no internal IDs)
      res.json({
        isEnabled: settings.isEnabled,
        requireCartItems: settings.requireCartItems,
        mobileExitEnabled: settings.mobileExitEnabled ?? true,
        discountPercentage: settings.discountPercentage,
        discountMessage: settings.discountMessage,
        cooldownMinutes: settings.cooldownMinutes,
        expiryMinutes: settings.expiryMinutes,
        maxUsesPerVisitor: settings.maxUsesPerVisitor
      });
    } catch (error: any) {
      console.error('[Exit Intent Settings] Error fetching public settings:', error);
      res.status(500).json({ error: "Failed to fetch exit intent settings" });
    }
  });

  app.get("/api/idle-timeout-settings/public", async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId is required" });
      }
      
      const settings = await storage.getIdleTimeoutSettings(businessAccountId);
      
      if (!settings) {
        // Return default settings if none exist
        return res.json({
          isEnabled: false,
          requireCartItems: true,
          idleTimeoutSeconds: 120,
          discountPercentage: 10,
          discountMessage: "Still thinking it over? Here's {discount}% off to help you decide!",
          cooldownMinutes: 1440,
          expiryMinutes: 30,
          maxUsesPerVisitor: 1
        });
      }
      
      // Return only the necessary fields (no internal IDs)
      res.json({
        isEnabled: settings.isEnabled,
        requireCartItems: settings.requireCartItems,
        idleTimeoutSeconds: settings.idleTimeoutSeconds,
        discountPercentage: settings.discountPercentage,
        discountMessage: settings.discountMessage,
        cooldownMinutes: settings.cooldownMinutes,
        expiryMinutes: settings.expiryMinutes,
        maxUsesPerVisitor: settings.maxUsesPerVisitor
      });
    } catch (error: any) {
      console.error('[Idle Timeout Settings] Error fetching public settings:', error);
      res.status(500).json({ error: "Failed to fetch idle timeout settings" });
    }
  });

  // Urgency Offer Settings Routes (Admin)
  app.get("/api/urgency-offer-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { getAllCampaigns } = await import("./services/urgencyOfferService");
      const campaigns = await getAllCampaigns(businessAccountId);
      res.json(campaigns);
    } catch (error: any) {
      console.error('[Urgency Offer] Error fetching campaigns:', error);
      res.status(500).json({ error: "Failed to fetch campaigns" });
    }
  });

  app.get("/api/urgency-offer-settings/:campaignId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { getCampaignById } = await import("./services/urgencyOfferService");
      const campaign = await getCampaignById(req.params.campaignId);
      if (!campaign) return res.status(404).json({ error: "Campaign not found" });
      res.json(campaign);
    } catch (error: any) {
      console.error('[Urgency Offer] Error fetching campaign:', error);
      res.status(500).json({ error: "Failed to fetch campaign" });
    }
  });

  app.post("/api/urgency-offer-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { upsertCampaign } = await import("./services/urgencyOfferService");
      const { businessAccountId: _, createdAt, updatedAt, ...settingsData } = req.body;
      const campaign = await upsertCampaign(businessAccountId, settingsData);
      console.log(`[Urgency Offer] Created campaign "${campaign.name}" for business ${businessAccountId}`);
      res.json(campaign);
    } catch (error: any) {
      console.error('[Urgency Offer] Error creating campaign:', error);
      res.status(500).json({ error: "Failed to create campaign" });
    }
  });

  app.put("/api/urgency-offer-settings/:campaignId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId!;
      const { upsertCampaign } = await import("./services/urgencyOfferService");
      const { businessAccountId: _, createdAt, updatedAt, ...settingsData } = req.body;
      const campaign = await upsertCampaign(businessAccountId, { ...settingsData, id: req.params.campaignId });
      console.log(`[Urgency Offer] Updated campaign "${campaign.name}" for business ${businessAccountId}`);
      res.json(campaign);
    } catch (error: any) {
      console.error('[Urgency Offer] Error updating campaign:', error);
      res.status(500).json({ error: "Failed to update campaign" });
    }
  });

  app.delete("/api/urgency-offer-settings/:campaignId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { deleteCampaign } = await import("./services/urgencyOfferService");
      const deleted = await deleteCampaign(req.params.campaignId);
      if (!deleted) return res.status(404).json({ error: "Campaign not found" });
      console.log(`[Urgency Offer] Deleted campaign ${req.params.campaignId}`);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Urgency Offer] Error deleting campaign:', error);
      res.status(500).json({ error: "Failed to delete campaign" });
    }
  });

  // Public Urgency Offer Routes (Widget)
  app.get("/api/urgency-offer/settings/public", async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string;
      const campaignId = req.query.campaignId as string | undefined;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId is required" });
      }
      
      const { getAllCampaigns, getCampaignById } = await import("./services/urgencyOfferService");
      
      if (campaignId) {
        const campaign = await getCampaignById(campaignId);
        if (!campaign || campaign.businessAccountId !== businessAccountId) {
          return res.json({ isEnabled: false });
        }
        return res.json({
          isEnabled: campaign.isEnabled,
          countdownDurationMinutes: campaign.countdownDurationMinutes,
          discountType: campaign.discountType,
          discountValue: campaign.discountValue,
          headline: campaign.headline,
          description: campaign.description,
          ctaButtonText: campaign.ctaButtonText,
          dismissButtonText: campaign.dismissButtonText,
          successMessage: campaign.successMessage,
          phoneInputLabel: campaign.phoneInputLabel,
          phoneInputPlaceholder: campaign.phoneInputPlaceholder,
          requirePhone: campaign.requirePhone,
          minMessagesBeforeTrigger: campaign.minMessagesBeforeTrigger,
        });
      }
      
      const campaigns = await getAllCampaigns(businessAccountId);
      const enabledCampaigns = campaigns.filter(c => c.isEnabled);
      
      if (enabledCampaigns.length === 0) {
        return res.json({ isEnabled: false });
      }
      
      const firstCampaign = enabledCampaigns[0];
      res.json({
        isEnabled: true,
        countdownDurationMinutes: firstCampaign.countdownDurationMinutes,
        discountType: firstCampaign.discountType,
        discountValue: firstCampaign.discountValue,
        headline: firstCampaign.headline,
        description: firstCampaign.description,
        ctaButtonText: firstCampaign.ctaButtonText,
        dismissButtonText: firstCampaign.dismissButtonText,
        successMessage: firstCampaign.successMessage,
        phoneInputLabel: firstCampaign.phoneInputLabel,
        phoneInputPlaceholder: firstCampaign.phoneInputPlaceholder,
        requirePhone: firstCampaign.requirePhone,
        minMessagesBeforeTrigger: Math.min(...enabledCampaigns.map(c => c.minMessagesBeforeTrigger)),
      });
    } catch (error: any) {
      console.error('[Urgency Offer] Error fetching public settings:', error);
      res.status(500).json({ error: "Failed to fetch urgency offer settings" });
    }
  });

  app.get("/api/urgency-offer/active", async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string;
      const visitorToken = req.query.visitorToken as string || req.query.sessionId as string;
      
      if (!businessAccountId || !visitorToken) {
        return res.status(400).json({ error: "businessAccountId and visitorToken/sessionId are required" });
      }
      
      const { getOfferByVisitorToken, getCampaignById } = await import("./services/urgencyOfferService");
      
      const offer = await getOfferByVisitorToken(businessAccountId, visitorToken);
      
      if (!offer || offer.status === 'redeemed' || offer.status === 'dismissed' || offer.status === 'expired') {
        return res.json({ hasActiveOffer: false });
      }
      
      if (!offer.countdownExpiresAt || offer.countdownExpiresAt.getTime() < Date.now() || offer.status !== 'active') {
        return res.json({ hasActiveOffer: false });
      }
      
      const campaign = offer.campaignId ? await getCampaignById(offer.campaignId) : null;
      
      res.json({
        hasActiveOffer: true,
        offerId: offer.id,
        campaignId: offer.campaignId,
        startedAt: offer.countdownStartedAt?.toISOString(),
        expiresAt: offer.countdownExpiresAt?.toISOString(),
        status: offer.status,
        settings: campaign ? {
          countdownDurationMinutes: campaign.countdownDurationMinutes,
          discountType: campaign.discountType,
          discountValue: campaign.discountValue,
          headline: campaign.headline,
          description: campaign.description,
          ctaButtonText: campaign.ctaButtonText,
          dismissButtonText: campaign.dismissButtonText,
          successMessage: campaign.successMessage,
          phoneInputLabel: campaign.phoneInputLabel,
          phoneInputPlaceholder: campaign.phoneInputPlaceholder,
          requirePhone: campaign.requirePhone
        } : null
      });
    } catch (error: any) {
      console.error('[Urgency Offer] Error fetching active offer:', error);
      res.status(500).json({ error: "Failed to fetch active offer" });
    }
  });

  app.post("/api/urgency-offer/check-intent", async (req, res) => {
    try {
      const { businessAccountId, visitorToken, conversationId, sessionId, conversationHistory } = req.body;
      
      const visitorId = visitorToken || sessionId;
      const convId = conversationId || sessionId;
      
      if (!businessAccountId || !visitorId) {
        return res.status(400).json({ error: "businessAccountId and visitorToken/sessionId are required" });
      }
      
      const { checkAndTriggerUrgencyOffer } = await import("./services/urgencyOfferService");
      
      const result = await checkAndTriggerUrgencyOffer(businessAccountId, visitorId, convId, conversationHistory);
      
      if (!result.shouldTrigger) {
        return res.json({ shouldShowOffer: false });
      }
      
      res.json({
        shouldShowOffer: true,
        offerId: result.offer?.id,
        campaignId: result.offer?.campaignId,
        startedAt: result.offer?.countdownStartedAt,
        expiresAt: result.offer?.countdownExpiresAt,
        discountType: result.offer?.discountType,
        discountValue: result.offer?.discountValue,
        discountCode: result.offer?.discountCode,
        status: result.offer?.status
      });
    } catch (error: any) {
      console.error('[Urgency Offer] Error checking intent:', error);
      res.status(500).json({ error: "Failed to check intent" });
    }
  });

  app.post("/api/urgency-offer/redeem", async (req, res) => {
    try {
      const { offerId, phoneNumber, phoneCountryCode } = req.body;
      
      if (!offerId || !phoneNumber) {
        return res.status(400).json({ error: "offerId and phoneNumber are required" });
      }

      let visitorCity: string | null = null;
      try {
        const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || 
                        req.socket.remoteAddress || 
                        'unknown';
        if (clientIp && clientIp !== 'unknown' && !clientIp.startsWith('127.') && !clientIp.startsWith('192.168.') && !clientIp.startsWith('10.') && !clientIp.startsWith('::1')) {
          const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,city`);
          if (geoResponse.ok) {
            const geoData = await geoResponse.json();
            if (geoData.status === 'success' && geoData.city) {
              visitorCity = geoData.city;
              console.log(`[Urgency Offer Redeem] Geo-located visitor: ${visitorCity}`);
            }
          }
        }
      } catch (error) {
        console.warn('[Urgency Offer Redeem] Geolocation failed:', error);
      }
      
      const { redeemUrgencyOffer } = await import("./services/urgencyOfferService");
      
      const offer = await redeemUrgencyOffer(offerId, phoneNumber, phoneCountryCode, visitorCity);
      
      res.json({
        success: true,
        discountCode: offer.discountCode,
        discountType: offer.discountType,
        discountValue: offer.discountValue
      });
    } catch (error: any) {
      console.error('[Urgency Offer] Error redeeming offer:', error);
      res.status(400).json({ error: error.message || "Failed to redeem offer" });
    }
  });

  app.post("/api/urgency-offer/dismiss", async (req, res) => {
    try {
      const { offerId } = req.body;
      
      if (!offerId) {
        return res.status(400).json({ error: "offerId is required" });
      }
      
      const { dismissUrgencyOffer } = await import("./services/urgencyOfferService");
      
      await dismissUrgencyOffer(offerId);
      
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Urgency Offer] Error dismissing offer:', error);
      res.status(500).json({ error: "Failed to dismiss offer" });
    }
  });

  // Authentication routes
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { username, password } = req.body;

      if (!username || !password) {
        return res.status(400).json({ error: "Username and password required" });
      }

      // Database authentication
      const user = await storage.getUserByUsername(username);

      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        return res.status(401).json({ error: "Invalid credentials" });
      }

      // Check if business account is active (for business users only)
      if (user.role === "business_user" && user.businessAccountId) {
        const businessAccount = await storage.getBusinessAccount(user.businessAccountId);
        if (businessAccount && businessAccount.status === "suspended") {
          return res.status(403).json({ error: "Your subscription has expired. Please contact support to reactivate your account." });
        }
      }

      const sessionToken = await createSession(user.id);

      // Update last login
      await storage.updateUserLastLogin(user.id);

      res.cookie("session", sessionToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      });

      res.json({
        id: user.id,
        username: user.username,
        role: user.role,
        businessAccountId: user.businessAccountId,
        mustChangePassword: user.mustChangePassword,
        tempPasswordExpiry: user.tempPasswordExpiry,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/auth/logout", requireAuth, async (req, res) => {
    try {
      const sessionToken = req.cookies?.session;
      if (sessionToken) {
        await deleteSession(sessionToken);
      }
      res.clearCookie("session");
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/auth/me", requireAuth, async (req, res) => {
    const sessionUser = req.user!;
    const { toMeResponseDto } = await import("@shared/dto/auth");
    const { toBusinessAccountDto } = await import("@shared/dto/businessAccount");
    
    // Prevent caching to ensure fresh data after account switches
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    
    // Fetch full user from database
    const user = await storage.getUser(sessionUser.id);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    
    // CRITICAL FIX: Use activeBusinessAccountId if user has switched accounts via multi-account linking
    const businessAccountId = sessionUser.activeBusinessAccountId || user.businessAccountId;
    
    // If user has a business account, include feature flags from the ACTIVE account
    if (businessAccountId) {
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      const dto = businessAccount ? toBusinessAccountDto(businessAccount) : null;
      res.json(toMeResponseDto(user, dto, sessionUser.activeBusinessAccountId));
    } else {
      res.json(toMeResponseDto(user, null, sessionUser.activeBusinessAccountId));
    }
  });

  // Cache prewarm endpoint (public, for widget)
  // Simple in-memory throttling to prevent abuse
  const prewarmThrottle = new Map<string, number>();
  const PREWARM_THROTTLE_MS = 30000; // Only allow prewarm once per 30 seconds per IP+businessAccountId

  app.post("/api/chat/prewarm", async (req, res) => {
    try {
      const { businessAccountId } = req.body;
      
      if (!businessAccountId || typeof businessAccountId !== 'string') {
        return res.status(400).json({ error: "businessAccountId is required" });
      }
      
      // Check throttle
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const throttleKey = `${clientIp}_${businessAccountId}`;
      const lastPrewarm = prewarmThrottle.get(throttleKey);
      const now = Date.now();
      
      if (lastPrewarm && (now - lastPrewarm) < PREWARM_THROTTLE_MS) {
        // Silently succeed - don't expose throttling to client
        return res.json({ success: true, cached: true });
      }
      
      // Validate business account exists and is not suspended
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      if (businessAccount.accountStatus === 'suspended') {
        return res.status(403).json({ error: "Business account is suspended" });
      }
      
      // Update throttle
      prewarmThrottle.set(throttleKey, now);
      
      // Return immediately - spawn background task asynchronously
      res.json({ success: true });
      
      // Fire-and-forget cache warming in background (after response sent)
      // This runs completely asynchronously without blocking the HTTP response
      (async () => {
        try {
          const widgetSettings = await storage.getWidgetSettings(businessAccountId);
          const personality = widgetSettings?.personality || 'friendly';
          const responseLength = widgetSettings?.responseLength || 'balanced';
          const currency = widgetSettings?.currency || 'INR';
          const customInstructions = widgetSettings?.customInstructions || '';
          
          const currencySymbols: Record<string, string> = {
            'INR': '₹', 'USD': '$', 'AED': 'د.إ', 'EUR': '€', 'GBP': '£',
            'AUD': 'A$', 'CAD': 'C$', 'CHF': 'CHF', 'CNY': '¥', 'JPY': '¥',
            'KRW': '₩', 'SGD': 'S$', 'HKD': 'HK$', 'NZD': 'NZ$', 'SEK': 'kr',
            'NOK': 'kr', 'DKK': 'kr', 'PLN': 'zł', 'BRL': 'R$', 'MXN': '$',
            'ZAR': 'R', 'TRY': '₺', 'RUB': '₽'
          };
          const currencySymbol = currencySymbols[currency] || '$';
          
          const companyDescription = businessAccount.description || '';
          const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
          
          await chatService.prewarmCache({
            userId: 'prewarm', // Placeholder user ID for prewarm
            businessAccountId,
            personality,
            responseLength,
            companyDescription,
            openaiApiKey,
            currency,
            currencySymbol,
            customInstructions
          });
        } catch (bgError) {
          console.error('[Prewarm] Background cache warming error:', bgError);
        }
      })();
    } catch (error: any) {
      console.error('[Prewarm] Error:', error);
      // Don't expose errors - silently succeed
      res.json({ success: true });
    }
  });

  // Chat endpoint
  app.post("/api/chat", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { message } = req.body;
      
      if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: "Message is required" });
      }

      const user = req.user!;
      
      if (!user.businessAccountId) {
        return res.status(403).json({ error: "Business account required" });
      }

      // Fetch personality, currency, and custom instructions from widget settings
      const widgetSettings = await storage.getWidgetSettings(user.businessAccountId);
      const personality = widgetSettings?.personality || 'friendly';
      const responseLength = widgetSettings?.responseLength || 'balanced';
      const currency = widgetSettings?.currency || 'INR';
      const customInstructions = widgetSettings?.customInstructions || '';
      
      // Currency symbol mapping
      const currencySymbols: Record<string, string> = {
        'INR': '₹', 'USD': '$', 'AED': 'د.إ', 'EUR': '€', 'GBP': '£',
        'AUD': 'A$', 'CAD': 'C$', 'CHF': 'CHF', 'CNY': '¥', 'JPY': '¥',
        'KRW': '₩', 'SGD': 'S$', 'HKD': 'HK$', 'NZD': 'NZ$', 'SEK': 'kr',
        'NOK': 'kr', 'DKK': 'kr', 'PLN': 'zł', 'BRL': 'R$', 'MXN': '$',
        'ZAR': 'R', 'TRY': '₺', 'RUB': '₽'
      };
      const currencySymbol = currencySymbols[currency] || '$';
      
      const businessAccount = await storage.getBusinessAccount(user.businessAccountId);
      const companyDescription = businessAccount?.description || '';
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(user.businessAccountId);

      const response = await chatService.processMessage(message, {
        userId: user.id,
        businessAccountId: user.businessAccountId,
        personality,
        responseLength,
        companyDescription,
        openaiApiKey,
        currency,
        currencySymbol,
        customInstructions
      });

      res.json({ 
        success: true,
        response 
      });
    } catch (error: any) {
      console.error('Chat error:', error);
      res.status(500).json({ 
        success: false,
        error: error.message || "Failed to process message" 
      });
    }
  });

  // Chat status endpoint
  app.get("/api/chat/status", requireAuth, async (req, res) => {
    try {
      const user = req.user;
      if (!user || !user.businessAccountId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      // Check if OpenAI API key is configured for this business account
      const businessAccount = await storage.getBusinessAccount(user.businessAccountId);
      const hasApiKey = !!businessAccount?.openaiApiKey;

      res.json({
        connected: true,
        status: hasApiKey ? "online" : "offline"
      });
    } catch (error: any) {
      console.error('[Chat Status] Error:', error);
      res.json({
        connected: true,
        status: "offline"
      });
    }
  });

  // Refine instruction with AI
  app.post("/api/ai/refine-instruction", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { instruction } = req.body;
      const businessAccountId = req.user?.businessAccountId;

      if (!instruction || typeof instruction !== 'string') {
        return res.status(400).json({ error: "Instruction text is required" });
      }

      if (!businessAccountId) {
        return res.status(403).json({ error: "Business account required" });
      }

      // Get OpenAI API key for this business
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured" });
      }

      // Use OpenAI to refine the instruction
      const openai = new OpenAI({ apiKey: openaiApiKey });
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: `You are an AI instruction optimizer for a customer-facing chatbot. Your job is to transform user-written instructions into structured, AI-readable rules that the chatbot can easily understand and apply during conversations.

Your refined instructions should:

1. **TRIGGER CLARITY**: Clearly define when this instruction applies
   - Use explicit trigger phrases: "When the user asks about...", "If the user mentions...", "When someone inquires about..."
   - Include common variations of how users might phrase the query

2. **INTENT MAPPING**: Make the user's intent unmistakable
   - Explicitly state what user intent this instruction handles
   - Include keyword variations (e.g., "EMI payment", "pay EMI", "EMI dues", "monthly installment")

3. **ACTION SPECIFICITY**: Define exactly what the chatbot should do
   - Use clear action verbs: "Respond with...", "Guide them to...", "Provide the following steps..."
   - Include specific URLs, names, or values if mentioned in the original

4. **CONTEXT PRESERVATION**: Keep all business-specific details
   - Preserve exact URLs, contact info, product names, procedures
   - Maintain the same language register (formal/informal) as the original

5. **STRUCTURE FOR AI**: Format for easy AI parsing
   - Start with the trigger condition
   - Follow with the action/response
   - End with any constraints or exceptions

Example transformation:
Original: "if someone wants to pay emi tell them to go to website"
Refined: "When a user asks about paying EMI, making EMI payments, or settling monthly installments, direct them to visit the website at [URL]. Provide step-by-step guidance: 1) Visit the website, 2) Click 'Sign In', 3) Enter registered email, 4) Navigate to payment section."

RULES:
- Keep the output in English
- Don't add information not in the original
- Preserve all URLs, names, and specific details exactly
- Keep it concise but comprehensive (2-4 sentences)
- Use imperative voice for actions

Return ONLY the refined instruction, nothing else.`
          },
          {
            role: 'user',
            content: `Transform this chatbot instruction into an AI-optimized format:\n\n${instruction}`
          }
        ],
        temperature: 0.3,
        max_tokens: 400
      });

      const refinedInstruction = response.choices[0].message.content?.trim() || instruction;

      res.json({
        success: true,
        original: instruction,
        refined: refinedInstruction
      });
    } catch (error: any) {
      console.error('[AI Refine] Error:', error);
      res.status(500).json({
        success: false,
        error: error.message || "Failed to refine instruction"
      });
    }
  });

  // Phase 1: Memory reset endpoint to prevent context pollution
  app.post("/api/chat/reset", requireAuth, async (req, res) => {
    try {
      const userId = req.user?.id;
      const businessAccountId = req.user?.businessAccountId;
      
      if (!userId || !businessAccountId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      // Clear conversation memory AND active conversation tracking
      // This ensures a fresh conversation is created next time
      chatService.clearConversation(userId, businessAccountId);
      
      // Also reset any active journey sessions
      const { journeyService } = await import('./services/journeyService');
      await journeyService.resetJourney(userId, businessAccountId);
      
      console.log(`[Chat] Memory, conversation, and journey session reset for user ${userId}`);
      
      res.json({ success: true, message: "Memory cleared" });
    } catch (error: any) {
      console.error('Memory reset error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Voice API Routes - DEPRECATED
  // These REST endpoints are no longer used. Voice mode now uses OpenAI Realtime API
  // via WebSocket (handled by realtimeVoiceService and /ws/voice endpoint below).

  // Helper function for rotating intro messages (Phase 1 optimization)
  const getRandomIntroMessage = () => {
    const introMessages = [
      "Hey there! I'm Chroney, your AI assistant. I can help with products, FAQs, and more. What brings you here today?",
      "What's up! Chroney here. I know everything about our products and can answer your questions. How can I help?",
      "Yo! I'm Chroney, your friendly AI sidekick. Need product info? Have questions? Just ask!",
      "Sup, human? Chroney reporting for duty. Tell me what you need—products, FAQs, or just browsing—I'm here to help!",
      "Hey hey! Chroney here. Think of me as your personal shopping assistant. What can I help you discover today?"
    ];
    
    return introMessages[Math.floor(Math.random() * introMessages.length)];
  };

  // Chat intro message endpoint
  app.get("/api/chat/intro", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Check for startFromScratch journey first - if enabled, use first step as greeting
      const journeys = await storage.getAllJourneys(businessAccountId);
      const startFromScratchJourney = journeys.find(j => 
        j.status === 'active' && j.startFromScratch === 'true'
      );
      
      if (startFromScratchJourney) {
        const steps = await storage.getJourneySteps(startFromScratchJourney.id);
        if (steps.length > 0) {
          // Sort by stepOrder and get first step
          const sortedSteps = steps.sort((a, b) => Number(a.stepOrder) - Number(b.stepOrder));
          const firstStep = sortedSteps[0];
          console.log(`[Intro API] Using journey first step as greeting: ${firstStep.questionText.substring(0, 50)}...`);
          
          const response: any = { 
            intro: firstStep.questionText,
            journeyId: startFromScratchJourney.id,
            startFromScratch: true
          };
          
          // For form journeys, include form step data for visual UI
          if (startFromScratchJourney.journeyType === 'form') {
            let options: string[] | undefined;
            if ((firstStep.questionType === 'radio' || firstStep.questionType === 'dropdown') && firstStep.multipleChoiceOptions) {
              try {
                options = JSON.parse(firstStep.multipleChoiceOptions);
              } catch (e) {
                console.error('[Intro API] Failed to parse choice options:', e);
              }
            }
            
            response.formStep = {
              stepId: firstStep.id,
              questionText: firstStep.questionText,
              questionType: firstStep.questionType || 'text',
              isRequired: firstStep.isRequired === 'true',
              options,
              placeholder: firstStep.placeholderText || undefined,
              stepType: firstStep.toolTrigger || undefined,
            };
            console.log(`[Intro API] Form journey - including form step data for visual UI`);
          }
          
          return res.json(response);
        }
      }

      // Get widget settings from cache to check welcome message type
      const cacheKey = BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId);
      let settings = await businessContextCache.getOrFetch(cacheKey, async () => {
        let s = await storage.getWidgetSettings(businessAccountId);
        if (!s) {
          s = await storage.upsertWidgetSettings(businessAccountId, {});
        }
        return s;
      });

      // If custom message type, return the custom welcome message
      if (settings.welcomeMessageType === "custom") {
        console.log(`[Intro API] Using custom welcome message`);
        return res.json({ intro: settings.welcomeMessage });
      }

      // Use rotating intro messages for better performance (Phase 1 optimization)
      const intro = getRandomIntroMessage();
      console.log(`[Intro API] Using rotating intro message: ${intro.substring(0, 50)}...`);
      res.json({ intro });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Chat streaming endpoint
  app.post("/api/chat/stream", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { message } = req.body;
      
      if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: "Message is required" });
      }

      const user = req.user!;
      
      if (!user.businessAccountId) {
        return res.status(403).json({ error: "Business account required" });
      }

      // Fetch personality, currency, and custom instructions from cached widget settings
      const cacheKey = BusinessContextCache.KEYS.WIDGET_SETTINGS(user.businessAccountId);
      const widgetSettings = await businessContextCache.getOrFetch(cacheKey, async () => {
        return storage.getWidgetSettings(user.businessAccountId!);
      });
      const personality = widgetSettings?.personality || 'friendly';
      const responseLength = widgetSettings?.responseLength || 'balanced';
      const currency = widgetSettings?.currency || 'INR';
      const customInstructions = widgetSettings?.customInstructions || '';
      
      // Currency symbol mapping
      const currencySymbols: Record<string, string> = {
        'INR': '₹', 'USD': '$', 'AED': 'د.إ', 'EUR': '€', 'GBP': '£',
        'AUD': 'A$', 'CAD': 'C$', 'CHF': 'CHF', 'CNY': '¥', 'JPY': '¥',
        'KRW': '₩', 'SGD': 'S$', 'HKD': 'HK$', 'NZD': 'NZ$', 'SEK': 'kr',
        'NOK': 'kr', 'DKK': 'kr', 'PLN': 'zł', 'BRL': 'R$', 'MXN': '$',
        'ZAR': 'R', 'TRY': '₺', 'RUB': '₽'
      };
      const currencySymbol = currencySymbols[currency] || '$';
      
      const businessAccount = await storage.getBusinessAccount(user.businessAccountId);
      const companyDescription = businessAccount?.description || '';
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(user.businessAccountId);

      // Set up SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      // Stream the response
      // Mark as internal test since this is a business user testing their own chatbot
      for await (const chunk of chatService.streamMessage(message, {
        userId: user.id,
        businessAccountId: user.businessAccountId,
        personality,
        responseLength,
        companyDescription,
        openaiApiKey,
        currency,
        currencySymbol,
        customInstructions,
        customerName: 'You',
        isInternalTest: true,
        supportsCalendarUI: true // Dashboard chat supports visual calendar for appointment slots
      })) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }

      res.end();
    } catch (error: any) {
      console.error('Chat streaming error:', error);
      res.write(`data: ${JSON.stringify({ type: 'error', data: error.message })}\n\n`);
      res.end();
    }
  });

  // SuperAdmin: Create business account (with user)
  app.post("/api/business-accounts", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { name, website, username, productTier, chroneyEnabled, whatsappEnabled, instagramEnabled } = req.body;
      if (!name) {
        return res.status(400).json({ error: "Business name required" });
      }
      if (!website) {
        return res.status(400).json({ error: "Website URL required" });
      }
      if (!username) {
        return res.status(400).json({ error: "Username required" });
      }
      
      // Basic URL validation
      try {
        new URL(website);
      } catch {
        return res.status(400).json({ error: "Invalid website URL format" });
      }
      
      // Validate email format for username
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(username)) {
        return res.status(400).json({ error: "Username must be a valid email address" });
      }
      
      // Validate product tier
      const validTiers = ['chroney', 'jewelry_showcase', 'jewelry_showcase_chroney'];
      const tier = productTier && validTiers.includes(productTier) ? productTier : 'chroney';
      
      // Create business account with feature flags
      const businessAccount = await storage.createBusinessAccount({ 
        name, 
        website, 
        status: "active", 
        productTier: tier,
        chroneyEnabled: chroneyEnabled === true ? "true" : chroneyEnabled === false ? "false" : "true",
        whatsappEnabled: whatsappEnabled === true ? "true" : "false",
        instagramEnabled: instagramEnabled === true ? "true" : "false",
      });
      
      // Generate secure random password (12 characters: uppercase, lowercase, numbers, symbols)
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
      const password = Array.from({ length: 12 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
      
      // Create associated user
      const passwordHash = await hashPassword(password);
      const tempPasswordExpiry = new Date();
      tempPasswordExpiry.setDate(tempPasswordExpiry.getDate() + 30);
      
      const user = await storage.createUserWithTempPassword({
        username,
        passwordHash,
        tempPassword: password,
        tempPasswordExpiry,
        mustChangePassword: "true",
        role: "business_user",
        businessAccountId: businessAccount.id,
      });
      
      res.json({
        businessAccount,
        user,
        credentials: {
          username: user.username,
          tempPassword: password,
        }
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get all business accounts (with optional pagination)
  app.get("/api/business-accounts", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
      const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : undefined;
      
      const [accounts, total] = await Promise.all([
        storage.getAllBusinessAccounts(limit, offset),
        storage.getBusinessAccountsCount()
      ]);
      
      // Get live status for all accounts in this batch
      const accountIds = accounts.map(a => a.id);
      const liveStatusMap = await storage.getBusinessAccountsWithPageviewStatus(accountIds);
      
      const { toBusinessAccountDto } = await import("@shared/dto/businessAccount");
      const dtos = accounts.map(account => ({
        ...toBusinessAccountDto(account),
        isLive: liveStatusMap.get(account.id) ?? false
      }));
      
      // Return paginated response with total count
      // hasMore is true if there are more items after this batch
      const currentOffset = offset ?? 0;
      const hasMore = (currentOffset + accounts.length) < total;
      
      res.json({
        accounts: dtos,
        total,
        hasMore
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update business account
  app.put("/api/business-accounts/:id", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { name, website, productTier, chroneyEnabled, whatsappEnabled, instagramEnabled } = req.body;
      
      if (!name) {
        return res.status(400).json({ error: "Business name required" });
      }
      if (!website) {
        return res.status(400).json({ error: "Website URL required" });
      }
      
      // Basic URL validation
      try {
        new URL(website);
      } catch {
        return res.status(400).json({ error: "Invalid website URL format" });
      }
      
      // Validate product tier if provided
      const validTiers = ['chroney', 'jewelry_showcase', 'jewelry_showcase_chroney'];
      const updates: { name: string; website: string; productTier?: string; chroneyEnabled?: string; whatsappEnabled?: string; instagramEnabled?: string } = { name, website };
      if (productTier && validTiers.includes(productTier)) {
        updates.productTier = productTier;
      }
      if (typeof chroneyEnabled === 'boolean') {
        updates.chroneyEnabled = chroneyEnabled ? "true" : "false";
      }
      if (typeof whatsappEnabled === 'boolean') {
        updates.whatsappEnabled = whatsappEnabled ? "true" : "false";
      }
      if (typeof instagramEnabled === 'boolean') {
        updates.instagramEnabled = instagramEnabled ? "true" : "false";
      }
      
      const businessAccount = await storage.updateBusinessAccount(id, updates);
      const { toBusinessAccountDto } = await import("@shared/dto/businessAccount");
      res.json(toBusinessAccountDto(businessAccount));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Delete business account with all associated data
  app.delete("/api/business-accounts/:id", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { password } = req.body;
      const userId = req.user?.id;
      
      if (!password) {
        return res.status(400).json({ error: "Password required for verification" });
      }
      
      // Verify the SuperAdmin's password
      const user = await storage.getUser(userId!);
      if (!user) {
        return res.status(401).json({ error: "User not found" });
      }
      
      const bcrypt = await import("bcrypt");
      const isValidPassword = await bcrypt.compare(password, user.passwordHash);
      if (!isValidPassword) {
        return res.status(401).json({ error: "Invalid password" });
      }
      
      // Verify the business account exists
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      // Delete all associated data in the correct order (foreign key dependencies)
      await storage.deleteBusinessAccountWithAllData(id);
      
      res.json({ success: true, message: "Business account and all associated data deleted successfully" });
    } catch (error: any) {
      console.error("[Delete Business Account] Error:", error);
      res.status(500).json({ error: error.message || "Failed to delete business account" });
    }
  });

  // SuperAdmin: Toggle business account status
  app.patch("/api/business-accounts/:id/status", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { status } = req.body;
      
      if (!status || (status !== "active" && status !== "suspended")) {
        return res.status(400).json({ error: "Status must be 'active' or 'suspended'" });
      }
      
      const businessAccount = await storage.updateBusinessAccountStatus(id, status);
      const { toBusinessAccountDto } = await import("@shared/dto/businessAccount");
      res.json(toBusinessAccountDto(businessAccount));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Toggle business account feature settings
  app.patch("/api/business-accounts/:id/features", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { shopifyEnabled, appointmentsEnabled, voiceModeEnabled, visualSearchEnabled, jewelryShowcaseEnabled, supportTicketsEnabled, whatsappEnabled, instagramEnabled, chroneyEnabled, systemMode } = req.body;
      
      const updates: any = {};
      
      if (shopifyEnabled !== undefined) {
        if (typeof shopifyEnabled !== "boolean") {
          return res.status(400).json({ error: "shopifyEnabled must be a boolean" });
        }
        updates.shopifyEnabled = shopifyEnabled ? "true" : "false";
      }
      
      if (appointmentsEnabled !== undefined) {
        if (typeof appointmentsEnabled !== "boolean") {
          return res.status(400).json({ error: "appointmentsEnabled must be a boolean" });
        }
        updates.appointmentsEnabled = appointmentsEnabled ? "true" : "false";
      }
      
      if (voiceModeEnabled !== undefined) {
        if (typeof voiceModeEnabled !== "boolean") {
          return res.status(400).json({ error: "voiceModeEnabled must be a boolean" });
        }
        updates.voiceModeEnabled = voiceModeEnabled ? "true" : "false";
      }
      
      if (visualSearchEnabled !== undefined) {
        if (typeof visualSearchEnabled !== "boolean") {
          return res.status(400).json({ error: "visualSearchEnabled must be a boolean" });
        }
        updates.visualSearchEnabled = visualSearchEnabled ? "true" : "false";
      }
      
      if (jewelryShowcaseEnabled !== undefined) {
        if (typeof jewelryShowcaseEnabled !== "boolean") {
          return res.status(400).json({ error: "jewelryShowcaseEnabled must be a boolean" });
        }
        updates.jewelryShowcaseEnabled = jewelryShowcaseEnabled ? "true" : "false";
      }
      
      if (supportTicketsEnabled !== undefined) {
        if (typeof supportTicketsEnabled !== "boolean") {
          return res.status(400).json({ error: "supportTicketsEnabled must be a boolean" });
        }
        updates.supportTicketsEnabled = supportTicketsEnabled ? "true" : "false";
      }
      
      if (whatsappEnabled !== undefined) {
        if (typeof whatsappEnabled !== "boolean") {
          return res.status(400).json({ error: "whatsappEnabled must be a boolean" });
        }
        updates.whatsappEnabled = whatsappEnabled ? "true" : "false";
      }
      
      if (instagramEnabled !== undefined) {
        if (typeof instagramEnabled !== "boolean") {
          return res.status(400).json({ error: "instagramEnabled must be a boolean" });
        }
        updates.instagramEnabled = instagramEnabled ? "true" : "false";
      }
      
      if (chroneyEnabled !== undefined) {
        if (typeof chroneyEnabled !== "boolean") {
          return res.status(400).json({ error: "chroneyEnabled must be a boolean" });
        }
        updates.chroneyEnabled = chroneyEnabled ? "true" : "false";
      }
      
      if (systemMode !== undefined) {
        if (systemMode !== "full" && systemMode !== "essential") {
          return res.status(400).json({ error: "systemMode must be 'full' or 'essential'" });
        }
        updates.systemMode = systemMode;
      }
      
      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: "No valid feature settings provided" });
      }
      
      const businessAccount = await storage.updateBusinessAccountFeatures(id, updates);
      const { toBusinessAccountDto } = await import("@shared/dto/businessAccount");
      res.json(toBusinessAccountDto(businessAccount));
    } catch (error: any) {
      if (error.message === "Business account not found") {
        return res.status(404).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: View business user password
  app.get("/api/business-accounts/:id/view-password", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const businessAccountId = req.params.id;
      
      // Find the user for this business account
      const user = await storage.getUserByBusinessAccountId(businessAccountId);
      if (!user) {
        return res.status(404).json({ error: "User not found for this business account" });
      }
      
      res.json({
        username: user.username,
        tempPassword: user.tempPassword,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Reset business user password (auto-generates new password)
  app.post("/api/business-accounts/:id/reset-password", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const businessAccountId = req.params.id;
      
      // Find the user for this business account
      const user = await storage.getUserByBusinessAccountId(businessAccountId);
      if (!user) {
        return res.status(404).json({ error: "User not found for this business account" });
      }
      
      // Generate secure random password (12 characters: uppercase, lowercase, numbers, symbols)
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
      const password = Array.from({ length: 12 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
      
      // Hash the new password
      const passwordHash = await hashPassword(password);
      const tempPasswordExpiry = new Date();
      tempPasswordExpiry.setDate(tempPasswordExpiry.getDate() + 30);
      
      // Update password
      await storage.resetUserPassword(user.id, passwordHash, password, tempPasswordExpiry);
      
      res.json({
        username: user.username,
        tempPassword: password,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Duplicate business account with data
  app.post("/api/business-accounts/:id/duplicate", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const sourceBusinessId = req.params.id;
      const { name, website, adminName, adminEmail, adminPassword, options } = req.body;

      if (!name || !adminEmail || !adminPassword) {
        return res.status(400).json({ error: "Name, admin email, and password are required" });
      }

      // Check if email already exists
      const existingUser = await db.select().from(users).where(eq(users.username, adminEmail.toLowerCase())).limit(1);
      if (existingUser.length > 0) {
        return res.status(400).json({ error: "An account with this email already exists" });
      }

      // Get source business account
      const sourceAccount = await storage.getBusinessAccount(sourceBusinessId);
      if (!sourceAccount) {
        return res.status(404).json({ error: "Source business account not found" });
      }

      // Create new business account with source settings
      const newBusinessId = randomUUID();
      const [newBusiness] = await db.insert(businessAccounts).values({
        id: newBusinessId,
        name: name.trim(),
        website: website?.trim() || '',
        status: 'active',
        productTier: sourceAccount.productTier,
        shopifyEnabled: sourceAccount.shopifyEnabled === 'true' ? 'true' : 'false',
        appointmentsEnabled: sourceAccount.appointmentsEnabled === 'true' ? 'true' : 'false',
        voiceModeEnabled: sourceAccount.voiceModeEnabled === 'true' ? 'true' : 'false',
        visualSearchEnabled: sourceAccount.visualSearchEnabled === 'true' ? 'true' : 'false',
        jewelryShowcaseEnabled: sourceAccount.jewelryShowcaseEnabled === 'true' ? 'true' : 'false',
        supportTicketsEnabled: sourceAccount.supportTicketsEnabled === 'true' ? 'true' : 'false',
        systemMode: sourceAccount.systemMode || 'full',
        vistaImageProvider: sourceAccount.vistaImageProvider || 'openai',
      }).returning();

      // Create admin user
      const hashedPwd = await bcrypt.hash(adminPassword, 10);
      const newUserId = randomUUID();
      const tempPasswordExpiry = new Date();
      tempPasswordExpiry.setDate(tempPasswordExpiry.getDate() + 30);
      await db.insert(users).values({
        id: newUserId,
        username: adminEmail.toLowerCase().trim(),
        passwordHash: hashedPwd,
        role: 'business_user',
        businessAccountId: newBusinessId,
        tempPassword: adminPassword,
        tempPasswordExpiry: tempPasswordExpiry,
      });

      // Copy widget settings if requested
      if (options?.copyWidgetSettings) {
        const sourceWidgetSettings = await db.select().from(widgetSettings).where(eq(widgetSettings.businessAccountId, sourceBusinessId)).limit(1);
        if (sourceWidgetSettings.length > 0) {
          const { id, businessAccountId, ...settingsData } = sourceWidgetSettings[0];
          await db.insert(widgetSettings).values({
            ...settingsData,
            id: randomUUID(),
            businessAccountId: newBusinessId,
          });
        }
      }

      // Copy categories first (needed for product references)
      let categoryIdMap: Record<string, string> = {};
      let productIdMap: Record<string, string> = {};
      if (options?.copyProducts) {
        const sourceCategories = await db.select().from(categories).where(eq(categories.businessAccountId, sourceBusinessId));
        for (const cat of sourceCategories) {
          const newCategoryId = randomUUID();
          categoryIdMap[cat.id] = newCategoryId;
          await db.insert(categories).values({
            ...cat,
            id: newCategoryId,
            businessAccountId: newBusinessId,
          });
        }

        // Copy products (including embeddings for visual search)
        const sourceProducts = await db.select().from(products).where(eq(products.businessAccountId, sourceBusinessId));
        for (const product of sourceProducts) {
          const newProductId = randomUUID();
          productIdMap[product.id] = newProductId;
          const { id, businessAccountId, ...productData } = product;
          await db.insert(products).values({
            ...productData,
            id: newProductId,
            businessAccountId: newBusinessId,
          });

          // Copy product-category relationships
          const sourceProductCategories = await db.select().from(productCategoriesTable).where(eq(productCategoriesTable.productId, id));
          for (const pc of sourceProductCategories) {
            const newCategoryId = categoryIdMap[pc.categoryId];
            if (newCategoryId) {
              await db.insert(productCategoriesTable).values({
                productId: newProductId,
                categoryId: newCategoryId,
              });
            }
          }
        }

        // Copy product jewelry embeddings (cropped images, CLIP embeddings, attributes for visual search)
        const sourceEmbeddings = await db.select().from(productJewelryEmbeddings).where(eq(productJewelryEmbeddings.businessAccountId, sourceBusinessId));
        let embeddingsCopied = 0;
        for (const embedding of sourceEmbeddings) {
          const newProductId = productIdMap[embedding.productId];
          if (newProductId) {
            const { id, productId, businessAccountId, ...embeddingData } = embedding;
            await db.insert(productJewelryEmbeddings).values({
              ...embeddingData,
              id: randomUUID(),
              productId: newProductId,
              businessAccountId: newBusinessId,
            });
            embeddingsCopied++;
          }
        }
        if (embeddingsCopied > 0) {
          console.log(`[Duplicate Account] Copied ${embeddingsCopied} jewelry embeddings for visual search`);
        }
      }

      // Copy FAQs if requested
      if (options?.copyFaqs) {
        const sourceFaqs = await db.select().from(faqs).where(eq(faqs.businessAccountId, sourceBusinessId));
        for (const faq of sourceFaqs) {
          const { id, businessAccountId, ...faqData } = faq;
          await db.insert(faqs).values({
            ...faqData,
            id: randomUUID(),
            businessAccountId: newBusinessId,
          });
        }
      }

      // Copy training documents if requested
      if (options?.copyTrainingDocuments) {
        const sourceDocuments = await db.select().from(trainingDocuments).where(eq(trainingDocuments.businessAccountId, sourceBusinessId));
        for (const doc of sourceDocuments) {
          const { id, businessAccountId, ...docData } = doc;
          await db.insert(trainingDocuments).values({
            ...docData,
            id: randomUUID(),
            businessAccountId: newBusinessId,
          });
        }
      }

      // Copy conversation journeys if requested
      if (options?.copyConversationJourneys) {
        const sourceJourneys = await db.select().from(conversationJourneys).where(eq(conversationJourneys.businessAccountId, sourceBusinessId));
        for (const journey of sourceJourneys) {
          const oldJourneyId = journey.id;
          const newJourneyId = randomUUID();
          const { id, businessAccountId, ...journeyData } = journey;
          await db.insert(conversationJourneys).values({
            ...journeyData,
            id: newJourneyId,
            businessAccountId: newBusinessId,
          });

          // Also copy journey steps for this journey
          const sourceSteps = await db.select().from(journeySteps).where(eq(journeySteps.journeyId, oldJourneyId));
          for (const step of sourceSteps) {
            const { id: stepId, journeyId, ...stepData } = step;
            await db.insert(journeySteps).values({
              ...stepData,
              id: randomUUID(),
              journeyId: newJourneyId,
            });
          }
        }
      }

      // Copy schedule templates if requested
      if (options?.copyScheduleTemplates) {
        const sourceTemplates = await db.select().from(scheduleTemplates).where(eq(scheduleTemplates.businessAccountId, sourceBusinessId));
        for (const template of sourceTemplates) {
          const { id, businessAccountId, ...templateData } = template;
          await db.insert(scheduleTemplates).values({
            ...templateData,
            id: randomUUID(),
            businessAccountId: newBusinessId,
          });
        }
      }

      console.log(`[SuperAdmin] Duplicated business account ${sourceBusinessId} -> ${newBusinessId}`);

      const { toBusinessAccountDto } = await import("@shared/dto/businessAccount");
      res.json({
        businessAccount: toBusinessAccountDto(newBusiness),
        credentials: {
          username: adminEmail.toLowerCase().trim(),
          tempPassword: adminPassword,
        },
      });
    } catch (error: any) {
      console.error('[SuperAdmin] Error duplicating business account:', error);
      res.status(500).json({ error: error.message || "Failed to duplicate account" });
    }
  });

  // SuperAdmin: Update API settings (OpenAI API key and currency) for a business account
  app.patch("/api/business-accounts/:id/api-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { openaiApiKey, currency } = req.body;
      
      // Verify business account exists
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      // Update OpenAI API key if provided
      if (openaiApiKey !== undefined) {
        if (openaiApiKey && typeof openaiApiKey !== 'string') {
          return res.status(400).json({ error: "OpenAI API key must be a string" });
        }
        await storage.updateBusinessAccountOpenAIKey(id, openaiApiKey || null);
      }
      
      // Update currency in widget settings if provided
      if (currency !== undefined) {
        if (typeof currency !== 'string') {
          return res.status(400).json({ error: "Currency must be a string" });
        }
        // Validate currency format (3-letter ISO code)
        if (currency && !/^[A-Z]{3}$/.test(currency)) {
          return res.status(400).json({ error: "Currency must be a valid 3-letter ISO code (e.g., USD, EUR)" });
        }
        await storage.upsertWidgetSettings(id, { currency });
      }
      
      // Fetch updated data
      const updated = await storage.getBusinessAccount(id);
      const widgetSettings = await storage.getWidgetSettings(id);
      
      // Return masked API keys for security
      res.json({
        businessAccountId: updated!.id,
        businessName: updated!.name,
        openaiApiKey: updated!.openaiApiKey ? `sk-...${updated!.openaiApiKey.slice(-4)}` : null,
        hasOpenAIKey: !!updated!.openaiApiKey,
        currency: widgetSettings?.currency || "USD",
      });
    } catch (error: any) {
      console.error('[SuperAdmin API Settings] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get API settings for a business account
  app.get("/api/business-accounts/:id/api-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      const widgetSettings = await storage.getWidgetSettings(id);
      
      // Return masked API keys for security
      res.json({
        businessAccountId: businessAccount.id,
        businessName: businessAccount.name,
        openaiApiKey: businessAccount.openaiApiKey ? `sk-...${businessAccount.openaiApiKey.slice(-4)}` : null,
        hasOpenAIKey: !!businessAccount.openaiApiKey,
        currency: widgetSettings?.currency || "USD",
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // DEPRECATED: Jina CLIP removed - now using Vision Warehouse only
  app.post("/api/business-accounts/:id/test-jina-key", requireAuth, requireRole("super_admin"), async (req, res) => {
    res.status(410).json({ error: "Jina CLIP has been deprecated. Please use Vision Warehouse for visual search." });
  });

  // SuperAdmin: Get Vista Studio settings for a business account
  app.get("/api/business-accounts/:id/vista-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      res.json({
        provider: account.vistaImageProvider || 'openai',
        hasGoogleApiKey: !!account.googleNanoBananaApiKey,
        hasOpenaiApiKey: !!account.openaiApiKey,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vista Settings] Error getting settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update Vista Studio settings for a business account
  app.put("/api/business-accounts/:id/vista-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { provider, googleApiKey } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (provider && !['openai', 'google'].includes(provider)) {
        return res.status(400).json({ error: "Invalid provider. Must be 'openai' or 'google'" });
      }

      const updateData: any = {};
      
      if (provider) {
        updateData.vistaImageProvider = provider;
      }

      if (googleApiKey !== undefined) {
        if (googleApiKey === null || googleApiKey === '') {
          updateData.googleNanoBananaApiKey = null;
        } else {
          const { encrypt } = await import('./services/encryptionService');
          updateData.googleNanoBananaApiKey = encrypt(googleApiKey);
        }
      }

      if (Object.keys(updateData).length > 0) {
        await db.update(businessAccounts)
          .set(updateData)
          .where(eq(businessAccounts.id, id));
      }

      const updatedAccount = await storage.getBusinessAccount(id);
      res.json({
        provider: updatedAccount?.vistaImageProvider || 'openai',
        hasGoogleApiKey: !!updatedAccount?.googleNanoBananaApiKey,
        hasOpenaiApiKey: !!updatedAccount?.openaiApiKey,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vista Settings] Error updating settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Test Google API key for a business account
  app.post("/api/business-accounts/:id/test-google-key", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { apiKey } = req.body;
      
      if (!apiKey) {
        return res.status(400).json({ error: "API key is required" });
      }

      const { GoogleGenAI } = await import('@google/genai');
      const client = new GoogleGenAI({ apiKey });
      
      await client.models.list();
      
      res.json({ success: true, message: "API key is valid" });
    } catch (error: any) {
      console.error('[SuperAdmin Vista Settings] Google API key test failed:', error);
      res.status(400).json({ 
        success: false, 
        error: "Invalid API key or connection failed. Please check your Google AI API key."
      });
    }
  });

  // SuperAdmin: Get Vision Warehouse settings for a business account
  app.get("/api/business-accounts/:id/vision-warehouse-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const widgetSettings = await storage.getWidgetSettings(id);

      res.json({
        projectNumber: account.googleVisionWarehouseProjectNumber || '',
        corpusId: account.googleVisionWarehouseCorpusId || widgetSettings?.googleVisionWarehouseCorpusId || '',
        indexId: account.googleVisionWarehouseIndexId || widgetSettings?.googleVisionWarehouseIndexId || '',
        endpointId: account.googleVisionWarehouseEndpointId || widgetSettings?.googleVisionWarehouseEndpointId || '',
        hasCredentials: !!account.googleVisionWarehouseCredentials,
        visualSearchModel: account.visualSearchModel || 'google_vision_warehouse',
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error getting settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update visual search model for a business account
  app.put("/api/business-accounts/:id/visual-search-model", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { model } = req.body;

      if (!['google_vision_warehouse', 'google_product_search'].includes(model)) {
        return res.status(400).json({ error: "Invalid visual search model" });
      }

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      await db.update(businessAccounts)
        .set({ visualSearchModel: model })
        .where(eq(businessAccounts.id, id));

      res.json({ success: true, model });
    } catch (error: any) {
      console.error('[SuperAdmin Visual Search Model] Error updating:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update Vision Warehouse settings for a business account
  app.put("/api/business-accounts/:id/vision-warehouse-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { projectNumber, corpusId, indexId, endpointId } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Update business account with Vision Warehouse configuration
      // Also set visualSearchModel to 'google_vision_warehouse' when corpus ID is provided
      const updateData: any = {
        googleVisionWarehouseProjectNumber: projectNumber?.trim() || null,
        googleVisionWarehouseCorpusId: corpusId?.trim() || null,
        googleVisionWarehouseIndexId: indexId?.trim() || null,
        googleVisionWarehouseEndpointId: endpointId?.trim() || null,
      };
      
      // Automatically set visual search model to google_vision_warehouse when corpus ID is configured
      if (corpusId?.trim()) {
        updateData.visualSearchModel = 'google_vision_warehouse';
      }
      
      await db.update(businessAccounts)
        .set(updateData)
        .where(eq(businessAccounts.id, id));

      // Also update widget settings for backwards compatibility
      const widgetSettingsData: any = {
        googleVisionWarehouseCorpusId: corpusId?.trim() || null,
        googleVisionWarehouseIndexId: indexId?.trim() || null,
        googleVisionWarehouseEndpointId: endpointId?.trim() || null,
        googleVisionWarehouseProjectNumber: projectNumber?.trim() || null,
      };
      
      if (corpusId?.trim()) {
        widgetSettingsData.visualSearchModel = 'google_vision_warehouse';
      }
      
      await storage.upsertWidgetSettings(id, widgetSettingsData);

      const updatedAccount = await storage.getBusinessAccount(id);
      res.json({
        projectNumber: updatedAccount?.googleVisionWarehouseProjectNumber || '',
        corpusId: updatedAccount?.googleVisionWarehouseCorpusId || '',
        indexId: updatedAccount?.googleVisionWarehouseIndexId || '',
        endpointId: updatedAccount?.googleVisionWarehouseEndpointId || '',
        hasCredentials: !!updatedAccount?.googleVisionWarehouseCredentials,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error updating settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Save Vision Warehouse credentials for a business account
  app.post("/api/business-accounts/:id/vision-warehouse-credentials", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { credentials } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (!credentials) {
        return res.status(400).json({ error: "Credentials are required" });
      }

      // Validate JSON structure
      let parsedCredentials;
      try {
        parsedCredentials = typeof credentials === 'string' ? JSON.parse(credentials) : credentials;
      } catch (e) {
        return res.status(400).json({ error: "Invalid JSON format for credentials" });
      }

      // Check for required fields
      if (!parsedCredentials.project_id || !parsedCredentials.private_key || !parsedCredentials.client_email) {
        return res.status(400).json({ error: "Credentials must include project_id, private_key, and client_email" });
      }

      // Encrypt the credentials
      const { encrypt } = await import('./services/encryptionService');
      const encryptedCredentials = encrypt(JSON.stringify(parsedCredentials));

      // Save to database
      await db.update(businessAccounts)
        .set({ googleVisionWarehouseCredentials: encryptedCredentials })
        .where(eq(businessAccounts.id, id));

      res.json({ 
        success: true, 
        projectId: parsedCredentials.project_id,
        message: 'Credentials saved successfully'
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error saving credentials:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Test Vision Warehouse credentials for a business account
  app.post("/api/business-accounts/:id/test-vision-warehouse-credentials", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { credentials } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      let encryptedCredentials;
      if (credentials) {
        // Validate and encrypt for testing
        let parsedCredentials;
        try {
          parsedCredentials = typeof credentials === 'string' ? JSON.parse(credentials) : credentials;
        } catch (e) {
          return res.status(400).json({ error: "Invalid JSON format for credentials" });
        }

        const { encrypt } = await import('./services/encryptionService');
        encryptedCredentials = encrypt(JSON.stringify(parsedCredentials));
      } else {
        // Use saved credentials
        encryptedCredentials = account.googleVisionWarehouseCredentials;
        
        if (!encryptedCredentials) {
          return res.status(400).json({ error: "No credentials configured" });
        }
      }

      // Test the credentials
      const result = await visionWarehouseService.testCredentials(encryptedCredentials);
      
      if (result.valid) {
        res.json({ 
          success: true, 
          projectId: result.projectId,
          message: 'Credentials are valid'
        });
      } else {
        res.status(400).json({ 
          error: result.error || 'Credentials validation failed'
        });
      }
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error testing credentials:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get Vision Warehouse endpoint status for a business account
  app.get("/api/business-accounts/:id/vision-warehouse-endpoint-status", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const endpointId = account.googleVisionWarehouseEndpointId;
      const encryptedCredentials = account.googleVisionWarehouseCredentials;
      const projectNumber = account.googleVisionWarehouseProjectNumber;

      if (!endpointId || !encryptedCredentials || !projectNumber) {
        return res.json({ state: 'NOT_CONFIGURED', isDeployed: false, deployedIndexes: [] });
      }

      try {
        const status = await visionWarehouseService.getIndexEndpointStatus(
          encryptedCredentials,
          endpointId,
          projectNumber
        );
        
        // Note: For shared endpoints (same endpoint used by multiple accounts),
        // status may show not deployed even if another account's index is deployed.
        // Clicking "Deploy Index" will verify the true state.
        
        res.json(status);
      } catch (error: any) {
        console.error('[SuperAdmin Vision Warehouse] Error getting endpoint status:', error);
        res.json({ state: 'ERROR', isDeployed: false, deployedIndexes: [], error: error.message });
      }
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error getting endpoint status:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Deploy Vision Warehouse index for a business account
  app.post("/api/business-accounts/:id/vision-warehouse-deploy-index", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const endpointId = account.googleVisionWarehouseEndpointId;
      const corpusId = account.googleVisionWarehouseCorpusId;
      const indexId = account.googleVisionWarehouseIndexId;
      const encryptedCredentials = account.googleVisionWarehouseCredentials;
      const projectNumber = account.googleVisionWarehouseProjectNumber;

      if (!endpointId || !corpusId || !indexId || !encryptedCredentials || !projectNumber) {
        return res.status(400).json({ error: "Vision Warehouse not fully configured. Need endpoint ID, corpus ID, index ID, project number, and credentials." });
      }

      const result = await visionWarehouseService.deployIndex(
        encryptedCredentials,
        endpointId,
        corpusId,
        indexId,
        projectNumber
      );
      
      res.json({ 
        success: true, 
        operationName: result.operationName,
        message: 'Index deployment started. This may take 5-15 minutes.'
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error deploying index:', error);
      
      // Check if the error indicates the index is already deployed
      if (error.message && error.message.includes('INDEX_ENDPOINT_ALREADY_DEPLOYED')) {
        // This is actually a success case - the index is already deployed
        res.json({ 
          success: true, 
          alreadyDeployed: true,
          message: 'Index is already deployed and serving. Visual search is active.'
        });
      } else {
        res.status(500).json({ error: error.message });
      }
    }
  });

  // SuperAdmin: Undeploy Vision Warehouse index for a business account
  app.post("/api/business-accounts/:id/vision-warehouse-undeploy-index", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const endpointId = account.googleVisionWarehouseEndpointId;
      const encryptedCredentials = account.googleVisionWarehouseCredentials;
      const projectNumber = account.googleVisionWarehouseProjectNumber;

      if (!endpointId || !encryptedCredentials || !projectNumber) {
        return res.status(400).json({ error: "Vision Warehouse endpoint not configured" });
      }

      await visionWarehouseService.undeployIndex(
        encryptedCredentials,
        endpointId,
        projectNumber
      );
      
      res.json({ 
        success: true, 
        message: 'Index undeploy started. Serving costs will stop once complete.'
      });
    } catch (error: any) {
      console.error('[SuperAdmin Vision Warehouse] Error undeploying index:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get Product Search settings for a business account
  app.get("/api/business-accounts/:id/product-search-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      res.json({
        projectId: account.googleProductSearchProjectId || '',
        location: account.googleProductSearchLocation || 'us-east1',
        productSetId: account.googleProductSearchProductSetId || '',
        hasCredentials: !!account.googleProductSearchCredentials,
        syncPhase: account.productSearchSyncPhase || 'idle',
        syncProgress: Number(account.productSearchSyncProgress) || 0,
        syncTotal: Number(account.productSearchSyncTotal) || 0,
        syncError: account.productSearchSyncError || null,
        lastSyncedAt: account.productSearchLastSyncedAt || null,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Product Search] Error getting settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update Product Search settings for a business account
  app.put("/api/business-accounts/:id/product-search-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { projectId, location, productSetId } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const updateData: any = {
        googleProductSearchProjectId: projectId?.trim() || null,
        googleProductSearchLocation: location?.trim() || 'us-east1',
        googleProductSearchProductSetId: productSetId?.trim() || null,
      };
      
      if (productSetId?.trim()) {
        updateData.visualSearchModel = 'google_product_search';
      }
      
      await db.update(businessAccounts)
        .set(updateData)
        .where(eq(businessAccounts.id, id));

      const updatedAccount = await storage.getBusinessAccount(id);
      res.json({
        projectId: updatedAccount?.googleProductSearchProjectId || '',
        location: updatedAccount?.googleProductSearchLocation || 'us-east1',
        productSetId: updatedAccount?.googleProductSearchProductSetId || '',
        hasCredentials: !!updatedAccount?.googleProductSearchCredentials,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Product Search] Error updating settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Save Product Search credentials for a business account
  app.post("/api/business-accounts/:id/product-search-credentials", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { credentials } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (!credentials) {
        return res.status(400).json({ error: "Credentials are required" });
      }

      let parsedCredentials;
      try {
        parsedCredentials = typeof credentials === 'string' ? JSON.parse(credentials) : credentials;
      } catch (e) {
        return res.status(400).json({ error: "Invalid JSON format for credentials" });
      }

      if (!parsedCredentials.project_id || !parsedCredentials.private_key || !parsedCredentials.client_email) {
        return res.status(400).json({ error: "Credentials must include project_id, private_key, and client_email" });
      }

      const { encrypt } = await import('./services/encryptionService');
      const encryptedCredentials = encrypt(JSON.stringify(parsedCredentials));

      await db.update(businessAccounts)
        .set({ 
          googleProductSearchCredentials: encryptedCredentials,
          googleProductSearchProjectId: parsedCredentials.project_id,
        })
        .where(eq(businessAccounts.id, id));

      res.json({ 
        success: true, 
        projectId: parsedCredentials.project_id,
        message: 'Credentials saved successfully'
      });
    } catch (error: any) {
      console.error('[SuperAdmin Product Search] Error saving credentials:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Test Product Search credentials for a business account
  app.post("/api/business-accounts/:id/test-product-search-credentials", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { credentials } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      let encryptedCredentials;
      let projectId = account.googleProductSearchProjectId;
      
      if (credentials) {
        let parsedCredentials;
        try {
          parsedCredentials = typeof credentials === 'string' ? JSON.parse(credentials) : credentials;
        } catch (e) {
          return res.status(400).json({ error: "Invalid JSON format for credentials" });
        }

        const { encrypt } = await import('./services/encryptionService');
        encryptedCredentials = encrypt(JSON.stringify(parsedCredentials));
        projectId = parsedCredentials.project_id;
      } else {
        encryptedCredentials = account.googleProductSearchCredentials;
        
        if (!encryptedCredentials) {
          return res.status(400).json({ error: "No credentials configured" });
        }
      }

      const { productSearchService } = await import('./services/productSearchService');
      const result = await productSearchService.testConnection(
        {
          projectId: projectId || '',
          location: account.googleProductSearchLocation || 'us-east1',
          productSetId: account.googleProductSearchProductSetId || '',
        },
        encryptedCredentials
      );
      
      if (result.success) {
        res.json({ 
          success: true, 
          message: result.message,
          productSetExists: result.productSetExists,
        });
      } else {
        res.status(400).json({ 
          error: result.message || 'Credentials validation failed'
        });
      }
    } catch (error: any) {
      console.error('[SuperAdmin Product Search] Error testing credentials:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Create Product Set for a business account
  app.post("/api/business-accounts/:id/product-search-create-product-set", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { productSetId, displayName } = req.body;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (!account.googleProductSearchCredentials) {
        return res.status(400).json({ error: "Credentials not configured" });
      }

      if (!account.googleProductSearchProjectId) {
        return res.status(400).json({ error: "Project ID not configured" });
      }

      const { productSearchService } = await import('./services/productSearchService');
      const result = await productSearchService.createProductSet(
        account.googleProductSearchProjectId,
        account.googleProductSearchLocation || 'us-east1',
        productSetId || `ps-${id.substring(0, 8)}`,
        displayName || account.name,
        account.googleProductSearchCredentials
      );
      
      if (result.success) {
        const newProductSetId = result.name?.split('/').pop() || productSetId;
        
        await db.update(businessAccounts)
          .set({ googleProductSearchProductSetId: newProductSetId })
          .where(eq(businessAccounts.id, id));

        res.json({ 
          success: true, 
          productSetId: newProductSetId,
          name: result.name,
        });
      } else {
        res.status(400).json({ error: result.error });
      }
    } catch (error: any) {
      console.error('[SuperAdmin Product Search] Error creating product set:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Sync products to Product Search
  app.post("/api/business-accounts/:id/product-search-sync", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;

      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (!account.googleProductSearchCredentials) {
        return res.status(400).json({ error: "Credentials not configured" });
      }

      if (!account.googleProductSearchProjectId || !account.googleProductSearchProductSetId) {
        return res.status(400).json({ error: "Product Search not fully configured" });
      }

      const allProducts = await db
        .select()
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl)
          )
        );

      await db.update(businessAccounts)
        .set({
          productSearchSyncPhase: 'syncing',
          productSearchSyncProgress: '0',
          productSearchSyncTotal: String(allProducts.length),
          productSearchSyncError: null,
        })
        .where(eq(businessAccounts.id, id));

      res.json({ 
        success: true, 
        message: `Starting sync of ${allProducts.length} products`,
        total: allProducts.length,
      });

      const { productSearchService } = await import('./services/productSearchService');
      
      let successCount = 0;
      let errorCount = 0;
      
      for (let i = 0; i < allProducts.length; i++) {
        const product = allProducts[i];
        
        try {
          const sanitizedProductId = product.id.replace(/-/g, '').substring(0, 32);
          
          const createResult = await productSearchService.createProduct(
            account.googleProductSearchProjectId!,
            account.googleProductSearchLocation || 'us-east1',
            sanitizedProductId,
            product.name,
            product.description || '',
            'general',
            [
              { key: 'sku', value: product.id },
              { key: 'source', value: product.source || 'manual' },
            ],
            account.googleProductSearchCredentials!
          );

          if (createResult.success) {
            await productSearchService.addProductToProductSet(
              account.googleProductSearchProjectId!,
              account.googleProductSearchLocation || 'us-east1',
              account.googleProductSearchProductSetId!,
              sanitizedProductId,
              account.googleProductSearchCredentials!
            );

            if (product.imageUrl) {
              const refImageId = `ref-${sanitizedProductId}`;
              await productSearchService.createReferenceImage(
                account.googleProductSearchProjectId!,
                account.googleProductSearchLocation || 'us-east1',
                sanitizedProductId,
                refImageId,
                product.imageUrl,
                account.googleProductSearchCredentials!
              );
            }

            await db.update(products)
              .set({
                productSearchProductId: createResult.name,
                productSearchSyncedAt: new Date(),
              })
              .where(eq(products.id, product.id));

            successCount++;
          } else {
            console.error(`[ProductSearch Sync] Failed to create product ${product.id}:`, createResult.error);
            errorCount++;
          }
        } catch (error: any) {
          console.error(`[ProductSearch Sync] Error syncing product ${product.id}:`, error.message);
          errorCount++;
        }

        await db.update(businessAccounts)
          .set({ productSearchSyncProgress: String(i + 1) })
          .where(eq(businessAccounts.id, id));
      }

      await db.update(businessAccounts)
        .set({
          productSearchSyncPhase: errorCount > 0 && successCount === 0 ? 'failed' : 'completed',
          productSearchSyncError: errorCount > 0 ? `${errorCount} products failed to sync` : null,
          productSearchLastSyncedAt: new Date(),
        })
        .where(eq(businessAccounts.id, id));

      console.log(`[ProductSearch Sync] Completed for ${account.name}: ${successCount} success, ${errorCount} failed`);
    } catch (error: any) {
      console.error('[ProductSearch Sync] Error:', error);
      
      await db.update(businessAccounts)
        .set({
          productSearchSyncPhase: 'failed',
          productSearchSyncError: error.message,
        })
        .where(eq(businessAccounts.id, req.params.id));
    }
  });

  // SuperAdmin: Get Product Search sync status
  app.get("/api/business-accounts/:id/product-search-sync-status", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const account = await storage.getBusinessAccount(id);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const totalProducts = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl)
          )
        );

      const syncedProducts = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.productSearchProductId)
          )
        );

      res.json({
        totalProducts: totalProducts[0]?.count || 0,
        syncedProducts: syncedProducts[0]?.count || 0,
        syncPhase: account.productSearchSyncPhase || 'idle',
        syncProgress: Number(account.productSearchSyncProgress) || 0,
        syncTotal: Number(account.productSearchSyncTotal) || 0,
        syncError: account.productSearchSyncError || null,
        lastSyncedAt: account.productSearchLastSyncedAt || null,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Product Search] Error getting sync status:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get embedding stats for a business account
  app.get("/api/business-accounts/:id/embedding-stats", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      const productsWithImages = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl)
          )
        );
      
      const productsWithEmbeddings = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl),
            isNotNull(products.imageEmbedding)
          )
        );
      
      const productsWithFullEmbeddings = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl),
            isNotNull(products.fullImageEmbedding)
          )
        );
      
      // Count products with attributes (in productJewelryEmbeddings table)
      const productsWithAttributes = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(productJewelryEmbeddings)
        .where(
          and(
            eq(productJewelryEmbeddings.businessAccountId, id),
            isNotNull(productJewelryEmbeddings.attributes),
            isNotNull(productJewelryEmbeddings.croppedImageUrl)
          )
        );

      const jewelryEmbeddingsCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(productJewelryEmbeddings)
        .where(
          and(
            eq(productJewelryEmbeddings.businessAccountId, id),
            isNotNull(productJewelryEmbeddings.croppedImageUrl)
          )
        );
      
      const totalWithImages = productsWithImages[0]?.count || 0;
      const totalWithEmbeddings = jewelryEmbeddingsCount[0]?.count || 0;
      const totalWithFullEmbeddings = productsWithFullEmbeddings[0]?.count || 0;
      const totalWithAttributes = productsWithAttributes[0]?.count || 0;
      const needsEmbedding = totalWithImages - totalWithFullEmbeddings;
      const needsAttributes = totalWithEmbeddings - totalWithAttributes;
      
      res.json({
        totalWithImages,
        totalWithEmbeddings,
        totalWithFullEmbeddings,
        totalWithAttributes,
        needsEmbedding,
        needsAttributes,
      });
    } catch (error: any) {
      console.error('[SuperAdmin] Embedding stats error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Generate embeddings for products missing them
  app.post("/api/business-accounts/:id/generate-embeddings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      if (!businessAccount.jinaApiKey) {
        return res.status(400).json({ error: "No Jina API key configured. Please add a Jina API key first." });
      }
      
      const { productImageEmbeddingService } = await import("./services/productImageEmbeddingService");
      
      console.log(`[SuperAdmin] Starting embedding generation for business: ${businessAccount.name}`);
      
      const result = await productImageEmbeddingService.embedMissingProducts(id);
      
      console.log(`[SuperAdmin] Embedding generation complete: ${result.processed} processed, ${result.failed} failed`);
      
      res.json({
        success: true,
        message: `Generated embeddings for ${result.processed} products`,
        processed: result.processed,
        failed: result.failed,
        skipped: result.skipped,
      });
    } catch (error: any) {
      console.error('[SuperAdmin] Embedding generation error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Generate structured attributes for products missing them
  app.post("/api/business-accounts/:id/generate-attributes", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      if (!businessAccount.openaiApiKey) {
        return res.status(400).json({ error: "No OpenAI API key configured. Please add an OpenAI API key first." });
      }
      
      console.log(`[SuperAdmin] Starting attribute generation for business: ${businessAccount.name}`);
      
      // Find products with embeddings but without attributes
      const productsNeedingAttributes = await db
        .select({
          id: productJewelryEmbeddings.id,
          productId: productJewelryEmbeddings.productId,
          croppedImageUrl: productJewelryEmbeddings.croppedImageUrl,
          jewelryType: productJewelryEmbeddings.jewelryType,
        })
        .from(productJewelryEmbeddings)
        .where(
          and(
            eq(productJewelryEmbeddings.businessAccountId, id),
            isNotNull(productJewelryEmbeddings.croppedImageUrl),
            sql`${productJewelryEmbeddings.attributes} IS NULL`
          )
        )
        .limit(50); // Process in batches of 50
      
      if (productsNeedingAttributes.length === 0) {
        return res.json({
          success: true,
          message: "All products already have attributes",
          processed: 0,
          failed: 0,
          remaining: 0,
        });
      }
      
      console.log(`[SuperAdmin] Found ${productsNeedingAttributes.length} products needing attributes`);
      
      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      
      let processed = 0;
      let failed = 0;
      
      // Process each product
      for (const item of productsNeedingAttributes) {
        try {
          if (!item.croppedImageUrl) {
            failed++;
            continue;
          }
          
          // Use extractAttributesFromCroppedImage - designed for already-cropped jewelry images
          // This is more reliable than detectJewelry() which expects full images with bounding boxes
          const result = await jewelryDetectionService.extractAttributesFromCroppedImage(item.croppedImageUrl, id);
          
          if (result.success && result.attributes) {
            // Update the productJewelryEmbeddings record with attributes
            await db
              .update(productJewelryEmbeddings)
              .set({
                attributes: result.attributes,
                description: result.description || null,
                updatedAt: new Date(),
              })
              .where(eq(productJewelryEmbeddings.id, item.id));
            
            processed++;
            console.log(`[SuperAdmin] Generated attributes for product ${item.productId}: ${result.type || item.jewelryType}`);
          } else {
            failed++;
            console.log(`[SuperAdmin] Failed to extract attributes for product ${item.productId}: ${result.error || 'No attributes returned'}`);
          }
        } catch (itemError: any) {
          failed++;
          console.error(`[SuperAdmin] Error processing ${item.productId}:`, itemError.message);
        }
      }
      
      // Count remaining products that need attributes
      const remainingCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(productJewelryEmbeddings)
        .where(
          and(
            eq(productJewelryEmbeddings.businessAccountId, id),
            isNotNull(productJewelryEmbeddings.croppedImageUrl),
            sql`${productJewelryEmbeddings.attributes} IS NULL`
          )
        );
      
      const remaining = remainingCount[0]?.count || 0;
      
      console.log(`[SuperAdmin] Attribute generation complete: ${processed} processed, ${failed} failed, ${remaining} remaining`);
      
      res.json({
        success: true,
        message: `Generated attributes for ${processed} products`,
        processed,
        failed,
        remaining,
      });
    } catch (error: any) {
      console.error('[SuperAdmin] Attribute generation error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get jewelry detection stats for a business account
  app.get("/api/business-accounts/:id/jewelry-detection-stats", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      const productsWithImages = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl)
          )
        );
      
      const productsWithCroppedImages = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(products)
        .where(
          and(
            eq(products.businessAccountId, id),
            isNotNull(products.imageUrl),
            isNotNull(products.croppedJewelryUrl)
          )
        );
      
      // Count products that have multi-item embeddings (more than 1 embedding per product)
      // First get products with their embedding counts
      const productsWithMultipleEmbeddings = await db
        .select({ 
          productId: productJewelryEmbeddings.productId,
          count: sql<number>`count(*)::int`
        })
        .from(productJewelryEmbeddings)
        .where(eq(productJewelryEmbeddings.businessAccountId, id))
        .groupBy(productJewelryEmbeddings.productId);
      
      // Filter to only products with more than 1 embedding
      const multiItemProducts = productsWithMultipleEmbeddings.filter(p => p.count > 1);
      const productsWithMultiItemEmbeddingsCount = multiItemProducts.length;
      
      // Total extra embeddings beyond the primary (sum of (count - 1) for multi-item products)
      const totalMultiItemEmbeddingsCount = multiItemProducts.reduce((sum, p) => sum + (p.count - 1), 0);
      
      // Count products that have any embeddings at all
      const productsWithAnyEmbeddings = productsWithMultipleEmbeddings.length;
      
      const totalWithImages = productsWithImages[0]?.count || 0;
      const totalWithCroppedImages = productsWithCroppedImages[0]?.count || 0;
      const needsJewelryDetection = totalWithImages - totalWithCroppedImages;
      
      // Products with cropped images but no embeddings at all need reprocessing
      const needsMultiItemReprocess = totalWithCroppedImages - productsWithAnyEmbeddings;
      
      res.json({
        totalWithImages,
        totalWithCroppedImages,
        needsJewelryDetection,
        totalMultiItemEmbeddings: totalMultiItemEmbeddingsCount,
        productsWithMultiItemEmbeddings: productsWithMultiItemEmbeddingsCount,
        needsMultiItemReprocess: needsMultiItemReprocess > 0 ? needsMultiItemReprocess : 0,
      });
    } catch (error: any) {
      console.error('[SuperAdmin] Jewelry detection stats error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Reprocess products with jewelry detection and cropping
  app.post("/api/business-accounts/:id/jewelry-detection-process", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { reprocessAll } = req.body;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      if (!businessAccount.jinaApiKey) {
        return res.status(400).json({ error: "No Jina API key configured. Please add a Jina API key first." });
      }
      
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(id);
      if (!openaiApiKey) {
        return res.status(400).json({ error: "No OpenAI API key configured. Please add an OpenAI API key first for jewelry detection." });
      }
      
      const { productImageEmbeddingService } = await import("./services/productImageEmbeddingService");
      
      // When reprocessAll is true, clear ALL existing embeddings first for a fresh start
      if (reprocessAll) {
        console.log(`[SuperAdmin] Clearing all embeddings for business: ${businessAccount.name}`);
        
        // Clear productJewelryEmbeddings table entries
        await db.delete(productJewelryEmbeddings).where(eq(productJewelryEmbeddings.businessAccountId, id));
        
        // Null out all product embedding columns including imageHash
        await db.update(products)
          .set({ 
            imageEmbedding: null, 
            fullImageEmbedding: null, 
            imageHash: null, // Clear pHash for regeneration
            croppedJewelryUrl: null,
            detectedJewelryType: null,
            visualDescription: null
          })
          .where(eq(products.businessAccountId, id));
        
        console.log(`[SuperAdmin] Cleared all embeddings for business: ${businessAccount.name}`);
      }
      
      // Count total products for tracking
      const totalProducts = await db.select({ count: sql<number>`count(*)` })
        .from(products)
        .where(and(
          eq(products.businessAccountId, id),
          isNotNull(products.imageUrl)
        ));
      
      // Track the active processing job
      activeProcessingJobs.set(id, {
        startedAt: new Date(),
        totalProducts: totalProducts[0]?.count || 0,
        type: 'jewelry-detection'
      });
      
      console.log(`[SuperAdmin] Starting jewelry detection processing for business: ${businessAccount.name}`);
      
      // Use forceReprocess=true when we've cleared embeddings, otherwise use incremental processing
      const result = await productImageEmbeddingService.reprocessWithJewelryDetection(id, reprocessAll || false);
      
      // Clear the tracking when done
      activeProcessingJobs.delete(id);
      
      console.log(`[SuperAdmin] Jewelry detection complete: ${result.processed} processed, ${result.failed} failed`);
      
      if (result.stoppedEarly && result.error) {
        return res.status(400).json({
          success: false,
          error: result.error,
          message: `Processing stopped: ${result.error}`,
          processed: result.processed,
          failed: result.failed,
          skipped: result.skipped,
          stoppedEarly: true,
        });
      }
      
      res.json({
        success: true,
        message: `Processed ${result.processed} products with jewelry detection`,
        processed: result.processed,
        failed: result.failed,
        skipped: result.skipped,
      });
    } catch (error: any) {
      // Clear the tracking on error too
      const { id } = req.params;
      activeProcessingJobs.delete(id);
      console.error('[SuperAdmin] Jewelry detection processing error:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Check if processing is currently active
  app.get("/api/business-accounts/:id/processing-status", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const job = activeProcessingJobs.get(id);
      
      if (job) {
        const elapsedMs = Date.now() - job.startedAt.getTime();
        res.json({
          isProcessing: true,
          type: job.type,
          startedAt: job.startedAt.toISOString(),
          totalProducts: job.totalProducts,
          elapsedSeconds: Math.floor(elapsedMs / 1000)
        });
      } else {
        res.json({ isProcessing: false });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Cancel/reset stuck processing job
  app.post("/api/business-accounts/:id/cancel-processing", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const job = activeProcessingJobs.get(id);
      
      if (job) {
        activeProcessingJobs.delete(id);
        console.log(`[SuperAdmin] Processing job cancelled for business: ${id}, was running for ${Math.floor((Date.now() - job.startedAt.getTime()) / 1000)}s`);
        res.json({ 
          success: true, 
          message: "Processing job cancelled successfully",
          wasProcessing: true,
          type: job.type
        });
      } else {
        res.json({ 
          success: true, 
          message: "No active processing job to cancel",
          wasProcessing: false 
        });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Process only products awaiting embeddings (have cropped images but no embeddings)
  app.post("/api/business-accounts/:id/process-awaiting-embeddings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      
      const businessAccount = await storage.getBusinessAccount(id);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      if (!businessAccount.jinaApiKey) {
        return res.status(400).json({ error: "No Jina API key configured. Please add a Jina API key first." });
      }
      
      const { productImageEmbeddingService } = await import("./services/productImageEmbeddingService");
      
      console.log(`[SuperAdmin] Starting awaiting embeddings processing for business: ${businessAccount.name}`);
      
      const result = await productImageEmbeddingService.processAwaitingEmbeddings(id);
      
      console.log(`[SuperAdmin] Awaiting embeddings complete: ${result.processed} processed, ${result.failed} failed`);
      
      if (result.stoppedEarly && result.error) {
        return res.status(400).json({
          success: false,
          error: result.error,
          message: `Processing stopped: ${result.error}`,
          processed: result.processed,
          failed: result.failed,
          stoppedEarly: true,
        });
      }
      
      res.json({
        success: true,
        message: `Generated embeddings for ${result.processed} products`,
        processed: result.processed,
        failed: result.failed,
      });
    } catch (error: any) {
      console.error('[SuperAdmin] Awaiting embeddings processing error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // SUPERADMIN: R2 STORAGE SETTINGS
  // =============================================================================

  // SuperAdmin: Get R2 storage configuration status
  app.get("/api/system/r2-config", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { systemSettingsService } = await import("./services/systemSettingsService");
      
      const hasConfig = await systemSettingsService.hasR2Config();
      const configSource = r2Storage.getConfigSource();
      const isEnabled = r2Storage.isEnabled();
      
      res.json({
        isConfigured: hasConfig || configSource === "environment",
        configSource,
        isEnabled,
        hasDbConfig: hasConfig,
        hasEnvConfig: configSource === "environment",
      });
    } catch (error: any) {
      console.error('[R2 Config] Error getting status:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Save R2 storage configuration
  app.post("/api/system/r2-config", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { accountId, accessKeyId, secretAccessKey, bucketName, publicUrl } = req.body;
      
      if (!accountId || !accessKeyId || !secretAccessKey || !bucketName) {
        return res.status(400).json({ 
          error: "Missing required fields: accountId, accessKeyId, secretAccessKey, bucketName" 
        });
      }
      
      const { systemSettingsService } = await import("./services/systemSettingsService");
      
      const success = await systemSettingsService.setR2Config({
        accountId,
        accessKeyId,
        secretAccessKey,
        bucketName,
        publicUrl: publicUrl || undefined,
      });
      
      if (!success) {
        return res.status(500).json({ error: "Failed to save R2 configuration" });
      }
      
      // Refresh the R2 storage service to use the new config
      await r2Storage.refreshFromDatabase();
      
      res.json({ 
        success: true, 
        message: "R2 configuration saved successfully",
        isEnabled: r2Storage.isEnabled(),
      });
    } catch (error: any) {
      console.error('[R2 Config] Error saving config:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Test R2 connection
  app.post("/api/system/r2-config/test", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { accountId, accessKeyId, secretAccessKey, bucketName, publicUrl } = req.body;
      
      if (!accountId || !accessKeyId || !secretAccessKey || !bucketName) {
        return res.status(400).json({ 
          error: "Missing required fields for testing" 
        });
      }
      
      // Create a temporary client to test the connection
      const { S3Client, ListObjectsV2Command } = await import("@aws-sdk/client-s3");
      
      const testClient = new S3Client({
        region: "auto",
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId,
          secretAccessKey,
        },
      });
      
      // Try to list objects (will fail if credentials are wrong)
      const command = new ListObjectsV2Command({
        Bucket: bucketName,
        MaxKeys: 1,
      });
      
      await testClient.send(command);
      
      res.json({ 
        success: true, 
        message: "Connection successful! R2 bucket is accessible." 
      });
    } catch (error: any) {
      console.error('[R2 Config] Test failed:', error);
      res.status(400).json({ 
        success: false, 
        error: error.message || "Connection failed. Please check your credentials." 
      });
    }
  });

  // SuperAdmin: Delete R2 configuration
  app.delete("/api/system/r2-config", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { systemSettingsService } = await import("./services/systemSettingsService");
      
      const success = await systemSettingsService.deleteR2Config();
      
      if (success) {
        // Refresh R2 service (will fall back to env vars or become disabled)
        await r2Storage.refreshFromDatabase();
      }
      
      res.json({ 
        success: true, 
        message: "R2 configuration deleted",
        isEnabled: r2Storage.isEnabled(),
        configSource: r2Storage.getConfigSource(),
      });
    } catch (error: any) {
      console.error('[R2 Config] Error deleting config:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // SUPERADMIN: FAQ EMBEDDING MIGRATION
  // =============================================================================

  // SuperAdmin: Get FAQ embedding stats across all business accounts
  app.get("/api/system/faq-embedding-stats", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { faqEmbeddingService } = await import("./services/faqEmbeddingService");
      const stats = await faqEmbeddingService.getAllFAQStats();
      res.json(stats);
    } catch (error: any) {
      console.error('[FAQ Embedding Stats] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Batch embed all FAQs across all business accounts
  app.post("/api/system/faq-batch-embed", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { faqEmbeddingService } = await import("./services/faqEmbeddingService");
      
      console.log('[SuperAdmin] Starting batch FAQ embedding...');
      const result = await faqEmbeddingService.batchEmbedAllFAQs();
      
      res.json({
        success: true,
        message: `Batch embedding complete. Embedded: ${result.totalEmbedded}, Skipped: ${result.totalSkipped}, Failed: ${result.totalFailed}`,
        ...result
      });
    } catch (error: any) {
      console.error('[FAQ Batch Embed] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get product embedding stats across all businesses
  app.get("/api/system/product-embedding-stats", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { productTextEmbeddingService } = await import("./services/productTextEmbeddingService");
      const stats = await productTextEmbeddingService.getAllProductStats();
      res.json(stats);
    } catch (error: any) {
      console.error('[Product Embedding Stats] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Batch embed all products across all business accounts
  app.post("/api/system/product-batch-embed", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { productTextEmbeddingService } = await import("./services/productTextEmbeddingService");
      
      console.log('[SuperAdmin] Starting batch product embedding...');
      const result = await productTextEmbeddingService.batchEmbedAllProducts();
      
      res.json({
        success: true,
        message: `Batch embedding complete. Embedded: ${result.totalEmbedded}, Skipped: ${result.totalSkipped}, Failed: ${result.totalFailed}`,
        ...result
      });
    } catch (error: any) {
      console.error('[Product Batch Embed] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // ACCOUNT LINKING - Multi-account management
  // =============================================================================
  
  // Get linked accounts for current user's business account
  app.get("/api/account-groups/linked", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      
      // Get the user's original business account (not the active session one)
      const originalUser = await storage.getUser(user.id);
      const originalAccountId = originalUser?.businessAccountId;
      
      if (!originalAccountId) {
        return res.status(400).json({ error: "No business account associated with user" });
      }
      
      const linkedAccounts = await storage.getLinkedAccounts(originalAccountId);
      
      // Current active account is from the session
      const currentActiveId = user.businessAccountId;
      
      if (linkedAccounts.length === 0) {
        // No linked accounts, return just the current account
        const currentAccount = await storage.getBusinessAccount(originalAccountId);
        return res.json({
          hasLinkedAccounts: false,
          currentAccountId: currentActiveId,
          accounts: currentAccount ? [{
            businessAccountId: currentAccount.id,
            businessName: currentAccount.name,
            isPrimary: true,
            isCurrent: true,
          }] : []
        });
      }
      
      // Check if the user is the primary account holder
      const userMembership = linkedAccounts.find(la => la.businessAccountId === originalAccountId);
      const isPrimaryUser = userMembership?.isPrimary === 'true';
      
      // Get the account group to check primaryHasFullAccess setting
      const accountGroup = await storage.getAccountGroupForBusiness(originalAccountId);
      const primaryHasFullAccess = accountGroup?.primaryHasFullAccess === 'true';
      
      // If user is primary and primaryHasFullAccess is OFF, only show their own account
      if (isPrimaryUser && !primaryHasFullAccess) {
        const currentAccount = await storage.getBusinessAccount(originalAccountId);
        return res.json({
          hasLinkedAccounts: false,
          currentAccountId: currentActiveId,
          accounts: currentAccount ? [{
            businessAccountId: currentAccount.id,
            businessName: currentAccount.name,
            isPrimary: true,
            isCurrent: currentAccount.id === currentActiveId,
          }] : []
        });
      }
      
      // Return all linked accounts with current indicator
      const accounts = linkedAccounts.map(la => ({
        businessAccountId: la.businessAccount.id,
        businessName: la.businessAccount.name,
        isPrimary: la.isPrimary === 'true',
        isCurrent: la.businessAccountId === currentActiveId,
      }));
      
      res.json({
        hasLinkedAccounts: true,
        currentAccountId: currentActiveId,
        accounts
      });
    } catch (error: any) {
      console.error('[Account Linking] Error getting linked accounts:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // Switch to a different linked account
  app.post("/api/account-groups/switch", requireAuth, async (req, res) => {
    try {
      const user = req.user!;
      const sessionToken = req.sessionToken!;
      const { targetAccountId } = req.body;
      
      if (!user.businessAccountId) {
        return res.status(400).json({ error: "No business account associated with user" });
      }
      
      if (!targetAccountId) {
        return res.status(400).json({ error: "Target account ID is required" });
      }
      
      // Get the user's original business account to check linked accounts
      const originalUser = await storage.getUser(user.id);
      const originalAccountId = originalUser?.businessAccountId;
      
      if (!originalAccountId) {
        return res.status(400).json({ error: "No business account associated with user" });
      }
      
      // Verify the target account is in the same group as the user's original account
      const linkedAccounts = await storage.getLinkedAccounts(originalAccountId);
      const targetLinked = linkedAccounts.find(la => la.businessAccountId === targetAccountId);
      
      if (!targetLinked) {
        return res.status(403).json({ error: "Cannot switch to an account that is not linked" });
      }
      
      // Check if user is primary account holder and if they have full access permission
      const userMembership = linkedAccounts.find(la => la.businessAccountId === originalAccountId);
      const isPrimaryUser = userMembership?.isPrimary === 'true';
      
      if (isPrimaryUser) {
        // Primary user trying to switch - check if they have full access
        const accountGroup = await storage.getAccountGroupForBusiness(originalAccountId);
        const primaryHasFullAccess = accountGroup?.primaryHasFullAccess === 'true';
        
        if (!primaryHasFullAccess && targetAccountId !== originalAccountId) {
          return res.status(403).json({ error: "Primary account does not have access to switch to other accounts" });
        }
      }
      
      // Verify target account exists and is active
      const targetAccount = targetLinked.businessAccount;
      if (targetAccount.status !== 'active') {
        return res.status(403).json({ error: "Cannot switch to a suspended account" });
      }
      
      // Update the session's active business account (not the user record)
      await updateSessionActiveAccount(sessionToken, targetAccountId);
      
      res.json({
        success: true,
        newAccountId: targetAccountId,
        businessName: targetAccount.name,
      });
    } catch (error: any) {
      console.error('[Account Linking] Error switching accounts:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Create account group and link accounts
  app.post("/api/super-admin/account-groups", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { name, primaryAccountId, memberAccountIds } = req.body;
      const userId = req.user!.id;
      
      if (!name) {
        return res.status(400).json({ error: "Group name is required" });
      }
      
      if (!primaryAccountId) {
        return res.status(400).json({ error: "Primary account ID is required" });
      }
      
      // Verify primary account exists
      const primaryAccount = await storage.getBusinessAccount(primaryAccountId);
      if (!primaryAccount) {
        return res.status(404).json({ error: "Primary account not found" });
      }
      
      // Get the owner user for the primary account
      const ownerUser = await storage.getUserByBusinessAccountId(primaryAccountId);
      if (!ownerUser) {
        return res.status(400).json({ error: "No user found for primary account" });
      }
      
      // Check if any accounts are already linked
      const alreadyLinked = await storage.isAccountLinked(primaryAccountId);
      if (alreadyLinked) {
        return res.status(400).json({ error: "Primary account is already part of an account group" });
      }
      
      for (const accountId of memberAccountIds || []) {
        const linked = await storage.isAccountLinked(accountId);
        if (linked) {
          const account = await storage.getBusinessAccount(accountId);
          return res.status(400).json({ error: `Account "${account?.name || accountId}" is already linked to another group` });
        }
      }
      
      // Create the account group
      const group = await storage.createAccountGroup({
        name,
        ownerUserId: ownerUser.id,
      });
      
      // Add primary account to group
      await storage.addAccountToGroup({
        groupId: group.id,
        businessAccountId: primaryAccountId,
        isPrimary: 'true',
      });
      
      // Add member accounts to group
      for (const accountId of memberAccountIds || []) {
        const account = await storage.getBusinessAccount(accountId);
        if (account) {
          await storage.addAccountToGroup({
            groupId: group.id,
            businessAccountId: accountId,
            isPrimary: 'false',
          });
        }
      }
      
      // Return group with members
      const members = await storage.getGroupMembers(group.id);
      
      res.status(201).json({
        id: group.id,
        name: group.name,
        ownerUserId: group.ownerUserId,
        members: members.map(m => ({
          businessAccountId: m.businessAccountId,
          businessName: m.businessAccount.name,
          isPrimary: m.isPrimary === 'true',
        })),
      });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error creating group:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Get all account groups
  app.get("/api/super-admin/account-groups", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      // Get all unique groups by querying account_group_members
      const allMembers = await db.select().from(accountGroupMembers);
      const groupIds = [...new Set(allMembers.map(m => m.groupId))];
      
      const groups = [];
      for (const groupId of groupIds) {
        const group = await storage.getAccountGroup(groupId);
        if (group) {
          const members = await storage.getGroupMembers(groupId);
          groups.push({
            id: group.id,
            name: group.name,
            ownerUserId: group.ownerUserId,
            primaryHasFullAccess: group.primaryHasFullAccess === 'true',
            createdAt: group.createdAt,
            members: members.map(m => ({
              businessAccountId: m.businessAccountId,
              businessName: m.businessAccount.name,
              isPrimary: m.isPrimary === 'true',
            })),
          });
        }
      }
      
      res.json(groups);
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error getting groups:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Update account group settings
  app.patch("/api/super-admin/account-groups/:groupId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const { primaryHasFullAccess, name } = req.body;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Build update object
      const updateData: { primaryHasFullAccess?: string; name?: string; updatedAt: Date } = {
        updatedAt: new Date(),
      };
      
      if (primaryHasFullAccess !== undefined) {
        updateData.primaryHasFullAccess = primaryHasFullAccess ? 'true' : 'false';
      }
      
      if (name !== undefined && name.trim()) {
        updateData.name = name.trim();
      }
      
      // Update the group
      await db.update(accountGroups)
        .set(updateData)
        .where(eq(accountGroups.id, groupId));
      
      // Return updated group
      const updatedGroup = await storage.getAccountGroup(groupId);
      const members = await storage.getGroupMembers(groupId);
      
      res.json({
        id: updatedGroup!.id,
        name: updatedGroup!.name,
        ownerUserId: updatedGroup!.ownerUserId,
        primaryHasFullAccess: updatedGroup!.primaryHasFullAccess === 'true',
        createdAt: updatedGroup!.createdAt,
        members: members.map(m => ({
          businessAccountId: m.businessAccountId,
          businessName: m.businessAccount.name,
          isPrimary: m.isPrimary === 'true',
        })),
      });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error updating group:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Add account to existing group
  app.post("/api/super-admin/account-groups/:groupId/members", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const { businessAccountId } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account ID is required" });
      }
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Verify account exists
      const account = await storage.getBusinessAccount(businessAccountId);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      // Check if account is already linked
      const alreadyLinked = await storage.isAccountLinked(businessAccountId);
      if (alreadyLinked) {
        return res.status(400).json({ error: "Account is already part of an account group" });
      }
      
      // Add account to group
      await storage.addAccountToGroup({
        groupId,
        businessAccountId,
        isPrimary: 'false',
      });
      
      // Return updated group members
      const members = await storage.getGroupMembers(groupId);
      
      res.json({
        id: group.id,
        name: group.name,
        members: members.map(m => ({
          businessAccountId: m.businessAccountId,
          businessName: m.businessAccount.name,
          isPrimary: m.isPrimary === 'true',
        })),
      });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error adding member:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Remove account from group
  app.delete("/api/super-admin/account-groups/:groupId/members/:accountId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, accountId } = req.params;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get current members
      const members = await storage.getGroupMembers(groupId);
      const memberToRemove = members.find(m => m.businessAccountId === accountId);
      
      if (!memberToRemove) {
        return res.status(404).json({ error: "Account is not a member of this group" });
      }
      
      // Don't allow removing the primary account (must delete group instead)
      if (memberToRemove.isPrimary === 'true') {
        return res.status(400).json({ error: "Cannot remove primary account. Delete the group instead." });
      }
      
      // Remove from group
      await storage.removeAccountFromGroup(groupId, accountId);
      
      // Return updated members
      const updatedMembers = await storage.getGroupMembers(groupId);
      
      res.json({
        id: group.id,
        name: group.name,
        members: updatedMembers.map(m => ({
          businessAccountId: m.businessAccountId,
          businessName: m.businessAccount.name,
          isPrimary: m.isPrimary === 'true',
        })),
      });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error removing member:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Set primary account for a group
  app.patch("/api/super-admin/account-groups/:groupId/primary", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const { businessAccountId } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account ID is required" });
      }
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get current members
      const members = await storage.getGroupMembers(groupId);
      const targetMember = members.find(m => m.businessAccountId === businessAccountId);
      
      if (!targetMember) {
        return res.status(404).json({ error: "Account is not a member of this group" });
      }
      
      // Check if already primary
      if (targetMember.isPrimary === 'true') {
        return res.status(400).json({ error: "Account is already the primary account" });
      }
      
      // Update: clear current primary and set new primary
      await db.update(accountGroupMembers)
        .set({ isPrimary: 'false' })
        .where(eq(accountGroupMembers.groupId, groupId));
      
      await db.update(accountGroupMembers)
        .set({ isPrimary: 'true' })
        .where(eq(accountGroupMembers.businessAccountId, businessAccountId));
      
      // Update the group's owner to the new primary account's user
      const newOwnerUser = await storage.getUserByBusinessAccountId(businessAccountId);
      if (newOwnerUser) {
        await db.update(accountGroups)
          .set({ 
            ownerUserId: newOwnerUser.id,
            updatedAt: new Date(),
          })
          .where(eq(accountGroups.id, groupId));
      }
      
      // Return updated group
      const updatedGroup = await storage.getAccountGroup(groupId);
      const updatedMembers = await storage.getGroupMembers(groupId);
      
      res.json({
        id: updatedGroup!.id,
        name: updatedGroup!.name,
        ownerUserId: updatedGroup!.ownerUserId,
        primaryHasFullAccess: updatedGroup!.primaryHasFullAccess === 'true',
        createdAt: updatedGroup!.createdAt,
        members: updatedMembers.map(m => ({
          businessAccountId: m.businessAccountId,
          businessName: m.businessAccount.name,
          isPrimary: m.isPrimary === 'true',
        })),
      });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error setting primary:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Delete account group
  app.delete("/api/super-admin/account-groups/:groupId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Delete group (will cascade delete members due to FK constraint)
      await storage.deleteAccountGroup(groupId);
      
      res.json({ success: true, message: "Account group deleted successfully" });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error deleting group:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get group insights (aggregated metrics across all accounts in a group)
  app.get("/api/super-admin/account-groups/:groupId/insights", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const dateFromStr = req.query.dateFrom as string | undefined;
      const dateToStr = req.query.dateTo as string | undefined;
      
      const dateFrom = dateFromStr ? new Date(dateFromStr) : undefined;
      const dateTo = dateToStr ? new Date(dateToStr) : undefined;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get all members of this group
      const members = await storage.getGroupMembers(groupId);
      if (members.length === 0) {
        return res.json({
          groupId,
          groupName: group.name,
          dateFrom: dateFrom?.toISOString(),
          dateTo: dateTo?.toISOString(),
          totals: {
            leads: 0,
            conversations: 0,
            visitors: 0,
            products: 0,
            faqs: 0,
          },
          accountBreakdown: [],
        });
      }
      
      // Get the business account IDs for this group
      const accountIds = members.map(m => m.businessAccountId);
      
      // Get aggregated insights for all accounts in this group
      const insights = await storage.getGroupAggregatedInsights(accountIds, dateFrom, dateTo);
      
      res.json({
        groupId,
        groupName: group.name,
        dateFrom: dateFrom?.toISOString(),
        dateTo: dateTo?.toISOString(),
        ...insights,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Account Groups] Error getting group insights:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // SUPERADMIN: GROUP ADMIN MANAGEMENT
  // =============================================================================

  // SuperAdmin: List group admins for a specific group
  app.get("/api/super-admin/account-groups/:groupId/admins", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get group admins from database with user details
      const admins = await db
        .select({
          userId: accountGroupAdmins.userId,
          username: users.username,
          canViewConversations: accountGroupAdmins.canViewConversations,
          canViewLeads: accountGroupAdmins.canViewLeads,
          canViewAnalytics: accountGroupAdmins.canViewAnalytics,
          canExportData: accountGroupAdmins.canExportData,
          assignedAt: accountGroupAdmins.createdAt,
          userCreatedAt: users.createdAt,
          lastLoginAt: users.lastLoginAt,
        })
        .from(accountGroupAdmins)
        .innerJoin(users, eq(accountGroupAdmins.userId, users.id))
        .where(eq(accountGroupAdmins.groupId, groupId));
      
      res.json({
        admins: admins.map(a => ({
          userId: a.userId,
          username: a.username,
          canViewConversations: a.canViewConversations === "true",
          canViewLeads: a.canViewLeads === "true",
          canViewAnalytics: a.canViewAnalytics === "true",
          canExportData: a.canExportData === "true",
          assignedAt: a.assignedAt,
          userCreatedAt: a.userCreatedAt,
          lastLoginAt: a.lastLoginAt,
        })),
      });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error listing admins:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get all users who can be assigned as group admins
  app.get("/api/super-admin/group-admin-users", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      // Get all users with account_group_admin role
      const adminUsers = await db
        .select({
          id: users.id,
          username: users.username,
        })
        .from(users)
        .where(eq(users.role, "account_group_admin"));
      
      res.json({ users: adminUsers });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error listing users:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Add a user as group admin
  app.post("/api/super-admin/account-groups/:groupId/admins", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const { userId, canViewConversations, canViewLeads, canViewAnalytics, canExportData } = req.body;
      
      if (!userId) {
        return res.status(400).json({ error: "User ID is required" });
      }
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Verify user exists and has account_group_admin role
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      
      if (user.role !== "account_group_admin") {
        return res.status(400).json({ error: "User must have account_group_admin role" });
      }
      
      // Check if already assigned
      const [existing] = await db
        .select()
        .from(accountGroupAdmins)
        .where(and(
          eq(accountGroupAdmins.groupId, groupId),
          eq(accountGroupAdmins.userId, userId)
        ));
      
      if (existing) {
        return res.status(400).json({ error: "User is already an admin of this group" });
      }
      
      // Add the admin assignment
      await db.insert(accountGroupAdmins).values({
        groupId,
        userId,
        canViewConversations: canViewConversations ? "true" : "false",
        canViewLeads: canViewLeads ? "true" : "false",
        canViewAnalytics: canViewAnalytics ? "true" : "false",
        canExportData: canExportData ? "true" : "false",
      });
      
      res.json({ success: true, message: "User added as group admin" });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error adding admin:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update group admin permissions
  app.put("/api/super-admin/account-groups/:groupId/admins/:userId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, userId } = req.params;
      const { canViewConversations, canViewLeads, canViewAnalytics, canExportData } = req.body;
      
      // Verify assignment exists
      const [existing] = await db
        .select()
        .from(accountGroupAdmins)
        .where(and(
          eq(accountGroupAdmins.groupId, groupId),
          eq(accountGroupAdmins.userId, userId)
        ));
      
      if (!existing) {
        return res.status(404).json({ error: "Group admin assignment not found" });
      }
      
      // Update permissions
      await db.update(accountGroupAdmins)
        .set({
          canViewConversations: canViewConversations ? "true" : "false",
          canViewLeads: canViewLeads ? "true" : "false",
          canViewAnalytics: canViewAnalytics ? "true" : "false",
          canExportData: canExportData ? "true" : "false",
        })
        .where(and(
          eq(accountGroupAdmins.groupId, groupId),
          eq(accountGroupAdmins.userId, userId)
        ));
      
      res.json({ success: true, message: "Group admin permissions updated" });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error updating admin:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Remove a user as group admin
  app.delete("/api/super-admin/account-groups/:groupId/admins/:userId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, userId } = req.params;
      
      // Verify assignment exists
      const [existing] = await db
        .select()
        .from(accountGroupAdmins)
        .where(and(
          eq(accountGroupAdmins.groupId, groupId),
          eq(accountGroupAdmins.userId, userId)
        ));
      
      if (!existing) {
        return res.status(404).json({ error: "Group admin assignment not found" });
      }
      
      // Remove the assignment
      await db.delete(accountGroupAdmins)
        .where(and(
          eq(accountGroupAdmins.groupId, groupId),
          eq(accountGroupAdmins.userId, userId)
        ));
      
      res.json({ success: true, message: "Group admin removed" });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error removing admin:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // ========== Group Training Management ==========

  app.get("/api/super-admin/account-groups/:groupId/journeys", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      const members = await storage.getGroupMembers(groupId);
      const result: { accountId: string; accountName: string; journeys: any[] }[] = [];
      for (const member of members) {
        const journeys = await storage.getAllJourneys(member.businessAccountId);
        result.push({
          accountId: member.businessAccountId,
          accountName: member.businessAccount.name || member.businessAccount.id,
          journeys,
        });
      }
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get group training configuration
  app.get("/api/super-admin/account-groups/:groupId/training", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get group training configuration
      const training = await storage.getAccountGroupTraining(groupId);
      
      // Get member count for sync status display
      const members = await storage.getGroupMembers(groupId);
      const memberCount = members.length;
      
      res.json({
        groupId,
        groupName: group.name,
        training: training || null,
        memberCount,
      });
    } catch (error: any) {
      console.error('[Group Training] Error fetching training:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Update group training configuration (save draft)
  app.put("/api/super-admin/account-groups/:groupId/training", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const { 
        customInstructions, 
        leadTrainingConfig, 
        fallbackTemplate,
        leadsquaredEnabled,
        leadsquaredHost,
        leadsquaredAccessKey,
        leadsquaredSecretKey,
        menuConfig,
        menuItems,
      } = req.body;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Build the update data - include LeadSquared fields if provided
      const updateData: any = {};
      if (customInstructions !== undefined) updateData.customInstructions = customInstructions;
      if (leadTrainingConfig !== undefined) updateData.leadTrainingConfig = leadTrainingConfig;
      if (fallbackTemplate !== undefined) updateData.fallbackTemplate = fallbackTemplate;
      if (leadsquaredEnabled !== undefined) updateData.leadsquaredEnabled = leadsquaredEnabled;
      if (leadsquaredHost !== undefined) updateData.leadsquaredHost = leadsquaredHost;
      if (leadsquaredAccessKey !== undefined) updateData.leadsquaredAccessKey = leadsquaredAccessKey;
      if (leadsquaredSecretKey !== undefined) updateData.leadsquaredSecretKey = leadsquaredSecretKey;
      if (menuConfig !== undefined) updateData.menuConfig = menuConfig;
      if (menuItems !== undefined) updateData.menuItems = menuItems;
      
      console.log('[Group Training] Updating with data:', JSON.stringify(Object.keys(updateData)));
      
      // Upsert the group training configuration
      const training = await storage.upsertAccountGroupTraining(groupId, updateData);
      console.log('[Group Training] Successfully updated training for group:', groupId);
      
      // Seed default field mappings if LeadSquared is being enabled and no mappings exist
      if (leadsquaredEnabled === true && leadsquaredHost) {
        await storage.seedDefaultGroupLeadsquaredFieldMappings(groupId);
      }
      
      res.json({
        success: true,
        training,
      });
    } catch (error: any) {
      console.error('[Group Training] Error updating training:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // SuperAdmin: Publish group training to all member accounts
  app.post("/api/super-admin/account-groups/:groupId/training/publish", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const user = req.user as User;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get member count for confirmation
      const members = await storage.getGroupMembers(groupId);
      
      const { module } = req.body || {};
      const validModules = ['instructions', 'leadTraining', 'leadsquared', 'menuBuilder'];
      const publishModule = validModules.includes(module) ? module : undefined;
      
      console.log(`[Group Training] Publishing module: ${publishModule || 'ALL'} for group ${groupId}`);
      
      const result = await storage.publishGroupTrainingToMembers(groupId, user.id, publishModule);
      
      if (!result.success) {
        return res.status(400).json({ 
          error: "Failed to publish training. Make sure the group has a training configuration and member accounts." 
        });
      }
      
      const moduleLabels: Record<string, string> = {
        instructions: 'Instructions',
        leadTraining: 'Lead Training',
        leadsquared: 'LeadSquared',
        menuBuilder: 'Menu Builder',
      };
      const moduleLabel = publishModule ? moduleLabels[publishModule] || publishModule : 'Training';
      
      res.json({
        success: true,
        message: `${moduleLabel} published to ${result.affectedCount} of ${members.length} member accounts`,
        affectedCount: result.affectedCount,
        totalMembers: members.length,
      });
    } catch (error: any) {
      console.error('[Group Training] Error publishing training:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // ============ Group Journey Routes ============

  // List all group journeys
  app.get("/api/super-admin/account-groups/:groupId/group-journeys", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      const journeys = await storage.getAllGroupJourneys(groupId);
      res.json(journeys);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get single group journey with steps
  app.get("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId } = req.params;
      const journey = await storage.getGroupJourney(journeyId, groupId);
      if (!journey) {
        return res.status(404).json({ error: "Group journey not found" });
      }
      const steps = await storage.getGroupJourneySteps(journeyId);
      res.json({ ...journey, steps });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Create group journey
  app.post("/api/super-admin/account-groups/:groupId/group-journeys", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      const validatedJourney = insertAccountGroupJourneySchema.parse(req.body);
      const journey = await storage.createGroupJourney({
        ...validatedJourney,
        groupId,
      });
      res.json(journey);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Invalid journey data", details: error.errors });
      }
      res.status(500).json({ error: error.message });
    }
  });

  // Update group journey
  app.put("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId } = req.params;
      const journey = await storage.updateGroupJourney(journeyId, groupId, req.body);
      res.json(journey);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete group journey
  app.delete("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId } = req.params;
      await storage.deleteGroupJourney(journeyId, groupId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Create group journey step
  app.post("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId/steps", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId } = req.params;
      const journey = await storage.getGroupJourney(journeyId, groupId);
      if (!journey) {
        return res.status(404).json({ error: "Group journey not found" });
      }
      const validatedStep = insertAccountGroupJourneyStepSchema.parse(req.body);
      const step = await storage.createGroupJourneyStep({
        ...validatedStep,
        journeyId,
      });
      res.json(step);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Invalid step data", details: error.errors });
      }
      res.status(500).json({ error: error.message });
    }
  });

  // Update group journey step
  app.put("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId/steps/:stepId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId, stepId } = req.params;
      const journey = await storage.getGroupJourney(journeyId, groupId);
      if (!journey) {
        return res.status(404).json({ error: "Group journey not found" });
      }
      const step = await storage.updateGroupJourneyStep(stepId, journeyId, req.body);
      res.json(step);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete group journey step
  app.delete("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId/steps/:stepId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId, stepId } = req.params;
      const journey = await storage.getGroupJourney(journeyId, groupId);
      if (!journey) {
        return res.status(404).json({ error: "Group journey not found" });
      }
      await storage.deleteGroupJourneyStep(stepId, journeyId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Reorder group journey steps
  app.post("/api/super-admin/account-groups/:groupId/group-journeys/:journeyId/steps/reorder", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId, journeyId } = req.params;
      const { stepOrders } = req.body;
      const journey = await storage.getGroupJourney(journeyId, groupId);
      if (!journey) {
        return res.status(404).json({ error: "Group journey not found" });
      }
      await storage.reorderGroupJourneySteps(journeyId, stepOrders);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Publish all group journeys to member accounts
  app.post("/api/super-admin/account-groups/:groupId/group-journeys/publish", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      const members = await storage.getGroupMembers(groupId);
      const result = await storage.publishGroupJourneysToMembers(groupId);
      if (!result.success) {
        return res.status(400).json({
          error: "Failed to publish journeys. Make sure the group has member accounts."
        });
      }
      res.json({
        success: true,
        message: `Journeys published to ${result.affectedCount} of ${members.length} member accounts`,
        affectedCount: result.affectedCount,
        totalMembers: members.length,
      });
    } catch (error: any) {
      console.error('[Group Journeys] Error publishing journeys:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get group extra settings
  app.get("/api/super-admin/account-groups/:groupId/extra-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const settings = await storage.getGroupExtraSettings(groupId);
      res.json(settings || {
        responseLength: "balanced",
        autoOpenChat: "false",
        openingSoundEnabled: "true",
        openingSoundStyle: "chime",
        inactivityNudgeEnabled: "true",
        inactivityNudgeDelay: "45",
        inactivityNudgeMessage: "Still there? Let me know if you need any help!",
        smartNudgeEnabled: "false",
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update group extra settings
  app.put("/api/super-admin/account-groups/:groupId/extra-settings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const settings = await storage.upsertGroupExtraSettings(groupId, req.body);
      res.json(settings);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Publish group extra settings to all member accounts
  app.post("/api/super-admin/account-groups/:groupId/extra-settings/publish", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const members = await storage.getGroupMembers(groupId);
      const result = await storage.publishGroupExtraSettingsToMembers(groupId);
      if (!result.success) {
        return res.status(400).json({ error: "Failed to publish. Save settings first or ensure group has members." });
      }
      res.json({
        success: true,
        message: `Extra settings published to ${result.affectedCount} of ${members.length} member accounts`,
        affectedCount: result.affectedCount,
        totalMembers: members.length,
      });
    } catch (error: any) {
      console.error('[Group Extra] Error publishing:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get group LeadSquared field mappings
  app.get("/api/super-admin/account-groups/:groupId/leadsquared/field-mappings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const mappings = await storage.getGroupLeadsquaredFieldMappings(groupId);
      res.json(mappings);
    } catch (error: any) {
      console.error('[Group LSQ] Error fetching field mappings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Create group LeadSquared field mapping
  app.post("/api/super-admin/account-groups/:groupId/leadsquared/field-mappings", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      const { leadsquaredField, sourceType, sourceField, customValue, displayName, isEnabled, sortOrder } = req.body;
      
      const mapping = await storage.createGroupLeadsquaredFieldMapping(groupId, {
        leadsquaredField,
        sourceType,
        sourceField,
        customValue,
        displayName,
        isEnabled: isEnabled !== false,
        sortOrder: sortOrder || 0,
      });
      
      res.json(mapping);
    } catch (error: any) {
      console.error('[Group LSQ] Error creating field mapping:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update group LeadSquared field mapping
  app.put("/api/super-admin/account-groups/:groupId/leadsquared/field-mappings/:mappingId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { mappingId } = req.params;
      const { leadsquaredField, sourceType, sourceField, customValue, displayName, isEnabled, sortOrder } = req.body;
      
      const mapping = await storage.updateGroupLeadsquaredFieldMapping(mappingId, {
        leadsquaredField,
        sourceType,
        sourceField,
        customValue,
        displayName,
        isEnabled,
        sortOrder,
      });
      
      if (!mapping) {
        return res.status(404).json({ error: "Field mapping not found" });
      }
      
      res.json(mapping);
    } catch (error: any) {
      console.error('[Group LSQ] Error updating field mapping:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Delete group LeadSquared field mapping
  app.delete("/api/super-admin/account-groups/:groupId/leadsquared/field-mappings/:mappingId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { mappingId } = req.params;
      await storage.deleteGroupLeadsquaredFieldMapping(mappingId);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Group LSQ] Error deleting field mapping:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Apply group LeadSquared settings to all member accounts
  app.post("/api/super-admin/account-groups/:groupId/leadsquared/apply", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { groupId } = req.params;
      
      // Verify group exists
      const group = await storage.getAccountGroup(groupId);
      if (!group) {
        return res.status(404).json({ error: "Account group not found" });
      }
      
      // Get member count for response
      const members = await storage.getGroupMembers(groupId);
      
      // Apply LSQ settings to all members
      const result = await storage.applyGroupLeadsquaredSettingsToMembers(groupId);
      
      if (!result.success) {
        return res.status(400).json({ 
          error: "Failed to apply LeadSquared settings. Make sure the group has a training configuration and member accounts." 
        });
      }
      
      res.json({
        success: true,
        message: `LeadSquared settings applied to ${result.affectedCount} of ${members.length} member accounts`,
        affectedCount: result.affectedCount,
        totalMembers: members.length,
      });
    } catch (error: any) {
      console.error('[Group LSQ] Error applying settings:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Create a new group admin user
  app.post("/api/super-admin/group-admin-users", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { username, password } = req.body;
      
      if (!username || !password) {
        return res.status(400).json({ error: "Username and password are required" });
      }
      
      // Check if username already exists
      const existingUser = await storage.getUserByUsername(username);
      if (existingUser) {
        return res.status(400).json({ error: "Username already exists" });
      }
      
      // Hash the password
      const hashedPassword = await hashPassword(password);
      
      // Create the user with account_group_admin role
      const newUser = await storage.createUser({
        username,
        passwordHash: hashedPassword,
        role: "account_group_admin",
        tempPassword: password,
        tempPasswordExpiry: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
        mustChangePassword: "true",
      });
      
      res.json({
        success: true,
        user: {
          id: newUser.id,
          username: newUser.username,
        },
        tempPassword: password,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error creating user:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Reset password for a group admin user
  app.post("/api/super-admin/group-admin-users/:userId/reset-password", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { userId } = req.params;
      const { newPassword } = req.body;
      
      if (!newPassword || newPassword.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters" });
      }
      
      // Verify user exists and is a group admin
      const [user] = await db
        .select()
        .from(users)
        .where(and(
          eq(users.id, userId),
          eq(users.role, "account_group_admin")
        ));
      
      if (!user) {
        return res.status(404).json({ error: "Group admin user not found" });
      }
      
      // Hash the new password
      const hashedPassword = await hashPassword(newPassword);
      
      // Update the user's password - only store hashed password, no plaintext
      await db.update(users)
        .set({
          passwordHash: hashedPassword,
          tempPassword: null,
          tempPasswordExpiry: null,
          mustChangePassword: "true",
        })
        .where(eq(users.id, userId));
      
      res.json({
        success: true,
        message: "Password reset successfully",
        username: user.username,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Group Admins] Error resetting password:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // GROUP ADMIN: CRM-STYLE ACCESS TO ACCOUNT GROUPS
  // =============================================================================

  // Group Admin: Get assigned groups and permissions
  app.get("/api/group-admin/groups", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const assignments = await getGroupAdminAssignments(req.user!.id);
      
      if (assignments.length === 0) {
        return res.status(403).json({ error: "No group assignments found" });
      }
      
      res.json({ groups: assignments });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching groups:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get conversations for a specific group
  app.get("/api/group-admin/groups/:groupId/conversations", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId } = req.params;
      const exportAll = req.query.export === 'true';
      const page = parseInt(req.query.page as string) || 1;
      const limit = exportAll ? 0 : Math.min(parseInt(req.query.limit as string) || 50, 100);
      const offset = exportAll ? 0 : (page - 1) * limit;
      
      // Parse filter parameters
      const search = req.query.search as string | undefined;
      const fromDateStr = req.query.fromDate as string | undefined;
      const toDateStr = req.query.toDate as string | undefined;
      const accountId = req.query.accountId as string | undefined;
      
      const filters = {
        search,
        fromDate: fromDateStr ? new Date(fromDateStr) : undefined,
        toDate: toDateStr ? new Date(toDateStr) : undefined,
        accountId,
      };
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewConversations) {
        return res.status(403).json({ error: "No permission to view conversations" });
      }
      
      // For export, also check export permission
      if (exportAll && !permissions.canExportData) {
        return res.status(403).json({ error: "No permission to export data" });
      }
      
      // Get business account IDs for this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (accountIds.length === 0) {
        return res.json({ conversations: [], total: 0, page, limit });
      }
      
      // Get conversations for all accounts in this group with filters
      const { conversations, total } = await storage.getConversationsForAccounts(accountIds, limit, offset, filters);
      
      res.json({
        conversations,
        total,
        page,
        limit: exportAll ? total : limit,
        hasMore: exportAll ? false : offset + conversations.length < total,
        export: exportAll,
      });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching conversations:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get messages for a specific conversation
  app.get("/api/group-admin/groups/:groupId/conversations/:conversationId/messages", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId, conversationId } = req.params;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewConversations) {
        return res.status(403).json({ error: "No permission to view conversations" });
      }
      
      // Get business account IDs for this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (accountIds.length === 0) {
        return res.status(403).json({ error: "No access to any accounts in this group" });
      }
      
      // Verify conversation belongs to an account in this group
      const conversation = await storage.getConversationById(conversationId);
      if (!conversation) {
        return res.status(404).json({ error: "Conversation not found" });
      }
      
      if (!accountIds.includes(conversation.businessAccountId)) {
        return res.status(403).json({ error: "Conversation does not belong to your managed accounts" });
      }
      
      // Get messages for this conversation
      const messages = await storage.getMessagesByConversation(conversationId, conversation.businessAccountId);
      res.json(messages);
    } catch (error: any) {
      console.error('[Group Admin] Error fetching messages:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get leads for a specific group
  app.get("/api/group-admin/groups/:groupId/leads", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId } = req.params;
      const exportAll = req.query.export === 'true';
      const page = parseInt(req.query.page as string) || 1;
      const limit = exportAll ? 0 : Math.min(parseInt(req.query.limit as string) || 50, 100);
      const offset = exportAll ? 0 : (page - 1) * limit;
      
      // Parse filter parameters
      const search = req.query.search as string | undefined;
      const fromDateStr = req.query.fromDate as string | undefined;
      const toDateStr = req.query.toDate as string | undefined;
      const accountId = req.query.accountId as string | undefined;
      
      const filters = {
        search,
        fromDate: fromDateStr ? new Date(fromDateStr) : undefined,
        toDate: toDateStr ? new Date(toDateStr) : undefined,
        accountId,
      };
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewLeads) {
        return res.status(403).json({ error: "No permission to view leads" });
      }
      
      // For export, also check export permission
      if (exportAll && !permissions.canExportData) {
        return res.status(403).json({ error: "No permission to export data" });
      }
      
      // Get business account IDs for this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (accountIds.length === 0) {
        return res.json({ leads: [], total: 0, page, limit });
      }
      
      // Get leads for all accounts in this group with filters
      const { leads, total } = await storage.getLeadsForAccounts(accountIds, limit, offset, filters);
      
      res.json({
        leads,
        total,
        page,
        limit: exportAll ? total : limit,
        hasMore: exportAll ? false : offset + leads.length < total,
        export: exportAll,
      });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching leads:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get analytics/insights for a specific group
  app.get("/api/group-admin/groups/:groupId/analytics", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId } = req.params;
      const dateFromStr = req.query.dateFrom as string | undefined;
      const dateToStr = req.query.dateTo as string | undefined;
      
      const dateFrom = dateFromStr ? new Date(dateFromStr) : undefined;
      const dateTo = dateToStr ? new Date(dateToStr) : undefined;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewAnalytics) {
        return res.status(403).json({ error: "No permission to view analytics" });
      }
      
      // Get business account IDs for this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (accountIds.length === 0) {
        return res.json({
          totals: { leads: 0, conversations: 0, visitors: 0, products: 0, faqs: 0 },
          accountBreakdown: [],
        });
      }
      
      // Get aggregated insights for all accounts in this group
      const insights = await storage.getGroupAggregatedInsights(accountIds, dateFrom, dateTo);
      
      res.json({
        groupId,
        dateFrom: dateFrom?.toISOString(),
        dateTo: dateTo?.toISOString(),
        canExportData: permissions.canExportData,
        ...insights,
      });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching analytics:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get linked accounts list for a group
  app.get("/api/group-admin/groups/:groupId/linked-accounts", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId } = req.params;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      // Get business account IDs for this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (accountIds.length === 0) {
        return res.json({ accounts: [] });
      }
      
      // Get account details
      const accounts = await Promise.all(
        accountIds.map(async (id) => {
          const account = await storage.getBusinessAccount(id);
          return account ? { id: account.id, name: account.name } : null;
        })
      );
      
      res.json({ accounts: accounts.filter(Boolean) });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching linked accounts:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get detailed insights for a specific account (visitor stats)
  app.get("/api/group-admin/groups/:groupId/accounts/:accountId/visitor-stats", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId, accountId } = req.params;
      const { fromDate, toDate } = req.query;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewAnalytics) {
        return res.status(403).json({ error: "No permission to view analytics" });
      }
      
      // Verify account belongs to this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (!accountIds.includes(accountId)) {
        return res.status(403).json({ error: "Account not in this group" });
      }
      
      const stats = await storage.getDailyStats(accountId, {
        fromDate: fromDate as string,
        toDate: toDate as string,
      });

      const leadsResult = await storage.getLeadsPaginated(accountId, {
        fromDate: fromDate as string,
        toDate: toDate as string,
      }, 1, 0);
      const convoResult = await storage.getConversationsForAccounts(
        [accountId], 1, 0, {
          fromDate: fromDate ? new Date(fromDate as string) : undefined,
          toDate: toDate ? new Date(toDate as string) : undefined,
          accountId,
        }
      );
      
      res.json({
        totalVisitors: stats.openedChatCount,
        engagedVisitors: convoResult.total || 0,
        totalMessages: 0,
        leadsGenerated: leadsResult.total || 0,
        avgSessionDuration: 0,
        deviceBreakdown: stats.deviceBreakdown,
        topCountries: stats.topCountries,
        topCities: stats.topCities,
        topReferrers: [],
      });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching visitor stats:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get page visitor stats for a specific account
  app.get("/api/group-admin/groups/:groupId/accounts/:accountId/page-visitor-stats", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId, accountId } = req.params;
      const { fromDate, toDate } = req.query;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewAnalytics) {
        return res.status(403).json({ error: "No permission to view analytics" });
      }
      
      // Verify account belongs to this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (!accountIds.includes(accountId)) {
        return res.status(403).json({ error: "Account not in this group" });
      }
      
      const stats = await storage.getDailyStats(accountId, {
        fromDate: fromDate as string,
        toDate: toDate as string,
      });
      
      res.json(stats);
    } catch (error: any) {
      console.error('[Group Admin] Error fetching page visitor stats:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get conversation categories for a specific account
  app.get("/api/group-admin/groups/:groupId/accounts/:accountId/conversation-categories", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId, accountId } = req.params;
      const { fromDate, toDate } = req.query;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewAnalytics) {
        return res.status(403).json({ error: "No permission to view analytics" });
      }
      
      // Verify account belongs to this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (!accountIds.includes(accountId)) {
        return res.status(403).json({ error: "Account not in this group" });
      }
      
      const breakdown = await getCategoryBreakdown(
        accountId,
        fromDate ? new Date(fromDate as string) : undefined,
        toDate ? new Date(toDate as string) : undefined
      );
      
      res.json({ categories: breakdown });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching conversation categories:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get AI conversation analysis for a specific account
  app.get("/api/group-admin/groups/:groupId/accounts/:accountId/conversation-analysis", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId, accountId } = req.params;
      const { fromDate, toDate } = req.query;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewAnalytics) {
        return res.status(403).json({ error: "No permission to view analytics" });
      }
      
      // Verify account belongs to this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (!accountIds.includes(accountId)) {
        return res.status(403).json({ error: "Account not in this group" });
      }
      
      // Get OpenAI API key for the business
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(accountId);
      if (!openaiApiKey) {
        return res.status(400).json({ 
          error: "OpenAI API key not configured for this account" 
        });
      }
      
      // Fetch conversations with their messages
      const conversations = await storage.getConversationsByBusinessAccount(
        accountId,
        fromDate as string,
        toDate as string
      );
      
      if (conversations.length === 0) {
        return res.json({
          topicsOfInterest: [],
          sentiment: { positive: 0, neutral: 0, negative: 0, overall: 'neutral' },
          commonPatterns: [],
          engagementInsights: {
            avgMessagesPerConversation: 0,
            totalConversations: 0,
            mostActiveTopics: []
          },
          summary: "No conversations in this period"
        });
      }
      
      // Get messages for each conversation
      const conversationsWithMessages = await Promise.all(
        conversations.slice(0, 50).map(async (conv) => {
          const messages = await storage.getMessagesByConversation(conv.id, accountId);
          return { ...conv, messages };
        })
      );
      
      // Use OpenAI to analyze conversations
      const openai = new OpenAI({ apiKey: openaiApiKey });
      
      const conversationSummaries = conversationsWithMessages.map(conv => ({
        title: conv.title || 'Untitled',
        messageCount: conv.messages?.length || 0,
        messages: conv.messages?.slice(0, 10).map(m => ({
          role: m.role,
          content: m.content?.substring(0, 200) || ''
        })) || []
      }));
      
      const analysisPrompt = `Analyze these customer conversations and provide insights:

${JSON.stringify(conversationSummaries.slice(0, 20), null, 2)}

Provide a JSON response with:
{
  "topicsOfInterest": ["topic1", "topic2", ...],
  "sentiment": { "positive": number, "neutral": number, "negative": number, "overall": "positive"|"neutral"|"negative" },
  "commonPatterns": ["pattern1", "pattern2", ...],
  "engagementInsights": {
    "avgMessagesPerConversation": number,
    "totalConversations": number,
    "mostActiveTopics": ["topic1", "topic2", ...]
  },
  "summary": "Brief summary of conversation trends"
}`;

      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: "You are a conversation analyst. Analyze customer conversations and provide structured insights. Return valid JSON only." },
          { role: "user", content: analysisPrompt }
        ],
        response_format: { type: "json_object" },
        max_tokens: 1000
      });
      
      const analysis = JSON.parse(response.choices[0].message.content || '{}');
      
      res.json(analysis);
    } catch (error: any) {
      console.error('[Group Admin] Error fetching conversation analysis:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Group Admin: Get leads/conversations count for a specific account
  app.get("/api/group-admin/groups/:groupId/accounts/:accountId/stats", requireAuth, requireGroupAdmin, async (req, res) => {
    try {
      const { groupId, accountId } = req.params;
      const { fromDate, toDate } = req.query;
      
      // Verify user has permission for this group
      const permissions = await getGroupAdminPermissions(req.user!.id, groupId);
      if (!permissions) {
        return res.status(403).json({ error: "Access denied to this group" });
      }
      
      if (!permissions.canViewAnalytics) {
        return res.status(403).json({ error: "No permission to view analytics" });
      }
      
      // Verify account belongs to this group
      const accountIds = await getGroupAdminAccountIdsForGroup(req.user!.id, groupId);
      if (!accountIds.includes(accountId)) {
        return res.status(403).json({ error: "Account not in this group" });
      }
      
      const dateFromStr = fromDate as string | undefined;
      const dateToStr = toDate as string | undefined;
      
      // Get leads count using the correct method
      const leadsResult = await storage.getLeadsPaginated(accountId, {
        fromDate: dateFromStr,
        toDate: dateToStr,
      });
      
      // Get conversations count
      const conversationsArray = await storage.getConversationsByBusinessAccount(
        accountId,
        dateFromStr,
        dateToStr
      );
      const conversationsCount = conversationsArray.length;
      
      // Get products count
      const products = await storage.getAllProducts(accountId);
      
      res.json({
        leads: leadsResult.total || 0,
        conversations: conversationsCount,
        products: products.length,
        conversionRate: conversationsCount > 0 
          ? ((leadsResult.total / conversationsCount) * 100).toFixed(1)
          : '0.0'
      });
    } catch (error: any) {
      console.error('[Group Admin] Error fetching account stats:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // SUPERADMIN: ACCOUNT IMPERSONATION
  // =============================================================================

  // SuperAdmin: Get current impersonation status (MUST be before :businessAccountId route)
  app.get("/api/super-admin/impersonate/status", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const activeAccountId = req.user!.activeBusinessAccountId;
      
      if (!activeAccountId) {
        return res.json({
          isImpersonating: false,
          impersonating: null,
        });
      }
      
      // Get the business account details
      const businessAccount = await storage.getBusinessAccount(activeAccountId);
      
      res.json({
        isImpersonating: true,
        impersonating: businessAccount ? {
          businessAccountId: businessAccount.id,
          businessAccountName: businessAccount.name,
        } : null,
      });
    } catch (error: any) {
      console.error('[SuperAdmin Impersonate Status] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Exit impersonation mode (MUST be before :businessAccountId route)
  app.post("/api/super-admin/impersonate/exit", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      // Clear the active business account from the session
      await db.update(sessions).set({ activeBusinessAccountId: null }).where(eq(sessions.sessionToken, req.sessionToken!));
      
      console.log(`[SuperAdmin] User ${req.user!.username} exited impersonation mode`);
      
      res.json({
        success: true,
        message: "Exited impersonation mode",
      });
    } catch (error: any) {
      console.error('[SuperAdmin Impersonate Exit] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Start impersonating a business account (parameterized route must be LAST)
  app.post("/api/super-admin/impersonate/:businessAccountId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { businessAccountId } = req.params;
      
      // Verify business account exists
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }
      
      // Update session with the impersonated business account
      const { updateSessionActiveAccount } = await import("./auth");
      await updateSessionActiveAccount(req.sessionToken!, businessAccountId);
      
      console.log(`[SuperAdmin] User ${req.user!.username} started impersonating account: ${businessAccount.name} (${businessAccountId})`);
      
      res.json({
        success: true,
        message: `Now viewing as ${businessAccount.name}`,
        impersonating: {
          businessAccountId: businessAccount.id,
          businessAccountName: businessAccount.name,
        }
      });
    } catch (error: any) {
      console.error('[SuperAdmin Impersonate] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // DEMO PAGES - SuperAdmin Routes
  // =============================================================================

  // Helper: Generate secure random token for demo pages
  function generateDemoToken(): string {
    return randomBytes(32).toString('hex');
  }

  // SuperAdmin: Create a new demo page
  app.post("/api/super-admin/demo-pages", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { businessAccountId, title, description, appearance, expiresAt } = req.body;
      const userId = req.user!.id;

      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account ID is required" });
      }

      // Verify business account exists
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Generate unique token
      const token = generateDemoToken();

      const demoPage = await storage.createDemoPage({
        businessAccountId,
        token,
        title: title || null,
        description: description || null,
        appearance: appearance || null,
        isActive: "true",
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        createdBy: userId,
      });

      res.status(201).json(demoPage);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get all demo pages
  app.get("/api/super-admin/demo-pages", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const demoPages = await storage.getAllDemoPages();
      res.json(demoPages);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get specific demo page
  app.get("/api/super-admin/demo-pages/:id", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const demoPage = await storage.getDemoPage(id);
      
      if (!demoPage) {
        return res.status(404).json({ error: "Demo page not found" });
      }

      res.json(demoPage);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Update demo page
  app.patch("/api/super-admin/demo-pages/:id", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;
      const { title, description, appearance, isActive, expiresAt, businessAccountId } = req.body;

      // Verify demo page exists
      const existing = await storage.getDemoPage(id);
      if (!existing) {
        return res.status(404).json({ error: "Demo page not found" });
      }

      // If updating businessAccountId, verify it exists
      if (businessAccountId !== undefined) {
        const businessAccount = await storage.getBusinessAccount(businessAccountId);
        if (!businessAccount) {
          return res.status(404).json({ error: "Business account not found" });
        }
      }

      const updates: any = {};
      if (title !== undefined) updates.title = title;
      if (description !== undefined) updates.description = description;
      if (appearance !== undefined) updates.appearance = appearance;
      if (businessAccountId !== undefined) updates.businessAccountId = businessAccountId;
      if (isActive !== undefined) {
        if (typeof isActive !== "boolean") {
          return res.status(400).json({ error: "isActive must be a boolean" });
        }
        updates.isActive = isActive ? "true" : "false";
      }
      if (expiresAt !== undefined) {
        updates.expiresAt = expiresAt ? new Date(expiresAt) : null;
      }

      const updated = await storage.updateDemoPage(id, updates);
      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Regenerate demo page token
  app.post("/api/super-admin/demo-pages/:id/regenerate-token", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;

      // Verify demo page exists
      const existing = await storage.getDemoPage(id);
      if (!existing) {
        return res.status(404).json({ error: "Demo page not found" });
      }

      // Generate new token
      const newToken = generateDemoToken();
      const updated = await storage.regenerateDemoPageToken(id, newToken);

      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Delete demo page
  app.delete("/api/super-admin/demo-pages/:id", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { id } = req.params;

      // Verify demo page exists
      const existing = await storage.getDemoPage(id);
      if (!existing) {
        return res.status(404).json({ error: "Demo page not found" });
      }

      await storage.deleteDemoPage(id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // =============================================================================
  // DEMO PAGES - Public Routes
  // =============================================================================

  // Public: Get demo page by token (no authentication required)
  app.get("/api/demo/by-token/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const demoPage = await storage.getDemoPageByToken(token);
      
      if (!demoPage) {
        return res.status(404).json({ error: "Demo page not found" });
      }

      // Check if demo page is active
      if (demoPage.isActive !== "true") {
        return res.status(404).json({ error: "Demo page not found" });
      }

      // Check if demo page has expired
      if (demoPage.expiresAt && new Date(demoPage.expiresAt) < new Date()) {
        return res.status(404).json({ error: "Demo page has expired" });
      }

      // Update last viewed timestamp
      await storage.updateDemoPageLastViewed(token);

      // Fetch business account and website analysis data
      const businessAccount = await storage.getBusinessAccount(demoPage.businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const websiteAnalysis = await storage.getWebsiteAnalysis(demoPage.businessAccountId);
      const widgetSettings = await storage.getWidgetSettings(demoPage.businessAccountId);

      // Return sanitized data (exclude sensitive fields)
      res.json({
        id: demoPage.id,
        title: demoPage.title || businessAccount.name,
        description: demoPage.description || businessAccount.description,
        appearance: demoPage.appearance ? JSON.parse(demoPage.appearance) : null,
        businessAccount: {
          id: businessAccount.id,
          name: businessAccount.name,
          website: businessAccount.website,
          description: businessAccount.description,
        },
        websiteAnalysis: websiteAnalysis ? {
          analyzedContent: websiteAnalysis.analyzedContent ? JSON.parse(websiteAnalysis.analyzedContent) : null,
        } : null,
        widgetSettings: widgetSettings ? {
          chatColor: widgetSettings.chatColor,
          chatColorEnd: widgetSettings.chatColorEnd,
          widgetHeaderText: widgetSettings.widgetHeaderText,
          buttonStyle: widgetSettings.buttonStyle,
          buttonAnimation: widgetSettings.buttonAnimation,
        } : null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Business User: Get or create public chat link
  app.get("/api/public-chat-link", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      const link = await storage.getOrCreatePublicChatLink(businessAccountId);
      
      // Return the link with the full URL using production domain
      const baseUrl = 'https://portal.aichroney.com';
      
      res.json({
        ...link,
        url: `${baseUrl}/public-chat/${link.token}`
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Business User: Toggle public chat link status
  app.patch("/api/public-chat-link/toggle", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      const link = await storage.togglePublicChatLinkStatus(businessAccountId);
      
      const baseUrl = 'https://portal.aichroney.com';
      
      res.json({
        ...link,
        url: `${baseUrl}/public-chat/${link.token}`
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Business User: Regenerate public chat link token
  app.post("/api/public-chat-link/regenerate", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      // Generate new random token
      const newToken = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
      
      const link = await storage.regeneratePublicChatLinkToken(businessAccountId, newToken);
      
      const baseUrl = 'https://portal.aichroney.com';
      
      res.json({
        ...link,
        url: `${baseUrl}/public-chat/${link.token}`
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Business User: Update public chat link password
  app.patch("/api/public-chat-link/password", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { password } = req.body;

      // Password can be null/empty to remove protection, or a string to set it
      const updatedLink = await storage.updatePublicChatLinkPassword(businessAccountId, password || null);
      
      const baseUrl = 'https://portal.aichroney.com';
      
      res.json({
        ...updatedLink,
        url: `${baseUrl}/public-chat/${updatedLink.token}`
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Verify public chat password
  app.post("/api/public-chat/:token/verify-password", async (req, res) => {
    try {
      const { token } = req.params;
      const { password } = req.body;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled", verified: false });
      }

      // If no password is set on the link, allow access
      if (!link.password) {
        // Set signed verification cookie even for links without password
        res.cookie(`public_chat_verified_${token}`, 'true', {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          signed: true,
          maxAge: 24 * 60 * 60 * 1000 // 24 hours
        });
        return res.json({ verified: true });
      }

      // Check if provided password matches
      if (password === link.password) {
        // Set signed verification cookie to track successful password verification
        res.cookie(`public_chat_verified_${token}`, 'true', {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'strict',
          signed: true,
          maxAge: 24 * 60 * 60 * 1000 // 24 hours
        });
        return res.json({ verified: true });
      }

      return res.status(401).json({ verified: false, error: "Incorrect password" });
    } catch (error: any) {
      res.status(500).json({ error: error.message, verified: false });
    }
  });

  // ===========================================
  // CONVERSATION JOURNEYS API
  // ===========================================

  // Get all journeys for business account
  app.get("/api/journeys", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      const journeys = await storage.getAllJourneys(businessAccountId);
      res.json(journeys);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get single journey with steps
  app.get("/api/journeys/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;

      const journey = await storage.getJourney(id, businessAccountId);
      if (!journey) {
        return res.status(404).json({ error: "Journey not found" });
      }

      const steps = await storage.getJourneySteps(id);
      
      res.json({ ...journey, steps });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Parse conversation script with AI
  app.post("/api/journeys/parse-script", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { script } = req.body;

      if (!script || typeof script !== 'string' || script.trim().length === 0) {
        return res.status(400).json({ error: "Script is required" });
      }

      // Get OpenAI API key
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured" });
      }

      const openai = new OpenAI({ apiKey: openaiApiKey });

      // Use GPT-4o to analyze the script
      const completion = await openai.chat.completions.create({
        model: "gpt-4o",
        messages: [
          {
            role: "system",
            content: `You are an expert at analyzing conversation scripts and extracting structured data for chatbot training.

Analyze the provided conversation script and extract:
1. Journey name - a clear, concise name for this conversation flow
2. Description - what this journey accomplishes
3. Steps - each question in the conversation flow with:
   - questionText: the question to ask
   - isRequired: whether it's required (default true)
   - toolTrigger: if it should trigger a tool like "capture_lead", "book_appointment", "get_products", or null
4. Trigger keywords - words/phrases that should auto-start this journey
5. Conversational guidelines - the tone, acknowledgment patterns, and style guide for the AI to follow during this journey

Return a JSON object with this exact structure:
{
  "journeyName": "string",
  "description": "string", 
  "steps": [
    {
      "questionText": "string",
      "isRequired": true,
      "toolTrigger": "capture_lead" | "book_appointment" | "get_products" | null
    }
  ],
  "triggerKeywords": ["keyword1", "keyword2"],
  "conversationalGuidelines": "string - detailed instructions for AI tone and behavior"
}

Important:
- Extract acknowledgment patterns (like "Okay!", "Alright!", "Got it!") into conversational guidelines
- Identify where lead capture should happen (typically when asking for contact info)
- Keep questions concise and natural
- Preserve the conversational flow and sequence`
          },
          {
            role: "user",
            content: `Analyze this conversation script:\n\n${script}`
          }
        ],
        response_format: { type: "json_object" },
        temperature: 0.3,
      });

      const parsed = JSON.parse(completion.choices[0].message.content || "{}");

      // Validate the parsed response
      if (!parsed.journeyName || typeof parsed.journeyName !== 'string') {
        return res.status(400).json({ 
          error: "Invalid script analysis: Journey name is missing or invalid. Please provide a clearer conversation script." 
        });
      }

      if (!parsed.description || typeof parsed.description !== 'string') {
        return res.status(400).json({ 
          error: "Invalid script analysis: Description is missing or invalid. Please provide more context in your script." 
        });
      }

      if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
        return res.status(400).json({ 
          error: "Invalid script analysis: No conversation steps found. Please ensure your script contains clear questions." 
        });
      }

      // Validate each step
      for (let i = 0; i < parsed.steps.length; i++) {
        const step = parsed.steps[i];
        if (!step.questionText || typeof step.questionText !== 'string') {
          return res.status(400).json({ 
            error: `Invalid script analysis: Step ${i + 1} is missing a question. Please review your script.` 
          });
        }
        if (typeof step.isRequired !== 'boolean') {
          step.isRequired = true; // Default to required
        }
        if (step.toolTrigger && !['capture_lead', 'book_appointment', 'get_products'].includes(step.toolTrigger)) {
          step.toolTrigger = null; // Reset invalid tool triggers
        }
      }

      // Ensure trigger keywords is an array
      if (!Array.isArray(parsed.triggerKeywords)) {
        parsed.triggerKeywords = [];
      }

      // Ensure conversational guidelines exists
      if (typeof parsed.conversationalGuidelines !== 'string') {
        parsed.conversationalGuidelines = "";
      }

      res.json(parsed);
    } catch (error: any) {
      console.error('[Script Parser] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Create new journey
  app.post("/api/journeys", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      console.log('[Journey Create] Request body:', JSON.stringify(req.body, null, 2));
      const validatedJourney = insertConversationJourneySchema.parse(req.body);
      console.log('[Journey Create] Validation successful');
      
      const journey = await storage.createJourney({
        ...validatedJourney,
        businessAccountId
      });

      // Invalidate journey cache so new journey is recognized
      journeyService.invalidateJourneyCache(businessAccountId);

      res.json(journey);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        console.error('[Journey Create] Validation error:', JSON.stringify(error.errors, null, 2));
        return res.status(400).json({ error: "Invalid journey data", details: error.errors });
      }
      console.error('[Journey Create] Error:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  // Update journey
  app.put("/api/journeys/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;

      const journey = await storage.updateJourney(id, businessAccountId, req.body);
      
      // Invalidate journey cache if status changed
      journeyService.invalidateJourneyCache(businessAccountId);
      
      res.json(journey);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete journey
  app.delete("/api/journeys/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;

      await storage.deleteJourney(id, businessAccountId);
      
      // Invalidate journey cache after deletion
      journeyService.invalidateJourneyCache(businessAccountId);
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Create journey step
  app.post("/api/journeys/:journeyId/steps", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { journeyId } = req.params;

      // Verify journey belongs to user's business account
      const journey = await storage.getJourney(journeyId, businessAccountId);
      if (!journey) {
        return res.status(404).json({ error: "Journey not found" });
      }

      console.log('[Step Create] Request body:', JSON.stringify(req.body, null, 2));
      const validatedStep = insertJourneyStepSchema.parse(req.body);
      console.log('[Step Create] Validation successful');
      
      const step = await storage.createJourneyStep({
        ...validatedStep,
        journeyId
      });

      // Invalidate journey cache when steps change
      journeyService.invalidateJourneyCache(businessAccountId);

      res.json(step);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        console.error('[Step Create] Validation error:', JSON.stringify(error.errors, null, 2));
        return res.status(400).json({ error: "Invalid step data", details: error.errors });
      }
      console.error('[Step Create] Error:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  // Update journey step
  app.put("/api/journeys/:journeyId/steps/:stepId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { journeyId, stepId } = req.params;

      // Verify journey belongs to user's business account
      const journey = await storage.getJourney(journeyId, businessAccountId);
      if (!journey) {
        return res.status(404).json({ error: "Journey not found" });
      }

      console.log('[Step Update] Request body:', JSON.stringify(req.body, null, 2));
      const step = await storage.updateJourneyStep(stepId, journeyId, req.body);
      console.log('[Step Update] Updated step branchingCondition:', step.branchingCondition);
      
      // Invalidate journey cache when steps change
      journeyService.invalidateJourneyCache(businessAccountId);
      
      res.json(step);
    } catch (error: any) {
      console.error('[Step Update] Error:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  // Delete journey step
  app.delete("/api/journeys/:journeyId/steps/:stepId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { journeyId, stepId } = req.params;

      // Verify journey belongs to user's business account
      const journey = await storage.getJourney(journeyId, businessAccountId);
      if (!journey) {
        return res.status(404).json({ error: "Journey not found" });
      }

      await storage.deleteJourneyStep(stepId, journeyId);
      
      // Invalidate journey cache when steps change
      journeyService.invalidateJourneyCache(businessAccountId);
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Reorder journey steps
  app.post("/api/journeys/:journeyId/steps/reorder", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { journeyId } = req.params;
      const { stepOrders } = req.body; // [{ id, stepOrder }, ...]

      // Verify journey belongs to user's business account
      const journey = await storage.getJourney(journeyId, businessAccountId);
      if (!journey) {
        return res.status(404).json({ error: "Journey not found" });
      }

      await storage.reorderJourneySteps(journeyId, stepOrders);
      
      // Invalidate journey cache when steps change
      journeyService.invalidateJourneyCache(businessAccountId);
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Start a journey in current conversation
  app.post("/api/journeys/:journeyId/start", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { journeyId } = req.params;

      // Verify journey belongs to user's business account
      const journey = await storage.getJourney(journeyId, businessAccountId);
      if (!journey) {
        return res.status(404).json({ error: "Journey not found" });
      }

      // Start the journey (journeyService already imported at top of file)
      const state = await journeyService.startJourney(user.id, businessAccountId, journeyId);
      
      if (!state) {
        return res.status(400).json({ error: "Failed to start journey" });
      }
      
      // Invalidate journey cache when journey is started
      journeyService.invalidateJourneyCache(businessAccountId);

      // Get the first question
      const firstStep = await journeyService.getCurrentStep(user.id, businessAccountId);
      
      res.json({
        success: true,
        journeyId,
        firstQuestion: firstStep?.questionText || null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get first step of a journey (widget-facing, no auth required)
  app.get("/api/journey/:journeyId/first-step", async (req, res) => {
    try {
      const { journeyId } = req.params;
      const { businessAccountId } = req.query;

      if (!businessAccountId || !journeyId) {
        return res.status(400).json({ error: 'Missing businessAccountId or journeyId' });
      }

      const journey = await storage.getJourney(journeyId, businessAccountId as string);
      if (!journey) {
        return res.status(404).json({ error: 'Journey not found' });
      }

      const steps = await storage.getJourneySteps(journeyId);
      if (!steps || steps.length === 0) {
        return res.status(404).json({ error: 'No steps found for this journey' });
      }

      const sortedSteps = steps.sort((a: any, b: any) => (a.stepOrder || 0) - (b.stepOrder || 0));
      const firstStep = sortedSteps[0];
      res.json({
        journeyId: journey.id,
        journeyName: journey.name,
        journeyType: journey.journeyType,
        formStep: {
          stepId: firstStep.id,
          questionText: firstStep.questionText,
          questionType: firstStep.questionType,
          isRequired: firstStep.isRequired,
          options: firstStep.options,
          stepType: firstStep.stepType || 'none',
          journeyId: journey.id,
        }
      });
    } catch (error: any) {
      console.error('[Journey] Error getting first step:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Submit form journey step (no AI involvement - direct step advancement)
  app.post("/api/journey/submit-step", async (req, res) => {
    try {
      const { conversationId, answer, businessAccountId, journeyId, visitorToken } = req.body;

      if (answer === undefined || !businessAccountId) {
        return res.status(400).json({ error: 'Missing answer or businessAccountId' });
      }

      let activeConversationId = conversationId;
      let journeyJustStarted = false;

      // If no conversationId, we need to create a conversation and start the journey
      if (!activeConversationId && journeyId) {
        console.log('[Form Journey] No conversation - creating new one for form journey');
        
        const widgetUserId = `widget_${crypto.randomUUID()}`;
        const newConversation = await storage.createConversation({
          businessAccountId,
          userId: widgetUserId,
          visitorToken: visitorToken || null,
        });
        activeConversationId = newConversation.id;
        
        const journeyState = await journeyService.startJourney(
          activeConversationId,
          widgetUserId,
          businessAccountId,
          journeyId,
          true
        );
        journeyJustStarted = true;
        
        if (!journeyState) {
          console.log('[Form Journey] Failed to start journey - journey not found');
          return res.status(400).json({ error: 'Journey not found' });
        }
        
        console.log('[Form Journey] Created conversation:', activeConversationId);
      }

      if (!activeConversationId) {
        return res.status(400).json({ error: 'Missing conversationId or journeyId' });
      }

      // If conversationId exists but no active journey session, start the journey explicitly
      // Skip this if we just started the journey above
      if (journeyId && !journeyJustStarted) {
        const existingStep = await journeyService.getFormStepData(activeConversationId);
        if (!existingStep) {
          console.log('[Form Journey] No active journey session found - starting journey explicitly:', journeyId);
          const conversation = await storage.getConversation(activeConversationId);
          const userId = conversation?.userId || `widget_${crypto.randomUUID()}`;
          const journeyState = await journeyService.startJourney(activeConversationId, userId, businessAccountId, journeyId, true);
          if (!journeyState) {
            return res.status(400).json({ error: 'Journey not found' });
          }
        }
      }

      // Get current form step data BEFORE submitting (to capture the question)
      const currentStep = await journeyService.getFormStepData(activeConversationId);

      // Server-side validation for phone fields
      if (currentStep && answer && currentStep.questionType === 'phone') {
        const cleanPhone = answer.replace(/\D/g, '');
        if (cleanPhone.length !== 10) {
          return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
        }
      }

      // Submit the form step and get next step
      const result = await journeyService.submitFormStepAndGetNext(activeConversationId, answer);

      if (!result.success) {
        return res.status(400).json({ error: 'Failed to submit step - no active form journey' });
      }

      // Save messages to conversation for visibility in admin panel (non-blocking)
      try {
        // Save the question as assistant message (if we have it, otherwise use a fallback)
        const questionText = currentStep?.questionText || 'Form question';
        await storage.createMessage({
          conversationId: activeConversationId,
          role: 'assistant',
          content: questionText
        });
        
        // Save the user's answer as user message
        await storage.createMessage({
          conversationId: activeConversationId,
          role: 'user',
          content: answer
        });
        
        // If journey completed, save completion message
        if (result.completed && result.completionMessage) {
          await storage.createMessage({
            conversationId: activeConversationId,
            role: 'assistant',
            content: result.completionMessage
          });
        }
      } catch (msgError) {
        console.error('[Form Journey] Error saving messages:', msgError);
      }

      // Auto-create lead when form journey completes with contact data
      if (result.completed) {
        try {
          const [sessionData] = await db
            .select()
            .from(journeySessions)
            .where(eq(journeySessions.conversationId, activeConversationId))
            .orderBy(desc(journeySessions.createdAt))
            .limit(1);
          const resolvedJourneyId = journeyId || sessionData?.journeyId;
          console.log('[Form Journey] Lead creation check - journeyId:', resolvedJourneyId, 'sessionId:', sessionData?.id);
          if (sessionData && resolvedJourneyId) {
            const steps = await storage.getJourneySteps(resolvedJourneyId);
            const responses = await db
              .select({ questionType: journeySteps.questionType, response: journeyResponses.response })
              .from(journeyResponses)
              .innerJoin(journeySteps, eq(journeyResponses.stepId, journeySteps.id))
              .where(eq(journeyResponses.sessionId, sessionData.id));

            let phone: string | null = null;
            let email: string | null = null;
            let name: string | null = null;

            for (const r of responses) {
              if (r.questionType === 'phone' && r.response) phone = r.response;
              else if (r.questionType === 'email' && r.response) email = r.response;
              else if (r.questionType === 'text' && !name && r.response) {
                const stepInfo = steps.find(s => s.questionType === 'text');
                if (stepInfo && stepInfo.questionText.toLowerCase().includes('name')) {
                  name = r.response;
                }
              }
            }

            if (phone || email) {
              const normalizedPhone = phone ? phone.replace(/\D/g, '').slice(-10) : null;
              const normalizedEmail = email ? email.trim().toLowerCase() : null;

              const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
              let existingLead = null;

              if (normalizedPhone) {
                const recentLeads = await db
                  .select().from(leads)
                  .where(and(
                    eq(leads.businessAccountId, businessAccountId),
                    gte(leads.createdAt, twentyFourHoursAgo),
                    isNotNull(leads.phone)
                  )).limit(50);
                existingLead = recentLeads.find(l => l.phone && l.phone.replace(/\D/g, '').slice(-10) === normalizedPhone) || null;
              }
              if (!existingLead && normalizedEmail) {
                const [found] = await db
                  .select().from(leads)
                  .where(and(
                    eq(leads.businessAccountId, businessAccountId),
                    gte(leads.createdAt, twentyFourHoursAgo),
                    sql`LOWER(TRIM(${leads.email})) = ${normalizedEmail}`
                  )).limit(1);
                existingLead = found || null;
              }

              if (!existingLead) {
                let visitorCity: string | null = null;
                try {
                  const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || 
                                  req.socket.remoteAddress || 
                                  'unknown';
                  if (clientIp && clientIp !== 'unknown' && !clientIp.startsWith('127.') && !clientIp.startsWith('192.168.') && !clientIp.startsWith('10.') && !clientIp.startsWith('::1')) {
                    const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,city`);
                    if (geoResponse.ok) {
                      const geoData = await geoResponse.json();
                      if (geoData.status === 'success' && geoData.city) {
                        visitorCity = geoData.city;
                        console.log(`[Form Journey] Geo-located visitor: ${visitorCity}`);
                      }
                    }
                  }
                } catch (geoError) {
                  console.warn('[Form Journey] Geolocation failed:', geoError);
                }

                const lead = await storage.createLead({
                  businessAccountId,
                  name: name || null,
                  phone: phone || null,
                  email: email || null,
                  source: 'journey_form',
                  notes: 'Captured via Journey Form',
                  status: 'new',
                  topicsOfInterest: ['Via Journey Form'],
                  city: visitorCity,
                });
                console.log('[Form Journey] Lead auto-created:', lead.id, 'phone:', phone, 'email:', email, 'city:', visitorCity);
              } else {
                console.log('[Form Journey] Duplicate lead within 24h, skipping:', existingLead.id);
              }
            }
          }
        } catch (leadError) {
          console.error('[Form Journey] Error auto-creating lead:', leadError);
        }
      }

      // Include the conversationId in response so frontend can track it
      res.json({ ...result, conversationId: activeConversationId });
    } catch (error: any) {
      console.error('[Form Journey] Error submitting step:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Stop/reset current journey
  app.post("/api/journeys/stop", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      // journeyService already imported at top of file
      journeyService.resetJourney(user.id, businessAccountId);
      
      // Invalidate journey cache when journey is stopped
      journeyService.invalidateJourneyCache(businessAccountId);
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // ===========================================
  // GUIDANCE CAMPAIGNS API
  // ===========================================

  // Get all guidance campaigns for business account
  app.get("/api/guidance-campaigns", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      
      const campaigns = await storage.getGuidanceCampaigns(businessAccountId);
      
      // Fetch rule counts for each campaign
      const campaignsWithCounts = await Promise.all(
        campaigns.map(async (campaign) => {
          const ruleCount = await storage.getGuidanceCampaignRuleCount(campaign.id);
          return { ...campaign, ruleCount };
        })
      );
      
      res.json(campaignsWithCounts);
    } catch (error: any) {
      console.error('[Guidance Campaigns] Error fetching campaigns:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Get single guidance campaign with its rules
  app.get("/api/guidance-campaigns/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      
      const campaign = await storage.getGuidanceCampaign(id, businessAccountId);
      if (!campaign) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      
      const rules = await storage.getProactiveGuidanceRulesByCampaign(id, businessAccountId);
      res.json({ ...campaign, rules });
    } catch (error: any) {
      console.error('[Guidance Campaigns] Error fetching campaign:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Create guidance campaign
  app.post("/api/guidance-campaigns", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { name, description, isActive } = req.body;
      
      if (!name) {
        return res.status(400).json({ error: "Campaign name is required" });
      }
      
      const campaign = await storage.createGuidanceCampaign({
        businessAccountId,
        name,
        description,
        isActive: isActive ?? "true"
      });
      
      res.status(201).json(campaign);
    } catch (error: any) {
      console.error('[Guidance Campaigns] Error creating campaign:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Update guidance campaign
  app.put("/api/guidance-campaigns/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      const { name, description, isActive, showHeader, widgetSize, voiceModeEnabled, voiceModePosition } = req.body;
      
      const existing = await storage.getGuidanceCampaign(id, businessAccountId);
      if (!existing) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      
      const campaign = await storage.updateGuidanceCampaign(id, businessAccountId, {
        name,
        description,
        isActive,
        showHeader,
        widgetSize,
        voiceModeEnabled,
        voiceModePosition
      });
      
      res.json(campaign);
    } catch (error: any) {
      console.error('[Guidance Campaigns] Error updating campaign:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Delete guidance campaign
  app.delete("/api/guidance-campaigns/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      
      const existing = await storage.getGuidanceCampaign(id, businessAccountId);
      if (!existing) {
        return res.status(404).json({ error: "Campaign not found" });
      }
      
      await storage.deleteGuidanceCampaign(id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Guidance Campaigns] Error deleting campaign:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // ===========================================
  // PROACTIVE GUIDANCE RULES API
  // ===========================================

  // Get all proactive guidance rules for business account
  app.get("/api/proactive-guidance-rules", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      
      const rules = await storage.getProactiveGuidanceRules(businessAccountId);
      res.json(rules);
    } catch (error: any) {
      console.error('[Proactive Guidance] Error fetching rules:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Get single proactive guidance rule
  app.get("/api/proactive-guidance-rules/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      
      const rule = await storage.getProactiveGuidanceRule(id, businessAccountId);
      if (!rule) {
        return res.status(404).json({ error: "Rule not found" });
      }
      res.json(rule);
    } catch (error: any) {
      console.error('[Proactive Guidance] Error fetching rule:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Create proactive guidance rule
  app.post("/api/proactive-guidance-rules", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { name, urlPattern, message, conversationStarters, isActive, priority, campaignId } = req.body;
      
      if (!name || !urlPattern || !message) {
        return res.status(400).json({ error: "Name, URL pattern, and message are required" });
      }
      
      const rule = await storage.createProactiveGuidanceRule({
        businessAccountId,
        campaignId: campaignId || null,
        name,
        urlPattern,
        message,
        conversationStarters,
        isActive: isActive ?? "true",
        priority: priority ?? 0
      });
      
      res.status(201).json(rule);
    } catch (error: any) {
      console.error('[Proactive Guidance] Error creating rule:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Update proactive guidance rule
  app.put("/api/proactive-guidance-rules/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      const { name, urlPattern, message, conversationStarters, isActive, priority, campaignId } = req.body;
      
      const existing = await storage.getProactiveGuidanceRule(id, businessAccountId);
      if (!existing) {
        return res.status(404).json({ error: "Rule not found" });
      }
      
      const rule = await storage.updateProactiveGuidanceRule(id, businessAccountId, {
        name,
        urlPattern,
        message,
        conversationStarters,
        isActive,
        priority,
        campaignId
      });
      
      res.json(rule);
    } catch (error: any) {
      console.error('[Proactive Guidance] Error updating rule:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Delete proactive guidance rule
  app.delete("/api/proactive-guidance-rules/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      
      const existing = await storage.getProactiveGuidanceRule(id, businessAccountId);
      if (!existing) {
        return res.status(404).json({ error: "Rule not found" });
      }
      
      await storage.deleteProactiveGuidanceRule(id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Proactive Guidance] Error deleting rule:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public endpoint for widget to fetch active proactive guidance rules
  app.get("/api/public/proactive-guidance-rules/:businessAccountId", async (req, res) => {
    try {
      const { businessAccountId } = req.params;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account ID is required" });
      }
      
      const rules = await storage.getActiveProactiveGuidanceRules(businessAccountId);
      res.json(rules);
    } catch (error: any) {
      console.error('[Proactive Guidance] Error fetching public rules:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public endpoint for guidance chatbot to find matching rule by URL
  app.get("/api/public/proactive-guidance-match/:businessAccountId", async (req, res) => {
    try {
      const { businessAccountId } = req.params;
      const { url } = req.query;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account ID is required" });
      }
      
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ error: "URL is required" });
      }
      
      const rules = await storage.getActiveProactiveGuidanceRules(businessAccountId);
      
      // Find matching rule using same logic as widget
      let matchingRule = null;
      for (const rule of rules) {
        const pattern = rule.urlPattern;
        let isMatch = false;
        
        // Exact match
        if (pattern === url) {
          isMatch = true;
        }
        
        // Wildcard pattern match
        if (!isMatch && pattern.includes('*')) {
          const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
          const regexPattern = escaped.replace(/\*/g, '.*');
          const regex = new RegExp('^' + regexPattern + '$');
          if (regex.test(url)) {
            isMatch = true;
          }
        }
        
        // Prefix match
        if (!isMatch && url.startsWith(pattern)) {
          isMatch = true;
        }
        
        if (isMatch) {
          matchingRule = rule;
          break;
        }
      }
      
      res.json(matchingRule);
    } catch (error: any) {
      console.error('[Proactive Guidance] Error matching rule:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public endpoint to check if a guidance campaign is active
  app.get("/api/public/guidance-campaign-status/:campaignId", async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    try {
      const { campaignId } = req.params;
      const { businessAccountId } = req.query;
      
      if (!campaignId) {
        return res.status(400).json({ error: "Campaign ID is required" });
      }
      
      if (!businessAccountId || typeof businessAccountId !== 'string') {
        return res.status(400).json({ error: "Business account ID is required" });
      }
      
      const campaign = await storage.getGuidanceCampaign(campaignId, businessAccountId);
      
      if (!campaign) {
        return res.json({ isActive: false, exists: false, showHeader: false });
      }
      
      res.json({ 
        isActive: campaign.isActive === "true", 
        exists: true,
        name: campaign.name,
        showHeader: campaign.showHeader === "true",
        widgetSize: campaign.widgetSize || "half",
        voiceModeEnabled: campaign.voiceModeEnabled === "true",
        voiceModePosition: campaign.voiceModePosition || "in-chat"
      });
    } catch (error: any) {
      console.error('[Guidance Campaign] Error checking campaign status:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // ==================== AI SUGGESTIONS ENDPOINTS ====================
  
  // Get all AI suggestions for business account
  app.get("/api/ai-suggestions", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { status } = req.query; // Optional filter: 'pending', 'accepted', 'dismissed'

      const { aiSuggestions } = await import('@shared/schema');
      const { eq, and, desc } = await import('drizzle-orm');

      let conditions: any[] = [eq(aiSuggestions.businessAccountId, businessAccountId)];
      
      if (status && typeof status === 'string') {
        conditions.push(eq(aiSuggestions.status, status));
      }

      const suggestions = await db
        .select()
        .from(aiSuggestions)
        .where(and(...conditions))
        .orderBy(desc(aiSuggestions.createdAt));

      res.json(suggestions);
    } catch (error: any) {
      console.error('[AI Suggestions] Error fetching suggestions:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Get AI suggestion statistics
  app.get("/api/ai-suggestions/stats", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;

      const { aiSuggestions } = await import('@shared/schema');
      const { eq, and, count, sql } = await import('drizzle-orm');

      const stats = await db
        .select({
          total: count(),
          status: aiSuggestions.status,
        })
        .from(aiSuggestions)
        .where(eq(aiSuggestions.businessAccountId, businessAccountId))
        .groupBy(aiSuggestions.status);

      const result = {
        pending: 0,
        accepted: 0,
        dismissed: 0,
      };

      stats.forEach((stat: any) => {
        if (stat.status === 'pending') result.pending = Number(stat.total);
        if (stat.status === 'accepted') result.accepted = Number(stat.total);
        if (stat.status === 'dismissed') result.dismissed = Number(stat.total);
      });

      res.json(result);
    } catch (error: any) {
      console.error('[AI Suggestions] Error fetching stats:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Trigger AI analysis to generate suggestions
  app.post("/api/ai-suggestions/analyze", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { daysBack = 7 } = req.body;

      // Check if OpenAI key exists
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ 
          error: "OpenAI API key not configured. Please add your API key in Settings to enable AI analysis." 
        });
      }

      console.log(`[AI Suggestions] Starting analysis for business: ${businessAccountId}`);

      // Delete all old pending suggestions before running fresh analysis
      const { aiSuggestions: aiSuggestionsSchema } = await import('@shared/schema');
      const { eq, and } = await import('drizzle-orm');
      
      const deleteResult = await db
        .delete(aiSuggestionsSchema)
        .where(and(
          eq(aiSuggestionsSchema.businessAccountId, businessAccountId),
          eq(aiSuggestionsSchema.status, 'pending')
        ));
      
      console.log(`[AI Suggestions] Deleted old pending suggestions for fresh analysis`);

      // Run analysis
      const analysisResult = await conversationAnalyzer.analyzeConversations(businessAccountId, daysBack);
      
      // Save suggestions to database
      await conversationAnalyzer.saveSuggestions(businessAccountId, analysisResult);

      res.json({
        success: true,
        summary: {
          faqSuggestions: analysisResult.faqSuggestions.length,
          trainingSuggestions: analysisResult.trainingSuggestions.length,
          journeySuggestions: analysisResult.journeySuggestions.length,
          productSuggestions: analysisResult.productSuggestions.length,
        }
      });
    } catch (error: any) {
      console.error('[AI Suggestions] Error during analysis:', error);
      const statusCode = error.message?.includes('API key') ? 400 : 500;
      res.status(statusCode).json({ error: error.message });
    }
  });

  // Accept an AI suggestion and auto-implement it
  app.post("/api/ai-suggestions/:id/accept", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;

      const { aiSuggestions } = await import('@shared/schema');
      const { eq, and } = await import('drizzle-orm');

      // Get the suggestion
      const [suggestion] = await db
        .select()
        .from(aiSuggestions)
        .where(and(
          eq(aiSuggestions.id, id),
          eq(aiSuggestions.businessAccountId, businessAccountId)
        ))
        .limit(1);

      if (!suggestion) {
        return res.status(404).json({ error: "Suggestion not found" });
      }

      if (suggestion.status !== 'pending') {
        return res.status(400).json({ error: "Suggestion already processed" });
      }

      let implementedId: string | null = null;

      // Auto-implement based on type
      if (suggestion.type === 'faq') {
        // Create FAQ
        const content: any = suggestion.suggestedContent;
        const faq = await storage.createFaq({
          businessAccountId,
          question: content.question,
          answer: content.answer,
        });
        implementedId = faq.id;
        console.log('[AI Suggestions] Created FAQ:', faq.id);
      } else if (suggestion.type === 'training') {
        // Add training instruction
        const content: any = suggestion.suggestedContent;
        const widgetSettings = await storage.getWidgetSettings(businessAccountId);
        const currentInstructions = widgetSettings?.customInstructions || '';
        
        // Parse existing instructions
        let instructions: { id: string; text: string }[] = [];
        try {
          const parsed = JSON.parse(currentInstructions);
          if (Array.isArray(parsed)) {
            instructions = parsed;
          }
        } catch {
          // Legacy format - convert to array
          if (currentInstructions.trim()) {
            instructions = [{ id: randomUUID(), text: currentInstructions }];
          }
        }

        // Add new instruction
        instructions.push({
          id: randomUUID(),
          text: content.instruction,
        });

        // Update widget settings
        await storage.upsertWidgetSettings(businessAccountId, {
          customInstructions: JSON.stringify(instructions),
        });
        
        console.log('[AI Suggestions] Added training instruction');
      }

      // Update suggestion status
      await db
        .update(aiSuggestions)
        .set({
          status: 'accepted',
          acceptedAt: new Date(),
          acceptedBy: user.id,
          implementedId,
          updatedAt: new Date(),
        })
        .where(eq(aiSuggestions.id, id));

      res.json({ success: true, implementedId });
    } catch (error: any) {
      console.error('[AI Suggestions] Error accepting suggestion:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Dismiss an AI suggestion
  app.post("/api/ai-suggestions/:id/dismiss", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { id } = req.params;
      const { reason } = req.body;

      const { aiSuggestions } = await import('@shared/schema');
      const { eq, and } = await import('drizzle-orm');

      // Verify suggestion exists and belongs to this business
      const [suggestion] = await db
        .select()
        .from(aiSuggestions)
        .where(and(
          eq(aiSuggestions.id, id),
          eq(aiSuggestions.businessAccountId, businessAccountId)
        ))
        .limit(1);

      if (!suggestion) {
        return res.status(404).json({ error: "Suggestion not found" });
      }

      // Update suggestion status
      await db
        .update(aiSuggestions)
        .set({
          status: 'dismissed',
          dismissedAt: new Date(),
          dismissedBy: user.id,
          dismissReason: reason || null,
          updatedAt: new Date(),
        })
        .where(eq(aiSuggestions.id, id));

      res.json({ success: true });
    } catch (error: any) {
      console.error('[AI Suggestions] Error dismissing suggestion:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // LeadSquared CRM Integration Endpoints
  
  // Test LeadSquared connection
  app.post("/api/leadsquared/test-connection", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      let { accessKey, secretKey, region, customHost, useExistingSecret } = req.body;
      
      // If useExistingSecret flag is set, fetch stored credentials
      if (useExistingSecret) {
        const settings = await storage.getWidgetSettings(businessAccountId);
        if (!settings || !settings.leadsquaredSecretKey) {
          return res.status(400).json({ error: "No saved credentials found" });
        }
        
        // Use saved credentials for testing
        accessKey = settings.leadsquaredAccessKey;
        region = settings.leadsquaredRegion;
        customHost = settings.leadsquaredCustomHost;
        
        // Decrypt the stored secret key
        const { decrypt } = await import('./services/encryptionService');
        secretKey = decrypt(settings.leadsquaredSecretKey);
      }
      
      if (!accessKey || !secretKey || !region) {
        return res.status(400).json({ error: "Access key, secret key, and region are required" });
      }
      
      const { createLeadSquaredService } = await import('./services/leadsquaredService');
      const leadsquaredService = await createLeadSquaredService({
        accessKey,
        secretKey,
        region,
        customHost,
      });
      
      const result = await leadsquaredService.testConnection();
      
      if (result.success) {
        res.json({ success: true, message: result.message, userDetails: result.userDetails });
      } else {
        res.status(400).json({ success: false, error: result.message });
      }
    } catch (error: any) {
      console.error('[LeadSquared] Test connection error:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // Get LeadSquared settings
  app.get("/api/leadsquared/settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      
      const settings = await storage.getWidgetSettings(businessAccountId);
      
      if (!settings) {
        return res.json({ enabled: false });
      }
      
      // SECURITY: Never return actual secret key, only indicate if one exists
      // Client will send new secret only when user explicitly updates it
      res.json({
        enabled: settings.leadsquaredEnabled === 'true',
        accessKey: settings.leadsquaredAccessKey || null,
        secretKey: null, // Never return secret key to client
        region: settings.leadsquaredRegion || null,
        customHost: settings.leadsquaredCustomHost || null,
        hasCredentials: !!(settings.leadsquaredAccessKey && settings.leadsquaredSecretKey),
      });
    } catch (error: any) {
      console.error('[LeadSquared] Get settings error:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // Save LeadSquared settings
  app.post("/api/leadsquared/settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { accessKey, secretKey, region, customHost, enabled } = req.body;
      
      // Get existing settings
      const existingSettings = await storage.getWidgetSettings(businessAccountId);
      
      // Determine what to save
      // If secretKey is provided and not null, it means user is updating it
      // If secretKey is null, keep the existing encrypted secret
      const settingsUpdate: any = {
        leadsquaredAccessKey: accessKey || null,
        leadsquaredRegion: region || null,
        leadsquaredCustomHost: customHost || null,
        leadsquaredEnabled: enabled ? 'true' : 'false',
      };
      
      // Only update secret key if a new one is provided (not null/empty)
      if (secretKey) {
        const { encrypt } = await import('./services/encryptionService');
        settingsUpdate.leadsquaredSecretKey = encrypt(secretKey);
      } else if (existingSettings?.leadsquaredSecretKey) {
        // Keep existing encrypted secret
        settingsUpdate.leadsquaredSecretKey = existingSettings.leadsquaredSecretKey;
      }
      
      // Validate required fields when enabling
      if (enabled) {
        const hasAccessKey = accessKey || existingSettings?.leadsquaredAccessKey;
        const hasSecretKey = secretKey || existingSettings?.leadsquaredSecretKey;
        const hasRegion = region || existingSettings?.leadsquaredRegion;
        
        if (!hasAccessKey || !hasSecretKey || !hasRegion) {
          return res.status(400).json({ 
            error: "Access key, secret key, and region are required when enabling LeadSquared" 
          });
        }
      }
      
      await storage.upsertWidgetSettings(businessAccountId, settingsUpdate);
      
      console.log('[LeadSquared] Settings updated for business:', businessAccountId);
      
      res.json({ success: true, message: "LeadSquared settings saved successfully" });
    } catch (error: any) {
      console.error('[LeadSquared] Save settings error:', error);
      res.status(500).json({ error: error.message });
    }
  });
  
  // Manually sync a lead to LeadSquared
  app.post("/api/leadsquared/sync-lead/:leadId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      const { leadId } = req.params;
      
      // Get LeadSquared settings
      const settings = await storage.getWidgetSettings(businessAccountId);
      
      if (!settings || settings.leadsquaredEnabled !== 'true') {
        return res.status(400).json({ error: "LeadSquared integration is not enabled" });
      }
      
      if (!settings.leadsquaredAccessKey || !settings.leadsquaredSecretKey || !settings.leadsquaredRegion) {
        return res.status(400).json({ error: "LeadSquared credentials not configured" });
      }
      
      // SECURITY: Get the lead scoped to businessAccountId (prevents cross-tenant access)
      const lead = await storage.getLead(leadId, businessAccountId);
      
      if (!lead) {
        return res.status(404).json({ error: "Lead not found" });
      }
      
      // Get business account info
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      
      // Decrypt the secret key
      const { decrypt } = await import('./services/encryptionService');
      const decryptedSecretKey = decrypt(settings.leadsquaredSecretKey);
      
      // Create LeadSquared service
      const { createLeadSquaredService } = await import('./services/leadsquaredService');
      const leadsquaredService = await createLeadSquaredService({
        accessKey: settings.leadsquaredAccessKey,
        secretKey: decryptedSecretKey,
        region: settings.leadsquaredRegion as 'india' | 'us' | 'other',
        customHost: settings.leadsquaredCustomHost || undefined,
      });
      
      // Import extractUtmCampaign helper
      const { extractUtmCampaign } = await import('./services/leadsquaredService');
      
      // Get field mappings from database (dynamic, configurable)
      const fieldMappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
      
      // Build context for dynamic field mapping
      const leadContext = {
        lead: {
          name: lead.name || null,
          email: lead.email || null,
          phone: lead.phone || null,
          whatsapp: null,
          createdAt: lead.createdAt || null,
          sourceUrl: lead.sourceUrl || null,
        },
        session: {
          city: lead.city || null,
          utmCampaign: extractUtmCampaign(lead.sourceUrl),
          utmSource: null,
          utmMedium: null,
          pageUrl: lead.sourceUrl || null,
        },
        business: {
          name: businessAccount?.name || null,
          website: businessAccount?.website || null,
        }
      };
      
      console.log('[LeadSquared] Manual sync using dynamic field mappings, count:', fieldMappings.length);
      
      // Sync to LeadSquared with dynamic field mappings
      const result = await leadsquaredService.createLeadWithMappings(fieldMappings, leadContext);
      
      if (result.success) {
        // Update lead with sync status
        await storage.updateLead(leadId, businessAccountId, {
          leadsquaredSyncStatus: 'synced',
          leadsquaredSyncedAt: new Date(),
          leadsquaredLeadId: result.leadId,
          leadsquaredSyncError: null,
          leadsquaredSyncPayload: result.syncPayload || null,
        });
        
        console.log('[LeadSquared] Lead synced successfully:', leadId, '→', result.leadId);
        
        res.json({ success: true, message: result.message, leadsquaredLeadId: result.leadId });
      } else {
        // Update lead with error status
        await storage.updateLead(leadId, businessAccountId, {
          leadsquaredSyncStatus: 'failed',
          leadsquaredSyncError: result.message,
        });
        
        res.status(400).json({ success: false, error: result.message });
      }
    } catch (error: any) {
      console.error('[LeadSquared] Sync lead error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Bulk sync all leads to LeadSquared
  app.post("/api/leadsquared/sync-all", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const user = req.user!;
      const businessAccountId = user.businessAccountId!;
      
      // Get LeadSquared settings
      const settings = await storage.getWidgetSettings(businessAccountId);
      
      if (!settings || settings.leadsquaredEnabled !== 'true') {
        return res.status(400).json({ error: "LeadSquared integration is not enabled" });
      }
      
      if (!settings.leadsquaredAccessKey || !settings.leadsquaredSecretKey || !settings.leadsquaredRegion) {
        return res.status(400).json({ error: "LeadSquared credentials not configured" });
      }
      
      // Get all leads that haven't been synced yet or failed previously
      const allLeads = await storage.getAllLeads(businessAccountId);
      const leads = allLeads.filter(lead => 
        lead.leadsquaredSyncStatus !== 'synced'
      );
      
      if (leads.length === 0) {
        return res.json({ 
          success: true, 
          message: "All leads are already synced to LeadSquared",
          synced: 0,
          failed: 0,
          total: 0
        });
      }
      
      // Get business account info
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      
      // Decrypt the secret key
      const { decrypt } = await import('./services/encryptionService');
      const decryptedSecretKey = decrypt(settings.leadsquaredSecretKey);
      
      // Create LeadSquared service
      const { createLeadSquaredService } = await import('./services/leadsquaredService');
      const leadsquaredService = await createLeadSquaredService({
        accessKey: settings.leadsquaredAccessKey,
        secretKey: decryptedSecretKey,
        region: settings.leadsquaredRegion as 'india' | 'us' | 'other',
        customHost: settings.leadsquaredCustomHost || undefined,
      });
      
      // Import extractUtmCampaign helper
      const { extractUtmCampaign } = await import('./services/leadsquaredService');
      
      // Get field mappings from database (dynamic, configurable)
      const fieldMappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
      
      console.log('[LeadSquared] Bulk sync using dynamic field mappings, count:', fieldMappings.length);
      
      let syncedCount = 0;
      let failedCount = 0;
      const errors: string[] = [];
      
      // Sync each lead
      for (const lead of leads) {
        try {
          // Build context for each lead
          const leadContext = {
            lead: {
              name: lead.name || null,
              email: lead.email || null,
              phone: lead.phone || null,
              whatsapp: null,
              createdAt: lead.createdAt || null,
              sourceUrl: lead.sourceUrl || null,
            },
            session: {
              city: lead.city || null,
              utmCampaign: extractUtmCampaign(lead.sourceUrl),
              utmSource: null,
              utmMedium: null,
              pageUrl: lead.sourceUrl || null,
            },
            business: {
              name: businessAccount?.name || null,
              website: businessAccount?.website || null,
            }
          };
          
          const result = await leadsquaredService.createLeadWithMappings(fieldMappings, leadContext);
          
          if (result.success) {
            await storage.updateLead(lead.id, businessAccountId, {
              leadsquaredSyncStatus: 'synced',
              leadsquaredSyncedAt: new Date(),
              leadsquaredLeadId: result.leadId,
              leadsquaredSyncError: null,
              leadsquaredSyncPayload: result.syncPayload || null,
            });
            syncedCount++;
          } else {
            await storage.updateLead(lead.id, businessAccountId, {
              leadsquaredSyncStatus: 'failed',
              leadsquaredSyncError: result.message,
            });
            failedCount++;
            errors.push(`${lead.name || lead.email || lead.phone}: ${result.message}`);
          }
        } catch (syncError: any) {
          await storage.updateLead(lead.id, businessAccountId, {
            leadsquaredSyncStatus: 'failed',
            leadsquaredSyncError: syncError.message,
          });
          failedCount++;
          errors.push(`${lead.name || lead.email || lead.phone}: ${syncError.message}`);
        }
      }
      
      console.log(`[LeadSquared] Bulk sync completed: ${syncedCount} synced, ${failedCount} failed`);
      
      res.json({
        success: true,
        message: `Synced ${syncedCount} leads to LeadSquared${failedCount > 0 ? `, ${failedCount} failed` : ''}`,
        synced: syncedCount,
        failed: failedCount,
        total: leads.length,
        errors: errors.slice(0, 5), // Return first 5 errors only
      });
    } catch (error: any) {
      console.error('[LeadSquared] Bulk sync error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // LeadSquared Field Mappings CRUD
  app.get("/api/leadsquared/field-mappings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: 'Business account not found' });
      }
      const mappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
      
      // Seed defaults if no mappings exist and LeadSquared is enabled
      if (mappings.length === 0) {
        const widgetSettings = await storage.getWidgetSettings(businessAccountId);
        if (widgetSettings?.leadsquaredEnabled === 'true') {
          await storage.seedDefaultLeadsquaredFieldMappings(businessAccountId);
          const seededMappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
          return res.json(seededMappings);
        }
      }
      
      res.json(mappings);
    } catch (error: any) {
      console.error('[LeadSquared] Get field mappings error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/leadsquared/field-mappings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: 'Business account not found' });
      }
      const { leadsquaredField, sourceType, sourceField, customValue, displayName, isEnabled, sortOrder } = req.body;
      
      if (!leadsquaredField || !sourceType || !displayName) {
        return res.status(400).json({ error: 'leadsquaredField, sourceType, and displayName are required' });
      }
      
      if (sourceType === 'dynamic' && !sourceField) {
        return res.status(400).json({ error: 'sourceField is required for dynamic mappings' });
      }
      
      if (sourceType === 'custom' && !customValue) {
        return res.status(400).json({ error: 'customValue is required for custom mappings' });
      }
      
      const mapping = await storage.createLeadsquaredFieldMapping({
        businessAccountId,
        leadsquaredField,
        sourceType,
        sourceField: sourceType === 'dynamic' ? sourceField : null,
        customValue: sourceType === 'custom' ? customValue : null,
        displayName,
        isEnabled: isEnabled ?? 'true',
        sortOrder: sortOrder ?? 0,
      });
      
      res.json(mapping);
    } catch (error: any) {
      console.error('[LeadSquared] Create field mapping error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/leadsquared/field-mappings/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: 'Business account not found' });
      }
      const { id } = req.params;
      const { leadsquaredField, sourceType, sourceField, customValue, displayName, isEnabled, sortOrder } = req.body;
      
      const existing = await storage.getLeadsquaredFieldMapping(id, businessAccountId);
      if (!existing) {
        return res.status(404).json({ error: 'Field mapping not found' });
      }
      
      const updates: any = {};
      if (leadsquaredField !== undefined) updates.leadsquaredField = leadsquaredField;
      if (displayName !== undefined) updates.displayName = displayName;
      if (isEnabled !== undefined) updates.isEnabled = isEnabled;
      if (sortOrder !== undefined) updates.sortOrder = sortOrder;
      
      if (sourceType !== undefined) {
        updates.sourceType = sourceType;
        if (sourceType === 'dynamic') {
          updates.sourceField = sourceField;
          updates.customValue = null;
        } else {
          updates.sourceField = null;
          updates.customValue = customValue;
        }
      } else if (sourceField !== undefined || customValue !== undefined) {
        if (existing.sourceType === 'dynamic') {
          updates.sourceField = sourceField;
        } else {
          updates.customValue = customValue;
        }
      }
      
      const updated = await storage.updateLeadsquaredFieldMapping(id, businessAccountId, updates);
      res.json(updated);
    } catch (error: any) {
      console.error('[LeadSquared] Update field mapping error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/leadsquared/field-mappings/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: 'Business account not found' });
      }
      const { id } = req.params;
      
      const existing = await storage.getLeadsquaredFieldMapping(id, businessAccountId);
      if (!existing) {
        return res.status(404).json({ error: 'Field mapping not found' });
      }
      
      await storage.deleteLeadsquaredFieldMapping(id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      console.error('[LeadSquared] Delete field mapping error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/leadsquared/field-mappings/seed-defaults", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: 'Business account not found' });
      }
      await storage.seedDefaultLeadsquaredFieldMappings(businessAccountId);
      const mappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
      res.json(mappings);
    } catch (error: any) {
      console.error('[LeadSquared] Seed defaults error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Get chat data by token (no auth required)
  app.get("/api/public-chat/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link) {
        return res.status(404).json({ error: "Chat link not found" });
      }

      // Check if link is active
      if (link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link is disabled" });
      }

      // Update access tracking
      await storage.updatePublicChatLinkAccess(token);

      // Fetch business account and related data
      const businessAccount = await storage.getBusinessAccount(link.businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const websiteAnalysis = await storage.getWebsiteAnalysis(link.businessAccountId);
      const widgetSettings = await storage.getWidgetSettings(link.businessAccountId);

      // Return sanitized data for public access
      res.json({
        businessAccount: {
          id: businessAccount.id,
          name: businessAccount.name,
          website: businessAccount.website,
          description: businessAccount.description,
        },
        websiteAnalysis: websiteAnalysis ? {
          analyzedContent: websiteAnalysis.analyzedContent ? JSON.parse(websiteAnalysis.analyzedContent) : null,
        } : null,
        widgetSettings: widgetSettings ? {
          chatColor: widgetSettings.chatColor,
          chatColorEnd: widgetSettings.chatColorEnd,
          widgetHeaderText: widgetSettings.widgetHeaderText,
          currency: widgetSettings.currency,
          avatarType: widgetSettings.avatarType,
          avatarUrl: widgetSettings.avatarUrl,
          conversationStarters: widgetSettings.conversationStarters,
          conversationStartersEnabled: widgetSettings.conversationStartersEnabled,
        } : null,
        hasPassword: !!link.password,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Get intro message for public chat (no auth required)
  app.get("/api/public-chat/:token/intro", async (req, res) => {
    try {
      const { token } = req.params;
      const { language } = req.query;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      // Check password verification if password is set
      if (link.password) {
        const verificationCookie = req.signedCookies[`public_chat_verified_${token}`];
        if (verificationCookie !== 'true') {
          return res.status(403).json({ error: "Password verification required" });
        }
      }

      const businessAccountId = link.businessAccountId;
      
      // Check for active form journey
      const activeJourney = await storage.getActiveFormJourney(businessAccountId);
      
      if (activeJourney && activeJourney.startFromScratch) {
        const steps = await storage.getFormJourneySteps(activeJourney.id);
        if (steps && steps.length > 0) {
          const firstStep = steps[0];
          return res.json({
            intro: firstStep.questionText,
            journeyId: activeJourney.id,
            startFromScratch: true,
            formStep: {
              stepId: firstStep.id,
              questionText: firstStep.questionText,
              questionType: firstStep.questionType,
              isRequired: firstStep.isRequired,
              options: firstStep.options,
              stepType: firstStep.stepType || 'none'
            }
          });
        }
      }
      
      const intro = await generateIntroMessage(businessAccountId);
      
      res.json({ intro });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Get conversation history for public chat (no auth required)
  app.get("/api/public-chat/:token/history", async (req, res) => {
    try {
      const { token } = req.params;
      const { conversationId } = req.query;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      if (link.password) {
        const verificationCookie = req.signedCookies[`public_chat_verified_${token}`];
        if (verificationCookie !== 'true') {
          return res.status(403).json({ error: "Password verification required" });
        }
      }

      if (!conversationId) {
        return res.status(400).json({ error: "conversationId is required" });
      }

      // Conversation history not yet implemented for public chat
      res.json({ 
        conversationId,
        messages: []
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Get list of conversations for public chat (no auth required)
  app.get("/api/public-chat/:token/conversations", async (req, res) => {
    try {
      const { token } = req.params;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      if (link.password) {
        const verificationCookie = req.signedCookies[`public_chat_verified_${token}`];
        if (verificationCookie !== 'true') {
          return res.status(403).json({ error: "Password verification required" });
        }
      }

      // Conversation list not yet implemented for public chat
      res.json({
        conversations: []
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Send message in public chat (no auth required)
  app.post("/api/public-chat/:token/message", async (req, res) => {
    try {
      const { token } = req.params;
      const { message } = req.body;

      if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: "Message is required" });
      }

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      // Check password verification if password is set
      if (link.password) {
        const verificationCookie = req.signedCookies[`public_chat_verified_${token}`];
        if (verificationCookie !== 'true') {
          return res.status(403).json({ error: "Password verification required" });
        }
      }

      const businessAccountId = link.businessAccountId;

      // Use a unique user ID for public chat based on the token
      // This allows the chat service to track conversations for each public session
      const publicUserId = `public_${token}`;

      // Process the message using the chat service
      const response = await processPublicChatMessage(message, businessAccountId, publicUserId);

      res.json(response);
    } catch (error: any) {
      console.error('[Public Chat] Error processing message:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Stream message in public chat (SSE streaming, no auth required)
  app.post("/api/public-chat/:token/stream", async (req, res) => {
    try {
      const { token } = req.params;
      const { message, sessionId, language, visitorSessionId } = req.body;

      if (!message || typeof message !== 'string') {
        return res.status(400).json({ error: "Message is required" });
      }

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      // Check password verification if password is set
      if (link.password) {
        const verificationCookie = req.signedCookies[`public_chat_verified_${token}`];
        if (verificationCookie !== 'true') {
          return res.status(403).json({ error: "Password verification required" });
        }
      }

      const businessAccountId = link.businessAccountId;
      const publicUserId = sessionId ? `public_session_${sessionId}` : `public_${token}`;

      // Get widget settings and business account info
      const settings = await storage.getWidgetSettings(businessAccountId);
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Get the API key for this business account
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      
      if (!openaiApiKey) {
        console.warn('[Public Chat Stream] No OpenAI API key found for business:', businessAccountId);
        return res.status(400).json({ error: "OpenAI API key not configured" });
      }

      const personality = settings?.personality || 'friendly';
      const responseLength = settings?.responseLength || 'balanced';
      const currency = settings?.currency || 'USD';
      const currencySymbols: Record<string, string> = {
        USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "¥", INR: "₹", AUD: "A$",
        CAD: "C$", CHF: "CHF", SEK: "kr", NZD: "NZ$", SGD: "S$", HKD: "HK$",
        NOK: "kr", MXN: "$", BRL: "R$", ZAR: "R", KRW: "₩", TRY: "₺",
        RUB: "₽", IDR: "Rp", THB: "฿", MYR: "RM"
      };
      const currencySymbol = currencySymbols[currency] || "$";

      // Set up SSE headers
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('Access-Control-Allow-Origin', '*');

      // Stream the response
      for await (const chunk of chatService.streamMessage(message, {
        userId: publicUserId,
        businessAccountId,
        personality,
        responseLength,
        companyDescription: businessAccount.description || '',
        openaiApiKey,
        currency,
        currencySymbol,
        customInstructions: settings?.customInstructions || undefined,
        preferredLanguage: language || undefined,
        visitorSessionId: visitorSessionId || undefined,
        supportsCalendarUI: true
      })) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }

      res.end();
    } catch (error: any) {
      console.error('[Public Chat Stream] Error:', error);
      res.write(`data: ${JSON.stringify({ type: 'error', data: error.message })}\n\n`);
      res.end();
    }
  });

  // Public: Upload image in public chat (no auth required)
  app.post("/api/public-chat/:token/upload-image", multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }
  }).single('image'), async (req, res) => {
    try {
      const { token } = req.params;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No image file provided" });
      }

      const businessAccountId = link.businessAccountId;
      const fileName = `public-chat-${Date.now()}-${randomUUID()}.${req.file.mimetype.split('/')[1]}`;
      const uploadPath = path.join(__dirname, '../uploads/chat-images', fileName);
      
      // Ensure directory exists
      await fs.promises.mkdir(path.dirname(uploadPath), { recursive: true });
      await fs.promises.writeFile(uploadPath, req.file.buffer);
      
      const imageUrl = `/uploads/chat-images/${fileName}`;
      res.json({ imageUrl });
    } catch (error: any) {
      console.error('[Public Chat Upload] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Public: Match products by image in public chat (no auth required)
  app.post("/api/public-chat/:token/match-products", async (req, res) => {
    try {
      const { token } = req.params;
      const { imageUrl } = req.body;

      const link = await storage.getPublicChatLinkByToken(token);
      
      if (!link || link.isActive !== "true") {
        return res.status(404).json({ error: "Chat link not found or disabled" });
      }

      const businessAccountId = link.businessAccountId;

      // Use unified visual search service
      const result = await unifiedVisualSearchService.searchByImage(businessAccountId, imageUrl);
      
      res.json({
        matches: result.matches || [],
        exactMatch: result.exactMatch || null,
        imageDescription: result.description || null
      });
    } catch (error: any) {
      console.error('[Public Chat Match] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Create business user
  app.post("/api/business-accounts/:id/users", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { username, password } = req.body;
      const businessAccountId = req.params.id;

      if (!username || !password) {
        return res.status(400).json({ error: "Username and password required" });
      }

      // Validate email format
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(username)) {
        return res.status(400).json({ error: "Username must be a valid email address" });
      }

      const passwordHash = await hashPassword(password);
      
      // Set temp password expiry to 30 days from now
      const tempPasswordExpiry = new Date();
      tempPasswordExpiry.setDate(tempPasswordExpiry.getDate() + 30);

      const user = await storage.createUserWithTempPassword({
        username,
        passwordHash,
        tempPassword: password,
        tempPasswordExpiry,
        mustChangePassword: "true",
        role: "business_user",
        businessAccountId,
      });

      res.json({
        id: user.id,
        username: user.username,
        role: user.role,
        businessAccountId: user.businessAccountId,
        credentials: {
          username,
          password, // Return plaintext password only on creation
        },
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get users for a business account
  app.get("/api/business-accounts/:id/users", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const users = await storage.getUsersByBusinessAccount(req.params.id);
      res.json(users);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get all users
  app.get("/api/users", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const allUsers = await storage.getAllUsers();
      res.json(allUsers);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get user credentials (temp password)
  app.get("/api/users/:id/credentials", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const user = await storage.getUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Check if temp password has expired
      const isExpired = user.tempPasswordExpiry && new Date(user.tempPasswordExpiry) < new Date();

      res.json({
        username: user.username,
        tempPassword: user.tempPassword,
        tempPasswordExpiry: user.tempPasswordExpiry,
        isExpired,
        hasCredentials: !!user.tempPassword
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Reset user password
  app.post("/api/users/:id/reset-password", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { password } = req.body;
      const userId = req.params.id;

      if (!password) {
        return res.status(400).json({ error: "Password required" });
      }

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const passwordHash = await hashPassword(password);
      
      // Set temp password expiry to 30 days from now
      const tempPasswordExpiry = new Date();
      tempPasswordExpiry.setDate(tempPasswordExpiry.getDate() + 30);

      // Update password hash AND set temp password
      const updatedUser = await storage.resetUserPassword(userId, passwordHash, password, tempPasswordExpiry);

      res.json({
        success: true,
        credentials: {
          username: updatedUser.username,
          password,
        }
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Change password (for user's own password)
  app.post("/api/auth/change-password", requireAuth, async (req, res) => {
    try {
      const { currentPassword, newPassword } = req.body;
      
      if (!newPassword) {
        return res.status(400).json({ error: "New password required" });
      }

      const user = await storage.getUser(req.user!.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Only verify current password if this is NOT a forced password change
      if (user.mustChangePassword !== "true" && currentPassword) {
        // Verify current password for regular password changes
        if (!(await verifyPassword(currentPassword, user.passwordHash))) {
          return res.status(401).json({ error: "Current password is incorrect" });
        }
      }

      // Hash and update new password
      const passwordHash = await hashPassword(newPassword);
      await storage.updateUserPassword(user.id, passwordHash);
      
      // Clear temporary password fields and mustChangePassword flag
      await storage.clearTempPassword(user.id);

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Forgot password - send reset link via email
  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { email } = req.body;
      
      if (!email) {
        return res.status(400).json({ error: "Email is required" });
      }

      const user = await storage.getUserByUsername(email);
      
      // Always return success to prevent email enumeration attacks
      if (!user) {
        return res.json({ 
          success: true, 
          message: "If an account exists with this email, a password reset link has been sent" 
        });
      }

      // Generate reset token
      const resetToken = randomUUID();
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + 1); // Token valid for 1 hour

      // Save reset token to database
      await storage.createPasswordResetToken({
        userId: user.id,
        token: resetToken,
        expiresAt,
      });

      // TODO: Implement password reset email functionality
      // Password reset tokens are generated and stored, but email sending is not yet implemented
      console.log(`[Password Reset] Token generated for ${user.username}: ${resetToken}`);
      console.log(`[Password Reset] Reset link: ${process.env.REPLIT_DEV_DOMAIN || 'localhost:5000'}/reset-password?token=${resetToken}`);

      res.json({ 
        success: true, 
        message: "If an account exists with this email, a password reset link has been sent" 
      });
    } catch (error: any) {
      console.error('Forgot password error:', error);
      res.status(500).json({ error: "An error occurred. Please try again later." });
    }
  });

  // Reset password - verify token and update password
  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, newPassword } = req.body;
      
      if (!token || !newPassword) {
        return res.status(400).json({ error: "Token and new password are required" });
      }

      if (newPassword.length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long" });
      }

      // Get reset token from database
      const resetToken = await storage.getPasswordResetToken(token);
      
      if (!resetToken) {
        return res.status(400).json({ error: "Invalid or expired reset link" });
      }

      // Check if token has expired
      if (new Date() > new Date(resetToken.expiresAt)) {
        return res.status(400).json({ error: "Reset link has expired. Please request a new one" });
      }

      // Check if token has already been used
      if (resetToken.usedAt) {
        return res.status(400).json({ error: "This reset link has already been used" });
      }

      // Hash new password and update user
      const passwordHash = await hashPassword(newPassword);
      await storage.updateUserPassword(resetToken.userId, passwordHash);
      
      // Clear any temporary password flags
      await storage.clearTempPassword(resetToken.userId);

      // Mark token as used
      await storage.markPasswordResetTokenAsUsed(token);

      res.json({ success: true, message: "Password reset successful. You can now log in with your new password" });
    } catch (error: any) {
      console.error('Reset password error:', error);
      res.status(500).json({ error: "An error occurred. Please try again later." });
    }
  });

  // Chat functionality has been removed

  // Configure multer for product image uploads (memory storage for R2 support)
  const portfolioDir = path.join(process.cwd(), "Portfolio");
  
  // Ensure Portfolio directory exists (fallback for local storage)
  if (!fs.existsSync(portfolioDir)) {
    fs.mkdirSync(portfolioDir, { recursive: true });
  }

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 10 * 1024 * 1024, // 10MB limit
    },
    fileFilter: (req, file, cb) => {
      // Accept only image files
      const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only JPEG, PNG, GIF, and WebP images are allowed.'));
      }
    },
  });

  // Virtual Try-On endpoint - user uploads selfie + product image, AI generates try-on preview
  app.post("/api/chat/widget/try-on", upload.fields([
    { name: 'selfie', maxCount: 1 },
    { name: 'product', maxCount: 1 }
  ]), async (req, res) => {
    try {
      const { businessAccountId, productImageUrl, productName, productType } = req.body;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId is required" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      // Check if try-on is enabled in widget settings
      const widgetSettings = await storage.getWidgetSettings(businessAccountId);
      if (widgetSettings?.tryOnEnabled !== 'true') {
        return res.status(403).json({ error: "Virtual try-on is not enabled for this business" });
      }

      // Check image provider settings
      const provider = (businessAccount.vistaImageProvider as 'openai' | 'google') || 'google';
      
      // Get appropriate API key and decrypt it
      const { decrypt } = await import('./services/encryptionService');
      let apiKey: string | null = null;
      if (provider === 'google') {
        if (businessAccount.googleNanoBananaApiKey) {
          try {
            apiKey = decrypt(businessAccount.googleNanoBananaApiKey);
          } catch (e) {
            return res.status(400).json({ error: "Failed to decrypt Google API key. Please re-enter your API key in settings." });
          }
        }
      } else {
        if (businessAccount.openaiApiKey) {
          try {
            apiKey = decrypt(businessAccount.openaiApiKey);
          } catch (e) {
            return res.status(400).json({ error: "Failed to decrypt OpenAI API key. Please re-enter your API key in settings." });
          }
        }
      }

      if (!apiKey) {
        return res.status(400).json({ 
          error: `${provider === 'google' ? 'Google Nano Banana Pro' : 'OpenAI'} API key is required for Try-On feature. Please configure it in settings.` 
        });
      }

      // Get selfie image
      let selfieBuffer: Buffer;
      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      
      if (files?.selfie?.[0]) {
        selfieBuffer = files.selfie[0].buffer;
      } else if (req.body.selfieDataUrl) {
        const base64Data = req.body.selfieDataUrl.replace(/^data:image\/\w+;base64,/, '');
        selfieBuffer = Buffer.from(base64Data, 'base64');
      } else {
        return res.status(400).json({ error: "Selfie image is required" });
      }

      // Get product image
      let productBuffer: Buffer;
      if (files?.product?.[0]) {
        productBuffer = files.product[0].buffer;
      } else if (req.body.productDataUrl) {
        const base64Data = req.body.productDataUrl.replace(/^data:image\/\w+;base64,/, '');
        productBuffer = Buffer.from(base64Data, 'base64');
      } else if (productImageUrl) {
        // Fetch product image from URL
        const response = await fetch(productImageUrl);
        if (!response.ok) {
          return res.status(400).json({ error: "Failed to fetch product image" });
        }
        const arrayBuffer = await response.arrayBuffer();
        productBuffer = Buffer.from(arrayBuffer);
      } else {
        return res.status(400).json({ error: "Product image is required" });
      }

      console.log('[Try-On] Processing request for product:', productName || 'Unknown');

      // Determine jewelry type for prompt customization
      const jewelryType = (productType || 'necklace').toLowerCase();
      
      // Build the try-on prompt based on jewelry type
      let tryOnPrompt: string;
      
      if (jewelryType.includes('necklace') || jewelryType.includes('chain') || jewelryType.includes('pendant')) {
        tryOnPrompt = `Take the person in the first image and show them wearing the jewelry from the second image. 
Place the necklace/pendant naturally around their neck, ensuring:
- The necklace drapes realistically on their chest/neckline
- The size and proportion match their body
- The lighting on the jewelry matches the person's lighting
- The jewelry's reflections and shadows look natural
- Preserve the exact design of the jewelry without modification
- Preserve the person's face, clothing, and background exactly as they appear`;
      } else if (jewelryType.includes('earring')) {
        tryOnPrompt = `Take the person in the first image and show them wearing the earrings from the second image.
Place the earrings naturally on their ears, ensuring:
- The earrings hang or attach to the ears realistically
- The size and proportion match their face
- The lighting on the earrings matches the person's lighting
- Preserve the exact design of the earrings without modification
- Preserve the person's face, hairstyle, and background exactly`;
      } else if (jewelryType.includes('ring')) {
        tryOnPrompt = `Take the person in the first image and show them wearing the ring from the second image.
Place the ring naturally on their finger, ensuring:
- The ring fits realistically on an appropriate finger
- The size looks proportional to their hand
- The lighting and reflections look natural
- Preserve the exact design of the ring without modification
- Preserve the rest of the image exactly`;
      } else if (jewelryType.includes('bangle') || jewelryType.includes('bracelet')) {
        tryOnPrompt = `Take the person in the first image and show them wearing the bangle/bracelet from the second image.
Place the jewelry naturally on their wrist, ensuring:
- The bangle/bracelet fits realistically around their wrist
- The size looks proportional
- The lighting and reflections look natural
- Preserve the exact design of the jewelry without modification
- Preserve the rest of the image exactly`;
      } else {
        // Generic jewelry/clothing try-on
        tryOnPrompt = `Take the person in the first image and show them wearing the item from the second image.
Ensure the item is placed naturally and realistically:
- Maintain proper proportions and placement
- Match the lighting between the person and the item
- Preserve the exact design of the item without modification
- Preserve the person's appearance and background exactly`;
      }

      // Import and use the image provider
      const { createImageProvider } = await import('./services/imageGenerationProviders');
      const imageProvider = createImageProvider(provider, apiKey);

      // For multi-image prompts with Google, we need to modify the approach
      if (provider === 'google') {
        const { GoogleGenAI } = await import('@google/genai');
        const client = new GoogleGenAI({ apiKey });

        const selfieBase64 = selfieBuffer.toString('base64');
        const productBase64 = productBuffer.toString('base64');

        console.log('[Try-On] Calling Google Nano Banana Pro (gemini-3-pro-image-preview) with multi-image prompt');

        const response = await client.models.generateContent({
          model: 'gemini-3-pro-image-preview',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: selfieBase64,
                  },
                },
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: productBase64,
                  },
                },
                {
                  text: tryOnPrompt,
                },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ['TEXT', 'IMAGE'],
          } as any,
        });

        if (!response.candidates || response.candidates.length === 0) {
          throw new Error('No response from Google AI');
        }

        const candidate = response.candidates[0];
        if (!candidate.content || !candidate.content.parts) {
          throw new Error('No content in response');
        }

        let resultImageData: string | undefined;
        for (const part of candidate.content.parts) {
          if (part.inlineData && part.inlineData.data) {
            resultImageData = part.inlineData.data;
            break;
          }
        }

        if (!resultImageData) {
          throw new Error('No image generated. The AI may have declined to process this request.');
        }

        const resultDataUrl = `data:image/png;base64,${resultImageData}`;

        console.log('[Try-On] Successfully generated try-on image');

        return res.json({
          success: true,
          tryOnImageUrl: resultDataUrl,
          productName: productName || 'Product',
          message: 'Try-on image generated successfully'
        });

      } else {
        // OpenAI approach - use image editing
        return res.status(400).json({ 
          error: "Try-On feature currently requires Google Nano Banana Pro. Please configure it in settings." 
        });
      }

    } catch (error: any) {
      console.error('[Try-On] Error:', error);
      return res.status(500).json({ error: error.message || 'Try-on generation failed' });
    }
  });

  // Configure multer for Excel file uploads (memory storage)
  const excelUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 10 * 1024 * 1024, // 10MB limit
    },
    fileFilter: (req, file, cb) => {
      // Accept Excel and CSV files
      const allowedMimes = [
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
        'application/vnd.ms-excel', // .xls
        'text/csv', // .csv
      ];
      const allowedExtensions = ['.xlsx', '.xls', '.csv'];
      const fileExtension = path.extname(file.originalname).toLowerCase();
      
      if (allowedMimes.includes(file.mimetype) || allowedExtensions.includes(fileExtension)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only Excel (.xlsx, .xls) and CSV (.csv) files are allowed.'));
      }
    },
  });

  // Configure multer for PDF file uploads (memory storage for R2 support)
  const trainingDocsDir = path.join(process.cwd(), "uploads", "training-docs");
  
  // Ensure training-docs directory exists (fallback for local storage)
  if (!fs.existsSync(trainingDocsDir)) {
    fs.mkdirSync(trainingDocsDir, { recursive: true });
  }

  const pdfUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 25 * 1024 * 1024, // 25MB limit
    },
    fileFilter: (req, file, cb) => {
      // Accept only PDF files
      const allowedMimes = ['application/pdf'];
      const allowedExtensions = ['.pdf'];
      const fileExtension = path.extname(file.originalname).toLowerCase();
      
      if (allowedMimes.includes(file.mimetype) || allowedExtensions.includes(fileExtension)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only PDF files are allowed.'));
      }
    },
  });

  // Configure multer for avatar uploads (memory storage for R2 support)
  const avatarDir = path.join(process.cwd(), "public", "avatars", "custom");
  
  // Ensure avatar directory exists (fallback for local storage)
  if (!fs.existsSync(avatarDir)) {
    fs.mkdirSync(avatarDir, { recursive: true });
  }

  const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 5 * 1024 * 1024, // 5MB limit
    },
    fileFilter: (req, file, cb) => {
      // Accept only image files (jpg, jpeg, png, webp)
      const allowedMimes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
      const allowedExtensions = ['.jpg', '.jpeg', '.png', '.webp'];
      const fileExtension = path.extname(file.originalname).toLowerCase();
      
      if (allowedMimes.includes(file.mimetype) || allowedExtensions.includes(fileExtension)) {
        cb(null, true);
      } else {
        cb(new Error('Invalid file type. Only JPG, JPEG, PNG, and WebP images are allowed.'));
      }
    },
  });

  // Upload product image endpoint
  app.post("/api/upload-image", requireAuth, requireBusinessAccount, upload.single('image'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      let imageUrl: string;

      // Ensure R2 is initialized (checks database config if not already loaded)
      await r2Storage.ensureInitialized();

      // Try R2 storage first, fall back to local storage
      if (r2Storage.isEnabled()) {
        const result = await r2Storage.uploadFile(
          req.file.buffer,
          req.file.originalname,
          "products",
          req.file.mimetype,
          businessAccountId
        );

        if (result.success && result.url) {
          imageUrl = result.url;
          console.log('[Product Image Upload] Uploaded to R2:', imageUrl);
        } else {
          console.error('[Product Image Upload] R2 upload failed:', result.error);
          return res.status(500).json({ error: "Failed to upload image" });
        }
      } else {
        // Fallback to local storage with business ID directory
        const businessDir = path.join(portfolioDir, businessAccountId);
        if (!fs.existsSync(businessDir)) {
          fs.mkdirSync(businessDir, { recursive: true });
        }
        const uniqueName = `${randomUUID()}${path.extname(req.file.originalname)}`;
        const filepath = path.join(businessDir, uniqueName);
        fs.writeFileSync(filepath, req.file.buffer);
        imageUrl = `/portfolio/${businessAccountId}/${uniqueName}`;
        console.log('[Product Image Upload] Saved locally:', imageUrl);
      }

      res.json({ imageUrl });
    } catch (error: any) {
      console.error("Error uploading image:", error);
      res.status(500).json({ error: error.message || "Failed to upload image" });
    }
  });

  // Delete product image endpoint
  app.delete("/api/delete-image", requireAuth, async (req, res) => {
    try {
      const { imageUrl } = req.body;
      
      if (!imageUrl) {
        return res.status(400).json({ error: "Image URL required" });
      }

      // Check if this is an R2 URL
      if (imageUrl.startsWith('https://') && imageUrl.includes('.r2.')) {
        const key = r2Storage.extractKeyFromUrl(imageUrl);
        if (key) {
          const result = await r2Storage.deleteFile(key);
          if (!result.success) {
            console.error('[Product Image Delete] R2 delete failed:', result.error);
          }
        }
        return res.json({ success: true });
      }

      // Handle local file deletion
      const filename = imageUrl.replace('/portfolio/', '');
      
      // Sanitize filename to prevent directory traversal
      const sanitizedFilename = path.basename(filename);
      
      // Ensure filename doesn't start with a dot (hidden files)
      if (sanitizedFilename.startsWith('.')) {
        return res.status(403).json({ error: "Access denied" });
      }
      
      const filepath = path.join(portfolioDir, sanitizedFilename);
      
      // Verify the resolved path is within the Portfolio directory
      const normalizedPath = path.normalize(filepath);
      if (!normalizedPath.startsWith(portfolioDir)) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Delete file if it exists
      if (fs.existsSync(normalizedPath)) {
        fs.unlinkSync(normalizedPath);
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting image:", error);
      res.status(500).json({ error: error.message || "Failed to delete image" });
    }
  });

  // Serve images from Portfolio directory
  app.get("/portfolio/:filename", async (req, res) => {
    try {
      const filename = req.params.filename;
      
      // Sanitize filename to prevent directory traversal
      const sanitizedFilename = path.basename(filename);
      
      // Ensure filename doesn't start with a dot (hidden files)
      if (sanitizedFilename.startsWith('.')) {
        return res.status(403).json({ error: "Access denied" });
      }
      
      const filepath = path.join(portfolioDir, sanitizedFilename);
      
      // Verify the resolved path is within the Portfolio directory
      const normalizedPath = path.normalize(filepath);
      if (!normalizedPath.startsWith(portfolioDir)) {
        return res.status(403).json({ error: "Access denied" });
      }

      // Check if file exists
      if (!fs.existsSync(normalizedPath)) {
        return res.status(404).json({ error: "Image not found" });
      }

      // Send file with appropriate headers
      res.sendFile(normalizedPath, {
        headers: {
          'Cache-Control': 'public, max-age=31536000', // Cache for 1 year
        }
      });
    } catch (error: any) {
      console.error("Error serving image:", error);
      res.status(500).json({ error: "Failed to serve image" });
    }
  });

  // Helper function to invalidate cached intro when products change
  const invalidateCachedIntro = async (businessAccountId: string) => {
    try {
      await storage.upsertWidgetSettings(businessAccountId, { cachedIntro: null });
    } catch (error) {
      console.error('[Cache] Failed to invalidate cached intro:', error);
    }
  };

  // Product routes
  app.post("/api/products", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertProductSchema.parse({
        ...req.body,
        businessAccountId
      });
      const product = await storage.createProduct(validatedData);
      
      // Invalidate cached intro since products changed
      await invalidateCachedIntro(businessAccountId);
      
      // Auto-generate image embedding for visual search (fire-and-forget)
      // Only if AI product processing is enabled for this business account
      if (product.imageUrl) {
        const businessAccount = await storage.getBusinessAccount(businessAccountId);
        const aiProcessingEnabled = businessAccount?.aiProductProcessingEnabled === "true";
        
        if (aiProcessingEnabled) {
          const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
          const useJewelryDetection = !!openaiApiKey;
          
          import('./services/productImageEmbeddingService').then(({ productImageEmbeddingService }) => {
            if (useJewelryDetection) {
              productImageEmbeddingService.detectAndEmbedProduct(product.id, product.imageUrl!, product.name, businessAccountId)
                .catch(err => console.error('[Product Create] Failed to detect jewelry and generate embedding:', err));
            } else {
              productImageEmbeddingService.embedProduct(product.id, product.imageUrl!, product.name, businessAccountId)
                .catch(err => console.error('[Product Create] Failed to generate embedding:', err));
            }
          });
        }
        
        // Auto-sync to Vision Warehouse if that model is selected
        const widgetSettings = await storage.getWidgetSettings(businessAccountId);
        if (widgetSettings?.visualSearchModel === 'google_vision_warehouse' && widgetSettings?.googleVisionWarehouseCorpusId) {
          visionWarehouseSyncService.syncSingleProduct(businessAccountId, product)
            .catch(err => console.error('[Product Create] Failed to sync to Vision Warehouse:', err));
        }
      }
      
      res.json(product);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/products", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      // Support pagination with optional page and limit params
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 0; // 0 means no limit (backwards compatible)
      const source = req.query.source as string | undefined; // Optional source filter
      
      let products = await storage.getAllProducts(businessAccountId);
      
      // Filter by source if provided
      if (source) {
        products = products.filter(p => p.source === source);
      }
      
      // If no limit, return all products (backwards compatible)
      if (limit === 0) {
        return res.json(products);
      }
      
      // Apply pagination
      const total = products.length;
      const totalPages = Math.ceil(total / limit);
      const offset = (page - 1) * limit;
      const paginatedProducts = products.slice(offset, offset + limit);
      
      res.json({
        products: paginatedProducts,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasMore: page < totalPages
        }
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Price distribution endpoint for Jewelry Showcase histogram (must be before :id route)
  app.get("/api/products/price-distribution", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const allProducts = await storage.getAllProducts(businessAccountId);
      const prices = allProducts
        .filter(p => p.price)
        .map(p => parseFloat(p.price!))
        .sort((a, b) => a - b);

      if (prices.length === 0) {
        return res.json({
          buckets: [],
          average: 0,
          min: 0,
          max: 0,
          totalProducts: 0
        });
      }

      const min = Math.min(...prices);
      const max = Math.max(...prices);
      const average = prices.reduce((sum, p) => sum + p, 0) / prices.length;
      
      const bucketCount = 20;
      const bucketSize = (max - min) / bucketCount || 1;
      const buckets: { start: number; end: number; count: number }[] = [];
      
      for (let i = 0; i < bucketCount; i++) {
        const start = min + i * bucketSize;
        const end = min + (i + 1) * bucketSize;
        const count = prices.filter(p => p >= start && (i === bucketCount - 1 ? p <= end : p < end)).length;
        buckets.push({ start, end, count });
      }

      res.json({
        buckets,
        average: Math.round(average),
        min: Math.round(min),
        max: Math.round(max),
        totalProducts: prices.length
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Import jobs routes - MUST be defined BEFORE /api/products/:id to avoid route collision
  app.get("/api/products/import-jobs/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { bulkImportService } = await import('./services/bulkImportService');
      const job = await bulkImportService.getJobStatus(req.params.id, businessAccountId);
      
      if (!job) {
        return res.status(404).json({ error: "Import job not found" });
      }

      res.json(job);
    } catch (error: any) {
      console.error('[Import Job Status] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to get job status' });
    }
  });

  app.get("/api/products/import-jobs", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { bulkImportService } = await import('./services/bulkImportService');
      const jobs = await bulkImportService.getRecentJobs(businessAccountId);
      
      res.json(jobs);
    } catch (error: any) {
      console.error('[Import Jobs List] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to get import jobs' });
    }
  });

  app.post("/api/products/import-jobs/:id/cancel", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { bulkImportService } = await import('./services/bulkImportService');
      const cancelled = await bulkImportService.cancelJob(req.params.id, businessAccountId);
      
      if (!cancelled) {
        return res.status(400).json({ error: "Cannot cancel job - it may be completed or not found" });
      }

      res.json({ success: true, message: "Import job cancelled" });
    } catch (error: any) {
      console.error('[Cancel Import Job] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to cancel import job' });
    }
  });

  // Product embeddings debug endpoint - shows all products with their cropped images and embeddings
  // MUST be defined BEFORE /api/products/:id to avoid route collision
  // OPTIMIZED: Does NOT fetch full vector embeddings (768+ dimensions) to avoid memory issues in production
  app.get("/api/products/embeddings-debug", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      // Get products WITHOUT fetching the actual embedding vectors (they're huge!)
      // Use raw SQL to get embedding existence as booleans
      const allProducts = await db
        .select({
          id: products.id,
          name: products.name,
          imageUrl: products.imageUrl,
          detectedJewelryType: products.detectedJewelryType,
          croppedJewelryUrl: products.croppedJewelryUrl,
          // Use SQL expressions to check if embeddings exist without fetching them
          hasImageEmbedding: sql<boolean>`CASE WHEN ${products.imageEmbedding} IS NOT NULL THEN true ELSE false END`,
          hasFullImageEmbedding: sql<boolean>`CASE WHEN ${products.fullImageEmbedding} IS NOT NULL THEN true ELSE false END`,
        })
        .from(products)
        .where(eq(products.businessAccountId, businessAccountId))
        .orderBy(desc(products.updatedAt))
        .limit(100);
      
      // Get jewelry embeddings WITHOUT the large vector columns
      const productIds = allProducts.map(p => p.id);
      const allEmbeddings = productIds.length > 0 
        ? await db
            .select({
              id: productJewelryEmbeddings.id,
              productId: productJewelryEmbeddings.productId,
              jewelryType: productJewelryEmbeddings.jewelryType,
              confidence: productJewelryEmbeddings.confidence,
              croppedImageUrl: productJewelryEmbeddings.croppedImageUrl,
              processedImageUrl: productJewelryEmbeddings.processedImageUrl,
              boundingBox: productJewelryEmbeddings.boundingBox,
              isPrimary: productJewelryEmbeddings.isPrimary,
              description: productJewelryEmbeddings.description,
              attributes: productJewelryEmbeddings.attributes,
              createdAt: productJewelryEmbeddings.createdAt,
              updatedAt: productJewelryEmbeddings.updatedAt,
              // Check embedding existence without fetching the vectors
              hasEmbedding: sql<boolean>`CASE WHEN ${productJewelryEmbeddings.embedding} IS NOT NULL THEN true ELSE false END`,
              hasDescriptionEmbedding: sql<boolean>`CASE WHEN ${productJewelryEmbeddings.descriptionEmbedding} IS NOT NULL THEN true ELSE false END`,
            })
            .from(productJewelryEmbeddings)
            .where(and(
              eq(productJewelryEmbeddings.businessAccountId, businessAccountId),
              inArray(productJewelryEmbeddings.productId, productIds)
            ))
        : [];
      
      // Map embeddings to products
      const embeddingsByProduct = new Map<string, any[]>();
      for (const emb of allEmbeddings) {
        const existing = embeddingsByProduct.get(emb.productId) || [];
        existing.push(emb);
        embeddingsByProduct.set(emb.productId, existing);
      }
      
      const result = allProducts.map(product => ({
        id: product.id,
        name: product.name,
        imageUrl: product.imageUrl,
        detectedJewelryType: product.detectedJewelryType,
        croppedJewelryUrl: product.croppedJewelryUrl,
        hasImageEmbedding: product.hasImageEmbedding,
        hasFullImageEmbedding: product.hasFullImageEmbedding,
        // Since we don't fetch the actual vectors, we can't get exact dimensions
        // Use fixed 768 dimensions for CLIP embeddings if they exist
        imageEmbeddingSummary: product.hasImageEmbedding ? { dimensions: 768 } : null,
        fullImageEmbeddingSummary: product.hasFullImageEmbedding ? { dimensions: 768 } : null,
        jewelryEmbeddings: (embeddingsByProduct.get(product.id) || []).map(emb => {
          let parsedBoundingBox = null;
          if (emb.boundingBox) {
            try {
              parsedBoundingBox = typeof emb.boundingBox === 'string' 
                ? JSON.parse(emb.boundingBox) 
                : emb.boundingBox;
            } catch (e) {
              console.error('[Embeddings Debug] Failed to parse boundingBox:', e);
            }
          }
          return {
            id: emb.id,
            jewelryType: emb.jewelryType,
            confidence: emb.confidence,
            croppedImageUrl: emb.croppedImageUrl,
            processedImageUrl: emb.processedImageUrl,
            boundingBox: parsedBoundingBox,
            isPrimary: emb.isPrimary,
            description: emb.description,
            hasEmbedding: emb.hasEmbedding,
            hasDescriptionEmbedding: emb.hasDescriptionEmbedding,
            // Use fixed dimensions since we don't fetch actual vectors
            embeddingSummary: emb.hasEmbedding ? { dimensions: 768 } : null,
            descriptionEmbeddingSummary: emb.hasDescriptionEmbedding ? { dimensions: 1536 } : null,
            attributes: emb.attributes,
            embeddedAt: emb.updatedAt // Use updatedAt as embeddedAt proxy
          };
        })
      }));
      
      res.json(result);
    } catch (error: any) {
      console.error("[Embeddings Debug] DETAILED ERROR:");
      console.error("[Embeddings Debug] Message:", error.message);
      console.error("[Embeddings Debug] Code:", error.code);
      console.error("[Embeddings Debug] Detail:", error.detail);
      console.error("[Embeddings Debug] Hint:", error.hint);
      console.error("[Embeddings Debug] Stack:", error.stack);
      console.error("[Embeddings Debug] Full error:", JSON.stringify(error, Object.getOwnPropertyNames(error)));
      res.status(500).json({ 
        error: error.message,
        code: error.code,
        detail: error.detail,
        hint: error.hint
      });
    }
  });

  // Regenerate embedding for a single product with optional custom bounding boxes
  app.post("/api/products/:id/regenerate-embedding", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const product = await storage.getProduct(req.params.id, businessAccountId);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }

      if (!product.imageUrl) {
        return res.status(400).json({ error: "Product has no image" });
      }

      const { customBoundingBoxes } = req.body as {
        customBoundingBoxes?: Array<{ jewelryType: string; boundingBox: { x: number; y: number; width: number; height: number } }>;
      };

      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');

      if (customBoundingBoxes && customBoundingBoxes.length > 0) {
        // Regenerate with user-provided custom bounding boxes
        console.log(`[Regenerate Embedding] Using ${customBoundingBoxes.length} custom bounding boxes for ${product.name}`);
        await productImageEmbeddingService.regenerateWithCustomBoxes(
          product.id,
          product.imageUrl,
          product.name,
          businessAccountId,
          customBoundingBoxes
        );
      } else {
        // Standard regeneration using AI detection
        console.log(`[Regenerate Embedding] Running AI detection for ${product.name}`);
        await productImageEmbeddingService.detectAndEmbedProduct(
          product.id,
          product.imageUrl,
          product.name,
          businessAccountId
        );
      }

      res.json({ success: true, message: "Embedding regenerated successfully" });
    } catch (error: any) {
      console.error("[Regenerate Embedding] Error:", error);
      res.status(500).json({ error: error.message || "Failed to regenerate embedding" });
    }
  });

  // Backfill text embeddings for all products (for semantic search)
  // Get product embedding stats for current business
  app.get("/api/products/embedding-stats", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const result = await db.execute(sql`
        SELECT 
          COUNT(*) as total,
          COUNT(text_embedding) as embedded,
          COUNT(*) - COUNT(text_embedding) as missing
        FROM products
        WHERE business_account_id = ${businessAccountId}
      `);
      
      const row = result.rows[0] as any;
      res.json({
        totalProducts: parseInt(row?.total || '0'),
        embeddedProducts: parseInt(row?.embedded || '0'),
        missingEmbeddings: parseInt(row?.missing || '0'),
      });
    } catch (error: any) {
      console.error("[Product Embedding Stats] Error:", error);
      res.status(500).json({ error: error.message || "Failed to get stats" });
    }
  });

  app.post("/api/products/backfill-text-embeddings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { productTextEmbeddingService } = await import('./services/productTextEmbeddingService');
      
      // Run backfill synchronously so we can return results
      console.log(`[Text Embedding Backfill] Starting for business ${businessAccountId}`);
      
      const result = await productTextEmbeddingService.backfillEmbeddingsForBusiness(businessAccountId);
      
      res.json({ 
        success: true, 
        message: `Embedding complete. ${result.processed} products embedded, ${result.failed} failed.`,
        totalEmbedded: result.processed,
        totalFailed: result.failed,
      });
    } catch (error: any) {
      console.error("[Text Embedding Backfill] Error:", error);
      res.status(500).json({ error: error.message || "Failed to start backfill" });
    }
  });

  // Detect jewelry in a product image (without regenerating embeddings)
  // Used by crop adjustment modal to get fresh AI detection
  app.post("/api/products/:id/detect-jewelry", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const product = await storage.getProduct(req.params.id, businessAccountId);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }

      if (!product.imageUrl) {
        return res.status(400).json({ error: "Product has no image" });
      }

      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      
      console.log(`[Detect Jewelry] Running AI detection for ${product.name}`);
      const detection = await jewelryDetectionService.detectJewelry(product.imageUrl, businessAccountId);

      if (!detection.success) {
        return res.status(500).json({ error: detection.error || "Failed to detect jewelry" });
      }

      // Return detected items with bounding boxes
      res.json({
        success: true,
        detectedItems: detection.detectedItems.map(item => ({
          jewelryType: item.type,
          boundingBox: item.boundingBox,
          confidence: item.confidence,
          description: item.description
        })),
        imageWidth: detection.imageWidth,
        imageHeight: detection.imageHeight
      });
    } catch (error: any) {
      console.error("[Detect Jewelry] Error:", error);
      res.status(500).json({ error: error.message || "Failed to detect jewelry" });
    }
  });

  // Fetch multiple products by IDs (for conversation history rendering)
  app.post("/api/products/batch", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productIds } = req.body;
      if (!Array.isArray(productIds) || productIds.length === 0) {
        return res.status(400).json({ error: "productIds array is required" });
      }
      
      // Limit to 50 products per request for safety
      const limitedIds = productIds.slice(0, 50);
      
      // Fetch products in parallel
      const products = await Promise.all(
        limitedIds.map((id: string) => storage.getProduct(id, businessAccountId))
      );
      
      // Filter out nulls (deleted or not found products)
      const validProducts = products.filter(Boolean);
      
      res.json({ products: validProducts });
    } catch (error: any) {
      console.error("[Products Batch] Error:", error);
      res.status(500).json({ error: error.message || "Failed to fetch products" });
    }
  });

  app.get("/api/products/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const product = await storage.getProduct(req.params.id, businessAccountId);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }
      res.json(product);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/products/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      // Check if image URL is changing
      const oldProduct = await storage.getProduct(req.params.id, businessAccountId);
      const imageChanging = req.body.imageUrl && req.body.imageUrl !== oldProduct?.imageUrl;
      
      const product = await storage.updateProduct(req.params.id, businessAccountId, req.body);
      
      // Invalidate cached intro since product changed
      await invalidateCachedIntro(businessAccountId);
      
      // Regenerate image embedding if image changed (fire-and-forget)
      // Use jewelry detection if enabled for this business account
      if (imageChanging && product.imageUrl) {
        const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
        const useJewelryDetection = !!openaiApiKey;
        
        import('./services/productImageEmbeddingService').then(({ productImageEmbeddingService }) => {
          if (useJewelryDetection) {
            productImageEmbeddingService.detectAndEmbedProduct(product.id, product.imageUrl!, product.name, businessAccountId)
              .catch(err => console.error('[Product Update] Failed to detect jewelry and regenerate embedding:', err));
          } else {
            productImageEmbeddingService.embedProduct(product.id, product.imageUrl!, product.name, businessAccountId)
              .catch(err => console.error('[Product Update] Failed to regenerate embedding:', err));
          }
        });
      }
      
      res.json(product);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Bulk delete products - MUST be before /api/products/:id to avoid route collision
  app.post("/api/products/bulk-delete", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productIds } = req.body;
      if (!Array.isArray(productIds) || productIds.length === 0) {
        return res.status(400).json({ error: "No product IDs provided" });
      }

      let deletedCount = 0;
      let skippedCount = 0;
      const errors: string[] = [];

      for (const productId of productIds) {
        try {
          // Get product first to check source and image
          const product = await storage.getProduct(productId, businessAccountId);
          if (!product) {
            errors.push(`Product ${productId} not found`);
            continue;
          }

          // Skip Shopify products - they are read-only
          if (product.source === 'shopify') {
            skippedCount++;
            errors.push(`Skipped Shopify product: ${product.name} (read-only)`);
            continue;
          }

          if (product.imageUrl) {
            // Check if it's an R2 URL and delete from R2
            const r2Key = r2Storage.extractKeyFromUrl(product.imageUrl);
            if (r2Key) {
              const deleteResult = await r2Storage.deleteFile(r2Key);
              if (deleteResult.success) {
                console.log("[Bulk Delete] Deleted image from R2:", r2Key);
              }
            }
          }
          
          // Delete from Vision Warehouse if synced (fire-and-forget)
          if (product.visionWarehouseAssetId) {
            const businessAccountForDelete = await storage.getBusinessAccount(businessAccountId);
            if (businessAccountForDelete?.googleVisionWarehouseCorpusId && 
                businessAccountForDelete?.googleVisionWarehouseCredentials) {
              visionWarehouseService.deleteAsset(
                businessAccountForDelete.googleVisionWarehouseCredentials, 
                businessAccountForDelete.googleVisionWarehouseCorpusId, 
                product.visionWarehouseAssetId
              ).catch(err => console.error('[Bulk Delete] Failed to delete from Vision Warehouse:', err));
            }
          }
          
          await storage.deleteProduct(productId, businessAccountId);
          deletedCount++;
        } catch (err: any) {
          errors.push(`Failed to delete ${productId}: ${err.message}`);
        }
      }
      
      // Invalidate cached intro since products deleted
      await invalidateCachedIntro(businessAccountId);
      
      res.json({ 
        success: true, 
        deletedCount,
        skippedCount,
        totalRequested: productIds.length,
        errors: errors.length > 0 ? errors : undefined
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/products/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      // Get product first to check for image
      const product = await storage.getProduct(req.params.id, businessAccountId);
      if (product?.imageUrl) {
        // Check if it's an R2 URL and delete from R2
        const r2Key = r2Storage.extractKeyFromUrl(product.imageUrl);
        if (r2Key) {
          const deleteResult = await r2Storage.deleteFile(r2Key);
          if (deleteResult.success) {
            console.log("[Product Delete] Deleted image from R2:", r2Key);
          } else {
            console.log("[Product Delete] Could not delete image from R2:", deleteResult.error);
          }
        }
      }
      
      // Delete from Vision Warehouse if synced (fire-and-forget)
      if (product?.visionWarehouseAssetId) {
        const businessAccountForDelete = await storage.getBusinessAccount(businessAccountId);
        if (businessAccountForDelete?.googleVisionWarehouseCorpusId && 
            businessAccountForDelete?.googleVisionWarehouseCredentials) {
          visionWarehouseService.deleteAsset(
            businessAccountForDelete.googleVisionWarehouseCredentials, 
            businessAccountForDelete.googleVisionWarehouseCorpusId, 
            product.visionWarehouseAssetId
          ).catch(err => console.error('[Product Delete] Failed to delete from Vision Warehouse:', err));
        }
      }
      
      await storage.deleteProduct(req.params.id, businessAccountId);
      
      // Invalidate cached intro since product deleted
      await invalidateCachedIntro(businessAccountId);
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Product image embedding endpoints for visual search
  app.get("/api/products/embeddings/stats", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const stats = await productImageEmbeddingService.getEmbeddingStats(businessAccountId);
      
      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/products/embeddings/generate", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const result = await productImageEmbeddingService.embedMissingProducts(businessAccountId);
      
      res.json({ 
        success: true, 
        message: `Generated embeddings for ${result.processed} products`,
        ...result 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/products/embeddings/regenerate-all", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { forceReprocess } = req.body;
      
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const result = await productImageEmbeddingService.reembedAllProducts(businessAccountId, forceReprocess);
      
      const skipMessage = result.skipped > 0 ? ` (${result.skipped} already complete)` : '';
      res.json({ 
        success: true, 
        message: `Re-generated Jina CLIP embeddings for ${result.processed} products${skipMessage}`,
        ...result 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Jewelry detection and cropping endpoints
  app.post("/api/products/jewelry-detection/process-all", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { forceReprocess } = req.body;
      
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const result = await productImageEmbeddingService.reprocessWithJewelryDetection(businessAccountId, forceReprocess);
      
      res.json({ 
        success: true, 
        message: `Processed ${result.processed} products with jewelry detection`,
        ...result 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Process only products awaiting embeddings (have cropped images but no embeddings)
  app.post("/api/products/jewelry-detection/process-awaiting", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productImageEmbeddingService } = await import('./services/productImageEmbeddingService');
      const result = await productImageEmbeddingService.processAwaitingEmbeddings(businessAccountId);
      
      res.json({ 
        success: true, 
        message: `Generated embeddings for ${result.processed} products`,
        ...result 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Detect jewelry in uploaded image (for visual search preview)
  app.post("/api/jewelry-detection/detect", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { imageUrl } = req.body;
      if (!imageUrl) {
        return res.status(400).json({ error: "Image URL is required" });
      }
      
      const { jewelryDetectionService } = await import('./services/jewelryDetectionService');
      const { imageCroppingService } = await import('./services/imageCroppingService');
      
      const detection = await jewelryDetectionService.detectJewelry(imageUrl, businessAccountId);
      
      if (!detection.success || detection.detectedItems.length === 0) {
        return res.json({ 
          success: true, 
          detected: false,
          items: [],
          message: "No jewelry detected in image"
        });
      }
      
      const croppedImages = await imageCroppingService.cropJewelryFromUrl(imageUrl, detection.detectedItems);
      
      const items = croppedImages.map((crop, index) => ({
        type: crop.type,
        category: jewelryDetectionService.mapTypeToCategory(crop.type),
        description: crop.description,
        croppedDataUrl: crop.croppedDataUrl,
        boundingBox: crop.originalBoundingBox,
        confidence: detection.detectedItems[index]?.confidence || 0
      }));
      
      res.json({
        success: true,
        detected: true,
        items,
        message: `Found ${items.length} jewelry item(s)`
      });
    } catch (error: any) {
      console.error('[Jewelry Detection API] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Uploaded Images management endpoints
  app.get("/api/uploaded-images", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      // Support pagination with optional page and limit params
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 0; // 0 means no limit (backwards compatible)
      
      const images = await storage.getUploadedImages(businessAccountId);
      
      // If no limit, return all images (backwards compatible)
      if (limit === 0) {
        return res.json(images);
      }
      
      // Apply pagination
      const total = images.length;
      const totalPages = Math.ceil(total / limit);
      const offset = (page - 1) * limit;
      const paginatedImages = images.slice(offset, offset + limit);
      
      res.json({
        images: paginatedImages,
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasMore: page < totalPages
        }
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get matched products history for an uploaded image
  app.get("/api/uploaded-images/:id/matches", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const image = await storage.getUploadedImage(req.params.id, businessAccountId);
      if (!image) {
        return res.status(404).json({ error: "Image not found" });
      }
      
      const matchedProducts = image.matchedProducts ? JSON.parse(image.matchedProducts) : [];
      res.json({ 
        imageUrl: image.imageUrl,
        matches: matchedProducts 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/uploaded-images/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      // Get the image first to get R2 key
      const image = await storage.getUploadedImage(req.params.id, businessAccountId);
      if (!image) {
        return res.status(404).json({ error: "Image not found" });
      }
      
      // Delete from R2 if it has an R2 key
      if (image.r2Key) {
        const deleteResult = await r2Storage.deleteFile(image.r2Key);
        if (deleteResult.success) {
          console.log("[Uploaded Image Delete] Deleted from R2:", image.r2Key);
        } else {
          console.log("[Uploaded Image Delete] Could not delete from R2:", deleteResult.error);
        }
      }
      
      // Delete from database
      await storage.deleteUploadedImage(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Bulk delete uploaded images
  app.post("/api/uploaded-images/bulk-delete", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { imageIds } = req.body;
      if (!imageIds || !Array.isArray(imageIds) || imageIds.length === 0) {
        return res.status(400).json({ error: "Image IDs are required" });
      }
      
      let deletedCount = 0;
      const errors: string[] = [];
      
      for (const imageId of imageIds) {
        try {
          const image = await storage.getUploadedImage(imageId, businessAccountId);
          if (!image) {
            errors.push(`Image ${imageId} not found`);
            continue;
          }
          
          // Delete from R2 if it has an R2 key
          if (image.r2Key) {
            const deleteResult = await r2Storage.deleteFile(image.r2Key);
            if (deleteResult.success) {
              console.log("[Bulk Delete] Deleted from R2:", image.r2Key);
            } else {
              console.log("[Bulk Delete] Could not delete from R2:", deleteResult.error);
            }
          }
          
          await storage.deleteUploadedImage(imageId, businessAccountId);
          deletedCount++;
        } catch (err: any) {
          errors.push(`Failed to delete image ${imageId}: ${err.message}`);
        }
      }
      
      res.json({ 
        success: true, 
        deletedCount,
        errors: errors.length > 0 ? errors : undefined
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Vista Insights - Visual Search Analytics
  app.get("/api/vista/insights", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get all uploaded images with their match data
      const images = await storage.getUploadedImages(businessAccountId);
      
      // Get all products for category analysis
      const allProducts = await storage.getAllProducts(businessAccountId);
      
      // Build product lookup map
      const productMap = new Map<string, any>();
      for (const p of allProducts) {
        productMap.set(p.id, p);
      }
      
      // Analytics aggregation
      const categoryDistribution: Record<string, number> = {};
      const topMatchedProducts: Record<string, { count: number; product: any }> = {};
      const searchesByHour: Record<number, number> = {};
      const searchesByDay: Record<string, number> = {};
      const demandGaps: any[] = []; // Searches with no/few matches
      
      let totalSearches = images.length;
      let searchesWithMatches = 0;
      let searchesWithExactMatch = 0;
      let totalMatchCount = 0;
      
      for (const image of images) {
        // Parse matched products (with error handling for invalid JSON)
        let matches: any[] = [];
        if (image.matchedProducts) {
          try {
            matches = JSON.parse(image.matchedProducts);
          } catch (parseError) {
            console.warn('[Vista Insights] Skipping image with invalid matchedProducts JSON:', image.id);
            matches = [];
          }
        }
        
        if (matches.length > 0) {
          searchesWithMatches++;
          totalMatchCount += matches.length;
          
          // Check for exact matches
          const hasExact = matches.some((m: any) => m.isExactMatch);
          if (hasExact) {
            searchesWithExactMatch++;
          }
          
          // Track unique categories for THIS search event (to count each search once per category)
          const categoriesInThisSearch = new Set<string>();
          
          // Count matched products
          for (const match of matches) {
            if (match.id) {
              if (!topMatchedProducts[match.id]) {
                topMatchedProducts[match.id] = { 
                  count: 0, 
                  product: productMap.get(match.id) || match 
                };
              }
              topMatchedProducts[match.id].count++;
            }
            
            // Extract category from product (track unique per search)
            const product = productMap.get(match.id);
            if (product?.detectedJewelryType) {
              categoriesInThisSearch.add(product.detectedJewelryType);
            }
          }
          
          // Now increment categoryDistribution once per unique category in this search
          for (const category of categoriesInThisSearch) {
            categoryDistribution[category] = (categoryDistribution[category] || 0) + 1;
          }
        } else {
          // This is a demand gap - search with no matches
          demandGaps.push({
            id: image.id,
            imageUrl: image.imageUrl,
            searchedAt: image.createdAt,
            source: image.source
          });
        }
        
        // Time-based analytics
        const searchDate = new Date(image.createdAt);
        const hour = searchDate.getHours();
        const dayKey = searchDate.toISOString().split('T')[0];
        
        searchesByHour[hour] = (searchesByHour[hour] || 0) + 1;
        searchesByDay[dayKey] = (searchesByDay[dayKey] || 0) + 1;
      }
      
      // Format top matched products (sorted by count)
      const topMatched = Object.entries(topMatchedProducts)
        .map(([id, data]) => ({
          id,
          name: data.product?.name || 'Unknown',
          imageUrl: data.product?.imageUrl,
          matchCount: data.count,
          category: data.product?.detectedJewelryType
        }))
        .sort((a, b) => b.matchCount - a.matchCount)
        .slice(0, 10);
      
      // Format category distribution for pie chart
      const categoryData = Object.entries(categoryDistribution)
        .map(([name, value]) => ({ name, value }))
        .sort((a, b) => b.value - a.value);
      
      // Format hourly distribution for bar chart
      const hourlyData = Array.from({ length: 24 }, (_, hour) => ({
        hour: `${hour.toString().padStart(2, '0')}:00`,
        searches: searchesByHour[hour] || 0
      }));
      
      // Format daily trend (last 30 days)
      const today = new Date();
      const dailyData = Array.from({ length: 30 }, (_, i) => {
        const date = new Date(today);
        date.setDate(date.getDate() - (29 - i));
        const dateKey = date.toISOString().split('T')[0];
        return {
          date: dateKey,
          searches: searchesByDay[dateKey] || 0
        };
      });
      
      // Calculate success rate
      const successRate = totalSearches > 0 
        ? Math.round((searchesWithMatches / totalSearches) * 100) 
        : 0;
      
      const exactMatchRate = totalSearches > 0
        ? Math.round((searchesWithExactMatch / totalSearches) * 100)
        : 0;
      
      const avgMatchesPerSearch = searchesWithMatches > 0
        ? Math.round((totalMatchCount / searchesWithMatches) * 10) / 10
        : 0;
      
      res.json({
        summary: {
          totalSearches,
          searchesWithMatches,
          searchesWithExactMatch,
          demandGapsCount: demandGaps.length,
          successRate,
          exactMatchRate,
          avgMatchesPerSearch
        },
        categoryDistribution: categoryData,
        topMatchedProducts: topMatched,
        hourlyDistribution: hourlyData,
        dailyTrend: dailyData,
        demandGaps: demandGaps.slice(0, 20) // Limit to recent 20
      });
    } catch (error: any) {
      console.error('[Vista Insights] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Product search endpoint for Jewelry Showcase with text search and filters
  // Enhanced to search through AI-generated descriptions and attributes
  app.post("/api/products/search", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { query, categoryId, minPrice, maxPrice, page = 1, limit = 20 } = req.body;
      
      // Get all products first
      let allProducts = await storage.getAllProducts(businessAccountId);
      
      // Apply text search filter (search in name, description, AI description, and AI attributes)
      if (query && query.trim()) {
        const searchTerms = query.toLowerCase().trim().split(/\s+/);
        
        // Fetch AI-generated descriptions and attributes for all products
        const productIds = allProducts.map(p => p.id);
        
        // Guard against empty array (inArray fails with empty array)
        let aiDataRows: { productId: string; description: string | null; attributes: any; jewelryType: string | null }[] = [];
        if (productIds.length > 0) {
          aiDataRows = await db.select({
            productId: productJewelryEmbeddings.productId,
            description: productJewelryEmbeddings.description,
            attributes: productJewelryEmbeddings.attributes,
            jewelryType: productJewelryEmbeddings.jewelryType
          })
          .from(productJewelryEmbeddings)
          .where(inArray(productJewelryEmbeddings.productId, productIds));
        }
        
        // Create a map for quick lookup
        const aiDataMap = new Map<string, { description: string | null; attributes: any; jewelryType: string | null }>();
        for (const row of aiDataRows) {
          aiDataMap.set(row.productId, {
            description: row.description,
            attributes: row.attributes,
            jewelryType: row.jewelryType
          });
        }
        
        // Helper function to check if any search term matches a string
        const matchesAnyTerm = (text: string | null | undefined, terms: string[]): boolean => {
          if (!text) return false;
          const lowerText = text.toLowerCase();
          return terms.some(term => lowerText.includes(term));
        };
        
        // Helper function to extract searchable text from attributes
        const getAttributeSearchText = (attributes: any): string => {
          if (!attributes || typeof attributes !== 'object') return '';
          
          const searchableFields: string[] = [];
          
          // Add direct string fields
          if (attributes.metalType) searchableFields.push(attributes.metalType);
          if (attributes.finish) searchableFields.push(attributes.finish);
          if (attributes.designComplexity) searchableFields.push(attributes.designComplexity);
          if (attributes.style) searchableFields.push(attributes.style);
          if (attributes.centerpiece) searchableFields.push(attributes.centerpiece);
          if (attributes.stoneSetting) searchableFields.push(attributes.stoneSetting);
          if (attributes.edgeStyle) searchableFields.push(attributes.edgeStyle);
          if (attributes.necklineStyle) searchableFields.push(attributes.necklineStyle);
          if (attributes.dangleElements) searchableFields.push(attributes.dangleElements);
          if (attributes.layers) searchableFields.push(attributes.layers);
          
          // Add array fields
          if (Array.isArray(attributes.stoneTypes)) {
            searchableFields.push(...attributes.stoneTypes);
          }
          if (Array.isArray(attributes.stoneColors)) {
            searchableFields.push(...attributes.stoneColors);
          }
          if (Array.isArray(attributes.motifs)) {
            searchableFields.push(...attributes.motifs);
          }
          
          return searchableFields.join(' ').toLowerCase();
        };
        
        // Build combined searchable text for each product and filter using ALL terms must match
        allProducts = allProducts.filter(product => {
          // Combine all searchable text for this product
          const searchableTexts: string[] = [];
          
          // Add product name and manual description
          if (product.name) searchableTexts.push(product.name.toLowerCase());
          if (product.description) searchableTexts.push(product.description.toLowerCase());
          
          // Add AI-generated data
          const aiData = aiDataMap.get(product.id);
          if (aiData?.description) searchableTexts.push(aiData.description.toLowerCase());
          if (aiData?.jewelryType) searchableTexts.push(aiData.jewelryType.toLowerCase());
          
          // Add AI attributes
          if (aiData?.attributes) {
            const attrText = getAttributeSearchText(aiData.attributes);
            if (attrText) searchableTexts.push(attrText);
          }
          
          // Combine all text into one searchable string
          const combinedText = searchableTexts.join(' ');
          
          // ALL search terms must match somewhere in the combined text
          return searchTerms.every(term => combinedText.includes(term));
        });
        
        console.log(`[Product Search] Query "${query}" matched ${allProducts.length} products (ALL terms must match in name, description, AI data, or attributes)`);
      }
      
      // Apply category filter
      if (categoryId) {
        const categoryProducts = await db
          .select({ productId: productCategoriesTable.productId })
          .from(productCategoriesTable)
          .where(eq(productCategoriesTable.categoryId, categoryId));
        
        const productIdsWithCategory = new Set(categoryProducts.map(pc => pc.productId));
        allProducts = allProducts.filter(product => productIdsWithCategory.has(product.id));
      }
      
      // Apply price range filter
      if (minPrice !== undefined || maxPrice !== undefined) {
        allProducts = allProducts.filter(product => {
          if (!product.price) return false;
          const price = parseFloat(product.price);
          if (minPrice !== undefined && price < minPrice) return false;
          if (maxPrice !== undefined && price > maxPrice) return false;
          return true;
        });
      }
      
      // Calculate pagination
      const totalCount = allProducts.length;
      const totalPages = Math.ceil(totalCount / limit);
      const offset = (page - 1) * limit;
      const paginatedProducts = allProducts.slice(offset, offset + limit);
      
      // Enrich products with categories and tags
      const enrichedProducts = await Promise.all(
        paginatedProducts.map(async (product) => {
          const [categories, tags] = await Promise.all([
            storage.getProductCategories(product.id, businessAccountId),
            storage.getProductTags(product.id, businessAccountId)
          ]);
          return {
            ...product,
            categories: categories || [],
            tags: tags || []
          };
        })
      );
      
      // Get price range for all products (for slider)
      const allProductsForRange = await storage.getAllProducts(businessAccountId);
      const prices = allProductsForRange
        .filter(p => p.price)
        .map(p => parseFloat(p.price!));
      const priceRange = {
        min: prices.length > 0 ? Math.min(...prices) : 0,
        max: prices.length > 0 ? Math.max(...prices) : 100000
      };
      
      res.json({
        products: enrichedProducts,
        pagination: {
          page,
          limit,
          totalCount,
          totalPages
        },
        priceRange
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Category routes
  app.post("/api/categories", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertCategorySchema.parse({
        ...req.body,
        businessAccountId
      });
      const category = await storage.createCategory(validatedData);
      res.json(category);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/categories", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const categories = await storage.getAllCategories(businessAccountId);
      res.json(categories);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/categories/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const category = await storage.updateCategory(req.params.id, businessAccountId, req.body);
      res.json(category);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/categories/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      await storage.deleteCategory(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Tag routes
  app.post("/api/tags", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertTagSchema.parse({
        ...req.body,
        businessAccountId
      });
      const tag = await storage.createTag(validatedData);
      res.json(tag);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/tags", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const tags = await storage.getAllTags(businessAccountId);
      res.json(tags);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/tags/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const tag = await storage.updateTag(req.params.id, businessAccountId, req.body);
      res.json(tag);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/tags/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      await storage.deleteTag(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Product-Category assignment routes
  app.post("/api/products/:productId/categories", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId } = req.params;
      const { categoryId } = req.body;
      
      if (!categoryId) {
        return res.status(400).json({ error: "Category ID required" });
      }
      
      const assignment = await storage.assignProductToCategory(productId, categoryId);
      res.json(assignment);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/products/:productId/categories", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId } = req.params;
      const categories = await storage.getProductCategories(productId);
      res.json(categories);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/products/:productId/categories/:categoryId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId, categoryId } = req.params;
      await storage.removeProductFromCategory(productId, categoryId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/products/:productId/categories", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId } = req.params;
      const { categoryIds } = req.body;
      
      if (!Array.isArray(categoryIds)) {
        return res.status(400).json({ error: "categoryIds must be an array" });
      }
      
      // Remove all existing categories
      const existingCategories = await storage.getProductCategories(productId);
      for (const category of existingCategories) {
        await storage.removeProductFromCategory(productId, category.id);
      }
      
      // Add new categories
      for (const categoryId of categoryIds) {
        await storage.assignProductToCategory(productId, categoryId);
      }
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Product-Tag assignment routes
  app.post("/api/products/:productId/tags", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId } = req.params;
      const { tagId } = req.body;
      
      if (!tagId) {
        return res.status(400).json({ error: "Tag ID required" });
      }
      
      const assignment = await storage.assignProductToTag(productId, tagId);
      res.json(assignment);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/products/:productId/tags", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId } = req.params;
      const tags = await storage.getProductTags(productId);
      res.json(tags);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/products/:productId/tags/:tagId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId, tagId } = req.params;
      await storage.removeProductFromTag(productId, tagId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/products/:productId/tags", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { productId } = req.params;
      const { tagIds } = req.body;
      
      if (!Array.isArray(tagIds)) {
        return res.status(400).json({ error: "tagIds must be an array" });
      }
      
      // Remove all existing tags
      const existingTags = await storage.getProductTags(productId);
      for (const tag of existingTags) {
        await storage.removeProductFromTag(productId, tag.id);
      }
      
      // Add new tags
      for (const tagId of tagIds) {
        await storage.assignProductToTag(productId, tagId);
      }
      
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Product Relationship routes
  app.post("/api/product-relationships", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertProductRelationshipSchema.parse({
        ...req.body,
        businessAccountId
      });
      const relationship = await storage.createProductRelationship(validatedData);
      res.json(relationship);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/products/:productId/relationships", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productId } = req.params;
      const { type } = req.query;
      
      const relationships = await storage.getProductRelationships(
        productId,
        businessAccountId,
        type as string | undefined
      );
      res.json(relationships);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/products/:productId/related", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { productId } = req.params;
      const relatedProducts = await storage.getRelatedProducts(productId, businessAccountId);
      res.json(relatedProducts);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/product-relationships/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const relationship = await storage.updateProductRelationship(
        req.params.id,
        businessAccountId,
        req.body
      );
      res.json(relationship);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/product-relationships/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      await storage.deleteProductRelationship(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // FAQ routes
  app.post("/api/faqs", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertFaqSchema.parse({
        ...req.body,
        businessAccountId
      });
      const faq = await storage.createFaq(validatedData);
      res.json(faq);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/faqs", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 20, 1), 100);
      const offset = Math.max(parseInt(req.query.offset as string) || 0, 0);
      const search = (req.query.search as string) || undefined;
      const result = await storage.getFaqsPaginated(businessAccountId, limit, offset, search);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/faqs/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const faq = await storage.getFaq(req.params.id, businessAccountId);
      if (!faq) {
        return res.status(404).json({ error: "FAQ not found" });
      }
      res.json(faq);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/faqs/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const faq = await storage.updateFaq(req.params.id, businessAccountId, req.body);
      res.json(faq);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/faqs/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      await storage.deleteFaq(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // FAQ Quality Analyzer - Analyzes FAQ quality and suggests improvements
  app.post("/api/faqs/analyze-quality", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { question, answer } = req.body;
      
      if (!question && !answer) {
        return res.status(400).json({ error: "Question or answer is required" });
      }
      
      // Get business account for context (business name, industry) and OpenAI key
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      const businessName = businessAccount?.name || "the business";
      
      // Get OpenAI API key
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured. Please add your API key in Settings." });
      }
      const openai = new OpenAI({ apiKey: openaiApiKey });
      
      // Get existing FAQs to check for duplicates
      const existingFaqs = await storage.getAllFaqs(businessAccountId);
      const existingQuestions = existingFaqs.map(f => f.question).slice(0, 20);
      
      const analysisPrompt = `You are an FAQ quality analyzer for a business chatbot. Analyze this FAQ and provide improvement suggestions.

Business Context: ${businessName}

FAQ being analyzed:
Question: "${question}"
Answer: "${answer}"

Existing FAQs for duplicate detection:
${existingQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')}

Analyze the FAQ and respond with a JSON object:
{
  "score": <number 1-100, overall quality score>,
  "specificity": <number 1-100, how specific vs generic the question is>,
  "completeness": <number 1-100, how complete the answer is>,
  "searchability": <number 1-100, how easily AI can match user queries to this>,
  "issues": [<array of specific problems found>],
  "suggestions": [<array of actionable improvement suggestions>],
  "improvedQuestion": "<suggested improved version of the question with context>",
  "improvedAnswer": "<optional: improved answer if needed, or null>",
  "similarFaqs": [<array of indices of existing FAQs that are too similar, empty if none>],
  "duplicateWarning": "<warning message if very similar FAQ exists, or null>"
}

Quality Guidelines:
1. Questions should include business/product context (e.g., "What is the fee structure for Symbiosis Online MBA?" not just "What is the fee structure?")
2. Generic questions like "What are the benefits?" should mention WHAT has benefits
3. Answers should be comprehensive but concise
4. Questions should match how real users would ask
5. Avoid ambiguous terms that could apply to any business

Be constructive and helpful. Return ONLY valid JSON.`;

      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: analysisPrompt }],
        temperature: 0.3,
        max_tokens: 1000,
        response_format: { type: "json_object" }
      });
      
      const analysisText = response.choices[0]?.message?.content || "{}";
      let analysis;
      
      try {
        analysis = JSON.parse(analysisText);
      } catch (e) {
        analysis = {
          score: 50,
          specificity: 50,
          completeness: 50,
          searchability: 50,
          issues: ["Could not analyze FAQ"],
          suggestions: ["Please ensure question and answer are clear and specific"],
          improvedQuestion: null,
          improvedAnswer: null,
          similarFaqs: [],
          duplicateWarning: null
        };
      }
      
      // Track AI cost
      aiUsageLogger.logUsage({
        businessAccountId,
        category: "faq_quality_analysis",
        model: "gpt-4o-mini",
        tokensInput: response.usage?.prompt_tokens || 0,
        tokensOutput: response.usage?.completion_tokens || 0,
        metadata: { questionLength: question?.length || 0 }
      }).catch(err => console.error("Error logging AI usage:", err));
      
      res.json(analysis);
    } catch (error: any) {
      console.error("Error analyzing FAQ quality:", error);
      res.status(500).json({ error: error.message || "Failed to analyze FAQ" });
    }
  });

  // Bulk add FAQs
  app.post("/api/faqs/bulk", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { faqs } = req.body;
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      if (!faqs || !Array.isArray(faqs) || faqs.length === 0) {
        return res.status(400).json({ error: "FAQs array is required" });
      }

      // Add businessAccountId to each FAQ and insert
      const createdFaqs = [];
      for (const faq of faqs) {
        const faqData = {
          ...faq,
          businessAccountId
        };
        
        const result = insertFaqSchema.safeParse(faqData);
        if (!result.success) {
          continue; // Skip invalid FAQs
        }
        
        const created = await storage.createFaq(result.data);
        createdFaqs.push(created);
      }

      res.json({ 
        success: true,
        count: createdFaqs.length,
        faqs: createdFaqs
      });
    } catch (error: any) {
      console.error("Error bulk adding FAQs:", error);
      res.status(500).json({ error: error.message || "Failed to add FAQs" });
    }
  });

  // Embed all FAQs that don't have embeddings yet (for vector search)
  app.post("/api/faqs/embed-all", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { faqEmbeddingService } = await import('./services/faqEmbeddingService');
      const embeddedCount = await faqEmbeddingService.embedMissingFAQs(businessAccountId);

      res.json({ 
        success: true,
        message: `Successfully embedded ${embeddedCount} FAQs`,
        embeddedCount
      });
    } catch (error: any) {
      console.error("Error embedding FAQs:", error);
      res.status(500).json({ error: error.message || "Failed to embed FAQs" });
    }
  });

  // Training Documents routes
  app.post("/api/training-documents", requireAuth, requireBusinessAccount, pdfUpload.single('file'), async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      const userId = req.user?.id;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      if (!userId) {
        return res.status(400).json({ error: "User not found" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "PDF file is required" });
      }

      let storageKey: string;
      let storageType: 'r2' | 'local' = 'local';

      // Ensure R2 is initialized
      await r2Storage.ensureInitialized();

      // Try R2 storage first, fall back to local storage
      if (r2Storage.isEnabled()) {
        const result = await r2Storage.uploadFile(
          req.file.buffer,
          req.file.originalname,
          "training-docs",
          req.file.mimetype,
          businessAccountId
        );

        if (result.success && result.key) {
          storageKey = result.key;
          storageType = 'r2';
          console.log('[Training Doc Upload] Uploaded to R2:', storageKey);
        } else {
          console.error('[Training Doc Upload] R2 upload failed:', result.error);
          return res.status(500).json({ error: "Failed to upload training document" });
        }
      } else {
        // Fallback to local storage
        const uniqueName = `${randomUUID()}${path.extname(req.file.originalname)}`;
        const localDir = path.join(trainingDocsDir, businessAccountId);
        
        if (!fs.existsSync(localDir)) {
          fs.mkdirSync(localDir, { recursive: true });
        }
        
        const localPath = path.join(localDir, uniqueName);
        fs.writeFileSync(localPath, req.file.buffer);
        storageKey = localPath;
        console.log('[Training Doc Upload] Saved locally:', storageKey);
      }

      // Create database record
      const documentData = insertTrainingDocumentSchema.parse({
        businessAccountId,
        filename: path.basename(storageKey),
        originalFilename: req.file.originalname,
        fileSize: req.file.size.toString(),
        storageKey: storageKey,
        uploadStatus: 'pending',
        uploadedBy: userId,
      });

      const document = await storage.createTrainingDocument(documentData);

      // Start background processing with buffer for R2 or path for local
      if (storageType === 'r2') {
        pdfProcessingService.processDocumentFromBuffer(
          document.id,
          req.file.buffer,
          businessAccountId,
          req.file.originalname
        ).catch(error => {
          console.error('Background PDF processing error:', error);
        });
      } else {
        pdfProcessingService.processDocument(
          document.id,
          storageKey,
          businessAccountId,
          req.file.originalname
        ).catch(error => {
          console.error('Background PDF processing error:', error);
        });
      }

      res.status(201).json(document);
    } catch (error: any) {
      console.error("Error uploading training document:", error);
      res.status(500).json({ error: error.message || "Failed to upload training document" });
    }
  });

  app.get("/api/training-documents", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const documents = await storage.getTrainingDocuments(businessAccountId);
      res.json(documents);
    } catch (error: any) {
      console.error("Error fetching training documents:", error);
      res.status(500).json({ error: error.message || "Failed to fetch training documents" });
    }
  });

  app.get("/api/training-documents/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const document = await storage.getTrainingDocument(req.params.id, businessAccountId);
      
      if (!document) {
        return res.status(404).json({ error: "Training document not found" });
      }

      res.json(document);
    } catch (error: any) {
      console.error("Error fetching training document:", error);
      res.status(500).json({ error: error.message || "Failed to fetch training document" });
    }
  });

  app.delete("/api/training-documents/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get the document to retrieve the storage key
      const document = await storage.getTrainingDocument(req.params.id, businessAccountId);
      
      if (!document) {
        return res.status(404).json({ error: "Training document not found" });
      }

      // Delete the file from storage
      if (document.storageKey) {
        // Check if it's an R2 key (starts with training-docs/) or local path
        if (document.storageKey.startsWith('training-docs/')) {
          // R2 storage - delete from R2
          const deleteResult = await r2Storage.deleteFile(document.storageKey);
          if (deleteResult.success) {
            console.log('[Training Doc Delete] Deleted from R2:', document.storageKey);
          } else {
            console.log('[Training Doc Delete] Could not delete from R2:', deleteResult.error);
          }
        } else {
          // Local storage - delete from filesystem
          try {
            fs.unlinkSync(document.storageKey);
            console.log('[Training Doc Delete] Deleted from local:', document.storageKey);
          } catch (fileError) {
            console.error('Error deleting local file:', fileError);
          }
        }
      }

      // Delete from database
      await storage.deleteTrainingDocument(req.params.id, businessAccountId);
      
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting training document:", error);
      res.status(500).json({ error: error.message || "Failed to delete training document" });
    }
  });

  // Trigger embedding for an existing training document (migration tool)
  // Note: Available to both business users and superadmins for their own documents
  app.post("/api/training-documents/:id/embed", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Start embedding process (runs in background)
      pdfProcessingService.embedExistingDocument(req.params.id, businessAccountId)
        .then(() => {
          console.log(`[API] Document ${req.params.id} embedding completed successfully`);
        })
        .catch((error) => {
          console.error(`[API] Document ${req.params.id} embedding failed:`, error);
        });
      
      res.json({ 
        success: true, 
        message: "Document embedding started in background. Check document status for progress." 
      });
    } catch (error: any) {
      console.error("Error triggering document embedding:", error);
      res.status(500).json({ error: error.message || "Failed to trigger document embedding" });
    }
  });

  // ==========================================
  // URL Training Endpoints (RAG with vector embeddings)
  // ==========================================
  
  // Add a new URL for training
  app.post("/api/trained-urls", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      const userId = req.user?.id;
      
      if (!businessAccountId || !userId) {
        return res.status(400).json({ error: "Authentication required" });
      }

      const { url, description } = req.body;
      
      if (!url || typeof url !== 'string') {
        return res.status(400).json({ error: "URL is required" });
      }

      // Validate URL format
      try {
        new URL(url);
      } catch {
        return res.status(400).json({ error: "Invalid URL format" });
      }

      const { urlTrainingService } = await import('./services/urlTrainingService');

      // Create the trained URL record
      const [newUrl] = await db.insert(trainedUrls).values({
        businessAccountId,
        url,
        description: description || null,
        addedBy: userId,
        status: 'pending'
      }).returning();

      // Start processing in background
      urlTrainingService.processUrl(newUrl.id, url, businessAccountId).catch(err => {
        console.error(`[API] URL training failed for ${newUrl.id}:`, err.message);
      });

      res.status(201).json({
        success: true,
        data: newUrl,
        message: "URL added and processing started"
      });
    } catch (error: any) {
      console.error("Error adding trained URL:", error);
      res.status(500).json({ error: error.message || "Failed to add URL for training" });
    }
  });

  // Get all trained URLs for business
  app.get("/api/trained-urls", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { urlTrainingService } = await import('./services/urlTrainingService');
      const urls = await urlTrainingService.getTrainedUrls(businessAccountId);

      res.json(urls);
    } catch (error: any) {
      console.error("Error fetching trained URLs:", error);
      res.status(500).json({ error: error.message || "Failed to fetch trained URLs" });
    }
  });

  // Get a single trained URL
  app.get("/api/trained-urls/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { urlTrainingService } = await import('./services/urlTrainingService');
      const url = await urlTrainingService.getTrainedUrl(req.params.id, businessAccountId);

      if (!url) {
        return res.status(404).json({ error: "Trained URL not found" });
      }

      res.json(url);
    } catch (error: any) {
      console.error("Error fetching trained URL:", error);
      res.status(500).json({ error: error.message || "Failed to fetch trained URL" });
    }
  });

  // Delete a trained URL
  app.delete("/api/trained-urls/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { urlTrainingService } = await import('./services/urlTrainingService');
      await urlTrainingService.deleteTrainedUrl(req.params.id, businessAccountId);

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting trained URL:", error);
      res.status(500).json({ error: error.message || "Failed to delete trained URL" });
    }
  });

  // Reprocess a trained URL
  app.post("/api/trained-urls/:id/reprocess", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { urlTrainingService } = await import('./services/urlTrainingService');
      
      // Start reprocessing in background
      urlTrainingService.reprocessUrl(req.params.id, businessAccountId).catch(err => {
        console.error(`[API] URL reprocessing failed for ${req.params.id}:`, err.message);
      });

      res.json({ 
        success: true, 
        message: "URL reprocessing started" 
      });
    } catch (error: any) {
      console.error("Error reprocessing trained URL:", error);
      res.status(500).json({ error: error.message || "Failed to reprocess URL" });
    }
  });

  // AI Instruction Analysis
  app.post("/api/training/analyze", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { instructions } = req.body;
      
      if (!Array.isArray(instructions)) {
        return res.status(400).json({ error: "Instructions array is required" });
      }

      // Get business account for OpenAI API key
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      if (!businessAccount.openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured for this account" });
      }

      // Import instruction analyzer
      const { InstructionAnalyzer } = await import('./services/instructionAnalyzer');
      
      // Create analyzer instance with API key
      const analyzer = new InstructionAnalyzer(businessAccount.openaiApiKey);
      
      // Analyze instructions
      const analysis = await analyzer.analyzeInstructions(instructions);
      
      // Get best practice library and merge missing practices into results
      const bestPracticeLibrary = analyzer.getBestPracticeLibrary();
      
      // Merge library practices that aren't already in the analysis
      const existingPracticeIds = new Set(analysis.bestPractices.map(bp => bp.id));
      const missingPractices = bestPracticeLibrary.filter(bp => !existingPracticeIds.has(bp.id));
      
      if (missingPractices.length > 0) {
        analysis.bestPractices = [...analysis.bestPractices, ...missingPractices];
      }
      
      res.json(analysis);
    } catch (error: any) {
      console.error("Error analyzing instructions:", error);
      res.status(500).json({ error: error.message || "Failed to analyze instructions" });
    }
  });

  // Lead routes
  app.post("/api/leads", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertLeadSchema.parse({
        ...req.body,
        businessAccountId
      });
      const lead = await storage.createLead(validatedData);
      
      // Auto-sync to LeadSquared if enabled (background task, don't block response)
      (async () => {
        try {
          const settings = await storage.getWidgetSettings(businessAccountId);
          
          if (settings && 
              settings.leadsquaredEnabled === 'true' && 
              settings.leadsquaredAccessKey && 
              settings.leadsquaredSecretKey && 
              settings.leadsquaredRegion) {
            
            console.log('[LeadSquared] Auto-syncing new lead:', lead.id);
            
            // Get business account info for sync
            const businessAccount = await storage.getBusinessAccount(businessAccountId);
            
            // Decrypt the secret key
            const { decrypt } = await import('./services/encryptionService');
            const decryptedSecretKey = decrypt(settings.leadsquaredSecretKey);
            
            const { createLeadSquaredService, extractUtmCampaign } = await import('./services/leadsquaredService');
            const leadsquaredService = await createLeadSquaredService({
              accessKey: settings.leadsquaredAccessKey,
              secretKey: decryptedSecretKey,
              region: settings.leadsquaredRegion as 'india' | 'us' | 'other',
              customHost: settings.leadsquaredCustomHost || undefined,
            });
            
            // Get field mappings from database (dynamic, configurable)
            const fieldMappings = await storage.getLeadsquaredFieldMappings(businessAccountId);
            
            // Build context for dynamic field mapping
            const leadContext = {
              lead: {
                name: lead.name || null,
                email: lead.email || null,
                phone: lead.phone || null,
                whatsapp: null,
                createdAt: lead.createdAt || null,
                sourceUrl: lead.sourceUrl || null,
              },
              session: {
                city: lead.city || null,
                utmCampaign: extractUtmCampaign(lead.sourceUrl),
                utmSource: null,
                utmMedium: null,
                pageUrl: lead.sourceUrl || null,
              },
              business: {
                name: businessAccount?.name || null,
                website: businessAccount?.website || null,
              }
            };
            
            console.log('[LeadSquared] Auto-sync using dynamic field mappings, count:', fieldMappings.length);
            
            // Sync to LeadSquared with dynamic field mappings
            const result = await leadsquaredService.createLeadWithMappings(fieldMappings, leadContext);
            
            if (result.success) {
              await storage.updateLead(lead.id, businessAccountId, {
                leadsquaredSyncStatus: 'synced',
                leadsquaredSyncedAt: new Date(),
                leadsquaredLeadId: result.leadId,
                leadsquaredSyncError: null,
                leadsquaredSyncPayload: result.syncPayload || null,
              });
              console.log('[LeadSquared] Auto-sync successful:', lead.id, '→', result.leadId);
            } else {
              await storage.updateLead(lead.id, businessAccountId, {
                leadsquaredSyncStatus: 'failed',
                leadsquaredSyncError: result.message,
              });
              console.error('[LeadSquared] Auto-sync failed:', lead.id, result.message);
            }
          }
        } catch (error: any) {
          console.error('[LeadSquared] Auto-sync error:', error);
          // Try to update lead with error status
          try {
            await storage.updateLead(lead.id, businessAccountId, {
              leadsquaredSyncStatus: 'failed',
              leadsquaredSyncError: error.message,
            });
          } catch (updateError) {
            console.error('[LeadSquared] Failed to update lead status:', updateError);
          }
        }
      })();
      
      res.json(lead);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/leads/export", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { fromDate, toDate, search } = req.query;
      
      // Get all leads without pagination for export
      const result = await storage.getLeadsPaginated(
        businessAccountId,
        {
          fromDate: fromDate as string | undefined,
          toDate: toDate as string | undefined,
          search: search as string | undefined
        },
        undefined, // No limit
        undefined  // No offset
      );
      
      res.json({
        leads: result.leads,
        total: result.total
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/leads", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { fromDate, toDate, search, page = '1', limit = '20' } = req.query;
      
      // Validate and clamp pagination parameters
      const pageNum = Math.max(1, parseInt(page as string) || 1);
      const limitNum = Math.max(1, Math.min(100, parseInt(limit as string) || 20));
      const offset = (pageNum - 1) * limitNum;
      
      // Get paginated leads with filters
      const result = await storage.getLeadsPaginated(
        businessAccountId,
        {
          fromDate: fromDate as string | undefined,
          toDate: toDate as string | undefined,
          search: search as string | undefined
        },
        limitNum,
        offset
      );
      
      res.json({
        leads: result.leads,
        total: result.total
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/leads/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const lead = await storage.getLead(req.params.id, businessAccountId);
      if (!lead) {
        return res.status(404).json({ error: "Lead not found" });
      }
      res.json(lead);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/leads/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      // Only SuperAdmins who are actively impersonating a business account can delete leads
      if (req.user?.role !== "super_admin" || !req.user?.activeBusinessAccountId) {
        return res.status(403).json({ error: "Only administrators can delete leads" });
      }
      
      // Use the impersonated business account ID
      const businessAccountId = req.user.activeBusinessAccountId;
      await storage.deleteLead(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Question Bank routes
  app.post("/api/question-bank", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const entry = await storage.createQuestionBankEntry({
        ...req.body,
        businessAccountId,
      });
      res.json(entry);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/question-bank", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { status, category, search, page = '1', limit = '20' } = req.query;
      const filters: any = {};
      
      if (status) filters.status = status as string;
      if (category) filters.category = category as string;
      if (search) filters.search = search as string;

      const pageNum = parseInt(page as string);
      const limitNum = parseInt(limit as string);
      const offset = (pageNum - 1) * limitNum;

      const result = await storage.getAllQuestionBankEntries(businessAccountId, filters, limitNum, offset);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/question-bank/stats", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const stats = await storage.getQuestionBankStats(businessAccountId);
      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/question-bank/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const entry = await storage.getQuestionBankEntry(req.params.id, businessAccountId);
      if (!entry) {
        return res.status(404).json({ error: "Question bank entry not found" });
      }
      res.json(entry);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/question-bank/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const entry = await storage.updateQuestionBankEntry(req.params.id, businessAccountId, req.body);
      res.json(entry);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/question-bank/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      await storage.deleteQuestionBankEntry(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Support Ticket routes
  app.post("/api/tickets", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Validate request body with Zod schema
      const validatedData = insertSupportTicketSchema.parse({
        ...req.body,
        businessAccountId,
        status: req.body.status || 'open',
        priority: req.body.priority || 'medium'
      });

      const ticket = await storage.createSupportTicket(validatedData);
      
      // Trigger AI analysis asynchronously
      if (ticket.subject && ticket.description) {
        ticketIntelligenceService.analyzeTicket(
          businessAccountId,
          ticket.id,
          ticket.subject,
          ticket.description,
          ticket.customerEmail || ''
        ).catch(error => console.error('Ticket analysis error:', error));
      }

      res.json(ticket);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/tickets", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { status, priority, category } = req.query;
      const filters: any = {};
      
      if (status) filters.status = status as string;
      if (priority) filters.priority = priority as string;
      if (category) filters.category = category as string;

      const tickets = await storage.getAllSupportTickets(businessAccountId, filters);
      res.json(tickets);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/tickets/stats", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const stats = await storage.getTicketStats(businessAccountId);
      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Automation Analytics
  app.get("/api/analytics/automation", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const allTickets = await storage.getAllSupportTickets(businessAccountId);
      
      const totalTickets = allTickets.length;
      const aiResolvedTickets = allTickets.filter((t: any) => t.autoResolved === 'true').length;
      const humanResolvedTickets = totalTickets - aiResolvedTickets;
      
      const aiResolutionRate = totalTickets > 0 ? (aiResolvedTickets / totalTickets) * 100 : 0;
      const humanInterventionRate = totalTickets > 0 ? (humanResolvedTickets / totalTickets) * 100 : 0;
      const hoursSaved = aiResolvedTickets * 1.75;
      
      const resolvedTickets = allTickets.filter((t: any) => t.resolvedAt);
      let totalAIResolveTime = 0, totalHumanResolveTime = 0, aiCount = 0, humanCount = 0;
      
      resolvedTickets.forEach((t: any) => {
        const resolveTime = (new Date(t.resolvedAt).getTime() - new Date(t.createdAt).getTime()) / (1000 * 60 * 60);
        if (t.autoResolved === 'true') {
          totalAIResolveTime += resolveTime;
          aiCount++;
        } else {
          totalHumanResolveTime += resolveTime;
          humanCount++;
        }
      });
      
      const feedbackBreakdown = {
        positive: allTickets.filter((t: any) => t.customerFeedback === 'positive').length,
        negative: allTickets.filter((t: any) => t.customerFeedback === 'negative').length,
        neutral: allTickets.filter((t: any) => !t.customerFeedback || t.customerFeedback === 'neutral').length
      };
      
      const customerSatisfactionRate = feedbackBreakdown.positive > 0 
        ? (feedbackBreakdown.positive / (feedbackBreakdown.positive + feedbackBreakdown.negative)) * 100 
        : 0;
      
      const escalationReasons: Record<string, number> = {};
      allTickets.forEach((t: any) => {
        if (t.escalationReason) {
          const reason = t.escalationReason.split(':')[0] || 'Other';
          escalationReasons[reason] = (escalationReasons[reason] || 0) + 1;
        }
      });
      
      const categoryBreakdown: Record<string, { total: number; aiResolved: number }> = {};
      allTickets.forEach((t: any) => {
        const category = t.category || 'general';
        if (!categoryBreakdown[category]) categoryBreakdown[category] = { total: 0, aiResolved: 0 };
        categoryBreakdown[category].total++;
        if (t.autoResolved === 'true') categoryBreakdown[category].aiResolved++;
      });
      
      const trendData = [];
      for (let i = 6; i >= 0; i--) {
        const date = new Date();
        date.setDate(date.getDate() - i);
        const dateStr = date.toISOString().split('T')[0];
        const dayTickets = allTickets.filter((t: any) => new Date(t.createdAt).toISOString().split('T')[0] === dateStr);
        trendData.push({
          date: dateStr,
          aiResolved: dayTickets.filter((t: any) => t.autoResolved === 'true').length,
          humanResolved: dayTickets.filter((t: any) => t.autoResolved !== 'true' && t.status === 'resolved').length,
          totalTickets: dayTickets.length
        });
      }
      
      res.json({
        aiResolutionRate,
        humanInterventionRate,
        averageAutoResolveTime: aiCount > 0 ? totalAIResolveTime / aiCount : 0,
        averageHumanResolveTime: humanCount > 0 ? totalHumanResolveTime / humanCount : 0,
        customerSatisfactionRate,
        totalTickets,
        aiResolvedTickets,
        humanResolvedTickets,
        hoursSaved,
        escalationReasons,
        feedbackBreakdown,
        categoryBreakdown,
        trendData
      });
    } catch (error: any) {
      console.error('[API] Error getting automation analytics:', error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/tickets/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const ticket = await storage.getSupportTicket(req.params.id, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      // Get messages and attachments
      const [messages, attachments] = await Promise.all([
        storage.getTicketMessages(ticket.id, businessAccountId),
        storage.getTicketAttachments(ticket.id, businessAccountId)
      ]);

      res.json({ ...ticket, messages, attachments });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/tickets/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Validate update fields - make all fields optional for partial updates
      const validatedUpdates = insertSupportTicketSchema.partial().parse(req.body);

      const ticket = await storage.updateSupportTicket(req.params.id, businessAccountId, validatedUpdates);
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/tickets/:id/status", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { status } = req.body;
      if (!status) {
        return res.status(400).json({ error: "Status is required" });
      }

      const ticket = await storage.updateTicketStatus(req.params.id, businessAccountId, status);
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/tickets/:id/priority", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { priority } = req.body;
      if (!priority) {
        return res.status(400).json({ error: "Priority is required" });
      }

      const ticket = await storage.updateTicketPriority(req.params.id, businessAccountId, priority);
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/tickets/:id/resolve", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { isAutoResolved, resolutionSummary } = req.body;
      const ticket = await storage.resolveTicket(
        req.params.id,
        businessAccountId,
        isAutoResolved || false,
        resolutionSummary
      );
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/tickets/:id/close", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const ticket = await storage.closeTicket(req.params.id, businessAccountId);
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/tickets/:id/reopen", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const ticket = await storage.reopenTicket(req.params.id, businessAccountId);
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/tickets/:id/rating", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { rating, feedback } = req.body;
      if (!rating) {
        return res.status(400).json({ error: "Rating is required" });
      }

      const ticket = await storage.updateTicketRating(req.params.id, rating, feedback);
      res.json(ticket);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // AI Operations for tickets
  app.post("/api/tickets/:id/analyze", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const ticket = await storage.getSupportTicket(req.params.id, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      const analysis = await ticketIntelligenceService.analyzeTicket(
        businessAccountId,
        ticket.id,
        ticket.subject,
        ticket.description,
        ticket.customerEmail || ''
      );

      res.json(analysis);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/tickets/:id/auto-resolve", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const ticket = await storage.getSupportTicket(req.params.id, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      const resolution = await ticketIntelligenceService.attemptAutoResolution(
        businessAccountId,
        ticket.id,
        ticket.subject,
        ticket.description
      );

      res.json(resolution);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/tickets/:id/draft-response", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const ticket = await storage.getSupportTicket(req.params.id, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      const messages = await storage.getTicketMessages(ticket.id, businessAccountId);
      const conversationHistory = messages.map(msg => ({
        role: msg.senderType === 'customer' ? 'customer' as const : 'agent' as const,
        content: msg.message
      }));

      const draftResponse = await ticketIntelligenceService.generateAIDraftResponse(
        businessAccountId,
        ticket.id,
        ticket.subject,
        ticket.description,
        conversationHistory
      );

      res.json({ draftResponse });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Agent Response - Sends response to customer via chat
  app.post("/api/tickets/:id/respond", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(403).json({ error: "No business account associated with user" });
      }

      const ticketId = req.params.id;
      const { message } = req.body;

      if (!message || !message.trim()) {
        return res.status(400).json({ error: "Message is required" });
      }

      // Get ticket to find linked conversation
      const ticket = await storage.getSupportTicket(ticketId, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      // Store message in ticket
      const agentName = req.user?.username || 'Agent';
      await storage.createTicketMessage({
        ticketId,
        senderName: agentName,
        senderType: 'agent',
        senderId: req.user?.id,
        message,
        messageType: 'text',
        isInternal: 'false',
        aiDrafted: 'false'
      });

      // If ticket has a linked conversation, send response to chat
      if (ticket.conversationId) {
        await storage.createMessage({
          conversationId: ticket.conversationId,
          role: 'assistant',
          content: message
        });
      }

      // Update ticket status to in_progress if it was open
      if (ticket.status === 'open') {
        await storage.updateSupportTicket(ticketId, businessAccountId, { status: 'in_progress' });
      }

      // AI Learning: If agent sent different response than AI suggested, learn from it
      if (ticket.aiDraftedResponse && ticket.aiDraftedResponse !== message) {
        const { aiLearningService } = await import('./services/aiLearningService');
        await aiLearningService.learnFromHumanCorrection(
          businessAccountId,
          ticketId,
          ticket.description,
          ticket.aiDraftedResponse,
          message,
          ticket.category || 'general'
        );
      }

      res.json({ success: true, message: "Response sent to customer" });
    } catch (error: any) {
      console.error('Error sending agent response:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Ticket Messages
  app.post("/api/tickets/:id/messages", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Verify ticket exists and belongs to business
      const ticket = await storage.getSupportTicket(req.params.id, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      // Validate request body with Zod schema
      const validatedData = insertTicketMessageSchema.parse({
        ...req.body,
        ticketId: req.params.id,
        isInternal: req.body.isInternal || 'false'
      });

      const message = await storage.createTicketMessage(validatedData);
      res.json(message);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/tickets/:id/messages", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const messages = await storage.getTicketMessages(req.params.id, businessAccountId);
      res.json(messages);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Ticket Attachments
  app.post("/api/tickets/:id/attachments", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Verify ticket exists and belongs to business
      const ticket = await storage.getSupportTicket(req.params.id, businessAccountId);
      if (!ticket) {
        return res.status(404).json({ error: "Ticket not found" });
      }

      const attachmentData = {
        ...req.body,
        ticketId: req.params.id
      };

      const attachment = await storage.createTicketAttachment(attachmentData);
      res.json(attachment);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/tickets/:id/attachments", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const attachments = await storage.getTicketAttachments(req.params.id, businessAccountId);
      res.json(attachments);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/tickets/attachments/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await storage.deleteTicketAttachment(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Canned Responses
  app.post("/api/canned-responses", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const responseData = {
        ...req.body,
        businessAccountId
      };

      const cannedResponse = await storage.createCannedResponse(responseData);
      res.json(cannedResponse);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/canned-responses", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const responses = await storage.getAllCannedResponses(businessAccountId);
      res.json(responses);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/canned-responses/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const response = await storage.getCannedResponse(req.params.id, businessAccountId);
      if (!response) {
        return res.status(404).json({ error: "Canned response not found" });
      }

      res.json(response);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/canned-responses/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const response = await storage.updateCannedResponse(req.params.id, businessAccountId, req.body);
      res.json(response);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/canned-responses/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await storage.deleteCannedResponse(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/canned-responses/:id/use", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await storage.incrementCannedResponseUsage(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Ticket Insights
  app.post("/api/ticket-insights", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const insightData = {
        ...req.body,
        businessAccountId
      };

      const insight = await storage.createTicketInsight(insightData);
      res.json(insight);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/ticket-insights", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { status, insightType } = req.query;
      const filters: any = {};
      
      if (status) filters.status = status as string;
      if (insightType) filters.insightType = insightType as string;

      const insights = await storage.getAllTicketInsights(businessAccountId, filters);
      res.json(insights);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/ticket-insights/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const insight = await storage.getTicketInsight(req.params.id, businessAccountId);
      if (!insight) {
        return res.status(404).json({ error: "Insight not found" });
      }

      res.json(insight);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/ticket-insights/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const insight = await storage.updateTicketInsight(req.params.id, businessAccountId, req.body);
      res.json(insight);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/ticket-insights/:id/review", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      const userId = req.user?.id;
      if (!businessAccountId || !userId) {
        return res.status(400).json({ error: "Business account or user not found" });
      }

      const { status } = req.body;
      if (!status) {
        return res.status(400).json({ error: "Status is required" });
      }

      const insight = await storage.markInsightAsReviewed(req.params.id, businessAccountId, userId, status);
      res.json(insight);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/ticket-insights/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await storage.deleteTicketInsight(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Appointment Calendar routes
  // Schedule Template routes
  app.post("/api/schedule-templates", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertScheduleTemplateSchema.parse({
        ...req.body,
        businessAccountId
      });
      const template = await storage.createScheduleTemplate(validatedData);
      res.json(template);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/schedule-templates", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const templates = await storage.getScheduleTemplates(businessAccountId);
      res.json(templates);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/schedule-templates/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      const template = await storage.updateScheduleTemplate(req.params.id, businessAccountId, req.body);
      res.json(template);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/schedule-templates/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      await storage.deleteScheduleTemplate(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Slot Override routes
  app.post("/api/slot-overrides", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      console.log('[Slot Override] Request body:', req.body);
      
      const validatedData = insertSlotOverrideSchema.parse({
        ...req.body,
        slotDate: new Date(req.body.slotDate),
        durationMinutes: String(req.body.durationMinutes),
        businessAccountId
      });
      const override = await storage.createSlotOverride(validatedData);
      res.json(override);
    } catch (error: any) {
      console.error('[Slot Override] Validation error:', error);
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/slot-overrides", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { startDate, endDate } = req.query;
      if (!startDate || !endDate) {
        return res.status(400).json({ error: "startDate and endDate query parameters required" });
      }
      
      const overrides = await storage.getSlotOverridesForRange(
        businessAccountId,
        new Date(startDate as string),
        new Date(endDate as string)
      );
      res.json(overrides);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/slot-overrides/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { id } = req.params;
      const validatedData = insertSlotOverrideSchema.parse({
        ...req.body,
        slotDate: new Date(req.body.slotDate),
        durationMinutes: String(req.body.durationMinutes),
        businessAccountId
      });
      
      const updated = await storage.updateSlotOverride(id, businessAccountId, validatedData);
      
      if (!updated) {
        return res.status(404).json({ error: "Override not found" });
      }
      
      res.json(updated);
    } catch (error: any) {
      console.error("[API] Update slot override error:", error);
      res.status(400).json({ error: error.message });
    }
  });

  app.delete("/api/slot-overrides/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      await storage.deleteSlotOverride(req.params.id, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Appointment routes
  app.post("/api/appointments", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const validatedData = insertAppointmentSchema.parse({
        ...req.body,
        businessAccountId
      });
      const appointment = await storage.createAppointment(validatedData);
      res.json(appointment);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get("/api/appointments", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { startDate, endDate, status } = req.query;
      
      if (status && typeof status === 'string') {
        const appointments = await storage.getAppointmentsByStatus(businessAccountId, status);
        return res.json(appointments);
      }
      
      if (startDate && endDate) {
        const appointments = await storage.getAppointmentsForRange(
          businessAccountId,
          new Date(startDate as string),
          new Date(endDate as string)
        );
        return res.json(appointments);
      }
      
      const appointments = await storage.getAllAppointments(businessAccountId);
      res.json(appointments);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/appointments/:id/status", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { status, cancellationReason } = req.body;
      if (!status) {
        return res.status(400).json({ error: "Status is required" });
      }
      
      const appointment = await storage.updateAppointmentStatus(
        req.params.id,
        businessAccountId,
        status,
        cancellationReason
      );
      res.json(appointment);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Conversations routes
  app.get("/api/conversations", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const { fromDate, toDate, search, page = '1', limit = '20' } = req.query;
      
      // Validate and clamp pagination parameters
      const pageNum = Math.max(1, parseInt(page as string) || 1);
      const limitNum = Math.max(1, Math.min(100, parseInt(limit as string) || 20));
      const offset = (pageNum - 1) * limitNum;
      
      // Get paginated conversations with filters
      const result = await storage.getAllConversations(
        businessAccountId,
        {
          fromDate: fromDate as string | undefined,
          toDate: toDate as string | undefined,
          search: search as string | undefined
        },
        limitNum,
        offset
      );
      
      // Get message counts efficiently for all conversations
      const conversationIds = result.conversations.map(conv => conv.id);
      const messageCounts = await storage.getMessageCountsForConversations(conversationIds);
      
      const conversationsWithCounts = result.conversations.map(conv => ({
        ...conv,
        messageCount: messageCounts[conv.id] || 0
      }));
      
      res.json({
        conversations: conversationsWithCounts,
        total: result.total
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/conversations/:id/messages", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const conversationId = req.params.id;
      
      // Get messages - getMessagesByConversation now verifies access internally
      const messages = await storage.getMessagesByConversation(conversationId, businessAccountId);
      res.json(messages);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/conversations/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }
      
      const conversationId = req.params.id;
      
      await storage.deleteConversation(conversationId, businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Journey Leads routes
  app.get("/api/journey-leads", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { fromDate, toDate, search, page = '1', limit = '20' } = req.query;
      
      // Validate and clamp pagination parameters
      const pageNum = Math.max(1, parseInt(page as string) || 1);
      const limitNum = Math.max(1, Math.min(100, parseInt(limit as string) || 20));
      const offset = (pageNum - 1) * limitNum;

      // Build query to fetch journey responses grouped by conversation
      const { sql: dsql, eq, and, gte, lte, desc, or, ilike, inArray } = await import('drizzle-orm');
      const { conversationJourneys, journeySessions, journeyResponses, journeySteps, conversations } = await import('../shared/schema');

      let conditions = [eq(journeySessions.businessAccountId, businessAccountId)];

      // Date filters
      if (fromDate) {
        conditions.push(gte(journeySessions.createdAt, new Date(fromDate as string)));
      }
      if (toDate) {
        conditions.push(lte(journeySessions.createdAt, new Date(toDate as string)));
      }

      // Search filter (search in conversation title or journey name)
      if (search) {
        const searchTerm = `%${search}%`;
        conditions.push(
          or(
            ilike(conversations.title, searchTerm),
            ilike(conversationJourneys.name, searchTerm)
          )!
        );
      }

      // Get total count
      const countResult = await db
        .select({ count: dsql<number>`count(distinct ${journeySessions.id})` })
        .from(journeySessions)
        .leftJoin(conversations, eq(journeySessions.conversationId, conversations.id))
        .leftJoin(conversationJourneys, eq(journeySessions.journeyId, conversationJourneys.id))
        .where(and(...conditions));

      const total = Number(countResult[0]?.count || 0);

      // Get journey sessions with journey and conversation details
      const sessions = await db
        .select({
          sessionId: journeySessions.id,
          journeyId: journeySessions.journeyId,
          journeyName: conversationJourneys.name,
          conversationId: journeySessions.conversationId,
          conversationTitle: conversations.title,
          completed: journeySessions.completed,
          createdAt: journeySessions.createdAt,
        })
        .from(journeySessions)
        .leftJoin(conversations, eq(journeySessions.conversationId, conversations.id))
        .leftJoin(conversationJourneys, eq(journeySessions.journeyId, conversationJourneys.id))
        .where(and(...conditions))
        .orderBy(desc(journeySessions.createdAt))
        .limit(limitNum)
        .offset(offset);

      // Get all responses for these journey sessions using direct sessionId join
      const sessionIds = sessions.map(s => s.sessionId);
      
      const responses = sessionIds.length > 0 ? await db
        .select({
          sessionId: journeyResponses.sessionId,
          response: journeyResponses.response,
          questionText: journeySteps.questionText,
          stepOrder: journeySteps.stepOrder,
        })
        .from(journeyResponses)
        .leftJoin(journeySteps, eq(journeyResponses.stepId, journeySteps.id))
        .where(inArray(journeyResponses.sessionId, sessionIds))
        .orderBy(journeySteps.stepOrder) : [];

      // Group responses by journey session
      const journeyLeads = sessions.map(session => {
        const sessionResponses = responses
          .filter(r => r.sessionId === session.sessionId)
          .map(r => ({
            question: r.questionText || 'Unknown',
            answer: r.response,
            stepOrder: r.stepOrder || 0,
          }));

        return {
          id: session.sessionId,
          journeyName: session.journeyName || 'Unknown Journey',
          conversationId: session.conversationId,
          conversationTitle: session.conversationTitle || 'Untitled Conversation',
          completed: session.completed === 'true',
          responses: sessionResponses,
          createdAt: session.createdAt,
        };
      });

      res.json({
        journeyLeads,
        total,
      });
    } catch (error: any) {
      console.error('[Journey Leads API] Error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Business Account / About routes
  app.get("/api/about", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const account = await storage.getBusinessAccount(businessAccountId);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      res.json({ 
        name: account.name,
        description: account.description || "",
        website: account.website || ""
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/about", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { description } = req.body;
      if (typeof description !== 'string') {
        return res.status(400).json({ error: "Description must be a string" });
      }

      const account = await storage.updateBusinessAccountDescription(businessAccountId, description);
      res.json({ 
        name: account.name,
        description: account.description || ""
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Website Analysis routes
  app.get("/api/website-analysis", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const analysis = await storage.getWebsiteAnalysis(businessAccountId);
      if (!analysis) {
        return res.json({ 
          status: 'not_started',
          websiteUrl: '',
          analyzedContent: null 
        });
      }

      res.json({
        status: analysis.status,
        websiteUrl: analysis.websiteUrl,
        analyzedContent: analysis.analyzedContent ? JSON.parse(analysis.analyzedContent) : null,
        errorMessage: analysis.errorMessage,
        lastAnalyzedAt: analysis.lastAnalyzedAt,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/website-analysis", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { websiteUrl, additionalPages, analyzeOnlyAdditional } = req.body;
      if (!websiteUrl || typeof websiteUrl !== 'string') {
        return res.status(400).json({ error: "Website URL is required" });
      }

      // Validate additional pages if provided
      let pagesToAnalyze: string[] = [];
      
      if (analyzeOnlyAdditional) {
        // Only analyze additional pages - don't include main URL
        if (!additionalPages || !Array.isArray(additionalPages) || additionalPages.length === 0) {
          return res.status(400).json({ error: "No additional pages provided" });
        }
        pagesToAnalyze = additionalPages;
      } else {
        // Full analysis - include main URL
        pagesToAnalyze = [websiteUrl];
        if (additionalPages && Array.isArray(additionalPages)) {
          pagesToAnalyze.push(...additionalPages);
        }
      }

      // Validate that all pages are from the same domain
      try {
        const baseUrl = new URL(websiteUrl);
        for (const page of pagesToAnalyze) {
          const pageUrl = new URL(page);
          if (pageUrl.hostname !== baseUrl.hostname) {
            return res.status(400).json({ 
              error: "All pages must be from the same domain as the configured website" 
            });
          }
        }
      } catch (error) {
        return res.status(400).json({ error: "Invalid URL format" });
      }

      // Get business account to retrieve OpenAI API key
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount?.openaiApiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured. Please contact SuperAdmin to set it up." });
      }

      // Use the API key directly (stored as plain text)
      const apiKey = businessAccount.openaiApiKey;

      // Import the service here to avoid circular dependencies
      const { websiteAnalysisService } = await import("./websiteAnalysisService");

      // Save initial record
      await storage.upsertWebsiteAnalysis(businessAccountId, {
        websiteUrl,
        status: 'pending',
      });

      // Start analysis asynchronously (don't wait for it)
      // Determine which analysis method to use:
      // - If no additional pages specified, do full multi-page crawling (analyzeWebsite)
      // - If specific pages provided, analyze only those pages (analyzeWebsitePages)
      if (!additionalPages || additionalPages.length === 0) {
        // Full website analysis with automatic multi-page crawling
        websiteAnalysisService.analyzeWebsite(websiteUrl, businessAccountId, apiKey)
          .catch(error => {
            console.error('[Website Analysis] Error:', error);
          });
      } else {
        // Analyze specific pages only (manual page selection)
        const shouldAppend = analyzeOnlyAdditional || additionalPages?.length > 0;
        websiteAnalysisService.analyzeWebsitePages(pagesToAnalyze, businessAccountId, apiKey, shouldAppend)
          .catch(error => {
            console.error('[Website Analysis] Error:', error);
          });
      }

      const message = analyzeOnlyAdditional
        ? `Analyzing ${pagesToAnalyze.length} additional ${pagesToAnalyze.length === 1 ? 'page' : 'pages'}. Data will be merged with existing analysis...`
        : pagesToAnalyze.length > 1 
          ? `Website analysis started for ${pagesToAnalyze.length} pages. This may take a few minutes...`
          : 'Website analysis started. This may take a minute...';

      res.json({ 
        status: 'pending',
        message 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Update website analysis content (edit extracted data)
  app.patch("/api/website-analysis", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { analyzedContent } = req.body;
      if (!analyzedContent) {
        return res.status(400).json({ error: "Analyzed content is required" });
      }

      // Validate the content structure using Zod schema
      const validationResult = updateWebsiteAnalysisSchema.safeParse(analyzedContent);
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Invalid content format",
          details: validationResult.error.errors 
        });
      }

      // Get existing analysis
      const existingAnalysis = await storage.getWebsiteAnalysis(businessAccountId);
      if (!existingAnalysis) {
        return res.status(404).json({ error: "No website analysis found to update" });
      }

      // Update only the analyzed content (validated), preserving websiteUrl and status
      await storage.upsertWebsiteAnalysis(businessAccountId, {
        websiteUrl: existingAnalysis.websiteUrl,
        status: 'completed',
        analyzedContent: JSON.stringify(validationResult.data),
      });

      res.json({ 
        success: true,
        message: "Website analysis content updated successfully" 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete/reset website analysis (start fresh)
  app.delete("/api/website-analysis", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Delete the website analysis record
      await storage.deleteWebsiteAnalysis(businessAccountId);

      // Also delete all analyzed pages history
      await storage.deleteAnalyzedPages(businessAccountId);

      res.json({ 
        success: true,
        message: "Website analysis reset successfully" 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Analyzed Pages routes
  app.get("/api/analyzed-pages", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const pages = await storage.getAnalyzedPages(businessAccountId);
      res.json(pages);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/analyzed-pages/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { id } = req.params;
      await storage.deleteAnalyzedPage(id, businessAccountId);
      
      // Invalidate business context cache so Chroney doesn't use deleted page
      businessContextCache.invalidate(BusinessContextCache.KEYS.BUSINESS_CONTEXT(businessAccountId));
      
      res.json({ success: true, message: "Analyzed page deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Avatar upload endpoint
  app.post("/api/widget-settings/avatar/upload", requireAuth, requireBusinessAccount, avatarUpload.single('avatar'), async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      let avatarUrl: string;

      // Ensure R2 is initialized (checks database config if not already loaded)
      await r2Storage.ensureInitialized();

      // Try R2 storage first, fall back to local storage
      if (r2Storage.isEnabled()) {
        const result = await r2Storage.uploadFile(
          req.file.buffer,
          req.file.originalname,
          "avatars",
          req.file.mimetype,
          businessAccountId
        );

        if (result.success && result.url) {
          avatarUrl = result.url;
          console.log('[Avatar Upload] Uploaded to R2:', avatarUrl);
        } else {
          console.error('[Avatar Upload] R2 upload failed:', result.error);
          return res.status(500).json({ error: "Failed to upload avatar" });
        }
      } else {
        // Fallback to local storage
        const uniqueName = `avatar_${Date.now()}_${randomUUID()}${path.extname(req.file.originalname)}`;
        const filepath = path.join(avatarDir, uniqueName);
        fs.writeFileSync(filepath, req.file.buffer);
        avatarUrl = `/avatars/custom/${uniqueName}`;
        console.log('[Avatar Upload] Saved locally:', avatarUrl);
      }

      // Add to customAvatars array in widget settings
      const settings = await storage.getWidgetSettings(businessAccountId);
      const existingAvatars = (settings?.customAvatars as Array<{url: string, uploadedAt: string}>) || [];
      const updatedAvatars = [...existingAvatars, { url: avatarUrl, uploadedAt: new Date().toISOString() }];
      
      await storage.upsertWidgetSettings(businessAccountId, {
        customAvatars: updatedAvatars,
        avatarType: 'custom',
        avatarUrl: avatarUrl
      });
      
      businessContextCache.invalidate(BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId));

      res.json({ avatarUrl, customAvatars: updatedAvatars });
    } catch (error: any) {
      console.error("Error uploading avatar:", error);
      res.status(500).json({ error: error.message || "Failed to upload avatar" });
    }
  });

  // Delete custom avatar endpoint
  app.delete("/api/widget-settings/avatar", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { avatarUrl } = req.body;
      if (!avatarUrl) {
        return res.status(400).json({ error: "Avatar URL is required" });
      }

      // Get current settings
      const settings = await storage.getWidgetSettings(businessAccountId);
      const existingAvatars = (settings?.customAvatars as Array<{url: string, uploadedAt: string}>) || [];
      
      // Remove from customAvatars array
      const updatedAvatars = existingAvatars.filter(a => a.url !== avatarUrl);
      
      // Delete from R2 or local storage
      // Ensure R2 is initialized to check if it's enabled and get proper URL matching
      await r2Storage.ensureInitialized();
      
      if (avatarUrl.startsWith('http')) {
        // R2 storage - try to extract key and delete
        const r2Key = r2Storage.extractKeyFromUrl(avatarUrl);
        console.log('[Avatar Delete] Attempting R2 deletion for URL:', avatarUrl, 'Extracted key:', r2Key);
        if (r2Key) {
          const deleteResult = await r2Storage.deleteFile(r2Key);
          if (deleteResult.success) {
            console.log('[Avatar Delete] Deleted from R2:', r2Key);
          } else {
            console.log('[Avatar Delete] Could not delete from R2:', deleteResult.error);
          }
        } else {
          console.log('[Avatar Delete] Could not extract R2 key from URL:', avatarUrl);
        }
      } else if (avatarUrl.startsWith('/avatars/custom/')) {
        // Local storage
        const filename = avatarUrl.replace('/avatars/custom/', '');
        const filepath = path.join(avatarDir, filename);
        try {
          fs.unlinkSync(filepath);
          console.log('[Avatar Delete] Deleted from local:', filepath);
        } catch (fileError) {
          console.error('[Avatar Delete] Could not delete local file:', fileError);
        }
      }

      // Update settings - if deleted avatar was selected, reset to first available or none
      const updateData: any = { customAvatars: updatedAvatars };
      
      if (settings?.avatarUrl === avatarUrl) {
        // Current avatar was deleted, select another or reset
        if (updatedAvatars.length > 0) {
          updateData.avatarUrl = updatedAvatars[0].url;
          updateData.avatarType = 'custom';
        } else {
          updateData.avatarUrl = null;
          updateData.avatarType = 'none';
        }
      }

      await storage.upsertWidgetSettings(businessAccountId, updateData);
      
      businessContextCache.invalidate(BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId));

      res.json({ success: true, customAvatars: updatedAvatars });
    } catch (error: any) {
      console.error("Error deleting avatar:", error);
      res.status(500).json({ error: error.message || "Failed to delete avatar" });
    }
  });

  // Avatar selection endpoint
  app.put("/api/widget-settings/avatar", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { avatarType, avatarUrl } = req.body;

      // Validate avatarType
      const validAvatarTypes = ['none', 'preset-female-1', 'preset-female-2', 'preset-female-3', 'preset-male-1', 'preset-male-2', 'preset-male-3', 'custom'];
      if (!avatarType || !validAvatarTypes.includes(avatarType)) {
        return res.status(400).json({ error: "Invalid avatar type" });
      }

      // For custom avatars, avatarUrl is required
      if (avatarType === 'custom' && !avatarUrl) {
        return res.status(400).json({ error: "Avatar URL is required for custom avatars" });
      }

      // Update widget settings with avatar selection
      const updateData: Partial<{ avatarType: string; avatarUrl: string | null }> = {
        avatarType
      };

      if (avatarType === 'custom') {
        updateData.avatarUrl = avatarUrl;
      } else {
        // Clear avatarUrl for non-custom avatars
        updateData.avatarUrl = null;
      }

      const settings = await storage.upsertWidgetSettings(businessAccountId, updateData);
      
      businessContextCache.invalidate(BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId));
      
      res.json(settings);
    } catch (error: any) {
      console.error("Error updating avatar:", error);
      res.status(500).json({ error: error.message || "Failed to update avatar" });
    }
  });

  // Showcase logo upload endpoint
  app.post("/api/widget-settings/showcase-logo/upload", requireAuth, requireBusinessAccount, avatarUpload.single('logo'), async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      let logoUrl: string;

      // Ensure R2 is initialized
      await r2Storage.ensureInitialized();

      // Try R2 storage first, fall back to local storage
      if (r2Storage.isEnabled()) {
        const result = await r2Storage.uploadFile(
          req.file.buffer,
          req.file.originalname,
          "showcase-logos",
          req.file.mimetype,
          businessAccountId
        );

        if (result.success && result.url) {
          logoUrl = result.url;
          console.log('[Showcase Logo Upload] Uploaded to R2:', logoUrl);
        } else {
          console.error('[Showcase Logo Upload] R2 upload failed:', result.error);
          return res.status(500).json({ error: "Failed to upload logo" });
        }
      } else {
        // Fallback to local storage
        const uniqueName = `showcase_logo_${Date.now()}_${randomUUID()}${path.extname(req.file.originalname)}`;
        const filepath = path.join(avatarDir, uniqueName);
        fs.writeFileSync(filepath, req.file.buffer);
        logoUrl = `/avatars/custom/${uniqueName}`;
        console.log('[Showcase Logo Upload] Saved locally:', logoUrl);
      }

      // Update widget settings with new logo
      await storage.upsertWidgetSettings(businessAccountId, {
        showcaseLogo: logoUrl
      });
      
      businessContextCache.invalidate(BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId));

      res.json({ logoUrl });
    } catch (error: any) {
      console.error("Error uploading showcase logo:", error);
      res.status(500).json({ error: error.message || "Failed to upload logo" });
    }
  });

  // Delete showcase logo endpoint
  app.delete("/api/widget-settings/showcase-logo", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const settings = await storage.getWidgetSettings(businessAccountId);
      const logoUrl = settings?.showcaseLogo;

      if (logoUrl) {
        // Delete from R2 or local storage
        await r2Storage.ensureInitialized();
        
        if (logoUrl.startsWith('http')) {
          const r2Key = r2Storage.extractKeyFromUrl(logoUrl);
          if (r2Key) {
            await r2Storage.deleteFile(r2Key);
            console.log('[Showcase Logo Delete] Deleted from R2:', r2Key);
          }
        } else if (logoUrl.startsWith('/avatars/custom/')) {
          const filename = logoUrl.replace('/avatars/custom/', '');
          const filepath = path.join(avatarDir, filename);
          try {
            fs.unlinkSync(filepath);
            console.log('[Showcase Logo Delete] Deleted from local:', filepath);
          } catch (fileError) {
            console.error('[Showcase Logo Delete] Could not delete local file:', fileError);
          }
        }
      }

      // Clear the logo URL
      await storage.upsertWidgetSettings(businessAccountId, {
        showcaseLogo: null
      });
      
      businessContextCache.invalidate(BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId));

      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting showcase logo:", error);
      res.status(500).json({ error: error.message || "Failed to delete logo" });
    }
  });

  // Widget Settings routes
  // Public endpoint for widget settings (used by embed iframe)
  app.get("/api/widget-settings/public", async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account ID required" });
      }

      let settings = await storage.getWidgetSettings(businessAccountId);
      
      // If no settings exist, create default ones
      if (!settings) {
        settings = await storage.upsertWidgetSettings(businessAccountId, {});
      }

      // Get business account to check if voice mode and visual search are enabled
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      const voiceModeEnabled = businessAccount?.voiceModeEnabled === "true";
      const visualSearchEnabled = businessAccount?.visualSearchEnabled === "true";

      // Force chat-only mode when voice mode is disabled
      const chatMode = !voiceModeEnabled ? "chat-only" : (settings.chatMode || "both");

      res.json({ ...settings, voiceModeEnabled, visualSearchEnabled, chatMode });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/widget-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      let settings = await storage.getWidgetSettings(businessAccountId);
      
      // If no settings exist, create default ones
      if (!settings) {
        settings = await storage.upsertWidgetSettings(businessAccountId, {});
      }

      // Get business account to check if voice mode and visual search are enabled
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      const voiceModeEnabled = businessAccount?.voiceModeEnabled === "true";
      const visualSearchEnabled = businessAccount?.visualSearchEnabled === "true";

      // Force chat-only mode when voice mode is disabled
      const chatMode = !voiceModeEnabled ? "chat-only" : (settings.chatMode || "both");

      // Redact sensitive Twilio credentials from response
      const safeSettings = {
        ...settings,
        voiceModeEnabled,
        visualSearchEnabled,
        chatMode,
        twilioAccountSid: settings.twilioAccountSid 
          ? `AC...${settings.twilioAccountSid.slice(-4)}`
          : null,
        twilioAuthToken: settings.twilioAuthToken 
          ? '••••••••'
          : null,
        visualSearchModel: businessAccount?.visualSearchModel || 'google_vision_warehouse',
        googleVisionWarehouseCorpusId: businessAccount?.googleVisionWarehouseCorpusId || null,
        googleVisionWarehouseIndexId: businessAccount?.googleVisionWarehouseIndexId || null,
        googleVisionWarehouseEndpointId: businessAccount?.googleVisionWarehouseEndpointId || null,
        googleVisionWarehouseProjectNumber: businessAccount?.googleVisionWarehouseProjectNumber || null,
        googleVisionWarehouseCredentialsConfigured: !!businessAccount?.googleVisionWarehouseCredentials,
      };

      res.json(safeSettings);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/widget-settings", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get business account to check voiceModeEnabled flag
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      let { 
        chatColor, chatColorEnd, widgetHeaderText, welcomeMessageType, welcomeMessage, 
        buttonStyle, buttonAnimation, personality, currency, customInstructions,
        appointmentBookingEnabled,
        appointmentSuggestRules,
        enableCartRecovery, recoveryTriggerMinutes, recoveryDiscountType, recoveryDiscountValue,
        recoveryEmailEnabled, recoveryWhatsappEnabled, twilioAccountSid, twilioAuthToken, twilioWhatsappFrom,
        widgetWidth, widgetHeight, widgetPosition, bubbleSize, sizePreset, autoOpenChat, autoOpenFrequency, openingSoundEnabled, openingSoundStyle, voiceSelection, voiceModeStyle, chatMode,
        conversationStarters, conversationStartersEnabled, showStartersOnPill,
        inactivityNudgeEnabled, inactivityNudgeDelay, inactivityNudgeMessage, inactivityNudgeMessages, smartNudgeEnabled,
        proactiveNudgeEnabled, proactiveNudgeDelay, proactiveNudgeMessage, proactiveNudgeMessages, proactiveNudgeRepeat,
        centerBannerEnabled, centerBannerDelay, centerBannerTitle, centerBannerDescription,
        centerBannerButtonText, centerBannerShowOnce, centerBannerBackgroundStyle,
        centerBannerStartColor, centerBannerEndColor, centerBannerTextColor, centerBannerImageUrl,
        reengagementBannerEnabled, reengagementBannerDelay, reengagementBannerTitle,
        reengagementBannerDescription, reengagementBannerButtonText,
        languageSelectorEnabled, availableLanguages,
        visualSimilarityThreshold,
        clipSimilarityThreshold, descriptionSimilarityThreshold, attributeSimilarityThreshold,
        perfectMatchThreshold, verySimilarThreshold, somewhatSimilarThreshold, showMatchPercentage,
        showcaseLogo, showcaseThemeColor, showcaseThemePreset,
        backgroundRemovalEnabled,
        productPageModeEnabled, showAiTrivia, showSuggestedQuestions, showReviewSummary,
        // Shopping features
        productCarouselEnabled, productCarouselTitle, featuredProductIds,
        quickBrowseEnabled, quickBrowseButtons,
        productComparisonEnabled,
        whatsappOrderEnabled, whatsappOrderNumber, whatsappOrderMessage,
        addToCartEnabled,
        tryOnEnabled,
        responseLength,
        // Visual search model settings (stored in business_accounts)
        visualSearchModel, googleVisionWarehouseCorpusId, googleVisionWarehouseIndexId, googleVisionWarehouseEndpointId, googleVisionWarehouseProjectNumber
      } = req.body;
      
      // Force chat-only mode when voice mode is disabled
      if (businessAccount.voiceModeEnabled === 'false' && chatMode !== 'chat-only') {
        chatMode = 'chat-only';
      }
      
      const updateData: Partial<{ 
        chatColor: string; chatColorEnd: string; widgetHeaderText: string; 
        welcomeMessageType: string; welcomeMessage: string; buttonStyle: string; 
        buttonAnimation: string; personality: string; currency: string; 
        customInstructions: string; cachedIntro: string | null;
        appointmentBookingEnabled: string;
        appointmentSuggestRules: any;
        enableCartRecovery: string; recoveryTriggerMinutes: string; 
        recoveryDiscountType: string; recoveryDiscountValue: string;
        recoveryEmailEnabled: string; recoveryWhatsappEnabled: string;
        twilioAccountSid: string; twilioAuthToken: string; twilioWhatsappFrom: string;
        widgetWidth: string; widgetHeight: string; widgetPosition: string;
        bubbleSize: string; sizePreset: string; autoOpenChat: string; autoOpenFrequency: string; openingSoundEnabled: string; openingSoundStyle: string; voiceSelection: string;
        voiceModeStyle: string; chatMode: string;
        conversationStarters: string; conversationStartersEnabled: string; showStartersOnPill: string;
        inactivityNudgeEnabled: string; inactivityNudgeDelay: string; inactivityNudgeMessage: string;
        inactivityNudgeMessages: { message: string; delay: number }[]; smartNudgeEnabled: string;
        proactiveNudgeEnabled: string; proactiveNudgeDelay: string; proactiveNudgeMessage: string;
        proactiveNudgeMessages: { message: string; delay: number }[]; proactiveNudgeRepeat: string;
        centerBannerEnabled: string; centerBannerDelay: string; centerBannerTitle: string;
        centerBannerDescription: string; centerBannerButtonText: string; centerBannerShowOnce: string;
        centerBannerBackgroundStyle: string; centerBannerStartColor: string; centerBannerEndColor: string;
        centerBannerTextColor: string; centerBannerImageUrl: string;
        reengagementBannerEnabled: string; reengagementBannerDelay: string;
        reengagementBannerTitle: string; reengagementBannerDescription: string;
        reengagementBannerButtonText: string;
        languageSelectorEnabled: string; availableLanguages: string;
        visualSimilarityThreshold: string;
        clipSimilarityThreshold: string; descriptionSimilarityThreshold: string; attributeSimilarityThreshold: string;
        perfectMatchThreshold: string; verySimilarThreshold: string; somewhatSimilarThreshold: string; showMatchPercentage: string;
        showcaseLogo: string | null; showcaseThemeColor: string; showcaseThemePreset: string;
        backgroundRemovalEnabled: string;
        productPageModeEnabled: string; showAiTrivia: string; showSuggestedQuestions: string; showReviewSummary: string;
        // Shopping features
        productCarouselEnabled: string; productCarouselTitle: string; featuredProductIds: string;
        quickBrowseEnabled: string; quickBrowseButtons: string;
        productComparisonEnabled: string;
        whatsappOrderEnabled: string; whatsappOrderNumber: string; whatsappOrderMessage: string;
        addToCartEnabled: string;
        tryOnEnabled: string;
        responseLength: string;
      }> = {};
      
      if (chatColor !== undefined) updateData.chatColor = chatColor;
      if (chatColorEnd !== undefined) updateData.chatColorEnd = chatColorEnd;
      if (widgetHeaderText !== undefined) updateData.widgetHeaderText = widgetHeaderText;
      if (welcomeMessageType !== undefined) updateData.welcomeMessageType = welcomeMessageType;
      if (welcomeMessage !== undefined) updateData.welcomeMessage = welcomeMessage;
      if (buttonStyle !== undefined) updateData.buttonStyle = buttonStyle;
      if (buttonAnimation !== undefined) updateData.buttonAnimation = buttonAnimation;
      if (personality !== undefined) updateData.personality = personality;
      if (responseLength !== undefined) updateData.responseLength = responseLength;
      if (currency !== undefined) updateData.currency = currency;
      if (customInstructions !== undefined) updateData.customInstructions = customInstructions;
      
      // Widget size and position settings
      if (widgetWidth !== undefined) updateData.widgetWidth = widgetWidth;
      if (widgetHeight !== undefined) updateData.widgetHeight = widgetHeight;
      if (widgetPosition !== undefined) updateData.widgetPosition = widgetPosition;
      if (bubbleSize !== undefined) updateData.bubbleSize = bubbleSize;
      if (sizePreset !== undefined) updateData.sizePreset = sizePreset;
      
      // Widget behavior settings
      if (autoOpenChat !== undefined) updateData.autoOpenChat = autoOpenChat;
      if (autoOpenFrequency !== undefined) updateData.autoOpenFrequency = autoOpenFrequency;
      if (openingSoundEnabled !== undefined) updateData.openingSoundEnabled = openingSoundEnabled;
      if (openingSoundStyle !== undefined) updateData.openingSoundStyle = openingSoundStyle;
      
      // Voice selection
      if (voiceSelection !== undefined) updateData.voiceSelection = voiceSelection;
      if (voiceModeStyle !== undefined) updateData.voiceModeStyle = voiceModeStyle;
      if (chatMode !== undefined) updateData.chatMode = chatMode;
      
      // Conversation starters
      if (conversationStarters !== undefined) updateData.conversationStarters = conversationStarters;
      if (conversationStartersEnabled !== undefined) updateData.conversationStartersEnabled = conversationStartersEnabled;
      if (showStartersOnPill !== undefined) updateData.showStartersOnPill = showStartersOnPill;
      
      // Nudge settings
      if (inactivityNudgeEnabled !== undefined) updateData.inactivityNudgeEnabled = inactivityNudgeEnabled;
      if (inactivityNudgeDelay !== undefined) updateData.inactivityNudgeDelay = inactivityNudgeDelay;
      if (inactivityNudgeMessage !== undefined) updateData.inactivityNudgeMessage = inactivityNudgeMessage;
      if (inactivityNudgeMessages !== undefined) updateData.inactivityNudgeMessages = inactivityNudgeMessages;
      if (smartNudgeEnabled !== undefined) updateData.smartNudgeEnabled = smartNudgeEnabled;
      if (proactiveNudgeEnabled !== undefined) updateData.proactiveNudgeEnabled = proactiveNudgeEnabled;
      if (proactiveNudgeDelay !== undefined) updateData.proactiveNudgeDelay = proactiveNudgeDelay;
      if (proactiveNudgeMessage !== undefined) updateData.proactiveNudgeMessage = proactiveNudgeMessage;
      if (proactiveNudgeMessages !== undefined) updateData.proactiveNudgeMessages = proactiveNudgeMessages;
      if (proactiveNudgeRepeat !== undefined) updateData.proactiveNudgeRepeat = proactiveNudgeRepeat;
      
      // Center Banner settings
      if (centerBannerEnabled !== undefined) updateData.centerBannerEnabled = centerBannerEnabled;
      if (centerBannerDelay !== undefined) updateData.centerBannerDelay = centerBannerDelay;
      if (centerBannerTitle !== undefined) updateData.centerBannerTitle = centerBannerTitle;
      if (centerBannerDescription !== undefined) updateData.centerBannerDescription = centerBannerDescription;
      if (centerBannerButtonText !== undefined) updateData.centerBannerButtonText = centerBannerButtonText;
      if (centerBannerShowOnce !== undefined) updateData.centerBannerShowOnce = centerBannerShowOnce;
      if (centerBannerBackgroundStyle !== undefined) updateData.centerBannerBackgroundStyle = centerBannerBackgroundStyle;
      if (centerBannerStartColor !== undefined) updateData.centerBannerStartColor = centerBannerStartColor;
      if (centerBannerEndColor !== undefined) updateData.centerBannerEndColor = centerBannerEndColor;
      if (centerBannerTextColor !== undefined) updateData.centerBannerTextColor = centerBannerTextColor;
      if (centerBannerImageUrl !== undefined) updateData.centerBannerImageUrl = centerBannerImageUrl;
      
      // Re-engagement Banner settings
      if (reengagementBannerEnabled !== undefined) updateData.reengagementBannerEnabled = reengagementBannerEnabled;
      if (reengagementBannerDelay !== undefined) updateData.reengagementBannerDelay = reengagementBannerDelay;
      if (reengagementBannerTitle !== undefined) updateData.reengagementBannerTitle = reengagementBannerTitle;
      if (reengagementBannerDescription !== undefined) updateData.reengagementBannerDescription = reengagementBannerDescription;
      if (reengagementBannerButtonText !== undefined) updateData.reengagementBannerButtonText = reengagementBannerButtonText;
      
      // Appointment booking toggle
      if (appointmentBookingEnabled !== undefined) updateData.appointmentBookingEnabled = appointmentBookingEnabled;
      if (appointmentSuggestRules !== undefined) updateData.appointmentSuggestRules = appointmentSuggestRules;
      
      // Language selector settings
      if (languageSelectorEnabled !== undefined) updateData.languageSelectorEnabled = languageSelectorEnabled;
      if (availableLanguages !== undefined) updateData.availableLanguages = availableLanguages;
      
      // Visual search settings
      if (visualSimilarityThreshold !== undefined) updateData.visualSimilarityThreshold = visualSimilarityThreshold;
      
      // Visual search threshold settings (individual thresholds)
      if (clipSimilarityThreshold !== undefined) updateData.clipSimilarityThreshold = clipSimilarityThreshold;
      if (descriptionSimilarityThreshold !== undefined) updateData.descriptionSimilarityThreshold = descriptionSimilarityThreshold;
      if (attributeSimilarityThreshold !== undefined) updateData.attributeSimilarityThreshold = attributeSimilarityThreshold;
      if (perfectMatchThreshold !== undefined) updateData.perfectMatchThreshold = perfectMatchThreshold;
      if (verySimilarThreshold !== undefined) updateData.verySimilarThreshold = verySimilarThreshold;
      if (somewhatSimilarThreshold !== undefined) updateData.somewhatSimilarThreshold = somewhatSimilarThreshold;
      if (showMatchPercentage !== undefined) updateData.showMatchPercentage = showMatchPercentage;
      
      // Jewelry Showcase customization
      if (showcaseLogo !== undefined) updateData.showcaseLogo = showcaseLogo;
      if (showcaseThemeColor !== undefined) updateData.showcaseThemeColor = showcaseThemeColor;
      if (showcaseThemePreset !== undefined) updateData.showcaseThemePreset = showcaseThemePreset;
      
      // Background removal for visual search
      if (backgroundRemovalEnabled !== undefined) updateData.backgroundRemovalEnabled = backgroundRemovalEnabled;
      
      // Product page mode settings
      if (productPageModeEnabled !== undefined) updateData.productPageModeEnabled = productPageModeEnabled;
      if (showAiTrivia !== undefined) updateData.showAiTrivia = showAiTrivia;
      if (showSuggestedQuestions !== undefined) updateData.showSuggestedQuestions = showSuggestedQuestions;
      if (showReviewSummary !== undefined) updateData.showReviewSummary = showReviewSummary;
      
      // Shopping feature settings
      if (productCarouselEnabled !== undefined) updateData.productCarouselEnabled = productCarouselEnabled;
      if (productCarouselTitle !== undefined) updateData.productCarouselTitle = productCarouselTitle;
      if (featuredProductIds !== undefined) updateData.featuredProductIds = featuredProductIds;
      if (quickBrowseEnabled !== undefined) updateData.quickBrowseEnabled = quickBrowseEnabled;
      if (quickBrowseButtons !== undefined) updateData.quickBrowseButtons = quickBrowseButtons;
      if (productComparisonEnabled !== undefined) updateData.productComparisonEnabled = productComparisonEnabled;
      if (whatsappOrderEnabled !== undefined) updateData.whatsappOrderEnabled = whatsappOrderEnabled;
      if (whatsappOrderNumber !== undefined) updateData.whatsappOrderNumber = whatsappOrderNumber;
      if (whatsappOrderMessage !== undefined) updateData.whatsappOrderMessage = whatsappOrderMessage;
      if (addToCartEnabled !== undefined) updateData.addToCartEnabled = addToCartEnabled;
      if (tryOnEnabled !== undefined) updateData.tryOnEnabled = tryOnEnabled;
      
      // Cart recovery settings
      if (enableCartRecovery !== undefined) updateData.enableCartRecovery = enableCartRecovery;
      if (recoveryTriggerMinutes !== undefined) updateData.recoveryTriggerMinutes = recoveryTriggerMinutes;
      if (recoveryDiscountType !== undefined) updateData.recoveryDiscountType = recoveryDiscountType;
      if (recoveryDiscountValue !== undefined) updateData.recoveryDiscountValue = recoveryDiscountValue;
      if (recoveryEmailEnabled !== undefined) updateData.recoveryEmailEnabled = recoveryEmailEnabled;
      if (recoveryWhatsappEnabled !== undefined) updateData.recoveryWhatsappEnabled = recoveryWhatsappEnabled;
      
      // Twilio credentials (write-only, only save if provided)
      if (twilioAccountSid !== undefined && twilioAccountSid !== '••••••••' && twilioAccountSid !== '') {
        updateData.twilioAccountSid = twilioAccountSid;
      }
      if (twilioAuthToken !== undefined && twilioAuthToken !== '••••••••' && twilioAuthToken !== '') {
        updateData.twilioAuthToken = twilioAuthToken;
      }
      if (twilioWhatsappFrom !== undefined) updateData.twilioWhatsappFrom = twilioWhatsappFrom;

      // Invalidate cached intro when personality, welcomeMessageType, or customInstructions changes
      // This ensures the intro is regenerated with the new settings
      if (personality !== undefined || welcomeMessageType !== undefined || customInstructions !== undefined || appointmentSuggestRules !== undefined) {
        updateData.cachedIntro = null;
        
        // IMPORTANT: Also clear the business context cache so changes take effect immediately
        businessContextCache.invalidate(BusinessContextCache.KEYS.BUSINESS_CONTEXT(businessAccountId));
        console.log('[Cache] Cleared business context cache due to settings change');
      }
      
      // Always invalidate widget settings cache on any update
      businessContextCache.invalidate(BusinessContextCache.KEYS.WIDGET_SETTINGS(businessAccountId));
      console.log('[Cache] Invalidated widget settings cache');

      // Save visual search model settings to business_accounts (separate from widget_settings)
      if (visualSearchModel !== undefined || googleVisionWarehouseCorpusId !== undefined || googleVisionWarehouseIndexId !== undefined || googleVisionWarehouseEndpointId !== undefined || googleVisionWarehouseProjectNumber !== undefined) {
        const visualSearchSettings: Partial<{ visualSearchModel: string; googleVisionWarehouseCorpusId: string | null; googleVisionWarehouseIndexId: string | null; googleVisionWarehouseEndpointId: string | null; googleVisionWarehouseProjectNumber: string | null }> = {};
        if (visualSearchModel !== undefined) visualSearchSettings.visualSearchModel = visualSearchModel;
        if (googleVisionWarehouseCorpusId !== undefined) visualSearchSettings.googleVisionWarehouseCorpusId = googleVisionWarehouseCorpusId || null;
        if (googleVisionWarehouseIndexId !== undefined) visualSearchSettings.googleVisionWarehouseIndexId = googleVisionWarehouseIndexId || null;
        if (googleVisionWarehouseEndpointId !== undefined) visualSearchSettings.googleVisionWarehouseEndpointId = googleVisionWarehouseEndpointId || null;
        if (googleVisionWarehouseProjectNumber !== undefined) visualSearchSettings.googleVisionWarehouseProjectNumber = googleVisionWarehouseProjectNumber || null;
        await storage.updateBusinessAccountVisualSearchModel(businessAccountId, visualSearchSettings);
        console.log('[VisualSearch] Updated visual search model settings:', visualSearchSettings);
      }

      const settings = await storage.upsertWidgetSettings(businessAccountId, updateData);
      
      // Get updated business account to include visual search model in response
      const updatedBusinessAccount = await storage.getBusinessAccount(businessAccountId);
      
      // Redact sensitive Twilio credentials from response
      const safeSettings = {
        ...settings,
        twilioAccountSid: settings.twilioAccountSid 
          ? `AC...${settings.twilioAccountSid.slice(-4)}`
          : null,
        twilioAuthToken: settings.twilioAuthToken 
          ? '••••••••'
          : null,
        visualSearchModel: updatedBusinessAccount?.visualSearchModel || 'google_vision_warehouse',
        googleVisionWarehouseCorpusId: updatedBusinessAccount?.googleVisionWarehouseCorpusId || null,
        googleVisionWarehouseIndexId: updatedBusinessAccount?.googleVisionWarehouseIndexId || null,
        googleVisionWarehouseEndpointId: updatedBusinessAccount?.googleVisionWarehouseEndpointId || null,
        googleVisionWarehouseProjectNumber: updatedBusinessAccount?.googleVisionWarehouseProjectNumber || null,
      };
      
      res.json(safeSettings);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Vision Warehouse Sync endpoints
  app.get("/api/vision-warehouse/sync-status", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const status = await visionWarehouseSyncService.getSyncStatus(businessAccountId);
      const persistedProgress = await visionWarehouseSyncService.getPersistedSyncStatus(businessAccountId);
      
      res.json({
        ...status,
        persistedProgress,
        isSyncing: status.isSyncing || (persistedProgress !== null && persistedProgress.status !== 'idle' && persistedProgress.status !== 'completed' && persistedProgress.status !== 'failed'),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/vision-warehouse/sync-progress", requireAuth, requireBusinessAccount, async (req, res) => {
    const businessAccountId = req.user?.businessAccountId;
    if (!businessAccountId) {
      return res.status(400).json({ error: "Business account not found" });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const onProgress = (progress: SyncProgress) => {
      res.write(`data: ${JSON.stringify(progress)}\n\n`);
    };

    try {
      const result = await visionWarehouseSyncService.bulkSyncProducts(businessAccountId, onProgress);
      if (result.success) {
        res.write(`data: ${JSON.stringify({ status: 'completed', ...result })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ status: 'failed', error: result.errors?.[0]?.error || 'Sync failed', failedPhase: result.failedPhase, ...result })}\n\n`);
      }
      res.end();
    } catch (error: any) {
      res.write(`data: ${JSON.stringify({ status: 'failed', error: error.message })}\n\n`);
      res.end();
    }
  });

  app.post("/api/vision-warehouse/clear-sync-flag", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      visionWarehouseSyncService.clearSyncFlag(businessAccountId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/vision-warehouse/force-cancel", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await visionWarehouseSyncService.forceClearAllSyncState(businessAccountId);
      res.json({ success: true, message: "Sync cancelled and all state cleared" });
    } catch (error: any) {
      console.error('[VisionWarehouse] Force cancel failed:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/vision-warehouse/reset-sync", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await visionWarehouseSyncService.resetSyncStatus(businessAccountId);
      res.json({ success: true, message: "All products marked for re-sync" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // List Vision Warehouse operations (to see running operations)
  app.get("/api/vision-warehouse/operations", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const corpusId = businessAccount.googleVisionWarehouseCorpusId;
      const credentials = businessAccount.googleVisionWarehouseCredentials;
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;

      if (!corpusId || !credentials || !projectNumber) {
        return res.json({ operations: [], configured: false });
      }

      const operations = await visionWarehouseService.listOperations(credentials, corpusId, projectNumber);
      
      // Filter to only show recent operations (last 24 hours) and sort by create time
      const recentOperations = operations
        .filter(op => {
          if (!op.createTime) return true;
          const created = new Date(op.createTime);
          const now = new Date();
          return (now.getTime() - created.getTime()) < 24 * 60 * 60 * 1000;
        })
        .sort((a, b) => {
          const timeA = a.createTime ? new Date(a.createTime).getTime() : 0;
          const timeB = b.createTime ? new Date(b.createTime).getTime() : 0;
          return timeB - timeA;
        });

      const runningOperations = recentOperations.filter(op => !op.done);

      res.json({ 
        operations: recentOperations,
        runningCount: runningOperations.length,
        configured: true
      });
    } catch (error: any) {
      console.error('[VisionWarehouse] Failed to list operations:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  // Cancel a Vision Warehouse operation
  app.post("/api/vision-warehouse/cancel-operation", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { operationName } = req.body;
      if (!operationName) {
        return res.status(400).json({ error: "Operation name required" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const credentials = businessAccount.googleVisionWarehouseCredentials;
      if (!credentials) {
        return res.status(400).json({ error: "Vision Warehouse not configured" });
      }

      // Validate the operation name belongs to this business's project
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;
      if (projectNumber && !operationName.includes(`projects/${projectNumber}`)) {
        return res.status(403).json({ error: "Operation does not belong to this account" });
      }

      const result = await visionWarehouseService.cancelOperation(credentials, operationName);
      
      // Always clear local sync state - if the operation doesn't exist (404), it's already gone
      const operationGone = result.error?.includes('404');
      
      if (result.success || operationGone) {
        // Mark as cancelled and clear local state
        await visionWarehouseSyncService.markSyncCancelled(businessAccountId);
        visionWarehouseSyncService.clearSyncFlag(businessAccountId);
        
        res.json({ 
          success: true, 
          message: operationGone ? "Sync state cleared (operation no longer exists)" : "Operation cancelled" 
        });
      } else {
        res.status(500).json({ success: false, error: result.error });
      }
    } catch (error: any) {
      console.error('[VisionWarehouse] Failed to cancel operation:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/vision-warehouse/deploy-index", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { indexId, endpointId, isNewlyCreated } = await visionWarehouseSyncService.ensureIndexAndEndpoint(businessAccountId);
      
      await visionWarehouseSyncService.deploySearchIndex(businessAccountId);
      
      res.json({ 
        success: true, 
        indexId, 
        endpointId, 
        isNewlyCreated,
        message: 'Search index deployed successfully'
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Undeploy index from endpoint (stops serving costs)
  app.post("/api/vision-warehouse/undeploy-index", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      await visionWarehouseSyncService.undeploySearchIndex(businessAccountId);
      
      res.json({ 
        success: true, 
        message: 'Search index undeployed successfully. Serving costs have stopped.'
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get endpoint status (check if deployed, creating, etc.)
  app.get("/api/vision-warehouse/endpoint-status", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const status = await visionWarehouseSyncService.getEndpointStatus(businessAccountId);
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Analyze all assets in the corpus (generates embeddings for search)
  app.post("/api/vision-warehouse/analyze-corpus", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const result = await visionWarehouseSyncService.analyzeAllAssets(businessAccountId);
      
      res.json({ 
        success: true, 
        operationName: result.operationName,
        message: 'Corpus analysis started. This may take a few minutes.'
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Check operation status (e.g., corpus analysis)
  app.get("/api/vision-warehouse/operation-status", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { operationName } = req.query;
      if (!operationName || typeof operationName !== 'string') {
        return res.status(400).json({ error: "operationName query parameter is required" });
      }

      const status = await visionWarehouseSyncService.getOperationStatus(businessAccountId, operationName);
      res.json(status);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Update index to sync with newly analyzed embeddings
  app.post("/api/vision-warehouse/update-index", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const result = await visionWarehouseSyncService.updateIndex(businessAccountId);
      
      res.json({ 
        success: true, 
        operationName: result.operationName,
        message: 'Index update started. The index will sync with the latest embeddings.'
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Vision Warehouse Credentials Management
  app.post("/api/vision-warehouse/credentials", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { credentials } = req.body;
      if (!credentials) {
        return res.status(400).json({ error: "Credentials are required" });
      }

      // Validate JSON structure
      let parsedCredentials;
      try {
        parsedCredentials = typeof credentials === 'string' ? JSON.parse(credentials) : credentials;
      } catch (e) {
        return res.status(400).json({ error: "Invalid JSON format for credentials" });
      }

      // Check for required fields
      if (!parsedCredentials.project_id || !parsedCredentials.private_key || !parsedCredentials.client_email) {
        return res.status(400).json({ error: "Credentials must include project_id, private_key, and client_email" });
      }

      // Encrypt the credentials
      const { encrypt } = await import('./services/encryptionService');
      const encryptedCredentials = encrypt(JSON.stringify(parsedCredentials));

      // Save to database
      await storage.updateBusinessAccountVisualSearchModel(businessAccountId, {
        googleVisionWarehouseCredentials: encryptedCredentials,
      });

      res.json({ 
        success: true, 
        projectId: parsedCredentials.project_id,
        message: 'Credentials saved successfully'
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/vision-warehouse/test-credentials", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { credentials } = req.body;
      
      // If no credentials provided, test the saved ones
      let encryptedCredentials;
      if (credentials) {
        // Validate and encrypt for testing
        let parsedCredentials;
        try {
          parsedCredentials = typeof credentials === 'string' ? JSON.parse(credentials) : credentials;
        } catch (e) {
          return res.status(400).json({ error: "Invalid JSON format for credentials" });
        }

        const { encrypt } = await import('./services/encryptionService');
        encryptedCredentials = encrypt(JSON.stringify(parsedCredentials));
      } else {
        // Use saved credentials
        const businessAccount = await storage.getBusinessAccount(businessAccountId);
        encryptedCredentials = businessAccount?.googleVisionWarehouseCredentials;
        
        if (!encryptedCredentials) {
          return res.status(400).json({ error: "No credentials configured" });
        }
      }

      // Test the credentials
      const result = await visionWarehouseService.testCredentials(encryptedCredentials);
      
      if (result.valid) {
        res.json({ 
          success: true, 
          projectId: result.projectId,
          message: 'Credentials are valid'
        });
      } else {
        res.status(400).json({ 
          error: result.error || 'Credentials validation failed'
        });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/vision-warehouse/search", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const endpointId = businessAccount.googleVisionWarehouseEndpointId;
      if (!endpointId) {
        return res.status(400).json({ error: "Vision Warehouse endpoint not configured" });
      }

      const encryptedCredentials = businessAccount.googleVisionWarehouseCredentials;
      if (!encryptedCredentials) {
        return res.status(400).json({ error: "Vision Warehouse credentials not configured" });
      }

      const { query, topK } = req.query;
      if (!query) {
        return res.status(400).json({ error: "Query parameter required" });
      }

      const results = await visionWarehouseService.searchByText(
        encryptedCredentials,
        endpointId,
        query as string,
        parseInt(topK as string) || 10
      );

      const productIds = results.map(r => r.assetId.replace('product_', ''));
      const products = await Promise.all(
        productIds.map(id => storage.getProduct(id, businessAccountId))
      );

      res.json({
        results: results.map((r, i) => ({
          ...r,
          product: products[i] || null,
        })),
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Vision Warehouse Assets Management
  app.get("/api/vision-warehouse/assets", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get all products that have been synced to Vision Warehouse
      const allProducts = await storage.getAllProducts(businessAccountId);
      const syncedProducts = allProducts.filter(p => p.visionWarehouseAssetId);

      const assets = syncedProducts.map(p => ({
        id: p.id,
        assetId: p.visionWarehouseAssetId,
        productName: p.name,
        imageUrl: p.imageUrl,
        syncedAt: p.visionWarehouseSyncedAt,
      }));

      res.json({ assets, total: assets.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/vision-warehouse/assets/:productId", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { productId } = req.params;

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const corpusId = businessAccount.googleVisionWarehouseCorpusId;
      const encryptedCredentials = businessAccount.googleVisionWarehouseCredentials;
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;

      if (!corpusId || !encryptedCredentials) {
        return res.status(400).json({ error: "Vision Warehouse not configured" });
      }

      const product = await storage.getProduct(productId, businessAccountId);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }

      if (!product.visionWarehouseAssetId) {
        return res.status(400).json({ error: "Product not synced to Vision Warehouse" });
      }

      // Delete from Vision Warehouse
      await visionWarehouseService.deleteAsset(
        encryptedCredentials,
        corpusId,
        product.visionWarehouseAssetId,
        projectNumber || undefined
      );

      // Clear the asset ID from the product
      await storage.updateProduct(productId, businessAccountId, {
        visionWarehouseAssetId: null,
        visionWarehouseSyncedAt: null,
      } as any);

      res.json({ success: true, message: "Asset deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/vision-warehouse/assets", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Check if sync is in progress
      if (visionWarehouseSyncService.isSyncInProgress(businessAccountId)) {
        return res.status(409).json({ error: "Sync is currently in progress. Please wait for it to complete." });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const corpusId = businessAccount.googleVisionWarehouseCorpusId;
      const encryptedCredentials = businessAccount.googleVisionWarehouseCredentials;
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;

      if (!corpusId || !encryptedCredentials) {
        return res.status(400).json({ error: "Vision Warehouse not configured" });
      }

      // Get all synced products
      const allProducts = await storage.getAllProducts(businessAccountId);
      const syncedProducts = allProducts.filter(p => p.visionWarehouseAssetId);

      let deletedCount = 0;
      let failedCount = 0;
      const errors: string[] = [];

      for (const product of syncedProducts) {
        try {
          await visionWarehouseService.deleteAsset(
            encryptedCredentials,
            corpusId,
            product.visionWarehouseAssetId!,
            projectNumber || undefined
          );

          await storage.updateProduct(product.id, businessAccountId, {
            visionWarehouseAssetId: null,
            visionWarehouseSyncedAt: null,
          } as any);

          deletedCount++;
        } catch (err: any) {
          failedCount++;
          errors.push(`${product.name}: ${err.message}`);
        }
      }

      res.json({ 
        success: true, 
        message: `Deleted ${deletedCount} assets${failedCount > 0 ? `, ${failedCount} failed` : ''}`,
        deletedCount,
        failedCount,
        errors: errors.length > 0 ? errors : undefined
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get Vision Warehouse assets for any business account
  app.get("/api/super-admin/vision-warehouse/assets", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { businessAccountId } = req.query;
      if (!businessAccountId || typeof businessAccountId !== 'string') {
        return res.status(400).json({ error: "businessAccountId query parameter required" });
      }

      const allProducts = await storage.getAllProducts(businessAccountId);
      const syncedProducts = allProducts.filter(p => p.visionWarehouseAssetId);

      const assets = syncedProducts.map(p => ({
        id: p.id,
        assetId: p.visionWarehouseAssetId,
        productName: p.name,
        imageUrl: p.imageUrl,
        syncedAt: p.visionWarehouseSyncedAt,
      }));

      res.json({ assets, total: assets.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Delete a Vision Warehouse asset for any business account
  app.delete("/api/super-admin/vision-warehouse/assets/:productId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { businessAccountId } = req.query;
      if (!businessAccountId || typeof businessAccountId !== 'string') {
        return res.status(400).json({ error: "businessAccountId query parameter required" });
      }

      const { productId } = req.params;

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const corpusId = businessAccount.googleVisionWarehouseCorpusId;
      const encryptedCredentials = businessAccount.googleVisionWarehouseCredentials;
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;

      if (!corpusId || !encryptedCredentials) {
        return res.status(400).json({ error: "Vision Warehouse not configured" });
      }

      // Use storage.getProduct which validates product belongs to the business account
      const product = await storage.getProduct(productId, businessAccountId);
      if (!product) {
        return res.status(404).json({ error: "Product not found or does not belong to this business account" });
      }

      // Extra validation: ensure product's businessAccountId matches
      if (product.businessAccountId !== businessAccountId) {
        return res.status(403).json({ error: "Product does not belong to this business account" });
      }

      if (!product.visionWarehouseAssetId) {
        return res.status(400).json({ error: "Product not synced to Vision Warehouse" });
      }

      await visionWarehouseService.deleteAsset(
        encryptedCredentials,
        corpusId,
        product.visionWarehouseAssetId,
        projectNumber || undefined
      );

      await storage.updateProduct(productId, businessAccountId, {
        visionWarehouseAssetId: null,
        visionWarehouseSyncedAt: null,
      } as any);

      res.json({ success: true, message: "Asset deleted successfully" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Delete all Vision Warehouse assets for any business account
  app.delete("/api/super-admin/vision-warehouse/assets", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { businessAccountId } = req.query;
      if (!businessAccountId || typeof businessAccountId !== 'string') {
        return res.status(400).json({ error: "businessAccountId query parameter required" });
      }

      if (visionWarehouseSyncService.isSyncInProgress(businessAccountId)) {
        return res.status(409).json({ error: "Sync is currently in progress. Please wait for it to complete." });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount) {
        return res.status(404).json({ error: "Business account not found" });
      }

      const corpusId = businessAccount.googleVisionWarehouseCorpusId;
      const encryptedCredentials = businessAccount.googleVisionWarehouseCredentials;
      const projectNumber = businessAccount.googleVisionWarehouseProjectNumber;

      if (!corpusId || !encryptedCredentials) {
        return res.status(400).json({ error: "Vision Warehouse not configured" });
      }

      const allProducts = await storage.getAllProducts(businessAccountId);
      const syncedProducts = allProducts.filter(p => p.visionWarehouseAssetId);

      let deletedCount = 0;
      let failedCount = 0;
      const errors: string[] = [];

      for (const product of syncedProducts) {
        try {
          await visionWarehouseService.deleteAsset(
            encryptedCredentials,
            corpusId,
            product.visionWarehouseAssetId!,
            projectNumber || undefined
          );

          await storage.updateProduct(product.id, businessAccountId, {
            visionWarehouseAssetId: null,
            visionWarehouseSyncedAt: null,
          } as any);

          deletedCount++;
        } catch (err: any) {
          failedCount++;
          errors.push(`${product.name}: ${err.message}`);
        }
      }

      res.json({ 
        success: true, 
        message: `Deleted ${deletedCount} assets${failedCount > 0 ? `, ${failedCount} failed` : ''}`,
        deletedCount,
        failedCount,
        errors: errors.length > 0 ? errors : undefined
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/unified-visual-search", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { imageUrl, query, topK, minSimilarity } = req.body;
      
      const options = {
        topK: topK || 10,
        minSimilarity: minSimilarity || 0.5,
      };

      let results;
      if (imageUrl) {
        results = await unifiedVisualSearchService.searchByImage(businessAccountId, imageUrl, options);
      } else if (query) {
        results = await unifiedVisualSearchService.searchByText(businessAccountId, query, options);
      } else {
        return res.status(400).json({ error: "Either imageUrl or query is required" });
      }

      const modelInfo = await unifiedVisualSearchService.getModelInfo(businessAccountId);

      res.json({
        model: modelInfo.model,
        isConfigured: modelInfo.isConfigured,
        results,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Lead Training Config endpoints
  app.get("/api/training/lead-config", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const settings = await storage.getWidgetSettings(businessAccountId);
      if (!settings) {
        return res.status(404).json({ error: "Settings not found" });
      }

      // Default config with priority ordering (name=1, mobile=2, whatsapp=3, email=4)
      const defaultConfig = {
        fields: [
          { id: 'name' as const, enabled: true, required: true, priority: 1, captureStrategy: 'custom' as const, customAskAfter: 2 },
          { id: 'mobile' as const, enabled: false, required: false, priority: 2, captureStrategy: 'custom' as const, customAskAfter: 2 },
          { id: 'whatsapp' as const, enabled: false, required: false, priority: 3, captureStrategy: 'custom' as const, customAskAfter: 2 },
          { id: 'email' as const, enabled: false, required: false, priority: 4, captureStrategy: 'custom' as const, customAskAfter: 2 }
        ],
        captureStrategy: 'custom' as const
      };

      // Get stored config or use defaults
      let storedConfig = settings.leadTrainingConfig || defaultConfig;
      
      // Normalize legacy configs by adding missing priority and captureStrategy fields
      if (storedConfig && storedConfig.fields) {
        const defaultPriorities: Record<string, number> = { name: 1, mobile: 2, whatsapp: 3, email: 4 };
        
        // Ensure all 4 fields exist with priorities and per-field captureStrategy
        const normalizedFields = ['name', 'mobile', 'whatsapp', 'email'].map((id) => {
          const existingField = storedConfig.fields?.find((f: any) => f.id === id);
          if (existingField) {
            // Field exists - ensure it has priority and captureStrategy
            const strategy = existingField.captureStrategy === 'smart' ? 'custom' : (existingField.captureStrategy || 'custom');
            return {
              ...existingField,
              priority: existingField.priority ?? defaultPriorities[id],
              captureStrategy: strategy,
              customAskAfter: existingField.customAskAfter ?? (strategy === 'custom' ? 2 : undefined),
              intentIntensity: existingField.intentIntensity ?? (strategy === 'intent' ? 'medium' : undefined)
            };
          } else {
            return { 
              id, 
              enabled: false, 
              required: false,
              priority: defaultPriorities[id],
              captureStrategy: 'custom' as const,
              customAskAfter: 2
            };
          }
        });
        
        storedConfig = {
          ...storedConfig,
          fields: normalizedFields
        };
      }
      
      // Validate and sanitize the normalized config
      const parseResult = leadTrainingConfigSchema.safeParse(storedConfig);
      if (!parseResult.success) {
        console.warn('[Lead Config] Invalid stored config, returning defaults:', parseResult.error);
        return res.json(defaultConfig);
      }

      res.json(parseResult.data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/training/lead-config", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Validate payload with Zod schema
      const parseResult = leadTrainingConfigSchema.safeParse(req.body);
      if (!parseResult.success) {
        return res.status(400).json({ 
          error: "Invalid lead training configuration", 
          details: parseResult.error.errors 
        });
      }

      const leadConfig = parseResult.data;

      // Update widget settings with lead config
      await storage.upsertWidgetSettings(businessAccountId, {
        leadTrainingConfig: leadConfig as any
      });

      // Invalidate business context cache to force reload with new lead training rules
      businessContextCache.invalidate(BusinessContextCache.KEYS.BUSINESS_CONTEXT(businessAccountId));

      res.json(leadConfig);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Voice preview endpoint - generate TTS sample
  app.get("/api/voice-preview", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const voice = req.query.voice as string;
      if (!voice || !['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'].includes(voice)) {
        return res.status(400).json({ error: "Invalid voice selection" });
      }

      // Get the business account's OpenAI API key
      const apiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!apiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured" });
      }

      const openai = new OpenAI({ apiKey });

      // Generate voice sample
      const sampleText = "Hello! I'm Chroney, your AI assistant. How can I help you today?";
      const mp3Response = await openai.audio.speech.create({
        model: "tts-1",
        voice: voice as any,
        input: sampleText,
        speed: 1.0
      });

      // Convert response to buffer
      const buffer = Buffer.from(await mp3Response.arrayBuffer());

      // Set headers for audio streaming
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', buffer.length);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buffer);
    } catch (error: any) {
      console.error("Error generating voice preview:", error);
      res.status(500).json({ error: error.message || "Failed to generate voice preview" });
    }
  });

  // OpenAI API Key settings routes
  app.get("/api/settings/openai-key", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const apiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      
      // Mask the API key for security - only show last 4 characters
      const maskedKey = apiKey 
        ? `sk-...${apiKey.slice(-4)}`
        : null;

      res.json({ 
        hasKey: !!apiKey,
        maskedKey 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/settings/openai-key", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { apiKey } = req.body;
      
      // Validate API key format
      if (apiKey && typeof apiKey === 'string') {
        if (!apiKey.startsWith('sk-')) {
          return res.status(400).json({ error: "Invalid OpenAI API key format. Key should start with 'sk-'" });
        }
        if (apiKey.length < 20) {
          return res.status(400).json({ error: "Invalid OpenAI API key format. Key is too short." });
        }
      }

      // Save the API key (or null to remove it)
      const saveKey = apiKey && apiKey.trim() ? apiKey.trim() : null;
      await storage.updateBusinessAccountOpenAIKey(businessAccountId, saveKey as any);

      // Return masked version
      const maskedKey = saveKey 
        ? `sk-...${saveKey.slice(-4)}`
        : null;

      res.json({ 
        success: true,
        hasKey: !!saveKey,
        maskedKey 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Generate AI conversation starters based on business context
  app.post("/api/widget-settings/generate-starters", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get OpenAI API key
      const apiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!apiKey) {
        return res.status(400).json({ error: "OpenAI API key not configured" });
      }

      const openai = new OpenAI({ apiKey });

      // Gather business context
      const [products, faqs, widgetSettings, businessAccount] = await Promise.all([
        storage.getAllProducts(businessAccountId),
        storage.getAllFaqs(businessAccountId),
        storage.getWidgetSettings(businessAccountId),
        storage.getBusinessAccount(businessAccountId)
      ]);

      // Build context for AI
      const contextParts: string[] = [];
      
      if (businessAccount?.name) {
        contextParts.push(`Business: ${businessAccount.name}`);
      }

      if (widgetSettings?.customInstructions) {
        contextParts.push(`Custom Instructions: ${widgetSettings.customInstructions}`);
      }

      if (products && products.length > 0) {
        const productList = products.slice(0, 10).map((p: any) => `- ${p.name}${p.price ? ` ($${p.price})` : ''}`).join('\n');
        contextParts.push(`Products:\n${productList}`);
      }

      if (faqs && faqs.length > 0) {
        const faqList = faqs.slice(0, 5).map((f: any) => `- ${f.question}`).join('\n');
        contextParts.push(`Common Questions:\n${faqList}`);
      }

      const context = contextParts.join('\n\n');

      // Generate conversation starters using GPT-4o-mini
      const completion = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You are a helpful AI assistant that generates engaging conversation starters for a chatbot. Generate 3 short, natural questions (6-12 words each) that customers might ask based on the business context. Make them conversational, specific to the business, and diverse in topics. Focus on products, services, common questions, or general help.`
          },
          {
            role: "user",
            content: `Generate 3 conversation starter questions for this business:\n\n${context || 'General business chatbot'}\n\nFormat: Return only a JSON array of 3 strings, nothing else. Example: ["Question 1?", "Question 2?", "Question 3?"]`
          }
        ],
        temperature: 0.8,
        max_tokens: 200
      });

      const generatedText = completion.choices[0].message.content?.trim() || '[]';
      
      // Parse the JSON response
      let starters: string[];
      try {
        starters = JSON.parse(generatedText);
        if (!Array.isArray(starters) || starters.length === 0) {
          throw new Error("Invalid response format");
        }
        // Ensure we have exactly 3 starters
        starters = starters.slice(0, 3);
      } catch (parseError) {
        // Fallback to generic starters
        starters = [
          "What products do you offer?",
          "How can you help me today?",
          "Tell me about your services"
        ];
      }

      // Save conversation starters to widget settings
      await storage.upsertWidgetSettings(businessAccountId, {
        conversationStarters: JSON.stringify(starters)
      });

      res.json({ starters });
    } catch (error: any) {
      console.error("Error generating conversation starters:", error);
      res.status(500).json({ error: error.message || "Failed to generate conversation starters" });
    }
  });

  // ==================== Chat Menu Builder API ====================

  // Helper to normalize config response
  const normalizeMenuConfig = (config: any) => ({
    ...config,
    quickChips: Array.isArray(config.quickChips) ? config.quickChips : [],
  });

  // Get chat menu configuration
  app.get("/api/chat-menu/config", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const [config] = await db
        .select()
        .from(chatMenuConfigs)
        .where(eq(chatMenuConfigs.businessAccountId, businessAccountId))
        .limit(1);

      if (!config) {
        return res.json({
          enabled: "false",
          welcomeMessage: "Hi! How can I help you today?",
          avatarUrl: null,
          quickChips: [],
          footerText: null,
          footerLinkText: null,
          footerLinkUrl: null,
          persistentCtaEnabled: "false",
          persistentCtaLabel: "Talk to Counsellor",
          persistentCtaIcon: "phone",
          persistentCtaAction: "chat",
          persistentCtaValue: null,
        });
      }

      res.json(normalizeMenuConfig(config));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Update chat menu configuration
  app.put("/api/chat-menu/config", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { enabled, welcomeMessage, avatarUrl, quickChips, footerText, footerLinkText, 
              footerLinkUrl, persistentCtaEnabled, persistentCtaLabel, persistentCtaIcon,
              persistentCtaAction, persistentCtaValue, leadFormFields } = req.body;

      const updateData: Record<string, any> = { updatedAt: new Date() };
      if (enabled !== undefined) updateData.enabled = enabled;
      if (welcomeMessage !== undefined) updateData.welcomeMessage = welcomeMessage;
      if (avatarUrl !== undefined) updateData.avatarUrl = avatarUrl;
      if (quickChips !== undefined) updateData.quickChips = quickChips;
      if (footerText !== undefined) updateData.footerText = footerText;
      if (footerLinkText !== undefined) updateData.footerLinkText = footerLinkText;
      if (footerLinkUrl !== undefined) updateData.footerLinkUrl = footerLinkUrl;
      if (persistentCtaEnabled !== undefined) updateData.persistentCtaEnabled = persistentCtaEnabled;
      if (persistentCtaLabel !== undefined) updateData.persistentCtaLabel = persistentCtaLabel;
      if (persistentCtaIcon !== undefined) updateData.persistentCtaIcon = persistentCtaIcon;
      if (persistentCtaAction !== undefined) updateData.persistentCtaAction = persistentCtaAction;
      if (persistentCtaValue !== undefined) updateData.persistentCtaValue = persistentCtaValue;
      if (leadFormFields !== undefined) updateData.leadFormFields = leadFormFields;

      const [existing] = await db
        .select()
        .from(chatMenuConfigs)
        .where(eq(chatMenuConfigs.businessAccountId, businessAccountId))
        .limit(1);

      if (existing) {
        await db
          .update(chatMenuConfigs)
          .set(updateData)
          .where(eq(chatMenuConfigs.id, existing.id));
      } else {
        await db.insert(chatMenuConfigs).values({
          businessAccountId,
          ...updateData,
        });
      }

      const [updated] = await db
        .select()
        .from(chatMenuConfigs)
        .where(eq(chatMenuConfigs.businessAccountId, businessAccountId))
        .limit(1);

      res.json(normalizeMenuConfig(updated));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get all chat menu items
  app.get("/api/chat-menu/items", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const items = await db
        .select()
        .from(chatMenuItems)
        .where(eq(chatMenuItems.businessAccountId, businessAccountId))
        .orderBy(asc(chatMenuItems.sortOrder));

      res.json(items);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Create chat menu item
  app.post("/api/chat-menu/items", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { title, subtitle, icon, iconBgColor, iconColor, sortOrder, itemType, actionValue, parentId, isActive } = req.body;

      if (!title) {
        return res.status(400).json({ error: "Title is required" });
      }

      if (parentId) {
        const [parent] = await db
          .select()
          .from(chatMenuItems)
          .where(and(eq(chatMenuItems.id, parentId), eq(chatMenuItems.businessAccountId, businessAccountId)))
          .limit(1);
        if (!parent) {
          return res.status(400).json({ error: "Parent item not found or does not belong to this business" });
        }
      }

      const [newItem] = await db
        .insert(chatMenuItems)
        .values({
          businessAccountId,
          title,
          subtitle: subtitle || null,
          icon: icon || "folder",
          iconBgColor: iconBgColor || "#E0E7FF",
          iconColor: iconColor || "#4F46E5",
          sortOrder: sortOrder ?? 0,
          itemType: itemType || "navigate",
          actionValue: actionValue || null,
          parentId: parentId || null,
          isActive: isActive ?? "true",
        })
        .returning();

      res.json(newItem);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Update chat menu item
  app.put("/api/chat-menu/items/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { id } = req.params;
      const { title, subtitle, icon, iconBgColor, iconColor, sortOrder, itemType, actionValue, parentId, isActive } = req.body;

      const [existing] = await db
        .select()
        .from(chatMenuItems)
        .where(and(eq(chatMenuItems.id, id), eq(chatMenuItems.businessAccountId, businessAccountId)))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: "Menu item not found" });
      }

      if (parentId && parentId !== existing.parentId) {
        const [parent] = await db
          .select()
          .from(chatMenuItems)
          .where(and(eq(chatMenuItems.id, parentId), eq(chatMenuItems.businessAccountId, businessAccountId)))
          .limit(1);
        if (!parent) {
          return res.status(400).json({ error: "Parent item not found or does not belong to this business" });
        }
      }

      const updateData: Record<string, any> = { updatedAt: new Date() };
      if (title !== undefined) updateData.title = title;
      if (subtitle !== undefined) updateData.subtitle = subtitle;
      if (icon !== undefined) updateData.icon = icon;
      if (iconBgColor !== undefined) updateData.iconBgColor = iconBgColor;
      if (iconColor !== undefined) updateData.iconColor = iconColor;
      if (sortOrder !== undefined) updateData.sortOrder = sortOrder;
      if (itemType !== undefined) updateData.itemType = itemType;
      if (actionValue !== undefined) updateData.actionValue = actionValue;
      if (parentId !== undefined) updateData.parentId = parentId;
      if (isActive !== undefined) updateData.isActive = isActive;

      await db
        .update(chatMenuItems)
        .set(updateData)
        .where(eq(chatMenuItems.id, id));

      const [updated] = await db
        .select()
        .from(chatMenuItems)
        .where(eq(chatMenuItems.id, id))
        .limit(1);

      res.json(updated);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete chat menu item
  app.delete("/api/chat-menu/items/:id", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { id } = req.params;

      const [existing] = await db
        .select()
        .from(chatMenuItems)
        .where(and(eq(chatMenuItems.id, id), eq(chatMenuItems.businessAccountId, businessAccountId)))
        .limit(1);

      if (!existing) {
        return res.status(404).json({ error: "Menu item not found" });
      }

      await db
        .delete(chatMenuItems)
        .where(and(eq(chatMenuItems.parentId, id), eq(chatMenuItems.businessAccountId, businessAccountId)));

      await db.delete(chatMenuItems).where(eq(chatMenuItems.id, id));

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Public endpoint - Get menu config and items for widget (hierarchical structure)
  app.get("/api/chat-menu/public", async (req, res) => {
    try {
      const { businessAccountId } = req.query;
      if (!businessAccountId || typeof businessAccountId !== "string") {
        return res.status(400).json({ error: "businessAccountId is required" });
      }

      const [config] = await db
        .select()
        .from(chatMenuConfigs)
        .where(eq(chatMenuConfigs.businessAccountId, businessAccountId))
        .limit(1);

      if (!config || config.enabled !== "true") {
        return res.json({ enabled: false });
      }

      const items = await db
        .select()
        .from(chatMenuItems)
        .where(and(
          eq(chatMenuItems.businessAccountId, businessAccountId),
          eq(chatMenuItems.isActive, "true")
        ))
        .orderBy(asc(chatMenuItems.sortOrder));

      const buildTree = (parentId: string | null): any[] => {
        return items
          .filter(item => item.parentId === parentId)
          .map(item => ({
            ...item,
            children: buildTree(item.id),
          }));
      };

      const menuTree = buildTree(null);

      res.json({
        enabled: true,
        config: normalizeMenuConfig(config),
        items: menuTree,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // ==================== End Chat Menu Builder API ====================

  // Visitor Session Tracking API endpoints (for embedded widget)
  
  // Track unique page visitor - called immediately when widget script loads (before chat opens)
  const visitorDedup = {
    date: '',
    visits: new Map<string, Set<string>>(),
    chatOpens: new Map<string, Set<string>>(),
    getToday() {
      const today = new Date().toISOString().slice(0, 10);
      if (this.date !== today) {
        this.date = today;
        this.visits.clear();
        this.chatOpens.clear();
      }
      return today;
    },
    hasVisited(businessId: string, visitorToken: string): boolean {
      this.getToday();
      const key = `${businessId}`;
      const set = this.visits.get(key);
      return set ? set.has(visitorToken) : false;
    },
    markVisited(businessId: string, visitorToken: string): void {
      this.getToday();
      const key = `${businessId}`;
      if (!this.visits.has(key)) this.visits.set(key, new Set());
      this.visits.get(key)!.add(visitorToken);
    },
    hasChatOpened(businessId: string, visitorToken: string): boolean {
      this.getToday();
      const key = `${businessId}`;
      const set = this.chatOpens.get(key);
      return set ? set.has(visitorToken) : false;
    },
    markChatOpened(businessId: string, visitorToken: string): void {
      this.getToday();
      const key = `${businessId}`;
      if (!this.chatOpens.has(key)) this.chatOpens.set(key, new Set());
      this.chatOpens.get(key)!.add(visitorToken);
    },
  };

  app.post("/api/widget/page-visit", async (req, res) => {
    try {
      const { 
        businessAccountId, 
        visitorToken,
        deviceType,
        country: clientCountry,
        city: clientCity
      } = req.body;

      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId is required" });
      }

      if (visitorToken && visitorDedup.hasVisited(businessAccountId, visitorToken)) {
        return res.json({ success: true, deduplicated: true });
      }

      let country = clientCountry || 
        (req.headers['cf-ipcountry'] as string) || 
        (req.headers['x-vercel-ip-country'] as string) ||
        (req.headers['x-country'] as string) ||
        null;
      
      let city = clientCity ||
        (req.headers['cf-ipcity'] as string) || 
        (req.headers['x-vercel-ip-city'] as string) ||
        (req.headers['x-city'] as string) ||
        null;
      
      if (!country || !city) {
        try {
          const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || 
                          req.socket.remoteAddress || 
                          'unknown';
          
          if (clientIp && clientIp !== 'unknown' && !clientIp.startsWith('127.') && !clientIp.startsWith('192.168.') && !clientIp.startsWith('10.')) {
            const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,country,city`);
            if (geoResponse.ok) {
              const geoData = await geoResponse.json();
              if (geoData.status === 'success') {
                country = country || geoData.country;
                city = city || geoData.city;
              }
            }
          }
        } catch (error) {
        }
      }

      if (visitorToken) visitorDedup.markVisited(businessAccountId, visitorToken);
      await storage.incrementDailyStats(businessAccountId, { deviceType, country, city });

      res.json({ success: true });
    } catch (error: any) {
      console.error('[Page Visit] Error tracking page visit:', error);
      res.status(500).json({ error: "Failed to track page visit" });
    }
  });
  
  app.post("/api/widget/chat-opened", async (req, res) => {
    try {
      const { businessAccountId, visitorToken } = req.body;

      if (!businessAccountId) {
        return res.status(400).json({ error: "businessAccountId is required" });
      }

      if (visitorToken && visitorDedup.hasChatOpened(businessAccountId, visitorToken)) {
        return res.json({ success: true, deduplicated: true });
      }

      if (visitorToken) visitorDedup.markChatOpened(businessAccountId, visitorToken);
      await storage.incrementDailyStats(businessAccountId, { chatOpened: true });
      res.json({ success: true });
    } catch (error: any) {
      console.error('[Page Visit] Error marking chat opened:', error);
      res.status(500).json({ error: "Failed to mark chat opened" });
    }
  });
  
  // ============================================================================
  // PRODUCT PAGE AI WIDGET ENDPOINTS
  // ============================================================================
  
  // Generate AI trivia for a product
  app.post("/api/widget/product-trivia", async (req, res) => {
    try {
      const { businessAccountId, product } = req.body;
      
      if (!businessAccountId || !product || !product.name) {
        return res.status(400).json({ error: "businessAccountId and product with name are required" });
      }
      
      // Check if product page mode is enabled
      const settings = await storage.getWidgetSettings(businessAccountId);
      if (!settings || settings.productPageModeEnabled !== 'true' || settings.showAiTrivia !== 'true') {
        return res.status(403).json({ error: "Product page AI mode or trivia is not enabled" });
      }
      
      // Generate trivia using GPT-4o-mini
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      
      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You are a friendly shopping assistant. Generate ONE short, engaging, fun fact or trivia about the product to spark customer interest and encourage purchase. Keep it under 2 sentences. Make it sound conversational and helpful, not salesy. Focus on practical benefits, styling tips, or interesting product facts.`
          },
          {
            role: "user",
            content: `Product: ${product.name}\nDescription: ${product.description || 'Not available'}\nPrice: ${product.price || 'Not available'}`
          }
        ],
        max_tokens: 150,
        temperature: 0.8
      });
      
      const trivia = response.choices[0]?.message?.content || "This product is a customer favorite!";
      
      res.json({ trivia });
    } catch (error: any) {
      console.error('[Product Trivia] Error generating trivia:', error);
      res.status(500).json({ error: "Failed to generate product trivia" });
    }
  });
  
  // Generate AI suggested questions for a product
  app.post("/api/widget/product-questions", async (req, res) => {
    try {
      const { businessAccountId, product } = req.body;
      
      if (!businessAccountId || !product || !product.name) {
        return res.status(400).json({ error: "businessAccountId and product with name are required" });
      }
      
      // Check if product page mode is enabled
      const settings = await storage.getWidgetSettings(businessAccountId);
      if (!settings || settings.productPageModeEnabled !== 'true' || settings.showSuggestedQuestions !== 'true') {
        return res.status(403).json({ error: "Product page AI mode or suggested questions is not enabled" });
      }
      
      // Generate questions using GPT-4o-mini
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      
      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You are a shopping assistant. Generate exactly 3 short, natural questions that a customer might ask about this product before buying. Make them specific to the product type (e.g., for clothing: sizing, fabric, care; for electronics: compatibility, warranty, features). Each question should be 5-10 words max. Return ONLY a JSON array of 3 strings, no other text.`
          },
          {
            role: "user",
            content: `Product: ${product.name}\nDescription: ${product.description || 'Not available'}\nPrice: ${product.price || 'Not available'}\nCategory: ${product.category || 'General'}`
          }
        ],
        max_tokens: 200,
        temperature: 0.7
      });
      
      let questions = [];
      try {
        const content = response.choices[0]?.message?.content || '[]';
        questions = JSON.parse(content.replace(/```json\n?|\n?```/g, '').trim());
        if (!Array.isArray(questions)) questions = [];
        questions = questions.slice(0, 3);
      } catch (parseError) {
        questions = [
          "What sizes are available?",
          "Is this currently in stock?",
          "What's the return policy?"
        ];
      }
      
      res.json({ questions });
    } catch (error: any) {
      console.error('[Product Questions] Error generating questions:', error);
      res.status(500).json({ error: "Failed to generate suggested questions" });
    }
  });
  
  // Summarize product reviews
  app.post("/api/widget/product-review-summary", async (req, res) => {
    try {
      const { businessAccountId, product, reviews } = req.body;
      
      if (!businessAccountId || !product || !product.name) {
        return res.status(400).json({ error: "businessAccountId and product with name are required" });
      }
      
      // Check if product page mode is enabled
      const settings = await storage.getWidgetSettings(businessAccountId);
      if (!settings || settings.productPageModeEnabled !== 'true' || settings.showReviewSummary !== 'true') {
        return res.status(403).json({ error: "Product page AI mode or review summary is not enabled" });
      }
      
      // Generate review summary using GPT-4o-mini
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      
      const reviewText = reviews && reviews.length > 0 
        ? reviews.slice(0, 10).map((r: any) => `Rating: ${r.rating}/5 - ${r.text}`).join('\n')
        : 'No reviews available yet';
      
      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You are a helpful shopping assistant. Summarize the customer reviews in 2-3 sentences. Highlight the most common positives and any concerns mentioned. If no reviews are available, provide a helpful response encouraging the customer to be among the first to try the product. Keep it balanced and honest.`
          },
          {
            role: "user",
            content: `Product: ${product.name}\n\nCustomer Reviews:\n${reviewText}`
          }
        ],
        max_tokens: 200,
        temperature: 0.5
      });
      
      const summary = response.choices[0]?.message?.content || "No review summary available.";
      
      res.json({ 
        summary,
        reviewCount: reviews?.length || 0,
        averageRating: reviews?.length > 0 
          ? (reviews.reduce((sum: number, r: any) => sum + (r.rating || 0), 0) / reviews.length).toFixed(1)
          : null
      });
    } catch (error: any) {
      console.error('[Review Summary] Error generating summary:', error);
      res.status(500).json({ error: "Failed to generate review summary" });
    }
  });
  
  
  // Get visitor stats for dashboard (using daily aggregated stats)
  app.get("/api/page-visitors/stats", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { fromDate, toDate } = req.query;
      const stats = await storage.getDailyStats(businessAccountId, {
        fromDate: fromDate as string,
        toDate: toDate as string,
      });

      const convoConditions = [
        eq(conversations.businessAccountId, businessAccountId),
        eq(conversations.isInternalTest, "false"),
      ];
      if (fromDate) convoConditions.push(gte(conversations.createdAt, new Date(fromDate as string)));
      if (toDate) convoConditions.push(lte(conversations.createdAt, new Date(toDate as string)));

      const [convoResult] = await db
        .select({ total: count() })
        .from(conversations)
        .where(and(...convoConditions));

      const leadConditions = [eq(leads.businessAccountId, businessAccountId)];
      if (fromDate) leadConditions.push(gte(leads.createdAt, new Date(fromDate as string)));
      if (toDate) leadConditions.push(lte(leads.createdAt, new Date(toDate as string)));

      const [leadResult] = await db
        .select({ total: count() })
        .from(leads)
        .where(and(...leadConditions));

      const totalPageVisitors = stats.deviceBreakdown.desktop + stats.deviceBreakdown.mobile + stats.deviceBreakdown.tablet;
      const engagedVisitors = convoResult?.total || 0;
      const leadsGenerated = leadResult?.total || 0;

      res.json({
        uniqueVisitors: stats.openedChatCount,
        totalPageVisitors,
        engagedVisitors,
        leadsGenerated,
        engagementRate: totalPageVisitors > 0 ? Math.round((engagedVisitors / totalPageVisitors) * 100) : 0,
        deviceBreakdown: stats.deviceBreakdown,
        topCountries: stats.topCountries,
        topCities: stats.topCities,
      });
    } catch (error: any) {
      console.error("[Page Visitors] Error getting stats:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Shopify Integration settings routes
  app.get("/api/settings/shopify", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const credentials = await storage.getShopifyCredentials(businessAccountId);
      
      // Mask the access token for security
      const maskedToken = credentials.accessToken 
        ? `${credentials.accessToken.slice(0, 8)}...${credentials.accessToken.slice(-4)}`
        : null;

      // Mask the client ID for display
      const maskedClientId = credentials.clientId
        ? `${credentials.clientId.slice(0, 8)}...${credentials.clientId.slice(-4)}`
        : null;

      res.json({ 
        storeUrl: credentials.storeUrl,
        hasToken: !!credentials.accessToken,
        maskedToken,
        hasClientCredentials: !!(credentials.clientId && credentials.clientSecret),
        maskedClientId
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Shopify OAuth flow - Start authorization
  app.post("/api/shopify/auth/start", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { storeUrl, clientId, clientSecret } = req.body;

      if (!storeUrl || !clientId || !clientSecret) {
        return res.status(400).json({ error: "Store URL, Client ID, and Client Secret are required" });
      }

      // Validate store URL format
      const trimmedUrl = storeUrl.trim().toLowerCase();
      if (!trimmedUrl.endsWith('.myshopify.com')) {
        return res.status(400).json({ 
          error: "Invalid Shopify store URL. It should end with '.myshopify.com'" 
        });
      }

      // Save the OAuth credentials (clientId, clientSecret, storeUrl)
      await storage.updateShopifyOAuthCredentials(businessAccountId, clientId.trim(), clientSecret.trim(), trimmedUrl);

      // Generate OAuth state parameter for security (CSRF protection)
      const crypto = await import('crypto');
      const state = crypto.randomBytes(32).toString('hex');
      
      // Store state in database for verification during callback
      await storage.setShopifyOAuthState(businessAccountId, state);

      // Build the Shopify OAuth authorization URL
      // Always use production domain for OAuth since Shopify requires whitelisted redirect URIs
      const baseUrl = 'https://portal.aichroney.com';
      const redirectUri = `${baseUrl}/api/shopify/auth/callback`;
      const scopes = 'read_products,read_inventory';
      
      const authUrl = `https://${trimmedUrl}/admin/oauth/authorize?client_id=${encodeURIComponent(clientId.trim())}&scope=${encodeURIComponent(scopes)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`;

      res.json({ authUrl });
    } catch (error: any) {
      console.error("[Shopify OAuth] Error starting auth:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Helper to escape HTML to prevent XSS
  const escapeHtml = (str: string): string => {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  };

  // Helper to render OAuth error page for popup flow
  const renderOAuthError = (message: string) => `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Connection Failed</title>
      <style>
        body { font-family: system-ui, -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #fef2f2; }
        .container { text-align: center; background: white; padding: 40px; border-radius: 16px; box-shadow: 0 10px 40px rgba(0,0,0,0.1); max-width: 400px; }
        .error { color: #ef4444; font-size: 48px; margin-bottom: 16px; }
        h1 { color: #1f2937; margin: 0 0 8px 0; }
        p { color: #6b7280; margin: 0; word-break: break-word; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="error">✕</div>
        <h1>Connection Failed</h1>
        <p>${escapeHtml(message)}</p>
      </div>
      <script>setTimeout(() => window.close(), 4000);</script>
    </body>
    </html>
  `;

  // Shopify OAuth callback - Exchange code for access token
  // This endpoint uses requireAuth to ensure the user is still logged in after the redirect
  app.get("/api/shopify/auth/callback", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const { code, state, shop, error: shopifyError, error_description } = req.query;
      const businessAccountId = req.user?.businessAccountId;

      if (!businessAccountId) {
        return res.send(renderOAuthError('Session expired. Please log in and try again.'));
      }

      // Handle Shopify error response
      if (shopifyError) {
        console.error("[Shopify OAuth] Error from Shopify:", shopifyError, error_description);
        return res.send(renderOAuthError(error_description as string || shopifyError as string));
      }

      // Verify state parameter (CSRF protection) from database
      const storedState = await storage.getAndClearShopifyOAuthState(businessAccountId);
      
      if (!storedState.isValid || storedState.state !== state) {
        console.error("[Shopify OAuth] State mismatch or expired - possible CSRF attack");
        return res.send(renderOAuthError('Invalid or expired state parameter. Please try again.'));
      }

      if (!code || !shop) {
        return res.send(renderOAuthError('Missing authorization code or shop parameter'));
      }

      // Retrieve stored OAuth credentials
      const credentials = await storage.getShopifyCredentials(businessAccountId);
      if (!credentials.clientId || !credentials.clientSecret) {
        return res.send(renderOAuthError('OAuth credentials not found. Please configure them again.'));
      }

      // Exchange authorization code for access token
      const tokenUrl = `https://${shop}/admin/oauth/access_token`;
      const tokenResponse = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
          code: code,
        }),
      });

      if (!tokenResponse.ok) {
        const errorText = await tokenResponse.text();
        console.error("[Shopify OAuth] Token exchange failed:", errorText);
        return res.send(renderOAuthError('Failed to exchange authorization code'));
      }

      const tokenData = await tokenResponse.json() as { access_token: string; scope: string };
      const accessToken = tokenData.access_token;

      // Save the access token (use shop parameter as it's the canonical store URL from Shopify)
      await storage.updateShopifyCredentials(businessAccountId, credentials.storeUrl || shop as string, accessToken);

      console.log("[Shopify OAuth] Successfully connected for business:", businessAccountId);
      
      // Return HTML that notifies parent and closes the popup window
      res.send(`
        <!DOCTYPE html>
        <html>
        <head>
          <title>Shopify Connected</title>
          <style>
            body { font-family: system-ui, -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); }
            .container { text-align: center; background: white; padding: 40px; border-radius: 16px; box-shadow: 0 10px 40px rgba(0,0,0,0.2); }
            .success { color: #10b981; font-size: 48px; margin-bottom: 16px; }
            h1 { color: #1f2937; margin: 0 0 8px 0; }
            p { color: #6b7280; margin: 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="success">✓</div>
            <h1>Connected!</h1>
            <p>You can close this window now.</p>
          </div>
          <script>
            // Notify parent window of success
            if (window.opener) {
              window.opener.postMessage({ type: 'shopify_oauth_success' }, '*');
            }
            // Auto-close after 2 seconds
            setTimeout(() => window.close(), 2000);
          </script>
        </body>
        </html>
      `);
    } catch (error: any) {
      console.error("[Shopify OAuth] Callback error:", error);
      res.send(renderOAuthError(error.message || 'OAuth callback failed'));
    }
  });

  app.put("/api/settings/shopify", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { storeUrl, accessToken } = req.body;
      
      // Validate store URL format
      if (storeUrl && typeof storeUrl === 'string') {
        const trimmedUrl = storeUrl.trim().toLowerCase();
        if (!trimmedUrl.endsWith('.myshopify.com')) {
          return res.status(400).json({ 
            error: "Invalid Shopify store URL. It should end with '.myshopify.com'" 
          });
        }
      }

      // Save credentials (or null to remove them)
      const saveUrl = storeUrl && storeUrl.trim() ? storeUrl.trim() : null;
      const saveToken = accessToken && accessToken.trim() ? accessToken.trim() : null;
      
      await storage.updateShopifyCredentials(businessAccountId, saveUrl, saveToken);

      // Return masked version
      const maskedToken = saveToken 
        ? `${saveToken.slice(0, 8)}...${saveToken.slice(-4)}`
        : null;

      res.json({ 
        success: true,
        storeUrl: saveUrl,
        hasToken: !!saveToken,
        maskedToken 
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Disconnect Shopify integration
  app.delete("/api/settings/shopify/disconnect", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { deleteProducts } = req.body || {};
      let deletedProductsCount = 0;

      // If deleteProducts is true, delete all Shopify products
      if (deleteProducts) {
        const allProducts = await storage.getAllProducts(businessAccountId);
        const shopifyProducts = allProducts.filter(p => p.source === 'shopify');
        
        for (const product of shopifyProducts) {
          await storage.deleteProduct(product.id, businessAccountId);
          deletedProductsCount++;
        }
        console.log(`[Shopify] Deleted ${deletedProductsCount} Shopify products for business:`, businessAccountId);
      }

      // Clear Shopify credentials (both access token and OAuth credentials)
      await storage.updateShopifyCredentials(businessAccountId, null, null);
      await storage.updateShopifyOAuthCredentials(businessAccountId, null, null, null);

      console.log('[Shopify] Integration disconnected for business:', businessAccountId);

      res.json({ 
        success: true,
        message: deleteProducts 
          ? `Shopify disconnected and ${deletedProductsCount} products deleted`
          : "Shopify integration disconnected successfully",
        deletedProducts: deletedProductsCount
      });
    } catch (error: any) {
      console.error('[Shopify] Disconnect error:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Shopify product import endpoint
  app.post("/api/shopify/import", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Get Shopify credentials
      const credentials = await storage.getShopifyCredentials(businessAccountId);
      if (!credentials.storeUrl || !credentials.accessToken) {
        return res.status(400).json({ 
          error: "Shopify credentials not configured. Please add your store URL and access token in Settings first." 
        });
      }

      // Initialize Shopify service
      const { ShopifyService } = await import('./services/shopifyService');
      const shopifyService = new ShopifyService(credentials.storeUrl, credentials.accessToken);

      // Test connection first
      const isConnected = await shopifyService.testConnection();
      if (!isConnected) {
        return res.status(400).json({ 
          error: "Failed to connect to Shopify. Please verify:\n• Your store URL is correct (e.g., yourstore.myshopify.com)\n• Your access token starts with 'shpat_' and is valid\n• Your custom app has 'read_products' permission enabled\n• The app is installed in your Shopify store" 
        });
      }

      // Fetch products from Shopify
      const shopifyProducts = await shopifyService.fetchProducts(250);

      // Import products to database
      const importedCount = 0;
      const updatedCount = 0;
      const skippedCount = 0;

      for (const shopifyProduct of shopifyProducts) {
        try {
          // Check if product already exists by Shopify ID
          const existingProducts = await storage.getAllProducts(businessAccountId);
          const existing = existingProducts.find(p => p.shopifyProductId === shopifyProduct.shopifyId);

          if (existing) {
            // Update existing Shopify product
            await storage.updateProduct(existing.id, businessAccountId, {
              name: shopifyProduct.name,
              description: shopifyProduct.description,
              price: shopifyProduct.price || undefined,
              imageUrl: shopifyProduct.imageUrl || undefined,
              shopifyLastSyncedAt: new Date(),
            });
          } else {
            // Create new product
            await storage.createProduct({
              businessAccountId,
              name: shopifyProduct.name,
              description: shopifyProduct.description,
              price: shopifyProduct.price || undefined,
              imageUrl: shopifyProduct.imageUrl || undefined,
              source: 'shopify',
              shopifyProductId: shopifyProduct.shopifyId,
              shopifyLastSyncedAt: new Date(),
              isEditable: 'false',
            });
          }
        } catch (productError) {
          console.error('[Shopify Import] Failed to import product:', productError);
        }
      }

      res.json({ 
        success: true,
        message: `Successfully imported ${shopifyProducts.length} products from Shopify`,
        imported: shopifyProducts.length
      });
    } catch (error: any) {
      console.error('[Shopify Import] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to import products from Shopify' });
    }
  });

  // Rate limiter for manual sync - max 1 sync per 5 minutes per account
  const syncRateLimiter = new Map<string, number>();
  const SYNC_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes

  // Manual Shopify sync now endpoint
  app.post("/api/shopify/sync-now", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      // Rate limit check
      const lastSync = syncRateLimiter.get(businessAccountId);
      const now = Date.now();
      if (lastSync && (now - lastSync) < SYNC_COOLDOWN_MS) {
        const remainingTime = Math.ceil((SYNC_COOLDOWN_MS - (now - lastSync)) / 1000 / 60);
        return res.status(429).json({ 
          success: false,
          error: `Please wait ${remainingTime} minute(s) before syncing again to avoid rate limits.` 
        });
      }

      // Set rate limit timestamp
      syncRateLimiter.set(businessAccountId, now);

      const { shopifySyncScheduler } = await import('./services/shopifySyncScheduler');
      const result = await shopifySyncScheduler.syncNow(businessAccountId);

      // Clear rate limit if sync failed (allow retry)
      if (!result.success) {
        syncRateLimiter.delete(businessAccountId);
      }

      if (result.success) {
        res.json(result);
      } else {
        res.status(400).json(result);
      }
    } catch (error: any) {
      console.error('[Shopify Sync Now] Error:', error);
      // Clear rate limit on error to allow retry
      syncRateLimiter.delete(req.user?.businessAccountId || '');
      res.status(500).json({ 
        success: false, 
        error: error.message || 'Failed to sync products from Shopify' 
      });
    }
  });

  // Get Shopify auto-sync settings
  app.get("/api/shopify/auto-sync", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const settings = await storage.getShopifyAutoSyncSettings(businessAccountId);
      res.json(settings);
    } catch (error: any) {
      console.error('[Shopify Auto-Sync Settings] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to get auto-sync settings' });
    }
  });

  // Update Shopify auto-sync settings
  app.put("/api/shopify/auto-sync", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { enabled, frequency } = req.body;

      if (typeof enabled !== 'boolean') {
        return res.status(400).json({ error: "Invalid enabled value" });
      }

      const validFrequencies = [6, 12, 24, 48];
      if (!validFrequencies.includes(frequency)) {
        return res.status(400).json({ error: "Invalid frequency. Must be 6, 12, 24, or 48 hours" });
      }

      await storage.updateShopifyAutoSync(businessAccountId, enabled, frequency);

      const updated = await storage.getShopifyAutoSyncSettings(businessAccountId);
      res.json({ success: true, settings: updated });
    } catch (error: any) {
      console.error('[Shopify Auto-Sync Update] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to update auto-sync settings' });
    }
  });

  // Excel product import endpoint (bulk import with background processing)
  app.post("/api/products/import-excel", requireAuth, requireBusinessAccount, excelUpload.single('file'), async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }

      const { bulkImportService } = await import('./services/bulkImportService');
      
      const job = await bulkImportService.createImportJob(
        businessAccountId,
        req.file.buffer,
        req.file.originalname
      );

      res.json({ 
        success: true,
        message: `Import job created. Processing ${job.totalRows} products in the background.`,
        jobId: job.id,
        totalRows: job.totalRows,
        status: job.status,
      });
    } catch (error: any) {
      console.error('[Excel Import] Error:', error);
      res.status(500).json({ error: error.message || 'Failed to start import job' });
    }
  });

  // Password change endpoint
  app.post("/api/settings/change-password", requireAuth, async (req, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const { currentPassword, newPassword } = req.body;

      // Validate inputs
      if (!currentPassword || !newPassword) {
        return res.status(400).json({ error: "Current password and new password are required" });
      }

      if (newPassword.length < 8) {
        return res.status(400).json({ error: "New password must be at least 8 characters long" });
      }

      // Get user from database
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // Verify current password
      const isValid = await verifyPassword(currentPassword, user.passwordHash);
      if (!isValid) {
        return res.status(401).json({ error: "Current password is incorrect" });
      }

      // Hash new password
      const newPasswordHash = await hashPassword(newPassword);

      // Update password
      await storage.updateUserPassword(userId, newPasswordHash);

      // Clear temporary password flags if present
      await storage.clearTempPassword(userId);

      res.json({ success: true, message: "Password changed successfully" });
    } catch (error: any) {
      // Don't leak internal error details
      res.status(500).json({ error: "An error occurred while changing your password. Please try again." });
    }
  });

  // Get autonomous support settings
  app.get("/api/settings/autonomous", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const account = await storage.getBusinessAccount(businessAccountId);
      if (!account) {
        return res.status(404).json({ error: "Business account not found" });
      }

      res.json({
        autoResolutionEnabled: account.autoResolutionEnabled || "true",
        autoResolutionConfidence: account.autoResolutionConfidence || "75",
        escalationSensitivity: account.escalationSensitivity || "medium",
        humanOnlyCategories: account.humanOnlyCategories || "",
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Update autonomous support settings
  app.patch("/api/settings/autonomous", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { autoResolutionEnabled, autoResolutionConfidence, escalationSensitivity, humanOnlyCategories } = req.body;

      // Validate confidence threshold
      if (autoResolutionConfidence) {
        const confidence = Number(autoResolutionConfidence);
        if (isNaN(confidence) || confidence < 60 || confidence > 90) {
          return res.status(400).json({ error: "Confidence threshold must be between 60 and 90" });
        }
      }

      // Validate escalation sensitivity
      if (escalationSensitivity && !['low', 'medium', 'high'].includes(escalationSensitivity)) {
        return res.status(400).json({ error: "Escalation sensitivity must be 'low', 'medium', or 'high'" });
      }

      await storage.updateBusinessAccountAutonomousSettings(businessAccountId, {
        autoResolutionEnabled: autoResolutionEnabled || "true",
        autoResolutionConfidence: autoResolutionConfidence || "75",
        escalationSensitivity: escalationSensitivity || "medium",
        humanOnlyCategories: humanOnlyCategories || "",
      });

      res.json({ success: true, message: "Autonomous settings updated successfully" });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // SuperAdmin: Get business analytics/insights
  app.get("/api/super-admin/insights", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string | undefined;
      const dateFromStr = req.query.dateFrom as string | undefined;
      const dateToStr = req.query.dateTo as string | undefined;
      
      const dateFrom = dateFromStr ? new Date(dateFromStr) : undefined;
      const dateTo = dateToStr ? new Date(dateToStr) : undefined;
      
      const insights = await storage.getBusinessAnalytics(businessAccountId, dateFrom, dateTo);
      res.json(insights);
    } catch (error: any) {
      console.error('[SuperAdmin Insights] Error:', error);
      res.status(500).json({ error: "Failed to fetch business insights" });
    }
  });

  // SuperAdmin: Get AI cost analytics
  app.get("/api/super-admin/costs", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const businessAccountId = req.query.businessAccountId as string | undefined;
      const from = req.query.from as string | undefined;
      const to = req.query.to as string | undefined;

      const costs = await storage.getAICostAnalytics(businessAccountId, from, to);
      res.json(costs);
    } catch (error: any) {
      console.error('[SuperAdmin Costs] Error:', error);
      res.status(500).json({ error: "Failed to fetch cost analytics" });
    }
  });

  // Database backup endpoint - Super Admin only
  app.get("/api/database/backup", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const timestamp = Date.now();
      const filename = `database_backup_${timestamp}.sql`;
      const backupPath = path.join(__dirname, '..', 'tmp', filename);

      // Create tmp directory if it doesn't exist
      const tmpDir = path.join(__dirname, '..', 'tmp');
      if (!fs.existsSync(tmpDir)) {
        fs.mkdirSync(tmpDir, { recursive: true });
      }

      // Get database URL from environment
      const databaseUrl = process.env.DATABASE_URL;
      if (!databaseUrl) {
        return res.status(500).json({ error: "Database URL not configured" });
      }

      // Run pg_dump to create backup
      await execAsync(`pg_dump "${databaseUrl}" > "${backupPath}"`);

      // Check if file was created
      if (!fs.existsSync(backupPath)) {
        return res.status(500).json({ error: "Failed to create backup file" });
      }

      // Set headers for file download
      res.setHeader('Content-Type', 'application/sql');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

      // Stream the file
      const fileStream = fs.createReadStream(backupPath);
      fileStream.pipe(res);

      // Clean up file after sending
      fileStream.on('end', () => {
        fs.unlink(backupPath, (err) => {
          if (err) console.error('Failed to delete backup file:', err);
        });
      });

    } catch (error: any) {
      console.error('[Database Backup] Error:', error);
      res.status(500).json({ error: "Failed to create database backup" });
    }
  });

  // R2 Cloud Backup - Scheduled backup endpoint (for cron jobs)
  app.post("/api/internal/backups/scheduled", async (req, res) => {
    try {
      const authToken = req.headers["x-backup-token"];
      const expectedToken = process.env.BACKUP_SECRET_TOKEN || process.env.SESSION_SECRET;
      
      if (!authToken || authToken !== expectedToken) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      console.log('[R2 Backup] Scheduled backup triggered');
      const result = await databaseBackupService.createBackup();
      
      if (!result.success) {
        return res.status(500).json({ error: result.error });
      }

      res.json({
        success: true,
        message: `${result.type} backup created successfully`,
        filename: result.filename,
        size: result.size,
        type: result.type,
      });
    } catch (error: any) {
      console.error('[R2 Backup] Scheduled backup error:', error);
      res.status(500).json({ error: "Failed to create scheduled backup" });
    }
  });

  // R2 Cloud Backup - Trigger backup to Cloudflare R2 (async)
  app.post("/api/super-admin/backups/trigger", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      if (backupJobManager.hasActiveJob()) {
        const activeJob = backupJobManager.getActiveJob();
        return res.status(409).json({ 
          error: "A backup is already in progress",
          jobId: activeJob?.id,
          status: activeJob?.status 
        });
      }

      const jobId = backupJobManager.generateJobId();
      backupJobManager.createJob(jobId);
      const triggeredBy = req.user?.username || 'manual';
      
      console.log('[R2 Backup] Manual backup triggered by SuperAdmin, jobId:', jobId);

      databaseBackupService.createBackup(jobId, triggeredBy).catch(error => {
        console.error('[R2 Backup] Background backup failed:', error);
      });

      res.json({
        success: true,
        message: 'Backup started',
        jobId,
      });
    } catch (error: any) {
      console.error('[R2 Backup] Error starting backup:', error);
      res.status(500).json({ error: "Failed to start backup" });
    }
  });

  // R2 Cloud Backup - Get backup job status
  app.get("/api/super-admin/backups/job-status/:jobId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { jobId } = req.params;
      const job = backupJobManager.getJob(jobId);
      
      if (!job) {
        return res.status(404).json({ error: "Job not found" });
      }

      res.json({
        id: job.id,
        status: job.status,
        progress: job.progress,
        message: job.message,
        startedAt: job.startedAt,
        completedAt: job.completedAt,
        result: job.result,
      });
    } catch (error: any) {
      console.error('[R2 Backup] Error getting job status:', error);
      res.status(500).json({ error: "Failed to get job status" });
    }
  });

  // R2 Cloud Backup - Get active backup job (if any)
  app.get("/api/super-admin/backups/active-job", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const activeJob = backupJobManager.getActiveJob();
      
      if (!activeJob) {
        return res.json({ hasActiveJob: false });
      }

      res.json({
        hasActiveJob: true,
        job: {
          id: activeJob.id,
          status: activeJob.status,
          progress: activeJob.progress,
          message: activeJob.message,
          startedAt: activeJob.startedAt,
        },
      });
    } catch (error: any) {
      console.error('[R2 Backup] Error getting active job:', error);
      res.status(500).json({ error: "Failed to get active job" });
    }
  });

  // R2 Cloud Backup - List all backups
  app.get("/api/super-admin/backups", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const backups = await databaseBackupService.listBackups();
      res.json(backups);
    } catch (error: any) {
      console.error('[R2 Backup] Error listing backups:', error);
      res.status(500).json({ error: "Failed to list backups" });
    }
  });

  // R2 Cloud Backup - Get backup statistics
  app.get("/api/super-admin/backups/stats", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const stats = await databaseBackupService.getBackupStats();
      res.json(stats);
    } catch (error: any) {
      console.error('[R2 Backup] Error getting backup stats:', error);
      res.status(500).json({ error: "Failed to get backup statistics" });
    }
  });

  // R2 Cloud Backup - Manual cleanup of old backups
  app.post("/api/super-admin/backups/cleanup", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const result = await databaseBackupService.cleanupOldBackups();
      res.json({
        success: true,
        message: `Cleanup complete: ${result.deleted} backups deleted`,
        deleted: result.deleted,
        errors: result.errors,
      });
    } catch (error: any) {
      console.error('[R2 Backup] Error during cleanup:', error);
      res.status(500).json({ error: "Failed to cleanup old backups" });
    }
  });

  // R2 Cloud Backup - Restore from backup
  app.post("/api/super-admin/backups/restore", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const { backupKey, confirmationCode } = req.body;
      
      if (!backupKey) {
        return res.status(400).json({ error: "Backup key is required" });
      }

      // Server-side validation: Ensure backup key has valid prefix
      const validPrefixes = ['database-backups/daily/', 'database-backups/weekly/', 'database-backups/monthly/'];
      const hasValidPrefix = validPrefixes.some(prefix => backupKey.startsWith(prefix));
      
      if (!hasValidPrefix) {
        console.warn('[R2 Backup] Invalid backup key attempted:', backupKey);
        return res.status(400).json({ error: "Invalid backup key format" });
      }

      // Verify backup exists in the actual backup list
      const existingBackups = await databaseBackupService.listBackups();
      const backupExists = existingBackups.some(b => b.key === backupKey);
      
      if (!backupExists) {
        console.warn('[R2 Backup] Backup not found in list:', backupKey);
        return res.status(404).json({ error: "Backup not found" });
      }

      console.log('[R2 Backup] Restore triggered by SuperAdmin', { 
        backupKey, 
        userId: req.user?.id,
        timestamp: new Date().toISOString()
      });

      // Extract backup info from key
      const backupInfo = existingBackups.find(b => b.key === backupKey);
      const backupType = backupInfo?.type || 'daily';
      const backupDateMatch = backupKey.match(/backup_(\d{4}-\d{2}-\d{2})/);
      const backupDate = backupDateMatch ? backupDateMatch[1] : new Date().toISOString().split('T')[0];
      
      const triggeredBy = req.user?.username || 'manual';
      const result = await databaseBackupService.restoreBackup(backupKey, triggeredBy);
      
      // Record restore history
      try {
        await storage.createRestoreHistory({
          backupKey,
          backupType,
          backupDate,
          restoredBy: req.user?.id,
          restoredByEmail: req.user?.username || undefined,
          durationMs: result.duration?.toString(),
          status: result.success ? 'success' : 'failed',
          errorMessage: result.error,
        });
      } catch (historyError) {
        console.error('[R2 Backup] Failed to record restore history:', historyError);
      }
      
      if (!result.success) {
        return res.status(500).json({ error: result.error });
      }

      res.json({
        success: true,
        message: "Database restored successfully",
        duration: result.duration,
      });
    } catch (error: any) {
      console.error('[R2 Backup] Error during restore:', error);
      res.status(500).json({ error: "Failed to restore database" });
    }
  });

  // R2 Cloud Backup - Get restore history
  app.get("/api/super-admin/backups/restore-history", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const history = await storage.getRestoreHistory(10);
      res.json(history);
    } catch (error: any) {
      console.error('[R2 Backup] Error getting restore history:', error);
      res.status(500).json({ error: "Failed to get restore history" });
    }
  });

  // R2 Cloud Backup - Get backup job history (audit log)
  app.get("/api/super-admin/backups/job-history", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 20;
      const jobs = await storage.getBackupJobs(limit);
      res.json(jobs);
    } catch (error: any) {
      console.error('[R2 Backup] Error getting job history:', error);
      res.status(500).json({ error: "Failed to get backup job history" });
    }
  });

  // R2 Cloud Backup - Get recent failed jobs
  app.get("/api/super-admin/backups/failed-jobs", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const limit = parseInt(req.query.limit as string) || 5;
      const failedJobs = await storage.getRecentFailedBackupJobs(limit);
      res.json(failedJobs);
    } catch (error: any) {
      console.error('[R2 Backup] Error getting failed jobs:', error);
      res.status(500).json({ error: "Failed to get failed backup jobs" });
    }
  });

  // R2 Cloud Backup - Delete a failed backup job
  app.delete("/api/super-admin/backups/jobs/:jobId", requireAuth, requireRole("super_admin"), async (req, res) => {
    try {
      const jobId = req.params.jobId;
      if (!jobId) {
        return res.status(400).json({ error: "Invalid job ID" });
      }
      const deleted = await storage.deleteBackupJob(jobId);
      if (!deleted) {
        return res.status(404).json({ error: "Backup job not found" });
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error('[R2 Backup] Error deleting backup job:', error);
      res.status(500).json({ error: "Failed to delete backup job" });
    }
  });

  // AI Conversation Analysis endpoint
  app.get("/api/insights/conversation-analysis", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { fromDate, toDate } = req.query;

      // Get OpenAI API key for the business
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ 
          error: "OpenAI API key not configured. Please contact SuperAdmin to set it up." 
        });
      }

      // Fetch conversations with their messages
      const conversations = await storage.getConversationsByBusinessAccount(
        businessAccountId,
        fromDate as string,
        toDate as string
      );

      if (conversations.length === 0) {
        return res.json({
          topicsOfInterest: [],
          sentiment: {
            positive: 0,
            neutral: 100,
            negative: 0,
            overall: "neutral"
          },
          commonPatterns: [],
          engagementInsights: {
            avgMessagesPerConversation: 0,
            totalConversations: 0,
            mostActiveTopics: []
          }
        });
      }

      // Get messages for all conversations
      const conversationIds = conversations.map(c => c.id);
      const messages = await storage.getMessagesByConversationIds(conversationIds);

      // Prepare conversation data for AI analysis
      const conversationSummaries = conversations.slice(0, 50).map(conv => {
        const convMessages = messages.filter(m => m.conversationId === conv.id);
        return {
          title: conv.title,
          messageCount: convMessages.length,
          messages: convMessages.slice(0, 20).map(m => ({
            role: m.role,
            content: m.content.substring(0, 500) // Limit message length for token efficiency
          }))
        };
      });

      // Use OpenAI to analyze conversations
      const OpenAI = (await import('openai')).default;
      const openai = new OpenAI({ apiKey: openaiApiKey });

      const prompt = `Analyze these customer conversations and provide insights:

${JSON.stringify(conversationSummaries, null, 2)}

Provide a comprehensive analysis with:
1. Top 5 topics users are most interested in
2. Overall sentiment breakdown (positive, neutral, negative percentages)
3. Common patterns or frequently asked questions
4. Engagement insights (what users care about most)

Format your response as JSON with this structure:
{
  "topicsOfInterest": ["topic 1", "topic 2", "topic 3", "topic 4", "topic 5"],
  "sentiment": {
    "positive": <percentage>,
    "neutral": <percentage>,
    "negative": <percentage>,
    "overall": "positive|neutral|negative"
  },
  "commonPatterns": ["pattern 1", "pattern 2", "pattern 3"],
  "engagementInsights": {
    "avgMessagesPerConversation": <number>,
    "totalConversations": ${conversations.length},
    "mostActiveTopics": ["topic 1", "topic 2", "topic 3"]
  },
  "summary": "Brief 2-3 sentence summary of overall conversation insights"
}`;

      const completion = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: "You are an expert data analyst specializing in customer conversation analysis. Provide insights in valid JSON format only."
          },
          {
            role: "user",
            content: prompt
          }
        ],
        temperature: 0.3,
        max_tokens: 1500,
        response_format: { type: "json_object" }
      });

      const analysisText = completion.choices[0].message.content || '{}';
      const analysis = JSON.parse(analysisText);

      res.json(analysis);
    } catch (error: any) {
      console.error("Conversation analysis error:", error);
      res.status(500).json({ error: error.message || "Failed to analyze conversations" });
    }
  });

  // Get conversation category breakdown for insights
  app.get("/api/insights/conversation-categories", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { fromDate, toDate } = req.query;

      const breakdown = await getCategoryBreakdown(
        businessAccountId,
        fromDate ? new Date(fromDate as string) : undefined,
        toDate ? new Date(toDate as string) : undefined
      );

      res.json({ categories: breakdown });
    } catch (error: any) {
      console.error("[Category Breakdown] Error:", error);
      res.status(500).json({ error: error.message || "Failed to get category breakdown" });
    }
  });

  // Batch categorize uncategorized conversations
  app.post("/api/insights/categorize-conversations", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { limit = 50 } = req.body;

      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);
      if (!openaiApiKey) {
        return res.status(400).json({ 
          error: "OpenAI API key not configured. Please contact SuperAdmin to set it up." 
        });
      }

      const result = await batchCategorizeUncategorized(businessAccountId, limit, openaiApiKey);

      res.json({ 
        message: `Categorized ${result.processed} conversations`,
        processed: result.processed,
        failed: result.failed
      });
    } catch (error: any) {
      console.error("[Batch Categorization] Error:", error);
      res.status(500).json({ error: error.message || "Failed to categorize conversations" });
    }
  });

  app.post("/api/conversations/bulk-summarize", requireAuth, requireBusinessAccount, async (req, res) => {
    try {
      const businessAccountId = req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "Business account not found" });
      }

      const { limit = 20 } = req.body;
      const openaiApiKey = await storage.getBusinessAccountOpenAIKey(businessAccountId);

      const { bulkSummarizeUnsummarized } = await import('./services/conversationSummarizationService');
      const count = await bulkSummarizeUnsummarized(businessAccountId, openaiApiKey || undefined, limit);

      res.json({ message: `Summarized ${count} conversations`, summarized: count });
    } catch (error: any) {
      console.error("[Bulk Summarize] Error:", error);
      res.status(500).json({ error: error.message || "Failed to summarize conversations" });
    }
  });

  // =====================================================
  // WHATSAPP AI AGENT ROUTES
  // =====================================================

  // Debug: Log ALL incoming webhook requests (catch-all for debugging)
  app.all("/api/webhook/*", (req, res, next) => {
    console.log("[Webhook Debug] >>>>>> Request received:", req.method, req.path);
    console.log("[Webhook Debug] Full URL:", req.originalUrl);
    next();
  });

  async function retagLeadAttachments(leadId: string, collectedDocuments: Record<string, any>, delayMs: number = 3000) {
    try {
      if (delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }

      const allAttachments = await db
        .select({ id: whatsappLeadAttachments.id, mediaUrl: whatsappLeadAttachments.mediaUrl, filePath: whatsappLeadAttachments.filePath, documentCategory: whatsappLeadAttachments.documentCategory })
        .from(whatsappLeadAttachments)
        .where(eq(whatsappLeadAttachments.leadId, leadId));

      if (allAttachments.length === 0) return;

      for (const docType of Object.keys(collectedDocuments)) {
        const doc = collectedDocuments[docType];
        if (!doc) continue;
        const docLabel = doc.label || docType.replace(/_/g, ' ');
        const docCapitalized = docLabel.charAt(0).toUpperCase() + docLabel.slice(1);

        const allDocUrls: string[] = [];
        if (doc.sourceMediaUrl) allDocUrls.push(doc.sourceMediaUrl);
        if (doc.fileUrl) allDocUrls.push(doc.fileUrl);
        const additionalPhotos = doc.additionalPhotos || [];
        for (const photo of additionalPhotos) {
          if (photo.sourceMediaUrl) allDocUrls.push(photo.sourceMediaUrl);
          if (photo.fileUrl) allDocUrls.push(photo.fileUrl);
        }

        const matchingIds: string[] = [];
        for (const att of allAttachments) {
          const attMediaUrl = att.mediaUrl || '';
          const attFilePath = att.filePath || '';
          if (allDocUrls.some(u => u === attMediaUrl || u === attFilePath)) {
            matchingIds.push(att.id);
          }
        }

        if (matchingIds.length > 0) {
          const existingForCategory = allAttachments.find(a =>
            a.documentCategory === docType && allDocUrls.some(u => u === a.filePath || u === a.mediaUrl)
          );

          if (existingForCategory) {
            console.log(`[MSG91 Webhook] Retag: attachment already tagged as ${docType} for lead ${leadId}, skipping`);
          } else {
            const untaggedMatch = matchingIds.find(id => {
              const att = allAttachments.find(a => a.id === id);
              return att && !att.documentCategory;
            });

            if (untaggedMatch) {
              await db
                .update(whatsappLeadAttachments)
                .set({ caption: docCapitalized, documentCategory: docType })
                .where(eq(whatsappLeadAttachments.id, untaggedMatch));
              const att = allAttachments.find(a => a.id === untaggedMatch);
              if (att) att.documentCategory = docType;
              console.log(`[MSG91 Webhook] Retag: tagged attachment as ${docType} for lead ${leadId}`);
            } else {
              const sourceAttId = matchingIds[0];
              const fullAtt = await db
                .select()
                .from(whatsappLeadAttachments)
                .where(eq(whatsappLeadAttachments.id, sourceAttId))
                .then(rows => rows[0]);

              if (fullAtt) {
                const newId = crypto.randomUUID();
                await db.insert(whatsappLeadAttachments).values({
                  id: newId,
                  leadId: fullAtt.leadId,
                  businessAccountId: fullAtt.businessAccountId,
                  fileName: fullAtt.fileName,
                  fileType: fullAtt.fileType,
                  mimeType: fullAtt.mimeType,
                  fileSize: fullAtt.fileSize,
                  filePath: fullAtt.filePath,
                  mediaId: fullAtt.mediaId,
                  mediaUrl: fullAtt.mediaUrl,
                  caption: docCapitalized,
                  documentCategory: docType,
                });
                allAttachments.push({
                  id: newId,
                  mediaUrl: fullAtt.mediaUrl,
                  filePath: fullAtt.filePath,
                  documentCategory: docType,
                });
                console.log(`[MSG91 Webhook] Retag: created duplicate attachment as ${docType} for lead ${leadId} (same file, new category)`);
              }
            }
          }

          const staleAttachments = allAttachments.filter(att =>
            att.documentCategory === docType &&
            !allDocUrls.some(u => u === att.filePath || u === att.mediaUrl)
          );
          if (staleAttachments.length > 0) {
            const staleIds = staleAttachments.map(a => a.id);
            await db
              .delete(whatsappLeadAttachments)
              .where(sql`${whatsappLeadAttachments.id} IN (${sql.join(staleIds.map(id => sql`${id}`), sql`, `)})`);
            console.log(`[MSG91 Webhook] Retag cleanup: removed ${staleIds.length} superseded ${docType} attachment(s) for lead ${leadId}`);
          }
        }
      }
    } catch (err) {
      console.error("[MSG91 Webhook] Error in retagLeadAttachments:", err);
    }
  }

  // MSG91 Webhook - Receive WhatsApp messages
  const processedWebhookIds = new Set<string>();

  app.post("/api/webhook/msg91/:businessId", async (req, res) => {
    // Log ALL incoming webhook requests immediately
    console.log("[MSG91 Webhook] ============================================");
    console.log("[MSG91 Webhook] INCOMING REQUEST at", new Date().toISOString());
    console.log("[MSG91 Webhook] Business ID:", req.params.businessId);
    console.log("[MSG91 Webhook] Query params:", JSON.stringify(req.query));
    console.log("[MSG91 Webhook] Headers:", JSON.stringify({
      'content-type': req.headers['content-type'],
      'user-agent': req.headers['user-agent'],
      'x-webhook-secret': req.headers['x-webhook-secret'],
    }));
    console.log("[MSG91 Webhook] Body:", JSON.stringify(req.body, null, 2));
    console.log("[MSG91 Webhook] ============================================");
    
    try {
      const { businessId } = req.params;
      const webhookSecret = req.query.secret as string || req.headers['x-webhook-secret'] as string;
      const { whatsappService } = await import("./services/whatsappService");

      // Verify business exists and has WhatsApp enabled
      const businessAccount = await storage.getBusinessAccount(businessId);
      if (!businessAccount) {
        console.log("[MSG91 Webhook] Business not found:", businessId);
        return res.status(404).json({ error: "Business account not found" });
      }

      if (businessAccount.whatsappEnabled !== "true") {
        console.log("[MSG91 Webhook] WhatsApp not enabled for:", businessId);
        return res.status(403).json({ error: "WhatsApp not enabled for this business" });
      }

      // Verify webhook secret for authentication (always required)
      const settings = await whatsappService.getSettings(businessId);
      
      // Check user-level WhatsApp toggle (in settings)
      if (settings?.whatsappEnabled === "false") {
        console.log("[MSG91 Webhook] WhatsApp disabled by user for:", businessId);
        return res.status(403).json({ error: "WhatsApp AI Agent is disabled" });
      }
      
      if (!settings?.webhookSecret) {
        console.log("[MSG91 Webhook] No webhook secret configured for:", businessId);
        return res.status(401).json({ error: "Webhook not configured. Please configure WhatsApp settings first." });
      }
      if (webhookSecret !== settings.webhookSecret) {
        console.log("[MSG91 Webhook] Invalid webhook secret for:", businessId);
        return res.status(401).json({ error: "Invalid webhook secret" });
      }

      const payload = req.body;
      console.log("[MSG91 Webhook] Received:", JSON.stringify(payload, null, 2));

      // MSG91 "Webhook (New)" format detection
      // New format has flat fields: customerNumber, text, contentType, direction, uuid, url, filename, caption
      // Old format has: type="message", payload object with source, type, text.body, etc.
      
      const isNewFormat = payload.customerNumber !== undefined || payload.direction !== undefined;
      
      if (isNewFormat) {
        // MSG91 "Webhook (New)" format
        console.log("[MSG91 Webhook] Detected NEW format payload");
        
        const { 
          customerNumber,   // sender phone
          text,             // message text
          contentType,      // text, image, document, interactive, etc.
          direction,        // "0" = inbound, "1" = outbound
          uuid,             // unique message ID from Meta
          url,              // media URL (for images/documents)
          filename,         // file name (for documents)
          caption,          // caption (for media)
          customerName,     // sender name if available
          integratedNumber, // your WhatsApp business number
          requestId,        // MSG91 request ID
        } = payload;

        // Only process inbound messages (direction = "0" or 0)
        if (direction === "1" || direction === 1) {
          console.log("[MSG91 Webhook] Skipping outbound message (direction=1)");
          return res.json({ status: "received", note: "outbound message skipped" });
        }

        const messageId = uuid || requestId || `msg_${Date.now()}`;
        const senderPhone = customerNumber?.replace(/\D/g, '') || null;

        if (!senderPhone) {
          console.log("[MSG91 Webhook] No sender phone in payload");
          return res.json({ status: "received", note: "no sender phone" });
        }

        if (processedWebhookIds.has(messageId)) {
          console.log(`[MSG91 Webhook] Duplicate webhook for message ${messageId}, skipping entirely`);
          return res.json({ status: "received", note: "duplicate webhook skipped" });
        }
        processedWebhookIds.add(messageId);
        setTimeout(() => processedWebhookIds.delete(messageId), 5 * 60 * 1000);

        // Process based on content type
        if (contentType === "text" && text) {
          const webhookStartTime = Date.now();
          const { whatsappFlowService } = await import("./services/whatsappFlowService");
          const { whatsappAutoReplyService } = await import("./services/whatsappAutoReplyService");
          
          const pendingSession = await whatsappFlowService.getActiveSession(businessId, senderPhone);
          const pendingCollected = (pendingSession?.collectedData as Record<string, any>) || {};
          let flowResult;
          if (pendingCollected._pendingPdfUrl) {
            const activeFlow = await whatsappFlowService.getActiveFlow(businessId);
            const triggerKw = activeFlow?.triggerKeyword?.trim()?.toLowerCase();
            const normalizedText = text.trim().toLowerCase();
            if (triggerKw && normalizedText === triggerKw) {
              console.log("[MSG91 Webhook] Trigger keyword during PDF password flow, restarting journey");
              flowResult = await whatsappFlowService.processMessage(businessId, senderPhone, text, pendingSession);
            } else {
              console.log("[MSG91 Webhook] Session has pending PDF, treating text as password");
              flowResult = await whatsappFlowService.processPdfPassword(businessId, senderPhone, text);
            }
          } else {
            flowResult = await whatsappFlowService.processMessage(businessId, senderPhone, text, pendingSession);
          }
          
          console.log(`[MSG91 Webhook] [Timing] Flow processing: ${Date.now() - webhookStartTime}ms`);
          
          if (flowResult.handled) {
            // Flow handled this message — respond to MSG91 immediately, do storage in background
            console.log(`[MSG91 Webhook] [Timing] Total webhook (flow-handled): ${Date.now() - webhookStartTime}ms`);
            res.json({ status: "received" });
            
            // Background: store incoming message FIRST, then send outgoing response
            // This preserves correct chronological ordering in conversation history
            (async () => {
              try {
                const lead = await whatsappService.storeFlowMessage(
                  businessId,
                  messageId,
                  senderPhone,
                  text,
                  customerName,
                  flowResult.sessionId
                );
                if (lead) {
                  console.log(`[MSG91 Webhook] Flow message stored, lead: ${lead.id}`);
                }
                console.log(`[MSG91 Webhook] [Timing] Background message stored: ${Date.now() - webhookStartTime}ms`);
                
                // Send WhatsApp response AFTER incoming is stored
                if (flowResult.response && settings) {
                  const result = await whatsappAutoReplyService.sendFlowResponse(
                    settings,
                    senderPhone,
                    flowResult.response,
                    flowResult.sessionId
                  );
                  if (result.success) {
                    console.log("[MSG91 Webhook] Flow response sent successfully");
                  } else {
                    console.log("[MSG91 Webhook] Flow response failed:", result.error);
                  }
                }
                
                // Update lead with flow-collected data AFTER message is stored (so lead exists)
                if (flowResult.collectedData && Object.keys(flowResult.collectedData).length > 0) {
                  try {
                    const updatedLead = await whatsappService.updateLeadWithFlowData(
                      businessId,
                      senderPhone,
                      flowResult.collectedData,
                      flowResult.sessionId,
                      !!flowResult.flowCompleted
                    );
                    if (updatedLead) {
                      console.log(`[MSG91 Webhook] Lead updated with flow data (completed=${!!flowResult.flowCompleted}):`, updatedLead.id);
                    }
                  } catch (flowDataErr) {
                    console.error("[MSG91 Webhook] Failed to update lead with flow data:", flowDataErr);
                  }
                }
              } catch (err) {
                console.error("[MSG91 Webhook] Background flow processing error:", err);
              }
            })();
          } else if (flowResult.skipLeadCreation) {
            // User already completed flow — store message for conversation history only, no new lead
            await whatsappService.storeMessageOnly(
              businessId,
              messageId,
              senderPhone,
              text,
              customerName
            );
            console.log(`[MSG91 Webhook] Message stored (post-flow conversation, no lead created)`);
            console.log(`[MSG91 Webhook] [Timing] Total webhook (post-flow): ${Date.now() - webhookStartTime}ms`);
            res.json({ status: "received" });
          } else {
            // Non-flow message — use full AI extraction path (synchronous)
            const aiStartTime = Date.now();
            const lead = await whatsappService.processTextMessage(
              businessId,
              messageId,
              senderPhone,
              text,
              customerName,
              flowResult.sessionId
            );
            console.log(`[MSG91 Webhook] [Timing] AI extraction + message stored: ${Date.now() - aiStartTime}ms`);
            if (lead) {
              console.log("[MSG91 Webhook] Created lead from text:", lead.id);
            } else {
              console.log("[MSG91 Webhook] Text message processed, no lead created (didn't meet criteria)");
            }

            // Non-flow messages don't have auto-reply from flow, handled elsewhere
            console.log(`[MSG91 Webhook] [Timing] Total webhook (non-flow): ${Date.now() - webhookStartTime}ms`);
            res.json({ status: "received" });
          }
          
          // Non-critical background tasks (fire-and-forget)
          if (flowResult.handled && flowResult.collectedData?._bankStatementPassword && flowResult.collectedData?._collectedDocuments) {
            whatsappService.findLeadByFlowSession(businessId, flowResult.sessionId || pendingSession?.id || '').then(async (existingLead) => {
              if (existingLead) {
                const [freshLead] = await db
                  .select({ extractedData: whatsappLeads.extractedData })
                  .from(whatsappLeads)
                  .where(eq(whatsappLeads.id, existingLead.id))
                  .limit(1);
                const currentData = (freshLead?.extractedData as Record<string, any>) || {};
                currentData._documents = {
                  ...((currentData._documents as Record<string, any>) || {}),
                  ...flowResult.collectedData._collectedDocuments
                };
                currentData.bank_statement_password = flowResult.collectedData._bankStatementPassword;
                await db
                  .update(whatsappLeads)
                  .set({ extractedData: currentData })
                  .where(eq(whatsappLeads.id, existingLead.id));
                console.log("[MSG91 Webhook] Stored bank statement password and documents for lead:", existingLead.id);

                const docs = flowResult.collectedData._collectedDocuments;
                for (const docType of Object.keys(docs)) {
                  const doc = docs[docType];
                  const docLabel = doc.label || docType.replace(/_/g, ' ');
                  const docCapitalized = docLabel.charAt(0).toUpperCase() + docLabel.slice(1);
                  const allUrls: string[] = [];
                  const primaryUrl = doc.sourceMediaUrl || doc.fileUrl;
                  if (primaryUrl) allUrls.push(primaryUrl);
                  const additionalPhotos = doc.additionalPhotos || [];
                  for (const photo of additionalPhotos) {
                    const photoUrl = photo.sourceMediaUrl || photo.fileUrl;
                    if (photoUrl) allUrls.push(photoUrl);
                  }
                  const newlyTaggedIds: string[] = [];
                  for (const sourceUrl of allUrls) {
                    const tagged = await db
                      .update(whatsappLeadAttachments)
                      .set({ caption: docCapitalized, documentCategory: docType })
                      .where(and(
                        eq(whatsappLeadAttachments.leadId, existingLead.id),
                        sql`(${whatsappLeadAttachments.caption} IS NULL OR ${whatsappLeadAttachments.caption} = '')`,
                        sql`(${whatsappLeadAttachments.mediaUrl} = ${sourceUrl} OR ${whatsappLeadAttachments.filePath} = ${sourceUrl})`
                      ))
                      .returning({ id: whatsappLeadAttachments.id });
                    if (tagged.length > 0) {
                      newlyTaggedIds.push(...tagged.map(t => t.id));
                      console.log(`[MSG91 Webhook] Tagged attachment as: ${docCapitalized} (category: ${docType}, matched by URL)`);
                    }
                  }
                  if (newlyTaggedIds.length > 0) {
                    const deleted = await db
                      .delete(whatsappLeadAttachments)
                      .where(and(
                        eq(whatsappLeadAttachments.leadId, existingLead.id),
                        eq(whatsappLeadAttachments.documentCategory, docType),
                        sql`${whatsappLeadAttachments.id} NOT IN (${sql.join(newlyTaggedIds.map(id => sql`${id}`), sql`, `)})`
                      ))
                      .returning({ id: whatsappLeadAttachments.id });
                    if (deleted.length > 0) {
                      console.log(`[MSG91 Webhook] Removed ${deleted.length} duplicate ${docType} attachment(s) for lead ${existingLead.id}`);
                    }
                  }
                  if (allUrls.length === 0) {
                    const isPdf = docType.includes('bank') || docType.includes('statement');
                    if (isPdf) {
                      const tagged = await db
                        .update(whatsappLeadAttachments)
                        .set({ caption: docCapitalized, documentCategory: docType })
                        .where(and(
                          eq(whatsappLeadAttachments.leadId, existingLead.id),
                          sql`(${whatsappLeadAttachments.caption} IS NULL OR ${whatsappLeadAttachments.caption} = '')`,
                          sql`${whatsappLeadAttachments.fileName} ILIKE '%.pdf'`
                        ))
                        .returning({ id: whatsappLeadAttachments.id });
                      if (tagged.length > 0) {
                        console.log(`[MSG91 Webhook] Tagged ${tagged.length} PDF attachment(s) as: ${docCapitalized} (category: ${docType})`);
                      }
                    }
                  }
                }
              }
            }).catch(err => {
              console.error("[MSG91 Webhook] Failed to store documents:", err);
            });
          }

          if (flowResult.handled && flowResult.collectedData?._collectedDocuments && !flowResult.collectedData?._bankStatementPassword) {
            const updateLeadId = flowResult.collectedData?._updateExistingLeadId;
            const findLeadPromise = updateLeadId
              ? db.select().from(whatsappLeads).where(eq(whatsappLeads.id, updateLeadId)).limit(1).then(rows => rows[0] || null)
              : whatsappService.findLeadByFlowSession(businessId, flowResult.sessionId || pendingSession?.id || '');

            findLeadPromise.then(async (existingLead: any) => {
              if (existingLead) {
                await whatsappService.updateLeadDocuments(existingLead.id, flowResult.collectedData._collectedDocuments);
                await retagLeadAttachments(existingLead.id, flowResult.collectedData._collectedDocuments);
                if (updateLeadId) {
                  console.log(`[MSG91 Webhook] Updated existing lead ${existingLead.id} with new documents (update flow)`);
                }
              }
            }).catch((err: any) => {
              console.error("[MSG91 Webhook] Failed to sync collected documents to lead:", err);
            });
          }

          
          if (flowResult.shouldFallbackToAI && settings?.autoReplyEnabled === "true" && text) {
            whatsappAutoReplyService.generateAndSendReply(
              businessId,
              senderPhone,
              text,
              uuid
            ).then(result => {
              if (result.success) {
                console.log("[MSG91 Webhook] Auto-reply sent successfully");
              } else {
                console.log("[MSG91 Webhook] Auto-reply failed:", result.error);
              }
            }).catch(err => {
              console.error("[MSG91 Webhook] Auto-reply error:", err);
            });
          } else if (!flowResult.handled && settings?.autoReplyEnabled === "true" && text) {
            whatsappAutoReplyService.generateAndSendReply(
              businessId,
              senderPhone,
              text,
              uuid
            ).then(result => {
              if (result.success) {
                console.log("[MSG91 Webhook] Auto-reply sent successfully");
              } else {
                console.log("[MSG91 Webhook] Auto-reply failed:", result.error);
              }
            }).catch(err => {
              console.error("[MSG91 Webhook] Auto-reply error:", err);
            });
          }
          
          return;
        } else if ((contentType === "image" || contentType === "document" || contentType === "file") && url) {
          // Get the active flow session ID for this sender (for lead deduplication)
          const { whatsappFlowService } = await import("./services/whatsappFlowService");
          const activeSession = await whatsappFlowService.getActiveSession(businessId, senderPhone);
          const attachmentFlowSessionId = activeSession?.id;
          
          // Check if this is a file/image upload for document identification in an upload step
          // Also allow processing when no active session exists (returning user detection in processImageUpload)
          if ((contentType === "image" || contentType === "file" || contentType === "document")) {
            // Validate URL is from MSG91 domain for security (prevent SSRF)
            const urlObj = new URL(url);
            const allowedDomains = ["msg91.com", "cdn.msg91.com", "api.msg91.com", "msg91.io", "storage.googleapis.com", "phone91.com"];
            const isAllowedDomain = allowedDomains.some(domain => 
              urlObj.hostname === domain || urlObj.hostname.endsWith(`.${domain}`)
            );
            
            if (isAllowedDomain) {
              console.log("[MSG91 Webhook] Downloading image immediately to prevent URL expiry");
              let preDownloadedBuffer: Buffer | null = null;
              try {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 15000);
                const imgResponse = await fetch(url, { signal: controller.signal });
                clearTimeout(timeoutId);
                if (imgResponse.ok) {
                  const arrayBuffer = await imgResponse.arrayBuffer();
                  preDownloadedBuffer = Buffer.from(arrayBuffer);
                  console.log(`[MSG91 Webhook] Image pre-downloaded: ${preDownloadedBuffer.length} bytes`);
                } else {
                  console.log(`[MSG91 Webhook] Image pre-download failed: HTTP ${imgResponse.status}`);
                }
              } catch (dlErr: any) {
                console.error("[MSG91 Webhook] Image pre-download error:", dlErr.message);
              }

              console.log("[MSG91 Webhook] Checking if current step is upload step for document ID");
              const flowResult = await whatsappFlowService.processImageUpload(businessId, senderPhone, url, filename, preDownloadedBuffer || undefined);
              
              if (flowResult.handled) {
                console.log("[MSG91 Webhook] Document upload processed by flow service");

                const effectiveSessionId = flowResult.sessionId || activeSession?.id;
                const updateLeadId = flowResult.collectedData?._updateExistingLeadId;
                let lead: any = null;
                if (updateLeadId) {
                  const [existingLead] = await db.select().from(whatsappLeads).where(eq(whatsappLeads.id, updateLeadId)).limit(1);
                  lead = existingLead || null;
                }
                if (!lead && effectiveSessionId) {
                  lead = await whatsappService.findLeadByFlowSession(businessId, effectiveSessionId);
                }
                if (!lead && !updateLeadId) {
                  lead = await whatsappService.processTextMessage(
                    businessId,
                    messageId,
                    senderPhone,
                    caption || "[Document upload]",
                    customerName,
                    effectiveSessionId || undefined
                  );
                }
                
                if (url) {
                  const uploadMessage = await whatsappService.createMinimalLead(
                    businessId,
                    senderPhone,
                    caption || `📎 ${filename || "Document"}`,
                    effectiveSessionId,
                    'incoming'
                  );
                  console.log("[MSG91 Webhook] Stored incoming file upload as message:", uploadMessage.id);

                  if (flowResult.rejectedDuplicate) {
                    console.log("[MSG91 Webhook] Document was rejected as duplicate — skipping R2 upload and attachment creation");
                  } else {
                  let mediaType: "image" | "document" = "document";
                  if (contentType === "image" || (contentType === "file" && filename?.match(/\.(jpg|jpeg|png|gif|webp)$/i))) {
                    mediaType = "image";
                  }
                  const attachToLeadId = lead?.id || uploadMessage.id;
                  const r2Url = await whatsappService.downloadAndSaveMediaFromUrl(
                    attachToLeadId,
                    businessId,
                    url,
                    mediaType,
                    filename,
                    caption
                  );
                  
                  if (r2Url && attachToLeadId !== uploadMessage.id) {
                    const { whatsappLeadAttachments: wlaSchema } = await import("../shared/schema");
                    await db.insert(wlaSchema).values({
                      leadId: uploadMessage.id,
                      businessAccountId: businessId,
                      fileName: filename || `${mediaType}_${Date.now()}`,
                      fileType: mediaType === "image" ? "image" : "document",
                      mimeType: mediaType === "image" ? "image/jpeg" : "application/pdf",
                      filePath: r2Url,
                      mediaUrl: url,
                      caption: caption || null,
                    });
                    console.log("[MSG91 Webhook] Also linked attachment to conversation message:", uploadMessage.id);
                  }
                  
                  if (r2Url) {
                    try {
                      const freshSession = await whatsappFlowService.getActiveSession(businessId, senderPhone);
                      if (freshSession) {
                        const sessionData = (freshSession.collectedData as Record<string, any>) || {};
                        const docs = sessionData._collectedDocuments || {};
                        let updated = false;
                        let matchedDocLabel: string | null = null;
                        let matchedDocType: string | null = null;
                        for (const docType of Object.keys(docs)) {
                          const docObj = docs[docType];
                          if (!docObj) continue;
                          if (docObj.sourceMediaUrl === url) {
                            docObj.fileUrl = r2Url;
                            delete docObj.sourceMediaUrl;
                            matchedDocLabel = docObj.label || docType.replace(/_/g, ' ');
                            matchedDocType = docType;
                            updated = true;
                            break;
                          }
                          const additionalPhotos = docObj.additionalPhotos || [];
                          const matchedPhoto = additionalPhotos.find((p: any) => p.sourceMediaUrl === url);
                          if (matchedPhoto) {
                            matchedPhoto.fileUrl = r2Url;
                            delete matchedPhoto.sourceMediaUrl;
                            matchedDocLabel = docObj.label || docType.replace(/_/g, ' ');
                            matchedDocType = docType;
                            updated = true;
                            break;
                          }
                        }
                        if (!matchedDocLabel) {
                          for (const docType of Object.keys(docs)) {
                            const docObj = docs[docType];
                            if (!docObj) continue;
                            if (docObj.fileUrl === r2Url) {
                              matchedDocLabel = docObj.label || docType.replace(/_/g, ' ');
                              matchedDocType = docType;
                              break;
                            }
                            const additionalPhotos = docObj.additionalPhotos || [];
                            if (additionalPhotos.some((p: any) => p.fileUrl === r2Url)) {
                              matchedDocLabel = docObj.label || docType.replace(/_/g, ' ');
                              matchedDocType = docType;
                              break;
                            }
                          }
                        }
                        if (updated) {
                          sessionData._collectedDocuments = docs;
                          await whatsappFlowService.updateSessionData(freshSession.id, sessionData);
                        }
                        if (matchedDocLabel && matchedDocType) {
                          const { whatsappLeadAttachments } = await import("../shared/schema");
                          const { eq, and } = await import("drizzle-orm");
                          const taggedRows = await db.update(whatsappLeadAttachments)
                            .set({ caption: matchedDocLabel, documentCategory: matchedDocType })
                            .where(and(
                              eq(whatsappLeadAttachments.leadId, attachToLeadId),
                              eq(whatsappLeadAttachments.mediaUrl, url)
                            ))
                            .returning({ id: whatsappLeadAttachments.id });
                          console.log(`[MSG91 Webhook] Tagged attachment as: ${matchedDocLabel} (category: ${matchedDocType})`);
                          if (taggedRows.length > 0) {
                            const taggedIds = taggedRows.map(t => t.id);
                            const deletedDups = await db
                              .delete(whatsappLeadAttachments)
                              .where(and(
                                eq(whatsappLeadAttachments.leadId, attachToLeadId),
                                eq(whatsappLeadAttachments.documentCategory, matchedDocType),
                                sql`${whatsappLeadAttachments.id} NOT IN (${sql.join(taggedIds.map(id => sql`${id}`), sql`, `)})`
                              ))
                              .returning({ id: whatsappLeadAttachments.id });
                            if (deletedDups.length > 0) {
                              console.log(`[MSG91 Webhook] Removed ${deletedDups.length} duplicate ${matchedDocType} attachment(s) for lead ${attachToLeadId}`);
                            }
                          }
                        }
                      }
                    } catch (err) {
                      console.error("[MSG91 Webhook] Error updating doc fileUrl:", err);
                    }
                  }
                  }
                }
                
                if (lead) {
                  let docsToSync: any = null;
                  try {
                    const freshSession = await whatsappFlowService.getActiveSession(businessId, senderPhone);
                    if (freshSession) {
                      const sessionData = (freshSession.collectedData as Record<string, any>) || {};
                      docsToSync = sessionData._collectedDocuments;
                    }
                  } catch (err) {
                    console.error("[MSG91 Webhook] Error fetching session for doc sync:", err);
                  }
                  if (!docsToSync) {
                    docsToSync = flowResult.collectedData?._collectedDocuments;
                  }
                  if (docsToSync && Object.keys(docsToSync).length > 0) {
                    await whatsappService.updateLeadDocuments(lead.id, docsToSync);
                    await retagLeadAttachments(lead.id, docsToSync);
                  }
                }
                
                if (flowResult.response) {
                  const whatsappSettings = await whatsappService.getSettings(businessId);
                  if (whatsappSettings) {
                    const { whatsappAutoReplyService } = await import("./services/whatsappAutoReplyService");
                    whatsappAutoReplyService.sendFlowResponse(
                      whatsappSettings,
                      senderPhone,
                      flowResult.response,
                      activeSession.id
                    ).then(result => {
                      if (result.success) {
                        console.log("[MSG91 Webhook] Document upload flow response sent successfully");
                      } else {
                        console.error("[MSG91 Webhook] Failed to send document upload flow response:", result.error);
                      }
                    });
                  }
                } else {
                  console.log("[MSG91 Webhook] Batch upload: suppressing intermediate response, more uploads expected");
                }
                
                return res.status(200).json({ success: true, handled: true });
              }
            } else {
              console.log("[MSG91 Webhook] Skipping document ID - URL domain not allowed:", urlObj.hostname);
            }
          }
          
          // Check if caption contains a 10-digit mobile number for linking to existing lead
          let targetLead = null;
          let linkedToExisting = false;
          
          // First, if we have an active flow session, check for existing lead in that session
          if (attachmentFlowSessionId) {
            targetLead = await whatsappService.findLeadByFlowSession(businessId, attachmentFlowSessionId);
            if (targetLead) {
              linkedToExisting = true;
              console.log("[MSG91 Webhook] Found existing lead by flow session:", targetLead.id);
            }
          }
          
          // If no lead from flow session, extract 10-digit mobile number from caption
          if (!targetLead) {
            const phoneMatch = caption?.match(/\b(\d{10})\b/);
            
            if (phoneMatch) {
              const captionPhone = phoneMatch[1];
              console.log("[MSG91 Webhook] Found phone in caption:", captionPhone);
              
              // Try to find existing lead by customer phone
              targetLead = await whatsappService.findLeadByCustomerPhone(businessId, captionPhone);
              if (targetLead) {
                linkedToExisting = true;
                console.log("[MSG91 Webhook] Found existing lead by customer phone:", targetLead.id);
              }
            } else {
              // No phone in caption - attach to most recent lead from this sender
              console.log("[MSG91 Webhook] No phone in caption, looking for recent lead from sender");
              targetLead = await whatsappService.findMostRecentLeadBySender(businessId, senderPhone);
              if (targetLead) {
                linkedToExisting = true;
                console.log("[MSG91 Webhook] Attaching to most recent lead from sender:", targetLead.id);
              }
            }
          }
          
          // If no existing lead found, create new lead (with flow session ID for deduplication)
          if (!targetLead) {
            targetLead = await whatsappService.processTextMessage(
              businessId,
              messageId,
              senderPhone,
              caption || `[${contentType} attachment]`,
              customerName,
              attachmentFlowSessionId // Pass flow session ID for deduplication
            );
            
            // If processTextMessage returns null (lead qualification failed), 
            // create a minimal lead to ensure attachment is saved
            if (!targetLead) {
              console.log("[MSG91 Webhook] Creating minimal lead for attachment storage");
              targetLead = await whatsappService.createMinimalLead(
                businessId,
                senderPhone,
                caption || `[${contentType} attachment]`,
                attachmentFlowSessionId // Pass flow session ID for deduplication
              );
            }
          }

          if (targetLead) {
            // Download and save media if auth key available
            const whatsappSettings = await whatsappService.getSettings(businessId);
            if (whatsappSettings?.msg91AuthKey && url) {
              // Determine media type - treat "file" as appropriate type based on filename
              let mediaType: "image" | "document" = "document";
              if (contentType === "image" || (contentType === "file" && filename?.match(/\.(jpg|jpeg|png|gif|webp)$/i))) {
                mediaType = "image";
              }
              await whatsappService.downloadAndSaveMediaFromUrl(
                targetLead.id,
                businessId,
                url,
                mediaType,
                filename,
                caption
              );
            }
            if (linkedToExisting) {
              console.log("[MSG91 Webhook] Attached media to existing lead:", targetLead.id);
            } else {
              console.log("[MSG91 Webhook] Created lead for media:", targetLead.id);
            }
          }
        } else if (contentType === "interactive" || contentType === "button") {
          const webhookStartTime = Date.now();
          const interactiveText = text || caption || "";
          
          const { whatsappFlowService } = await import("./services/whatsappFlowService");
          const { whatsappAutoReplyService } = await import("./services/whatsappAutoReplyService");
          
          let flowSessionId: string | undefined;
          let flowResult: any = { handled: false };
          
          if (interactiveText) {
            const pendingSession = await whatsappFlowService.getActiveSession(businessId, senderPhone);
            const pendingCollected = (pendingSession?.collectedData as Record<string, any>) || {};
            if (pendingCollected._pendingPdfUrl) {
              console.log("[MSG91 Webhook] Interactive response during PDF password flow, routing to processPdfPassword:", interactiveText);
              flowResult = await whatsappFlowService.processPdfPassword(businessId, senderPhone, interactiveText);
            } else {
              console.log("[MSG91 Webhook] Processing interactive response through flow:", interactiveText);
              flowResult = await whatsappFlowService.processMessage(businessId, senderPhone, interactiveText, pendingSession);
            }
            flowSessionId = flowResult.sessionId;
          }
          
          console.log(`[MSG91 Webhook] [Timing] Interactive flow processing: ${Date.now() - webhookStartTime}ms`);
          
          // Store incoming message FIRST so it gets an earlier timestamp than the outgoing response
          const lead = await whatsappService.processTextMessage(
            businessId,
            messageId,
            senderPhone,
            interactiveText || "[Interactive message]",
            customerName,
            flowSessionId
          );
          if (lead) {
            console.log("[MSG91 Webhook] Created lead from interactive:", lead.id);
          } else {
            console.log("[MSG91 Webhook] Interactive message processed, no lead created");
          }
          
          if (flowSessionId) {
            console.log(`[MSG91 Webhook] Interactive message stored with flow session: ${flowSessionId}`);
          }

          console.log(`[MSG91 Webhook] [Timing] Interactive message stored: ${Date.now() - webhookStartTime}ms`);
          
          // Send outgoing response AFTER incoming is stored to preserve correct conversation order
          if (flowResult.handled && flowResult.response && settings) {
            console.log("[MSG91 Webhook] Flow handled interactive response, sending next step");
            whatsappAutoReplyService.sendFlowResponse(
              settings,
              senderPhone,
              flowResult.response,
              flowResult.sessionId
            ).then(result => {
              if (result.success) {
                console.log("[MSG91 Webhook] Flow response sent successfully");
              } else {
                console.log("[MSG91 Webhook] Flow response failed:", result.error);
              }
            }).catch(err => {
              console.error("[MSG91 Webhook] Flow response error:", err);
            });
          }

          // Respond to MSG91 immediately - remaining work is non-critical
          console.log(`[MSG91 Webhook] [Timing] Interactive total: ${Date.now() - webhookStartTime}ms`);
          res.json({ status: "received" });
          
          // Non-critical background tasks (fire-and-forget)
          if (flowResult.handled && flowResult.collectedData && Object.keys(flowResult.collectedData).length > 0) {
            const { whatsappService } = await import("./services/whatsappService");
            whatsappService.updateLeadWithFlowData(
              businessId,
              senderPhone,
              flowResult.collectedData,
              flowResult.sessionId,
              !!flowResult.flowCompleted
            ).then(updatedLead => {
              if (updatedLead) {
                console.log(`[MSG91 Webhook] Interactive lead updated with flow data (completed=${!!flowResult.flowCompleted}):`, updatedLead.id);
              }
            }).catch(err => {
              console.error("[MSG91 Webhook] Failed to update lead with flow data:", err);
            });
          }
          
          if (flowResult.shouldFallbackToAI && settings?.autoReplyEnabled === "true") {
            whatsappAutoReplyService.generateAndSendReply(
              businessId,
              senderPhone,
              interactiveText,
              uuid
            ).then(result => {
              if (result.success) {
                console.log("[MSG91 Webhook] Auto-reply sent successfully");
              } else {
                console.log("[MSG91 Webhook] Auto-reply failed:", result.error);
              }
            }).catch(err => {
              console.error("[MSG91 Webhook] Auto-reply error:", err);
            });
          }
          
          return;
        } else {
          // Unknown content type, still save it
          // Try to get flow session for this user if in an active flow
          const { whatsappFlowService } = await import("./services/whatsappFlowService");
          const flowResult = await whatsappFlowService.processMessage(businessId, senderPhone, text || caption || "");
          
          const lead = await whatsappService.processTextMessage(
            businessId,
            messageId,
            senderPhone,
            text || caption || `[${contentType || 'unknown'} message]`,
            customerName,
            flowResult.sessionId // Pass the flow session ID
          );
          if (lead) {
            console.log("[MSG91 Webhook] Created lead from unknown type:", lead.id, "contentType:", contentType);
          } else {
            console.log("[MSG91 Webhook] Unknown message processed, no lead created");
          }
        }

        return res.json({ status: "received" });
      }

      // OLD MSG91 format (legacy support)
      console.log("[MSG91 Webhook] Detected OLD format payload");
      
      if (payload.type === "message" && payload.payload) {
        const { id: messageId, source: senderPhone, type: messageType, text, image, document, timestamp } = payload.payload;

        if (messageType === "text" && text?.body) {
          const lead = await whatsappService.processTextMessage(
            businessId,
            messageId,
            senderPhone,
            text.body
          );
          if (lead) {
            console.log("[MSG91 Webhook] Created lead:", lead.id);
          } else {
            console.log("[MSG91 Webhook] Legacy text message processed, no lead created");
          }
        } else if (messageType === "image" && image) {
          const lead = await whatsappService.processTextMessage(
            businessId,
            messageId,
            senderPhone,
            image.caption || "[Image attachment]"
          );

          if (lead) {
            const whatsappSettings = await whatsappService.getSettings(businessId);
            if (whatsappSettings?.msg91AuthKey) {
              await whatsappService.downloadAndSaveMedia(
                lead.id,
                businessId,
                image.id,
                "image",
                image.mime_type,
                image.caption,
                undefined,
                whatsappSettings.msg91AuthKey
              );
            }
          }
        } else if (messageType === "document" && document) {
          const lead = await whatsappService.processTextMessage(
            businessId,
            messageId,
            senderPhone,
            document.caption || "[Document attachment]"
          );

          if (lead) {
            const whatsappSettings = await whatsappService.getSettings(businessId);
            if (whatsappSettings?.msg91AuthKey) {
              await whatsappService.downloadAndSaveMedia(
                lead.id,
                businessId,
                document.id,
                "document",
                document.mime_type,
                document.caption,
              document.filename,
              whatsappSettings.msg91AuthKey
            );
            }
          }
        }
      }

      // MSG91 requires a quick response
      res.status(200).json({ status: "received" });
    } catch (error: any) {
      console.error("[MSG91 Webhook] Error:", error);
      // Still return 200 to prevent retries
      res.status(200).json({ status: "error", message: error.message });
    }
  });

  // Get WhatsApp settings for a business
  app.get("/api/whatsapp/settings", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      // Feature gating: check if WhatsApp is enabled for this business
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { whatsappService } = await import("./services/whatsappService");
      let settings = await whatsappService.getSettings(businessAccountId);

      // Auto-generate webhook secret if not exists
      if (!settings) {
        const webhookSecret = whatsappService.generateWebhookSecret();
        settings = await whatsappService.saveSettings(businessAccountId, {
          msg91AuthKey: null,
          whatsappNumber: null,
          extractionFields: null,
          customPrompt: null,
          autoSyncToLeadsquared: "false",
          webhookSecret,
          leadCaptureEnabled: "true",
          requireName: "false",
          requirePhone: "false",
          requireEmail: "false",
          minFieldsRequired: 1,
        });
      } else if (!settings.webhookSecret) {
        const webhookSecret = whatsappService.generateWebhookSecret();
        settings = await whatsappService.saveSettings(businessAccountId, {
          msg91AuthKey: settings.msg91AuthKey,
          whatsappNumber: settings.whatsappNumber,
          extractionFields: settings.extractionFields,
          customPrompt: settings.customPrompt,
          autoSyncToLeadsquared: settings.autoSyncToLeadsquared,
          webhookSecret,
          leadCaptureEnabled: settings.leadCaptureEnabled || "true",
          requireName: settings.requireName || "false",
          requirePhone: settings.requirePhone || "false",
          requireEmail: settings.requireEmail || "false",
          minFieldsRequired: settings.minFieldsRequired ?? 1,
        });
      }

      // Generate webhook URL - use dev domain in development, prod domain in production
      const baseUrl = process.env.NODE_ENV === 'production' 
        ? 'https://portal.aichroney.com'
        : (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000');
      const webhookUrl = `${baseUrl}/api/webhook/msg91/${businessAccountId}`;

      // Convert string booleans to actual booleans for frontend
      const formattedSettings = {
        ...settings,
        autoSyncToLeadsquared: settings.autoSyncToLeadsquared === "true",
        leadCaptureEnabled: settings.leadCaptureEnabled !== "false",
        requireName: settings.requireName === "true",
        requirePhone: settings.requirePhone === "true",
        requireEmail: settings.requireEmail === "true",
        minFieldsRequired: settings.minFieldsRequired ?? 1,
        autoReplyEnabled: settings.autoReplyEnabled === "true",
        msg91IntegratedNumberId: settings.msg91IntegratedNumberId || "",
        newApplicationCooldownDays: settings.newApplicationCooldownDays ?? 7,
        phoneNumberLength: settings.phoneNumberLength ?? 10,
        updateLeadEnabled: settings.updateLeadEnabled !== "false",
      };

      res.json({
        settings: formattedSettings,
        webhookUrl,
      });
    } catch (error: any) {
      console.error("Error fetching WhatsApp settings:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Update WhatsApp settings
  app.put("/api/whatsapp/settings", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      // Feature gating: check if WhatsApp is enabled for this business
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { whatsappService } = await import("./services/whatsappService");
      
      let existingSettings = await whatsappService.getSettings(businessAccountId);
      const webhookSecret = existingSettings?.webhookSecret || whatsappService.generateWebhookSecret();

      const body = req.body;
      const updateData: Record<string, any> = { webhookSecret };

      if (body.msg91AuthKey !== undefined) updateData.msg91AuthKey = body.msg91AuthKey;
      if (body.whatsappNumber !== undefined) updateData.whatsappNumber = body.whatsappNumber;
      if (body.extractionFields !== undefined) updateData.extractionFields = body.extractionFields;
      if (body.customPrompt !== undefined) updateData.customPrompt = body.customPrompt;
      if (body.autoSyncToLeadsquared !== undefined) updateData.autoSyncToLeadsquared = body.autoSyncToLeadsquared ? "true" : "false";
      if (body.leadCaptureEnabled !== undefined) updateData.leadCaptureEnabled = body.leadCaptureEnabled === false ? "false" : "true";
      if (body.requireName !== undefined) updateData.requireName = body.requireName ? "true" : "false";
      if (body.requirePhone !== undefined) updateData.requirePhone = body.requirePhone ? "true" : "false";
      if (body.requireEmail !== undefined) updateData.requireEmail = body.requireEmail ? "true" : "false";
      if (body.minFieldsRequired !== undefined) updateData.minFieldsRequired = Math.max(0, Math.min(6, parseInt(body.minFieldsRequired) || 1));
      if (body.autoReplyEnabled !== undefined) updateData.autoReplyEnabled = body.autoReplyEnabled ? "true" : "false";
      if (body.msg91IntegratedNumberId !== undefined) updateData.msg91IntegratedNumberId = body.msg91IntegratedNumberId || null;
      if (body.newApplicationCooldownDays !== undefined) updateData.newApplicationCooldownDays = Math.max(0, parseInt(body.newApplicationCooldownDays) || 7);
      if (body.phoneNumberLength !== undefined) updateData.phoneNumberLength = Math.max(1, Math.min(20, parseInt(body.phoneNumberLength) || 10));
      if (body.updateLeadEnabled !== undefined) updateData.updateLeadEnabled = body.updateLeadEnabled === false ? "false" : "true";

      const settings = await whatsappService.saveSettings(businessAccountId, updateData);

      res.json(settings);
    } catch (error: any) {
      console.error("Error updating WhatsApp settings:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Test MSG91 connection
  app.post("/api/whatsapp/test-connection", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { whatsappService } = await import("./services/whatsappService");
      const settings = await whatsappService.getSettings(businessAccountId);
      
      if (!settings?.msg91AuthKey) {
        return res.json({ success: false, message: "No MSG91 Auth Key configured. Please save your settings first." });
      }

      const result = await whatsappService.testConnection(settings.msg91AuthKey);
      res.json(result);
    } catch (error: any) {
      console.error("Error testing MSG91 connection:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  });

  // Get WhatsApp insights/stats for dashboard
  app.get("/api/whatsapp/insights", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { period } = req.query;
      const now = new Date();
      let startDate: Date | null = null;
      let endDate: Date | null = null;

      if (period === 'today') {
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (period === 'yesterday') {
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (period === '7d') {
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      } else if (period === '30d') {
        startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      } else if (period === '90d') {
        startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
      }

      const dateFilter = startDate
        ? (endDate
          ? sql`AND created_at >= ${startDate} AND created_at < ${endDate}`
          : sql`AND created_at >= ${startDate}`)
        : sql``;

      const dateFilterReceived = startDate
        ? (endDate
          ? sql`AND received_at >= ${startDate} AND received_at < ${endDate}`
          : sql`AND received_at >= ${startDate}`)
        : sql``;

      // Total flow sessions
      const sessionsRows = await db.execute(sql`
        SELECT 
          COUNT(*) as total,
          COUNT(*) FILTER (WHERE status = 'completed') as completed,
          COUNT(*) FILTER (WHERE status = 'active') as active,
          COUNT(*) FILTER (WHERE status = 'expired' OR status = 'abandoned') as dropped
        FROM whatsapp_flow_sessions
        WHERE business_account_id = ${businessAccountId} ${dateFilter}
      `);
      const sessionsResult: any = sessionsRows.rows?.[0] || sessionsRows[0] || {};

      // Total qualified leads (non message_only)
      const leadsRows = await db.execute(sql`
        SELECT 
          COUNT(*) FILTER (WHERE status != 'message_only' AND direction = 'incoming') as qualified_leads,
          COUNT(*) FILTER (WHERE direction = 'incoming') as total_incoming,
          COUNT(*) FILTER (WHERE direction = 'outgoing') as total_outgoing,
          COUNT(DISTINCT sender_phone) FILTER (WHERE direction = 'incoming') as unique_senders
        FROM whatsapp_leads
        WHERE business_account_id = ${businessAccountId} ${dateFilterReceived}
      `);
      const leadsResult: any = leadsRows.rows?.[0] || leadsRows[0] || {};

      // Total attachments/documents uploaded
      const docsRows = await db.execute(sql`
        SELECT COUNT(*) as total_docs
        FROM whatsapp_lead_attachments a
        JOIN whatsapp_leads l ON a.lead_id = l.id
        WHERE l.business_account_id = ${businessAccountId}
        ${startDate ? sql`AND a.created_at >= ${startDate}` : sql``}
        ${endDate ? sql`AND a.created_at < ${endDate}` : sql``}
      `);
      const docsResult: any = docsRows.rows?.[0] || docsRows[0] || {};

      // Daily breakdown for chart
      const chartDays = period === 'today' ? 1 : period === 'yesterday' ? 1 : period === '7d' ? 7 : period === '90d' ? 90 : 30;
      const chartStart = period === 'today' ? startDate! : period === 'yesterday' ? startDate! : new Date(now.getTime() - chartDays * 24 * 60 * 60 * 1000);
      const chartEnd = endDate;
      
      const dailySessionsRows = await db.execute(sql`
        SELECT 
          DATE(created_at) as date,
          COUNT(*) as sessions,
          COUNT(*) FILTER (WHERE status = 'completed') as completed
        FROM whatsapp_flow_sessions
        WHERE business_account_id = ${businessAccountId}
          AND created_at >= ${chartStart}
          ${chartEnd ? sql`AND created_at < ${chartEnd}` : sql``}
        GROUP BY DATE(created_at)
        ORDER BY date
      `);
      const dailySessions: any[] = dailySessionsRows.rows || dailySessionsRows;

      const dailyLeadsRows = await db.execute(sql`
        SELECT 
          DATE(received_at) as date,
          COUNT(*) FILTER (WHERE status != 'message_only' AND direction = 'incoming') as leads
        FROM whatsapp_leads
        WHERE business_account_id = ${businessAccountId}
          AND received_at >= ${chartStart}
          ${chartEnd ? sql`AND received_at < ${chartEnd}` : sql``}
        GROUP BY DATE(received_at)
        ORDER BY date
      `);
      const dailyLeads: any[] = dailyLeadsRows.rows || dailyLeadsRows;

      // Top document types
      const docTypesRows = await db.execute(sql`
        SELECT 
          COALESCE(a.document_category, 'other') as doc_type,
          COUNT(*) as count
        FROM whatsapp_lead_attachments a
        JOIN whatsapp_leads l ON a.lead_id = l.id
        WHERE l.business_account_id = ${businessAccountId}
        ${startDate ? sql`AND a.created_at >= ${startDate}` : sql``}
        ${endDate ? sql`AND a.created_at < ${endDate}` : sql``}
        GROUP BY COALESCE(a.document_category, 'other')
        ORDER BY count DESC
      `);
      const docTypes: any[] = docTypesRows.rows || docTypesRows;

      const totalSessions = Number(sessionsResult?.total || 0);
      const completedSessions = Number(sessionsResult?.completed || 0);
      const completionRate = totalSessions > 0 ? Math.round((completedSessions / totalSessions) * 100) : 0;

      res.json({
        sessions: {
          total: totalSessions,
          completed: completedSessions,
          active: Number(sessionsResult?.active || 0),
          dropped: Number(sessionsResult?.dropped || 0),
          completionRate,
        },
        leads: {
          qualified: Number(leadsResult?.qualified_leads || 0),
          totalIncoming: Number(leadsResult?.total_incoming || 0),
          totalOutgoing: Number(leadsResult?.total_outgoing || 0),
          uniqueSenders: Number(leadsResult?.unique_senders || 0),
        },
        documents: {
          total: Number(docsResult?.total_docs || 0),
          byType: docTypes.map((d: any) => ({
            type: d.doc_type,
            count: Number(d.count),
          })),
        },
        daily: {
          sessions: dailySessions.map((d: any) => ({
            date: d.date,
            sessions: Number(d.sessions),
            completed: Number(d.completed),
          })),
          leads: dailyLeads.map((d: any) => ({
            date: d.date,
            leads: Number(d.leads),
          })),
        },
      });
    } catch (error: any) {
      console.error("Error fetching WhatsApp insights:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Get WhatsApp leads
  app.get("/api/whatsapp/leads", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      // Feature gating: check if WhatsApp is enabled for this business
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { limit, offset, status, search } = req.query;

      const { whatsappService } = await import("./services/whatsappService");
      const result = await whatsappService.getLeads(businessAccountId, {
        limit: limit ? parseInt(limit as string) : 20,
        offset: offset ? parseInt(offset as string) : 0,
        status: status as string | undefined,
        search: search as string | undefined,
      });

      res.json(result);
    } catch (error: any) {
      console.error("Error fetching WhatsApp leads:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Get single WhatsApp lead with attachments
  app.get("/api/whatsapp/leads/:leadId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      // Feature gating: check if WhatsApp is enabled for this business
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { leadId } = req.params;

      const { whatsappService } = await import("./services/whatsappService");
      const lead = await whatsappService.getLeadById(leadId, businessAccountId);

      if (!lead) {
        return res.status(404).json({ error: "Lead not found" });
      }

      const attachments = await whatsappService.getLeadAttachments(leadId);

      res.json({ lead, attachments });
    } catch (error: any) {
      console.error("Error fetching WhatsApp lead:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Delete WhatsApp lead
  app.delete("/api/whatsapp/leads/:leadId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      // Feature gating: check if WhatsApp is enabled for this business
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { leadId } = req.params;

      const { whatsappService } = await import("./services/whatsappService");
      
      // Verify lead belongs to this business account
      const lead = await whatsappService.getLeadById(leadId, businessAccountId);
      if (!lead) {
        return res.status(404).json({ error: "Lead not found" });
      }

      await whatsappService.deleteLead(leadId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting WhatsApp lead:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Update WhatsApp lead status
  app.patch("/api/whatsapp/leads/:leadId/status", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      // Feature gating: check if WhatsApp is enabled for this business
      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { leadId } = req.params;
      const { status } = req.body;

      if (!["new", "processing", "completed", "rejected"].includes(status)) {
        return res.status(400).json({ error: "Invalid status" });
      }

      const { whatsappService } = await import("./services/whatsappService");
      
      // Verify lead belongs to this business
      const existingLead = await whatsappService.getLeadById(leadId, businessAccountId);
      if (!existingLead) {
        return res.status(404).json({ error: "Lead not found" });
      }

      const lead = await whatsappService.updateLeadStatus(leadId, status);
      res.json(lead);
    } catch (error: any) {
      console.error("Error updating WhatsApp lead status:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/whatsapp/conversations", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { limit, offset } = req.query;

      const { whatsappService } = await import("./services/whatsappService");
      const result = await whatsappService.getConversations(businessAccountId, {
        limit: limit ? parseInt(limit as string) : 20,
        offset: offset ? parseInt(offset as string) : 0,
      });

      res.json(result);
    } catch (error: any) {
      console.error("Error fetching WhatsApp conversations:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/whatsapp/conversations/:senderPhone", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { senderPhone } = req.params;
      const { sessionStart, sessionEnd, flowSessionId, limit, before } = req.query;

      const { whatsappService } = await import("./services/whatsappService");
      const result = await whatsappService.getConversationMessages(
        businessAccountId, 
        decodeURIComponent(senderPhone),
        sessionStart as string | undefined,
        sessionEnd as string | undefined,
        flowSessionId as string | undefined,
        limit ? (Number.isFinite(parseInt(limit as string)) ? parseInt(limit as string) : undefined) : undefined,
        before as string | undefined
      );

      res.json(result);
    } catch (error: any) {
      console.error("Error fetching WhatsApp conversation messages:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/whatsapp/conversations/:senderPhone", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const businessAccount = await storage.getBusinessAccount(businessAccountId);
      if (!businessAccount || businessAccount.whatsappEnabled !== "true") {
        return res.status(403).json({ error: "WhatsApp is not enabled for this business account" });
      }

      const { senderPhone } = req.params;
      const { sessionStart, sessionEnd } = req.query;
      const { whatsappService } = await import("./services/whatsappService");
      const deleted = await whatsappService.deleteConversation(
        businessAccountId, 
        decodeURIComponent(senderPhone),
        sessionStart as string | undefined,
        sessionEnd as string | undefined
      );

      res.json({ success: true, deletedCount: deleted });
    } catch (error: any) {
      console.error("Error deleting WhatsApp conversation:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // WhatsApp Lead Fields API - Configurable fields for lead capture
  app.get("/api/whatsapp/lead-fields", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { whatsappService } = await import("./services/whatsappService");
      const fields = await whatsappService.getLeadFields(businessAccountId);
      res.json({ fields });
    } catch (error: any) {
      console.error("Error fetching WhatsApp lead fields:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/whatsapp/lead-fields", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { fieldKey, fieldLabel, fieldType, isRequired, isEnabled } = req.body;
      if (!fieldKey || !fieldLabel) {
        return res.status(400).json({ error: "Field key and label are required" });
      }

      const { whatsappService } = await import("./services/whatsappService");
      const field = await whatsappService.createLeadField(businessAccountId, {
        fieldKey,
        fieldLabel,
        fieldType: fieldType || "text",
        isRequired: isRequired || false,
        isEnabled: isEnabled !== false,
      });
      res.json({ field });
    } catch (error: any) {
      console.error("Error creating WhatsApp lead field:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/whatsapp/lead-fields/:fieldId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { fieldId } = req.params;
      const { fieldLabel, fieldType, isRequired, isEnabled } = req.body;

      const { whatsappService } = await import("./services/whatsappService");
      const field = await whatsappService.updateLeadField(businessAccountId, fieldId, {
        fieldLabel,
        fieldType,
        isRequired,
        isEnabled,
      });
      res.json({ field });
    } catch (error: any) {
      console.error("Error updating WhatsApp lead field:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/whatsapp/lead-fields/:fieldId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { fieldId } = req.params;

      const { whatsappService } = await import("./services/whatsappService");
      await whatsappService.deleteLeadField(businessAccountId, fieldId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting WhatsApp lead field:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // WhatsApp Flows API
  app.get("/api/whatsapp/flows", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      const flows = await whatsappFlowService.getAllFlows(businessAccountId);
      res.json({ flows });
    } catch (error: any) {
      console.error("Error fetching WhatsApp flows:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/whatsapp/flows", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { name, description, completionMessage } = req.body;
      if (!name) {
        return res.status(400).json({ error: "Flow name is required" });
      }

      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      const flow = await whatsappFlowService.createFlow(businessAccountId, name, description, completionMessage);
      res.json({ flow });
    } catch (error: any) {
      console.error("Error creating WhatsApp flow:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/whatsapp/flows/:flowId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      const steps = await whatsappFlowService.getFlowSteps(flowId);
      res.json({ steps });
    } catch (error: any) {
      console.error("Error fetching WhatsApp flow steps:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/whatsapp/flows/:flowId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const updates = req.body;

      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      const flow = await whatsappFlowService.updateFlow(flowId, updates);
      res.json({ flow });
    } catch (error: any) {
      console.error("Error updating WhatsApp flow:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/whatsapp/flows/:flowId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      await whatsappFlowService.deleteFlow(flowId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting WhatsApp flow:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/whatsapp/flows/:flowId/steps", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const stepData = req.body;

      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      const step = await whatsappFlowService.createStep(flowId, stepData);
      res.json({ step });
    } catch (error: any) {
      console.error("Error creating WhatsApp flow step:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/whatsapp/flows/:flowId/steps/:stepId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { stepId } = req.params;
      const updates = req.body;

      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      const step = await whatsappFlowService.updateStep(stepId, updates);
      res.json({ step });
    } catch (error: any) {
      console.error("Error updating WhatsApp flow step:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/whatsapp/flows/:flowId/steps/:stepId/toggle-pause", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId, stepId } = req.params;
      const [step] = await db
        .select({ paused: whatsappFlowSteps.paused })
        .from(whatsappFlowSteps)
        .where(and(eq(whatsappFlowSteps.id, stepId), eq(whatsappFlowSteps.flowId, flowId)))
        .limit(1);

      if (!step) {
        return res.status(404).json({ error: "Step not found" });
      }

      const [updated] = await db
        .update(whatsappFlowSteps)
        .set({ paused: !step.paused })
        .where(and(eq(whatsappFlowSteps.id, stepId), eq(whatsappFlowSteps.flowId, flowId)))
        .returning();

      res.json({ step: updated });
    } catch (error: any) {
      console.error("Error toggling step pause:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/whatsapp/flows/:flowId/steps/:stepId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { stepId } = req.params;
      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      await whatsappFlowService.deleteStep(stepId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting WhatsApp flow step:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/whatsapp/flows/:flowId/steps/reorder", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const { stepIds } = req.body;

      if (!stepIds || !Array.isArray(stepIds)) {
        return res.status(400).json({ error: "stepIds array is required" });
      }

      const { whatsappFlowService } = await import("./services/whatsappFlowService");
      await whatsappFlowService.reorderSteps(flowId, stepIds);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error reordering WhatsApp flow steps:", error);
      res.status(500).json({ error: error.message });
    }
  });

  const httpServer = createServer(app);

  const wss = new WebSocketServer({ noServer: true });

  // Helper function to extract session cookie from cookie header
  function extractSessionCookie(cookieHeader?: string): string | null {
    if (!cookieHeader) return null;
    
    const cookies = cookieHeader.split(';').map(c => c.trim());
    for (const cookie of cookies) {
      const [name, value] = cookie.split('=');
      if (name === 'session') {
        return value;
      }
    }
    return null;
  }

  // ==================== INSTAGRAM AI AGENT ROUTES ====================

  // Instagram Webhook - GET for Meta verification challenge
  app.get("/api/instagram/webhook", async (req, res) => {
    try {
      const mode = req.query["hub.mode"];
      const token = req.query["hub.verify_token"];
      const challenge = req.query["hub.challenge"];

      if (mode === "subscribe" && token && challenge) {
        const { instagramService } = await import("./services/instagramService");
        const settings = await instagramService.findSettingsByVerifyToken(token as string);
        
        if (settings) {
          console.log("[Instagram Webhook] Verification successful");
          return res.status(200).send(challenge);
        }
        
        console.warn("[Instagram Webhook] Verify token mismatch");
        return res.sendStatus(403);
      }

      return res.sendStatus(400);
    } catch (error: any) {
      console.error("[Instagram Webhook] Verification error:", error);
      return res.sendStatus(500);
    }
  });

  // Instagram Webhook - POST for incoming DMs
  app.post("/api/instagram/webhook", async (req, res) => {
    res.status(200).send("EVENT_RECEIVED");

    try {
      const body = req.body;
      if (body.object !== "instagram") return;

      const { instagramService } = await import("./services/instagramService");
      const { instagramAutoReplyService } = await import("./services/instagramAutoReplyService");
      const crypto = await import("crypto");

      for (const entry of body.entry || []) {
        for (const event of entry.messaging || []) {
          if (!event.message || !event.sender?.id) continue;
          if (event.message.is_echo) continue;

          const senderId = event.sender.id;
          const recipientId = event.recipient?.id;
          const messageText = event.message?.text || "";
          const igMessageId = event.message?.mid;

          console.log(`[Instagram Webhook] Incoming DM from ${senderId}: ${messageText.substring(0, 50)}...`);

          const businessData = recipientId 
            ? await instagramService.findBusinessByIgAccountId(recipientId)
            : null;

          if (!businessData) {
            console.warn(`[Instagram Webhook] No business found for IG account: ${recipientId}`);
            continue;
          }

          const { businessAccountId, settings } = businessData;

          if (settings.appSecret) {
            const signature = req.headers["x-hub-signature-256"] as string;
            if (!signature) {
              console.warn("[Instagram Webhook] Missing signature header - skipping");
              continue;
            }
            const rawBody = (req as any).rawBody;
            if (rawBody) {
              const decryptedAppSecret = instagramService.getDecryptedAppSecret(settings);
              if (decryptedAppSecret) {
                const expectedHash = crypto
                  .createHmac("sha256", decryptedAppSecret)
                  .update(rawBody)
                  .digest("hex");
                if (signature !== `sha256=${expectedHash}`) {
                  console.warn("[Instagram Webhook] Signature mismatch - skipping");
                  continue;
                }
              }
            }
          }

          if (igMessageId) {
            const existing = await instagramService.findMessageByIgId(igMessageId);
            if (existing) {
              console.log(`[Instagram Webhook] Duplicate message ${igMessageId} - skipping`);
              continue;
            }
          }

          let senderUsername: string | undefined;
          try {
            const decryptedToken = instagramService.getDecryptedAccessToken(settings);
            if (decryptedToken) {
              const profile = await instagramService.getUserProfile(decryptedToken, senderId);
              senderUsername = profile?.username;
            }
          } catch {}

          await instagramService.storeMessage(
            businessAccountId,
            senderId,
            messageText,
            "incoming",
            {
              senderUsername: senderUsername || undefined,
              igMessageId: igMessageId || undefined,
              messageType: event.message?.attachments ? "image" : "text",
              mediaUrl: event.message?.attachments?.[0]?.payload?.url || undefined,
            }
          );

          if (messageText) {
            const businessAccount = await db.query.businessAccounts.findFirst({
              where: eq(businessAccounts.id, businessAccountId)
            });
            
            if (businessAccount && businessAccount.instagramEnabled === "true") {
              const { instagramFlowService } = await import("./services/instagramFlowService");
              
              try {
                const flowResult = await instagramFlowService.processMessage(businessAccountId, senderId, messageText);
                
                if (flowResult.handled && flowResult.response) {
                  if (flowResult.response.type === "buttons" && flowResult.response.buttons && flowResult.response.buttons.length > 0) {
                    const quickReplies = flowResult.response.buttons.map(b => ({
                      content_type: "text" as const,
                      title: b.title,
                      payload: b.id,
                    }));
                    const sendResult = await instagramService.sendQuickReply(settings, senderId, flowResult.response.text, quickReplies);
                    if (sendResult.success) {
                      await instagramService.storeMessage(businessAccountId, senderId, flowResult.response.text, "outgoing", { messageType: "text" });
                    }
                  } else {
                    const sendResult = await instagramService.sendMessage(settings, senderId, flowResult.response.text);
                    if (sendResult.success) {
                      await instagramService.storeMessage(businessAccountId, senderId, flowResult.response.text, "outgoing", { messageType: "text" });
                    }
                  }

                  if (flowResult.flowCompleted && flowResult.collectedData && Object.keys(flowResult.collectedData).length > 0) {
                    try {
                      if (settings.leadCaptureEnabled === "true") {
                        await instagramService.createInstagramLead(businessAccountId, {
                          senderId,
                          senderUsername: senderUsername || undefined,
                          flowSessionId: flowResult.sessionId || undefined,
                          extractedData: flowResult.collectedData,
                        });
                        console.log(`[Instagram Webhook] Lead created from flow completion for sender ${senderId}`);
                      }
                    } catch (leadError) {
                      console.error("[Instagram Webhook] Error creating lead from flow:", leadError);
                    }
                  }
                } else if (flowResult.shouldFallbackToAI && settings.autoReplyEnabled === "true") {
                  instagramAutoReplyService.generateAndSendReply(
                    businessAccountId,
                    senderId,
                    messageText
                  ).catch(err => console.error("[Instagram Webhook] Auto-reply error:", err));
                } else if (!flowResult.handled && settings.autoReplyEnabled === "true") {
                  instagramAutoReplyService.generateAndSendReply(
                    businessAccountId,
                    senderId,
                    messageText
                  ).catch(err => console.error("[Instagram Webhook] Auto-reply error:", err));
                }
              } catch (flowError) {
                console.error("[Instagram Webhook] Flow processing error:", flowError);
                if (settings.autoReplyEnabled === "true") {
                  instagramAutoReplyService.generateAndSendReply(
                    businessAccountId,
                    senderId,
                    messageText
                  ).catch(err => console.error("[Instagram Webhook] Auto-reply error:", err));
                }
              }
            }
          }
        }
      }
    } catch (error: any) {
      console.error("[Instagram Webhook] Processing error:", error);
    }
  });

  // Instagram Settings - GET
  app.get("/api/instagram/settings", requireAuth, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No business account" });

      const businessAccount = await db.query.businessAccounts.findFirst({
        where: eq(businessAccounts.id, businessAccountId)
      });
      if (!businessAccount || businessAccount.instagramEnabled !== "true") {
        return res.status(403).json({ error: "Instagram AI Agent not enabled for this account" });
      }

      const { instagramService } = await import("./services/instagramService");
      let settings = await instagramService.getSettings(businessAccountId);
      
      if (!settings) {
        settings = await instagramService.createSettings(businessAccountId);
      }

      const baseUrl = process.env.NODE_ENV === 'production' 
        ? 'https://portal.aichroney.com'
        : (process.env.REPLIT_DEV_DOMAIN ? `https://${process.env.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000');
      const webhookUrl = `${baseUrl}/api/instagram/webhook`;

      res.json({
        ...settings,
        igAccessToken: settings.igAccessToken ? "••••••••" : null,
        appSecret: settings.appSecret ? "••••••••" : null,
        webhookUrl,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Settings - PUT
  app.put("/api/instagram/settings", requireAuth, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No business account" });

      const businessAccount = await db.query.businessAccounts.findFirst({
        where: eq(businessAccounts.id, businessAccountId)
      });
      if (!businessAccount || businessAccount.instagramEnabled !== "true") {
        return res.status(403).json({ error: "Instagram AI Agent not enabled for this account" });
      }

      const { instagramService } = await import("./services/instagramService");
      const settings = await instagramService.saveSettings(businessAccountId, req.body);

      res.json({
        ...settings,
        igAccessToken: settings.igAccessToken ? "••••••••" : null,
        appSecret: settings.appSecret ? "••••••••" : null,
      });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Settings - Test connection
  app.post("/api/instagram/test-connection", requireAuth, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No business account" });

      const { instagramService } = await import("./services/instagramService");
      const settings = await instagramService.getSettings(businessAccountId);
      
      if (!settings?.igAccessToken) {
        return res.status(400).json({ error: "Instagram Access Token not configured" });
      }

      if (!settings.igAccountId) {
        return res.status(400).json({ error: "Instagram Account ID not configured" });
      }

      const decryptedToken = instagramService.getDecryptedAccessToken(settings);
      if (!decryptedToken) {
        return res.status(400).json({ error: "Failed to decrypt access token. Try re-saving your token." });
      }

      const profile = await instagramService.getUserProfile(decryptedToken, settings.igAccountId);
      if (profile) {
        res.json({ success: true, profile });
      } else {
        res.status(400).json({ error: "Failed to connect. Check your access token." });
      }
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Conversations - List
  app.get("/api/instagram/conversations", requireAuth, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No business account" });

      const { instagramService } = await import("./services/instagramService");
      const result = await instagramService.getConversations(businessAccountId);
      const conversations = result.conversations.map((c: any) => ({
        senderId: c.sender_id,
        senderUsername: c.sender_username,
        messageCount: Number(c.message_count),
        lastMessageAt: c.last_message_at,
        lastMessageText: c.last_message || "",
      }));
      res.json(conversations);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Conversations - Get by senderId
  app.get("/api/instagram/conversations/:senderId", requireAuth, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No business account" });

      const { senderId } = req.params;
      const { instagramService } = await import("./services/instagramService");
      const result = await instagramService.getConversationBySenderId(businessAccountId, senderId);
      res.json(result.messages);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Conversations - Delete by senderId
  app.delete("/api/instagram/conversations/:senderId", requireAuth, async (req, res) => {
    try {
      const businessAccountId = req.user!.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No business account" });

      const { senderId } = req.params;
      const { instagramService } = await import("./services/instagramService");
      const { instagramFlowService } = await import("./services/instagramFlowService");
      await instagramService.deleteConversation(businessAccountId, senderId);
      await instagramFlowService.expireSessionsBySender(businessAccountId, senderId);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Insights
  app.get("/api/instagram/insights", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { period } = req.query;
      const now = new Date();
      let startDate: Date | null = null;
      let endDate: Date | null = null;

      if (period === 'today') {
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (period === 'yesterday') {
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      } else if (period === '7d') {
        startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      } else if (period === '30d') {
        startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      } else if (period === '90d') {
        startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
      }

      const dateFilter = startDate
        ? (endDate
          ? sql`AND created_at >= ${startDate} AND created_at < ${endDate}`
          : sql`AND created_at >= ${startDate}`)
        : sql``;

      const dateFilterReceived = startDate
        ? (endDate
          ? sql`AND received_at >= ${startDate} AND received_at < ${endDate}`
          : sql`AND received_at >= ${startDate}`)
        : sql``;

      const sessionsRows = await db.execute(sql`
        SELECT 
          COUNT(*) as total,
          COUNT(*) FILTER (WHERE status = 'completed') as completed,
          COUNT(*) FILTER (WHERE status = 'active') as active,
          COUNT(*) FILTER (WHERE status = 'expired' OR status = 'abandoned') as dropped
        FROM instagram_flow_sessions
        WHERE business_account_id = ${businessAccountId} ${dateFilter}
      `);
      const sessionsResult: any = sessionsRows.rows?.[0] || sessionsRows[0] || {};

      const leadsRows = await db.execute(sql`
        SELECT 
          COUNT(*) as total_leads,
          COUNT(DISTINCT sender_id) as unique_senders
        FROM instagram_leads
        WHERE business_account_id = ${businessAccountId} ${dateFilterReceived}
      `);
      const leadsResult: any = leadsRows.rows?.[0] || leadsRows[0] || {};

      const messagesRows = await db.execute(sql`
        SELECT 
          COUNT(*) FILTER (WHERE direction = 'incoming') as total_incoming,
          COUNT(*) FILTER (WHERE direction = 'outgoing') as total_outgoing
        FROM instagram_messages
        WHERE business_account_id = ${businessAccountId} ${dateFilter}
      `);
      const messagesResult: any = messagesRows.rows?.[0] || messagesRows[0] || {};

      const chartStartFilter = period === 'all'
        ? sql``
        : (() => {
            const chartDays = period === 'today' ? 1 : period === 'yesterday' ? 1 : period === '7d' ? 7 : period === '90d' ? 90 : 30;
            const chartStart = (period === 'today' || period === 'yesterday') ? startDate! : new Date(now.getTime() - chartDays * 24 * 60 * 60 * 1000);
            return sql`AND created_at >= ${chartStart}`;
          })();
      const chartStartFilterReceived = period === 'all'
        ? sql``
        : (() => {
            const chartDays = period === 'today' ? 1 : period === 'yesterday' ? 1 : period === '7d' ? 7 : period === '90d' ? 90 : 30;
            const chartStart = (period === 'today' || period === 'yesterday') ? startDate! : new Date(now.getTime() - chartDays * 24 * 60 * 60 * 1000);
            return sql`AND received_at >= ${chartStart}`;
          })();

      const dailySessionsRows = await db.execute(sql`
        SELECT 
          DATE(created_at) as date,
          COUNT(*) as sessions,
          COUNT(*) FILTER (WHERE status = 'completed') as completed
        FROM instagram_flow_sessions
        WHERE business_account_id = ${businessAccountId}
          ${chartStartFilter}
          ${endDate ? sql`AND created_at < ${endDate}` : sql``}
        GROUP BY DATE(created_at)
        ORDER BY date
      `);
      const dailySessions: any[] = dailySessionsRows.rows || dailySessionsRows;

      const dailyLeadsRows = await db.execute(sql`
        SELECT 
          DATE(received_at) as date,
          COUNT(*) as leads
        FROM instagram_leads
        WHERE business_account_id = ${businessAccountId}
          ${chartStartFilterReceived}
          ${endDate ? sql`AND received_at < ${endDate}` : sql``}
        GROUP BY DATE(received_at)
        ORDER BY date
      `);
      const dailyLeads: any[] = dailyLeadsRows.rows || dailyLeadsRows;

      const totalSessions = Number(sessionsResult?.total || 0);
      const completedSessions = Number(sessionsResult?.completed || 0);
      const completionRate = totalSessions > 0 ? Math.round((completedSessions / totalSessions) * 100) : 0;

      res.json({
        sessions: {
          total: totalSessions,
          completed: completedSessions,
          active: Number(sessionsResult?.active || 0),
          dropped: Number(sessionsResult?.dropped || 0),
          completionRate,
        },
        leads: {
          total: Number(leadsResult?.total_leads || 0),
          uniqueSenders: Number(leadsResult?.unique_senders || 0),
        },
        messages: {
          totalIncoming: Number(messagesResult?.total_incoming || 0),
          totalOutgoing: Number(messagesResult?.total_outgoing || 0),
        },
        daily: {
          sessions: dailySessions.map((d: any) => ({
            date: d.date,
            sessions: Number(d.sessions),
            completed: Number(d.completed),
          })),
          leads: dailyLeads.map((d: any) => ({
            date: d.date,
            leads: Number(d.leads),
          })),
        },
      });
    } catch (error: any) {
      console.error("Error fetching Instagram insights:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Leads
  app.get("/api/instagram/leads", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { limit, offset } = req.query;

      const { instagramService } = await import("./services/instagramService");
      const result = await instagramService.getInstagramLeads(businessAccountId, {
        limit: limit ? parseInt(limit as string) : 20,
        offset: offset ? parseInt(offset as string) : 0,
      });

      res.json(result);
    } catch (error: any) {
      console.error("Error fetching Instagram leads:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/instagram/leads/:leadId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { leadId } = req.params;

      const { instagramService } = await import("./services/instagramService");
      await instagramService.deleteInstagramLead(businessAccountId, leadId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting Instagram lead:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/instagram/lead-fields", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { instagramService } = await import("./services/instagramService");
      const fields = await instagramService.getInstagramLeadFields(businessAccountId);
      res.json({ fields });
    } catch (error: any) {
      console.error("Error fetching Instagram lead fields:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/instagram/lead-fields", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { fieldKey, fieldLabel, fieldType, isRequired, isEnabled } = req.body;
      if (!fieldKey || !fieldLabel) {
        return res.status(400).json({ error: "Field key and label are required" });
      }

      const { instagramService } = await import("./services/instagramService");
      const field = await instagramService.createInstagramLeadField(businessAccountId, {
        fieldKey,
        fieldLabel,
        fieldType: fieldType || "text",
        isRequired: isRequired || false,
        isEnabled: isEnabled !== false,
      });
      res.json({ field });
    } catch (error: any) {
      console.error("Error creating Instagram lead field:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/instagram/lead-fields/:fieldId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { fieldId } = req.params;
      const { fieldLabel, fieldType, isRequired, isEnabled } = req.body;

      const { instagramService } = await import("./services/instagramService");
      const field = await instagramService.updateInstagramLeadField(businessAccountId, fieldId, {
        fieldLabel,
        fieldType,
        isRequired,
        isEnabled,
      });
      res.json({ field });
    } catch (error: any) {
      console.error("Error updating Instagram lead field:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/instagram/lead-fields/:fieldId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { fieldId } = req.params;

      const { instagramService } = await import("./services/instagramService");
      await instagramService.deleteInstagramLeadField(businessAccountId, fieldId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting Instagram lead field:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/instagram/lead-capture-settings", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) {
        return res.status(400).json({ error: "No active business account" });
      }

      const { leadCaptureEnabled } = req.body;

      const { instagramService } = await import("./services/instagramService");
      const settings = await instagramService.updateSettings(businessAccountId, {
        leadCaptureEnabled: leadCaptureEnabled ? "true" : "false",
      } as any);
      res.json({ success: true, leadCaptureEnabled: settings.leadCaptureEnabled });
    } catch (error: any) {
      console.error("Error updating Instagram lead capture settings:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Instagram Flows - CRUD
  app.get("/api/instagram/flows", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No active business account" });

      const { instagramFlowService } = await import("./services/instagramFlowService");
      const flows = await instagramFlowService.getAllFlows(businessAccountId);
      res.json({ flows });
    } catch (error: any) {
      console.error("Error fetching Instagram flows:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/instagram/flows", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const businessAccountId = req.user?.activeBusinessAccountId || req.user?.businessAccountId;
      if (!businessAccountId) return res.status(400).json({ error: "No active business account" });

      const { name, description, completionMessage } = req.body;
      if (!name) return res.status(400).json({ error: "Flow name is required" });

      const { instagramFlowService } = await import("./services/instagramFlowService");
      const flow = await instagramFlowService.createFlow(businessAccountId, name, description, completionMessage);
      res.json({ flow });
    } catch (error: any) {
      console.error("Error creating Instagram flow:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/instagram/flows/:flowId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const { instagramFlowService } = await import("./services/instagramFlowService");
      const steps = await instagramFlowService.getFlowSteps(flowId);
      res.json({ steps });
    } catch (error: any) {
      console.error("Error fetching Instagram flow steps:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/instagram/flows/:flowId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const updates = req.body;
      const { instagramFlowService } = await import("./services/instagramFlowService");
      const flow = await instagramFlowService.updateFlow(flowId, updates);
      res.json({ flow });
    } catch (error: any) {
      console.error("Error updating Instagram flow:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/instagram/flows/:flowId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const { instagramFlowService } = await import("./services/instagramFlowService");
      await instagramFlowService.deleteFlow(flowId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting Instagram flow:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/instagram/flows/:flowId/steps", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const stepData = req.body;
      const { instagramFlowService } = await import("./services/instagramFlowService");
      const step = await instagramFlowService.createStep(flowId, stepData);
      res.json({ step });
    } catch (error: any) {
      console.error("Error creating Instagram flow step:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.put("/api/instagram/flows/:flowId/steps/:stepId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { stepId } = req.params;
      const updates = req.body;
      const { instagramFlowService } = await import("./services/instagramFlowService");
      const step = await instagramFlowService.updateStep(stepId, updates);
      res.json({ step });
    } catch (error: any) {
      console.error("Error updating Instagram flow step:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.patch("/api/instagram/flows/:flowId/steps/:stepId/toggle-pause", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId, stepId } = req.params;
      const [step] = await db
        .select({ paused: instagramFlowSteps.paused })
        .from(instagramFlowSteps)
        .where(and(eq(instagramFlowSteps.id, stepId), eq(instagramFlowSteps.flowId, flowId)))
        .limit(1);

      if (!step) return res.status(404).json({ error: "Step not found" });

      const [updated] = await db
        .update(instagramFlowSteps)
        .set({ paused: !step.paused })
        .where(and(eq(instagramFlowSteps.id, stepId), eq(instagramFlowSteps.flowId, flowId)))
        .returning();

      res.json({ step: updated });
    } catch (error: any) {
      console.error("Error toggling Instagram step pause:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.delete("/api/instagram/flows/:flowId/steps/:stepId", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { stepId } = req.params;
      const { instagramFlowService } = await import("./services/instagramFlowService");
      await instagramFlowService.deleteStep(stepId);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error deleting Instagram flow step:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/instagram/flows/:flowId/steps/reorder", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const { flowId } = req.params;
      const { stepIds } = req.body;
      if (!stepIds || !Array.isArray(stepIds)) return res.status(400).json({ error: "stepIds array is required" });

      const { instagramFlowService } = await import("./services/instagramFlowService");
      await instagramFlowService.reorderSteps(flowId, stepIds);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Error reordering Instagram flow steps:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // ==================== END INSTAGRAM ROUTES ====================

  httpServer.on('upgrade', async (request, socket, head) => {
    const url = new URL(request.url || '', `http://${request.headers.host}`);
    
    if (url.pathname === '/ws/voice') {
      try {
        const businessAccountId = url.searchParams.get('businessAccountId');
        const userId = url.searchParams.get('userId');
        const conversationId = url.searchParams.get('conversationId'); // For reconnection

        if (!businessAccountId || !userId) {
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }

        // SECURITY: Extract and validate session cookie
        const sessionToken = extractSessionCookie(request.headers.cookie);
        
        // Two authentication paths:
        // 1. Authenticated users (have session cookie) - must match their user ID
        // 2. Anonymous widget users (no session) - allowed for embedded chat
        
        if (sessionToken) {
          // AUTHENTICATED USER PATH
          const user = await validateSession(sessionToken);
          
          if (!user) {
            console.warn('[WebSocket] Invalid or expired session for voice connection');
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }

          // SECURITY: Check if this is a widget connection first
          // Widget connections should be treated as customer-facing and bypass account ownership checks
          const isWidgetId = userId.startsWith('widget_');
          
          if (!isWidgetId) {
            // SECURITY: For non-widget connections, verify user has access to the requested business account
            // Super admins can access any business account
            // Regular users can access their base account OR any account they've switched to via multi-account linking
            // Use activeBusinessAccountId if available (set when user switches accounts)
            const userActiveAccountId = (user as any).activeBusinessAccountId || user.businessAccountId;
            
            if (user.role !== 'super_admin' && userActiveAccountId !== businessAccountId) {
              console.warn('[WebSocket] User does not have access to business account:', {
                userId: user.id,
                userBusinessAccountId: user.businessAccountId,
                activeBusinessAccountId: userActiveAccountId,
                requestedBusinessAccountId: businessAccountId
              });
              socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
              socket.destroy();
              return;
            }
          }

          // SECURITY: Verify the userId matches the authenticated user
          // Allow:
          // 1. Super admins (can impersonate)
          // 2. User's own ID
          // 3. Widget IDs (for embedded chat while logged in) - treated as customer-facing
          
          if (user.role !== 'super_admin' && user.id !== userId && !isWidgetId) {
            console.warn('[WebSocket] User ID mismatch:', {
              authenticatedUserId: user.id,
              requestedUserId: userId
            });
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }

          // SECURITY: If using widget ID (embedded chat), verify voice mode is enabled
          if (isWidgetId) {
            const businessAccount = await storage.getBusinessAccount(businessAccountId);
            if (!businessAccount || !businessAccount.voiceModeEnabled) {
              console.warn('[WebSocket] Voice mode not enabled for business account:', businessAccountId);
              socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
              socket.destroy();
              return;
            }
          }

          console.log('[WebSocket] Voice connection authenticated:', {
            userId: isWidgetId ? userId : user.id,
            businessAccountId,
            role: user.role,
            isWidget: isWidgetId
          });
        } else {
          // ANONYMOUS WIDGET USER PATH (embedded chat/demo pages)
          // SECURITY: Only allow widget_ prefixed user IDs for anonymous access
          if (!userId.startsWith('widget_')) {
            console.warn('[WebSocket] Anonymous connection attempted with non-widget user ID:', userId);
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }

          // SECURITY: Verify the business account exists and has voice mode enabled
          const businessAccount = await storage.getBusinessAccount(businessAccountId);
          if (!businessAccount) {
            console.warn('[WebSocket] Business account not found:', businessAccountId);
            socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
            socket.destroy();
            return;
          }

          if (!businessAccount.voiceModeEnabled) {
            console.warn('[WebSocket] Voice mode not enabled for business account:', businessAccountId);
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }

          console.log('[WebSocket] Anonymous widget voice connection:', {
            userId,
            businessAccountId
          });
        }

        wss.handleUpgrade(request, socket, head, (ws) => {
          console.log('[WebSocket] Voice connection established');
          realtimeVoiceService.handleConnection(ws, businessAccountId, userId, conversationId || undefined);
        });
      } catch (error: any) {
        console.error('[WebSocket] Upgrade error:', error);
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
      }
    } else {
      socket.destroy();
    }
  });

  return httpServer;
}
